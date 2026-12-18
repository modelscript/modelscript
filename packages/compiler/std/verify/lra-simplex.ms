// SPDX-License-Identifier: AGPL-3.0-or-later
// Exact Rational Arithmetic & Dutertre-de Moura LRA/LIA Simplex Solver.
// Ported from packages/runtime/src/formal/{rational,lra_simplex}.ts.

import { stdAlloc, stdArenaMark, stdArenaReset } from "../alloc/arena";
import { ceilF64, fabs, floorF64, fmax, fmin, roundF64 } from "../math/elementary";
import { f64NegInf, f64PosInf, ivIsFinite } from "../math/interval";

export newtype LraVarId = i32;
export newtype LraLitId = i32;

export enum LraStatus {
  Unsat = 0,
  Sat = 1,
  Unknown = 2,
}

export enum BoundKind {
  Le = 0,
  Lt = 1,
  Ge = 2,
  Gt = 3,
  Eq = 4,
}

export struct LraScratchScope {
  mark: usize;
  export exit(): void {
    stdArenaReset(this.mark);
  }
}

@no_gc
function gcdI64(a: i64, b: i64): i64 {
  let zero64: i64 = 0i64;
  let x: i64 = a;
  if (x < zero64) x = -x;
  let y: i64 = b;
  if (y < zero64) y = -y;
  while (y != zero64) {
    let t: i64 = x % y;
    x = y;
    y = t;
  }
  if (x == zero64) return 1i64;
  return x;
}

@no_gc
function rationalRaw(num: i64, den: i64): Rational {
  let p: usize = stdAlloc(16);
  store<i64>(p, num);
  store<i64>(p + (8usize), den);
  return (p as Rational);
}

@no_gc
export struct Rational {
  num: i64;
  den: i64;

  export zero(): Rational {
    return rationalRaw(0i64, 1i64);
  }

  export one(): Rational {
    return rationalRaw(1i64, 1i64);
  }

  export negOne(): Rational {
    return rationalRaw(-1i64, 1i64);
  }

  export fromI64(v: i64): Rational {
    return rationalRaw(v, 1i64);
  }

  export fromI32(v: i32): Rational {
    return rationalRaw(v as i64, 1i64);
  }

  export makeI32(num: i32, den: i32): Rational {
    return Rational.make(num as i64, den as i64);
  }

  export make(num: i64, den: i64): Rational {
    let z64: i64 = 0i64;
    let o64: i64 = 1i64;
    if (den == z64 || num == z64) {
      return rationalRaw(z64, o64);
    }
    let n: i64 = num;
    let d: i64 = den;
    if (d < z64) {
      n = -n;
      d = -d;
    }
    let g: i64 = gcdI64(n, d);
    return rationalRaw(n / g, d / g);
  }

  // Continued-fraction rational approximation of a finite f64 (maxDen = 1e9).
  export fromF64(val: f64): Rational {
    if (!ivIsFinite(val) || val == 0.0) {
      return rationalRaw(0i64, 1i64);
    }
    let neg: bool = val < 0.0;
    let x: f64 = -val if neg else val;
    let maxDen: i64 = 1000000000i64;
    let h0: i64 = 0i64;
    let h1: i64 = 1i64;
    let k0: i64 = 1i64;
    let k1: i64 = 0i64;
    let b: f64 = x;
    for (let iter: i32 = 0; iter < 32; iter += 1) {
      let aF: f64 = floorF64(b);
      if (aF > 1.0e15) break;
      let a: i64 = aF as i64;
      let h2: i64 = a * h1 + h0;
      let k2: i64 = a * k1 + k0;
      if (k2 > maxDen || k2 <= (0i64)) break;
      h0 = h1;
      h1 = h2;
      k0 = k1;
      k1 = k2;
      let rem: f64 = b - aF;
      if (rem < 1.0e-12) break;
      b = 1.0 / rem;
    }
    if (k1 == (0i64)) {
      let r: i64 = roundF64(val) as i64;
      return rationalRaw(r, 1i64);
    }
    let n: i64 = h1;
    if (neg) n = -h1;
    return Rational.make(n, k1);
  }

  export isZero(): bool {
    return this.num == (0i64);
  }

  export isPositive(): bool {
    return this.num > (0i64);
  }

  export isNegative(): bool {
    return this.num < (0i64);
  }

  export isInteger(): bool {
    return this.den == (1i64);
  }

  export neg(): Rational {
    if (this.num == (0i64)) return this;
    return rationalRaw(-this.num, this.den);
  }

  export abs(): Rational {
    if (this.num >= (0i64)) return this;
    return rationalRaw(-this.num, this.den);
  }

  export add(other: Rational): Rational {
    if (this.num == (0i64)) return other;
    if (other.num == (0i64)) return this;
    if (this.den == other.den) {
      return Rational.make(this.num + other.num, this.den);
    }
    let g: i64 = gcdI64(this.den, other.den);
    let d1: i64 = this.den / g;
    let d2: i64 = other.den / g;
    return Rational.make(this.num * d2 + other.num * d1, d1 * other.den);
  }

  export sub(other: Rational): Rational {
    return this.add(other.neg());
  }

  export mul(other: Rational): Rational {
    if (this.num == (0i64) || other.num == (0i64)) return Rational.zero();
    if (this.den == (1i64) && other.den == (1i64)) {
      return rationalRaw(this.num * other.num, 1i64);
    }
    let g1: i64 = gcdI64(this.num, other.den);
    let g2: i64 = gcdI64(other.num, this.den);
    let n: i64 = (this.num / g1) * (other.num / g2);
    let d: i64 = (this.den / g2) * (other.den / g1);
    return rationalRaw(n, d);
  }

  export div(other: Rational): Rational {
    if (other.num == (0i64) || this.num == (0i64)) return Rational.zero();
    let inv: Rational = Rational.make(other.den, other.num);
    return this.mul(inv);
  }

  export cmp(other: Rational): i32 {
    if (this.num == other.num && this.den == other.den) return 0;
    let g: i64 = gcdI64(this.den, other.den);
    let lhs: i64 = this.num * (other.den / g);
    let rhs: i64 = other.num * (this.den / g);
    if (lhs < rhs) return -1;
    if (lhs > rhs) return 1;
    return 0;
  }

  export equals(other: Rational): bool {
    return this.num == other.num && this.den == other.den;
  }

  export floor(): i64 {
    if (this.den == (1i64)) return this.num;
    let q: i64 = this.num / this.den;
    let r: i64 = this.num % this.den;
    if (r < (0i64)) return q - (1i64);
    return q;
  }

  export ceil(): i64 {
    if (this.den == (1i64)) return this.num;
    let q: i64 = this.num / this.den;
    let r: i64 = this.num % this.den;
    if (r > (0i64)) return q + (1i64);
    return q;
  }

  export frac(): Rational {
    if (this.den == (1i64)) return Rational.zero();
    let fl: i64 = this.floor();
    return rationalRaw(this.num - fl * this.den, this.den);
  }

  export toF64(): f64 {
    if (this.num == (0i64)) return 0.0;
    if (this.den == (1i64)) return this.num as f64;
    return (this.num as f64) / (this.den as f64);
  }

  export pow(exp: i32): Rational {
    if (exp == 0) return Rational.one();
    if (this.num == (0i64)) return Rational.zero();
    let e: i32 = -exp if exp < 0 else exp;
    let base: Rational = Rational.make(this.den, this.num) if exp < 0 else this;
    let acc: Rational = Rational.one();
    let cur: Rational = base;
    while (e > 0) {
      if ((e & 1) == 1) acc = acc.mul(cur);
      e = e >> 1;
      if (e > 0) cur = cur.mul(cur);
    }
    return acc;
  }
}

const LRA_EPS_REL: f64 = 1.0e-11;

@no_gc
function lraRelTol(a: f64, b: f64): f64 {
  if (!ivIsFinite(a) || !ivIsFinite(b)) return 0.0;
  let m: f64 = fmax(1.0, fmax(fabs(a), fabs(b)));
  return LRA_EPS_REL * m;
}

@no_gc
export function deltaValCmp(ar: f64, ad: f64, br: f64, bd: f64): i32 {
  if (ar == br) {
    if (fabs(ad - bd) <= 1.0e-12) return 0;
    return -1 if ad < bd else 1;
  }
  if (!ivIsFinite(ar) || !ivIsFinite(br)) {
    return -1 if ar < br else 1;
  }
  let tol: f64 = lraRelTol(ar, br);
  if (fabs(ar - br) <= tol) {
    if (fabs(ad - bd) <= 1.0e-12) return 0;
    return -1 if ad < bd else 1;
  }
  return -1 if ar < br else 1;
}

@no_gc
export struct DeltaVal {
  r: f64;
  d: f64;

  export zero(): DeltaVal {
    return DeltaVal { r: 0.0, d: 0.0 };
  }

  export negInf(): DeltaVal {
    return DeltaVal { r: f64NegInf(), d: 0.0 };
  }

  export posInf(): DeltaVal {
    return DeltaVal { r: f64PosInf(), d: 0.0 };
  }

  export make(r: f64, d: f64): DeltaVal {
    return DeltaVal { r: r, d: d };
  }

  export cmp(other: DeltaVal): i32 {
    return deltaValCmp(this.r, this.d, other.r, other.d);
  }
}

// ============================================================================
// Float64 Dutertre-de Moura LRA/LIA Simplex Solver (Pure SoA Linear Memory)
// ============================================================================

const TRAIL_LOWER: u8 = 0;
const TRAIL_UPPER: u8 = 1;
const TRAIL_CONFLICT: u8 = 2;
const TRAIL_ISINT: u8 = 3;

export struct LraSimplex {
  numVars: i32;
  numOrigVars: i32;
  varCap: i32;
  slackCount: i32;

  lowerRPtr: ptr<f64>;
  lowerDPtr: ptr<f64>;
  upperRPtr: ptr<f64>;
  upperDPtr: ptr<f64>;
  valRPtr: ptr<f64>;
  valDPtr: ptr<f64>;

  lowerJustPtr: ptr<i32>;
  upperJustPtr: ptr<i32>;
  hasLowerJustPtr: ptr<u8>;
  hasUpperJustPtr: ptr<u8>;
  isBasicPtr: ptr<u8>;
  isIntPtr: ptr<u8>;
  isSlackPtr: ptr<u8>;

  // Per-basic-variable sparse row SoA
  rowColsPtr: ptr<usize>;
  rowCoeffsPtr: ptr<usize>;
  rowLenPtr: ptr<i32>;
  rowCapPtr: ptr<i32>;

  // Push/pop undo trail SoA
  trailLevel: i32;
  levelMarkPtr: ptr<i32>;
  levelCap: i32;
  trailLen: i32;
  trailCap: i32;
  trailKindPtr: ptr<u8>;
  trailVarPtr: ptr<i32>;
  trailOldRPtr: ptr<f64>;
  trailOldDPtr: ptr<f64>;
  trailOldJustPtr: ptr<i32>;
  trailOldHasJustPtr: ptr<u8>;

  hasImmediateConflict: bool;
  conflictLitsPtr: ptr<i32>;
  conflictCount: i32;
  conflictCap: i32;

