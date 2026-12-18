// SPDX-License-Identifier: AGPL-3.0-or-later
export function test_for(): i32 {
  let s: i32 = 0;
  for (let i: i32 = 1; i <= 4; i += 1) { s += i; }
  if (s != 10) return 1;
  return 0;
}
