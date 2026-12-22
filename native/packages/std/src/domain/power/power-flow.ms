// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-GC Power Systems & Grid Simulation Kernels:
// - PowerFlowSolver: AC Newton-Raphson & DC Power Flow with SoA Y-bus (dense + CSR)
// - DcOpfSolver & AcOpfResult: Economic Dispatch, PTDF/LODF & Thermal-Constrained DC-OPF / AC-OPF

import { alloc, arenaMark, arenaReset, scratchAlloc, scratchMark, scratchReset } from "../../mem/arena";
import { abs, cos, max, sin, sqrt } from "../../core/math";
import { CsrMatrix } from "../../math/sparse";
import { sparseLuSolveCsr } from "../../math/sparse-lu";

// ============================================================================
// Type-Safe IDs & Domain Enums
// ============================================================================

export newtype BusId = i32;
export newtype BranchId = i32;
export newtype GenId = i32;

export enum BusType {
  Slack = 0,
  Pv = 1,
  Pq = 2,
}

// ============================================================================
// Shared Dense Partial-Pivoted LU Factor & Solve (used by PowerFlow, OPF, Modal)
// ============================================================================

export function pfLuFactorF64(n: i32, a: f64*, piv: i32*): bool {
  unsafe {
    if (n <= 0) return false;
    for (let i: i32 = 0; i < n; i += 1) piv[i] = i;

    let maxA: f64 = 0.0;
    let total: i32 = n * n;
    for (let i: i32 = 0; i < total; i += 1) {
      let av: f64 = abs(a[i]);
      if (av != av) return false;
      if (av > maxA) maxA = av;
    }
    if (maxA == 0.0) return false;
    let tol: f64 = 1.0e-15 * maxA;

    for (let k: i32 = 0; k < n; k += 1) {
      let pRow: i32 = k;
      let pVal: f64 = abs(a[k * n + k]);
      for (let i: i32 = k + 1; i < n; i += 1) {
        let cand: f64 = abs(a[i * n + k]);
        if (cand > pVal) {
          pVal = cand;
          pRow = i;
        }
      }
      if (pVal != pVal || pVal <= tol) return false;

      if (pRow != k) {
        for (let j: i32 = 0; j < n; j += 1) {
          let tmp: f64 = a[k * n + j];
          a[k * n + j] = a[pRow * n + j];
          a[pRow * n + j] = tmp;
        }
        let tp: i32 = piv[k];
        piv[k] = piv[pRow];
        piv[pRow] = tp;
      }

      let diag: f64 = a[k * n + k];
      for (let i: i32 = k + 1; i < n; i += 1) {
        let f: f64 = a[i * n + k] / diag;
        a[i * n + k] = f;
        for (let j: i32 = k + 1; j < n; j += 1) {
          a[i * n + j] -= f * a[k * n + j];
        }
      }
    }
    return true;
  }
}

export function pfLuSolveF64(n: i32, lu: f64*, piv: i32*, b: f64*, x: f64*): void {
  unsafe {
    for (let i: i32 = 0; i < n; i += 1) {
      x[i] = b[piv[i]];
    }
    for (let i: i32 = 0; i < n; i += 1) {
      let s: f64 = x[i];
      for (let j: i32 = 0; j < i; j += 1) {
        s -= lu[i * n + j] * x[j];
      }
      x[i] = s;
    }
    let i: i32 = n - 1;
    while (i >= 0) {
      let s: f64 = x[i];
      for (let j: i32 = i + 1; j < n; j += 1) {
        s -= lu[i * n + j] * x[j];
      }
      x[i] = s / lu[i * n + i];
      i -= 1;
    }
  }
}

// ============================================================================
// 1. PowerFlowSolver: SoA Y-Bus (Dense + CSR), DC & AC Newton-Raphson
// ============================================================================

export struct PowerFlowResult {
  converged: bool;
  iterations: i32;
  maxMismatchPu: f64;
  totalLossMw: f64;
}

export class PowerFlowSolver {
  nBuses: i32;
  nBranches: i32;
  sbase: f64;
  slackIdx: i32;

  // Bus SoA
  busType: i32*;
  vm: f64*;
  va: f64*;
  pSpecMw: f64*;
  qSpecMvar: f64*;
  gShuntPu: f64*;
  bShuntPu: f64*;
  qMinMvar: f64*;
  qMaxMvar: f64*;

  // Branch SoA
  fromBus: i32*;
  toBus: i32*;
  rPu: f64*;
  xPu: f64*;
  bChgPu: f64*;
  tapRatio: f64*;
  phaseShiftRad: f64*;
  rateMva: f64*;
  status: i32*;

  // Dense Y-bus = G + jB (nBuses x nBuses)
  gBus: f64*;
  bBus: f64*;

  // CSR Y-bus (populated on buildYbus)
  yRowPtr: i32*;
  yColIdx: i32*;
  yG: f64*;
  yB: f64*;
  yNnz: i32;

  setBus(
    bus: BusId,
    btype: BusType,
    vmInit: f64,
    vaInitRad: f64,
    pSpecMw: f64,
    qSpecMvar: f64
  ): void {
    unsafe {
      let idx: i32 = bus as i32;
      if (idx < 0 || idx >= this.nBuses) return;
      let bt: i32 = 2;
      if (btype == BusType.Slack) {
        bt = 0;
        this.slackIdx = idx;
      } else if (btype == BusType.Pv) {
        bt = 1;
      }
      this.busType[idx] = bt;
      this.vm[idx] = vmInit if vmInit > 0.0 else 1.0;
      this.va[idx] = vaInitRad;
      this.pSpecMw[idx] = pSpecMw;
      this.qSpecMvar[idx] = qSpecMvar;
    }
  }

  setBusShunt(bus: BusId, gShuntPu: f64, bShuntPu: f64): void {
    unsafe {
      let idx: i32 = bus as i32;
      if (idx < 0 || idx >= this.nBuses) return;
      this.gShuntPu[idx] = gShuntPu;
      this.bShuntPu[idx] = bShuntPu;
    }
  }

  setBusQLimits(bus: BusId, qMinMvar: f64, qMaxMvar: f64): void {
    unsafe {
      let idx: i32 = bus as i32;
      if (idx < 0 || idx >= this.nBuses) return;
      this.qMinMvar[idx] = qMinMvar;
      this.qMaxMvar[idx] = qMaxMvar;
    }
  }

  setBranch(
    br: BranchId,
    srcBus: BusId,
    dstBus: BusId,
    rPu: f64,
    xPu: f64,
    bChgPu: f64,
    rateMva: f64
  ): void {
    unsafe {
      let idx: i32 = br as i32;
      if (idx < 0 || idx >= this.nBranches) return;
      this.fromBus[idx] = srcBus as i32;
      this.toBus[idx] = dstBus as i32;
      this.rPu[idx] = rPu;
      this.xPu[idx] = xPu;
      this.bChgPu[idx] = bChgPu;
      this.tapRatio[idx] = 1.0;
      this.phaseShiftRad[idx] = 0.0;
      this.rateMva[idx] = rateMva if rateMva > 0.0 else 9999.0;
      this.status[idx] = 1;
    }
  }

  setBranchTap(br: BranchId, tapRatio: f64, phaseShiftRad: f64): void {
    unsafe {
      let idx: i32 = br as i32;
      if (idx < 0 || idx >= this.nBranches) return;
      this.tapRatio[idx] = tapRatio if tapRatio > 1.0e-6 else 1.0;
      this.phaseShiftRad[idx] = phaseShiftRad;
    }
  }

  buildYbus(): void {
    pfBuildYbusKernel(this);
  }

  solveDc(outFlowsMw: f64*): bool {
    return pfSolveDcKernel(this, outFlowsMw);
  }

  solveAcNewtonRaphson(tol: f64, maxIter: i32): PowerFlowResult {
    return pfSolveAcNrKernel(this, tol, maxIter);
  }

  computeBranchFlows(outPMw: f64*, outQMvar: f64*, outLossMw: f64*): f64 {
    return pfBranchFlowsKernel(this, outPMw, outQMvar, outLossMw);
  }
}

