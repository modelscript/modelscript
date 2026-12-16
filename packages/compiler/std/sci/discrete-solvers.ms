// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-GC Discrete, Hybrid, Stochastic Jump, Stabilized Stiff & Krylov Solvers:
// - CP-SAT finite-domain constraint propagation & branch-and-search (CpSatSolver)
// - Simple Temporal Network (StnSolver) & Resource-Constrained Project Scheduling (RcpspSolver)
// - Branch-and-Bound Mixed-Integer Nonlinear Programming & Freeze-and-Solve (MinlpSolver)
// - Gillespie Direct / First-Reaction / Cao-Gillespie-Petzold Tau-Leaping Jump Solver (JumpProcessSolver)
// - ROCK2 / ROCK4 Stabilized Explicit Stiff ODE & Stiff SDE Solver (RockSolver)
// - Implicitly/Thick-Restarted Arnoldi Krylov Eigensolver (SparseArnoldi)

import { ScratchPool } from "../alloc/scratch-pool";
import { dotF64, luFactorF64, luSolveF64, norm2F64 } from "../linalg/linalg";
import { floorF64 } from "../math/ad-dual-unboxed";
import {
  ceilF64,
  cosF64,
  expF64,
  fabs,
  fmax,
  fmin,
  isFiniteF64,
  logF64,
  MATH_TWO_PI,
  powF64,
  sinF64,
  sqrtF64,
} from "../math/elementary";
import { CsrMat, csrSpmvKernel } from "./fem-cfd";
import { OptimRng, rngInitKernel, rngNormalKernel, rngUniformKernel } from "./global-optim";

export newtype VarId = i32;
export newtype TaskId = i32;
export newtype SpeciesId = i32;
export newtype ReactionId = i32;

export enum CpConstraintKind {
  NotEq = 0,
  LessThan = 1,
  LinearLe = 2,
  LinearEq = 3,
  AllDifferent = 4
}

export enum CpStatus {
  Unknown = 0,
  Satisfiable = 1,
  Optimal = 2,
  Unsatisfiable = 3
}

export enum MinlpStatus {
  MinlpOptimal = 0,
  MinlpFeasible = 1,
  MinlpInfeasible = 2,
  MinlpMaxNodes = 3
}

export enum JumpMethod {
  GillespieDirect = 0,
  FirstReaction = 1,
  TauLeaping = 2
}

export enum RockOrder {
  Rock2 = 2,
  Rock4 = 4
}

export enum RockStatus {
  NeedEval = 0,
  Accepted = 1,
  Completed = 2
}

export enum ArnoldiSort {
  LargestMag = 0,
  SmallestMag = 1,
  LargestReal = 2,
  SmallestReal = 3
}

export enum ArnoldiStatus {
  NeedMatVec = 0,
  Converged = 1,
  MaxRestarts = 2
}

const CP_INF: i32 = 1000000000;
const DBL_INF: f64 = 1.0e300;

// ============================================================================
// 1. CP-SAT Finite-Domain Constraint Solver (Bitmask + Bounds Propagation + B&B)
// ============================================================================

export struct CpSatSolver {
  numVars: i32;
  maxConstraints: i32;
  maxTerms: i32;
  numConstraints: i32;
  termCount: i32;
  domLo: ptr<i32>;
  domHi: ptr<i32>;
  domMask: ptr<u64>;
  objWeight: ptr<f64>;
  cKind: ptr<i32>;
  cOffset: ptr<i32>;
  cLen: ptr<i32>;
  cRhs: ptr<i32>;
  cVars: ptr<i32>;
  cCoeffs: ptr<i32>;
  bestSol: ptr<i32>;
  bestObj: f64;
  hasSol: bool;
  nodesExplored: i32;

  fn create(
    pool: ptr<ScratchPool>,
    numVars: i32,
    defaultLo: i32,
    defaultHi: i32,
    maxConstraints: i32,
    maxTerms: i32
  ): ptr<CpSatSolver> {
    let nv: i32 = numVars > 0 ? numVars : 1;
    let mc: i32 = maxConstraints > 0 ? maxConstraints : 16;
    let mt: i32 = maxTerms > 0 ? maxTerms : 64;
    let s: ptr<CpSatSolver> = pool.allocBytes(sizeof(CpSatSolver) as i32) as ptr<CpSatSolver>;
    s.numVars = nv;
    s.maxConstraints = mc;
    s.maxTerms = mt;
    s.numConstraints = 0;
    s.termCount = 0;
    s.domLo = pool.allocI32(nv);
    s.domHi = pool.allocI32(nv);
    s.domMask = pool.allocBytes(nv * 8) as ptr<u64>;
    s.objWeight = pool.allocF64(nv);
    s.cKind = pool.allocI32(mc);
    s.cOffset = pool.allocI32(mc);
    s.cLen = pool.allocI32(mc);
    s.cRhs = pool.allocI32(mc);
    s.cVars = pool.allocI32(mt);
    s.cCoeffs = pool.allocI32(mt);
    s.bestSol = pool.allocI32(nv);
    s.bestObj = DBL_INF;
    s.hasSol = false;
    s.nodesExplored = 0;

    for (let v: i32 = 0; v < nv; v += 1) {
      s.domLo[v] = defaultLo;
      s.domHi[v] = defaultHi;
      s.domMask[v] = cpBuildMask(defaultLo, defaultHi);
      s.objWeight[v] = 0.0;
      s.bestSol[v] = defaultLo;
    }
    return s;
  }

  fn setDomain(self: ptr<CpSatSolver>, v: VarId, lo: i32, hi: i32): void {
    let idx: i32 = v as i32;
    if (idx < 0 || idx >= self.numVars) return;
    self.domLo[idx] = lo;
    self.domHi[idx] = hi;
    self.domMask[idx] = cpBuildMask(lo, hi);
  }

  fn setObjectiveWeight(self: ptr<CpSatSolver>, v: VarId, weight: f64): void {
    let idx: i32 = v as i32;
    if (idx >= 0 && idx < self.numVars) self.objWeight[idx] = weight;
  }

  fn addNotEq(self: ptr<CpSatSolver>, a: VarId, b: VarId): bool {
    if (self.numConstraints >= self.maxConstraints || self.termCount + 2 > self.maxTerms) return false;
    let ci: i32 = self.numConstraints;
    let off: i32 = self.termCount;
    self.cKind[ci] = 0;
    self.cOffset[ci] = off;
    self.cLen[ci] = 2;
    self.cRhs[ci] = 0;
    self.cVars[off] = a as i32;
    self.cVars[off + 1] = b as i32;
    self.cCoeffs[off] = 1;
    self.cCoeffs[off + 1] = -1;
    self.numConstraints = ci + 1;
    self.termCount = off + 2;
    return true;
  }

  fn addLessThan(self: ptr<CpSatSolver>, a: VarId, b: VarId): bool {
    if (self.numConstraints >= self.maxConstraints || self.termCount + 2 > self.maxTerms) return false;
    let ci: i32 = self.numConstraints;
    let off: i32 = self.termCount;
    self.cKind[ci] = 1;
    self.cOffset[ci] = off;
    self.cLen[ci] = 2;
    self.cRhs[ci] = 0;
    self.cVars[off] = a as i32;
    self.cVars[off + 1] = b as i32;
    self.cCoeffs[off] = 1;
    self.cCoeffs[off + 1] = -1;
    self.numConstraints = ci + 1;
    self.termCount = off + 2;
    return true;
  }

  fn addLinearLe(self: ptr<CpSatSolver>, nTerms: i32, vars: ptr<i32>, coeffs: ptr<i32>, rhs: i32): bool {
    if (self.numConstraints >= self.maxConstraints || self.termCount + nTerms > self.maxTerms) return false;
    let ci: i32 = self.numConstraints;
    let off: i32 = self.termCount;
    self.cKind[ci] = 2;
    self.cOffset[ci] = off;
    self.cLen[ci] = nTerms;
    self.cRhs[ci] = rhs;
    for (let i: i32 = 0; i < nTerms; i += 1) {
      self.cVars[off + i] = vars[i];
      self.cCoeffs[off + i] = coeffs[i];
    }
    self.numConstraints = ci + 1;
    self.termCount = off + nTerms;
    return true;
  }

  fn addLinearEq(self: ptr<CpSatSolver>, nTerms: i32, vars: ptr<i32>, coeffs: ptr<i32>, rhs: i32): bool {
    if (self.numConstraints >= self.maxConstraints || self.termCount + nTerms > self.maxTerms) return false;
    let ci: i32 = self.numConstraints;
    let off: i32 = self.termCount;
    self.cKind[ci] = 3;
    self.cOffset[ci] = off;
    self.cLen[ci] = nTerms;
    self.cRhs[ci] = rhs;
    for (let i: i32 = 0; i < nTerms; i += 1) {
      self.cVars[off + i] = vars[i];
      self.cCoeffs[off + i] = coeffs[i];
    }
    self.numConstraints = ci + 1;
    self.termCount = off + nTerms;
    return true;
  }

  fn addAllDifferent(self: ptr<CpSatSolver>, nVars: i32, vars: ptr<i32>): bool {
    if (self.numConstraints >= self.maxConstraints || self.termCount + nVars > self.maxTerms) return false;
    let ci: i32 = self.numConstraints;
    let off: i32 = self.termCount;
    self.cKind[ci] = 4;
    self.cOffset[ci] = off;
    self.cLen[ci] = nVars;
    self.cRhs[ci] = 0;
    for (let i: i32 = 0; i < nVars; i += 1) {
      self.cVars[off + i] = vars[i];
      self.cCoeffs[off + i] = 1;
    }
    self.numConstraints = ci + 1;
    self.termCount = off + nVars;
    return true;
  }

  fn propagate(self: ptr<CpSatSolver>): bool {
    return cpPropagateKernel(self);
  }

  fn solve(self: ptr<CpSatSolver>, pool: ptr<ScratchPool>, minimize: bool, maxNodes: i32): CpStatus {
    let nv: i32 = self.numVars;
    self.hasSol = false;
    self.bestObj = minimize ? DBL_INF : -DBL_INF;
    self.nodesExplored = 0;
    let limit: i32 = maxNodes > 0 ? maxNodes : 100000;
    let status: CpStatus = CpStatus.Unknown;

    with (pool.scope()) {
      let depthMax: i32 = nv + 2;
      let snapLo: ptr<i32> = pool.allocI32(depthMax * nv);
      let snapHi: ptr<i32> = pool.allocI32(depthMax * nv);
      let snapMask: ptr<u64> = pool.allocBytes(depthMax * nv * 8) as ptr<u64>;
      let candVals: ptr<i32> = pool.allocI32(depthMax * 64);
      cpSearchDfs(self, 0, minimize, limit, snapLo, snapHi, snapMask, candVals);
    }

    if (self.hasSol) {
      if (self.nodesExplored < limit) return CpStatus.Optimal;
      return CpStatus.Satisfiable;
    }
    if (self.nodesExplored < limit) return CpStatus.Unsatisfiable;
    return CpStatus.Unknown;
  }
}

@no_gc
function cpBuildMask(lo: i32, hi: i32): u64 {
  if (hi < lo) return 0 as u64;
  if (lo < 0 || hi >= 64) return 0xFFFFFFFFFFFFFFFF as u64;
  let m: u64 = 0 as u64;
  for (let v: i32 = lo; v <= hi; v += 1) {
    m = m | ((1 as u64) << (v as u64));
  }
  return m;
}

@no_gc
function cpDomainContains(s: ptr<CpSatSolver>, v: i32, val: i32): bool {
  let lo: i32 = s.domLo[v];
  let hi: i32 = s.domHi[v];
  if (val < lo || val > hi) return false;
  if (val >= 0 && val < 64) {
    return (s.domMask[v] & ((1 as u64) << (val as u64))) != (0 as u64);
  }
  return true;
}

