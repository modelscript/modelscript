// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --shared-memory
// Wave C E2E test: Octagon `parFor` disjointness proofs on affine index expressions
// (`a[i]` and interleaved `pairs[2*i]` / `pairs[2*i+1]`).
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { parFor } from "@modelscript/std/sync/par";

export function test_wave_c_octagon_parfor(): i32 {
  arenaInit(16);

  let singles: i32* = 0 as i32*;
  let pairs: i32* = 0 as i32*;
  unsafe {
    singles = alloc(32 * 4) as i32*;
    pairs = alloc(64 * 4) as i32*;
  }

  parFor(0, 32, (i: isize): void => {
    unsafe {
      singles[i] = (i * 2) as i32;
    }
  });

  parFor(0, 32, (i: isize): void => {
    unsafe {
      pairs[2 * i] = i as i32;
      pairs[2 * i + 1] = (100 + i) as i32;
    }
  });

  let singleSum = 0;
  let pairSum = 0;
  let k = 0;
  while (k < 32) {
    unsafe {
      singleSum += singles[k];
      pairSum += pairs[2 * k] + pairs[2 * k + 1];
    }
    k += 1;
  }

  // sum_{k=0}^{31} 2k = 31 * 32 = 992
  if (singleSum != 992) return 1;
  // sum_{k=0}^{31} (2k + 100) = 992 + 3200 = 4192
  if (pairSum != 4192) return 2;
  return 0;
}