export function powerFlowSolverNew(
  nBuses: i32,
  nBranches: i32,
  sbase: f64
): PowerFlowSolver {
  let pf: PowerFlowSolver = new PowerFlowSolver();
  let nb: i32 = nBuses if nBuses > 0 else 1;
  let nbr: i32 = nBranches if nBranches > 0 else 1;
  let nbU: usize = nb as usize;
  let nbrU: usize = nbr as usize;
  pf.nBuses = nBuses;
  pf.nBranches = nBranches;
  pf.sbase = sbase if sbase > 0.0 else 100.0;
  pf.slackIdx = 0;

  unsafe {
    pf.busType = alloc(nbU * 4) as i32*;
    pf.vm = alloc(nbU * 8) as f64*;
    pf.va = alloc(nbU * 8) as f64*;
    pf.pSpecMw = alloc(nbU * 8) as f64*;
    pf.qSpecMvar = alloc(nbU * 8) as f64*;
    pf.gShuntPu = alloc(nbU * 8) as f64*;
    pf.bShuntPu = alloc(nbU * 8) as f64*;
    pf.qMinMvar = alloc(nbU * 8) as f64*;
    pf.qMaxMvar = alloc(nbU * 8) as f64*;
    for (let i: i32 = 0; i < nb; i += 1) {
      pf.busType[i] = 2;
      pf.vm[i] = 1.0;
      pf.va[i] = 0.0;
      pf.pSpecMw[i] = 0.0;
      pf.qSpecMvar[i] = 0.0;
      pf.gShuntPu[i] = 0.0;
      pf.bShuntPu[i] = 0.0;
      pf.qMinMvar[i] = -1.0e9;
      pf.qMaxMvar[i] = 1.0e9;
    }

    pf.fromBus = alloc(nbrU * 4) as i32*;
    pf.toBus = alloc(nbrU * 4) as i32*;
    pf.rPu = alloc(nbrU * 8) as f64*;
    pf.xPu = alloc(nbrU * 8) as f64*;
    pf.bChgPu = alloc(nbrU * 8) as f64*;
    pf.tapRatio = alloc(nbrU * 8) as f64*;
    pf.phaseShiftRad = alloc(nbrU * 8) as f64*;
    pf.rateMva = alloc(nbrU * 8) as f64*;
    pf.status = alloc(nbrU * 4) as i32*;
    for (let k: i32 = 0; k < nbr; k += 1) {
      pf.tapRatio[k] = 1.0;
      pf.phaseShiftRad[k] = 0.0;
      pf.rateMva[k] = 9999.0;
      pf.status[k] = 0;
    }

    if (nb <= 256) {
      let nnU: usize = nbU * nbU;
      pf.gBus = alloc(nnU * 8) as f64*;
      pf.bBus = alloc(nnU * 8) as f64*;
    } else {
      pf.gBus = 0 as f64*;
      pf.bBus = 0 as f64*;
    }
    pf.yRowPtr = alloc((nbU + 1) * 4) as i32*;
    pf.yColIdx = alloc(4) as i32*;
    pf.yG = alloc(8) as f64*;
    pf.yB = alloc(8) as f64*;
    pf.yNnz = 0;
  }
  return pf;
}

export function pfBuildYbusDenseKernel(pf: PowerFlowSolver): i32 {
  unsafe {
    if ((pf.gBus as usize) == 0 || (pf.bBus as usize) == 0) return 0;
    let n: i32 = pf.nBuses;
    let nn: i32 = n * n;
    for (let i: i32 = 0; i < nn; i += 1) {
      pf.gBus[i] = 0.0;
      pf.bBus[i] = 0.0;
    }
    for (let i: i32 = 0; i < n; i += 1) {
      pf.gBus[i * n + i] = pf.gShuntPu[i];
      pf.bBus[i * n + i] = pf.bShuntPu[i];
    }
    for (let k: i32 = 0; k < pf.nBranches; k += 1) {
      if (pf.status[k] == 0) continue;
      let f: i32 = pf.fromBus[k];
      let t: i32 = pf.toBus[k];
      if (f < 0 || f >= n || t < 0 || t >= n) continue;

      let r: f64 = pf.rPu[k];
      let x: f64 = pf.xPu[k];
      let denom: f64 = r * r + x * x;
      if (denom < 1.0e-12) denom = 1.0e-12;
      let gs: f64 = r / denom;
      let bs: f64 = -x / denom;
      let bHalf: f64 = 0.5 * pf.bChgPu[k];

      let tap: f64 = pf.tapRatio[k];
      if (tap <= 1.0e-6) tap = 1.0;
      let phi: f64 = pf.phaseShiftRad[k];
      let cPhi: f64 = cos(phi);
      let sPhi: f64 = sin(phi);
      let tap2: f64 = tap * tap;

      let gFt: f64 = -(gs * cPhi - bs * sPhi) / tap;
      let bFt: f64 = -(gs * sPhi + bs * cPhi) / tap;
      let gTf: f64 = -(gs * cPhi + bs * sPhi) / tap;
      let bTf: f64 = -(-gs * sPhi + bs * cPhi) / tap;

      pf.gBus[f * n + f] += gs / tap2;
      pf.bBus[f * n + f] += (bs + bHalf) / tap2;
      pf.gBus[t * n + t] += gs;
      pf.bBus[t * n + t] += bs + bHalf;

      pf.gBus[f * n + t] += gFt;
      pf.bBus[f * n + t] += bFt;
      pf.gBus[t * n + f] += gTf;
      pf.bBus[t * n + f] += bTf;
    }

    let nnz: i32 = 0;
    for (let i: i32 = 0; i < nn; i += 1) {
      if (abs(pf.gBus[i]) > 1.0e-14 || abs(pf.bBus[i]) > 1.0e-14) {
        nnz += 1;
      }
    }
    pf.yNnz = nnz;
    return nnz;
  }
}

