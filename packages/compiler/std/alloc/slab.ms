// SPDX-License-Identifier: AGPL-3.0-or-later
// Architecture-neutral, IRQ-spinlock-safe multi-size-class kernel slab allocator.
// Size classes: 16, 32, 64, 128, 256, 512, 1024, 2048 bytes.
import { memZero } from "../sys/core/types";
import { irqSpinInit, irqSpinLockSave, irqSpinUnlockRestore } from "../sys/rtos/sync_smp";

export const SLAB_NUM_CLASSES: i32 = 8;
export const SLAB_MIN_CLASS_BYTES: i32 = 16;
export const SLAB_MAX_CLASS_BYTES: i32 = 2048;

const SLAB_HDR_SIZE: i32 = 16;
const SLAB_STATE_LIVE: i32 = 0x534C4142;
const SLAB_STATE_FREE: i32 = 0x46524545;
const SLAB_COOKIE_XOR: i32 = 0x5A5A3C3C;

struct SlabObjHdr {
  state: i32;
  classIdx: i32;
  cookie: i32;
  reqBytes: i32;
}

export struct SlabAllocator {
  lockNextTicket: i32;
  lockNowServing: i32;
  lockLocked: i32;
  liveCount: i32;
  liveBytes: i32;
  freeBytes: i32;
  bumpOffset: i32;
  backingCap: i32;
  halPtr: usize;
  backingStart: usize;
  freeHead0: usize;
  freeHead1: usize;
  freeHead2: usize;
  freeHead3: usize;
  freeHead4: usize;
  freeHead5: usize;
  freeHead6: usize;
  freeHead7: usize;
  freeCount0: i32;
  freeCount1: i32;
  freeCount2: i32;
  freeCount3: i32;
  freeCount4: i32;
  freeCount5: i32;
  freeCount6: i32;
  freeCount7: i32;
}

function slabClassForBytes(bytes: i32): i32 {
  if (bytes <= 0) return -1;
  if (bytes <= 16) return 0;
  if (bytes <= 32) return 1;
  if (bytes <= 64) return 2;
  if (bytes <= 128) return 3;
  if (bytes <= 256) return 4;
  if (bytes <= 512) return 5;
  if (bytes <= 1024) return 6;
  if (bytes <= 2048) return 7;
  return -1;
}

function slabClassSize(classIdx: i32): i32 {
  return 16 << classIdx;
}

function slabFreeHeadSlot(s: SlabAllocator, classIdx: i32): usize {
  let base: usize = (&s.freeHead0) as usize;
  let stride: usize = ((&s.freeHead1) as usize) - base;
  return base + ((classIdx as usize) * stride);
}

function slabFreeCountSlot(s: SlabAllocator, classIdx: i32): usize {
  let base: usize = (&s.freeCount0) as usize;
  return base + ((classIdx * 4) as usize);
}

export function slabRequiredBytes(): i32 {
  return sizeof(SlabAllocator);
}

export function slabInitAtWithHal(
  memPtr: usize,
  backingPtr: usize,
  backingBytes: i32,
  halPtr: usize
): usize {
  if (memPtr == 0) return 0;
  memZero(memPtr, sizeof(SlabAllocator));
  let s: SlabAllocator = changetype<SlabAllocator>(memPtr);
  irqSpinInit((&s.lockNextTicket) as usize);
  s.halPtr = halPtr;

  if (backingPtr != 0 && backingBytes > 0) {
    let rem: i64 = (backingPtr as i64) & (15 as i64);
    let alignPad: i64 = rem == (0 as i64) ? (0 as i64) : ((16 as i64) - rem);
    let usable: i32 = backingBytes - (alignPad as i32);
    if (usable > 0) {
      let alignedCap: i32 = usable & ~15;
      s.backingStart = backingPtr + (alignPad as usize);
      s.backingCap = alignedCap;
      s.freeBytes = alignedCap;
    }
  }
  return memPtr;
}

