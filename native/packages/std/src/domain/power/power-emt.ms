// SPDX-License-Identifier: AGPL-3.0-or-later
// EmtSolver: Dommel Trapezoidal Companion-Circuit Electromagnetic Transients Solver.
// Reuses native stdlib linear-memory arenas and sparse LDL^T CSR solver (`math/sparse`, `math/sparse-lu`).

import { TAU, abs, cos } from "../../core/math";
import { CsrMatrix } from "../../math/sparse";
import { sparseLuSolveLdltCsr } from "../../math/sparse-lu";
import { alloc, allocUninit } from "../../mem/arena";
import { zeroBytes } from "../../mem/bytes";

export enum EmtBranchKind {
  Resistor = 0,
  Inductor = 1,
  Capacitor = 2,
  SeriesRl = 3,
  SeriesRlc = 4,
  ParallelRlc = 5,
  Switch = 6,
  BergeronLine = 7,
}

export enum EmtSourceKind {
  Dc = 0,
  Cosine = 1,
  Step = 2,
}

// Factors row-major n x n matrix `a` in place into P * A = L * U with partial pivoting.
export function emtLuFactor(n: i32, a: f64*, piv: i32*): bool {
  if (n <= 0) return false;
  unsafe {
    let maxA: f64 = 0.0;
    let total: i32 = n * n;
    for (let idx: i32 = 0; idx < total; idx += 1) {
      let v: f64 = abs(a[idx]);
      if (v > maxA) maxA = v;
    }
    if (maxA == 0.0) return false;
    let singTol: f64 = 1.0e-15 * maxA;

    for (let k: i32 = 0; k < n; k += 1) {
      let pRow: i32 = k;
      let pivAbs: f64 = abs(a[k * n + k]);
      for (let r: i32 = k + 1; r < n; r += 1) {
        let cand: f64 = abs(a[r * n + k]);
        if (cand > pivAbs) {
          pivAbs = cand;
          pRow = r;
        }
      }
      if (pivAbs <= singTol) return false;
      piv[k] = pRow;
      if (pRow != k) {
        let rowK: i32 = k * n;
        let rowP: i32 = pRow * n;
        for (let c: i32 = 0; c < n; c += 1) {
          let tmp: f64 = a[rowK + c];
          a[rowK + c] = a[rowP + c];
          a[rowP + c] = tmp;
        }
      }
      let rowK: i32 = k * n;
      let diag: f64 = a[rowK + k];
      for (let r: i32 = k + 1; r < n; r += 1) {
        let rowR: i32 = r * n;
        let factor: f64 = a[rowR + k] / diag;
        a[rowR + k] = factor;
        for (let c: i32 = k + 1; c < n; c += 1) {
          a[rowR + c] -= factor * a[rowK + c];
        }
      }
    }
  }
  return true;
}

// Solves A * out = rhs using LU factorization produced by `emtLuFactor`.
export function emtLuSolve(n: i32, lu: f64*, piv: i32*, rhs: f64*, out: f64*): void {
  if (n <= 0) return;
  unsafe {
    for (let i: i32 = 0; i < n; i += 1) {
      out[i] = rhs[i];
    }
    for (let k: i32 = 0; k < n; k += 1) {
      let pRow: i32 = piv[k];
      if (pRow != k) {
        let tmp: f64 = out[k];
        out[k] = out[pRow];
        out[pRow] = tmp;
      }
    }
    for (let i: i32 = 1; i < n; i += 1) {
      let sum: f64 = out[i];
      let rowI: i32 = i * n;
      for (let j: i32 = 0; j < i; j += 1) {
        sum -= lu[rowI + j] * out[j];
      }
      out[i] = sum;
    }
    let i: i32 = n;
    while (i > 0) {
      i -= 1;
      let sum: f64 = out[i];
      let rowI: i32 = i * n;
      for (let j: i32 = i + 1; j < n; j += 1) {
        sum -= lu[rowI + j] * out[j];
      }
      out[i] = sum / lu[rowI + i];
    }
  }
}

