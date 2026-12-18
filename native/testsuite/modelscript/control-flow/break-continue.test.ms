// SPDX-License-Identifier: AGPL-3.0-or-later
export function test_break_continue(): i32 {
  let s: i32 = 0;
  for (let i: i32 = 0; i < 100; i += 1) {
    if (i == 7) break;
    if ((i & 1) == 1) continue;
    s += i;
  }
  if (s != 12) return 1;
  return 0;
}
