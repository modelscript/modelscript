// SPDX-License-Identifier: AGPL-3.0-or-later
// Persistent and scoped `GcHandle` table for C FFI pinning and global GC roots.
// Backed directly by `memory.grow` (zero dependency on `arena.ms`).
//
// Each handle slot is 16 bytes (8-byte aligned):
//   offset 0 (usize): obj      - current GC object pointer (updated in place on moving GC)
//   offset 8 (i32):   inUse    - 1 if allocated, 0 if on free list
//   offset 12 (i32):  nextFree - -1 when on free list, 0 when live
// The returned handle value is the address of slot offset 0, so reading `*handle`
// directly yields the current object pointer even in native C code.
// Uses linked fixed-size 64 KB chunks so returned handle addresses remain
// permanently stable across table growth (critical for C FFI pinning).

import { acquireGcLock, gcGrowPagesUnlocked, releaseGcLock } from "./tlab";

const HANDLE_SLOT_STRIDE: usize = 16;
const HANDLE_IN_USE_OFF: usize = 8;
const HANDLE_NEXT_FREE_OFF: usize = 12;

const CHUNK_HDR_SIZE: usize = 16;
const CHUNK_COUNT_OFF: usize = 8;
const CHUNK_CAP_OFF: usize = 12;

let gChunkHead: usize = 0;
let gChunkTail: usize = 0;
let gFreeSlotPtr: usize = 0;
let gHandleCap: i32 = 0;
let gHandleLiveCount: i32 = 0;

function allocHandleChunk(): bool {
  let chunkBuf = gcGrowPagesUnlocked(1);
  if (chunkBuf == 0) return false;
  let chunkBytes: usize = 65536;
  let slotCap = ((chunkBytes - CHUNK_HDR_SIZE) / HANDLE_SLOT_STRIDE) as i32;
  unsafe {
    (chunkBuf as usize*)[0] = 0;
    ((chunkBuf + CHUNK_COUNT_OFF) as i32*)[0] = 0;
    ((chunkBuf + CHUNK_CAP_OFF) as i32*)[0] = slotCap;
  }
  if (gChunkTail != 0) {
    unsafe {
      (gChunkTail as usize*)[0] = chunkBuf;
    }
    gChunkTail = chunkBuf;
  } else {
    gChunkHead = chunkBuf;
    gChunkTail = chunkBuf;
  }
  gHandleCap = gHandleCap + slotCap;
  return true;
}

export function gcHandleInit(): void {
  acquireGcLock();
  if (gChunkHead == 0) {
    allocHandleChunk();
  }
  releaseGcLock();
}

// Allocates a new GC handle initialized to `obj` and returns its slot address (or 0 on OOM).
export function gcHandleNew(obj: usize): usize {
  acquireGcLock();
  let slot: usize = 0;
  if (gFreeSlotPtr != 0) {
    slot = gFreeSlotPtr;
    unsafe {
      gFreeSlotPtr = (slot as usize*)[0];
      (slot as usize*)[0] = obj;
      ((slot + HANDLE_IN_USE_OFF) as i32*)[0] = 1;
      ((slot + HANDLE_NEXT_FREE_OFF) as i32*)[0] = 0;
    }
    gHandleLiveCount += 1;
    releaseGcLock();
    return slot;
  }

  if (gChunkTail == 0) {
    if (!allocHandleChunk()) {
      releaseGcLock();
      return 0;
    }
  }

  unsafe {
    let used = ((gChunkTail + CHUNK_COUNT_OFF) as i32*)[0];
    let cap = ((gChunkTail + CHUNK_CAP_OFF) as i32*)[0];
    if (used >= cap) {
      if (!allocHandleChunk()) {
        releaseGcLock();
        return 0;
      }
      used = 0;
    }
    slot = gChunkTail + CHUNK_HDR_SIZE + (used as usize) * HANDLE_SLOT_STRIDE;
    ((gChunkTail + CHUNK_COUNT_OFF) as i32*)[0] = used + 1;
    (slot as usize*)[0] = obj;
    ((slot + HANDLE_IN_USE_OFF) as i32*)[0] = 1;
    ((slot + HANDLE_NEXT_FREE_OFF) as i32*)[0] = 0;
  }
  gHandleLiveCount += 1;
  releaseGcLock();
  return slot;
}

export function gcHandleGet(handle: usize): usize {
  if (handle == 0) return 0;
  unsafe {
    return (handle as usize*)[0];
  }
}

export function gcHandleSet(handle: usize, obj: usize): void {
  if (handle == 0) return;
  unsafe {
    (handle as usize*)[0] = obj;
  }
}

export function gcHandleFree(handle: usize): void {
  if (handle == 0) return;
  acquireGcLock();
  unsafe {
    let inUse = ((handle + HANDLE_IN_USE_OFF) as i32*)[0];
    if (inUse == 0) {
      releaseGcLock();
      return;
    }
    ((handle + HANDLE_IN_USE_OFF) as i32*)[0] = 0;
    (handle as usize*)[0] = gFreeSlotPtr;
    ((handle + HANDLE_NEXT_FREE_OFF) as i32*)[0] = -1;
    gFreeSlotPtr = handle;
  }
  if (gHandleLiveCount > 0) gHandleLiveCount -= 1;
  releaseGcLock();
}

export function gcHandleCount(): i32 {
  return gHandleLiveCount;
}

export function gcHandleChunkHead(): usize {
  return gChunkHead;
}

export function gcHandleChunkCount(chunk: usize): i32 {
  if (chunk == 0) return 0;
  unsafe {
    return ((chunk + CHUNK_COUNT_OFF) as i32*)[0];
  }
}

export function gcHandleChunkNext(chunk: usize): usize {
  if (chunk == 0) return 0;
  unsafe {
    return (chunk as usize*)[0];
  }
}

// Returns slot address at index `i` within `chunk` if live, or `0` if free.
export function gcHandleChunkSlotAt(chunk: usize, idx: i32): usize {
  if (chunk == 0 || idx < 0) return 0;
  let slot = chunk + CHUNK_HDR_SIZE + (idx as usize) * HANDLE_SLOT_STRIDE;
  unsafe {
    if (((slot + HANDLE_IN_USE_OFF) as i32*)[0] == 0) return 0;
  }
  return slot;
}

// Invokes `visitor(slotAddr)` for every live GC handle slot so the GC can inspect and update it.
export function gcVisitHandles(visitor: usize): void {
  if (visitor == 0) return;
  let chunk = gChunkHead;
  while (chunk != 0) {
    let used = gcHandleChunkCount(chunk);
    for (let i: i32 = 0; i < used; i += 1) {
      let slot = gcHandleChunkSlotAt(chunk, i);
      if (slot != 0) {
        callIndirect1(visitor, slot);
      }
    }
    chunk = gcHandleChunkNext(chunk);
  }
}