// Builds a CSR matrix from row-major dense `n x n` matrix dropping entries with |v| <= dropTol.
export function emtCsrFromDense(rows: i32, cols: i32, dense: f64*, dropTol: f64): CsrMatrix {
  let nnz: isize = 0;
  unsafe {
    let total: i32 = rows * cols;
    for (let i: i32 = 0; i < total; i += 1) {
      if (abs(dense[i]) > dropTol) nnz += 1;
    }
    let rp: isize* = alloc(((rows + 1) as usize) * sizeof(isize)) as isize*;
    let allocNnz: isize = nnz if nnz > 0 else 1;
    let ci: isize* = alloc((allocNnz as usize) * sizeof(isize)) as isize*;
    let vp: f64* = alloc((allocNnz as usize) * sizeof(f64)) as f64*;
    let pos: isize = 0;
    for (let r: i32 = 0; r < rows; r += 1) {
      rp[r as isize] = pos;
      let rowOff: i32 = r * cols;
      for (let c: i32 = 0; c < cols; c += 1) {
        let val: f64 = dense[rowOff + c];
        if (abs(val) > dropTol) {
          ci[pos] = c as isize;
          vp[pos] = val;
          pos += 1;
        }
      }
    }
    rp[rows as isize] = pos;
    return CsrMatrix.fromRaw(rows as isize, cols as isize, nnz, rp, ci, vp);
  }
}

function emtBranchKindToInt(kind: EmtBranchKind): i32 {
  if (kind == EmtBranchKind.Inductor) return 1;
  if (kind == EmtBranchKind.Capacitor) return 2;
  if (kind == EmtBranchKind.SeriesRl) return 3;
  if (kind == EmtBranchKind.SeriesRlc) return 4;
  if (kind == EmtBranchKind.ParallelRlc) return 5;
  if (kind == EmtBranchKind.Switch) return 6;
  if (kind == EmtBranchKind.BergeronLine) return 7;
  return 0;
}

function emtSourceKindToInt(kind: EmtSourceKind): i32 {
  if (kind == EmtSourceKind.Cosine) return 1;
  if (kind == EmtSourceKind.Step) return 2;
  return 0;
}

export class EmtSolver {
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
  brKind: i32*;
  brFrom: i32*;
  brTo: i32*;
  brR: f64*;
  brL: f64*;
  brC: f64*;
  brGL: f64*;
  brAlphaL: f64*;
  brGC: f64*;
  brGTotal: f64*;
  brIHistL: f64*;
  brIHistC: f64*;
  brVCap: f64*;
  brIPrev: f64*;
  brCurrent: f64*;
  brClosed: i32*;
  brROff: f64*;
  brTauSteps: i32*;
  brZc: f64*;
  brHistRingFrom: f64*;
  brHistRingTo: f64*;
  brHistHead: i32*;
  brIHistFrom: f64*;
  brIHistTo: f64*;

  // Voltage sources with internal series conductance (Norton companion)
  srcKind: i32*;
  srcNode: i32*;
  srcAmp: f64*;
  srcFreqHz: f64*;
  srcPhaseRad: f64*;
  srcGInt: f64*;

  // Node voltages & factored nodal conductance matrix (dense LU or sparse CSR)
  vNode: f64*;
  vPrev: f64*;
  gLu: f64*;
  gPiv: i32*;
  rhsBuf: f64*;
  hasCsr: bool;
  gCsrNnz: isize;
  gCsrRowPtr: isize*;
  gCsrColIdx: isize*;
  gCsrVals: f64*;

  addBranch(
    kind: EmtBranchKind,
    srcNode: i32,
    dstNode: i32,
    rOhm: f64,
    lHenry: f64,
    cFarad: f64
  ): i32 {
    return emtAddBranchKernel(this, kind, srcNode, dstNode, rOhm, lHenry, cFarad);
  }

