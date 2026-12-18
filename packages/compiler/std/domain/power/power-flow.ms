// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-GC Power Systems & Grid Simulation Kernels:
// - PowerFlowSolver: AC Newton-Raphson & DC Power Flow with SoA Y-bus (dense + CSR)
// - DcOpfSolver & AcOpfResult: Economic Dispatch, PTDF/LODF & Thermal-Constrained DC-OPF / AC-OPF
// - EmtSolver: Dommel Trapezoidal Companion-Circuit Electromagnetic Transients Solver
// - ProtectionRelay: Mho / Quadrilateral Distance Protection (Zone1/2/3) & IEEE 1584 Arc-Flash
// - ReliabilityAnalyzer: Radial Distribution FMEA & IEEE 1366 SAIFI/SAIDI/CAIDI/ENS Indices

import { stdAlloc, stdArenaInit, stdArenaMark, stdArenaReset } from "../../alloc/arena";
import { ScratchPool } from "../../alloc/scratch-pool";
import { luFactorF64, luSolveF64 } from "../../linalg/linalg";
import { csrSolveLdltF64, csrSolveLuF64 } from "../../linalg/sparse_lu";
import { CsrMatrix, csrFromDense } from "../../math/sparse-matrix";
import {
  cosF64,
  fabs,
  fmax,
  fmin,
  log10F64,
  MATH_PI,
  MATH_TWO_PI,
  powF64,
  sinF64,
  sqrtF64,
} from "../../math/elementary";

// ============================================================================
// Type-Safe IDs & Domain Enums
// ============================================================================

export newtype BusId = i32;
export newtype BranchId = i32;
export newtype GenId = i32;
export newtype EmtNodeId = i32;
export newtype EmtBranchId = i32;
export newtype RelBranchId = i32;

export enum BusType {
  Slack = 0,
  Pv = 1,
  Pq = 2
}

export enum EmtBranchKind {
  Resistor = 0,
  Inductor = 1,
  Capacitor = 2,
  SeriesRl = 3,
  SeriesRlc = 4,
  ParallelRlc = 5,
  Switch = 6,
  BergeronLine = 7
}

export enum EmtSourceKind {
  Dc = 0,
  Cosine = 1,
  Step = 2
}

export enum DistanceCharacteristic {
  Mho = 0,
  Quadrilateral = 1
}

export enum DirectionalMode {
  Forward = 0,
  Reverse = 1,
  NonDirectional = 2
}

export enum DistanceZone {
  Zone1 = 0,
  Zone2 = 1,
  Zone3 = 2
}

export enum ElectrodeConfig {
  Vcb = 0,
  Vcbb = 1,
  Hcb = 2,
  Voa = 3,
  Hoa = 4
}

export enum PpeCategory {
  Cat1 = 1,
  Cat2 = 2,
  Cat3 = 3,
  Cat4 = 4,
  ExceedsCat4 = 5
}

export enum ProtDeviceKind {
  Breaker = 0,
  Recloser = 1,
  Fuse = 2,
  Sectionalizer = 3,
  Disconnect = 4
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

export struct PowerFlowSolver {
  nBuses: i32;
  nBranches: i32;
  sbase: f64;
  slackIdx: i32;

  // Bus SoA
  busType: ptr<i32>;
  vm: ptr<f64>;
  va: ptr<f64>;
  pSpecMw: ptr<f64>;
  qSpecMvar: ptr<f64>;
  gShuntPu: ptr<f64>;
  bShuntPu: ptr<f64>;
  qMinMvar: ptr<f64>;
  qMaxMvar: ptr<f64>;

  // Branch SoA
  fromBus: ptr<i32>;
  toBus: ptr<i32>;
  rPu: ptr<f64>;
  xPu: ptr<f64>;
  bChgPu: ptr<f64>;
  tapRatio: ptr<f64>;
  phaseShiftRad: ptr<f64>;
  rateMva: ptr<f64>;
  status: ptr<i32>;

  // Dense Y-bus = G + jB (nBuses x nBuses)
  gBus: ptr<f64>;
  bBus: ptr<f64>;

  // CSR Y-bus (populated on buildYbus)
  yRowPtr: ptr<i32>;
  yColIdx: ptr<i32>;
  yG: ptr<f64>;
  yB: ptr<f64>;
  yNnz: i32;

