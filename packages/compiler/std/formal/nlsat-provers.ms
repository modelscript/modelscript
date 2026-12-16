// SPDX-License-Identifier: AGPL-3.0-or-later
// Nonlinear CAD Solver (NLSAT), Craig Interpolator (LRA Farkas & EUF),
// Inductive Invariant Prover (with Karr/Octagon/Craig Strengthening), & 2-Safety Relational Verifier.
// Ported from packages/formal/src/{nlsat_solver,craig_interpolator,inductive_prover,relational_verifier}.ts.

import { stdAlloc, stdArenaMark, stdArenaReset } from "../alloc/arena";
import { ScratchPool, ScratchScope, scratchPoolNew, scratchScope } from "../alloc/scratch-pool";
import { ceilF64, cosF64, fabs, floorF64, fmax, fmin, roundF64, sinF64, sqrtF64 } from "../math/elementary";
import { Interval, f64NegInf, f64PosInf, ivIsFinite } from "../solve/interval";
import { DpllTStatus, DpllTSolver, NraOpKind, RelOp, SmtLitId, TheoryVarId } from "./dpll-t";
import { BoundKind, LraLitId, LraSimplex, LraStatus, LraVarId } from "./lra-simplex";
import { OCT_INF, Octagon } from "./octagon";

export newtype NlsatVarId = i32;
export newtype NlsatConstraintId = i32;
export newtype NlsatExprId = i32;
export newtype EufNodeId = i32;

export enum NlsatStatus {
  Unsat = 0,
  Sat = 1,
  Unknown = 2,
}

export enum CellKind {
  Point = 0,
  Interval = 1,
}

export enum InterpStatus {
  InterpolantFound = 0,
  Consistent = 1,
  Error = 2,
}

export enum InductiveProofStatus {
  Proven = 0,
  Disproven = 1,
  Strengthened = 2,
  Unknown = 3,
}

export enum CtiKind {
  None = 0,
  InitViolation = 1,
  Cti = 2,
}

export enum RelationalProperty {
  LipschitzContinuity = 0,
  NoiseRobustness = 1,
  ObservationalDeterminism = 2,
}

export enum RelationalStatus {
  Verified = 0,
  Violated = 1,
  Unknown = 2,
}

export enum NlsatExprKind {
  Var = 0,
  Const = 1,
  Neg = 2,
  Sqr = 3,
  Sqrt = 4,
  Sin = 5,
  Cos = 6,
  Add = 7,
  Sub = 8,
  Mul = 9,
  Div = 10,
  Pow = 11,
}

@no_gc
export fn nlsatEvalRelOp(val: f64, op: RelOp, eps: f64): bool {
  if (op == RelOp.Lt) return val < -eps;
  if (op == RelOp.Le) return val <= eps;
  if (op == RelOp.Eq) return fabs(val) <= eps;
  if (op == RelOp.Ge) return val >= -eps;
  if (op == RelOp.Gt) return val > eps;
  if (op == RelOp.Neq) return fabs(val) > eps;
  return false;
}

@no_gc
fn powIntF64(base: f64, exp: i32): f64 {
  if (exp <= 0) return 1.0;
  let acc: f64 = 1.0;
  let cur: f64 = base;
  let e: i32 = exp;
  while (e > 0) {
    if ((e & 1) == 1) acc = acc * cur;
    e = e >> 1;
    if (e > 0) cur = cur * cur;
  }
  return acc;
}

@no_gc
fn gcdI32(a: i32, b: i32): i32 {
  let x: i32 = a < 0 ? -a : a;
  let y: i32 = b < 0 ? -b : b;
  while (y > 0) {
    let t: i32 = x % y;
    x = y;
    y = t;
  }
  return x == 0 ? 1 : x;
}

// ============================================================================
// 1. Univariate Polynomial & Sturm Real Root Isolation (1D CAD)
// ============================================================================

export struct UnivariatePoly {
  coeffsPtr: ptr<f64>;
  len: i32;
  cap: i32;

  export fn create(capHint: i32): ptr<UnivariatePoly> {
    let c: i32 = capHint > 1 ? capHint : 2;
    let p: ptr<UnivariatePoly> = stdAlloc(sizeof(UnivariatePoly) as i32) as ptr<UnivariatePoly>;
    p.coeffsPtr = stdAlloc(c * 8) as ptr<f64>;
    for (let i: i32 = 0; i < c; i += 1) p.coeffsPtr[i] = 0.0;
    p.len = 1;
    p.cap = c;
    return p;
  }

  export fn fromArray(coeffs: ptr<f64>, len: i32): ptr<UnivariatePoly> {
    let n: i32 = len > 0 ? len : 1;
    let p: ptr<UnivariatePoly> = UnivariatePoly.create(n);
    for (let i: i32 = 0; i < len; i += 1) p.coeffsPtr[i] = coeffs[i];
    p.len = n;
    p.trim();
    return p;
  }

  export fn clone(self: ptr<UnivariatePoly>): ptr<UnivariatePoly> {
    let p: ptr<UnivariatePoly> = UnivariatePoly.create(self.len);
    for (let i: i32 = 0; i < self.len; i += 1) p.coeffsPtr[i] = self.coeffsPtr[i];
    p.len = self.len;
    return p;
  }

  export fn trim(self: ptr<UnivariatePoly>): void {
    while (self.len > 1 && fabs(self.coeffsPtr[self.len - 1]) < 1.0e-12) {
      self.len -= 1;
    }
    if (self.len <= 0) {
      self.coeffsPtr[0] = 0.0;
      self.len = 1;
    }
  }

  export fn degree(self: ptr<UnivariatePoly>): i32 {
    return self.len - 1;
  }

  export fn isZero(self: ptr<UnivariatePoly>): bool {
    return self.len == 1 && fabs(self.coeffsPtr[0]) < 1.0e-12;
  }

  export fn leadCoeff(self: ptr<UnivariatePoly>): f64 {
    return self.coeffsPtr[self.len - 1];
  }

  export fn eval(self: ptr<UnivariatePoly>, x: f64): f64 {
    let res: f64 = 0.0;
    let i: i32 = self.len - 1;
    while (i >= 0) {
      res = res * x + self.coeffsPtr[i];
      i -= 1;
    }
    return res;
  }

  export fn derivative(self: ptr<UnivariatePoly>): ptr<UnivariatePoly> {
    if (self.len <= 1) return UnivariatePoly.create(1);
    let d: ptr<UnivariatePoly> = UnivariatePoly.create(self.len - 1);
    d.len = self.len - 1;
    for (let i: i32 = 1; i < self.len; i += 1) {
      d.coeffsPtr[i - 1] = (i as f64) * self.coeffsPtr[i];
    }
    d.trim();
    return d;
  }

  export fn add(self: ptr<UnivariatePoly>, other: ptr<UnivariatePoly>): ptr<UnivariatePoly> {
    let n: i32 = self.len > other.len ? self.len : other.len;
    let out: ptr<UnivariatePoly> = UnivariatePoly.create(n);
    out.len = n;
    for (let i: i32 = 0; i < n; i += 1) {
      let a: f64 = i < self.len ? self.coeffsPtr[i] : 0.0;
      let b: f64 = i < other.len ? other.coeffsPtr[i] : 0.0;
      out.coeffsPtr[i] = a + b;
    }
    out.trim();
    return out;
  }

  export fn sub(self: ptr<UnivariatePoly>, other: ptr<UnivariatePoly>): ptr<UnivariatePoly> {
    let n: i32 = self.len > other.len ? self.len : other.len;
    let out: ptr<UnivariatePoly> = UnivariatePoly.create(n);
    out.len = n;
    for (let i: i32 = 0; i < n; i += 1) {
      let a: f64 = i < self.len ? self.coeffsPtr[i] : 0.0;
      let b: f64 = i < other.len ? other.coeffsPtr[i] : 0.0;
      out.coeffsPtr[i] = a - b;
    }
    out.trim();
    return out;
  }

  export fn mul(self: ptr<UnivariatePoly>, other: ptr<UnivariatePoly>): ptr<UnivariatePoly> {
    if (self.isZero() || other.isZero()) return UnivariatePoly.create(1);
    let n: i32 = self.len + other.len - 1;
    let out: ptr<UnivariatePoly> = UnivariatePoly.create(n);
    out.len = n;
    for (let i: i32 = 0; i < n; i += 1) out.coeffsPtr[i] = 0.0;
    for (let i: i32 = 0; i < self.len; i += 1) {
      let ai: f64 = self.coeffsPtr[i];
      if (ai == 0.0) continue;
      for (let j: i32 = 0; j < other.len; j += 1) {
        out.coeffsPtr[i + j] = out.coeffsPtr[i + j] + ai * other.coeffsPtr[j];
      }
    }
    out.trim();
    return out;
  }

  export fn mulScalar(self: ptr<UnivariatePoly>, s: f64): ptr<UnivariatePoly> {
    let out: ptr<UnivariatePoly> = UnivariatePoly.create(self.len);
    out.len = self.len;
    for (let i: i32 = 0; i < self.len; i += 1) {
      out.coeffsPtr[i] = self.coeffsPtr[i] * s;
    }
    out.trim();
    return out;
  }

  export fn divRem(self: ptr<UnivariatePoly>, other: ptr<UnivariatePoly>, outQuotPtr: ptr<usize>): ptr<UnivariatePoly> {
    let rem: ptr<UnivariatePoly> = self.clone();
    if (other.isZero()) {
      outQuotPtr[0] = UnivariatePoly.create(1) as usize;
      return rem;
    }
    let qLen: i32 = self.degree() - other.degree() + 1;
    if (qLen < 1) qLen = 1;
    let quot: ptr<UnivariatePoly> = UnivariatePoly.create(qLen);
    quot.len = qLen;
    for (let i: i32 = 0; i < qLen; i += 1) quot.coeffsPtr[i] = 0.0;

    let bLead: f64 = other.leadCoeff();
    while (!rem.isZero() && rem.degree() >= other.degree()) {
      let degDiff: i32 = rem.degree() - other.degree();
      let coeff: f64 = rem.leadCoeff() / bLead;
      if (degDiff >= 0 && degDiff < quot.len) {
        quot.coeffsPtr[degDiff] = coeff;
      }
      for (let i: i32 = 0; i <= other.degree(); i += 1) {
        rem.coeffsPtr[i + degDiff] = rem.coeffsPtr[i + degDiff] - coeff * other.coeffsPtr[i];
      }
      rem.trim();
    }
    quot.trim();
    outQuotPtr[0] = quot as usize;
    return rem;
  }

  export fn gcd(self: ptr<UnivariatePoly>, other: ptr<UnivariatePoly>): ptr<UnivariatePoly> {
    let a: ptr<UnivariatePoly> = self.clone();
    let b: ptr<UnivariatePoly> = other.clone();
    let qSlot: ptr<usize> = stdAlloc(sizeof(usize) as i32) as ptr<usize>;
    let guard: i32 = 0;
    while (!b.isZero() && guard < 64) {
      guard += 1;
      let r: ptr<UnivariatePoly> = a.divRem(b, qSlot);
      a = b;
      b = r;
    }
    if (!a.isZero()) {
      return a.mulScalar(1.0 / a.leadCoeff());
    }
    return a;
  }

  export fn squareFree(self: ptr<UnivariatePoly>): ptr<UnivariatePoly> {
    if (self.degree() <= 0) return self.clone();
    let d: ptr<UnivariatePoly> = self.derivative();
    let g: ptr<UnivariatePoly> = self.gcd(d);
    if (g.isZero() || g.degree() == 0) {
      return self.mulScalar(1.0 / self.leadCoeff());
    }
    let qSlot: ptr<usize> = stdAlloc(sizeof(usize) as i32) as ptr<usize>;
    self.divRem(g, qSlot);
    let q: ptr<UnivariatePoly> = qSlot[0] as ptr<UnivariatePoly>;
    if (q.isZero()) return q;
    return q.mulScalar(1.0 / q.leadCoeff());
  }

  export fn cauchyRootBound(self: ptr<UnivariatePoly>): f64 {
    let d: i32 = self.degree();
    if (d <= 0) return 0.0;
    let an: f64 = fabs(self.leadCoeff());
    if (an <= 1.0e-15) return 0.0;
    let maxRatio: f64 = 0.0;
    for (let i: i32 = 0; i < d; i += 1) {
      let ratio: f64 = fabs(self.coeffsPtr[i]) / an;
      if (ratio > maxRatio) maxRatio = ratio;
    }
    return 1.0 + maxRatio;
  }
}

export struct SturmSequence {
  polysPtr: ptr<usize>;
  len: i32;

  export fn build(p: ptr<UnivariatePoly>): ptr<SturmSequence> {
    let sq: ptr<UnivariatePoly> = p.squareFree();
    let maxLen: i32 = sq.degree() + 4;
    if (maxLen < 4) maxLen = 4;
    let seq: ptr<SturmSequence> = stdAlloc(sizeof(SturmSequence) as i32) as ptr<SturmSequence>;
    seq.polysPtr = stdAlloc(maxLen * (sizeof(usize) as i32)) as ptr<usize>;
    seq.polysPtr[0] = sq as usize;
    if (sq.degree() <= 0) {
      seq.len = 1;
      return seq;
    }
    seq.polysPtr[1] = sq.derivative() as usize;
    let cnt: i32 = 2;
    let qSlot: ptr<usize> = stdAlloc(sizeof(usize) as i32) as ptr<usize>;
    while (cnt < maxLen) {
      let pPrev: ptr<UnivariatePoly> = seq.polysPtr[cnt - 2] as ptr<UnivariatePoly>;
      let pCurr: ptr<UnivariatePoly> = seq.polysPtr[cnt - 1] as ptr<UnivariatePoly>;
      if (pCurr.degree() == 0 || pCurr.isZero()) break;
      let rem: ptr<UnivariatePoly> = pPrev.divRem(pCurr, qSlot);
      if (rem.isZero()) break;
      seq.polysPtr[cnt] = rem.mulScalar(-1.0) as usize;
      cnt += 1;
    }
    seq.len = cnt;
    return seq;
  }

