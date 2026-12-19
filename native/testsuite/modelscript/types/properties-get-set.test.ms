// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave S14 Track 2C: get/set property access lowering on value structs and classes.
import { arenaInit } from "@modelscript/std/mem/arena";

struct Counter {
  raw: i32;

  get value(): i32 {
    return this.raw;
  }

  set value(v: i32): void {
    this.raw = v;
  }

  get doubled(): i32 {
    return this.raw * 2;
  }
}

class Rect {
  w: i32;
  h: i32;

  constructor(w: i32, h: i32) {
    this.w = w;
    this.h = h;
  }

  get width(): i32 {
    return this.w;
  }

  set width(v: i32): void {
    this.w = v;
  }

  get area(): i32 {
    return this.w * this.h;
  }
}

class BoxedRect extends Rect {
  constructor(w: i32, h: i32) {
    super(w, h);
  }
}

export function test_value_struct_get_set(): i32 {
  let c = Counter { raw: 10 };
  if (c.value != 10) return 1;
  if (c.doubled != 20) return 2;

  // Mutates value struct in place via method-call receiver address passing
  c.value = 25;
  if (c.raw != 25) return 3;
  if (c.value != 25) return 4;
  if (c.doubled != 50) return 5;

  // Compound assignment on getter+setter property
  c.value += 5;
  if (c.value != 30) return 6;
  if (c.doubled != 60) return 7;
  return 0;
}

export function test_class_get_set_and_inheritance(): i32 {
  arenaInit(4);
  let r = new Rect(3, 4);
  if (r.width != 3) return 1;
  if (r.area != 12) return 2;

  r.width = 7;
  if (r.width != 7) return 3;
  if (r.area != 28) return 4;

  r.width += 3;
  if (r.width != 10) return 5;
  if (r.area != 40) return 6;

  // Inherited getter/setter on subclass
  let b = new BoxedRect(5, 6);
  if (b.width != 5) return 7;
  if (b.area != 30) return 8;
  b.width = 8;
  if (b.area != 48) return 9;
  return 0;
}