  create(pool: ptr<ScratchPool>, nBuses: i32, nBranches: i32, sbase: f64): ptr<PowerFlowSolver> {
    return powerFlowSolverNew(pool, nBuses, nBranches, sbase);
  }

  setBus(
    bus: BusId,
    btype: BusType,
    vmInit: f64,
    vaInitRad: f64,
    pSpecMw: f64,
    qSpecMvar: f64
  ): void {
    let idx: i32 = bus as i32;
    if (idx < 0 || idx >= this.nBuses) return;
    let bt: i32 = 2;
    switch (btype) {
      Slack => {
        bt = 0;
        this.slackIdx = idx;
      },
      Pv => { bt = 1; },
      Pq => { bt = 2; }
    }
    this.busType[idx] = bt;
    this.vm[idx] = vmInit if vmInit > 0.0 else 1.0;
    this.va[idx] = vaInitRad;
    this.pSpecMw[idx] = pSpecMw;
    this.qSpecMvar[idx] = qSpecMvar;
  }

  setBusShunt(bus: BusId, gShuntPu: f64, bShuntPu: f64): void {
    let idx: i32 = bus as i32;
    if (idx < 0 || idx >= this.nBuses) return;
    this.gShuntPu[idx] = gShuntPu;
    this.bShuntPu[idx] = bShuntPu;
  }

