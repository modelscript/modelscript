// SPDX-License-Identifier: AGPL-3.0-or-later
// OS-thread parking latch, spin barrier, and thread stack allocator in pure ModelScript.
import { stdAlloc } from "../alloc/arena";
import { ORDER_ACQUIRE, ORDER_RELAXED, ORDER_RELEASE, ORDER_SEQCST } from "./deque";

const DEFAULT_THREAD_STACK_BYTES: i32 = 65536;

export struct FutexLatch {
  state: i32;
  waiters: i32;
}

export function latchNew(): usize {
  let lPtr: usize = stdAlloc(sizeof(FutexLatch));
  let l: FutexLatch = changetype<FutexLatch>(lPtr);
  l.state = 0;
  l.waiters = 0;
  return lPtr;
}

export function latchSignal(lPtr: usize): void {
  if (lPtr == 0) return;
  atomicStore<i32>(lPtr, 1, ORDER_RELEASE);
  atomicNotify(lPtr, 2147483647);
}

export function latchWait(lPtr: usize): void {
  if (lPtr == 0) return;
  while (atomicLoad<i32>(lPtr, ORDER_ACQUIRE) == 0) {
    atomicWait32(lPtr, 0, -1 as i64);
  }
}

export struct SpinBarrier {
  total: i32;
  arrived: i32;
  generation: i32;
}

export function barrierNew(n: i32): usize {
  let count: i32 = n > 0 ? n : 1;
  let bPtr: usize = stdAlloc(sizeof(SpinBarrier));
  let b: SpinBarrier = changetype<SpinBarrier>(bPtr);
  b.total = count;
  b.arrived = 0;
  b.generation = 0;
  return bPtr;
}

export function barrierArriveAndWait(bPtr: usize): void {
  if (bPtr == 0) return;
  let b: SpinBarrier = changetype<SpinBarrier>(bPtr);
  let arrivedPtr: usize = bPtr + 4;
  let genPtr: usize = bPtr + 8;
  let gen: i32 = atomicLoad<i32>(genPtr, ORDER_ACQUIRE);
  let prev: i32 = atomicAdd<i32>(arrivedPtr, 1, ORDER_SEQCST);
  if (prev + 1 >= b.total) {
    atomicStore<i32>(arrivedPtr, 0, ORDER_RELAXED);
    atomicAdd<i32>(genPtr, 1, ORDER_SEQCST);
    atomicNotify(genPtr, 2147483647);
  } else {
    let spins: i32 = 0;
    while (spins < 64 && atomicLoad<i32>(genPtr, ORDER_ACQUIRE) == gen) {
      threadYield();
      spins += 1;
    }
    while (atomicLoad<i32>(genPtr, ORDER_ACQUIRE) == gen) {
      atomicWait32(genPtr, gen, -1 as i64);
    }
  }
}

export function allocThreadStack(stackBytes: i32): usize {
  let req: i32 = stackBytes > 0 ? stackBytes : DEFAULT_THREAD_STACK_BYTES;
  let sz: i32 = (req + 15) & ~15;
  let base: usize = stdAlloc(sz + 16);
  let rawTop: usize = base + (sz as usize) + (16 as usize);
  return rawTop & ((~15) as usize);
}
