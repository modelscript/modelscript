// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: cannot assign to const

const G: i32 = 10;

export function test_main(): i32 {
  G += 1;
  return G;
}
