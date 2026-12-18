// SPDX-License-Identifier: AGPL-3.0-or-later
export function test_while(): i32 {
  let i: i32 = 0;
  let s: i32 = 0;
  while (i < 5) { s += i; i += 1; }
  if (s != 10) return 1;
  return 0;
}
