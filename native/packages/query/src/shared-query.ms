// SPDX-License-Identifier: AGPL-3.0-or-later
// Lock-free Shared-Heap Query Table (`QSH1`) for `--shared-memory` WASM threads & native shared memory.
// Uses Tier-1 hardware atomics (`atomicLoad`, `atomicStore`, `atomicCas`, `atomicAdd`, `fence`,
// `atomicWait32`, `atomicNotify`) plus wait-for graph cycle detection across workers (`waitingOn[64]`)
// and parallel `workspace/prewarm` entrypoints.
// Zero generics; Stage-0 compatible.
import { alloc } from "@modelscript/std/mem/arena";
import {
  QUERY_CLAIM_CLAIMED,
  QUERY_CLAIM_CYCLE,
  QUERY_CLAIM_HIT,
  QUERY_CLAIM_WAIT,
  QueryDb,
  queryBeginComputeWith,
  queryCheckMemoWith,
  queryEndCompute,
  queryMemoValLen,
  queryMemoValPtr,
  querySpecifyWith,
} from "./query";

export const QSH_MAGIC: i32 = 1364412465; // 'QSH1'
export const QSH_HDR_BYTES: i32 = 24;
export const QSH_WAIT_OFFSET: i32 = 24;
export const QSH_WAIT_COUNT: i32 = 64;
export const QSH_SLOTS_OFFSET: i32 = 280; // 24 + 64 * 4
export const QSH_SLOT_COUNT: i32 = 256;
export const QSH_SLOT_MASK: i32 = 255;
export const QSH_SLOT_BYTES: i32 = 20;
export const QSH_SLAB_OFFSET: i32 = 5400; // 280 + 256 * 20

const QSH_MEMORDER_SEQ_CST: i32 = 5;
const QSH_WAIT_TIMEOUT_NS: i64 = 5000000 as i64;
const QSH_INIT_SPIN_LIMIT: i32 = 100000;

export function querySharedHashKey(queryKind: i32, keyId: i32, argsHash: i32): i32 {
  let kMix = queryKind * 16777619;
  let idMix = keyId * (-1640531535);
  let argMix = argsHash * (-2048144789);
  return kMix ^ idMix ^ argMix;
}

export function querySharedInit(basePtr: usize, slabBytes: i32): i32 {
  if (basePtr == 0 || slabBytes <= 0) return -1;
  unsafe {
    let totalHdr: i32 = QSH_SLAB_OFFSET;
    let i: i32 = 0;
    while (i < totalHdr) {
      ((basePtr + (i as usize)) as i32*)[0] = 0;
      i += 4;
    }
    (basePtr as i32*)[0] = QSH_MAGIC;
    ((basePtr + (4 as usize)) as i32*)[0] = slabBytes;
    ((basePtr + (8 as usize)) as i32*)[0] = 0;
    ((basePtr + (12 as usize)) as i32*)[0] = 0;
    ((basePtr + (16 as usize)) as i32*)[0] = 0;
    ((basePtr + (20 as usize)) as i32*)[0] = QSH_SLOT_MASK;
    fence(QSH_MEMORDER_SEQ_CST);
  }
  return 0;
}

export function querySharedSetWaitingOn(basePtr: usize, workerId: i32, targetWorker: i32): void {
  if (basePtr == 0) return;
  if (workerId > 0 && workerId < QSH_WAIT_COUNT) {
    unsafe {
      let addr = (basePtr + ((QSH_WAIT_OFFSET + workerId * 4) as usize)) as i32*;
      atomicStore(addr, targetWorker, QSH_MEMORDER_SEQ_CST);
    }
  }
}

export function querySharedHasWaitCycle(basePtr: usize, workerId: i32, startOwner: i32): bool {
  if (basePtr == 0 || workerId <= 0 || workerId >= QSH_WAIT_COUNT) return false;
  let cur: i32 = startOwner;
  let hop: i32 = 0;
  while (hop < QSH_WAIT_COUNT) {
    if (cur <= 0 || cur >= QSH_WAIT_COUNT) return false;
    if (cur == workerId) return true;
    unsafe {
      let addr = (basePtr + ((QSH_WAIT_OFFSET + cur * 4) as usize)) as i32*;
      cur = atomicLoad(addr, QSH_MEMORDER_SEQ_CST);
    }
    hop += 1;
  }
  return false;
}

