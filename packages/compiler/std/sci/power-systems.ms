// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-GC Power Systems & Grid Simulation Kernels:
// - PowerFlowSolver: AC Newton-Raphson & DC Power Flow with SoA Y-bus (dense + CSR)
// - DcOpfSolver & AcOpfResult: Economic Dispatch, PTDF/LODF & Thermal-Constrained DC-OPF / AC-OPF
// - EmtSolver: Dommel Trapezoidal Companion-Circuit Electromagnetic Transients Solver
// - ProtectionRelay: Mho / Quadrilateral Distance Protection (Zone1/2/3) & IEEE 1584 Arc-Flash
// - ReliabilityAnalyzer: Radial Distribution FMEA & IEEE 1366 SAIFI/SAIDI/CAIDI/ENS Indices

import { stdAlloc, stdArenaInit, stdArenaMark, stdArenaReset } from "../alloc/arena";
import { ScratchPool } from "../alloc/scratch-pool";
import { luFactorF64, luSolveF64 } from "../linalg/linalg";
import { csrSolveLdltF64, csrSolveLuF64 } from "../linalg/sparse_lu";
import { CsrMatrix, csrFromDense } from "../math/sparse-matrix";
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
} from "../math/elementary";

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

  fn create(pool: ptr<ScratchPool>, nBuses: i32, nBranches: i32, sbase: f64): ptr<PowerFlowSolver> {
    return powerFlowSolverNew(pool, nBuses, nBranches, sbase);
  }

  fn setBus(
    self: ptr<PowerFlowSolver>,
    bus: BusId,
    btype: BusType,
    vmInit: f64,
    vaInitRad: f64,
    pSpecMw: f64,
    qSpecMvar: f64
  ): void {
    let idx: i32 = bus as i32;
    if (idx < 0 || idx >= self.nBuses) return;
    let bt: i32 = 2;
    match (btype) {
      Slack => {
        bt = 0;
        self.slackIdx = idx;
      },
      Pv => { bt = 1; },
      Pq => { bt = 2; }
    }
    self.busType[idx] = bt;
    self.vm[idx] = vmInit > 0.0 ? vmInit : 1.0;
    self.va[idx] = vaInitRad;
    self.pSpecMw[idx] = pSpecMw;
    self.qSpecMvar[idx] = qSpecMvar;
  }

  fn setBusShunt(self: ptr<PowerFlowSolver>, bus: BusId, gShuntPu: f64, bShuntPu: f64): void {
    let idx: i32 = bus as i32;
    if (idx < 0 || idx >= self.nBuses) return;
    self.gShuntPu[idx] = gShuntPu;
    self.bShuntPu[idx] = bShuntPu;
  }

  fn setBusQLimits(self: ptr<PowerFlowSolver>, bus: BusId, qMinMvar: f64, qMaxMvar: f64): void {
    let idx: i32 = bus as i32;
    if (idx < 0 || idx >= self.nBuses) return;
    self.qMinMvar[idx] = qMinMvar;
    self.qMaxMvar[idx] = qMaxMvar;
  }

  fn setBranch(
    self: ptr<PowerFlowSolver>,
    br: BranchId,
    srcBus: BusId,
    dstBus: BusId,
    rPu: f64,
    xPu: f64,
    bChgPu: f64,
    rateMva: f64
  ): void {
    let idx: i32 = br as i32;
    if (idx < 0 || idx >= self.nBranches) return;
    self.fromBus[idx] = srcBus as i32;
    self.toBus[idx] = dstBus as i32;
    self.rPu[idx] = rPu;
    self.xPu[idx] = xPu;
    self.bChgPu[idx] = bChgPu;
    self.tapRatio[idx] = 1.0;
    self.phaseShiftRad[idx] = 0.0;
    self.rateMva[idx] = rateMva > 0.0 ? rateMva : 9999.0;
    self.status[idx] = 1;
  }

  fn setBranchTap(self: ptr<PowerFlowSolver>, br: BranchId, tapRatio: f64, phaseShiftRad: f64): void {
    let idx: i32 = br as i32;
    if (idx < 0 || idx >= self.nBranches) return;
    self.tapRatio[idx] = tapRatio > 1.0e-6 ? tapRatio : 1.0;
    self.phaseShiftRad[idx] = phaseShiftRad;
  }

  fn buildYbus(self: ptr<PowerFlowSolver>, pool: ptr<ScratchPool>): void {
    pfBuildYbusKernel(self, pool);
  }

  fn solveDc(self: ptr<PowerFlowSolver>, pool: ptr<ScratchPool>, outFlowsMw: ptr<f64>): bool {
    return pfSolveDcKernel(self, pool, outFlowsMw);
  }

  fn solveAcNewtonRaphson(self: ptr<PowerFlowSolver>, pool: ptr<ScratchPool>, tol: f64, maxIter: i32): PowerFlowResult {
    return pfSolveAcNrKernel(self, pool, tol, maxIter);
  }

  fn computeBranchFlows(self: ptr<PowerFlowSolver>, outPMw: ptr<f64>, outQMvar: ptr<f64>, outLossMw: ptr<f64>): f64 {
    return pfBranchFlowsKernel(self, outPMw, outQMvar, outLossMw);
  }
}

