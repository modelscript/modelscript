// SPDX-License-Identifier: AGPL-3.0-or-later
// Thread-safe, 64-bit-safe intrusive reference-counting runtime primitives with weak references
// and optional destructors.
// Each allocation has a 24-byte header immediately preceding the returned payload pointer:
//   [offset -24: strongCount (i32)]
//   [offset -20: weakCount (i32)]   (initialized to 1: the implicit weak ref held by all strong refs combined)
//   [offset -16: flags (i32)]       (bit 0: RC_FLAG_RAW_DTOR, bit 1: RC_FLAG_HAS_DTOR)
//   [offset -12: payloadCap (i32)]  (payload capacity in bytes for Perceus in-place reuse)
//   [offset -8:  dtorFn (usize)]    (optional destructor: closure `(usize) => void` or raw `(usize) => i32` if flags & 1)
import { Closeable } from "@modelscript/std/core/closeable";
import { alloc } from "@modelscript/std/mem/arena";
import { copyBytes, zeroBytes } from "@modelscript/std/mem/bytes";
import { Heap } from "@modelscript/std/mem/heap";

const RC_HEADER: usize = 24;
export const RC_FLAG_RAW_DTOR: i32 = 1;
export const RC_FLAG_HAS_DTOR: i32 = 2;
const RC_COLOR_MASK: i32 = 12; // bits 2..3
const RC_COLOR_BLACK: i32 = 0;
const RC_COLOR_PURPLE: i32 = 4;
const RC_COLOR_GRAY: i32 = 8;
const RC_COLOR_WHITE: i32 = 12;
const RC_FLAG_BUFFERED: i32 = 16;
const RC_FLAG_CYCLIC: i32 = 32;
export const RC_FLAG_LOCAL: i32 = 64; // Rung 4: TLS acyclic non-atomic RC allocation
// 24-bit magic tag stored in upper bits of `flags` (`hdr + 8`) to guard against
// stray `rcRetain` / `rcRelease` calls on non-RC (e.g. arena-allocated) pointers.
const RC_MAGIC_MASK: i32 = ~255;
const RC_MAGIC_TAG: i32 = 0x52430000; // "RC\0\0"

const RC_INITIAL_CYCLE_CAP: i32 = 512; // Power-of-two open-addressed hash table (<= 50% load factor)
const RC_INITIAL_PURPLE_CAP: i32 = 256; // Initial per-thread purple root buffer size (grows dynamically, no fixed cap)
const RC_INITIAL_TP_CAP: i32 = 16;      // Initial per-thread purple buffer table slots (grows dynamically)
const RC_INITIAL_DEFERRED_CAP: i32 = 32;
const RC_CYCLE_EMPTY: usize = 0;
const RC_CYCLE_TOMBSTONE: usize = 1;
// Shared low-memory lock slot for cycle collector tables (above region.ms 544..547, below posix SCRATCH_PATH 576).
const RC_CYCLE_LOCK_ADDR: usize = 548;
const RC_SPIN_BACKOFF_MAX: i32 = 64;

function acquireRcLock(): void {
  unsafe {
    let lockPtr = RC_CYCLE_LOCK_ADDR as i32*;
    if (atomicCas<i32>(lockPtr, 0, 1, 0) == 0) return;
    let backoff: i32 = 1;
    while (atomicCas<i32>(lockPtr, 0, 1, 0) != 0) {
      let i: i32 = 0;
      while (i < backoff && atomicLoad<i32>(lockPtr, 0) != 0) {
        i += 1;
      }
      if (backoff < RC_SPIN_BACKOFF_MAX) backoff = backoff << 1;
    }
  }
}

function releaseRcLock(): void {
  unsafe {
    atomicStore<i32>(RC_CYCLE_LOCK_ADDR as i32*, 0, 0);
  }
}

let gCyclePtrs: usize = 0;
let gCycleTracers: usize = 0;
let gCycleCap: i32 = 0;
let gCycleCount: i32 = 0;
let gCycleTombstones: i32 = 0;
let gPurpleRoots: usize = 0;
let gPurpleCap: i32 = 0;
let gPurpleCount: i32 = 0;
// Growable per-thread purple root buffer table for worker threads (tid > 0).
// Slot 0 / tid <= 0 uses the direct globals above with zero table lookup overhead.
let gTpTids: usize = 0;
let gTpRoots: usize = 0;
let gTpCaps: usize = 0;
let gTpCounts: usize = 0;
let gTpTableCap: i32 = 0;
let gCycleOp: i32 = 0;
let gCollectedCount: i32 = 0;
// Scratch deferred-dtor list populated only while holding `RC_CYCLE_LOCK_ADDR` during Phase 3,
// then moved to stack locals and drained AFTER releasing `RC_CYCLE_LOCK_ADDR` for re-entrancy safety.
let gWhiteDeferredBuf: usize = 0;
let gWhiteDeferredCap: i32 = 0;
let gWhiteDeferredLen: i32 = 0;

let gRcReuseCount: i32 = 0;

function cycleHash(ptr: usize): u32 {
  let x = (ptr >> 3) as u32;
  return x * 2654435761u32;
}

function rehashCycleTable(newCap: i32): bool {
  if (newCap <= 0 || (newCap & (newCap - 1)) != 0) return false;
  let slotBytes = sizeof(usize) as usize;
  let tableBytes = (newCap as usize) * slotBytes;
  if (tableBytes / slotBytes != (newCap as usize)) return false;
  let newPtrs = Heap.allocate(tableBytes);
  if (newPtrs == 0) return false;
  let newTracers = Heap.allocate(tableBytes);
  if (newTracers == 0) {
    Heap.deallocate(newPtrs);
    return false;
  }
  zeroBytes(newPtrs, tableBytes);
  zeroBytes(newTracers, tableBytes);

  let oldPtrs = gCyclePtrs;
  let oldTracers = gCycleTracers;
  let oldCap = gCycleCap;
  let mask = (newCap - 1) as u32;
  let live: i32 = 0;

  if (oldPtrs != 0 && oldCap > 0) {
    unsafe {
      let oP = oldPtrs as usize*;
      let oT = oldTracers as usize*;
      let nP = newPtrs as usize*;
      let nT = newTracers as usize*;
      for (let i: i32 = 0; i < oldCap; i += 1) {
        let key = oP[i];
        if (key != RC_CYCLE_EMPTY && key != RC_CYCLE_TOMBSTONE) {
          let idx = (cycleHash(key) & mask) as i32;
          while (nP[idx] != RC_CYCLE_EMPTY) {
            idx = (idx + 1) & (newCap - 1);
          }
          nP[idx] = key;
          nT[idx] = oT[i];
          live += 1;
        }
      }
    }
    Heap.deallocate(oldPtrs);
    Heap.deallocate(oldTracers);
  }

  gCyclePtrs = newPtrs;
  gCycleTracers = newTracers;
  gCycleCap = newCap;
  gCycleCount = live;
  gCycleTombstones = 0;
  return true;
}