export function slabInitAt(memPtr: usize, backingPtr: usize, backingBytes: i32): usize {
  return slabInitAtWithHal(memPtr, backingPtr, backingBytes, 0 as usize);
}

export function slabSetHal(sPtr: usize, halPtr: usize): void {
  if (sPtr == 0) return;
  let s: SlabAllocator = changetype<SlabAllocator>(sPtr);
  let lockPtr: usize = (&s.lockNextTicket) as usize;
  let oldHal: usize = s.halPtr;
  let saved: usize = irqSpinLockSave(lockPtr, oldHal);
  s.halPtr = halPtr;
  irqSpinUnlockRestore(lockPtr, oldHal, saved);
}

@unsafe
export function slabAlloc(sPtr: usize, bytes: i32): usize {
  if (sPtr == 0 || bytes <= 0 || bytes > SLAB_MAX_CLASS_BYTES) return 0;
  let cIdx: i32 = slabClassForBytes(bytes);
  if (cIdx < 0) return 0;
  let classSize: i32 = slabClassSize(cIdx);

  let s: SlabAllocator = changetype<SlabAllocator>(sPtr);
  let lockPtr: usize = (&s.lockNextTicket) as usize;
  let halPtr: usize = s.halPtr;
  let saved: usize = irqSpinLockSave(lockPtr, halPtr);

  let headSlot: usize = slabFreeHeadSlot(s, cIdx);
  let freeHead: usize = load<usize>(headSlot);
  if (freeHead != 0) {
    let nextFree: usize = load<usize>(freeHead);
    store<usize>(headSlot, nextFree);
    let countSlot: usize = slabFreeCountSlot(s, cIdx);
    let curFreeCnt: i32 = load<i32>(countSlot);
    if (curFreeCnt > 0) store<i32>(countSlot, curFreeCnt - 1);

    let hdrPtr: usize = freeHead - (SLAB_HDR_SIZE as usize);
    let hdr: SlabObjHdr = changetype<SlabObjHdr>(hdrPtr);
    hdr.state = SLAB_STATE_LIVE;
    hdr.classIdx = cIdx;
    hdr.cookie = (hdrPtr as i32) ^ SLAB_COOKIE_XOR;
    hdr.reqBytes = bytes;

    memZero(freeHead, classSize);
    s.liveCount += 1;
    s.liveBytes += classSize;
    s.freeBytes -= classSize;
    irqSpinUnlockRestore(lockPtr, halPtr, saved);
    return freeHead;
  }

  let totalNeeded: i32 = SLAB_HDR_SIZE + classSize;
  if (s.backingStart == 0 || totalNeeded > s.backingCap - s.bumpOffset) {
    irqSpinUnlockRestore(lockPtr, halPtr, saved);
    return 0;
  }

  let hdrPtr: usize = s.backingStart + (s.bumpOffset as usize);
  let objPtr: usize = hdrPtr + (SLAB_HDR_SIZE as usize);
  s.bumpOffset += totalNeeded;

  let hdr: SlabObjHdr = changetype<SlabObjHdr>(hdrPtr);
  hdr.state = SLAB_STATE_LIVE;
  hdr.classIdx = cIdx;
  hdr.cookie = (hdrPtr as i32) ^ SLAB_COOKIE_XOR;
  hdr.reqBytes = bytes;

  memZero(objPtr, classSize);
  s.liveCount += 1;
  s.liveBytes += classSize;
  s.freeBytes -= totalNeeded;

  irqSpinUnlockRestore(lockPtr, halPtr, saved);
  return objPtr;
}

