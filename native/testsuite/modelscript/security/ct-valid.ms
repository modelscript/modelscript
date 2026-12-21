// SPDX-License-Identifier: AGPL-3.0-or-later
// Valid constant-time function using branchless select_ct_i32 and mem_zeroize.

@const_time
export function ct_choose_and_wipe(cond: i32, a: i32, b: i32, buf: u8*, len: i32): i32 {
  let picked = select_ct_i32(cond, a, b);
  unsafe { mem_zeroize(buf, len); }
  return ct_declassify_i32(picked);
}