  export fn signVariations(self: ptr<SturmSequence>, x: f64): i32 {
    let prevSign: i32 = 0;
    let count: i32 = 0;
    for (let i: i32 = 0; i < self.len; i += 1) {
      let pItem: ptr<UnivariatePoly> = self.polysPtr[i] as ptr<UnivariatePoly>;
      let val: f64 = pItem.eval(x);
      if (fabs(val) > 1.0e-11) {
        let s: i32 = val > 0.0 ? 1 : -1;
        if (prevSign != 0 && s != prevSign) {
          count += 1;
        }
        prevSign = s;
      }
    }
    return count;
  }

  export fn countRootsInRange(self: ptr<SturmSequence>, a: f64, b: f64): i32 {
    return self.signVariations(a) - self.signVariations(b);
  }
}

@no_gc
fn sortF64Array(arr: ptr<f64>, len: i32): void {
  for (let i: i32 = 1; i < len; i += 1) {
    let key: f64 = arr[i];
    let j: i32 = i - 1;
    while (j >= 0 && arr[j] > key) {
      arr[j + 1] = arr[j];
      j -= 1;
    }
    arr[j + 1] = key;
  }
}

@no_gc
export fn isolateRealRoots(p: ptr<UnivariatePoly>, eps: f64, outRoots: ptr<f64>, maxRoots: i32): i32 {
  let deg: i32 = p.degree();
  if (deg <= 0 || maxRoots <= 0) return 0;
  if (deg == 1) {
    let c1: f64 = p.coeffsPtr[1];
    if (fabs(c1) <= 1.0e-15) return 0;
    outRoots[0] = -p.coeffsPtr[0] / c1;
    return 1;
  }

  let mark: usize = stdArenaMark();
  let seq: ptr<SturmSequence> = SturmSequence.build(p);
  let bound: f64 = p.cauchyRootBound() + 1.0;
  let totalRoots: i32 = seq.countRootsInRange(-bound, bound);
  if (totalRoots <= 0) {
    stdArenaReset(mark);
    return 0;
  }

  let qCap: i32 = 128;
  let qLo: ptr<f64> = stdAlloc(qCap * 8) as ptr<f64>;
  let qHi: ptr<f64> = stdAlloc(qCap * 8) as ptr<f64>;
  let qHead: i32 = 0;
  let qTail: i32 = 1;
  qLo[0] = -bound;
  qHi[0] = bound;

  let ivLo: ptr<f64> = stdAlloc(maxRoots * 8) as ptr<f64>;
  let ivHi: ptr<f64> = stdAlloc(maxRoots * 8) as ptr<f64>;
  let ivCount: i32 = 0;

  let minTol: f64 = eps > 1.0e-13 ? eps : 1.0e-13;
  let steps: i32 = 0;
  while (qHead < qTail && ivCount < maxRoots && steps < 2048) {
    steps += 1;
    let a: f64 = qLo[qHead];
    let b: f64 = qHi[qHead];
    qHead += 1;

    let num: i32 = seq.countRootsInRange(a, b);
    if (num <= 0) continue;
    if (num == 1) {
      if (b - a < eps) {
        ivLo[ivCount] = a;
        ivHi[ivCount] = b;
        ivCount += 1;
      } else {
        let mid: f64 = 0.5 * (a + b);
        if (mid == a || mid == b) {
          ivLo[ivCount] = a;
          ivHi[ivCount] = b;
          ivCount += 1;
        } else {
          let leftCnt: i32 = seq.countRootsInRange(a, mid);
          if (qTail < qCap) {
            if (leftCnt == 1) {
              qLo[qTail] = a; qHi[qTail] = mid; qTail += 1;
            } else {
              qLo[qTail] = mid; qHi[qTail] = b; qTail += 1;
            }
          }
        }
      }
    } else {
      let mid: f64 = 0.5 * (a + b);
      if (mid == a || mid == b || b - a <= minTol) {
        ivLo[ivCount] = a;
        ivHi[ivCount] = b;
        ivCount += 1;
      } else if (qTail + 1 < qCap) {
        qLo[qTail] = a; qHi[qTail] = mid; qTail += 1;
        qLo[qTail] = mid; qHi[qTail] = b; qTail += 1;
      }
    }
  }

  for (let i: i32 = 0; i < ivCount; i += 1) {
    let a: f64 = ivLo[i];
    let b: f64 = ivHi[i];
    for (let iter: i32 = 0; iter < 45; iter += 1) {
      if (b - a < 1.0e-12) break;
      let mid: f64 = 0.5 * (a + b);
      if (seq.countRootsInRange(a, mid) >= 1) {
        b = mid;
      } else {
        a = mid;
      }
    }
    outRoots[i] = 0.5 * (a + b);
  }

  sortF64Array(outRoots, ivCount);
  stdArenaReset(mark);
  return ivCount;
}

export struct Cell1DList {
  count: i32;
  kindPtr: ptr<i32>;
  loPtr: ptr<f64>;
  hiPtr: ptr<f64>;
  samplePtr: ptr<f64>;

  export fn buildFromRoots(roots: ptr<f64>, rootCount: i32): ptr<Cell1DList> {
    let sorted: ptr<f64> = stdAlloc((rootCount > 0 ? rootCount : 1) * 8) as ptr<f64>;
    for (let i: i32 = 0; i < rootCount; i += 1) sorted[i] = roots[i];
    sortF64Array(sorted, rootCount);

    // Deduplicate sorted roots within 1e-10
    let uniqCount: i32 = 0;
    for (let i: i32 = 0; i < rootCount; i += 1) {
      if (uniqCount == 0 || fabs(sorted[i] - sorted[uniqCount - 1]) > 1.0e-10) {
        sorted[uniqCount] = sorted[i];
        uniqCount += 1;
      }
    }

    let maxCells: i32 = uniqCount * 2 + 2;
    let list: ptr<Cell1DList> = stdAlloc(sizeof(Cell1DList) as i32) as ptr<Cell1DList>;
    list.kindPtr = stdAlloc(maxCells * 4) as ptr<i32>;
    list.loPtr = stdAlloc(maxCells * 8) as ptr<f64>;
    list.hiPtr = stdAlloc(maxCells * 8) as ptr<f64>;
    list.samplePtr = stdAlloc(maxCells * 8) as ptr<f64>;

    if (uniqCount == 0) {
      list.kindPtr[0] = CellKind.Interval as i32;
      list.loPtr[0] = f64NegInf();
      list.hiPtr[0] = f64PosInf();
      list.samplePtr[0] = 0.0;
      list.count = 1;
      return list;
    }

    let c: i32 = 0;
    let r0: f64 = sorted[0];
    list.kindPtr[c] = CellKind.Interval as i32;
    list.loPtr[c] = f64NegInf();
    list.hiPtr[c] = r0;
    list.samplePtr[c] = r0 - 1.0;
    c += 1;

    for (let i: i32 = 0; i < uniqCount; i += 1) {
      let ri: f64 = sorted[i];
      list.kindPtr[c] = CellKind.Point as i32;
      list.loPtr[c] = ri;
      list.hiPtr[c] = ri;
      list.samplePtr[c] = ri;
      c += 1;
      if (i < uniqCount - 1) {
        let rNext: f64 = sorted[i + 1];
        list.kindPtr[c] = CellKind.Interval as i32;
        list.loPtr[c] = ri;
        list.hiPtr[c] = rNext;
        list.samplePtr[c] = 0.5 * (ri + rNext);
        c += 1;
      }
    }

    let rLast: f64 = sorted[uniqCount - 1];
    list.kindPtr[c] = CellKind.Interval as i32;
    list.loPtr[c] = rLast;
    list.hiPtr[c] = f64PosInf();
    list.samplePtr[c] = rLast + 1.0;
    c += 1;
    list.count = c;
    return list;
  }
}

// ============================================================================
// 2. Multivariate Polynomial (SoA Exponents) & CAD Projection
// ============================================================================

export struct MultiPoly {
  numVars: i32;
  termCount: i32;
  termCap: i32;
  coeffPtr: ptr<f64>;
  expsPtr: ptr<i32>; // termCap * numVars

  export fn create(numVars: i32, capHint: i32): ptr<MultiPoly> {
    let nv: i32 = numVars > 0 ? numVars : 1;
    let cap: i32 = capHint > 4 ? capHint : 8;
    let p: ptr<MultiPoly> = stdAlloc(sizeof(MultiPoly) as i32) as ptr<MultiPoly>;
    p.numVars = nv;
    p.termCount = 0;
    p.termCap = cap;
    p.coeffPtr = stdAlloc(cap * 8) as ptr<f64>;
    p.expsPtr = stdAlloc(cap * nv * 4) as ptr<i32>;
    return p;
  }

  export fn constant(numVars: i32, val: f64): ptr<MultiPoly> {
    let p: ptr<MultiPoly> = MultiPoly.create(numVars, 4);
    let zeros: ptr<i32> = stdAlloc(p.numVars * 4) as ptr<i32>;
    for (let v: i32 = 0; v < p.numVars; v += 1) zeros[v] = 0;
    p.addTerm(val, zeros);
    return p;
  }

  export fn variable(numVars: i32, varId: NlsatVarId, coeff: f64): ptr<MultiPoly> {
    let p: ptr<MultiPoly> = MultiPoly.create(numVars, 4);
    let exps: ptr<i32> = stdAlloc(p.numVars * 4) as ptr<i32>;
    for (let v: i32 = 0; v < p.numVars; v += 1) exps[v] = 0;
    let vi: i32 = varId as i32;
    if (vi >= 0 && vi < p.numVars) exps[vi] = 1;
    p.addTerm(coeff, exps);
    return p;
  }

  export fn addTerm(self: ptr<MultiPoly>, coeff: f64, exps: ptr<i32>): void {
    if (fabs(coeff) < 1.0e-12) return;
    let nv: i32 = self.numVars;
    // Combine like terms
    for (let t: i32 = 0; t < self.termCount; t += 1) {
      let off: i32 = t * nv;
      let same: bool = true;
      for (let v: i32 = 0; v < nv; v += 1) {
        if (self.expsPtr[off + v] != exps[v]) { same = false; break; }
      }
      if (same) {
        self.coeffPtr[t] = self.coeffPtr[t] + coeff;
        return;
      }
    }
    if (self.termCount >= self.termCap) {
      let nc: i32 = self.termCap * 2;
      let ncf: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      let nex: ptr<i32> = stdAlloc(nc * nv * 4) as ptr<i32>;
      for (let i: i32 = 0; i < self.termCount; i += 1) ncf[i] = self.coeffPtr[i];
      for (let i: i32 = 0; i < self.termCount * nv; i += 1) nex[i] = self.expsPtr[i];
      self.coeffPtr = ncf;
      self.expsPtr = nex;
      self.termCap = nc;
    }
    let idx: i32 = self.termCount;
    self.coeffPtr[idx] = coeff;
    for (let v: i32 = 0; v < nv; v += 1) {
      self.expsPtr[idx * nv + v] = exps[v];
    }
    self.termCount += 1;
  }

  export fn clone(self: ptr<MultiPoly>): ptr<MultiPoly> {
    let out: ptr<MultiPoly> = MultiPoly.create(self.numVars, self.termCap);
    for (let t: i32 = 0; t < self.termCount; t += 1) {
      if (fabs(self.coeffPtr[t]) >= 1.0e-12) {
        out.addTerm(self.coeffPtr[t], (self.expsPtr as usize + ((t * self.numVars * 4) as usize)) as ptr<i32>);
      }
    }
    return out;
  }

  export fn add(self: ptr<MultiPoly>, other: ptr<MultiPoly>): ptr<MultiPoly> {
    let out: ptr<MultiPoly> = self.clone();
    for (let t: i32 = 0; t < other.termCount; t += 1) {
      out.addTerm(other.coeffPtr[t], (other.expsPtr as usize + ((t * other.numVars * 4) as usize)) as ptr<i32>);
    }
    return out;
  }

  export fn sub(self: ptr<MultiPoly>, other: ptr<MultiPoly>): ptr<MultiPoly> {
    let out: ptr<MultiPoly> = self.clone();
    for (let t: i32 = 0; t < other.termCount; t += 1) {
      out.addTerm(-other.coeffPtr[t], (other.expsPtr as usize + ((t * other.numVars * 4) as usize)) as ptr<i32>);
    }
    return out;
  }

  export fn mul(self: ptr<MultiPoly>, other: ptr<MultiPoly>): ptr<MultiPoly> {
    let nv: i32 = self.numVars;
    let out: ptr<MultiPoly> = MultiPoly.create(nv, self.termCount * other.termCount + 4);
    let mark: usize = stdArenaMark();
    let exps: ptr<i32> = stdAlloc(nv * 4) as ptr<i32>;
    for (let i: i32 = 0; i < self.termCount; i += 1) {
      let c1: f64 = self.coeffPtr[i];
      if (fabs(c1) < 1.0e-12) continue;
      for (let j: i32 = 0; j < other.termCount; j += 1) {
        let c2: f64 = other.coeffPtr[j];
        if (fabs(c2) < 1.0e-12) continue;
        for (let v: i32 = 0; v < nv; v += 1) {
          exps[v] = self.expsPtr[i * nv + v] + other.expsPtr[j * nv + v];
        }
        out.addTerm(c1 * c2, exps);
      }
    }
    stdArenaReset(mark);
    return out;
  }

