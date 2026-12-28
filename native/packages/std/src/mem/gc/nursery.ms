// SPDX-License-Identifier: AGPL-3.0-or-later
// Young-generation Cheney semi-space copying collector (`toSpace` / `fromSpace`).
// Promotes objects surviving >= 2 minor GCs (or pinned objects) into the Immix old generation.
// Traces Henderson `GcFrame` shadow stacks, `GcHandle` slots, and dirty card-table remembered sets.
// Backed directly by `memory.grow` (zero dependency on `arena.ms`).

import { copyBytes, zeroBytes } from "@modelscript/std/mem/bytes";
import {
  gcCardTableClearIndex,
  gcCardTableHeapBase,
  gcCardTableHeapEnd,
  gcCardTableIsDirtyIndex,
  gcCardTableLen,
  gcCardTableMark,
} from "./card-table";
import {
  gcHandleChunkCount,
  gcHandleChunkHead,
  gcHandleChunkNext,
  gcHandleChunkSlotAt,
} from "./handle";
import {
  IMMIX_BLOCK_SIZE,
  IMMIX_HEADER_LINES,
  IMMIX_LINES_PER_BLOCK,
  gcImmixAlloc,
  gcImmixBlockList,
  gcImmixBlockNext,
  gcImmixLargeList,
  gcImmixLargeNext,
  gcImmixLargeObj,
  gcImmixLargeSize,
  gcImmixLineAlloc,
  gcImmixLineFirstObj,
  gcImmixOldLiveBytes,
} from "./immix";
import {
  GC_FLAG_FORWARDED,
  GC_FLAG_OLD,
  GC_FLAG_PINNED,
  GC_HDR_SIZE,
  GC_PROMOTE_AGE,
  GC_TLAB_SIZE,
  GC_TYPE_DEAD,
  GcStats,
  acquireGcLock,
  gcAlignPayloadSize,
  gcGrowPagesUnlocked,
  gcObjAge,
  gcObjFlags,
  gcObjForwardPtr,
  gcObjInitHeader,
  gcObjSetForwarded,
  gcObjSizeBytes,
  gcObjTypeId,
  gcPagesForBytes,
  gcTlabInit,
  gcTypeIsRefArray,
  gcTypePtrBitmap,
  releaseGcLock,
} from "./tlab";

// Default semi-space size: 1 MB per half-space (2 MB total nursery).
export const GC_DEFAULT_NURSERY_HALF_BYTES: usize = 1048576;

// Henderson shadow-stack `GcFrame` offsets (matches C natural ABI on 32-bit and 64-bit).
export const GC_FRAME_PREV_OFFSET: usize = 0;
export const GC_FRAME_COUNT_OFFSET: usize = sizeof(usize) as usize;
export const GC_FRAME_ROOTS_OFFSET: usize = (sizeof(usize) as usize) + 8;

const NO_FIRST_OBJ: u8 = 0xFFu8;

let gHalfSize: usize = 0;
let gToStart: usize = 0;
let gToCursor: usize = 0;
let gToEnd: usize = 0;
let gFromStart: usize = 0;
let gFromEnd: usize = 0;

let gMinorCount: i32 = 0;
let gMajorCount: i32 = 0;
let gNurseryLiveBytes: usize = 0;
let gPromotedBytes: usize = 0;
let gTotalAllocatedBytes: usize = 0;

// Growable promoted-object worklist (backed by `memory.grow`, never leaks into arena).
let gPromWorklist: usize = 0;
let gPromCap: i32 = 0;
let gPromLen: i32 = 0;

function pushPromotedWorklist(obj: usize): void {
  if (gPromLen >= gPromCap) {
    let newCap = gPromCap * 2 if gPromCap > 0 else 1024;
    let byteLen = (newCap as usize) * (sizeof(usize) as usize);
    let pages = gcPagesForBytes(byteLen);
    if (pages <= 0) return;
    let buf = gcGrowPagesUnlocked(pages);
    if (buf == 0) return;
    if (gPromWorklist != 0 && gPromLen > 0) {
      copyBytes(buf, gPromWorklist, (gPromLen as usize) * (sizeof(usize) as usize));
    }
    gPromWorklist = buf;
    gPromCap = (((pages as usize) << 16) / (sizeof(usize) as usize)) as i32;
  }
  unsafe {
    (gPromWorklist as usize*)[gPromLen] = obj;
  }
  gPromLen += 1;
}