  setBusQLimits(bus: BusId, qMinMvar: f64, qMaxMvar: f64): void {
    let idx: i32 = bus as i32;
    if (idx < 0 || idx >= this.nBuses) return;
    this.qMinMvar[idx] = qMinMvar;
    this.qMaxMvar[idx] = qMaxMvar;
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

  setBranchTap(br: BranchId, tapRatio: f64, phaseShiftRad: f64): void {
    let idx: i32 = br as i32;
    if (idx < 0 || idx >= this.nBranches) return;
    this.tapRatio[idx] = tapRatio if tapRatio > 1.0e-6 else 1.0;
    this.phaseShiftRad[idx] = phaseShiftRad;
  }

  buildYbus(pool: ptr<ScratchPool>): void {
    pfBuildYbusKernel(this, pool);
  }

  solveDc(pool: ptr<ScratchPool>, outFlowsMw: ptr<f64>): bool {
    return pfSolveDcKernel(this, pool, outFlowsMw);
  }

  solveAcNewtonRaphson(pool: ptr<ScratchPool>, tol: f64, maxIter: i32): PowerFlowResult {
    return pfSolveAcNrKernel(this, pool, tol, maxIter);
  }

  computeBranchFlows(outPMw: ptr<f64>, outQMvar: ptr<f64>, outLossMw: ptr<f64>): f64 {
    return pfBranchFlowsKernel(this, outPMw, outQMvar, outLossMw);
  }
}

export function powerFlowSolverNew(
  pool: ptr<ScratchPool>,
  nBuses: i32,
  nBranches: i32,
  sbase: f64
): ptr<PowerFlowSolver> {
  let pf: ptr<PowerFlowSolver> = pool.allocBytes(sizeof(PowerFlowSolver) as i32) as ptr<PowerFlowSolver>;
  let nb: i32 = nBuses if nBuses > 0 else 1;
  let nbr: i32 = nBranches if nBranches > 0 else 1;
  pf.nBuses = nBuses;
  pf.nBranches = nBranches;
  pf.sbase = sbase if sbase > 0.0 else 100.0;
  pf.slackIdx = 0;

  pf.busType = pool.allocI32(nb);
  pf.vm = pool.allocF64(nb);
  pf.va = pool.allocF64(nb);
  pf.pSpecMw = pool.allocF64(nb);
  pf.qSpecMvar = pool.allocF64(nb);
  pf.gShuntPu = pool.allocF64(nb);
  pf.bShuntPu = pool.allocF64(nb);
  pf.qMinMvar = pool.allocF64(nb);
  pf.qMaxMvar = pool.allocF64(nb);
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

  pf.fromBus = pool.allocI32(nbr);
  pf.toBus = pool.allocI32(nbr);
  pf.rPu = pool.allocF64(nbr);
  pf.xPu = pool.allocF64(nbr);
  pf.bChgPu = pool.allocF64(nbr);
  pf.tapRatio = pool.allocF64(nbr);
  pf.phaseShiftRad = pool.allocF64(nbr);
  pf.rateMva = pool.allocF64(nbr);
  pf.status = pool.allocI32(nbr);
  for (let k: i32 = 0; k < nbr; k += 1) {
    pf.tapRatio[k] = 1.0;
    pf.phaseShiftRad[k] = 0.0;
    pf.rateMva[k] = 9999.0;
    pf.status[k] = 0;
  }

  if (nb <= 256) {
    pf.gBus = pool.allocF64(nb * nb);
    pf.bBus = pool.allocF64(nb * nb);
  } else {
    pf.gBus = 0 as ptr<f64>;
    pf.bBus = 0 as ptr<f64>;
  }
  pf.yRowPtr = pool.allocI32(nb + 1);
  pf.yColIdx = pool.allocI32(1);
  pf.yG = pool.allocF64(1);
  pf.yB = pool.allocF64(1);
  pf.yNnz = 0;
  return pf;
}

@no_gc
export function pfBuildYbusDenseKernel(pf: ptr<PowerFlowSolver>): i32 {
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
    let cPhi: f64 = cosF64(phi);
    let sPhi: f64 = sinF64(phi);
    let tap2: f64 = tap * tap;

    // Off-diagonal Y_ft = -y_s / (tap * e^{-j phi}) = -(gs + j bs)*(cPhi + j sPhi)/tap
    let gFt: f64 = -(gs * cPhi - bs * sPhi) / tap;
    let bFt: f64 = -(gs * sPhi + bs * cPhi) / tap;
    // Y_tf = -y_s / (tap * e^{+j phi}) = -(gs + j bs)*(cPhi - j sPhi)/tap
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
    if (fabs(pf.gBus[i]) > 1.0e-14 || fabs(pf.bBus[i]) > 1.0e-14) {
      nnz += 1;
    }
  }
  pf.yNnz = nnz;
  return nnz;
}

export function pfBuildYbusCsrDirectKernel(pf: ptr<PowerFlowSolver>, pool: ptr<ScratchPool>): void {
  let n: i32 = pf.nBuses;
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
  pf.yColIdx = pool.allocI32(cap);
  pf.yG = pool.allocF64(cap);
  pf.yB = pool.allocF64(cap);

  with (pool.scope()) {
    let diagG: ptr<f64> = pool.allocF64(n);
    let diagB: ptr<f64> = pool.allocF64(n);
    let rowCounts: ptr<i32> = pool.allocI32(n);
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
    let writePos: ptr<i32> = pool.allocI32(n);
    for (let i: i32 = 0; i < n; i += 1) {
      pf.yRowPtr[i] = acc;
      writePos[i] = acc;
      acc += rowCounts[i];
    }
    pf.yRowPtr[n] = acc;

    let tmpCol: ptr<i32> = pool.allocI32(cap);
    let tmpG: ptr<f64> = pool.allocF64(cap);
    let tmpB: ptr<f64> = pool.allocF64(cap);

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
      let cPhi: f64 = cosF64(phi);
      let sPhi: f64 = sinF64(phi);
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

    // Sort & merge duplicate columns per row into pf.yColIdx, pf.yG, pf.yB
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
        if (fabs(sumG) > 1.0e-14 || fabs(sumB) > 1.0e-14) {
          pf.yColIdx[outK] = col;
          pf.yG[outK] = sumG;
          pf.yB[outK] = sumB;
          outK += 1;
        }
      }
    }
    pf.yRowPtr[n] = outK;
    pf.yNnz = outK;
  }
}

export function pfBuildYbusKernel(pf: ptr<PowerFlowSolver>, pool: ptr<ScratchPool>): void {
  let n: i32 = pf.nBuses;
  if (n > 256 || (pf.gBus as usize) == 0 || (pf.bBus as usize) == 0) {
    pfBuildYbusCsrDirectKernel(pf, pool);
    return;
  }
  let nnz: i32 = pfBuildYbusDenseKernel(pf);
  let cap: i32 = nnz if nnz > 0 else 1;
  pf.yColIdx = pool.allocI32(cap);
  pf.yG = pool.allocF64(cap);
  pf.yB = pool.allocF64(cap);

  let k: i32 = 0;
  for (let r: i32 = 0; r < n; r += 1) {
    pf.yRowPtr[r] = k;
    for (let c: i32 = 0; c < n; c += 1) {
      let idx: i32 = r * n + c;
      let g: f64 = pf.gBus[idx];
      let b: f64 = pf.bBus[idx];
      if (fabs(g) > 1.0e-14 || fabs(b) > 1.0e-14) {
        pf.yColIdx[k] = c;
        pf.yG[k] = g;
        pf.yB[k] = b;
        k += 1;
      }
    }
  }
  pf.yRowPtr[n] = k;
}

