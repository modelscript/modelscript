// SPDX-License-Identifier: AGPL-3.0-or-later
// Futex-backed Mutex, writer-preferring RwLock, Condvar, Semaphore, Once, and Ticket IrqSpinLock.
import { stdAlloc } from "../alloc/arena";
import { ORDER_ACQUIRE, ORDER_RELAXED, ORDER_RELEASE, ORDER_SEQCST } from "./deque";

const FUTEX_WAKE_ALL: i32 = 2147483647;

// --- 3-state Futex Mutex (0 = unlocked, 1 = locked uncontended, 2 = locked contended) ---

export struct Mutex {
  state: i32;
}

export function mutexNew(): usize {
  let mPtr: usize = stdAlloc(sizeof(Mutex));
  atomicStore<i32>(mPtr, 0, ORDER_RELAXED);
  return mPtr;
}

export function mutexTryLock(mPtr: usize): bool {
  if (mPtr == 0) return false;
  return atomicCas<i32>(mPtr, 0, 1, ORDER_ACQUIRE) == 0;
}

export function mutexLock(mPtr: usize): void {
  if (mPtr == 0) return;
  if (atomicCas<i32>(mPtr, 0, 1, ORDER_ACQUIRE) == 0) {
    return;
  }
  while (atomicExchange<i32>(mPtr, 2, ORDER_ACQUIRE) != 0) {
    atomicWait32(mPtr, 2, -1 as i64);
  }
}

export function mutexUnlock(mPtr: usize): void {
  if (mPtr == 0) return;
  if (atomicExchange<i32>(mPtr, 0, ORDER_RELEASE) == 2) {
    atomicNotify(mPtr, 1);
  }
}

// --- Writer-preferring RwLock (state: -1 = write-locked, >=0 = reader count) ---

export struct RwLock {
  state: i32;
  writerWaiting: i32;
}

export function rwLockNew(): usize {
  let rwPtr: usize = stdAlloc(sizeof(RwLock));
  atomicStore<i32>(rwPtr, 0, ORDER_RELAXED);
  atomicStore<i32>(rwPtr + 4, 0, ORDER_RELAXED);
  return rwPtr;
}

export function rwReadLock(rwPtr: usize): void {
  if (rwPtr == 0) return;
  let wwPtr: usize = rwPtr + 4;
  while (true) {
    let ww: i32 = atomicLoad<i32>(wwPtr, ORDER_ACQUIRE);
    if (ww > 0) {
      atomicWait32(wwPtr, ww, -1 as i64);
      continue;
    }
    let st: i32 = atomicLoad<i32>(rwPtr, ORDER_ACQUIRE);
    if (st < 0) {
      atomicWait32(rwPtr, st, -1 as i64);
      continue;
    }
    if (atomicCas<i32>(rwPtr, st, st + 1, ORDER_ACQUIRE) == st) {
      return;
    }
  }
}

export function rwReadUnlock(rwPtr: usize): void {
  if (rwPtr == 0) return;
  let prev: i32 = atomicAdd<i32>(rwPtr, -1, ORDER_RELEASE);
  if (prev == 1) {
    atomicNotify(rwPtr, FUTEX_WAKE_ALL);
  }
}

export function rwWriteLock(rwPtr: usize): void {
  if (rwPtr == 0) return;
  let wwPtr: usize = rwPtr + 4;
  atomicAdd<i32>(wwPtr, 1, ORDER_SEQCST);
  while (true) {
    if (atomicCas<i32>(rwPtr, 0, -1, ORDER_ACQUIRE) == 0) {
      atomicAdd<i32>(wwPtr, -1, ORDER_RELEASE);
      return;
    }
    let st: i32 = atomicLoad<i32>(rwPtr, ORDER_ACQUIRE);
    if (st != 0) {
      atomicWait32(rwPtr, st, -1 as i64);
    }
  }
}

export function rwWriteUnlock(rwPtr: usize): void {
  if (rwPtr == 0) return;
  atomicStore<i32>(rwPtr, 0, ORDER_RELEASE);
  atomicNotify(rwPtr, FUTEX_WAKE_ALL);
  atomicNotify(rwPtr + 4, FUTEX_WAKE_ALL);
}

// --- Futex Condvar ---

export struct Condvar {
  seq: i32;
}

export function condvarNew(): usize {
  let cvPtr: usize = stdAlloc(sizeof(Condvar));
  atomicStore<i32>(cvPtr, 0, ORDER_RELAXED);
  return cvPtr;
}

export function condvarWait(cvPtr: usize, mPtr: usize): void {
  if (cvPtr == 0) return;
  let seq: i32 = atomicLoad<i32>(cvPtr, ORDER_ACQUIRE);
  if (mPtr != 0) {
    mutexUnlock(mPtr);
  }
  atomicWait32(cvPtr, seq, -1 as i64);
  if (mPtr != 0) {
    mutexLock(mPtr);
  }
}

