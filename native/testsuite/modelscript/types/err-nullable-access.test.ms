// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: nullable

class Box {
  x: i32;
}

export function test_main(): i32 {
  let b: Box? = null;
  return b.x;
}
