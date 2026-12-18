// SPDX-License-Identifier: AGPL-3.0-or-later
// Canonical IEEE-754 outward-rounded interval arithmetic (@no_gc value type).
// Ported from packages/solve/src/outward-interval.ts using Rump's error-free
// pred/succ rounding and Dekker/Knuth TwoSum overflow protection.

import {
  MATH_HALF_PI,
  MATH_PI,
  MATH_TWO_PI,
  ceilF64,
  cosF64,
  expF64,
  fabs,
  floorF64,
  fmax,
  fmin,
  logF64,
  sinF64,
  sqrtF64,
} from "../math/elementary";

import {
  addDown as roundAddDown,
  addUp as roundAddUp,
  f64NaN as roundF64NaN,
  f64NegInf as roundF64NegInf,
  f64PosInf as roundF64PosInf,
  ivIsFinite as roundIvIsFinite,
  ivIsNaN as roundIvIsNaN,
  mulDown as roundMulDown,
  mulUp as roundMulUp,
  nextDown as roundNextDown,
  nextUp as roundNextUp,
  subDown as roundSubDown,
  subUp as roundSubUp,
} from "./rounding";

const IV_MAX_F64: f64 = 1.7976931348623157e308;
const IV_LIBM_ULPS: i32 = 4;

@no_gc
export function f64PosInf(): f64 {
  return roundF64PosInf();
}

@no_gc
export function f64NegInf(): f64 {
  return roundF64NegInf();
}

@no_gc
export function f64NaN(): f64 {
  return roundF64NaN();
}

@no_gc
export function ivIsNaN(x: f64): bool {
  return roundIvIsNaN(x);
}

@no_gc
export function ivIsFinite(x: f64): bool {
  return roundIvIsFinite(x);
}

// Least IEEE-754 float64 strictly greater than `x` (or `x` if `+Inf`/`NaN`).
@no_gc
export function nextUp(x: f64): f64 {
  return roundNextUp(x);
}

// Greatest IEEE-754 float64 strictly less than `x` (or `x` if `-Inf`/`NaN`).
@no_gc
export function nextDown(x: f64): f64 {
  return roundNextDown(x);
}

@no_gc
function bumpUp(x: f64, ulps: i32): f64 {
  let r: f64 = x;
  for (let i: i32 = 0; i < ulps; i += 1) {
    r = nextUp(r);
  }
  return r;
}

@no_gc
function bumpDown(x: f64, ulps: i32): f64 {
  let r: f64 = x;
  for (let i: i32 = 0; i < ulps; i += 1) {
    r = nextDown(r);
  }
  return r;
}

// Outward-rounded sum toward +Infinity with TwoSum overflow protection.
@no_gc
export function addUp(a: f64, b: f64): f64 {
  return roundAddUp(a, b);
}

// Outward-rounded sum toward -Infinity with TwoSum overflow protection.
@no_gc
export function addDown(a: f64, b: f64): f64 {
  return roundAddDown(a, b);
}

@no_gc
export function subUp(a: f64, b: f64): f64 {
  return roundSubUp(a, b);
}

@no_gc
export function subDown(a: f64, b: f64): f64 {
  return roundSubDown(a, b);
}

@no_gc
export function mulUp(a: f64, b: f64): f64 {
  return roundMulUp(a, b);
}

@no_gc
export function mulDown(a: f64, b: f64): f64 {
  return roundMulDown(a, b);
}

@no_gc
function ivMulBound(a: f64, b: f64, up: bool): f64 {
  if (a == 0.0 || b == 0.0) return 0.0;
  let p: f64 = a * b;
  if (!ivIsFinite(p)) return p;
  return nextUp(p) if up else nextDown(p);
}

@no_gc
function ivDivBound(a: f64, b: f64, up: bool): f64 {
  if (a == 0.0) return 0.0;
  if (!ivIsFinite(b)) return 0.0;
  let q: f64 = a / b;
  if (!ivIsFinite(q)) return q;
  return nextUp(q) if up else nextDown(q);
}

@no_gc
function ivHasMultiple(lo: f64, hi: f64, offset: f64, period: f64): bool {
  let kLo: f64 = ceilF64((lo - offset) / period);
  let kHi: f64 = floorF64((hi - offset) / period);
  return kLo <= kHi;
}

@no_gc
function ivSinLo(x: f64): f64 {
  let v: f64 = sinF64(x);
  let slack: f64 = fabs(x) * 1.0e-14 + 1.0e-15;
  return fmax(-1.0, bumpDown(v - slack, IV_LIBM_ULPS));
}

