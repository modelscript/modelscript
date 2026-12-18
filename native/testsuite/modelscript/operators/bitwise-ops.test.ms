// SPDX-License-Identifier: AGPL-3.0-or-later
export function test_bitwise(): i32 {
  if ((0xF0 & 0x3C) != 0x30) return 1;
  if ((0xF0 | 0x0F) != 0xFF) return 2;
  if ((0xFF ^ 0x0F) != 0xF0) return 3;
  if ((~0) != -1) return 4;
  return 0;
}