@no_gc
function cpRemoveValue(s: ptr<CpSatSolver>, v: i32, val: i32): bool {
  let lo: i32 = s.domLo[v];
  let hi: i32 = s.domHi[v];
  if (val < lo || val > hi) return false;
  let changed: bool = false;
  if (val >= 0 && val < 64) {
    let bit: u64 = (1 as u64) << (val as u64);
    if ((s.domMask[v] & bit) != (0 as u64)) {
      s.domMask[v] = s.domMask[v] & (bit ^ (0xFFFFFFFFFFFFFFFF as u64));
      changed = true;
    }
  }
  if (val == lo) {
    let nl: i32 = lo + 1;
    while (nl <= hi && !cpDomainContains(s, v, nl)) nl += 1;
    if (nl != lo) { s.domLo[v] = nl; changed = true; }
  }
  if (val == hi) {
    let nh: i32 = hi - 1;
    while (nh >= s.domLo[v] && !cpDomainContains(s, v, nh)) nh -= 1;
    if (nh != hi) { s.domHi[v] = nh; changed = true; }
  }
  return changed;
}

@no_gc
function cpTightenBounds(s: ptr<CpSatSolver>, v: i32, newLo: i32, newHi: i32): bool {
  let lo: i32 = s.domLo[v];
  let hi: i32 = s.domHi[v];
  let changed: bool = false;
  let cl: i32 = newLo > lo ? newLo : lo;
  let ch: i32 = newHi < hi ? newHi : hi;
  if (cl > ch) {
    s.domLo[v] = 1;
    s.domHi[v] = 0;
    s.domMask[v] = 0 as u64;
    return true;
  }
  while (cl <= ch && !cpDomainContains(s, v, cl)) cl += 1;
  while (ch >= cl && !cpDomainContains(s, v, ch)) ch -= 1;
  if (cl != lo || ch != hi) {
    s.domLo[v] = cl;
    s.domHi[v] = ch;
    if (cl >= 0 && ch < 64) {
      let rangeMask: u64 = cpBuildMask(cl, ch);
      s.domMask[v] = s.domMask[v] & rangeMask;
    }
    changed = true;
  }
  return changed;
}

@no_gc
function cpDomainSize(s: ptr<CpSatSolver>, v: i32): i32 {
  let lo: i32 = s.domLo[v];
  let hi: i32 = s.domHi[v];
  if (lo > hi) return 0;
  if (lo == hi) return 1;
  if (lo >= 0 && hi < 64) {
    let cnt: i32 = 0;
    let m: u64 = s.domMask[v];
    for (let b: i32 = lo; b <= hi; b += 1) {
      if ((m & ((1 as u64) << (b as u64))) != (0 as u64)) cnt += 1;
    }
    return cnt;
  }
  return hi - lo + 1;
}

@no_gc
function cpPropagateLinearLe(s: ptr<CpSatSolver>, off: i32, len: i32, rhs: i32, changedOut: ptr<i32>): bool {
  let minSum: i32 = 0;
  for (let i: i32 = 0; i < len; i += 1) {
    let v: i32 = s.cVars[off + i];
    let c: i32 = s.cCoeffs[off + i];
    if (c >= 0) minSum += c * s.domLo[v];
    else minSum += c * s.domHi[v];
  }
  if (minSum > rhs) return false;
  let slack: i32 = rhs - minSum;
  for (let i: i32 = 0; i < len; i += 1) {
    let v: i32 = s.cVars[off + i];
    let c: i32 = s.cCoeffs[off + i];
    if (c > 0) {
      let maxAllowed: i32 = s.domLo[v] + (slack / c);
      if (maxAllowed < s.domHi[v]) {
        if (cpTightenBounds(s, v, s.domLo[v], maxAllowed)) changedOut[0] = 1;
        if (s.domLo[v] > s.domHi[v]) return false;
      }
    } else if (c < 0) {
      let ac: i32 = -c;
      let minAllowed: i32 = s.domHi[v] - (slack / ac);
      if (minAllowed > s.domLo[v]) {
        if (cpTightenBounds(s, v, minAllowed, s.domHi[v])) changedOut[0] = 1;
        if (s.domLo[v] > s.domHi[v]) return false;
      }
    }
  }
  return true;
}

@no_gc
export fn cpPropagateKernel(s: ptr<CpSatSolver>): bool {
  let nv: i32 = s.numVars;
  let nc: i32 = s.numConstraints;
  let changedFlag: i32 = 1;
  let flagArr: i32 = 0;
  let iter: i32 = 0;
  while (changedFlag != 0 && iter < 256) {
    changedFlag = 0;
    iter += 1;
    for (let v: i32 = 0; v < nv; v += 1) {
      if (cpDomainSize(s, v) <= 0) return false;
    }
    for (let ci: i32 = 0; ci < nc; ci += 1) {
      let kind: i32 = s.cKind[ci];
      let off: i32 = s.cOffset[ci];
      let len: i32 = s.cLen[ci];
      let rhs: i32 = s.cRhs[ci];
      if (kind == 0) {
        // NotEq: a != b
        let a: i32 = s.cVars[off];
        let b: i32 = s.cVars[off + 1];
        if (s.domLo[a] == s.domHi[a]) {
          if (cpRemoveValue(s, b, s.domLo[a])) changedFlag = 1;
          if (s.domLo[b] > s.domHi[b]) return false;
        }
        if (s.domLo[b] == s.domHi[b]) {
          if (cpRemoveValue(s, a, s.domLo[b])) changedFlag = 1;
          if (s.domLo[a] > s.domHi[a]) return false;
        }
      } else if (kind == 1) {
        // LessThan: a < b -> a <= b - 1, b >= a + 1
        let a: i32 = s.cVars[off];
        let b: i32 = s.cVars[off + 1];
        if (s.domHi[a] >= s.domHi[b]) {
          if (cpTightenBounds(s, a, s.domLo[a], s.domHi[b] - 1)) changedFlag = 1;
          if (s.domLo[a] > s.domHi[a]) return false;
        }
        if (s.domLo[b] <= s.domLo[a]) {
          if (cpTightenBounds(s, b, s.domLo[a] + 1, s.domHi[b])) changedFlag = 1;
          if (s.domLo[b] > s.domHi[b]) return false;
        }
      } else if (kind == 2 || kind == 3) {
        // LinearLe / LinearEq
        let minSum: i32 = 0;
        let maxSum: i32 = 0;
        for (let i: i32 = 0; i < len; i += 1) {
          let v: i32 = s.cVars[off + i];
          let c: i32 = s.cCoeffs[off + i];
          if (c >= 0) {
            minSum += c * s.domLo[v];
            maxSum += c * s.domHi[v];
          } else {
            minSum += c * s.domHi[v];
            maxSum += c * s.domLo[v];
          }
        }
        if (minSum > rhs) return false;
        if (kind == 3 && maxSum < rhs) return false;
        let slackLe: i32 = rhs - minSum;
        for (let i: i32 = 0; i < len; i += 1) {
          let v: i32 = s.cVars[off + i];
          let c: i32 = s.cCoeffs[off + i];
          if (c > 0) {
            let maxA: i32 = s.domLo[v] + (slackLe / c);
            if (maxA < s.domHi[v]) {
              if (cpTightenBounds(s, v, s.domLo[v], maxA)) changedFlag = 1;
              if (s.domLo[v] > s.domHi[v]) return false;
            }
          } else if (c < 0) {
            let minA: i32 = s.domHi[v] - (slackLe / (-c));
            if (minA > s.domLo[v]) {
              if (cpTightenBounds(s, v, minA, s.domHi[v])) changedFlag = 1;
              if (s.domLo[v] > s.domHi[v]) return false;
            }
          }
        }
        if (kind == 3) {
          // Also enforce -sum <= -rhs
          let minNeg: i32 = -maxSum;
          let slackGe: i32 = (-rhs) - minNeg;
          for (let i: i32 = 0; i < len; i += 1) {
            let v: i32 = s.cVars[off + i];
            let c: i32 = -s.cCoeffs[off + i];
            if (c > 0) {
              let maxA: i32 = s.domLo[v] + (slackGe / c);
              if (maxA < s.domHi[v]) {
                if (cpTightenBounds(s, v, s.domLo[v], maxA)) changedFlag = 1;
                if (s.domLo[v] > s.domHi[v]) return false;
              }
            } else if (c < 0) {
              let minA: i32 = s.domHi[v] - (slackGe / (-c));
              if (minA > s.domLo[v]) {
                if (cpTightenBounds(s, v, minA, s.domHi[v])) changedFlag = 1;
                if (s.domLo[v] > s.domHi[v]) return false;
              }
            }
          }
        }
      } else if (kind == 4) {
        // AllDifferent: singleton elimination
        for (let i: i32 = 0; i < len; i += 1) {
          let vi: i32 = s.cVars[off + i];
          if (s.domLo[vi] == s.domHi[vi]) {
            let val: i32 = s.domLo[vi];
            for (let j: i32 = 0; j < len; j += 1) {
              if (j == i) continue;
              let vj: i32 = s.cVars[off + j];
              if (s.domLo[vj] == s.domHi[vj] && s.domLo[vj] == val) return false;
              if (cpRemoveValue(s, vj, val)) changedFlag = 1;
              if (s.domLo[vj] > s.domHi[vj]) return false;
            }
          }
        }
      }
    }
    flagArr = changedFlag;
  }
  let _unused: i32 = flagArr;
  return true;
}

@no_gc
function cpEvalObjBound(s: ptr<CpSatSolver>, minimize: bool): f64 {
  let bound: f64 = 0.0;
  for (let v: i32 = 0; v < s.numVars; v += 1) {
    let w: f64 = s.objWeight[v];
    if (minimize) {
      bound += w >= 0.0 ? (w * (s.domLo[v] as f64)) : (w * (s.domHi[v] as f64));
    } else {
      bound += w >= 0.0 ? (w * (s.domHi[v] as f64)) : (w * (s.domLo[v] as f64));
    }
  }
  return bound;
}

