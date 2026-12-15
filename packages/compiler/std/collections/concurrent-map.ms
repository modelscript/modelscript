// SPDX-License-Identifier: AGPL-3.0-or-later
// Lock-free open-addressing concurrent hash map (i32 keys -> i64 values)
// with tombstones, atomic CAS updates, and epoch-reclaimed 2x table resize.
import { stdAlloc } from "../alloc/arena";
import { epochRetire } from "../sync/epoch";

const ORDER_RELAXED: i32 = 0;
const ORDER_ACQUIRE: i32 = 1;
const ORDER_RELEASE: i32 = 2;
const ORDER_SEQCST: i32 = 3;

const SLOT_EMPTY: i32 = 0;
const SLOT_WRITING: i32 = 1;
const SLOT_READY: i32 = 2;
const SLOT_TOMBSTONE: i32 = 3;
const SLOT_MOVED: i32 = 4;

// Table header layout (16 bytes, 8-byte aligned):
//   +0: cap  (i32)
//   +4: mask (i32)
//   +8: _pad (i64)
//   +16..: slots array
const TABLE_HEADER_BYTES: i32 = 16;

// Slot layout (16 bytes, 8-byte aligned):
//   +0: state (i32: 0=empty, 1=writing, 2=ready, 3=tombstone, 4=moved)
//   +4: key   (i32)
//   +8: val   (i64)
const SLOT_BYTES: i32 = 16;

const OFF_LEN: usize = 0;
const OFF_TOMBSTONES: usize = 4;
const OFF_RESIZE_LOCK: usize = 8;
const OFF_TABLE_PTR: usize = 16;

export struct ConcurrentMap {
  len: i32;        // offset 0
  tombstones: i32; // offset 4
  resizeLock: i32; // offset 8
  _pad: i32;       // offset 12
  tablePtr: i64;   // offset 16 (atomic pointer to active TableBuf)
}

function hashKey(k: i32): i32 {
  let h: i32 = (k ^ (k >> 16)) * -1640531527;
  h = h ^ ((h >> 16) & 65535);
  return h;
}

function allocTableBuf(cap: i32): usize {
  let tbl: usize = stdAlloc(TABLE_HEADER_BYTES + cap * SLOT_BYTES);
  store<i32>(tbl, cap);
  store<i32>(tbl + 4, cap - 1);
  return tbl;
}

function waitTableSwap(mPtr: usize, oldTbl: usize): usize {
  let cur: usize = atomicLoad<usize>(mPtr + OFF_TABLE_PTR, ORDER_ACQUIRE);
  while (cur == oldTbl) {
    threadYield();
    cur = atomicLoad<usize>(mPtr + OFF_TABLE_PTR, ORDER_ACQUIRE);
  }
  return cur;
}

export function cmapNew(capPow2: i32): usize {
  let req: i32 = capPow2 > 0 ? capPow2 : 16;
  let cap: i32 = 2;
  while (cap < req) {
    cap = cap << 1;
  }
  let mPtr: usize = stdAlloc(sizeof(ConcurrentMap));
  let tbl: usize = allocTableBuf(cap);
  atomicStore<i32>(mPtr + OFF_LEN, 0, ORDER_RELAXED);
  atomicStore<i32>(mPtr + OFF_TOMBSTONES, 0, ORDER_RELAXED);
  atomicStore<i32>(mPtr + OFF_RESIZE_LOCK, 0, ORDER_RELAXED);
  atomicStore<usize>(mPtr + OFF_TABLE_PTR, tbl, ORDER_RELEASE);
  return mPtr;
}

