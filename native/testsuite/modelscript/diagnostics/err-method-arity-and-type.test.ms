// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: Wrong argument count for 'add'
class Counter {
  val: i32;

  add(delta: i32): i32 {
    this.val += delta;
    return this.val;
  }

  static make(start: i32): Counter {
    return Counter { val: start };
  }
}

export function main(): i32 {
  let c = Counter.make(true);
  let a = c.add(1, 2);
  let b = c.add(false);
  return a + b;
}
