// SPDX-License-Identifier: AGPL-3.0-or-later
type Count = i32;
export function test_alias(): i32 {
  let c: Count = 7;
  let d: i32 = c + 1;
  if (d != 8) return 1;
  return 0;
}
