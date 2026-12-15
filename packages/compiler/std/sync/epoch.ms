// SPDX-License-Identifier: AGPL-3.0-or-later
// 3-epoch Quiescent-State-Based / Epoch-Based Reclamation (QSBR/EBR).
import { stdAlloc } from "../alloc/arena";
import { ORDER_ACQUIRE, ORDER_RELAXED, ORDER_RELEASE, ORDER_SEQCST } from "./deque";

const EPOCH_UNPINNED: i32 = -1;
const THREAD_SLOT_STRIDE: i32 = 64;
const DEFAULT_MAX_THREADS: i32 = 64;
const RETIRED_BUCKET_CAP: i32 = 1024;
const RECLAIMABLE_CAP: i32 = 4096;

export struct EpochDomain {
  globalEpoch: i32;      // offset 0
  listLock: i32;         // offset 4 (internal spinlock protecting retired/reclaimable arrays)
  maxThreads: i32;       // offset 8
  reclaimCount: i32;     // offset 12
  bucketLen0: i32;       // offset 16
  bucketLen1: i32;       // offset 20
  bucketLen2: i32;       // offset 24
  _pad0: i32;            // offset 28
  threadEpochsPtr: i64;  // offset 32
  bucketsPtr: i64;       // offset 40 (3 * RETIRED_BUCKET_CAP * 8 bytes)
  reclaimablePtr: i64;   // offset 48 (RECLAIMABLE_CAP * 8 bytes)
}

function epochLockLists(domPtr: usize): void {
  let lockPtr: usize = domPtr + 4;
  while (atomicCas<i32>(lockPtr, 0, 1, ORDER_ACQUIRE) != 0) {
    threadYield();
  }
}

function epochUnlockLists(domPtr: usize): void {
  atomicStore<i32>(domPtr + 4, 0, ORDER_RELEASE);
}

export function epochNew(maxThreads: i32): usize {
  let mt: i32 = maxThreads > 0 ? maxThreads : DEFAULT_MAX_THREADS;
  let domPtr: usize = stdAlloc(sizeof(EpochDomain));
  let d: EpochDomain = changetype<EpochDomain>(domPtr);
  d.globalEpoch = 0;
  d.listLock = 0;
  d.maxThreads = mt;
  d.reclaimCount = 0;
  d.bucketLen0 = 0;
  d.bucketLen1 = 0;
  d.bucketLen2 = 0;

  let tPtr: usize = stdAlloc(mt * THREAD_SLOT_STRIDE);
  let i: i32 = 0;
  while (i < mt) {
    atomicStore<i32>(tPtr + ((i * THREAD_SLOT_STRIDE) as usize), EPOCH_UNPINNED, ORDER_RELAXED);
    i += 1;
  }

  let bPtr: usize = stdAlloc(3 * RETIRED_BUCKET_CAP * 8);
  let rPtr: usize = stdAlloc(RECLAIMABLE_CAP * 8);

  store<i64>(domPtr + 32, tPtr as i64);
  store<i64>(domPtr + 40, bPtr as i64);
  store<i64>(domPtr + 48, rPtr as i64);
  fence(ORDER_RELEASE);
  return domPtr;
}

export function epochPin(domPtr: usize, tid: i32): i32 {
  if (domPtr == 0) return -1;
  let d: EpochDomain = changetype<EpochDomain>(domPtr);
  if (tid < 0 || tid >= d.maxThreads) return -1;

  let tPtr: usize = load<i64>(domPtr + 32) as usize;
  let slotPtr: usize = tPtr + ((tid * THREAD_SLOT_STRIDE) as usize);

  let e: i32 = atomicLoad<i32>(domPtr, ORDER_SEQCST);
  atomicStore<i32>(slotPtr, e, ORDER_SEQCST);
  fence(ORDER_SEQCST);

  let e2: i32 = atomicLoad<i32>(domPtr, ORDER_SEQCST);
  if (e2 != e) {
    e = e2;
    atomicStore<i32>(slotPtr, e, ORDER_SEQCST);
    fence(ORDER_SEQCST);
  }
  return e;
}

export function epochUnpin(domPtr: usize, tid: i32): void {
  if (domPtr == 0) return;
  let d: EpochDomain = changetype<EpochDomain>(domPtr);
  if (tid < 0 || tid >= d.maxThreads) return;

  let tPtr: usize = load<i64>(domPtr + 32) as usize;
  let slotPtr: usize = tPtr + ((tid * THREAD_SLOT_STRIDE) as usize);
  atomicStore<i32>(slotPtr, EPOCH_UNPINNED, ORDER_RELEASE);
}

