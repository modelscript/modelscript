// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-trap

class Box {
  x: i32;
}

export function test_null_int_traps(): i32 {
  let x: i32? = null;
  return x!;
}

export function test_null_class_traps(): i32 {
  let b: Box? = null;
  return b!.x;
}
