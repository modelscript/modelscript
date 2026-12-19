// SPDX-License-Identifier: AGPL-3.0-or-later
// Tests `async` methods on `struct`, `class`, and `extend`,
// awaiting another `async` method via `this.other()`, manual `poll()`, and `.blockOn()`.

struct PendingTick {
  remaining: i32;
  __result: i32;

  poll(): bool {
    if (this.remaining > 0) {
      this.remaining -= 1;
      return false;
    }
    return true;
  }
}

struct Calc {
  base: i32;

  async addScaled(x: i32): i32 {
    let v = await PendingTick { remaining: 1, __result: this.base + x * 2 };
    return v;
  }

  async compute(x: i32): i32 {
    let first = await this.addScaled(x);
    let second = await this.addScaled(first);
    return second + this.base;
  }
}

extend Calc {
  async bonus(x: i32): i32 {
    let v = await this.addScaled(x);
    return v + 100;
  }
}

class Accumulator {
  offset: i32;

  constructor(offset: i32) {
    this.offset = offset;
  }

  async fetchPart(n: i32): i32 {
    let v = await PendingTick { remaining: 1, __result: n + this.offset };
    return v * 2;
  }

  async total(a: i32, b: i32): i32 {
    let p1 = await this.fetchPart(a);
    let p2 = await this.fetchPart(b);
    return p1 + p2 + this.offset;
  }
}

async function runFromAsyncFn(acc: Accumulator, x: i32): i32 {
  let c = Calc { base: 3 };
  let r1 = await c.compute(x);
  let r2 = await acc.total(x, 1);
  return r1 + r2;
}

export function test_struct_async_methods(): i32 {
  // Calc { base: 3 }:
  //   addScaled(5) = 3 + 10 = 13 (yields once)
  //   addScaled(13) = 3 + 26 = 29 (yields once)
  //   compute(5) = 29 + 3 = 32
  let c = Calc { base: 3 };
  let fut = c.compute(5);
  let polls = 0;
  while (!fut.poll()) {
    polls += 1;
  }
  if (polls != 2) return 1;
  if (!fut.__done) return 2;
  if (fut.__result != 32) return 3;

  if (c.compute(5).blockOn() != 32) return 4;
  if (c.bonus(5).blockOn() != 113) return 5;
  return 0;
}

export function test_class_async_methods(): i32 {
  // Accumulator(10):
  //   fetchPart(2) = (2 + 10) * 2 = 24
  //   fetchPart(3) = (3 + 10) * 2 = 26
  //   total(2, 3) = 24 + 26 + 10 = 60
  let acc = new Accumulator(10);
  let fut = acc.total(2, 3);
  let polls = 0;
  while (!fut.poll()) {
    polls += 1;
  }
  if (polls != 2) return 1;
  if (!fut.__done) return 2;
  if (fut.__result != 60) return 3;

  if (acc.total(2, 3).blockOn() != 60) return 4;
  return 0;
}

export function test_await_methods_from_async_fn(): i32 {
  let acc = new Accumulator(4);
  // c.compute(2): addScaled(2)=3+4=7, addScaled(7)=3+14=17, +3 = 20
  // acc.total(2, 1): fetchPart(2)=12, fetchPart(1)=10, +4 = 26
  // sum = 46
  if (runFromAsyncFn(acc, 2).blockOn() != 46) return 1;
  return 0;
}
