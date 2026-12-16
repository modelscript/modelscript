// SPDX-License-Identifier: AGPL-3.0-or-later
// Architecture-neutral Physical Memory Manager (PMM) with IRQ-spinlock-protected
// frame bitmap and atomic 32-bit per-page reference counts.
import {
  PAGE_SIZE,
  alignUpPage,
  isPageAligned,
  memZero,
} from "../core/types";
import {
  irqSpinInit,
  irqSpinLockSave,
  irqSpinUnlockRestore,
} from "../rtos/sync_smp";

const ATOMIC_ACQUIRE: i32 = 1;
const ATOMIC_RELEASE: i32 = 2;
const ATOMIC_SEQCST: i32 = 3;

export struct PmmState {
  lockNextTicket: i32;
  lockNowServing: i32;
  lockLocked: i32;
  pageCount: i32;
  bitmapBytes: i32;
  freePages: i32;
  allocHint: i32;
  _pad0: i32;
  basePhys: usize;
  halPtr: usize;
  bitmapPtr: usize;
  refsPtr: usize;
}

export function pmmStateRequiredBytes(pageCount: i32): i32 {
  let count: i32 = pageCount > 0 ? pageCount : 0;
  let bmpBytes: i32 = (count + 7) >> 3;
  let bmpAligned: i32 = (bmpBytes + 7) & ~7;
  return sizeof(PmmState) + bmpAligned + count * 4 + 8;
}

export function pmmStateInitAt(
  statePtr: usize,
  basePhys: usize,
  pageCount: i32,
  halPtr: usize
): usize {
  if (statePtr == 0) return 0;
  memZero(statePtr, sizeof(PmmState));
  let st: PmmState = changetype<PmmState>(statePtr);
  irqSpinInit((&st.lockNextTicket) as usize);

  let count: i32 = pageCount > 0 ? pageCount : 0;
  let bmpBytes: i32 = (count + 7) >> 3;
  let bmpAligned: i32 = (bmpBytes + 7) & ~7;

  let bmpPtr: usize = statePtr + (sizeof(PmmState) as usize);
  let rawRefsPtr: usize = bmpPtr + (bmpAligned as usize);
  let rem: i64 = (rawRefsPtr as i64) & (7 as i64);
  let refsPtr: usize = rem == (0 as i64)
    ? rawRefsPtr
    : rawRefsPtr + (((8 as i64) - rem) as usize);

  if (bmpAligned > 0) memZero(bmpPtr, bmpAligned);
  if (count > 0) memZero(refsPtr, count * 4);

  st.basePhys = alignUpPage(basePhys);
  st.pageCount = count;
  st.bitmapBytes = bmpBytes;
  st.freePages = count;
  st.allocHint = 0;
  st.halPtr = halPtr;
  st.bitmapPtr = bmpPtr;
  st.refsPtr = refsPtr;
  return statePtr;
}

function pmmAddrToIdx(st: PmmState, pa: usize): i32 {
  if (st.pageCount <= 0 || pa < st.basePhys || !isPageAligned(pa)) return -1;
  let diff: usize = pa - st.basePhys;
  let idx: usize = diff / PAGE_SIZE;
  if (idx >= (st.pageCount as usize)) return -1;
  return idx as i32;
}

function pmmTryAllocRangeFrom(st: PmmState, startByte: i32, endByte: i32): usize {
  let bmp: usize = st.bitmapPtr;
  let refs: usize = st.refsPtr;
  let count: i32 = st.pageCount;
  for (let bi: i32 = startByte; bi < endByte; bi++) {
    let b: i32 = load<u8>(bmp + (bi as usize)) as i32;
    if (b != 0xFF) {
      for (let bit: i32 = 0; bit < 8; bit++) {
        let idx: i32 = bi * 8 + bit;
        if (idx >= count) return 0;
        if ((b & (1 << bit)) == 0) {
          store<u8>(bmp + (bi as usize), (b | (1 << bit)) as u8);
          atomicStore<i32>(refs + ((idx * 4) as usize), 1, ATOMIC_RELEASE);
          st.freePages -= 1;
          st.allocHint = idx + 1 < count ? idx + 1 : 0;
          return st.basePhys + ((idx as usize) * PAGE_SIZE);
        }
      }
    }
  }
  return 0;
}

export function pmmFrameAlloc(pmmPtr: usize): usize {
  if (pmmPtr == 0) return 0;
  let st: PmmState = changetype<PmmState>(pmmPtr);
  let lockPtr: usize = (&st.lockNextTicket) as usize;
  let halPtr: usize = st.halPtr;
  let saved: usize = irqSpinLockSave(lockPtr, halPtr);

  if (st.bitmapPtr == 0 || st.refsPtr == 0 || st.freePages <= 0 || st.pageCount <= 0) {
    irqSpinUnlockRestore(lockPtr, halPtr, saved);
    return 0;
  }

  let hintByte: i32 = st.allocHint >> 3;
  if (hintByte < 0 || hintByte >= st.bitmapBytes) hintByte = 0;

  let pa: usize = pmmTryAllocRangeFrom(st, hintByte, st.bitmapBytes);
  if (pa == 0 && hintByte > 0) {
    pa = pmmTryAllocRangeFrom(st, 0, hintByte);
  }

  irqSpinUnlockRestore(lockPtr, halPtr, saved);
  return pa;
}

export function pmmFrameAllocZeroed(pmmPtr: usize): usize {
  let pa: usize = pmmFrameAlloc(pmmPtr);
  if (pa != 0) {
    memZero(pa, PAGE_SIZE as i32);
  }
  return pa;
}

