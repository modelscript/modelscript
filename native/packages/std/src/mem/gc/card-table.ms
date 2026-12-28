// SPDX-License-Identifier: AGPL-3.0-or-later
// 512 B card table for old->young generational write barriers and remembered-set scanning.
// Dynamically sized over the managed old-gen heap range and backed by `memory.grow`.
// Publishes its base pointer in low-memory slot `GC_CARD_TABLE_PTR_ADDR` (568).

import { copyBytes } from "@modelscript/std/mem/bytes";
import {
  GC_CARD_TABLE_PTR_ADDR,
  GC_FLAG_OLD,
  acquireGcLock,
  gcGrowPagesUnlocked,
  gcObjFlags,
  gcPagesForBytes,
  releaseGcLock,
} from "./tlab";

export const GC_CARD_SHIFT: i32 = 9;
export const GC_CARD_SIZE: usize = 512;
const GC_CARD_MASK: usize = 511;
const GC_CARD_CLEAN: u8 = 0u8;
const GC_CARD_DIRTY: u8 = 1u8;

// Default initial card table allocation: 1 WASM page (65,536 cards = covers 32 MB of heap).
const GC_CARD_MIN_PAGES: i32 = 1;

let gCardArray: usize = 0;
let gCardCap: usize = 0;
let gCardHeapBase: usize = 0;
let gCardHeapEnd: usize = 0;

function publishCardTableBase(ptr: usize): void {
  unsafe {
    (GC_CARD_TABLE_PTR_ADDR as usize*)[0] = ptr;
  }
}

export function gcCardTableBase(): usize {
  return gCardArray;
}

export function gcCardTableHeapBase(): usize {
  return gCardHeapBase;
}

export function gcCardTableHeapEnd(): usize {
  return gCardHeapEnd;
}

export function gcCardTableLen(): usize {
  if (gCardHeapEnd <= gCardHeapBase) return 0;
  return (gCardHeapEnd - gCardHeapBase) >> 9;
}

export function gcCardTableInit(initialHeapBase: usize, initialHeapSize: usize): void {
  acquireGcLock();
  let alignedBase = initialHeapBase & ~GC_CARD_MASK;
  let rawEnd = initialHeapBase + initialHeapSize;
  if (rawEnd < initialHeapBase) rawEnd = ~GC_CARD_MASK;
  let alignedEnd = (rawEnd + GC_CARD_MASK) & ~GC_CARD_MASK;
  if (alignedEnd < alignedBase) alignedEnd = alignedBase;

  let neededCards = (alignedEnd - alignedBase) >> 9;
  let pages = gcPagesForBytes(neededCards);
  if (pages < GC_CARD_MIN_PAGES) pages = GC_CARD_MIN_PAGES;

  let buf = gcGrowPagesUnlocked(pages);
  if (buf != 0) {
    gCardArray = buf;
    gCardCap = (pages as usize) << 16;
    gCardHeapBase = alignedBase;
    gCardHeapEnd = alignedEnd;
    publishCardTableBase(buf);
  }
  releaseGcLock();
}

// Ensures the card table covers `[addr, addr + size)`.
// Safe to call when `memory.grow` expands the managed old-gen heap.
export function gcCardTableEnsure(addr: usize, size: usize): bool {
  if (size == 0) return true;
  let reqBase = addr & ~GC_CARD_MASK;
  let rawEnd = addr + size;
  if (rawEnd < addr) return false;
  let reqEnd = (rawEnd + GC_CARD_MASK) & ~GC_CARD_MASK;

  acquireGcLock();
  if (gCardArray == 0) {
    let neededCards = (reqEnd - reqBase) >> 9;
    let pages = gcPagesForBytes(neededCards);
    if (pages < GC_CARD_MIN_PAGES) pages = GC_CARD_MIN_PAGES;
    let buf = gcGrowPagesUnlocked(pages);
    if (buf == 0) {
      releaseGcLock();
      return false;
    }
    gCardArray = buf;
    gCardCap = (pages as usize) << 16;
    gCardHeapBase = reqBase;
    gCardHeapEnd = reqEnd;
    publishCardTableBase(buf);
    releaseGcLock();
    return true;
  }

  // Fast path: already inside covered range.
  if (reqBase >= gCardHeapBase && reqEnd <= gCardHeapEnd) {
    releaseGcLock();
    return true;
  }

  let newBase = reqBase if reqBase < gCardHeapBase else gCardHeapBase;
  let newEnd = reqEnd if reqEnd > gCardHeapEnd else gCardHeapEnd;
  let newCards = (newEnd - newBase) >> 9;

  // In-place forward extend when base is unchanged and capacity suffices.
  if (newBase == gCardHeapBase && newCards <= gCardCap) {
    gCardHeapEnd = newEnd;
    releaseGcLock();
    return true;
  }

  // Reallocate a larger card array (2x growth floor) and preserve existing dirty bytes.
  let allocCards = newCards;
  if (gCardCap > 0 && allocCards < gCardCap * 2) {
    allocCards = gCardCap * 2;
  }
  let pages = gcPagesForBytes(allocCards);
  if (pages < GC_CARD_MIN_PAGES) pages = GC_CARD_MIN_PAGES;
  let newBuf = gcGrowPagesUnlocked(pages);
  if (newBuf == 0) {
    releaseGcLock();
    return false;
  }

  let oldCards = (gCardHeapEnd - gCardHeapBase) >> 9;
  if (oldCards > 0) {
    let dstOff = (gCardHeapBase - newBase) >> 9;
    copyBytes(newBuf + dstOff, gCardArray, oldCards);
  }
  gCardArray = newBuf;
  gCardCap = (pages as usize) << 16;
  gCardHeapBase = newBase;
  gCardHeapEnd = newEnd;
  publishCardTableBase(newBuf);
  releaseGcLock();
  return true;
}