  export create(initCap: i32): ptr<LraSimplex> {
    let cap: i32 = initCap if initCap > 16 else 32;
    let s: ptr<LraSimplex> = stdAlloc(sizeof(LraSimplex) as i32) as ptr<LraSimplex>;
    s.numVars = 0;
    s.numOrigVars = 0;
    s.varCap = cap;
    s.slackCount = 0;

    s.lowerRPtr = stdAlloc(cap * 8) as ptr<f64>;
    s.lowerDPtr = stdAlloc(cap * 8) as ptr<f64>;
    s.upperRPtr = stdAlloc(cap * 8) as ptr<f64>;
    s.upperDPtr = stdAlloc(cap * 8) as ptr<f64>;
    s.valRPtr = stdAlloc(cap * 8) as ptr<f64>;
    s.valDPtr = stdAlloc(cap * 8) as ptr<f64>;

    s.lowerJustPtr = stdAlloc(cap * 4) as ptr<i32>;
    s.upperJustPtr = stdAlloc(cap * 4) as ptr<i32>;
    s.hasLowerJustPtr = stdAlloc(cap) as ptr<u8>;
    s.hasUpperJustPtr = stdAlloc(cap) as ptr<u8>;
    s.isBasicPtr = stdAlloc(cap) as ptr<u8>;
    s.isIntPtr = stdAlloc(cap) as ptr<u8>;
    s.isSlackPtr = stdAlloc(cap) as ptr<u8>;

    s.rowColsPtr = stdAlloc(cap * (sizeof(usize) as i32)) as ptr<usize>;
    s.rowCoeffsPtr = stdAlloc(cap * (sizeof(usize) as i32)) as ptr<usize>;
    s.rowLenPtr = stdAlloc(cap * 4) as ptr<i32>;
    s.rowCapPtr = stdAlloc(cap * 4) as ptr<i32>;
    for (let i: i32 = 0; i < cap; i += 1) {
      s.rowColsPtr[i] = 0;
      s.rowCoeffsPtr[i] = 0;
      s.rowLenPtr[i] = 0;
      s.rowCapPtr[i] = 0;
    }

    s.trailLevel = 0;
    s.levelCap = 32;
    s.levelMarkPtr = stdAlloc(s.levelCap * 4) as ptr<i32>;
    s.trailLen = 0;
    s.trailCap = 128;
    s.trailKindPtr = stdAlloc(s.trailCap) as ptr<u8>;
    s.trailVarPtr = stdAlloc(s.trailCap * 4) as ptr<i32>;
    s.trailOldRPtr = stdAlloc(s.trailCap * 8) as ptr<f64>;
    s.trailOldDPtr = stdAlloc(s.trailCap * 8) as ptr<f64>;
    s.trailOldJustPtr = stdAlloc(s.trailCap * 4) as ptr<i32>;
    s.trailOldHasJustPtr = stdAlloc(s.trailCap) as ptr<u8>;

    s.hasImmediateConflict = false;
    s.conflictCap = 32;
    s.conflictCount = 0;
    s.conflictLitsPtr = stdAlloc(s.conflictCap * 4) as ptr<i32>;
    return s;
  }

  export reset(): void {
    this.numVars = 0;
    this.numOrigVars = 0;
    this.slackCount = 0;
    this.trailLevel = 0;
    this.trailLen = 0;
    this.hasImmediateConflict = false;
    this.conflictCount = 0;
    for (let i: i32 = 0; i < this.varCap; i += 1) {
      this.rowLenPtr[i] = 0;
    }
  }

  export newVar(): LraVarId {
    return lraAllocVar(this, false) as LraVarId;
  }

  export markInteger(v: LraVarId): void {
    let vi: i32 = v as i32;
    if (vi < 0 || vi >= this.numVars) return;
    if (this.isIntPtr[vi] == 0) {
      lraRecordTrail(this, TRAIL_ISINT, vi, 0.0, 0.0, 0, 0);
      this.isIntPtr[vi] = 1;
    }
  }

  export pushLevel(): void {
    if (this.trailLevel >= this.levelCap) {
      let nc: i32 = this.levelCap * 2;
      let nm: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < this.trailLevel; i += 1) nm[i] = this.levelMarkPtr[i];
      this.levelMarkPtr = nm;
      this.levelCap = nc;
    }
    this.levelMarkPtr[this.trailLevel] = this.trailLen;
    this.trailLevel += 1;
  }

  export popLevel(): void {
    if (this.trailLevel <= 0) return;
    this.trailLevel -= 1;
    let targetLen: i32 = this.levelMarkPtr[this.trailLevel];
    while (this.trailLen > targetLen) {
      this.trailLen -= 1;
      let k: u8 = this.trailKindPtr[this.trailLen];
      let vi: i32 = this.trailVarPtr[this.trailLen];
      if (k == TRAIL_LOWER) {
        this.lowerRPtr[vi] = this.trailOldRPtr[this.trailLen];
        this.lowerDPtr[vi] = this.trailOldDPtr[this.trailLen];
        this.lowerJustPtr[vi] = this.trailOldJustPtr[this.trailLen];
        this.hasLowerJustPtr[vi] = this.trailOldHasJustPtr[this.trailLen];
      } else if (k == TRAIL_UPPER) {
        this.upperRPtr[vi] = this.trailOldRPtr[this.trailLen];
        this.upperDPtr[vi] = this.trailOldDPtr[this.trailLen];
        this.upperJustPtr[vi] = this.trailOldJustPtr[this.trailLen];
        this.hasUpperJustPtr[vi] = this.trailOldHasJustPtr[this.trailLen];
      } else if (k == TRAIL_CONFLICT) {
        this.hasImmediateConflict = this.trailOldHasJustPtr[this.trailLen] != 0;
        this.conflictCount = this.trailOldJustPtr[this.trailLen];
      } else if (k == TRAIL_ISINT) {
        this.isIntPtr[vi] = 0;
      }
    }
  }

  export assertBound(v: LraVarId, kind: BoundKind, rhs: f64, litId: LraLitId): void {
    let vi: i32 = v as i32;
    if (vi < 0 || vi >= this.numVars) return;
    let lid: i32 = litId as i32;
    let hasLit: bool = lid != 0;
    switch (kind) {
      Le => { lraTightenUpper(this, vi, rhs, 0.0, lid, hasLit); },
      Lt => { lraTightenUpper(this, vi, rhs, -1.0, lid, hasLit); },
      Ge => { lraTightenLower(this, vi, rhs, 0.0, lid, hasLit); },
      Gt => { lraTightenLower(this, vi, rhs, 1.0, lid, hasLit); },
      Eq => {
        lraTightenLower(this, vi, rhs, 0.0, lid, hasLit);
        lraTightenUpper(this, vi, rhs, 0.0, lid, hasLit);
      },
      _ => {}
    }
  }

  export assertVarRange(
    v: LraVarId,
    lo: f64,
    hi: f64,
    loOpen: bool,
    hiOpen: bool,
    litId: LraLitId,
  ): void {
    let vi: i32 = v as i32;
    if (vi < 0 || vi >= this.numVars) return;
    let lid: i32 = litId as i32;
    let hasLit: bool = lid != 0;
    if (ivIsFinite(lo)) {
      lraTightenLower(this, vi, lo, 1.0 if loOpen else 0.0, lid, hasLit);
    }
    if (ivIsFinite(hi)) {
      lraTightenUpper(this, vi, hi, -1.0 if hiOpen else 0.0, lid, hasLit);
    }
  }

  export assertLinear(
    varsPtr: ptr<LraVarId>,
    coeffsPtr: ptr<f64>,
    len: i32,
    kind: BoundKind,
    rhs: f64,
    litId: LraLitId,
  ): void {
    let lid: i32 = litId as i32;
    let hasLit: bool = lid != 0;

    let nz: i32 = 0;
    let singleIdx: i32 = -1;
    let singleCoeff: f64 = 0.0;
    for (let i: i32 = 0; i < len; i += 1) {
      let c: f64 = coeffsPtr[i];
      if (fabs(c) > 1.0e-12) {
        nz += 1;
        singleIdx = varsPtr[i] as i32;
        singleCoeff = c;
      }
    }

    if (nz == 0) {
      let ok: bool = false;
      switch (kind) {
        Le => { ok = 0.0 <= rhs + 1.0e-12; },
        Lt => { ok = 0.0 < rhs - 1.0e-12; },
        Ge => { ok = 0.0 >= rhs - 1.0e-12; },
        Gt => { ok = 0.0 > rhs + 1.0e-12; },
        Eq => { ok = fabs(rhs) <= 1.0e-12; },
        _ => { ok = false; }
      }
      if (!ok && !this.hasImmediateConflict) {
        lraRecordConflict(this, lid, hasLit);
      }
      return;
    }

    if (nz == 1 && singleIdx >= 0 && singleIdx < this.numVars) {
      let boundVal: f64 = rhs / singleCoeff;
      let effKind: BoundKind = kind;
      if (singleCoeff < 0.0) {
        switch (kind) {
          Le => { effKind = BoundKind.Ge; },
          Ge => { effKind = BoundKind.Le; },
          Lt => { effKind = BoundKind.Gt; },
          Gt => { effKind = BoundKind.Lt; },
          Eq => { effKind = BoundKind.Eq; },
          _ => {}
        }
      }
      this.assertBound(singleIdx as LraVarId, effKind, boundVal, litId);
      return;
    }

    let slackIdx: i32 = lraAllocVar(this, true);
    this.slackCount += 1;

    for (let i: i32 = 0; i < len; i += 1) {
      let coeff: f64 = coeffsPtr[i];
      if (fabs(coeff) <= 1.0e-12) continue;
      let vIdx: i32 = varsPtr[i] as i32;
      if (vIdx < 0 || vIdx >= this.numVars) continue;
      if (this.isBasicPtr[vIdx] != 0) {
        let bLen: i32 = this.rowLenPtr[vIdx];
        let bCols: ptr<i32> = this.rowColsPtr[vIdx] as ptr<i32>;
        let bCoeffs: ptr<f64> = this.rowCoeffsPtr[vIdx] as ptr<f64>;
        for (let k: i32 = 0; k < bLen; k += 1) {
          lraRowAddCoeff(this, slackIdx, bCols[k], coeff * bCoeffs[k]);
        }
      } else {
        lraRowAddCoeff(this, slackIdx, vIdx, coeff);
      }
    }

    let sLen: i32 = this.rowLenPtr[slackIdx];
    let sCols: ptr<i32> = this.rowColsPtr[slackIdx] as ptr<i32>;
    let sCoeffs: ptr<f64> = this.rowCoeffsPtr[slackIdx] as ptr<f64>;
    let vr: f64 = 0.0;
    let vd: f64 = 0.0;
    for (let k: i32 = 0; k < sLen; k += 1) {
      let nb: i32 = sCols[k];
      let c: f64 = sCoeffs[k];
      vr += this.valRPtr[nb] * c;
      vd += this.valDPtr[nb] * c;
    }
    this.valRPtr[slackIdx] = vr;
    this.valDPtr[slackIdx] = vd;

    this.assertBound(slackIdx as LraVarId, kind, rhs, litId);
  }

  export checkSat(maxPivots: i32): LraStatus {
    if (this.hasImmediateConflict) {
      return LraStatus.Unsat;
    }
    for (let i: i32 = 0; i < this.numVars; i += 1) {
      if (deltaValCmp(this.lowerRPtr[i], this.lowerDPtr[i], this.upperRPtr[i], this.upperDPtr[i]) > 0) {
        lraClearAndPushVarConflict(this, i);
        return LraStatus.Unsat;
      }
      if (this.isBasicPtr[i] == 0) {
        if (deltaValCmp(this.valRPtr[i], this.valDPtr[i], this.lowerRPtr[i], this.lowerDPtr[i]) < 0) {
          lraUpdateNonBasic(this, i, this.lowerRPtr[i], this.lowerDPtr[i]);
        } else if (deltaValCmp(this.valRPtr[i], this.valDPtr[i], this.upperRPtr[i], this.upperDPtr[i]) > 0) {
          lraUpdateNonBasic(this, i, this.upperRPtr[i], this.upperDPtr[i]);
        }
      }
    }

    for (let pivot: i32 = 0; pivot < maxPivots; pivot += 1) {
      let violatedBasic: i32 = -1;
      let isBelowLower: bool = false;
      for (let i: i32 = 0; i < this.numVars; i += 1) {
        if (this.isBasicPtr[i] == 0) continue;
        if (deltaValCmp(this.valRPtr[i], this.valDPtr[i], this.lowerRPtr[i], this.lowerDPtr[i]) < 0) {
          violatedBasic = i;
          isBelowLower = true;
          break;
        }
        if (deltaValCmp(this.valRPtr[i], this.valDPtr[i], this.upperRPtr[i], this.upperDPtr[i]) > 0) {
          violatedBasic = i;
          isBelowLower = false;
          break;
        }
      }

      if (violatedBasic == -1) {
        return LraStatus.Sat;
      }

      let rLen: i32 = this.rowLenPtr[violatedBasic];
      if (rLen == 0) {
        this.conflictCount = 0;
        return LraStatus.Unsat;
      }
      let rCols: ptr<i32> = this.rowColsPtr[violatedBasic] as ptr<i32>;
      let rCoeffs: ptr<f64> = this.rowCoeffsPtr[violatedBasic] as ptr<f64>;

      let chosenNb: i32 = -1;
      for (let k: i32 = 0; k < rLen; k += 1) {
        let j: i32 = rCols[k];
        let aij: f64 = rCoeffs[k];
        let ok: bool = false;
        if (isBelowLower) {
          if ((aij > 0.0 && deltaValCmp(this.valRPtr[j], this.valDPtr[j], this.upperRPtr[j], this.upperDPtr[j]) < 0) ||
              (aij < 0.0 && deltaValCmp(this.valRPtr[j], this.valDPtr[j], this.lowerRPtr[j], this.lowerDPtr[j]) > 0)) {
            ok = true;
          }
        } else {
          if ((aij < 0.0 && deltaValCmp(this.valRPtr[j], this.valDPtr[j], this.upperRPtr[j], this.upperDPtr[j]) < 0) ||
              (aij > 0.0 && deltaValCmp(this.valRPtr[j], this.valDPtr[j], this.lowerRPtr[j], this.lowerDPtr[j]) > 0)) {
            ok = true;
          }
        }
        if (ok && (chosenNb == -1 || j < chosenNb)) {
          chosenNb = j;
        }
      }

      if (chosenNb == -1) {
        this.conflictCount = 0;
        if (isBelowLower) {
          if (this.hasLowerJustPtr[violatedBasic] != 0) lraAddConflictLit(this, this.lowerJustPtr[violatedBasic]);
        } else {
          if (this.hasUpperJustPtr[violatedBasic] != 0) lraAddConflictLit(this, this.upperJustPtr[violatedBasic]);
        }
        for (let k: i32 = 0; k < rLen; k += 1) {
          let j: i32 = rCols[k];
          let aij: f64 = rCoeffs[k];
          let useUpper: bool = (aij > 0.0) if isBelowLower else (aij < 0.0);
          if (useUpper) {
            if (this.hasUpperJustPtr[j] != 0) lraAddConflictLit(this, this.upperJustPtr[j]);
          } else {
            if (this.hasLowerJustPtr[j] != 0) lraAddConflictLit(this, this.lowerJustPtr[j]);
          }
        }
        return LraStatus.Unsat;
      }

      let tr: f64 = this.lowerRPtr[violatedBasic] if isBelowLower else this.upperRPtr[violatedBasic];
      let td: f64 = this.lowerDPtr[violatedBasic] if isBelowLower else this.upperDPtr[violatedBasic];
      lraPivotAndUpdate(this, violatedBasic, chosenNb, tr, td);
    }

    return LraStatus.Unknown;
  }

  export getValue(v: LraVarId): f64 {
    let vi: i32 = v as i32;
    if (vi < 0 || vi >= this.numVars) return 0.0;
    let eps: f64 = 1.0e-6;
    for (let i: i32 = 0; i < this.numVars; i += 1) {
      let lr: f64 = this.lowerRPtr[i];
      let hr: f64 = this.upperRPtr[i];
      if (ivIsFinite(lr) && ivIsFinite(hr) && hr > lr) {
        let denom: f64 = fabs(this.lowerDPtr[i] - this.upperDPtr[i]);
        if (denom > 0.0) {
          let cand: f64 = (hr - lr) / (2.0 * denom);
          if (cand < eps) eps = cand;
        }
      }
    }
    return this.valRPtr[vi] + this.valDPtr[vi] * eps;
  }

  export getConflictCount(): i32 {
    return this.conflictCount;
  }

  export getConflictLit(idx: i32): LraLitId {
    if (idx < 0 || idx >= this.conflictCount) return 0 as LraLitId;
    return this.conflictLitsPtr[idx] as LraLitId;
  }

  export clone(): ptr<LraSimplex> {
    let c: ptr<LraSimplex> = LraSimplex.create(this.varCap);
    c.numVars = this.numVars;
    c.numOrigVars = this.numOrigVars;
    c.slackCount = this.slackCount;
    c.hasImmediateConflict = this.hasImmediateConflict;
    for (let i: i32 = 0; i < this.numVars; i += 1) {
      c.lowerRPtr[i] = this.lowerRPtr[i];
      c.lowerDPtr[i] = this.lowerDPtr[i];
      c.upperRPtr[i] = this.upperRPtr[i];
      c.upperDPtr[i] = this.upperDPtr[i];
      c.valRPtr[i] = this.valRPtr[i];
      c.valDPtr[i] = this.valDPtr[i];
      c.lowerJustPtr[i] = this.lowerJustPtr[i];
      c.upperJustPtr[i] = this.upperJustPtr[i];
      c.hasLowerJustPtr[i] = this.hasLowerJustPtr[i];
      c.hasUpperJustPtr[i] = this.hasUpperJustPtr[i];
      c.isBasicPtr[i] = this.isBasicPtr[i];
      c.isIntPtr[i] = this.isIntPtr[i];
      c.isSlackPtr[i] = this.isSlackPtr[i];
      let rl: i32 = this.rowLenPtr[i];
      if (rl > 0) {
        lraEnsureRowCap(c, i, rl);
        let srcC: ptr<i32> = this.rowColsPtr[i] as ptr<i32>;
        let srcF: ptr<f64> = this.rowCoeffsPtr[i] as ptr<f64>;
        let dstC: ptr<i32> = c.rowColsPtr[i] as ptr<i32>;
        let dstF: ptr<f64> = c.rowCoeffsPtr[i] as ptr<f64>;
        for (let k: i32 = 0; k < rl; k += 1) {
          dstC[k] = srcC[k];
          dstF[k] = srcF[k];
        }
        c.rowLenPtr[i] = rl;
      }
    }
    for (let i: i32 = 0; i < this.conflictCount; i += 1) {
      lraAddConflictLit(c, this.conflictLitsPtr[i]);
    }
    return c;
  }

  export areImpliedEqual(a: LraVarId, b: LraVarId): bool {
    let va: i32 = a as i32;
    let vb: i32 = b as i32;
    if (va == vb) return true;
    if (va < 0 || vb < 0 || va >= this.numVars || vb >= this.numVars) return false;
    let valA: f64 = this.getValue(a);
    let valB: f64 = this.getValue(b);
    if (fabs(valA - valB) > lraRelTol(valA, valB) * 100.0) return false;

    let mark: usize = stdArenaMark();
    let probeVars: ptr<LraVarId> = stdAlloc(8) as ptr<LraVarId>;
    let probeCoeffs: ptr<f64> = stdAlloc(16) as ptr<f64>;
    probeVars[0] = a;
    probeVars[1] = b;
    probeCoeffs[0] = 1.0;
    probeCoeffs[1] = -1.0;

    let gtProbe: ptr<LraSimplex> = this.clone();
    gtProbe.assertLinear(probeVars, probeCoeffs, 2, BoundKind.Gt, 0.0, 0 as LraLitId);
    if (gtProbe.checkSat(100) != LraStatus.Unsat) {
      stdArenaReset(mark);
      return false;
    }

    let ltProbe: ptr<LraSimplex> = this.clone();
    ltProbe.assertLinear(probeVars, probeCoeffs, 2, BoundKind.Lt, 0.0, 0 as LraLitId);
    let eqEntailed: bool = ltProbe.checkSat(100) == LraStatus.Unsat;
    stdArenaReset(mark);
    return eqEntailed;
  }

  export checkSatLia(maxNodes: i32, maxCuts: i32): LraStatus {
    let hasInt: bool = false;
    for (let i: i32 = 0; i < this.numVars; i += 1) {
      if (this.isIntPtr[i] != 0) {
        hasInt = true;
        break;
      }
    }
    if (!hasInt) return this.checkSat(500);

    let root: ptr<LraSimplex> = this.clone();
    let nodesPtr: ptr<i32> = stdAlloc(4) as ptr<i32>;
    nodesPtr[0] = 0;
    return lraSolveLiaNode(root, maxNodes, maxCuts, nodesPtr, this);
  }
}