function querySharedTryClaimInternal(
  basePtr: usize,
  keyHash: i32,
  workerId: i32,
  outSlotPtr: usize,
  allowBlock: bool
): i32 {
  if (basePtr == 0 || outSlotPtr == 0) return -1;
  unsafe {
    if (atomicLoad(basePtr as i32*, QSH_MEMORDER_SEQ_CST) != QSH_MAGIC) return -1;
  }
  let hk: i32 = 1 if keyHash == 0 else keyHash;
  let start: i32 = hk & QSH_SLOT_MASK;
  let probe: i32 = 0;
  while (probe < QSH_SLOT_COUNT) {
    let slot: i32 = (start + probe) & QSH_SLOT_MASK;
    let sAddr: usize = basePtr + ((QSH_SLOTS_OFFSET + slot * QSH_SLOT_BYTES) as usize);
    let statePtr: i32* = null;
    let hashPtr: i32* = null;
    let ownerPtr: i32* = null;
    let prev: i32 = 0;
    unsafe {
      statePtr = sAddr as i32*;
      hashPtr = (sAddr + (4 as usize)) as i32*;
      ownerPtr = (sAddr + (8 as usize)) as i32*;
      prev = atomicCas(statePtr, 0, 1, QSH_MEMORDER_SEQ_CST);
    }
    if (prev == 0) {
      unsafe {
        atomicStore(hashPtr, hk, QSH_MEMORDER_SEQ_CST);
        atomicStore(ownerPtr, workerId, QSH_MEMORDER_SEQ_CST);
        (outSlotPtr as i32*)[0] = slot;
      }
      return QUERY_CLAIM_CLAIMED;
    }
    let spins: i32 = 0;
    let existingHash: i32 = 0;
    unsafe {
      existingHash = atomicLoad(hashPtr, QSH_MEMORDER_SEQ_CST);
      while (existingHash == 0 && spins < QSH_INIT_SPIN_LIMIT) {
        existingHash = atomicLoad(hashPtr, QSH_MEMORDER_SEQ_CST);
        spins += 1;
      }
    }
    if (existingHash == hk) {
      if (prev == 2) {
        unsafe {
          atomicAdd((basePtr + (16 as usize)) as i32*, 1, QSH_MEMORDER_SEQ_CST);
          (outSlotPtr as i32*)[0] = slot;
        }
        return QUERY_CLAIM_HIT;
      }
      if (prev == 1) {
        let owner: i32 = 0;
        unsafe {
          owner = atomicLoad(ownerPtr, QSH_MEMORDER_SEQ_CST);
        }
        if (owner == workerId) {
          unsafe {
            (outSlotPtr as i32*)[0] = slot;
          }
          return QUERY_CLAIM_CYCLE;
        }
        if (querySharedHasWaitCycle(basePtr, workerId, owner)) {
          unsafe {
            (outSlotPtr as i32*)[0] = slot;
          }
          return QUERY_CLAIM_CYCLE;
        }
        if (!allowBlock) {
          unsafe {
            (outSlotPtr as i32*)[0] = slot;
          }
          return QUERY_CLAIM_WAIT;
        }
        querySharedSetWaitingOn(basePtr, workerId, owner);
        while (true) {
          let curState: i32 = 0;
          unsafe {
            curState = atomicLoad(statePtr, QSH_MEMORDER_SEQ_CST);
          }
          if (curState != 1) break;
          if (querySharedHasWaitCycle(basePtr, workerId, owner)) {
            querySharedSetWaitingOn(basePtr, workerId, 0);
            unsafe {
              (outSlotPtr as i32*)[0] = slot;
            }
            return QUERY_CLAIM_CYCLE;
          }
          // OS-park until notified or 5ms timeout to re-check dynamic wait-for edges.
          unsafe {
            atomicWait32(statePtr, 1, QSH_WAIT_TIMEOUT_NS);
          }
        }
        querySharedSetWaitingOn(basePtr, workerId, 0);
        let doneState: i32 = 0;
        unsafe {
          doneState = atomicLoad(statePtr, QSH_MEMORDER_SEQ_CST);
        }
        if (doneState == 2) {
          unsafe {
            atomicAdd((basePtr + (16 as usize)) as i32*, 1, QSH_MEMORDER_SEQ_CST);
            (outSlotPtr as i32*)[0] = slot;
          }
          return QUERY_CLAIM_HIT;
        }
      }
    }
    probe += 1;
  }
  return -1;
}

