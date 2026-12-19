// SPDX-License-Identifier: AGPL-3.0-or-later
// Verified Farkas (Octagon relational chain + tightening) and outward-rounded Interval proof certificates.
function requireLt(a: i32, b: i32): i32 {
  require a < b;
  return b - a;
}

function requirePositiveF64(x: f64): f64 {
  require x > 0.0;
  return 1.0 / x;
}

@verified
function chainThree(a: i32, b: i32, c: i32, d: i32): i32 {
  require {
    a < b;
    b < c;
    c < d;
  }
  return requireLt(a, d);
}

@verified
function sumBounds(x: f64, y: f64): f64 {
  require {
    x >= 1.0;
    y >= 2.0;
  }
  return requirePositiveF64(x + y);
}

export function test_prover_farkas_and_interval_certs(): i32 {
  if (chainThree(1, 2, 5, 9) != 8) return 1;
  let inv = sumBounds(1.0, 3.0);
  if (inv < 0.24 || inv > 0.26) return 2;
  return 0;
}