export function gcNurseryInit(halfSpaceBytes: usize): bool {
  acquireGcLock();
  if (gToStart != 0) {
    releaseGcLock();
    return true;
  }
  let req = halfSpaceBytes if halfSpaceBytes >= 65536 else GC_DEFAULT_NURSERY_HALF_BYTES;
  let pagesPerHalf = gcPagesForBytes(req);
  if (pagesPerHalf <= 0) {
    releaseGcLock();
    return false;
  }
  let halfBytes = (pagesPerHalf as usize) << 16;
  let totalPages = pagesPerHalf * 2;
  let base = gcGrowPagesUnlocked(totalPages);
  if (base == 0) {
    releaseGcLock();
    return false;
  }
  gHalfSize = halfBytes;
  gToStart = base;
  gToCursor = base;
  gToEnd = base + halfBytes;
  gFromStart = base + halfBytes;
  gFromEnd = gFromStart + halfBytes;
  gNurseryLiveBytes = 0;
  releaseGcLock();
  return true;
}

export function gcNurseryInitialized(): bool {
  return gToStart != 0;
}

export function gcNurseryToStart(): usize {
  return gToStart;
}

export function gcNurseryToCursor(): usize {
  return gToCursor;
}

export function gcNurseryHalfSize(): usize {
  return gHalfSize;
}

export function gcNurseryContains(ptr: usize): bool {
  return gToStart != 0 && ptr >= gToStart && ptr < gToEnd;
}

function fromSpaceContains(ptr: usize): bool {
  return gFromStart != 0 && ptr >= gFromStart && ptr < gFromEnd;
}

export function gcNurseryLiveBytes(): usize {
  if (gToCursor > gToStart) return gToCursor - gToStart;
  return 0;
}

export function gcNurseryPromotedBytes(): usize {
  return gPromotedBytes;
}

export function gcNurseryMinorCount(): i32 {
  return gMinorCount;
}

export function gcNurseryMajorCount(): i32 {
  return gMajorCount;
}

export function gcNurseryIncMajorCount(): void {
  gMajorCount += 1;
}

export function gcNurseryTotalAllocatedBytes(): usize {
  return gTotalAllocatedBytes;
}

export function gcNurseryRecordAlloc(bytes: usize): void {
  gTotalAllocatedBytes = gTotalAllocatedBytes + bytes;
}

// Direct bump allocation in `toSpace` (for callers bypassing TLAB).
export function gcNurseryAlloc(sizeBytes: usize, typeId: u16): usize {
  if (gToStart == 0) return 0;
  let payloadSize = gcAlignPayloadSize(sizeBytes);
  if (payloadSize == 0) return 0;
  let total = GC_HDR_SIZE + payloadSize;
  if (total < payloadSize) return 0;

  let hdrAddr: usize = 0;
  acquireGcLock();
  if (gToCursor + total <= gToEnd) {
    hdrAddr = gToCursor;
    gToCursor = gToCursor + total;
    gTotalAllocatedBytes = gTotalAllocatedBytes + total;
  }
  releaseGcLock();
  if (hdrAddr == 0) return 0;

  let obj = hdrAddr + GC_HDR_SIZE;
  zeroBytes(obj, payloadSize);
  gcObjInitHeader(obj, typeId, 0u8, 0u8, payloadSize as u32);
  return obj;
}

// Carves a new TLAB slice from `toSpace`. Returns `false` if nursery lacks `minBytes`.
export function gcNurseryRefillTlab(tlab: usize, minBytes: usize): bool {
  if (tlab == 0 || gToStart == 0) return false;
  let need = minBytes if minBytes > 0 else GC_TLAB_SIZE;
  let desired = GC_TLAB_SIZE if GC_TLAB_SIZE >= need else need;

  acquireGcLock();
  let avail: usize = 0;
  if (gToEnd > gToCursor) avail = gToEnd - gToCursor;
  if (avail < need) {
    releaseGcLock();
    return false;
  }
  let grant = desired if desired <= avail else avail;
  let start = gToCursor;
  gToCursor = gToCursor + grant;
  releaseGcLock();

  gcTlabInit(tlab, start, grant);
  return true;
}

