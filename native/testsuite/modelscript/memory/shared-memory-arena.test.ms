// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --shared-memory
// Verifies thread-safe linear-memory arena & dual scratch pools under `--shared-memory`,
// including multi-page `memory.grow` under the atomic grow lock, zero-init, mark/reset,
// chunk reuse, and pool isolation between Pool 0, Pool 1, and persistent arena.
import {
  alloc,
  allocAligned,
  allocInPool,
  allocInPoolUninit,
  allocUninit,
  arenaAllocatedBytes,
  arenaInit,
  arenaMark,
  arenaReset,
  arenaThreadInit,
  scratchAlloc,
  scratchAllocPool,
  scratchAllocPoolUninit,
  scratchAllocUninit,
  scratchAllocatedBytes,
  scratchMark,
  scratchMarkPool,
  scratchReset,
  scratchResetPool,
} from "@modelscript/std/mem/arena";

let gArenaEscape: usize = 0;

function fillPattern(ptr: usize, count: i32, seed: i32): void {
  unsafe {
    let p = ptr as i32*;
    for (let i = 0; i < count; i += 1) {
      p[i] = seed + i * 7;
    }
  }
}

function checkPattern(ptr: usize, count: i32, seed: i32): bool {
  unsafe {
    let p = ptr as i32*;
    for (let i = 0; i < count; i += 1) {
      if (p[i] != seed + i * 7) return false;
    }
    return true;
  }
}

function checkZeroed(ptr: usize, bytes: i32): bool {
  unsafe {
    let p = ptr as u8*;
    for (let i = 0; i < bytes; i += 1) {
      if (p[i] != 0u8) return false;
    }
    return true;
  }
}

export function test_shared_arena_basic_and_mark_reset(): i32 {
  if (threadId() < 0) return 1;
  arenaThreadInit(2);
  arenaInit(2); // idempotent after arenaThreadInit

  let beforeBytes = arenaAllocatedBytes();
  let m0 = arenaMark();

  let a = alloc(128);
  gArenaEscape = a;
  if (a == 0) return 2;
  if ((a & 7) != 0) return 3;
  if (!checkZeroed(a, 128)) return 4;
  fillPattern(a, 32, 100);

  let b = allocUninit(256);
  gArenaEscape = b;
  if (b == 0 || b < a + 128) return 5;
  fillPattern(b, 64, 5000);

  // Verify `a` was not corrupted by `b`.
  if (!checkPattern(a, 32, 100)) return 6;
  if (!checkPattern(b, 64, 5000)) return 7;

  let afterBytes = arenaAllocatedBytes();
  if (afterBytes < beforeBytes + 384) return 8;

  // Aligned allocation (64-byte alignment)
  let aligned = allocAligned(96, 64);
  gArenaEscape = aligned;
  if ((aligned & 63) != 0) return 9;
  fillPattern(aligned, 24, 9000);
  if (!checkPattern(aligned, 24, 9000)) return 10;

  // Mark & reset rewinds offset to m0
  arenaReset(m0);
  let m1 = arenaMark();
  if (m1 != m0) return 11;

  // Re-allocation after reset must still be zero-initialized for `alloc`
  let c = alloc(128);
  gArenaEscape = c;
  if (c != a) return 12;
  if (!checkZeroed(c, 128)) return 13;
  return 0;
}

@alloc(ManualScratch)
export function test_shared_dual_scratch_pools(): i32 {
  let m0 = scratchMark();
  let m1 = scratchMarkPool(1);

  let beforeScratch = scratchAllocatedBytes();

  // Allocate from Pool 0 and Pool 1 interleaved
  let p0a = scratchAlloc(256);
  let p1a = scratchAllocPool(1, 256);
  let p0b = scratchAllocUninit(512);
  let p1b = scratchAllocPoolUninit(1, 512);

  if (p0a == 0 || p1a == 0 || p0b == 0 || p1b == 0) return 1;
  if (!checkZeroed(p0a, 256)) return 2;
  if (!checkZeroed(p1a, 256)) return 3;

  fillPattern(p0a, 64, 11);
  fillPattern(p1a, 64, 22);
  fillPattern(p0b, 128, 33);
  fillPattern(p1b, 128, 44);

  if (!checkPattern(p0a, 64, 11)) return 4;
  if (!checkPattern(p1a, 64, 22)) return 5;
  if (!checkPattern(p0b, 128, 33)) return 6;
  if (!checkPattern(p1b, 128, 44)) return 7;

  // Resetting Pool 0 must NOT disturb Pool 1
  scratchReset(m0);
  if (scratchMark() != m0) return 8;
  if (!checkPattern(p1a, 64, 22)) return 9;
  if (!checkPattern(p1b, 128, 44)) return 10;

  // Allocate via allocInPool / allocInPoolUninit into Pool 0 & Pool 1
  let p0c = allocInPool(0, 128);
  let p1c = allocInPoolUninit(1, 128);
  if (!checkZeroed(p0c, 128)) return 11;
  fillPattern(p0c, 32, 77);
  fillPattern(p1c, 32, 88);
  if (!checkPattern(p0c, 32, 77)) return 12;
  if (!checkPattern(p1c, 32, 88)) return 13;
  if (!checkPattern(p1a, 64, 22)) return 14;

  if (scratchAllocatedBytes() < beforeScratch + 1536) return 15;

  scratchReset(m0);
  scratchResetPool(1, m1);
  if (scratchMark() != m0) return 16;
  if (scratchMarkPool(1) != m1) return 17;
  return 0;
}

@alloc(ManualScratch)
export function test_shared_multipage_growth_and_chunk_reuse(): i32 {
  let aMark = arenaMark();
  let sMark = scratchMark();

  // Force multiple multi-page `memory.grow` calls interleaved between arena and scratch
  // (each allocation > 1 WASM page = 65536 bytes).
  let a1 = alloc(80000);
  gArenaEscape = a1;
  let s1 = scratchAlloc(80000);
  let a2 = alloc(96000);
  gArenaEscape = a2;
  let s2 = scratchAllocPool(1, 80000);

  if (a1 == 0 || s1 == 0 || a2 == 0 || s2 == 0) return 1;
  if (!checkZeroed(a1, 1024)) return 2;
  if (!checkZeroed(s1, 1024)) return 3;
  if (!checkZeroed(a2, 1024)) return 4;
  if (!checkZeroed(s2, 1024)) return 5;

  // Write distinct patterns into each multi-page buffer
  fillPattern(a1, 20000, 100000);
  fillPattern(s1, 20000, 200000);
  fillPattern(a2, 24000, 300000);
  fillPattern(s2, 20000, 400000);

  // Verify no overlap / corruption across all four buffers
  if (!checkPattern(a1, 20000, 100000)) return 6;
  if (!checkPattern(s1, 20000, 200000)) return 7;
  if (!checkPattern(a2, 24000, 300000)) return 8;
  if (!checkPattern(s2, 20000, 400000)) return 9;

  // Reset scratch pool 0 across chunks and re-allocate to exercise free-chunk reuse
  scratchReset(sMark);
  let s3 = scratchAlloc(80000);
  if (!checkZeroed(s3, 1024)) return 10;
  fillPattern(s3, 20000, 500000);
  if (!checkPattern(s3, 20000, 500000)) return 11;
  // Arena & Pool 1 buffers must remain intact
  if (!checkPattern(a1, 20000, 100000)) return 12;
  if (!checkPattern(a2, 24000, 300000)) return 13;
  if (!checkPattern(s2, 20000, 400000)) return 14;

  scratchReset(sMark);
  arenaReset(aMark);
  return 0;
}