@no_gc
export function pfSolveDcKernelImpl(
  pf: ptr<PowerFlowSolver>,
  bRed: ptr<f64>,
  rhs: ptr<f64>,
  sol: ptr<f64>,
  piv: ptr<i32>,
  busMap: ptr<i32>,
  outFlowsMw: ptr<f64>
): bool {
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
    let x: f64 = pf.xPu[k] if fabs(pf.xPu[k]) > 1.0e-6 else 0.01;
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

  if (!luFactorF64(nRed, bRed, piv)) return false;
  luSolveF64(nRed, bRed, piv, rhs, sol);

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
      let x: f64 = pf.xPu[k] if fabs(pf.xPu[k]) > 1.0e-6 else 0.01;
      outFlowsMw[k] = (1.0 / x) * pf.sbase * (pf.va[f] - pf.va[t]);
    }
  }
  return true;
}

export function pfSolveDcKernel(pf: ptr<PowerFlowSolver>, pool: ptr<ScratchPool>, outFlowsMw: ptr<f64>): bool {
  let n: i32 = pf.nBuses;
  let nRed: i32 = n - 1 if n > 1 else 1;
  let ok: bool = false;
  with (pool.scope()) {
    let bRed: ptr<f64> = pool.allocF64(nRed * nRed);
    let rhs: ptr<f64> = pool.allocF64(nRed);
    let sol: ptr<f64> = pool.allocF64(nRed);
    let piv: ptr<i32> = pool.allocI32(nRed);
    let busMap: ptr<i32> = pool.allocI32(n if n > 0 else 1);
    ok = pfSolveDcKernelImpl(pf, bRed, rhs, sol, piv, busMap, outFlowsMw);
  }
  return ok;
}

