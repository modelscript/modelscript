// SPDX-License-Identifier: AGPL-3.0-or-later
// Safepoint coordination, Henderson shadow-stack (`GcFrame`) management,
// thread state transitions (`GC_IN_MANAGED` / `GC_IN_NATIVE` / `GC_SAFEPOINT_PARKED`),
// `.ms_stackmap` registration hook, and root visitation across all threads.
// Uses low-memory slot `GC_EPOCH_ADDR` (556) for fast inline epoch polling.

import { copyBytes } from "@modelscript/std/mem/bytes";
import { gcScanDirtyCards } from "./card-table";
import { gcVisitHandles } from "./handle";
import {
  GC_FRAME_COUNT_OFFSET,
  GC_FRAME_PREV_OFFSET,
  GC_FRAME_ROOTS_OFFSET,
  gcMinorEvacuateSlot,
  gcMinorScanFrameChain,
} from "./nursery";
import {
  GC_EPOCH_ADDR,
  GC_RUNTIME_PTR_ADDR,
  acquireGcLock,
  gcGrowPagesUnlocked,
  gcPagesForBytes,
  gcTlabReset,
  releaseGcLock,
} from "./tlab";

// Thread execution states for cooperative safepoints and C FFI boundaries.
export const GC_IN_MANAGED: i32 = 0;
export const GC_IN_NATIVE: i32 = 1;
export const GC_SAFEPOINT_PARKED: i32 = 2;

// Shared `GcRuntimeState` layout pointed to by low-memory slot `GC_RUNTIME_PTR_ADDR` (560):
//   0..3:   stopRequested (i32) - 1 while a stop-the-world pause is requested
//   4..7:   initialized (i32)   - 1 after `gcInit` completes
//   8..15:  threadTable (usize) - pointer to thread-state array
//   16..19: threadCap (i32)     - capacity of `threadTable`
//   20..23: threadHighWater (i32)
//   24..31: stackMapStart (usize)
//   32..35: stackMapCount (i32)
//   36..39: reserved (alignment padding)
//   40..47: textBase (usize)
const RT_STATE_SIZE: usize = 64;
const RT_STOP_REQ_OFF: usize = 0;
const RT_INITIALIZED_OFF: usize = 4;
const RT_THREAD_TABLE_OFF: usize = 8;
const RT_THREAD_CAP_OFF: usize = 16;
const RT_THREAD_HW_OFF: usize = 20;
const RT_STACKMAP_START_OFF: usize = 24;
const RT_STACKMAP_COUNT_OFF: usize = 32;
const RT_TEXT_BASE_OFF: usize = 40;

// Per-thread state record layout (64 bytes, embedded TLAB at offset 32):
//   0..7:   topFrame (usize)   - head of Henderson `GcFrame` linked list
//   8..11:  state (i32)        - GC_IN_MANAGED / GC_IN_NATIVE / GC_SAFEPOINT_PARKED
//   12..15: localEpoch (i32)   - last observed `GC_EPOCH_ADDR`
//   16..19: tid (i32)          - OS/runtime thread ID
//   20..23: inUse (i32)        - 1 if slot is initialized
//   24..31: stackMapFp (usize) - active native frame pointer for `.ms_stackmap` unwinding
//   32..55: tlab (24B)         - inline `GcTlab` struct (cursor, limit, start)
//   56..63: reserved
const TS_STRIDE: usize = 64;
const TS_TOP_FRAME_OFF: usize = 0;
const TS_STATE_OFF: usize = 8;
const TS_LOCAL_EPOCH_OFF: usize = 12;
const TS_TID_OFF: usize = 16;
const TS_IN_USE_OFF: usize = 20;
const TS_STACKMAP_FP_OFF: usize = 24;
const TS_TLAB_OFF: usize = 32;
const TS_INITIAL_CAP: i32 = 64;

