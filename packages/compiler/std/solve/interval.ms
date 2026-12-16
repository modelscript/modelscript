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

const IV_ETA: f64 = 4.9406564584124654e-324;       // 2^-1074 (smallest subnormal f64)
const IV_PHI: f64 = 1.1102230246251568e-16;        // 2^-53 * (1 + 2^-52)
const IV_TWO_MIN_NORM: f64 = 4.450147717014403e-308; // 2 * 2^-1022
const IV_MAX_F64: f64 = 1.7976931348623157e308;
const IV_SCALE_UP: f64 = 9007199254740992.0;       // 2^53
const IV_SCALE_DN: f64 = 1.1102230246251565e-16;   // 2^-53
const IV_LIBM_ULPS: i32 = 4;

@no_gc
export fn f64PosInf(): f64 {
  let z: f64 = 0.0;
  return 1.0 / z;
}

@no_gc
export fn f64NegInf(): f64 {
  let z: f64 = 0.0;
  return -1.0 / z;
}

@no_gc
export fn f64NaN(): f64 {
  let z: f64 = 0.0;
  return z / z;
}

@no_gc
export fn ivIsNaN(x: f64): bool {
  return x != x;
}

@no_gc
export fn ivIsFinite(x: f64): bool {
  return x == x && x <= IV_MAX_F64 && x >= -IV_MAX_F64;
}

// Least IEEE-754 float64 strictly greater than `x` (or `x` if `+Inf`/`NaN`).
@no_gc
export fn nextUp(x: f64): f64 {
  if (x != x || x == f64PosInf()) return x;
  if (x == f64NegInf()) return -IV_MAX_F64;
  if (x == 0.0) return IV_ETA;
  let ax: f64 = x < 0.0 ? -x : x;
  if (ax < IV_TWO_MIN_NORM) return x + IV_ETA;
  if (ax < 1.0e-290) {
    let s: f64 = x * IV_SCALE_UP;
    let asVal: f64 = s < 0.0 ? -s : s;
    return (s + asVal * IV_PHI) * IV_SCALE_DN;
  }
  return x + ax * IV_PHI;
}

// Greatest IEEE-754 float64 strictly less than `x` (or `x` if `-Inf`/`NaN`).
@no_gc
export fn nextDown(x: f64): f64 {
  return -nextUp(-x);
}

@no_gc
fn bumpUp(x: f64, ulps: i32): f64 {
  let r: f64 = x;
  for (let i: i32 = 0; i < ulps; i += 1) {
    r = nextUp(r);
  }
  return r;
}

@no_gc
fn bumpDown(x: f64, ulps: i32): f64 {
  let r: f64 = x;
  for (let i: i32 = 0; i < ulps; i += 1) {
    r = nextDown(r);
  }
  return r;
}

// Outward-rounded sum toward +Infinity with TwoSum overflow protection.
@no_gc
export fn addUp(a: f64, b: f64): f64 {
  let s: f64 = a + b;
  if (!ivIsFinite(s) || !ivIsFinite(a) || !ivIsFinite(b)) return s;
  let bb: f64 = s - a;
  if (!ivIsFinite(bb)) return nextUp(s);
  let err: f64 = (a - (s - bb)) + (b - bb);
  if (err != err || err > 0.0) return nextUp(s);
  return s;
}

// Outward-rounded sum toward -Infinity with TwoSum overflow protection.
@no_gc
export fn addDown(a: f64, b: f64): f64 {
  let s: f64 = a + b;
  if (!ivIsFinite(s) || !ivIsFinite(a) || !ivIsFinite(b)) return s;
  let bb: f64 = s - a;
  if (!ivIsFinite(bb)) return nextDown(s);
  let err: f64 = (a - (s - bb)) + (b - bb);
  if (err != err || err < 0.0) return nextDown(s);
  return s;
}

@no_gc
export fn subUp(a: f64, b: f64): f64 {
  return addUp(a, -b);
}

