// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: cannot assign to const

export function test_main(): i32 {
  const x: i32 = 1;
  x = 2;
  return x;
}
