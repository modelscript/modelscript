// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: Type mismatch
class Foo {
  x: i32;
  constructor(x: i32) {
    this.x = x;
  }
}

export function main(): i32 {
  let addr: usize = 1234;
  let f: Foo = addr;
  return f.x;
}