@no_gc
export fn subDown(a: f64, b: f64): f64 {
  return addDown(a, -b);
}

@no_gc
fn ivMulBound(a: f64, b: f64, up: bool): f64 {
  if (a == 0.0 || b == 0.0) return 0.0;
  let p: f64 = a * b;
  if (!ivIsFinite(p)) return p;
  return up ? nextUp(p) : nextDown(p);
}

@no_gc
fn ivDivBound(a: f64, b: f64, up: bool): f64 {
  if (a == 0.0) return 0.0;
  if (!ivIsFinite(b)) return 0.0;
  let q: f64 = a / b;
  if (!ivIsFinite(q)) return q;
  return up ? nextUp(q) : nextDown(q);
}

@no_gc
fn ivHasMultiple(lo: f64, hi: f64, offset: f64, period: f64): bool {
  let kLo: f64 = ceilF64((lo - offset) / period);
  let kHi: f64 = floorF64((hi - offset) / period);
  return kLo <= kHi;
}

@no_gc
fn ivSinLo(x: f64): f64 {
  let v: f64 = sinF64(x);
  let slack: f64 = fabs(x) * 1.0e-14 + 1.0e-15;
  return fmax(-1.0, bumpDown(v - slack, IV_LIBM_ULPS));
}

@no_gc
fn ivSinHi(x: f64): f64 {
  let v: f64 = sinF64(x);
  let slack: f64 = fabs(x) * 1.0e-14 + 1.0e-15;
  return fmin(1.0, bumpUp(v + slack, IV_LIBM_ULPS));
}

@no_gc
fn ivCosLo(x: f64): f64 {
  let v: f64 = cosF64(x);
  let slack: f64 = fabs(x) * 1.0e-14 + 1.0e-15;
  return fmax(-1.0, bumpDown(v - slack, IV_LIBM_ULPS));
}

@no_gc
fn ivCosHi(x: f64): f64 {
  let v: f64 = cosF64(x);
  let slack: f64 = fabs(x) * 1.0e-14 + 1.0e-15;
  return fmin(1.0, bumpUp(v + slack, IV_LIBM_ULPS));
}

export struct Interval {
  lo: f64;
  hi: f64;

  export fn fromPoint(v: f64): Interval {
    if (v != v) {
      return Interval { lo: f64PosInf(), hi: f64NegInf() };
    }
    return Interval { lo: v, hi: v };
  }

  export fn fromBounds(lo: f64, hi: f64): Interval {
    if (lo != lo || hi != hi || lo > hi) {
      return Interval { lo: f64PosInf(), hi: f64NegInf() };
    }
    return Interval { lo: lo, hi: hi };
  }

  export fn entire(): Interval {
    return Interval { lo: f64NegInf(), hi: f64PosInf() };
  }

  export fn empty(): Interval {
    return Interval { lo: f64PosInf(), hi: f64NegInf() };
  }

  export fn isEmpty(self: Interval): bool {
    return self.lo != self.lo || self.hi != self.hi || self.lo > self.hi;
  }

  export fn isEntire(self: Interval): bool {
    return !self.isEmpty() && self.lo == f64NegInf() && self.hi == f64PosInf();
  }

  export fn isFinite(self: Interval): bool {
    return !self.isEmpty() && ivIsFinite(self.lo) && ivIsFinite(self.hi);
  }

  export fn equals(self: Interval, other: Interval): bool {
    let e1: bool = self.isEmpty();
    let e2: bool = other.isEmpty();
    if (e1 && e2) return true;
    if (e1 != e2) return false;
    return self.lo == other.lo && self.hi == other.hi;
  }

  export fn isSubsetOf(self: Interval, other: Interval): bool {
    if (self.isEmpty()) return true;
    if (other.isEmpty()) return false;
    return self.lo >= other.lo && self.hi <= other.hi;
  }

  export fn contains(self: Interval, x: f64): bool {
    return !self.isEmpty() && x >= self.lo && x <= self.hi;
  }

