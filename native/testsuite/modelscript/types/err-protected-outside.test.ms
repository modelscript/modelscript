// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: private/protected

class BaseSecret {
  protected secret: i32;

  constructor(v: i32) {
    this.secret = v;
  }
}

export function test_main(): i32 {
  let b = new BaseSecret(7);
  return b.secret;
}
