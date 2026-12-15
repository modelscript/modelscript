// SPDX-License-Identifier: AGPL-3.0-or-later
// Lock-free open-addressing Thread-Local Storage (TLS) keyed by OS threadId().
import { stdAlloc } from "../alloc/arena";
import { ORDER_ACQUIRE, ORDER_RELAXED, ORDER_RELEASE, ORDER_SEQCST } from "./deque";

const TLS_EMPTY: i32 = 0;
const TLS_WRITING: i32 = 1;
const TLS_READY: i32 = 2;
const TLS_TOMBSTONE: i32 = 3;

// Entry layout (16 bytes, 8-byte aligned):
//   +0: state (i32: 0=empty, 1=writing, 2=ready, 3=tombstone)
//   +4: tid   (i32: threadId(), including 0 on single-thread WASM)
//   +8: val   (i64)
const TLS_ENTRY_BYTES: i32 = 16;
const OFF_TLS_CAP: usize = 0;
const OFF_TLS_MASK: usize = 4;
const OFF_TLS_ENTRIES_PTR: usize = 8;

export struct TlsSlot {
  state: i32; // offset 0
  tid: i32;   // offset 4
  val: i64;   // offset 8
}

export struct TlsTable {
  cap: i32;        // offset 0
  mask: i32;       // offset 4
  entriesPtr: i64; // offset 8
}

function hashTid(tid: i32): i32 {
  let h: i32 = (tid ^ (tid >> 16)) * -1640531527;
  h = h ^ ((h >> 16) & 65535);
  return h;
}

export function tlsNew(maxThreadsPow2: i32): usize {
  let req: i32 = maxThreadsPow2 > 2 ? maxThreadsPow2 : 16;
  let cap: i32 = 4;
  while (cap < req) {
    cap = cap << 1;
  }
  let tlsPtr: usize = stdAlloc(sizeof(TlsTable));
  let entriesPtr: usize = stdAlloc(cap * TLS_ENTRY_BYTES);
  store<i32>(tlsPtr + OFF_TLS_CAP, cap);
  store<i32>(tlsPtr + OFF_TLS_MASK, cap - 1);
  store<i64>(tlsPtr + OFF_TLS_ENTRIES_PTR, entriesPtr as i64);
  fence(ORDER_RELEASE);
  return tlsPtr;
}

export function tlsSet(slotPtr: usize, val: i64): bool {
  if (slotPtr == 0) return false;
  let cap: i32 = load<i32>(slotPtr + OFF_TLS_CAP);
  let mask: i32 = load<i32>(slotPtr + OFF_TLS_MASK);
  let entriesPtr: usize = load<i64>(slotPtr + OFF_TLS_ENTRIES_PTR) as usize;
  if (cap <= 0 || entriesPtr == 0) return false;

  let tid: i32 = threadId();
  let startIdx: i32 = hashTid(tid) & mask;

  // Retry loop only executes if another thread races to claim the exact candidate slot.
  while (true) {
    let idx: i32 = startIdx;
    let firstTomb: usize = 0;
    let claimed: bool = false;

    for (let p: i32 = 0; p < cap; p++) {
      let entry: usize = entriesPtr + ((idx * TLS_ENTRY_BYTES) as usize);
      let st: i32 = atomicLoad<i32>(entry, ORDER_ACQUIRE);

      while (st == TLS_WRITING) {
        threadYield();
        st = atomicLoad<i32>(entry, ORDER_ACQUIRE);
      }

      if (st == TLS_READY && atomicLoad<i32>(entry + 4, ORDER_RELAXED) == tid) {
        atomicStore<i64>(entry + 8, val, ORDER_RELEASE);
        return true;
      }

      if (st == TLS_TOMBSTONE) {
        if (firstTomb == 0) {
          firstTomb = entry;
        }
        idx = (idx + 1) & mask;
        continue;
      }

      if (st == TLS_EMPTY) {
        if (firstTomb != 0) {
          let prevT: i32 = atomicCas<i32>(firstTomb, TLS_TOMBSTONE, TLS_WRITING, ORDER_SEQCST);
          if (prevT == TLS_TOMBSTONE) {
            atomicStore<i32>(firstTomb + 4, tid, ORDER_RELAXED);
            atomicStore<i64>(firstTomb + 8, val, ORDER_RELAXED);
            atomicStore<i32>(firstTomb, TLS_READY, ORDER_RELEASE);
            return true;
          }
          claimed = true;
          break;
        }
        let prevE: i32 = atomicCas<i32>(entry, TLS_EMPTY, TLS_WRITING, ORDER_SEQCST);
        if (prevE == TLS_EMPTY) {
          atomicStore<i32>(entry + 4, tid, ORDER_RELAXED);
          atomicStore<i64>(entry + 8, val, ORDER_RELAXED);
          atomicStore<i32>(entry, TLS_READY, ORDER_RELEASE);
          return true;
        }
        claimed = true;
        break;
      }

      idx = (idx + 1) & mask;
    }

    if (!claimed) {
      if (firstTomb == 0) return false;
      let prevT2: i32 = atomicCas<i32>(firstTomb, TLS_TOMBSTONE, TLS_WRITING, ORDER_SEQCST);
      if (prevT2 == TLS_TOMBSTONE) {
        atomicStore<i32>(firstTomb + 4, tid, ORDER_RELAXED);
        atomicStore<i64>(firstTomb + 8, val, ORDER_RELAXED);
        atomicStore<i32>(firstTomb, TLS_READY, ORDER_RELEASE);
        return true;
      }
    }
  }
  return false;
}