@no_gc
function ivSinHi(x: f64): f64 {
  let v: f64 = sinF64(x);
  let slack: f64 = fabs(x) * 1.0e-14 + 1.0e-15;
  return fmin(1.0, bumpUp(v + slack, IV_LIBM_ULPS));
}

@no_gc
function ivCosLo(x: f64): f64 {
  let v: f64 = cosF64(x);
  let slack: f64 = fabs(x) * 1.0e-14 + 1.0e-15;
  return fmax(-1.0, bumpDown(v - slack, IV_LIBM_ULPS));
}

@no_gc
function ivCosHi(x: f64): f64 {
  let v: f64 = cosF64(x);
  let slack: f64 = fabs(x) * 1.0e-14 + 1.0e-15;
  return fmin(1.0, bumpUp(v + slack, IV_LIBM_ULPS));
}

export struct Interval {
  lo: f64;
  hi: f64;

  export fromPoint(v: f64): Interval {
    if (v != v) {
      return Interval { lo: f64PosInf(), hi: f64NegInf() };
    }
    return Interval { lo: v, hi: v };
  }

  export fromBounds(lo: f64, hi: f64): Interval {
    if (lo != lo || hi != hi || lo > hi) {
      return Interval { lo: f64PosInf(), hi: f64NegInf() };
    }
    return Interval { lo: lo, hi: hi };
  }

  export entire(): Interval {
    return Interval { lo: f64NegInf(), hi: f64PosInf() };
  }

  export empty(): Interval {
    return Interval { lo: f64PosInf(), hi: f64NegInf() };
  }

  export isEmpty(): bool {
    return this.lo != this.lo || this.hi != this.hi || this.lo > this.hi;
  }

  export isEntire(): bool {
    return !this.isEmpty() && this.lo == f64NegInf() && this.hi == f64PosInf();
  }

  export isFinite(): bool {
    return !this.isEmpty() && ivIsFinite(this.lo) && ivIsFinite(this.hi);
  }

  export equals(other: Interval): bool {
    let e1: bool = this.isEmpty();
    let e2: bool = other.isEmpty();
    if (e1 && e2) return true;
    if (e1 != e2) return false;
    return this.lo == other.lo && this.hi == other.hi;
  }

  export isSubsetOf(other: Interval): bool {
    if (this.isEmpty()) return true;
    if (other.isEmpty()) return false;
    return this.lo >= other.lo && this.hi <= other.hi;
  }

  export contains(x: f64): bool {
    return !this.isEmpty() && x >= this.lo && x <= this.hi;
  }

  export containsZero(): bool {
    return this.contains(0.0);
  }

  export overlaps(other: Interval): bool {
    if (this.isEmpty() || other.isEmpty()) return false;
    return this.lo <= other.hi && other.lo <= this.hi;
  }

  export intersect(other: Interval): Interval {
    if (this.isEmpty() || other.isEmpty()) return Interval.empty();
    return Interval.fromBounds(fmax(this.lo, other.lo), fmin(this.hi, other.hi));
  }

  export hull(other: Interval): Interval {
    if (this.isEmpty()) return other;
    if (other.isEmpty()) return this;
    return Interval.fromBounds(fmin(this.lo, other.lo), fmax(this.hi, other.hi));
  }

  export width(): f64 {
    if (this.isEmpty()) return 0.0;
    return subUp(this.hi, this.lo);
  }

  export mid(): f64 {
    if (this.isEmpty()) return f64NaN();
    let nInf: f64 = f64NegInf();
    let pInf: f64 = f64PosInf();
    if (this.lo == nInf && this.hi == pInf) return 0.0;
    if (this.lo == nInf) return -IV_MAX_F64;
    if (this.hi == pInf) return IV_MAX_F64;
    return this.lo * 0.5 + this.hi * 0.5;
  }

  export rad(): f64 {
    if (this.isEmpty()) return 0.0;
    let m: f64 = this.mid();
    return fmax(subUp(this.hi, m), subUp(m, this.lo));
  }

  export neg(): Interval {
    if (this.isEmpty()) return Interval.empty();
    return Interval.fromBounds(-this.hi, -this.lo);
  }

  export abs(): Interval {
    if (this.isEmpty()) return Interval.empty();
    if (this.lo >= 0.0) return this;
    if (this.hi <= 0.0) return this.neg();
    return Interval.fromBounds(0.0, fmax(-this.lo, this.hi));
  }

  export add(other: Interval): Interval {
    if (this.isEmpty() || other.isEmpty()) return Interval.empty();
    return Interval.fromBounds(addDown(this.lo, other.lo), addUp(this.hi, other.hi));
  }

