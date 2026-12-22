// SPDX-License-Identifier: AGPL-3.0-or-later
// PSS/E Y-bus complex admittance matrix builder & Newton-Raphson AC power-flow solver.
// Exact analytical polar Jacobian [J1 J2; J3 J4] with partial-pivoting Gaussian elimination.
// Stage-0 compatible (zero generics, zero closures, strict unsafe).
import { alloc } from "@modelscript/std/mem/arena";
import { abs, cos, max, sin } from "@modelscript/std/core/math";
import { PSSE_BUS_ISOLATED, PSSE_BUS_PQ, PSSE_BUS_PV, PSSE_BUS_SLACK, PsseCase } from "./parser";

export class PsseYBus {
  n: i32;
  g: f64*;
  b: f64*;

  constructor(n: i32) {
    this.n = n;
    let sz: usize = ((n * n + 1) as usize) * 8;
    unsafe {
      this.g = alloc(sz) as f64*;
      this.b = alloc(sz) as f64*;
      for (let i: i32 = 0; i < n * n; i += 1) {
        this.g[i] = 0.0;
        this.b[i] = 0.0;
      }
    }
  }

  getG(i: i32, j: i32): f64 {
    unsafe { return this.g[i * this.n + j]; }
  }

  getB(i: i32, j: i32): f64 {
    unsafe { return this.b[i * this.n + j]; }
  }
}

export class PssePowerFlowResult {
  nBuses: i32;
  converged: bool;
  iterations: i32;
  maxMismatchP: f64;
  maxMismatchQ: f64;
  maxMismatch: f64;
  vm: f64*;
  vaRad: f64*;
  pCalcPu: f64*;
  qCalcPu: f64*;
  totalLossMw: f64;
  ybus: PsseYBus;

  constructor(nBuses: i32, ybus: PsseYBus) {
    this.nBuses = nBuses;
    this.converged = false;
    this.iterations = 0;
    this.maxMismatchP = 0.0;
    this.maxMismatchQ = 0.0;
    this.maxMismatch = 0.0;
    this.totalLossMw = 0.0;
    this.ybus = ybus;
    unsafe {
      this.vm = alloc(((nBuses + 1) as usize) * 8) as f64*;
      this.vaRad = alloc(((nBuses + 1) as usize) * 8) as f64*;
      this.pCalcPu = alloc(((nBuses + 1) as usize) * 8) as f64*;
      this.qCalcPu = alloc(((nBuses + 1) as usize) * 8) as f64*;
    }
  }
}

export function psseBuildYBus(psse: PsseCase): PsseYBus {
  let n: i32 = psse.nBuses;
  let ybus = new PsseYBus(n);
  unsafe {
    // Fixed shunts on diagonal
    for (let i: i32 = 0; i < n; i += 1) {
      ybus.g[i * n + i] += psse.busGShuntPu[i];
      ybus.b[i * n + i] += psse.busBShuntPu[i];
    }

    // Branches & 2-winding transformers
    for (let k: i32 = 0; k < psse.nBranches; k += 1) {
      if (psse.brInService[k] == 0) continue;
      let i: i32 = psse.brFrom[k];
      let j: i32 = psse.brTo[k];
      if (i < 0 || i >= n || j < 0 || j >= n || i == j) continue;
      let r: f64 = psse.brR[k];
      let x: f64 = psse.brX[k];
      let denom: f64 = r * r + x * x;
      if (denom < 1.0e-18) continue;
      let gs: f64 = r / denom;
      let bs: f64 = -x / denom;
      let bChHalf: f64 = psse.brB[k] * 0.5;
      let tap: f64 = psse.brTap[k];
      if (tap <= 0.0) tap = 1.0;
      let phi: f64 = psse.brShiftRad[k];
      let a2: f64 = tap * tap;
      let cp: f64 = cos(phi);
      let sp: f64 = sin(phi);

      ybus.g[i * n + i] += gs / a2;
      ybus.b[i * n + i] += (bs + bChHalf) / a2;
      ybus.g[j * n + j] += gs;
      ybus.b[j * n + j] += bs + bChHalf;

      // Y_ij = -(gs + j*bs) * e^(j*phi) / tap
      ybus.g[i * n + j] += -(gs * cp - bs * sp) / tap;
      ybus.b[i * n + j] += -(gs * sp + bs * cp) / tap;

      // Y_ji = -(gs + j*bs) * e^(-j*phi) / tap
      ybus.g[j * n + i] += -(gs * cp + bs * sp) / tap;
      ybus.b[j * n + i] += -(-gs * sp + bs * cp) / tap;
    }
  }
  return ybus;
}

