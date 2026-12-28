// SPDX-License-Identifier: AGPL-3.0-or-later
// Public entrypoint for the pure-ModelScript precise generational GC runtime
// (`@modelscript/std/mem/gc`).
//
// Combines:
//   - Per-thread TLAB bump-pointer fast path (`tlab.ms`)
//   - Cheney semi-space copying nursery (`nursery.ms`, promotes at age >= 2)
//   - Immix mark-region old generation (`immix.ms`, 32 KB blocks / 128 B lines)
//   - 512 B card-table write barrier & remembered sets (`card-table.ms`)
//   - Henderson shadow-stack & cooperative safepoint coordination (`safepoint.ms`)
//   - Stable chunked `GcHandle` root table for C FFI (`handle.ms`)
//
// Also exports C-ABI / runtime symbols (`__ms_gc_*`) for compiler-lowered codegen.

import { copyBytes } from "@modelscript/std/mem/bytes";
import {
  GC_CARD_SHIFT,
  GC_CARD_SIZE,
  gcCardTableBase,
  gcCardTableEnsure,
  gcCardTableHeapBase,
  gcCardTableHeapEnd,
  gcCardTableInit,
  gcCardTableIsDirty,
  gcCardTableLen,
  gcCardTableMark,
  gcClearCards,
  gcDirtyCardCount,
  gcScanDirtyCards,
  gcWriteBarrier,
} from "./card-table";
import {
  gcHandleChunkCount,
  gcHandleChunkHead,
  gcHandleChunkNext,
  gcHandleChunkSlotAt,
  gcHandleCount,
  gcHandleFree,
  gcHandleGet,
  gcHandleInit,
  gcHandleNew,
  gcHandleSet,
  gcVisitHandles,
} from "./handle";
import {
  IMMIX_BLOCK_EVAC_CANDIDATE,
  IMMIX_BLOCK_LARGE,
  IMMIX_BLOCK_MARKED,
  IMMIX_BLOCK_RECYCLABLE,
  IMMIX_BLOCK_SIZE,
  IMMIX_LARGE_THRESHOLD,
  IMMIX_LINES_PER_BLOCK,
  IMMIX_LINE_SIZE,
  gcImmixAlloc,
  gcImmixBlockFlags,
  gcImmixBlockOf,
  gcImmixEvacCandidateCount,
  gcImmixInit,
  gcImmixMarkObject,
  gcImmixOldLiveBytes,
  gcImmixPrepareMark,
  gcImmixSweep,
} from "./immix";
import {
  GC_DEFAULT_NURSERY_HALF_BYTES,
  GC_FRAME_COUNT_OFFSET,
  GC_FRAME_PREV_OFFSET,
  GC_FRAME_ROOTS_OFFSET,
  gcMinorBegin,
  gcMinorCollect,
  gcMinorFinish,
  gcMinorScanDirtyCards,
  gcMinorScanFrameChain,
  gcMinorScanHandles,
  gcNurseryAlloc,
  gcNurseryContains,
  gcNurseryHalfSize,
  gcNurseryIncMajorCount,
  gcNurseryInit,
  gcNurseryInitialized,
  gcNurseryLiveBytes,
  gcNurseryMajorCount,
  gcNurseryMinorCount,
  gcNurseryPromotedBytes,
  gcNurseryRecordAlloc,
  gcNurseryRefillTlab,
  gcNurseryToCursor,
  gcNurseryToStart,
  gcNurseryTotalAllocatedBytes,
  gcSnapshotStats,
} from "./nursery";
import {
  GC_IN_MANAGED,
  GC_IN_NATIVE,
  GC_SAFEPOINT_PARKED,
  gcBeginStopTheWorld,
  gcBumpEpoch,
  gcEndStopTheWorld,
  gcEnsureRuntimeState,
  gcEnterNative,
  gcFrameInit,
  gcFrameSize,
  gcFrameSlotAddr,
  gcGlobalEpoch,
  gcLeaveNative,
  gcLookupStackMap,
  gcMinorScanAllStackMapFrames,
  gcMinorScanAllThreadFrames,
  gcPopFrame,
  gcPushFrame,
  gcRegisterStackMap,
  gcResetAllTlabs,
  gcRuntimeIsInitialized,
  gcRuntimeMarkInitialized,
  gcSafepoint,
  gcSafepointSlow,
  gcSetStackMapFramePtr,
  gcSetTextBase,
  gcStackMapCount,
  gcStackMapFramePtr,
  gcStackMapStart,
  gcTextBase,
  gcThreadFrameHeadAt,
  gcThreadHighWater,
  gcThreadStackMapFpAt,
  gcThreadState,
  gcThreadTlabPtr,
  gcTopFrame,
  gcVisitAllRoots,
  gcWalkStackMapFrames,
} from "./safepoint";
import {
  GC_CARD_TABLE_PTR_ADDR,
  GC_EPOCH_ADDR,
  GC_FLAG_FORWARDED,
  GC_FLAG_LARGE,
  GC_FLAG_MARKED,
  GC_FLAG_OLD,
  GC_FLAG_PINNED,
  GC_GLOBAL_LOCK_ADDR,
  GC_HDR_SIZE,
  GC_PROMOTE_AGE,
  GC_RUNTIME_PTR_ADDR,
  GC_TLAB_SIZE,
  GC_TYPE_DEAD,
  GC_TYPE_DESC_STRIDE,
  GC_TYPE_FLAG_REF_ARRAY,
  GcStats,
  gcAlignPayloadSize,
  gcGrowPagesUnlocked,
  gcObjAge,
  gcObjFlags,
  gcObjForwardPtr,
  gcObjSetAge,
  gcObjSetFlags,
  gcObjSizeBytes,
  gcObjTypeId,
  gcPagesForBytes,
  gcRegisterType,
  gcRegisterTypeTable,
  gcTlabAlloc,
  gcTlabCursor,
  gcTlabInit,
  gcTlabLimit,
  gcTlabRemaining,
  gcTlabReset,
  gcTlabUsed,
  gcTypeCount,
  gcTypeFinalizer,
  gcTypeIsRefArray,
  gcTypePtrBitmap,
  gcTypeRegistryInit,
  gcTypeSizeBytes,
} from "./tlab";

