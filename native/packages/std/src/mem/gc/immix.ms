// SPDX-License-Identifier: AGPL-3.0-or-later
// Immix mark-region old generation allocator (32 KB blocks, 128 B lines, 256 lines/block).
// Features free-line hole bump allocation, line+block mark arrays, sweep line reclamation,
// full-block recycling, large-object list with reuse, and opportunistic compaction flags.
// Backed directly by `memory.grow` (zero dependency on `arena.ms`).

import { fillBytes, zeroBytes } from "@modelscript/std/mem/bytes";
import { gcCardTableClearIndex, gcCardTableEnsure, gcCardTableHeapBase, gcCardTableHeapEnd } from "./card-table";
import {
  GC_FLAG_LARGE,
  GC_FLAG_MARKED,
  GC_FLAG_OLD,
  GC_HDR_SIZE,
  GC_TYPE_DEAD,
  acquireGcLock,
  gcAlignPayloadSize,
  gcGrowPagesUnlocked,
  gcObjFlags,
  gcObjInitHeader,
  gcObjSetFlags,
  gcObjSetTypeId,
  gcObjSizeBytes,
  gcObjTypeId,
  gcPagesForBytes,
  gcTypeFinalizer,
  releaseGcLock,
} from "./tlab";

export const IMMIX_BLOCK_SIZE: usize = 32768;
export const IMMIX_BLOCK_MASK: usize = 32767;
export const IMMIX_LINE_SIZE: usize = 128;
export const IMMIX_LINE_SHIFT: i32 = 7;
export const IMMIX_LINES_PER_BLOCK: i32 = 256;
export const IMMIX_HEADER_LINES: i32 = 8;
export const IMMIX_HEADER_SIZE: usize = 1024;
export const IMMIX_LARGE_THRESHOLD: usize = 16384;

// Block flags.
export const IMMIX_BLOCK_MARKED: u8 = 1u8;
export const IMMIX_BLOCK_RECYCLABLE: u8 = 2u8;
export const IMMIX_BLOCK_EVAC_CANDIDATE: u8 = 4u8;
export const IMMIX_BLOCK_LARGE: u8 = 8u8;

// Block states.
const BLK_STATE_FREE: u8 = 0u8;
const BLK_STATE_ACTIVE: u8 = 1u8;
const BLK_STATE_RECYCLABLE: u8 = 2u8;

// Opportunistic evacuation thresholds.
const IMMIX_EVAC_LINE_THRESHOLD: i32 = 128;
const IMMIX_EVAC_HOLE_THRESHOLD: i32 = 4;

// Block header layout (1024 bytes, lines 0..7 of each 32 KB aligned block):
//   0..7:     next (usize)          - list of all allocated regular blocks
//   8..15:    nextFree (usize)      - list of completely empty blocks or recyclable blocks
//   16..19:   liveBytes (u32)       - live bytes measured at last sweep
//   20..21:   markedLines (u16)     - count of marked lines in current mark cycle
//   22:       flags (u8)            - IMMIX_BLOCK_* bitmask
//   23:       state (u8)            - BLK_STATE_*
//   24..27:   cursor (u32)          - bump offset inside current hole
//   28..31:   limit (u32)           - end offset of current hole
//   32..33:   scanLine (u16)        - next line index to search for a free hole
//   34..35:   holeCount (u16)       - number of free holes found at last sweep
//   48..303:  lineMarks[256] (u8)   - 1 if line is marked live during major GC
//   304..559: lineAlloc[256] (u8)   - 1 if line holds allocated object bytes
//   560..815: lineFirstObj[256](u8) - offset within line (0..127) of first obj header, or 0xFF
const BLK_NEXT_OFF: usize = 0;
const BLK_NEXT_FREE_OFF: usize = 8;
const BLK_LIVE_BYTES_OFF: usize = 16;
const BLK_MARKED_LINES_OFF: usize = 20;
const BLK_FLAGS_OFF: usize = 22;
const BLK_STATE_OFF: usize = 23;
const BLK_CURSOR_OFF: usize = 24;
const BLK_LIMIT_OFF: usize = 28;
const BLK_SCAN_LINE_OFF: usize = 32;
const BLK_HOLE_COUNT_OFF: usize = 34;
const BLK_LINE_MARKS_OFF: usize = 48;
const BLK_LINE_ALLOC_OFF: usize = 304;
const BLK_LINE_FIRST_OBJ_OFF: usize = 560;
const NO_FIRST_OBJ: u8 = 0xFFu8;

