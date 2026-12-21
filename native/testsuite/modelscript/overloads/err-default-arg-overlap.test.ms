// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: overlapping default arguments

function f(x: i32): i32 {
  return x;
}

function f(x: i32, y: i32 = 0): i32 {
  return x + y;
}

export function test_err_default_overlap(): i32 {
  return f(1);
}