export function epochRetire(domPtr: usize, ptr: usize): bool {
  if (domPtr == 0 || ptr == 0) return false;
  epochLockLists(domPtr);

  let e: i32 = atomicLoad<i32>(domPtr, ORDER_ACQUIRE);
  let bucketIdx: i32 = e % 3;
  let lenPtr: usize = domPtr + ((16 + bucketIdx * 4) as usize);
  let curLen: i32 = load<i32>(lenPtr);
  if (curLen >= RETIRED_BUCKET_CAP) {
    epochUnlockLists(domPtr);
    return false;
  }

  let buckets: usize = load<i64>(domPtr + 40) as usize;
  let bucketBase: usize = buckets + ((bucketIdx * RETIRED_BUCKET_CAP * 8) as usize);
  store<i64>(bucketBase + ((curLen * 8) as usize), ptr as i64);
  store<i32>(lenPtr, curLen + 1);

  epochUnlockLists(domPtr);
  return true;
}

export function epochTryAdvance(domPtr: usize): i32 {
  if (domPtr == 0) return -1;
  epochLockLists(domPtr);

  let d: EpochDomain = changetype<EpochDomain>(domPtr);
  let e: i32 = atomicLoad<i32>(domPtr, ORDER_SEQCST);
  let tPtr: usize = load<i64>(domPtr + 32) as usize;
  let mt: i32 = d.maxThreads;

  // Check all active threads: block if any thread is pinned in an older epoch (e - 1 or e - 2)
  let i: i32 = 0;
  while (i < mt) {
    let slotEpoch: i32 = atomicLoad<i32>(tPtr + ((i * THREAD_SLOT_STRIDE) as usize), ORDER_SEQCST);
    if (slotEpoch >= 0 && slotEpoch != e) {
      epochUnlockLists(domPtr);
      return -1;
    }
    i += 1;
  }

  let newEpoch: i32 = e + 1;
  atomicStore<i32>(domPtr, newEpoch, ORDER_SEQCST);

  // Move pointers from epoch (e - 2) — bucket (e + 1) % 3 — into the reclaimable list
  if (e >= 2) {
    let safeBucket: i32 = (e + 1) % 3;
    let lenPtr: usize = domPtr + ((16 + safeBucket * 4) as usize);
    let count: i32 = load<i32>(lenPtr);
    if (count > 0) {
      let buckets: usize = load<i64>(domPtr + 40) as usize;
      let bucketBase: usize = buckets + ((safeBucket * RETIRED_BUCKET_CAP * 8) as usize);
      let reclaimable: usize = load<i64>(domPtr + 48) as usize;
      let recCount: i32 = d.reclaimCount;
      let moved: i32 = 0;
      while (moved < count && recCount < RECLAIMABLE_CAP) {
        let pVal: i64 = load<i64>(bucketBase + ((moved * 8) as usize));
        store<i64>(reclaimable + ((recCount * 8) as usize), pVal);
        recCount += 1;
        moved += 1;
      }
      d.reclaimCount = recCount;
      // Shift any overflow (should not occur when RECLAIMABLE_CAP >= 3 * RETIRED_BUCKET_CAP)
      let rem: i32 = count - moved;
      if (rem > 0) {
        let k: i32 = 0;
        while (k < rem) {
          store<i64>(
            bucketBase + ((k * 8) as usize),
            load<i64>(bucketBase + (((moved + k) * 8) as usize))
          );
          k += 1;
        }
      }
      store<i32>(lenPtr, rem);
    }
  }

  epochUnlockLists(domPtr);
  return newEpoch;
}

export function epochPopReclaimable(domPtr: usize): usize {
  if (domPtr == 0) return 0;
  epochLockLists(domPtr);

  let d: EpochDomain = changetype<EpochDomain>(domPtr);
  let cnt: i32 = d.reclaimCount;
  if (cnt <= 0) {
    epochUnlockLists(domPtr);
    return 0;
  }

  let reclaimable: usize = load<i64>(domPtr + 48) as usize;
  let newCnt: i32 = cnt - 1;
  let pVal: usize = load<i64>(reclaimable + ((newCnt * 8) as usize)) as usize;
  d.reclaimCount = newCnt;

  epochUnlockLists(domPtr);
  return pVal;
}