// Large-object node layout (32 bytes at page base, followed by 8-byte GC header + payload):
//   0..7:   next (usize)
//   8..15:  prev (usize)
//   16..23: totalBytes (usize)
//   24..31: reserved
// Payload pointer is `node + 32 + 8 = node + 40` (8-byte aligned).
const LARGE_NODE_HDR_SIZE: usize = 32;
const LARGE_NEXT_OFF: usize = 0;
const LARGE_PREV_OFF: usize = 8;
const LARGE_SIZE_OFF: usize = 16;

let gBlockList: usize = 0;
let gFreeBlockList: usize = 0;
let gRecycleList: usize = 0;
let gActiveBlock: usize = 0;
let gLargeList: usize = 0;
let gFreeLargeList: usize = 0;
let gOldLiveBytes: usize = 0;
let gEvacCandidateCount: i32 = 0;

function initBlockHeader(blk: usize): void {
  zeroBytes(blk, IMMIX_HEADER_SIZE);
  fillBytes(blk + BLK_LINE_FIRST_OBJ_OFF, NO_FIRST_OBJ, IMMIX_LINES_PER_BLOCK as usize);
  unsafe {
    ((blk + BLK_CURSOR_OFF) as u32*)[0] = IMMIX_HEADER_SIZE as u32;
    ((blk + BLK_LIMIT_OFF) as u32*)[0] = IMMIX_BLOCK_SIZE as u32;
    ((blk + BLK_SCAN_LINE_OFF) as u16*)[0] = IMMIX_HEADER_LINES as u16;
    ((blk + BLK_STATE_OFF) as u8*)[0] = BLK_STATE_ACTIVE;
  }
}

function acquireNewBlock(): usize {
  if (gFreeBlockList != 0) {
    let blk = gFreeBlockList;
    unsafe {
      gFreeBlockList = ((blk + BLK_NEXT_FREE_OFF) as usize*)[0];
    }
    initBlockHeader(blk);
    unsafe {
      ((blk + BLK_NEXT_OFF) as usize*)[0] = gBlockList;
    }
    gBlockList = blk;
    return blk;
  }

  // `memory.grow(1)` yields a 64 KB aligned page = two 32 KB aligned blocks.
  let pageBase = gcGrowPagesUnlocked(1);
  if (pageBase == 0) return 0;

  // Ensure card table covers the entire 64 KB chunk (unlock briefly via helper or direct).
  let blk0 = pageBase;
  let blk1 = pageBase + IMMIX_BLOCK_SIZE;

  initBlockHeader(blk0);
  unsafe {
    ((blk0 + BLK_NEXT_OFF) as usize*)[0] = gBlockList;
  }
  gBlockList = blk0;

  // Stash the second 32 KB block on the free list.
  zeroBytes(blk1, IMMIX_HEADER_SIZE);
  fillBytes(blk1 + BLK_LINE_FIRST_OBJ_OFF, NO_FIRST_OBJ, IMMIX_LINES_PER_BLOCK as usize);
  unsafe {
    ((blk1 + BLK_STATE_OFF) as u8*)[0] = BLK_STATE_FREE;
    ((blk1 + BLK_NEXT_FREE_OFF) as usize*)[0] = gFreeBlockList;
  }
  gFreeBlockList = blk1;

  return blk0;
}

