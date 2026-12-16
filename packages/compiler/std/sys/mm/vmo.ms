// SPDX-License-Identifier: AGPL-3.0-or-later
// Architecture-neutral Virtual Memory Object (VMO) and AddressSpace manager.
import { slabAlloc, slabFree } from "../../alloc/slab";
import {
  halMmCreateRootVal,
  halMmDestroyRoot,
  halMmMapPage,
  halMmTlbFlushPage,
  halMmTlbShootdown,
  halMmUnmapPage,
} from "../arch/hal";
import {
  KERR_EXIST,
  KERR_FAULT,
  KERR_INVAL,
  KERR_NOENT,
  KERR_NOMEM,
  KERR_OK,
  KERR_PERM,
  MM_READ,
  MM_USER,
  MM_WRITE,
  PAGE_SHIFT,
  PAGE_SIZE,
  PhysAddr,
  VirtAddr,
  alignDownPage,
  alignUpPage,
  isPageAligned,
  memCopy,
  memZero,
  mmFlagsValidWx,
} from "../core/types";
import {
  irqSpinInit,
  irqSpinLockSave,
  irqSpinUnlockRestore,
} from "../rtos/sync_smp";
import {
  pmmFrameAlloc,
  pmmFrameAllocContiguous,
  pmmFrameAllocZeroed,
  pmmFrameFree,
  pmmFrameIncRef,
} from "./pmm";

const ATOMIC_SEQCST: i32 = 3;
const INITIAL_VMA_CAP: i32 = 32;

export struct Vmo {
  sizeBytes: usize;
  pageCount: i32;
  isContiguous: bool;
  isDma: bool;
  flags: i32;
  refCount: i32;
  pagesInPmm: i32;
  pagesPtr: usize;
}

export struct VmaEntry {
  va: usize;
  sizeBytes: usize;
  vmoPtr: usize;
  mmFlags: i32;
  active: i32;
}

export struct AddressSpace {
  lockNextTicket: i32;
  lockNowServing: i32;
  lockLocked: i32;
  mapCount: i32;
  mapsCap: i32;
  mapsInPmm: i32;
  halPtr: usize;
  pmmPtr: usize;
  slabPtr: usize;
  rootPhys: usize;
  mapsPtr: usize;
}

function freeVmoPagesArray(
  slabPtr: usize,
  pmmPtr: usize,
  pagesPtr: usize,
  pagesInPmm: i32
): void {
  if (pagesPtr == 0) return;
  if (pagesInPmm <= 0) {
    slabFree(slabPtr, pagesPtr);
  } else {
    for (let i: i32 = 0; i < pagesInPmm; i++) {
      pmmFrameFree(pmmPtr, pagesPtr + ((i as usize) * PAGE_SIZE));
    }
  }
}