function lraEnsureVarCap(s: ptr<LraSimplex>): void {
  if (s.numVars < s.varCap) return;
  let oldCap: i32 = s.varCap;
  let newCap: i32 = oldCap * 2;

  let nLr: ptr<f64> = stdAlloc(newCap * 8) as ptr<f64>;
  let nLd: ptr<f64> = stdAlloc(newCap * 8) as ptr<f64>;
  let nUr: ptr<f64> = stdAlloc(newCap * 8) as ptr<f64>;
  let nUd: ptr<f64> = stdAlloc(newCap * 8) as ptr<f64>;
  let nVr: ptr<f64> = stdAlloc(newCap * 8) as ptr<f64>;
  let nVd: ptr<f64> = stdAlloc(newCap * 8) as ptr<f64>;
  let nLj: ptr<i32> = stdAlloc(newCap * 4) as ptr<i32>;
  let nUj: ptr<i32> = stdAlloc(newCap * 4) as ptr<i32>;
  let nHlj: ptr<u8> = stdAlloc(newCap) as ptr<u8>;
  let nHuj: ptr<u8> = stdAlloc(newCap) as ptr<u8>;
  let nBas: ptr<u8> = stdAlloc(newCap) as ptr<u8>;
  let nInt: ptr<u8> = stdAlloc(newCap) as ptr<u8>;
  let nSlk: ptr<u8> = stdAlloc(newCap) as ptr<u8>;
  let nRc: ptr<usize> = stdAlloc(newCap * (sizeof(usize) as i32)) as ptr<usize>;
  let nRf: ptr<usize> = stdAlloc(newCap * (sizeof(usize) as i32)) as ptr<usize>;
  let nRl: ptr<i32> = stdAlloc(newCap * 4) as ptr<i32>;
  let nRcap: ptr<i32> = stdAlloc(newCap * 4) as ptr<i32>;

  for (let i: i32 = 0; i < oldCap; i += 1) {
    nLr[i] = s.lowerRPtr[i];
    nLd[i] = s.lowerDPtr[i];
    nUr[i] = s.upperRPtr[i];
    nUd[i] = s.upperDPtr[i];
    nVr[i] = s.valRPtr[i];
    nVd[i] = s.valDPtr[i];
    nLj[i] = s.lowerJustPtr[i];
    nUj[i] = s.upperJustPtr[i];
    nHlj[i] = s.hasLowerJustPtr[i];
    nHuj[i] = s.hasUpperJustPtr[i];
    nBas[i] = s.isBasicPtr[i];
    nInt[i] = s.isIntPtr[i];
    nSlk[i] = s.isSlackPtr[i];
    nRc[i] = s.rowColsPtr[i];
    nRf[i] = s.rowCoeffsPtr[i];
    nRl[i] = s.rowLenPtr[i];
    nRcap[i] = s.rowCapPtr[i];
  }
  for (let i: i32 = oldCap; i < newCap; i += 1) {
    nRc[i] = 0;
    nRf[i] = 0;
    nRl[i] = 0;
    nRcap[i] = 0;
  }

  s.lowerRPtr = nLr;
  s.lowerDPtr = nLd;
  s.upperRPtr = nUr;
  s.upperDPtr = nUd;
  s.valRPtr = nVr;
  s.valDPtr = nVd;
  s.lowerJustPtr = nLj;
  s.upperJustPtr = nUj;
  s.hasLowerJustPtr = nHlj;
  s.hasUpperJustPtr = nHuj;
  s.isBasicPtr = nBas;
  s.isIntPtr = nInt;
  s.isSlackPtr = nSlk;
  s.rowColsPtr = nRc;
  s.rowCoeffsPtr = nRf;
  s.rowLenPtr = nRl;
  s.rowCapPtr = nRcap;
  s.varCap = newCap;
}

function lraAllocVar(s: ptr<LraSimplex>, isSlack: bool): i32 {
  lraEnsureVarCap(s);
  let idx: i32 = s.numVars;
  s.numVars += 1;
  if (!isSlack) s.numOrigVars += 1;
  s.lowerRPtr[idx] = f64NegInf();
  s.lowerDPtr[idx] = 0.0;
  s.upperRPtr[idx] = f64PosInf();
  s.upperDPtr[idx] = 0.0;
  s.valRPtr[idx] = 0.0;
  s.valDPtr[idx] = 0.0;
  s.lowerJustPtr[idx] = 0;
  s.upperJustPtr[idx] = 0;
  s.hasLowerJustPtr[idx] = 0;
  s.hasUpperJustPtr[idx] = 0;
  s.isBasicPtr[idx] = 1 if isSlack else 0;
  s.isIntPtr[idx] = 0;
  s.isSlackPtr[idx] = 1 if isSlack else 0;
  s.rowLenPtr[idx] = 0;
  return idx;
}

