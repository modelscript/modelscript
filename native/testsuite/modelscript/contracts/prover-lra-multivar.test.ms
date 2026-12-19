// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 7: Tier 2 LRA Simplex multi-variable linear arithmetic proofs.
function requireSumAtLeast6(a: i32, b: i32, c: i32): i32 {
  require a + b + c >= 6;
  return a + b + c;
}

function requireScaled(x: i32, y: i32): i32 {
  require 2 * x + 3 * y >= 13;
  return 2 * x + 3 * y;
}

function requireSumLt(a: i32, b: i32, n: i32): i32 {
  require a + b < n;
  return n - (a + b);
}

@verified
function testSum3(a: i32, b: i32, c: i32): i32 {
  require {
    a >= 1;
    b >= 2;
    c >= 3;
  }
  return requireSumAtLeast6(a, b, c);
}

@verified
function testScaled(x: i32, y: i32): i32 {
  require x >= 2 && y >= 3;
  return requireScaled(x, y);
}

@verified
function testTransitiveSum(a: i32, b: i32, c: i32, n: i32): i32 {
  require a + b <= c && c < n;
  return requireSumLt(a, b, n);
}

export function test_prover_lra_multivar(): i32 {
  if (testSum3(1, 2, 3) != 6) return 1;
  if (testScaled(2, 3) != 13) return 2;
  if (testTransitiveSum(2, 3, 5, 8) != 3) return 3;
  return 0;
}
