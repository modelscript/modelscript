// SPDX-License-Identifier: AGPL-3.0-or-later
// Lock-free atomic reference counting (Arc) and single-threaded Rc runtime helpers.
import { stdAlloc } from "../alloc/arena";
import { slabAlloc, slabFree } from "../alloc/slab";

const ATOMIC_ACQUIRE: i32 = 1;
const ATOMIC_RELEASE: i32 = 2;
const ATOMIC_SEQCST: i32 = 3;

const ARC_HEADER_SIZE: usize = 16;
const OFF_STRONG: usize = 0;
const OFF_WEAK: usize = 4;
const OFF_DROP_FN: usize = 8;
const OFF_FLAGS: usize = 12;

export struct ArcHeader {
  strongCount: i32;
  weakCount: i32;
  dropFnIdx: i32;
  flags: i32;
}

export function arcAlloc(payloadBytes: i32): usize {
  let pBytes: i32 = payloadBytes if payloadBytes > 0 else 0;
  let hdrPtr: usize = stdAlloc(16 + pBytes);
  store<i32>(hdrPtr + OFF_STRONG, 1);
  store<i32>(hdrPtr + OFF_WEAK, 1);
  store<i32>(hdrPtr + OFF_DROP_FN, 0);
  store<i32>(hdrPtr + OFF_FLAGS, 0);
  return hdrPtr + ARC_HEADER_SIZE;
}

export function arcAllocAtomic(payloadBytes: i32, dropFnIdx: i32): usize {
  let pBytes: i32 = payloadBytes if payloadBytes > 0 else 0;
  let hdrPtr: usize = stdAlloc(16 + pBytes);
  atomicStore<i32>(hdrPtr + OFF_STRONG, 1, ATOMIC_RELEASE);
  atomicStore<i32>(hdrPtr + OFF_WEAK, 1, ATOMIC_RELEASE);
  atomicStore<i32>(hdrPtr + OFF_DROP_FN, dropFnIdx, ATOMIC_RELEASE);
  atomicStore<i32>(hdrPtr + OFF_FLAGS, 1, ATOMIC_RELEASE);
  return hdrPtr + ARC_HEADER_SIZE;
}

export function __ms_arc_atomic_retain(objPtr: usize): usize {
  if (objPtr == 0) return 0;
  let hdrPtr: usize = objPtr - ARC_HEADER_SIZE;
  atomicAdd<i32>(hdrPtr + OFF_STRONG, 1, ATOMIC_SEQCST);
  return objPtr;
}

export function arcWeakRelease(objPtr: usize): bool {
  if (objPtr == 0) return false;
  let hdrPtr: usize = objPtr - ARC_HEADER_SIZE;
  let prev: i32 = atomicAdd<i32>(hdrPtr + OFF_WEAK, -1, ATOMIC_SEQCST);
  return prev == 1;
}

export function __ms_arc_atomic_release(objPtr: usize): bool {
  if (objPtr == 0) return false;
  let hdrPtr: usize = objPtr - ARC_HEADER_SIZE;
  let prev: i32 = atomicAdd<i32>(hdrPtr + OFF_STRONG, -1, ATOMIC_SEQCST);
  if (prev == 1) {
    let dropIdx: i32 = atomicLoad<i32>(hdrPtr + OFF_DROP_FN, ATOMIC_ACQUIRE);
    if (dropIdx > 0) {
      callIndirect1(dropIdx, objPtr);
    }
    arcWeakRelease(objPtr);
    return true;
  }
  return false;
}

export function arcStrongCount(objPtr: usize): i32 {
  if (objPtr == 0) return 0;
  let hdrPtr: usize = objPtr - ARC_HEADER_SIZE;
  return atomicLoad<i32>(hdrPtr + OFF_STRONG, ATOMIC_ACQUIRE);
}

export function arcWeakCount(objPtr: usize): i32 {
  if (objPtr == 0) return 0;
  let hdrPtr: usize = objPtr - ARC_HEADER_SIZE;
  return atomicLoad<i32>(hdrPtr + OFF_WEAK, ATOMIC_ACQUIRE);
}