// Re-export all public GC constants, types, and functions.
export {
  GC_CARD_SHIFT,
  GC_CARD_SIZE,
  gcCardTableBase,
  gcCardTableEnsure,
  gcCardTableHeapBase,
  gcCardTableHeapEnd,
  gcCardTableIsDirty,
  gcCardTableLen,
  gcCardTableMark,
  gcClearCards,
  gcDirtyCardCount,
  gcScanDirtyCards,
  gcWriteBarrier,
} from "./card-table";
export {
  gcHandleCount,
  gcHandleFree,
  gcHandleGet,
  gcHandleNew,
  gcHandleSet,
  gcVisitHandles,
} from "./handle";
export {
  IMMIX_BLOCK_EVAC_CANDIDATE,
  IMMIX_BLOCK_LARGE,
  IMMIX_BLOCK_MARKED,
  IMMIX_BLOCK_RECYCLABLE,
  IMMIX_BLOCK_SIZE,
  IMMIX_LARGE_THRESHOLD,
  IMMIX_LINES_PER_BLOCK,
  IMMIX_LINE_SIZE,
  gcImmixAlloc,
  gcImmixBlockFlags,
  gcImmixBlockOf,
  gcImmixEvacCandidateCount,
  gcImmixMarkObject,
  gcImmixOldLiveBytes,
  gcImmixSweep,
} from "./immix";
export {
  GC_DEFAULT_NURSERY_HALF_BYTES,
  GC_FRAME_COUNT_OFFSET,
  GC_FRAME_PREV_OFFSET,
  GC_FRAME_ROOTS_OFFSET,
  gcMinorCollect,
  gcNurseryAlloc,
  gcNurseryContains,
  gcNurseryHalfSize,
  gcNurseryLiveBytes,
  gcNurseryMinorCount,
  gcNurseryPromotedBytes,
  gcNurseryTotalAllocatedBytes,
} from "./nursery";
export {
  GC_IN_MANAGED,
  GC_IN_NATIVE,
  GC_SAFEPOINT_PARKED,
  gcEnterNative,
  gcFrameInit,
  gcFrameSize,
  gcFrameSlotAddr,
  gcGlobalEpoch,
  gcLeaveNative,
  gcLookupStackMap,
  gcPopFrame,
  gcPushFrame,
  gcRegisterStackMap,
  gcSafepoint,
  gcSafepointSlow,
  gcSetStackMapFramePtr,
  gcSetTextBase,
  gcStackMapCount,
  gcStackMapFramePtr,
  gcStackMapStart,
  gcTextBase,
  gcThreadState,
  gcThreadTlabPtr,
  gcTopFrame,
  gcVisitAllRoots,
  gcWalkStackMapFrames,
} from "./safepoint";
export {
  GC_CARD_TABLE_PTR_ADDR,
  GC_EPOCH_ADDR,
  GC_FLAG_FORWARDED,
  GC_FLAG_LARGE,
  GC_FLAG_MARKED,
  GC_FLAG_OLD,
  GC_FLAG_PINNED,
  GC_GLOBAL_LOCK_ADDR,
  GC_HDR_SIZE,
  GC_PROMOTE_AGE,
  GC_RUNTIME_PTR_ADDR,
  GC_TLAB_SIZE,
  GC_TYPE_DEAD,
  GC_TYPE_DESC_STRIDE,
  GC_TYPE_FLAG_REF_ARRAY,
  GcStats,
  gcAlignPayloadSize,
  gcObjAge,
  gcObjFlags,
  gcObjForwardPtr,
  gcObjSetAge,
  gcObjSetFlags,
  gcObjSizeBytes,
  gcObjTypeId,
  gcRegisterType,
  gcRegisterTypeTable,
  gcTlabAlloc,
  gcTlabCursor,
  gcTlabInit,
  gcTlabLimit,
  gcTlabRemaining,
  gcTlabReset,
  gcTlabUsed,
  gcTypeCount,
  gcTypeFinalizer,
  gcTypeIsRefArray,
  gcTypePtrBitmap,
  gcTypeSizeBytes,
} from "./tlab";

