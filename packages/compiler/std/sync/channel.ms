// SPDX-License-Identifier: AGPL-3.0-or-later
// Bounded Vyukov MPMC channel, Oneshot channel, and Seqlock Watch snapshot.
import { stdAlloc } from "../alloc/arena";
import { ORDER_ACQUIRE, ORDER_RELAXED, ORDER_RELEASE, ORDER_SEQCST } from "./deque";

const FUTEX_WAKE_ALL: i32 = 2147483647;
const MPMC_CELL_BYTES: i32 = 16;

// --- Vyukov Bounded MPMC Queue (cache-line padded: enqueuePos @ 0, dequeuePos @ 64) ---

export struct MpmcChannel {
  enqueuePos: i32; // offset 0
  enqueueSeq: i32; // offset 4 (notified when a slot is freed by dequeue)
  mask: i32;       // offset 8
  cap: i32;        // offset 12
  _pad0: i64;      // offset 16
  _pad1: i64;      // offset 24
  _pad2: i64;      // offset 32
  _pad3: i64;      // offset 40
  _pad4: i64;      // offset 48
  _pad5: i64;      // offset 56
  dequeuePos: i32; // offset 64
  dequeueSeq: i32; // offset 68 (notified when an item is published by enqueue)
  _pad6: i64;      // offset 72
  _pad7: i64;      // offset 80
  _pad8: i64;      // offset 88
  _pad9: i64;      // offset 96
  _pad10: i64;     // offset 104
  _pad11: i64;     // offset 112
  _pad12: i64;     // offset 120
  cellsPtr: i64;   // offset 128 (64-bit safe pointer storage via load<i64>/store<i64>)
}

function mpmcCellAddr(cells: usize, pos: i32, mask: i32): usize {
  return cells + (((pos & mask) * MPMC_CELL_BYTES) as usize);
}

function mpmcSignalDequeueWaiters(cPtr: usize): void {
  fence(ORDER_SEQCST);
  atomicAdd<i32>(cPtr + 68, 1, ORDER_SEQCST);
  atomicNotify(cPtr + 68, 1);
}

function mpmcSignalEnqueueWaiters(cPtr: usize): void {
  fence(ORDER_SEQCST);
  atomicAdd<i32>(cPtr + 4, 1, ORDER_SEQCST);
  atomicNotify(cPtr + 4, 1);
}

export function mpmcNew(capPow2: i32): usize {
  let req: i32 = capPow2 > 2 ? capPow2 : 2;
  let cap: i32 = 2;
  while (cap < req) {
    cap = cap << 1;
  }
  let cPtr: usize = stdAlloc(sizeof(MpmcChannel));
  let c: MpmcChannel = changetype<MpmcChannel>(cPtr);
  c.enqueuePos = 0;
  c.enqueueSeq = 0;
  c.mask = cap - 1;
  c.cap = cap;
  c.dequeuePos = 0;
  c.dequeueSeq = 0;

  let cells: usize = stdAlloc(cap * MPMC_CELL_BYTES);
  store<i64>(cPtr + 128, cells as i64);

  let i: i32 = 0;
  while (i < cap) {
    let cellPtr: usize = cells + ((i * MPMC_CELL_BYTES) as usize);
    atomicStore<i32>(cellPtr, i, ORDER_RELAXED);
    store<i64>(cellPtr + 8, 0 as i64);
    i += 1;
  }
  fence(ORDER_RELEASE);
  return cPtr;
}

export function mpmcLen(cPtr: usize): i32 {
  if (cPtr == 0) return 0;
  let enq: i32 = atomicLoad<i32>(cPtr, ORDER_ACQUIRE);
  let deq: i32 = atomicLoad<i32>(cPtr + 64, ORDER_ACQUIRE);
  let diff: i32 = enq - deq;
  if (diff < 0) return 0;
  let cap: i32 = changetype<MpmcChannel>(cPtr).cap;
  if (diff > cap) return cap;
  return diff;
}