// ---------------------------------------------------------------------------
// Cheney evacuation core
// ---------------------------------------------------------------------------

function evacuateSlot(slotAddr: usize): void {
  if (slotAddr == 0) return;
  let ptr: usize = 0;
  unsafe {
    ptr = (slotAddr as usize*)[0];
  }
  if (ptr == 0 || !fromSpaceContains(ptr)) return;

  let flags = gcObjFlags(ptr);
  if ((flags & GC_FLAG_FORWARDED) != 0u8) {
    let fwd = gcObjForwardPtr(ptr);
    unsafe {
      (slotAddr as usize*)[0] = fwd;
    }
    return;
  }

  let typeId = gcObjTypeId(ptr);
  let oldAge = gcObjAge(ptr);
  let sizeBytes = gcObjSizeBytes(ptr) as usize;
  let newAge = oldAge + 1u8 if oldAge < 255u8 else 255u8;
  let pinned = (flags & GC_FLAG_PINNED) != 0u8;

  // Promote survivors with age >= GC_PROMOTE_AGE (or pinned) into Immix old gen.
  if (newAge >= GC_PROMOTE_AGE || pinned) {
    let dst = gcImmixAlloc(sizeBytes, typeId);
    if (dst != 0) {
      copyBytes(dst, ptr, sizeBytes);
      let dstFlags: u8 = GC_FLAG_OLD;
      if (pinned) dstFlags = dstFlags | GC_FLAG_PINNED;
      gcObjInitHeader(dst, typeId, newAge, dstFlags, sizeBytes as u32);
      gcObjSetForwarded(ptr, dst);
      unsafe {
        (slotAddr as usize*)[0] = dst;
      }
      gPromotedBytes = gPromotedBytes + GC_HDR_SIZE + sizeBytes;
      pushPromotedWorklist(dst);
      return;
    }
  }

  // Copy into `toSpace`.
  let total = GC_HDR_SIZE + sizeBytes;
  if (gToCursor + total > gToEnd) {
    // Semi-space overflow fallback: try promoting to old gen even if young.
    let dst = gcImmixAlloc(sizeBytes, typeId);
    if (dst != 0) {
      copyBytes(dst, ptr, sizeBytes);
      let dstFlags: u8 = GC_FLAG_OLD;
      if (pinned) dstFlags = dstFlags | GC_FLAG_PINNED;
      gcObjInitHeader(dst, typeId, newAge, dstFlags, sizeBytes as u32);
      gcObjSetForwarded(ptr, dst);
      unsafe {
        (slotAddr as usize*)[0] = dst;
      }
      gPromotedBytes = gPromotedBytes + total;
      pushPromotedWorklist(dst);
    }
    return;
  }

  let dstHdr = gToCursor;
  gToCursor = gToCursor + total;
  let dst = dstHdr + GC_HDR_SIZE;
  copyBytes(dst, ptr, sizeBytes);
  gcObjInitHeader(dst, typeId, newAge, 0u8, sizeBytes as u32);
  gcObjSetForwarded(ptr, dst);
  unsafe {
    (slotAddr as usize*)[0] = dst;
  }
}

// Exported wrapper allowing `safepoint.ms` to evacuate `.ms_stackmap` frame slots
// without introducing a circular import edge from `nursery.ms` to `safepoint.ms`.
export function gcMinorEvacuateSlot(slotAddr: usize): void {
  evacuateSlot(slotAddr);
}

// Traces all GC pointer slots of `obj` via `evacuateSlot`.
// Returns `true` if any slot now points into `toSpace` (young gen).
function traceObjectEvacuate(obj: usize): bool {
  let typeId = gcObjTypeId(obj);
  if (typeId == GC_TYPE_DEAD) return false;
  let sizeBytes = gcObjSizeBytes(obj) as usize;
  let numSlots = sizeBytes >> 3;
  let pointsToYoung = false;

  if (gcTypeIsRefArray(typeId)) {
    for (let i: usize = 0; i < numSlots; i += 1) {
      let slotAddr = obj + (i << 3);
      evacuateSlot(slotAddr);
      unsafe {
        if (gcNurseryContains((slotAddr as usize*)[0])) pointsToYoung = true;
      }
    }
    return pointsToYoung;
  }

  let bitmap = gcTypePtrBitmap(typeId);
  if (bitmap == (0 as u64)) return false;
  let limit = numSlots if numSlots < 64 else 64;
  for (let i: usize = 0; i < limit; i += 1) {
    if (((bitmap >> (i as u64)) & (1 as u64)) != (0 as u64)) {
      let slotAddr = obj + (i << 3);
      evacuateSlot(slotAddr);
      unsafe {
        if (gcNurseryContains((slotAddr as usize*)[0])) pointsToYoung = true;
      }
    }
  }
  return pointsToYoung;
}

