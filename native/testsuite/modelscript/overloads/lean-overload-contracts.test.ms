// SPDX-License-Identifier: AGPL-3.0-or-later
// Verified contracts across overloaded functions.

function clampPos(x: i32): i32 {
  require x >= 0;
  ensure result >= 0;
  return x;
}

function clampPos(x: i32, hi: i32): i32 {
  require x >= 0;
  require hi >= 0;
  ensure result >= 0;
  if (x > hi) return hi;
  return x;
}

export function test_lean_overload_contracts(): i32 {
  if (clampPos(5) != 5) return 1;
  if (clampPos(10, 4) != 4) return 2;
  return 0;
}
