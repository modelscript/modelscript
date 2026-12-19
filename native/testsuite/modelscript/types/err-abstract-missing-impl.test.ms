// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: concrete class must implement abstract method

abstract class Base {
  abstract compute(): i32;
}

class Incomplete extends Base {
  x: i32;
}

export function test_main(): i32 {
  return 0;
}