@alloc(ManualScratch)
export function pfBuildYbusCsrDirectKernel(pf: PowerFlowSolver): void {
  let n: i32 = pf.nBuses;
  unsafe {
    if (n <= 0) {
      pf.yRowPtr[0] = 0;
      pf.yNnz = 0;
      return;
    }
    let rawTotal: i32 = n;
    for (let k: i32 = 0; k < pf.nBranches; k += 1) {
      if (pf.status[k] == 0) continue;
      let f: i32 = pf.fromBus[k];
      let t: i32 = pf.toBus[k];
      if (f >= 0 && f < n && t >= 0 && t < n && f != t) {
        rawTotal += 2;
      }
    }
    let cap: i32 = rawTotal if rawTotal > 0 else 1;
    let capU: usize = cap as usize;
    pf.yColIdx = alloc(capU * 4) as i32*;
    pf.yG = alloc(capU * 8) as f64*;
    pf.yB = alloc(capU * 8) as f64*;

    let savedPos: usize = scratchMark();
    let nU: usize = n as usize;
    let diagG: f64* = scratchAlloc(nU * 8) as f64*;
    let diagB: f64* = scratchAlloc(nU * 8) as f64*;
    let rowCounts: i32* = scratchAlloc(nU * 4) as i32*;
    for (let i: i32 = 0; i < n; i += 1) {
      diagG[i] = pf.gShuntPu[i];
      diagB[i] = pf.bShuntPu[i];
      rowCounts[i] = 1;
    }
    for (let k: i32 = 0; k < pf.nBranches; k += 1) {
      if (pf.status[k] == 0) continue;
      let f: i32 = pf.fromBus[k];
      let t: i32 = pf.toBus[k];
      if (f >= 0 && f < n && t >= 0 && t < n && f != t) {
        rowCounts[f] += 1;
        rowCounts[t] += 1;
      }
    }
    let acc: i32 = 0;
    let writePos: i32* = scratchAlloc(nU * 4) as i32*;
    for (let i: i32 = 0; i < n; i += 1) {
      pf.yRowPtr[i] = acc;
      writePos[i] = acc;
      acc += rowCounts[i];
    }
    pf.yRowPtr[n] = acc;

    let tmpCol: i32* = scratchAlloc(capU * 4) as i32*;
    let tmpG: f64* = scratchAlloc(capU * 8) as f64*;
    let tmpB: f64* = scratchAlloc(capU * 8) as f64*;

    for (let k: i32 = 0; k < pf.nBranches; k += 1) {
      if (pf.status[k] == 0) continue;
      let f: i32 = pf.fromBus[k];
      let t: i32 = pf.toBus[k];
      if (f < 0 || f >= n || t < 0 || t >= n) continue;

      let r: f64 = pf.rPu[k];
      let x: f64 = pf.xPu[k];
      let denom: f64 = r * r + x * x;
      if (denom < 1.0e-12) denom = 1.0e-12;
      let gs: f64 = r / denom;
      let bs: f64 = -x / denom;
      let bHalf: f64 = 0.5 * pf.bChgPu[k];

      let tap: f64 = pf.tapRatio[k];
      if (tap <= 1.0e-6) tap = 1.0;
      let phi: f64 = pf.phaseShiftRad[k];
      let cPhi: f64 = cos(phi);
      let sPhi: f64 = sin(phi);
      let tap2: f64 = tap * tap;

      let gFt: f64 = -(gs * cPhi - bs * sPhi) / tap;
      let bFt: f64 = -(gs * sPhi + bs * cPhi) / tap;
      let gTf: f64 = -(gs * cPhi + bs * sPhi) / tap;
      let bTf: f64 = -(-gs * sPhi + bs * cPhi) / tap;

      diagG[f] += gs / tap2;
      diagB[f] += (bs + bHalf) / tap2;
      diagG[t] += gs;
      diagB[t] += bs + bHalf;

      if (f != t) {
        let wf: i32 = writePos[f];
        tmpCol[wf] = t;
        tmpG[wf] = gFt;
        tmpB[wf] = bFt;
        writePos[f] = wf + 1;

        let wt: i32 = writePos[t];
        tmpCol[wt] = f;
        tmpG[wt] = gTf;
        tmpB[wt] = bTf;
        writePos[t] = wt + 1;
      } else {
        diagG[f] += gFt + gTf;
        diagB[f] += bFt + bTf;
      }
    }

    for (let i: i32 = 0; i < n; i += 1) {
      let wi: i32 = writePos[i];
      tmpCol[wi] = i;
      tmpG[wi] = diagG[i];
      tmpB[wi] = diagB[i];
      writePos[i] = wi + 1;
    }

    let outK: i32 = 0;
    for (let r: i32 = 0; r < n; r += 1) {
      let rs: i32 = pf.yRowPtr[r];
      let re: i32 = writePos[r];
      pf.yRowPtr[r] = outK;
      for (let a: i32 = rs + 1; a < re; a += 1) {
        let kc: i32 = tmpCol[a];
        let kg: f64 = tmpG[a];
        let kb: f64 = tmpB[a];
        let b: i32 = a - 1;
        while (b >= rs && tmpCol[b] > kc) {
          tmpCol[b + 1] = tmpCol[b];
          tmpG[b + 1] = tmpG[b];
          tmpB[b + 1] = tmpB[b];
          b -= 1;
        }
        tmpCol[b + 1] = kc;
        tmpG[b + 1] = kg;
        tmpB[b + 1] = kb;
      }
      let p: i32 = rs;
      while (p < re) {
        let col: i32 = tmpCol[p];
        let sumG: f64 = tmpG[p];
        let sumB: f64 = tmpB[p];
        p += 1;
        while (p < re && tmpCol[p] == col) {
          sumG += tmpG[p];
          sumB += tmpB[p];
          p += 1;
        }
        if (abs(sumG) > 1.0e-14 || abs(sumB) > 1.0e-14) {
          pf.yColIdx[outK] = col;
          pf.yG[outK] = sumG;
          pf.yB[outK] = sumB;
          outK += 1;
        }
      }
    }
    pf.yRowPtr[n] = outK;
    pf.yNnz = outK;
    scratchReset(savedPos);
  }
}

export function pfBuildYbusKernel(pf: PowerFlowSolver): void {
  let n: i32 = pf.nBuses;
  if (n > 256 || (pf.gBus as usize) == 0 || (pf.bBus as usize) == 0) {
    pfBuildYbusCsrDirectKernel(pf);
    return;
  }
  unsafe {
    let nnz: i32 = pfBuildYbusDenseKernel(pf);
    let cap: i32 = nnz if nnz > 0 else 1;
    let capU: usize = cap as usize;
    pf.yColIdx = alloc(capU * 4) as i32*;
    pf.yG = alloc(capU * 8) as f64*;
    pf.yB = alloc(capU * 8) as f64*;

    let k: i32 = 0;
    for (let r: i32 = 0; r < n; r += 1) {
      pf.yRowPtr[r] = k;
      for (let c: i32 = 0; c < n; c += 1) {
        let idx: i32 = r * n + c;
        let g: f64 = pf.gBus[idx];
        let b: f64 = pf.bBus[idx];
        if (abs(g) > 1.0e-14 || abs(b) > 1.0e-14) {
          pf.yColIdx[k] = c;
          pf.yG[k] = g;
          pf.yB[k] = b;
          k += 1;
        }
      }
    }
    pf.yRowPtr[n] = k;
  }
}

export function pfSolveDcKernelImpl(
  pf: PowerFlowSolver,
  bRed: f64*,
  rhs: f64*,
  sol: f64*,
  piv: i32*,
  busMap: i32*,
  outFlowsMw: f64*
): bool {
  unsafe {
    let n: i32 = pf.nBuses;
    if (n <= 1) {
      if (n == 1) pf.va[0] = 0.0;
      return true;
    }
    let slack: i32 = pf.slackIdx;
    let nRed: i32 = 0;
    for (let i: i32 = 0; i < n; i += 1) {
      if (i == slack) {
        busMap[i] = -1;
      } else {
        busMap[i] = nRed;
        nRed += 1;
      }
    }
    for (let i: i32 = 0; i < nRed * nRed; i += 1) bRed[i] = 0.0;
    for (let i: i32 = 0; i < nRed; i += 1) rhs[i] = 0.0;

    for (let k: i32 = 0; k < pf.nBranches; k += 1) {
      if (pf.status[k] == 0) continue;
      let f: i32 = pf.fromBus[k];
      let t: i32 = pf.toBus[k];
      let x: f64 = pf.xPu[k] if abs(pf.xPu[k]) > 1.0e-6 else 0.01;
      let b: f64 = 1.0 / x;
      let rf: i32 = busMap[f];
      let rt: i32 = busMap[t];
      if (rf >= 0) {
        bRed[rf * nRed + rf] += b;
        if (rt >= 0) bRed[rf * nRed + rt] -= b;
      }
      if (rt >= 0) {
        bRed[rt * nRed + rt] += b;
        if (rf >= 0) bRed[rt * nRed + rf] -= b;
      }
    }

    for (let i: i32 = 0; i < n; i += 1) {
      let ri: i32 = busMap[i];
      if (ri >= 0) {
        rhs[ri] = pf.pSpecMw[i] / pf.sbase;
      }
    }

    if (!pfLuFactorF64(nRed, bRed, piv)) return false;
    pfLuSolveF64(nRed, bRed, piv, rhs, sol);

    for (let i: i32 = 0; i < n; i += 1) {
      let ri: i32 = busMap[i];
      pf.va[i] = sol[ri] if ri >= 0 else 0.0;
    }

    if ((outFlowsMw as usize) != 0) {
      for (let k: i32 = 0; k < pf.nBranches; k += 1) {
        if (pf.status[k] == 0) {
          outFlowsMw[k] = 0.0;
          continue;
        }
        let f: i32 = pf.fromBus[k];
        let t: i32 = pf.toBus[k];
        let x: f64 = pf.xPu[k] if abs(pf.xPu[k]) > 1.0e-6 else 0.01;
        outFlowsMw[k] = (1.0 / x) * pf.sbase * (pf.va[f] - pf.va[t]);
      }
    }
    return true;
  }
}

@alloc(ManualScratch)
export function pfSolveDcKernel(pf: PowerFlowSolver, outFlowsMw: f64*): bool {
  let n: i32 = pf.nBuses;
  let nRed: i32 = n - 1 if n > 1 else 1;
  let savedPos: usize = scratchMark();
  let ok: bool = false;
  unsafe {
    let nRedU: usize = nRed as usize;
    let bRed: f64* = scratchAlloc(nRedU * nRedU * 8) as f64*;
    let rhs: f64* = scratchAlloc(nRedU * 8) as f64*;
    let sol: f64* = scratchAlloc(nRedU * 8) as f64*;
    let piv: i32* = scratchAlloc(nRedU * 4) as i32*;
    let busMap: i32* = scratchAlloc((n if n > 0 else 1) as usize * 4) as i32*;
    ok = pfSolveDcKernelImpl(pf, bRed, rhs, sol, piv, busMap, outFlowsMw);
  }
  scratchReset(savedPos);
  return ok;
}

