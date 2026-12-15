// SPDX-License-Identifier: AGPL-3.0-or-later
// Lock-free Shared-Heap Query Table (for `--shared-memory` WASM threads & native shared memory).
// Uses Tier-1 hardware atomics (`atomicLoad`, `atomicStore`, `atomicCas`, `atomicAdd`, `fence`, `atomicWait32`, `atomicNotify`)
// plus wait-for graph cycle detection across threads (`waitingOn[64]`).
import {
  QUERY_CLAIM_CLAIMED,
  QUERY_CLAIM_CYCLE,
  QUERY_CLAIM_HIT,
} from "./query";

const QSH_MAGIC: i32 = 1364412465; // 'QSH1'
const QSH_HDR_BYTES: i32 = 24;
const QSH_WAIT_OFFSET: i32 = 24;
const QSH_WAIT_COUNT: i32 = 64;
const QSH_SLOTS_OFFSET: i32 = 280; // 24 + 64 * 4
const QSH_SLOT_COUNT: i32 = 256;
const QSH_SLOT_MASK: i32 = 255;
const QSH_SLOT_BYTES: i32 = 20;
const QSH_SLAB_OFFSET: i32 = 5400; // 280 + 256 * 20

export function querySharedInit(basePtr: usize, slabBytes: i32): i32 {
  if (basePtr == 0 || slabBytes <= 0) return -1;
  let totalHdr: i32 = QSH_SLAB_OFFSET;
  for (let i: i32 = 0; i < totalHdr; i += 4) {
    store<i32>(basePtr + (i as usize), 0);
  }
  store<i32>(basePtr, QSH_MAGIC);
  store<i32>(basePtr + 4, slabBytes);
  store<i32>(basePtr + 8, 0);
  store<i32>(basePtr + 12, 0);
  store<i32>(basePtr + 16, 0);
  store<i32>(basePtr + 20, QSH_SLOT_MASK);
  fence(5);
  return 0;
}

function setWaitingOn(basePtr: usize, workerId: i32, targetWorker: i32): void {
  if (workerId > 0 && workerId < QSH_WAIT_COUNT) {
    atomicStore<i32>((basePtr + ((QSH_WAIT_OFFSET + workerId * 4) as usize)) as ptr<i32>, targetWorker, 5);
  }
}

function sharedHasWaitCycle(basePtr: usize, workerId: i32, startOwner: i32): bool {
  if (workerId <= 0 || workerId >= QSH_WAIT_COUNT) return false;
  let cur: i32 = startOwner;
  for (let hop: i32 = 0; hop < QSH_WAIT_COUNT; hop++) {
    if (cur <= 0 || cur >= QSH_WAIT_COUNT) return false;
    if (cur == workerId) return true;
    cur = atomicLoad<i32>((basePtr + ((QSH_WAIT_OFFSET + cur * 4) as usize)) as ptr<i32>, 5);
  }
  return false;
}