// Finds the next contiguous hole of free lines (`lineAlloc == 0`) starting at `scanLine`.
// Updates `cursor`, `limit`, and `scanLine`. Returns `true` if a hole was found.
function findNextHole(blk: usize): bool {
  unsafe {
    let lineAlloc = (blk + BLK_LINE_ALLOC_OFF) as u8*;
    let start = ((blk + BLK_SCAN_LINE_OFF) as u16*)[0] as i32;
    let i = start;
    while (i < IMMIX_LINES_PER_BLOCK && lineAlloc[i] != 0u8) {
      i += 1;
    }
    if (i >= IMMIX_LINES_PER_BLOCK) {
      ((blk + BLK_CURSOR_OFF) as u32*)[0] = 0u32;
      ((blk + BLK_LIMIT_OFF) as u32*)[0] = 0u32;
      ((blk + BLK_SCAN_LINE_OFF) as u16*)[0] = IMMIX_LINES_PER_BLOCK as u16;
      return false;
    }
    let j = i;
    while (j < IMMIX_LINES_PER_BLOCK && lineAlloc[j] == 0u8) {
      j += 1;
    }
    ((blk + BLK_CURSOR_OFF) as u32*)[0] = ((i as usize) << 7) as u32;
    ((blk + BLK_LIMIT_OFF) as u32*)[0] = ((j as usize) << 7) as u32;
    ((blk + BLK_SCAN_LINE_OFF) as u16*)[0] = j as u16;
    return true;
  }
}

function recordObjectLines(blk: usize, hdrOff: usize, total: usize): void {
  let firstLine = (hdrOff >> 7) as i32;
  let lastLine = ((hdrOff + total - 1) >> 7) as i32;
  unsafe {
    let lineAlloc = (blk + BLK_LINE_ALLOC_OFF) as u8*;
    let firstObjs = (blk + BLK_LINE_FIRST_OBJ_OFF) as u8*;
    if (firstObjs[firstLine] == NO_FIRST_OBJ) {
      firstObjs[firstLine] = (hdrOff & 127) as u8;
    }
    for (let l = firstLine; l <= lastLine; l += 1) {
      lineAlloc[l] = 1u8;
    }
  }
}

function tryAllocInBlock(blk: usize, total: usize, payloadSize: usize, typeId: u16): usize {
  unsafe {
    let cur = ((blk + BLK_CURSOR_OFF) as u32*)[0] as usize;
    let lim = ((blk + BLK_LIMIT_OFF) as u32*)[0] as usize;
    if (cur != 0 && cur + total <= lim) {
      let nextCur = cur + total;
      ((blk + BLK_CURSOR_OFF) as u32*)[0] = nextCur as u32;
      // Zero the next header slot within the hole so Pass 1 / card scans terminate cleanly.
      if (nextCur + GC_HDR_SIZE <= lim) {
        zeroBytes(blk + nextCur, GC_HDR_SIZE);
      }
      recordObjectLines(blk, cur, total);
      let obj = blk + cur + GC_HDR_SIZE;
      zeroBytes(obj, payloadSize);
      gcObjInitHeader(obj, typeId, 0u8, GC_FLAG_OLD, payloadSize as u32);
      return obj;
    }

    while (findNextHole(blk)) {
      let hCur = ((blk + BLK_CURSOR_OFF) as u32*)[0] as usize;
      let hLim = ((blk + BLK_LIMIT_OFF) as u32*)[0] as usize;
      if (hCur + total <= hLim) {
        let nextCur = hCur + total;
        ((blk + BLK_CURSOR_OFF) as u32*)[0] = nextCur as u32;
        if (nextCur + GC_HDR_SIZE <= hLim) {
          zeroBytes(blk + nextCur, GC_HDR_SIZE);
        }
        recordObjectLines(blk, hCur, total);
        let obj = blk + hCur + GC_HDR_SIZE;
        zeroBytes(obj, payloadSize);
        gcObjInitHeader(obj, typeId, 0u8, GC_FLAG_OLD, payloadSize as u32);
        return obj;
      }
    }
  }
  return 0;
}