@no_gc
export function pfBranchFlowsKernel(
  pf: ptr<PowerFlowSolver>,
  outPMw: ptr<f64>,
  outQMvar: ptr<f64>,
  outLossMw: ptr<f64>
): f64 {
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
    let cosTh: f64 = cosF64(thFt);
    let sinTh: f64 = sinF64(thFt);

    let pFrom: f64 = (vf * vf * g - vf * vt * (g * cosTh + b * sinTh)) * sbase;
    let qFrom: f64 = (-vf * vf * (b + bHalf) - vf * vt * (g * sinTh - b * cosTh)) * sbase;

    let thTf: f64 = -thFt;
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

@no_gc
export function pfSolveAcNrKernelImpl(
  pf: ptr<PowerFlowSolver>,
  tol: f64,
  maxIter: i32,
  nonSlack: ptr<i32>,
  pqBuses: ptr<i32>,
  pCalc: ptr<f64>,
  qCalc: ptr<f64>,
  jac: ptr<f64>,
  rhs: ptr<f64>,
  dx: ptr<f64>,
  piv: ptr<i32>
): PowerFlowResult {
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
      totalLossMw: pfBranchFlowsKernel(pf, 0 as ptr<f64>, 0 as ptr<f64>, 0 as ptr<f64>)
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
          let cTh: f64 = cosF64(th);
          let sTh: f64 = sinF64(th);
          pc += vi * vk * (g * cTh + b * sTh);
          qc += vi * vk * (g * sTh - b * cTh);
        }
      } else {
        for (let k: i32 = 0; k < n; k += 1) {
          let vk: f64 = pf.vm[k];
          let th: f64 = vai - pf.va[k];
          let g: f64 = pf.gBus[i * n + k];
          let b: f64 = pf.bBus[i * n + k];
          let cTh: f64 = cosF64(th);
          let sTh: f64 = sinF64(th);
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
      let am: f64 = fabs(misP);
      if (am > maxMis) maxMis = am;
    }
    for (let r: i32 = 0; r < nPq; r += 1) {
      let i: i32 = pqBuses[r];
      let misQ: f64 = (pf.qSpecMvar[i] / sbase) - qCalc[i];
      rhs[nNonSlack + r] = misQ;
      let am: f64 = fabs(misQ);
      if (am > maxMis) maxMis = am;
    }

    if (maxMis <= tol) {
      converged = true;
      break;
    }

    // Assemble polar Newton-Raphson Jacobian:
    // J = [ J1 (dP/dVa)   J2 (dP/dVm) ]
    //     [ J3 (dQ/dVa)   J4 (dQ/dVm) ]
    if (hasCsr && (dim > 64 || (jac as usize) == 0)) {
      stdArenaInit(32);
      let jMark: usize = stdArenaMark();
      let angIdx: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
      let vmIdx: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
      for (let i: i32 = 0; i < n; i += 1) {
        angIdx[i] = -1;
        vmIdx[i] = -1;
      }
      for (let r: i32 = 0; r < nNonSlack; r += 1) angIdx[nonSlack[r]] = r;
      for (let r: i32 = 0; r < nPq; r += 1) vmIdx[pqBuses[r]] = r;

      let maxJnz: i32 = 4 * pf.yNnz + 4;
      let jPtr: usize = stdAlloc(sizeof(CsrMatrix));
      let jMat: CsrMatrix = (jPtr as CsrMatrix);
      jMat.rows = dim;
      jMat.cols = dim;
      jMat.rowPtr = stdAlloc((dim + 1) * 4);
      jMat.colIdx = stdAlloc(maxJnz * 4);
      jMat.valsPtr = stdAlloc(maxJnz * 8);
      let jRowPtr: ptr<i32> = jMat.rowPtr as ptr<i32>;
      let jColIdx: ptr<i32> = jMat.colIdx as ptr<i32>;
      let jVals: ptr<f64> = jMat.valsPtr as ptr<f64>;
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
        jRowPtr[r] = jNnz;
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
              val = vi * vk * (pf.yG[idx] * sinF64(th) - pf.yB[idx] * cosF64(th));
            }
            if (fabs(val) > 1.0e-15 || k == i) {
              jColIdx[jNnz] = ak;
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
              val = vi * (pf.yG[idx] * cosF64(th) + pf.yB[idx] * sinF64(th));
            }
            if (fabs(val) > 1.0e-15 || k == i) {
              jColIdx[jNnz] = nNonSlack + vmk;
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
        jRowPtr[nNonSlack + r] = jNnz;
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
              val = -vi * vk * (pf.yG[idx] * cosF64(th) + pf.yB[idx] * sinF64(th));
            }
            if (fabs(val) > 1.0e-15 || k == i) {
              jColIdx[jNnz] = ak;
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
              val = vi * (pf.yG[idx] * sinF64(th) - pf.yB[idx] * cosF64(th));
            }
            if (fabs(val) > 1.0e-15 || k == i) {
              jColIdx[jNnz] = nNonSlack + vmk;
              jVals[jNnz] = val;
              jNnz += 1;
            }
          }
        }
      }

      jRowPtr[dim] = jNnz;
      jMat.nnz = jNnz;
      let solved: bool = csrSolveLuF64(jPtr, rhs, dx);
      stdArenaReset(jMark);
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
            jac[r * dim + c] = vi * vk * (g * sinF64(th) - b * cosF64(th));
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
            jac[r * dim + nNonSlack + c] = vi * (g * cosF64(th) + b * sinF64(th));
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
            jac[rowQ * dim + c] = -vi * vk * (g * cosF64(th) + b * sinF64(th));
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
            jac[rowQ * dim + nNonSlack + c] = vi * (g * sinF64(th) - b * cosF64(th));
          }
        }
      }

      if (dim > 64) {
        let jCsr: usize = csrFromDense(dim, dim, jac, 1.0e-15);
        if (!csrSolveLuF64(jCsr, rhs, dx)) break;
      } else {
        if (!luFactorF64(dim, jac, piv)) break;
        luSolveF64(dim, jac, piv, rhs, dx);
      }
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

  let lossMw: f64 = pfBranchFlowsKernel(pf, 0 as ptr<f64>, 0 as ptr<f64>, 0 as ptr<f64>);
  return PowerFlowResult {
    converged: converged,
    iterations: iters,
    maxMismatchPu: maxMis,
    totalLossMw: lossMw
  };
}