export function querySharedTryClaim(
  basePtr: usize,
  keyHash: i32,
  workerId: i32,
  outSlotPtr: usize
): i32 {
  if (basePtr == 0 || outSlotPtr == 0) return -1;
  if (atomicLoad<i32>(basePtr as ptr<i32>, 5) != QSH_MAGIC) return -1;
  let hk: i32 = keyHash == 0 ? 1 : keyHash;
  let start: i32 = hk & QSH_SLOT_MASK;
  for (let probe: i32 = 0; probe < QSH_SLOT_COUNT; probe++) {
    let slot: i32 = (start + probe) & QSH_SLOT_MASK;
    let sAddr: usize = basePtr + ((QSH_SLOTS_OFFSET + slot * QSH_SLOT_BYTES) as usize);
    let prev: i32 = atomicCas<i32>(sAddr as ptr<i32>, 0, 1, 5);
    if (prev == 0) {
      atomicStore<i32>((sAddr + 4) as ptr<i32>, hk, 5);
      atomicStore<i32>((sAddr + 8) as ptr<i32>, workerId, 5);
      store<i32>(outSlotPtr, slot);
      return QUERY_CLAIM_CLAIMED;
    }
    let spins: i32 = 0;
    let existingHash: i32 = atomicLoad<i32>((sAddr + 4) as ptr<i32>, 5);
    while (existingHash == 0 && spins < 100000) {
      existingHash = atomicLoad<i32>((sAddr + 4) as ptr<i32>, 5);
      spins += 1;
    }
    if (existingHash == hk) {
      if (prev == 2) {
        atomicAdd<i32>((basePtr + 16) as ptr<i32>, 1, 5);
        store<i32>(outSlotPtr, slot);
        return QUERY_CLAIM_HIT;
      }
      if (prev == 1) {
        let owner: i32 = atomicLoad<i32>((sAddr + 8) as ptr<i32>, 5);
        if (owner == workerId) {
          store<i32>(outSlotPtr, slot);
          return QUERY_CLAIM_CYCLE;
        }
        setWaitingOn(basePtr, workerId, owner);
        while (atomicLoad<i32>(sAddr as ptr<i32>, 5) == 1) {
          if (sharedHasWaitCycle(basePtr, workerId, owner)) {
            setWaitingOn(basePtr, workerId, 0);
            store<i32>(outSlotPtr, slot);
            return QUERY_CLAIM_CYCLE;
          }
          // OS-park until notified or 5ms timeout to re-check dynamic wait-for edges
          atomicWait32(sAddr as ptr<i32>, 1, 5000000 as i64);
        }
        setWaitingOn(basePtr, workerId, 0);
        if (atomicLoad<i32>(sAddr as ptr<i32>, 5) == 2) {
          atomicAdd<i32>((basePtr + 16) as ptr<i32>, 1, 5);
          store<i32>(outSlotPtr, slot);
          return QUERY_CLAIM_HIT;
        }
      }
    }
  }
  return -1;
}

export function querySharedPublish(
  basePtr: usize,
  slot: i32,
  valPtr: usize,
  valLen: i32
): i32 {
  if (basePtr == 0 || slot < 0 || slot >= QSH_SLOT_COUNT || valLen < 0) return -1;
  let slabCap: i32 = load<i32>(basePtr + 4);
  let alignedLen: i32 = (valLen + 7) & ~7;
  if (alignedLen < 8) alignedLen = 8;
  let valOff: i32 = atomicAdd<i32>((basePtr + 8) as ptr<i32>, alignedLen, 5);
  if (valOff + valLen > slabCap) return -1;
  let dst: usize = basePtr + ((QSH_SLAB_OFFSET + valOff) as usize);
  if (valLen > 0 && valPtr != 0) {
    for (let i: i32 = 0; i < valLen; i++) {
      store<u8>(dst + (i as usize), load<u8>(valPtr + (i as usize)));
    }
  }
  fence(5);
  let sAddr: usize = basePtr + ((QSH_SLOTS_OFFSET + slot * QSH_SLOT_BYTES) as usize);
  atomicStore<i32>((sAddr + 12) as ptr<i32>, valOff, 5);
  atomicStore<i32>((sAddr + 16) as ptr<i32>, valLen, 5);
  atomicAdd<i32>((basePtr + 12) as ptr<i32>, 1, 5);
  atomicStore<i32>(sAddr as ptr<i32>, 2, 5);
  atomicNotify(sAddr as ptr<i32>, -1);
  return 0;
}

export function querySharedValPtr(basePtr: usize, slot: i32): usize {
  if (basePtr == 0 || slot < 0 || slot >= QSH_SLOT_COUNT) return 0;
  let sAddr: usize = basePtr + ((QSH_SLOTS_OFFSET + slot * QSH_SLOT_BYTES) as usize);
  let valOff: i32 = atomicLoad<i32>((sAddr + 12) as ptr<i32>, 5);
  return basePtr + ((QSH_SLAB_OFFSET + valOff) as usize);
}

export function querySharedValLen(basePtr: usize, slot: i32): i32 {
  if (basePtr == 0 || slot < 0 || slot >= QSH_SLOT_COUNT) return 0;
  let sAddr: usize = basePtr + ((QSH_SLOTS_OFFSET + slot * QSH_SLOT_BYTES) as usize);
  return atomicLoad<i32>((sAddr + 16) as ptr<i32>, 5);
}

export function querySharedComputedCount(basePtr: usize): i32 {
  return basePtr == 0 ? 0 : atomicLoad<i32>((basePtr + 12) as ptr<i32>, 5);
}

export function querySharedDedupHits(basePtr: usize): i32 {
  return basePtr == 0 ? 0 : atomicLoad<i32>((basePtr + 16) as ptr<i32>, 5);
}