export function arcWeakRetain(objPtr: usize): void {
  if (objPtr == 0) return;
  let hdrPtr: usize = objPtr - ARC_HEADER_SIZE;
  atomicAdd<i32>(hdrPtr + OFF_WEAK, 1, ATOMIC_SEQCST);
}

export function arcWeakUpgrade(objPtr: usize): bool {
  if (objPtr == 0) return false;
  let strongPtr: usize = objPtr - ARC_HEADER_SIZE + OFF_STRONG;
  while (true) {
    let cur: i32 = atomicLoad<i32>(strongPtr, ATOMIC_ACQUIRE);
    if (cur <= 0) return false;
    let prev: i32 = atomicCas<i32>(strongPtr, cur, cur + 1, ATOMIC_SEQCST);
    if (prev == cur) return true;
  }
  return false;
}

export function __ms_arc_retain(objPtr: usize): usize {
  if (objPtr == 0) return 0;
  let hdrPtr: usize = objPtr - ARC_HEADER_SIZE;
  let c: i32 = load<i32>(hdrPtr + OFF_STRONG);
  store<i32>(hdrPtr + OFF_STRONG, c + 1);
  return objPtr;
}

export function __ms_arc_release(objPtr: usize): bool {
  if (objPtr == 0) return false;
  let hdrPtr: usize = objPtr - ARC_HEADER_SIZE;
  let c: i32 = load<i32>(hdrPtr + OFF_STRONG);
  store<i32>(hdrPtr + OFF_STRONG, c - 1);
  if (c == 1) {
    let dropIdx: i32 = load<i32>(hdrPtr + OFF_DROP_FN);
    if (dropIdx > 0) {
      callIndirect1(dropIdx, objPtr);
    }
    let w: i32 = load<i32>(hdrPtr + OFF_WEAK);
    store<i32>(hdrPtr + OFF_WEAK, w - 1);
    return true;
  }
  return false;
}

export function arcAllocSlab(slabPtr: usize, payloadBytes: i32, dropFnIdx: i32): usize {
  if (slabPtr == 0) return 0;
  let pBytes: i32 = payloadBytes if payloadBytes > 0 else 0;
  let hdrPtr: usize = slabAlloc(slabPtr, 16 + pBytes);
  if (hdrPtr == 0) return 0;
  atomicStore<i32>(hdrPtr + OFF_STRONG, 1, ATOMIC_RELEASE);
  atomicStore<i32>(hdrPtr + OFF_WEAK, 1, ATOMIC_RELEASE);
  atomicStore<i32>(hdrPtr + OFF_DROP_FN, dropFnIdx, ATOMIC_RELEASE);
  atomicStore<i32>(hdrPtr + OFF_FLAGS, 1, ATOMIC_RELEASE);
  return hdrPtr + ARC_HEADER_SIZE;
}

export function arcWeakReleaseSlab(slabPtr: usize, objPtr: usize): bool {
  if (objPtr == 0) return false;
  let hdrPtr: usize = objPtr - ARC_HEADER_SIZE;
  let prev: i32 = atomicAdd<i32>(hdrPtr + OFF_WEAK, -1, ATOMIC_SEQCST);
  if (prev == 1) {
    if (slabPtr != 0) {
      slabFree(slabPtr, hdrPtr);
    }
    return true;
  }
  return false;
}

export function arcReleaseSlab(slabPtr: usize, objPtr: usize): bool {
  if (objPtr == 0) return false;
  let hdrPtr: usize = objPtr - ARC_HEADER_SIZE;
  let prev: i32 = atomicAdd<i32>(hdrPtr + OFF_STRONG, -1, ATOMIC_SEQCST);
  if (prev == 1) {
    let dropIdx: i32 = atomicLoad<i32>(hdrPtr + OFF_DROP_FN, ATOMIC_ACQUIRE);
    if (dropIdx > 0) {
      callIndirect1(dropIdx, objPtr);
    }
    arcWeakReleaseSlab(slabPtr, objPtr);
    return true;
  }
  return false;
}