// Solves dense linear system A * x = b in-place using Gaussian elimination with partial pivoting.
function pfSolveDense(a: f64*, b: f64*, x: f64*, n: i32): bool {
  unsafe {
    for (let k: i32 = 0; k < n; k += 1) {
      let pivRow: i32 = k;
      let maxAbs: f64 = abs(a[k * n + k]);
      for (let r: i32 = k + 1; r < n; r += 1) {
        let v: f64 = abs(a[r * n + k]);
        if (v > maxAbs) {
          maxAbs = v;
          pivRow = r;
        }
      }
      if (maxAbs < 1.0e-15) return false;
      if (pivRow != k) {
        for (let c: i32 = k; c < n; c += 1) {
          let tmp: f64 = a[k * n + c];
          a[k * n + c] = a[pivRow * n + c];
          a[pivRow * n + c] = tmp;
        }
        let tb: f64 = b[k];
        b[k] = b[pivRow];
        b[pivRow] = tb;
      }
      let diag: f64 = a[k * n + k];
      for (let r: i32 = k + 1; r < n; r += 1) {
        let factor: f64 = a[r * n + k] / diag;
        a[r * n + k] = 0.0;
        for (let c: i32 = k + 1; c < n; c += 1) {
          a[r * n + c] -= factor * a[k * n + c];
        }
        b[r] -= factor * b[k];
      }
    }
    for (let i: i32 = n - 1; i >= 0; i -= 1) {
      let sum: f64 = b[i];
      for (let c: i32 = i + 1; c < n; c += 1) {
        sum -= a[i * n + c] * x[c];
      }
      x[i] = sum / a[i * n + i];
    }
  }
  return true;
}