  export fn scale(self: ptr<MultiPoly>, k: f64): ptr<MultiPoly> {
    let out: ptr<MultiPoly> = MultiPoly.create(self.numVars, self.termCap);
    for (let t: i32 = 0; t < self.termCount; t += 1) {
      out.addTerm(self.coeffPtr[t] * k, (self.expsPtr as usize + ((t * self.numVars * 4) as usize)) as ptr<i32>);
    }
    return out;
  }

  export fn degreeOf(self: ptr<MultiPoly>, varId: NlsatVarId): i32 {
    let vi: i32 = varId as i32;
    let maxD: i32 = 0;
    for (let t: i32 = 0; t < self.termCount; t += 1) {
      if (fabs(self.coeffPtr[t]) < 1.0e-12) continue;
      let d: i32 = self.expsPtr[t * self.numVars + vi];
      if (d > maxD) maxD = d;
    }
    return maxD;
  }

  export fn mentionsVar(self: ptr<MultiPoly>, varId: NlsatVarId): bool {
    return self.degreeOf(varId) > 0;
  }

  export fn eval(self: ptr<MultiPoly>, valsPtr: ptr<f64>): f64 {
    let sum: f64 = 0.0;
    let nv: i32 = self.numVars;
    for (let t: i32 = 0; t < self.termCount; t += 1) {
      let tv: f64 = self.coeffPtr[t];
      if (fabs(tv) < 1.0e-15) continue;
      let off: i32 = t * nv;
      for (let v: i32 = 0; v < nv; v += 1) {
        let e: i32 = self.expsPtr[off + v];
        if (e > 0) tv = tv * powIntF64(valsPtr[v], e);
      }
      sum += tv;
    }
    return sum;
  }

  export fn partialEval(self: ptr<MultiPoly>, valsPtr: ptr<f64>, assignedPtr: ptr<u8>, targetVar: NlsatVarId): ptr<UnivariatePoly> {
    let tv: i32 = targetVar as i32;
    let maxDeg: i32 = self.degreeOf(targetVar);
    let out: ptr<UnivariatePoly> = UnivariatePoly.create(maxDeg + 1);
    out.len = maxDeg + 1;
    for (let i: i32 = 0; i <= maxDeg; i += 1) out.coeffsPtr[i] = 0.0;

    let nv: i32 = self.numVars;
    for (let t: i32 = 0; t < self.termCount; t += 1) {
      let c: f64 = self.coeffPtr[t];
      if (fabs(c) < 1.0e-15) continue;
      let off: i32 = t * nv;
      let tDeg: i32 = 0;
      for (let v: i32 = 0; v < nv; v += 1) {
        let e: i32 = self.expsPtr[off + v];
        if (v == tv) {
          tDeg = e;
        } else if (e > 0) {
          if (assignedPtr[v] != 0) {
            c = c * powIntF64(valsPtr[v], e);
          } else {
            c = 0.0;
          }
        }
      }
      if (tDeg >= 0 && tDeg <= maxDeg) {
        out.coeffsPtr[tDeg] = out.coeffsPtr[tDeg] + c;
      }
    }
    out.trim();
    return out;
  }

  // Extract A(x)*y^2 + B(x)*y + C(x) in targetVar x, futureVar y
  export fn getBivariateCoeffs(
    self: ptr<MultiPoly>,
    valsPtr: ptr<f64>,
    assignedPtr: ptr<u8>,
    targetVar: NlsatVarId,
    futureVar: NlsatVarId,
    outA2: ptr<usize>,
    outA1: ptr<usize>,
    outA0: ptr<usize>,
  ): void {
    let tv: i32 = targetVar as i32;
    let fv: i32 = futureVar as i32;
    let maxX: i32 = self.degreeOf(targetVar);
    let a2: ptr<UnivariatePoly> = UnivariatePoly.create(maxX + 1); a2.len = maxX + 1;
    let a1: ptr<UnivariatePoly> = UnivariatePoly.create(maxX + 1); a1.len = maxX + 1;
    let a0: ptr<UnivariatePoly> = UnivariatePoly.create(maxX + 1); a0.len = maxX + 1;

    let nv: i32 = self.numVars;
    for (let t: i32 = 0; t < self.termCount; t += 1) {
      let c: f64 = self.coeffPtr[t];
      if (fabs(c) < 1.0e-15) continue;
      let off: i32 = t * nv;
      let degX: i32 = 0;
      let degY: i32 = 0;
      let valid: bool = true;
      for (let v: i32 = 0; v < nv; v += 1) {
        let e: i32 = self.expsPtr[off + v];
        if (v == tv) {
          degX = e;
        } else if (v == fv) {
          degY = e;
        } else if (e > 0) {
          if (assignedPtr[v] == 0) { valid = false; break; }
          c = c * powIntF64(valsPtr[v], e);
        }
      }
      if (!valid || degY > 2) continue;
      if (degY == 2) a2.coeffsPtr[degX] = a2.coeffsPtr[degX] + c;
      else if (degY == 1) a1.coeffsPtr[degX] = a1.coeffsPtr[degX] + c;
      else a0.coeffsPtr[degX] = a0.coeffsPtr[degX] + c;
    }
    a2.trim(); a1.trim(); a0.trim();
    outA2[0] = a2 as usize; outA1[0] = a1 as usize; outA0[0] = a0 as usize;
  }

  export fn projectQuadraticRoots(
    self: ptr<MultiPoly>,
    valsPtr: ptr<f64>,
    assignedPtr: ptr<u8>,
    targetVar: NlsatVarId,
    futureVar: NlsatVarId,
    outRoots: ptr<f64>,
    maxRoots: i32,
  ): i32 {
    let pA2: ptr<usize> = stdAlloc(sizeof(usize) as i32) as ptr<usize>;
    let pA1: ptr<usize> = stdAlloc(sizeof(usize) as i32) as ptr<usize>;
    let pA0: ptr<usize> = stdAlloc(sizeof(usize) as i32) as ptr<usize>;
    self.getBivariateCoeffs(valsPtr, assignedPtr, targetVar, futureVar, pA2, pA1, pA0);
    let A: ptr<UnivariatePoly> = pA2[0] as ptr<UnivariatePoly>;
    let B: ptr<UnivariatePoly> = pA1[0] as ptr<UnivariatePoly>;
    let C: ptr<UnivariatePoly> = pA0[0] as ptr<UnivariatePoly>;
    let cnt: i32 = 0;
    if (!A.isZero()) {
      let delta: ptr<UnivariatePoly> = B.mul(B).sub(A.mul(C).mulScalar(4.0));
      cnt += isolateRealRoots(delta, 1.0e-7, (outRoots as usize + ((cnt * 8) as usize)) as ptr<f64>, maxRoots - cnt);
      if (A.degree() > 0 && cnt < maxRoots) {
        cnt += isolateRealRoots(A, 1.0e-7, (outRoots as usize + ((cnt * 8) as usize)) as ptr<f64>, maxRoots - cnt);
      }
    } else if (!B.isZero() && B.degree() > 0) {
      cnt += isolateRealRoots(B, 1.0e-7, outRoots, maxRoots);
    }
    return cnt;
  }

  export fn projectPairwiseResultant(
    self: ptr<MultiPoly>,
    other: ptr<MultiPoly>,
    valsPtr: ptr<f64>,
    assignedPtr: ptr<u8>,
    targetVar: NlsatVarId,
    futureVar: NlsatVarId,
    outRoots: ptr<f64>,
    maxRoots: i32,
  ): i32 {
    let p1A2: ptr<usize> = stdAlloc(sizeof(usize) as i32) as ptr<usize>;
    let p1A1: ptr<usize> = stdAlloc(sizeof(usize) as i32) as ptr<usize>;
    let p1A0: ptr<usize> = stdAlloc(sizeof(usize) as i32) as ptr<usize>;
    let p2A2: ptr<usize> = stdAlloc(sizeof(usize) as i32) as ptr<usize>;
    let p2A1: ptr<usize> = stdAlloc(sizeof(usize) as i32) as ptr<usize>;
    let p2A0: ptr<usize> = stdAlloc(sizeof(usize) as i32) as ptr<usize>;
    self.getBivariateCoeffs(valsPtr, assignedPtr, targetVar, futureVar, p1A2, p1A1, p1A0);
    other.getBivariateCoeffs(valsPtr, assignedPtr, targetVar, futureVar, p2A2, p2A1, p2A0);
    let a2: ptr<UnivariatePoly> = p1A2[0] as ptr<UnivariatePoly>; let a1: ptr<UnivariatePoly> = p1A1[0] as ptr<UnivariatePoly>; let a0: ptr<UnivariatePoly> = p1A0[0] as ptr<UnivariatePoly>;
    let b2: ptr<UnivariatePoly> = p2A2[0] as ptr<UnivariatePoly>; let b1: ptr<UnivariatePoly> = p2A1[0] as ptr<UnivariatePoly>; let b0: ptr<UnivariatePoly> = p2A0[0] as ptr<UnivariatePoly>;
    let deg1: i32 = !a2.isZero() ? 2 : (!a1.isZero() ? 1 : 0);
    let deg2: i32 = !b2.isZero() ? 2 : (!b1.isZero() ? 1 : 0);
    let res: ptr<UnivariatePoly> = 0 as ptr<UnivariatePoly>;

    if (deg1 == 1 && deg2 == 1) {
      res = a1.mul(b0).sub(a0.mul(b1));
    } else if (deg1 == 2 && deg2 == 1) {
      res = a2.mul(b0.mul(b0)).sub(a1.mul(b0.mul(b1))).add(a0.mul(b1.mul(b1)));
    } else if (deg1 == 1 && deg2 == 2) {
      res = b2.mul(a0.mul(a0)).sub(b1.mul(a0.mul(a1))).add(b0.mul(a1.mul(a1)));
    } else if (deg1 == 2 && deg2 == 2) {
      let m11: ptr<UnivariatePoly> = a2.mul(b1).sub(a1.mul(b2));
      let m12: ptr<UnivariatePoly> = a2.mul(b0).sub(a0.mul(b2));
      let m22: ptr<UnivariatePoly> = a1.mul(b0).sub(a0.mul(b1));
      res = m11.mul(m22).sub(m12.mul(m12));
    }

    if ((res as usize) == 0 || res.isZero() || res.degree() == 0) return 0;
    return isolateRealRoots(res, 1.0e-7, outRoots, maxRoots);
  }
}

// ============================================================================
// 3. NLSAT CAD Solver
// ============================================================================

export struct NlsatSolver {
  numVars: i32;
  cCount: i32;
  cCap: i32;
  cIdPtr: ptr<i32>;
  cPolyPtr: ptr<usize>;
  cOpPtr: ptr<i32>;

  varOrderPtr: ptr<i32>;
  modelPtr: ptr<f64>;
  conflictIdsPtr: ptr<i32>;
  conflictCount: i32;
  iterations: i32;

  export fn create(numVars: i32): ptr<NlsatSolver> {
    let nv: i32 = numVars > 0 ? numVars : 1;
    let s: ptr<NlsatSolver> = stdAlloc(sizeof(NlsatSolver) as i32) as ptr<NlsatSolver>;
    s.numVars = nv;
    s.cCount = 0;
    s.cCap = 32;
    s.cIdPtr = stdAlloc(s.cCap * 4) as ptr<i32>;
    s.cPolyPtr = stdAlloc(s.cCap * (sizeof(usize) as i32)) as ptr<usize>;
    s.cOpPtr = stdAlloc(s.cCap * 4) as ptr<i32>;
    s.varOrderPtr = stdAlloc(nv * 4) as ptr<i32>;
    for (let i: i32 = 0; i < nv; i += 1) s.varOrderPtr[i] = i;
    s.modelPtr = stdAlloc(nv * 8) as ptr<f64>;
    for (let i: i32 = 0; i < nv; i += 1) s.modelPtr[i] = 0.0;
    s.conflictIdsPtr = stdAlloc(64 * 4) as ptr<i32>;
    s.conflictCount = 0;
    s.iterations = 0;
    return s;
  }

  export fn setVariableOrder(self: ptr<NlsatSolver>, orderPtr: ptr<i32>, len: i32): void {
    let n: i32 = len < self.numVars ? len : self.numVars;
    for (let i: i32 = 0; i < n; i += 1) self.varOrderPtr[i] = orderPtr[i];
  }

