// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: @effects(no_unsafe)
class Foo {
  x: i32;
  constructor(x: i32) {
    this.x = x;
  }
}

@effects(no_unsafe)
function bad(addr: usize): Foo {
  return addr as Foo;
}

export function main(): i32 {
  let f = bad(16);
  return f.x;
}
