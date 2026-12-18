// SPDX-License-Identifier: AGPL-3.0-or-later
export function test_casts(): i32 {
  let a: i32 = 300;
  let b: u8 = a as u8;
  if ((b as i32) != 44) return 1;
  let c: i64 = a as i64;
  if (c != 300) return 2;
  let d: f64 = a as f64;
  if (d != 300.0) return 3;
  return 0;
}