export function vmoCreate(
  slabPtr: usize,
  pmmPtr: usize,
  sizeBytes: usize,
  isContiguous: bool,
  isDma: bool
): usize {
  if (slabPtr == 0 || pmmPtr == 0 || sizeBytes == (0 as usize)) return 0;
  let alignedSize: usize = alignUpPage(sizeBytes);
  if (alignedSize == (0 as usize)) return 0;

  let pageCount: i32 = (alignedSize / PAGE_SIZE) as i32;
  if (pageCount <= 0) return 0;

  let vmoPtr: usize = slabAlloc(slabPtr, sizeof(Vmo));
  if (vmoPtr == 0) return 0;

  let pagesArrBytes: i32 = pageCount * 8;
  let pagesPtr: usize = 0;
  let pagesInPmm: i32 = 0;
  if (pagesArrBytes <= 2048) {
    pagesPtr = slabAlloc(slabPtr, pagesArrBytes);
  } else {
    let arrPages: i32 = (pagesArrBytes + (PAGE_SIZE as i32) - 1) >> (PAGE_SHIFT as i32);
    pagesPtr = pmmFrameAllocContiguous(pmmPtr, arrPages);
    pagesInPmm = arrPages;
  }
  if (pagesPtr == 0) {
    slabFree(slabPtr, vmoPtr);
    return 0;
  }

  if (isContiguous || isDma) {
    let basePa: usize = pmmFrameAllocContiguous(pmmPtr, pageCount);
    if (basePa == 0) {
      freeVmoPagesArray(slabPtr, pmmPtr, pagesPtr, pagesInPmm);
      slabFree(slabPtr, vmoPtr);
      return 0;
    }
    for (let i: i32 = 0; i < pageCount; i++) {
      let pa: usize = basePa + ((i as usize) * PAGE_SIZE);
      memZero(pa, PAGE_SIZE as i32);
      store<i64>(pagesPtr + ((i * 8) as usize), pa as i64);
    }
  } else {
    for (let i: i32 = 0; i < pageCount; i++) {
      let pa: usize = pmmFrameAllocZeroed(pmmPtr);
      if (pa == 0) {
        for (let k: i32 = 0; k < i; k++) {
          let prevPa: usize = load<i64>(pagesPtr + ((k * 8) as usize)) as usize;
          if (prevPa != 0) pmmFrameFree(pmmPtr, prevPa);
        }
        freeVmoPagesArray(slabPtr, pmmPtr, pagesPtr, pagesInPmm);
        slabFree(slabPtr, vmoPtr);
        return 0;
      }
      store<i64>(pagesPtr + ((i * 8) as usize), pa as i64);
    }
  }

  let v: Vmo = changetype<Vmo>(vmoPtr);
  v.sizeBytes = alignedSize;
  v.pageCount = pageCount;
  v.isContiguous = isContiguous;
  v.isDma = isDma;
  v.flags = 0;
  v.refCount = 1;
  v.pagesInPmm = pagesInPmm;
  v.pagesPtr = pagesPtr;
  return vmoPtr;
}

export function vmoRetain(vmoPtr: usize): void {
  if (vmoPtr == 0) return;
  let v: Vmo = changetype<Vmo>(vmoPtr);
  atomicAdd<i32>((&v.refCount) as usize, 1, ATOMIC_SEQCST);
}

export function vmoDestroy(slabPtr: usize, pmmPtr: usize, vmoPtr: usize): void {
  if (slabPtr == 0 || pmmPtr == 0 || vmoPtr == 0) return;
  let v: Vmo = changetype<Vmo>(vmoPtr);
  let prev: i32 = atomicAdd<i32>((&v.refCount) as usize, -1, ATOMIC_SEQCST);
  if (prev > 1) return;

  if (v.pagesPtr != 0) {
    for (let i: i32 = 0; i < v.pageCount; i++) {
      let pa: usize = load<i64>(v.pagesPtr + ((i * 8) as usize)) as usize;
      if (pa != 0) pmmFrameFree(pmmPtr, pa);
    }
    freeVmoPagesArray(slabPtr, pmmPtr, v.pagesPtr, v.pagesInPmm);
    v.pagesPtr = 0;
  }
  slabFree(slabPtr, vmoPtr);
}

export function vmoPhysAt(vmoPtr: usize, pageIdx: i32): usize {
  if (vmoPtr == 0) return 0;
  let v: Vmo = changetype<Vmo>(vmoPtr);
  if (pageIdx < 0 || pageIdx >= v.pageCount || v.pagesPtr == 0) return 0;
  return load<i64>(v.pagesPtr + ((pageIdx * 8) as usize)) as usize;
}

