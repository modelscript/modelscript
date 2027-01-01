// SPDX-License-Identifier: AGPL-3.0-or-later
// Track E: Zero-annotation private helper functions monomorphized per call-site type.

function doubleVal(x) {
  return x + x;
}

function addTwo(a, b) {
  return a + b;
}

function isGreater(a, b) {
  return a > b;
}

function absVal(x) {
  if (x < 0) return -x;
  return x;
}

function identity(x) {
  return x;
}

function fact(n) {
  if (n <= 1) return 1;
  return n * fact(n - 1);
}

function approxEq(a: f64, b: f64, tol: f64): bool {
  let d = a - b;
  if (d < 0.0) d = -d;
  return d <= tol;
}

export function test_infer_basic(): i32 {
  // Called with i32
  let i1 = doubleVal(21);
  if (i1 != 42) return 1;

  // Same helper called with f64
  let f1 = doubleVal(2.5);
  if (!approxEq(f1, 5.0, 1.0e-9)) return 2;

  // Multi-parameter helper across i32 and f64
  if (addTwo(10, 32) != 42) return 3;
  if (!approxEq(addTwo(1.25, 2.75), 4.0, 1.0e-9)) return 4;

  // Comparison helper inferring bool return type
  if (!isGreater(5, 3)) return 5;
  if (isGreater(1.5, 2.5)) return 6;

  // Multi-return helper with literal + param
  if (absVal(-7) != 7) return 7;
  if (!approxEq(absVal(-3.5), 3.5, 1.0e-9)) return 8;

  // Identity helper across types
  if (identity(99) != 99) return 9;
  if (!approxEq(identity(1.5), 1.5, 1.0e-9)) return 10;

  // Recursive unannotated helper
  if (fact(5) != 120) return 11;

  // Forward call to helper declared below
  if (tripleLater(4) != 12) return 12;
  if (!approxEq(tripleLater(2.0), 6.0, 1.0e-9)) return 13;

  return 0;
}

function tripleLater(x) {
  return x + x + x;
}
