// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: super

class Standalone {
  public value(): i32 {
    return super.value();
  }
}

export function test_main(): i32 {
  let s = new Standalone();
  return s.value();
}