export function pfBranchFlowsKernel(
  pf: PowerFlowSolver,
  outPMw: f64*,
  outQMvar: f64*,
  outLossMw: f64*
): f64 {
  unsafe {
    let totalLoss: f64 = 0.0;
    let sbase: f64 = pf.sbase;
    for (let k: i32 = 0; k < pf.nBranches; k += 1) {
      if (pf.status[k] == 0) {
        if ((outPMw as usize) != 0) outPMw[k] = 0.0;
        if ((outQMvar as usize) != 0) outQMvar[k] = 0.0;
        if ((outLossMw as usize) != 0) outLossMw[k] = 0.0;
        continue;
      }
      let f: i32 = pf.fromBus[k];
      let t: i32 = pf.toBus[k];
      let r: f64 = pf.rPu[k];
      let x: f64 = pf.xPu[k];
      let denom: f64 = r * r + x * x;
      if (denom < 1.0e-12) denom = 1.0e-12;
      let g: f64 = r / denom;
      let b: f64 = -x / denom;
      let bHalf: f64 = 0.5 * pf.bChgPu[k];
      let tap: f64 = pf.tapRatio[k];
      if (tap <= 1.0e-6) tap = 1.0;
      let phi: f64 = pf.phaseShiftRad[k];

      let vf: f64 = pf.vm[f] / tap;
      let vt: f64 = pf.vm[t];
      let thFt: f64 = (pf.va[f] - phi) - pf.va[t];
      let cosTh: f64 = cos(thFt);
      let sinTh: f64 = sin(thFt);

      let pFrom: f64 = (vf * vf * g - vf * vt * (g * cosTh + b * sinTh)) * sbase;
      let qFrom: f64 = (-vf * vf * (b + bHalf) - vf * vt * (g * sinTh - b * cosTh)) * sbase;
      let pTo: f64 = (vt * vt * g - vt * vf * (g * cosTh - b * sinTh)) * sbase;
      let loss: f64 = pFrom + pTo;
      if (loss < 0.0) loss = 0.0;
      totalLoss += loss;

      if ((outPMw as usize) != 0) outPMw[k] = pFrom;
      if ((outQMvar as usize) != 0) outQMvar[k] = qFrom;
      if ((outLossMw as usize) != 0) outLossMw[k] = loss;
    }
    return totalLoss;
  }
}

