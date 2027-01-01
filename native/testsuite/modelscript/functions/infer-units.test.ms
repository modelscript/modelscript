// SPDX-License-Identifier: AGPL-3.0-or-later
// Track E: SI unit preservation through zero-annotation helper functions.

function idUnit(x) {
  return x;
}

function doubleUnit(x) {
  return x + x;
}

function addUnit(a, b) {
  return a + b;
}

function computeSpeed(d: f64<m>, t: f64<s>): f64<m/s> {
  return d / t;
}

function approxEq(a: f64, b: f64, tol: f64): bool {
  let d = a - b;
  if (d < 0.0) d = -d;
  return d <= tol;
}

export function test_infer_units(): i32 {
  let d: f64<m> = 10.0 m;
  let d2: f64<m> = idUnit(d);
  let d3: f64<m> = doubleUnit(d2);
  let total: f64<m> = addUnit(d, d3);
  let t: f64<s> = 5.0 s;
  let v: f64<m/s> = computeSpeed(total, t);

  if (!approxEq(total as f64, 30.0, 1.0e-9)) return 1;
  if (!approxEq(v as f64, 6.0, 1.0e-9)) return 2;

  // Bare unit literals passed directly to unannotated helpers
  let dLit: f64<m> = idUnit(5.0 m);
  if (!approxEq(dLit as f64, 5.0, 1.0e-9)) return 5;

  // Same helpers still specialize cleanly on plain scalars
  if (doubleUnit(7) != 14) return 3;
  if (!approxEq(addUnit(1.5, 2.5), 4.0, 1.0e-9)) return 4;

  return 0;
}
