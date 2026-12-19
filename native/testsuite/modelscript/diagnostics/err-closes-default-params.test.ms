// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: must take no parameters
class BadClose {
  id: i32;
  @closes("default")
  closeWithCode(code: i32): void {
    this.id = code;
  }
}

export function main(): i32 {
  let c = new BadClose { id: 1 };
  return c.id;
}