  addSource(
    kind: EmtSourceKind,
    node: i32,
    ampVolts: f64,
    freqHz: f64,
    phaseRad: f64,
    rInternalOhm: f64
  ): i32 {
    return emtAddSourceKernel(this, kind, node, ampVolts, freqHz, phaseRad, rInternalOhm);
  }

  addSwitch(srcNode: i32, dstNode: i32, rOnOhm: f64, rOffOhm: f64, closed: bool): i32 {
    return emtAddSwitchKernel(this, srcNode, dstNode, rOnOhm, rOffOhm, closed);
  }

  setSwitchState(brId: i32, closed: bool): void {
    emtSetSwitchStateKernel(this, brId, closed);
  }

  addBergeronLine(fromNode: i32, toNode: i32, zcOhm: f64, tauSec: f64, rTotalOhm: f64): i32 {
    return emtAddBergeronLineKernel(this, fromNode, toNode, zcOhm, tauSec, rTotalOhm);
  }

  factorSystem(): bool {
    return emtFactorSystemKernel(this);
  }

  factorSystemSparse(): bool {
    return emtFactorSystemSparseKernel(this);
  }

  factorSystemDirectCsr(): bool {
    return emtFactorSystemDirectCsrKernel(this);
  }

  step(): bool {
    return emtStepKernel(this);
  }

  getNodeVoltage(node: i32): f64 {
    if (node < 0 || node >= this.nNodes) return 0.0;
    unsafe {
      return this.vNode[node];
    }
  }

  getBranchCurrent(br: i32): f64 {
    if (br < 0 || br >= this.nBranches) return 0.0;
    unsafe {
      return this.brCurrent[br];
    }
  }
}

export function emtSolverNew(nNodes: i32, maxBranches: i32, maxSources: i32, dt: f64): EmtSolver {
  let s: EmtSolver = new EmtSolver();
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
  s.hasCsr = false;
  s.gCsrNnz = 0;
  s.gCsrRowPtr = 0 as isize*;
  s.gCsrColIdx = 0 as isize*;
  s.gCsrVals = 0 as f64*;

  unsafe {
    let cbU: usize = cb as usize;
    let csU: usize = cs as usize;
    let nnU: usize = nn as usize;

    s.brKind = alloc(cbU * 4usize) as i32*;
    s.brFrom = alloc(cbU * 4usize) as i32*;
    s.brTo = alloc(cbU * 4usize) as i32*;
    s.brR = alloc(cbU * 8usize) as f64*;
    s.brL = alloc(cbU * 8usize) as f64*;
    s.brC = alloc(cbU * 8usize) as f64*;
    s.brGL = alloc(cbU * 8usize) as f64*;
    s.brAlphaL = alloc(cbU * 8usize) as f64*;
    s.brGC = alloc(cbU * 8usize) as f64*;
    s.brGTotal = alloc(cbU * 8usize) as f64*;
    s.brIHistL = alloc(cbU * 8usize) as f64*;
    s.brIHistC = alloc(cbU * 8usize) as f64*;
    s.brVCap = alloc(cbU * 8usize) as f64*;
    s.brIPrev = alloc(cbU * 8usize) as f64*;
    s.brCurrent = alloc(cbU * 8usize) as f64*;
    s.brClosed = alloc(cbU * 4usize) as i32*;
    s.brROff = alloc(cbU * 8usize) as f64*;
    s.brTauSteps = alloc(cbU * 4usize) as i32*;
    s.brZc = alloc(cbU * 8usize) as f64*;
    s.brHistRingFrom = 0 as f64*;
    s.brHistRingTo = 0 as f64*;
    s.brHistHead = alloc(cbU * 4usize) as i32*;
    s.brIHistFrom = alloc(cbU * 8usize) as f64*;
    s.brIHistTo = alloc(cbU * 8usize) as f64*;
    for (let i: i32 = 0; i < cb; i += 1) {
      s.brClosed[i] = 1;
      s.brROff[i] = 1.0e8;
      s.brTauSteps[i] = 0;
      s.brZc[i] = 400.0;
      s.brHistHead[i] = 0;
      s.brIHistFrom[i] = 0.0;
      s.brIHistTo[i] = 0.0;
    }

    s.srcKind = alloc(csU * 4usize) as i32*;
    s.srcNode = alloc(csU * 4usize) as i32*;
    s.srcAmp = alloc(csU * 8usize) as f64*;
    s.srcFreqHz = alloc(csU * 8usize) as f64*;
    s.srcPhaseRad = alloc(csU * 8usize) as f64*;
    s.srcGInt = alloc(csU * 8usize) as f64*;

    s.vNode = alloc(nnU * 8usize) as f64*;
    s.vPrev = alloc(nnU * 8usize) as f64*;
    s.gLu = alloc(nnU * nnU * 8usize) as f64*;
    s.gPiv = alloc(nnU * 4usize) as i32*;
    s.rhsBuf = alloc(nnU * 8usize) as f64*;
  }
  return s;
}