// `.ms_stackmap` entry layout (24 bytes, little-endian, matching `elf64.ms`):
//   [0..7]   u64 pcOffset (offset from .text base of safepoint return address)
//   [8..11]  u32 frameSize
//   [12..15] u32 calleeSavedRegMask
//   [16..23] u64 stackSlotBitmap (bit i = 1 if frame slot i holds live MIR_TY_GCREF)
const SM_ENTRY_SIZE: usize = 24;
const SM_PC_OFFSET_OFF: usize = 0;
const SM_BITMAP_OFF: usize = 16;
const SM_MAX_UNWIND_DEPTH: i32 = 4096;

let gThreadTable: usize = 0;
let gThreadCap: i32 = 0;
let gThreadHighWater: i32 = 0;

// `.ms_stackmap` registration table (for native stack-unwinding backends in M5).
let gStackMapStart: usize = 0;
let gStackMapCount: i32 = 0;
let gTextBase: usize = 0;

export function gcEnsureRuntimeState(): usize {
  unsafe {
    let existing = (GC_RUNTIME_PTR_ADDR as usize*)[0];
    if (existing != 0) return existing;
  }
  acquireGcLock();
  unsafe {
    let existing = (GC_RUNTIME_PTR_ADDR as usize*)[0];
    if (existing != 0) {
      releaseGcLock();
      return existing;
    }
    let page = gcGrowPagesUnlocked(1);
    if (page == 0) {
      releaseGcLock();
      return 0;
    }
    (GC_RUNTIME_PTR_ADDR as usize*)[0] = page;
    releaseGcLock();
    return page;
  }
}

export function gcRuntimeIsInitialized(): bool {
  let rt: usize = 0;
  unsafe {
    rt = (GC_RUNTIME_PTR_ADDR as usize*)[0];
    if (rt == 0) return false;
    return atomicLoad<i32>((rt + RT_INITIALIZED_OFF) as i32*, 0) != 0;
  }
}

export function gcRuntimeMarkInitialized(): void {
  let rt = gcEnsureRuntimeState();
  if (rt == 0) return;
  unsafe {
    atomicStore<i32>((rt + RT_INITIALIZED_OFF) as i32*, 1, 0);
  }
}

function ensureThreadTableCapacity(neededIdx: i32): bool {
  if (gThreadTable != 0 && neededIdx < gThreadCap) return true;
  let newCap = gThreadCap if gThreadCap > 0 else TS_INITIAL_CAP;
  while (newCap <= neededIdx) {
    newCap = newCap * 2;
  }
  let byteLen = (newCap as usize) * TS_STRIDE;
  let pages = gcPagesForBytes(byteLen);
  if (pages <= 0) return false;
  let buf = gcGrowPagesUnlocked(pages);
  if (buf == 0) return false;
  if (gThreadTable != 0 && gThreadHighWater > 0) {
    copyBytes(buf, gThreadTable, (gThreadHighWater as usize) * TS_STRIDE);
  }
  gThreadTable = buf;
  gThreadCap = (((pages as usize) << 16) / TS_STRIDE) as i32;
  unsafe {
    let rt = (GC_RUNTIME_PTR_ADDR as usize*)[0];
    if (rt != 0) {
      ((rt + RT_THREAD_TABLE_OFF) as usize*)[0] = gThreadTable;
      ((rt + RT_THREAD_CAP_OFF) as i32*)[0] = gThreadCap;
    }
  }
  return true;
}

