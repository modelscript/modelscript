// SPDX-License-Identifier: AGPL-3.0-or-later
export function test_literals(): i32 {
  if (0xFF != 255) return 1;
  if (0b1010 != 10) return 2;
  if (1_000 != 1000) return 3;
  return 0;
}
