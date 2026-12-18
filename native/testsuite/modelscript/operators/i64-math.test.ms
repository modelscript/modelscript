// SPDX-License-Identifier: AGPL-3.0-or-later
export function test_i64(): i32 {
  let a: i64 = 3000000000;
  let b: i64 = a * 2;
  if (b != 6000000000) return 1;
  if ((b >> 1) != a) return 2;
  return 0;
}