  export fn containsZero(self: Interval): bool {
    return self.contains(0.0);
  }

  export fn overlaps(self: Interval, other: Interval): bool {
    if (self.isEmpty() || other.isEmpty()) return false;
    return self.lo <= other.hi && other.lo <= self.hi;
  }

  export fn intersect(self: Interval, other: Interval): Interval {
    if (self.isEmpty() || other.isEmpty()) return Interval.empty();
    return Interval.fromBounds(fmax(self.lo, other.lo), fmin(self.hi, other.hi));
  }

  export fn hull(self: Interval, other: Interval): Interval {
    if (self.isEmpty()) return other;
    if (other.isEmpty()) return self;
    return Interval.fromBounds(fmin(self.lo, other.lo), fmax(self.hi, other.hi));
  }

  export fn width(self: Interval): f64 {
    if (self.isEmpty()) return 0.0;
    return subUp(self.hi, self.lo);
  }

  export fn mid(self: Interval): f64 {
    if (self.isEmpty()) return f64NaN();
    let nInf: f64 = f64NegInf();
    let pInf: f64 = f64PosInf();
    if (self.lo == nInf && self.hi == pInf) return 0.0;
    if (self.lo == nInf) return -IV_MAX_F64;
    if (self.hi == pInf) return IV_MAX_F64;
    return self.lo * 0.5 + self.hi * 0.5;
  }

  export fn rad(self: Interval): f64 {
    if (self.isEmpty()) return 0.0;
    let m: f64 = self.mid();
    return fmax(subUp(self.hi, m), subUp(m, self.lo));
  }

  export fn neg(self: Interval): Interval {
    if (self.isEmpty()) return Interval.empty();
    return Interval.fromBounds(-self.hi, -self.lo);
  }

  export fn abs(self: Interval): Interval {
    if (self.isEmpty()) return Interval.empty();
    if (self.lo >= 0.0) return self;
    if (self.hi <= 0.0) return self.neg();
    return Interval.fromBounds(0.0, fmax(-self.lo, self.hi));
  }

  export fn add(self: Interval, other: Interval): Interval {
    if (self.isEmpty() || other.isEmpty()) return Interval.empty();
    return Interval.fromBounds(addDown(self.lo, other.lo), addUp(self.hi, other.hi));
  }

  export fn sub(self: Interval, other: Interval): Interval {
    if (self.isEmpty() || other.isEmpty()) return Interval.empty();
    return Interval.fromBounds(subDown(self.lo, other.hi), subUp(self.hi, other.lo));
  }

  export fn mul(self: Interval, other: Interval): Interval {
    if (self.isEmpty() || other.isEmpty()) return Interval.empty();
    let p1L: f64 = ivMulBound(self.lo, other.lo, false);
    let p2L: f64 = ivMulBound(self.lo, other.hi, false);
    let p3L: f64 = ivMulBound(self.hi, other.lo, false);
    let p4L: f64 = ivMulBound(self.hi, other.hi, false);
    let lo: f64 = fmin(fmin(p1L, p2L), fmin(p3L, p4L));

    let p1H: f64 = ivMulBound(self.lo, other.lo, true);
    let p2H: f64 = ivMulBound(self.lo, other.hi, true);
    let p3H: f64 = ivMulBound(self.hi, other.lo, true);
    let p4H: f64 = ivMulBound(self.hi, other.hi, true);
    let hi: f64 = fmax(fmax(p1H, p2H), fmax(p3H, p4H));

    return Interval.fromBounds(lo, hi);
  }

