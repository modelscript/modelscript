// SPDX-License-Identifier: AGPL-3.0-or-later
function posDiv(a: i32, b: i32): i32 {
  require b > 0;
  return a / b;
}

@verified
function compute(x: i32, y: i32): i32 {
  if (y > 0) {
    return posDiv(x, y);
  }
  return 0;
}

@verified
function withConst(): i32 {
  let d = 4;
  return posDiv(20, d);
}

export function test_verified_strict_pass(): i32 {
  if (compute(40, 5) != 8) return 1;
  if (compute(40, 0) != 0) return 2;
  if (withConst() != 5) return 3;
  return 0;
}