function ensureCycleTableForInsert(): bool {
  if (gCyclePtrs == 0 || gCycleCap == 0) {
    return rehashCycleTable(RC_INITIAL_CYCLE_CAP);
  }
  if ((gCycleCount + gCycleTombstones + 1) * 2 > gCycleCap) {
    if (gCycleCount * 4 >= gCycleCap) {
      let doubled = gCycleCap << 1;
      if (doubled <= gCycleCap) return false;
      return rehashCycleTable(doubled);
    }
    return rehashCycleTable(gCycleCap);
  }
  return true;
}

function ensureTpTableCap(needed: i32): bool {
  if (gTpTableCap >= needed && gTpTids != 0) return true;
  let newCap = gTpTableCap * 2 if gTpTableCap > 0 else RC_INITIAL_TP_CAP;
  while (newCap < needed) {
    let doubled = newCap << 1;
    if (doubled <= newCap) return false;
    newCap = doubled;
  }
  let ptrBytes = (newCap as usize) * (sizeof(usize) as usize);
  let intBytes = (newCap as usize) * 4;
  let newTids = Heap.allocate(intBytes);
  let newRoots = Heap.allocate(ptrBytes);
  let newCaps = Heap.allocate(intBytes);
  let newCounts = Heap.allocate(intBytes);
  if (newTids == 0 || newRoots == 0 || newCaps == 0 || newCounts == 0) {
    if (newTids != 0) Heap.deallocate(newTids);
    if (newRoots != 0) Heap.deallocate(newRoots);
    if (newCaps != 0) Heap.deallocate(newCaps);
    if (newCounts != 0) Heap.deallocate(newCounts);
    return false;
  }
  zeroBytes(newRoots, ptrBytes);
  zeroBytes(newCaps, intBytes);
  zeroBytes(newCounts, intBytes);
  unsafe {
    let tidsArr = newTids as i32*;
    for (let i: i32 = 0; i < newCap; i += 1) tidsArr[i] = -1;
    if (gTpTableCap > 0 && gTpTids != 0) {
      copyBytes(newTids, gTpTids, (gTpTableCap as usize) * 4);
      copyBytes(newRoots, gTpRoots, (gTpTableCap as usize) * (sizeof(usize) as usize));
      copyBytes(newCaps, gTpCaps, (gTpTableCap as usize) * 4);
      copyBytes(newCounts, gTpCounts, (gTpTableCap as usize) * 4);
      Heap.deallocate(gTpTids);
      Heap.deallocate(gTpRoots);
      Heap.deallocate(gTpCaps);
      Heap.deallocate(gTpCounts);
    }
  }
  gTpTids = newTids;
  gTpRoots = newRoots;
  gTpCaps = newCaps;
  gTpCounts = newCounts;
  gTpTableCap = newCap;
  return true;
}

// Returns per-thread purple buffer slot index >= 0 for `tid > 0`, or -1 for main thread / fallback.
function findOrCreateTpSlot(tid: i32, create: bool): i32 {
  if (tid <= 0) return -1;
  if (gTpTids != 0 && gTpTableCap > 0) {
    unsafe {
      let tids = gTpTids as i32*;
      let freeSlot: i32 = -1;
      for (let i: i32 = 0; i < gTpTableCap; i += 1) {
        let cur = tids[i];
        if (cur == tid) return i;
        if (cur < 0 && freeSlot < 0) freeSlot = i;
      }
      if (!create) return -1;
      if (freeSlot >= 0) {
        tids[freeSlot] = tid;
        return freeSlot;
      }
    }
  } else if (!create) {
    return -1;
  }
  let oldCap = gTpTableCap;
  if (!ensureTpTableCap(oldCap + 1)) return -1;
  unsafe {
    (gTpTids as i32*)[oldCap] = tid;
  }
  return oldCap;
}

function ensurePurpleBufCapSlot(slot: i32, needed: i32): bool {
  if (needed <= 0) return true;
  if (slot < 0) return ensurePurpleCap(needed);
  let curRoots: usize = 0;
  let curCap: i32 = 0;
  let curCount: i32 = 0;
  unsafe {
    curRoots = (gTpRoots as usize*)[slot];
    curCap = (gTpCaps as i32*)[slot];
    curCount = (gTpCounts as i32*)[slot];
  }
  if (curRoots != 0 && needed <= curCap) return true;
  let newCap = curCap if curCap > 0 else RC_INITIAL_PURPLE_CAP;
  while (newCap < needed) {
    let doubled = newCap << 1;
    if (doubled <= newCap) return false;
    newCap = doubled;
  }
  let slotBytes = sizeof(usize) as usize;
  let newBytes = (newCap as usize) * slotBytes;
  if (newBytes / slotBytes != (newCap as usize)) return false;
  let newBuf = Heap.allocate(newBytes);
  if (newBuf == 0) return false;
  let oldUsedBytes = (curCount as usize) * slotBytes;
  if (curRoots != 0 && oldUsedBytes > 0) {
    copyBytes(newBuf, curRoots, oldUsedBytes);
  }
  if (newBytes > oldUsedBytes) {
    zeroBytes(newBuf + oldUsedBytes, newBytes - oldUsedBytes);
  }
  if (curRoots != 0) Heap.deallocate(curRoots);
  unsafe {
    (gTpRoots as usize*)[slot] = newBuf;
    (gTpCaps as i32*)[slot] = newCap;
  }
  return true;
}

