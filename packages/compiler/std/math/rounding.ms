// SPDX-License-Identifier: AGPL-3.0-or-later
// IEEE-754 outward-rounded float64 primitives (Rump pred/succ + Dekker/Knuth TwoSum).

const ROUND_ETA: f64 = 4.9406564584124654e-324;       // 2^-1074 (smallest subnormal f64)
const ROUND_PHI: f64 = 1.1102230246251568e-16;        // 2^-53 * (1 + 2^-52)
const ROUND_TWO_MIN_NORM: f64 = 4.450147717014403e-308; // 2 * 2^-1022
const ROUND_MAX_F64: f64 = 1.7976931348623157e308;
const ROUND_SCALE_UP: f64 = 9007199254740992.0;       // 2^53
const ROUND_SCALE_DN: f64 = 1.1102230246251565e-16;   // 2^-53

@no_gc
export function f64PosInf(): f64 {
  let z: f64 = 0.0;
  return 1.0 / z;
}

@no_gc
export function f64NegInf(): f64 {
  let z: f64 = 0.0;
  return -1.0 / z;
}

@no_gc
export function f64NaN(): f64 {
  let z: f64 = 0.0;
  return z / z;
}

@no_gc
export function ivIsNaN(x: f64): bool {
  return x != x;
}

@no_gc
export function ivIsFinite(x: f64): bool {
  return x == x && x <= ROUND_MAX_F64 && x >= -ROUND_MAX_F64;
}

// Least IEEE-754 float64 strictly greater than `x` (or `x` if `+Inf`/`NaN`).
@no_gc
export function nextUp(x: f64): f64 {
  if (x != x || x == f64PosInf()) return x;
  if (x == f64NegInf()) return -ROUND_MAX_F64;
  if (x == 0.0) return ROUND_ETA;
  let ax: f64 = -x if x < 0.0 else x;
  if (ax < ROUND_TWO_MIN_NORM) return x + ROUND_ETA;
  if (ax < 1.0e-290) {
    let s: f64 = x * ROUND_SCALE_UP;
    let asVal: f64 = -s if s < 0.0 else s;
    return (s + asVal * ROUND_PHI) * ROUND_SCALE_DN;
  }
  return x + ax * ROUND_PHI;
}

// Greatest IEEE-754 float64 strictly less than `x` (or `x` if `-Inf`/`NaN`).
@no_gc
export function nextDown(x: f64): f64 {
  return -nextUp(-x);
}

// Outward-rounded sum toward +Infinity with TwoSum overflow protection.
@no_gc
export function addUp(a: f64, b: f64): f64 {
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
export function addDown(a: f64, b: f64): f64 {
  let s: f64 = a + b;
  if (!ivIsFinite(s) || !ivIsFinite(a) || !ivIsFinite(b)) return s;
  let bb: f64 = s - a;
  if (!ivIsFinite(bb)) return nextDown(s);
  let err: f64 = (a - (s - bb)) + (b - bb);
  if (err != err || err < 0.0) return nextDown(s);
  return s;
}

@no_gc
export function subUp(a: f64, b: f64): f64 {
  return addUp(a, -b);
}

@no_gc
export function subDown(a: f64, b: f64): f64 {
  return addDown(a, -b);
}

@no_gc
export function mulUp(a: f64, b: f64): f64 {
  if (a == 0.0 || b == 0.0) return 0.0;
  let p: f64 = a * b;
  if (!ivIsFinite(p)) return p;
  return nextUp(p);
}

@no_gc
export function mulDown(a: f64, b: f64): f64 {
  if (a == 0.0 || b == 0.0) return 0.0;
  let p: f64 = a * b;
  if (!ivIsFinite(p)) return p;
  return nextDown(p);
}