  export fn addConstraint(self: ptr<NlsatSolver>, id: NlsatConstraintId, poly: ptr<MultiPoly>, op: RelOp): void {
    if (self.cCount >= self.cCap) {
      let nc: i32 = self.cCap * 2;
      let nid: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let np: ptr<usize> = stdAlloc(nc * (sizeof(usize) as i32)) as ptr<usize>;
      let nop: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < self.cCount; i += 1) {
        nid[i] = self.cIdPtr[i];
        np[i] = self.cPolyPtr[i];
        nop[i] = self.cOpPtr[i];
      }
      self.cIdPtr = nid;
      self.cPolyPtr = np;
      self.cOpPtr = nop;
      self.cCap = nc;
    }
    let idx: i32 = self.cCount;
    self.cIdPtr[idx] = id as i32;
    self.cPolyPtr[idx] = poly as usize;
    self.cOpPtr[idx] = op as i32;
    self.cCount += 1;
  }

  export fn addBound(self: ptr<NlsatSolver>, v: NlsatVarId, lo: f64, hi: f64): void {
    if (ivIsFinite(hi)) {
      let pHi: ptr<MultiPoly> = MultiPoly.variable(self.numVars, v, 1.0).sub(MultiPoly.constant(self.numVars, hi));
      self.addConstraint((-1 - self.cCount) as NlsatConstraintId, pHi, RelOp.Le);
    }
    if (ivIsFinite(lo)) {
      let pLo: ptr<MultiPoly> = MultiPoly.variable(self.numVars, v, 1.0).sub(MultiPoly.constant(self.numVars, lo));
      self.addConstraint((-1 - self.cCount) as NlsatConstraintId, pLo, RelOp.Ge);
    }
  }

  export fn getModelValue(self: ptr<NlsatSolver>, v: NlsatVarId): f64 {
    let vi: i32 = v as i32;
    if (vi < 0 || vi >= self.numVars) return 0.0;
    return self.modelPtr[vi];
  }

  export fn solve(self: ptr<NlsatSolver>, maxIterations: i32): NlsatStatus {
    let nv: i32 = self.numVars;
    self.iterations = 0;
    self.conflictCount = 0;

    let mark: usize = stdArenaMark();
    let vals: ptr<f64> = stdAlloc(nv * 8) as ptr<f64>;
    let assigned: ptr<u8> = stdAlloc(nv) as ptr<u8>;
    for (let i: i32 = 0; i < nv; i += 1) {
      vals[i] = 0.0;
      assigned[i] = 0;
    }

    // Check pure constant constraints upfront
    for (let ci: i32 = 0; ci < self.cCount; ci += 1) {
      let poly: ptr<MultiPoly> = self.cPolyPtr[ci] as ptr<MultiPoly>;
      let hasVar: bool = false;
      for (let v: i32 = 0; v < nv; v += 1) {
        if (poly.mentionsVar(v as NlsatVarId)) { hasVar = true; break; }
      }
      if (!hasVar) {
        let val: f64 = poly.eval(vals);
        if (!nlsatEvalRelOp(val, self.cOpPtr[ci] as RelOp, 1.0e-10)) {
          self.conflictIdsPtr[0] = self.cIdPtr[ci];
          self.conflictCount = 1;
          self.iterations = 1;
          stdArenaReset(mark);
          return NlsatStatus.Unsat;
        }
      }
    }

    if (nv == 0) {
      self.iterations = 1;
      stdArenaReset(mark);
      return NlsatStatus.Sat;
    }

    // Per-level CAD stack
    let frameCells: ptr<usize> = stdAlloc(nv * (sizeof(usize) as i32)) as ptr<usize>;
    let frameCellIdx: ptr<i32> = stdAlloc(nv * 4) as ptr<i32>;
    let frameActive: ptr<u8> = stdAlloc(nv) as ptr<u8>;
    for (let i: i32 = 0; i < nv; i += 1) {
      frameActive[i] = 0;
      frameCellIdx[i] = 0;
    }

    let curLevel: i32 = 0;
    let maxRoots: i32 = 256;
    let allRoots: ptr<f64> = stdAlloc(maxRoots * 8) as ptr<f64>;
    let activeIdx: ptr<i32> = stdAlloc((self.cCount > 0 ? self.cCount : 1) * 4) as ptr<i32>;
    let activeUni: ptr<usize> = stdAlloc((self.cCount > 0 ? self.cCount : 1) * (sizeof(usize) as i32)) as ptr<usize>;
    let coupledIdx: ptr<i32> = stdAlloc((self.cCount > 0 ? self.cCount : 1) * 4) as ptr<i32>;

    while (self.iterations < maxIterations) {
      self.iterations += 1;

      if (curLevel == nv) {
        let allSat: bool = true;
        for (let ci: i32 = 0; ci < self.cCount; ci += 1) {
          let cP: ptr<MultiPoly> = self.cPolyPtr[ci] as ptr<MultiPoly>;
          let v: f64 = cP.eval(vals);
          if (!nlsatEvalRelOp(v, self.cOpPtr[ci] as RelOp, 1.0e-10)) {
            allSat = false;
            if (self.conflictCount < 64) {
              self.conflictIdsPtr[self.conflictCount] = self.cIdPtr[ci];
              self.conflictCount += 1;
            }
            break;
          }
        }
        if (allSat) {
          for (let i: i32 = 0; i < nv; i += 1) self.modelPtr[i] = vals[i];
          stdArenaReset(mark);
          return NlsatStatus.Sat;
        }
        curLevel -= 1;
        let prevVar: i32 = self.varOrderPtr[curLevel];
        assigned[prevVar] = 0;
        continue;
      }

      let varIdx: i32 = self.varOrderPtr[curLevel];

      if (frameActive[curLevel] == 0) {
        // Collect active constraints mentioning varIdx whose other vars are already assigned
        let aCount: i32 = 0;
        let rCount: i32 = 0;
        for (let ci: i32 = 0; ci < self.cCount; ci += 1) {
          let poly: ptr<MultiPoly> = self.cPolyPtr[ci] as ptr<MultiPoly>;
          if (!poly.mentionsVar(varIdx as NlsatVarId)) continue;
          let ready: bool = true;
          for (let v: i32 = 0; v < nv; v += 1) {
            if (v != varIdx && poly.mentionsVar(v as NlsatVarId) && assigned[v] == 0) {
              ready = false;
              break;
            }
          }
          if (ready) {
            let uPoly: ptr<UnivariatePoly> = poly.partialEval(vals, assigned, varIdx as NlsatVarId);
            activeIdx[aCount] = ci;
            activeUni[aCount] = uPoly as usize;
            aCount += 1;
            if (rCount < maxRoots) {
              rCount += isolateRealRoots(uPoly, 1.0e-7, (allRoots as usize + ((rCount * 8) as usize)) as ptr<f64>, maxRoots - rCount);
            }
          }
        }

        // Project critical roots of coupled constraints mentioning future variables
        for (let fLvl: i32 = curLevel + 1; fLvl < nv; fLvl += 1) {
          let fVar: i32 = self.varOrderPtr[fLvl];
          let cplCount: i32 = 0;
          for (let ci: i32 = 0; ci < self.cCount; ci += 1) {
            let poly: ptr<MultiPoly> = self.cPolyPtr[ci] as ptr<MultiPoly>;
            if (!poly.mentionsVar(varIdx as NlsatVarId) || !poly.mentionsVar(fVar as NlsatVarId)) continue;
            let ok: bool = true;
            for (let v: i32 = 0; v < nv; v += 1) {
              if (v != varIdx && v != fVar && poly.mentionsVar(v as NlsatVarId) && assigned[v] == 0) {
                ok = false;
                break;
              }
            }
            if (ok) {
              coupledIdx[cplCount] = ci;
              cplCount += 1;
            }
          }
          for (let i: i32 = 0; i < cplCount; i += 1) {
            if (rCount < maxRoots) {
              let cpI: ptr<MultiPoly> = self.cPolyPtr[coupledIdx[i]] as ptr<MultiPoly>;
              rCount += cpI.projectQuadraticRoots(
                vals, assigned, varIdx as NlsatVarId, fVar as NlsatVarId,
                (allRoots as usize + ((rCount * 8) as usize)) as ptr<f64>, maxRoots - rCount,
              );
            }
          }
          for (let i: i32 = 0; i < cplCount; i += 1) {
            for (let j: i32 = i + 1; j < cplCount; j += 1) {
              if (rCount < maxRoots) {
                let cpI: ptr<MultiPoly> = self.cPolyPtr[coupledIdx[i]] as ptr<MultiPoly>;
                let cpJ: ptr<MultiPoly> = self.cPolyPtr[coupledIdx[j]] as ptr<MultiPoly>;
                rCount += cpI.projectPairwiseResultant(
                  cpJ, vals, assigned, varIdx as NlsatVarId, fVar as NlsatVarId,
                  (allRoots as usize + ((rCount * 8) as usize)) as ptr<f64>, maxRoots - rCount,
                );
              }
            }
          }
        }

        let candCells: ptr<Cell1DList> = Cell1DList.buildFromRoots(allRoots, rCount);
        // Filter feasible cells
        let feasCells: ptr<Cell1DList> = stdAlloc(sizeof(Cell1DList) as i32) as ptr<Cell1DList>;
        feasCells.kindPtr = stdAlloc(candCells.count * 4) as ptr<i32>;
        feasCells.loPtr = stdAlloc(candCells.count * 8) as ptr<f64>;
        feasCells.hiPtr = stdAlloc(candCells.count * 8) as ptr<f64>;
        feasCells.samplePtr = stdAlloc(candCells.count * 8) as ptr<f64>;
        let fCount: i32 = 0;
        for (let k: i32 = 0; k < candCells.count; k += 1) {
          let smp: f64 = candCells.samplePtr[k];
          let ok: bool = true;
          for (let ai: i32 = 0; ai < aCount; ai += 1) {
            let au: ptr<UnivariatePoly> = activeUni[ai] as ptr<UnivariatePoly>;
            let val: f64 = au.eval(smp);
            if (!nlsatEvalRelOp(val, self.cOpPtr[activeIdx[ai]] as RelOp, 1.0e-10)) {
              ok = false;
              break;
            }
          }
          if (ok) {
            feasCells.kindPtr[fCount] = candCells.kindPtr[k];
            feasCells.loPtr[fCount] = candCells.loPtr[k];
            feasCells.hiPtr[fCount] = candCells.hiPtr[k];
            feasCells.samplePtr[fCount] = smp;
            fCount += 1;
          }
        }
        feasCells.count = fCount;

        if (fCount == 0) {
          for (let ai: i32 = 0; ai < aCount && self.conflictCount < 64; ai += 1) {
            self.conflictIdsPtr[self.conflictCount] = self.cIdPtr[activeIdx[ai]];
            self.conflictCount += 1;
          }
          if (curLevel == 0) {
            stdArenaReset(mark);
            return NlsatStatus.Unsat;
          }
          curLevel -= 1;
          assigned[self.varOrderPtr[curLevel]] = 0;
          continue;
        }

        frameCells[curLevel] = feasCells as usize;
        frameCellIdx[curLevel] = 0;
        frameActive[curLevel] = 1;
        vals[varIdx] = feasCells.samplePtr[0];
        assigned[varIdx] = 1;
        curLevel += 1;
      } else {
        let cells: ptr<Cell1DList> = frameCells[curLevel] as ptr<Cell1DList>;
        let nextIdx: i32 = frameCellIdx[curLevel] + 1;
        frameCellIdx[curLevel] = nextIdx;
        if (nextIdx < cells.count) {
          vals[varIdx] = cells.samplePtr[nextIdx];
          assigned[varIdx] = 1;
          curLevel += 1;
        } else {
          frameActive[curLevel] = 0;
          assigned[varIdx] = 0;
          if (curLevel == 0) {
            // Check higher-degree multivariate coupling
            let hasHigh: bool = false;
            for (let ci: i32 = 0; ci < self.cCount; ci += 1) {
              let poly: ptr<MultiPoly> = self.cPolyPtr[ci] as ptr<MultiPoly>;
              let varCnt: i32 = 0;
              let degGt2: bool = false;
              for (let v: i32 = 0; v < nv; v += 1) {
                let d: i32 = poly.degreeOf(v as NlsatVarId);
                if (d > 0) varCnt += 1;
                if (d > 2) degGt2 = true;
              }
              if (varCnt > 1 && degGt2) { hasHigh = true; break; }
            }
            stdArenaReset(mark);
            if (hasHigh) return NlsatStatus.Unknown;
            return NlsatStatus.Unsat;
          }
          curLevel -= 1;
          assigned[self.varOrderPtr[curLevel]] = 0;
        }
      }
    }

    stdArenaReset(mark);
    return NlsatStatus.Unknown;
  }
}

// ============================================================================
// 4. Craig Interpolator: T_LRA (Two-Phase Farkas Dual Simplex) & T_EUF
// ============================================================================

export struct LinearIneq {
  numVars: i32;
  coeffsPtr: ptr<f64>;
  rhs: f64;

  export fn create(numVars: i32, coeffsPtr: ptr<f64>, rhs: f64): ptr<LinearIneq> {
    let nv: i32 = numVars > 0 ? numVars : 1;
    let c: ptr<LinearIneq> = stdAlloc(sizeof(LinearIneq) as i32) as ptr<LinearIneq>;
    c.numVars = nv;
    c.coeffsPtr = stdAlloc(nv * 8) as ptr<f64>;
    for (let i: i32 = 0; i < nv; i += 1) c.coeffsPtr[i] = coeffsPtr[i];
    c.rhs = rhs;
    return c;
  }
}

export struct CraigLraResult {
  status: InterpStatus;
  numVars: i32;
  coeffsPtr: ptr<f64>; // interpolant w^T x <= rhs
  rhs: f64;
  sharedMaskPtr: ptr<u8>;
  lambdaAPtr: ptr<f64>;
  lambdaBPtr: ptr<f64>;
  dualOptVal: f64;
}

export struct CongruenceClosure {
  numVars: i32;
  parentPtr: ptr<i32>;
  appCount: i32;
  appCap: i32;
  appFnPtr: ptr<i32>;
  appArg1Ptr: ptr<i32>;
  appArg2Ptr: ptr<i32>;
  appResPtr: ptr<i32>;

