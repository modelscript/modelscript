// SPDX-License-Identifier: AGPL-3.0-or-later
// Bounded lock-free Chase-Lev work-stealing deque implemented in pure ModelScript.
import { stdAlloc } from "../alloc/arena";

export const ORDER_RELAXED: i32 = 0;
export const ORDER_ACQUIRE: i32 = 1;
export const ORDER_RELEASE: i32 = 2;
export const ORDER_SEQCST: i32 = 3;

export const DEQUE_EMPTY: i32 = -2147483648;

export struct Deque {
  top: i32;
  bottom: i32;
  mask: i32;
  cap: i32;
  bufPtr: usize;
}

export function dequeNew(capPow2: i32): usize {
  let req: i32 = capPow2 > 0 ? capPow2 : 256;
  let cap: i32 = 2;
  while (cap < req) {
    cap = cap << 1;
  }
  let dPtr: usize = stdAlloc(sizeof(Deque));
  let d: Deque = changetype<Deque>(dPtr);
  d.top = 0;
  d.bottom = 0;
  d.mask = cap - 1;
  d.cap = cap;
  d.bufPtr = stdAlloc(cap * 4);
  return dPtr;
}

export function dequeCapacity(dPtr: usize): i32 {
  if (dPtr == 0) return 0;
  return changetype<Deque>(dPtr).cap;
}

export function dequeSize(dPtr: usize): i32 {
  if (dPtr == 0) return 0;
  let b: i32 = atomicLoad<i32>(dPtr + 4, ORDER_RELAXED);
  let t: i32 = atomicLoad<i32>(dPtr, ORDER_RELAXED);
  let s: i32 = b - t;
  return s > 0 ? s : 0;
}

export function dequePush(dPtr: usize, val: i32): bool {
  if (dPtr == 0) return false;
  let d: Deque = changetype<Deque>(dPtr);
  let b: i32 = atomicLoad<i32>(dPtr + 4, ORDER_RELAXED);
  let t: i32 = atomicLoad<i32>(dPtr, ORDER_ACQUIRE);
  if (b - t >= d.cap) {
    return false;
  }
  let slot: usize = d.bufPtr + (((b & d.mask) * 4) as usize);
  atomicStore<i32>(slot, val, ORDER_RELAXED);
  fence(ORDER_RELEASE);
  atomicStore<i32>(dPtr + 4, b + 1, ORDER_RELAXED);
  return true;
}

export function dequePop(dPtr: usize, outPtr: usize): bool {
  if (dPtr == 0) return false;
  let d: Deque = changetype<Deque>(dPtr);
  let b: i32 = atomicLoad<i32>(dPtr + 4, ORDER_RELAXED) - 1;
  atomicStore<i32>(dPtr + 4, b, ORDER_RELAXED);
  fence(ORDER_SEQCST);
  let t: i32 = atomicLoad<i32>(dPtr, ORDER_RELAXED);
  let diff: i32 = b - t;
  if (diff >= 0) {
    let slot: usize = d.bufPtr + (((b & d.mask) * 4) as usize);
    let x: i32 = atomicLoad<i32>(slot, ORDER_RELAXED);
    let ok: bool = true;
    if (diff == 0) {
      let prev: i32 = atomicCas<i32>(dPtr, t, t + 1, ORDER_SEQCST);
      if (prev != t) {
        ok = false;
      }
      atomicStore<i32>(dPtr + 4, b + 1, ORDER_RELAXED);
    }
    if (ok && outPtr != 0) {
      store<i32>(outPtr, x);
    }
    return ok;
  }
  atomicStore<i32>(dPtr + 4, b + 1, ORDER_RELAXED);
  return false;
}

export function dequeSteal(dPtr: usize, outPtr: usize): bool {
  if (dPtr == 0) return false;
  let d: Deque = changetype<Deque>(dPtr);
  let t: i32 = atomicLoad<i32>(dPtr, ORDER_ACQUIRE);
  fence(ORDER_SEQCST);
  let b: i32 = atomicLoad<i32>(dPtr + 4, ORDER_ACQUIRE);
  if (b - t <= 0) {
    return false;
  }
  let slot: usize = d.bufPtr + (((t & d.mask) * 4) as usize);
  let x: i32 = atomicLoad<i32>(slot, ORDER_RELAXED);
  let prev: i32 = atomicCas<i32>(dPtr, t, t + 1, ORDER_SEQCST);
  if (prev != t) {
    return false;
  }
  if (outPtr != 0) {
    store<i32>(outPtr, x);
  }
  return true;
}
