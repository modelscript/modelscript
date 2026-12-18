// SPDX-License-Identifier: AGPL-3.0-or-later
// Owned heap pointer (`Box<T>`) and reference-counted pointer (`Rc<T>`) backed by `HeapAllocator`.
import { HeapAllocator } from "@modelscript/std/mem/heap";

// Single-owner heap-allocated value `T` with RAII `destructor()` (and explicit `drop()`).
export class Box<T> {
  private heap: HeapAllocator;
  private ptr: T*;

  constructor(heap: HeapAllocator, value: T) {
    this.heap = heap;
    let raw = heap.allocate(sizeof(T) as usize) as T*;
    raw[0] = value;
    this.ptr = raw;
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

// Reference-counted heap value `T` (single-threaded) with RAII `destructor()`.
// `clone()` increments the count; `release()` / scope exit decrements and frees when count reaches 0.
export class Rc<T> {
  private heap: HeapAllocator;
  private countPtr: i32*;
  private valPtr: T*;

  constructor(heap: HeapAllocator, value: T) {
    this.heap = heap;
    let c = heap.allocate(4) as i32*;
    c[0] = 1;
    let v = heap.allocate(sizeof(T) as usize) as T*;
    v[0] = value;
    this.countPtr = c;
    this.valPtr = v;
  }

  destructor() {
    this.release();
  }

  strongCount(): i32 {
    if ((this.countPtr as usize) == 0) return 0;
    return this.countPtr[0];
  }

  get(): T {
    return this.valPtr[0];
  }

  set(value: T): void {
    this.valPtr[0] = value;
  }

  clone(): Rc<T> {
    if ((this.countPtr as usize) != 0) this.countPtr[0] = this.countPtr[0] + 1;
    return Rc<T> { heap: this.heap, countPtr: this.countPtr, valPtr: this.valPtr };
  }

  release(): void {
    if ((this.countPtr as usize) == 0) return;
    let next = this.countPtr[0] - 1;
    this.countPtr[0] = next;
    if (next <= 0) {
      this.heap.free(this.valPtr as usize);
      this.heap.free(this.countPtr as usize);
    }
    this.countPtr = 0 as i32*;
    this.valPtr = 0 as T*;
  }
}
