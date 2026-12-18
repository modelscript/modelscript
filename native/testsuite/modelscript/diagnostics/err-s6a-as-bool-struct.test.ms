// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: Type mismatch
class Foo {
  x: i32;
  constructor(x: i32) {
    this.x = x;
  }
}

export function main(): i32 {
  let b: bool = true;
  let f = b as Foo;
  return f.x;
}
