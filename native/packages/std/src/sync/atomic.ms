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
    switch (order) {
      case MemoryOrder.Relaxed: return atomicLoad(this.cell, 1);
      case MemoryOrder.Acquire: return atomicLoad(this.cell, 2);
      case MemoryOrder.Release: return atomicLoad(this.cell, 3);
      case MemoryOrder.AcqRel: return atomicLoad(this.cell, 4);
      default: return atomicLoad(this.cell, 0);
    }
  }

  loadAcquire(): T {
    return atomicLoad(this.cell, 2);
  }

  loadRelaxed(): T {
    return atomicLoad(this.cell, 1);
  }

  store(next: T): void {
    atomicStore(this.cell, next, 0);
  }

  storeOrder(next: T, order: MemoryOrder): void {
    switch (order) {
      case MemoryOrder.Relaxed: atomicStore(this.cell, next, 1);
      case MemoryOrder.Acquire: atomicStore(this.cell, next, 2);
      case MemoryOrder.Release: atomicStore(this.cell, next, 3);
      case MemoryOrder.AcqRel: atomicStore(this.cell, next, 4);
      default: atomicStore(this.cell, next, 0);
    }
  }

  storeRelease(next: T): void {
    atomicStore(this.cell, next, 3);
  }

  storeRelaxed(next: T): void {
    atomicStore(this.cell, next, 1);
  }

  swap(next: T): T {
    return atomicExchange(this.cell, next, 0);
  }

  fetchAdd(delta: T): T {
    return atomicAdd(this.cell, delta, 0);
  }

  fetchAddOrder(delta: T, order: MemoryOrder): T {
    switch (order) {
      case MemoryOrder.Relaxed: return atomicAdd(this.cell, delta, 1);
      case MemoryOrder.Acquire: return atomicAdd(this.cell, delta, 2);
      case MemoryOrder.Release: return atomicAdd(this.cell, delta, 3);
      case MemoryOrder.AcqRel: return atomicAdd(this.cell, delta, 4);
      default: return atomicAdd(this.cell, delta, 0);
    }
  }

  fetchSub(delta: T): T {
    return atomicSub(this.cell, delta, 0);
  }

  fetchSubOrder(delta: T, order: MemoryOrder): T {
    switch (order) {
      case MemoryOrder.Relaxed: return atomicSub(this.cell, delta, 1);
      case MemoryOrder.Acquire: return atomicSub(this.cell, delta, 2);
      case MemoryOrder.Release: return atomicSub(this.cell, delta, 3);
      case MemoryOrder.AcqRel: return atomicSub(this.cell, delta, 4);
      default: return atomicSub(this.cell, delta, 0);
    }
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
    switch (order) {
      case MemoryOrder.Relaxed: return atomicCas(this.cell, expected, desired, 1) == expected;
      case MemoryOrder.Acquire: return atomicCas(this.cell, expected, desired, 2) == expected;
      case MemoryOrder.Release: return atomicCas(this.cell, expected, desired, 3) == expected;
      case MemoryOrder.AcqRel: return atomicCas(this.cell, expected, desired, 4) == expected;
      default: return atomicCas(this.cell, expected, desired, 0) == expected;
    }
  }

  compareExchangeWeak(expected: T, desired: T, successOrder: MemoryOrder, failOrder: MemoryOrder): bool {
    switch (successOrder) {
      case MemoryOrder.Relaxed: return atomicCasWeak(this.cell, expected, desired, 1, 1) == expected;
      case MemoryOrder.Acquire: return atomicCasWeak(this.cell, expected, desired, 2, 2) == expected;
      case MemoryOrder.Release: return atomicCasWeak(this.cell, expected, desired, 3, 1) == expected;
      case MemoryOrder.AcqRel: return atomicCasWeak(this.cell, expected, desired, 4, 2) == expected;
      default: return atomicCasWeak(this.cell, expected, desired, 0, 0) == expected;
    }
  }
}

// Inline value-struct atomic cell — zero heap allocation when embedded inside structs.
export struct AtomicCell<T> {
  val: T;