function lraEnsureRowCap(s: ptr<LraSimplex>, rowVar: i32, needed: i32): void {
  let cap: i32 = s.rowCapPtr[rowVar];
  if (needed <= cap) return;
  let nc: i32 = 8 if cap == 0 else cap * 2;
  while (nc < needed) nc = nc * 2;
  let newCols: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  let newCoeffs: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
  let oldLen: i32 = s.rowLenPtr[rowVar];
  if (oldLen > 0) {
    let oldCols: ptr<i32> = s.rowColsPtr[rowVar] as ptr<i32>;
    let oldCoeffs: ptr<f64> = s.rowCoeffsPtr[rowVar] as ptr<f64>;
    for (let i: i32 = 0; i < oldLen; i += 1) {
      newCols[i] = oldCols[i];
      newCoeffs[i] = oldCoeffs[i];
    }
  }
  s.rowColsPtr[rowVar] = newCols as usize;
  s.rowCoeffsPtr[rowVar] = newCoeffs as usize;
  s.rowCapPtr[rowVar] = nc;
}

function lraRowAddCoeff(s: ptr<LraSimplex>, rowVar: i32, colVar: i32, delta: f64): void {
  let len: i32 = s.rowLenPtr[rowVar];
  let cols: ptr<i32> = s.rowColsPtr[rowVar] as ptr<i32>;
  let coeffs: ptr<f64> = s.rowCoeffsPtr[rowVar] as ptr<f64>;
  for (let i: i32 = 0; i < len; i += 1) {
    if (cols[i] == colVar) {
      let next: f64 = coeffs[i] + delta;
      if (fabs(next) <= 1.0e-12) {
        cols[i] = cols[len - 1];
        coeffs[i] = coeffs[len - 1];
        s.rowLenPtr[rowVar] = len - 1;
      } else {
        coeffs[i] = next;
      }
      return;
    }
  }
  if (fabs(delta) <= 1.0e-12) return;
  lraEnsureRowCap(s, rowVar, len + 1);
  let cols2: ptr<i32> = s.rowColsPtr[rowVar] as ptr<i32>;
  let coeffs2: ptr<f64> = s.rowCoeffsPtr[rowVar] as ptr<f64>;
  cols2[len] = colVar;
  coeffs2[len] = delta;
  s.rowLenPtr[rowVar] = len + 1;
}

function lraRowGetCoeff(s: ptr<LraSimplex>, rowVar: i32, colVar: i32): f64 {
  let len: i32 = s.rowLenPtr[rowVar];
  let cols: ptr<i32> = s.rowColsPtr[rowVar] as ptr<i32>;
  let coeffs: ptr<f64> = s.rowCoeffsPtr[rowVar] as ptr<f64>;
  for (let i: i32 = 0; i < len; i += 1) {
    if (cols[i] == colVar) return coeffs[i];
  }
  return 0.0;
}

function lraRowDeleteCol(s: ptr<LraSimplex>, rowVar: i32, colVar: i32): f64 {
  let len: i32 = s.rowLenPtr[rowVar];
  let cols: ptr<i32> = s.rowColsPtr[rowVar] as ptr<i32>;
  let coeffs: ptr<f64> = s.rowCoeffsPtr[rowVar] as ptr<f64>;
  for (let i: i32 = 0; i < len; i += 1) {
    if (cols[i] == colVar) {
      let v: f64 = coeffs[i];
      cols[i] = cols[len - 1];
      coeffs[i] = coeffs[len - 1];
      s.rowLenPtr[rowVar] = len - 1;
      return v;
    }
  }
  return 0.0;
}

function lraRecordTrail(s: ptr<LraSimplex>, kind: u8, varIdx: i32, oldR: f64, oldD: f64, oldJust: i32, oldHas: u8): void {
  if (s.trailLevel == 0) return;
  if (s.trailLen >= s.trailCap) {
    let nc: i32 = s.trailCap * 2;
    let nk: ptr<u8> = stdAlloc(nc) as ptr<u8>;
    let nv: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nor: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
    let nod: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
    let noj: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let noh: ptr<u8> = stdAlloc(nc) as ptr<u8>;
    for (let i: i32 = 0; i < s.trailLen; i += 1) {
      nk[i] = s.trailKindPtr[i];
      nv[i] = s.trailVarPtr[i];
      nor[i] = s.trailOldRPtr[i];
      nod[i] = s.trailOldDPtr[i];
      noj[i] = s.trailOldJustPtr[i];
      noh[i] = s.trailOldHasJustPtr[i];
    }
    s.trailKindPtr = nk;
    s.trailVarPtr = nv;
    s.trailOldRPtr = nor;
    s.trailOldDPtr = nod;
    s.trailOldJustPtr = noj;
    s.trailOldHasJustPtr = noh;
    s.trailCap = nc;
  }
  let idx: i32 = s.trailLen;
  s.trailKindPtr[idx] = kind;
  s.trailVarPtr[idx] = varIdx;
  s.trailOldRPtr[idx] = oldR;
  s.trailOldDPtr[idx] = oldD;
  s.trailOldJustPtr[idx] = oldJust;
  s.trailOldHasJustPtr[idx] = oldHas;
  s.trailLen += 1;
}

function lraAddConflictLit(s: ptr<LraSimplex>, litId: i32): void {
  for (let i: i32 = 0; i < s.conflictCount; i += 1) {
    if (s.conflictLitsPtr[i] == litId) return;
  }
  if (s.conflictCount >= s.conflictCap) {
    let nc: i32 = s.conflictCap * 2;
    let nl: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    for (let i: i32 = 0; i < s.conflictCount; i += 1) nl[i] = s.conflictLitsPtr[i];
    s.conflictLitsPtr = nl;
    s.conflictCap = nc;
  }
  s.conflictLitsPtr[s.conflictCount] = litId;
  s.conflictCount += 1;
}

function lraRecordConflict(s: ptr<LraSimplex>, litId: i32, hasLit: bool): void {
  let prevFlag: u8 = 1 if s.hasImmediateConflict else 0;
  lraRecordTrail(s, TRAIL_CONFLICT, 0, 0.0, 0.0, s.conflictCount, prevFlag);
  s.hasImmediateConflict = true;
  if (hasLit) lraAddConflictLit(s, litId);
}

function lraClearAndPushVarConflict(s: ptr<LraSimplex>, vi: i32): void {
  let prevFlag: u8 = 1 if s.hasImmediateConflict else 0;
  lraRecordTrail(s, TRAIL_CONFLICT, 0, 0.0, 0.0, s.conflictCount, prevFlag);
  s.hasImmediateConflict = true;
  s.conflictCount = 0;
  if (s.hasLowerJustPtr[vi] != 0) lraAddConflictLit(s, s.lowerJustPtr[vi]);
  if (s.hasUpperJustPtr[vi] != 0) lraAddConflictLit(s, s.upperJustPtr[vi]);
}

function lraTightenLower(s: ptr<LraSimplex>, idx: i32, br: f64, bd: f64, litId: i32, hasLit: bool): void {
  if (deltaValCmp(br, bd, s.lowerRPtr[idx], s.lowerDPtr[idx]) > 0) {
    lraRecordTrail(s, TRAIL_LOWER, idx, s.lowerRPtr[idx], s.lowerDPtr[idx], s.lowerJustPtr[idx], s.hasLowerJustPtr[idx]);
    s.lowerRPtr[idx] = br;
    s.lowerDPtr[idx] = bd;
    s.lowerJustPtr[idx] = litId;
    s.hasLowerJustPtr[idx] = 1 if hasLit else 0;
    if (deltaValCmp(s.lowerRPtr[idx], s.lowerDPtr[idx], s.upperRPtr[idx], s.upperDPtr[idx]) > 0 && !s.hasImmediateConflict) {
      lraClearAndPushVarConflict(s, idx);
    }
    if (s.isBasicPtr[idx] == 0 && deltaValCmp(s.valRPtr[idx], s.valDPtr[idx], br, bd) < 0) {
      lraUpdateNonBasic(s, idx, br, bd);
    }
  }
}

function lraTightenUpper(s: ptr<LraSimplex>, idx: i32, br: f64, bd: f64, litId: i32, hasLit: bool): void {
  if (deltaValCmp(br, bd, s.upperRPtr[idx], s.upperDPtr[idx]) < 0) {
    lraRecordTrail(s, TRAIL_UPPER, idx, s.upperRPtr[idx], s.upperDPtr[idx], s.upperJustPtr[idx], s.hasUpperJustPtr[idx]);
    s.upperRPtr[idx] = br;
    s.upperDPtr[idx] = bd;
    s.upperJustPtr[idx] = litId;
    s.hasUpperJustPtr[idx] = 1 if hasLit else 0;
    if (deltaValCmp(s.lowerRPtr[idx], s.lowerDPtr[idx], s.upperRPtr[idx], s.upperDPtr[idx]) > 0 && !s.hasImmediateConflict) {
      lraClearAndPushVarConflict(s, idx);
    }
    if (s.isBasicPtr[idx] == 0 && deltaValCmp(s.valRPtr[idx], s.valDPtr[idx], br, bd) > 0) {
      lraUpdateNonBasic(s, idx, br, bd);
    }
  }
}

function lraUpdateNonBasic(s: ptr<LraSimplex>, nbIdx: i32, newR: f64, newD: f64): void {
  let dr: f64 = newR - s.valRPtr[nbIdx];
  let dd: f64 = newD - s.valDPtr[nbIdx];
  s.valRPtr[nbIdx] = newR;
  s.valDPtr[nbIdx] = newD;
  for (let bIdx: i32 = 0; bIdx < s.numVars; bIdx += 1) {
    if (s.isBasicPtr[bIdx] == 0) continue;
    let coeff: f64 = lraRowGetCoeff(s, bIdx, nbIdx);
    if (coeff != 0.0) {
      s.valRPtr[bIdx] = s.valRPtr[bIdx] + dr * coeff;
      s.valDPtr[bIdx] = s.valDPtr[bIdx] + dd * coeff;
    }
  }
}

function lraPivotAndUpdate(s: ptr<LraSimplex>, basicIdx: i32, nbIdx: i32, newBr: f64, newBd: f64): void {
  let aij: f64 = lraRowGetCoeff(s, basicIdx, nbIdx);
  if (fabs(aij) <= 1.0e-15) return;
  let invAij: f64 = 1.0 / aij;
  let tr: f64 = (newBr - s.valRPtr[basicIdx]) * invAij;
  let td: f64 = (newBd - s.valDPtr[basicIdx]) * invAij;

  s.valRPtr[basicIdx] = newBr;
  s.valDPtr[basicIdx] = newBd;
  s.valRPtr[nbIdx] = s.valRPtr[nbIdx] + tr;
  s.valDPtr[nbIdx] = s.valDPtr[nbIdx] + td;

  for (let ob: i32 = 0; ob < s.numVars; ob += 1) {
    if (ob == basicIdx || s.isBasicPtr[ob] == 0) continue;
    let c: f64 = lraRowGetCoeff(s, ob, nbIdx);
    if (c != 0.0) {
      s.valRPtr[ob] = s.valRPtr[ob] + tr * c;
      s.valDPtr[ob] = s.valDPtr[ob] + td * c;
    }
  }

  let bLen: i32 = s.rowLenPtr[basicIdx];
  let bCols: ptr<i32> = s.rowColsPtr[basicIdx] as ptr<i32>;
  let bCoeffs: ptr<f64> = s.rowCoeffsPtr[basicIdx] as ptr<f64>;
  s.rowLenPtr[nbIdx] = 0;
  lraRowAddCoeff(s, nbIdx, basicIdx, invAij);
  for (let k: i32 = 0; k < bLen; k += 1) {
    let col: i32 = bCols[k];
    if (col == nbIdx) continue;
    lraRowAddCoeff(s, nbIdx, col, -bCoeffs[k] * invAij);
  }

  s.rowLenPtr[basicIdx] = 0;
  s.isBasicPtr[basicIdx] = 0;
  s.isBasicPtr[nbIdx] = 1;

  let newLen: i32 = s.rowLenPtr[nbIdx];
  let newCols: ptr<i32> = s.rowColsPtr[nbIdx] as ptr<i32>;
  let newCoeffs: ptr<f64> = s.rowCoeffsPtr[nbIdx] as ptr<f64>;

  for (let ob: i32 = 0; ob < s.numVars; ob += 1) {
    if (ob == nbIdx || s.isBasicPtr[ob] == 0) continue;
    let c: f64 = lraRowDeleteCol(s, ob, nbIdx);
    if (c == 0.0) continue;
    for (let k: i32 = 0; k < newLen; k += 1) {
      lraRowAddCoeff(s, ob, newCols[k], c * newCoeffs[k]);
    }
  }
}

