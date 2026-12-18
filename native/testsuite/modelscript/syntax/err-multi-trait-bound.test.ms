// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: does not implement trait bound 'HasB'

interface HasA {
  getA(): i32;
}

interface HasB {
  getB(): i32;
}

struct OnlyA implements HasA {
  a: i32;
  getA(): i32 { return this.a; }
}

function requireBoth<T: HasA + HasB>(x: T): i32 {
  return x.getA() + x.getB();
}

export function main(): i32 {
  let v = OnlyA { a: 1 };
  return requireBoth<OnlyA>(v);
}
