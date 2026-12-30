// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --check-threads --shared-memory
// Phase 6 test: `parFor` with disjoint affine index writes compiles cleanly and computes exact results.
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { parFor } from "@modelscript/std/sync/par";

export function test_parfor_disjoint_slices(): i32 {
  arenaInit(16);
  let outPtr: i32* = 0 as i32*;
  unsafe {
    outPtr = alloc(64 * 4) as i32*;
  }
  parFor(0, 16, (i: isize): void => {
    let j: isize = 0;
    while (j < 4) {
      unsafe {
        outPtr[i * 4 + j] = (i * 4 + j) as i32;
      }
      j += 1;
    }
  });
  let sum = 0;
  let k = 0;
  while (k < 64) {
    unsafe {
      sum += outPtr[k];
    }
    k += 1;
  }
  // sum_{k=0}^{63} k = 63 * 64 / 2 = 2016
  if (sum != 2016) return 1;
  return 0;
}
