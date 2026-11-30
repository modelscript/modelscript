// SPDX-License-Identifier: AGPL-3.0-or-later

import { arena_alloc, scratchPush, scratchPop } from "./arena";

// Interval-graph greedy-by-size memory planner for WebGPU activation buffers.

/**
 * Plans byte offsets for `tensorCount` activation tensors over inclusive lifetimes [birth, death].
 * Reuses freed byte intervals across non-overlapping lifetimes to minimize peak VRAM.
 * Returns total peak bytes required.
 */
export function slm_plan_activation_buffers(
  tensorCount: i32,
  birthPtr: usize,
  deathPtr: usize,
  sizesPtr: usize,
  align: i32,
  outOffsetsPtr: usize
): i32 {
  if (tensorCount <= 0) return 0;

  const effAlign: i32 = align <= 0 ? 1 : align;

  scratchPush();
  const orderPtr: usize = arena_alloc((tensorCount as usize) << 2, 4);
  const alignedSizesPtr: usize = arena_alloc((tensorCount as usize) << 2, 4);
  const placedPtr: usize = arena_alloc(tensorCount as usize, 1);

  if (orderPtr == 0 || alignedSizesPtr == 0 || placedPtr == 0) {
    scratchPop();
    return 0;
  }

  for (let i: i32 = 0; i < tensorCount; i++) {
    const rawSize: i32 = load<i32>(sizesPtr + ((i as usize) << 2));
    const alignedSize: i32 = rawSize <= 0 ? 0 : ((rawSize + effAlign - 1) / effAlign) * effAlign;
    store<i32>(alignedSizesPtr + ((i as usize) << 2), alignedSize);
    store<i32>(orderPtr + ((i as usize) << 2), i);
    store<u8>(placedPtr + (i as usize), 0);
    store<i32>(outOffsetsPtr + ((i as usize) << 2), 0);
  }

  // Insertion sort by descending aligned size, tie-breaking by earlier birth
  for (let i: i32 = 1; i < tensorCount; i++) {
    const keyIdx: i32 = load<i32>(orderPtr + ((i as usize) << 2));
    const keySize: i32 = load<i32>(alignedSizesPtr + ((keyIdx as usize) << 2));
    const keyBirth: i32 = load<i32>(birthPtr + ((keyIdx as usize) << 2));
    let j: i32 = i - 1;
    while (j >= 0) {
      const curIdx: i32 = load<i32>(orderPtr + ((j as usize) << 2));
      const curSize: i32 = load<i32>(alignedSizesPtr + ((curIdx as usize) << 2));
      const curBirth: i32 = load<i32>(birthPtr + ((curIdx as usize) << 2));
      if (curSize < keySize || (curSize == keySize && curBirth > keyBirth)) {
        store<i32>(orderPtr + (((j + 1) as usize) << 2), curIdx);
        j--;
      } else {
        break;
      }
    }
    store<i32>(orderPtr + (((j + 1) as usize) << 2), keyIdx);
  }

  let peakBytes: i32 = 0;

  for (let step: i32 = 0; step < tensorCount; step++) {
    const idx: i32 = load<i32>(orderPtr + ((step as usize) << 2));
    const size: i32 = load<i32>(alignedSizesPtr + ((idx as usize) << 2));
    if (size <= 0) {
      store<i32>(outOffsetsPtr + ((idx as usize) << 2), 0);
      store<u8>(placedPtr + (idx as usize), 1);
      continue;
    }

    const b1: i32 = load<i32>(birthPtr + ((idx as usize) << 2));
    const d1: i32 = load<i32>(deathPtr + ((idx as usize) << 2));

    // Find lowest non-overlapping byte offset: candidate is either 0 or end of an overlapping tensor.
    let bestOffset: i32 = 0x7FFFFFFF;

    // Test candidate 0 first, then end of each already-placed overlapping tensor.
    for (let candStep: i32 = -1; candStep < step; candStep++) {
      let cand: i32 = 0;
      if (candStep >= 0) {
        const j: i32 = load<i32>(orderPtr + ((candStep as usize) << 2));
        const jSize: i32 = load<i32>(alignedSizesPtr + ((j as usize) << 2));
        if (jSize <= 0) continue;
        const b2: i32 = load<i32>(birthPtr + ((j as usize) << 2));
        const d2: i32 = load<i32>(deathPtr + ((j as usize) << 2));
        if (b1 > d2 || b2 > d1) continue;
        const jOff: i32 = load<i32>(outOffsetsPtr + ((j as usize) << 2));
        cand = jOff + jSize;
      }

      if (cand >= bestOffset) continue;

      let conflict: bool = false;
      const candEnd: i32 = cand + size;
      for (let kStep: i32 = 0; kStep < step; kStep++) {
        const k: i32 = load<i32>(orderPtr + ((kStep as usize) << 2));
        const kSize: i32 = load<i32>(alignedSizesPtr + ((k as usize) << 2));
        if (kSize <= 0) continue;
        const bK: i32 = load<i32>(birthPtr + ((k as usize) << 2));
        const dK: i32 = load<i32>(deathPtr + ((k as usize) << 2));
        if (b1 > dK || bK > d1) continue;

        const kOff: i32 = load<i32>(outOffsetsPtr + ((k as usize) << 2));
        const kEnd: i32 = kOff + kSize;
        if (cand < kEnd && kOff < candEnd) {
          conflict = true;
          break;
        }
      }

      if (!conflict) {
        bestOffset = cand;
      }
    }

    if (bestOffset == 0x7FFFFFFF) bestOffset = peakBytes;
    store<i32>(outOffsetsPtr + ((idx as usize) << 2), bestOffset);
    store<u8>(placedPtr + (idx as usize), 1);

    const endByte: i32 = bestOffset + size;
    if (endByte > peakBytes) {
      peakBytes = endByte;
    }
  }

  scratchPop();
  return peakBytes;
}