export function pmmFrameAllocContiguous(pmmPtr: usize, numPages: i32): usize {
  if (pmmPtr == 0 || numPages <= 0) return 0;
  if (numPages == 1) return pmmFrameAlloc(pmmPtr);

  let st: PmmState = changetype<PmmState>(pmmPtr);
  let lockPtr: usize = (&st.lockNextTicket) as usize;
  let halPtr: usize = st.halPtr;
  let saved: usize = irqSpinLockSave(lockPtr, halPtr);

  if (
    st.bitmapPtr == 0 ||
    st.refsPtr == 0 ||
    numPages > st.freePages ||
    numPages > st.pageCount
  ) {
    irqSpinUnlockRestore(lockPtr, halPtr, saved);
    return 0;
  }

  let bmp: usize = st.bitmapPtr;
  let refs: usize = st.refsPtr;
  let count: i32 = st.pageCount;
  let runStart: i32 = 0;
  let runLen: i32 = 0;

  for (let idx: i32 = 0; idx < count; idx++) {
    let bi: i32 = idx >> 3;
    let bit: i32 = idx & 7;
    let bv: i32 = load<u8>(bmp + (bi as usize)) as i32;
    if ((bv & (1 << bit)) == 0) {
      if (runLen == 0) runStart = idx;
      runLen += 1;
      if (runLen == numPages) {
        for (let k: i32 = 0; k < numPages; k++) {
          let pIdx: i32 = runStart + k;
          let pBi: i32 = pIdx >> 3;
          let pBit: i32 = pIdx & 7;
          let curB: i32 = load<u8>(bmp + (pBi as usize)) as i32;
          store<u8>(bmp + (pBi as usize), (curB | (1 << pBit)) as u8);
          atomicStore<i32>(refs + ((pIdx * 4) as usize), 1, ATOMIC_RELEASE);
        }
        st.freePages -= numPages;
        let pa: usize = st.basePhys + ((runStart as usize) * PAGE_SIZE);
        irqSpinUnlockRestore(lockPtr, halPtr, saved);
        return pa;
      }
    } else {
      runLen = 0;
    }
  }

  irqSpinUnlockRestore(lockPtr, halPtr, saved);
  return 0;
}

export function pmmFrameIncRef(pmmPtr: usize, pa: usize): void {
  if (pmmPtr == 0) return;
  let st: PmmState = changetype<PmmState>(pmmPtr);
  let lockPtr: usize = (&st.lockNextTicket) as usize;
  let halPtr: usize = st.halPtr;
  let saved: usize = irqSpinLockSave(lockPtr, halPtr);

  let idx: i32 = pmmAddrToIdx(st, pa);
  if (idx >= 0 && st.refsPtr != 0) {
    let refSlot: usize = st.refsPtr + ((idx * 4) as usize);
    let cur: i32 = atomicLoad<i32>(refSlot, ATOMIC_ACQUIRE);
    if (cur > 0) {
      atomicAdd<i32>(refSlot, 1, ATOMIC_SEQCST);
    }
  }

  irqSpinUnlockRestore(lockPtr, halPtr, saved);
}

export function pmmFrameFree(pmmPtr: usize, pa: usize): void {
  if (pmmPtr == 0) return;
  let st: PmmState = changetype<PmmState>(pmmPtr);
  let lockPtr: usize = (&st.lockNextTicket) as usize;
  let halPtr: usize = st.halPtr;
  let saved: usize = irqSpinLockSave(lockPtr, halPtr);

  let idx: i32 = pmmAddrToIdx(st, pa);
  if (idx >= 0 && st.bitmapPtr != 0 && st.refsPtr != 0) {
    let refSlot: usize = st.refsPtr + ((idx * 4) as usize);
    let cur: i32 = atomicLoad<i32>(refSlot, ATOMIC_ACQUIRE);
    if (cur > 1) {
      atomicAdd<i32>(refSlot, -1, ATOMIC_SEQCST);
    } else if (cur == 1) {
      atomicStore<i32>(refSlot, 0, ATOMIC_RELEASE);
      let bi: i32 = idx >> 3;
      let bit: i32 = idx & 7;
      let bv: i32 = load<u8>(st.bitmapPtr + (bi as usize)) as i32;
      store<u8>(st.bitmapPtr + (bi as usize), (bv & ~(1 << bit)) as u8);
      st.freePages += 1;
      if (idx < st.allocHint) {
        st.allocHint = idx;
      }
    }
  }

  irqSpinUnlockRestore(lockPtr, halPtr, saved);
}

export function pmmFrameRefCount(pmmPtr: usize, pa: usize): i32 {
  if (pmmPtr == 0) return 0;
  let st: PmmState = changetype<PmmState>(pmmPtr);
  let idx: i32 = pmmAddrToIdx(st, pa);
  if (idx < 0 || st.refsPtr == 0) return 0;
  return atomicLoad<i32>(st.refsPtr + ((idx * 4) as usize), ATOMIC_ACQUIRE);
}

export function pmmFreePageCount(pmmPtr: usize): i32 {
  if (pmmPtr == 0) return 0;
  let st: PmmState = changetype<PmmState>(pmmPtr);
  let lockPtr: usize = (&st.lockNextTicket) as usize;
  let saved: usize = irqSpinLockSave(lockPtr, st.halPtr);
  let freeCnt: i32 = st.freePages;
  irqSpinUnlockRestore(lockPtr, st.halPtr, saved);
  return freeCnt;
}
