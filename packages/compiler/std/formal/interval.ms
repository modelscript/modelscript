// SPDX-License-Identifier: AGPL-3.0-or-later
// Outward-rounded f64 interval domain & HC4 contractor (ported from packages/runtime & packages/solve).

const IV_EPS: f64 = 2.220446049250313e-16; // IEEE-754 binary64 machine epsilon
const IV_MIN_SUB: f64 = 5e-324;

export enum IntervalSign {
  Zero = 0,
  StrictlyNeg = 1,
  StrictlyPos = 2,
  ContainsZero = 3,
  Empty = 4,
}

export enum IntervalRelation {
  Disjoint = 0,
  Overlaps = 1,
  Subset = 2,
  Superset = 3,
  Equal = 4,
}

export struct Interval {
  lo: f64;
  hi: f64;

  fn create(lo: f64, hi: f64): ptr<Interval> {
    return ivNew(lo, hi) as ptr<Interval>;
  }

  fn fromPoint(v: f64): ptr<Interval> {
    return ivConst(v) as ptr<Interval>;
  }

  fn isEmpty(self: ptr<Interval>): bool {
    if ((self as usize) == 0) return true;
    return self.lo != self.lo || self.hi != self.hi || self.lo > self.hi;
  }

  fn contains(self: ptr<Interval>, x: f64): bool {
    if (self.isEmpty()) return false;
    return x >= self.lo && x <= self.hi;
  }

  fn containsZero(self: ptr<Interval>): bool {
    return ivContainsZero(self as usize);
  }

  fn isZero(self: ptr<Interval>): bool {
    return ivIsZero(self as usize);
  }

  fn isStrictlyNeg(self: ptr<Interval>): bool {
    return ivIsStrictlyNeg(self as usize);
  }

  fn isStrictlyPos(self: ptr<Interval>): bool {
    if ((self as usize) == 0) return false;
    return !self.isEmpty() && self.lo > 0.0;
  }

  fn sign(self: ptr<Interval>): IntervalSign {
    if (self.isEmpty()) return 4 as IntervalSign;
    if (self.lo == 0.0 && self.hi == 0.0) return 0 as IntervalSign;
    if (self.hi < 0.0) return 1 as IntervalSign;
    if (self.lo > 0.0) return 2 as IntervalSign;
    return 3 as IntervalSign;
  }

  fn width(self: ptr<Interval>): f64 {
    if (self.isEmpty()) return 0.0;
    return self.hi - self.lo;
  }

  fn midpoint(self: ptr<Interval>): f64 {
    return 0.5 * (self.lo + self.hi);
  }

  fn add(self: ptr<Interval>, other: ptr<Interval>): ptr<Interval> {
    return ivAdd(self as usize, other as usize) as ptr<Interval>;
  }

  fn sub(self: ptr<Interval>, other: ptr<Interval>): ptr<Interval> {
    return ivSub(self as usize, other as usize) as ptr<Interval>;
  }

  fn mul(self: ptr<Interval>, other: ptr<Interval>): ptr<Interval> {
    return ivMul(self as usize, other as usize) as ptr<Interval>;
  }

  fn div(self: ptr<Interval>, other: ptr<Interval>): ptr<Interval> {
    return ivDiv(self as usize, other as usize) as ptr<Interval>;
  }

  fn intersect(self: ptr<Interval>, other: ptr<Interval>): bool {
    return ivIntersect(self as usize, other as usize);
  }

  fn contractAdd(self: ptr<Interval>, y: ptr<Interval>, z: ptr<Interval>): bool {
    return hc4ContractAdd(self as usize, y as usize, z as usize);
  }

  fn relation(self: ptr<Interval>, other: ptr<Interval>): IntervalRelation {
    if (self.isEmpty() || other.isEmpty()) return 0 as IntervalRelation;
    if (self.lo == other.lo && self.hi == other.hi) return 4 as IntervalRelation;
    if (self.lo >= other.lo && self.hi <= other.hi) return 2 as IntervalRelation;
    if (other.lo >= self.lo && other.hi <= self.hi) return 3 as IntervalRelation;
    if (self.lo <= other.hi && other.lo <= self.hi) return 1 as IntervalRelation;
    return 0 as IntervalRelation;
  }
}

export function ivRoundDown(x: f64): f64 {
  if (x != x) return x;
  if (x == 0.0) return -IV_MIN_SUB;
  let ax: f64 = x < 0.0 ? -x : x;
  let delta: f64 = ax * IV_EPS + IV_MIN_SUB;
  return x - delta;
}

export function ivRoundUp(x: f64): f64 {
  if (x != x) return x;
  if (x == 0.0) return IV_MIN_SUB;
  let ax: f64 = x < 0.0 ? -x : x;
  let delta: f64 = ax * IV_EPS + IV_MIN_SUB;
  return x + delta;
}