  export fn div(self: Interval, other: Interval): Interval {
    if (self.isEmpty() || other.isEmpty()) return Interval.empty();
    if (other.lo == 0.0 && other.hi == 0.0) return Interval.empty();
    if (other.lo < 0.0 && other.hi > 0.0) return Interval.entire();

    let pInf: f64 = f64PosInf();
    let nInf: f64 = f64NegInf();

    if (other.lo == 0.0) {
      if (self.lo == 0.0 && self.hi == 0.0) return Interval.fromPoint(0.0);
      if (self.lo >= 0.0) return Interval.fromBounds(ivDivBound(self.lo, other.hi, false), pInf);
      if (self.hi <= 0.0) return Interval.fromBounds(nInf, ivDivBound(self.hi, other.hi, true));
      return Interval.entire();
    }

    if (other.hi == 0.0) {
      if (self.lo == 0.0 && self.hi == 0.0) return Interval.fromPoint(0.0);
      if (self.lo >= 0.0) return Interval.fromBounds(nInf, ivDivBound(self.lo, other.lo, true));
      if (self.hi <= 0.0) return Interval.fromBounds(ivDivBound(self.hi, other.lo, false), pInf);
      return Interval.entire();
    }

    if (!ivIsFinite(self.lo) || !ivIsFinite(self.hi)) {
      if (!ivIsFinite(other.lo) || !ivIsFinite(other.hi)) {
        let sPos: bool = other.lo > 0.0;
        if (self.lo >= 0.0) return sPos ? Interval.fromBounds(0.0, pInf) : Interval.fromBounds(nInf, 0.0);
        if (self.hi <= 0.0) return sPos ? Interval.fromBounds(nInf, 0.0) : Interval.fromBounds(0.0, pInf);
        return Interval.entire();
      }
    }

    let q1L: f64 = ivDivBound(self.lo, other.lo, false);
    let q2L: f64 = ivDivBound(self.lo, other.hi, false);
    let q3L: f64 = ivDivBound(self.hi, other.lo, false);
    let q4L: f64 = ivDivBound(self.hi, other.hi, false);
    let lo: f64 = fmin(fmin(q1L, q2L), fmin(q3L, q4L));

    let q1H: f64 = ivDivBound(self.lo, other.lo, true);
    let q2H: f64 = ivDivBound(self.lo, other.hi, true);
    let q3H: f64 = ivDivBound(self.hi, other.lo, true);
    let q4H: f64 = ivDivBound(self.hi, other.hi, true);
    let hi: f64 = fmax(fmax(q1H, q2H), fmax(q3H, q4H));

    return Interval.fromBounds(lo, hi);
  }

  export fn sqr(self: Interval): Interval {
    if (self.isEmpty()) return Interval.empty();
    if (self.lo >= 0.0) {
      return Interval.fromBounds(ivMulBound(self.lo, self.lo, false), ivMulBound(self.hi, self.hi, true));
    }
    if (self.hi <= 0.0) {
      return Interval.fromBounds(ivMulBound(self.hi, self.hi, false), ivMulBound(self.lo, self.lo, true));
    }
    let maxAbs: f64 = fmax(-self.lo, self.hi);
    return Interval.fromBounds(0.0, ivMulBound(maxAbs, maxAbs, true));
  }

  export fn powInt(self: Interval, n: i32): Interval {
    if (self.isEmpty()) return Interval.empty();
    if (n == 0) return Interval.fromPoint(1.0);
    if (n == 1) return self;
    if (n == 2) return self.sqr();
    if (n < 0) {
      if (n == -2147483648) return Interval.entire();
      return Interval.fromPoint(1.0).div(self.powInt(-n));
    }
    if (self.lo == 0.0 && self.hi == 0.0) return Interval.fromPoint(0.0);

    if ((n & 1) == 0 && self.lo < 0.0 && self.hi > 0.0) {
      let maxAbs: f64 = fmax(-self.lo, self.hi);
      let hiIv: Interval = Interval.fromPoint(maxAbs).powInt(n);
      return Interval.fromBounds(0.0, hiIv.hi);
    }

    let acc: Interval = Interval.fromPoint(1.0);
    let cur: Interval = self;
    let e: i32 = n;
    while (e > 0) {
      if ((e & 1) == 1) acc = acc.mul(cur);
      e = e >> 1;
      if (e > 0) cur = cur.sqr();
    }
    return acc;
  }

