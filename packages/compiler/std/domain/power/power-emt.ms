// SPDX-License-Identifier: AGPL-3.0-or-later
// EmtSolver: Dommel Trapezoidal Companion-Circuit Transients Solver (re-exported by std/domain/power/power-systems.ms).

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
export * from "./power-flow";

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

  create(pool: ptr<ScratchPool>, nNodes: i32, maxBranches: i32, maxSources: i32, dt: f64): ptr<EmtSolver> {
    return emtSolverNew(pool, nNodes, maxBranches, maxSources, dt);
  }

  addBranch(
    kind: EmtBranchKind,
    srcNode: EmtNodeId,
    dstNode: EmtNodeId,
    rOhm: f64,
    lHenry: f64,
    cFarad: f64
  ): EmtBranchId {
    return emtAddBranchKernel(this, kind, srcNode, dstNode, rOhm, lHenry, cFarad);
  }

  addSource(
    kind: EmtSourceKind,
    node: EmtNodeId,
    ampVolts: f64,
    freqHz: f64,
    phaseRad: f64,
    rInternalOhm: f64
  ): i32 {
    return emtAddSourceKernel(this, kind, node, ampVolts, freqHz, phaseRad, rInternalOhm);
  }

  factorSystem(): bool {
    return emtFactorSystemKernel(this);
  }

  step(): bool {
    return emtStepKernel(this);
  }

  getNodeVoltage(node: EmtNodeId): f64 {
    let idx: i32 = node as i32;
    if (idx < 0 || idx >= this.nNodes) return 0.0;
    return this.vNode[idx];
  }

  getBranchCurrent(br: EmtBranchId): f64 {
    let idx: i32 = br as i32;
    if (idx < 0 || idx >= this.nBranches) return 0.0;
    return this.brCurrent[idx];
  }
}