export function mpmcTrySend(cPtr: usize, val: i64): bool {
  if (cPtr == 0) return false;
  let c: MpmcChannel = changetype<MpmcChannel>(cPtr);
  let mask: i32 = c.mask;
  let cells: usize = load<i64>(cPtr + 128) as usize;
  let pos: i32 = atomicLoad<i32>(cPtr, ORDER_RELAXED);

  while (true) {
    let cellPtr: usize = mpmcCellAddr(cells, pos, mask);
    let seq: i32 = atomicLoad<i32>(cellPtr, ORDER_ACQUIRE);
    let dif: i32 = seq - pos;
    if (dif == 0) {
      let prev: i32 = atomicCas<i32>(cPtr, pos, pos + 1, ORDER_RELAXED);
      if (prev == pos) {
        store<i64>(cellPtr + 8, val);
        atomicStore<i32>(cellPtr, pos + 1, ORDER_RELEASE);
        mpmcSignalDequeueWaiters(cPtr);
        return true;
      }
      pos = prev;
    } else if (dif < 0) {
      return false;
    } else {
      pos = atomicLoad<i32>(cPtr, ORDER_RELAXED);
    }
  }
  return false;
}

export function mpmcSend(cPtr: usize, val: i64): void {
  if (cPtr == 0) return;
  while (true) {
    let enqSeq: i32 = atomicLoad<i32>(cPtr + 4, ORDER_SEQCST);
    if (mpmcTrySend(cPtr, val)) {
      return;
    }
    atomicWait32(cPtr + 4, enqSeq, -1 as i64);
  }
}

export function mpmcTryRecv(cPtr: usize, outValPtr: ptr<i64>): bool {
  if (cPtr == 0) return false;
  let c: MpmcChannel = changetype<MpmcChannel>(cPtr);
  let mask: i32 = c.mask;
  let cells: usize = load<i64>(cPtr + 128) as usize;
  let pos: i32 = atomicLoad<i32>(cPtr + 64, ORDER_RELAXED);

  while (true) {
    let cellPtr: usize = mpmcCellAddr(cells, pos, mask);
    let seq: i32 = atomicLoad<i32>(cellPtr, ORDER_ACQUIRE);
    let dif: i32 = seq - (pos + 1);
    if (dif == 0) {
      let prev: i32 = atomicCas<i32>(cPtr + 64, pos, pos + 1, ORDER_RELAXED);
      if (prev == pos) {
        let val: i64 = load<i64>(cellPtr + 8);
        if (outValPtr != 0) {
          outValPtr[0] = val;
        }
        atomicStore<i32>(cellPtr, pos + mask + 1, ORDER_RELEASE);
        mpmcSignalEnqueueWaiters(cPtr);
        return true;
      }
      pos = prev;
    } else if (dif < 0) {
      return false;
    } else {
      pos = atomicLoad<i32>(cPtr + 64, ORDER_RELAXED);
    }
  }
  return false;
}

export function mpmcRecv(cPtr: usize): i64 {
  if (cPtr == 0) return 0 as i64;
  let c: MpmcChannel = changetype<MpmcChannel>(cPtr);
  let mask: i32 = c.mask;
  let cells: usize = load<i64>(cPtr + 128) as usize;

  while (true) {
    let deqSeq: i32 = atomicLoad<i32>(cPtr + 68, ORDER_SEQCST);
    let pos: i32 = atomicLoad<i32>(cPtr + 64, ORDER_RELAXED);
    let fullRetry: bool = false;
    while (!fullRetry) {
      let cellPtr: usize = mpmcCellAddr(cells, pos, mask);
      let seq: i32 = atomicLoad<i32>(cellPtr, ORDER_ACQUIRE);
      let dif: i32 = seq - (pos + 1);
      if (dif == 0) {
        let prev: i32 = atomicCas<i32>(cPtr + 64, pos, pos + 1, ORDER_RELAXED);
        if (prev == pos) {
          let val: i64 = load<i64>(cellPtr + 8);
          atomicStore<i32>(cellPtr, pos + mask + 1, ORDER_RELEASE);
          mpmcSignalEnqueueWaiters(cPtr);
          return val;
        }
        pos = prev;
      } else if (dif < 0) {
        fullRetry = true;
      } else {
        pos = atomicLoad<i32>(cPtr + 64, ORDER_RELAXED);
      }
    }
    atomicWait32(cPtr + 68, deqSeq, -1 as i64);
  }
  return 0 as i64;
}

