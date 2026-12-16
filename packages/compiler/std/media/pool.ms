// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-Copy Fixed-Capacity Buffer Pool with Explicit Consumer Reference Counting & Fences.
// Zero-allocation: operates strictly on caller-provided slot array and backing memory/VMOs.

import { KERR_BUSY, KERR_INVAL, KERR_NOSPC, KERR_OK, memZero } from "../sys/core/types";

export const SLOT_FREE: i32 = 0;
export const SLOT_PRODUCING: i32 = 1;
export const SLOT_READY: i32 = 2;
export const SLOT_CONSUMING: i32 = 3;

export struct MediaBufferSlot {
  state: i32;
  byteSize: i32;
  vmoHandle: i32;
  pendingConsumers: i32;
  acquireFence: i32;
  releaseFence: i32;
  flags: i32;
  _pad0: i32;
  dataPtr: usize;
  ptsNs: i64;
  seq: i64;
}

export struct MediaBufferPool {
  slotCount: i32;
  slotByteSize: i32;
  formatKind: i32;
  allocCount: i32;
  slotsPtr: usize;
  nextSeq: i64;
}

export fn mediaPoolRequiredBytes(slotCount: i32): i32 {
  if (slotCount <= 0) return 0;
  return slotCount * (sizeof(MediaBufferSlot) as i32);
}

export fn mediaPoolSlotPtr(poolPtr: usize, slotIdx: i32): usize {
  if (poolPtr == 0 || slotIdx < 0) return 0;
  let pool: MediaBufferPool = changetype<MediaBufferPool>(poolPtr);
  if (pool.slotsPtr == 0 || slotIdx >= pool.slotCount) return 0;
  return pool.slotsPtr + ((slotIdx * (sizeof(MediaBufferSlot) as i32)) as usize);
}

export fn mediaPoolInitAt(
  poolPtr: usize,
  memPtr: usize,
  slotCount: i32,
  slotByteSize: i32,
  formatKind: i32
): usize {
  if (poolPtr == 0 || memPtr == 0 || slotCount <= 0 || slotByteSize <= 0) return 0;
  let pool: MediaBufferPool = changetype<MediaBufferPool>(poolPtr);
  pool.slotCount = slotCount;
  pool.slotByteSize = slotByteSize;
  pool.formatKind = formatKind;
  pool.allocCount = 0;
  pool.slotsPtr = memPtr;
  pool.nextSeq = 1 as i64;

  memZero(memPtr, mediaPoolRequiredBytes(slotCount));
  for (let i: i32 = 0; i < slotCount; i++) {
    let sp: usize = mediaPoolSlotPtr(poolPtr, i);
    let s: MediaBufferSlot = changetype<MediaBufferSlot>(sp);
    s.state = SLOT_FREE;
    s.vmoHandle = -1;
  }
  return poolPtr;
}

export fn mediaPoolAttachSlot(
  poolPtr: usize,
  slotIdx: i32,
  dataPtr: usize,
  byteSize: i32,
  vmoHandle: i32
): i32 {
  let sp: usize = mediaPoolSlotPtr(poolPtr, slotIdx);
  if (sp == 0 || dataPtr == 0 || byteSize <= 0) return KERR_INVAL;
  let s: MediaBufferSlot = changetype<MediaBufferSlot>(sp);
  s.dataPtr = dataPtr;
  s.byteSize = byteSize;
  s.vmoHandle = vmoHandle;
  s.state = SLOT_FREE;
  s.pendingConsumers = 0;
  return KERR_OK;
}

export fn mediaPoolAcquireProduce(poolPtr: usize): i32 {
  if (poolPtr == 0) return KERR_INVAL;
  let pool: MediaBufferPool = changetype<MediaBufferPool>(poolPtr);
  if (pool.slotsPtr == 0 || pool.slotCount <= 0) return KERR_INVAL;

  for (let i: i32 = 0; i < pool.slotCount; i++) {
    let sp: usize = mediaPoolSlotPtr(poolPtr, i);
    let s: MediaBufferSlot = changetype<MediaBufferSlot>(sp);
    if (s.state == SLOT_FREE && s.dataPtr != 0 && s.byteSize > 0) {
      s.state = SLOT_PRODUCING;
      s.pendingConsumers = 0;
      s.acquireFence = 0;
      s.releaseFence = 0;
      pool.allocCount = pool.allocCount + 1;
      return i;
    }
  }
  return KERR_NOSPC;
}

export fn mediaPoolAcquireSlotProduce(poolPtr: usize, slotIdx: i32): i32 {
  let sp: usize = mediaPoolSlotPtr(poolPtr, slotIdx);
  if (sp == 0) return KERR_INVAL;
  let s: MediaBufferSlot = changetype<MediaBufferSlot>(sp);
  if (s.dataPtr == 0 || s.byteSize <= 0) return KERR_INVAL;
  if (s.state != SLOT_FREE) return KERR_BUSY;
  let pool: MediaBufferPool = changetype<MediaBufferPool>(poolPtr);
  s.state = SLOT_PRODUCING;
  s.pendingConsumers = 0;
  s.acquireFence = 0;
  s.releaseFence = 0;
  pool.allocCount = pool.allocCount + 1;
  return KERR_OK;
}

export fn mediaPoolCommitProduce(
  poolPtr: usize,
  slotIdx: i32,
  ptsNs: i64,
  consumerCount: i32,
  acquireFence: i32
): i32 {
  let sp: usize = mediaPoolSlotPtr(poolPtr, slotIdx);
  if (sp == 0 || consumerCount <= 0) return KERR_INVAL;
  let s: MediaBufferSlot = changetype<MediaBufferSlot>(sp);
  if (s.state != SLOT_PRODUCING) return KERR_BUSY;

  let pool: MediaBufferPool = changetype<MediaBufferPool>(poolPtr);
  s.ptsNs = ptsNs;
  s.pendingConsumers = consumerCount;
  s.acquireFence = acquireFence;
  s.seq = pool.nextSeq;
  pool.nextSeq = pool.nextSeq + (1 as i64);
  s.state = SLOT_READY;
  return KERR_OK;
}

export fn mediaPoolAcquireConsume(poolPtr: usize, slotIdx: i32): usize {
  let sp: usize = mediaPoolSlotPtr(poolPtr, slotIdx);
  if (sp == 0) return 0;
  let s: MediaBufferSlot = changetype<MediaBufferSlot>(sp);
  if (s.state != SLOT_READY && s.state != SLOT_CONSUMING) return 0;
  if (s.pendingConsumers <= 0 || s.dataPtr == 0) return 0;
  s.state = SLOT_CONSUMING;
  return s.dataPtr;
}

// Returns 1 when pendingConsumers hits 0 and slot returns to SLOT_FREE,
// 0 when other consumers still hold references, or < 0 on error.
export fn mediaPoolReleaseConsume(poolPtr: usize, slotIdx: i32): i32 {
  let sp: usize = mediaPoolSlotPtr(poolPtr, slotIdx);
  if (sp == 0) return KERR_INVAL;
  let s: MediaBufferSlot = changetype<MediaBufferSlot>(sp);
  if (s.state != SLOT_READY && s.state != SLOT_CONSUMING) return KERR_INVAL;
  if (s.pendingConsumers <= 0) return KERR_INVAL;

  s.pendingConsumers = s.pendingConsumers - 1;
  if (s.pendingConsumers == 0) {
    s.state = SLOT_FREE;
    s.releaseFence = 1;
    return 1;
  }
  return 0;
}