export function emtAddBranchKernel(
  s: EmtSolver,
  kind: EmtBranchKind,
  srcNode: i32,
  dstNode: i32,
  rOhm: f64,
  lHenry: f64,
  cFarad: f64
): i32 {
  let idx: i32 = s.nBranches;
  if (idx >= s.capBranches) return -1;
  s.nBranches = idx + 1;
  s.factored = false;
  s.hasCsr = false;

  let kInt: i32 = emtBranchKindToInt(kind);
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

  unsafe {
    s.brKind[idx] = kInt;
    s.brFrom[idx] = srcNode;
    s.brTo[idx] = dstNode;
    s.brR[idx] = rOhm;
    s.brL[idx] = lHenry;
    s.brC[idx] = cFarad;
    s.brGL[idx] = gL;
    s.brAlphaL[idx] = alphaL;
    s.brGC[idx] = gC;
    s.brGTotal[idx] = gTotal;
    s.brIHistL[idx] = 0.0;
    s.brIHistC[idx] = 0.0;
    s.brVCap[idx] = 0.0;
    s.brIPrev[idx] = 0.0;
    s.brCurrent[idx] = 0.0;
  }
  return idx;
}

export function emtAddSourceKernel(
  s: EmtSolver,
  kind: EmtSourceKind,
  node: i32,
  ampVolts: f64,
  freqHz: f64,
  phaseRad: f64,
  rInternalOhm: f64
): i32 {
  let idx: i32 = s.nSources;
  if (idx >= s.capSources) return -1;
  s.nSources = idx + 1;
  s.factored = false;
  s.hasCsr = false;

  let kInt: i32 = emtSourceKindToInt(kind);
  let rInt: f64 = rInternalOhm if rInternalOhm > 1.0e-6 else 1.0e-3;
  unsafe {
    s.srcKind[idx] = kInt;
    s.srcNode[idx] = node;
    s.srcAmp[idx] = ampVolts;
    s.srcFreqHz[idx] = freqHz;
    s.srcPhaseRad[idx] = phaseRad;
    s.srcGInt[idx] = 1.0 / rInt;
  }
  return idx;
}

export function emtAddSwitchKernel(
  s: EmtSolver,
  srcNode: i32,
  dstNode: i32,
  rOnOhm: f64,
  rOffOhm: f64,
  closed: bool
): i32 {
  let idx: i32 = emtAddBranchKernel(s, EmtBranchKind.Switch, srcNode, dstNode, rOnOhm, 0.0, 0.0);
  if (idx < 0) return idx;
  let rOn: f64 = rOnOhm if rOnOhm > 1.0e-9 else 1.0e-4;
  let rOff: f64 = rOffOhm if rOffOhm > 1.0 else 1.0e8;
  unsafe {
    s.brR[idx] = rOn;
    s.brROff[idx] = rOff;
    s.brClosed[idx] = 1 if closed else 0;
    s.brGTotal[idx] = (1.0 / rOn) if closed else (1.0 / rOff);
  }
  return idx;
}

