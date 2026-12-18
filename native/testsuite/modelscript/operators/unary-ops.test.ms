// SPDX-License-Identifier: AGPL-3.0-or-later
export function test_unary(): i32 {
  let a: i32 = 5;
  if (-a != -5) return 1;
  if (!(a == 6) == false) return 2;
  if (-(-a) != 5) return 3;
  return 0;
}