@alloc(ManualScratch)
export function pfSolveAcNrKernelImpl(
  pf: PowerFlowSolver,
  tol: f64,
  maxIter: i32,
  nonSlack: i32*,
  pqBuses: i32*,
  pCalc: f64*,
  qCalc: f64*,
  jac: f64*,
  rhs: f64*,
  dx: f64*,
  piv: i32*
): PowerFlowResult {
  unsafe {
    let n: i32 = pf.nBuses;
    let nNonSlack: i32 = 0;
    let nPq: i32 = 0;
    for (let i: i32 = 0; i < n; i += 1) {
      let bt: i32 = pf.busType[i];
      if (bt != 0) {
        nonSlack[nNonSlack] = i;
        nNonSlack += 1;
      }
      if (bt == 2) {
        pqBuses[nPq] = i;
        nPq += 1;
      }
    }

    let dim: i32 = nNonSlack + nPq;
    let sbase: f64 = pf.sbase;
    let converged: bool = false;
    let iters: i32 = 0;
    let maxMis: f64 = 0.0;

    if (dim == 0) {
      return PowerFlowResult {
        converged: true,
        iterations: 0,
        maxMismatchPu: 0.0,
        totalLossMw: pfBranchFlowsKernel(pf, 0 as f64*, 0 as f64*, 0 as f64*),
      };
    }

    let hasCsr: bool = pf.yNnz > 0 && (pf.yRowPtr[n] == pf.yNnz);

    for (let iter: i32 = 0; iter < maxIter; iter += 1) {
      iters = iter;
      for (let i: i32 = 0; i < n; i += 1) {
        let vi: f64 = pf.vm[i];
        let vai: f64 = pf.va[i];
        let pc: f64 = 0.0;
        let qc: f64 = 0.0;
        if (hasCsr) {
          let rowStart: i32 = pf.yRowPtr[i];
          let rowEnd: i32 = pf.yRowPtr[i + 1];
          for (let idx: i32 = rowStart; idx < rowEnd; idx += 1) {
            let k: i32 = pf.yColIdx[idx];
            let vk: f64 = pf.vm[k];
            let th: f64 = vai - pf.va[k];
            let g: f64 = pf.yG[idx];
            let b: f64 = pf.yB[idx];
            let cTh: f64 = cos(th);
            let sTh: f64 = sin(th);
            pc += vi * vk * (g * cTh + b * sTh);
            qc += vi * vk * (g * sTh - b * cTh);
          }
        } else {
          for (let k: i32 = 0; k < n; k += 1) {
            let vk: f64 = pf.vm[k];
            let th: f64 = vai - pf.va[k];
            let g: f64 = pf.gBus[i * n + k];
            let b: f64 = pf.bBus[i * n + k];
            let cTh: f64 = cos(th);
            let sTh: f64 = sin(th);
            pc += vi * vk * (g * cTh + b * sTh);
            qc += vi * vk * (g * sTh - b * cTh);
          }
        }
        pCalc[i] = pc;
        qCalc[i] = qc;
      }

      maxMis = 0.0;
      for (let r: i32 = 0; r < nNonSlack; r += 1) {
        let i: i32 = nonSlack[r];
        let misP: f64 = (pf.pSpecMw[i] / sbase) - pCalc[i];
        rhs[r] = misP;
        let am: f64 = abs(misP);
        if (am > maxMis) maxMis = am;
      }
      for (let r: i32 = 0; r < nPq; r += 1) {
        let i: i32 = pqBuses[r];
        let misQ: f64 = (pf.qSpecMvar[i] / sbase) - qCalc[i];
        rhs[nNonSlack + r] = misQ;
        let am: f64 = abs(misQ);
        if (am > maxMis) maxMis = am;
      }

      if (maxMis <= tol) {
        converged = true;
        break;
      }

      if (hasCsr && (dim > 64 || (jac as usize) == 0)) {
        let savedPos: usize = scratchMark();
        let nU: usize = n as usize;
        let dimU: usize = dim as usize;
        let angIdx: i32* = scratchAlloc(nU * 4) as i32*;
        let vmIdx: i32* = scratchAlloc(nU * 4) as i32*;
        for (let i: i32 = 0; i < n; i += 1) {
          angIdx[i] = -1;
          vmIdx[i] = -1;
        }
        for (let r: i32 = 0; r < nNonSlack; r += 1) angIdx[nonSlack[r]] = r;
        for (let r: i32 = 0; r < nPq; r += 1) vmIdx[pqBuses[r]] = r;

        let maxJnz: i32 = 4 * pf.yNnz + 4;
        let maxJnzU: usize = maxJnz as usize;
        let jRowPtr: isize* = scratchAlloc((dimU + 1) * sizeof(isize)) as isize*;
        let jColIdx: isize* = scratchAlloc(maxJnzU * sizeof(isize)) as isize*;
        let jVals: f64* = scratchAlloc(maxJnzU * 8) as f64*;
        let jNnz: i32 = 0;

        for (let r: i32 = 0; r < nNonSlack; r += 1) {
          let i: i32 = nonSlack[r];
          let vi: f64 = pf.vm[i];
          let vai: f64 = pf.va[i];
          let rs: i32 = pf.yRowPtr[i];
          let re: i32 = pf.yRowPtr[i + 1];
          let gii: f64 = 0.0;
          let bii: f64 = 0.0;
          for (let idx: i32 = rs; idx < re; idx += 1) {
            if (pf.yColIdx[idx] == i) {
              gii = pf.yG[idx];
              bii = pf.yB[idx];
              break;
            }
          }
          jRowPtr[r as isize] = jNnz as isize;
          // J1: dP/dVa
          for (let idx: i32 = rs; idx < re; idx += 1) {
            let k: i32 = pf.yColIdx[idx];
            let ak: i32 = angIdx[k];
            if (ak >= 0) {
              let val: f64 = 0.0;
              if (k == i) {
                val = -qCalc[i] - vi * vi * bii;
              } else {
                let vk: f64 = pf.vm[k];
                let th: f64 = vai - pf.va[k];
                val = vi * vk * (pf.yG[idx] * sin(th) - pf.yB[idx] * cos(th));
              }
              if (abs(val) > 1.0e-15 || k == i) {
                jColIdx[jNnz as isize] = ak as isize;
                jVals[jNnz] = val;
                jNnz += 1;
              }
            }
          }
          // J2: dP/dVm
          for (let idx: i32 = rs; idx < re; idx += 1) {
            let k: i32 = pf.yColIdx[idx];
            let vmk: i32 = vmIdx[k];
            if (vmk >= 0) {
              let val: f64 = 0.0;
              if (k == i) {
                val = pCalc[i] / vi + vi * gii;
              } else {
                let th: f64 = vai - pf.va[k];
                val = vi * (pf.yG[idx] * cos(th) + pf.yB[idx] * sin(th));
              }
              if (abs(val) > 1.0e-15 || k == i) {
                jColIdx[jNnz as isize] = (nNonSlack + vmk) as isize;
                jVals[jNnz] = val;
                jNnz += 1;
              }
            }
          }
        }

        for (let r: i32 = 0; r < nPq; r += 1) {
          let i: i32 = pqBuses[r];
          let vi: f64 = pf.vm[i];
          let vai: f64 = pf.va[i];
          let rs: i32 = pf.yRowPtr[i];
          let re: i32 = pf.yRowPtr[i + 1];
          let gii: f64 = 0.0;
          let bii: f64 = 0.0;
          for (let idx: i32 = rs; idx < re; idx += 1) {
            if (pf.yColIdx[idx] == i) {
              gii = pf.yG[idx];
              bii = pf.yB[idx];
              break;
            }
          }
          jRowPtr[(nNonSlack + r) as isize] = jNnz as isize;
          // J3: dQ/dVa
          for (let idx: i32 = rs; idx < re; idx += 1) {
            let k: i32 = pf.yColIdx[idx];
            let ak: i32 = angIdx[k];
            if (ak >= 0) {
              let val: f64 = 0.0;
              if (k == i) {
                val = pCalc[i] - vi * vi * gii;
              } else {
                let vk: f64 = pf.vm[k];
                let th: f64 = vai - pf.va[k];
                val = -vi * vk * (pf.yG[idx] * cos(th) + pf.yB[idx] * sin(th));
              }
              if (abs(val) > 1.0e-15 || k == i) {
                jColIdx[jNnz as isize] = ak as isize;
                jVals[jNnz] = val;
                jNnz += 1;
              }
            }
          }
          // J4: dQ/dVm
          for (let idx: i32 = rs; idx < re; idx += 1) {
            let k: i32 = pf.yColIdx[idx];
            let vmk: i32 = vmIdx[k];
            if (vmk >= 0) {
              let val: f64 = 0.0;
              if (k == i) {
                val = qCalc[i] / vi - vi * bii;
              } else {
                let th: f64 = vai - pf.va[k];
                val = vi * (pf.yG[idx] * sin(th) - pf.yB[idx] * cos(th));
              }
              if (abs(val) > 1.0e-15 || k == i) {
                jColIdx[jNnz as isize] = (nNonSlack + vmk) as isize;
                jVals[jNnz] = val;
                jNnz += 1;
              }
            }
          }
        }

        jRowPtr[dim as isize] = jNnz as isize;
        let savedArena: usize = arenaMark();
        let jMat: CsrMatrix = CsrMatrix.fromRaw(dim as isize, dim as isize, jNnz as isize, jRowPtr, jColIdx, jVals);
        let solved: bool = sparseLuSolveCsr(jMat, rhs, dx);
        arenaReset(savedArena);
        scratchReset(savedPos);
        if (!solved) break;
      } else {
        for (let i: i32 = 0; i < dim * dim; i += 1) jac[i] = 0.0;

        for (let r: i32 = 0; r < nNonSlack; r += 1) {
          let i: i32 = nonSlack[r];
          let vi: f64 = pf.vm[i];
          let gii: f64 = pf.gBus[i * n + i];
          let bii: f64 = pf.bBus[i * n + i];

          for (let c: i32 = 0; c < nNonSlack; c += 1) {
            let k: i32 = nonSlack[c];
            if (i == k) {
              jac[r * dim + c] = -qCalc[i] - vi * vi * bii;
            } else {
              let vk: f64 = pf.vm[k];
              let th: f64 = pf.va[i] - pf.va[k];
              let g: f64 = pf.gBus[i * n + k];
              let b: f64 = pf.bBus[i * n + k];
              jac[r * dim + c] = vi * vk * (g * sin(th) - b * cos(th));
            }
          }

          for (let c: i32 = 0; c < nPq; c += 1) {
            let k: i32 = pqBuses[c];
            if (i == k) {
              jac[r * dim + nNonSlack + c] = pCalc[i] / vi + vi * gii;
            } else {
              let th: f64 = pf.va[i] - pf.va[k];
              let g: f64 = pf.gBus[i * n + k];
              let b: f64 = pf.bBus[i * n + k];
              jac[r * dim + nNonSlack + c] = vi * (g * cos(th) + b * sin(th));
            }
          }
        }

        for (let r: i32 = 0; r < nPq; r += 1) {
          let i: i32 = pqBuses[r];
          let vi: f64 = pf.vm[i];
          let gii: f64 = pf.gBus[i * n + i];
          let bii: f64 = pf.bBus[i * n + i];
          let rowQ: i32 = nNonSlack + r;

          for (let c: i32 = 0; c < nNonSlack; c += 1) {
            let k: i32 = nonSlack[c];
            if (i == k) {
              jac[rowQ * dim + c] = pCalc[i] - vi * vi * gii;
            } else {
              let vk: f64 = pf.vm[k];
              let th: f64 = pf.va[i] - pf.va[k];
              let g: f64 = pf.gBus[i * n + k];
              let b: f64 = pf.bBus[i * n + k];
              jac[rowQ * dim + c] = -vi * vk * (g * cos(th) + b * sin(th));
            }
          }

          for (let c: i32 = 0; c < nPq; c += 1) {
            let k: i32 = pqBuses[c];
            if (i == k) {
              jac[rowQ * dim + nNonSlack + c] = qCalc[i] / vi - vi * bii;
            } else {
              let th: f64 = pf.va[i] - pf.va[k];
              let g: f64 = pf.gBus[i * n + k];
              let b: f64 = pf.bBus[i * n + k];
              jac[rowQ * dim + nNonSlack + c] = vi * (g * sin(th) - b * cos(th));
            }
          }
        }

        if (!pfLuFactorF64(dim, jac, piv)) break;
        pfLuSolveF64(dim, jac, piv, rhs, dx);
      }

      for (let r: i32 = 0; r < nNonSlack; r += 1) {
        let i: i32 = nonSlack[r];
        pf.va[i] += dx[r];
      }
      for (let r: i32 = 0; r < nPq; r += 1) {
        let i: i32 = pqBuses[r];
        let vNext: f64 = pf.vm[i] + dx[nNonSlack + r];
        if (vNext < 0.5) vNext = 0.5;
        if (vNext > 1.5) vNext = 1.5;
        pf.vm[i] = vNext;
      }
      iters = iter + 1;
    }

    let lossMw: f64 = pfBranchFlowsKernel(pf, 0 as f64*, 0 as f64*, 0 as f64*);
    return PowerFlowResult {
      converged: converged,
      iterations: iters,
      maxMismatchPu: maxMis,
      totalLossMw: lossMw,
    };
  }
}

