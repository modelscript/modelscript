// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: cannot cast nullable type to non-nullable type with 'as'
class Foo {
  x: i32;
  constructor(x: i32) {
    this.x = x;
  }
}

export function main(): i32 {
  let opt: Foo? = new Foo(5);
  let f: Foo = opt as Foo;
  return f.x;
}
