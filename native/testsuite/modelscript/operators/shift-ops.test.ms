// SPDX-License-Identifier: AGPL-3.0-or-later
export function test_shift(): i32 {
  if ((1 << 5) != 32) return 1;
  if ((256 >> 4) != 16) return 2;
  if ((-16 >> 2) != -4) return 3;
  return 0;
}