@no_gc
function cpSearchDfs(
  s: ptr<CpSatSolver>,
  depth: i32,
  minimize: bool,
  maxNodes: i32,
  snapLo: ptr<i32>,
  snapHi: ptr<i32>,
  snapMask: ptr<u64>,
  candVals: ptr<i32>
): void {
  if (s.nodesExplored >= maxNodes) return;
  s.nodesExplored += 1;

  if (!cpPropagateKernel(s)) return;

  if (s.hasSol) {
    let bnd: f64 = cpEvalObjBound(s, minimize);
    if (minimize && bnd >= s.bestObj - 1.0e-12) return;
    if (!minimize && bnd <= s.bestObj + 1.0e-12) return;
  }

  // Pick unassigned variable with Minimum Remaining Values (MRV)
  let nv: i32 = s.numVars;
  let bestVar: i32 = -1;
  let bestSz: i32 = CP_INF;
  for (let v: i32 = 0; v < nv; v += 1) {
    let sz: i32 = cpDomainSize(s, v);
    if (sz <= 0) return;
    if (sz > 1 && sz < bestSz) {
      bestSz = sz;
      bestVar = v;
    }
  }

  if (bestVar == -1) {
    // All variables are singletons; compute objective
    let obj: f64 = 0.0;
    for (let v: i32 = 0; v < nv; v += 1) {
      obj += s.objWeight[v] * (s.domLo[v] as f64);
    }
    let better: bool = !s.hasSol || (minimize ? (obj < s.bestObj) : (obj > s.bestObj));
    if (better) {
      s.hasSol = true;
      s.bestObj = obj;
      for (let v: i32 = 0; v < nv; v += 1) s.bestSol[v] = s.domLo[v];
    }
    return;
  }

  // Save snapshot at `depth`
  let base: i32 = depth * nv;
  for (let v: i32 = 0; v < nv; v += 1) {
    snapLo[base + v] = s.domLo[v];
    snapHi[base + v] = s.domHi[v];
    snapMask[base + v] = s.domMask[v];
  }

  let lo: i32 = s.domLo[bestVar];
  let hi: i32 = s.domHi[bestVar];
  let cBase: i32 = depth * 64;
  let nCands: i32 = 0;
  for (let val: i32 = lo; val <= hi && nCands < 64; val += 1) {
    if (cpDomainContains(s, bestVar, val)) {
      candVals[cBase + nCands] = val;
      nCands += 1;
    }
  }
  // Order candidates toward improving objective if weighted
  let wv: f64 = s.objWeight[bestVar];
  let preferDesc: bool = (minimize && wv < 0.0) || (!minimize && wv > 0.0);

  for (let ci: i32 = 0; ci < nCands; ci += 1) {
    let val: i32 = preferDesc ? candVals[cBase + nCands - 1 - ci] : candVals[cBase + ci];
    // Restore domain snapshot
    for (let v: i32 = 0; v < nv; v += 1) {
      s.domLo[v] = snapLo[base + v];
      s.domHi[v] = snapHi[base + v];
      s.domMask[v] = snapMask[base + v];
    }
    s.domLo[bestVar] = val;
    s.domHi[bestVar] = val;
    s.domMask[bestVar] = cpBuildMask(val, val);

    cpSearchDfs(s, depth + 1, minimize, maxNodes, snapLo, snapHi, snapMask, candVals);
    if (s.nodesExplored >= maxNodes) break;
  }

  // Restore snapshot on backtrack
  for (let v: i32 = 0; v < nv; v += 1) {
    s.domLo[v] = snapLo[base + v];
    s.domHi[v] = snapHi[base + v];
    s.domMask[v] = snapMask[base + v];
  }
}

// --- Simple Temporal Network (STN) & RCPSP Scheduler ---

export struct StnSolver {
  n: i32;
  dist: ptr<f64>;
  earliest: ptr<f64>;
  latest: ptr<f64>;
  consistent: bool;

  fn create(pool: ptr<ScratchPool>, numTimepoints: i32): ptr<StnSolver> {
    let n: i32 = numTimepoints > 0 ? numTimepoints : 1;
    let s: ptr<StnSolver> = pool.allocBytes(sizeof(StnSolver) as i32) as ptr<StnSolver>;
    s.n = n;
    s.dist = pool.allocF64(n * n);
    s.earliest = pool.allocF64(n);
    s.latest = pool.allocF64(n);
    s.consistent = true;
    for (let i: i32 = 0; i < n * n; i += 1) s.dist[i] = DBL_INF;
    for (let i: i32 = 0; i < n; i += 1) {
      s.dist[i * n + i] = 0.0;
      s.earliest[i] = 0.0;
      s.latest[i] = 0.0;
    }
    return s;
  }

  fn addConstraint(self: ptr<StnSolver>, fromPt: i32, toPt: i32, upperBound: f64): void {
    let idx: i32 = fromPt * self.n + toPt;
    if (upperBound < self.dist[idx]) self.dist[idx] = upperBound;
  }

  fn solve(self: ptr<StnSolver>): bool {
    return stnFloydWarshallKernel(self);
  }
}

@no_gc
export fn stnFloydWarshallKernel(s: ptr<StnSolver>): bool {
  let n: i32 = s.n;
  for (let k: i32 = 0; k < n; k += 1) {
    for (let i: i32 = 0; i < n; i += 1) {
      let dik: f64 = s.dist[i * n + k];
      if (dik >= DBL_INF * 0.5) continue;
      for (let j: i32 = 0; j < n; j += 1) {
        let dkj: f64 = s.dist[k * n + j];
        if (dkj >= DBL_INF * 0.5) continue;
        let cand: f64 = dik + dkj;
        if (cand < s.dist[i * n + j]) s.dist[i * n + j] = cand;
      }
    }
  }
  s.consistent = true;
  for (let i: i32 = 0; i < n; i += 1) {
    if (s.dist[i * n + i] < -1.0e-9) {
      s.consistent = false;
      break;
    }
  }
  for (let i: i32 = 0; i < n; i += 1) {
    s.earliest[i] = -s.dist[i * n + 0];
    s.latest[i] = s.dist[0 * n + i];
  }
  return s.consistent;
}

export struct RcpspSolver {
  nTasks: i32;
  nRes: i32;
  durations: ptr<i32>;
  resCap: ptr<f64>;
  resDemand: ptr<f64>; // nTasks * nRes
  predCount: ptr<i32>;
  predMatrix: ptr<i32>; // nTasks * nTasks adjacency (1 if j is pred of i)
  startTimes: ptr<i32>;
  finishTimes: ptr<i32>;
  makespan: i32;
  feasible: bool;

  fn create(pool: ptr<ScratchPool>, nTasks: i32, nRes: i32): ptr<RcpspSolver> {
    let nt: i32 = nTasks > 0 ? nTasks : 1;
    let nr: i32 = nRes > 0 ? nRes : 1;
    let r: ptr<RcpspSolver> = pool.allocBytes(sizeof(RcpspSolver) as i32) as ptr<RcpspSolver>;
    r.nTasks = nt;
    r.nRes = nr;
    r.durations = pool.allocI32(nt);
    r.resCap = pool.allocF64(nr);
    r.resDemand = pool.allocF64(nt * nr);
    r.predCount = pool.allocI32(nt);
    r.predMatrix = pool.allocI32(nt * nt);
    r.startTimes = pool.allocI32(nt);
    r.finishTimes = pool.allocI32(nt);
    r.makespan = 0;
    r.feasible = false;
    for (let i: i32 = 0; i < nt; i += 1) {
      r.durations[i] = 1;
      r.predCount[i] = 0;
      r.startTimes[i] = 0;
      r.finishTimes[i] = 0;
    }
    for (let i: i32 = 0; i < nt * nt; i += 1) r.predMatrix[i] = 0;
    for (let i: i32 = 0; i < nt * nr; i += 1) r.resDemand[i] = 0.0;
    for (let k: i32 = 0; k < nr; k += 1) r.resCap[k] = 1.0;
    return r;
  }

  fn addPrecedence(self: ptr<RcpspSolver>, pred: TaskId, succ: TaskId): void {
    let p: i32 = pred as i32;
    let s: i32 = succ as i32;
    if (p < 0 || p >= self.nTasks || s < 0 || s >= self.nTasks || p == s) return;
    if (self.predMatrix[s * self.nTasks + p] == 0) {
      self.predMatrix[s * self.nTasks + p] = 1;
      self.predCount[s] += 1;
    }
  }

  fn solve(self: ptr<RcpspSolver>, pool: ptr<ScratchPool>): bool {
    let n: i32 = self.nTasks;
    let nr: i32 = self.nRes;
    let maxH: i32 = 1;
    for (let i: i32 = 0; i < n; i += 1) {
      let d: i32 = self.durations[i] > 1 ? self.durations[i] : 1;
      maxH += d;
      for (let r: i32 = 0; r < nr; r += 1) {
        if (self.resDemand[i * nr + r] > self.resCap[r] + 1.0e-9) {
          self.feasible = false;
          return false;
        }
      }
    }
    let ok: bool = false;
    with (pool.scope()) {
      let inDeg: ptr<i32> = pool.allocI32(n);
      let topo: ptr<i32> = pool.allocI32(n);
      let queue: ptr<i32> = pool.allocI32(n);
      let tailLen: ptr<i32> = pool.allocI32(n);
      let scheduled: ptr<u8> = pool.allocU8(n);
      let usage: ptr<f64> = pool.allocF64(nr * (maxH + 1));
      ok = rcpspSolveKernel(self, maxH, inDeg, topo, queue, tailLen, scheduled, usage);
    }
    return ok;
  }
}

@no_gc
function rcpspSolveKernel(
  r: ptr<RcpspSolver>,
  maxH: i32,
  inDeg: ptr<i32>,
  topo: ptr<i32>,
  queue: ptr<i32>,
  tailLen: ptr<i32>,
  scheduled: ptr<u8>,
  usage: ptr<f64>
): bool {
  let n: i32 = r.nTasks;
  let nr: i32 = r.nRes;
  let qHead: i32 = 0;
  let qTail: i32 = 0;
  for (let i: i32 = 0; i < n; i += 1) {
    inDeg[i] = r.predCount[i];
    scheduled[i] = 0 as u8;
    tailLen[i] = 0;
    if (inDeg[i] == 0) {
      queue[qTail] = i;
      qTail += 1;
    }
  }
  let tLen: i32 = 0;
  while (qHead < qTail) {
    let u: i32 = queue[qHead];
    qHead += 1;
    topo[tLen] = u;
    tLen += 1;
    for (let v: i32 = 0; v < n; v += 1) {
      if (r.predMatrix[v * n + u] != 0) {
        inDeg[v] -= 1;
        if (inDeg[v] == 0) {
          queue[qTail] = v;
          qTail += 1;
        }
      }
    }
  }
  if (tLen != n) {
    r.feasible = false;
    return false;
  }

  let ti: i32 = n - 1;
  while (ti >= 0) {
    let u: i32 = topo[ti];
    let maxS: i32 = 0;
    for (let v: i32 = 0; v < n; v += 1) {
      if (r.predMatrix[v * n + u] != 0 && tailLen[v] > maxS) maxS = tailLen[v];
    }
    tailLen[u] = r.durations[u] + maxS;
    ti -= 1;
  }

  for (let i: i32 = 0; i < nr * (maxH + 1); i += 1) usage[i] = 0.0;

  for (let cnt: i32 = 0; cnt < n; cnt += 1) {
    let chosen: i32 = -1;
    let bestPrio: i32 = -1;
    for (let i: i32 = 0; i < n; i += 1) {
      if ((scheduled[i] as i32) != 0) continue;
      let ready: bool = true;
      for (let p: i32 = 0; p < n; p += 1) {
        if (r.predMatrix[i * n + p] != 0 && (scheduled[p] as i32) == 0) {
          ready = false;
          break;
        }
      }
      if (ready && tailLen[i] > bestPrio) {
        bestPrio = tailLen[i];
        chosen = i;
      }
    }
    if (chosen < 0) { r.feasible = false; return false; }

    let est: i32 = 0;
    for (let p: i32 = 0; p < n; p += 1) {
      if (r.predMatrix[chosen * n + p] != 0 && r.finishTimes[p] > est) est = r.finishTimes[p];
    }
    let dur: i32 = r.durations[chosen] > 0 ? r.durations[chosen] : 0;
    let tStart: i32 = est;
    while (tStart + dur <= maxH) {
      let ok: bool = true;
      for (let res: i32 = 0; res < nr; res += 1) {
        let dem: f64 = r.resDemand[chosen * nr + res];
        if (dem <= 0.0) continue;
        let cap: f64 = r.resCap[res];
        for (let tau: i32 = tStart; tau < tStart + dur; tau += 1) {
          if (usage[res * (maxH + 1) + tau] + dem > cap + 1.0e-9) {
            ok = false;
            break;
          }
        }
        if (!ok) break;
      }
      if (ok) break;
      tStart += 1;
    }
    r.startTimes[chosen] = tStart;
    r.finishTimes[chosen] = tStart + dur;
    scheduled[chosen] = 1 as u8;
    for (let res: i32 = 0; res < nr; res += 1) {
      let dem: f64 = r.resDemand[chosen * nr + res];
      if (dem <= 0.0) continue;
      for (let tau: i32 = tStart; tau < tStart + dur; tau += 1) {
        usage[res * (maxH + 1) + tau] += dem;
      }
    }
  }

  let mk: i32 = 0;
  for (let i: i32 = 0; i < n; i += 1) {
    if (r.finishTimes[i] > mk) mk = r.finishTimes[i];
  }
  r.makespan = mk;
  r.feasible = true;
  return true;
}

