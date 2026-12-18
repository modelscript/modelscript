// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: Cannot access private/protected member
class Secret {
  private pin: i32;
  constructor(pin: i32) { this.pin = pin; }
}

export function test_private_field_rejected(): i32 {
  let s = new Secret(1234);
  return s.pin;
}