function allocLargeObject(payloadSize: usize, typeId: u16): usize {
  let needed = LARGE_NODE_HDR_SIZE + GC_HDR_SIZE + payloadSize;
  if (needed < payloadSize) return 0;

  let node: usize = 0;
  let totalBytes: usize = 0;

  acquireGcLock();
  // First-fit reuse from freed large-object list.
  let prev: usize = 0;
  let cur = gFreeLargeList;
  while (cur != 0) {
    let sz: usize = 0;
    let nxt: usize = 0;
    unsafe {
      sz = ((cur + LARGE_SIZE_OFF) as usize*)[0];
      nxt = ((cur + LARGE_NEXT_OFF) as usize*)[0];
    }
    if (sz >= needed) {
      if (prev == 0) gFreeLargeList = nxt;
      else unsafe { ((prev + LARGE_NEXT_OFF) as usize*)[0] = nxt; }
      node = cur;
      totalBytes = sz;
      break;
    }
    prev = cur;
    cur = nxt;
  }

  if (node == 0) {
    let pages = gcPagesForBytes(needed);
    if (pages <= 0) {
      releaseGcLock();
      return 0;
    }
    node = gcGrowPagesUnlocked(pages);
    if (node == 0) {
      releaseGcLock();
      return 0;
    }
    totalBytes = (pages as usize) << 16;
  }

  unsafe {
    ((node + LARGE_NEXT_OFF) as usize*)[0] = gLargeList;
    ((node + LARGE_PREV_OFF) as usize*)[0] = 0;
    ((node + LARGE_SIZE_OFF) as usize*)[0] = totalBytes;
    if (gLargeList != 0) {
      ((gLargeList + LARGE_PREV_OFF) as usize*)[0] = node;
    }
  }
  gLargeList = node;
  gOldLiveBytes = gOldLiveBytes + totalBytes;
  releaseGcLock();

  gcCardTableEnsure(node, totalBytes);
  let obj = node + LARGE_NODE_HDR_SIZE + GC_HDR_SIZE;
  zeroBytes(obj, payloadSize);
  gcObjInitHeader(obj, typeId, 0u8, GC_FLAG_OLD | GC_FLAG_LARGE, payloadSize as u32);
  return obj;
}

export function gcImmixInit(): void {
  // Lazy block acquisition on first old-gen allocation.
}

export function gcImmixAlloc(sizeBytes: usize, typeId: u16): usize {
  let payloadSize = gcAlignPayloadSize(sizeBytes);
  if (payloadSize == 0) return 0;
  let total = GC_HDR_SIZE + payloadSize;
  if (total < payloadSize) return 0;

  if (total > IMMIX_LARGE_THRESHOLD || total > IMMIX_BLOCK_SIZE - IMMIX_HEADER_SIZE) {
    return allocLargeObject(payloadSize, typeId);
  }

  let newBlockBase: usize = 0;
  acquireGcLock();
  if (gActiveBlock != 0) {
    let obj = tryAllocInBlock(gActiveBlock, total, payloadSize, typeId);
    if (obj != 0) {
      gOldLiveBytes = gOldLiveBytes + total;
      releaseGcLock();
      return obj;
    }
    gActiveBlock = 0;
  }

  // Try recyclable blocks with free holes.
  while (gRecycleList != 0) {
    let blk = gRecycleList;
    unsafe {
      gRecycleList = ((blk + BLK_NEXT_FREE_OFF) as usize*)[0];
      ((blk + BLK_NEXT_FREE_OFF) as usize*)[0] = 0;
      ((blk + BLK_STATE_OFF) as u8*)[0] = BLK_STATE_ACTIVE;
    }
    let obj = tryAllocInBlock(blk, total, payloadSize, typeId);
    if (obj != 0) {
      gActiveBlock = blk;
      gOldLiveBytes = gOldLiveBytes + total;
      releaseGcLock();
      return obj;
    }
  }

  // Acquire a fresh 32 KB block.
  let blk = acquireNewBlock();
  if (blk == 0) {
    releaseGcLock();
    return 0;
  }
  newBlockBase = blk;
  gActiveBlock = blk;
  let obj = tryAllocInBlock(blk, total, payloadSize, typeId);
  if (obj != 0) {
    gOldLiveBytes = gOldLiveBytes + total;
  }
  releaseGcLock();

  if (newBlockBase != 0) {
    // Ensure card table covers the 64 KB aligned page containing this block.
    gcCardTableEnsure(newBlockBase & ~65535, 65536);
  }
  return obj;
}

