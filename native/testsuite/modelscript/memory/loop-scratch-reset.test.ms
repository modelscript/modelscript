// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase E3: Per-iteration loop scratch reclamation (`scratchMarkPool` + `defer scratchResetPool`).
// Verifies O(1) bounded scratch memory across 5,000 iterations of `while` and `for` loops
// allocating 2 KiB temporary `ByteBuffer` and scratch buffers, while preserving soundness
// when a loop allocation escapes into an outer variable.
import {
  alloc,
  arenaAllocatedBytes,
  arenaInit,
  scratchMarkPool,
} from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";

@alloc(ManualScratch)
export function test_while_loop_scratch_reset_o1(): i32 {
  arenaInit(4);
  let arenaBefore = arenaAllocatedBytes();
  let firstMark0: usize = 0;
  let firstMark1: usize = 0;
  let lastMark0: usize = 0;
  let lastMark1: usize = 0;
  let acc: i32 = 0;

  let i: i32 = 0;
  while (i < 5000) {
    let m0 = scratchMarkPool(0);
    let m1 = scratchMarkPool(1);
    if (i == 0) {
      firstMark0 = m0;
      firstMark1 = m1;
    }
    if (i == 4999) {
      lastMark0 = m0;
      lastMark1 = m1;
    }
    // 2 KiB temporary ByteBuffer + 8 KiB temporary scratch buffer (> 4 KiB stack cutoff)
    let b = new ByteBuffer(2048);
    b.writeString("iter=" as u8*);
    b.writeDecimalI32(i);

    unsafe {
      let tmp = alloc(8192) as u8*;
      tmp[0] = (i & 255) as u8;
      tmp[8191] = ((i + 1) & 255) as u8;
      acc += (b.len as i32) + (tmp[0] as i32);
    }

    i += 1;
  }

  let arenaAfter = arenaAllocatedBytes();
  if (arenaAfter != arenaBefore) return 1;
  if (firstMark0 != lastMark0) return 2;
  if (firstMark1 != lastMark1) return 3;
  if (acc <= 0) return 4;
  return 0;
}

@alloc(ManualScratch)
export function test_for_loop_scratch_reset_and_outer_escape_soundness(): i32 {
  arenaInit(4);
  let firstMark0: usize = 0;
  let firstMark1: usize = 0;
  let lastMark0: usize = 0;
  let lastMark1: usize = 0;
  let sum: i32 = 0;

  for (let i: i32 = 0; i < 5000; i += 1) {
    let m0 = scratchMarkPool(0);
    let m1 = scratchMarkPool(1);
    if (i == 0) {
      firstMark0 = m0;
      firstMark1 = m1;
    }
    if (i == 4999) {
      lastMark0 = m0;
      lastMark1 = m1;
    }
    let b = new ByteBuffer(2048);
    b.writeDecimalI32(i);
    sum += b.len as i32;
  }
  if (firstMark0 != lastMark0) return 10;
  if (firstMark1 != lastMark1) return 11;
  if (sum <= 0) return 12;

  // Soundness: an allocation escaping the loop into an outer variable must remain intact!
  let escaped: u8* = 0 as u8*;
  let k: i32 = 0;
  while (k < 4) {
    unsafe {
      let buf = alloc(64) as u8*;
      buf[0] = (65 + k) as u8;
      buf[1] = (97 + k) as u8;
      escaped = buf;
    }
    k += 1;
  }
  if (escaped == (0 as u8*)) return 13;
  unsafe {
    if (escaped[0] != 68u8 || escaped[1] != 100u8) return 14;
  }
  return 0;
}