function ensurePurpleCap(needed: i32): bool {
  if (needed <= 0) return true;
  if (gPurpleRoots != 0 && needed <= gPurpleCap) return true;
  let newCap = gPurpleCap if gPurpleCap > 0 else RC_INITIAL_PURPLE_CAP;
  while (newCap < needed) {
    let doubled = newCap << 1;
    if (doubled <= newCap) return false;
    newCap = doubled;
  }
  let slotBytes = sizeof(usize) as usize;
  let newBytes = (newCap as usize) * slotBytes;
  if (newBytes / slotBytes != (newCap as usize)) return false;
  let newBuf = Heap.allocate(newBytes);
  if (newBuf == 0) return false;
  let oldBuf = gPurpleRoots;
  let oldUsedBytes = (gPurpleCount as usize) * slotBytes;
  if (oldBuf != 0 && oldUsedBytes > 0) {
    copyBytes(newBuf, oldBuf, oldUsedBytes);
  }
  if (newBytes > oldUsedBytes) {
    zeroBytes(newBuf + oldUsedBytes, newBytes - oldUsedBytes);
  }
  if (oldBuf != 0) {
    Heap.deallocate(oldBuf);
  }
  gPurpleRoots = newBuf;
  gPurpleCap = newCap;
  return true;
}

function getRcColor(hdr: usize): i32 {
  unsafe {
    return atomicLoad<i32>((hdr + 8) as i32*, 0) & RC_COLOR_MASK;
  }
}

function setRcColor(hdr: usize, color: i32): void {
  unsafe {
    let flagPtr = (hdr + 8) as i32*;
    while (true) {
      let cur = atomicLoad<i32>(flagPtr, 0);
      let next = (cur & (~RC_COLOR_MASK)) | color;
      if (cur == next || atomicCas<i32>(flagPtr, cur, next, 0) == cur) return;
    }
  }
}

function clearRcFlag(hdr: usize, mask: i32): void {
  unsafe {
    let flagPtr = (hdr + 8) as i32*;
    while (true) {
      let cur = atomicLoad<i32>(flagPtr, 0);
      let next = cur & (~mask);
      if (cur == next || atomicCas<i32>(flagPtr, cur, next, 0) == cur) return;
    }
  }
}

function findCycleTracer(ptr: usize): usize {
  if (gCyclePtrs == 0 || gCycleCap == 0 || ptr <= RC_CYCLE_TOMBSTONE) return 0;
  unsafe {
    let ptrs = gCyclePtrs as usize*;
    let tracers = gCycleTracers as usize*;
    let mask = gCycleCap - 1;
    let idx = (cycleHash(ptr) & (mask as u32)) as i32;
    let probes: i32 = 0;
    while (probes < gCycleCap) {
      let key = ptrs[idx];
      if (key == ptr) return tracers[idx];
      if (key == RC_CYCLE_EMPTY) return 0;
      idx = (idx + 1) & mask;
      probes += 1;
    }
  }
  return 0;
}

function removeCycleTracer(ptr: usize): void {
  if (gCyclePtrs == 0 || gCycleCap == 0 || ptr <= RC_CYCLE_TOMBSTONE) return;
  unsafe {
    let ptrs = gCyclePtrs as usize*;
    let tracers = gCycleTracers as usize*;
    let mask = gCycleCap - 1;
    let idx = (cycleHash(ptr) & (mask as u32)) as i32;
    let probes: i32 = 0;
    while (probes < gCycleCap) {
      let key = ptrs[idx];
      if (key == ptr) {
        ptrs[idx] = RC_CYCLE_TOMBSTONE;
        tracers[idx] = 0;
        gCycleCount -= 1;
        gCycleTombstones += 1;
        return;
      }
      if (key == RC_CYCLE_EMPTY) return;
      idx = (idx + 1) & mask;
      probes += 1;
    }
  }
}

function clearPurpleRootInBuf(rootsPtr: usize, count: i32, ptr: usize): bool {
  if (rootsPtr == 0 || count <= 0 || ptr == 0) return false;
  unsafe {
    let roots = rootsPtr as usize*;
    for (let i: i32 = 0; i < count; i += 1) {
      if (roots[i] == ptr) {
        roots[i] = 0;
        return true;
      }
    }
  }
  return false;
}

function clearPurpleRootEntry(ptr: usize): void {
  if (ptr == 0) return;
  if (clearPurpleRootInBuf(gPurpleRoots, gPurpleCount, ptr)) return;
  if (gTpTids != 0 && gTpTableCap > 0) {
    unsafe {
      let tids = gTpTids as i32*;
      let rootsArr = gTpRoots as usize*;
      let countsArr = gTpCounts as i32*;
      for (let s: i32 = 0; s < gTpTableCap; s += 1) {
        if (tids[s] > 0 && clearPurpleRootInBuf(rootsArr[s], countsArr[s], ptr)) {
          return;
        }
      }
    }
  }
}

function removeCycleAndPurpleLocked(ptr: usize, isBuffered: bool): void {
  if (ptr == 0) return;
  acquireRcLock();
  removeCycleTracer(ptr);
  if (isBuffered) {
    clearPurpleRootEntry(ptr);
  }
  releaseRcLock();
}

export function rcSetCycleTracer(ptr: usize, tracerFn: usize): void {
  if (ptr <= RC_CYCLE_TOMBSTONE || tracerFn == 0) return;
  acquireRcLock();
  if (!ensureCycleTableForInsert()) {
    releaseRcLock();
    return;
  }
  let hdr = ptr - RC_HEADER;
  unsafe {
    atomicOr<i32>((hdr + 8) as i32*, RC_FLAG_CYCLIC, 0);
    let ptrs = gCyclePtrs as usize*;
    let tracers = gCycleTracers as usize*;
    let mask = gCycleCap - 1;
    let idx = (cycleHash(ptr) & (mask as u32)) as i32;
    let firstTombstone: i32 = -1;
    let probes: i32 = 0;
    while (probes < gCycleCap) {
      let key = ptrs[idx];
      if (key == ptr) {
        tracers[idx] = tracerFn;
        releaseRcLock();
        return;
      }
      if (key == RC_CYCLE_TOMBSTONE && firstTombstone < 0) {
        firstTombstone = idx;
      } else if (key == RC_CYCLE_EMPTY) {
        let target = firstTombstone if firstTombstone >= 0 else idx;
        if (firstTombstone >= 0) gCycleTombstones -= 1;
        ptrs[target] = ptr;
        tracers[target] = tracerFn;
        gCycleCount += 1;
        releaseRcLock();
        return;
      }
      idx = (idx + 1) & mask;
      probes += 1;
    }
    if (firstTombstone >= 0) {
      gCycleTombstones -= 1;
      ptrs[firstTombstone] = ptr;
      tracers[firstTombstone] = tracerFn;
      gCycleCount += 1;
    }
  }
  releaseRcLock();
}