// Returns the 32 KB aligned block header containing a non-large Immix object.
export function gcImmixBlockOf(obj: usize): usize {
  return obj & ~IMMIX_BLOCK_MASK;
}

export function gcImmixBlockFlags(blk: usize): u8 {
  if (blk == 0) return 0u8;
  unsafe {
    return ((blk + BLK_FLAGS_OFF) as u8*)[0];
  }
}

export function gcImmixEvacCandidateCount(): i32 {
  return gEvacCandidateCount;
}

export function gcImmixOldLiveBytes(): usize {
  return gOldLiveBytes;
}

export function gcImmixBlockList(): usize {
  return gBlockList;
}

export function gcImmixBlockNext(blk: usize): usize {
  if (blk == 0) return 0;
  unsafe {
    return ((blk + BLK_NEXT_OFF) as usize*)[0];
  }
}

export function gcImmixLargeList(): usize {
  return gLargeList;
}

export function gcImmixLargeNext(node: usize): usize {
  if (node == 0) return 0;
  unsafe {
    return ((node + LARGE_NEXT_OFF) as usize*)[0];
  }
}

export function gcImmixLargeObj(node: usize): usize {
  if (node == 0) return 0;
  return node + LARGE_NODE_HDR_SIZE + GC_HDR_SIZE;
}

export function gcImmixLargeSize(node: usize): usize {
  if (node == 0) return 0;
  unsafe {
    return ((node + LARGE_SIZE_OFF) as usize*)[0];
  }
}

// Clears line/block mark metadata prior to a major mark phase.
export function gcImmixPrepareMark(): void {
  let blk = gBlockList;
  while (blk != 0) {
    zeroBytes(blk + BLK_LINE_MARKS_OFF, IMMIX_LINES_PER_BLOCK as usize);
    unsafe {
      ((blk + BLK_MARKED_LINES_OFF) as u16*)[0] = 0u16;
      let f = ((blk + BLK_FLAGS_OFF) as u8*)[0];
      ((blk + BLK_FLAGS_OFF) as u8*)[0] = f & ~(IMMIX_BLOCK_MARKED | IMMIX_BLOCK_EVAC_CANDIDATE);
    }
    blk = gcImmixBlockNext(blk);
  }
  gEvacCandidateCount = 0;
}

// Marks an old-gen object and all Immix lines spanned by its header + payload.
// Returns `true` if the object transitioned from unmarked to marked.
export function gcImmixMarkObject(obj: usize): bool {
  if (obj == 0) return false;
  let flags = gcObjFlags(obj);
  if ((flags & GC_FLAG_OLD) == 0u8) return false;
  if ((flags & GC_FLAG_MARKED) != 0u8) return false;
  gcObjSetFlags(obj, flags | GC_FLAG_MARKED);

  if ((flags & GC_FLAG_LARGE) != 0u8) {
    return true;
  }

  let blk = gcImmixBlockOf(obj);
  let hdrOff = (obj - GC_HDR_SIZE) - blk;
  let total = GC_HDR_SIZE + (gcObjSizeBytes(obj) as usize);
  let endOff = hdrOff + total;
  let firstLine = (hdrOff >> 7) as i32;
  let lastLine = ((endOff - 1) >> 7) as i32;
  if (firstLine < IMMIX_HEADER_LINES) firstLine = IMMIX_HEADER_LINES;
  if (lastLine >= IMMIX_LINES_PER_BLOCK) lastLine = IMMIX_LINES_PER_BLOCK - 1;

  unsafe {
    let lineMarks = (blk + BLK_LINE_MARKS_OFF) as u8*;
    let markedCount = ((blk + BLK_MARKED_LINES_OFF) as u16*)[0] as i32;
    for (let l = firstLine; l <= lastLine; l += 1) {
      if (lineMarks[l] == 0u8) {
        lineMarks[l] = 1u8;
        markedCount += 1;
      }
    }
    ((blk + BLK_MARKED_LINES_OFF) as u16*)[0] = markedCount as u16;
    let bf = ((blk + BLK_FLAGS_OFF) as u8*)[0];
    ((blk + BLK_FLAGS_OFF) as u8*)[0] = bf | IMMIX_BLOCK_MARKED;
  }
  return true;
}