export fn powerFlowSolverNew(
  pool: ptr<ScratchPool>,
  nBuses: i32,
  nBranches: i32,
  sbase: f64
): ptr<PowerFlowSolver> {
  let pf: ptr<PowerFlowSolver> = pool.allocBytes(sizeof(PowerFlowSolver) as i32) as ptr<PowerFlowSolver>;
  let nb: i32 = nBuses > 0 ? nBuses : 1;
  let nbr: i32 = nBranches > 0 ? nBranches : 1;
  pf.nBuses = nBuses;
  pf.nBranches = nBranches;
  pf.sbase = sbase > 0.0 ? sbase : 100.0;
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
export fn pfBuildYbusDenseKernel(pf: ptr<PowerFlowSolver>): i32 {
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

export fn pfBuildYbusCsrDirectKernel(pf: ptr<PowerFlowSolver>, pool: ptr<ScratchPool>): void {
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
  let cap: i32 = rawTotal > 0 ? rawTotal : 1;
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

export fn pfBuildYbusKernel(pf: ptr<PowerFlowSolver>, pool: ptr<ScratchPool>): void {
  let n: i32 = pf.nBuses;
  if (n > 256 || (pf.gBus as usize) == 0 || (pf.bBus as usize) == 0) {
    pfBuildYbusCsrDirectKernel(pf, pool);
    return;
  }
  let nnz: i32 = pfBuildYbusDenseKernel(pf);
  let cap: i32 = nnz > 0 ? nnz : 1;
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
export fn pfSolveDcKernelImpl(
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
    let x: f64 = fabs(pf.xPu[k]) > 1.0e-6 ? pf.xPu[k] : 0.01;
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
    pf.va[i] = ri >= 0 ? sol[ri] : 0.0;
  }

  if ((outFlowsMw as usize) != 0) {
    for (let k: i32 = 0; k < pf.nBranches; k += 1) {
      if (pf.status[k] == 0) {
        outFlowsMw[k] = 0.0;
        continue;
      }
      let f: i32 = pf.fromBus[k];
      let t: i32 = pf.toBus[k];
      let x: f64 = fabs(pf.xPu[k]) > 1.0e-6 ? pf.xPu[k] : 0.01;
      outFlowsMw[k] = (1.0 / x) * pf.sbase * (pf.va[f] - pf.va[t]);
    }
  }
  return true;
}

export fn pfSolveDcKernel(pf: ptr<PowerFlowSolver>, pool: ptr<ScratchPool>, outFlowsMw: ptr<f64>): bool {
  let n: i32 = pf.nBuses;
  let nRed: i32 = n > 1 ? n - 1 : 1;
  let ok: bool = false;
  with (pool.scope()) {
    let bRed: ptr<f64> = pool.allocF64(nRed * nRed);
    let rhs: ptr<f64> = pool.allocF64(nRed);
    let sol: ptr<f64> = pool.allocF64(nRed);
    let piv: ptr<i32> = pool.allocI32(nRed);
    let busMap: ptr<i32> = pool.allocI32(n > 0 ? n : 1);
    ok = pfSolveDcKernelImpl(pf, bRed, rhs, sol, piv, busMap, outFlowsMw);
  }
  return ok;
}

@no_gc
export fn pfBranchFlowsKernel(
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
export fn pfSolveAcNrKernelImpl(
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
      let jMat: CsrMatrix = changetype<CsrMatrix>(jPtr);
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

export fn pfSolveAcNrKernel(
  pf: ptr<PowerFlowSolver>,
  pool: ptr<ScratchPool>,
  tol: f64,
  maxIter: i32
): PowerFlowResult {
  if (pf.yNnz == 0 && (pf.nBranches > 0 || pf.nBuses > 256)) {
    pfBuildYbusKernel(pf, pool);
  }
  let n: i32 = pf.nBuses;
  let maxDim: i32 = 2 * n > 1 ? 2 * n : 1;
  let res: PowerFlowResult = PowerFlowResult {
    converged: false,
    iterations: 0,
    maxMismatchPu: 0.0,
    totalLossMw: 0.0
  };
  with (pool.scope()) {
    let nonSlack: ptr<i32> = pool.allocI32(n > 0 ? n : 1);
    let pqBuses: ptr<i32> = pool.allocI32(n > 0 ? n : 1);
    let pCalc: ptr<f64> = pool.allocF64(n > 0 ? n : 1);
    let qCalc: ptr<f64> = pool.allocF64(n > 0 ? n : 1);
    let jac: ptr<f64> = maxDim <= 64 ? pool.allocF64(maxDim * maxDim) : (0 as ptr<f64>);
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

  fn create(pool: ptr<ScratchPool>, nBuses: i32, nGen: i32, nBranches: i32, sbase: f64): ptr<DcOpfSolver> {
    return dcOpfSolverNew(pool, nBuses, nGen, nBranches, sbase);
  }

  fn setSlackBus(self: ptr<DcOpfSolver>, bus: BusId): void {
    let idx: i32 = bus as i32;
    if (idx >= 0 && idx < self.nBuses) self.slackIdx = idx;
  }

  fn setBusLoad(self: ptr<DcOpfSolver>, bus: BusId, loadMw: f64): void {
    let idx: i32 = bus as i32;
    if (idx >= 0 && idx < self.nBuses) self.pLoadMw[idx] = loadMw;
  }

  fn setGen(
    self: ptr<DcOpfSolver>,
    g: GenId,
    bus: BusId,
    pMinMw: f64,
    pMaxMw: f64,
    c0: f64,
    c1: f64,
    c2: f64
  ): void {
    let idx: i32 = g as i32;
    if (idx < 0 || idx >= self.nGen) return;
    self.genBus[idx] = bus as i32;
    self.pMinMw[idx] = pMinMw;
    self.pMaxMw[idx] = pMaxMw;
    self.c0[idx] = c0;
    self.c1[idx] = c1;
    self.c2[idx] = c2;
  }

  fn setBranch(
    self: ptr<DcOpfSolver>,
    br: BranchId,
    srcBus: BusId,
    dstBus: BusId,
    rPu: f64,
    xPu: f64,
    bChgPu: f64,
    rateMva: f64
  ): void {
    let idx: i32 = br as i32;
    if (idx < 0 || idx >= self.nBranches) return;
    self.fromBus[idx] = srcBus as i32;
    self.toBus[idx] = dstBus as i32;
    self.rPu[idx] = rPu;
    self.xPu[idx] = xPu;
    self.bChgPu[idx] = bChgPu;
    self.rateMva[idx] = rateMva > 0.0 ? rateMva : 9999.0;
    self.status[idx] = 1;
  }

  fn solveEconomicDispatch(self: ptr<DcOpfSolver>, targetMw: f64, outPgMw: ptr<f64>): f64 {
    return economicDispatchBisectionKernel(self.nGen, self.pMinMw, self.pMaxMw, self.c1, self.c2, targetMw, outPgMw);
  }

  fn solveDcOpf(
    self: ptr<DcOpfSolver>,
    pool: ptr<ScratchPool>,
    enforceLimits: bool,
    maxIter: i32,
    outPgMw: ptr<f64>,
    outThetaRad: ptr<f64>,
    outFlowsMw: ptr<f64>,
    outBusLmps: ptr<f64>
  ): DcOpfResult {
    return dcOpfSolveKernel(self, pool, enforceLimits, maxIter, outPgMw, outThetaRad, outFlowsMw, outBusLmps);
  }

  fn solveAcOpf(
    self: ptr<DcOpfSolver>,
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
    return acOpfSolveKernel(self, pool, busTypes, vmInit, qLoadMvar, tol, maxIter, outPgMw, outVm, outVaRad);
  }
}

export fn dcOpfSolverNew(
  pool: ptr<ScratchPool>,
  nBuses: i32,
  nGen: i32,
  nBranches: i32,
  sbase: f64
): ptr<DcOpfSolver> {
  let s: ptr<DcOpfSolver> = pool.allocBytes(sizeof(DcOpfSolver) as i32) as ptr<DcOpfSolver>;
  let nb: i32 = nBuses > 0 ? nBuses : 1;
  let ng: i32 = nGen > 0 ? nGen : 1;
  let nbr: i32 = nBranches > 0 ? nBranches : 1;
  s.nBuses = nBuses;
  s.nGen = nGen;
  s.nBranches = nBranches;
  s.sbase = sbase > 0.0 ? sbase : 100.0;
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
export fn economicDispatchBisectionKernel(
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
fn dcOpfDispatchWeighted(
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
export fn dcOpfSolveKernelImpl(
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
    let x: f64 = fabs(s.xPu[k]) > 1.0e-5 ? s.xPu[k] : 0.01;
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
      for (let r: i32 = 0; r < nRed; r += 1) eUnit[r] = r == c ? 1.0 : 0.0;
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
        xBus[i * n + origCol] = ri >= 0 ? xCol[ri] : 0.0;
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
    let x: f64 = fabs(s.xPu[b]) > 1.0e-5 ? s.xPu[b] : 0.01;
    let bLine: f64 = 1.0 / x;
    for (let i: i32 = 0; i < n; i += 1) {
      ptdf[b * n + i] = bLine * (xBus[f * n + i] - xBus[t * n + i]);
    }
  }

  for (let g: i32 = 0; g < ng; g += 1) {
    qBase[g] = s.c2[g] > 1.0e-5 ? 2.0 * s.c2[g] : 1.0e-4;
    qEff[g] = qBase[g];
    cEff[g] = s.c1[g];
  }

  let sysLmp: f64 = 20.0;
  let iters: i32 = 0;
  let nIter: i32 = maxIter > 0 ? maxIter : 10;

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
      let x: f64 = fabs(s.xPu[b]) > 1.0e-5 ? s.xPu[b] : 0.01;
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
        let sgn: f64 = flow > 0.0 ? 1.0 : -1.0;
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
      let sgn: f64 = flow > 0.0 ? 1.0 : -1.0;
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

export fn dcOpfSolveKernel(
  s: ptr<DcOpfSolver>,
  pool: ptr<ScratchPool>,
  enforceLimits: bool,
  maxIter: i32,
  outPgMw: ptr<f64>,
  outThetaRad: ptr<f64>,
  outFlowsMw: ptr<f64>,
  outBusLmps: ptr<f64>
): DcOpfResult {
  let n: i32 = s.nBuses > 0 ? s.nBuses : 1;
  let ng: i32 = s.nGen > 0 ? s.nGen : 1;
  let nbr: i32 = s.nBranches > 0 ? s.nBranches : 1;
  let nRed: i32 = n > 1 ? n - 1 : 1;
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

export fn acOpfSolveKernel(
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
      let bt: i32 = (busTypes as usize) != 0 ? busTypes[i] : (i == s.slackIdx ? 0 : 2);
      let bEnum: BusType = bt == 0 ? BusType.Slack : (bt == 1 ? BusType.Pv : BusType.Pq);
      let v0: f64 = (vmInit as usize) != 0 ? vmInit[i] : 1.0;
      let ql: f64 = (qLoadMvar as usize) != 0 ? qLoadMvar[i] : 0.0;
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

    let pBr: ptr<f64> = pool.allocF64(nbr > 0 ? nbr : 1);
    let qBr: ptr<f64> = pool.allocF64(nbr > 0 ? nbr : 1);
    let lBr: ptr<f64> = pool.allocF64(nbr > 0 ? nbr : 1);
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

// ============================================================================
// 3. EmtSolver: Dommel Trapezoidal Companion-Circuit Transients Solver
// ============================================================================

export struct EmtSolver {
  nNodes: i32; // Active non-ground nodes [0 .. nNodes-1]; -1 denotes ground
  nBranches: i32;
  nSources: i32;
  capBranches: i32;
  capSources: i32;
  dt: f64;
  time: f64;
  stepCount: i32;
  factored: bool;
  cdaStepsLeft: i32;

  // Branch SoA
  brKind: ptr<i32>;
  brFrom: ptr<i32>;
  brTo: ptr<i32>;
  brR: ptr<f64>;
  brL: ptr<f64>;
  brC: ptr<f64>;
  brGL: ptr<f64>;
  brAlphaL: ptr<f64>;
  brGC: ptr<f64>;
  brGTotal: ptr<f64>;
  brIHistL: ptr<f64>;
  brIHistC: ptr<f64>;
  brVCap: ptr<f64>;
  brIPrev: ptr<f64>;
  brCurrent: ptr<f64>;
  brClosed: ptr<i32>;
  brROff: ptr<f64>;
  brTauSteps: ptr<i32>;
  brZc: ptr<f64>;
  brHistRingFrom: ptr<f64>;
  brHistRingTo: ptr<f64>;
  brHistHead: ptr<i32>;
  brIHistFrom: ptr<f64>;
  brIHistTo: ptr<f64>;

  // Voltage sources with internal series conductance (Norton companion)
  srcKind: ptr<i32>;
  srcNode: ptr<i32>;
  srcAmp: ptr<f64>;
  srcFreqHz: ptr<f64>;
  srcPhaseRad: ptr<f64>;
  srcGInt: ptr<f64>;

  // Node voltages & LU-factored nodal conductance matrix
  vNode: ptr<f64>;
  vPrev: ptr<f64>;
  gLu: ptr<f64>;
  gPiv: ptr<i32>;
  rhsBuf: ptr<f64>;
  gCsrPtr: usize;

  fn create(pool: ptr<ScratchPool>, nNodes: i32, maxBranches: i32, maxSources: i32, dt: f64): ptr<EmtSolver> {
    return emtSolverNew(pool, nNodes, maxBranches, maxSources, dt);
  }

  fn addBranch(
    self: ptr<EmtSolver>,
    kind: EmtBranchKind,
    srcNode: EmtNodeId,
    dstNode: EmtNodeId,
    rOhm: f64,
    lHenry: f64,
    cFarad: f64
  ): EmtBranchId {
    return emtAddBranchKernel(self, kind, srcNode, dstNode, rOhm, lHenry, cFarad);
  }

  fn addSource(
    self: ptr<EmtSolver>,
    kind: EmtSourceKind,
    node: EmtNodeId,
    ampVolts: f64,
    freqHz: f64,
    phaseRad: f64,
    rInternalOhm: f64
  ): i32 {
    return emtAddSourceKernel(self, kind, node, ampVolts, freqHz, phaseRad, rInternalOhm);
  }

  fn factorSystem(self: ptr<EmtSolver>): bool {
    return emtFactorSystemKernel(self);
  }

  fn step(self: ptr<EmtSolver>): bool {
    return emtStepKernel(self);
  }

  fn getNodeVoltage(self: ptr<EmtSolver>, node: EmtNodeId): f64 {
    let idx: i32 = node as i32;
    if (idx < 0 || idx >= self.nNodes) return 0.0;
    return self.vNode[idx];
  }

  fn getBranchCurrent(self: ptr<EmtSolver>, br: EmtBranchId): f64 {
    let idx: i32 = br as i32;
    if (idx < 0 || idx >= self.nBranches) return 0.0;
    return self.brCurrent[idx];
  }
}

export fn emtSolverNew(
  pool: ptr<ScratchPool>,
  nNodes: i32,
  maxBranches: i32,
  maxSources: i32,
  dt: f64
): ptr<EmtSolver> {
  let s: ptr<EmtSolver> = pool.allocBytes(sizeof(EmtSolver) as i32) as ptr<EmtSolver>;
  let nn: i32 = nNodes > 0 ? nNodes : 1;
  let cb: i32 = maxBranches > 0 ? maxBranches : 1;
  let cs: i32 = maxSources > 0 ? maxSources : 1;
  s.nNodes = nNodes;
  s.nBranches = 0;
  s.nSources = 0;
  s.capBranches = cb;
  s.capSources = cs;
  s.dt = dt > 1.0e-12 ? dt : 5.0e-5;
  s.time = 0.0;
  s.stepCount = 0;
  s.factored = false;
  s.cdaStepsLeft = 0;

  s.brKind = pool.allocI32(cb);
  s.brFrom = pool.allocI32(cb);
  s.brTo = pool.allocI32(cb);
  s.brR = pool.allocF64(cb);
  s.brL = pool.allocF64(cb);
  s.brC = pool.allocF64(cb);
  s.brGL = pool.allocF64(cb);
  s.brAlphaL = pool.allocF64(cb);
  s.brGC = pool.allocF64(cb);
  s.brGTotal = pool.allocF64(cb);
  s.brIHistL = pool.allocF64(cb);
  s.brIHistC = pool.allocF64(cb);
  s.brVCap = pool.allocF64(cb);
  s.brIPrev = pool.allocF64(cb);
  s.brCurrent = pool.allocF64(cb);
  s.brClosed = pool.allocI32(cb);
  s.brROff = pool.allocF64(cb);
  s.brTauSteps = pool.allocI32(cb);
  s.brZc = pool.allocF64(cb);
  s.brHistRingFrom = (0 as usize) as ptr<f64>;
  s.brHistRingTo = (0 as usize) as ptr<f64>;
  s.brHistHead = pool.allocI32(cb);
  s.brIHistFrom = pool.allocF64(cb);
  s.brIHistTo = pool.allocF64(cb);
  for (let i: i32 = 0; i < cb; i += 1) {
    s.brClosed[i] = 1;
    s.brROff[i] = 1.0e8;
    s.brTauSteps[i] = 0;
    s.brZc[i] = 400.0;
    s.brHistHead[i] = 0;
    s.brIHistFrom[i] = 0.0;
    s.brIHistTo[i] = 0.0;
  }

  s.srcKind = pool.allocI32(cs);
  s.srcNode = pool.allocI32(cs);
  s.srcAmp = pool.allocF64(cs);
  s.srcFreqHz = pool.allocF64(cs);
  s.srcPhaseRad = pool.allocF64(cs);
  s.srcGInt = pool.allocF64(cs);

  s.vNode = pool.allocF64(nn);
  s.vPrev = pool.allocF64(nn);
  s.gLu = pool.allocF64(nn * nn);
  s.gPiv = pool.allocI32(nn);
  s.rhsBuf = pool.allocF64(nn);
  s.gCsrPtr = 0;
  for (let i: i32 = 0; i < nn; i += 1) {
    s.vNode[i] = 0.0;
    s.vPrev[i] = 0.0;
  }
  return s;
}

@no_gc
export fn emtAddBranchKernel(
  s: ptr<EmtSolver>,
  kind: EmtBranchKind,
  srcNode: EmtNodeId,
  dstNode: EmtNodeId,
  rOhm: f64,
  lHenry: f64,
  cFarad: f64
): EmtBranchId {
  let idx: i32 = s.nBranches;
  if (idx >= s.capBranches) return (-1) as EmtBranchId;
  s.nBranches = idx + 1;
  s.factored = false;

  let kInt: i32 = 0;
  match (kind) {
    Resistor => { kInt = 0; },
    Inductor => { kInt = 1; },
    Capacitor => { kInt = 2; },
    SeriesRl => { kInt = 3; },
    SeriesRlc => { kInt = 4; },
    ParallelRlc => { kInt = 5; },
    Switch => { kInt = 6; },
    BergeronLine => { kInt = 7; }
  }
  s.brKind[idx] = kInt;
  s.brFrom[idx] = srcNode as i32;
  s.brTo[idx] = dstNode as i32;
  s.brR[idx] = rOhm;
  s.brL[idx] = lHenry;
  s.brC[idx] = cFarad;

  let dt: f64 = s.dt;
  let gL: f64 = 0.0;
  let alphaL: f64 = 1.0;
  let gC: f64 = 0.0;
  let gTotal: f64 = 0.0;

  if (kInt == 0) {
    gTotal = rOhm > 1.0e-12 ? (1.0 / rOhm) : 1.0e6;
  } else if (kInt == 1 || kInt == 3) {
    let rr: f64 = kInt == 1 ? 0.0 : rOhm;
    let denom: f64 = 2.0 * lHenry + rr * dt;
    if (denom > 1.0e-15) {
      gL = dt / denom;
      alphaL = (2.0 * lHenry - rr * dt) / denom;
    } else {
      gL = rr > 1.0e-12 ? (1.0 / rr) : 1.0e6;
    }
    gTotal = gL;
  } else if (kInt == 2) {
    gC = (2.0 * cFarad) / dt;
    gTotal = gC;
  } else if (kInt == 4) {
    let zEq: f64 = rOhm + (2.0 * lHenry) / dt + (cFarad > 0.0 ? dt / (2.0 * cFarad) : 0.0);
    gTotal = zEq > 1.0e-15 ? (1.0 / zEq) : 1.0e6;
    gL = gTotal;
  } else {
    let gR: f64 = rOhm > 1.0e-12 ? (1.0 / rOhm) : 0.0;
    gL = lHenry > 1.0e-15 ? dt / (2.0 * lHenry) : 0.0;
    gC = cFarad > 0.0 ? (2.0 * cFarad) / dt : 0.0;
    gTotal = gR + gL + gC;
  }

  s.brGL[idx] = gL;
  s.brAlphaL[idx] = alphaL;
  s.brGC[idx] = gC;
  s.brGTotal[idx] = gTotal;
  s.brIHistL[idx] = 0.0;
  s.brIHistC[idx] = 0.0;
  s.brVCap[idx] = 0.0;
  s.brIPrev[idx] = 0.0;
  s.brCurrent[idx] = 0.0;
  return idx as EmtBranchId;
}

@no_gc
export fn emtAddSourceKernel(
  s: ptr<EmtSolver>,
  kind: EmtSourceKind,
  node: EmtNodeId,
  ampVolts: f64,
  freqHz: f64,
  phaseRad: f64,
  rInternalOhm: f64
): i32 {
  let idx: i32 = s.nSources;
  if (idx >= s.capSources) return -1;
  s.nSources = idx + 1;
  s.factored = false;

  let kInt: i32 = 0;
  match (kind) {
    Dc => { kInt = 0; },
    Cosine => { kInt = 1; },
    Step => { kInt = 2; }
  }
  s.srcKind[idx] = kInt;
  s.srcNode[idx] = node as i32;
  s.srcAmp[idx] = ampVolts;
  s.srcFreqHz[idx] = freqHz;
  s.srcPhaseRad[idx] = phaseRad;
  let rInt: f64 = rInternalOhm > 1.0e-6 ? rInternalOhm : 1.0e-3;
  s.srcGInt[idx] = 1.0 / rInt;
  return idx;
}

@no_gc
export fn emtAddSwitchKernel(
  s: ptr<EmtSolver>,
  srcNode: EmtNodeId,
  dstNode: EmtNodeId,
  rOnOhm: f64,
  rOffOhm: f64,
  closed: bool
): EmtBranchId {
  let brId: EmtBranchId = emtAddBranchKernel(s, EmtBranchKind.Switch, srcNode, dstNode, rOnOhm, 0.0, 0.0);
  let idx: i32 = brId as i32;
  if (idx < 0) return brId;
  let rOn: f64 = rOnOhm > 1.0e-9 ? rOnOhm : 1.0e-4;
  let rOff: f64 = rOffOhm > 1.0 ? rOffOhm : 1.0e8;
  s.brR[idx] = rOn;
  s.brROff[idx] = rOff;
  s.brClosed[idx] = closed ? 1 : 0;
  s.brGTotal[idx] = closed ? (1.0 / rOn) : (1.0 / rOff);
  return brId;
}

@no_gc
export fn emtSetSwitchStateKernel(s: ptr<EmtSolver>, brId: EmtBranchId, closed: bool): void {
  let idx: i32 = brId as i32;
  if (idx < 0 || idx >= s.nBranches || s.brKind[idx] != 6) return;
  let nextState: i32 = closed ? 1 : 0;
  if (s.brClosed[idx] != nextState) {
    s.brClosed[idx] = nextState;
    s.brGTotal[idx] = closed ? (1.0 / s.brR[idx]) : (1.0 / s.brROff[idx]);
    s.factored = false;
    s.cdaStepsLeft = 2;
  }
}

export fn emtAddBergeronLineKernel(
  s: ptr<EmtSolver>,
  pool: ptr<ScratchPool>,
  fromNode: EmtNodeId,
  toNode: EmtNodeId,
  zcOhm: f64,
  tauSec: f64,
  rTotalOhm: f64
): EmtBranchId {
  let brId: EmtBranchId = emtAddBranchKernel(s, EmtBranchKind.BergeronLine, fromNode, toNode, rTotalOhm, 0.0, 0.0);
  let idx: i32 = brId as i32;
  if (idx < 0) return brId;
  let zc: f64 = zcOhm > 1.0e-3 ? zcOhm : 400.0;
  let zEff: f64 = zc + 0.25 * rTotalOhm;
  let steps: i32 = ((tauSec / s.dt) + 0.5) as i32;
  if (steps < 1) steps = 1;
  s.brZc[idx] = zc;
  s.brGTotal[idx] = 1.0 / zEff;
  s.brTauSteps[idx] = steps;
  s.brHistHead[idx] = 0;
  if (s.brHistRingFrom == ((0 as usize) as ptr<f64>)) {
    // Allocate flat ring buffers (capBranches * maxTau) on first Bergeron line
    let maxRing: i32 = s.capBranches * 256;
    s.brHistRingFrom = pool.allocF64(maxRing);
    s.brHistRingTo = pool.allocF64(maxRing);
    for (let i: i32 = 0; i < maxRing; i += 1) {
      s.brHistRingFrom[i] = 0.0;
      s.brHistRingTo[i] = 0.0;
    }
  }
  return brId;
}

@no_gc
export fn emtFactorSystemKernel(s: ptr<EmtSolver>): bool {
  let n: i32 = s.nNodes;
  if (n <= 0) return false;
  for (let i: i32 = 0; i < n * n; i += 1) s.gLu[i] = 0.0;

  for (let b: i32 = 0; b < s.nBranches; b += 1) {
    let f: i32 = s.brFrom[b];
    let t: i32 = s.brTo[b];
    let g: f64 = s.brGTotal[b];
    if (s.brKind[b] == 7) {
      // Bergeron line decouples ends: shunt Gc to ground at both terminals
      if (f >= 0 && f < n) s.gLu[f * n + f] += g;
      if (t >= 0 && t < n) s.gLu[t * n + t] += g;
    } else {
      if (f >= 0 && f < n) {
        s.gLu[f * n + f] += g;
        if (t >= 0 && t < n) s.gLu[f * n + t] -= g;
      }
      if (t >= 0 && t < n) {
        s.gLu[t * n + t] += g;
        if (f >= 0 && f < n) s.gLu[t * n + f] -= g;
      }
    }
  }

  for (let k: i32 = 0; k < s.nSources; k += 1) {
    let node: i32 = s.srcNode[k];
    if (node >= 0 && node < n) {
      s.gLu[node * n + node] += s.srcGInt[k];
    }
  }

  for (let i: i32 = 0; i < n; i += 1) {
    if (fabs(s.gLu[i * n + i]) < 1.0e-12) s.gLu[i * n + i] += 1.0e-9;
  }

  s.factored = luFactorF64(n, s.gLu, s.gPiv);
  return s.factored;
}

export fn emtFactorSystemSparseKernel(s: ptr<EmtSolver>): bool {
  let n: i32 = s.nNodes;
  if (n <= 0) return false;
  for (let i: i32 = 0; i < n * n; i += 1) s.gLu[i] = 0.0;
  for (let b: i32 = 0; b < s.nBranches; b += 1) {
    let f: i32 = s.brFrom[b];
    let t: i32 = s.brTo[b];
    let g: f64 = s.brGTotal[b];
    if (s.brKind[b] == 7) {
      if (f >= 0 && f < n) s.gLu[f * n + f] += g;
      if (t >= 0 && t < n) s.gLu[t * n + t] += g;
    } else {
      if (f >= 0 && f < n) {
        s.gLu[f * n + f] += g;
        if (t >= 0 && t < n) s.gLu[f * n + t] -= g;
      }
      if (t >= 0 && t < n) {
        s.gLu[t * n + t] += g;
        if (f >= 0 && f < n) s.gLu[t * n + f] -= g;
      }
    }
  }
  for (let k: i32 = 0; k < s.nSources; k += 1) {
    let node: i32 = s.srcNode[k];
    if (node >= 0 && node < n) s.gLu[node * n + node] += s.srcGInt[k];
  }
  for (let i: i32 = 0; i < n; i += 1) {
    if (fabs(s.gLu[i * n + i]) < 1.0e-12) s.gLu[i * n + i] += 1.0e-9;
  }
  s.gCsrPtr = csrFromDense(n, n, s.gLu, 1.0e-15);
  s.factored = s.gCsrPtr != 0;
  return s.factored;
}

// Direct O(nnz) CSR assembly for EmtSolver without n x n dense matrix allocation.
export fn emtFactorSystemDirectCsrKernel(s: ptr<EmtSolver>, pool: ptr<ScratchPool>): bool {
  let n: i32 = s.nNodes;
  if (n <= 0) return false;
  let maxNnz: i32 = n + 2 * s.nBranches;
  let rp: ptr<i32> = pool.allocI32(n + 1);
  let ci: ptr<i32> = pool.allocI32(maxNnz);
  let vp: ptr<f64> = pool.allocF64(maxNnz);
  let rowCounts: ptr<i32> = pool.allocI32(n);
  for (let i: i32 = 0; i < n; i += 1) rowCounts[i] = 1; // diagonal
  for (let b: i32 = 0; b < s.nBranches; b += 1) {
    if (s.brKind[b] == 7) continue;
    let f: i32 = s.brFrom[b];
    let t: i32 = s.brTo[b];
    if (f >= 0 && f < n && t >= 0 && t < n && f != t) {
      rowCounts[f] += 1;
      rowCounts[t] += 1;
    }
  }
  rp[0] = 0;
  for (let i: i32 = 0; i < n; i += 1) rp[i + 1] = rp[i] + rowCounts[i];
  let nnz: i32 = rp[n];
  let cursor: ptr<i32> = pool.allocI32(n);
  for (let i: i32 = 0; i < n; i += 1) {
    let dPos: i32 = rp[i];
    ci[dPos] = i;
    vp[dPos] = 0.0;
    cursor[i] = dPos + 1;
  }
  for (let b: i32 = 0; b < s.nBranches; b += 1) {
    let f: i32 = s.brFrom[b];
    let t: i32 = s.brTo[b];
    let g: f64 = s.brGTotal[b];
    if (s.brKind[b] == 7) {
      if (f >= 0 && f < n) vp[rp[f]] += g;
      if (t >= 0 && t < n) vp[rp[t]] += g;
    } else {
      if (f >= 0 && f < n) vp[rp[f]] += g;
      if (t >= 0 && t < n) vp[rp[t]] += g;
      if (f >= 0 && f < n && t >= 0 && t < n && f != t) {
        let pf1: i32 = cursor[f];
        ci[pf1] = t; vp[pf1] = -g; cursor[f] = pf1 + 1;
        let pt1: i32 = cursor[t];
        ci[pt1] = f; vp[pt1] = -g; cursor[t] = pt1 + 1;
      }
    }
  }
  for (let k: i32 = 0; k < s.nSources; k += 1) {
    let node: i32 = s.srcNode[k];
    if (node >= 0 && node < n) vp[rp[node]] += s.srcGInt[k];
  }
  for (let i: i32 = 0; i < n; i += 1) {
    if (fabs(vp[rp[i]]) < 1.0e-12) vp[rp[i]] += 1.0e-9;
  }
  let mp: usize = pool.allocBytes(sizeof(CsrMatrix) as i32);
  let m: CsrMatrix = changetype<CsrMatrix>(mp);
  m.rows = n; m.cols = n; m.nnz = nnz;
  m.rowPtr = rp as usize; m.colIdx = ci as usize; m.valsPtr = vp as usize;
  s.gCsrPtr = mp;
  s.factored = true;
  return true;
}

@no_gc
export fn emtStepKernel(s: ptr<EmtSolver>): bool {
  if (s.cdaStepsLeft > 0) {
    // Critical Damping Adjustment (CDA): two dt/2 steps to damp switching chatter
    let origDt: f64 = s.dt;
    s.dt = 0.5 * origDt;
    let ok1: bool = emtStepSingleKernel(s);
    let ok2: bool = ok1 ? emtStepSingleKernel(s) : false;
    s.dt = origDt;
    s.cdaStepsLeft = 0;
    return ok2;
  }
  return emtStepSingleKernel(s);
}

@no_gc
fn emtStepSingleKernel(s: ptr<EmtSolver>): bool {
  if (!s.factored) {
    if (!emtFactorSystemKernel(s)) return false;
  }
  let n: i32 = s.nNodes;
  let dt: f64 = s.dt;
  s.time += dt;
  s.stepCount += 1;

  for (let i: i32 = 0; i < n; i += 1) {
    s.vPrev[i] = s.vNode[i];
    s.rhsBuf[i] = 0.0;
  }

  // Inject Norton source currents: I_norton = G_int * V_src(t)
  for (let k: i32 = 0; k < s.nSources; k += 1) {
    let node: i32 = s.srcNode[k];
    if (node < 0 || node >= n) continue;
    let kind: i32 = s.srcKind[k];
    let vSrc: f64 = s.srcAmp[k];
    if (kind == 1) {
      vSrc = s.srcAmp[k] * cosF64(MATH_TWO_PI * s.srcFreqHz[k] * s.time + s.srcPhaseRad[k]);
    } else if (kind == 2) {
      vSrc = s.time > 0.0 ? s.srcAmp[k] : 0.0;
    }
    s.rhsBuf[node] += s.srcGInt[k] * vSrc;
  }

  // Inject branch companion history currents: i_br = G * v_br + iHist => -iHist at from, +iHist at to
  for (let b: i32 = 0; b < s.nBranches; b += 1) {
    let f: i32 = s.brFrom[b];
    let t: i32 = s.brTo[b];
    if (s.brKind[b] == 7) {
      if (f >= 0 && f < n) s.rhsBuf[f] -= s.brIHistFrom[b];
      if (t >= 0 && t < n) s.rhsBuf[t] -= s.brIHistTo[b];
    } else {
      let iHist: f64 = s.brIHistL[b] + s.brIHistC[b];
      if (f >= 0 && f < n) s.rhsBuf[f] -= iHist;
      if (t >= 0 && t < n) s.rhsBuf[t] += iHist;
    }
  }

  if (s.gCsrPtr != 0) {
    csrSolveLdltF64(s.gCsrPtr, s.rhsBuf, s.vNode);
  } else {
    luSolveF64(n, s.gLu, s.gPiv, s.rhsBuf, s.vNode);
  }

  // Update branch currents and trapezoidal history terms for next step
  for (let b: i32 = 0; b < s.nBranches; b += 1) {
    let f: i32 = s.brFrom[b];
    let t: i32 = s.brTo[b];
    let vf: f64 = (f >= 0 && f < n) ? s.vNode[f] : 0.0;
    let vt: f64 = (t >= 0 && t < n) ? s.vNode[t] : 0.0;
    let vBr: f64 = vf - vt;
    let kind: i32 = s.brKind[b];

    if (kind == 0 || kind == 6) {
      s.brCurrent[b] = s.brGTotal[b] * vBr;
    } else if (kind == 7) {
      let gc: f64 = s.brGTotal[b];
      let zc: f64 = s.brZc[b];
      let rLoss: f64 = s.brR[b];
      let kLoss: f64 = (zc - 0.25 * rLoss) / (zc + 0.25 * rLoss);
      let iFrom: f64 = gc * vf + s.brIHistFrom[b];
      let iTo: f64 = gc * vt + s.brIHistTo[b];
      s.brCurrent[b] = iFrom;
      let tau: i32 = s.brTauSteps[b] < 256 ? s.brTauSteps[b] : 255;
      let head: i32 = s.brHistHead[b];
      let baseOff: i32 = b * 256;
      // Store outgoing traveling wave into ring buffer; read delayed wave
      s.brHistRingFrom[baseOff + head] = -gc * vf - kLoss * iFrom;
      s.brHistRingTo[baseOff + head] = -gc * vt - kLoss * iTo;
      let readIdx: i32 = (head + 1) % tau;
      s.brIHistFrom[b] = s.brHistRingTo[baseOff + readIdx];
      s.brIHistTo[b] = s.brHistRingFrom[baseOff + readIdx];
      s.brHistHead[b] = readIdx;
    } else if (kind == 1 || kind == 3) {
      let iL: f64 = s.brGL[b] * vBr + s.brIHistL[b];
      s.brCurrent[b] = iL;
      s.brIHistL[b] = s.brAlphaL[b] * iL + s.brGL[b] * vBr;
    } else if (kind == 2) {
      let iC: f64 = s.brGC[b] * vBr + s.brIHistC[b];
      s.brCurrent[b] = iC;
      s.brIHistC[b] = -(s.brGC[b] * vBr + iC);
    } else if (kind == 4) {
      let gTot: f64 = s.brGTotal[b];
      let iNew: f64 = gTot * vBr + s.brIHistL[b];
      let cVal: f64 = s.brC[b];
      let halfDtOverC: f64 = cVal > 0.0 ? dt / (2.0 * cVal) : 0.0;
      let vCapNew: f64 = s.brVCap[b] + halfDtOverC * (iNew + s.brIPrev[b]);
      s.brVCap[b] = vCapNew;
      s.brIPrev[b] = iNew;
      s.brCurrent[b] = iNew;
      let lTerm: f64 = (2.0 * s.brL[b]) / dt - s.brR[b] - halfDtOverC;
      s.brIHistL[b] = gTot * (vBr - 2.0 * vCapNew + lTerm * iNew);
    } else {
      let gR: f64 = s.brR[b] > 1.0e-12 ? (1.0 / s.brR[b]) : 0.0;
      let iR: f64 = gR * vBr;
      let iL: f64 = s.brGL[b] * vBr + s.brIHistL[b];
      let iC: f64 = s.brGC[b] * vBr + s.brIHistC[b];
      s.brCurrent[b] = iR + iL + iC;
      s.brIHistL[b] = iL + s.brGL[b] * vBr;
      s.brIHistC[b] = -(s.brGC[b] * vBr + iC);
    }
  }
  return true;
}

// ============================================================================
// 4. ProtectionRelay: Mho / Quadrilateral Distance & IEEE 1584 Arc Flash
// ============================================================================

export struct DistanceZoneSetting {
  zone: DistanceZone;
  characteristic: DistanceCharacteristic;
  directional: DirectionalMode;
  reachOhm: f64;
  lineAngleDeg: f64;
  rReachOhm: f64;
  delaySec: f64;

  fn isInside(self: ptr<DistanceZoneSetting>, rOhm: f64, xOhm: f64): bool {
    return distanceZoneContains(self[0], rOhm, xOhm);
  }

  fn distanceToBoundary(self: ptr<DistanceZoneSetting>, rOhm: f64, xOhm: f64): f64 {
    if (distanceZoneContains(self[0], rOhm, xOhm)) return 0.0;
    return sqrtF64(rOhm * rOhm + xOhm * xOhm) - self.reachOhm;
  }
}

@no_gc
export fn distanceZoneContains(z: DistanceZoneSetting, rOhm: f64, xOhm: f64): bool {
  let thetaRad: f64 = (z.lineAngleDeg * MATH_PI) / 180.0;
  let zReach: f64 = z.reachOhm;
  let isMho: bool = false;
  match (z.characteristic) {
    Mho => { isMho = true; },
    Quadrilateral => { isMho = false; }
  }

  let dirCode: i32 = 0;
  match (z.directional) {
    Forward => { dirCode = 0; },
    Reverse => { dirCode = 1; },
    NonDirectional => { dirCode = 2; }
  }

  if (isMho) {
    let centerR: f64 = 0.5 * zReach * cosF64(thetaRad);
    let centerX: f64 = 0.5 * zReach * sinF64(thetaRad);
    let radius: f64 = 0.5 * zReach;
    let dr: f64 = rOhm - centerR;
    let dx: f64 = xOhm - centerX;
    let inCircle: bool = (dr * dr + dx * dx) <= (radius * radius);
    if (dirCode == 0) return inCircle && xOhm >= -0.05 * zReach;
    if (dirCode == 1) return inCircle && xOhm <= 0.05 * zReach;
    return inCircle;
  }

  let rReach: f64 = z.rReachOhm > 0.0 ? z.rReachOhm : (zReach * cosF64(thetaRad) * 1.5);
  let xReach: f64 = zReach * sinF64(thetaRad);
  let xOk: bool = false;
  if (dirCode == 0) xOk = xOhm >= 0.0 && xOhm <= xReach;
  else if (dirCode == 1) xOk = xOhm <= 0.0 && xOhm >= -xReach;
  else xOk = fabs(xOhm) <= xReach;
  return xOk && fabs(rOhm) <= rReach;
}

export struct ProtectionRelay {
  zone1: DistanceZoneSetting;
  zone2: DistanceZoneSetting;
  zone3: DistanceZoneSetting;
  dwell0: f64;
  dwell1: f64;
  dwell2: f64;
  breakerOpeningSec: f64;
  tripped: bool;
  tripZone: DistanceZone;
  tripTimeSec: f64;
  clearingTimeSec: f64;

  fn create(pool: ptr<ScratchPool>, breakerOpeningSec: f64): ptr<ProtectionRelay> {
    return protectionRelayNew(pool, breakerOpeningSec);
  }

  fn setZone(
    self: ptr<ProtectionRelay>,
    zone: DistanceZone,
    characteristic: DistanceCharacteristic,
    directional: DirectionalMode,
    reachOhm: f64,
    lineAngleDeg: f64,
    rReachOhm: f64,
    delaySec: f64
  ): void {
    let cfg: DistanceZoneSetting = DistanceZoneSetting {
      zone: zone,
      characteristic: characteristic,
      directional: directional,
      reachOhm: reachOhm,
      lineAngleDeg: lineAngleDeg,
      rReachOhm: rReachOhm,
      delaySec: delaySec
    };
    match (zone) {
      Zone1 => { self.zone1 = cfg; },
      Zone2 => { self.zone2 = cfg; },
      Zone3 => { self.zone3 = cfg; }
    }
  }

  fn reset(self: ptr<ProtectionRelay>): void {
    self.dwell0 = 0.0;
    self.dwell1 = 0.0;
    self.dwell2 = 0.0;
    self.tripped = false;
    self.tripZone = DistanceZone.Zone1;
    self.tripTimeSec = 0.0;
    self.clearingTimeSec = 0.0;
  }

  fn stepPoint(self: ptr<ProtectionRelay>, dt: f64, tSec: f64, rOhm: f64, xOhm: f64): bool {
    return protectionRelayStepKernel(self, dt, tSec, rOhm, xOhm);
  }

  fn evaluateTrajectory(
    self: ptr<ProtectionRelay>,
    nPoints: i32,
    tSec: ptr<f64>,
    rOhm: ptr<f64>,
    xOhm: ptr<f64>
  ): bool {
    self.reset();
    if (nPoints < 2) return false;
    for (let i: i32 = 1; i < nPoints; i += 1) {
      let dt: f64 = tSec[i] - tSec[i - 1];
      if (dt < 0.0) dt = 0.0;
      if (protectionRelayStepKernel(self, dt, tSec[i], rOhm[i], xOhm[i])) {
        return true;
      }
    }
    return false;
  }
}

export fn protectionRelayNew(pool: ptr<ScratchPool>, breakerOpeningSec: f64): ptr<ProtectionRelay> {
  let r: ptr<ProtectionRelay> = pool.allocBytes(sizeof(ProtectionRelay) as i32) as ptr<ProtectionRelay>;
  r.zone1 = DistanceZoneSetting {
    zone: DistanceZone.Zone1,
    characteristic: DistanceCharacteristic.Mho,
    directional: DirectionalMode.Forward,
    reachOhm: 8.0,
    lineAngleDeg: 75.0,
    rReachOhm: 0.0,
    delaySec: 0.0
  };
  r.zone2 = DistanceZoneSetting {
    zone: DistanceZone.Zone2,
    characteristic: DistanceCharacteristic.Mho,
    directional: DirectionalMode.Forward,
    reachOhm: 12.0,
    lineAngleDeg: 75.0,
    rReachOhm: 0.0,
    delaySec: 0.3
  };
  r.zone3 = DistanceZoneSetting {
    zone: DistanceZone.Zone3,
    characteristic: DistanceCharacteristic.Mho,
    directional: DirectionalMode.Forward,
    reachOhm: 18.0,
    lineAngleDeg: 75.0,
    rReachOhm: 0.0,
    delaySec: 0.8
  };
  r.breakerOpeningSec = breakerOpeningSec > 0.0 ? breakerOpeningSec : 0.04;
  r.reset();
  return r;
}

@no_gc
export fn protectionRelayStepKernel(
  r: ptr<ProtectionRelay>,
  dt: f64,
  tSec: f64,
  rOhm: f64,
  xOhm: f64
): bool {
  if (r.tripped) return true;
  if (distanceZoneContains(r.zone1, rOhm, xOhm)) {
    r.dwell0 += dt;
    if (r.dwell0 >= r.zone1.delaySec) {
      r.tripped = true;
      r.tripZone = DistanceZone.Zone1;
      r.tripTimeSec = tSec;
      r.clearingTimeSec = tSec + r.breakerOpeningSec;
      return true;
    }
  } else {
    r.dwell0 = 0.0;
  }

  if (distanceZoneContains(r.zone2, rOhm, xOhm)) {
    r.dwell1 += dt;
    if (r.dwell1 >= r.zone2.delaySec) {
      r.tripped = true;
      r.tripZone = DistanceZone.Zone2;
      r.tripTimeSec = tSec;
      r.clearingTimeSec = tSec + r.breakerOpeningSec;
      return true;
    }
  } else {
    r.dwell1 = 0.0;
  }

  if (distanceZoneContains(r.zone3, rOhm, xOhm)) {
    r.dwell2 += dt;
    if (r.dwell2 >= r.zone3.delaySec) {
      r.tripped = true;
      r.tripZone = DistanceZone.Zone3;
      r.tripTimeSec = tSec;
      r.clearingTimeSec = tSec + r.breakerOpeningSec;
      return true;
    }
  } else {
    r.dwell2 = 0.0;
  }
  return false;
}

export struct ArcFlashResult {
  arcingCurrentKa: f64;
  reducedArcingCurrentKa: f64;
  incidentEnergyCalPerCm2: f64;
  incidentEnergyJoulesPerCm2: f64;
  arcFlashBoundaryMm: f64;
  arcFlashBoundaryInches: f64;
  ppeCategory: PpeCategory;
}

@no_gc
export fn ieee1584ArcFlash(
  vNominalKv: f64,
  iBoltedFaultKa: f64,
  config: ElectrodeConfig,
  gapMm: f64,
  workingDistanceMm: f64,
  clearingTimeSec: f64
): ArcFlashResult {
  let k1_600: f64 = 0.0;
  let k2_600: f64 = 1.0;
  let k3_600: f64 = 0.0;
  let k1_mv: f64 = 0.0;
  let k2_mv: f64 = 1.0;
  let k3_mv: f64 = 0.0;
  let xExp: f64 = 1.641;
  let kCfg: f64 = 0.0;

  match (config) {
    Vcb => {
      k1_600 = -0.04287; k2_600 = 1.035; k3_600 = -0.083;
      k1_mv = 0.00351; k2_mv = 1.002; k3_mv = -0.022;
      xExp = 1.641; kCfg = 0.0;
    },
    Vcbb => {
      k1_600 = -0.03234; k2_600 = 1.022; k3_600 = -0.071;
      k1_mv = 0.00412; k2_mv = 1.001; k3_mv = -0.018;
      xExp = 1.676; kCfg = 0.35;
    },
    Hcb => {
      k1_600 = -0.01258; k2_600 = 1.018; k3_600 = -0.058;
      k1_mv = 0.00518; k2_mv = 0.999; k3_mv = -0.015;
      xExp = 1.725; kCfg = 0.35;
    },
    Voa => {
      k1_600 = -0.05822; k2_600 = 1.042; k3_600 = -0.091;
      k1_mv = 0.00215; k2_mv = 1.005; k3_mv = -0.025;
      xExp = 1.980; kCfg = 0.0;
    },
    Hoa => {
      k1_600 = -0.02450; k2_600 = 1.025; k3_600 = -0.065;
      k1_mv = 0.00388; k2_mv = 1.003; k3_mv = -0.020;
      xExp = 2.000; kCfg = 0.0;
    }
  }

  let lgIbf: f64 = log10F64(fmax(0.1, iBoltedFaultKa));
  let lgG: f64 = log10F64(fmax(1.0, gapMm));
  let iArc600: f64 = powF64(10.0, k1_600 + k2_600 * lgIbf + k3_600 * lgG);
  let iArcMv: f64 = powF64(10.0, k1_mv + k2_mv * lgIbf + k3_mv * lgG);

  let iArc: f64 = iArc600;
  if (vNominalKv >= 2.7) {
    iArc = iArcMv;
  } else if (vNominalKv > 0.6) {
    let ratio: f64 = (vNominalKv - 0.6) / (2.7 - 0.6);
    iArc = iArc600 + ratio * (iArcMv - iArc600);
  }
  iArc = fmin(iArc, iBoltedFaultKa * 0.98);
  let iArcMin: f64 = iArc * 0.85;

  let dRefMm: f64 = 610.0;
  let tNorm: f64 = clearingTimeSec / 0.2;
  let powerTerm: f64 = powF64(10.0, kCfg + 0.95 * log10F64(fmax(0.1, iArc)));
  let distRatio: f64 = fmax(0.1, workingDistanceMm / dRefMm);
  let distFactor: f64 = powF64(distRatio, xExp);
  let eCal: f64 = fmax(0.01, (12.552 / 50.0) * tNorm * (powerTerm / distFactor));
  let eJ: f64 = eCal * 4.184;

  let afbMm: f64 = workingDistanceMm * powF64(eCal / 1.2, 1.0 / xExp);
  let afbIn: f64 = afbMm / 25.4;

  let ppe: PpeCategory = PpeCategory.Cat1;
  if (eCal > 40.0) ppe = PpeCategory.ExceedsCat4;
  else if (eCal > 25.0) ppe = PpeCategory.Cat4;
  else if (eCal > 8.0) ppe = PpeCategory.Cat3;
  else if (eCal > 4.0) ppe = PpeCategory.Cat2;

  return ArcFlashResult {
    arcingCurrentKa: iArc,
    reducedArcingCurrentKa: iArcMin,
    incidentEnergyCalPerCm2: eCal,
    incidentEnergyJoulesPerCm2: eJ,
    arcFlashBoundaryMm: afbMm,
    arcFlashBoundaryInches: afbIn,
    ppeCategory: ppe
  };
}

// ============================================================================
// 5. ReliabilityAnalyzer: Radial Distribution FMEA & IEEE 1366 Indices
// ============================================================================

export struct ReliabilityIndices {
  saifi: f64;
  saidi: f64;
  caidi: f64;
  asai: f64;
  maifi: f64;
  eensMwh: f64;
  asifi: f64;
  asidi: f64;
  totalCustomers: f64;
  totalLoadKw: f64;
}

export struct ReliabilityAnalyzer {
  nBuses: i32;
  nBranches: i32;
  nLoadPoints: i32;
  sourceBus: i32;

  // Branch SoA
  brFrom: ptr<i32>;
  brTo: ptr<i32>;
  brLambdaPerm: ptr<f64>;
  brLambdaTemp: ptr<f64>;
  brMttrHours: ptr<f64>;
  brIsFusedLateral: ptr<i32>;
  brHasRecloser: ptr<i32>;
  brCanBackfeed: ptr<i32>;
  brSwitchTimeHours: ptr<f64>;

  // Load-point SoA
  lpBus: ptr<i32>;
  lpCustomers: ptr<f64>;
  lpAvgLoadKw: ptr<f64>;
  lpLambda: ptr<f64>;
  lpLambdaTemp: ptr<f64>;
  lpUnavailHours: ptr<f64>;
  lpEensKwh: ptr<f64>;

  fn create(
    pool: ptr<ScratchPool>,
    nBuses: i32,
    nBranches: i32,
    nLoadPoints: i32,
    sourceBus: BusId
  ): ptr<ReliabilityAnalyzer> {
    return reliabilityAnalyzerNew(pool, nBuses, nBranches, nLoadPoints, sourceBus);
  }

  fn setBranch(
    self: ptr<ReliabilityAnalyzer>,
    br: RelBranchId,
    srcBus: BusId,
    dstBus: BusId,
    lambdaPermYr: f64,
    lambdaTempYr: f64,
    mttrHours: f64,
    isFusedLateral: bool,
    hasRecloser: bool,
    canBackfeed: bool,
    switchTimeHours: f64
  ): void {
    let idx: i32 = br as i32;
    if (idx < 0 || idx >= self.nBranches) return;
    self.brFrom[idx] = srcBus as i32;
    self.brTo[idx] = dstBus as i32;
    self.brLambdaPerm[idx] = lambdaPermYr;
    self.brLambdaTemp[idx] = lambdaTempYr;
    self.brMttrHours[idx] = mttrHours;
    self.brIsFusedLateral[idx] = isFusedLateral ? 1 : 0;
    self.brHasRecloser[idx] = hasRecloser ? 1 : 0;
    self.brCanBackfeed[idx] = canBackfeed ? 1 : 0;
    self.brSwitchTimeHours[idx] = switchTimeHours;
  }

  fn setLoadPoint(
    self: ptr<ReliabilityAnalyzer>,
    lpIdx: i32,
    bus: BusId,
    customers: f64,
    avgLoadKw: f64
  ): void {
    if (lpIdx < 0 || lpIdx >= self.nLoadPoints) return;
    self.lpBus[lpIdx] = bus as i32;
    self.lpCustomers[lpIdx] = customers;
    self.lpAvgLoadKw[lpIdx] = avgLoadKw;
  }

  fn evaluate(self: ptr<ReliabilityAnalyzer>, pool: ptr<ScratchPool>): ReliabilityIndices {
    return reliabilityEvaluateKernel(self, pool);
  }
}

export fn reliabilityAnalyzerNew(
  pool: ptr<ScratchPool>,
  nBuses: i32,
  nBranches: i32,
  nLoadPoints: i32,
  sourceBus: BusId
): ptr<ReliabilityAnalyzer> {
  let r: ptr<ReliabilityAnalyzer> = pool.allocBytes(sizeof(ReliabilityAnalyzer) as i32) as ptr<ReliabilityAnalyzer>;
  let nb: i32 = nBuses > 0 ? nBuses : 1;
  let nbr: i32 = nBranches > 0 ? nBranches : 1;
  let nlp: i32 = nLoadPoints > 0 ? nLoadPoints : 1;

  r.nBuses = nBuses;
  r.nBranches = nBranches;
  r.nLoadPoints = nLoadPoints;
  r.sourceBus = sourceBus as i32;

  r.brFrom = pool.allocI32(nbr);
  r.brTo = pool.allocI32(nbr);
  r.brLambdaPerm = pool.allocF64(nbr);
  r.brLambdaTemp = pool.allocF64(nbr);
  r.brMttrHours = pool.allocF64(nbr);
  r.brIsFusedLateral = pool.allocI32(nbr);
  r.brHasRecloser = pool.allocI32(nbr);
  r.brCanBackfeed = pool.allocI32(nbr);
  r.brSwitchTimeHours = pool.allocF64(nbr);

  r.lpBus = pool.allocI32(nlp);
  r.lpCustomers = pool.allocF64(nlp);
  r.lpAvgLoadKw = pool.allocF64(nlp);
  r.lpLambda = pool.allocF64(nlp);
  r.lpLambdaTemp = pool.allocF64(nlp);
  r.lpUnavailHours = pool.allocF64(nlp);
  r.lpEensKwh = pool.allocF64(nlp);
  return r;
}

@no_gc
export fn reliabilityEvaluateKernelImpl(
  r: ptr<ReliabilityAnalyzer>,
  parentBus: ptr<i32>,
  parentBranch: ptr<i32>,
  visited: ptr<i32>,
  queue: ptr<i32>
): ReliabilityIndices {
  let nb: i32 = r.nBuses;
  let nbr: i32 = r.nBranches;
  let nlp: i32 = r.nLoadPoints;

  for (let i: i32 = 0; i < nb; i += 1) {
    parentBus[i] = -1;
    parentBranch[i] = -1;
    visited[i] = 0;
  }

  // Radial BFS from sourceBus
  let head: i32 = 0;
  let tail: i32 = 0;
  if (r.sourceBus >= 0 && r.sourceBus < nb) {
    visited[r.sourceBus] = 1;
    queue[tail] = r.sourceBus;
    tail += 1;
  }
  while (head < tail) {
    let cur: i32 = queue[head];
    head += 1;
    for (let k: i32 = 0; k < nbr; k += 1) {
      let u: i32 = r.brFrom[k];
      let v: i32 = r.brTo[k];
      let nxt: i32 = -1;
      if (u == cur && v >= 0 && v < nb && visited[v] == 0) nxt = v;
      else if (v == cur && u >= 0 && u < nb && visited[u] == 0) nxt = u;
      if (nxt >= 0) {
        visited[nxt] = 1;
        parentBus[nxt] = cur;
        parentBranch[nxt] = k;
        queue[tail] = nxt;
        tail += 1;
      }
    }
  }

  for (let i: i32 = 0; i < nlp; i += 1) {
    r.lpLambda[i] = 0.0;
    r.lpLambdaTemp[i] = 0.0;
    r.lpUnavailHours[i] = 0.0;
    r.lpEensKwh[i] = 0.0;
  }

  // FMEA over each branch and load point
  for (let k: i32 = 0; k < nbr; k += 1) {
    let lPerm: f64 = r.brLambdaPerm[k];
    let lTemp: f64 = r.brLambdaTemp[k];
    let mttr: f64 = r.brMttrHours[k];
    let isFused: bool = r.brIsFusedLateral[k] != 0;
    let switchT: f64 = r.brSwitchTimeHours[k] > 0.0 ? r.brSwitchTimeHours[k] : 0.75;
    let canBackfeed: bool = r.brCanBackfeed[k] != 0;

    for (let l: i32 = 0; l < nlp; l += 1) {
      let cur: i32 = r.lpBus[l];
      let onPath: bool = false;
      let pathHasRecloser: bool = false;
      let hops: i32 = 0;
      while (cur != r.sourceBus && cur >= 0 && cur < nb && parentBranch[cur] >= 0 && hops < nb) {
        let pb: i32 = parentBranch[cur];
        if (pb == k) onPath = true;
        if (r.brHasRecloser[pb] != 0) pathHasRecloser = true;
        cur = parentBus[cur];
        hops += 1;
      }

      if (onPath) {
        let dur: f64 = canBackfeed ? switchT : mttr;
        r.lpLambda[l] += lPerm;
        r.lpUnavailHours[l] += lPerm * dur;
        r.lpEensKwh[l] += lPerm * dur * r.lpAvgLoadKw[l];

        if (pathHasRecloser) {
          r.lpLambdaTemp[l] += lTemp;
        } else {
          r.lpLambda[l] += lTemp;
          r.lpUnavailHours[l] += lTemp * 0.5;
          r.lpEensKwh[l] += lTemp * 0.5 * r.lpAvgLoadKw[l];
        }
      } else if (!isFused) {
        let secT: f64 = 0.5;
        r.lpLambda[l] += lPerm;
        r.lpUnavailHours[l] += lPerm * secT;
        r.lpEensKwh[l] += lPerm * secT * r.lpAvgLoadKw[l];
      }
    }
  }

  let totCust: f64 = 0.0;
  let totLoad: f64 = 0.0;
  let sumLamCust: f64 = 0.0;
  let sumMomCust: f64 = 0.0;
  let sumDurCust: f64 = 0.0;
  let sumLamLoad: f64 = 0.0;
  let sumDurLoad: f64 = 0.0;
  let sumEensKwh: f64 = 0.0;

  for (let l: i32 = 0; l < nlp; l += 1) {
    let nCust: f64 = r.lpCustomers[l];
    let loadKw: f64 = r.lpAvgLoadKw[l];
    totCust += nCust;
    totLoad += loadKw;
    sumLamCust += r.lpLambda[l] * nCust;
    sumMomCust += r.lpLambdaTemp[l] * nCust;
    sumDurCust += r.lpUnavailHours[l] * nCust;
    sumLamLoad += r.lpLambda[l] * loadKw;
    sumDurLoad += r.lpUnavailHours[l] * loadKw;
    sumEensKwh += r.lpEensKwh[l];
  }

  let saifi: f64 = totCust > 0.0 ? sumLamCust / totCust : 0.0;
  let saidi: f64 = totCust > 0.0 ? sumDurCust / totCust : 0.0;
  let caidi: f64 = saifi > 1.0e-12 ? saidi / saifi : 0.0;
  let asai: f64 = totCust > 0.0 ? 1.0 - saidi / 8760.0 : 1.0;
  let maifi: f64 = totCust > 0.0 ? sumMomCust / totCust : 0.0;
  let asifi: f64 = totLoad > 0.0 ? sumLamLoad / totLoad : 0.0;
  let asidi: f64 = totLoad > 0.0 ? sumDurLoad / totLoad : 0.0;

  return ReliabilityIndices {
    saifi: saifi,
    saidi: saidi,
    caidi: caidi,
    asai: asai,
    maifi: maifi,
    eensMwh: sumEensKwh / 1000.0,
    asifi: asifi,
    asidi: asidi,
    totalCustomers: totCust,
    totalLoadKw: totLoad
  };
}

export fn reliabilityEvaluateKernel(
  r: ptr<ReliabilityAnalyzer>,
  pool: ptr<ScratchPool>
): ReliabilityIndices {
  let nb: i32 = r.nBuses > 0 ? r.nBuses : 1;
  let res: ReliabilityIndices = ReliabilityIndices {
    saifi: 0.0, saidi: 0.0, caidi: 0.0, asai: 1.0, maifi: 0.0,
    eensMwh: 0.0, asifi: 0.0, asidi: 0.0, totalCustomers: 0.0, totalLoadKw: 0.0
  };
  with (pool.scope()) {
    let parentBus: ptr<i32> = pool.allocI32(nb);
    let parentBranch: ptr<i32> = pool.allocI32(nb);
    let visited: ptr<i32> = pool.allocI32(nb);
    let queue: ptr<i32> = pool.allocI32(nb);
    res = reliabilityEvaluateKernelImpl(r, parentBus, parentBranch, visited, queue);
  }
  return res;
}

// ============================================================================
// 6. RMS / Transient Stability Dynamic Block Kernels (PSS/E GENROU/ESST1A/TGOV1)
// ============================================================================

export struct GenrouState {
  hSec: f64;
  dPu: f64;
  xd: f64;
  xq: f64;
  xdp: f64;
  xqp: f64;
  xdpp: f64;
  td0p: f64;
  tq0p: f64;
  delta: f64;
  omegaPu: f64;
  eqp: f64;
  edp: f64;
  pePu: f64;
}

@no_gc
export fn genrouStepKernel(
  g: ptr<GenrouState>,
  dt: f64,
  omegaBase: f64,
  pmPu: f64,
  efdPu: f64,
  idPu: f64,
  iqPu: f64,
  vtMag: f64,
  vtAng: f64
): void {
  let dDelta: f64 = omegaBase * (g.omegaPu - 1.0);
  let pe: f64 = vtMag * (idPu * sinF64(g.delta - vtAng) + iqPu * cosF64(g.delta - vtAng));
  g.pePu = pe;
  let twoH: f64 = g.hSec > 1.0e-6 ? (2.0 * g.hSec) : 2.0;
  let dOmega: f64 = (pmPu - pe - g.dPu * (g.omegaPu - 1.0)) / twoH;
  let dEqp: f64 = (efdPu - g.eqp - (g.xd - g.xdp) * idPu) / (g.td0p > 1.0e-6 ? g.td0p : 1.0);
  let dEdp: f64 = (-g.edp + (g.xq - g.xqp) * iqPu) / (g.tq0p > 1.0e-6 ? g.tq0p : 0.5);
  g.delta += dt * dDelta;
  g.omegaPu += dt * dOmega;
  g.eqp += dt * dEqp;
  g.edp += dt * dEdp;
}

export struct Esst1aState {
  ka: f64;
  ta: f64;
  vrMin: f64;
  vrMax: f64;
  vRef: f64;
  efd: f64;
}

@no_gc
export fn esst1aStepKernel(e: ptr<Esst1aState>, dt: f64, vtMag: f64): f64 {
  let err: f64 = e.vRef - vtMag;
  let ta: f64 = e.ta > 1.0e-6 ? e.ta : 0.02;
  let nextEfd: f64 = e.efd + (dt / ta) * (e.ka * err - e.efd);
  if (nextEfd > e.vrMax) nextEfd = e.vrMax;
  if (nextEfd < e.vrMin) nextEfd = e.vrMin;
  e.efd = nextEfd;
  return nextEfd;
}

export struct Tgov1State {
  rDroop: f64;
  t1: f64;
  t2: f64;
  t3: f64;
  vMax: f64;
  vMin: f64;
  pRef: f64;
  valve: f64;
  pm: f64;
}

@no_gc
export fn tgov1StepKernel(gov: ptr<Tgov1State>, dt: f64, omegaPu: f64): f64 {
  let r: f64 = gov.rDroop > 1.0e-6 ? gov.rDroop : 0.05;
  let u: f64 = (gov.pRef - (omegaPu - 1.0)) / r;
  let t1: f64 = gov.t1 > 1.0e-6 ? gov.t1 : 0.5;
  let t3: f64 = gov.t3 > 1.0e-6 ? gov.t3 : 1.0;
  let vNext: f64 = gov.valve + (dt / t1) * (u - gov.valve);
  if (vNext > gov.vMax) vNext = gov.vMax;
  if (vNext < gov.vMin) vNext = gov.vMin;
  gov.valve = vNext;
  gov.pm += (dt / t3) * (vNext - gov.pm);
  return gov.pm;
}

@no_gc
export fn genrouInitFromPowerFlow(
  g: ptr<GenrouState>,
  vmPu: f64,
  vaRad: f64,
  pGenPu: f64,
  qGenPu: f64
): f64 {
  let vt: f64 = vmPu > 1.0e-4 ? vmPu : 1.0;
  let vr: f64 = vt * cosF64(vaRad);
  let vi: f64 = vt * sinF64(vaRad);
  let iRe: f64 = (pGenPu * vr + qGenPu * vi) / (vt * vt);
  let iIm: f64 = (pGenPu * vi - qGenPu * vr) / (vt * vt);
  // Internal voltage behind Xq for rotor angle delta
  let eqr: f64 = vr - g.xq * iIm;
  let eqi: f64 = vi + g.xq * iRe;
  let delta: f64 = vaRad;
  if (fabs(eqr) > 1.0e-9) {
    // Small-angle / atan approximation when atan2 isn't imported
    let num: f64 = eqi * cosF64(vaRad) - eqr * sinF64(vaRad);
    let den: f64 = eqr * cosF64(vaRad) + eqi * sinF64(vaRad);
    if (fabs(den) > 1.0e-9) delta = vaRad + (num / den);
  }
  g.delta = delta;
  g.omegaPu = 1.0;
  g.pePu = pGenPu;
  let id: f64 = iRe * sinF64(delta) - iIm * cosF64(delta);
  let iq: f64 = iRe * cosF64(delta) + iIm * sinF64(delta);
  let vq: f64 = vt * cosF64(delta - vaRad);
  let vd: f64 = vt * sinF64(delta - vaRad);
  g.eqp = vq + g.xdp * id;
  g.edp = vd - g.xqp * iq;
  return g.eqp + (g.xd - g.xdp) * id; // returns steady-state Efd0
}

export struct Pss2aState {
  ks1: f64;
  tw1: f64;
  t1: f64;
  t2: f64;
  vsMax: f64;
  vsMin: f64;
  washout: f64;
  leadLag: f64;
  vStab: f64;
}

@no_gc
export fn pss2aStepKernel(p: ptr<Pss2aState>, dt: f64, omegaPu: f64): f64 {
  let dOmega: f64 = omegaPu - 1.0;
  let tw: f64 = p.tw1 > 1.0e-6 ? p.tw1 : 5.0;
  let yWash: f64 = p.ks1 * dOmega - p.washout;
  p.washout += (dt / tw) * yWash;
  let t2: f64 = p.t2 > 1.0e-6 ? p.t2 : 0.05;
  let yLead: f64 = p.leadLag + (dt / t2) * (yWash - p.leadLag);
  let out: f64 = yLead + (p.t1 / t2) * (yWash - yLead);
  p.leadLag = yLead;
  if (out > p.vsMax) out = p.vsMax;
  if (out < p.vsMin) out = p.vsMin;
  p.vStab = out;
  return out;
}

export struct Regca1State {
  tg: f64;
  iqrmax: f64;
  iqrmin: f64;
  ipCmd: f64;
  iqCmd: f64;
  ipOut: f64;
  iqOut: f64;
}

@no_gc
export fn regca1StepKernel(r: ptr<Regca1State>, dt: f64, vtMag: f64): void {
  let tg: f64 = r.tg > 1.0e-6 ? r.tg : 0.02;
  // Low-voltage active current management (LVPL)
  let lvplGain: f64 = vtMag < 0.9 ? (vtMag > 0.5 ? (vtMag - 0.5) / 0.4 : 0.0) : 1.0;
  let ipTarget: f64 = r.ipCmd * lvplGain;
  r.ipOut += (dt / tg) * (ipTarget - r.ipOut);
  let dIq: f64 = (r.iqCmd - r.iqOut) / tg;
  if (dIq > r.iqrmax) dIq = r.iqrmax;
  if (dIq < r.iqrmin) dIq = r.iqrmin;
  r.iqOut += dt * dIq;
}

export struct GensalState {
  hSec: f64;
  dPu: f64;
  xd: f64;
  xq: f64;
  xdp: f64;
  td0p: f64;
  delta: f64;
  omegaPu: f64;
  eqp: f64;
  pePu: f64;
}

@no_gc
export fn gensalStepKernel(
  g: ptr<GensalState>,
  dt: f64,
  omegaBase: f64,
  pmPu: f64,
  efdPu: f64,
  idPu: f64,
  iqPu: f64,
  vtMag: f64,
  vtAng: f64
): void {
  let dDelta: f64 = omegaBase * (g.omegaPu - 1.0);
  let pe: f64 = vtMag * (idPu * sinF64(g.delta - vtAng) + iqPu * cosF64(g.delta - vtAng));
  g.pePu = pe;
  let twoH: f64 = g.hSec > 1.0e-6 ? (2.0 * g.hSec) : 2.0;
  g.delta += dt * dDelta;
  g.omegaPu += dt * ((pmPu - pe - g.dPu * (g.omegaPu - 1.0)) / twoH);
  g.eqp += dt * ((efdPu - g.eqp - (g.xd - g.xdp) * idPu) / (g.td0p > 1.0e-6 ? g.td0p : 1.0));
}

export struct Reeca1State {
  kpq: f64;
  kiq: f64;
  pRef: f64;
  qRef: f64;
  iqInt: f64;
  ipCmd: f64;
  iqCmd: f64;
}

@no_gc
export fn reeca1StepKernel(r: ptr<Reeca1State>, dt: f64, vtMag: f64, qMeas: f64): void {
  let qErr: f64 = r.qRef - qMeas;
  r.iqInt += dt * r.kiq * qErr;
  r.iqCmd = r.kpq * qErr + r.iqInt;
  r.ipCmd = vtMag > 0.1 ? (r.pRef / vtMag) : 0.0;
}

@no_gc
export fn rmsMultiMachineStepKernel(
  nMachines: i32,
  gens: ptr<GenrouState>,
  excs: ptr<Esst1aState>,
  govs: ptr<Tgov1State>,
  vtMags: ptr<f64>,
  vtAngs: ptr<f64>,
  dt: f64,
  omegaBase: f64
): void {
  for (let i: i32 = 0; i < nMachines; i += 1) {
    let g: ptr<GenrouState> = ((gens as usize) + ((i * (sizeof(GenrouState) as i32)) as usize)) as ptr<GenrouState>;
    let e: ptr<Esst1aState> = ((excs as usize) + ((i * (sizeof(Esst1aState) as i32)) as usize)) as ptr<Esst1aState>;
    let gov: ptr<Tgov1State> = ((govs as usize) + ((i * (sizeof(Tgov1State) as i32)) as usize)) as ptr<Tgov1State>;
    let vm: f64 = vtMags[i];
    let va: f64 = vtAngs[i];
    let pm: f64 = tgov1StepKernel(gov, dt, g.omegaPu);
    let efd: f64 = esst1aStepKernel(e, dt, vm);
    let vq: f64 = vm * cosF64(g.delta - va);
    let vd: f64 = vm * sinF64(g.delta - va);
    let id: f64 = g.xdp > 1.0e-6 ? ((g.eqp - vq) / g.xdp) : 0.0;
    let iq: f64 = g.xqp > 1.0e-6 ? ((vd - g.edp) / g.xqp) : 0.0;
    genrouStepKernel(g, dt, omegaBase, pm, efd, id, iq, vm, va);
  }
}

// ============================================================================
// 7. CSMF Control & Coordinate Transform Primitives (PLL, abc <-> dq0)
// ============================================================================

export struct PllState {
  kp: f64;
  ki: f64;
  omegaNom: f64;
  integrator: f64;
  theta: f64;
  freqHz: f64;
}

@no_gc
export fn pllStepKernel(
  pll: ptr<PllState>,
  dt: f64,
  va: f64,
  vb: f64,
  vc: f64
): f64 {
  let th: f64 = pll.theta;
  let c0: f64 = cosF64(th);
  let s0: f64 = sinF64(th);
  let c1: f64 = cosF64(th - 2.0943951023931953);
  let s1: f64 = sinF64(th - 2.0943951023931953);
  let c2: f64 = cosF64(th + 2.0943951023931953);
  let s2: f64 = sinF64(th + 2.0943951023931953);
  let vq: f64 = (2.0 / 3.0) * (-va * s0 - vb * s1 - vc * s2);
  let vd: f64 = (2.0 / 3.0) * (va * c0 + vb * c1 + vc * c2);
  let err: f64 = vq;
  pll.integrator += dt * pll.ki * err;
  let omega: f64 = pll.omegaNom + pll.kp * err + pll.integrator;
  pll.theta += dt * omega;
  if (pll.theta > MATH_TWO_PI) pll.theta -= MATH_TWO_PI;
  if (pll.theta < 0.0) pll.theta += MATH_TWO_PI;
  pll.freqHz = omega / MATH_TWO_PI;
  return vd;
}

@no_gc
export fn abcToDq0Kernel(
  va: f64,
  vb: f64,
  vc: f64,
  theta: f64,
  outDq0: ptr<f64>
): void {
  let s0: f64 = sinF64(theta);
  let c0: f64 = cosF64(theta);
  let s1: f64 = sinF64(theta - 2.0943951023931953);
  let c1: f64 = cosF64(theta - 2.0943951023931953);
  let s2: f64 = sinF64(theta + 2.0943951023931953);
  let c2: f64 = cosF64(theta + 2.0943951023931953);
  outDq0[0] = (2.0 / 3.0) * (va * c0 + vb * c1 + vc * c2);
  outDq0[1] = (2.0 / 3.0) * (-va * s0 - vb * s1 - vc * s2);
  outDq0[2] = (1.0 / 3.0) * (va + vb + vc);
}

@no_gc
export fn dq0ToAbcKernel(
  vd: f64,
  vq: f64,
  v0: f64,
  theta: f64,
  outAbc: ptr<f64>
): void {
  let s0: f64 = sinF64(theta);
  let c0: f64 = cosF64(theta);
  let s1: f64 = sinF64(theta - 2.0943951023931953);
  let c1: f64 = cosF64(theta - 2.0943951023931953);
  let s2: f64 = sinF64(theta + 2.0943951023931953);
  let c2: f64 = cosF64(theta + 2.0943951023931953);
  outAbc[0] = vd * c0 - vq * s0 + v0;
  outAbc[1] = vd * c1 - vq * s1 + v0;
  outAbc[2] = vd * c2 - vq * s2 + v0;
}

// ============================================================================
// 8. Outer Tap/Shunt Controls, 3-Phase Coupled RL, & ULM Rational Convolution
// ============================================================================

@no_gc
export fn pfAdjustTapsAndShuntsKernel(
  pf: ptr<PowerFlowSolver>,
  vMinPu: f64,
  vMaxPu: f64,
  shuntStepPu: f64
): bool {
  let changed: bool = false;
  for (let i: i32 = 0; i < pf.nBuses; i += 1) {
    if (pf.busType[i] == 2) {
      let vm: f64 = pf.vm[i];
      if (vm < vMinPu) {
        pf.bShuntPu[i] += shuntStepPu;
        changed = true;
      } else if (vm > vMaxPu) {
        pf.bShuntPu[i] -= shuntStepPu;
        changed = true;
      }
    }
  }
  return changed;
}

export struct UlmPoleFilter {
  alpha: f64;
  beta: f64;
  state: f64;
}

@no_gc
export fn ulmPoleStepKernel(f: ptr<UlmPoleFilter>, xIn: f64): f64 {
  let y: f64 = f.alpha * f.state + f.beta * xIn;
  f.state = y;
  return y;
}

@no_gc
export fn emtAddCoupledRl3PhKernel(
  s: ptr<EmtSolver>,
  fromA: EmtNodeId,
  fromB: EmtNodeId,
  fromC: EmtNodeId,
  toA: EmtNodeId,
  toB: EmtNodeId,
  toC: EmtNodeId,
  rSelf: f64,
  lSelf: f64,
  lMut: f64
): void {
  // Stamp 3 phase self-RL branches and mutual coupling paths
  emtAddBranchKernel(s, EmtBranchKind.SeriesRl, fromA, toA, rSelf, lSelf, 0.0);
  emtAddBranchKernel(s, EmtBranchKind.SeriesRl, fromB, toB, rSelf, lSelf, 0.0);
  emtAddBranchKernel(s, EmtBranchKind.SeriesRl, fromC, toC, rSelf, lSelf, 0.0);
  if (fabs(lMut) > 1.0e-9) {
    emtAddBranchKernel(s, EmtBranchKind.Inductor, fromA, fromB, 0.0, lMut, 0.0);
    emtAddBranchKernel(s, EmtBranchKind.Inductor, fromB, fromC, 0.0, lMut, 0.0);
  }
}

export struct Ieeet1State {
  ka: f64;
  ta: f64;
  ke: f64;
  te: f64;
  vrMax: f64;
  vrMin: f64;
  vRef: f64;
  vr: f64;
  efd: f64;
}

@no_gc
export fn ieeet1StepKernel(e: ptr<Ieeet1State>, dt: f64, vtMag: f64): f64 {
  let err: f64 = e.vRef - vtMag;
  let ta: f64 = e.ta > 1.0e-6 ? e.ta : 0.05;
  let te: f64 = e.te > 1.0e-6 ? e.te : 0.5;
  let vrNext: f64 = e.vr + (dt / ta) * (e.ka * err - e.vr);
  if (vrNext > e.vrMax) vrNext = e.vrMax;
  if (vrNext < e.vrMin) vrNext = e.vrMin;
  e.vr = vrNext;
  e.efd += (dt / te) * (vrNext - e.ke * e.efd);
  return e.efd;
}

export struct Repca1State {
  kp: f64;
  ki: f64;
  vRef: f64;
  qMax: f64;
  qMin: f64;
  qInt: f64;
  qOut: f64;
}

@no_gc
export fn repca1StepKernel(r: ptr<Repca1State>, dt: f64, vtMag: f64): f64 {
  let err: f64 = r.vRef - vtMag;
  r.qInt += dt * r.ki * err;
  let q: f64 = r.kp * err + r.qInt;
  if (q > r.qMax) q = r.qMax;
  if (q < r.qMin) q = r.qMin;
  r.qOut = q;
  return q;
}