function lraTryGomoryCut(s: ptr<LraSimplex>, basicIdx: i32): bool {
  if (s.isBasicPtr[basicIdx] == 0) return false;
  let rLen: i32 = s.rowLenPtr[basicIdx];
  if (rLen == 0) return false;
  let vbr: f64 = s.valRPtr[basicIdx];
  let vbd: f64 = s.valDPtr[basicIdx];
  if (!ivIsFinite(vbr) || fabs(vbd) > 1.0e-12) return false;
  let f0: f64 = vbr - floorF64(vbr);
  if (f0 <= 1.0e-6 || f0 >= 1.0 - 1.0e-6) return false;

  let rCols: ptr<i32> = s.rowColsPtr[basicIdx] as ptr<i32>;
  let rCoeffs: ptr<f64> = s.rowCoeffsPtr[basicIdx] as ptr<f64>;

  let mark: usize = stdArenaMark();
  let cutVars: ptr<LraVarId> = stdAlloc(rLen * 4) as ptr<LraVarId>;
  let cutCoeffs: ptr<f64> = stdAlloc(rLen * 8) as ptr<f64>;
  let cutLen: i32 = 0;
  let rhs: f64 = 1.0;
  let firstJust: i32 = 0;

  for (let k: i32 = 0; k < rLen; k += 1) {
    let j: i32 = rCols[k];
    let aij: f64 = rCoeffs[k];
    let vjr: f64 = s.valRPtr[j];
    let vjd: f64 = s.valDPtr[j];
    let ljr: f64 = s.lowerRPtr[j];
    let ljd: f64 = s.lowerDPtr[j];
    let ujr: f64 = s.upperRPtr[j];
    let ujd: f64 = s.upperDPtr[j];
    if (fabs(vjd) > 1.0e-12) {
      stdArenaReset(mark);
      return false;
    }
    let atLo: bool = ivIsFinite(ljr) && fabs(ljd) <= 1.0e-12 && fabs(vjr - ljr) <= lraRelTol(vjr, ljr) * 10.0;
    let atHi: bool = ivIsFinite(ujr) && fabs(ujd) <= 1.0e-12 && fabs(vjr - ujr) <= lraRelTol(vjr, ujr) * 10.0;
    if (!atLo && !atHi) {
      stdArenaReset(mark);
      return false;
    }
    let boundVal: f64 = ljr if atLo else ujr;
    let alpha: f64 = -aij if atLo else aij;
    let isIntNb: bool = (s.isIntPtr[j] != 0) && fabs(boundVal - roundF64(boundVal)) <= 1.0e-9;

    let cj: f64 = 0.0;
    if (isIntNb) {
      let fj: f64 = alpha - floorF64(alpha);
      if (fj > 1.0e-9 && fj < 1.0 - 1.0e-9) {
        cj = (fj / f0) if fj <= f0 else ((1.0 - fj) / (1.0 - f0));
      }
    } else {
      cj = (alpha / f0) if alpha >= 0.0 else (-alpha / (1.0 - f0));
    }
    if (fabs(cj) <= 1.0e-12) continue;

    if (atLo) {
      cutVars[cutLen] = j as LraVarId;
      cutCoeffs[cutLen] = cj;
      rhs += cj * ljr;
      if (firstJust == 0 && s.hasLowerJustPtr[j] != 0) firstJust = s.lowerJustPtr[j];
    } else {
      cutVars[cutLen] = j as LraVarId;
      cutCoeffs[cutLen] = -cj;
      rhs -= cj * ujr;
      if (firstJust == 0 && s.hasUpperJustPtr[j] != 0) firstJust = s.upperJustPtr[j];
    }
    cutLen += 1;
  }

  s.assertLinear(cutVars, cutCoeffs, cutLen, BoundKind.Ge, rhs, firstJust as LraLitId);
  stdArenaReset(mark);
  return true;
}

function lraSolveLiaNode(
  solver: ptr<LraSimplex>,
  maxNodes: i32,
  maxCuts: i32,
  nodesPtr: ptr<i32>,
  origOut: ptr<LraSimplex>,
): LraStatus {
  nodesPtr[0] = nodesPtr[0] + 1;
  let st: LraStatus = solver.checkSat(500);
  if (st != LraStatus.Sat) {
    if (st == LraStatus.Unsat) {
      origOut.conflictCount = 0;
      for (let i: i32 = 0; i < solver.conflictCount; i += 1) {
        lraAddConflictLit(origOut, solver.conflictLitsPtr[i]);
      }
    }
    return st;
  }

  let cutsLeft: i32 = maxCuts;
  while (cutsLeft > 0) {
    let applied: bool = false;
    for (let i: i32 = 0; i < solver.numVars; i += 1) {
      if (solver.isIntPtr[i] == 0 || solver.isBasicPtr[i] == 0) continue;
      let val: f64 = solver.getValue(i as LraVarId);
      if (!ivIsFinite(val)) continue;
      let frac: f64 = fabs(val - roundF64(val));
      if (frac > 1.0e-6) {
        if (lraTryGomoryCut(solver, i)) {
          applied = true;
          cutsLeft -= 1;
          break;
        }
      }
    }
    if (!applied) break;
    let st2: LraStatus = solver.checkSat(500);
    if (st2 != LraStatus.Sat) return st2;
  }

  let branchVar: i32 = -1;
  let branchVal: f64 = 0.0;
  let maxFracDist: f64 = -1.0;
  for (let i: i32 = 0; i < solver.numVars; i += 1) {
    if (solver.isIntPtr[i] == 0) continue;
    let val: f64 = solver.getValue(i as LraVarId);
    if (!ivIsFinite(val)) continue;
    let frac: f64 = fabs(val - roundF64(val));
    if (frac > 1.0e-7) {
      let dist: f64 = 0.5 - fabs(frac - 0.5);
      if (branchVar == -1 || dist > maxFracDist) {
        branchVar = i;
        branchVal = val;
        maxFracDist = dist;
      }
    }
  }

  if (branchVar == -1) {
    for (let i: i32 = 0; i < origOut.numVars; i += 1) {
      origOut.valRPtr[i] = solver.valRPtr[i];
      origOut.valDPtr[i] = solver.valDPtr[i];
    }
    return LraStatus.Sat;
  }

  if (nodesPtr[0] >= maxNodes) {
    return LraStatus.Unknown;
  }

  let fl: f64 = floorF64(branchVal);
  let cl: f64 = ceilF64(branchVal);
  let subCuts: i32 = cutsLeft if cutsLeft < 4 else 4;

  let left: ptr<LraSimplex> = solver.clone();
  left.assertBound(branchVar as LraVarId, BoundKind.Le, fl, 0 as LraLitId);
  let leftRes: LraStatus = lraSolveLiaNode(left, maxNodes, subCuts, nodesPtr, origOut);
  if (leftRes == LraStatus.Sat) return LraStatus.Sat;

  let right: ptr<LraSimplex> = solver.clone();
  right.assertBound(branchVar as LraVarId, BoundKind.Ge, cl, 0 as LraLitId);
  let rightRes: LraStatus = lraSolveLiaNode(right, maxNodes, subCuts, nodesPtr, origOut);
  if (rightRes == LraStatus.Sat) return LraStatus.Sat;

  if (leftRes == LraStatus.Unknown || rightRes == LraStatus.Unknown) {
    return LraStatus.Unknown;
  }
  return LraStatus.Unsat;
}

// ============================================================================
// Exact Rational Dutertre-de Moura Simplex Solver (Pure SoA i64/i64 Arrays)
// ============================================================================

@no_gc
function ratCmpRaw(an: i64, ad: i64, bn: i64, bd: i64): i32 {
  if (an == bn && ad == bd) return 0;
  let g: i64 = gcdI64(ad, bd);
  let lhs: i64 = an * (bd / g);
  let rhs: i64 = bn * (ad / g);
  if (lhs < rhs) return -1;
  if (lhs > rhs) return 1;
  return 0;
}

@no_gc
function exactDeltaCmpRaw(
  arn: i64, ard: i64, adn: i64, add: i64, aInf: i32,
  brn: i64, brd: i64, bdn: i64, bdd: i64, bInf: i32,
): i32 {
  if (aInf != bInf) return -1 if aInf < bInf else 1;
  if (aInf != 0) return 0;
  let rc: i32 = ratCmpRaw(arn, ard, brn, brd);
  if (rc != 0) return rc;
  return ratCmpRaw(adn, add, bdn, bdd);
}

export struct ExactLraSimplex {
  numVars: i32;
  varCap: i32;
  slackCount: i32;

  lowerRNumPtr: ptr<i64>;
  lowerRDenPtr: ptr<i64>;
  lowerDNumPtr: ptr<i64>;
  lowerDDenPtr: ptr<i64>;
  lowerInfPtr: ptr<i32>;

  upperRNumPtr: ptr<i64>;
  upperRDenPtr: ptr<i64>;
  upperDNumPtr: ptr<i64>;
  upperDDenPtr: ptr<i64>;
  upperInfPtr: ptr<i32>;

  valRNumPtr: ptr<i64>;
  valRDenPtr: ptr<i64>;
  valDNumPtr: ptr<i64>;
  valDDenPtr: ptr<i64>;

  lowerJustPtr: ptr<i32>;
  upperJustPtr: ptr<i32>;
  hasLowerJustPtr: ptr<u8>;
  hasUpperJustPtr: ptr<u8>;
  isBasicPtr: ptr<u8>;
  isIntPtr: ptr<u8>;

  // Per-row sparse rational SoA: cols (ptr<i32>), nums (ptr<i64>), dens (ptr<i64>)
  rowColsPtr: ptr<usize>;
  rowNumsPtr: ptr<usize>;
  rowDensPtr: ptr<usize>;
  rowLenPtr: ptr<i32>;
  rowCapPtr: ptr<i32>;

  hasImmediateConflict: bool;
  conflictLitsPtr: ptr<i32>;
  conflictCount: i32;
  conflictCap: i32;

  export create(initCap: i32): ptr<ExactLraSimplex> {
    let cap: i32 = initCap if initCap > 16 else 32;
    let s: ptr<ExactLraSimplex> = stdAlloc(sizeof(ExactLraSimplex) as i32) as ptr<ExactLraSimplex>;
    s.numVars = 0;
    s.varCap = cap;
    s.slackCount = 0;

    s.lowerRNumPtr = stdAlloc(cap * 8) as ptr<i64>;
    s.lowerRDenPtr = stdAlloc(cap * 8) as ptr<i64>;
    s.lowerDNumPtr = stdAlloc(cap * 8) as ptr<i64>;
    s.lowerDDenPtr = stdAlloc(cap * 8) as ptr<i64>;
    s.lowerInfPtr = stdAlloc(cap * 4) as ptr<i32>;

    s.upperRNumPtr = stdAlloc(cap * 8) as ptr<i64>;
    s.upperRDenPtr = stdAlloc(cap * 8) as ptr<i64>;
    s.upperDNumPtr = stdAlloc(cap * 8) as ptr<i64>;
    s.upperDDenPtr = stdAlloc(cap * 8) as ptr<i64>;
    s.upperInfPtr = stdAlloc(cap * 4) as ptr<i32>;

    s.valRNumPtr = stdAlloc(cap * 8) as ptr<i64>;
    s.valRDenPtr = stdAlloc(cap * 8) as ptr<i64>;
    s.valDNumPtr = stdAlloc(cap * 8) as ptr<i64>;
    s.valDDenPtr = stdAlloc(cap * 8) as ptr<i64>;

    s.lowerJustPtr = stdAlloc(cap * 4) as ptr<i32>;
    s.upperJustPtr = stdAlloc(cap * 4) as ptr<i32>;
    s.hasLowerJustPtr = stdAlloc(cap) as ptr<u8>;
    s.hasUpperJustPtr = stdAlloc(cap) as ptr<u8>;
    s.isBasicPtr = stdAlloc(cap) as ptr<u8>;
    s.isIntPtr = stdAlloc(cap) as ptr<u8>;

    s.rowColsPtr = stdAlloc(cap * (sizeof(usize) as i32)) as ptr<usize>;
    s.rowNumsPtr = stdAlloc(cap * (sizeof(usize) as i32)) as ptr<usize>;
    s.rowDensPtr = stdAlloc(cap * (sizeof(usize) as i32)) as ptr<usize>;
    s.rowLenPtr = stdAlloc(cap * 4) as ptr<i32>;
    s.rowCapPtr = stdAlloc(cap * 4) as ptr<i32>;
    for (let i: i32 = 0; i < cap; i += 1) {
      s.rowColsPtr[i] = 0;
      s.rowNumsPtr[i] = 0;
      s.rowDensPtr[i] = 0;
      s.rowLenPtr[i] = 0;
      s.rowCapPtr[i] = 0;
    }
    s.hasImmediateConflict = false;
    s.conflictCap = 32;
    s.conflictCount = 0;
    s.conflictLitsPtr = stdAlloc(s.conflictCap * 4) as ptr<i32>;
    return s;
  }