export function cmapPut(mPtr: usize, key: i32, val: i64): bool {
  if (mPtr == 0) return false;

  while (true) {
    let tbl: usize = atomicLoad<usize>(mPtr + OFF_TABLE_PTR, ORDER_ACQUIRE);
    if (tbl == 0) return false;
    let cap: i32 = load<i32>(tbl);
    let mask: i32 = load<i32>(tbl + 4);
    let slotsPtr: usize = tbl + (TABLE_HEADER_BYTES as usize);
    if (cap <= 0) return false;

    let idx: i32 = hashKey(key) & mask;
    let firstTomb: usize = 0;
    let restart: bool = false;

    for (let p: i32 = 0; p < cap; p++) {
      let slot: usize = slotsPtr + ((idx * SLOT_BYTES) as usize);
      let st: i32 = atomicLoad<i32>(slot, ORDER_ACQUIRE);

      while (st == SLOT_WRITING) {
        threadYield();
        st = atomicLoad<i32>(slot, ORDER_ACQUIRE);
      }

      if (st == SLOT_MOVED) {
        waitTableSwap(mPtr, tbl);
        restart = true;
        break;
      }

      if (st == SLOT_READY && atomicLoad<i32>(slot + 4, ORDER_RELAXED) == key) {
        let prevR: i32 = atomicCas<i32>(slot, SLOT_READY, SLOT_WRITING, ORDER_SEQCST);
        if (prevR == SLOT_READY) {
          atomicStore<i64>(slot + 8, val, ORDER_RELAXED);
          atomicStore<i32>(slot, SLOT_READY, ORDER_RELEASE);
          return true;
        }
        if (prevR == SLOT_MOVED) {
          waitTableSwap(mPtr, tbl);
        }
        restart = true;
        break;
      }

      if (st == SLOT_TOMBSTONE) {
        if (firstTomb == 0) {
          firstTomb = slot;
        }
        idx = (idx + 1) & mask;
        continue;
      }

      if (st == SLOT_EMPTY) {
        if (firstTomb != 0) {
          let prevT: i32 = atomicCas<i32>(firstTomb, SLOT_TOMBSTONE, SLOT_WRITING, ORDER_SEQCST);
          if (prevT == SLOT_TOMBSTONE) {
            atomicStore<i32>(firstTomb + 4, key, ORDER_RELAXED);
            atomicStore<i64>(firstTomb + 8, val, ORDER_RELAXED);
            atomicAdd<i32>(mPtr + OFF_LEN, 1, ORDER_RELAXED);
            atomicAdd<i32>(mPtr + OFF_TOMBSTONES, -1, ORDER_RELAXED);
            atomicStore<i32>(firstTomb, SLOT_READY, ORDER_RELEASE);
            return true;
          }
          if (prevT == SLOT_MOVED) {
            waitTableSwap(mPtr, tbl);
          }
          restart = true;
          break;
        }

        let prevE: i32 = atomicCas<i32>(slot, SLOT_EMPTY, SLOT_WRITING, ORDER_SEQCST);
        if (prevE == SLOT_EMPTY) {
          atomicStore<i32>(slot + 4, key, ORDER_RELAXED);
          atomicStore<i64>(slot + 8, val, ORDER_RELAXED);
          atomicAdd<i32>(mPtr + OFF_LEN, 1, ORDER_RELAXED);
          atomicStore<i32>(slot, SLOT_READY, ORDER_RELEASE);
          return true;
        }
        if (prevE == SLOT_MOVED) {
          waitTableSwap(mPtr, tbl);
        }
        restart = true;
        break;
      }

      idx = (idx + 1) & mask;
    }

    if (!restart) {
      if (firstTomb == 0) return false;
      let prevT2: i32 = atomicCas<i32>(firstTomb, SLOT_TOMBSTONE, SLOT_WRITING, ORDER_SEQCST);
      if (prevT2 == SLOT_TOMBSTONE) {
        atomicStore<i32>(firstTomb + 4, key, ORDER_RELAXED);
        atomicStore<i64>(firstTomb + 8, val, ORDER_RELAXED);
        atomicAdd<i32>(mPtr + OFF_LEN, 1, ORDER_RELAXED);
        atomicAdd<i32>(mPtr + OFF_TOMBSTONES, -1, ORDER_RELAXED);
        atomicStore<i32>(firstTomb, SLOT_READY, ORDER_RELEASE);
        return true;
      }
      if (prevT2 == SLOT_MOVED) {
        waitTableSwap(mPtr, tbl);
      }
    }
  }
  return false;
}

export function cmapGet(mPtr: usize, key: i32, outValPtr: ptr<i64>): bool {
  if (mPtr == 0) return false;

  while (true) {
    let tbl: usize = atomicLoad<usize>(mPtr + OFF_TABLE_PTR, ORDER_ACQUIRE);
    if (tbl == 0) return false;
    let cap: i32 = load<i32>(tbl);
    let mask: i32 = load<i32>(tbl + 4);
    let slotsPtr: usize = tbl + (TABLE_HEADER_BYTES as usize);
    if (cap <= 0) return false;

    let idx: i32 = hashKey(key) & mask;
    let restart: bool = false;

    for (let p: i32 = 0; p < cap; p++) {
      let slot: usize = slotsPtr + ((idx * SLOT_BYTES) as usize);
      let st: i32 = atomicLoad<i32>(slot, ORDER_ACQUIRE);
      if (st == SLOT_EMPTY) return false;
      while (st == SLOT_WRITING) {
        threadYield();
        st = atomicLoad<i32>(slot, ORDER_ACQUIRE);
      }
      if (st == SLOT_MOVED) {
        waitTableSwap(mPtr, tbl);
        restart = true;
        break;
      }
      if (st == SLOT_READY && atomicLoad<i32>(slot + 4, ORDER_RELAXED) == key) {
        let v: i64 = atomicLoad<i64>(slot + 8, ORDER_ACQUIRE);
        if ((outValPtr as usize) != 0) {
          store<i64>(outValPtr as usize, v);
        }
        return true;
      }
      idx = (idx + 1) & mask;
    }

    if (!restart) return false;
  }
  return false;
}