  export fn create(numVars: i32): ptr<CongruenceClosure> {
    let nv: i32 = numVars > 0 ? numVars : 1;
    let cc: ptr<CongruenceClosure> = stdAlloc(sizeof(CongruenceClosure) as i32) as ptr<CongruenceClosure>;
    cc.numVars = nv;
    cc.parentPtr = stdAlloc(nv * 4) as ptr<i32>;
    for (let i: i32 = 0; i < nv; i += 1) cc.parentPtr[i] = i;
    cc.appCount = 0;
    cc.appCap = 32;
    cc.appFnPtr = stdAlloc(cc.appCap * 4) as ptr<i32>;
    cc.appArg1Ptr = stdAlloc(cc.appCap * 4) as ptr<i32>;
    cc.appArg2Ptr = stdAlloc(cc.appCap * 4) as ptr<i32>;
    cc.appResPtr = stdAlloc(cc.appCap * 4) as ptr<i32>;
    return cc;
  }

  export fn find(self: ptr<CongruenceClosure>, x: EufNodeId): EufNodeId {
    let cur: i32 = x as i32;
    if (cur < 0 || cur >= self.numVars) return x;
    while (self.parentPtr[cur] != cur) {
      let p: i32 = self.parentPtr[cur];
      self.parentPtr[cur] = self.parentPtr[p];
      cur = p;
    }
    return cur as EufNodeId;
  }

  export fn propagateCongruence(self: ptr<CongruenceClosure>): void {
    let changed: bool = true;
    while (changed) {
      changed = false;
      for (let i: i32 = 0; i < self.appCount; i += 1) {
        for (let j: i32 = i + 1; j < self.appCount; j += 1) {
          if (self.appFnPtr[i] != self.appFnPtr[j]) continue;
          let a1: i32 = self.find(self.appArg1Ptr[i] as EufNodeId) as i32;
          let b1: i32 = self.find(self.appArg1Ptr[j] as EufNodeId) as i32;
          let a2: i32 = self.find(self.appArg2Ptr[i] as EufNodeId) as i32;
          let b2: i32 = self.find(self.appArg2Ptr[j] as EufNodeId) as i32;
          if (a1 == b1 && a2 == b2) {
            let r1: i32 = self.find(self.appResPtr[i] as EufNodeId) as i32;
            let r2: i32 = self.find(self.appResPtr[j] as EufNodeId) as i32;
            if (r1 != r2) {
              self.parentPtr[r1] = r2;
              changed = true;
            }
          }
        }
      }
    }
  }

  export fn merge(self: ptr<CongruenceClosure>, x: EufNodeId, y: EufNodeId): bool {
    let rx: i32 = self.find(x) as i32;
    let ry: i32 = self.find(y) as i32;
    if (rx == ry) return false;
    self.parentPtr[rx] = ry;
    self.propagateCongruence();
    return true;
  }

  export fn addFuncApp(self: ptr<CongruenceClosure>, fnId: i32, arg1: EufNodeId, arg2: EufNodeId, res: EufNodeId): void {
    if (self.appCount >= self.appCap) {
      let nc: i32 = self.appCap * 2;
      let nf: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let na1: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let na2: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nr: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < self.appCount; i += 1) {
        nf[i] = self.appFnPtr[i];
        na1[i] = self.appArg1Ptr[i];
        na2[i] = self.appArg2Ptr[i];
        nr[i] = self.appResPtr[i];
      }
      self.appFnPtr = nf;
      self.appArg1Ptr = na1;
      self.appArg2Ptr = na2;
      self.appResPtr = nr;
      self.appCap = nc;
    }
    let idx: i32 = self.appCount;
    self.appFnPtr[idx] = fnId;
    self.appArg1Ptr[idx] = arg1 as i32;
    self.appArg2Ptr[idx] = arg2 as i32;
    self.appResPtr[idx] = res as i32;
    self.appCount += 1;
    self.propagateCongruence();
  }

  export fn areEqual(self: ptr<CongruenceClosure>, x: EufNodeId, y: EufNodeId): bool {
    return (self.find(x) as i32) == (self.find(y) as i32);
  }
}

export struct EufCraigResult {
  status: InterpStatus;
  eqCount: i32;
  eqLeftPtr: ptr<i32>;
  eqRightPtr: ptr<i32>;
}

export struct CraigInterpolator {
  pool: ptr<ScratchPool>;

  export fn create(): ptr<CraigInterpolator> {
    let ci: ptr<CraigInterpolator> = stdAlloc(sizeof(CraigInterpolator) as i32) as ptr<CraigInterpolator>;
    ci.pool = scratchPoolNew(32768);
    return ci;
  }

  // Two-phase Simplex Dual Farkas Multiplier Solver:
  // Computes lambda_A >= 0, lambda_B >= 0 such that:
  //   sum lambda_i * C_i = 0, sum lambda_i = 1, minimize sum d_i * lambda_i.
  // If Z* < 0, A & B is UNSAT and interpolant is (lambda_A^T C_A) x <= lambda_A^T d_A.
  export fn interpolateLra(
    self: ptr<CraigInterpolator>,
    numVars: i32,
    consA: ptr<usize>,
    mA: i32,
    consB: ptr<usize>,
    mB: i32,
  ): ptr<CraigLraResult> {
    let res: ptr<CraigLraResult> = stdAlloc(sizeof(CraigLraResult) as i32) as ptr<CraigLraResult>;
    res.numVars = numVars;
    res.coeffsPtr = stdAlloc((numVars > 0 ? numVars : 1) * 8) as ptr<f64>;
    res.sharedMaskPtr = stdAlloc(numVars > 0 ? numVars : 1) as ptr<u8>;
    for (let v: i32 = 0; v < numVars; v += 1) {
      res.coeffsPtr[v] = 0.0;
      res.sharedMaskPtr[v] = 0;
    }
    res.rhs = 0.0;
    res.lambdaAPtr = stdAlloc((mA > 0 ? mA : 1) * 8) as ptr<f64>;
    res.lambdaBPtr = stdAlloc((mB > 0 ? mB : 1) * 8) as ptr<f64>;
    res.dualOptVal = 0.0;

    if (mA <= 0 || mB <= 0) {
      res.status = InterpStatus.Consistent;
      return res;
    }

    let sc: ScratchScope = scratchScope(self.pool);
    with (sc) {
      let inA: ptr<u8> = self.pool.allocU8(numVars);
      let inB: ptr<u8> = self.pool.allocU8(numVars);
      for (let v: i32 = 0; v < numVars; v += 1) {
        inA[v] = 0;
        inB[v] = 0;
      }
      for (let i: i32 = 0; i < mA; i += 1) {
        let ca: ptr<LinearIneq> = consA[i] as ptr<LinearIneq>;
        for (let v: i32 = 0; v < numVars; v += 1) {
          if (fabs(ca.coeffsPtr[v]) > 1.0e-12) inA[v] = 1;
        }
      }
      for (let i: i32 = 0; i < mB; i += 1) {
        let cb: ptr<LinearIneq> = consB[i] as ptr<LinearIneq>;
        for (let v: i32 = 0; v < numVars; v += 1) {
          if (fabs(cb.coeffsPtr[v]) > 1.0e-12) inB[v] = 1;
        }
      }
      for (let v: i32 = 0; v < numVars; v += 1) {
        if (inA[v] != 0 && inB[v] != 0) res.sharedMaskPtr[v] = 1;
      }

      let m: i32 = mA + mB;
      let n: i32 = numVars;
      let numRows: i32 = n + 1;
      let numCols: i32 = m + numRows;
      let stride: i32 = numCols + 1;
      let T: ptr<f64> = self.pool.allocF64((numRows + 1) * stride);
      for (let idx: i32 = 0; idx < (numRows + 1) * stride; idx += 1) T[idx] = 0.0;
      let basic: ptr<i32> = self.pool.allocI32(numRows);
      let d: ptr<f64> = self.pool.allocF64(m);
      for (let i: i32 = 0; i < mA; i += 1) {
        let ca: ptr<LinearIneq> = consA[i] as ptr<LinearIneq>;
        d[i] = ca.rhs;
      }
      for (let i: i32 = 0; i < mB; i += 1) {
        let cb: ptr<LinearIneq> = consB[i] as ptr<LinearIneq>;
        d[mA + i] = cb.rhs;
      }

      // Shift variable balance rows to guarantee nonnegative RHS
      for (let j: i32 = 0; j < n; j += 1) {
        let maxAbs: f64 = 0.0;
        for (let i: i32 = 0; i < m; i += 1) {
          let cObj: ptr<LinearIneq> = (i < mA ? consA[i] : consB[i - mA]) as ptr<LinearIneq>;
          let av: f64 = fabs(cObj.coeffsPtr[j]);
          if (av > maxAbs) maxAbs = av;
        }
        let shift: f64 = fmax(1.0, maxAbs + 1.0);
        let rowOff: i32 = j * stride;
        for (let i: i32 = 0; i < m; i += 1) {
          let cObj: ptr<LinearIneq> = (i < mA ? consA[i] : consB[i - mA]) as ptr<LinearIneq>;
          T[rowOff + i] = cObj.coeffsPtr[j] + shift;
        }
        let aCol: i32 = m + j;
        T[rowOff + aCol] = 1.0;
        T[rowOff + numCols] = shift;
        basic[j] = aCol;
      }

      // Row n: sum lambda_i = 1
      let rnOff: i32 = n * stride;
      for (let i: i32 = 0; i < m; i += 1) T[rnOff + i] = 1.0;
      let aColN: i32 = m + n;
      T[rnOff + aColN] = 1.0;
      T[rnOff + numCols] = 1.0;
      basic[n] = aColN;

      // Phase I objective row
      let objOff: i32 = numRows * stride;
      for (let r: i32 = 0; r < numRows; r += 1) {
        let rOff: i32 = r * stride;
        for (let c: i32 = 0; c < m; c += 1) {
          T[objOff + c] = T[objOff + c] - T[rOff + c];
        }
        T[objOff + numCols] = T[objOff + numCols] - T[rOff + numCols];
      }

      farkasSimplexLoop(T, basic, numRows, numCols, m, stride, 300);

      if (T[objOff + numCols] < -1.0e-5) {
        res.status = InterpStatus.Consistent;
      } else {
        // Phase II: minimize sum(d_i * lambda_i)
        for (let c: i32 = 0; c <= numCols; c += 1) T[objOff + c] = 0.0;
        for (let i: i32 = 0; i < m; i += 1) T[objOff + i] = d[i];
        for (let r: i32 = 0; r < numRows; r += 1) {
          let bVar: i32 = basic[r];
          if (bVar < m) {
            let coeff: f64 = T[objOff + bVar];
            let rOff: i32 = r * stride;
            for (let c: i32 = 0; c <= numCols; c += 1) {
              T[objOff + c] = T[objOff + c] - coeff * T[rOff + c];
            }
          }
        }

        farkasSimplexLoop(T, basic, numRows, numCols, m, stride, 300);

        let lam: ptr<f64> = self.pool.allocF64(m);
        for (let i: i32 = 0; i < m; i += 1) lam[i] = 0.0;
        for (let r: i32 = 0; r < numRows; r += 1) {
          if (basic[r] < m) {
            lam[basic[r]] = fmax(0.0, T[r * stride + numCols]);
          }
        }

        let actualZ: f64 = 0.0;
        for (let i: i32 = 0; i < m; i += 1) actualZ += d[i] * lam[i];
        for (let i: i32 = 0; i < mA; i += 1) res.lambdaAPtr[i] = lam[i];
        for (let i: i32 = 0; i < mB; i += 1) res.lambdaBPtr[i] = lam[mA + i];
        res.dualOptVal = actualZ;

        if (actualZ >= -1.0e-6) {
          res.status = InterpStatus.Consistent;
        } else {
          // Extract separating hyperplane over shared variables
          let aEff: f64 = 0.0;
          for (let i: i32 = 0; i < mA; i += 1) {
            let li: f64 = lam[i];
            let ca: ptr<LinearIneq> = consA[i] as ptr<LinearIneq>;
            aEff += li * ca.rhs;
            if (fabs(li) < 1.0e-9) continue;
            for (let v: i32 = 0; v < numVars; v += 1) {
              if (res.sharedMaskPtr[v] != 0) {
                res.coeffsPtr[v] = res.coeffsPtr[v] + li * ca.coeffsPtr[v];
              }
            }
          }

          let maxC: f64 = 0.0;
          for (let v: i32 = 0; v < numVars; v += 1) {
            if (fabs(res.coeffsPtr[v]) < 1.0e-7) res.coeffsPtr[v] = 0.0;
            let av: f64 = fabs(res.coeffsPtr[v]);
            if (av > maxC) maxC = av;
          }
          if (maxC > 1.0e-8) {
            for (let v: i32 = 0; v < numVars; v += 1) res.coeffsPtr[v] = res.coeffsPtr[v] / maxC;
            aEff = aEff / maxC;
          }
          res.rhs = aEff;
          res.status = InterpStatus.InterpolantFound;
        }
      }
    }
    return res;
  }

