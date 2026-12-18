// SPDX-License-Identifier: AGPL-3.0-or-later
export function test_precedence(): i32 {
  if (2 + 3 * 4 != 14) return 1;
  if (10 - 4 - 3 != 3) return 2;
  if (2 * 3 + 4 * 5 != 26) return 3;
  if ((1 | 2 & 3) != 3) return 4;
  if ((100 / 10 / 5) != 2) return 5;
  return 0;
}