function rcPossibleRoot(ptr: usize): void {
  acquireRcLock();
  let hdr = ptr - RC_HEADER;
  unsafe {
    // Do not buffer an object whose strong count already hit 0 on another thread.
    if (atomicLoad<i32>(hdr as i32*, 0) <= 0) {
      releaseRcLock();
      return;
    }
  }
  if (getRcColor(hdr) != RC_COLOR_PURPLE) {
    setRcColor(hdr, RC_COLOR_PURPLE);
    unsafe {
      let flags = atomicLoad<i32>((hdr + 8) as i32*, 0);
      if ((flags & RC_FLAG_BUFFERED) == 0) {
        let slot = findOrCreateTpSlot(threadId(), true);
        if (slot >= 0) {
          let cnt = (gTpCounts as i32*)[slot];
          if (ensurePurpleBufCapSlot(slot, cnt + 1)) {
            atomicOr<i32>((hdr + 8) as i32*, RC_FLAG_BUFFERED, 0);
            (((gTpRoots as usize*)[slot]) as usize*)[cnt] = ptr;
            (gTpCounts as i32*)[slot] = cnt + 1;
          }
        } else if (ensurePurpleCap(gPurpleCount + 1)) {
          atomicOr<i32>((hdr + 8) as i32*, RC_FLAG_BUFFERED, 0);
          (gPurpleRoots as usize*)[gPurpleCount] = ptr;
          gPurpleCount += 1;
        }
      }
    }
  }
  releaseRcLock();
}

function cycleMarkGray(ptr: usize): void {
  if (ptr == 0) return;
  let hdr = ptr - RC_HEADER;
  if (getRcColor(hdr) != RC_COLOR_GRAY) {
    setRcColor(hdr, RC_COLOR_GRAY);
    let tr = findCycleTracer(ptr);
    if (tr != 0) {
      let prevOp = gCycleOp;
      gCycleOp = 0;
      callIndirect1(tr, ptr);
      gCycleOp = prevOp;
    }
  }
}

function cycleScanBlack(ptr: usize): void {
  if (ptr == 0) return;
  let hdr = ptr - RC_HEADER;
  setRcColor(hdr, RC_COLOR_BLACK);
  let tr = findCycleTracer(ptr);
  if (tr != 0) {
    let prevOp = gCycleOp;
    gCycleOp = 1;
    callIndirect1(tr, ptr);
    gCycleOp = prevOp;
  }
}

function cycleScan(ptr: usize): void {
  if (ptr == 0) return;
  let hdr = ptr - RC_HEADER;
  if (getRcColor(hdr) == RC_COLOR_GRAY) {
    let strongCount: i32 = 0;
    unsafe {
      strongCount = atomicLoad<i32>(hdr as i32*, 0);
    }
    if (strongCount > 0) {
      cycleScanBlack(ptr);
    } else {
      setRcColor(hdr, RC_COLOR_WHITE);
      let tr = findCycleTracer(ptr);
      if (tr != 0) {
        let prevOp = gCycleOp;
        gCycleOp = 2;
        callIndirect1(tr, ptr);
        gCycleOp = prevOp;
      }
    }
  }
}

function pushDeferredWhite(ptr: usize): bool {
  if (gWhiteDeferredLen >= gWhiteDeferredCap) {
    let newCap = gWhiteDeferredCap * 2 if gWhiteDeferredCap > 0 else RC_INITIAL_DEFERRED_CAP;
    let slotBytes = sizeof(usize) as usize;
    let newBytes = (newCap as usize) * slotBytes;
    if (newBytes / slotBytes != (newCap as usize)) return false;
    let newBuf = Heap.allocate(newBytes);
    if (newBuf == 0) return false;
    let oldBuf = gWhiteDeferredBuf;
    let oldBytes = (gWhiteDeferredLen as usize) * slotBytes;
    if (oldBuf != 0 && oldBytes > 0) {
      copyBytes(newBuf, oldBuf, oldBytes);
      Heap.deallocate(oldBuf);
    }
    gWhiteDeferredBuf = newBuf;
    gWhiteDeferredCap = newCap;
  }
  unsafe {
    (gWhiteDeferredBuf as usize*)[gWhiteDeferredLen] = ptr;
  }
  gWhiteDeferredLen += 1;
  return true;
}

function finalizeDetachedWhiteDtor(ptr: usize): void {
  let hdr = ptr - RC_HEADER;
  let flags: i32 = 0;
  unsafe {
    flags = atomicLoad<i32>((hdr + 8) as i32*, 0);
  }
  if ((flags & RC_FLAG_HAS_DTOR) != 0) {
    fence(0);
    let dtorFn: usize = 0;
    unsafe {
      dtorFn = ((hdr + 16) as usize*)[0];
    }
    if ((flags & RC_FLAG_RAW_DTOR) != 0) {
      callIndirect1(dtorFn, ptr);
    } else {
      invokeRcDtor(dtorFn as (usize) => void, ptr);
    }
  }
}

function freeDetachedWhite(ptr: usize): void {
  let hdr = ptr - RC_HEADER;
  let prevWeak: i32 = 0;
  unsafe {
    let weakPtr = (hdr + 4) as i32*;
    prevWeak = atomicSub<i32>(weakPtr, 1, 0);
  }
  if (prevWeak <= 1) {
    fence(0);
    Heap.deallocate(hdr);
  }
}

