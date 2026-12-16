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

  fn create(lo: f64, hi: f64): ptr<Interval> {
    let p: usize = stdAlloc(sizeof(Interval) as i32);
    let iv: ptr<Interval> = p as ptr<Interval>;
    iv.lo = lo;
    iv.hi = hi;
    return iv;
  }

  fn set(self: ptr<Interval>, lo: f64, hi: f64): void {
    self.lo = lo;
    self.hi = hi;
  }

  fn isEmpty(self: ptr<Interval>): bool {
    return self.lo > self.hi;
  }

  fn intersect(self: ptr<Interval>, a: ptr<Interval>, b: ptr<Interval>): bool {
    self.lo = fmax(a.lo, b.lo);
    self.hi = fmin(a.hi, b.hi);
    return self.lo <= self.hi;
  }

  fn add(self: ptr<Interval>, a: ptr<Interval>, b: ptr<Interval>): void {
    self.lo = a.lo + b.lo;
    self.hi = a.hi + b.hi;
  }

  fn sub(self: ptr<Interval>, a: ptr<Interval>, b: ptr<Interval>): void {
    self.lo = a.lo - b.hi;
    self.hi = a.hi - b.lo;
  }

  fn mul(self: ptr<Interval>, a: ptr<Interval>, b: ptr<Interval>): void {
    let p1: f64 = a.lo * b.lo;
    let p2: f64 = a.lo * b.hi;
    let p3: f64 = a.hi * b.lo;
    let p4: f64 = a.hi * b.hi;
    self.lo = fmin(fmin(p1, p2), fmin(p3, p4));
    self.hi = fmax(fmax(p1, p2), fmax(p3, p4));
  }

  fn sqr(self: ptr<Interval>, a: ptr<Interval>): void {
    let l2: f64 = a.lo * a.lo;
    let h2: f64 = a.hi * a.hi;
    if (a.lo <= 0.0 && a.hi >= 0.0) {
      self.lo = 0.0;
      self.hi = fmax(l2, h2);
    } else {
      self.lo = fmin(l2, h2);
      self.hi = fmax(l2, h2);
    }
  }

  fn revAdd(self: ptr<Interval>, y: ptr<Interval>, z: ptr<Interval>): Hc4Status {
    let oldXLo: f64 = self.lo;
    let oldXHi: f64 = self.hi;
    let oldYLo: f64 = y.lo;
    let oldYHi: f64 = y.hi;
    let nxLo: f64 = fmax(self.lo, z.lo - y.hi);
    let nxHi: f64 = fmin(self.hi, z.hi - y.lo);
    if (nxLo > nxHi) return Hc4Status.Empty;
    self.lo = nxLo;
    self.hi = nxHi;
    let nyLo: f64 = fmax(y.lo, z.lo - self.hi);
    let nyHi: f64 = fmin(y.hi, z.hi - self.lo);
    if (nyLo > nyHi) return Hc4Status.Empty;
    y.lo = nyLo;
    y.hi = nyHi;
    if (self.lo != oldXLo || self.hi != oldXHi || y.lo != oldYLo || y.hi != oldYHi) {
      return Hc4Status.Contracted;
    }
    return Hc4Status.Unchanged;
  }

  fn revSqr(self: ptr<Interval>, z: ptr<Interval>): Hc4Status {
    if (z.hi < 0.0) return Hc4Status.Empty;
    let oldLo: f64 = self.lo;
    let oldHi: f64 = self.hi;
    let zlo: f64 = z.lo > 0.0 ? z.lo : 0.0;
    let rHi: f64 = sqrtF64(z.hi);
    let rLo: f64 = sqrtF64(zlo);
    let lo: f64 = fmax(self.lo, -rHi);
    let hi: f64 = fmin(self.hi, rHi);
    if (lo > hi) return Hc4Status.Empty;
    if (lo > -rLo && lo < rLo) lo = rLo;
    if (hi < rLo && hi > -rLo) hi = -rLo;
    if (lo > hi) return Hc4Status.Empty;
    self.lo = lo;
    self.hi = hi;
    if (self.lo != oldLo || self.hi != oldHi) return Hc4Status.Contracted;
    return Hc4Status.Unchanged;
  }
}

export fn ivSet(iv: Interval, lo: f64, hi: f64): void {
  iv.lo = lo;
  iv.hi = hi;
}

export fn ivEmpty(iv: Interval): bool {
  return iv.lo > iv.hi;
}

export fn ivIntersect(out: Interval, a: Interval, b: Interval): bool {
  out.lo = fmax(a.lo, b.lo);
  out.hi = fmin(a.hi, b.hi);
  return out.lo <= out.hi;
}

export fn ivAdd(out: Interval, a: Interval, b: Interval): void {
  out.lo = a.lo + b.lo;
  out.hi = a.hi + b.hi;
}

export fn ivSub(out: Interval, a: Interval, b: Interval): void {
  out.lo = a.lo - b.hi;
  out.hi = a.hi - b.lo;
}

export fn ivMul(out: Interval, a: Interval, b: Interval): void {
  let p1: f64 = a.lo * b.lo;
  let p2: f64 = a.lo * b.hi;
  let p3: f64 = a.hi * b.lo;
  let p4: f64 = a.hi * b.hi;
  out.lo = fmin(fmin(p1, p2), fmin(p3, p4));
  out.hi = fmax(fmax(p1, p2), fmax(p3, p4));
}

export fn ivSqr(out: Interval, a: Interval): void {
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
export fn hc4RevAdd(x: Interval, y: Interval, z: Interval): bool {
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
export fn hc4RevSqr(x: Interval, z: Interval): bool {
  if (z.hi < 0.0) return false;
  let zlo: f64 = z.lo > 0.0 ? z.lo : 0.0;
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