  load(order: MemoryOrder): T {
    unsafe {
      switch (order) {
        case MemoryOrder.Relaxed: return atomicLoad(&this.val, 1);
        case MemoryOrder.Acquire: return atomicLoad(&this.val, 2);
        case MemoryOrder.Release: return atomicLoad(&this.val, 3);
        case MemoryOrder.AcqRel: return atomicLoad(&this.val, 4);
        default: return atomicLoad(&this.val, 0);
      }
    }
  }

  loadSeqCst(): T {
    unsafe { return atomicLoad(&this.val, 0); }
  }

  store(next: T, order: MemoryOrder): void {
    unsafe {
      switch (order) {
        case MemoryOrder.Relaxed: atomicStore(&this.val, next, 1);
        case MemoryOrder.Acquire: atomicStore(&this.val, next, 2);
        case MemoryOrder.Release: atomicStore(&this.val, next, 3);
        case MemoryOrder.AcqRel: atomicStore(&this.val, next, 4);
        default: atomicStore(&this.val, next, 0);
      }
    }
  }

  storeSeqCst(next: T): void {
    unsafe { atomicStore(&this.val, next, 0); }
  }

  swap(next: T, order: MemoryOrder): T {
    unsafe {
      switch (order) {
        case MemoryOrder.Relaxed: return atomicExchange(&this.val, next, 1);
        case MemoryOrder.Acquire: return atomicExchange(&this.val, next, 2);
        case MemoryOrder.Release: return atomicExchange(&this.val, next, 3);
        case MemoryOrder.AcqRel: return atomicExchange(&this.val, next, 4);
        default: return atomicExchange(&this.val, next, 0);
      }
    }
  }

  fetchAdd(delta: T, order: MemoryOrder): T {
    unsafe {
      switch (order) {
        case MemoryOrder.Relaxed: return atomicAdd(&this.val, delta, 1);
        case MemoryOrder.Acquire: return atomicAdd(&this.val, delta, 2);
        case MemoryOrder.Release: return atomicAdd(&this.val, delta, 3);
        case MemoryOrder.AcqRel: return atomicAdd(&this.val, delta, 4);
        default: return atomicAdd(&this.val, delta, 0);
      }
    }
  }

  fetchSub(delta: T, order: MemoryOrder): T {
    unsafe {
      switch (order) {
        case MemoryOrder.Relaxed: return atomicSub(&this.val, delta, 1);
        case MemoryOrder.Acquire: return atomicSub(&this.val, delta, 2);
        case MemoryOrder.Release: return atomicSub(&this.val, delta, 3);
        case MemoryOrder.AcqRel: return atomicSub(&this.val, delta, 4);
        default: return atomicSub(&this.val, delta, 0);
      }
    }
  }

  compareExchange(expected: T, desired: T, successOrder: MemoryOrder, failOrder: MemoryOrder): bool {
    unsafe {
      switch (successOrder) {
        case MemoryOrder.Relaxed: return atomicCas(&this.val, expected, desired, 1, 1) == expected;
        case MemoryOrder.Acquire: return atomicCas(&this.val, expected, desired, 2, 2) == expected;
        case MemoryOrder.Release: return atomicCas(&this.val, expected, desired, 3, 1) == expected;
        case MemoryOrder.AcqRel: return atomicCas(&this.val, expected, desired, 4, 2) == expected;
        default: return atomicCas(&this.val, expected, desired, 0, 0) == expected;
      }
    }
  }

  compareExchangeWeak(expected: T, desired: T, successOrder: MemoryOrder, failOrder: MemoryOrder): bool {
    unsafe {
      switch (successOrder) {
        case MemoryOrder.Relaxed: return atomicCasWeak(&this.val, expected, desired, 1, 1) == expected;
        case MemoryOrder.Acquire: return atomicCasWeak(&this.val, expected, desired, 2, 2) == expected;
        case MemoryOrder.Release: return atomicCasWeak(&this.val, expected, desired, 3, 1) == expected;
        case MemoryOrder.AcqRel: return atomicCasWeak(&this.val, expected, desired, 4, 2) == expected;
        default: return atomicCasWeak(&this.val, expected, desired, 0, 0) == expected;
      }
    }
  }
}
