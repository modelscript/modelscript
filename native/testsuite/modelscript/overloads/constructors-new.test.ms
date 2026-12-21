// SPDX-License-Identifier: AGPL-3.0-or-later
// Overloaded constructors with `new` and `new<Arena>`.
import { alloc } from "@modelscript/std/mem/arena";

class Counter {
  val: i32;

  constructor() {
    this.val = 10;
  }

  constructor(v: i32) {
    this.val = v;
  }

  constructor(a: i32, b: i32) {
    this.val = a + b;
  }
}

export function test_overloaded_constructors(): i32 {
  let c0 = new Counter();
  let c1 = new Counter(42);
  let c2 = new Counter(20, 30);
  if (c0.val != 10) return 1;
  if (c1.val != 42) return 2;
  if (c2.val != 50) return 3;
  return 0;
}
