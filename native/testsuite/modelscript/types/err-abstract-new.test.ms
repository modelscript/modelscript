// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: cannot instantiate abstract class

abstract class Shape {
  x: i32;
}

export function test_main(): i32 {
  let s = new Shape();
  return s.x;
}