export function vmoRead(
  vmoPtr: usize,
  offset: usize,
  dstPtr: usize,
  len: i32
): i32 {
  if (vmoPtr == 0 || dstPtr == 0 || len < 0) return KERR_INVAL;
  if (len == 0) return 0;
  let v: Vmo = changetype<Vmo>(vmoPtr);
  if (offset > v.sizeBytes) return KERR_INVAL;
  if (offset == v.sizeBytes) return 0;

  let availTotal: usize = v.sizeBytes - offset;
  let toCopy: i32 = (len as usize) < availTotal ? len : (availTotal as i32);
  let curOff: usize = offset;
  let done: i32 = 0;
  let pageMask: i64 = (PAGE_SIZE as i64) - (1 as i64);

  while (done < toCopy) {
    let pageIdx: i32 = (curOff / PAGE_SIZE) as i32;
    let pageOff: i32 = ((curOff as i64) & pageMask) as i32;
    let inPage: i32 = (PAGE_SIZE as i32) - pageOff;
    let rem: i32 = toCopy - done;
    let chunk: i32 = rem < inPage ? rem : inPage;

    let pa: usize = vmoPhysAt(vmoPtr, pageIdx);
    if (pa == 0) return KERR_FAULT;

    memCopy(dstPtr + (done as usize), pa + (pageOff as usize), chunk);
    curOff += chunk as usize;
    done += chunk;
  }
  return done;
}

export function vmoWrite(
  vmoPtr: usize,
  offset: usize,
  srcPtr: usize,
  len: i32
): i32 {
  if (vmoPtr == 0 || srcPtr == 0 || len < 0) return KERR_INVAL;
  if (len == 0) return 0;
  let v: Vmo = changetype<Vmo>(vmoPtr);
  if (offset > v.sizeBytes) return KERR_INVAL;
  if (offset == v.sizeBytes) return 0;

  let availTotal: usize = v.sizeBytes - offset;
  let toCopy: i32 = (len as usize) < availTotal ? len : (availTotal as i32);
  let curOff: usize = offset;
  let done: i32 = 0;
  let pageMask: i64 = (PAGE_SIZE as i64) - (1 as i64);

  while (done < toCopy) {
    let pageIdx: i32 = (curOff / PAGE_SIZE) as i32;
    let pageOff: i32 = ((curOff as i64) & pageMask) as i32;
    let inPage: i32 = (PAGE_SIZE as i32) - pageOff;
    let rem: i32 = toCopy - done;
    let chunk: i32 = rem < inPage ? rem : inPage;

    let pa: usize = vmoPhysAt(vmoPtr, pageIdx);
    if (pa == 0) return KERR_FAULT;

    memCopy(pa + (pageOff as usize), srcPtr + (done as usize), chunk);
    curOff += chunk as usize;
    done += chunk;
  }
  return done;
}

function aspaceEnsureSlot(aspace: AddressSpace): i32 {
  for (let i: i32 = 0; i < aspace.mapsCap; i++) {
    let e: VmaEntry = changetype<VmaEntry>(aspace.mapsPtr + ((i * sizeof(VmaEntry)) as usize));
    if (e.active == 0) return i;
  }

  let oldCap: i32 = aspace.mapsCap;
  let newCap: i32 = oldCap * 2;
  let newBytes: i32 = newCap * sizeof(VmaEntry);
  let newPtr: usize = 0;
  let newInPmm: i32 = 0;

  if (newBytes <= 2048) {
    newPtr = slabAlloc(aspace.slabPtr, newBytes);
  } else if (aspace.mapsInPmm == 0) {
    newPtr = pmmFrameAllocZeroed(aspace.pmmPtr);
    if (newPtr != 0) {
      newCap = (PAGE_SIZE as i32) / sizeof(VmaEntry);
      newInPmm = 1;
    }
  }
  if (newPtr == 0) return -1;

  memCopy(newPtr, aspace.mapsPtr, oldCap * sizeof(VmaEntry));
  if (aspace.mapsInPmm == 0) {
    slabFree(aspace.slabPtr, aspace.mapsPtr);
  } else {
    pmmFrameFree(aspace.pmmPtr, aspace.mapsPtr);
  }
  aspace.mapsPtr = newPtr;
  aspace.mapsCap = newCap;
  aspace.mapsInPmm = newInPmm;
  return oldCap;
}