// Growable mark worklist & marked-nursery tracking list for iterative major GC
// (zero recursion, zero arena leak, handles multi-TLAB gaps safely).
let gMarkWorklist: usize = 0;
let gMarkCap: i32 = 0;
let gMarkLen: i32 = 0;

let gNurseryMarkedList: usize = 0;
let gNurseryMarkedCap: i32 = 0;
let gNurseryMarkedLen: i32 = 0;

function pushMarkWorklist(obj: usize): void {
  if (gMarkLen >= gMarkCap) {
    let newCap = gMarkCap * 2 if gMarkCap > 0 else 1024;
    let byteLen = (newCap as usize) * (sizeof(usize) as usize);
    let pages = gcPagesForBytes(byteLen);
    if (pages <= 0) return;
    let buf = gcGrowPagesUnlocked(pages);
    if (buf == 0) return;
    if (gMarkWorklist != 0 && gMarkLen > 0) {
      copyBytes(buf, gMarkWorklist, (gMarkLen as usize) * (sizeof(usize) as usize));
    }
    gMarkWorklist = buf;
    gMarkCap = (((pages as usize) << 16) / (sizeof(usize) as usize)) as i32;
  }
  unsafe {
    (gMarkWorklist as usize*)[gMarkLen] = obj;
  }
  gMarkLen += 1;
}

function pushNurseryMarked(obj: usize): void {
  if (gNurseryMarkedLen >= gNurseryMarkedCap) {
    let newCap = gNurseryMarkedCap * 2 if gNurseryMarkedCap > 0 else 1024;
    let byteLen = (newCap as usize) * (sizeof(usize) as usize);
    let pages = gcPagesForBytes(byteLen);
    if (pages <= 0) return;
    let buf = gcGrowPagesUnlocked(pages);
    if (buf == 0) return;
    if (gNurseryMarkedList != 0 && gNurseryMarkedLen > 0) {
      copyBytes(buf, gNurseryMarkedList, (gNurseryMarkedLen as usize) * (sizeof(usize) as usize));
    }
    gNurseryMarkedList = buf;
    gNurseryMarkedCap = (((pages as usize) << 16) / (sizeof(usize) as usize)) as i32;
  }
  unsafe {
    (gNurseryMarkedList as usize*)[gNurseryMarkedLen] = obj;
  }
  gNurseryMarkedLen += 1;
}

function majorMarkRef(obj: usize): void {
  if (obj == 0) return;
  if (gcNurseryContains(obj)) {
    let f = gcObjFlags(obj);
    if ((f & GC_FLAG_MARKED) == 0u8) {
      gcObjSetFlags(obj, f | GC_FLAG_MARKED);
      pushNurseryMarked(obj);
      pushMarkWorklist(obj);
    }
    return;
  }
  if (gcImmixMarkObject(obj)) {
    pushMarkWorklist(obj);
  }
}

function majorMarkSlot(slotAddr: usize): void {
  if (slotAddr == 0) return;
  unsafe {
    let obj = (slotAddr as usize*)[0];
    if (obj != 0) majorMarkRef(obj);
  }
}