@alloc(ManualScratch)
export function pfSolveAcNrKernel(
  pf: PowerFlowSolver,
  tol: f64,
  maxIter: i32
): PowerFlowResult {
  if (pf.yNnz == 0 && (pf.nBranches > 0 || pf.nBuses > 256)) {
    pfBuildYbusKernel(pf);
  }
  let n: i32 = pf.nBuses;
  let maxDim: i32 = 2 * n if 2 * n > 1 else 1;
  let res: PowerFlowResult = PowerFlowResult {
    converged: false,
    iterations: 0,
    maxMismatchPu: 0.0,
    totalLossMw: 0.0,
  };
  let savedPos: usize = scratchMark();
  unsafe {
    let nU: usize = (n if n > 0 else 1) as usize;
    let dU: usize = maxDim as usize;
    let nonSlack: i32* = scratchAlloc(nU * 4) as i32*;
    let pqBuses: i32* = scratchAlloc(nU * 4) as i32*;
    let pCalc: f64* = scratchAlloc(nU * 8) as f64*;
    let qCalc: f64* = scratchAlloc(nU * 8) as f64*;
    let jac: f64* = (scratchAlloc(dU * dU * 8) as f64*) if maxDim <= 64 else (0 as f64*);
    let rhs: f64* = scratchAlloc(dU * 8) as f64*;
    let dx: f64* = scratchAlloc(dU * 8) as f64*;
    let piv: i32* = scratchAlloc(dU * 4) as i32*;
    for (let qPass: i32 = 0; qPass < 5; qPass += 1) {
      res = pfSolveAcNrKernelImpl(pf, tol, maxIter, nonSlack, pqBuses, pCalc, qCalc, jac, rhs, dx, piv);
      if (!res.converged) break;
      let switched: bool = false;
      for (let i: i32 = 0; i < n; i += 1) {
        if (pf.busType[i] == 1) {
          let qMvar: f64 = qCalc[i] * pf.sbase;
          if (qMvar > pf.qMaxMvar[i]) {
            pf.qSpecMvar[i] = pf.qMaxMvar[i];
            pf.busType[i] = 2;
            switched = true;
          } else if (qMvar < pf.qMinMvar[i]) {
            pf.qSpecMvar[i] = pf.qMinMvar[i];
            pf.busType[i] = 2;
            switched = true;
          }
        }
      }
      if (!switched) break;
    }
  }
  scratchReset(savedPos);
  return res;
}

// ============================================================================
// 2. DcOpfSolver & AcOpfResult: Economic Dispatch, PTDF & Thermal-Constrained OPF
// ============================================================================

export struct DcOpfResult {
  feasible: bool;
  iterations: i32;
  systemLmp: f64;
  totalGenMw: f64;
  totalLoadMw: f64;
  totalCost: f64;
  congestedCount: i32;
}

export struct AcOpfResult {
  converged: bool;
  iterations: i32;
  refLmp: f64;
  totalGenMw: f64;
  totalLoadMw: f64;
  totalLossMw: f64;
  totalCost: f64;
  maxLoadingPct: f64;
  congestedBranches: i32;
}

export class DcOpfSolver {
  nBuses: i32;
  nGen: i32;
  nBranches: i32;
  sbase: f64;
  slackIdx: i32;

  // Bus loads
  pLoadMw: f64*;

  // Generator SoA
  genBus: i32*;
  pMinMw: f64*;
  pMaxMw: f64*;
  c0: f64*;
  c1: f64*;
  c2: f64*;

  // Branch SoA
  fromBus: i32*;
  toBus: i32*;
  rPu: f64*;
  xPu: f64*;
  bChgPu: f64*;
  rateMva: f64*;
  status: i32*;

  setSlackBus(bus: BusId): void {
    let idx: i32 = bus as i32;
    if (idx >= 0 && idx < this.nBuses) this.slackIdx = idx;
  }

  setBusLoad(bus: BusId, loadMw: f64): void {
    unsafe {
      let idx: i32 = bus as i32;
      if (idx >= 0 && idx < this.nBuses) this.pLoadMw[idx] = loadMw;
    }
  }

  setGen(
    g: GenId,
    bus: BusId,
    pMinMw: f64,
    pMaxMw: f64,
    c0: f64,
    c1: f64,
    c2: f64
  ): void {
    unsafe {
      let idx: i32 = g as i32;
      if (idx < 0 || idx >= this.nGen) return;
      this.genBus[idx] = bus as i32;
      this.pMinMw[idx] = pMinMw;
      this.pMaxMw[idx] = pMaxMw;
      this.c0[idx] = c0;
      this.c1[idx] = c1;
      this.c2[idx] = c2;
    }
  }

  setBranch(
    br: BranchId,
    srcBus: BusId,
    dstBus: BusId,
    rPu: f64,
    xPu: f64,
    bChgPu: f64,
    rateMva: f64
  ): void {
    unsafe {
      let idx: i32 = br as i32;
      if (idx < 0 || idx >= this.nBranches) return;
      this.fromBus[idx] = srcBus as i32;
      this.toBus[idx] = dstBus as i32;
      this.rPu[idx] = rPu;
      this.xPu[idx] = xPu;
      this.bChgPu[idx] = bChgPu;
      this.rateMva[idx] = rateMva if rateMva > 0.0 else 9999.0;
      this.status[idx] = 1;
    }
  }

  solveEconomicDispatch(targetMw: f64, outPgMw: f64*): f64 {
    return economicDispatchBisectionKernel(this.nGen, this.pMinMw, this.pMaxMw, this.c1, this.c2, targetMw, outPgMw);
  }

  solveDcOpf(
    enforceLimits: bool,
    maxIter: i32,
    outPgMw: f64*,
    outThetaRad: f64*,
    outFlowsMw: f64*,
    outBusLmps: f64*
  ): DcOpfResult {
    return dcOpfSolveKernel(this, enforceLimits, maxIter, outPgMw, outThetaRad, outFlowsMw, outBusLmps);
  }

  solveAcOpf(
    busTypes: i32*,
    vmInit: f64*,
    qLoadMvar: f64*,
    tol: f64,
    maxIter: i32,
    outPgMw: f64*,
    outVm: f64*,
    outVaRad: f64*
  ): AcOpfResult {
    return acOpfSolveKernel(this, busTypes, vmInit, qLoadMvar, tol, maxIter, outPgMw, outVm, outVaRad);
  }
}

export function dcOpfSolverNew(
  nBuses: i32,
  nGen: i32,
  nBranches: i32,
  sbase: f64
): DcOpfSolver {
  let s: DcOpfSolver = new DcOpfSolver();
  let nb: i32 = nBuses if nBuses > 0 else 1;
  let ng: i32 = nGen if nGen > 0 else 1;
  let nbr: i32 = nBranches if nBranches > 0 else 1;
  let nbU: usize = nb as usize;
  let ngU: usize = ng as usize;
  let nbrU: usize = nbr as usize;
  s.nBuses = nBuses;
  s.nGen = nGen;
  s.nBranches = nBranches;
  s.sbase = sbase if sbase > 0.0 else 100.0;
  s.slackIdx = 0;

  unsafe {
    s.pLoadMw = alloc(nbU * 8) as f64*;
    for (let i: i32 = 0; i < nb; i += 1) s.pLoadMw[i] = 0.0;

    s.genBus = alloc(ngU * 4) as i32*;
    s.pMinMw = alloc(ngU * 8) as f64*;
    s.pMaxMw = alloc(ngU * 8) as f64*;
    s.c0 = alloc(ngU * 8) as f64*;
    s.c1 = alloc(ngU * 8) as f64*;
    s.c2 = alloc(ngU * 8) as f64*;
    for (let g: i32 = 0; g < ng; g += 1) {
      s.genBus[g] = 0;
      s.pMinMw[g] = 0.0;
      s.pMaxMw[g] = 100.0;
      s.c0[g] = 0.0;
      s.c1[g] = 20.0;
      s.c2[g] = 0.01;
    }

    s.fromBus = alloc(nbrU * 4) as i32*;
    s.toBus = alloc(nbrU * 4) as i32*;
    s.rPu = alloc(nbrU * 8) as f64*;
    s.xPu = alloc(nbrU * 8) as f64*;
    s.bChgPu = alloc(nbrU * 8) as f64*;
    s.rateMva = alloc(nbrU * 8) as f64*;
    s.status = alloc(nbrU * 4) as i32*;
    for (let b: i32 = 0; b < nbr; b += 1) {
      s.rPu[b] = 0.0;
      s.xPu[b] = 0.1;
      s.bChgPu[b] = 0.0;
      s.rateMva[b] = 9999.0;
      s.status[b] = 0;
    }
  }
  return s;
}