  export newVar(): LraVarId {
    return exactAllocVar(this, false) as LraVarId;
  }

  export markInteger(v: LraVarId): void {
    let vi: i32 = v as i32;
    if (vi >= 0 && vi < this.numVars) this.isIntPtr[vi] = 1;
  }

  export assertBound(v: LraVarId, kind: BoundKind, rhs: Rational, litId: LraLitId): void {
    let vi: i32 = v as i32;
    if (vi < 0 || vi >= this.numVars) return;
    let lid: i32 = litId as i32;
    let hasLit: bool = lid != 0;
    let z64: i64 = 0i64;
    let o64: i64 = 1i64;
    let n64: i64 = -1i64;
    switch (kind) {
      Le => { exactTightenUpper(this, vi, rhs.num, rhs.den, z64, o64, lid, hasLit); },
      Lt => { exactTightenUpper(this, vi, rhs.num, rhs.den, n64, o64, lid, hasLit); },
      Ge => { exactTightenLower(this, vi, rhs.num, rhs.den, z64, o64, lid, hasLit); },
      Gt => { exactTightenLower(this, vi, rhs.num, rhs.den, o64, o64, lid, hasLit); },
      Eq => {
        exactTightenLower(this, vi, rhs.num, rhs.den, z64, o64, lid, hasLit);
        exactTightenUpper(this, vi, rhs.num, rhs.den, z64, o64, lid, hasLit);
      },
      _ => {}
    }
  }

  export assertLinear(
    varsPtr: ptr<LraVarId>,
    coeffNumsPtr: ptr<i64>,
    coeffDensPtr: ptr<i64>,
    len: i32,
    kind: BoundKind,
    rhs: Rational,
    litId: LraLitId,
  ): void {
    let lid: i32 = litId as i32;
    let hasLit: bool = lid != 0;
    let z64: i64 = 0i64;
    let nz: i32 = 0;
    let singleIdx: i32 = -1;
    let singleCoeff: Rational = Rational.zero();

    for (let i: i32 = 0; i < len; i += 1) {
      let cn: i64 = coeffNumsPtr[i];
      let cd: i64 = coeffDensPtr[i];
      if (cn != z64 && cd != z64) {
        nz += 1;
        singleIdx = varsPtr[i] as i32;
        singleCoeff = Rational.make(cn, cd);
      }
    }
    if (nz == 0) {
      let cmp: i32 = Rational.zero().cmp(rhs);
      let ok: bool = false;
      switch (kind) {
        Le => { ok = cmp <= 0; },
        Lt => { ok = cmp < 0; },
        Ge => { ok = cmp >= 0; },
        Gt => { ok = cmp > 0; },
        Eq => { ok = cmp == 0; },
        _ => { ok = false; }
      }
      if (!ok && !this.hasImmediateConflict) {
        this.hasImmediateConflict = true;
        if (hasLit) exactAddConflictLit(this, lid);
      }
      return;
    }
    if (nz == 1 && singleIdx >= 0 && singleIdx < this.numVars) {
      let boundVal: Rational = rhs.div(singleCoeff);
      let effKind: BoundKind = kind;
      if (singleCoeff.isNegative()) {
        switch (kind) {
          Le => { effKind = BoundKind.Ge; },
          Ge => { effKind = BoundKind.Le; },
          Lt => { effKind = BoundKind.Gt; },
          Gt => { effKind = BoundKind.Lt; },
          Eq => { effKind = BoundKind.Eq; },
          _ => {}
        }
      }
      this.assertBound(singleIdx as LraVarId, effKind, boundVal, litId);
      return;
    }

    let slackIdx: i32 = exactAllocVar(this, true);
    this.slackCount += 1;
    for (let i: i32 = 0; i < len; i += 1) {
      let cn: i64 = coeffNumsPtr[i];
      let cd: i64 = coeffDensPtr[i];
      if (cn == z64 || cd == z64) continue;
      let coeff: Rational = Rational.make(cn, cd);
      let vIdx: i32 = varsPtr[i] as i32;
      if (vIdx < 0 || vIdx >= this.numVars) continue;
      if (this.isBasicPtr[vIdx] != 0) {
        let bLen: i32 = this.rowLenPtr[vIdx];
        let bCols: ptr<i32> = this.rowColsPtr[vIdx] as ptr<i32>;
        let bNums: ptr<i64> = this.rowNumsPtr[vIdx] as ptr<i64>;
        let bDens: ptr<i64> = this.rowDensPtr[vIdx] as ptr<i64>;
        for (let k: i32 = 0; k < bLen; k += 1) {
          let prod: Rational = coeff.mul(Rational.make(bNums[k], bDens[k]));
          exactRowAddCoeff(this, slackIdx, bCols[k], prod.num, prod.den);
        }
      } else {
        exactRowAddCoeff(this, slackIdx, vIdx, coeff.num, coeff.den);
      }
    }

    let sLen: i32 = this.rowLenPtr[slackIdx];
    let sCols: ptr<i32> = this.rowColsPtr[slackIdx] as ptr<i32>;
    let sNums: ptr<i64> = this.rowNumsPtr[slackIdx] as ptr<i64>;
    let sDens: ptr<i64> = this.rowDensPtr[slackIdx] as ptr<i64>;
    let vr: Rational = Rational.zero();
    let vd: Rational = Rational.zero();
    for (let k: i32 = 0; k < sLen; k += 1) {
      let nb: i32 = sCols[k];
      let c: Rational = Rational.make(sNums[k], sDens[k]);
      vr = vr.add(rationalRaw(this.valRNumPtr[nb], this.valRDenPtr[nb]).mul(c));
      vd = vd.add(rationalRaw(this.valDNumPtr[nb], this.valDDenPtr[nb]).mul(c));
    }
    this.valRNumPtr[slackIdx] = vr.num;
    this.valRDenPtr[slackIdx] = vr.den;
    this.valDNumPtr[slackIdx] = vd.num;
    this.valDDenPtr[slackIdx] = vd.den;
    this.assertBound(slackIdx as LraVarId, kind, rhs, litId);
  }

  export checkSat(maxPivots: i32): LraStatus {
    if (this.hasImmediateConflict) return LraStatus.Unsat;
    for (let i: i32 = 0; i < this.numVars; i += 1) {
      if (exactDeltaCmpRaw(
            this.lowerRNumPtr[i], this.lowerRDenPtr[i], this.lowerDNumPtr[i], this.lowerDDenPtr[i], this.lowerInfPtr[i],
            this.upperRNumPtr[i], this.upperRDenPtr[i], this.upperDNumPtr[i], this.upperDDenPtr[i], this.upperInfPtr[i]
          ) > 0) {
        this.conflictCount = 0;
        if (this.hasLowerJustPtr[i] != 0) exactAddConflictLit(this, this.lowerJustPtr[i]);
        if (this.hasUpperJustPtr[i] != 0) exactAddConflictLit(this, this.upperJustPtr[i]);
        return LraStatus.Unsat;
      }
      if (this.isBasicPtr[i] == 0) {
        if (exactDeltaCmpRaw(
              this.valRNumPtr[i], this.valRDenPtr[i], this.valDNumPtr[i], this.valDDenPtr[i], 0,
              this.lowerRNumPtr[i], this.lowerRDenPtr[i], this.lowerDNumPtr[i], this.lowerDDenPtr[i], this.lowerInfPtr[i]
            ) < 0) {
          exactUpdateNonBasic(this, i, this.lowerRNumPtr[i], this.lowerRDenPtr[i], this.lowerDNumPtr[i], this.lowerDDenPtr[i]);
        } else if (exactDeltaCmpRaw(
              this.valRNumPtr[i], this.valRDenPtr[i], this.valDNumPtr[i], this.valDDenPtr[i], 0,
              this.upperRNumPtr[i], this.upperRDenPtr[i], this.upperDNumPtr[i], this.upperDDenPtr[i], this.upperInfPtr[i]
            ) > 0) {
          exactUpdateNonBasic(this, i, this.upperRNumPtr[i], this.upperRDenPtr[i], this.upperDNumPtr[i], this.upperDDenPtr[i]);
        }
      }
    }

    for (let pivot: i32 = 0; pivot < maxPivots; pivot += 1) {
      let violatedBasic: i32 = -1;
      let isBelowLower: bool = false;
      for (let i: i32 = 0; i < this.numVars; i += 1) {
        if (this.isBasicPtr[i] == 0) continue;
        if (exactDeltaCmpRaw(
              this.valRNumPtr[i], this.valRDenPtr[i], this.valDNumPtr[i], this.valDDenPtr[i], 0,
              this.lowerRNumPtr[i], this.lowerRDenPtr[i], this.lowerDNumPtr[i], this.lowerDDenPtr[i], this.lowerInfPtr[i]
            ) < 0) {
          violatedBasic = i;
          isBelowLower = true;
          break;
        }
        if (exactDeltaCmpRaw(
              this.valRNumPtr[i], this.valRDenPtr[i], this.valDNumPtr[i], this.valDDenPtr[i], 0,
              this.upperRNumPtr[i], this.upperRDenPtr[i], this.upperDNumPtr[i], this.upperDDenPtr[i], this.upperInfPtr[i]
            ) > 0) {
          violatedBasic = i;
          isBelowLower = false;
          break;
        }
      }
      if (violatedBasic == -1) return LraStatus.Sat;

      let rLen: i32 = this.rowLenPtr[violatedBasic];
      if (rLen == 0) return LraStatus.Unsat;
      let rCols: ptr<i32> = this.rowColsPtr[violatedBasic] as ptr<i32>;
      let rNums: ptr<i64> = this.rowNumsPtr[violatedBasic] as ptr<i64>;

      let chosenNb: i32 = -1;
      let z64: i64 = 0i64;
      for (let k: i32 = 0; k < rLen; k += 1) {
        let j: i32 = rCols[k];
        let aijNum: i64 = rNums[k];
        let ok: bool = false;
        if (isBelowLower) {
          if ((aijNum > z64 && exactDeltaCmpRaw(this.valRNumPtr[j], this.valRDenPtr[j], this.valDNumPtr[j], this.valDDenPtr[j], 0, this.upperRNumPtr[j], this.upperRDenPtr[j], this.upperDNumPtr[j], this.upperDDenPtr[j], this.upperInfPtr[j]) < 0) ||
              (aijNum < z64 && exactDeltaCmpRaw(this.valRNumPtr[j], this.valRDenPtr[j], this.valDNumPtr[j], this.valDDenPtr[j], 0, this.lowerRNumPtr[j], this.lowerRDenPtr[j], this.lowerDNumPtr[j], this.lowerDDenPtr[j], this.lowerInfPtr[j]) > 0)) {
            ok = true;
          }
        } else {
          if ((aijNum < z64 && exactDeltaCmpRaw(this.valRNumPtr[j], this.valRDenPtr[j], this.valDNumPtr[j], this.valDDenPtr[j], 0, this.upperRNumPtr[j], this.upperRDenPtr[j], this.upperDNumPtr[j], this.upperDDenPtr[j], this.upperInfPtr[j]) < 0) ||
              (aijNum > z64 && exactDeltaCmpRaw(this.valRNumPtr[j], this.valRDenPtr[j], this.valDNumPtr[j], this.valDDenPtr[j], 0, this.lowerRNumPtr[j], this.lowerRDenPtr[j], this.lowerDNumPtr[j], this.lowerDDenPtr[j], this.lowerInfPtr[j]) > 0)) {
            ok = true;
          }
        }
        if (ok && (chosenNb == -1 || j < chosenNb)) chosenNb = j;
      }

      if (chosenNb == -1) {
        this.conflictCount = 0;
        if (isBelowLower && this.hasLowerJustPtr[violatedBasic] != 0) {
          exactAddConflictLit(this, this.lowerJustPtr[violatedBasic]);
        } else if (!isBelowLower && this.hasUpperJustPtr[violatedBasic] != 0) {
          exactAddConflictLit(this, this.upperJustPtr[violatedBasic]);
        }
        for (let k: i32 = 0; k < rLen; k += 1) {
          let j: i32 = rCols[k];
          let aijNum: i64 = rNums[k];
          let useUpper: bool = (aijNum > z64) if isBelowLower else (aijNum < z64);
          if (useUpper && this.hasUpperJustPtr[j] != 0) exactAddConflictLit(this, this.upperJustPtr[j]);
          if (!useUpper && this.hasLowerJustPtr[j] != 0) exactAddConflictLit(this, this.lowerJustPtr[j]);
        }
        return LraStatus.Unsat;
      }

      let trn: i64 = this.lowerRNumPtr[violatedBasic] if isBelowLower else this.upperRNumPtr[violatedBasic];
      let trd: i64 = this.lowerRDenPtr[violatedBasic] if isBelowLower else this.upperRDenPtr[violatedBasic];
      let tdn: i64 = this.lowerDNumPtr[violatedBasic] if isBelowLower else this.upperDNumPtr[violatedBasic];
      let tdd: i64 = this.lowerDDenPtr[violatedBasic] if isBelowLower else this.upperDDenPtr[violatedBasic];
      exactPivotAndUpdate(this, violatedBasic, chosenNb, trn, trd, tdn, tdd);
    }
    return LraStatus.Unknown;
  }