export function gcThreadStatePtr(): usize {
  let tid = threadId();
  if (tid < 0) tid = 0;
  if (gThreadTable != 0 && tid < gThreadCap) {
    let entry = gThreadTable + (tid as usize) * TS_STRIDE;
    unsafe {
      if (((entry + TS_IN_USE_OFF) as i32*)[0] != 0) return entry;
    }
  }
  gcEnsureRuntimeState();
  acquireGcLock();
  if (!ensureThreadTableCapacity(tid)) {
    releaseGcLock();
    return 0;
  }
  let entry = gThreadTable + (tid as usize) * TS_STRIDE;
  unsafe {
    if (((entry + TS_IN_USE_OFF) as i32*)[0] == 0) {
      ((entry + TS_TOP_FRAME_OFF) as usize*)[0] = 0;
      ((entry + TS_STATE_OFF) as i32*)[0] = GC_IN_MANAGED;
      ((entry + TS_LOCAL_EPOCH_OFF) as i32*)[0] = atomicLoad<i32>(GC_EPOCH_ADDR as i32*, 0);
      ((entry + TS_TID_OFF) as i32*)[0] = tid;
      ((entry + TS_IN_USE_OFF) as i32*)[0] = 1;
      ((entry + TS_STACKMAP_FP_OFF) as usize*)[0] = 0;
    }
    if (tid + 1 > gThreadHighWater) {
      gThreadHighWater = tid + 1;
      let rt = (GC_RUNTIME_PTR_ADDR as usize*)[0];
      if (rt != 0) ((rt + RT_THREAD_HW_OFF) as i32*)[0] = gThreadHighWater;
    }
  }
  releaseGcLock();
  return entry;
}

export function gcThreadTlabPtr(): usize {
  let ts = gcThreadStatePtr();
  if (ts == 0) return 0;
  return ts + TS_TLAB_OFF;
}

export function gcResetAllTlabs(): void {
  if (gThreadTable == 0) return;
  for (let i: i32 = 0; i < gThreadHighWater; i += 1) {
    let entry = gThreadTable + (i as usize) * TS_STRIDE;
    unsafe {
      if (((entry + TS_IN_USE_OFF) as i32*)[0] != 0) {
        gcTlabReset(entry + TS_TLAB_OFF);
      }
    }
  }
}