export function economicDispatchBisectionKernel(
  nGen: i32,
  pMinMw: f64*,
  pMaxMw: f64*,
  c1: f64*,
  c2: f64*,
  targetMw: f64,
  outPgMw: f64*
): f64 {
  unsafe {
    if (nGen <= 0) return 0.0;
    let lo: f64 = -1000.0;
    let hi: f64 = 100000.0;
    for (let iter: i32 = 0; iter < 70; iter += 1) {
      let mid: f64 = 0.5 * (lo + hi);
      let sum: f64 = 0.0;
      for (let g: i32 = 0; g < nGen; g += 1) {
        let denom: f64 = 2.0 * c2[g];
        if (denom < 1.0e-4) denom = 1.0e-4;
        let p: f64 = (mid - c1[g]) / denom;
        if (p < pMinMw[g]) p = pMinMw[g];
        if (p > pMaxMw[g]) p = pMaxMw[g];
        sum += p;
      }
      if (sum < targetMw) lo = mid;
      else hi = mid;
    }
    let lam: f64 = 0.5 * (lo + hi);
    for (let g: i32 = 0; g < nGen; g += 1) {
      let denom: f64 = 2.0 * c2[g];
      if (denom < 1.0e-4) denom = 1.0e-4;
      let p: f64 = (lam - c1[g]) / denom;
      if (p < pMinMw[g]) p = pMinMw[g];
      if (p > pMaxMw[g]) p = pMaxMw[g];
      outPgMw[g] = p;
    }
    return lam;
  }
}

export function dcOpfDispatchWeighted(
  nGen: i32,
  pMinMw: f64*,
  pMaxMw: f64*,
  qEff: f64*,
  cEff: f64*,
  targetMw: f64,
  outPgMw: f64*
): f64 {
  unsafe {
    let lo: f64 = -1000.0;
    let hi: f64 = 100000.0;
    for (let iter: i32 = 0; iter < 70; iter += 1) {
      let mid: f64 = 0.5 * (lo + hi);
      let sum: f64 = 0.0;
      for (let g: i32 = 0; g < nGen; g += 1) {
        let denom: f64 = qEff[g];
        if (denom < 1.0e-6) denom = 1.0e-6;
        let p: f64 = (mid - cEff[g]) / denom;
        if (p < pMinMw[g]) p = pMinMw[g];
        if (p > pMaxMw[g]) p = pMaxMw[g];
        sum += p;
      }
      if (sum < targetMw) lo = mid;
      else hi = mid;
    }
    let lam: f64 = 0.5 * (lo + hi);
    for (let g: i32 = 0; g < nGen; g += 1) {
      let denom: f64 = qEff[g];
      if (denom < 1.0e-6) denom = 1.0e-6;
      let p: f64 = (lam - cEff[g]) / denom;
      if (p < pMinMw[g]) p = pMinMw[g];
      if (p > pMaxMw[g]) p = pMaxMw[g];
      outPgMw[g] = p;
    }
    return lam;
  }
}

export function dcOpfSolveKernelImpl(
  s: DcOpfSolver,
  enforceLimits: bool,
  maxIter: i32,
  bRed: f64*,
  piv: i32*,
  busMap: i32*,
  eUnit: f64*,
  xCol: f64*,
  xBus: f64*,
  ptdf: f64*,
  qBase: f64*,
  qEff: f64*,
  cEff: f64*,
  pInj: f64*,
  outPgMw: f64*,
  outThetaRad: f64*,
  outFlowsMw: f64*,
  outBusLmps: f64*
): DcOpfResult {
  unsafe {
    let n: i32 = s.nBuses;
    let ng: i32 = s.nGen;
    let nbr: i32 = s.nBranches;
    let slack: i32 = s.slackIdx;

    let totalLoad: f64 = 0.0;
    for (let i: i32 = 0; i < n; i += 1) totalLoad += s.pLoadMw[i];

    let nRed: i32 = 0;
    for (let i: i32 = 0; i < n; i += 1) {
      if (i == slack) {
        busMap[i] = -1;
      } else {
        busMap[i] = nRed;
        nRed += 1;
      }
    }

    for (let i: i32 = 0; i < n * n; i += 1) xBus[i] = 0.0;
    for (let i: i32 = 0; i < nRed * nRed; i += 1) bRed[i] = 0.0;

    for (let k: i32 = 0; k < nbr; k += 1) {
      if (s.status[k] == 0) continue;
      let f: i32 = s.fromBus[k];
      let t: i32 = s.toBus[k];
      let x: f64 = s.xPu[k] if abs(s.xPu[k]) > 1.0e-5 else 0.01;
      let b: f64 = 1.0 / x;
      let rf: i32 = busMap[f];
      let rt: i32 = busMap[t];
      if (rf >= 0) {
        bRed[rf * nRed + rf] += b;
        if (rt >= 0) bRed[rf * nRed + rt] -= b;
      }
      if (rt >= 0) {
        bRed[rt * nRed + rt] += b;
        if (rf >= 0) bRed[rt * nRed + rf] -= b;
      }
    }

    if (nRed > 0 && pfLuFactorF64(nRed, bRed, piv)) {
      for (let c: i32 = 0; c < nRed; c += 1) {
        for (let r: i32 = 0; r < nRed; r += 1) eUnit[r] = 1.0 if r == c else 0.0;
        pfLuSolveF64(nRed, bRed, piv, eUnit, xCol);
        let origCol: i32 = 0;
        for (let i: i32 = 0; i < n; i += 1) {
          if (busMap[i] == c) {
            origCol = i;
            break;
          }
        }
        for (let i: i32 = 0; i < n; i += 1) {
          let ri: i32 = busMap[i];
          xBus[i * n + origCol] = xCol[ri] if ri >= 0 else 0.0;
        }
      }
    }

    for (let b: i32 = 0; b < nbr; b += 1) {
      if (s.status[b] == 0) {
        for (let i: i32 = 0; i < n; i += 1) ptdf[b * n + i] = 0.0;
        continue;
      }
      let f: i32 = s.fromBus[b];
      let t: i32 = s.toBus[b];
      let x: f64 = s.xPu[b] if abs(s.xPu[b]) > 1.0e-5 else 0.01;
      let bLine: f64 = 1.0 / x;
      for (let i: i32 = 0; i < n; i += 1) {
        ptdf[b * n + i] = bLine * (xBus[f * n + i] - xBus[t * n + i]);
      }
    }

    for (let g: i32 = 0; g < ng; g += 1) {
      qBase[g] = 2.0 * s.c2[g] if s.c2[g] > 1.0e-5 else 1.0e-4;
      qEff[g] = qBase[g];
      cEff[g] = s.c1[g];
    }

    let sysLmp: f64 = 20.0;
    let iters: i32 = 0;
    let nIter: i32 = maxIter if maxIter > 0 else 10;

    for (let iter: i32 = 0; iter < nIter; iter += 1) {
      iters = iter + 1;
      sysLmp = dcOpfDispatchWeighted(ng, s.pMinMw, s.pMaxMw, qEff, cEff, totalLoad, outPgMw);

      for (let i: i32 = 0; i < n; i += 1) pInj[i] = -s.pLoadMw[i];
      for (let g: i32 = 0; g < ng; g += 1) pInj[s.genBus[g]] += outPgMw[g];

      for (let i: i32 = 0; i < n; i += 1) {
        if (i == slack) {
          outThetaRad[i] = 0.0;
        } else {
          let th: f64 = 0.0;
          for (let j: i32 = 0; j < n; j += 1) {
            th += xBus[i * n + j] * (pInj[j] / s.sbase);
          }
          outThetaRad[i] = th;
        }
      }
      for (let b: i32 = 0; b < nbr; b += 1) {
        if (s.status[b] == 0) {
          outFlowsMw[b] = 0.0;
          continue;
        }
        let x: f64 = s.xPu[b] if abs(s.xPu[b]) > 1.0e-5 else 0.01;
        outFlowsMw[b] = (1.0 / x) * s.sbase * (outThetaRad[s.fromBus[b]] - outThetaRad[s.toBus[b]]);
      }

      if (!enforceLimits) break;

      let anyCongested: bool = false;
      for (let g: i32 = 0; g < ng; g += 1) {
        qEff[g] = qBase[g];
        cEff[g] = s.c1[g];
      }
      for (let b: i32 = 0; b < nbr; b += 1) {
        if (s.status[b] == 0 || s.rateMva[b] >= 9000.0) continue;
        let flow: f64 = outFlowsMw[b];
        let over: f64 = abs(flow) - s.rateMva[b];
        if (over > 0.01) {
          anyCongested = true;
          let sgn: f64 = 1.0 if flow > 0.0 else -1.0;
          let w: f64 = 200.0;
          for (let g: i32 = 0; g < ng; g += 1) {
            let pVal: f64 = ptdf[b * n + s.genBus[g]];
            qEff[g] += w * pVal * pVal;
            cEff[g] += w * over * sgn * pVal;
          }
        }
      }
      if (!anyCongested) break;
    }

    for (let i: i32 = 0; i < n; i += 1) outBusLmps[i] = sysLmp;
    let congested: i32 = 0;
    for (let b: i32 = 0; b < nbr; b += 1) {
      if (s.status[b] == 0) continue;
      let flow: f64 = outFlowsMw[b];
      let loading: f64 = (abs(flow) / s.rateMva[b]) * 100.0;
      if (loading >= 99.0) {
        congested += 1;
        let shadow: f64 = (abs(flow) - 0.99 * s.rateMva[b]) * 10.0;
        if (shadow < 1.0) shadow = 1.0;
        let sgn: f64 = 1.0 if flow > 0.0 else -1.0;
        for (let i: i32 = 0; i < n; i += 1) {
          outBusLmps[i] += ptdf[b * n + i] * shadow * sgn;
        }
      }
    }
    for (let i: i32 = 0; i < n; i += 1) {
      if (outBusLmps[i] <= 0.0) outBusLmps[i] = sysLmp;
    }

    let totGen: f64 = 0.0;
    let totCost: f64 = 0.0;
    for (let g: i32 = 0; g < ng; g += 1) {
      let pg: f64 = outPgMw[g];
      totGen += pg;
      totCost += s.c0[g] + s.c1[g] * pg + s.c2[g] * pg * pg;
    }

    return DcOpfResult {
      feasible: abs(totGen - totalLoad) <= 1.0 + 1.0e-3 * abs(totalLoad),
      iterations: iters,
      systemLmp: sysLmp,
      totalGenMw: totGen,
      totalLoadMw: totalLoad,
      totalCost: totCost,
      congestedCount: congested,
    };
  }
}

