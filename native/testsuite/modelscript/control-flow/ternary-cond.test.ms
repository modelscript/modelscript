// SPDX-License-Identifier: AGPL-3.0-or-later
export function test_cond(): i32 {
  let a: i32 = 7;
  let b: i32 = 10 if a > 5 else 20;
  if (b != 10) return 1;
  let c: i32 = 10 if a < 5 else 20;
  if (c != 20) return 2;
  return 0;
}