  export getValue(v: LraVarId): Rational {
    let vi: i32 = v as i32;
    if (vi < 0 || vi >= this.numVars) return Rational.zero();
    let eps: Rational = Rational.make(1i64, 1000i64);
    let two: Rational = Rational.fromI64(2i64);
    for (let i: i32 = 0; i < this.numVars; i += 1) {
      let vr: Rational = rationalRaw(this.valRNumPtr[i], this.valRDenPtr[i]);
      let vd: Rational = rationalRaw(this.valDNumPtr[i], this.valDDenPtr[i]);
      if (this.lowerInfPtr[i] == 0) {
        let lr: Rational = rationalRaw(this.lowerRNumPtr[i], this.lowerRDenPtr[i]);
        let ld: Rational = rationalRaw(this.lowerDNumPtr[i], this.lowerDDenPtr[i]);
        if (vr.cmp(lr) > 0 && vd.cmp(ld) < 0) {
          let be: Rational = vr.sub(lr).div(ld.sub(vd).mul(two));
          if (be.cmp(eps) < 0) eps = be;
        }
      }
      if (this.upperInfPtr[i] == 0) {
        let hr: Rational = rationalRaw(this.upperRNumPtr[i], this.upperRDenPtr[i]);
        let hd: Rational = rationalRaw(this.upperDNumPtr[i], this.upperDDenPtr[i]);
        if (vr.cmp(hr) < 0 && vd.cmp(hd) > 0) {
          let be: Rational = hr.sub(vr).div(vd.sub(hd).mul(two));
          if (be.cmp(eps) < 0) eps = be;
        }
      }
    }
    let resR: Rational = rationalRaw(this.valRNumPtr[vi], this.valRDenPtr[vi]);
    let resD: Rational = rationalRaw(this.valDNumPtr[vi], this.valDDenPtr[vi]);
    return resR.add(resD.mul(eps));
  }
}

function exactAllocVar(s: ptr<ExactLraSimplex>, isSlack: bool): i32 {
  if (s.numVars >= s.varCap) {
    let oldCap: i32 = s.varCap;
    let newCap: i32 = oldCap * 2;
    let nLrn: ptr<i64> = stdAlloc(newCap * 8) as ptr<i64>;
    let nLrd: ptr<i64> = stdAlloc(newCap * 8) as ptr<i64>;
    let nLdn: ptr<i64> = stdAlloc(newCap * 8) as ptr<i64>;
    let nLdd: ptr<i64> = stdAlloc(newCap * 8) as ptr<i64>;
    let nLi: ptr<i32> = stdAlloc(newCap * 4) as ptr<i32>;
    let nUrn: ptr<i64> = stdAlloc(newCap * 8) as ptr<i64>;
    let nUrd: ptr<i64> = stdAlloc(newCap * 8) as ptr<i64>;
    let nUdn: ptr<i64> = stdAlloc(newCap * 8) as ptr<i64>;
    let nUdd: ptr<i64> = stdAlloc(newCap * 8) as ptr<i64>;
    let nUi: ptr<i32> = stdAlloc(newCap * 4) as ptr<i32>;
    let nVrn: ptr<i64> = stdAlloc(newCap * 8) as ptr<i64>;
    let nVrd: ptr<i64> = stdAlloc(newCap * 8) as ptr<i64>;
    let nVdn: ptr<i64> = stdAlloc(newCap * 8) as ptr<i64>;
    let nVdd: ptr<i64> = stdAlloc(newCap * 8) as ptr<i64>;
    let nLj: ptr<i32> = stdAlloc(newCap * 4) as ptr<i32>;
    let nUj: ptr<i32> = stdAlloc(newCap * 4) as ptr<i32>;
    let nHlj: ptr<u8> = stdAlloc(newCap) as ptr<u8>;
    let nHuj: ptr<u8> = stdAlloc(newCap) as ptr<u8>;
    let nBas: ptr<u8> = stdAlloc(newCap) as ptr<u8>;
    let nInt: ptr<u8> = stdAlloc(newCap) as ptr<u8>;
    let nRc: ptr<usize> = stdAlloc(newCap * (sizeof(usize) as i32)) as ptr<usize>;
    let nRn: ptr<usize> = stdAlloc(newCap * (sizeof(usize) as i32)) as ptr<usize>;
    let nRd: ptr<usize> = stdAlloc(newCap * (sizeof(usize) as i32)) as ptr<usize>;
    let nRl: ptr<i32> = stdAlloc(newCap * 4) as ptr<i32>;
    let nRcap: ptr<i32> = stdAlloc(newCap * 4) as ptr<i32>;

    for (let i: i32 = 0; i < oldCap; i += 1) {
      nLrn[i] = s.lowerRNumPtr[i]; nLrd[i] = s.lowerRDenPtr[i];
      nLdn[i] = s.lowerDNumPtr[i]; nLdd[i] = s.lowerDDenPtr[i]; nLi[i] = s.lowerInfPtr[i];
      nUrn[i] = s.upperRNumPtr[i]; nUrd[i] = s.upperRDenPtr[i];
      nUdn[i] = s.upperDNumPtr[i]; nUdd[i] = s.upperDDenPtr[i]; nUi[i] = s.upperInfPtr[i];
      nVrn[i] = s.valRNumPtr[i]; nVrd[i] = s.valRDenPtr[i];
      nVdn[i] = s.valDNumPtr[i]; nVdd[i] = s.valDDenPtr[i];
      nLj[i] = s.lowerJustPtr[i]; nUj[i] = s.upperJustPtr[i];
      nHlj[i] = s.hasLowerJustPtr[i]; nHuj[i] = s.hasUpperJustPtr[i];
      nBas[i] = s.isBasicPtr[i]; nInt[i] = s.isIntPtr[i];
      nRc[i] = s.rowColsPtr[i]; nRn[i] = s.rowNumsPtr[i]; nRd[i] = s.rowDensPtr[i];
      nRl[i] = s.rowLenPtr[i]; nRcap[i] = s.rowCapPtr[i];
    }
    for (let i: i32 = oldCap; i < newCap; i += 1) {
      nRc[i] = 0; nRn[i] = 0; nRd[i] = 0; nRl[i] = 0; nRcap[i] = 0;
    }
    s.lowerRNumPtr = nLrn; s.lowerRDenPtr = nLrd; s.lowerDNumPtr = nLdn; s.lowerDDenPtr = nLdd; s.lowerInfPtr = nLi;
    s.upperRNumPtr = nUrn; s.upperRDenPtr = nUrd; s.upperDNumPtr = nUdn; s.upperDDenPtr = nUdd; s.upperInfPtr = nUi;
    s.valRNumPtr = nVrn; s.valRDenPtr = nVrd; s.valDNumPtr = nVdn; s.valDDenPtr = nVdd;
    s.lowerJustPtr = nLj; s.upperJustPtr = nUj; s.hasLowerJustPtr = nHlj; s.hasUpperJustPtr = nHuj;
    s.isBasicPtr = nBas; s.isIntPtr = nInt;
    s.rowColsPtr = nRc; s.rowNumsPtr = nRn; s.rowDensPtr = nRd; s.rowLenPtr = nRl; s.rowCapPtr = nRcap;
    s.varCap = newCap;
  }
  let idx: i32 = s.numVars;
  s.numVars += 1;
  let z64: i64 = 0i64;
  let o64: i64 = 1i64;
  s.lowerRNumPtr[idx] = z64; s.lowerRDenPtr[idx] = o64; s.lowerDNumPtr[idx] = z64; s.lowerDDenPtr[idx] = o64; s.lowerInfPtr[idx] = -1;
  s.upperRNumPtr[idx] = z64; s.upperRDenPtr[idx] = o64; s.upperDNumPtr[idx] = z64; s.upperDDenPtr[idx] = o64; s.upperInfPtr[idx] = 1;
  s.valRNumPtr[idx] = z64; s.valRDenPtr[idx] = o64; s.valDNumPtr[idx] = z64; s.valDDenPtr[idx] = o64;
  s.lowerJustPtr[idx] = 0; s.upperJustPtr[idx] = 0;
  s.hasLowerJustPtr[idx] = 0; s.hasUpperJustPtr[idx] = 0;
  s.isBasicPtr[idx] = 1 if isSlack else 0;
  s.isIntPtr[idx] = 0;
  s.rowLenPtr[idx] = 0;
  return idx;
}

function exactAddConflictLit(s: ptr<ExactLraSimplex>, litId: i32): void {
  for (let i: i32 = 0; i < s.conflictCount; i += 1) {
    if (s.conflictLitsPtr[i] == litId) return;
  }
  if (s.conflictCount >= s.conflictCap) {
    let nc: i32 = s.conflictCap * 2;
    let nl: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    for (let i: i32 = 0; i < s.conflictCount; i += 1) nl[i] = s.conflictLitsPtr[i];
    s.conflictLitsPtr = nl;
    s.conflictCap = nc;
  }
  s.conflictLitsPtr[s.conflictCount] = litId;
  s.conflictCount += 1;
}

function exactEnsureRowCap(s: ptr<ExactLraSimplex>, rowVar: i32, needed: i32): void {
  let cap: i32 = s.rowCapPtr[rowVar];
  if (needed <= cap) return;
  let nc: i32 = 8 if cap == 0 else cap * 2;
  while (nc < needed) nc = nc * 2;
  let newCols: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  let newNums: ptr<i64> = stdAlloc(nc * 8) as ptr<i64>;
  let newDens: ptr<i64> = stdAlloc(nc * 8) as ptr<i64>;
  let oldLen: i32 = s.rowLenPtr[rowVar];
  if (oldLen > 0) {
    let oldCols: ptr<i32> = s.rowColsPtr[rowVar] as ptr<i32>;
    let oldNums: ptr<i64> = s.rowNumsPtr[rowVar] as ptr<i64>;
    let oldDens: ptr<i64> = s.rowDensPtr[rowVar] as ptr<i64>;
    for (let i: i32 = 0; i < oldLen; i += 1) {
      newCols[i] = oldCols[i];
      newNums[i] = oldNums[i];
      newDens[i] = oldDens[i];
    }
  }
  s.rowColsPtr[rowVar] = newCols as usize;
  s.rowNumsPtr[rowVar] = newNums as usize;
  s.rowDensPtr[rowVar] = newDens as usize;
  s.rowCapPtr[rowVar] = nc;
}