export function querySharedTryClaim(
  basePtr: usize,
  keyHash: i32,
  workerId: i32,
  outSlotPtr: usize
): i32 {
  return querySharedTryClaimInternal(basePtr, keyHash, workerId, outSlotPtr, true);
}

export function querySharedTryClaimNonBlocking(
  basePtr: usize,
  keyHash: i32,
  workerId: i32,
  outSlotPtr: usize
): i32 {
  return querySharedTryClaimInternal(basePtr, keyHash, workerId, outSlotPtr, false);
}

export function querySharedPublish(
  basePtr: usize,
  slot: i32,
  valPtr: usize,
  valLen: i32
): i32 {
  if (basePtr == 0 || slot < 0 || slot >= QSH_SLOT_COUNT || valLen < 0) return -1;
  unsafe {
    let slabCap: i32 = ((basePtr + (4 as usize)) as i32*)[0];
    let alignedLen: i32 = (valLen + 7) & (~7);
    if (alignedLen < 8) alignedLen = 8;
    let valOff: i32 = atomicAdd((basePtr + (8 as usize)) as i32*, alignedLen, QSH_MEMORDER_SEQ_CST);
    if (valOff < 0 || valOff > slabCap || valLen > slabCap - valOff) return -1;
    let dst: usize = basePtr + ((QSH_SLAB_OFFSET + valOff) as usize);
    if (valLen > 0 && valPtr != 0) {
      let i: i32 = 0;
      while (i < valLen) {
        ((dst + (i as usize)) as u8*)[0] = ((valPtr + (i as usize)) as u8*)[0];
        i += 1;
      }
    }
    fence(QSH_MEMORDER_SEQ_CST);
    let sAddr: usize = basePtr + ((QSH_SLOTS_OFFSET + slot * QSH_SLOT_BYTES) as usize);
    atomicStore((sAddr + (12 as usize)) as i32*, valOff, QSH_MEMORDER_SEQ_CST);
    atomicStore((sAddr + (16 as usize)) as i32*, valLen, QSH_MEMORDER_SEQ_CST);
    atomicAdd((basePtr + (12 as usize)) as i32*, 1, QSH_MEMORDER_SEQ_CST);
    atomicStore(sAddr as i32*, 2, QSH_MEMORDER_SEQ_CST);
    atomicNotify(sAddr as i32*, -1);
  }
  return 0;
}

export function querySharedValPtr(basePtr: usize, slot: i32): usize {
  if (basePtr == 0 || slot < 0 || slot >= QSH_SLOT_COUNT) return 0;
  let sAddr: usize = basePtr + ((QSH_SLOTS_OFFSET + slot * QSH_SLOT_BYTES) as usize);
  let valOff: i32 = 0;
  unsafe {
    valOff = atomicLoad((sAddr + (12 as usize)) as i32*, QSH_MEMORDER_SEQ_CST);
  }
  return basePtr + ((QSH_SLAB_OFFSET + valOff) as usize);
}

export function querySharedValLen(basePtr: usize, slot: i32): i32 {
  if (basePtr == 0 || slot < 0 || slot >= QSH_SLOT_COUNT) return 0;
  let sAddr: usize = basePtr + ((QSH_SLOTS_OFFSET + slot * QSH_SLOT_BYTES) as usize);
  unsafe {
    return atomicLoad((sAddr + (16 as usize)) as i32*, QSH_MEMORDER_SEQ_CST);
  }
}

