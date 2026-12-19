// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc } from "@modelscript/std/mem/arena";

interface BoundedCounter {
  require {
    val >= 0;
  }

  get(): i32
    ensure {
      result >= 0;
    };

  add(delta: i32): i32
    require {
      delta >= 0;
    }
    ensure {
      result >= old(this.get());
    };
}

class MyCounter implements BoundedCounter {
  val: i32;

  constructor(v: i32) {
    this.val = v;
  }

  get(): i32 {
    return this.val;
  }

  add(d: i32): i32 {
    this.val += d;
    return this.val;
  }
}

export function test_interface_contract_inherit(): i32 {
  let c = new MyCounter(5);
  if (c.get() != 5) return 1;
  if (c.add(7) != 12) return 2;
  if (c.get() != 12) return 3;
  return 0;
}