export function tlsGet(slotPtr: usize): i64 {
  if (slotPtr == 0) return 0 as i64;
  let cap: i32 = load<i32>(slotPtr + OFF_TLS_CAP);
  let mask: i32 = load<i32>(slotPtr + OFF_TLS_MASK);
  let entriesPtr: usize = load<i64>(slotPtr + OFF_TLS_ENTRIES_PTR) as usize;
  if (cap <= 0 || entriesPtr == 0) return 0 as i64;

  let tid: i32 = threadId();
  let idx: i32 = hashTid(tid) & mask;
  for (let p: i32 = 0; p < cap; p++) {
    let entry: usize = entriesPtr + ((idx * TLS_ENTRY_BYTES) as usize);
    let st: i32 = atomicLoad<i32>(entry, ORDER_ACQUIRE);
    if (st == TLS_EMPTY) return 0 as i64;
    while (st == TLS_WRITING) {
      threadYield();
      st = atomicLoad<i32>(entry, ORDER_ACQUIRE);
    }
    if (st == TLS_READY && atomicLoad<i32>(entry + 4, ORDER_RELAXED) == tid) {
      return atomicLoad<i64>(entry + 8, ORDER_ACQUIRE);
    }
    idx = (idx + 1) & mask;
  }
  return 0 as i64;
}

export function tlsHas(slotPtr: usize): bool {
  if (slotPtr == 0) return false;
  let cap: i32 = load<i32>(slotPtr + OFF_TLS_CAP);
  let mask: i32 = load<i32>(slotPtr + OFF_TLS_MASK);
  let entriesPtr: usize = load<i64>(slotPtr + OFF_TLS_ENTRIES_PTR) as usize;
  if (cap <= 0 || entriesPtr == 0) return false;

  let tid: i32 = threadId();
  let idx: i32 = hashTid(tid) & mask;
  for (let p: i32 = 0; p < cap; p++) {
    let entry: usize = entriesPtr + ((idx * TLS_ENTRY_BYTES) as usize);
    let st: i32 = atomicLoad<i32>(entry, ORDER_ACQUIRE);
    if (st == TLS_EMPTY) return false;
    while (st == TLS_WRITING) {
      threadYield();
      st = atomicLoad<i32>(entry, ORDER_ACQUIRE);
    }
    if (st == TLS_READY && atomicLoad<i32>(entry + 4, ORDER_RELAXED) == tid) {
      return true;
    }
    idx = (idx + 1) & mask;
  }
  return false;
}

export function tlsClear(slotPtr: usize): bool {
  if (slotPtr == 0) return false;
  let cap: i32 = load<i32>(slotPtr + OFF_TLS_CAP);
  let mask: i32 = load<i32>(slotPtr + OFF_TLS_MASK);
  let entriesPtr: usize = load<i64>(slotPtr + OFF_TLS_ENTRIES_PTR) as usize;
  if (cap <= 0 || entriesPtr == 0) return false;

  let tid: i32 = threadId();
  let idx: i32 = hashTid(tid) & mask;
  for (let p: i32 = 0; p < cap; p++) {
    let entry: usize = entriesPtr + ((idx * TLS_ENTRY_BYTES) as usize);
    let st: i32 = atomicLoad<i32>(entry, ORDER_ACQUIRE);
    if (st == TLS_EMPTY) return false;
    while (st == TLS_WRITING) {
      threadYield();
      st = atomicLoad<i32>(entry, ORDER_ACQUIRE);
    }
    if (st == TLS_READY && atomicLoad<i32>(entry + 4, ORDER_RELAXED) == tid) {
      atomicStore<i64>(entry + 8, 0 as i64, ORDER_RELAXED);
      atomicStore<i32>(entry, TLS_TOMBSTONE, ORDER_RELEASE);
      return true;
    }
    idx = (idx + 1) & mask;
  }
  return false;
}