// Scans a single dirty card covering `[cardStart, cardEnd)` across Immix blocks and large objects.
// Returns `true` if any live old object in the card retains a reference into `toSpace`.
function scanDirtyCardRange(cardStart: usize, cardEnd: usize): bool {
  let retainDirty = false;

  // Regular 32 KB Immix blocks.
  let blk = gcImmixBlockList();
  while (blk != 0) {
    let blkEnd = blk + IMMIX_BLOCK_SIZE;
    if (blk < cardEnd && blkEnd > cardStart) {
      let offStart: usize = cardStart - blk if cardStart > blk else 0;
      let offEnd: usize = cardEnd - blk if cardEnd < blkEnd else IMMIX_BLOCK_SIZE;
      let startLine = (offStart >> 7) as i32;
      let endLine = ((offEnd + 127) >> 7) as i32;
      if (startLine < IMMIX_HEADER_LINES) startLine = IMMIX_HEADER_LINES;
      if (endLine > IMMIX_LINES_PER_BLOCK) endLine = IMMIX_LINES_PER_BLOCK;

      let l = startLine;
      while (l < endLine) {
        if (gcImmixLineAlloc(blk, l) == 0u8) {
          l += 1;
          continue;
        }
        let firstOff = gcImmixLineFirstObj(blk, l);
        if (firstOff == NO_FIRST_OBJ) {
          l += 1;
          continue;
        }
        let hdrOff = ((l as usize) << 7) + (firstOff as usize);
        while (hdrOff < offEnd && hdrOff + GC_HDR_SIZE <= IMMIX_BLOCK_SIZE) {
          let curLine = (hdrOff >> 7) as i32;
          if (curLine >= IMMIX_LINES_PER_BLOCK || gcImmixLineAlloc(blk, curLine) == 0u8) break;
          let obj = blk + hdrOff + GC_HDR_SIZE;
          let sz = gcObjSizeBytes(obj) as usize;
          if (sz < 8 || hdrOff + GC_HDR_SIZE + sz > IMMIX_BLOCK_SIZE) break;
          if (gcObjTypeId(obj) != GC_TYPE_DEAD) {
            if (traceObjectEvacuate(obj)) retainDirty = true;
          }
          hdrOff = hdrOff + GC_HDR_SIZE + sz;
        }
        let nextLine = (hdrOff >> 7) as i32;
        if (nextLine <= l) l += 1;
        else l = nextLine;
      }
    }
    blk = gcImmixBlockNext(blk);
  }

  // Large old-gen objects overlapping this dirty card.
  let lNode = gcImmixLargeList();
  while (lNode != 0) {
    let lSize = gcImmixLargeSize(lNode);
    let lEnd = lNode + lSize;
    if (lNode < cardEnd && lEnd > cardStart) {
      let obj = gcImmixLargeObj(lNode);
      if (gcObjTypeId(obj) != GC_TYPE_DEAD) {
        if (traceObjectEvacuate(obj)) retainDirty = true;
      }
    }
    lNode = gcImmixLargeNext(lNode);
  }

  return retainDirty;
}

// Step 1 of a minor GC cycle: swap `toSpace` <-> `fromSpace` and reset scan state.
export function gcMinorBegin(): void {
  let oldToStart = gToStart;
  let oldToEnd = gToEnd;
  gToStart = gFromStart;
  gToEnd = gFromEnd;
  gToCursor = gToStart;
  gFromStart = oldToStart;
  gFromEnd = oldToEnd;
  gPromLen = 0;
}