export function aspaceCreate(
  slabPtr: usize,
  pmmPtr: usize,
  halPtr: usize
): usize {
  if (slabPtr == 0 || pmmPtr == 0 || halPtr == 0) return 0;

  let rootPhys: usize = halMmCreateRootVal(halPtr);
  if (rootPhys == 0) return 0;

  let asPtr: usize = slabAlloc(slabPtr, sizeof(AddressSpace));
  if (asPtr == 0) {
    halMmDestroyRoot(halPtr, rootPhys);
    return 0;
  }

  let mapsPtr: usize = slabAlloc(slabPtr, INITIAL_VMA_CAP * sizeof(VmaEntry));
  if (mapsPtr == 0) {
    slabFree(slabPtr, asPtr);
    halMmDestroyRoot(halPtr, rootPhys);
    return 0;
  }

  let aspace: AddressSpace = changetype<AddressSpace>(asPtr);
  irqSpinInit((&aspace.lockNextTicket) as usize);
  aspace.halPtr = halPtr;
  aspace.pmmPtr = pmmPtr;
  aspace.slabPtr = slabPtr;
  aspace.rootPhys = rootPhys;
  aspace.mapCount = 0;
  aspace.mapsCap = INITIAL_VMA_CAP;
  aspace.mapsInPmm = 0;
  aspace.mapsPtr = mapsPtr;
  return asPtr;
}

export function aspaceMapVmo(
  asPtr: usize,
  va: usize,
  vmoPtr: usize,
  mmFlags: i32
): i32 {
  if (asPtr == 0 || vmoPtr == 0) return KERR_INVAL;
  if (!isPageAligned(va)) return KERR_INVAL;
  if (!mmFlagsValidWx(mmFlags)) return KERR_PERM;

  let aspace: AddressSpace = changetype<AddressSpace>(asPtr);
  let lockPtr: usize = (&aspace.lockNextTicket) as usize;
  let halPtr: usize = aspace.halPtr;
  let saved: usize = irqSpinLockSave(lockPtr, halPtr);

  let v: Vmo = changetype<Vmo>(vmoPtr);
  if (v.pageCount <= 0 || v.sizeBytes == (0 as usize)) {
    irqSpinUnlockRestore(lockPtr, halPtr, saved);
    return KERR_INVAL;
  }

  let vaEnd: usize = va + v.sizeBytes;
  if (vaEnd < va) {
    irqSpinUnlockRestore(lockPtr, halPtr, saved);
    return KERR_INVAL;
  }

  for (let i: i32 = 0; i < aspace.mapsCap; i++) {
    let e: VmaEntry = changetype<VmaEntry>(aspace.mapsPtr + ((i * sizeof(VmaEntry)) as usize));
    if (e.active != 0) {
      let eEnd: usize = e.va + e.sizeBytes;
      if (va < eEnd && e.va < vaEnd) {
        irqSpinUnlockRestore(lockPtr, halPtr, saved);
        return KERR_EXIST;
      }
    }
  }

  let slotIdx: i32 = aspaceEnsureSlot(aspace);
  if (slotIdx < 0) {
    irqSpinUnlockRestore(lockPtr, halPtr, saved);
    return KERR_NOMEM;
  }

  for (let i: i32 = 0; i < v.pageCount; i++) {
    let pageVa: usize = va + ((i as usize) * PAGE_SIZE);
    let pagePa: usize = vmoPhysAt(vmoPtr, i);
    if (pagePa == 0) {
      for (let k: i32 = 0; k < i; k++) {
        let prevVa: usize = va + ((k as usize) * PAGE_SIZE);
        let prevPa: usize = vmoPhysAt(vmoPtr, k);
        halMmUnmapPage(halPtr, aspace.rootPhys, prevVa);
        if (prevPa != 0) pmmFrameFree(aspace.pmmPtr, prevPa);
      }
      irqSpinUnlockRestore(lockPtr, halPtr, saved);
      return KERR_FAULT;
    }

    let rc: i32 = halMmMapPage(halPtr, aspace.rootPhys, pageVa, pagePa, mmFlags);
    if (rc != KERR_OK) {
      for (let k: i32 = 0; k < i; k++) {
        let prevVa: usize = va + ((k as usize) * PAGE_SIZE);
        let prevPa: usize = vmoPhysAt(vmoPtr, k);
        halMmUnmapPage(halPtr, aspace.rootPhys, prevVa);
        if (prevPa != 0) pmmFrameFree(aspace.pmmPtr, prevPa);
      }
      irqSpinUnlockRestore(lockPtr, halPtr, saved);
      return rc;
    }
    pmmFrameIncRef(aspace.pmmPtr, pagePa);
  }

  vmoRetain(vmoPtr);
  let slot: VmaEntry = changetype<VmaEntry>(aspace.mapsPtr + ((slotIdx * sizeof(VmaEntry)) as usize));
  slot.va = va;
  slot.sizeBytes = v.sizeBytes;
  slot.vmoPtr = vmoPtr;
  slot.mmFlags = mmFlags;
  slot.active = 1;
  aspace.mapCount += 1;

  irqSpinUnlockRestore(lockPtr, halPtr, saved);
  return KERR_OK;
}