export function emtSolverNew(
  pool: ptr<ScratchPool>,
  nNodes: i32,
  maxBranches: i32,
  maxSources: i32,
  dt: f64
): ptr<EmtSolver> {
  let s: ptr<EmtSolver> = pool.allocBytes(sizeof(EmtSolver) as i32) as ptr<EmtSolver>;
  let nn: i32 = nNodes if nNodes > 0 else 1;
  let cb: i32 = maxBranches if maxBranches > 0 else 1;
  let cs: i32 = maxSources if maxSources > 0 else 1;
  s.nNodes = nNodes;
  s.nBranches = 0;
  s.nSources = 0;
  s.capBranches = cb;
  s.capSources = cs;
  s.dt = dt if dt > 1.0e-12 else 5.0e-5;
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
  s.brHistRingFrom = (0usize) as ptr<f64>;
  s.brHistRingTo = (0usize) as ptr<f64>;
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
export function emtAddBranchKernel(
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
  switch (kind) {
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
    gTotal = (1.0 / rOhm) if rOhm > 1.0e-12 else 1.0e6;
  } else if (kInt == 1 || kInt == 3) {
    let rr: f64 = 0.0 if kInt == 1 else rOhm;
    let denom: f64 = 2.0 * lHenry + rr * dt;
    if (denom > 1.0e-15) {
      gL = dt / denom;
      alphaL = (2.0 * lHenry - rr * dt) / denom;
    } else {
      gL = (1.0 / rr) if rr > 1.0e-12 else 1.0e6;
    }
    gTotal = gL;
  } else if (kInt == 2) {
    gC = (2.0 * cFarad) / dt;
    gTotal = gC;
  } else if (kInt == 4) {
    let zEq: f64 = rOhm + (2.0 * lHenry) / dt + (dt / (2.0 * cFarad) if cFarad > 0.0 else 0.0);
    gTotal = (1.0 / zEq) if zEq > 1.0e-15 else 1.0e6;
    gL = gTotal;
  } else {
    let gR: f64 = (1.0 / rOhm) if rOhm > 1.0e-12 else 0.0;
    gL = dt / (2.0 * lHenry) if lHenry > 1.0e-15 else 0.0;
    gC = (2.0 * cFarad) / dt if cFarad > 0.0 else 0.0;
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
export function emtAddSourceKernel(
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
  switch (kind) {
    Dc => { kInt = 0; },
    Cosine => { kInt = 1; },
    Step => { kInt = 2; }
  }
  s.srcKind[idx] = kInt;
  s.srcNode[idx] = node as i32;
  s.srcAmp[idx] = ampVolts;
  s.srcFreqHz[idx] = freqHz;
  s.srcPhaseRad[idx] = phaseRad;
  let rInt: f64 = rInternalOhm if rInternalOhm > 1.0e-6 else 1.0e-3;
  s.srcGInt[idx] = 1.0 / rInt;
  return idx;
}

@no_gc
export function emtAddSwitchKernel(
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
  let rOn: f64 = rOnOhm if rOnOhm > 1.0e-9 else 1.0e-4;
  let rOff: f64 = rOffOhm if rOffOhm > 1.0 else 1.0e8;
  s.brR[idx] = rOn;
  s.brROff[idx] = rOff;
  s.brClosed[idx] = 1 if closed else 0;
  s.brGTotal[idx] = (1.0 / rOn) if closed else (1.0 / rOff);
  return brId;
}

@no_gc
export function emtSetSwitchStateKernel(s: ptr<EmtSolver>, brId: EmtBranchId, closed: bool): void {
  let idx: i32 = brId as i32;
  if (idx < 0 || idx >= s.nBranches || s.brKind[idx] != 6) return;
  let nextState: i32 = 1 if closed else 0;
  if (s.brClosed[idx] != nextState) {
    s.brClosed[idx] = nextState;
    s.brGTotal[idx] = (1.0 / s.brR[idx]) if closed else (1.0 / s.brROff[idx]);
    s.factored = false;
    s.cdaStepsLeft = 2;
  }
}

export function emtAddBergeronLineKernel(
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
  let zc: f64 = zcOhm if zcOhm > 1.0e-3 else 400.0;
  let zEff: f64 = zc + 0.25 * rTotalOhm;
  let steps: i32 = ((tauSec / s.dt) + 0.5) as i32;
  if (steps < 1) steps = 1;
  s.brZc[idx] = zc;
  s.brGTotal[idx] = 1.0 / zEff;
  s.brTauSteps[idx] = steps;
  s.brHistHead[idx] = 0;
  if (s.brHistRingFrom == ((0usize) as ptr<f64>)) {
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
export function emtFactorSystemKernel(s: ptr<EmtSolver>): bool {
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

export function emtFactorSystemSparseKernel(s: ptr<EmtSolver>): bool {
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
export function emtFactorSystemDirectCsrKernel(s: ptr<EmtSolver>, pool: ptr<ScratchPool>): bool {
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
  let m: CsrMatrix = (mp as CsrMatrix);
  m.rows = n; m.cols = n; m.nnz = nnz;
  m.rowPtr = rp as usize; m.colIdx = ci as usize; m.valsPtr = vp as usize;
  s.gCsrPtr = mp;
  s.factored = true;
  return true;
}

@no_gc
export function emtStepKernel(s: ptr<EmtSolver>): bool {
  if (s.cdaStepsLeft > 0) {
    // Critical Damping Adjustment (CDA): two dt/2 steps to damp switching chatter
    let origDt: f64 = s.dt;
    s.dt = 0.5 * origDt;
    let ok1: bool = emtStepSingleKernel(s);
    let ok2: bool = emtStepSingleKernel(s) if ok1 else false;
    s.dt = origDt;
    s.cdaStepsLeft = 0;
    return ok2;
  }
  return emtStepSingleKernel(s);
}

@no_gc
function emtStepSingleKernel(s: ptr<EmtSolver>): bool {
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
      vSrc = s.srcAmp[k] if s.time > 0.0 else 0.0;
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
    let vf: f64 = s.vNode[f] if (f >= 0 && f < n) else 0.0;
    let vt: f64 = s.vNode[t] if (t >= 0 && t < n) else 0.0;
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
      let tau: i32 = s.brTauSteps[b] if s.brTauSteps[b] < 256 else 255;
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
      let halfDtOverC: f64 = dt / (2.0 * cVal) if cVal > 0.0 else 0.0;
      let vCapNew: f64 = s.brVCap[b] + halfDtOverC * (iNew + s.brIPrev[b]);
      s.brVCap[b] = vCapNew;
      s.brIPrev[b] = iNew;
      s.brCurrent[b] = iNew;
      let lTerm: f64 = (2.0 * s.brL[b]) / dt - s.brR[b] - halfDtOverC;
      s.brIHistL[b] = gTot * (vBr - 2.0 * vCapNew + lTerm * iNew);
    } else {
      let gR: f64 = (1.0 / s.brR[b]) if s.brR[b] > 1.0e-12 else 0.0;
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

