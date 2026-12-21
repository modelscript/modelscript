// SPDX-License-Identifier: AGPL-3.0-or-later
// Static overloading by arity and concrete primitive/struct types.

function add(a: i32): i32 {
  return a + 1;
}

function add(a: i32, b: i32): i32 {
  return a + b;
}

function add(a: f64, b: f64): f64 {
  return a + b;
}

function add(a: i32, b: i32, c: i32): i32 {
  return a + b + c;
}

export function test_static_arity_and_types(): i32 {
  if (add(5) != 6) return 1;
  if (add(3, 4) != 7) return 2;
  if (add(1.5, 2.5) != 4.0) return 3;
  if (add(1, 2, 3) != 6) return 4;
  return 0;
}