function exactRowAddCoeff(s: ptr<ExactLraSimplex>, rowVar: i32, colVar: i32, dNum: i64, dDen: i64): void {
  if (dNum == (0i64)) return;
  let len: i32 = s.rowLenPtr[rowVar];
  let cols: ptr<i32> = s.rowColsPtr[rowVar] as ptr<i32>;
  let nums: ptr<i64> = s.rowNumsPtr[rowVar] as ptr<i64>;
  let dens: ptr<i64> = s.rowDensPtr[rowVar] as ptr<i64>;
  for (let i: i32 = 0; i < len; i += 1) {
    if (cols[i] == colVar) {
      let next: Rational = rationalRaw(nums[i], dens[i]).add(Rational.make(dNum, dDen));
      if (next.isZero()) {
        cols[i] = cols[len - 1];
        nums[i] = nums[len - 1];
        dens[i] = dens[len - 1];
        s.rowLenPtr[rowVar] = len - 1;
      } else {
        nums[i] = next.num;
        dens[i] = next.den;
      }
      return;
    }
  }
  exactEnsureRowCap(s, rowVar, len + 1);
  let cols2: ptr<i32> = s.rowColsPtr[rowVar] as ptr<i32>;
  let nums2: ptr<i64> = s.rowNumsPtr[rowVar] as ptr<i64>;
  let dens2: ptr<i64> = s.rowDensPtr[rowVar] as ptr<i64>;
  let r: Rational = Rational.make(dNum, dDen);
  cols2[len] = colVar;
  nums2[len] = r.num;
  dens2[len] = r.den;
  s.rowLenPtr[rowVar] = len + 1;
}

function exactRowGetCoeff(s: ptr<ExactLraSimplex>, rowVar: i32, colVar: i32): Rational {
  let len: i32 = s.rowLenPtr[rowVar];
  let cols: ptr<i32> = s.rowColsPtr[rowVar] as ptr<i32>;
  let nums: ptr<i64> = s.rowNumsPtr[rowVar] as ptr<i64>;
  let dens: ptr<i64> = s.rowDensPtr[rowVar] as ptr<i64>;
  for (let i: i32 = 0; i < len; i += 1) {
    if (cols[i] == colVar) return rationalRaw(nums[i], dens[i]);
  }
  return Rational.zero();
}

function exactRowDeleteCol(s: ptr<ExactLraSimplex>, rowVar: i32, colVar: i32): Rational {
  let len: i32 = s.rowLenPtr[rowVar];
  let cols: ptr<i32> = s.rowColsPtr[rowVar] as ptr<i32>;
  let nums: ptr<i64> = s.rowNumsPtr[rowVar] as ptr<i64>;
  let dens: ptr<i64> = s.rowDensPtr[rowVar] as ptr<i64>;
  for (let i: i32 = 0; i < len; i += 1) {
    if (cols[i] == colVar) {
      let v: Rational = rationalRaw(nums[i], dens[i]);
      cols[i] = cols[len - 1];
      nums[i] = nums[len - 1];
      dens[i] = dens[len - 1];
      s.rowLenPtr[rowVar] = len - 1;
      return v;
    }
  }
  return Rational.zero();
}

function exactTightenLower(s: ptr<ExactLraSimplex>, idx: i32, rn: i64, rd: i64, dn: i64, dd: i64, litId: i32, hasLit: bool): void {
  if (exactDeltaCmpRaw(rn, rd, dn, dd, 0, s.lowerRNumPtr[idx], s.lowerRDenPtr[idx], s.lowerDNumPtr[idx], s.lowerDDenPtr[idx], s.lowerInfPtr[idx]) > 0) {
    s.lowerRNumPtr[idx] = rn; s.lowerRDenPtr[idx] = rd;
    s.lowerDNumPtr[idx] = dn; s.lowerDDenPtr[idx] = dd;
    s.lowerInfPtr[idx] = 0;
    s.lowerJustPtr[idx] = litId;
    s.hasLowerJustPtr[idx] = 1 if hasLit else 0;
    if (exactDeltaCmpRaw(s.lowerRNumPtr[idx], s.lowerRDenPtr[idx], s.lowerDNumPtr[idx], s.lowerDDenPtr[idx], s.lowerInfPtr[idx],
          s.upperRNumPtr[idx], s.upperRDenPtr[idx], s.upperDNumPtr[idx], s.upperDDenPtr[idx], s.upperInfPtr[idx]) > 0 && !s.hasImmediateConflict) {
      s.hasImmediateConflict = true;
      s.conflictCount = 0;
      if (s.hasLowerJustPtr[idx] != 0) exactAddConflictLit(s, s.lowerJustPtr[idx]);
      if (s.hasUpperJustPtr[idx] != 0) exactAddConflictLit(s, s.upperJustPtr[idx]);
    }
    if (s.isBasicPtr[idx] == 0 && exactDeltaCmpRaw(s.valRNumPtr[idx], s.valRDenPtr[idx], s.valDNumPtr[idx], s.valDDenPtr[idx], 0, rn, rd, dn, dd, 0) < 0) {
      exactUpdateNonBasic(s, idx, rn, rd, dn, dd);
    }
  }
}

function exactTightenUpper(s: ptr<ExactLraSimplex>, idx: i32, rn: i64, rd: i64, dn: i64, dd: i64, litId: i32, hasLit: bool): void {
  if (exactDeltaCmpRaw(rn, rd, dn, dd, 0, s.upperRNumPtr[idx], s.upperRDenPtr[idx], s.upperDNumPtr[idx], s.upperDDenPtr[idx], s.upperInfPtr[idx]) < 0) {
    s.upperRNumPtr[idx] = rn; s.upperRDenPtr[idx] = rd;
    s.upperDNumPtr[idx] = dn; s.upperDDenPtr[idx] = dd;
    s.upperInfPtr[idx] = 0;
    s.upperJustPtr[idx] = litId;
    s.hasUpperJustPtr[idx] = 1 if hasLit else 0;
    if (exactDeltaCmpRaw(s.lowerRNumPtr[idx], s.lowerRDenPtr[idx], s.lowerDNumPtr[idx], s.lowerDDenPtr[idx], s.lowerInfPtr[idx],
          s.upperRNumPtr[idx], s.upperRDenPtr[idx], s.upperDNumPtr[idx], s.upperDDenPtr[idx], s.upperInfPtr[idx]) > 0 && !s.hasImmediateConflict) {
      s.hasImmediateConflict = true;
      s.conflictCount = 0;
      if (s.hasLowerJustPtr[idx] != 0) exactAddConflictLit(s, s.lowerJustPtr[idx]);
      if (s.hasUpperJustPtr[idx] != 0) exactAddConflictLit(s, s.upperJustPtr[idx]);
    }
    if (s.isBasicPtr[idx] == 0 && exactDeltaCmpRaw(s.valRNumPtr[idx], s.valRDenPtr[idx], s.valDNumPtr[idx], s.valDDenPtr[idx], 0, rn, rd, dn, dd, 0) > 0) {
      exactUpdateNonBasic(s, idx, rn, rd, dn, dd);
    }
  }
}

function exactUpdateNonBasic(s: ptr<ExactLraSimplex>, nbIdx: i32, rn: i64, rd: i64, dn: i64, dd: i64): void {
  let diffR: Rational = rationalRaw(rn, rd).sub(rationalRaw(s.valRNumPtr[nbIdx], s.valRDenPtr[nbIdx]));
  let diffD: Rational = rationalRaw(dn, dd).sub(rationalRaw(s.valDNumPtr[nbIdx], s.valDDenPtr[nbIdx]));
  s.valRNumPtr[nbIdx] = rn; s.valRDenPtr[nbIdx] = rd;
  s.valDNumPtr[nbIdx] = dn; s.valDDenPtr[nbIdx] = dd;
  for (let bIdx: i32 = 0; bIdx < s.numVars; bIdx += 1) {
    if (s.isBasicPtr[bIdx] == 0) continue;
    let coeff: Rational = exactRowGetCoeff(s, bIdx, nbIdx);
    if (!coeff.isZero()) {
      let nr: Rational = rationalRaw(s.valRNumPtr[bIdx], s.valRDenPtr[bIdx]).add(diffR.mul(coeff));
      let nd: Rational = rationalRaw(s.valDNumPtr[bIdx], s.valDDenPtr[bIdx]).add(diffD.mul(coeff));
      s.valRNumPtr[bIdx] = nr.num; s.valRDenPtr[bIdx] = nr.den;
      s.valDNumPtr[bIdx] = nd.num; s.valDDenPtr[bIdx] = nd.den;
    }
  }
}

function exactPivotAndUpdate(s: ptr<ExactLraSimplex>, basicIdx: i32, nbIdx: i32, trn: i64, trd: i64, tdn: i64, tdd: i64): void {
  let aij: Rational = exactRowGetCoeff(s, basicIdx, nbIdx);
  if (aij.isZero()) return;
  let invAij: Rational = Rational.one().div(aij);
  let thetaR: Rational = rationalRaw(trn, trd).sub(rationalRaw(s.valRNumPtr[basicIdx], s.valRDenPtr[basicIdx])).mul(invAij);
  let thetaD: Rational = rationalRaw(tdn, tdd).sub(rationalRaw(s.valDNumPtr[basicIdx], s.valDDenPtr[basicIdx])).mul(invAij);

  s.valRNumPtr[basicIdx] = trn; s.valRDenPtr[basicIdx] = trd;
  s.valDNumPtr[basicIdx] = tdn; s.valDDenPtr[basicIdx] = tdd;
  let nbr: Rational = rationalRaw(s.valRNumPtr[nbIdx], s.valRDenPtr[nbIdx]).add(thetaR);
  let nbd: Rational = rationalRaw(s.valDNumPtr[nbIdx], s.valDDenPtr[nbIdx]).add(thetaD);
  s.valRNumPtr[nbIdx] = nbr.num; s.valRDenPtr[nbIdx] = nbr.den;
  s.valDNumPtr[nbIdx] = nbd.num; s.valDDenPtr[nbIdx] = nbd.den;

  for (let ob: i32 = 0; ob < s.numVars; ob += 1) {
    if (ob == basicIdx || s.isBasicPtr[ob] == 0) continue;
    let akj: Rational = exactRowGetCoeff(s, ob, nbIdx);
    if (!akj.isZero()) {
      let nr: Rational = rationalRaw(s.valRNumPtr[ob], s.valRDenPtr[ob]).add(thetaR.mul(akj));
      let nd: Rational = rationalRaw(s.valDNumPtr[ob], s.valDDenPtr[ob]).add(thetaD.mul(akj));
      s.valRNumPtr[ob] = nr.num; s.valRDenPtr[ob] = nr.den;
      s.valDNumPtr[ob] = nd.num; s.valDDenPtr[ob] = nd.den;
    }
  }

  let bLen: i32 = s.rowLenPtr[basicIdx];
  let bCols: ptr<i32> = s.rowColsPtr[basicIdx] as ptr<i32>;
  let bNums: ptr<i64> = s.rowNumsPtr[basicIdx] as ptr<i64>;
  let bDens: ptr<i64> = s.rowDensPtr[basicIdx] as ptr<i64>;
  s.rowLenPtr[nbIdx] = 0;
  exactRowAddCoeff(s, nbIdx, basicIdx, invAij.num, invAij.den);
  for (let k: i32 = 0; k < bLen; k += 1) {
    let col: i32 = bCols[k];
    if (col == nbIdx) continue;
    let nc: Rational = rationalRaw(bNums[k], bDens[k]).neg().div(aij);
    exactRowAddCoeff(s, nbIdx, col, nc.num, nc.den);
  }

  s.rowLenPtr[basicIdx] = 0;
  s.isBasicPtr[basicIdx] = 0;
  s.isBasicPtr[nbIdx] = 1;

  let newLen: i32 = s.rowLenPtr[nbIdx];
  let newCols: ptr<i32> = s.rowColsPtr[nbIdx] as ptr<i32>;
  let newNums: ptr<i64> = s.rowNumsPtr[nbIdx] as ptr<i64>;
  let newDens: ptr<i64> = s.rowDensPtr[nbIdx] as ptr<i64>;

  for (let ob: i32 = 0; ob < s.numVars; ob += 1) {
    if (ob == nbIdx || s.isBasicPtr[ob] == 0) continue;
    let akj: Rational = exactRowDeleteCol(s, ob, nbIdx);
    if (akj.isZero()) continue;
    for (let k: i32 = 0; k < newLen; k += 1) {
      let prod: Rational = akj.mul(rationalRaw(newNums[k], newDens[k]));
      exactRowAddCoeff(s, ob, newCols[k], prod.num, prod.den);
    }
  }
}