  export fn interpolateEuf(
    self: ptr<CraigInterpolator>,
    numVars: i32,
    eqALeft: ptr<i32>,
    eqARight: ptr<i32>,
    eqACount: i32,
    eqBLeft: ptr<i32>,
    eqBRight: ptr<i32>,
    eqBCount: i32,
    diseqBLeft: EufNodeId,
    diseqBRight: EufNodeId,
  ): ptr<EufCraigResult> {
    let out: ptr<EufCraigResult> = stdAlloc(sizeof(EufCraigResult) as i32) as ptr<EufCraigResult>;
    out.eqCount = 0;
    let maxEqs: i32 = numVars * numVars + 4;
    out.eqLeftPtr = stdAlloc(maxEqs * 4) as ptr<i32>;
    out.eqRightPtr = stdAlloc(maxEqs * 4) as ptr<i32>;
    out.status = InterpStatus.Consistent;

    let sc: ScratchScope = scratchScope(self.pool);
    with (sc) {
      let inA: ptr<u8> = self.pool.allocU8(numVars);
      let inB: ptr<u8> = self.pool.allocU8(numVars);
      for (let v: i32 = 0; v < numVars; v += 1) { inA[v] = 0; inB[v] = 0; }
      for (let i: i32 = 0; i < eqACount; i += 1) {
        inA[eqALeft[i]] = 1;
        inA[eqARight[i]] = 1;
      }
      for (let i: i32 = 0; i < eqBCount; i += 1) {
        inB[eqBLeft[i]] = 1;
        inB[eqBRight[i]] = 1;
      }
      inB[diseqBLeft as i32] = 1;
      inB[diseqBRight as i32] = 1;

      let sharedVars: ptr<i32> = self.pool.allocI32(numVars);
      let sCount: i32 = 0;
      for (let v: i32 = 0; v < numVars; v += 1) {
        if (inA[v] != 0 && inB[v] != 0) {
          sharedVars[sCount] = v;
          sCount += 1;
        }
      }

      let ccA: ptr<CongruenceClosure> = CongruenceClosure.create(numVars);
      for (let i: i32 = 0; i < eqACount; i += 1) {
        ccA.merge(eqALeft[i] as EufNodeId, eqARight[i] as EufNodeId);
      }

      let ccB: ptr<CongruenceClosure> = CongruenceClosure.create(numVars);
      for (let i: i32 = 0; i < eqBCount; i += 1) {
        ccB.merge(eqBLeft[i] as EufNodeId, eqBRight[i] as EufNodeId);
      }
      if (ccB.areEqual(diseqBLeft, diseqBRight)) {
        out.status = InterpStatus.InterpolantFound;
      } else {
        let done: bool = false;
        for (let i: i32 = 0; i < sCount && !done; i += 1) {
          for (let j: i32 = i + 1; j < sCount && !done; j += 1) {
            let v1: EufNodeId = sharedVars[i] as EufNodeId;
            let v2: EufNodeId = sharedVars[j] as EufNodeId;
            if (ccA.areEqual(v1, v2)) {
              ccB.merge(v1, v2);
              out.eqLeftPtr[out.eqCount] = v1 as i32;
              out.eqRightPtr[out.eqCount] = v2 as i32;
              out.eqCount += 1;
              if (ccB.areEqual(diseqBLeft, diseqBRight)) {
                out.status = InterpStatus.InterpolantFound;
                done = true;
              }
            }
          }
        }
        if (!done) {
          out.status = InterpStatus.Consistent;
          out.eqCount = 0;
        }
      }
    }
    return out;
  }
}

@no_gc
fn farkasSimplexLoop(
  T: ptr<f64>,
  basic: ptr<i32>,
  numRows: i32,
  numCols: i32,
  m: i32,
  stride: i32,
  maxIters: i32,
): void {
  let objOff: i32 = numRows * stride;
  for (let iter: i32 = 0; iter < maxIters; iter += 1) {
    let enterCol: i32 = -1;
    let minCost: f64 = -1.0e-9;
    for (let c: i32 = 0; c < m; c += 1) {
      if (T[objOff + c] < minCost) {
        minCost = T[objOff + c];
        enterCol = c;
      }
    }
    if (enterCol == -1) break;

    let leaveRow: i32 = -1;
    let minRatio: f64 = f64PosInf();
    for (let r: i32 = 0; r < numRows; r += 1) {
      let coeff: f64 = T[r * stride + enterCol];
      if (coeff > 1.0e-9) {
        let ratio: f64 = fmax(0.0, T[r * stride + numCols]) / coeff;
        if (ratio < minRatio - 1.0e-12) {
          minRatio = ratio;
          leaveRow = r;
        }
      }
    }
    if (leaveRow == -1) break;

    let lOff: i32 = leaveRow * stride;
    let pivVal: f64 = T[lOff + enterCol];
    for (let c: i32 = 0; c <= numCols; c += 1) T[lOff + c] = T[lOff + c] / pivVal;
    for (let r: i32 = 0; r <= numRows; r += 1) {
      if (r == leaveRow) continue;
      let rOff: i32 = r * stride;
      let factor: f64 = T[rOff + enterCol];
      if (fabs(factor) > 1.0e-15) {
        for (let c: i32 = 0; c <= numCols; c += 1) {
          T[rOff + c] = T[rOff + c] - factor * T[lOff + c];
        }
      }
    }
    basic[leaveRow] = enterCol;
  }
}

// ============================================================================
// 5. Inductive Invariant Prover & Automated Strengthening
// ============================================================================

// Unprimed var i has index i; primed var i' has index numVars + i.
export struct InductiveLinearSpec {
  numVars: i32;
  initCount: i32;
  initCap: i32;
  initPtr: ptr<usize>;
  initOpPtr: ptr<i32>;

  transCount: i32;
  transCap: i32;
  transPtr: ptr<usize>;
  transOpPtr: ptr<i32>;

  invCount: i32;
  invCap: i32;
  invPtr: ptr<usize>;
  invOpPtr: ptr<i32>;

  boxLoPtr: ptr<f64>;
  boxHiPtr: ptr<f64>;

  export fn create(numVars: i32): ptr<InductiveLinearSpec> {
    let nv: i32 = numVars > 0 ? numVars : 1;
    let s: ptr<InductiveLinearSpec> = stdAlloc(sizeof(InductiveLinearSpec) as i32) as ptr<InductiveLinearSpec>;
    s.numVars = nv;
    s.initCount = 0; s.initCap = 16;
    s.initPtr = stdAlloc(s.initCap * (sizeof(usize) as i32)) as ptr<usize>;
    s.initOpPtr = stdAlloc(s.initCap * 4) as ptr<i32>;

    s.transCount = 0; s.transCap = 16;
    s.transPtr = stdAlloc(s.transCap * (sizeof(usize) as i32)) as ptr<usize>;
    s.transOpPtr = stdAlloc(s.transCap * 4) as ptr<i32>;

    s.invCount = 0; s.invCap = 16;
    s.invPtr = stdAlloc(s.invCap * (sizeof(usize) as i32)) as ptr<usize>;
    s.invOpPtr = stdAlloc(s.invCap * 4) as ptr<i32>;

    s.boxLoPtr = stdAlloc(nv * 8) as ptr<f64>;
    s.boxHiPtr = stdAlloc(nv * 8) as ptr<f64>;
    for (let i: i32 = 0; i < nv; i += 1) {
      s.boxLoPtr[i] = -1.0e5;
      s.boxHiPtr[i] = 1.0e5;
    }
    return s;
  }

  export fn addInit(self: ptr<InductiveLinearSpec>, coeffsPtr: ptr<f64>, op: RelOp, rhs: f64): void {
    let c: ptr<LinearIneq> = LinearIneq.create(self.numVars, coeffsPtr, rhs);
    if (self.initCount < self.initCap) {
      self.initPtr[self.initCount] = c as usize;
      self.initOpPtr[self.initCount] = op as i32;
      self.initCount += 1;
    }
  }

  // Transition coeffs have length 2 * numVars (0..nv-1 unprimed, nv..2*nv-1 primed)
  export fn addTransition(self: ptr<InductiveLinearSpec>, coeffsPtr: ptr<f64>, op: RelOp, rhs: f64): void {
    let c: ptr<LinearIneq> = LinearIneq.create(self.numVars * 2, coeffsPtr, rhs);
    if (self.transCount < self.transCap) {
      self.transPtr[self.transCount] = c as usize;
      self.transOpPtr[self.transCount] = op as i32;
      self.transCount += 1;
    }
  }

  export fn addInvariant(self: ptr<InductiveLinearSpec>, coeffsPtr: ptr<f64>, op: RelOp, rhs: f64): void {
    let c: ptr<LinearIneq> = LinearIneq.create(self.numVars, coeffsPtr, rhs);
    if (self.invCount < self.invCap) {
      self.invPtr[self.invCount] = c as usize;
      self.invOpPtr[self.invCount] = op as i32;
      self.invCount += 1;
    }
  }
}

export struct InductiveProofResult {
  status: InductiveProofStatus;
  isInductive: bool;
  initiationHolds: bool;
  consecutionHolds: bool;
  ctiKind: CtiKind;
  lemmaCount: i32;
  lemmasPtr: ptr<usize>;
  lemmaOpsPtr: ptr<i32>;
  ctiStatePtr: ptr<f64>;
}

@no_gc
fn relOpToLraBound(op: RelOp): BoundKind {
  if (op == RelOp.Le) return BoundKind.Le;
  if (op == RelOp.Lt) return BoundKind.Lt;
  if (op == RelOp.Ge) return BoundKind.Ge;
  if (op == RelOp.Gt) return BoundKind.Gt;
  if (op == RelOp.Eq) return BoundKind.Eq;
  return BoundKind.Le;
}

fn checkLinearEntailment(
  nv: i32,
  assumpPtr: ptr<usize>,
  assumpOpPtr: ptr<i32>,
  assumpCount: i32,
  targetPtr: ptr<usize>,
  targetOpPtr: ptr<i32>,
  targetCount: i32,
  primeTarget: bool,
  boxLoPtr: ptr<f64>,
  boxHiPtr: ptr<f64>,
  outCtiPtr: ptr<f64>,
): i32 {
  let totalVars: i32 = nv * 2;
  let mark: usize = stdArenaMark();
  let lraVars: ptr<LraVarId> = stdAlloc(totalVars * 4) as ptr<LraVarId>;
  let tmpCoeffs: ptr<f64> = stdAlloc(totalVars * 8) as ptr<f64>;

  for (let ti: i32 = 0; ti < targetCount; ti += 1) {
    let tC: ptr<LinearIneq> = targetPtr[ti] as ptr<LinearIneq>;
    let tOp: RelOp = targetOpPtr[ti] as RelOp;

    // Negate target conjunct into 1 or 2 branches
    let negBranches: i32 = tOp == RelOp.Eq ? 2 : 1;
    for (let br: i32 = 0; br < negBranches; br += 1) {
      let negOp: RelOp = RelOp.Gt;
      if (tOp == RelOp.Le) negOp = RelOp.Gt;
      else if (tOp == RelOp.Ge) negOp = RelOp.Lt;
      else if (tOp == RelOp.Lt) negOp = RelOp.Ge;
      else if (tOp == RelOp.Gt) negOp = RelOp.Le;
      else if (tOp == RelOp.Eq) negOp = br == 0 ? RelOp.Lt : RelOp.Gt;
      else negOp = RelOp.Eq;

      let lra: ptr<LraSimplex> = LraSimplex.create(totalVars + 16);
      for (let v: i32 = 0; v < totalVars; v += 1) {
        let vid: LraVarId = lra.newVar();
        let bv: i32 = v < nv ? v : v - nv;
        lra.assertBound(vid, BoundKind.Ge, boxLoPtr[bv], (v + 1) as LraLitId);
        lra.assertBound(vid, BoundKind.Le, boxHiPtr[bv], (totalVars + v + 1) as LraLitId);
      }

      let litId: i32 = totalVars * 2 + 1;
      for (let ai: i32 = 0; ai < assumpCount; ai += 1) {
        let aC: ptr<LinearIneq> = assumpPtr[ai] as ptr<LinearIneq>;
        let aOp: RelOp = assumpOpPtr[ai] as RelOp;
        let len: i32 = 0;
        for (let v: i32 = 0; v < aC.numVars; v += 1) {
          if (fabs(aC.coeffsPtr[v]) > 1.0e-12) {
            lraVars[len] = v as LraVarId;
            tmpCoeffs[len] = aC.coeffsPtr[v];
            len += 1;
          }
        }
        if (len > 0) {
          if (aOp == RelOp.Eq) {
            lra.assertLinear(lraVars, tmpCoeffs, len, BoundKind.Le, aC.rhs, litId as LraLitId);
            litId += 1;
            lra.assertLinear(lraVars, tmpCoeffs, len, BoundKind.Ge, aC.rhs, litId as LraLitId);
            litId += 1;
          } else {
            lra.assertLinear(lraVars, tmpCoeffs, len, relOpToLraBound(aOp), aC.rhs, litId as LraLitId);
            litId += 1;
          }
        }
      }

      // Assert negated target
      let tLen: i32 = 0;
      let vOff: i32 = primeTarget ? nv : 0;
      for (let v: i32 = 0; v < tC.numVars; v += 1) {
        if (fabs(tC.coeffsPtr[v]) > 1.0e-12) {
          lraVars[tLen] = (vOff + v) as LraVarId;
          tmpCoeffs[tLen] = tC.coeffsPtr[v];
          tLen += 1;
        }
      }
      if (tLen > 0) {
        lra.assertLinear(lraVars, tmpCoeffs, tLen, relOpToLraBound(negOp), tC.rhs, litId as LraLitId);
      }

      if (lra.checkSat(400) == LraStatus.Sat) {
        for (let v: i32 = 0; v < totalVars; v += 1) {
          outCtiPtr[v] = lra.getValue(v as LraVarId);
        }
        stdArenaReset(mark);
        return ti;
      }
    }
  }

  stdArenaReset(mark);
  return -1;
}

