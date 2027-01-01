// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: flexible array member must be the last field of a struct

struct BadPacket {
  payload: u8[...];
  tail: u32;
}

export function test_err_fam_not_last(): i32 {
  return 0;
}
