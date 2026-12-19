// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc } from "@modelscript/std/mem/arena";

class BoundedTank {
  level: i32;
  cap: i32;

  require {
    level >= 0;
    level <= cap;
  }

  constructor(initLevel: i32, cap: i32) {
    this.level = initLevel;
    this.cap = cap;
  }

  fill(amount: i32): i32 {
    require amount >= 0;
    if (this.level + amount > this.cap) {
      this.level = this.cap;
    } else {
      this.level += amount;
    }
    return this.level;
  }

  drain(amount: i32): i32 {
    require amount >= 0;
    if (amount > this.level) {
      this.level = 0;
    } else {
      this.level -= amount;
    }
    return this.level;
  }
}

export function test_class_invariant_methods(): i32 {
  let t = new BoundedTank(5, 10);
  if (t.fill(3) != 8) return 1;
  if (t.fill(20) != 10) return 2;
  if (t.drain(4) != 6) return 3;
  if (t.drain(50) != 0) return 4;
  return 0;
}