export function gcCardTableMark(obj: usize): void {
  if (obj == 0 || gCardArray == 0) return;
  if (obj < gCardHeapBase || obj >= gCardHeapEnd) {
    if (!gcCardTableEnsure(obj, GC_CARD_SIZE)) return;
  }
  let idx = (obj - gCardHeapBase) >> 9;
  if (idx >= gCardCap) return;
  unsafe {
    (gCardArray as u8*)[idx] = GC_CARD_DIRTY;
  }
}

export function gcCardTableClearIndex(idx: usize): void {
  if (gCardArray == 0 || idx >= gCardCap) return;
  unsafe {
    (gCardArray as u8*)[idx] = GC_CARD_CLEAN;
  }
}

export function gcCardTableIsDirtyIndex(idx: usize): bool {
  if (gCardArray == 0 || idx >= gCardCap) return false;
  unsafe {
    return (gCardArray as u8*)[idx] != GC_CARD_CLEAN;
  }
}

export function gcCardTableIsDirty(obj: usize): bool {
  if (obj == 0 || gCardArray == 0) return false;
  if (obj < gCardHeapBase || obj >= gCardHeapEnd) return false;
  let idx = (obj - gCardHeapBase) >> 9;
  if (idx >= gCardCap) return false;
  unsafe {
    return (gCardArray as u8*)[idx] != GC_CARD_CLEAN;
  }
}

// Generational write barrier: marks card dirty when storing a non-null ref into an old-gen object.
export function gcWriteBarrier(obj: usize, val: usize): void {
  if (obj == 0 || val == 0) return;
  if ((gcObjFlags(obj) & GC_FLAG_OLD) == 0u8) return;
  gcCardTableMark(obj);
}

export function gcClearCards(): void {
  if (gCardArray == 0) return;
  let count = gcCardTableLen();
  if (count == 0) return;
  unsafe {
    let cards = gCardArray as u8*;
    for (let i: usize = 0; i < count; i += 1) {
      cards[i] = GC_CARD_CLEAN;
    }
  }
}

// Invokes `visitor(cardStartAddr)` for every dirty card and returns the number of dirty cards visited.
// Leaves clearing policy to the caller so cards retaining old->young refs stay dirty.
export function gcScanDirtyCards(visitor: usize): i32 {
  if (gCardArray == 0 || visitor == 0) return 0;
  let count = gcCardTableLen();
  let visited: i32 = 0;
  unsafe {
    let cards = gCardArray as u8*;
    for (let i: usize = 0; i < count; i += 1) {
      if (cards[i] != GC_CARD_CLEAN) {
        let cardStart = gCardHeapBase + (i << 9);
        callIndirect1(visitor, cardStart);
        visited += 1;
      }
    }
  }
  return visited;
}

export function gcDirtyCardCount(): i32 {
  if (gCardArray == 0) return 0;
  let count = gcCardTableLen();
  let dirty: i32 = 0;
  unsafe {
    let cards = gCardArray as u8*;
    for (let i: usize = 0; i < count; i += 1) {
      if (cards[i] != GC_CARD_CLEAN) dirty += 1;
    }
  }
  return dirty;
}