export struct InductiveProver {
  interp: ptr<CraigInterpolator>;

  export fn create(): ptr<InductiveProver> {
    let p: ptr<InductiveProver> = stdAlloc(sizeof(InductiveProver) as i32) as ptr<InductiveProver>;
    p.interp = CraigInterpolator.create();
    return p;
  }

  export fn proveInvariant(self: ptr<InductiveProver>, spec: ptr<InductiveLinearSpec>, maxAttempts: i32): ptr<InductiveProofResult> {
    let nv: i32 = spec.numVars;
    let res: ptr<InductiveProofResult> = stdAlloc(sizeof(InductiveProofResult) as i32) as ptr<InductiveProofResult>;
    res.ctiStatePtr = stdAlloc(nv * 2 * 8) as ptr<f64>;
    res.lemmasPtr = stdAlloc(64 * (sizeof(usize) as i32)) as ptr<usize>;
    res.lemmaOpsPtr = stdAlloc(64 * 4) as ptr<i32>;
    res.lemmaCount = 0;

    // 1. Check Initiation: Init(x) => Inv(x)
    let initFail: i32 = checkLinearEntailment(
      nv, spec.initPtr, spec.initOpPtr, spec.initCount,
      spec.invPtr, spec.invOpPtr, spec.invCount,
      false, spec.boxLoPtr, spec.boxHiPtr, res.ctiStatePtr,
    );
    if (initFail >= 0) {
      res.status = InductiveProofStatus.Disproven;
      res.isInductive = false;
      res.initiationHolds = false;
      res.consecutionHolds = false;
      res.ctiKind = CtiKind.InitViolation;
      return res;
    }
    res.initiationHolds = true;

    // 2. Check Consecution: Inv(x) & T(x, x') => Inv(x')
    let assumpCap: i32 = spec.invCount + spec.transCount + 64;
    let assumpPtr: ptr<usize> = stdAlloc(assumpCap * (sizeof(usize) as i32)) as ptr<usize>;
    let assumpOpPtr: ptr<i32> = stdAlloc(assumpCap * 4) as ptr<i32>;
    let aCnt: i32 = 0;
    for (let i: i32 = 0; i < spec.invCount; i += 1) {
      assumpPtr[aCnt] = spec.invPtr[i];
      assumpOpPtr[aCnt] = spec.invOpPtr[i];
      aCnt += 1;
    }
    for (let i: i32 = 0; i < spec.transCount; i += 1) {
      assumpPtr[aCnt] = spec.transPtr[i];
      assumpOpPtr[aCnt] = spec.transOpPtr[i];
      aCnt += 1;
    }

    let consFail: i32 = checkLinearEntailment(
      nv, assumpPtr, assumpOpPtr, aCnt,
      spec.invPtr, spec.invOpPtr, spec.invCount,
      true, spec.boxLoPtr, spec.boxHiPtr, res.ctiStatePtr,
    );
    if (consFail < 0) {
      res.status = InductiveProofStatus.Proven;
      res.isInductive = true;
      res.consecutionHolds = true;
      res.ctiKind = CtiKind.None;
      return res;
    }

    // 3. Automated Lemma Strengthening: Karr invariants, Monotonic bounds, Octagon DBM, & Craig Interpolation
    let candPtr: ptr<usize> = stdAlloc(64 * (sizeof(usize) as i32)) as ptr<usize>;
    let candOpPtr: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
    let candCount: i32 = 0;

    // Extract step deltas (x'_v - x_v == delta) and init point values (x_v == val)
    let hasDelta: ptr<u8> = stdAlloc(nv) as ptr<u8>;
    let deltas: ptr<f64> = stdAlloc(nv * 8) as ptr<f64>;
    let hasInitVal: ptr<u8> = stdAlloc(nv) as ptr<u8>;
    let initVals: ptr<f64> = stdAlloc(nv * 8) as ptr<f64>;
    for (let v: i32 = 0; v < nv; v += 1) { hasDelta[v] = 0; deltas[v] = 0.0; hasInitVal[v] = 0; initVals[v] = 0.0; }

    for (let i: i32 = 0; i < spec.initCount; i += 1) {
      if ((spec.initOpPtr[i] as RelOp) == RelOp.Eq) {
        let ic: ptr<LinearIneq> = spec.initPtr[i] as ptr<LinearIneq>;
        let nzIdx: i32 = -1;
        let nzCnt: i32 = 0;
        for (let v: i32 = 0; v < nv; v += 1) {
          if (fabs(ic.coeffsPtr[v]) > 1.0e-12) { nzIdx = v; nzCnt += 1; }
        }
        if (nzCnt == 1 && nzIdx >= 0) {
          hasInitVal[nzIdx] = 1;
          initVals[nzIdx] = ic.rhs / ic.coeffsPtr[nzIdx];
        }
      }
    }

    for (let i: i32 = 0; i < spec.transCount; i += 1) {
      if ((spec.transOpPtr[i] as RelOp) == RelOp.Eq) {
        let tc: ptr<LinearIneq> = spec.transPtr[i] as ptr<LinearIneq>;
        for (let v: i32 = 0; v < nv; v += 1) {
          let cU: f64 = tc.coeffsPtr[v];
          let cP: f64 = tc.coeffsPtr[nv + v];
          if (fabs(cP - 1.0) < 1.0e-9 && fabs(cU + 1.0) < 1.0e-9) {
            let otherNz: bool = false;
            for (let k: i32 = 0; k < nv; k += 1) {
              if (k != v && (fabs(tc.coeffsPtr[k]) > 1.0e-9 || fabs(tc.coeffsPtr[nv + k]) > 1.0e-9)) {
                otherNz = true;
                break;
              }
            }
            if (!otherNz) {
              hasDelta[v] = 1;
              deltas[v] = tc.rhs;
            }
          }
        }
      }
    }

    // 3a. Karr conserved linear invariants: d_j * x_i - d_i * x_j == C
    let tmpC: ptr<f64> = stdAlloc(nv * 8) as ptr<f64>;
    for (let i: i32 = 0; i < nv; i += 1) {
      if (hasDelta[i] == 0 || hasInitVal[i] == 0) continue;
      for (let j: i32 = i + 1; j < nv; j += 1) {
        if (hasDelta[j] == 0 || hasInitVal[j] == 0) continue;
        let d1: f64 = deltas[i];
        let d2: f64 = deltas[j];
        let g: i32 = gcdI32(roundF64(d1) as i32, roundF64(d2) as i32);
        let c1: f64 = d2 / (g as f64);
        let c2: f64 = d1 / (g as f64);
        let karrConst: f64 = c1 * initVals[i] - c2 * initVals[j];
        for (let k: i32 = 0; k < nv; k += 1) tmpC[k] = 0.0;
        tmpC[i] = c1;
        tmpC[j] = -c2;
        if (candCount + 2 < 64) {
          candPtr[candCount] = LinearIneq.create(nv, tmpC, karrConst) as usize;
          candOpPtr[candCount] = RelOp.Eq as i32;
          candCount += 1;
        }
      }
    }

    // 3b. Monotonic variable bounds
    for (let v: i32 = 0; v < nv; v += 1) {
      if (hasDelta[v] == 0 || hasInitVal[v] == 0) continue;
      for (let k: i32 = 0; k < nv; k += 1) tmpC[k] = 0.0;
      tmpC[v] = 1.0;
      if (deltas[v] >= 0.0 && candCount < 64) {
        candPtr[candCount] = LinearIneq.create(nv, tmpC, initVals[v]) as usize;
        candOpPtr[candCount] = RelOp.Ge as i32;
        candCount += 1;
      }
      if (deltas[v] <= 0.0 && candCount < 64) {
        candPtr[candCount] = LinearIneq.create(nv, tmpC, initVals[v]) as usize;
        candOpPtr[candCount] = RelOp.Le as i32;
        candCount += 1;
      }
    }

    // 3c. Octagon DBM relational difference bounds
    let oct: ptr<Octagon> = Octagon.create(nv > 4 ? nv : 4);
    for (let v: i32 = 0; v < nv; v += 1) {
      if (hasInitVal[v] != 0) {
        let iv: i32 = roundF64(initVals[v]) as i32;
        oct.addUpper(v, iv);
        oct.addLower(v, iv);
      }
    }
    oct.close();
    for (let i: i32 = 0; i < nv; i += 1) {
      for (let j: i32 = 0; j < nv; j += 1) {
        if (i == j) continue;
        let diff: i32 = oct.get(i * 2, j * 2);
        if (diff <= 1 && diff > -OCT_INF && candCount < 64) {
          for (let k: i32 = 0; k < nv; k += 1) tmpC[k] = 0.0;
          tmpC[i] = 1.0; tmpC[j] = -1.0;
          candPtr[candCount] = LinearIneq.create(nv, tmpC, diff as f64) as usize;
          candOpPtr[candCount] = RelOp.Le as i32;
          candCount += 1;
        }
      }
    }

    // 3d. Craig Interpolation lemma synthesis: (Init & Trans) vs CTI next state
    if (candCount < 64) {
      let linA: ptr<usize> = stdAlloc(64 * (sizeof(usize) as i32)) as ptr<usize>;
      let linACnt: i32 = 0;
      let tmp2: ptr<f64> = stdAlloc(nv * 2 * 8) as ptr<f64>;
      for (let i: i32 = 0; i < spec.initCount && linACnt < 60; i += 1) {
        let ic: ptr<LinearIneq> = spec.initPtr[i] as ptr<LinearIneq>;
        let op: RelOp = spec.initOpPtr[i] as RelOp;
        for (let k: i32 = 0; k < nv * 2; k += 1) tmp2[k] = k < nv ? ic.coeffsPtr[k] : 0.0;
        if (op == RelOp.Le || op == RelOp.Eq) {
          linA[linACnt] = LinearIneq.create(nv * 2, tmp2, ic.rhs) as usize; linACnt += 1;
        }
        if (op == RelOp.Ge || op == RelOp.Eq) {
          for (let k: i32 = 0; k < nv; k += 1) tmp2[k] = -tmp2[k];
          linA[linACnt] = LinearIneq.create(nv * 2, tmp2, -ic.rhs) as usize; linACnt += 1;
        }
      }
      for (let i: i32 = 0; i < spec.transCount && linACnt < 60; i += 1) {
        let tc: ptr<LinearIneq> = spec.transPtr[i] as ptr<LinearIneq>;
        let op: RelOp = spec.transOpPtr[i] as RelOp;
        if (op == RelOp.Le || op == RelOp.Eq) {
          linA[linACnt] = LinearIneq.create(nv * 2, tc.coeffsPtr, tc.rhs) as usize; linACnt += 1;
        }
        if (op == RelOp.Ge || op == RelOp.Eq) {
          for (let k: i32 = 0; k < nv * 2; k += 1) tmp2[k] = -tc.coeffsPtr[k];
          linA[linACnt] = LinearIneq.create(nv * 2, tmp2, -tc.rhs) as usize; linACnt += 1;
        }
      }
      let linB: ptr<usize> = stdAlloc((nv * 2 + 2) * (sizeof(usize) as i32)) as ptr<usize>;
      let linBCnt: i32 = 0;
      for (let v: i32 = 0; v < nv; v += 1) {
        for (let k: i32 = 0; k < nv * 2; k += 1) tmp2[k] = 0.0;
        tmp2[nv + v] = 1.0;
        linB[linBCnt] = LinearIneq.create(nv * 2, tmp2, res.ctiStatePtr[nv + v]) as usize; linBCnt += 1;
        tmp2[nv + v] = -1.0;
        linB[linBCnt] = LinearIneq.create(nv * 2, tmp2, -res.ctiStatePtr[nv + v]) as usize; linBCnt += 1;
      }
      if (linACnt > 0 && linBCnt > 0) {
        let cRes: ptr<CraigLraResult> = self.interp.interpolateLra(nv * 2, linA, linACnt, linB, linBCnt);
        if (cRes.status == InterpStatus.InterpolantFound) {
          for (let k: i32 = 0; k < nv; k += 1) tmpC[k] = cRes.coeffsPtr[nv + k];
          candPtr[candCount] = LinearIneq.create(nv, tmpC, cRes.rhs) as usize;
          candOpPtr[candCount] = RelOp.Le as i32;
          candCount += 1;
        }
      }
    }

    // 4. Iteratively validate candidates against Initiation & check Consecution
    let curInvPtr: ptr<usize> = stdAlloc((spec.invCount + 64) * (sizeof(usize) as i32)) as ptr<usize>;
    let curInvOpPtr: ptr<i32> = stdAlloc((spec.invCount + 64) * 4) as ptr<i32>;
    let curInvCount: i32 = spec.invCount;
    for (let i: i32 = 0; i < spec.invCount; i += 1) {
      curInvPtr[i] = spec.invPtr[i];
      curInvOpPtr[i] = spec.invOpPtr[i];
    }

    let dummyCti: ptr<f64> = stdAlloc(nv * 2 * 8) as ptr<f64>;
    let limit: i32 = maxAttempts < candCount ? maxAttempts : candCount;
    for (let att: i32 = 0; att < limit; att += 1) {
      let cPtr: ptr<usize> = (candPtr as usize + ((att * (sizeof(usize) as i32)) as usize)) as ptr<usize>;
      let cOpPtr: ptr<i32> = (candOpPtr as usize + ((att * 4) as usize)) as ptr<i32>;
      if (checkLinearEntailment(nv, spec.initPtr, spec.initOpPtr, spec.initCount, cPtr, cOpPtr, 1, false, spec.boxLoPtr, spec.boxHiPtr, dummyCti) >= 0) {
        continue;
      }
      res.lemmasPtr[res.lemmaCount] = candPtr[att];
      res.lemmaOpsPtr[res.lemmaCount] = candOpPtr[att];
      res.lemmaCount += 1;

      curInvPtr[curInvCount] = candPtr[att];
      curInvOpPtr[curInvCount] = candOpPtr[att];
      curInvCount += 1;

      // Rebuild assumptions = curInv + trans
      let sACnt: i32 = 0;
      for (let i: i32 = 0; i < curInvCount; i += 1) {
        assumpPtr[sACnt] = curInvPtr[i];
        assumpOpPtr[sACnt] = curInvOpPtr[i];
        sACnt += 1;
      }
      for (let i: i32 = 0; i < spec.transCount; i += 1) {
        assumpPtr[sACnt] = spec.transPtr[i];
        assumpOpPtr[sACnt] = spec.transOpPtr[i];
        sACnt += 1;
      }
      if (checkLinearEntailment(nv, assumpPtr, assumpOpPtr, sACnt, curInvPtr, curInvOpPtr, curInvCount, true, spec.boxLoPtr, spec.boxHiPtr, dummyCti) < 0) {
        res.status = InductiveProofStatus.Strengthened;
        res.isInductive = true;
        res.consecutionHolds = true;
        res.ctiKind = CtiKind.None;
        return res;
      }
    }

    res.status = InductiveProofStatus.Unknown;
    res.isInductive = false;
    res.consecutionHolds = false;
    res.ctiKind = CtiKind.Cti;
    return res;
  }
}