export function condvarWaitTimeout(cvPtr: usize, mutexPtr: usize, timeoutNs: i64): i32 {
  if (cvPtr == 0) return 0;
  let seq: i32 = atomicLoad<i32>(cvPtr, ORDER_ACQUIRE);
  if (mutexPtr != 0) {
    mutexUnlock(mutexPtr);
  }
  let status: i32 = atomicWait32(cvPtr, seq, timeoutNs);
  if (mutexPtr != 0) {
    mutexLock(mutexPtr);
  }
  if (status == 2 && atomicLoad<i32>(cvPtr, ORDER_ACQUIRE) == seq) {
    return 2;
  }
  return 0;
}

export function condvarNotifyOne(cvPtr: usize): void {
  if (cvPtr == 0) return;
  atomicAdd<i32>(cvPtr, 1, ORDER_RELEASE);
  atomicNotify(cvPtr, 1);
}

export function condvarNotifyAll(cvPtr: usize): void {
  if (cvPtr == 0) return;
  atomicAdd<i32>(cvPtr, 1, ORDER_RELEASE);
  atomicNotify(cvPtr, FUTEX_WAKE_ALL);
}

// --- Counting Semaphore ---

export struct Semaphore {
  count: i32;
}

export function semNew(initial: i32): usize {
  let sPtr: usize = stdAlloc(sizeof(Semaphore));
  let initVal: i32 = initial > 0 ? initial : 0;
  atomicStore<i32>(sPtr, initVal, ORDER_RELAXED);
  return sPtr;
}

export function semTryAcquire(sPtr: usize): bool {
  if (sPtr == 0) return false;
  while (true) {
    let c: i32 = atomicLoad<i32>(sPtr, ORDER_ACQUIRE);
    if (c <= 0) return false;
    if (atomicCas<i32>(sPtr, c, c - 1, ORDER_ACQUIRE) == c) {
      return true;
    }
  }
  return false;
}

export function semAcquire(sPtr: usize): void {
  if (sPtr == 0) return;
  while (true) {
    let c: i32 = atomicLoad<i32>(sPtr, ORDER_ACQUIRE);
    if (c > 0) {
      if (atomicCas<i32>(sPtr, c, c - 1, ORDER_ACQUIRE) == c) {
        return;
      }
    } else {
      atomicWait32(sPtr, 0, -1 as i64);
    }
  }
}

export function semRelease(sPtr: usize, count: i32): void {
  if (sPtr == 0 || count <= 0) return;
  atomicAdd<i32>(sPtr, count, ORDER_RELEASE);
  atomicNotify(sPtr, count);
}

// --- One-time Initialization (0 = uninit, 1 = running, 2 = done) ---

export struct Once {
  state: i32;
}

export function onceNew(): usize {
  let oPtr: usize = stdAlloc(sizeof(Once));
  atomicStore<i32>(oPtr, 0, ORDER_RELAXED);
  return oPtr;
}

export function onceBegin(oPtr: usize): bool {
  if (oPtr == 0) return false;
  let s: i32 = atomicLoad<i32>(oPtr, ORDER_ACQUIRE);
  if (s == 2) return false;
  if (s == 0 && atomicCas<i32>(oPtr, 0, 1, ORDER_ACQUIRE) == 0) {
    return true;
  }
  while (atomicLoad<i32>(oPtr, ORDER_ACQUIRE) != 2) {
    atomicWait32(oPtr, 1, -1 as i64);
  }
  return false;
}

export function onceFinish(oPtr: usize): void {
  if (oPtr == 0) return;
  atomicStore<i32>(oPtr, 2, ORDER_RELEASE);
  atomicNotify(oPtr, FUTEX_WAKE_ALL);
}

// --- Fair Ticket IrqSpinLock ---

export struct IrqSpinLock {
  nextTicket: i32;
  serving: i32;
}

export function spinLockNew(): usize {
  let slPtr: usize = stdAlloc(sizeof(IrqSpinLock));
  atomicStore<i32>(slPtr, 0, ORDER_RELAXED);
  atomicStore<i32>(slPtr + 4, 0, ORDER_RELAXED);
  return slPtr;
}

export function spinLockAcquire(slPtr: usize): void {
  if (slPtr == 0) return;
  let ticket: i32 = atomicAdd<i32>(slPtr, 1, ORDER_RELAXED);
  let servingPtr: usize = slPtr + 4;
  while (atomicLoad<i32>(servingPtr, ORDER_ACQUIRE) != ticket) {
    threadYield();
  }
}

export function spinLockRelease(slPtr: usize): void {
  if (slPtr == 0) return;
  let servingPtr: usize = slPtr + 4;
  let cur: i32 = atomicLoad<i32>(servingPtr, ORDER_RELAXED);
  atomicStore<i32>(servingPtr, cur + 1, ORDER_RELEASE);
}
