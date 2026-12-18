// SPDX-License-Identifier: AGPL-3.0-or-later
// HC4 Interval Constraint Contractor for Nonlinear Bounds & Initial Equations.

import { stdAlloc } from "../alloc/arena";
import { fmax, fmin, sqrtF64 } from "../math/elementary";

export enum Hc4Status {
  Empty = 0,
  Contracted = 1,
  Unchanged = 2,
}

export struct Interval {
  lo: f64;
  hi: f64;

  create(lo: f64, hi: f64): ptr<Interval> {
    let p: usize = stdAlloc(sizeof(Interval) as i32);
    let iv: ptr<Interval> = p as ptr<Interval>;
    iv.lo = lo;
    iv.hi = hi;
    return iv;
  }

  set(lo: f64, hi: f64): void {
    this.lo = lo;
    this.hi = hi;
  }

  isEmpty(): bool {
    return this.lo > this.hi;
  }

  intersect(a: ptr<Interval>, b: ptr<Interval>): bool {
    this.lo = fmax(a.lo, b.lo);
    this.hi = fmin(a.hi, b.hi);
    return this.lo <= this.hi;
  }

  add(a: ptr<Interval>, b: ptr<Interval>): void {
    this.lo = a.lo + b.lo;
    this.hi = a.hi + b.hi;
  }

  sub(a: ptr<Interval>, b: ptr<Interval>): void {
    this.lo = a.lo - b.hi;
    this.hi = a.hi - b.lo;
  }

  mul(a: ptr<Interval>, b: ptr<Interval>): void {
    let p1: f64 = a.lo * b.lo;
    let p2: f64 = a.lo * b.hi;
    let p3: f64 = a.hi * b.lo;
    let p4: f64 = a.hi * b.hi;
    this.lo = fmin(fmin(p1, p2), fmin(p3, p4));
    this.hi = fmax(fmax(p1, p2), fmax(p3, p4));
  }

  sqr(a: ptr<Interval>): void {
    let l2: f64 = a.lo * a.lo;
    let h2: f64 = a.hi * a.hi;
    if (a.lo <= 0.0 && a.hi >= 0.0) {
      this.lo = 0.0;
      this.hi = fmax(l2, h2);
    } else {
      this.lo = fmin(l2, h2);
      this.hi = fmax(l2, h2);
    }
  }

  revAdd(y: ptr<Interval>, z: ptr<Interval>): Hc4Status {
    let oldXLo: f64 = this.lo;
    let oldXHi: f64 = this.hi;
    let oldYLo: f64 = y.lo;
    let oldYHi: f64 = y.hi;
    let nxLo: f64 = fmax(this.lo, z.lo - y.hi);
    let nxHi: f64 = fmin(this.hi, z.hi - y.lo);
    if (nxLo > nxHi) return Hc4Status.Empty;
    this.lo = nxLo;
    this.hi = nxHi;
    let nyLo: f64 = fmax(y.lo, z.lo - this.hi);
    let nyHi: f64 = fmin(y.hi, z.hi - this.lo);
    if (nyLo > nyHi) return Hc4Status.Empty;
    y.lo = nyLo;
    y.hi = nyHi;
    if (this.lo != oldXLo || this.hi != oldXHi || y.lo != oldYLo || y.hi != oldYHi) {
      return Hc4Status.Contracted;
    }
    return Hc4Status.Unchanged;
  }

  revSqr(z: ptr<Interval>): Hc4Status {
    if (z.hi < 0.0) return Hc4Status.Empty;
    let oldLo: f64 = this.lo;
    let oldHi: f64 = this.hi;
    let zlo: f64 = z.lo if z.lo > 0.0 else 0.0;
    let rHi: f64 = sqrtF64(z.hi);
    let rLo: f64 = sqrtF64(zlo);
    let lo: f64 = fmax(this.lo, -rHi);
    let hi: f64 = fmin(this.hi, rHi);
    if (lo > hi) return Hc4Status.Empty;
    if (lo > -rLo && lo < rLo) lo = rLo;
    if (hi < rLo && hi > -rLo) hi = -rLo;
    if (lo > hi) return Hc4Status.Empty;
    this.lo = lo;
    this.hi = hi;
    if (this.lo != oldLo || this.hi != oldHi) return Hc4Status.Contracted;
    return Hc4Status.Unchanged;
  }
}

export function ivSet(iv: Interval, lo: f64, hi: f64): void {
  iv.lo = lo;
  iv.hi = hi;
}

export function ivEmpty(iv: Interval): bool {
  return iv.lo > iv.hi;
}

export function ivIntersect(out: Interval, a: Interval, b: Interval): bool {
  out.lo = fmax(a.lo, b.lo);
  out.hi = fmin(a.hi, b.hi);
  return out.lo <= out.hi;
}

export function ivAdd(out: Interval, a: Interval, b: Interval): void {
  out.lo = a.lo + b.lo;
  out.hi = a.hi + b.hi;
}

export function ivSub(out: Interval, a: Interval, b: Interval): void {
  out.lo = a.lo - b.hi;
  out.hi = a.hi - b.lo;
}

export function ivMul(out: Interval, a: Interval, b: Interval): void {
  let p1: f64 = a.lo * b.lo;
  let p2: f64 = a.lo * b.hi;
  let p3: f64 = a.hi * b.lo;
  let p4: f64 = a.hi * b.hi;
  out.lo = fmin(fmin(p1, p2), fmin(p3, p4));
  out.hi = fmax(fmax(p1, p2), fmax(p3, p4));
}

export function ivSqr(out: Interval, a: Interval): void {
  let l2: f64 = a.lo * a.lo;
  let h2: f64 = a.hi * a.hi;
  if (a.lo <= 0.0 && a.hi >= 0.0) {
    out.lo = 0.0;
    out.hi = fmax(l2, h2);
  } else {
    out.lo = fmin(l2, h2);
    out.hi = fmax(l2, h2);
  }
}

// Backward projection for z = x + y given target zBounds: narrows x and y in place.
export function hc4RevAdd(x: Interval, y: Interval, z: Interval): bool {
  let nxLo: f64 = fmax(x.lo, z.lo - y.hi);
  let nxHi: f64 = fmin(x.hi, z.hi - y.lo);
  if (nxLo > nxHi) return false;
  x.lo = nxLo;
  x.hi = nxHi;
  let nyLo: f64 = fmax(y.lo, z.lo - x.hi);
  let nyHi: f64 = fmin(y.hi, z.hi - x.lo);
  if (nyLo > nyHi) return false;
  y.lo = nyLo;
  y.hi = nyHi;
  return true;
}

// Backward projection for z = x^2 given target zBounds >= 0: narrows x in place.
export function hc4RevSqr(x: Interval, z: Interval): bool {
  if (z.hi < 0.0) return false;
  let zlo: f64 = z.lo if z.lo > 0.0 else 0.0;
  let rHi: f64 = sqrtF64(z.hi);
  let rLo: f64 = sqrtF64(zlo);
  // Intersect x with [-rHi, rHi], and exclude (-rLo, rLo) if it trims one side
  let lo: f64 = fmax(x.lo, -rHi);
  let hi: f64 = fmin(x.hi, rHi);
  if (lo > hi) return false;
  if (lo > -rLo && lo < rLo) lo = rLo;
  if (hi < rLo && hi > -rLo) hi = -rLo;
  if (lo > hi) return false;
  x.lo = lo;
  x.hi = hi;
  return true;
}
