// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --check-threads --shared-memory
// expect-error: data race in 'parFor'
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { parFor } from "@modelscript/std/sync/par";

export function test_bad_parfor(): i32 {
  arenaInit(16);
  let outPtr: i32* = 0 as i32*;
  unsafe {
    outPtr = alloc(16) as i32*;
  }
  parFor(0, 8, (i: isize): void => {
    unsafe {
      outPtr[0] = i as i32;
    }
  });
  return 0;
}