  export fn sqrt(self: Interval): Interval {
    if (self.isEmpty() || self.hi < 0.0) return Interval.empty();
    let clampedLo: f64 = fmax(0.0, self.lo);
    let lo: f64 = clampedLo == 0.0 ? 0.0 : fmax(0.0, bumpDown(sqrtF64(clampedLo), 2));
    let pInf: f64 = f64PosInf();
    let hi: f64 = self.hi == 0.0 ? 0.0 : (self.hi == pInf ? pInf : bumpUp(sqrtF64(self.hi), 2));
    return Interval.fromBounds(lo, hi);
  }

  export fn exp(self: Interval): Interval {
    if (self.isEmpty()) return Interval.empty();
    let nInf: f64 = f64NegInf();
    let pInf: f64 = f64PosInf();
    let lo: f64 = self.lo == nInf ? 0.0 : fmax(0.0, bumpDown(expF64(self.lo), IV_LIBM_ULPS));
    let hi: f64 = (self.hi == pInf || self.hi > 709.78) ? pInf : bumpUp(expF64(self.hi), IV_LIBM_ULPS);
    return Interval.fromBounds(lo, hi);
  }

  export fn log(self: Interval): Interval {
    if (self.isEmpty() || self.hi <= 0.0) return Interval.empty();
    let nInf: f64 = f64NegInf();
    let pInf: f64 = f64PosInf();
    let lo: f64 = self.lo <= 0.0 ? nInf : bumpDown(logF64(self.lo), IV_LIBM_ULPS);
    let hi: f64 = self.hi == pInf ? pInf : bumpUp(logF64(self.hi), IV_LIBM_ULPS);
    return Interval.fromBounds(lo, hi);
  }

  export fn sin(self: Interval): Interval {
    if (self.isEmpty()) return Interval.empty();
    if (!self.isFinite() || subUp(self.hi, self.lo) >= MATH_TWO_PI || fabs(self.lo) > 1.0e6 || fabs(self.hi) > 1.0e6) {
      return Interval.fromBounds(-1.0, 1.0);
    }
    let lo: f64 = fmin(ivSinLo(self.lo), ivSinLo(self.hi));
    let hi: f64 = fmax(ivSinHi(self.lo), ivSinHi(self.hi));
    let tol: f64 = 1.0e-14 * (1.0 + fmax(fabs(self.lo), fabs(self.hi)));
    if (ivHasMultiple(self.lo - tol, self.hi + tol, MATH_HALF_PI, MATH_TWO_PI)) {
      hi = 1.0;
    }
    if (ivHasMultiple(self.lo - tol, self.hi + tol, -MATH_HALF_PI, MATH_TWO_PI)) {
      lo = -1.0;
    }
    return Interval.fromBounds(lo, hi);
  }

  export fn cos(self: Interval): Interval {
    if (self.isEmpty()) return Interval.empty();
    if (!self.isFinite() || subUp(self.hi, self.lo) >= MATH_TWO_PI || fabs(self.lo) > 1.0e6 || fabs(self.hi) > 1.0e6) {
      return Interval.fromBounds(-1.0, 1.0);
    }
    let lo: f64 = fmin(ivCosLo(self.lo), ivCosLo(self.hi));
    let hi: f64 = fmax(ivCosHi(self.lo), ivCosHi(self.hi));
    let tol: f64 = 1.0e-14 * (1.0 + fmax(fabs(self.lo), fabs(self.hi)));
    if (ivHasMultiple(self.lo - tol, self.hi + tol, 0.0, MATH_TWO_PI)) {
      hi = 1.0;
    }
    if (ivHasMultiple(self.lo - tol, self.hi + tol, MATH_PI, MATH_TWO_PI)) {
      lo = -1.0;
    }
    return Interval.fromBounds(lo, hi);
  }
}