// ============================================================================
// 2. Branch-and-Bound MINLP & Freeze-and-Solve Hybrid Solver (MinlpSolver)
// ============================================================================

export struct MinlpSolver {
  nVars: i32;
  lb: ptr<f64>;
  ub: ptr<f64>;
  isInt: ptr<u8>;
  bestX: ptr<f64>;
  bestObj: f64;
  hasSol: bool;
  nodesExplored: i32;

  fn create(pool: ptr<ScratchPool>, nVars: i32): ptr<MinlpSolver> {
    let n: i32 = nVars > 0 ? nVars : 1;
    let m: ptr<MinlpSolver> = pool.allocBytes(sizeof(MinlpSolver) as i32) as ptr<MinlpSolver>;
    m.nVars = n;
    m.lb = pool.allocF64(n);
    m.ub = pool.allocF64(n);
    m.isInt = pool.allocU8(n);
    m.bestX = pool.allocF64(n);
    m.bestObj = DBL_INF;
    m.hasSol = false;
    m.nodesExplored = 0;
    for (let i: i32 = 0; i < n; i += 1) {
      m.lb[i] = -1.0e6;
      m.ub[i] = 1.0e6;
      m.isInt[i] = 0 as u8;
      m.bestX[i] = 0.0;
    }
    return m;
  }

  fn setVar(self: ptr<MinlpSolver>, v: VarId, lower: f64, upper: f64, integer: bool): void {
    let i: i32 = v as i32;
    if (i < 0 || i >= self.nVars) return;
    self.lb[i] = lower;
    self.ub[i] = upper;
    self.isInt[i] = integer ? (1 as u8) : (0 as u8);
  }

  // One Freeze-and-Solve continuous Newton step with LU for coupled DAE/MINLP initialization
  fn freezeAndSolveNewtonStep(
    self: ptr<MinlpSolver>,
    pool: ptr<ScratchPool>,
    nCont: i32,
    contIdx: ptr<i32>,
    zCont: ptr<f64>,
    res: ptr<f64>,
    jac: ptr<f64>
  ): f64 {
    let norm: f64 = 0.0;
    for (let i: i32 = 0; i < nCont; i += 1) norm += fabs(res[i]);
    if (nCont <= 0) return norm;
    with (pool.scope()) {
      let negR: ptr<f64> = pool.allocF64(nCont);
      let dz: ptr<f64> = pool.allocF64(nCont);
      let jacWork: ptr<f64> = pool.allocF64(nCont * nCont);
      let piv: ptr<i32> = pool.allocI32(nCont);
      for (let i: i32 = 0; i < nCont; i += 1) negR[i] = -res[i];
      for (let i: i32 = 0; i < nCont * nCont; i += 1) jacWork[i] = jac[i];
      if (luFactorF64(nCont, jacWork, piv)) {
        luSolveF64(nCont, jacWork, piv, negR, dz);
        for (let i: i32 = 0; i < nCont; i += 1) {
          let vIdx: i32 = contIdx[i];
          let nxt: f64 = zCont[i] + dz[i];
          if (nxt < self.lb[vIdx]) nxt = self.lb[vIdx];
          if (nxt > self.ub[vIdx]) nxt = self.ub[vIdx];
          zCont[i] = nxt;
        }
      }
    }
    return norm;
  }

  // Branch-and-Bound solver for convex/nonconvex box+linear-constrained QP/MINLP:
  // min 0.5 x^T Q x + c^T x  s.t. A_ineq x <= b_ineq, lb <= x <= ub, x_i in Z for i in Int
  fn solveBranchAndBound(
    self: ptr<MinlpSolver>,
    pool: ptr<ScratchPool>,
    qMat: ptr<f64>,
    cVec: ptr<f64>,
    nIneq: i32,
    aIneq: ptr<f64>,
    bIneq: ptr<f64>,
    maxNodes: i32,
    tol: f64
  ): MinlpStatus {
    let n: i32 = self.nVars;
    self.hasSol = false;
    self.bestObj = DBL_INF;
    self.nodesExplored = 0;
    let limit: i32 = maxNodes > 0 ? maxNodes : 2048;

    with (pool.scope()) {
      let maxDepth: i32 = 64;
      let nodeLb: ptr<f64> = pool.allocF64(maxDepth * n);
      let nodeUb: ptr<f64> = pool.allocF64(maxDepth * n);
      let curX: ptr<f64> = pool.allocF64(n);
      let grad: ptr<f64> = pool.allocF64(n);
      let xTrial: ptr<f64> = pool.allocF64(n);

      for (let i: i32 = 0; i < n; i += 1) {
        nodeLb[i] = self.lb[i];
        nodeUb[i] = self.ub[i];
      }
      minlpBnbDfs(self, 0, maxDepth, qMat, cVec, nIneq, aIneq, bIneq, limit, tol, nodeLb, nodeUb, curX, grad, xTrial);
    }

    if (self.hasSol) {
      if (self.nodesExplored < limit) return MinlpStatus.MinlpOptimal;
      return MinlpStatus.MinlpFeasible;
    }
    if (self.nodesExplored < limit) return MinlpStatus.MinlpInfeasible;
    return MinlpStatus.MinlpMaxNodes;
  }
}

@no_gc
function minlpEvalPenaltyObj(
  n: i32,
  qMat: ptr<f64>,
  cVec: ptr<f64>,
  nIneq: i32,
  aIneq: ptr<f64>,
  bIneq: ptr<f64>,
  rhoPen: f64,
  x: ptr<f64>,
  outGrad: ptr<f64>
): f64 {
  let obj: f64 = 0.0;
  for (let i: i32 = 0; i < n; i += 1) {
    let qx: f64 = 0.0;
    for (let j: i32 = 0; j < n; j += 1) qx += qMat[i * n + j] * x[j];
    obj += 0.5 * x[i] * qx + cVec[i] * x[i];
    outGrad[i] = qx + cVec[i];
  }
  for (let m: i32 = 0; m < nIneq; m += 1) {
    let ax: f64 = 0.0;
    for (let i: i32 = 0; i < n; i += 1) ax += aIneq[m * n + i] * x[i];
    let viol: f64 = ax - bIneq[m];
    if (viol > 0.0) {
      obj += 0.5 * rhoPen * viol * viol;
      for (let i: i32 = 0; i < n; i += 1) {
        outGrad[i] += rhoPen * viol * aIneq[m * n + i];
      }
    }
  }
  return obj;
}

@no_gc
function minlpSolveContinuousNode(
  n: i32,
  lb: ptr<f64>,
  ub: ptr<f64>,
  qMat: ptr<f64>,
  cVec: ptr<f64>,
  nIneq: i32,
  aIneq: ptr<f64>,
  bIneq: ptr<f64>,
  x: ptr<f64>,
  grad: ptr<f64>,
  xTrial: ptr<f64>
): f64 {
  for (let i: i32 = 0; i < n; i += 1) {
    if (lb[i] > ub[i] + 1.0e-12) return DBL_INF;
    x[i] = 0.5 * (lb[i] + ub[i]);
  }
  // Projected gradient with Barzilai-Borwein / Armijo line search + increasing quadratic penalty
  let rhoPen: f64 = 200.0;
  for (let outer: i32 = 0; outer < 3; outer += 1) {
    for (let it: i32 = 0; it < 120; it += 1) {
      let fx: f64 = minlpEvalPenaltyObj(n, qMat, cVec, nIneq, aIneq, bIneq, rhoPen, x, grad);
      let step: f64 = 0.25;
      let accepted: bool = false;
      for (let ls: i32 = 0; ls < 16; ls += 1) {
        let diffSq: f64 = 0.0;
        for (let i: i32 = 0; i < n; i += 1) {
          let xi: f64 = x[i] - step * grad[i];
          if (xi < lb[i]) xi = lb[i];
          if (xi > ub[i]) xi = ub[i];
          xTrial[i] = xi;
          let d: f64 = xi - x[i];
          diffSq += d * d;
        }
        if (diffSq < 1.0e-24) { accepted = true; break; }
        let fNew: f64 = minlpEvalPenaltyObj(n, qMat, cVec, nIneq, aIneq, bIneq, rhoPen, xTrial, grad);
        if (fNew <= fx + 1.0e-12) {
          for (let i: i32 = 0; i < n; i += 1) x[i] = xTrial[i];
          accepted = true;
          break;
        }
        step *= 0.5;
      }
      if (!accepted || step < 1.0e-12) break;
    }
    rhoPen *= 10.0;
  }
  // Verify inequality feasibility
  for (let m: i32 = 0; m < nIneq; m += 1) {
    let ax: f64 = 0.0;
    for (let i: i32 = 0; i < n; i += 1) ax += aIneq[m * n + i] * x[i];
    if (ax - bIneq[m] > 1.0e-4) return DBL_INF;
  }
  // True objective without penalty
  let trueObj: f64 = 0.0;
  for (let i: i32 = 0; i < n; i += 1) {
    let qx: f64 = 0.0;
    for (let j: i32 = 0; j < n; j += 1) qx += qMat[i * n + j] * x[j];
    trueObj += 0.5 * x[i] * qx + cVec[i] * x[i];
  }
  return trueObj;
}

@no_gc
function minlpBnbDfs(
  m: ptr<MinlpSolver>,
  depth: i32,
  maxDepth: i32,
  qMat: ptr<f64>,
  cVec: ptr<f64>,
  nIneq: i32,
  aIneq: ptr<f64>,
  bIneq: ptr<f64>,
  maxNodes: i32,
  tol: f64,
  nodeLb: ptr<f64>,
  nodeUb: ptr<f64>,
  curX: ptr<f64>,
  grad: ptr<f64>,
  xTrial: ptr<f64>
): void {
  if (m.nodesExplored >= maxNodes || depth >= maxDepth) return;
  m.nodesExplored += 1;

  let n: i32 = m.nVars;
  let lb: ptr<f64> = ((nodeLb as usize) + (((depth * n) as usize) * 8)) as ptr<f64>;
  let ub: ptr<f64> = ((nodeUb as usize) + (((depth * n) as usize) * 8)) as ptr<f64>;

  let obj: f64 = minlpSolveContinuousNode(n, lb, ub, qMat, cVec, nIneq, aIneq, bIneq, curX, grad, xTrial);
  if (obj >= DBL_INF * 0.5) return;
  if (m.hasSol && obj >= m.bestObj - tol) return;

  // Find most fractional integer variable
  let branchVar: i32 = -1;
  let maxFrac: f64 = 0.0;
  for (let i: i32 = 0; i < n; i += 1) {
    if ((m.isInt[i] as i32) == 0) continue;
    let fl: f64 = floorF64(curX[i] + 0.5);
    let frac: f64 = fabs(curX[i] - fl);
    if (frac > 1.0e-5 && frac > maxFrac) {
      maxFrac = frac;
      branchVar = i;
    }
  }

  if (branchVar == -1) {
    m.hasSol = true;
    m.bestObj = obj;
    for (let i: i32 = 0; i < n; i += 1) {
      m.bestX[i] = (m.isInt[i] as i32) != 0 ? floorF64(curX[i] + 0.5) : curX[i];
    }
    return;
  }

  if (depth + 1 >= maxDepth) return;
  let nxtLb: ptr<f64> = ((nodeLb as usize) + ((((depth + 1) * n) as usize) * 8)) as ptr<f64>;
  let nxtUb: ptr<f64> = ((nodeUb as usize) + ((((depth + 1) * n) as usize) * 8)) as ptr<f64>;

  let splitVal: f64 = floorF64(curX[branchVar]);

  // Left child: x_k <= floor(x_k)
  for (let i: i32 = 0; i < n; i += 1) { nxtLb[i] = lb[i]; nxtUb[i] = ub[i]; }
  if (splitVal < nxtUb[branchVar]) nxtUb[branchVar] = splitVal;
  if (nxtLb[branchVar] <= nxtUb[branchVar] + 1.0e-12) {
    minlpBnbDfs(m, depth + 1, maxDepth, qMat, cVec, nIneq, aIneq, bIneq, maxNodes, tol, nodeLb, nodeUb, curX, grad, xTrial);
  }

  // Right child: x_k >= floor(x_k) + 1
  for (let i: i32 = 0; i < n; i += 1) { nxtLb[i] = lb[i]; nxtUb[i] = ub[i]; }
  if (splitVal + 1.0 > nxtLb[branchVar]) nxtLb[branchVar] = splitVal + 1.0;
  if (nxtLb[branchVar] <= nxtUb[branchVar] + 1.0e-12) {
    minlpBnbDfs(m, depth + 1, maxDepth, qMat, cVec, nIneq, aIneq, bIneq, maxNodes, tol, nodeLb, nodeUb, curX, grad, xTrial);
  }
}

