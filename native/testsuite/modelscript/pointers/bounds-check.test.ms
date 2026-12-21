// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --check-bounds
// expect-trap
import { alloc, arenaInit } from "@modelscript/std/mem/arena";

export function test_oob_slice_traps(): i32 {
  arenaInit(4);
  let out: i32 = 0;
  unsafe {
    let s: i32[] = alloc(16) as i32[];
    s.data = alloc(12) as i32*;
    s.len = 3;
    s[0] = 10;
    s[1] = 20;
    s[2] = 30;
    out = s[5];
  }
  return out;
}
