// SPDX-License-Identifier: AGPL-3.0-or-later
// Hardware-backed `Atomic<T>` using WebAssembly `0xfe` atomic intrinsics (`atomicLoad`, `atomicStore`,
// `atomicExchange`, `atomicAdd`, `atomicSub`, `atomicAnd`, `atomicOr`, `atomicXor`, `atomicCas`, `fence`).
// Works on both single-threaded wasm32 and `--shared-memory` wasm32-threads.
import { alloc } from "@modelscript/std/mem/arena";

export function fence(): void {
  fence(0);
}

export class Atomic<T> {
  cell: T*;

  constructor(initial: T) {
    let p = alloc(8) as T*;
    atomicStore(p, initial, 0);
    this.cell = p;
  }

  load(): T {
    return atomicLoad(this.cell, 0);
  }

  store(next: T): void {
    atomicStore(this.cell, next, 0);
  }

  swap(next: T): T {
    return atomicExchange(this.cell, next, 0);
  }

  exchange(next: T): T {
    return atomicExchange(this.cell, next, 0);
  }

  fetchAdd(delta: T): T {
    return atomicAdd(this.cell, delta, 0);
  }

  fetchSub(delta: T): T {
    return atomicSub(this.cell, delta, 0);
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
}