function invokeFinalizerIfAny(obj: usize, typeId: u16): void {
  if (typeId == GC_TYPE_DEAD) return;
  let fin = gcTypeFinalizer(typeId);
  if (fin != 0) {
    callIndirect1(fin, obj);
  }
}

function clearBlockCards(base: usize, len: usize): void {
  let heapBase = gcCardTableHeapBase();
  let heapEnd = gcCardTableHeapEnd();
  if (heapEnd <= heapBase) return;
  let end = base + len;
  if (end <= heapBase || base >= heapEnd) return;
  let cStart = base if base > heapBase else heapBase;
  let cEnd = end if end < heapEnd else heapEnd;
  let idxStart = (cStart - heapBase) >> 9;
  let idxEnd = (cEnd - heapBase + 511) >> 9;
  for (let i = idxStart; i < idxEnd; i += 1) {
    gcCardTableClearIndex(i);
  }
}

// Sweeps unmarked lines and dead large objects; returns total bytes reclaimed.
export function gcImmixSweep(): usize {
  let reclaimed: usize = 0;
  let totalLive: usize = 0;
  let evacCount: i32 = 0;

  // Rebuild recyclable & active lists.
  gRecycleList = 0;
  gActiveBlock = 0;

  let prevBlk: usize = 0;
  let blk = gBlockList;
  while (blk != 0) {
    let nextBlk = gcImmixBlockNext(blk);
    let blkLive: usize = 0;
    let markedLines: i32 = 0;
    let holeCount: i32 = 0;

    unsafe {
      let lineMarks = (blk + BLK_LINE_MARKS_OFF) as u8*;
      let lineAlloc = (blk + BLK_LINE_ALLOC_OFF) as u8*;
      let firstObjs = (blk + BLK_LINE_FIRST_OBJ_OFF) as u8*;

      // Pass 1: Walk every live allocated object run in the block.
      // Clear GC_FLAG_MARKED on survivors; finalize & mark dead objects as GC_TYPE_DEAD.
      let l = IMMIX_HEADER_LINES;
      while (l < IMMIX_LINES_PER_BLOCK) {
        if (lineAlloc[l] == 0u8 || firstObjs[l] == NO_FIRST_OBJ) {
          l += 1;
          continue;
        }
        let hdrOff = ((l as usize) << 7) + (firstObjs[l] as usize);
        while (hdrOff + GC_HDR_SIZE <= IMMIX_BLOCK_SIZE) {
          let curLine = (hdrOff >> 7) as i32;
          if (curLine >= IMMIX_LINES_PER_BLOCK || lineAlloc[curLine] == 0u8) break;
          let obj = blk + hdrOff + GC_HDR_SIZE;
          let sz = gcObjSizeBytes(obj) as usize;
          if (sz < 8 || hdrOff + GC_HDR_SIZE + sz > IMMIX_BLOCK_SIZE) break;
          let tid = gcObjTypeId(obj);
          let f = gcObjFlags(obj);
          if (tid != GC_TYPE_DEAD) {
            if ((f & GC_FLAG_MARKED) != 0u8) {
              gcObjSetFlags(obj, f & ~GC_FLAG_MARKED);
              blkLive = blkLive + GC_HDR_SIZE + sz;
            } else {
              invokeFinalizerIfAny(obj, tid);
              gcObjSetTypeId(obj, GC_TYPE_DEAD);
              reclaimed = reclaimed + GC_HDR_SIZE + sz;
            }
          }
          hdrOff = hdrOff + GC_HDR_SIZE + sz;
        }
        let nextLine = (hdrOff >> 7) as i32;
        if (nextLine <= l) l += 1;
        else l = nextLine;
      }

      // Pass 2: Reclaim unmarked lines and count contiguous holes.
      let inHole = false;
      for (let i = IMMIX_HEADER_LINES; i < IMMIX_LINES_PER_BLOCK; i += 1) {
        if (lineMarks[i] != 0u8) {
          markedLines += 1;
          lineMarks[i] = 0u8;
          inHole = false;
        } else {
          if (lineAlloc[i] != 0u8) {
            lineAlloc[i] = 0u8;
            firstObjs[i] = NO_FIRST_OBJ;
          }
          if (!inHole) {
            holeCount += 1;
            inHole = true;
          }
        }
      }

      ((blk + BLK_LIVE_BYTES_OFF) as u32*)[0] = blkLive as u32;
      ((blk + BLK_MARKED_LINES_OFF) as u16*)[0] = 0u16;
      ((blk + BLK_HOLE_COUNT_OFF) as u16*)[0] = holeCount as u16;
      ((blk + BLK_CURSOR_OFF) as u32*)[0] = 0u32;
      ((blk + BLK_LIMIT_OFF) as u32*)[0] = 0u32;
      ((blk + BLK_SCAN_LINE_OFF) as u16*)[0] = IMMIX_HEADER_LINES as u16;

      if (blkLive == 0) {
        // Completely empty block: unlink from active list and recycle.
        if (prevBlk == 0) gBlockList = nextBlk;
        else ((prevBlk + BLK_NEXT_OFF) as usize*)[0] = nextBlk;
        clearBlockCards(blk, IMMIX_BLOCK_SIZE);
        ((blk + BLK_NEXT_OFF) as usize*)[0] = 0;
        ((blk + BLK_FLAGS_OFF) as u8*)[0] = 0u8;
        ((blk + BLK_STATE_OFF) as u8*)[0] = BLK_STATE_FREE;
        ((blk + BLK_NEXT_FREE_OFF) as usize*)[0] = gFreeBlockList;
        gFreeBlockList = blk;
        blk = nextBlk;
        continue;
      }

      let bFlags: u8 = 0u8;
      if (holeCount > 0) {
        bFlags = bFlags | IMMIX_BLOCK_RECYCLABLE;
        if (markedLines <= IMMIX_EVAC_LINE_THRESHOLD && holeCount >= IMMIX_EVAC_HOLE_THRESHOLD) {
          bFlags = bFlags | IMMIX_BLOCK_EVAC_CANDIDATE;
          evacCount += 1;
        }
        ((blk + BLK_NEXT_FREE_OFF) as usize*)[0] = gRecycleList;
        gRecycleList = blk;
      }
      ((blk + BLK_FLAGS_OFF) as u8*)[0] = bFlags;
      ((blk + BLK_STATE_OFF) as u8*)[0] = BLK_STATE_RECYCLABLE;
    }

    totalLive = totalLive + blkLive;
    prevBlk = blk;
    blk = nextBlk;
  }

  // Sweep large objects.
  let lNode = gLargeList;
  while (lNode != 0) {
    let nxt = gcImmixLargeNext(lNode);
    let obj = gcImmixLargeObj(lNode);
    let sz = gcImmixLargeSize(lNode);
    let f = gcObjFlags(obj);
    if ((f & GC_FLAG_MARKED) != 0u8) {
      gcObjSetFlags(obj, f & ~GC_FLAG_MARKED);
      totalLive = totalLive + sz;
    } else {
      invokeFinalizerIfAny(obj, gcObjTypeId(obj));
      unsafe {
        let p = ((lNode + LARGE_PREV_OFF) as usize*)[0];
        if (p == 0) gLargeList = nxt;
        else ((p + LARGE_NEXT_OFF) as usize*)[0] = nxt;
        if (nxt != 0) ((nxt + LARGE_PREV_OFF) as usize*)[0] = p;
        clearBlockCards(lNode, sz);
        ((lNode + LARGE_NEXT_OFF) as usize*)[0] = gFreeLargeList;
        ((lNode + LARGE_PREV_OFF) as usize*)[0] = 0;
        gFreeLargeList = lNode;
      }
      reclaimed = reclaimed + sz;
    }
    lNode = nxt;
  }

  gOldLiveBytes = totalLive;
  gEvacCandidateCount = evacCount;
  return reclaimed;
}