export function pfSolveAcNrKernel(
  pf: ptr<PowerFlowSolver>,
  pool: ptr<ScratchPool>,
  tol: f64,
  maxIter: i32
): PowerFlowResult {
  if (pf.yNnz == 0 && (pf.nBranches > 0 || pf.nBuses > 256)) {
    pfBuildYbusKernel(pf, pool);
  }
  let n: i32 = pf.nBuses;
  let maxDim: i32 = 2 * n if 2 * n > 1 else 1;
  let res: PowerFlowResult = PowerFlowResult {
    converged: false,
    iterations: 0,
    maxMismatchPu: 0.0,
    totalLossMw: 0.0
  };
  with (pool.scope()) {
    let nonSlack: ptr<i32> = pool.allocI32(n if n > 0 else 1);
    let pqBuses: ptr<i32> = pool.allocI32(n if n > 0 else 1);
    let pCalc: ptr<f64> = pool.allocF64(n if n > 0 else 1);
    let qCalc: ptr<f64> = pool.allocF64(n if n > 0 else 1);
    let jac: ptr<f64> = pool.allocF64(maxDim * maxDim) if maxDim <= 64 else (0 as ptr<f64>);
    let rhs: ptr<f64> = pool.allocF64(maxDim);
    let dx: ptr<f64> = pool.allocF64(maxDim);
    let piv: ptr<i32> = pool.allocI32(maxDim);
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

export struct DcOpfSolver {
  nBuses: i32;
  nGen: i32;
  nBranches: i32;
  sbase: f64;
  slackIdx: i32;

  // Bus loads
  pLoadMw: ptr<f64>;

  // Generator SoA
  genBus: ptr<i32>;
  pMinMw: ptr<f64>;
  pMaxMw: ptr<f64>;
  c0: ptr<f64>;
  c1: ptr<f64>;
  c2: ptr<f64>;

  // Branch SoA
  fromBus: ptr<i32>;
  toBus: ptr<i32>;
  rPu: ptr<f64>;
  xPu: ptr<f64>;
  bChgPu: ptr<f64>;
  rateMva: ptr<f64>;
  status: ptr<i32>;

  create(pool: ptr<ScratchPool>, nBuses: i32, nGen: i32, nBranches: i32, sbase: f64): ptr<DcOpfSolver> {
    return dcOpfSolverNew(pool, nBuses, nGen, nBranches, sbase);
  }

  setSlackBus(bus: BusId): void {
    let idx: i32 = bus as i32;
    if (idx >= 0 && idx < this.nBuses) this.slackIdx = idx;
  }

  setBusLoad(bus: BusId, loadMw: f64): void {
    let idx: i32 = bus as i32;
    if (idx >= 0 && idx < this.nBuses) this.pLoadMw[idx] = loadMw;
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
    let idx: i32 = g as i32;
    if (idx < 0 || idx >= this.nGen) return;
    this.genBus[idx] = bus as i32;
    this.pMinMw[idx] = pMinMw;
    this.pMaxMw[idx] = pMaxMw;
    this.c0[idx] = c0;
    this.c1[idx] = c1;
    this.c2[idx] = c2;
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

  solveEconomicDispatch(targetMw: f64, outPgMw: ptr<f64>): f64 {
    return economicDispatchBisectionKernel(this.nGen, this.pMinMw, this.pMaxMw, this.c1, this.c2, targetMw, outPgMw);
  }

  solveDcOpf(
    pool: ptr<ScratchPool>,
    enforceLimits: bool,
    maxIter: i32,
    outPgMw: ptr<f64>,
    outThetaRad: ptr<f64>,
    outFlowsMw: ptr<f64>,
    outBusLmps: ptr<f64>
  ): DcOpfResult {
    return dcOpfSolveKernel(this, pool, enforceLimits, maxIter, outPgMw, outThetaRad, outFlowsMw, outBusLmps);
  }

  solveAcOpf(
    pool: ptr<ScratchPool>,
    busTypes: ptr<i32>,
    vmInit: ptr<f64>,
    qLoadMvar: ptr<f64>,
    tol: f64,
    maxIter: i32,
    outPgMw: ptr<f64>,
    outVm: ptr<f64>,
    outVaRad: ptr<f64>
  ): AcOpfResult {
    return acOpfSolveKernel(this, pool, busTypes, vmInit, qLoadMvar, tol, maxIter, outPgMw, outVm, outVaRad);
  }
}

export function dcOpfSolverNew(
  pool: ptr<ScratchPool>,
  nBuses: i32,
  nGen: i32,
  nBranches: i32,
  sbase: f64
): ptr<DcOpfSolver> {
  let s: ptr<DcOpfSolver> = pool.allocBytes(sizeof(DcOpfSolver) as i32) as ptr<DcOpfSolver>;
  let nb: i32 = nBuses if nBuses > 0 else 1;
  let ng: i32 = nGen if nGen > 0 else 1;
  let nbr: i32 = nBranches if nBranches > 0 else 1;
  s.nBuses = nBuses;
  s.nGen = nGen;
  s.nBranches = nBranches;
  s.sbase = sbase if sbase > 0.0 else 100.0;
  s.slackIdx = 0;

  s.pLoadMw = pool.allocF64(nb);
  for (let i: i32 = 0; i < nb; i += 1) s.pLoadMw[i] = 0.0;

  s.genBus = pool.allocI32(ng);
  s.pMinMw = pool.allocF64(ng);
  s.pMaxMw = pool.allocF64(ng);
  s.c0 = pool.allocF64(ng);
  s.c1 = pool.allocF64(ng);
  s.c2 = pool.allocF64(ng);
  for (let g: i32 = 0; g < ng; g += 1) {
    s.genBus[g] = 0;
    s.pMinMw[g] = 0.0;
    s.pMaxMw[g] = 100.0;
    s.c0[g] = 0.0;
    s.c1[g] = 20.0;
    s.c2[g] = 0.01;
  }

  s.fromBus = pool.allocI32(nbr);
  s.toBus = pool.allocI32(nbr);
  s.rPu = pool.allocF64(nbr);
  s.xPu = pool.allocF64(nbr);
  s.bChgPu = pool.allocF64(nbr);
  s.rateMva = pool.allocF64(nbr);
  s.status = pool.allocI32(nbr);
  for (let b: i32 = 0; b < nbr; b += 1) {
    s.rPu[b] = 0.0;
    s.xPu[b] = 0.1;
    s.bChgPu[b] = 0.0;
    s.rateMva[b] = 9999.0;
    s.status[b] = 0;
  }
  return s;
}

@no_gc
export function economicDispatchBisectionKernel(
  nGen: i32,
  pMinMw: ptr<f64>,
  pMaxMw: ptr<f64>,
  c1: ptr<f64>,
  c2: ptr<f64>,
  targetMw: f64,
  outPgMw: ptr<f64>
): f64 {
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

@no_gc
export function dcOpfDispatchWeighted(
  nGen: i32,
  pMinMw: ptr<f64>,
  pMaxMw: ptr<f64>,
  qEff: ptr<f64>,
  cEff: ptr<f64>,
  targetMw: f64,
  outPgMw: ptr<f64>
): f64 {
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

@no_gc
export function dcOpfSolveKernelImpl(
  s: ptr<DcOpfSolver>,
  enforceLimits: bool,
  maxIter: i32,
  bRed: ptr<f64>,
  piv: ptr<i32>,
  busMap: ptr<i32>,
  eUnit: ptr<f64>,
  xCol: ptr<f64>,
  xBus: ptr<f64>,
  ptdf: ptr<f64>,
  qBase: ptr<f64>,
  qEff: ptr<f64>,
  cEff: ptr<f64>,
  pInj: ptr<f64>,
  outPgMw: ptr<f64>,
  outThetaRad: ptr<f64>,
  outFlowsMw: ptr<f64>,
  outBusLmps: ptr<f64>
): DcOpfResult {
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
    let x: f64 = s.xPu[k] if fabs(s.xPu[k]) > 1.0e-5 else 0.01;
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

  if (nRed > 0 && luFactorF64(nRed, bRed, piv)) {
    for (let c: i32 = 0; c < nRed; c += 1) {
      for (let r: i32 = 0; r < nRed; r += 1) eUnit[r] = 1.0 if r == c else 0.0;
      luSolveF64(nRed, bRed, piv, eUnit, xCol);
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
    let x: f64 = s.xPu[b] if fabs(s.xPu[b]) > 1.0e-5 else 0.01;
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
      let x: f64 = s.xPu[b] if fabs(s.xPu[b]) > 1.0e-5 else 0.01;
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
      let over: f64 = fabs(flow) - s.rateMva[b];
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
    let loading: f64 = (fabs(flow) / s.rateMva[b]) * 100.0;
    if (loading >= 99.0) {
      congested += 1;
      let shadow: f64 = (fabs(flow) - 0.99 * s.rateMva[b]) * 10.0;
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
    feasible: fabs(totGen - totalLoad) <= 1.0 + 1.0e-3 * fabs(totalLoad),
    iterations: iters,
    systemLmp: sysLmp,
    totalGenMw: totGen,
    totalLoadMw: totalLoad,
    totalCost: totCost,
    congestedCount: congested
  };
}

export function dcOpfSolveKernel(
  s: ptr<DcOpfSolver>,
  pool: ptr<ScratchPool>,
  enforceLimits: bool,
  maxIter: i32,
  outPgMw: ptr<f64>,
  outThetaRad: ptr<f64>,
  outFlowsMw: ptr<f64>,
  outBusLmps: ptr<f64>
): DcOpfResult {
  let n: i32 = s.nBuses if s.nBuses > 0 else 1;
  let ng: i32 = s.nGen if s.nGen > 0 else 1;
  let nbr: i32 = s.nBranches if s.nBranches > 0 else 1;
  let nRed: i32 = n - 1 if n > 1 else 1;
  let res: DcOpfResult = DcOpfResult {
    feasible: false,
    iterations: 0,
    systemLmp: 0.0,
    totalGenMw: 0.0,
    totalLoadMw: 0.0,
    totalCost: 0.0,
    congestedCount: 0
  };
  with (pool.scope()) {
    let bRed: ptr<f64> = pool.allocF64(nRed * nRed);
    let piv: ptr<i32> = pool.allocI32(nRed);
    let busMap: ptr<i32> = pool.allocI32(n);
    let eUnit: ptr<f64> = pool.allocF64(nRed);
    let xCol: ptr<f64> = pool.allocF64(nRed);
    let xBus: ptr<f64> = pool.allocF64(n * n);
    let ptdf: ptr<f64> = pool.allocF64(nbr * n);
    let qBase: ptr<f64> = pool.allocF64(ng);
    let qEff: ptr<f64> = pool.allocF64(ng);
    let cEff: ptr<f64> = pool.allocF64(ng);
    let pInj: ptr<f64> = pool.allocF64(n);
    res = dcOpfSolveKernelImpl(
      s, enforceLimits, maxIter,
      bRed, piv, busMap, eUnit, xCol, xBus, ptdf, qBase, qEff, cEff, pInj,
      outPgMw, outThetaRad, outFlowsMw, outBusLmps
    );
  }
  return res;
}

export function acOpfSolveKernel(
  s: ptr<DcOpfSolver>,
  pool: ptr<ScratchPool>,
  busTypes: ptr<i32>,
  vmInit: ptr<f64>,
  qLoadMvar: ptr<f64>,
  tol: f64,
  maxIter: i32,
  outPgMw: ptr<f64>,
  outVm: ptr<f64>,
  outVaRad: ptr<f64>
): AcOpfResult {
  let n: i32 = s.nBuses;
  let ng: i32 = s.nGen;
  let nbr: i32 = s.nBranches;
  let totalLoad: f64 = 0.0;
  for (let i: i32 = 0; i < n; i += 1) totalLoad += s.pLoadMw[i];

  let res: AcOpfResult = AcOpfResult {
    converged: false,
    iterations: 0,
    refLmp: 0.0,
    totalGenMw: 0.0,
    totalLoadMw: totalLoad,
    totalLossMw: 0.0,
    totalCost: 0.0,
    maxLoadingPct: 0.0,
    congestedBranches: 0
  };

  with (pool.scope()) {
    let refLmp: f64 = economicDispatchBisectionKernel(
      ng, s.pMinMw, s.pMaxMw, s.c1, s.c2, totalLoad * 1.02, outPgMw
    );
    let pf: ptr<PowerFlowSolver> = powerFlowSolverNew(pool, n, nbr, s.sbase);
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
    pf.buildYbus(pool);
    let pfRes: PowerFlowResult = pf.solveAcNewtonRaphson(pool, tol, maxIter);

    let pBr: ptr<f64> = pool.allocF64(nbr if nbr > 0 else 1);
    let qBr: ptr<f64> = pool.allocF64(nbr if nbr > 0 else 1);
    let lBr: ptr<f64> = pool.allocF64(nbr if nbr > 0 else 1);
    let lossMw: f64 = pf.computeBranchFlows(pBr, qBr, lBr);

    for (let i: i32 = 0; i < n; i += 1) {
      outVm[i] = pf.vm[i];
      outVaRad[i] = pf.va[i];
    }

    let maxLoadPct: f64 = 0.0;
    let congested: i32 = 0;
    for (let b: i32 = 0; b < nbr; b += 1) {
      if (s.status[b] == 0) continue;
      let sMva: f64 = sqrtF64(pBr[b] * pBr[b] + qBr[b] * qBr[b]);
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
  return res;
}