export function aspaceUnmap(
  asPtr: usize,
  va: usize,
  sizeBytes: usize
): i32 {
  if (asPtr == 0 || !isPageAligned(va) || sizeBytes == (0 as usize)) return KERR_INVAL;
  let alignedSize: usize = alignUpPage(sizeBytes);
  if (alignedSize == (0 as usize)) return KERR_INVAL;
  let unmapEnd: usize = va + alignedSize;
  if (unmapEnd < va) return KERR_INVAL;

  let aspace: AddressSpace = changetype<AddressSpace>(asPtr);
  let lockPtr: usize = (&aspace.lockNextTicket) as usize;
  let halPtr: usize = aspace.halPtr;
  let saved: usize = irqSpinLockSave(lockPtr, halPtr);

  let found: bool = false;
  for (let i: i32 = 0; i < aspace.mapsCap; i++) {
    let e: VmaEntry = changetype<VmaEntry>(aspace.mapsPtr + ((i * sizeof(VmaEntry)) as usize));
    if (e.active == 0) continue;

    let eEnd: usize = e.va + e.sizeBytes;
    if (va >= eEnd || e.va >= unmapEnd) continue;
    found = true;

    let ovStart: usize = va > e.va ? va : e.va;
    let ovEnd: usize = unmapEnd < eEnd ? unmapEnd : eEnd;
    let p: usize = ovStart;
    while (p < ovEnd) {
      let pageIdx: i32 = ((p - e.va) / PAGE_SIZE) as i32;
      let pa: usize = vmoPhysAt(e.vmoPtr, pageIdx);
      halMmUnmapPage(halPtr, aspace.rootPhys, p);
      halMmTlbShootdown(halPtr, p, -1 as i64);
      if (pa != 0) pmmFrameFree(aspace.pmmPtr, pa);
      p += PAGE_SIZE;
    }

    if (ovStart == e.va && ovEnd == eEnd) {
      let vmoPtr: usize = e.vmoPtr;
      e.active = 0;
      e.vmoPtr = 0;
      e.va = 0;
      e.sizeBytes = 0;
      if (aspace.mapCount > 0) aspace.mapCount -= 1;
      vmoDestroy(aspace.slabPtr, aspace.pmmPtr, vmoPtr);
    }
  }

  irqSpinUnlockRestore(lockPtr, halPtr, saved);
  return found ? KERR_OK : KERR_NOENT;
}

