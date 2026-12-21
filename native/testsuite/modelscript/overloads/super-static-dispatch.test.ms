// SPDX-License-Identifier: AGPL-3.0-or-later
// `super.m(...)` statically dispatches to the parent class's matching overload.
import { alloc } from "@modelscript/std/mem/arena";

class Base {
  v: i32;
  constructor(v: i32) { this.v = v; }

  calc(x: i32): i32 { return this.v + x; }
  calc(x: i32, y: i32): i32 { return this.v + x + y; }
}

class Child extends Base {
  constructor(v: i32) { super(v); }

  override calc(x: i32): i32 {
    return super.calc(x) * 2;
  }

  override calc(x: i32, y: i32): i32 {
    return super.calc(x, y) + 100;
  }
}

export function test_super_static_dispatch(): i32 {
  let c: Base = new Child(10);
  if (c.calc(5) != 30) return 1;
  if (c.calc(5, 6) != 121) return 2;
  return 0;
}