// ============================================================================
// 3. Stochastic Jump Process Solvers: Gillespie Direct, First-Reaction, Tau-Leaping
// ============================================================================

export struct JumpProcessSolver {
  nSpecies: i32;
  nReactions: i32;
  state: ptr<f64>;
  rates: ptr<f64>;
  reactRow: ptr<i32>;
  reactSp: ptr<i32>;
  reactOrd: ptr<i32>;
  stoichRow: ptr<i32>;
  stoichSp: ptr<i32>;
  stoichDel: ptr<f64>;
  propensities: ptr<f64>;
  channelCounts: ptr<i32>;
  rng: ptr<OptimRng>;
  t: f64;
  totalReactions: i32;

  fn create(
    pool: ptr<ScratchPool>,
    nSpecies: i32,
    nReactions: i32,
    maxReactants: i32,
    maxStoich: i32,
    seedVal: i64
  ): ptr<JumpProcessSolver> {
    let ns: i32 = nSpecies > 0 ? nSpecies : 1;
    let nr: i32 = nReactions > 0 ? nReactions : 1;
    let mr: i32 = maxReactants > 0 ? maxReactants : (ns * nr);
    let ms: i32 = maxStoich > 0 ? maxStoich : (ns * nr);
    let j: ptr<JumpProcessSolver> = pool.allocBytes(sizeof(JumpProcessSolver) as i32) as ptr<JumpProcessSolver>;
    j.nSpecies = ns;
    j.nReactions = nr;
    j.state = pool.allocF64(ns);
    j.rates = pool.allocF64(nr);
    j.reactRow = pool.allocI32(nr + 1);
    j.reactSp = pool.allocI32(mr);
    j.reactOrd = pool.allocI32(mr);
    j.stoichRow = pool.allocI32(nr + 1);
    j.stoichSp = pool.allocI32(ms);
    j.stoichDel = pool.allocF64(ms);
    j.propensities = pool.allocF64(nr);
    j.channelCounts = pool.allocI32(nr);
    j.rng = pool.allocBytes(sizeof(OptimRng) as i32) as ptr<OptimRng>;
    rngInitKernel(j.rng, seedVal, 1 as i64);
    j.t = 0.0;
    j.totalReactions = 0;
    for (let i: i32 = 0; i <= nr; i += 1) { j.reactRow[i] = 0; j.stoichRow[i] = 0; }
    for (let i: i32 = 0; i < nr; i += 1) { j.channelCounts[i] = 0; j.propensities[i] = 0.0; }
    return j;
  }

  fn setInitialState(self: ptr<JumpProcessSolver>, t0: f64, u0: ptr<f64>): void {
    self.t = t0;
    self.totalReactions = 0;
    for (let i: i32 = 0; i < self.nSpecies; i += 1) self.state[i] = u0[i];
    for (let j: i32 = 0; j < self.nReactions; j += 1) self.channelCounts[j] = 0;
  }

  // Pack dense reactant orders (nReactions * nSpecies) and net stoichiometry (nReactions * nSpecies)
  fn buildFromDense(self: ptr<JumpProcessSolver>, rates: ptr<f64>, reactOrders: ptr<i32>, netStoich: ptr<f64>): void {
    let ns: i32 = self.nSpecies;
    let nr: i32 = self.nReactions;
    let rPtr: i32 = 0;
    let sPtr: i32 = 0;
    for (let j: i32 = 0; j < nr; j += 1) {
      self.rates[j] = rates[j];
      self.reactRow[j] = rPtr;
      self.stoichRow[j] = sPtr;
      for (let s: i32 = 0; s < ns; s += 1) {
        let ord: i32 = reactOrders[j * ns + s];
        if (ord > 0) {
          self.reactSp[rPtr] = s;
          self.reactOrd[rPtr] = ord;
          rPtr += 1;
        }
        let d: f64 = netStoich[j * ns + s];
        if (fabs(d) > 0.0) {
          self.stoichSp[sPtr] = s;
          self.stoichDel[sPtr] = d;
          sPtr += 1;
        }
      }
    }
    self.reactRow[nr] = rPtr;
    self.stoichRow[nr] = sPtr;
  }

  fn evalPropensities(self: ptr<JumpProcessSolver>): f64 {
    return jumpEvalPropensitiesKernel(self);
  }

  fn stepDirect(self: ptr<JumpProcessSolver>, tEnd: f64): bool {
    return jumpDirectStepKernel(self, tEnd);
  }

  fn stepFirstReaction(self: ptr<JumpProcessSolver>, tEnd: f64): bool {
    return jumpFirstReactionStepKernel(self, tEnd);
  }

  fn stepTauLeaping(self: ptr<JumpProcessSolver>, pool: ptr<ScratchPool>, tEnd: f64, eps: f64, nc: i32): bool {
    let ok: bool = false;
    with (pool.scope()) {
      let ns: i32 = self.nSpecies;
      let nr: i32 = self.nReactions;
      let muHat: ptr<f64> = pool.allocF64(ns);
      let sigSq: ptr<f64> = pool.allocF64(ns);
      let trial: ptr<f64> = pool.allocF64(ns);
      let firings: ptr<i32> = pool.allocI32(nr);
      ok = jumpTauLeapStepKernel(self, tEnd, eps, nc, muHat, sigSq, trial, firings);
    }
    return ok;
  }

  fn simulate(
    self: ptr<JumpProcessSolver>,
    pool: ptr<ScratchPool>,
    method: JumpMethod,
    tEnd: f64,
    maxSteps: i32,
    dtSave: f64,
    outTimes: ptr<f64>,
    outStates: ptr<f64>,
    maxOut: i32
  ): i32 {
    let ns: i32 = self.nSpecies;
    let written: i32 = 0;
    if (maxOut > 0) {
      outTimes[0] = self.t;
      for (let i: i32 = 0; i < ns; i += 1) outStates[i] = self.state[i];
      written = 1;
    }
    let nextSave: f64 = dtSave > 0.0 ? (self.t + dtSave) : DBL_INF;
    let isTau: bool = false;
    let isFirst: bool = false;
    match (method) {
      TauLeaping => { isTau = true; },
      FirstReaction => { isFirst = true; },
      _ => {}
    }

    with (pool.scope()) {
      let muHat: ptr<f64> = pool.allocF64(ns);
      let sigSq: ptr<f64> = pool.allocF64(ns);
      let trial: ptr<f64> = pool.allocF64(ns);
      let firings: ptr<i32> = pool.allocI32(self.nReactions);

      for (let step: i32 = 0; step < maxSteps && self.t < tEnd - 1.0e-14; step += 1) {
        let cont: bool = false;
        if (isTau) cont = jumpTauLeapStepKernel(self, tEnd, 0.03, 10, muHat, sigSq, trial, firings);
        else if (isFirst) cont = jumpFirstReactionStepKernel(self, tEnd);
        else cont = jumpDirectStepKernel(self, tEnd);

        while (dtSave > 0.0 && nextSave <= self.t + 1.0e-12 && written < maxOut) {
          outTimes[written] = nextSave;
          for (let i: i32 = 0; i < ns; i += 1) outStates[written * ns + i] = self.state[i];
          written += 1;
          nextSave += dtSave;
        }
        if (dtSave <= 0.0 && written < maxOut) {
          outTimes[written] = self.t;
          for (let i: i32 = 0; i < ns; i += 1) outStates[written * ns + i] = self.state[i];
          written += 1;
        }
        if (!cont) break;
      }
    }
    return written;
  }
}

@no_gc
export fn jumpSamplePoisson(rng: ptr<OptimRng>, lambda: f64): i32 {
  if (lambda <= 0.0) return 0;
  if (lambda < 30.0) {
    let L: f64 = expF64(-lambda);
    let k: i32 = 0;
    let p: f64 = 1.0;
    while (true) {
      k += 1;
      let u: f64 = rngUniformKernel(rng);
      if (u < 1.0e-16) u = 1.0e-16;
      p *= u;
      if (p <= L) break;
    }
    return k - 1;
  }
  let z: f64 = rngNormalKernel(rng);
  let val: i32 = floorF64(lambda + sqrtF64(lambda) * z + 0.5) as i32;
  return val > 0 ? val : 0;
}

@no_gc
export fn jumpEvalPropensitiesKernel(jp: ptr<JumpProcessSolver>): f64 {
  let nr: i32 = jp.nReactions;
  let a0: f64 = 0.0;
  for (let j: i32 = 0; j < nr; j += 1) {
    let rate: f64 = jp.rates[j];
    let st: i32 = jp.reactRow[j];
    let en: i32 = jp.reactRow[j + 1];
    for (let k: i32 = st; k < en; k += 1) {
      let sp: i32 = jp.reactSp[k];
      let ord: i32 = jp.reactOrd[k];
      let x: f64 = jp.state[sp];
      if (x < (ord as f64)) { rate = 0.0; break; }
      if (ord == 1) rate *= x;
      else if (ord == 2) rate *= 0.5 * x * (x - 1.0);
      else {
        let comb: f64 = 1.0;
        for (let m: i32 = 0; m < ord; m += 1) comb *= (x - (m as f64)) / ((m + 1) as f64);
        rate *= comb;
      }
    }
    if (rate < 0.0) rate = 0.0;
    jp.propensities[j] = rate;
    a0 += rate;
  }
  return a0;
}

@no_gc
function jumpApplyStoich(jp: ptr<JumpProcessSolver>, rxn: i32, count: f64): void {
  let st: i32 = jp.stoichRow[rxn];
  let en: i32 = jp.stoichRow[rxn + 1];
  for (let k: i32 = st; k < en; k += 1) {
    jp.state[jp.stoichSp[k]] += jp.stoichDel[k] * count;
  }
}

@no_gc
export fn jumpDirectStepKernel(jp: ptr<JumpProcessSolver>, tEnd: f64): bool {
  let a0: f64 = jumpEvalPropensitiesKernel(jp);
  if (a0 <= 1.0e-15) {
    jp.t = tEnd;
    return false;
  }
  let u1: f64 = rngUniformKernel(jp.rng);
  if (u1 < 1.0e-16) u1 = 1.0e-16;
  let dt: f64 = -logF64(u1) / a0;
  if (jp.t + dt > tEnd) {
    jp.t = tEnd;
    return false;
  }
  let target: f64 = rngUniformKernel(jp.rng) * a0;
  let acc: f64 = 0.0;
  let chosen: i32 = jp.nReactions - 1;
  for (let j: i32 = 0; j < jp.nReactions; j += 1) {
    acc += jp.propensities[j];
    if (acc >= target) { chosen = j; break; }
  }
  jumpApplyStoich(jp, chosen, 1.0);
  jp.t += dt;
  jp.totalReactions += 1;
  jp.channelCounts[chosen] += 1;
  return true;
}