  export sub(other: Interval): Interval {
    if (this.isEmpty() || other.isEmpty()) return Interval.empty();
    return Interval.fromBounds(subDown(this.lo, other.hi), subUp(this.hi, other.lo));
  }

  export mul(other: Interval): Interval {
    if (this.isEmpty() || other.isEmpty()) return Interval.empty();
    let p1L: f64 = ivMulBound(this.lo, other.lo, false);
    let p2L: f64 = ivMulBound(this.lo, other.hi, false);
    let p3L: f64 = ivMulBound(this.hi, other.lo, false);
    let p4L: f64 = ivMulBound(this.hi, other.hi, false);
    let lo: f64 = fmin(fmin(p1L, p2L), fmin(p3L, p4L));

    let p1H: f64 = ivMulBound(this.lo, other.lo, true);
    let p2H: f64 = ivMulBound(this.lo, other.hi, true);
    let p3H: f64 = ivMulBound(this.hi, other.lo, true);
    let p4H: f64 = ivMulBound(this.hi, other.hi, true);
    let hi: f64 = fmax(fmax(p1H, p2H), fmax(p3H, p4H));

    return Interval.fromBounds(lo, hi);
  }

  export div(other: Interval): Interval {
    if (this.isEmpty() || other.isEmpty()) return Interval.empty();
    if (other.lo == 0.0 && other.hi == 0.0) return Interval.empty();
    if (other.lo < 0.0 && other.hi > 0.0) return Interval.entire();

    let pInf: f64 = f64PosInf();
    let nInf: f64 = f64NegInf();

    if (other.lo == 0.0) {
      if (this.lo == 0.0 && this.hi == 0.0) return Interval.fromPoint(0.0);
      if (this.lo >= 0.0) return Interval.fromBounds(ivDivBound(this.lo, other.hi, false), pInf);
      if (this.hi <= 0.0) return Interval.fromBounds(nInf, ivDivBound(this.hi, other.hi, true));
      return Interval.entire();
    }

    if (other.hi == 0.0) {
      if (this.lo == 0.0 && this.hi == 0.0) return Interval.fromPoint(0.0);
      if (this.lo >= 0.0) return Interval.fromBounds(nInf, ivDivBound(this.lo, other.lo, true));
      if (this.hi <= 0.0) return Interval.fromBounds(ivDivBound(this.hi, other.lo, false), pInf);
      return Interval.entire();
    }

    if (!ivIsFinite(this.lo) || !ivIsFinite(this.hi)) {
      if (!ivIsFinite(other.lo) || !ivIsFinite(other.hi)) {
        let sPos: bool = other.lo > 0.0;
        if (this.lo >= 0.0) return Interval.fromBounds(0.0, pInf) if sPos else Interval.fromBounds(nInf, 0.0);
        if (this.hi <= 0.0) return Interval.fromBounds(nInf, 0.0) if sPos else Interval.fromBounds(0.0, pInf);
        return Interval.entire();
      }
    }

    let q1L: f64 = ivDivBound(this.lo, other.lo, false);
    let q2L: f64 = ivDivBound(this.lo, other.hi, false);
    let q3L: f64 = ivDivBound(this.hi, other.lo, false);
    let q4L: f64 = ivDivBound(this.hi, other.hi, false);
    let lo: f64 = fmin(fmin(q1L, q2L), fmin(q3L, q4L));

    let q1H: f64 = ivDivBound(this.lo, other.lo, true);
    let q2H: f64 = ivDivBound(this.lo, other.hi, true);
    let q3H: f64 = ivDivBound(this.hi, other.lo, true);
    let q4H: f64 = ivDivBound(this.hi, other.hi, true);
    let hi: f64 = fmax(fmax(q1H, q2H), fmax(q3H, q4H));

    return Interval.fromBounds(lo, hi);
  }

  export sqr(): Interval {
    if (this.isEmpty()) return Interval.empty();
    if (this.lo >= 0.0) {
      return Interval.fromBounds(ivMulBound(this.lo, this.lo, false), ivMulBound(this.hi, this.hi, true));
    }
    if (this.hi <= 0.0) {
      return Interval.fromBounds(ivMulBound(this.hi, this.hi, false), ivMulBound(this.lo, this.lo, true));
    }
    let maxAbs: f64 = fmax(-this.lo, this.hi);
    return Interval.fromBounds(0.0, ivMulBound(maxAbs, maxAbs, true));
  }

