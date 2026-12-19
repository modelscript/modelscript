// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: cannot assign to readonly field

class Config {
  readonly port: i32;
  constructor(port: i32) {
    this.port = port;
  }
}

export function test_main(): i32 {
  let c = new Config(8080);
  c.port = 9090;
  return c.port;
}