export function cmapCas(mPtr: usize, key: i32, expected: i64, desired: i64): bool {
  if (mPtr == 0) return false;

  while (true) {
    let tbl: usize = atomicLoad<usize>(mPtr + OFF_TABLE_PTR, ORDER_ACQUIRE);
    if (tbl == 0) return false;
    let cap: i32 = load<i32>(tbl);
    let mask: i32 = load<i32>(tbl + 4);
    let slotsPtr: usize = tbl + (TABLE_HEADER_BYTES as usize);
    if (cap <= 0) return false;

    let idx: i32 = hashKey(key) & mask;
    let restart: bool = false;

    for (let p: i32 = 0; p < cap; p++) {
      let slot: usize = slotsPtr + ((idx * SLOT_BYTES) as usize);
      let st: i32 = atomicLoad<i32>(slot, ORDER_ACQUIRE);
      if (st == SLOT_EMPTY) return false;
      while (st == SLOT_WRITING) {
        threadYield();
        st = atomicLoad<i32>(slot, ORDER_ACQUIRE);
      }
      if (st == SLOT_MOVED) {
        waitTableSwap(mPtr, tbl);
        restart = true;
        break;
      }
      if (st == SLOT_READY && atomicLoad<i32>(slot + 4, ORDER_RELAXED) == key) {
        let prevR: i32 = atomicCas<i32>(slot, SLOT_READY, SLOT_WRITING, ORDER_SEQCST);
        if (prevR == SLOT_READY) {
          let curVal: i64 = atomicLoad<i64>(slot + 8, ORDER_RELAXED);
          let matched: bool = curVal == expected;
          if (matched) {
            atomicStore<i64>(slot + 8, desired, ORDER_RELAXED);
          }
          atomicStore<i32>(slot, SLOT_READY, ORDER_RELEASE);
          return matched;
        }
        if (prevR == SLOT_MOVED) {
          waitTableSwap(mPtr, tbl);
        }
        restart = true;
        break;
      }
      idx = (idx + 1) & mask;
    }

    if (!restart) return false;
  }
  return false;
}

export function cmapDelete(mPtr: usize, key: i32): bool {
  if (mPtr == 0) return false;

  while (true) {
    let tbl: usize = atomicLoad<usize>(mPtr + OFF_TABLE_PTR, ORDER_ACQUIRE);
    if (tbl == 0) return false;
    let cap: i32 = load<i32>(tbl);
    let mask: i32 = load<i32>(tbl + 4);
    let slotsPtr: usize = tbl + (TABLE_HEADER_BYTES as usize);
    if (cap <= 0) return false;

    let idx: i32 = hashKey(key) & mask;
    let restart: bool = false;

    for (let p: i32 = 0; p < cap; p++) {
      let slot: usize = slotsPtr + ((idx * SLOT_BYTES) as usize);
      let st: i32 = atomicLoad<i32>(slot, ORDER_ACQUIRE);
      if (st == SLOT_EMPTY) return false;
      while (st == SLOT_WRITING) {
        threadYield();
        st = atomicLoad<i32>(slot, ORDER_ACQUIRE);
      }
      if (st == SLOT_MOVED) {
        waitTableSwap(mPtr, tbl);
        restart = true;
        break;
      }
      if (st == SLOT_READY && atomicLoad<i32>(slot + 4, ORDER_RELAXED) == key) {
        let prevR: i32 = atomicCas<i32>(slot, SLOT_READY, SLOT_WRITING, ORDER_SEQCST);
        if (prevR == SLOT_READY) {
          atomicStore<i64>(slot + 8, 0 as i64, ORDER_RELAXED);
          atomicAdd<i32>(mPtr + OFF_LEN, -1, ORDER_RELAXED);
          atomicAdd<i32>(mPtr + OFF_TOMBSTONES, 1, ORDER_RELAXED);
          atomicStore<i32>(slot, SLOT_TOMBSTONE, ORDER_RELEASE);
          return true;
        }
        if (prevR == SLOT_MOVED) {
          waitTableSwap(mPtr, tbl);
        }
        restart = true;
        break;
      }
      idx = (idx + 1) & mask;
    }

    if (!restart) return false;
  }
  return false;
}