  export powInt(n: i32): Interval {
    if (this.isEmpty()) return Interval.empty();
    if (n == 0) return Interval.fromPoint(1.0);
    if (n == 1) return this;
    if (n == 2) return this.sqr();
    if (n < 0) {
      if (n == -2147483648) return Interval.entire();
      return Interval.fromPoint(1.0).div(this.powInt(-n));
    }
    if (this.lo == 0.0 && this.hi == 0.0) return Interval.fromPoint(0.0);

    if ((n & 1) == 0 && this.lo < 0.0 && this.hi > 0.0) {
      let maxAbs: f64 = fmax(-this.lo, this.hi);
      let hiIv: Interval = Interval.fromPoint(maxAbs).powInt(n);
      return Interval.fromBounds(0.0, hiIv.hi);
    }

    let acc: Interval = Interval.fromPoint(1.0);
    let cur: Interval = this;
    let e: i32 = n;
    while (e > 0) {
      if ((e & 1) == 1) acc = acc.mul(cur);
      e = e >> 1;
      if (e > 0) cur = cur.sqr();
    }
    return acc;
  }

  export sqrt(): Interval {
    if (this.isEmpty() || this.hi < 0.0) return Interval.empty();
    let clampedLo: f64 = fmax(0.0, this.lo);
    let lo: f64 = 0.0 if clampedLo == 0.0 else fmax(0.0, bumpDown(sqrtF64(clampedLo), 2));
    let pInf: f64 = f64PosInf();
    let hi: f64 = 0.0 if this.hi == 0.0 else (pInf if this.hi == pInf else bumpUp(sqrtF64(this.hi), 2));
    return Interval.fromBounds(lo, hi);
  }

  export exp(): Interval {
    if (this.isEmpty()) return Interval.empty();
    let nInf: f64 = f64NegInf();
    let pInf: f64 = f64PosInf();
    let lo: f64 = 0.0 if this.lo == nInf else fmax(0.0, bumpDown(expF64(this.lo), IV_LIBM_ULPS));
    let hi: f64 = pInf if (this.hi == pInf || this.hi > 709.78) else bumpUp(expF64(this.hi), IV_LIBM_ULPS);
    return Interval.fromBounds(lo, hi);
  }

  export log(): Interval {
    if (this.isEmpty() || this.hi <= 0.0) return Interval.empty();
    let nInf: f64 = f64NegInf();
    let pInf: f64 = f64PosInf();
    let lo: f64 = nInf if this.lo <= 0.0 else bumpDown(logF64(this.lo), IV_LIBM_ULPS);
    let hi: f64 = pInf if this.hi == pInf else bumpUp(logF64(this.hi), IV_LIBM_ULPS);
    return Interval.fromBounds(lo, hi);
  }

  export sin(): Interval {
    if (this.isEmpty()) return Interval.empty();
    if (!this.isFinite() || subUp(this.hi, this.lo) >= MATH_TWO_PI || fabs(this.lo) > 1.0e6 || fabs(this.hi) > 1.0e6) {
      return Interval.fromBounds(-1.0, 1.0);
    }
    let lo: f64 = fmin(ivSinLo(this.lo), ivSinLo(this.hi));
    let hi: f64 = fmax(ivSinHi(this.lo), ivSinHi(this.hi));
    let tol: f64 = 1.0e-14 * (1.0 + fmax(fabs(this.lo), fabs(this.hi)));
    if (ivHasMultiple(this.lo - tol, this.hi + tol, MATH_HALF_PI, MATH_TWO_PI)) {
      hi = 1.0;
    }
    if (ivHasMultiple(this.lo - tol, this.hi + tol, -MATH_HALF_PI, MATH_TWO_PI)) {
      lo = -1.0;
    }
    return Interval.fromBounds(lo, hi);
  }

  export cos(): Interval {
    if (this.isEmpty()) return Interval.empty();
    if (!this.isFinite() || subUp(this.hi, this.lo) >= MATH_TWO_PI || fabs(this.lo) > 1.0e6 || fabs(this.hi) > 1.0e6) {
      return Interval.fromBounds(-1.0, 1.0);
    }
    let lo: f64 = fmin(ivCosLo(this.lo), ivCosLo(this.hi));
    let hi: f64 = fmax(ivCosHi(this.lo), ivCosHi(this.hi));
    let tol: f64 = 1.0e-14 * (1.0 + fmax(fabs(this.lo), fabs(this.hi)));
    if (ivHasMultiple(this.lo - tol, this.hi + tol, 0.0, MATH_TWO_PI)) {
      hi = 1.0;
    }
    if (ivHasMultiple(this.lo - tol, this.hi + tol, MATH_PI, MATH_TWO_PI)) {
      lo = -1.0;
    }
    return Interval.fromBounds(lo, hi);
  }
}
