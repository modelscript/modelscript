// SPDX-License-Identifier: AGPL-3.0-or-later
// Regression test for trailing-comma slice expressions (`a[1:3,]` and `a[0:4:2,]`).

export function test_trailing_comma_slice(): i32 {
  let arr = [10, 20, 30, 40];
  let s = arr[1:3,];
  if (s[0] != 20) return 1;
  if (s[1] != 30) return 2;

  let s2 = arr[0:4:2,];
  unsafe {
    if (s2[0] != 10) return 3;
    if (s2[1] != 30) return 4;
  }

  return 0;
}