// ============================================================================
// 6. Relational Verifier (2-Safety Self-Composition)
// ============================================================================

export struct RelationalResult {
  status: RelationalStatus;
  property: RelationalProperty;
  certifiedLipschitz: f64;
  maxDeviation: f64;
  x1Val: f64;
  x2Val: f64;
  y1Val: f64;
  y2Val: f64;
}

// Verifies 2-safety relational properties on linear/affine transfer relations:
//   x_out = gain * x_in + bias (or arbitrary linear constraints over [in_1, out_1, in_2, out_2]).
export struct RelationalVerifier {
  interp: ptr<CraigInterpolator>;

  export fn create(): ptr<RelationalVerifier> {
    let rv: ptr<RelationalVerifier> = stdAlloc(sizeof(RelationalVerifier) as i32) as ptr<RelationalVerifier>;
    rv.interp = CraigInterpolator.create();
    return rv;
  }

  fn checkLinearSetUnsat(self: ptr<RelationalVerifier>, numVars: i32, cons: ptr<usize>, count: i32, outModel: ptr<f64>): bool {
    if (count >= 2) {
      let cRes: ptr<CraigLraResult> = self.interp.interpolateLra(numVars, cons, count - 1, (cons as usize + (((count - 1) * (sizeof(usize) as i32)) as usize)) as ptr<usize>, 1);
      if (cRes.status == InterpStatus.InterpolantFound) {
        return true;
      }
    }
    // Check directly via LraSimplex for exact feasibility / counterexample extraction
    let lra: ptr<LraSimplex> = LraSimplex.create(numVars + 16);
    for (let v: i32 = 0; v < numVars; v += 1) lra.newVar();
    let mark: usize = stdArenaMark();
    let vIds: ptr<LraVarId> = stdAlloc(numVars * 4) as ptr<LraVarId>;
    let cVals: ptr<f64> = stdAlloc(numVars * 8) as ptr<f64>;
    for (let i: i32 = 0; i < count; i += 1) {
      let cItem: ptr<LinearIneq> = cons[i] as ptr<LinearIneq>;
      let len: i32 = 0;
      for (let v: i32 = 0; v < numVars; v += 1) {
        if (fabs(cItem.coeffsPtr[v]) > 1.0e-12) {
          vIds[len] = v as LraVarId;
          cVals[len] = cItem.coeffsPtr[v];
          len += 1;
        }
      }
      if (len > 0) lra.assertLinear(vIds, cVals, len, BoundKind.Le, cItem.rhs, (i + 1) as LraLitId);
    }
    let st: LraStatus = lra.checkSat(400);
    if (st == LraStatus.Sat) {
      for (let v: i32 = 0; v < numVars; v += 1) outModel[v] = lra.getValue(v as LraVarId);
      stdArenaReset(mark);
      return false;
    }
    stdArenaReset(mark);
    return true;
  }

  // Variables: 0=x1, 1=x2, 2=y1, 3=y2. Transfer: y = gain * x + bias.
  export fn verifyLipschitzAffine(
    self: ptr<RelationalVerifier>,
    gain: f64,
    bias: f64,
    targetL: f64,
    inMin: f64,
    inMax: f64,
  ): ptr<RelationalResult> {
    let res: ptr<RelationalResult> = stdAlloc(sizeof(RelationalResult) as i32) as ptr<RelationalResult>;
    res.property = RelationalProperty.LipschitzContinuity;
    res.certifiedLipschitz = targetL;
    res.maxDeviation = 0.0;
    let mark: usize = stdArenaMark();
    let cons: ptr<usize> = stdAlloc(16 * (sizeof(usize) as i32)) as ptr<usize>;
    let c: ptr<f64> = stdAlloc(32) as ptr<f64>;
    let mdl: ptr<f64> = stdAlloc(32) as ptr<f64>;

    // y1 - gain*x1 == bias, y2 - gain*x2 == bias
    c[0] = -gain; c[1] = 0.0; c[2] = 1.0; c[3] = 0.0; cons[0] = LinearIneq.create(4, c, bias) as usize;
    c[0] = gain;  c[1] = 0.0; c[2] = -1.0; c[3] = 0.0; cons[1] = LinearIneq.create(4, c, -bias) as usize;
    c[0] = 0.0; c[1] = -gain; c[2] = 0.0; c[3] = 1.0; cons[2] = LinearIneq.create(4, c, bias) as usize;
    c[0] = 0.0; c[1] = gain;  c[2] = 0.0; c[3] = -1.0; cons[3] = LinearIneq.create(4, c, -bias) as usize;

    // Input bounds & ordering x1 - x2 >= 0.01  =>  -x1 + x2 <= -0.01
    c[0] = 1.0; c[1] = 0.0; c[2] = 0.0; c[3] = 0.0; cons[4] = LinearIneq.create(4, c, inMax) as usize;
    c[0] = -1.0; cons[5] = LinearIneq.create(4, c, -inMin) as usize;
    c[0] = 0.0; c[1] = 1.0; cons[6] = LinearIneq.create(4, c, inMax) as usize;
    c[1] = -1.0; cons[7] = LinearIneq.create(4, c, -inMin) as usize;
    c[0] = -1.0; c[1] = 1.0; cons[8] = LinearIneq.create(4, c, -0.01) as usize;

    // Pos violation: (y1 - y2) - targetL * (x1 - x2) >= 0.01  =>  targetL*x1 - targetL*x2 - y1 + y2 <= -0.01
    c[0] = targetL; c[1] = -targetL; c[2] = -1.0; c[3] = 1.0;
    cons[9] = LinearIneq.create(4, c, -0.01) as usize;

    let unsatPos: bool = self.checkLinearSetUnsat(4, cons, 10, mdl);
    if (!unsatPos) {
      res.status = RelationalStatus.Violated;
      res.x1Val = mdl[0]; res.x2Val = mdl[1]; res.y1Val = mdl[2]; res.y2Val = mdl[3];
      stdArenaReset(mark);
      return res;
    }

    // Neg violation: (y2 - y1) - targetL * (x1 - x2) >= 0.01  =>  targetL*x1 - targetL*x2 + y1 - y2 <= -0.01
    c[0] = targetL; c[1] = -targetL; c[2] = 1.0; c[3] = -1.0;
    cons[9] = LinearIneq.create(4, c, -0.01) as usize;
    let unsatNeg: bool = self.checkLinearSetUnsat(4, cons, 10, mdl);
    if (!unsatNeg) {
      res.status = RelationalStatus.Violated;
      res.x1Val = mdl[0]; res.x2Val = mdl[1]; res.y1Val = mdl[2]; res.y2Val = mdl[3];
      stdArenaReset(mark);
      return res;
    }

    res.status = RelationalStatus.Verified;
    stdArenaReset(mark);
    return res;
  }

  export fn verifyNoiseRobustnessAffine(
    self: ptr<RelationalVerifier>,
    gain: f64,
    bias: f64,
    delta: f64,
    epsilon: f64,
  ): ptr<RelationalResult> {
    let res: ptr<RelationalResult> = stdAlloc(sizeof(RelationalResult) as i32) as ptr<RelationalResult>;
    res.property = RelationalProperty.NoiseRobustness;
    res.maxDeviation = epsilon;
    let mark: usize = stdArenaMark();
    let cons: ptr<usize> = stdAlloc(10 * (sizeof(usize) as i32)) as ptr<usize>;
    let c: ptr<f64> = stdAlloc(32) as ptr<f64>;
    let mdl: ptr<f64> = stdAlloc(32) as ptr<f64>;

    c[0] = -gain; c[1] = 0.0; c[2] = 1.0; c[3] = 0.0; cons[0] = LinearIneq.create(4, c, bias) as usize;
    c[0] = gain;  c[1] = 0.0; c[2] = -1.0; c[3] = 0.0; cons[1] = LinearIneq.create(4, c, -bias) as usize;
    c[0] = 0.0; c[1] = -gain; c[2] = 0.0; c[3] = 1.0; cons[2] = LinearIneq.create(4, c, bias) as usize;
    c[0] = 0.0; c[1] = gain;  c[2] = 0.0; c[3] = -1.0; cons[3] = LinearIneq.create(4, c, -bias) as usize;

    // -delta <= x1 - x2 <= delta
    c[0] = 1.0; c[1] = -1.0; c[2] = 0.0; c[3] = 0.0; cons[4] = LinearIneq.create(4, c, delta) as usize;
    c[0] = -1.0; c[1] = 1.0; cons[5] = LinearIneq.create(4, c, delta) as usize;
    // y1 - y2 >= epsilon + 0.01  =>  -y1 + y2 <= -(epsilon + 0.01)
    c[0] = 0.0; c[1] = 0.0; c[2] = -1.0; c[3] = 1.0;
    cons[6] = LinearIneq.create(4, c, -(epsilon + 0.01)) as usize;

    let unsat: bool = self.checkLinearSetUnsat(4, cons, 7, mdl);
    if (!unsat) {
      res.status = RelationalStatus.Violated;
      res.x1Val = mdl[0]; res.x2Val = mdl[1]; res.y1Val = mdl[2]; res.y2Val = mdl[3];
    } else {
      res.status = RelationalStatus.Verified;
    }
    stdArenaReset(mark);
    return res;
  }

  // Variables: 0=pub_in1, 1=sec_in1, 2=out1, 3=pub_in2, 4=sec_in2, 5=out2.
  // Output model: out = cPub * pub_in + cSec * sec_in
  export fn verifyObservationalDeterminismLinear(
    self: ptr<RelationalVerifier>,
    cPub: f64,
    cSec: f64,
  ): ptr<RelationalResult> {
    let res: ptr<RelationalResult> = stdAlloc(sizeof(RelationalResult) as i32) as ptr<RelationalResult>;
    res.property = RelationalProperty.ObservationalDeterminism;
    let mark: usize = stdArenaMark();
    let cons: ptr<usize> = stdAlloc(10 * (sizeof(usize) as i32)) as ptr<usize>;
    let c: ptr<f64> = stdAlloc(48) as ptr<f64>;
    let mdl: ptr<f64> = stdAlloc(48) as ptr<f64>;

    // out1 - cPub*pub1 - cSec*sec1 == 0
    for (let i: i32 = 0; i < 6; i += 1) c[i] = 0.0;
    c[0] = -cPub; c[1] = -cSec; c[2] = 1.0; cons[0] = LinearIneq.create(6, c, 0.0) as usize;
    c[0] = cPub;  c[1] = cSec;  c[2] = -1.0; cons[1] = LinearIneq.create(6, c, 0.0) as usize;
    // out2 - cPub*pub2 - cSec*sec2 == 0
    for (let i: i32 = 0; i < 6; i += 1) c[i] = 0.0;
    c[3] = -cPub; c[4] = -cSec; c[5] = 1.0; cons[2] = LinearIneq.create(6, c, 0.0) as usize;
    c[3] = cPub;  c[4] = cSec;  c[5] = -1.0; cons[3] = LinearIneq.create(6, c, 0.0) as usize;
    // pub1 == pub2
    for (let i: i32 = 0; i < 6; i += 1) c[i] = 0.0;
    c[0] = 1.0; c[3] = -1.0; cons[4] = LinearIneq.create(6, c, 0.0) as usize;
    c[0] = -1.0; c[3] = 1.0; cons[5] = LinearIneq.create(6, c, 0.0) as usize;
    // out1 - out2 >= 0.01  =>  -out1 + out2 <= -0.01
    for (let i: i32 = 0; i < 6; i += 1) c[i] = 0.0;
    c[2] = -1.0; c[5] = 1.0; cons[6] = LinearIneq.create(6, c, -0.01) as usize;

    let unsat: bool = self.checkLinearSetUnsat(6, cons, 7, mdl);
    res.status = unsat ? RelationalStatus.Verified : RelationalStatus.Violated;
    res.y1Val = mdl[2]; res.y2Val = mdl[5];
    stdArenaReset(mark);
    return res;
  }
}
