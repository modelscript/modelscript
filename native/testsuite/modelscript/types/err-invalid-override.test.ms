// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: override

class Base {
  greet(): i32 {
    return 1;
  }
}

class Child extends Base {
  override missing(): i32 {
    return 2;
  }
}

export function test_main(): i32 {
  let c = new Child();
  return c.missing();
}
