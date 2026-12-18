// SPDX-License-Identifier: AGPL-3.0-or-later
// Outward-rounded f64 interval domain & HC4 contractor (ported from packages/runtime & packages/solve).
import { nextDown, nextUp } from "../math/rounding";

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

  create(lo: f64, hi: f64): ptr<Interval> {
    return ivNew(lo, hi) as ptr<Interval>;
  }

  fromPoint(v: f64): ptr<Interval> {
    return ivConst(v) as ptr<Interval>;
  }

  isEmpty(): bool {
    if ((this as usize) == 0) return true;
    return this.lo != this.lo || this.hi != this.hi || this.lo > this.hi;
  }

  contains(x: f64): bool {
    if (this.isEmpty()) return false;
    return x >= this.lo && x <= this.hi;
  }

  containsZero(): bool {
    return ivContainsZero(this as usize);
  }

  isZero(): bool {
    return ivIsZero(this as usize);
  }

  isStrictlyNeg(): bool {
    return ivIsStrictlyNeg(this as usize);
  }

  isStrictlyPos(): bool {
    if ((this as usize) == 0) return false;
    return !this.isEmpty() && this.lo > 0.0;
  }

  sign(): IntervalSign {
    if (this.isEmpty()) return 4 as IntervalSign;
    if (this.lo == 0.0 && this.hi == 0.0) return 0 as IntervalSign;
    if (this.hi < 0.0) return 1 as IntervalSign;
    if (this.lo > 0.0) return 2 as IntervalSign;
    return 3 as IntervalSign;
  }

  width(): f64 {
    if (this.isEmpty()) return 0.0;
    return this.hi - this.lo;
  }

  midpoint(): f64 {
    return 0.5 * (this.lo + this.hi);
  }

  add(other: ptr<Interval>): ptr<Interval> {
    return ivAdd(this as usize, other as usize) as ptr<Interval>;
  }

  sub(other: ptr<Interval>): ptr<Interval> {
    return ivSub(this as usize, other as usize) as ptr<Interval>;
  }

  mul(other: ptr<Interval>): ptr<Interval> {
    return ivMul(this as usize, other as usize) as ptr<Interval>;
  }

  div(other: ptr<Interval>): ptr<Interval> {
    return ivDiv(this as usize, other as usize) as ptr<Interval>;
  }

  intersect(other: ptr<Interval>): bool {
    return ivIntersect(this as usize, other as usize);
  }

  contractAdd(y: ptr<Interval>, z: ptr<Interval>): bool {
    return hc4ContractAdd(this as usize, y as usize, z as usize);
  }

  relation(other: ptr<Interval>): IntervalRelation {
    if (this.isEmpty() || other.isEmpty()) return 0 as IntervalRelation;
    if (this.lo == other.lo && this.hi == other.hi) return 4 as IntervalRelation;
    if (this.lo >= other.lo && this.hi <= other.hi) return 2 as IntervalRelation;
    if (other.lo >= this.lo && other.hi <= this.hi) return 3 as IntervalRelation;
    if (this.lo <= other.hi && other.lo <= this.hi) return 1 as IntervalRelation;
    return 0 as IntervalRelation;
  }
}

export function ivRoundDown(x: f64): f64 {
  return nextDown(x);
}

export function ivRoundUp(x: f64): f64 {
  return nextUp(x);
}

export function ivNew(lo: f64, hi: f64): usize {
  let p: usize = alloc(sizeof(Interval));
  let iv: Interval = (p as Interval);
  iv.lo = lo;
  iv.hi = hi;
  return p;
}

export function ivConst(v: f64): usize {
  return ivNew(ivRoundDown(v), ivRoundUp(v));
}

export function ivContainsZero(ivPtr: usize): bool {
  if (ivPtr == 0) return true;
  let iv: Interval = (ivPtr as Interval);
  return iv.lo <= 0.0 && iv.hi >= 0.0;
}

export function ivIsZero(ivPtr: usize): bool {
  if (ivPtr == 0) return false;
  let iv: Interval = (ivPtr as Interval);
  return iv.lo == 0.0 && iv.hi == 0.0;
}

export function ivIsStrictlyNeg(ivPtr: usize): bool {
  if (ivPtr == 0) return false;
  let iv: Interval = (ivPtr as Interval);
  return iv.hi < 0.0;
}

export function ivAdd(aPtr: usize, bPtr: usize): usize {
  let a: Interval = (aPtr as Interval);
  let b: Interval = (bPtr as Interval);
  return ivNew(ivRoundDown(a.lo + b.lo), ivRoundUp(a.hi + b.hi));
}

export function ivSub(aPtr: usize, bPtr: usize): usize {
  let a: Interval = (aPtr as Interval);
  let b: Interval = (bPtr as Interval);
  return ivNew(ivRoundDown(a.lo - b.hi), ivRoundUp(a.hi - b.lo));
}

export function ivMul(aPtr: usize, bPtr: usize): usize {
  let a: Interval = (aPtr as Interval);
  let b: Interval = (bPtr as Interval);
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
  let a: Interval = (aPtr as Interval);
  let b: Interval = (bPtr as Interval);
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
  let a: Interval = (aPtr as Interval);
  let b: Interval = (bPtr as Interval);
  if (b.lo > a.lo) a.lo = b.lo;
  if (b.hi < a.hi) a.hi = b.hi;
  return a.lo <= a.hi;
}

// HC4 backward contraction for z = x + y (returns false if inconsistent)
export function hc4ContractAdd(xPtr: usize, yPtr: usize, zPtr: usize): bool {
  let z: Interval = (zPtr as Interval);
  let x: Interval = (xPtr as Interval);
  let y: Interval = (yPtr as Interval);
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