// --- Single-use Oneshot Channel (0 = empty, 1 = writing, 2 = ready, 3 = consumed) ---

export struct Oneshot {
  state: i32; // offset 0
  _pad: i32;  // offset 4
  val: i64;   // offset 8
}

export function oneshotNew(): usize {
  let oPtr: usize = stdAlloc(sizeof(Oneshot));
  atomicStore<i32>(oPtr, 0, ORDER_RELAXED);
  store<i64>(oPtr + 8, 0 as i64);
  return oPtr;
}

export function oneshotSend(oPtr: usize, val: i64): bool {
  if (oPtr == 0) return false;
  if (atomicCas<i32>(oPtr, 0, 1, ORDER_ACQUIRE) != 0) {
    return false;
  }
  store<i64>(oPtr + 8, val);
  atomicStore<i32>(oPtr, 2, ORDER_RELEASE);
  atomicNotify(oPtr, FUTEX_WAKE_ALL);
  return true;
}

export function oneshotTryRecv(oPtr: usize, outValPtr: ptr<i64>): bool {
  if (oPtr == 0) return false;
  if (atomicCas<i32>(oPtr, 2, 3, ORDER_ACQUIRE) != 2) {
    return false;
  }
  if (outValPtr != 0) {
    outValPtr[0] = load<i64>(oPtr + 8);
  }
  return true;
}

export function oneshotRecv(oPtr: usize): i64 {
  if (oPtr == 0) return 0 as i64;
  while (true) {
    let st: i32 = atomicLoad<i32>(oPtr, ORDER_ACQUIRE);
    if (st == 2) {
      if (atomicCas<i32>(oPtr, 2, 3, ORDER_ACQUIRE) == 2) {
        return load<i64>(oPtr + 8);
      }
    } else if (st == 3) {
      return load<i64>(oPtr + 8);
    } else {
      atomicWait32(oPtr, st, -1 as i64);
    }
  }
  return 0 as i64;
}

// --- Seqlock Watch Snapshot ---

export struct Watch {
  seq: i32;  // offset 0: even = stable, odd = write in progress
  _pad: i32; // offset 4
  val: i64;  // offset 8
}

export function watchNew(initial: i64): usize {
  let wPtr: usize = stdAlloc(sizeof(Watch));
  atomicStore<i32>(wPtr, 0, ORDER_RELAXED);
  store<i64>(wPtr + 8, initial);
  fence(ORDER_RELEASE);
  return wPtr;
}

export function watchPublish(wPtr: usize, val: i64): void {
  if (wPtr == 0) return;
  while (true) {
    let s: i32 = atomicLoad<i32>(wPtr, ORDER_ACQUIRE);
    if ((s & 1) == 0) {
      if (atomicCas<i32>(wPtr, s, s + 1, ORDER_ACQUIRE) == s) {
        fence(ORDER_RELEASE);
        store<i64>(wPtr + 8, val);
        fence(ORDER_RELEASE);
        atomicStore<i32>(wPtr, s + 2, ORDER_RELEASE);
        atomicNotify(wPtr, FUTEX_WAKE_ALL);
        return;
      }
    } else {
      threadYield();
    }
  }
}

export function watchRead(wPtr: usize): i64 {
  if (wPtr == 0) return 0 as i64;
  while (true) {
    let s1: i32 = atomicLoad<i32>(wPtr, ORDER_ACQUIRE);
    if ((s1 & 1) != 0) {
      threadYield();
      continue;
    }
    let v: i64 = load<i64>(wPtr + 8);
    fence(ORDER_ACQUIRE);
    let s2: i32 = atomicLoad<i32>(wPtr, ORDER_ACQUIRE);
    if (s1 == s2) {
      return v;
    }
  }
  return 0 as i64;
}

// --- Wait-Free Cache-Line-Padded SPSC Ring Channel (tail @ 0, head @ 64) ---

const OFF_SPSC_TAIL: usize = 0;
const OFF_SPSC_CAP: usize = 4;
const OFF_SPSC_MASK: usize = 8;
const OFF_SPSC_SEND_WAITERS: usize = 12;
const OFF_SPSC_BUF_PTR: usize = 16;
const OFF_SPSC_HEAD: usize = 64;
const OFF_SPSC_RECV_WAITERS: usize = 68;
const SPSC_SPIN_ITERS: i32 = 64;