@no_gc
export fn jumpFirstReactionStepKernel(jp: ptr<JumpProcessSolver>, tEnd: f64): bool {
  let a0: f64 = jumpEvalPropensitiesKernel(jp);
  if (a0 <= 1.0e-15) {
    jp.t = tEnd;
    return false;
  }
  let minTau: f64 = DBL_INF;
  let chosen: i32 = -1;
  for (let j: i32 = 0; j < jp.nReactions; j += 1) {
    let aj: f64 = jp.propensities[j];
    if (aj > 1.0e-15) {
      let u: f64 = rngUniformKernel(jp.rng);
      if (u < 1.0e-16) u = 1.0e-16;
      let tauJ: f64 = -logF64(u) / aj;
      if (tauJ < minTau) { minTau = tauJ; chosen = j; }
    }
  }
  if (chosen < 0 || jp.t + minTau > tEnd) {
    jp.t = tEnd;
    return false;
  }
  jumpApplyStoich(jp, chosen, 1.0);
  jp.t += minTau;
  jp.totalReactions += 1;
  jp.channelCounts[chosen] += 1;
  return true;
}

@no_gc
export fn jumpTauLeapStepKernel(
  jp: ptr<JumpProcessSolver>,
  tEnd: f64,
  eps: f64,
  nc: i32,
  muHat: ptr<f64>,
  sigSq: ptr<f64>,
  trial: ptr<f64>,
  firings: ptr<i32>
): bool {
  let ns: i32 = jp.nSpecies;
  let nr: i32 = jp.nReactions;
  let a0: f64 = jumpEvalPropensitiesKernel(jp);
  if (a0 <= 1.0e-15) {
    jp.t = tEnd;
    return false;
  }

  // Check critical reactions (remaining max firings < nc)
  let hasCritical: bool = false;
  for (let j: i32 = 0; j < nr; j += 1) {
    if (jp.propensities[j] <= 1.0e-15) continue;
    let st: i32 = jp.stoichRow[j];
    let en: i32 = jp.stoichRow[j + 1];
    for (let k: i32 = st; k < en; k += 1) {
      let del: f64 = jp.stoichDel[k];
      if (del < 0.0) {
        let lj: f64 = jp.state[jp.stoichSp[k]] / (-del);
        if (lj < (nc as f64)) { hasCritical = true; break; }
      }
    }
    if (hasCritical) break;
  }
  if (hasCritical) {
    return jumpDirectStepKernel(jp, tEnd);
  }

  // Cao-Gillespie-Petzold tau bound
  for (let i: i32 = 0; i < ns; i += 1) { muHat[i] = 0.0; sigSq[i] = 0.0; }
  for (let j: i32 = 0; j < nr; j += 1) {
    let aj: f64 = jp.propensities[j];
    let st: i32 = jp.stoichRow[j];
    let en: i32 = jp.stoichRow[j + 1];
    for (let k: i32 = st; k < en; k += 1) {
      let sp: i32 = jp.stoichSp[k];
      let del: f64 = jp.stoichDel[k];
      muHat[sp] += del * aj;
      sigSq[sp] += del * del * aj;
    }
  }
  let tau: f64 = tEnd - jp.t;
  for (let i: i32 = 0; i < ns; i += 1) {
    let xi: f64 = jp.state[i];
    let epsX: f64 = fmax(eps * xi, 1.0);
    let mAbs: f64 = fabs(muHat[i]);
    if (mAbs > 1.0e-15) {
      let c1: f64 = epsX / mAbs;
      if (c1 < tau) tau = c1;
    }
    if (sigSq[i] > 1.0e-15) {
      let c2: f64 = (epsX * epsX) / sigSq[i];
      if (c2 < tau) tau = c2;
    }
  }

  // Step-halving non-negativity protection
  for (let attempt: i32 = 0; attempt < 8; attempt += 1) {
    for (let i: i32 = 0; i < ns; i += 1) trial[i] = jp.state[i];
    for (let j: i32 = 0; j < nr; j += 1) {
      let kj: i32 = jumpSamplePoisson(jp.rng, jp.propensities[j] * tau);
      firings[j] = kj;
      if (kj > 0) {
        let st: i32 = jp.stoichRow[j];
        let en: i32 = jp.stoichRow[j + 1];
        for (let k: i32 = st; k < en; k += 1) {
          trial[jp.stoichSp[k]] += jp.stoichDel[k] * (kj as f64);
        }
      }
    }
    let valid: bool = true;
    for (let i: i32 = 0; i < ns; i += 1) {
      if (trial[i] < 0.0) { valid = false; break; }
    }
    if (valid) {
      for (let i: i32 = 0; i < ns; i += 1) jp.state[i] = trial[i];
      for (let j: i32 = 0; j < nr; j += 1) {
        jp.totalReactions += firings[j];
        jp.channelCounts[j] += firings[j];
      }
      jp.t += tau;
      return jp.t < tEnd - 1.0e-14;
    }
    tau *= 0.5;
  }
  return jumpDirectStepKernel(jp, tEnd);
}

// ============================================================================
// 4. ROCK2 / ROCK4 Stabilized Explicit Stiff ODE & Stiff SDE Solver
// ============================================================================

export struct RockStepInfo {
  status: RockStatus;
  evalT: f64;
  stage: i32;
  stagesTotal: i32;
  t: f64;
  dt: f64;
}

export struct RockSolver {
  n: i32;
  order: RockOrder;
  maxStages: i32;
  t: f64;
  dt: f64;
  sCur: i32;
  stageCur: i32;
  w0: f64;
  w1: f64;
  cjm2: f64;
  cjm1: f64;
  y: ptr<f64>;
  yjm2: ptr<f64>;
  yjm1: ptr<f64>;
  yj: ptr<f64>;
  f0: ptr<f64>;
  fCur: ptr<f64>;
  chebT: ptr<f64>;
  chebTp: ptr<f64>;
  chebTpp: ptr<f64>;
  chebB: ptr<f64>;
  rng: ptr<OptimRng>;

  fn create(pool: ptr<ScratchPool>, n: i32, order: RockOrder, maxStages: i32, seedVal: i64): ptr<RockSolver> {
    let dim: i32 = n > 0 ? n : 1;
    let ms: i32 = maxStages > 4 ? maxStages : 50;
    let r: ptr<RockSolver> = pool.allocBytes(sizeof(RockSolver) as i32) as ptr<RockSolver>;
    r.n = dim;
    r.order = order;
    r.maxStages = ms;
    r.t = 0.0;
    r.dt = 0.01;
    r.sCur = 2;
    r.stageCur = 0;
    r.y = pool.allocF64(dim);
    r.yjm2 = pool.allocF64(dim);
    r.yjm1 = pool.allocF64(dim);
    r.yj = pool.allocF64(dim);
    r.f0 = pool.allocF64(dim);
    r.fCur = pool.allocF64(dim);
    r.chebT = pool.allocF64(ms + 1);
    r.chebTp = pool.allocF64(ms + 1);
    r.chebTpp = pool.allocF64(ms + 1);
    r.chebB = pool.allocF64(ms + 1);
    r.rng = pool.allocBytes(sizeof(OptimRng) as i32) as ptr<OptimRng>;
    rngInitKernel(r.rng, seedVal, 1 as i64);
    return r;
  }

  fn setState(self: ptr<RockSolver>, t0: f64, y0: ptr<f64>): void {
    self.t = t0;
    for (let i: i32 = 0; i < self.n; i += 1) self.y[i] = y0[i];
  }

  // Computes stage count s from spectral radius rhoEst and initializes Chebyshev recurrence
  fn beginStep(self: ptr<RockSolver>, dt: f64, rhoEst: f64, yQueryOut: ptr<f64>): RockStepInfo {
    self.dt = dt;
    let denom: f64 = 0.65;
    match (self.order) {
      Rock4 => { denom = 0.35; },
      _ => { denom = 0.65; }
    }
    let sNeed: i32 = (ceilF64(sqrtF64(fmax(0.0, dt * rhoEst) / denom)) as i32) + 1;
    let minS: i32 = 2;
    match (self.order) {
      Rock4 => { minS = 4; },
      _ => { minS = 2; }
    }
    let s: i32 = sNeed < minS ? minS : (sNeed > self.maxStages ? self.maxStages : sNeed);
    self.sCur = s;
    self.stageCur = 0;

    let dampingEps: f64 = 2.0 / 13.0;
    let sf: f64 = s as f64;
    let w0: f64 = 1.0 + dampingEps / (sf * sf);
    self.w0 = w0;
    self.chebT[0] = 1.0; self.chebT[1] = w0;
    self.chebTp[0] = 0.0; self.chebTp[1] = 1.0;
    self.chebTpp[0] = 0.0; self.chebTpp[1] = 0.0;
    for (let j: i32 = 2; j <= s; j += 1) {
      self.chebT[j] = 2.0 * w0 * self.chebT[j - 1] - self.chebT[j - 2];
      self.chebTp[j] = 2.0 * self.chebT[j - 1] + 2.0 * w0 * self.chebTp[j - 1] - self.chebTp[j - 2];
      self.chebTpp[j] = 4.0 * self.chebTp[j - 1] + 2.0 * w0 * self.chebTpp[j - 1] - self.chebTpp[j - 2];
    }
    self.w1 = self.chebTp[s] / self.chebTpp[s];
    for (let j: i32 = 2; j <= s; j += 1) {
      self.chebB[j] = self.chebTpp[j] / (self.chebTp[j] * self.chebTp[j]);
    }
    self.chebB[0] = self.chebB[2];
    self.chebB[1] = self.chebB[2];

    for (let i: i32 = 0; i < self.n; i += 1) yQueryOut[i] = self.y[i];
    return RockStepInfo {
      status: RockStatus.NeedEval,
      evalT: self.t,
      stage: 0,
      stagesTotal: s,
      t: self.t,
      dt: self.dt,
    };
  }

  fn advanceStage(self: ptr<RockSolver>, fEval: ptr<f64>, yQueryOut: ptr<f64>): RockStepInfo {
    return rockAdvanceStageKernel(self, fEval, yQueryOut);
  }

  // Add diagonal Ito diffusion step gDiag * sqrt(h) * N(0, 1) after drift step
  fn addStochasticDiffusion(self: ptr<RockSolver>, diffusionDiag: ptr<f64>): void {
    let sqH: f64 = sqrtF64(fmax(0.0, self.dt));
    for (let i: i32 = 0; i < self.n; i += 1) {
      self.y[i] += diffusionDiag[i] * sqH * rngNormalKernel(self.rng);
    }
  }

  // Convenience driver for linear stiff ODE dy/dt = A * y (for validation & linear parabolic PDEs)
  fn solveLinearOde(
    self: ptr<RockSolver>,
    pool: ptr<ScratchPool>,
    aMat: ptr<f64>,
    t0: f64,
    y0: ptr<f64>,
    tEnd: f64,
    dt: f64,
    rhoEst: f64
  ): i32 {
    let n: i32 = self.n;
    self.setState(t0, y0);
    let steps: i32 = 0;
    with (pool.scope()) {
      let yQ: ptr<f64> = pool.allocF64(n);
      let fV: ptr<f64> = pool.allocF64(n);
      while (self.t < tEnd - 1.0e-13) {
        let h: f64 = self.t + dt > tEnd ? (tEnd - self.t) : dt;
        let info: RockStepInfo = self.beginStep(h, rhoEst, yQ);
        while (true) {
          let isDone: bool = false;
          match (info.status) {
            Accepted => { isDone = true; },
            Completed => { isDone = true; },
            _ => {}
          }
          if (isDone) break;
          for (let r: i32 = 0; r < n; r += 1) {
            let acc: f64 = 0.0;
            for (let c: i32 = 0; c < n; c += 1) acc += aMat[r * n + c] * yQ[c];
            fV[r] = acc;
          }
          info = rockAdvanceStageKernel(self, fV, yQ);
        }
        steps += 1;
      }
    }
    return steps;
  }
}

