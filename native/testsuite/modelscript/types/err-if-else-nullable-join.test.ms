// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: nullable
// Regression test: if/else nullability join must NOT keep a variable narrowed
// when only the `then` branch narrowed it and the `else` branch left it nullable.

class Box {
  x: i32;
}

export function test_main(cond: bool): i32 {
  let b: Box? = null;
  if (cond) {
    b = Box { x: 42 };
  }
  return b.x;
}