export function querySharedSlotState(basePtr: usize, slot: i32): i32 {
  if (basePtr == 0 || slot < 0 || slot >= QSH_SLOT_COUNT) return -1;
  let sAddr: usize = basePtr + ((QSH_SLOTS_OFFSET + slot * QSH_SLOT_BYTES) as usize);
  unsafe {
    return atomicLoad(sAddr as i32*, QSH_MEMORDER_SEQ_CST);
  }
}

export function querySharedSlotOwner(basePtr: usize, slot: i32): i32 {
  if (basePtr == 0 || slot < 0 || slot >= QSH_SLOT_COUNT) return -1;
  let sAddr: usize = basePtr + ((QSH_SLOTS_OFFSET + slot * QSH_SLOT_BYTES) as usize);
  unsafe {
    return atomicLoad((sAddr + (8 as usize)) as i32*, QSH_MEMORDER_SEQ_CST);
  }
}

export function querySharedComputedCount(basePtr: usize): i32 {
  if (basePtr == 0) return 0;
  unsafe {
    return atomicLoad((basePtr + (12 as usize)) as i32*, QSH_MEMORDER_SEQ_CST);
  }
}

export function querySharedDedupHits(basePtr: usize): i32 {
  if (basePtr == 0) return 0;
  unsafe {
    return atomicLoad((basePtr + (16 as usize)) as i32*, QSH_MEMORDER_SEQ_CST);
  }
}

// Bridge between local QueryDb and lock-free SharedArrayBuffer / shared-memory query table:
// 1) Checks local QueryDb first (fast thread-local hit).
// 2) On local miss, tries to claim `(queryKind, keyId, argsHash)` in shared memory.
// 3) If another worker already published the value (`QUERY_CLAIM_HIT`), hydrates local QueryDb via `querySpecifyWith`.
export function querySharedClaimForMemo(
  sharedPtr: usize,
  dbPtr: usize,
  queryKind: i32,
  keyId: i32,
  argsHash: i32,
  workerId: i32,
  outSlotPtr: usize,
  outMemoIdxPtr: usize
): i32 {
  if (dbPtr != 0) {
    let db: QueryDb;
    unsafe { db = dbPtr as QueryDb; }
    let localHit: i32 = queryCheckMemoWith(db, queryKind, keyId, argsHash);
    if (localHit >= 0) {
      if (outMemoIdxPtr != 0) {
        unsafe {
          (outMemoIdxPtr as i32*)[0] = localHit;
        }
      }
      return QUERY_CLAIM_HIT;
    }
  }
  let keyHash: i32 = querySharedHashKey(queryKind, keyId, argsHash);
  let st: i32 = querySharedTryClaim(sharedPtr, keyHash, workerId, outSlotPtr);
  if (st == QUERY_CLAIM_HIT && dbPtr != 0 && outSlotPtr != 0) {
    let slot: i32 = 0;
    unsafe {
      slot = (outSlotPtr as i32*)[0];
    }
    let vp: usize = querySharedValPtr(sharedPtr, slot);
    let vl: i32 = querySharedValLen(sharedPtr, slot);
    let db: QueryDb;
    unsafe { db = dbPtr as QueryDb; }
    let mIdx: i32 = querySpecifyWith(db, queryKind, keyId, argsHash, vp, vl);
    if (outMemoIdxPtr != 0) {
      unsafe {
        (outMemoIdxPtr as i32*)[0] = mIdx;
      }
    }
    return QUERY_CLAIM_HIT;
  }
  if (st == QUERY_CLAIM_CLAIMED && dbPtr != 0 && outMemoIdxPtr != 0) {
    let db: QueryDb;
    unsafe { db = dbPtr as QueryDb; }
    let mIdx: i32 = queryBeginComputeWith(db, queryKind, keyId, argsHash);
    unsafe {
      (outMemoIdxPtr as i32*)[0] = mIdx;
    }
  }
  return st;
}

