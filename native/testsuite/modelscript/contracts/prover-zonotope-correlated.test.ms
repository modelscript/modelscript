// SPDX-License-Identifier: AGPL-3.0-or-later
// Correlated floating-point cancellation proved via Zonotope affine arithmetic:
// plain interval arithmetic widens `x - x` on [-10, 10] to [-20, 20], failing `x - x + 1.0 > 0.0`,
// whereas Zonotope cancels the shared noise symbol to prove `1.0 > 0.0`.
function requirePos(v: f64): f64 {
  require v > 0.0;
  return 1.0 / v;
}

@verified
function correlatedCancel(x: f64): f64 {
  require {
    x >= -10.0;
    x <= 10.0;
  }
  return requirePos((x - x) + 1.0);
}

@verified
function correlatedLinear(x: f64): f64 {
  require {
    x >= 2.0;
    x <= 10.0;
  }
  return requirePos((2.0 * x) - x);
}

export function test_prover_zonotope_correlated(): i32 {
  let r1 = correlatedCancel(5.0);
  if (r1 < 0.99 || r1 > 1.01) return 1;
  let r2 = correlatedLinear(4.0);
  if (r2 < 0.24 || r2 > 0.26) return 2;
  return 0;
}