// Scans Henderson shadow-stack frames for every registered thread during minor GC.
export function gcMinorScanAllThreadFrames(): void {
  if (gThreadTable == 0) return;
  for (let i: i32 = 0; i < gThreadHighWater; i += 1) {
    let entry = gThreadTable + (i as usize) * TS_STRIDE;
    unsafe {
      if (((entry + TS_IN_USE_OFF) as i32*)[0] != 0) {
        let head = ((entry + TS_TOP_FRAME_OFF) as usize*)[0];
        if (head != 0) gcMinorScanFrameChain(head);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Henderson shadow-stack `GcFrame` helpers
// ---------------------------------------------------------------------------

export function gcFrameSize(rootCount: i32): usize {
  let n = rootCount if rootCount > 0 else 0;
  return GC_FRAME_ROOTS_OFFSET + (n as usize) * (sizeof(usize) as usize);
}

export function gcFrameSlotAddr(frame: usize, idx: i32): usize {
  if (frame == 0 || idx < 0) return 0;
  return frame + GC_FRAME_ROOTS_OFFSET + (idx as usize) * (sizeof(usize) as usize);
}

export function gcFrameInit(frame: usize, rootCount: u32): void {
  if (frame == 0) return;
  unsafe {
    ((frame + GC_FRAME_PREV_OFFSET) as usize*)[0] = 0;
    ((frame + GC_FRAME_COUNT_OFFSET) as u32*)[0] = rootCount;
    ((frame + GC_FRAME_COUNT_OFFSET + 4) as u32*)[0] = 0u32;
    let stride = sizeof(usize) as usize;
    for (let i: u32 = 0u32; i < rootCount; i += 1u32) {
      ((frame + GC_FRAME_ROOTS_OFFSET + (i as usize) * stride) as usize*)[0] = 0;
    }
  }
}

export function gcPushFrame(frame: usize): void {
  if (frame == 0) return;
  let ts = gcThreadStatePtr();
  if (ts == 0) return;
  unsafe {
    let prev = ((ts + TS_TOP_FRAME_OFF) as usize*)[0];
    ((frame + GC_FRAME_PREV_OFFSET) as usize*)[0] = prev;
    ((ts + TS_TOP_FRAME_OFF) as usize*)[0] = frame;
  }
}

export function gcPopFrame(frame: usize): void {
  let ts = gcThreadStatePtr();
  if (ts == 0) return;
  unsafe {
    if (frame != 0) {
      let prev = ((frame + GC_FRAME_PREV_OFFSET) as usize*)[0];
      ((ts + TS_TOP_FRAME_OFF) as usize*)[0] = prev;
    } else {
      let cur = ((ts + TS_TOP_FRAME_OFF) as usize*)[0];
      if (cur != 0) {
        let prev = ((cur + GC_FRAME_PREV_OFFSET) as usize*)[0];
        ((ts + TS_TOP_FRAME_OFF) as usize*)[0] = prev;
      }
    }
  }
}

export function gcTopFrame(): usize {
  let ts = gcThreadStatePtr();
  if (ts == 0) return 0;
  unsafe {
    return ((ts + TS_TOP_FRAME_OFF) as usize*)[0];
  }
}

// ---------------------------------------------------------------------------
// Thread state transitions & safepoints
// ---------------------------------------------------------------------------

export function gcGlobalEpoch(): i32 {
  unsafe {
    return atomicLoad<i32>(GC_EPOCH_ADDR as i32*, 0);
  }
}

export function gcBumpEpoch(): i32 {
  unsafe {
    let cur = atomicLoad<i32>(GC_EPOCH_ADDR as i32*, 0);
    let next = cur + 1;
    atomicStore<i32>(GC_EPOCH_ADDR as i32*, next, 0);
    return next;
  }
}

export function gcThreadState(): i32 {
  let ts = gcThreadStatePtr();
  if (ts == 0) return GC_IN_MANAGED;
  unsafe {
    return atomicLoad<i32>((ts + TS_STATE_OFF) as i32*, 0);
  }
}

export function gcEnterNative(): void {
  let ts = gcThreadStatePtr();
  if (ts == 0) return;
  unsafe {
    atomicStore<i32>((ts + TS_STATE_OFF) as i32*, GC_IN_NATIVE, 0);
  }
}

export function gcLeaveNative(): void {
  let ts = gcThreadStatePtr();
  if (ts == 0) return;
  unsafe {
    atomicStore<i32>((ts + TS_STATE_OFF) as i32*, GC_IN_MANAGED, 0);
  }
  gcSafepoint();
}

export function gcSafepointSlow(): void {
  let ts = gcThreadStatePtr();
  if (ts == 0) return;
  let rt = gcEnsureRuntimeState();
  unsafe {
    atomicStore<i32>((ts + TS_STATE_OFF) as i32*, GC_SAFEPOINT_PARKED, 0);
    if (rt != 0) {
      while (atomicLoad<i32>((rt + RT_STOP_REQ_OFF) as i32*, 0) != 0) {
        threadYield();
      }
    }
    let epoch = atomicLoad<i32>(GC_EPOCH_ADDR as i32*, 0);
    ((ts + TS_LOCAL_EPOCH_OFF) as i32*)[0] = epoch;
    atomicStore<i32>((ts + TS_STATE_OFF) as i32*, GC_IN_MANAGED, 0);
  }
}

export function gcSafepoint(): void {
  let ts = gcThreadStatePtr();
  if (ts == 0) return;
  unsafe {
    let globalEpoch = atomicLoad<i32>(GC_EPOCH_ADDR as i32*, 0);
    let localEpoch = ((ts + TS_LOCAL_EPOCH_OFF) as i32*)[0];
    if (localEpoch != globalEpoch) {
      gcSafepointSlow();
    }
  }
}

export function gcBeginStopTheWorld(): void {
  let rt = gcEnsureRuntimeState();
  if (rt != 0) {
    unsafe {
      atomicStore<i32>((rt + RT_STOP_REQ_OFF) as i32*, 1, 0);
    }
  }
  gcBumpEpoch();
  let myTid = threadId();
  if (myTid < 0) myTid = 0;
  if (gThreadTable == 0) return;
  for (let i: i32 = 0; i < gThreadHighWater; i += 1) {
    if (i == myTid) continue;
    let entry = gThreadTable + (i as usize) * TS_STRIDE;
    unsafe {
      if (((entry + TS_IN_USE_OFF) as i32*)[0] == 0) continue;
      while (true) {
        let st = atomicLoad<i32>((entry + TS_STATE_OFF) as i32*, 0);
        if (st == GC_IN_NATIVE || st == GC_SAFEPOINT_PARKED) break;
        threadYield();
      }
    }
  }
}

export function gcEndStopTheWorld(): void {
  let rt = gcEnsureRuntimeState();
  if (rt != 0) {
    unsafe {
      atomicStore<i32>((rt + RT_STOP_REQ_OFF) as i32*, 0, 0);
    }
  }
  let epoch = gcGlobalEpoch();
  let ts = gcThreadStatePtr();
  if (ts != 0) {
    unsafe {
      ((ts + TS_LOCAL_EPOCH_OFF) as i32*)[0] = epoch;
    }
  }
}

// ---------------------------------------------------------------------------
// `.ms_stackmap` registration hook (M5 native backends)
// ---------------------------------------------------------------------------

export function gcRegisterStackMap(startPtr: usize, count: i32): void {
  let rt = gcEnsureRuntimeState();
  let clamped = count if count > 0 else 0;
  acquireGcLock();
  gStackMapStart = startPtr;
  gStackMapCount = clamped;
  if (rt != 0) {
    unsafe {
      ((rt + RT_STACKMAP_START_OFF) as usize*)[0] = startPtr;
      ((rt + RT_STACKMAP_COUNT_OFF) as i32*)[0] = clamped;
    }
  }
  releaseGcLock();
}

export function gcStackMapStart(): usize {
  return gStackMapStart;
}

export function gcStackMapCount(): i32 {
  return gStackMapCount;
}

export function gcSetTextBase(base: usize): void {
  let rt = gcEnsureRuntimeState();
  acquireGcLock();
  gTextBase = base;
  if (rt != 0) {
    unsafe {
      ((rt + RT_TEXT_BASE_OFF) as usize*)[0] = base;
    }
  }
  releaseGcLock();
}

export function gcTextBase(): usize {
  return gTextBase;
}

export function gcSetStackMapFramePtr(fp: usize): void {
  let ts = gcThreadStatePtr();
  if (ts == 0) return;
  unsafe {
    ((ts + TS_STACKMAP_FP_OFF) as usize*)[0] = fp;
  }
}

export function gcStackMapFramePtr(): usize {
  let ts = gcThreadStatePtr();
  if (ts == 0) return 0;
  unsafe {
    return ((ts + TS_STACKMAP_FP_OFF) as usize*)[0];
  }
}

export function gcThreadStackMapFpAt(idx: i32): usize {
  if (gThreadTable == 0 || idx < 0 || idx >= gThreadHighWater) return 0;
  let entry = gThreadTable + (idx as usize) * TS_STRIDE;
  unsafe {
    if (((entry + TS_IN_USE_OFF) as i32*)[0] == 0) return 0;
    return ((entry + TS_STACKMAP_FP_OFF) as usize*)[0];
  }
}

// Looks up a 24-byte `.ms_stackmap` entry by safepoint return-address `pcOffset`.
// Returns the pointer to the matching entry, or `0` if not found.
export function gcLookupStackMap(pcOffset: u64): usize {
  if (gStackMapStart == 0 || gStackMapCount <= 0) return 0;
  for (let i: i32 = 0; i < gStackMapCount; i += 1) {
    let entry = gStackMapStart + (i as usize) * SM_ENTRY_SIZE;
    unsafe {
      let entryOff = ((entry + SM_PC_OFFSET_OFF) as u64*)[0];
      if (entryOff == pcOffset) return entry;
    }
  }
  return 0;
}

// Walks a native frame-pointer chain starting at `fp` (caller frame layout:
// `*(usize*)fp == prevFp`, `*(usize*)(fp + sizeof(usize)) == retPc`).
// For each frame whose `(retPc - textBase)` matches a registered `.ms_stackmap` entry,
// invokes `visitor(slotAddr)` for every set bit `i` in `0..63` of `stackSlotBitmap`.
//
// Stack slot address convention:
//   Matches `x64-mir.ms` where `frameDisp(ra, off) = -off` for RBP-based frames and
//   `slotIdx = ra.valLocIdx[v] >> 3` (negative displacement below `fp`/`rbp`),
//   so slot `0` resides at `fp - 8` and slot `i` resides at `fp - ((i + 1) * 8)`.
//
// Returns the number of frames matched in the `.ms_stackmap` table.
export function gcWalkStackMapFrames(fp: usize, textBase: usize, visitor: (usize) => void): i32 {
  if (fp == 0 || textBase == 0 || gStackMapStart == 0 || gStackMapCount <= 0) return 0;
  let ptrSize = sizeof(usize) as usize;
  let alignMask = ptrSize - 1;
  let curFp = fp;
  let matched: i32 = 0;
  let depth: i32 = 0;
  while (curFp != 0 && depth < SM_MAX_UNWIND_DEPTH) {
    if ((curFp & alignMask) != 0) break;
    let prevFp: usize = 0;
    let retPc: usize = 0;
    unsafe {
      prevFp = (curFp as usize*)[0];
      retPc = ((curFp + ptrSize) as usize*)[0];
    }
    if (retPc >= textBase) {
      let pcOff = (retPc - textBase) as u64;
      let entry = gcLookupStackMap(pcOff);
      if (entry != 0) {
        let bitmap: u64 = 0 as u64;
        unsafe {
          bitmap = ((entry + SM_BITMAP_OFF) as u64*)[0];
        }
        if (bitmap != (0 as u64)) {
          for (let i: u64 = 0 as u64; i < (64 as u64); i += (1 as u64)) {
            let shifted = bitmap >> i;
            if (shifted == (0 as u64)) break;
            if ((shifted & (1 as u64)) != (0 as u64)) {
              let slotOff = ((i + (1 as u64)) << (3 as u64)) as usize;
              if (curFp > slotOff) {
                visitor(curFp - slotOff);
              }
            }
          }
        }
        matched += 1;
      }
    }
    if (prevFp == 0 || prevFp <= curFp) break;
    curFp = prevFp;
    depth += 1;
  }
  return matched;
}

// Raw function-pointer variant of `gcWalkStackMapFrames` for `gcVisitAllRoots`.
export function gcWalkStackMapFramesRaw(fp: usize, textBase: usize, visitor: usize): i32 {
  if (fp == 0 || textBase == 0 || visitor == 0 || gStackMapStart == 0 || gStackMapCount <= 0) return 0;
  let ptrSize = sizeof(usize) as usize;
  let alignMask = ptrSize - 1;
  let curFp = fp;
  let matched: i32 = 0;
  let depth: i32 = 0;
  while (curFp != 0 && depth < SM_MAX_UNWIND_DEPTH) {
    if ((curFp & alignMask) != 0) break;
    let prevFp: usize = 0;
    let retPc: usize = 0;
    unsafe {
      prevFp = (curFp as usize*)[0];
      retPc = ((curFp + ptrSize) as usize*)[0];
    }
    if (retPc >= textBase) {
      let pcOff = (retPc - textBase) as u64;
      let entry = gcLookupStackMap(pcOff);
      if (entry != 0) {
        let bitmap: u64 = 0 as u64;
        unsafe {
          bitmap = ((entry + SM_BITMAP_OFF) as u64*)[0];
        }
        if (bitmap != (0 as u64)) {
          for (let i: u64 = 0 as u64; i < (64 as u64); i += (1 as u64)) {
            let shifted = bitmap >> i;
            if (shifted == (0 as u64)) break;
            if ((shifted & (1 as u64)) != (0 as u64)) {
              let slotOff = ((i + (1 as u64)) << (3 as u64)) as usize;
              if (curFp > slotOff) {
                callIndirect1(visitor, curFp - slotOff);
              }
            }
          }
        }
        matched += 1;
      }
    }
    if (prevFp == 0 || prevFp <= curFp) break;
    curFp = prevFp;
    depth += 1;
  }
  return matched;
}

// Scans `.ms_stackmap` native frames for every registered thread during minor GC.
export function gcMinorScanAllStackMapFrames(): i32 {
  if (gStackMapStart == 0 || gStackMapCount <= 0 || gTextBase == 0 || gThreadTable == 0) return 0;
  let total: i32 = 0;
  for (let i: i32 = 0; i < gThreadHighWater; i += 1) {
    let entry = gThreadTable + (i as usize) * TS_STRIDE;
    unsafe {
      if (((entry + TS_IN_USE_OFF) as i32*)[0] == 0) continue;
      let fp = ((entry + TS_STACKMAP_FP_OFF) as usize*)[0];
      if (fp != 0) {
        total += gcWalkStackMapFrames(fp, gTextBase, gcMinorEvacuateSlot);
      }
    }
  }
  return total;
}

// ---------------------------------------------------------------------------
// Root visitation across all threads + handles + dirty cards
// ---------------------------------------------------------------------------

export function gcVisitThreadFrames(visitor: usize): void {
  if (visitor == 0 || gThreadTable == 0) return;
  let stride = sizeof(usize) as usize;
  for (let i: i32 = 0; i < gThreadHighWater; i += 1) {
    let entry = gThreadTable + (i as usize) * TS_STRIDE;
    unsafe {
      if (((entry + TS_IN_USE_OFF) as i32*)[0] == 0) continue;
      let frame = ((entry + TS_TOP_FRAME_OFF) as usize*)[0];
      while (frame != 0) {
        let prev = ((frame + GC_FRAME_PREV_OFFSET) as usize*)[0];
        let count = ((frame + GC_FRAME_COUNT_OFFSET) as u32*)[0];
        for (let r: u32 = 0u32; r < count; r += 1u32) {
          let slotAddr = frame + GC_FRAME_ROOTS_OFFSET + (r as usize) * stride;
          callIndirect1(visitor, slotAddr);
        }
        frame = prev;
      }
    }
  }
}

// Visits all shadow-stack `GcFrame` root slots, `.ms_stackmap` native frames,
// all live `GcHandle` slots, and dirty cards.
export function gcVisitAllRoots(slotVisitor: usize, cardVisitor: usize): void {
  if (slotVisitor != 0) {
    gcVisitThreadFrames(slotVisitor);
    if (gStackMapStart != 0 && gStackMapCount > 0 && gTextBase != 0 && gThreadTable != 0) {
      for (let i: i32 = 0; i < gThreadHighWater; i += 1) {
        let fp = gcThreadStackMapFpAt(i);
        if (fp != 0) {
          gcWalkStackMapFramesRaw(fp, gTextBase, slotVisitor);
        }
      }
    }
    gcVisitHandles(slotVisitor);
  }
  if (cardVisitor != 0) {
    gcScanDirtyCards(cardVisitor);
  }
}

// Exported accessors for major GC root walking without indirect calls.
export function gcThreadTablePtr(): usize {
  return gThreadTable;
}

export function gcThreadHighWater(): i32 {
  return gThreadHighWater;
}

export function gcThreadFrameHeadAt(idx: i32): usize {
  if (gThreadTable == 0 || idx < 0 || idx >= gThreadHighWater) return 0;
  let entry = gThreadTable + (idx as usize) * TS_STRIDE;
  unsafe {
    if (((entry + TS_IN_USE_OFF) as i32*)[0] == 0) return 0;
    return ((entry + TS_TOP_FRAME_OFF) as usize*)[0];
  }
}