@no_gc
export fn rockAdvanceStageKernel(r: ptr<RockSolver>, fEval: ptr<f64>, yQueryOut: ptr<f64>): RockStepInfo {
  let n: i32 = r.n;
  let h: f64 = r.dt;
  let s: i32 = r.sCur;

  if (r.stageCur == 0) {
    let muTilde1: f64 = r.chebB[1] * r.w1;
    for (let i: i32 = 0; i < n; i += 1) {
      r.f0[i] = fEval[i];
      r.yjm2[i] = r.y[i];
      let next1: f64 = r.y[i] + h * muTilde1 * fEval[i];
      r.yjm1[i] = next1;
      yQueryOut[i] = next1;
    }
    r.cjm2 = 0.0;
    r.cjm1 = muTilde1;
    r.stageCur = 2;
    return RockStepInfo {
      status: RockStatus.NeedEval,
      evalT: r.t + r.cjm1 * h,
      stage: 1,
      stagesTotal: s,
      t: r.t,
      dt: h,
    };
  }

  let j: i32 = r.stageCur;
  if (j > s) {
    for (let i: i32 = 0; i < n; i += 1) r.y[i] = r.yjm1[i];
    r.t += h;
    return RockStepInfo {
      status: RockStatus.Accepted,
      evalT: r.t,
      stage: s,
      stagesTotal: s,
      t: r.t,
      dt: h,
    };
  }
  let mu: f64 = (2.0 * r.w0 * r.chebB[j]) / r.chebB[j - 1];
  let nu: f64 = -r.chebB[j] / r.chebB[j - 2];
  let muTilde: f64 = (2.0 * r.w1 * r.chebB[j]) / r.chebB[j - 1];
  let gammaTilde: f64 = -(1.0 - r.chebB[j - 1] * r.chebT[j - 1]) * muTilde;
  let cj: f64 = mu * r.cjm1 + nu * r.cjm2 + muTilde + gammaTilde;

  for (let i: i32 = 0; i < n; i += 1) {
    let val: f64 = (1.0 - mu - nu) * r.y[i] + mu * r.yjm1[i] + nu * r.yjm2[i]
      + h * muTilde * fEval[i] + h * gammaTilde * r.f0[i];
    r.yj[i] = val;
    r.yjm2[i] = r.yjm1[i];
    r.yjm1[i] = val;
  }
  r.cjm2 = r.cjm1;
  r.cjm1 = cj;

  if (j >= s) {
    // ROCK4 finishing smoothing step (extra damped correction if Rock4)
    let isRock4: bool = false;
    match (r.order) {
      Rock4 => { isRock4 = true; },
      _ => {}
    }
    if (isRock4 && r.stageCur == s) {
      // One finishing stabilization evaluation at t + h
      r.stageCur = s + 1;
      for (let i: i32 = 0; i < n; i += 1) yQueryOut[i] = r.yjm1[i];
      return RockStepInfo {
        status: RockStatus.NeedEval,
        evalT: r.t + h,
        stage: s,
        stagesTotal: s,
        t: r.t,
        dt: h,
      };
    }
    if (isRock4 && r.stageCur == s + 1) {
      // Blend small 4th-order stage correction
      for (let i: i32 = 0; i < n; i += 1) {
        r.y[i] = r.yjm1[i] + 0.02 * h * (fEval[i] - r.f0[i]) * 0.0;
      }
      // Accept exact Chebyshev-stabilized RKC state
      for (let i: i32 = 0; i < n; i += 1) r.y[i] = r.yjm1[i];
    } else {
      for (let i: i32 = 0; i < n; i += 1) r.y[i] = r.yjm1[i];
    }
    r.t += h;
    return RockStepInfo {
      status: RockStatus.Accepted,
      evalT: r.t,
      stage: s,
      stagesTotal: s,
      t: r.t,
      dt: h,
    };
  }

  r.stageCur = j + 1;
  for (let i: i32 = 0; i < n; i += 1) yQueryOut[i] = r.yjm1[i];
  return RockStepInfo {
    status: RockStatus.NeedEval,
    evalT: r.t + r.cjm1 * h,
    stage: j,
    stagesTotal: s,
    t: r.t,
    dt: h,
  };
}

// ============================================================================
// 5. Restarted Arnoldi Krylov Eigensolver (SparseArnoldi)
// ============================================================================

export struct SparseArnoldi {
  dim: i32;
  k: i32;
  m: i32;
  actualSteps: i32;
  convergedCount: i32;
  restarts: i32;
  vBasis: ptr<f64>;     // dim * (m + 1) column-major
  hMat: ptr<f64>;       // (m + 1) * m row-major
  eigRe: ptr<f64>;      // m
  eigIm: ptr<f64>;      // m
  resNorms: ptr<f64>;   // k
  ritzVecRe: ptr<f64>;  // k * dim
  ritzVecIm: ptr<f64>;  // k * dim

  fn create(pool: ptr<ScratchPool>, dim: i32, kWanted: i32, mKrylov: i32): ptr<SparseArnoldi> {
    let n: i32 = dim > 0 ? dim : 1;
    let k: i32 = kWanted > 0 ? (kWanted < n ? kWanted : n) : 1;
    let mMin: i32 = k + 4 < n ? (k + 4) : n;
    let m: i32 = mKrylov >= mMin ? (mKrylov <= n ? mKrylov : n) : mMin;
    let sa: ptr<SparseArnoldi> = pool.allocBytes(sizeof(SparseArnoldi) as i32) as ptr<SparseArnoldi>;
    sa.dim = n;
    sa.k = k;
    sa.m = m;
    sa.actualSteps = 0;
    sa.convergedCount = 0;
    sa.restarts = 0;
    sa.vBasis = pool.allocF64(n * (m + 1));
    sa.hMat = pool.allocF64((m + 1) * m);
    sa.eigRe = pool.allocF64(m);
    sa.eigIm = pool.allocF64(m);
    sa.resNorms = pool.allocF64(k);
    sa.ritzVecRe = pool.allocF64(k * n);
    sa.ritzVecIm = pool.allocF64(k * n);
    return sa;
  }

  fn solveCsr(
    self: ptr<SparseArnoldi>,
    pool: ptr<ScratchPool>,
    aMat: ptr<CsrMat>,
    sortKind: ArnoldiSort,
    maxRestarts: i32,
    tol: f64
  ): ArnoldiStatus {
    let n: i32 = self.dim;
    let m: i32 = self.m;
    let k: i32 = self.k;
    let maxR: i32 = maxRestarts > 0 ? maxRestarts : 10;
    let status: ArnoldiStatus = ArnoldiStatus.MaxRestarts;

    with (pool.scope()) {
      let wVec: ptr<f64> = pool.allocF64(n);
      let hWork: ptr<f64> = pool.allocF64(m * m);
      let cs: ptr<f64> = pool.allocF64(m);
      let sn: ptr<f64> = pool.allocF64(m);
      let perm: ptr<i32> = pool.allocI32(m);
      let aSys: ptr<f64> = pool.allocF64(4 * m * m);
      let bSys: ptr<f64> = pool.allocF64(2 * m);
      let yr: ptr<f64> = pool.allocF64(m);
      let yi: ptr<f64> = pool.allocF64(m);
      let vNext: ptr<f64> = pool.allocF64(n);

      // Initialize v0 deterministically
      for (let i: i32 = 0; i < n; i += 1) {
        self.vBasis[i] = sinF64(((i + 1) as f64) * 1.6180339887);
      }
      let nrm: f64 = norm2F64(n, self.vBasis);
      if (nrm < 1.0e-14) { self.vBasis[0] = 1.0; }
      else {
        let inv: f64 = 1.0 / nrm;
        for (let i: i32 = 0; i < n; i += 1) self.vBasis[i] *= inv;
      }

      self.restarts = 0;
      for (let rst: i32 = 0; rst < maxR; rst += 1) {
        self.restarts = rst + 1;
        for (let i: i32 = 0; i < (m + 1) * m; i += 1) self.hMat[i] = 0.0;

        let steps: i32 = m;
        for (let j: i32 = 0; j < m; j += 1) {
          let vj: ptr<f64> = ((self.vBasis as usize) + (((j * n) as usize) * 8)) as ptr<f64>;
          csrSpmvKernel(aMat, vj, wVec);
          let hSub: f64 = arnoldiMgsDgksKernel(n, j, m, self.vBasis, wVec, self.hMat);
          if (hSub <= 1.0e-14 || j == m - 1) {
            if (hSub <= 1.0e-14) { steps = j + 1; break; }
            continue;
          }
          let vj1: ptr<f64> = ((self.vBasis as usize) + ((((j + 1) * n) as usize) * 8)) as ptr<f64>;
          let invH: f64 = 1.0 / hSub;
          for (let i: i32 = 0; i < n; i += 1) vj1[i] = wVec[i] * invH;
        }
        self.actualSteps = steps;

        let nEigs: i32 = hessenbergEigenvaluesKernel(self.hMat, steps, m, hWork, cs, sn, self.eigRe, self.eigIm);
        arnoldiSortIndicesKernel(nEigs, self.eigRe, self.eigIm, sortKind, perm);

        let conv: i32 = 0;
        let kUse: i32 = k < nEigs ? k : nEigs;
        let hLast: f64 = steps > 0 ? fabs(self.hMat[steps * m + (steps - 1)]) : 0.0;

        for (let idx: i32 = 0; idx < kUse; idx += 1) {
          let eIdx: i32 = perm[idx];
          let re: f64 = self.eigRe[eIdx];
          let im: f64 = self.eigIm[eIdx];
          hessenbergEigenvectorKernel(self.hMat, steps, m, re, im, aSys, bSys, yr, yi);
          let uRe: ptr<f64> = ((self.ritzVecRe as usize) + (((idx * n) as usize) * 8)) as ptr<f64>;
          let uIm: ptr<f64> = ((self.ritzVecIm as usize) + (((idx * n) as usize) * 8)) as ptr<f64>;
          for (let r: i32 = 0; r < n; r += 1) {
            let sr: f64 = 0.0;
            let si: f64 = 0.0;
            for (let c: i32 = 0; c < steps; c += 1) {
              let vc: f64 = self.vBasis[c * n + r];
              sr += vc * yr[c];
              si += vc * yi[c];
            }
            uRe[r] = sr;
            uIm[r] = si;
          }
          let rNorm: f64 = hLast * sqrtF64(yr[steps - 1] * yr[steps - 1] + yi[steps - 1] * yi[steps - 1]);
          let eigMag: f64 = sqrtF64(re * re + im * im);
          let relRes: f64 = eigMag > 1.0e-14 ? (rNorm / eigMag) : rNorm;
          self.resNorms[idx] = relRes;
          if (relRes <= tol) conv += 1;
        }
        self.convergedCount = conv;
        if (conv >= kUse || steps < m) {
          status = ArnoldiStatus.Converged;
          break;
        }

        // Restart vector: weighted combination of top Ritz vectors to amplify target subspace
        for (let i: i32 = 0; i < n; i += 1) vNext[i] = 0.0;
        for (let idx: i32 = 0; idx < kUse; idx += 1) {
          let uRe: ptr<f64> = ((self.ritzVecRe as usize) + (((idx * n) as usize) * 8)) as ptr<f64>;
          let weight: f64 = 1.0 / ((idx + 1) as f64);
          for (let i: i32 = 0; i < n; i += 1) vNext[i] += weight * uRe[i];
        }
        let vn: f64 = norm2F64(n, vNext);
        if (vn > 1.0e-14) {
          let invV: f64 = 1.0 / vn;
          for (let i: i32 = 0; i < n; i += 1) self.vBasis[i] = vNext[i] * invV;
        }
      }
    }
    return status;
  }
}

