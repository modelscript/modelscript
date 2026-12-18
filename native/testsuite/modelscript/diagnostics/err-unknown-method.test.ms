// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: err-unknown-method.test.ms:
class Foo {
  x: i32;
}

export function main(): i32 {
  let f = Foo { x: 1 };
  return f.doesNotExist();
}
