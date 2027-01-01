// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: overlapping bitfield range

struct BadBits {
  raw: u32 {
    a: u8[0..8];
    b: u8[4..12];
  };
}

export function test_err_bitfield_overlap(): i32 {
  return 0;
}
