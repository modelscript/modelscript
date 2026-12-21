// SPDX-License-Identifier: AGPL-3.0-or-later
// Generic caller invoking overloaded concrete functions (resolved in Phase 2 post-monomorph).

function measure(x: i32): i32 {
  return x * 2;
}

function measure(x: f64): i32 {
  return (x * 10.0) as i32;
}

function callMeasure<T>(v: T): i32 {
  return measure(v);
}

export function test_generic_caller_overload(): i32 {
  if (callMeasure(21) != 42) return 1;
  if (callMeasure(3.5) != 35) return 2;
  return 0;
}