function majorTraceObject(obj: usize): void {
  let typeId = gcObjTypeId(obj);
  if (typeId == GC_TYPE_DEAD) return;
  let sizeBytes = gcObjSizeBytes(obj) as usize;
  let numSlots = sizeBytes >> 3;

  if (gcTypeIsRefArray(typeId)) {
    for (let i: usize = 0; i < numSlots; i += 1) {
      unsafe {
        let child = ((obj + (i << 3)) as usize*)[0];
        if (child != 0) majorMarkRef(child);
      }
    }
    return;
  }

  let bitmap = gcTypePtrBitmap(typeId);
  if (bitmap == (0 as u64)) return;
  let limit = numSlots if numSlots < 64 else 64;
  for (let i: usize = 0; i < limit; i += 1) {
    if (((bitmap >> (i as u64)) & (1 as u64)) != (0 as u64)) {
      unsafe {
        let child = ((obj + (i << 3)) as usize*)[0];
        if (child != 0) majorMarkRef(child);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Public lifecycle & collection entrypoints
// ---------------------------------------------------------------------------

// Idempotent GC initialization. `nurseryBytes` sets the half-space size (0 -> 1 MB default).
export function gcInit(nurseryBytes: usize): void {
  if (gcRuntimeIsInitialized() && gcNurseryInitialized()) return;
  gcEnsureRuntimeState();
  gcTypeRegistryInit();
  gcHandleInit();
  gcImmixInit();
  let halfBytes = nurseryBytes if nurseryBytes > 0 else GC_DEFAULT_NURSERY_HALF_BYTES;
  gcNurseryInit(halfBytes);
  // Seed card table over current linear memory top so initial old-gen blocks are covered immediately.
  let base = gcNurseryToStart();
  if (gcCardTableBase() == 0) {
    gcCardTableInit(base, halfBytes * 2);
  }
  let tlab = gcThreadTlabPtr();
  if (tlab != 0 && gcTlabRemaining(tlab) == 0) {
    gcNurseryRefillTlab(tlab, GC_TLAB_SIZE);
  }
  gcRuntimeMarkInitialized();
}

// Runs a full stop-the-world minor GC over all thread shadow stacks, handles, and dirty cards.
export function gcCollectMinor(): void {
  if (!gcNurseryInitialized()) gcInit(0);
  gcBeginStopTheWorld();
  gcMinorBegin();
  gcMinorScanAllThreadFrames();
  gcMinorScanAllStackMapFrames();
  gcMinorScanHandles();
  gcMinorScanDirtyCards();
  gcMinorFinish();
  gcResetAllTlabs();
  gcEndStopTheWorld();
}

// Runs a full stop-the-world major mark-sweep GC over nursery + Immix old generation.
// Reclaims unreachable old-gen objects (including cycles) and sweeps unmarked Immix lines/blocks.
export function gcCollectMajor(): void {
  if (!gcNurseryInitialized()) gcInit(0);
  gcBeginStopTheWorld();
  gMarkLen = 0;
  gNurseryMarkedLen = 0;

  gcImmixPrepareMark();

  // Seed worklist from every thread's shadow-stack `GcFrame` chain.
  let hw = gcThreadHighWater();
  let stride = sizeof(usize) as usize;
  for (let i: i32 = 0; i < hw; i += 1) {
    let frame = gcThreadFrameHeadAt(i);
    while (frame != 0) {
      let prev: usize = 0;
      let count: u32 = 0u32;
      unsafe {
        prev = ((frame + GC_FRAME_PREV_OFFSET) as usize*)[0];
        count = ((frame + GC_FRAME_COUNT_OFFSET) as u32*)[0];
        for (let r: u32 = 0u32; r < count; r += 1u32) {
          let obj = ((frame + GC_FRAME_ROOTS_OFFSET + (r as usize) * stride) as usize*)[0];
          if (obj != 0) majorMarkRef(obj);
        }
      }
      frame = prev;
    }
  }

  // Seed worklist from every thread's `.ms_stackmap` native frame chain (if registered).
  let smCount = gcStackMapCount();
  let textBase = gcTextBase();
  if (gcStackMapStart() != 0 && smCount > 0 && textBase != 0) {
    for (let i: i32 = 0; i < hw; i += 1) {
      let fp = gcThreadStackMapFpAt(i);
      if (fp != 0) {
        gcWalkStackMapFrames(fp, textBase, majorMarkSlot);
      }
    }
  }

  // Seed worklist from every live `GcHandle` slot.
  let hChunk = gcHandleChunkHead();
  while (hChunk != 0) {
    let used = gcHandleChunkCount(hChunk);
    for (let i: i32 = 0; i < used; i += 1) {
      let slot = gcHandleChunkSlotAt(hChunk, i);
      if (slot != 0) {
        unsafe {
          let obj = (slot as usize*)[0];
          if (obj != 0) majorMarkRef(obj);
        }
      }
    }
    hChunk = gcHandleChunkNext(hChunk);
  }

  // Drain mark worklist iteratively.
  while (gMarkLen > 0) {
    gMarkLen -= 1;
    let obj: usize = 0;
    unsafe {
      obj = (gMarkWorklist as usize*)[gMarkLen];
    }
    majorTraceObject(obj);
  }

  // Clear GC_FLAG_MARKED from every nursery object visited during this major GC.
  for (let i: i32 = 0; i < gNurseryMarkedLen; i += 1) {
    let obj: usize = 0;
    unsafe {
      obj = (gNurseryMarkedList as usize*)[i];
    }
    let f = gcObjFlags(obj);
    if ((f & GC_FLAG_MARKED) != 0u8) {
      gcObjSetFlags(obj, f & ~GC_FLAG_MARKED);
    }
  }
  gNurseryMarkedLen = 0;

  // Sweep Immix old gen lines, blocks, and large objects.
  gcImmixSweep();
  gcNurseryIncMajorCount();
  gcEndStopTheWorld();
}

// Primary GC allocation entrypoint:
//   1. Large objects (> 16 KB or > half nursery) go straight to Immix old gen.
//   2. Fast path: bump allocate from current thread's TLAB.
//   3. Slow path: refill TLAB from nursery.
//   4. On nursery full: trigger minor GC, refill TLAB, retry.
//   5. Fallback: major GC + direct Immix allocation.
export function gcAlloc(sizeBytes: usize, typeId: u16): usize {
  if (!gcNurseryInitialized()) gcInit(0);
  let payloadSize = gcAlignPayloadSize(sizeBytes);
  if (payloadSize == 0) return 0;
  let total = GC_HDR_SIZE + payloadSize;
  if (total < payloadSize) return 0;

  let halfSize = gcNurseryHalfSize();
  if (total > IMMIX_LARGE_THRESHOLD || total > GC_TLAB_SIZE || (halfSize > 0 && total > halfSize)) {
    let oldObj = gcImmixAlloc(payloadSize, typeId);
    if (oldObj != 0) gcNurseryRecordAlloc(total);
    return oldObj;
  }

  // Fast path: TLAB bump pointer.
  let tlab = gcThreadTlabPtr();
  let obj = gcTlabAlloc(tlab, payloadSize, typeId);
  if (obj != 0) {
    gcNurseryRecordAlloc(total);
    return obj;
  }

  // Slow path 1: refill TLAB from nursery.
  if (gcNurseryRefillTlab(tlab, total)) {
    obj = gcTlabAlloc(tlab, payloadSize, typeId);
    if (obj != 0) {
      gcNurseryRecordAlloc(total);
      return obj;
    }
  }

  // Slow path 2: minor GC, refill TLAB, retry.
  gcCollectMinor();
  if (gcNurseryRefillTlab(tlab, total)) {
    obj = gcTlabAlloc(tlab, payloadSize, typeId);
    if (obj != 0) {
      gcNurseryRecordAlloc(total);
      return obj;
    }
  }

  // Slow path 3: major GC fallback and direct old-gen allocation.
  gcCollectMajor();
  if (gcNurseryRefillTlab(tlab, total)) {
    obj = gcTlabAlloc(tlab, payloadSize, typeId);
    if (obj != 0) {
      gcNurseryRecordAlloc(total);
      return obj;
    }
  }

  let fallback = gcImmixAlloc(payloadSize, typeId);
  if (fallback != 0) gcNurseryRecordAlloc(total);
  return fallback;
}

export function gcGetStats(): GcStats {
  return gcSnapshotStats();
}

// ---------------------------------------------------------------------------
// C-ABI / compiler-lowered runtime symbol exports (Track 5 compatibility)
// ---------------------------------------------------------------------------

export function __ms_gc_alloc(sizeBytes: usize, typeId: u16): usize {
  return gcAlloc(sizeBytes, typeId);
}

export function __ms_gc_write_barrier(obj: usize, val: usize): void {
  gcWriteBarrier(obj, val);
}

export function __ms_gc_safepoint(): void {
  gcSafepoint();
}

export function __ms_gc_enter_native(): void {
  gcEnterNative();
}

export function __ms_gc_leave_native(): void {
  gcLeaveNative();
}

export function __ms_gc_push_frame(frame: usize): void {
  gcPushFrame(frame);
}

export function __ms_gc_pop_frame(frame: usize): void {
  gcPopFrame(frame);
}
