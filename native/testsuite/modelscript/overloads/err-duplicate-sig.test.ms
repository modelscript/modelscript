// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: duplicate overload signature

function dup(a: i32): i32 {
  return a;
}

function dup(b: i32): i32 {
  return b + 1;
}

export function test_err_dup(): i32 {
  return dup(1);
}