export function cmapResize(mPtr: usize, epochDomPtr: usize): bool {
  if (mPtr == 0) return false;

  while (atomicCas<i32>(mPtr + OFF_RESIZE_LOCK, 0, 1, ORDER_ACQUIRE) != 0) {
    threadYield();
  }

  let oldTbl: usize = atomicLoad<usize>(mPtr + OFF_TABLE_PTR, ORDER_ACQUIRE);
  if (oldTbl == 0) {
    atomicStore<i32>(mPtr + OFF_RESIZE_LOCK, 0, ORDER_RELEASE);
    return false;
  }

  let oldCap: i32 = load<i32>(oldTbl);
  let newCap: i32 = oldCap * 2;
  if (newCap <= oldCap) {
    atomicStore<i32>(mPtr + OFF_RESIZE_LOCK, 0, ORDER_RELEASE);
    return false;
  }

  let newTbl: usize = allocTableBuf(newCap);
  let newMask: i32 = newCap - 1;
  let oldSlots: usize = oldTbl + (TABLE_HEADER_BYTES as usize);
  let newSlots: usize = newTbl + (TABLE_HEADER_BYTES as usize);
  let liveCount: i32 = 0;

  let i: i32 = 0;
  while (i < oldCap) {
    let slot: usize = oldSlots + ((i * SLOT_BYTES) as usize);
    while (true) {
      let st: i32 = atomicLoad<i32>(slot, ORDER_ACQUIRE);
      if (st == SLOT_WRITING) {
        threadYield();
        continue;
      }
      if (st == SLOT_EMPTY || st == SLOT_TOMBSTONE) {
        if (atomicCas<i32>(slot, st, SLOT_MOVED, ORDER_SEQCST) == st) {
          break;
        }
        continue;
      }
      if (st == SLOT_READY) {
        if (atomicCas<i32>(slot, SLOT_READY, SLOT_MOVED, ORDER_SEQCST) == SLOT_READY) {
          let k: i32 = load<i32>(slot + 4);
          let v: i64 = atomicLoad<i64>(slot + 8, ORDER_ACQUIRE);
          let dstIdx: i32 = hashKey(k) & newMask;
          for (let p: i32 = 0; p < newCap; p++) {
            let dstSlot: usize = newSlots + ((dstIdx * SLOT_BYTES) as usize);
            if (load<i32>(dstSlot) == SLOT_EMPTY) {
              store<i32>(dstSlot + 4, k);
              store<i64>(dstSlot + 8, v);
              store<i32>(dstSlot, SLOT_READY);
              liveCount += 1;
              break;
            }
            dstIdx = (dstIdx + 1) & newMask;
          }
          break;
        }
        continue;
      }
      break;
    }
    i += 1;
  }

  atomicStore<i32>(mPtr + OFF_LEN, liveCount, ORDER_RELAXED);
  atomicStore<i32>(mPtr + OFF_TOMBSTONES, 0, ORDER_RELAXED);
  atomicStore<usize>(mPtr + OFF_TABLE_PTR, newTbl, ORDER_RELEASE);
  atomicStore<i32>(mPtr + OFF_RESIZE_LOCK, 0, ORDER_RELEASE);

  if (epochDomPtr != 0) {
    epochRetire(epochDomPtr, oldTbl);
  }
  return true;
}

export function cmapLen(mPtr: usize): i32 {
  if (mPtr == 0) return 0;
  return atomicLoad<i32>(mPtr + OFF_LEN, ORDER_ACQUIRE);
}

export function cmapCap(mPtr: usize): i32 {
  if (mPtr == 0) return 0;
  let tbl: usize = atomicLoad<usize>(mPtr + OFF_TABLE_PTR, ORDER_ACQUIRE);
  if (tbl == 0) return 0;
  return load<i32>(tbl);
}

export function cmapTombstones(mPtr: usize): i32 {
  if (mPtr == 0) return 0;
  return atomicLoad<i32>(mPtr + OFF_TOMBSTONES, ORDER_ACQUIRE);
}
