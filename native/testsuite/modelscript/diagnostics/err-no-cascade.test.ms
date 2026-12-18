// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: Undefined identifier

export function test_main(): i32 {
  let x: i32 = unknownVar + 10;
  let y: i32 = x * 2;
  return y;
}