export function querySharedPublishForMemo(
  sharedPtr: usize,
  dbPtr: usize,
  memoIdx: i32,
  slot: i32,
  valPtr: usize,
  valLen: i32
): i32 {
  if (dbPtr != 0 && memoIdx >= 0) {
    let db: QueryDb;
    unsafe { db = dbPtr as QueryDb; }
    queryEndCompute(db, memoIdx, valPtr, valLen);
    return querySharedPublish(sharedPtr, slot, queryMemoValPtr(db, memoIdx), queryMemoValLen(db, memoIdx));
  }
  return querySharedPublish(sharedPtr, slot, valPtr, valLen);
}

// Parallel `workspace/prewarm` entrypoints:
// Non-blocking claim/publish helpers allow worker pools to warm shared query slots
// without deadlocking on keys already claimed by peer workers.
export function querySharedPrewarmBegin(
  sharedPtr: usize,
  keyHash: i32,
  workerId: i32,
  outSlotPtr: usize
): i32 {
  return querySharedTryClaimNonBlocking(sharedPtr, keyHash, workerId, outSlotPtr);
}

export function querySharedPrewarmPublish(
  sharedPtr: usize,
  slot: i32,
  valPtr: usize,
  valLen: i32
): i32 {
  return querySharedPublish(sharedPtr, slot, valPtr, valLen);
}

// Attempts to claim or hydrate a batch of `queryKind` keys for `workspace/prewarm`.
// Writes counts to optional output pointers and returns `claimed + hits`.
export function querySharedPrewarmWorkspace(
  sharedPtr: usize,
  dbPtr: usize,
  queryKind: i32,
  keyIdsPtr: usize,
  count: i32,
  workerId: i32,
  outClaimedPtr: usize,
  outHitsPtr: usize,
  outCyclesPtr: usize
): i32 {
  if (sharedPtr == 0 || keyIdsPtr == 0 || count <= 0) {
    if (outClaimedPtr != 0) unsafe { (outClaimedPtr as i32*)[0] = 0; }
    if (outHitsPtr != 0) unsafe { (outHitsPtr as i32*)[0] = 0; }
    if (outCyclesPtr != 0) unsafe { (outCyclesPtr as i32*)[0] = 0; }
    return 0;
  }
  let claimed: i32 = 0;
  let hits: i32 = 0;
  let cycles: i32 = 0;
  let slotBuf: usize = alloc(4);
  let i: i32 = 0;
  while (i < count) {
    let keyId: i32 = 0;
    unsafe {
      keyId = ((keyIdsPtr + ((i * 4) as usize)) as i32*)[0];
    }
    if (dbPtr != 0) {
      let db: QueryDb;
      unsafe { db = dbPtr as QueryDb; }
      if (queryCheckMemoWith(db, queryKind, keyId, 0) >= 0) {
        hits += 1;
        i += 1;
        continue;
      }
    }
    let keyHash: i32 = querySharedHashKey(queryKind, keyId, 0);
    let st: i32 = querySharedTryClaimNonBlocking(sharedPtr, keyHash, workerId, slotBuf);
    let slotVal: i32 = 0;
    unsafe {
      slotVal = (slotBuf as i32*)[0];
    }
    if (st == QUERY_CLAIM_HIT) {
      hits += 1;
      if (dbPtr != 0) {
        let vp: usize = querySharedValPtr(sharedPtr, slotVal);
        let vl: i32 = querySharedValLen(sharedPtr, slotVal);
        let db: QueryDb;
        unsafe { db = dbPtr as QueryDb; }
        querySpecifyWith(db, queryKind, keyId, 0, vp, vl);
      }
    } else if (st == QUERY_CLAIM_CLAIMED) {
      claimed += 1;
    } else if (st == QUERY_CLAIM_CYCLE) {
      cycles += 1;
    }
    i += 1;
  }
  if (outClaimedPtr != 0) unsafe { (outClaimedPtr as i32*)[0] = claimed; }
  if (outHitsPtr != 0) unsafe { (outHitsPtr as i32*)[0] = hits; }
  if (outCyclesPtr != 0) unsafe { (outCyclesPtr as i32*)[0] = cycles; }
  return claimed + hits;
}