// Visits every live object in `blk` whose header falls within `[cardOff, cardEnd)`.
// Calls `visitor(obj)` for each live non-dead object.
export function gcImmixVisitCardObjects(blk: usize, cardOff: usize, cardEnd: usize, visitor: usize): void {
  if (blk == 0 || visitor == 0) return;
  let startLine = (cardOff >> 7) as i32;
  let endLine = ((cardEnd + 127) >> 7) as i32;
  if (startLine < IMMIX_HEADER_LINES) startLine = IMMIX_HEADER_LINES;
  if (endLine > IMMIX_LINES_PER_BLOCK) endLine = IMMIX_LINES_PER_BLOCK;

  unsafe {
    let lineAlloc = (blk + BLK_LINE_ALLOC_OFF) as u8*;
    let firstObjs = (blk + BLK_LINE_FIRST_OBJ_OFF) as u8*;
    let l = startLine;
    while (l < endLine) {
      if (lineAlloc[l] == 0u8 || firstObjs[l] == NO_FIRST_OBJ) {
        l += 1;
        continue;
      }
      let hdrOff = ((l as usize) << 7) + (firstObjs[l] as usize);
      while (hdrOff < cardEnd && hdrOff + GC_HDR_SIZE <= IMMIX_BLOCK_SIZE) {
        let curLine = (hdrOff >> 7) as i32;
        if (curLine >= IMMIX_LINES_PER_BLOCK || lineAlloc[curLine] == 0u8) break;
        let obj = blk + hdrOff + GC_HDR_SIZE;
        let sz = gcObjSizeBytes(obj) as usize;
        if (sz < 8 || hdrOff + GC_HDR_SIZE + sz > IMMIX_BLOCK_SIZE) break;
        if (gcObjTypeId(obj) != GC_TYPE_DEAD) {
          callIndirect1(visitor, obj);
        }
        hdrOff = hdrOff + GC_HDR_SIZE + sz;
      }
      let nextLine = (hdrOff >> 7) as i32;
      if (nextLine <= l) l += 1;
      else l = nextLine;
    }
  }
}

// Helper: returns true if `addr` falls inside a live regular Immix block or large object.
export function gcImmixIsLiveBlock(blk: usize): bool {
  if (blk == 0) return false;
  unsafe {
    return ((blk + BLK_STATE_OFF) as u8*)[0] != BLK_STATE_FREE;
  }
}

export function gcImmixLineAlloc(blk: usize, lineIdx: i32): u8 {
  if (blk == 0 || lineIdx < 0 || lineIdx >= IMMIX_LINES_PER_BLOCK) return 0u8;
  unsafe {
    return ((blk + BLK_LINE_ALLOC_OFF) as u8*)[lineIdx];
  }
}

export function gcImmixLineFirstObj(blk: usize, lineIdx: i32): u8 {
  if (blk == 0 || lineIdx < 0 || lineIdx >= IMMIX_LINES_PER_BLOCK) return NO_FIRST_OBJ;
  unsafe {
    return ((blk + BLK_LINE_FIRST_OBJ_OFF) as u8*)[lineIdx];
  }
}
