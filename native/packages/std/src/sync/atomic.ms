// SPDX-License-Identifier: AGPL-3.0-or-later
// Hardware-backed `Atomic<T>` using WebAssembly `0xfe` atomic intrinsics (`atomicLoad`, `atomicStore`,
// `atomicExchange`, `atomicAdd`, `atomicSub`, `atomicAnd`, `atomicOr`, `atomicXor`, `atomicCas`, `fence`).
// Works on both single-threaded wasm32 and `--shared-memory` wasm32-threads.
import { alloc } from "@modelscript/std/mem/arena";

export enum MemoryOrder {
  SeqCst = 0,
  Relaxed = 1,
  Acquire = 2,
  Release = 3,
  AcqRel = 4,
}

export function fence(): void {
  fence(0);
}

export class Atomic<T> {
  cell: T*;

  constructor(initial: T) {
    unsafe {
      let p = alloc(8) as T*;
      atomicStore(p, initial, 0);
      this.cell = p;
    }
  }

  load(): T {
    return atomicLoad(this.cell, 0);
  }

  loadOrder(order: MemoryOrder): T {
    return atomicLoad(this.cell, order as i32);
  }

  loadAcquire(): T {
    return atomicLoad(this.cell, MemoryOrder.Acquire as i32);
  }

  loadRelaxed(): T {
    return atomicLoad(this.cell, MemoryOrder.Relaxed as i32);
  }

  store(next: T): void {
    atomicStore(this.cell, next, 0);
  }

  storeOrder(next: T, order: MemoryOrder): void {
    atomicStore(this.cell, next, order as i32);
  }

  storeRelease(next: T): void {
    atomicStore(this.cell, next, MemoryOrder.Release as i32);
  }

  storeRelaxed(next: T): void {
    atomicStore(this.cell, next, MemoryOrder.Relaxed as i32);
  }

  swap(next: T): T {
    return atomicExchange(this.cell, next, 0);
  }

  fetchAdd(delta: T): T {
    return atomicAdd(this.cell, delta, 0);
  }

  fetchAddOrder(delta: T, order: MemoryOrder): T {
    return atomicAdd(this.cell, delta, order as i32);
  }

  fetchSub(delta: T): T {
    return atomicSub(this.cell, delta, 0);
  }

  fetchSubOrder(delta: T, order: MemoryOrder): T {
    return atomicSub(this.cell, delta, order as i32);
  }

  fetchAnd(mask: T): T {
    return atomicAnd(this.cell, mask, 0);
  }

  fetchOr(mask: T): T {
    return atomicOr(this.cell, mask, 0);
  }

  fetchXor(mask: T): T {
    return atomicXor(this.cell, mask, 0);
  }

  compareExchange(expected: T, desired: T): bool {
    return atomicCas(this.cell, expected, desired, 0) == expected;
  }

  compareExchangeOrder(expected: T, desired: T, order: MemoryOrder): bool {
    return atomicCas(this.cell, expected, desired, order as i32) == expected;
  }
}