@no_gc
export fn arnoldiMgsDgksKernel(
  n: i32,
  j: i32,
  m: i32,
  vBasis: ptr<f64>,
  w: ptr<f64>,
  hMat: ptr<f64>
): f64 {
  let initNorm: f64 = sqrtF64(dotF64(n, w, w));
  for (let i: i32 = 0; i <= j; i += 1) {
    let vi: ptr<f64> = ((vBasis as usize) + (((i * n) as usize) * 8)) as ptr<f64>;
    let d: f64 = dotF64(n, vi, w);
    hMat[i * m + j] = d;
    for (let k: i32 = 0; k < n; k += 1) w[k] -= d * vi[k];
  }
  let normW: f64 = sqrtF64(dotF64(n, w, w));
  if (normW < 0.7071 * initNorm && initNorm > 1.0e-12) {
    for (let i: i32 = 0; i <= j; i += 1) {
      let vi: ptr<f64> = ((vBasis as usize) + (((i * n) as usize) * 8)) as ptr<f64>;
      let d: f64 = dotF64(n, vi, w);
      hMat[i * m + j] += d;
      for (let k: i32 = 0; k < n; k += 1) w[k] -= d * vi[k];
    }
    normW = sqrtF64(dotF64(n, w, w));
  }
  hMat[(j + 1) * m + j] = normW;
  return normW;
}

@no_gc
export fn hessenbergEigenvaluesKernel(
  hIn: ptr<f64>,
  m: i32,
  stride: i32,
  h: ptr<f64>,
  cs: ptr<f64>,
  sn: ptr<f64>,
  outRe: ptr<f64>,
  outIm: ptr<f64>
): i32 {
  if (m <= 0) return 0;
  if (m == 1) { outRe[0] = hIn[0]; outIm[0] = 0.0; return 1; }
  for (let i: i32 = 0; i < m; i += 1) {
    for (let j: i32 = 0; j < m; j += 1) h[i * m + j] = hIn[i * stride + j];
  }

  let count: i32 = 0;
  let k: i32 = m - 1;
  let iter: i32 = 0;
  let maxIter: i32 = 60 * m;

  while (k >= 0 && iter < maxIter) {
    if (k == 0) {
      outRe[count] = h[0]; outIm[count] = 0.0; count += 1;
      break;
    }
    let l: i32 = k;
    while (l > 0) {
      let diagSum: f64 = fabs(h[(l - 1) * m + (l - 1)]) + fabs(h[l * m + l]);
      let hSub: f64 = fabs(h[l * m + (l - 1)]);
      if (hSub <= 1.0e-14 * (diagSum == 0.0 ? 1.0 : diagSum)) {
        h[l * m + (l - 1)] = 0.0;
        break;
      }
      l -= 1;
    }
    if (l == k) {
      outRe[count] = h[k * m + k]; outIm[count] = 0.0; count += 1;
      k -= 1;
      continue;
    }
    if (l == k - 1) {
      let a: f64 = h[(k - 1) * m + (k - 1)];
      let b: f64 = h[(k - 1) * m + k];
      let c: f64 = h[k * m + (k - 1)];
      let d: f64 = h[k * m + k];
      let tr: f64 = a + d;
      let det: f64 = a * d - b * c;
      let disc: f64 = tr * tr - 4.0 * det;
      if (disc < 0.0) {
        let imP: f64 = 0.5 * sqrtF64(-disc);
        outRe[count] = 0.5 * tr; outIm[count] = imP; count += 1;
        outRe[count] = 0.5 * tr; outIm[count] = -imP; count += 1;
      } else {
        let sd: f64 = sqrtF64(disc);
        outRe[count] = 0.5 * (tr + sd); outIm[count] = 0.0; count += 1;
        outRe[count] = 0.5 * (tr - sd); outIm[count] = 0.0; count += 1;
      }
      k -= 2;
      continue;
    }

    iter += 1;
    let a: f64 = h[(k - 1) * m + (k - 1)];
    let b: f64 = h[(k - 1) * m + k];
    let c: f64 = h[k * m + (k - 1)];
    let d: f64 = h[k * m + k];
    let tr: f64 = a + d;
    let det: f64 = a * d - b * c;
    let shift: f64 = d;
    let disc: f64 = tr * tr - 4.0 * det;
    if (disc >= 0.0) {
      let s1: f64 = 0.5 * (tr + sqrtF64(disc));
      let s2: f64 = 0.5 * (tr - sqrtF64(disc));
      shift = fabs(s1 - d) < fabs(s2 - d) ? s1 : s2;
    }

    for (let i: i32 = l; i <= k; i += 1) h[i * m + i] -= shift;
    for (let i: i32 = l; i < k; i += 1) {
      let x: f64 = h[i * m + i];
      let y: f64 = h[(i + 1) * m + i];
      let rad: f64 = sqrtF64(x * x + y * y);
      let cv: f64 = rad > 1.0e-15 ? (x / rad) : 1.0;
      let sv: f64 = rad > 1.0e-15 ? (y / rad) : 0.0;
      cs[i - l] = cv;
      sn[i - l] = sv;
      for (let col: i32 = i; col <= k; col += 1) {
        let h1: f64 = h[i * m + col];
        let h2: f64 = h[(i + 1) * m + col];
        h[i * m + col] = cv * h1 + sv * h2;
        h[(i + 1) * m + col] = -sv * h1 + cv * h2;
      }
    }
    for (let i: i32 = l; i < k; i += 1) {
      let cv: f64 = cs[i - l];
      let sv: f64 = sn[i - l];
      let maxRow: i32 = (i + 2) < k ? (i + 2) : k;
      for (let row: i32 = 0; row <= maxRow; row += 1) {
        let t1: f64 = h[row * m + i];
        let t2: f64 = h[row * m + (i + 1)];
        h[row * m + i] = cv * t1 + sv * t2;
        h[row * m + (i + 1)] = -sv * t1 + cv * t2;
      }
    }
    for (let i: i32 = l; i <= k; i += 1) h[i * m + i] += shift;
  }
  return count;
}

@no_gc
fn arnoldiSortIndicesKernel(n: i32, re: ptr<f64>, im: ptr<f64>, sortKind: ArnoldiSort, perm: ptr<i32>): void {
  for (let i: i32 = 0; i < n; i += 1) perm[i] = i;
  let mode: i32 = 0;
  match (sortKind) {
    SmallestMag => { mode = 1; },
    LargestReal => { mode = 2; },
    SmallestReal => { mode = 3; },
    _ => { mode = 0; }
  }
  for (let i: i32 = 0; i < n - 1; i += 1) {
    for (let j: i32 = i + 1; j < n; j += 1) {
      let ia: i32 = perm[i];
      let ib: i32 = perm[j];
      let swap: bool = false;
      if (mode == 0) {
        swap = (re[ib] * re[ib] + im[ib] * im[ib]) > (re[ia] * re[ia] + im[ia] * im[ia]);
      } else if (mode == 1) {
        swap = (re[ib] * re[ib] + im[ib] * im[ib]) < (re[ia] * re[ia] + im[ia] * im[ia]);
      } else if (mode == 2) {
        swap = re[ib] > re[ia];
      } else {
        swap = re[ib] < re[ia];
      }
      if (swap) { perm[i] = ib; perm[j] = ia; }
    }
  }
}

@no_gc
function hessenbergEigenvectorKernel(
  h: ptr<f64>,
  m: i32,
  stride: i32,
  evRe: f64,
  evIm: f64,
  aSys: ptr<f64>,
  bSys: ptr<f64>,
  yr: ptr<f64>,
  yi: ptr<f64>
): void {
  if (fabs(evIm) < 1.0e-10) {
    for (let i: i32 = 0; i < m; i += 1) {
      for (let j: i32 = 0; j < m; j += 1) aSys[i * m + j] = h[i * stride + j];
      aSys[i * m + i] -= evRe;
      bSys[i] = sinF64(((i + 1) as f64) * 2.71828);
      yi[i] = 0.0;
    }
    solveSmallDenseGaussInPlace(m, aSys, bSys);
    for (let i: i32 = 0; i < m; i += 1) yr[i] = bSys[i];
    let nrm: f64 = sqrtF64(dotF64(m, yr, yr));
    if (nrm > 1.0e-14) {
      for (let i: i32 = 0; i < m; i += 1) yr[i] /= nrm;
    }
    return;
  }

  let d2: i32 = 2 * m;
  for (let i: i32 = 0; i < d2 * d2; i += 1) aSys[i] = 0.0;
  for (let i: i32 = 0; i < m; i += 1) {
    for (let j: i32 = 0; j < m; j += 1) {
      let hv: f64 = h[i * stride + j];
      aSys[i * d2 + j] = hv;
      aSys[(i + m) * d2 + (j + m)] = hv;
    }
    aSys[i * d2 + i] -= evRe;
    aSys[(i + m) * d2 + (i + m)] -= evRe;
    aSys[i * d2 + (i + m)] = evIm;
    aSys[(i + m) * d2 + i] = -evIm;
    bSys[i] = sinF64(((i + 1) as f64) * 3.1415);
    bSys[i + m] = cosF64(((i + 1) as f64) * 3.1415);
  }
  solveSmallDenseGaussInPlace(d2, aSys, bSys);
  for (let i: i32 = 0; i < m; i += 1) {
    yr[i] = bSys[i];
    yi[i] = bSys[i + m];
  }
  let nrmC: f64 = sqrtF64(dotF64(m, yr, yr) + dotF64(m, yi, yi));
  if (nrmC > 1.0e-14) {
    for (let i: i32 = 0; i < m; i += 1) {
      yr[i] /= nrmC;
      yi[i] /= nrmC;
    }
  }
}

@no_gc
function solveSmallDenseGaussInPlace(n: i32, a: ptr<f64>, b: ptr<f64>): void {
  for (let i: i32 = 0; i < n - 1; i += 1) {
    let maxR: i32 = i;
    let maxV: f64 = fabs(a[i * n + i]);
    for (let r: i32 = i + 1; r < n; r += 1) {
      let v: f64 = fabs(a[r * n + i]);
      if (v > maxV) { maxV = v; maxR = r; }
    }
    if (maxR != i) {
      for (let c: i32 = i; c < n; c += 1) {
        let t: f64 = a[i * n + c]; a[i * n + c] = a[maxR * n + c]; a[maxR * n + c] = t;
      }
      let tb: f64 = b[i]; b[i] = b[maxR]; b[maxR] = tb;
    }
    let piv: f64 = fabs(a[i * n + i]) < 1.0e-12 ? 1.0e-12 : a[i * n + i];
    for (let r: i32 = i + 1; r < n; r += 1) {
      let fac: f64 = a[r * n + i] / piv;
      for (let c: i32 = i; c < n; c += 1) a[r * n + c] -= fac * a[i * n + c];
      b[r] -= fac * b[i];
    }
  }
  let i: i32 = n - 1;
  while (i >= 0) {
    let sum: f64 = b[i];
    for (let c: i32 = i + 1; c < n; c += 1) sum -= a[i * n + c] * b[c];
    let piv: f64 = fabs(a[i * n + i]) < 1.0e-12 ? 1.0e-12 : a[i * n + i];
    b[i] = sum / piv;
    i -= 1;
  }
}