function cycleCollectWhite(ptr: usize): void {
  if (ptr == 0) return;
  let hdr = ptr - RC_HEADER;
  let flags: i32 = 0;
  unsafe {
    flags = atomicLoad<i32>((hdr + 8) as i32*, 0);
  }
  if (getRcColor(hdr) == RC_COLOR_WHITE) {
    // Under budgeted sweeps, a white descendant may still sit in the unprocessed tail of
    // `gPurpleRoots`; detach it before freeing so no dangling pointer remains in the queue.
    if ((flags & RC_FLAG_BUFFERED) != 0) {
      clearRcFlag(hdr, RC_FLAG_BUFFERED);
      clearPurpleRootEntry(ptr);
    }
    clearRcFlag(hdr, RC_FLAG_CYCLIC);
    setRcColor(hdr, RC_COLOR_BLACK);
    let tr = findCycleTracer(ptr);
    if (tr != 0) {
      let prevOp = gCycleOp;
      gCycleOp = 3;
      callIndirect1(tr, ptr);
      gCycleOp = prevOp;
    }
    removeCycleTracer(ptr);
    // Defer destructors & deallocation until AFTER `releaseRcLock()` so destructors may
    // safely invoke `rcRelease` / `rcPossibleRoot` / `rcCollectCycles` without deadlock.
    if (!pushDeferredWhite(ptr)) {
      // Extreme OOM fallback: avoid leaking the detached object.
      finalizeDetachedWhiteDtor(ptr);
      freeDetachedWhite(ptr);
    }
    gCollectedCount += 1;
  }
}

export function rcCycleVisitChild(child: usize): void {
  if (child == 0) return;
  // Skip non-cyclic or already-reclaimed nodes before touching the RC header.
  if (findCycleTracer(child) == 0) return;
  let hdr = child - RC_HEADER;
  unsafe {
    let flags = atomicLoad<i32>((hdr + 8) as i32*, 0);
    if ((flags & RC_FLAG_CYCLIC) == 0) return;
    if (gCycleOp == 0) {
      atomicSub<i32>(hdr as i32*, 1, 0);
      cycleMarkGray(child);
    } else if (gCycleOp == 1) {
      atomicAdd<i32>(hdr as i32*, 1, 0);
      if (getRcColor(hdr) != RC_COLOR_BLACK) {
        cycleScanBlack(child);
      }
    } else if (gCycleOp == 2) {
      cycleScan(child);
    } else if (gCycleOp == 3) {
      cycleCollectWhite(child);
    }
  }
}

function anyPurpleRootsLocked(): bool {
  if (gPurpleCount > 0 && gPurpleRoots != 0) return true;
  if (gTpTids != 0 && gTpTableCap > 0) {
    unsafe {
      let tids = gTpTids as i32*;
      let counts = gTpCounts as i32*;
      let rootsArr = gTpRoots as usize*;
      for (let s: i32 = 0; s < gTpTableCap; s += 1) {
        if (tids[s] > 0 && counts[s] > 0 && rootsArr[s] != 0) return true;
      }
    }
  }
  return false;
}

// Returns total buffered purple roots across main and all worker thread buffers.
export function rcPurpleCount(): i32 {
  acquireRcLock();
  let total = gPurpleCount;
  if (gTpTids != 0 && gTpTableCap > 0) {
    unsafe {
      let tids = gTpTids as i32*;
      let counts = gTpCounts as i32*;
      for (let s: i32 = 0; s < gTpTableCap; s += 1) {
        if (tids[s] > 0) total += counts[s];
      }
    }
  }
  releaseRcLock();
  return total;
}

export function rcCycleTrackedCount(): i32 {
  acquireRcLock();
  let n = gCycleCount;
  releaseRcLock();
  return n;
}

// Internal bounded Bacon-Rajan 3-phase trial-deletion step.
// Pops at most `maxNodes` buffered purple root slots from the calling thread's buffer
// (falling back to another non-empty thread buffer when the caller's buffer is empty).
// Returns reclaimed object count when `returnCollected` is true, else processed slot count.
function rcCollectCyclesStep(maxNodes: i32, returnCollected: bool): i32 {
  if (maxNodes <= 0) return 0;
  acquireRcLock();
  let targetSlot: i32 = -1;
  let rootsPtr: usize = gPurpleRoots;
  let n: i32 = gPurpleCount;

  // Prefer calling thread's own growable buffer when running on a worker thread.
  let mySlot = findOrCreateTpSlot(threadId(), false);
  if (mySlot >= 0) {
    unsafe {
      let mc = (gTpCounts as i32*)[mySlot];
      let mr = (gTpRoots as usize*)[mySlot];
      if (mc > 0 && mr != 0) {
        targetSlot = mySlot;
        rootsPtr = mr;
        n = mc;
      }
    }
  }
  if ((n == 0 || rootsPtr == 0) && gTpTids != 0 && gTpTableCap > 0) {
    unsafe {
      let tids = gTpTids as i32*;
      let counts = gTpCounts as i32*;
      let rootsArr = gTpRoots as usize*;
      for (let s: i32 = 0; s < gTpTableCap; s += 1) {
        if (tids[s] > 0 && counts[s] > 0 && rootsArr[s] != 0) {
          targetSlot = s;
          rootsPtr = rootsArr[s];
          n = counts[s];
          break;
        }
      }
    }
  }
  if (n == 0 || rootsPtr == 0) {
    gCollectedCount = 0;
    releaseRcLock();
    return 0;
  }
  let batchCount = maxNodes if maxNodes < n else n;
  let start = n - batchCount;
  gCollectedCount = 0;
  gWhiteDeferredBuf = 0;
  gWhiteDeferredCap = 0;
  gWhiteDeferredLen = 0;

  unsafe {
    let roots = rootsPtr as usize*;

    // Phase 1: MarkGray over `[start, n)`
    let keepEnd = start;
    for (let i: i32 = start; i < n; i += 1) {
      let p = roots[i];
      roots[i] = 0;
      if (p == 0 || findCycleTracer(p) == 0) continue;
      let hdr = p - RC_HEADER;
      if (getRcColor(hdr) == RC_COLOR_PURPLE) {
        cycleMarkGray(p);
        roots[keepEnd] = p;
        keepEnd += 1;
      } else {
        clearRcFlag(hdr, RC_FLAG_BUFFERED);
      }
    }

    // Phase 2: Scan
    for (let i: i32 = start; i < keepEnd; i += 1) {
      let p = roots[i];
      if (p == 0 || findCycleTracer(p) == 0) continue;
      cycleScan(p);
    }

    // Phase 3: CollectWhite (truncate queue to `start` first so the remaining tail is `[0, start)`,
    // then clear BUFFERED on all batch roots before detaching so white children in the batch aren't deferred).
    if (targetSlot >= 0) {
      (gTpCounts as i32*)[targetSlot] = start;
    } else {
      gPurpleCount = start;
    }
    for (let i: i32 = start; i < keepEnd; i += 1) {
      let p = roots[i];
      if (p == 0 || findCycleTracer(p) == 0) continue;
      clearRcFlag(p - RC_HEADER, RC_FLAG_BUFFERED);
    }
    for (let i: i32 = start; i < keepEnd; i += 1) {
      let p = roots[i];
      roots[i] = 0;
      // Guard against use-after-free when a child was already detached earlier in this sweep.
      if (p == 0 || findCycleTracer(p) == 0) continue;
      cycleCollectWhite(p);
    }
  }
  let collected = gCollectedCount;
  let deferredBuf = gWhiteDeferredBuf;
  let deferredLen = gWhiteDeferredLen;
  gWhiteDeferredBuf = 0;
  gWhiteDeferredCap = 0;
  gWhiteDeferredLen = 0;
  releaseRcLock();

  // Execute destructors and deallocate detached white objects WITHOUT holding RC_CYCLE_LOCK_ADDR.
  // Run all destructors before freeing any header so partner references remain readable during teardown.
  if (deferredBuf != 0 && deferredLen > 0) {
    unsafe {
      let list = deferredBuf as usize*;
      for (let i: i32 = 0; i < deferredLen; i += 1) {
        let obj = list[i];
        if (obj != 0) finalizeDetachedWhiteDtor(obj);
      }
      for (let i: i32 = 0; i < deferredLen; i += 1) {
        let obj = list[i];
        if (obj != 0) freeDetachedWhite(obj);
      }
    }
    Heap.deallocate(deferredBuf);
  } else if (deferredBuf != 0) {
    Heap.deallocate(deferredBuf);
  }
  return collected if returnCollected else batchCount;
}