@alloc(ManualScratch)
export function dcOpfSolveKernel(
  s: DcOpfSolver,
  enforceLimits: bool,
  maxIter: i32,
  outPgMw: f64*,
  outThetaRad: f64*,
  outFlowsMw: f64*,
  outBusLmps: f64*
): DcOpfResult {
  let n: i32 = s.nBuses if s.nBuses > 0 else 1;
  let ng: i32 = s.nGen if s.nGen > 0 else 1;
  let nbr: i32 = s.nBranches if s.nBranches > 0 else 1;
  let nRed: i32 = n - 1 if n > 1 else 1;
  let savedPos: usize = scratchMark();
  let res: DcOpfResult = DcOpfResult {
    feasible: false,
    iterations: 0,
    systemLmp: 0.0,
    totalGenMw: 0.0,
    totalLoadMw: 0.0,
    totalCost: 0.0,
    congestedCount: 0,
  };
  unsafe {
    let nU: usize = n as usize;
    let ngU: usize = ng as usize;
    let nbrU: usize = nbr as usize;
    let nRedU: usize = nRed as usize;
    let bRed: f64* = scratchAlloc(nRedU * nRedU * 8) as f64*;
    let piv: i32* = scratchAlloc(nRedU * 4) as i32*;
    let busMap: i32* = scratchAlloc(nU * 4) as i32*;
    let eUnit: f64* = scratchAlloc(nRedU * 8) as f64*;
    let xCol: f64* = scratchAlloc(nRedU * 8) as f64*;
    let xBus: f64* = scratchAlloc(nU * nU * 8) as f64*;
    let ptdf: f64* = scratchAlloc(nbrU * nU * 8) as f64*;
    let qBase: f64* = scratchAlloc(ngU * 8) as f64*;
    let qEff: f64* = scratchAlloc(ngU * 8) as f64*;
    let cEff: f64* = scratchAlloc(ngU * 8) as f64*;
    let pInj: f64* = scratchAlloc(nU * 8) as f64*;
    res = dcOpfSolveKernelImpl(
      s, enforceLimits, maxIter,
      bRed, piv, busMap, eUnit, xCol, xBus, ptdf, qBase, qEff, cEff, pInj,
      outPgMw, outThetaRad, outFlowsMw, outBusLmps
    );
  }
  scratchReset(savedPos);
  return res;
}

@alloc(ManualScratch)
export function acOpfSolveKernel(
  s: DcOpfSolver,
  busTypes: i32*,
  vmInit: f64*,
  qLoadMvar: f64*,
  tol: f64,
  maxIter: i32,
  outPgMw: f64*,
  outVm: f64*,
  outVaRad: f64*
): AcOpfResult {
  let n: i32 = s.nBuses;
  let ng: i32 = s.nGen;
  let nbr: i32 = s.nBranches;
  let totalLoad: f64 = 0.0;
  unsafe {
    for (let i: i32 = 0; i < n; i += 1) totalLoad += s.pLoadMw[i];
  }

  let res: AcOpfResult = AcOpfResult {
    converged: false,
    iterations: 0,
    refLmp: 0.0,
    totalGenMw: 0.0,
    totalLoadMw: totalLoad,
    totalLossMw: 0.0,
    totalCost: 0.0,
    maxLoadingPct: 0.0,
    congestedBranches: 0,
  };

  let savedArena: usize = arenaMark();
  let savedPos: usize = scratchMark();
  unsafe {
    let refLmp: f64 = economicDispatchBisectionKernel(
      ng, s.pMinMw, s.pMaxMw, s.c1, s.c2, totalLoad * 1.02, outPgMw
    );
    let pf: PowerFlowSolver = powerFlowSolverNew(n, nbr, s.sbase);
    for (let i: i32 = 0; i < n; i += 1) {
      let bt: i32 = busTypes[i] if (busTypes as usize) != 0 else (0 if i == s.slackIdx else 2);
      let bEnum: BusType = BusType.Slack if bt == 0 else (BusType.Pv if bt == 1 else BusType.Pq);
      let v0: f64 = vmInit[i] if (vmInit as usize) != 0 else 1.0;
      let ql: f64 = qLoadMvar[i] if (qLoadMvar as usize) != 0 else 0.0;
      pf.setBus(i as BusId, bEnum, v0, 0.0, -s.pLoadMw[i], -ql);
    }
    for (let g: i32 = 0; g < ng; g += 1) {
      let bi: i32 = s.genBus[g];
      pf.pSpecMw[bi] += outPgMw[g];
    }
    for (let b: i32 = 0; b < nbr; b += 1) {
      if (s.status[b] == 0) continue;
      pf.setBranch(b as BranchId, s.fromBus[b] as BusId, s.toBus[b] as BusId, s.rPu[b], s.xPu[b], s.bChgPu[b], s.rateMva[b]);
    }
    pf.buildYbus();
    let pfRes: PowerFlowResult = pf.solveAcNewtonRaphson(tol, maxIter);

    let nbrU: usize = (nbr if nbr > 0 else 1) as usize;
    let pBr: f64* = scratchAlloc(nbrU * 8) as f64*;
    let qBr: f64* = scratchAlloc(nbrU * 8) as f64*;
    let lBr: f64* = scratchAlloc(nbrU * 8) as f64*;
    let lossMw: f64 = pf.computeBranchFlows(pBr, qBr, lBr);

    for (let i: i32 = 0; i < n; i += 1) {
      outVm[i] = pf.vm[i];
      outVaRad[i] = pf.va[i];
    }

    let maxLoadPct: f64 = 0.0;
    let congested: i32 = 0;
    for (let b: i32 = 0; b < nbr; b += 1) {
      if (s.status[b] == 0) continue;
      let sMva: f64 = sqrt(pBr[b] * pBr[b] + qBr[b] * qBr[b]);
      let pct: f64 = (sMva / s.rateMva[b]) * 100.0;
      if (pct > maxLoadPct) maxLoadPct = pct;
      if (pct >= 100.0 && s.rateMva[b] < 9000.0) congested += 1;
    }

    let totGen: f64 = 0.0;
    let totCost: f64 = 0.0;
    for (let g: i32 = 0; g < ng; g += 1) {
      let pg: f64 = outPgMw[g];
      totGen += pg;
      totCost += s.c0[g] + s.c1[g] * pg + s.c2[g] * pg * pg;
    }

    res.converged = pfRes.converged;
    res.iterations = pfRes.iterations;
    res.refLmp = refLmp;
    res.totalGenMw = totGen;
    res.totalLossMw = lossMw;
    res.totalCost = totCost;
    res.maxLoadingPct = maxLoadPct;
    res.congestedBranches = congested;
  }
  scratchReset(savedPos);
  arenaReset(savedArena);
  return res;
}
