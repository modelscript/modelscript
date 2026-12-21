// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: ambiguous reference to overloaded function

function foo(x: i32): i32 { return x; }
function foo(x: f64): f64 { return x; }

export function test_err_ambiguous_fn_ref(): i32 {
  let g = foo;
  return 0;
}