// Performs an incremental, bounded cycle-collection sweep processing at most `maxNodes`
// purple root slots (including any tombstoned slots cleared by earlier `rcRelease` calls).
// Returns the number of purple root slots processed (0 when no candidates remain or `maxNodes <= 0`).
export function rcCollectCyclesBudget(maxNodes: i32): i32 {
  return rcCollectCyclesStep(maxNodes, false);
}

// Runs Bacon-Rajan 3-phase trial-deletion on all buffered cyclic RC candidates.
// Continues draining if deferred destructors release additional cyclic roots during teardown.
// Returns the number of unreachable cyclic objects reclaimed.
export function rcCollectCycles(): i32 {
  let total: i32 = 0;
  while (true) {
    let collected = rcCollectCyclesStep(0x7FFFFFFF, true);
    total += collected;
    let more = false;
    acquireRcLock();
    more = anyPurpleRootsLocked();
    releaseRcLock();
    if (!more) break;
    if (collected <= 0) {
      // One sweep drained a non-empty buffer without reclaiming anything; keep draining
      // remaining buffers up to empty state, guarded only by `anyPurpleRootsLocked()`.
      continue;
    }
  }
  return total;
}

function invokeRcDtor(dtor: (usize) => void, ptr: usize): void {
  dtor(ptr);
}

export function rcAllocDtor(bytes: usize, dtorFn: usize): usize {
  let total = bytes + RC_HEADER;
  if (total < bytes) return 0;
  let hdr = Heap.allocate(total);
  if (hdr == 0) return 0;
  let flags: i32 = RC_MAGIC_TAG | (RC_FLAG_HAS_DTOR if dtorFn != 0 else 0);
  unsafe {
    atomicStore<i32>(hdr as i32*, 1, 0);
    atomicStore<i32>((hdr + 4) as i32*, 1, 0);
    atomicStore<i32>((hdr + 8) as i32*, flags, 0);
    ((hdr + 12) as i32*)[0] = bytes as i32;
    ((hdr + 16) as usize*)[0] = dtorFn;
  }
  return hdr + RC_HEADER;
}

export function rcAlloc(bytes: usize): usize {
  return rcAllocDtor(bytes, 0);
}

// ── Rung 4: TLS acyclic non-atomic RC helpers ────────────────────────────────
// Identical 24-byte RC header layout with `RC_FLAG_LOCAL` set so mixed-path
// `rcRetain`/`rcRelease` remain safe while pure local sites avoid atomics & fences.
export function rcAllocLocalDtor(bytes: usize, dtorFn: usize): usize {
  let total = bytes + RC_HEADER;
  if (total < bytes) return 0;
  let hdr = Heap.allocate(total);
  if (hdr == 0) return 0;
  let flags: i32 = RC_MAGIC_TAG | RC_FLAG_LOCAL | (RC_FLAG_HAS_DTOR if dtorFn != 0 else 0);
  unsafe {
    (hdr as i32*)[0] = 1;
    ((hdr + 4) as i32*)[0] = 1;
    ((hdr + 8) as i32*)[0] = flags;
    ((hdr + 12) as i32*)[0] = bytes as i32;
    ((hdr + 16) as usize*)[0] = dtorFn;
  }
  return hdr + RC_HEADER;
}

export function rcAllocLocal(bytes: usize): usize {
  return rcAllocLocalDtor(bytes, 0);
}

export function rcRetainLocal(ptr: usize): void {
  if (ptr < RC_HEADER) return;
  let hdr = ptr - RC_HEADER;
  unsafe {
    let flags = ((hdr + 8) as i32*)[0];
    if ((flags & RC_MAGIC_MASK) != RC_MAGIC_TAG) return;
    if ((flags & RC_FLAG_LOCAL) == 0) {
      rcRetain(ptr);
      return;
    }
    let strongPtr = hdr as i32*;
    strongPtr[0] = strongPtr[0] + 1;
  }
}