// Step 2: Evacuate every slot in a Henderson `GcFrame` chain.
export function gcMinorScanFrameChain(frameHead: usize): void {
  let frame = frameHead;
  let stride = sizeof(usize) as usize;
  while (frame != 0) {
    let count: u32 = 0u32;
    let prev: usize = 0;
    unsafe {
      prev = ((frame + GC_FRAME_PREV_OFFSET) as usize*)[0];
      count = ((frame + GC_FRAME_COUNT_OFFSET) as u32*)[0];
    }
    for (let i: u32 = 0u32; i < count; i += 1u32) {
      let slotAddr = frame + GC_FRAME_ROOTS_OFFSET + (i as usize) * stride;
      evacuateSlot(slotAddr);
    }
    frame = prev;
  }
}

// Step 3: Evacuate all live `GcHandle` slots.
export function gcMinorScanHandles(): void {
  let chunk = gcHandleChunkHead();
  while (chunk != 0) {
    let used = gcHandleChunkCount(chunk);
    for (let i: i32 = 0; i < used; i += 1) {
      let slot = gcHandleChunkSlotAt(chunk, i);
      if (slot != 0) {
        evacuateSlot(slot);
      }
    }
    chunk = gcHandleChunkNext(chunk);
  }
}

// Step 4: Scan dirty card-table remembered sets for old->young pointers.
export function gcMinorScanDirtyCards(): void {
  let heapBase = gcCardTableHeapBase();
  let heapEnd = gcCardTableHeapEnd();
  if (heapEnd <= heapBase) return;
  let numCards = gcCardTableLen();
  for (let i: usize = 0; i < numCards; i += 1) {
    if (gcCardTableIsDirtyIndex(i)) {
      let cardStart = heapBase + (i << 9);
      let cardEnd = cardStart + 512;
      if (!scanDirtyCardRange(cardStart, cardEnd)) {
        gcCardTableClearIndex(i);
      }
    }
  }
}

// Step 5: Drain Cheney BFS scan queue and promoted-object worklist until both are empty.
export function gcMinorFinish(): GcStats {
  let scanPtr = gToStart;
  while (scanPtr < gToCursor || gPromLen > 0) {
    while (scanPtr < gToCursor) {
      let obj = scanPtr + GC_HDR_SIZE;
      traceObjectEvacuate(obj);
      let sz = gcObjSizeBytes(obj) as usize;
      scanPtr = scanPtr + GC_HDR_SIZE + sz;
    }
    while (gPromLen > 0) {
      gPromLen -= 1;
      let oldObj: usize = 0;
      unsafe {
        oldObj = (gPromWorklist as usize*)[gPromLen];
      }
      if (traceObjectEvacuate(oldObj)) {
        gcCardTableMark(oldObj);
      }
    }
  }

  gNurseryLiveBytes = gToCursor - gToStart;
  gMinorCount += 1;

  return GcStats {
    minorCount: gMinorCount,
    majorCount: gMajorCount,
    nurseryLiveBytes: gNurseryLiveBytes,
    oldLiveBytes: gcImmixOldLiveBytes(),
    promotedBytes: gPromotedBytes,
    totalAllocatedBytes: gTotalAllocatedBytes,
  };
}

// Runs a complete minor collection given a single shadow-stack `GcFrame` head.
export function gcMinorCollect(rootFramesHead: usize): GcStats {
  if (gToStart == 0) {
    return GcStats {
      minorCount: gMinorCount,
      majorCount: gMajorCount,
      nurseryLiveBytes: 0,
      oldLiveBytes: gcImmixOldLiveBytes(),
      promotedBytes: gPromotedBytes,
      totalAllocatedBytes: gTotalAllocatedBytes,
    };
  }
  gcMinorBegin();
  gcMinorScanFrameChain(rootFramesHead);
  gcMinorScanHandles();
  gcMinorScanDirtyCards();
  return gcMinorFinish();
}

export function gcSnapshotStats(): GcStats {
  return GcStats {
    minorCount: gMinorCount,
    majorCount: gMajorCount,
    nurseryLiveBytes: gNurseryLiveBytes,
    oldLiveBytes: gcImmixOldLiveBytes(),
    promotedBytes: gPromotedBytes,
    totalAllocatedBytes: gTotalAllocatedBytes,
  };
}