export function aspaceDestroy(asPtr: usize): void {
  if (asPtr == 0) return;
  let aspace: AddressSpace = changetype<AddressSpace>(asPtr);
  let lockPtr: usize = (&aspace.lockNextTicket) as usize;
  let halPtr: usize = aspace.halPtr;
  let saved: usize = irqSpinLockSave(lockPtr, halPtr);

  for (let i: i32 = 0; i < aspace.mapsCap; i++) {
    let e: VmaEntry = changetype<VmaEntry>(aspace.mapsPtr + ((i * sizeof(VmaEntry)) as usize));
    if (e.active == 0) continue;

    let vmoPtr: usize = e.vmoPtr;
    let v: Vmo = changetype<Vmo>(vmoPtr);
    for (let k: i32 = 0; k < v.pageCount; k++) {
      let pageVa: usize = e.va + ((k as usize) * PAGE_SIZE);
      let pagePa: usize = vmoPhysAt(vmoPtr, k);
      halMmUnmapPage(halPtr, aspace.rootPhys, pageVa);
      halMmTlbShootdown(halPtr, pageVa, -1 as i64);
      if (pagePa != 0) pmmFrameFree(aspace.pmmPtr, pagePa);
    }
    e.active = 0;
    e.vmoPtr = 0;
    if (aspace.mapCount > 0) aspace.mapCount -= 1;
    vmoDestroy(aspace.slabPtr, aspace.pmmPtr, vmoPtr);
  }

  if (aspace.rootPhys != 0) {
    halMmDestroyRoot(halPtr, aspace.rootPhys);
    aspace.rootPhys = 0;
  }

  let slabPtr: usize = aspace.slabPtr;
  let pmmPtr: usize = aspace.pmmPtr;
  let mapsPtr: usize = aspace.mapsPtr;
  let mapsInPmm: i32 = aspace.mapsInPmm;
  aspace.mapsPtr = 0;

  irqSpinUnlockRestore(lockPtr, halPtr, saved);

  if (mapsPtr != 0) {
    if (mapsInPmm == 0) {
      slabFree(slabPtr, mapsPtr);
    } else {
      pmmFrameFree(pmmPtr, mapsPtr);
    }
  }
  slabFree(slabPtr, asPtr);
}

@no_alloc
export function vmoHandleCowFault(
  vmoPtr: usize,
  pmmPtr: usize,
  halPtr: usize,
  rootPhys: PhysAddr,
  faultVa: VirtAddr,
  pageIndex: i32
): i32 {
  let root: usize = rootPhys as usize;
  let vaRaw: usize = faultVa as usize;
  if (vmoPtr == 0 || pmmPtr == 0 || halPtr == 0 || root == 0) return KERR_INVAL;

  let v: Vmo = changetype<Vmo>(vmoPtr);
  if (pageIndex < 0 || pageIndex >= v.pageCount || v.pagesPtr == 0) return KERR_INVAL;

  let pageVa: usize = alignDownPage(vaRaw);
  if (pageVa == (0 as usize)) return KERR_FAULT;

  let slotPtr: usize = v.pagesPtr + ((pageIndex * 8) as usize);
  let srcPhys: usize = load<i64>(slotPtr) as usize;
  if (srcPhys == 0) return KERR_FAULT;

  let newPhys: usize = pmmFrameAlloc(pmmPtr);
  if (newPhys == 0) return KERR_NOMEM;

  memCopy(newPhys, srcPhys, PAGE_SIZE as i32);

  let newFlags: i32 = MM_USER | MM_READ | MM_WRITE;
  let rc: i32 = halMmMapPage(halPtr, root, pageVa, newPhys, newFlags);
  if (rc != KERR_OK) {
    halMmUnmapPage(halPtr, root, pageVa);
    rc = halMmMapPage(halPtr, root, pageVa, newPhys, newFlags);
    if (rc != KERR_OK) {
      pmmFrameFree(pmmPtr, newPhys);
      return rc;
    }
  }

  store<i64>(slotPtr, newPhys as i64);
  pmmFrameFree(pmmPtr, srcPhys);
  halMmTlbFlushPage(halPtr, pageVa);
  return KERR_OK;
}
