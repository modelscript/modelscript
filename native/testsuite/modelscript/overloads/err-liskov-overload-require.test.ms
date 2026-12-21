// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: cannot strengthen precondition
import { alloc } from "@modelscript/std/mem/arena";

class Base {
  v: i32;
  constructor(v: i32) { this.v = v; }

  process(other: Base): i32 {
    return this.v + other.v;
  }
}

class Sub extends Base {
  constructor(v: i32) { super(v); }

  process(other: Sub): i32 {
    require other.v > 0;
    return this.v + other.v;
  }
}

export function test_err_liskov_overload(): i32 {
  let s = new Sub(1);
  return s.process(s);
}
