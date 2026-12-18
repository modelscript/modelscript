// SPDX-License-Identifier: AGPL-3.0-or-later
// Owned heap pointer (`Box<T>`) backed by `HeapAllocator`.
// For reference-counted pointers, use `@modelscript/std/mem/rc` (`Weak<T>`, `rcAlloc`, `rcRetain`, `rcRelease`).
import { panic } from "@modelscript/std/core/panic";
import { HeapAllocator } from "@modelscript/std/mem/heap";

// Single-owner heap-allocated value `T` with RAII `destructor()` (and explicit `drop()`).
export class Box<T> {
  private heap: HeapAllocator;
  private ptr: T*;

  constructor(heap: HeapAllocator, value: T) {
    this.heap = heap;
    let raw = heap.allocate(sizeof(T) as usize);
    if (raw == 0) panic("Box: out of memory" as u8*);
    let ptr = raw as T*;
    ptr[0] = value;
    this.ptr = ptr;
  }

  destructor() {
    this.drop();
  }

  get(): T {
    return this.ptr[0];
  }

  set(value: T): void {
    this.ptr[0] = value;
  }

  drop(): void {
    if ((this.ptr as usize) != 0) {
      this.heap.free(this.ptr as usize);
      this.ptr = 0 as T*;
    }
  }
}