export function ivNew(lo: f64, hi: f64): usize {
  let p: usize = alloc(sizeof(Interval));
  let iv: Interval = changetype<Interval>(p);
  iv.lo = lo;
  iv.hi = hi;
  return p;
}

export function ivConst(v: f64): usize {
  return ivNew(ivRoundDown(v), ivRoundUp(v));
}

export function ivContainsZero(ivPtr: usize): bool {
  if (ivPtr == 0) return true;
  let iv: Interval = changetype<Interval>(ivPtr);
  return iv.lo <= 0.0 && iv.hi >= 0.0;
}

export function ivIsZero(ivPtr: usize): bool {
  if (ivPtr == 0) return false;
  let iv: Interval = changetype<Interval>(ivPtr);
  return iv.lo == 0.0 && iv.hi == 0.0;
}

export function ivIsStrictlyNeg(ivPtr: usize): bool {
  if (ivPtr == 0) return false;
  let iv: Interval = changetype<Interval>(ivPtr);
  return iv.hi < 0.0;
}

export function ivAdd(aPtr: usize, bPtr: usize): usize {
  let a: Interval = changetype<Interval>(aPtr);
  let b: Interval = changetype<Interval>(bPtr);
  return ivNew(ivRoundDown(a.lo + b.lo), ivRoundUp(a.hi + b.hi));
}

export function ivSub(aPtr: usize, bPtr: usize): usize {
  let a: Interval = changetype<Interval>(aPtr);
  let b: Interval = changetype<Interval>(bPtr);
  return ivNew(ivRoundDown(a.lo - b.hi), ivRoundUp(a.hi - b.lo));
}

export function ivMul(aPtr: usize, bPtr: usize): usize {
  let a: Interval = changetype<Interval>(aPtr);
  let b: Interval = changetype<Interval>(bPtr);
  let p1: f64 = a.lo * b.lo;
  let p2: f64 = a.lo * b.hi;
  let p3: f64 = a.hi * b.lo;
  let p4: f64 = a.hi * b.hi;
  let mn: f64 = p1;
  if (p2 < mn) mn = p2;
  if (p3 < mn) mn = p3;
  if (p4 < mn) mn = p4;
  let mx: f64 = p1;
  if (p2 > mx) mx = p2;
  if (p3 > mx) mx = p3;
  if (p4 > mx) mx = p4;
  return ivNew(ivRoundDown(mn), ivRoundUp(mx));
}

export function ivDiv(aPtr: usize, bPtr: usize): usize {
  let a: Interval = changetype<Interval>(aPtr);
  let b: Interval = changetype<Interval>(bPtr);
  if (b.lo <= 0.0 && b.hi >= 0.0) {
    return ivNew(-1e308, 1e308);
  }
  let invLo: f64 = ivRoundDown(1.0 / b.hi);
  let invHi: f64 = ivRoundUp(1.0 / b.lo);
  let p1: f64 = a.lo * invLo;
  let p2: f64 = a.lo * invHi;
  let p3: f64 = a.hi * invLo;
  let p4: f64 = a.hi * invHi;
  let mn: f64 = p1;
  if (p2 < mn) mn = p2;
  if (p3 < mn) mn = p3;
  if (p4 < mn) mn = p4;
  let mx: f64 = p1;
  if (p2 > mx) mx = p2;
  if (p3 > mx) mx = p3;
  if (p4 > mx) mx = p4;
  return ivNew(ivRoundDown(mn), ivRoundUp(mx));
}

export function ivIntersect(aPtr: usize, bPtr: usize): bool {
  let a: Interval = changetype<Interval>(aPtr);
  let b: Interval = changetype<Interval>(bPtr);
  if (b.lo > a.lo) a.lo = b.lo;
  if (b.hi < a.hi) a.hi = b.hi;
  return a.lo <= a.hi;
}

// HC4 backward contraction for z = x + y (returns false if inconsistent)
export function hc4ContractAdd(xPtr: usize, yPtr: usize, zPtr: usize): bool {
  let z: Interval = changetype<Interval>(zPtr);
  let x: Interval = changetype<Interval>(xPtr);
  let y: Interval = changetype<Interval>(yPtr);
  let nxLo: f64 = ivRoundDown(z.lo - y.hi);
  let nxHi: f64 = ivRoundUp(z.hi - y.lo);
  if (nxLo > x.lo) x.lo = nxLo;
  if (nxHi < x.hi) x.hi = nxHi;
  if (x.lo > x.hi) return false;
  let nyLo: f64 = ivRoundDown(z.lo - x.hi);
  let nyHi: f64 = ivRoundUp(z.hi - x.lo);
  if (nyLo > y.lo) y.lo = nyLo;
  if (nyHi < y.hi) y.hi = nyHi;
  return y.lo <= y.hi;
}