export function rcReleaseLocal(ptr: usize): void {
  if (ptr < RC_HEADER) return;
  let hdr = ptr - RC_HEADER;
  let flags: i32 = 0;
  let cur: i32 = 0;
  unsafe {
    flags = ((hdr + 8) as i32*)[0];
    if ((flags & RC_MAGIC_MASK) != RC_MAGIC_TAG) return;
    if ((flags & RC_FLAG_LOCAL) == 0) {
      rcRelease(ptr);
      return;
    }
    let strongPtr = hdr as i32*;
    cur = strongPtr[0];
    if (cur <= 0) return;
    strongPtr[0] = cur - 1;
  }
  if (cur == 1) {
    if ((flags & RC_FLAG_HAS_DTOR) != 0) {
      let dtorFn: usize = 0;
      unsafe {
        dtorFn = ((hdr + 16) as usize*)[0];
      }
      if ((flags & RC_FLAG_RAW_DTOR) != 0) {
        callIndirect1(dtorFn, ptr);
      } else {
        invokeRcDtor(dtorFn as (usize) => void, ptr);
      }
    }
    let prevWeak: i32 = 0;
    unsafe {
      let weakPtr = (hdr + 4) as i32*;
      prevWeak = weakPtr[0];
      weakPtr[0] = prevWeak - 1;
    }
    if (prevWeak <= 1) {
      unsafe {
        ((hdr + 8) as i32*)[0] = 0;
      }
      Heap.deallocate(hdr);
    }
  }
}

export function rcReuseCount(): i32 {
  return gRcReuseCount;
}

export function rcResetReuseCount(): void {
  gRcReuseCount = 0;
}

export function rcReuseOrAlloc(oldPtr: usize, bytes: usize, dtorFn: usize): usize {
  if (oldPtr != 0) {
    let hdr = oldPtr - RC_HEADER;
    unsafe {
      let strongPtr = hdr as i32*;
      let weakPtr = (hdr + 4) as i32*;
      let cap = ((hdr + 12) as i32*)[0];
      let flags = atomicLoad<i32>((hdr + 8) as i32*, 0);
      if (
        (flags & RC_MAGIC_MASK) == RC_MAGIC_TAG &&
        atomicLoad<i32>(strongPtr, 0) == 1 &&
        atomicLoad<i32>(weakPtr, 0) == 1 &&
        (flags & (RC_FLAG_CYCLIC | RC_FLAG_BUFFERED)) == 0 &&
        cap >= 0 &&
        bytes <= (cap as usize)
      ) {
        // Acquire ordering before inspecting/destroying uniquely owned payload.
        fence(0);
        if ((flags & RC_FLAG_HAS_DTOR) != 0) {
          let oldDtorFn = ((hdr + 16) as usize*)[0];
          if ((flags & RC_FLAG_RAW_DTOR) != 0) {
            callIndirect1(oldDtorFn, oldPtr);
          } else {
            invokeRcDtor(oldDtorFn as (usize) => void, oldPtr);
          }
        }
        zeroBytes(oldPtr, bytes);
        let newFlags: i32 = RC_MAGIC_TAG | (flags & RC_FLAG_LOCAL) | (RC_FLAG_HAS_DTOR if dtorFn != 0 else 0);
        atomicStore<i32>((hdr + 8) as i32*, newFlags, 0);
        ((hdr + 16) as usize*)[0] = dtorFn;
        atomicStore<i32>(strongPtr, 1, 0);
        atomicStore<i32>(weakPtr, 1, 0);
        acquireRcLock();
        gRcReuseCount += 1;
        releaseRcLock();
        return oldPtr;
      }
    }
    rcRelease(oldPtr);
  }
  return rcAllocDtor(bytes, dtorFn);
}

export function rcSetRawDtor(ptr: usize, dtorFn: usize): void {
  if (ptr < RC_HEADER) return;
  let hdr = ptr - RC_HEADER;
  unsafe {
    let flags = atomicLoad<i32>((hdr + 8) as i32*, 0);
    if ((flags & RC_MAGIC_MASK) != RC_MAGIC_TAG) return;
    ((hdr + 16) as usize*)[0] = dtorFn;
    atomicOr<i32>((hdr + 8) as i32*, RC_FLAG_RAW_DTOR | RC_FLAG_HAS_DTOR, 0);
  }
}

export function rcHasDtor(ptr: usize): bool {
  if (ptr < RC_HEADER) return false;
  let hdr = ptr - RC_HEADER;
  unsafe {
    let flags = atomicLoad<i32>((hdr + 8) as i32*, 0);
    return (flags & RC_MAGIC_MASK) == RC_MAGIC_TAG && (flags & RC_FLAG_HAS_DTOR) != 0;
  }
}

export function rcRetain(ptr: usize): void {
  if (ptr < RC_HEADER) return;
  let hdr = ptr - RC_HEADER;
  let isCyclic = false;
  unsafe {
    let flags = atomicLoad<i32>((hdr + 8) as i32*, 0);
    if ((flags & RC_MAGIC_MASK) != RC_MAGIC_TAG) return;
    let strongPtr = hdr as i32*;
    atomicAdd<i32>(strongPtr, 1, 0);
    isCyclic = (flags & RC_FLAG_CYCLIC) != 0;
  }
  if (isCyclic) {
    setRcColor(hdr, RC_COLOR_BLACK);
  }
}