export function psseSolvePowerFlow(psse: PsseCase, tol: f64, maxIter: i32): PssePowerFlowResult {
  let n: i32 = psse.nBuses;
  let ybus = psseBuildYBus(psse);
  let res = new PssePowerFlowResult(n, ybus);
  let effTol: f64 = tol if tol > 0.0 else 1.0e-9;
  let effMaxIter: i32 = maxIter if maxIter > 0 else 50;

  unsafe {
    let pSpec = alloc(((n + 1) as usize) * 8) as f64*;
    let qSpec = alloc(((n + 1) as usize) * 8) as f64*;
    let pBusList = alloc(((n + 1) as usize) * 4) as i32*; // PV + PQ buses (angle unknowns)
    let pqBusList = alloc(((n + 1) as usize) * 4) as i32*; // PQ buses (voltage unknowns)
    let nTheta: i32 = 0;
    let nVolt: i32 = 0;

    for (let i: i32 = 0; i < n; i += 1) {
      res.vm[i] = psse.busVm[i];
      res.vaRad[i] = psse.busVaRad[i];
      pSpec[i] = (psse.busPGenMw[i] - psse.busPLoadMw[i]) / psse.sbase;
      qSpec[i] = (psse.busQGenMvar[i] - psse.busQLoadMvar[i]) / psse.sbase;
      let bt: i32 = psse.busTypes[i];
      if (bt == PSSE_BUS_PV || bt == PSSE_BUS_PQ) {
        pBusList[nTheta] = i;
        nTheta += 1;
      }
      if (bt == PSSE_BUS_PQ) {
        pqBusList[nVolt] = i;
        nVolt += 1;
      }
    }

    let dim: i32 = nTheta + nVolt;
    let jac = alloc(((dim * dim + 1) as usize) * 8) as f64*;
    let rhs = alloc(((dim + 1) as usize) * 8) as f64*;
    let dx = alloc(((dim + 1) as usize) * 8) as f64*;

    for (let iter: i32 = 0; iter < effMaxIter; iter += 1) {
      // Compute active/reactive power injections
      for (let i: i32 = 0; i < n; i += 1) {
        if (psse.busTypes[i] == PSSE_BUS_ISOLATED) {
          res.pCalcPu[i] = 0.0;
          res.qCalcPu[i] = 0.0;
          continue;
        }
        let vi: f64 = res.vm[i];
        let ti: f64 = res.vaRad[i];
        let pi: f64 = 0.0;
        let qi: f64 = 0.0;
        for (let k: i32 = 0; k < n; k += 1) {
          let vk: f64 = res.vm[k];
          let tik: f64 = ti - res.vaRad[k];
          let gik: f64 = ybus.g[i * n + k];
          let bik: f64 = ybus.b[i * n + k];
          let ct: f64 = cos(tik);
          let st: f64 = sin(tik);
          pi += vi * vk * (gik * ct + bik * st);
          qi += vi * vk * (gik * st - bik * ct);
        }
        res.pCalcPu[i] = pi;
        res.qCalcPu[i] = qi;
      }

      // Evaluate mismatches
      let maxDP: f64 = 0.0;
      let maxDQ: f64 = 0.0;
      for (let r: i32 = 0; r < nTheta; r += 1) {
        let bi: i32 = pBusList[r];
        let dp: f64 = pSpec[bi] - res.pCalcPu[bi];
        rhs[r] = dp;
        if (abs(dp) > maxDP) maxDP = abs(dp);
      }
      for (let r: i32 = 0; r < nVolt; r += 1) {
        let bi: i32 = pqBusList[r];
        let dq: f64 = qSpec[bi] - res.qCalcPu[bi];
        rhs[nTheta + r] = dq;
        if (abs(dq) > maxDQ) maxDQ = abs(dq);
      }
      res.maxMismatchP = maxDP;
      res.maxMismatchQ = maxDQ;
      res.maxMismatch = max(maxDP, maxDQ);
      res.iterations = iter;

      if (res.maxMismatch < effTol) {
        res.converged = true;
        break;
      }
      if (dim == 0) {
        res.converged = true;
        break;
      }

      // Assemble analytical polar Jacobian [J1 J2; J3 J4]
      for (let r: i32 = 0; r < nTheta; r += 1) {
        let i: i32 = pBusList[r];
        let vi: f64 = res.vm[i];
        let ti: f64 = res.vaRad[i];
        // J1: dP_i / dtheta_k
        for (let c: i32 = 0; c < nTheta; c += 1) {
          let k: i32 = pBusList[c];
          if (i == k) {
            jac[r * dim + c] = -res.qCalcPu[i] - ybus.b[i * n + i] * vi * vi;
          } else {
            let tik: f64 = ti - res.vaRad[k];
            jac[r * dim + c] = vi * res.vm[k] * (ybus.g[i * n + k] * sin(tik) - ybus.b[i * n + k] * cos(tik));
          }
        }
        // J2: dP_i / dV_k
        for (let c: i32 = 0; c < nVolt; c += 1) {
          let k: i32 = pqBusList[c];
          if (i == k) {
            jac[r * dim + (nTheta + c)] = (res.pCalcPu[i] / vi) + ybus.g[i * n + i] * vi;
          } else {
            let tik: f64 = ti - res.vaRad[k];
            jac[r * dim + (nTheta + c)] = vi * (ybus.g[i * n + k] * cos(tik) + ybus.b[i * n + k] * sin(tik));
          }
        }
      }

      for (let r: i32 = 0; r < nVolt; r += 1) {
        let i: i32 = pqBusList[r];
        let vi: f64 = res.vm[i];
        let ti: f64 = res.vaRad[i];
        // J3: dQ_i / dtheta_k
        for (let c: i32 = 0; c < nTheta; c += 1) {
          let k: i32 = pBusList[c];
          if (i == k) {
            jac[(nTheta + r) * dim + c] = res.pCalcPu[i] - ybus.g[i * n + i] * vi * vi;
          } else {
            let tik: f64 = ti - res.vaRad[k];
            jac[(nTheta + r) * dim + c] = -vi * res.vm[k] * (ybus.g[i * n + k] * cos(tik) + ybus.b[i * n + k] * sin(tik));
          }
        }
        // J4: dQ_i / dV_k
        for (let c: i32 = 0; c < nVolt; c += 1) {
          let k: i32 = pqBusList[c];
          if (i == k) {
            jac[(nTheta + r) * dim + (nTheta + c)] = (res.qCalcPu[i] / vi) - ybus.b[i * n + i] * vi;
          } else {
            let tik: f64 = ti - res.vaRad[k];
            jac[(nTheta + r) * dim + (nTheta + c)] = vi * (ybus.g[i * n + k] * sin(tik) - ybus.b[i * n + k] * cos(tik));
          }
        }
      }

      if (!pfSolveDense(jac, rhs, dx, dim)) break;

      for (let r: i32 = 0; r < nTheta; r += 1) {
        let bi: i32 = pBusList[r];
        res.vaRad[bi] += dx[r];
      }
      for (let r: i32 = 0; r < nVolt; r += 1) {
        let bi: i32 = pqBusList[r];
        res.vm[bi] += dx[nTheta + r];
        if (res.vm[bi] < 0.1) res.vm[bi] = 0.1;
      }
    }

    // Total real power loss = sum of net real power injections across all buses
    let netP: f64 = 0.0;
    for (let i: i32 = 0; i < n; i += 1) {
      if (psse.busTypes[i] != PSSE_BUS_ISOLATED) {
        netP += res.pCalcPu[i];
      }
    }
    res.totalLossMw = netP * psse.sbase;
  }
  return res;
}