export struct SpscChannel {
  tail: i32;        // offset 0 (producer write cursor)
  cap: i32;         // offset 4
  mask: i32;        // offset 8
  sendWaiters: i32; // offset 12
  bufPtr: i64;      // offset 16 (64-bit safe ring buffer pointer)
  _pad0: i64;       // offset 24
  _pad1: i64;       // offset 32
  _pad2: i64;       // offset 40
  _pad3: i64;       // offset 48
  _pad4: i64;       // offset 56
  head: i32;        // offset 64 (consumer read cursor, separate 64B cache line)
  recvWaiters: i32; // offset 68
  _pad5: i64;       // offset 72
  _pad6: i64;       // offset 80
  _pad7: i64;       // offset 88
  _pad8: i64;       // offset 96
  _pad9: i64;       // offset 104
  _pad10: i64;      // offset 112
  _pad11: i64;      // offset 120
}

export function spscNew(capPow2: i32): usize {
  let req: i32 = capPow2 > 2 ? capPow2 : 2;
  let cap: i32 = 2;
  while (cap < req) {
    cap = cap << 1;
  }
  let chPtr: usize = stdAlloc(sizeof(SpscChannel));
  atomicStore<i32>(chPtr + OFF_SPSC_TAIL, 0, ORDER_RELAXED);
  store<i32>(chPtr + OFF_SPSC_CAP, cap);
  store<i32>(chPtr + OFF_SPSC_MASK, cap - 1);
  atomicStore<i32>(chPtr + OFF_SPSC_SEND_WAITERS, 0, ORDER_RELAXED);
  let buf: usize = stdAlloc(cap * 8);
  store<i64>(chPtr + OFF_SPSC_BUF_PTR, buf as i64);
  atomicStore<i32>(chPtr + OFF_SPSC_HEAD, 0, ORDER_RELAXED);
  atomicStore<i32>(chPtr + OFF_SPSC_RECV_WAITERS, 0, ORDER_RELAXED);
  let i: i32 = 0;
  while (i < cap) {
    store<i64>(buf + ((i * 8) as usize), 0 as i64);
    i += 1;
  }
  fence(ORDER_RELEASE);
  return chPtr;
}

export function spscCap(chPtr: usize): i32 {
  if (chPtr == 0) return 0;
  return load<i32>(chPtr + OFF_SPSC_CAP);
}

export function spscLen(chPtr: usize): i32 {
  if (chPtr == 0) return 0;
  let tail: i32 = atomicLoad<i32>(chPtr + OFF_SPSC_TAIL, ORDER_ACQUIRE);
  let head: i32 = atomicLoad<i32>(chPtr + OFF_SPSC_HEAD, ORDER_ACQUIRE);
  let diff: i32 = tail - head;
  if (diff < 0) return 0;
  let cap: i32 = load<i32>(chPtr + OFF_SPSC_CAP);
  if (diff > cap) return cap;
  return diff;
}

export function spscTrySend(chPtr: usize, val: i64): bool {
  if (chPtr == 0) return false;
  let tail: i32 = atomicLoad<i32>(chPtr + OFF_SPSC_TAIL, ORDER_RELAXED);
  let head: i32 = atomicLoad<i32>(chPtr + OFF_SPSC_HEAD, ORDER_ACQUIRE);
  let cap: i32 = load<i32>(chPtr + OFF_SPSC_CAP);
  if (tail - head >= cap) {
    return false;
  }
  let mask: i32 = load<i32>(chPtr + OFF_SPSC_MASK);
  let buf: usize = load<i64>(chPtr + OFF_SPSC_BUF_PTR) as usize;
  let slotPtr: usize = buf + (((tail & mask) * 8) as usize);
  store<i64>(slotPtr, val);
  atomicStore<i32>(chPtr + OFF_SPSC_TAIL, tail + 1, ORDER_RELEASE);
  fence(ORDER_SEQCST);
  if (atomicLoad<i32>(chPtr + OFF_SPSC_RECV_WAITERS, ORDER_ACQUIRE) > 0) {
    atomicNotify(chPtr + OFF_SPSC_TAIL, 1);
  }
  return true;
}