export function emtSetSwitchStateKernel(s: EmtSolver, brId: i32, closed: bool): void {
  unsafe {
    if (brId < 0 || brId >= s.nBranches || s.brKind[brId] != 6) return;
    let nextState: i32 = 1 if closed else 0;
    if (s.brClosed[brId] != nextState) {
      s.brClosed[brId] = nextState;
      s.brGTotal[brId] = (1.0 / s.brR[brId]) if closed else (1.0 / s.brROff[brId]);
      s.factored = false;
      s.hasCsr = false;
      s.cdaStepsLeft = 2;
    }
  }
}

export function emtAddBergeronLineKernel(
  s: EmtSolver,
  fromNode: i32,
  toNode: i32,
  zcOhm: f64,
  tauSec: f64,
  rTotalOhm: f64
): i32 {
  let idx: i32 = emtAddBranchKernel(s, EmtBranchKind.BergeronLine, fromNode, toNode, rTotalOhm, 0.0, 0.0);
  if (idx < 0) return idx;
  let zc: f64 = zcOhm if zcOhm > 1.0e-3 else 400.0;
  let zEff: f64 = zc + 0.25 * rTotalOhm;
  let steps: i32 = ((tauSec / s.dt) + 0.5) as i32;
  if (steps < 1) steps = 1;
  if (steps > 255) steps = 255;
  unsafe {
    s.brZc[idx] = zc;
    s.brGTotal[idx] = 1.0 / zEff;
    s.brTauSteps[idx] = steps;
    s.brHistHead[idx] = 0;
    if ((s.brHistRingFrom as usize) == 0) {
      let maxRing: i32 = s.capBranches * 256;
      s.brHistRingFrom = alloc((maxRing as usize) * 8usize) as f64*;
      s.brHistRingTo = alloc((maxRing as usize) * 8usize) as f64*;
    }
  }
  return idx;
}

function emtAssembleDenseG(s: EmtSolver): void {
  let n: i32 = s.nNodes;
  unsafe {
    zeroBytes(s.gLu as usize, ((n * n) as usize) * 8usize);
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
      if (node >= 0 && node < n) {
        s.gLu[node * n + node] += s.srcGInt[k];
      }
    }
    for (let i: i32 = 0; i < n; i += 1) {
      if (abs(s.gLu[i * n + i]) < 1.0e-12) s.gLu[i * n + i] += 1.0e-9;
    }
  }
}

export function emtFactorSystemKernel(s: EmtSolver): bool {
  let n: i32 = s.nNodes;
  if (n <= 0) return false;
  s.hasCsr = false;
  emtAssembleDenseG(s);
  s.factored = emtLuFactor(n, s.gLu, s.gPiv);
  return s.factored;
}

export function emtFactorSystemSparseKernel(s: EmtSolver): bool {
  let n: i32 = s.nNodes;
  if (n <= 0) return false;
  emtAssembleDenseG(s);
  let m: CsrMatrix = emtCsrFromDense(n, n, s.gLu, 1.0e-15);
  s.gCsrNnz = m.nnz;
  s.gCsrRowPtr = m.rowPtr;
  s.gCsrColIdx = m.colIdx;
  s.gCsrVals = m.values;
  s.hasCsr = m.nnz > 0;
  s.factored = s.hasCsr;
  return s.factored;
}

