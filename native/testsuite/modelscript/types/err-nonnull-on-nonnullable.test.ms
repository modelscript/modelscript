// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: non-nullable

export function test_main(): i32 {
  let x: i32 = 5;
  return x!;
}