export function rcRelease(ptr: usize): void {
  if (ptr < RC_HEADER) return;
  let hdr = ptr - RC_HEADER;
  let cur: i32 = 0;
  unsafe {
    let flags0 = atomicLoad<i32>((hdr + 8) as i32*, 0);
    if ((flags0 & RC_MAGIC_MASK) != RC_MAGIC_TAG) return;
    let strongPtr = hdr as i32*;
    cur = atomicLoad<i32>(strongPtr, 0);
    while (true) {
      if (cur <= 0) return;
      let prev = atomicCas<i32>(strongPtr, cur, cur - 1, 0);
      if (prev == cur) break;
      cur = prev;
    }
  }
  if (cur == 1) {
    // Acquire fence ensures all prior writes by other threads before releasing their
    // references happen-before destructor execution and deallocation.
    fence(0);
    let flags: i32 = 0;
    unsafe {
      flags = atomicLoad<i32>((hdr + 8) as i32*, 0);
    }
    if ((flags & (RC_FLAG_CYCLIC | RC_FLAG_BUFFERED)) != 0) {
      removeCycleAndPurpleLocked(ptr, (flags & RC_FLAG_BUFFERED) != 0);
    }
    if ((flags & RC_FLAG_HAS_DTOR) != 0) {
      let dtorFn: usize = 0;
      unsafe {
        dtorFn = ((hdr + 16) as usize*)[0];
      }
      if ((flags & RC_FLAG_RAW_DTOR) != 0) {
        callIndirect1(dtorFn, ptr);
      } else {
        invokeRcDtor(dtorFn as (usize) => void, ptr);
      }
    }
    let prevWeak: i32 = 0;
    unsafe {
      let weakPtr = (hdr + 4) as i32*;
      prevWeak = atomicSub<i32>(weakPtr, 1, 0);
    }
    if (prevWeak <= 1) {
      fence(0);
      unsafe {
        atomicStore<i32>((hdr + 8) as i32*, 0, 0);
      }
      Heap.deallocate(hdr);
    }
  } else {
    let flags: i32 = 0;
    unsafe {
      flags = atomicLoad<i32>((hdr + 8) as i32*, 0);
    }
    if ((flags & RC_FLAG_CYCLIC) != 0) {
      rcPossibleRoot(ptr);
    }
  }
}

export function rcStrongCount(ptr: usize): i32 {
  if (ptr == 0) return 0;
  unsafe {
    return atomicLoad<i32>((ptr - RC_HEADER) as i32*, 0);
  }
}

export function rcWeakCount(ptr: usize): i32 {
  if (ptr == 0) return 0;
  let hdr = ptr - RC_HEADER;
  let strongCount: i32 = 0;
  let weakCount: i32 = 0;
  unsafe {
    strongCount = atomicLoad<i32>(hdr as i32*, 0);
    weakCount = atomicLoad<i32>((hdr + 4) as i32*, 0);
  }
  let implicit = 1 if strongCount > 0 else 0;
  let ext = weakCount - implicit;
  return ext if ext > 0 else 0;
}

export function rcWeakRetain(ptr: usize): void {
  if (ptr == 0) return;
  unsafe {
    let weakPtr = (ptr - RC_HEADER + 4) as i32*;
    atomicAdd<i32>(weakPtr, 1, 0);
  }
}

export function rcWeakRelease(ptr: usize): void {
  if (ptr == 0) return;
  let hdr = ptr - RC_HEADER;
  let cur: i32 = 0;
  unsafe {
    let weakPtr = (hdr + 4) as i32*;
    cur = atomicLoad<i32>(weakPtr, 0);
    while (true) {
      if (cur <= 0) return;
      let prev = atomicCas<i32>(weakPtr, cur, cur - 1, 0);
      if (prev == cur) break;
      cur = prev;
    }
  }
  if (cur == 1) {
    fence(0);
    unsafe {
      atomicStore<i32>((hdr + 8) as i32*, 0, 0);
    }
    Heap.deallocate(hdr);
  }
}

export function rcWeakUpgrade(ptr: usize): usize {
  if (ptr == 0) return 0;
  unsafe {
    let strongPtr = (ptr - RC_HEADER) as i32*;
    let cur = atomicLoad<i32>(strongPtr, 0);
    while (cur > 0) {
      let prev = atomicCas<i32>(strongPtr, cur, cur + 1, 0);
      if (prev == cur) return ptr;
      cur = prev;
    }
  }
  return 0;
}

export class Weak<T> implements Closeable {
  ptr: usize;

  constructor(ptr: usize) {
    this.ptr = ptr;
  }

  static downgrade(val: T): Weak<T> {
    let p = val as usize;
    rcWeakRetain(p);
    return new Weak<T>(p);
  }

  upgrade(): T? {
    let p = rcWeakUpgrade(this.ptr);
    if (p == 0) return null;
    unsafe {
      return p as T;
    }
  }

  isAlive(): bool {
    return this.ptr != 0 && rcStrongCount(this.ptr) > 0;
  }

  release(): void {
    if (this.ptr != 0) {
      rcWeakRelease(this.ptr);
      this.ptr = 0;
    }
  }

  close(): void {
    this.release();
  }
}

// Typed reference-counted handle wrapping `rcAlloc`/`rcRetain`/`rcRelease`/`rcStrongCount`/`rcWeakCount`.
// Payload storage of type `T` lives on the TLSF `Heap` with the 24-byte RC header.
export class Rc<T> implements Closeable {
  ptr: usize;

  constructor(value: T) {
    let raw = rcAlloc(sizeof(T) as usize);
    if (raw != 0) {
      unsafe {
        let slot = raw as T*;
        slot[0] = value;
      }
    }
    this.ptr = raw;
  }

  static fromRaw(ptr: usize): Rc<T> {
    unsafe {
      let r = alloc(sizeof(Rc<T>) as usize) as Rc<T>;
      r.ptr = ptr;
      return r;
    }
  }

  get(): T {
    unsafe {
      return (this.ptr as T*)[0];
    }
  }

  set(value: T): void {
    if (this.ptr != 0) {
      unsafe {
        let slot = this.ptr as T*;
        slot[0] = value;
      }
    }
  }

  raw(): usize {
    return this.ptr;
  }

  retain(): void {
    if (this.ptr != 0) {
      rcRetain(this.ptr);
    }
  }

  clone(): Rc<T> {
    if (this.ptr != 0) {
      rcRetain(this.ptr);
    }
    return Rc<T>.fromRaw(this.ptr);
  }

  // Returns a `Weak<T>` tracking the same RC header (`isAlive()`, `weakCount()`).
  // For value types `T`, prefer `weak.isAlive()` and `rcWeakUpgrade(rc.raw())` over casting payload address as `T`.
  downgrade(): Weak<T> {
    if (this.ptr != 0) {
      rcWeakRetain(this.ptr);
    }
    return new Weak<T>(this.ptr);
  }

  strongCount(): i32 {
    return rcStrongCount(this.ptr);
  }

  weakCount(): i32 {
    return rcWeakCount(this.ptr);
  }

  release(): void {
    if (this.ptr != 0) {
      rcRelease(this.ptr);
      this.ptr = 0;
    }
  }

  close(): void {
    this.release();
  }
}