@unsafe
export function slabFree(sPtr: usize, ptr: usize): bool {
  if (sPtr == 0 || ptr == 0) return false;
  let s: SlabAllocator = changetype<SlabAllocator>(sPtr);
  let lockPtr: usize = (&s.lockNextTicket) as usize;
  let halPtr: usize = s.halPtr;
  let saved: usize = irqSpinLockSave(lockPtr, halPtr);

  if (s.backingStart == 0 || s.bumpOffset < SLAB_HDR_SIZE) {
    irqSpinUnlockRestore(lockPtr, halPtr, saved);
    return false;
  }

  let minObj: usize = s.backingStart + (SLAB_HDR_SIZE as usize);
  let maxObj: usize = s.backingStart + (s.bumpOffset as usize);
  if (ptr < minObj || ptr >= maxObj) {
    irqSpinUnlockRestore(lockPtr, halPtr, saved);
    return false;
  }

  let hdrPtr: usize = ptr - (SLAB_HDR_SIZE as usize);
  if (((hdrPtr as i64) & (15 as i64)) != (0 as i64)) {
    irqSpinUnlockRestore(lockPtr, halPtr, saved);
    return false;
  }

  let hdr: SlabObjHdr = changetype<SlabObjHdr>(hdrPtr);
  if (hdr.state != SLAB_STATE_LIVE || hdr.cookie != ((hdrPtr as i32) ^ SLAB_COOKIE_XOR)) {
    irqSpinUnlockRestore(lockPtr, halPtr, saved);
    return false;
  }

  let cIdx: i32 = hdr.classIdx;
  if (cIdx < 0 || cIdx >= SLAB_NUM_CLASSES) {
    irqSpinUnlockRestore(lockPtr, halPtr, saved);
    return false;
  }

  let classSize: i32 = slabClassSize(cIdx);
  let objEnd: usize = ptr + (classSize as usize);
  if (objEnd < ptr || objEnd > maxObj) {
    irqSpinUnlockRestore(lockPtr, halPtr, saved);
    return false;
  }

  hdr.state = SLAB_STATE_FREE;
  hdr.cookie = 0;
  hdr.reqBytes = 0;
  memZero(ptr, classSize);

  let headSlot: usize = slabFreeHeadSlot(s, cIdx);
  let prevHead: usize = load<usize>(headSlot);
  store<usize>(ptr, prevHead);
  store<usize>(headSlot, ptr);

  let countSlot: usize = slabFreeCountSlot(s, cIdx);
  store<i32>(countSlot, load<i32>(countSlot) + 1);

  if (s.liveCount > 0) s.liveCount -= 1;
  s.liveBytes -= classSize;
  if (s.liveBytes < 0) s.liveBytes = 0;
  s.freeBytes += classSize;

  irqSpinUnlockRestore(lockPtr, halPtr, saved);
  return true;
}

export function slabLiveCount(sPtr: usize): i32 {
  if (sPtr == 0) return 0;
  let s: SlabAllocator = changetype<SlabAllocator>(sPtr);
  let lockPtr: usize = (&s.lockNextTicket) as usize;
  let saved: usize = irqSpinLockSave(lockPtr, s.halPtr);
  let v: i32 = s.liveCount;
  irqSpinUnlockRestore(lockPtr, s.halPtr, saved);
  return v;
}

export function slabLiveBytes(sPtr: usize): i32 {
  if (sPtr == 0) return 0;
  let s: SlabAllocator = changetype<SlabAllocator>(sPtr);
  let lockPtr: usize = (&s.lockNextTicket) as usize;
  let saved: usize = irqSpinLockSave(lockPtr, s.halPtr);
  let v: i32 = s.liveBytes;
  irqSpinUnlockRestore(lockPtr, s.halPtr, saved);
  return v;
}

export function slabFreeBytes(sPtr: usize): i32 {
  if (sPtr == 0) return 0;
  let s: SlabAllocator = changetype<SlabAllocator>(sPtr);
  let lockPtr: usize = (&s.lockNextTicket) as usize;
  let saved: usize = irqSpinLockSave(lockPtr, s.halPtr);
  let v: i32 = s.freeBytes;
  irqSpinUnlockRestore(lockPtr, s.halPtr, saved);
  return v;
}
