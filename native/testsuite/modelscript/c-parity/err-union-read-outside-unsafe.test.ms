// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: reading untagged union field requires an 'unsafe' block

union WordBytes {
  word: u32;
  low: u8;
}

export function test_err_union_read_outside_unsafe(): i32 {
  let wb = WordBytes { word: 42u32 };
  let x = wb.low;
  return x as i32;
}