export function spscTryRecv(chPtr: usize, outPtr: ptr<i64>): bool {
  if (chPtr == 0) return false;
  let head: i32 = atomicLoad<i32>(chPtr + OFF_SPSC_HEAD, ORDER_RELAXED);
  let tail: i32 = atomicLoad<i32>(chPtr + OFF_SPSC_TAIL, ORDER_ACQUIRE);
  if (tail == head) {
    return false;
  }
  let mask: i32 = load<i32>(chPtr + OFF_SPSC_MASK);
  let buf: usize = load<i64>(chPtr + OFF_SPSC_BUF_PTR) as usize;
  let slotPtr: usize = buf + (((head & mask) * 8) as usize);
  let val: i64 = load<i64>(slotPtr);
  if (outPtr != 0) {
    outPtr[0] = val;
  }
  atomicStore<i32>(chPtr + OFF_SPSC_HEAD, head + 1, ORDER_RELEASE);
  fence(ORDER_SEQCST);
  if (atomicLoad<i32>(chPtr + OFF_SPSC_SEND_WAITERS, ORDER_ACQUIRE) > 0) {
    atomicNotify(chPtr + OFF_SPSC_HEAD, 1);
  }
  return true;
}

export function spscSend(chPtr: usize, val: i64): void {
  if (chPtr == 0) return;
  let cap: i32 = load<i32>(chPtr + OFF_SPSC_CAP);
  while (true) {
    let spins: i32 = 0;
    while (spins < SPSC_SPIN_ITERS) {
      if (spscTrySend(chPtr, val)) {
        return;
      }
      threadYield();
      spins += 1;
    }
    let tail: i32 = atomicLoad<i32>(chPtr + OFF_SPSC_TAIL, ORDER_RELAXED);
    atomicAdd<i32>(chPtr + OFF_SPSC_SEND_WAITERS, 1, ORDER_SEQCST);
    let head2: i32 = atomicLoad<i32>(chPtr + OFF_SPSC_HEAD, ORDER_SEQCST);
    if (tail - head2 >= cap) {
      atomicWait32(chPtr + OFF_SPSC_HEAD, head2, -1 as i64);
    }
    atomicAdd<i32>(chPtr + OFF_SPSC_SEND_WAITERS, -1, ORDER_RELAXED);
  }
}

export function spscRecv(chPtr: usize): i64 {
  if (chPtr == 0) return 0 as i64;
  let mask: i32 = load<i32>(chPtr + OFF_SPSC_MASK);
  let buf: usize = load<i64>(chPtr + OFF_SPSC_BUF_PTR) as usize;
  while (true) {
    let spins: i32 = 0;
    while (spins < SPSC_SPIN_ITERS) {
      let head: i32 = atomicLoad<i32>(chPtr + OFF_SPSC_HEAD, ORDER_RELAXED);
      let tail: i32 = atomicLoad<i32>(chPtr + OFF_SPSC_TAIL, ORDER_ACQUIRE);
      if (tail != head) {
        let slotPtr: usize = buf + (((head & mask) * 8) as usize);
        let val: i64 = load<i64>(slotPtr);
        atomicStore<i32>(chPtr + OFF_SPSC_HEAD, head + 1, ORDER_RELEASE);
        fence(ORDER_SEQCST);
        if (atomicLoad<i32>(chPtr + OFF_SPSC_SEND_WAITERS, ORDER_ACQUIRE) > 0) {
          atomicNotify(chPtr + OFF_SPSC_HEAD, 1);
        }
        return val;
      }
      threadYield();
      spins += 1;
    }
    let head2: i32 = atomicLoad<i32>(chPtr + OFF_SPSC_HEAD, ORDER_RELAXED);
    atomicAdd<i32>(chPtr + OFF_SPSC_RECV_WAITERS, 1, ORDER_SEQCST);
    let tail2: i32 = atomicLoad<i32>(chPtr + OFF_SPSC_TAIL, ORDER_SEQCST);
    if (tail2 == head2) {
      atomicWait32(chPtr + OFF_SPSC_TAIL, tail2, -1 as i64);
    }
    atomicAdd<i32>(chPtr + OFF_SPSC_RECV_WAITERS, -1, ORDER_RELAXED);
  }
  return 0 as i64;
}