// Direct O(nnz) CSR assembly for EmtSolver without n x n dense matrix allocation.
export function emtFactorSystemDirectCsrKernel(s: EmtSolver): bool {
  let n: i32 = s.nNodes;
  if (n <= 0) return false;
  let maxNnz: i32 = n + 2 * s.nBranches;
  unsafe {
    let rp: isize* = alloc(((n + 1) as usize) * sizeof(isize)) as isize*;
    let ci: isize* = alloc((maxNnz as usize) * sizeof(isize)) as isize*;
    let vp: f64* = alloc((maxNnz as usize) * sizeof(f64)) as f64*;
    let rowCounts: i32* = allocUninit((n as usize) * 4usize) as i32*;
    let cursor: i32* = allocUninit((n as usize) * 4usize) as i32*;
    for (let i: i32 = 0; i < n; i += 1) rowCounts[i] = 1;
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
    for (let i: i32 = 0; i < n; i += 1) {
      rp[(i + 1) as isize] = rp[i as isize] + (rowCounts[i] as isize);
    }
    let nnz: isize = rp[n as isize];
    for (let i: i32 = 0; i < n; i += 1) {
      let dPos: i32 = rp[i as isize] as i32;
      ci[dPos as isize] = i as isize;
      vp[dPos as isize] = 0.0;
      cursor[i] = dPos + 1;
    }
    for (let b: i32 = 0; b < s.nBranches; b += 1) {
      let f: i32 = s.brFrom[b];
      let t: i32 = s.brTo[b];
      let g: f64 = s.brGTotal[b];
      if (s.brKind[b] == 7) {
        if (f >= 0 && f < n) vp[rp[f as isize]] += g;
        if (t >= 0 && t < n) vp[rp[t as isize]] += g;
      } else {
        if (f >= 0 && f < n) vp[rp[f as isize]] += g;
        if (t >= 0 && t < n) vp[rp[t as isize]] += g;
        if (f >= 0 && f < n && t >= 0 && t < n && f != t) {
          let pf1: i32 = cursor[f];
          ci[pf1 as isize] = t as isize;
          vp[pf1 as isize] = -g;
          cursor[f] = pf1 + 1;
          let pt1: i32 = cursor[t];
          ci[pt1 as isize] = f as isize;
          vp[pt1 as isize] = -g;
          cursor[t] = pt1 + 1;
        }
      }
    }
    for (let k: i32 = 0; k < s.nSources; k += 1) {
      let node: i32 = s.srcNode[k];
      if (node >= 0 && node < n) vp[rp[node as isize]] += s.srcGInt[k];
    }
    for (let i: i32 = 0; i < n; i += 1) {
      if (abs(vp[rp[i as isize]]) < 1.0e-12) vp[rp[i as isize]] += 1.0e-9;
    }
    s.gCsrNnz = nnz;
    s.gCsrRowPtr = rp;
    s.gCsrColIdx = ci;
    s.gCsrVals = vp;
    s.hasCsr = true;
    s.factored = true;
  }
  return true;
}

export function emtStepKernel(s: EmtSolver): bool {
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

function emtStepSingleKernel(s: EmtSolver): bool {
  if (!s.factored) {
    if (!emtFactorSystemKernel(s)) return false;
  }
  let n: i32 = s.nNodes;
  let dt: f64 = s.dt;
  s.time += dt;
  s.stepCount += 1;

  unsafe {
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
        vSrc = s.srcAmp[k] * cos(TAU * s.srcFreqHz[k] * s.time + s.srcPhaseRad[k]);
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
  }

  if (s.hasCsr) {
    let csr: CsrMatrix = CsrMatrix.fromRaw(
      n as isize,
      n as isize,
      s.gCsrNnz,
      s.gCsrRowPtr,
      s.gCsrColIdx,
      s.gCsrVals
    );
    if (!sparseLuSolveLdltCsr(csr, s.rhsBuf, s.vNode)) {
      return false;
    }
  } else {
    emtLuSolve(n, s.gLu, s.gPiv, s.rhsBuf, s.vNode);
  }

  // Update branch currents and trapezoidal history terms for next step
  unsafe {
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
        if (tau < 1) tau = 1;
        let head: i32 = s.brHistHead[b];
        let baseOff: i32 = b * 256;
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
  }
  return true;
}
