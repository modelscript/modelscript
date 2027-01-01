// SPDX-License-Identifier: AGPL-3.0-or-later
// Structure-of-Arrays (SoA) columnar containers (`Column<T>`, `SoA2`, `SoA3`, `SoA4`).
// Stores each field in its own contiguous typed buffer for cache-friendly iteration and SIMD.
import { Closeable } from "@modelscript/std/core/closeable";
import { alloc } from "@modelscript/std/mem/arena";
import { Heap } from "@modelscript/std/mem/heap";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { growCapacity } from "@modelscript/std/core/num";
import { panic } from "@modelscript/std/core/panic";

// Stage0 / bootstrap fallback: compilers supporting Track 2C type traits fold
// `comptimeIsRefType<T>()` to a boolean literal in `passes/monomorph.ms` before checking.
function comptimeIsRefType<T>(): bool {
  return false;
}

export class Column<T> implements Closeable {
  data: T*;
  len: isize;
  cap: isize;
  backingHeap: bool;

  constructor(initCap: isize) {
    let cap = initCap;
    if (cap < 8) cap = 8;
    let esz: isize = (sizeof(usize) as isize) if comptimeIsRefType<T>() else (sizeof(T) as isize);
    unsafe {
      this.data = alloc(cap * esz) as T*;
    }
    this.len = 0;
    this.cap = cap;
    this.backingHeap = false;
  }

  static withHeap(initCap: isize): Column<T> {
    let cap = initCap;
    if (cap < 8) cap = 8;
    let esz: isize = (sizeof(usize) as isize) if comptimeIsRefType<T>() else (sizeof(T) as isize);
    unsafe {
      let c = Heap.allocate(sizeof(Column<T>)) as Column<T>;
      c.data = Heap.allocate(cap * esz) as T*;
      c.len = 0;
      c.cap = cap;
      c.backingHeap = true;
      return c;
    }
  }

  close(): void {
    this.free();
  }

  free(): void {
    if (this.backingHeap && (this.data as usize) != 0) {
      Heap.deallocate(this.data as usize);
      this.data = 0 as T*;
    }
    this.len = 0;
    this.cap = 0;
  }

  isEmpty(): bool {
    return this.len == 0;
  }

  reserve(extra: isize): void {
    if (this.len + extra <= this.cap) return;
    let esz: isize = (sizeof(usize) as isize) if comptimeIsRefType<T>() else (sizeof(T) as isize);
    let newCap = growCapacity(this.cap as usize, (this.len + extra) as usize, 8) as isize;
    let next: T* = 0 as T*;
    unsafe {
      next = (Heap.allocate(newCap * esz) if this.backingHeap else alloc(newCap * esz)) as T*;
    }
    if (this.len > 0 && (this.data as usize) != 0) {
      copyBytes(next as usize, this.data as usize, this.len * esz);
    }
    if (this.backingHeap && (this.data as usize) != 0) {
      Heap.deallocate(this.data as usize);
    }
    this.data = next;
    this.cap = newCap;
  }

  push(val: T): void {
    this.reserve(1);
    unsafe {
      this.data[this.len] = val;
    }
    this.len += 1;
  }

  get(idx: isize): T {
    if (idx < 0 || idx >= this.len) panic("Column.get: index out of bounds" as u8*);
    unsafe {
      return this.data[idx];
    }
  }

  set(idx: isize, val: T): void {
    if (idx < 0 || idx >= this.len) panic("Column.set: index out of bounds" as u8*);
    unsafe {
      this.data[idx] = val;
    }
  }

  asSlice(): T[] {
    return this.data[0..this.len];
  }

  clear(): void {
    this.len = 0;
  }
}

export class SoA2<A, B> implements Closeable {
  col0: A*;
  col1: B*;
  len: isize;
  cap: isize;
  backingHeap: bool;

  constructor(initCap: isize) {
    let cap = initCap;
    if (cap < 8) cap = 8;
    let sz0: isize = (sizeof(usize) as isize) if comptimeIsRefType<A>() else (sizeof(A) as isize);
    let sz1: isize = (sizeof(usize) as isize) if comptimeIsRefType<B>() else (sizeof(B) as isize);
    unsafe {
      this.col0 = alloc(cap * sz0) as A*;
      this.col1 = alloc(cap * sz1) as B*;
    }
    this.len = 0;
    this.cap = cap;
    this.backingHeap = false;
  }

  static withHeap(initCap: isize): SoA2<A, B> {
    let cap = initCap;
    if (cap < 8) cap = 8;
    let sz0: isize = (sizeof(usize) as isize) if comptimeIsRefType<A>() else (sizeof(A) as isize);
    let sz1: isize = (sizeof(usize) as isize) if comptimeIsRefType<B>() else (sizeof(B) as isize);
    unsafe {
      let s = Heap.allocate(sizeof(SoA2<A, B>)) as SoA2<A, B>;
      s.col0 = Heap.allocate(cap * sz0) as A*;
      s.col1 = Heap.allocate(cap * sz1) as B*;
      s.len = 0;
      s.cap = cap;
      s.backingHeap = true;
      return s;
    }
  }

  close(): void {
    this.free();
  }

  free(): void {
    if (this.backingHeap) {
      if ((this.col0 as usize) != 0) {
        Heap.deallocate(this.col0 as usize);
        this.col0 = 0 as A*;
      }
      if ((this.col1 as usize) != 0) {
        Heap.deallocate(this.col1 as usize);
        this.col1 = 0 as B*;
      }
    }
    this.len = 0;
    this.cap = 0;
  }

  isEmpty(): bool {
    return this.len == 0;
  }

  reserve(extra: isize): void {
    if (this.len + extra <= this.cap) return;
    let newCap = growCapacity(this.cap as usize, (this.len + extra) as usize, 8) as isize;
    let sz0: isize = (sizeof(usize) as isize) if comptimeIsRefType<A>() else (sizeof(A) as isize);
    let sz1: isize = (sizeof(usize) as isize) if comptimeIsRefType<B>() else (sizeof(B) as isize);
    let next0: A* = 0 as A*;
    let next1: B* = 0 as B*;
    unsafe {
      next0 = (Heap.allocate(newCap * sz0) if this.backingHeap else alloc(newCap * sz0)) as A*;
      next1 = (Heap.allocate(newCap * sz1) if this.backingHeap else alloc(newCap * sz1)) as B*;
    }
    if (this.len > 0) {
      if ((this.col0 as usize) != 0) copyBytes(next0 as usize, this.col0 as usize, this.len * sz0);
      if ((this.col1 as usize) != 0) copyBytes(next1 as usize, this.col1 as usize, this.len * sz1);
    }
    if (this.backingHeap) {
      if ((this.col0 as usize) != 0) Heap.deallocate(this.col0 as usize);
      if ((this.col1 as usize) != 0) Heap.deallocate(this.col1 as usize);
    }
    this.col0 = next0;
    this.col1 = next1;
    this.cap = newCap;
  }

  push(a: A, b: B): void {
    this.reserve(1);
    let i = this.len;
    unsafe {
      this.col0[i] = a;
      this.col1[i] = b;
    }
    this.len = i + 1;
  }

  col0Slice(): A[] {
    return this.col0[0..this.len];
  }

  col1Slice(): B[] {
    return this.col1[0..this.len];
  }

  clear(): void {
    this.len = 0;
  }
}

export class SoA3<A, B, C> implements Closeable {
  col0: A*;
  col1: B*;
  col2: C*;
  len: isize;
  cap: isize;
  backingHeap: bool;

  constructor(initCap: isize) {
    let cap = initCap;
    if (cap < 8) cap = 8;
    let sz0: isize = (sizeof(usize) as isize) if comptimeIsRefType<A>() else (sizeof(A) as isize);
    let sz1: isize = (sizeof(usize) as isize) if comptimeIsRefType<B>() else (sizeof(B) as isize);
    let sz2: isize = (sizeof(usize) as isize) if comptimeIsRefType<C>() else (sizeof(C) as isize);
    unsafe {
      this.col0 = alloc(cap * sz0) as A*;
      this.col1 = alloc(cap * sz1) as B*;
      this.col2 = alloc(cap * sz2) as C*;
    }
    this.len = 0;
    this.cap = cap;
    this.backingHeap = false;
  }

  static withHeap(initCap: isize): SoA3<A, B, C> {
    let cap = initCap;
    if (cap < 8) cap = 8;
    let sz0: isize = (sizeof(usize) as isize) if comptimeIsRefType<A>() else (sizeof(A) as isize);
    let sz1: isize = (sizeof(usize) as isize) if comptimeIsRefType<B>() else (sizeof(B) as isize);
    let sz2: isize = (sizeof(usize) as isize) if comptimeIsRefType<C>() else (sizeof(C) as isize);
    unsafe {
      let s = Heap.allocate(sizeof(SoA3<A, B, C>)) as SoA3<A, B, C>;
      s.col0 = Heap.allocate(cap * sz0) as A*;
      s.col1 = Heap.allocate(cap * sz1) as B*;
      s.col2 = Heap.allocate(cap * sz2) as C*;
      s.len = 0;
      s.cap = cap;
      s.backingHeap = true;
      return s;
    }
  }

  close(): void {
    this.free();
  }

  free(): void {
    if (this.backingHeap) {
      if ((this.col0 as usize) != 0) {
        Heap.deallocate(this.col0 as usize);
        this.col0 = 0 as A*;
      }
      if ((this.col1 as usize) != 0) {
        Heap.deallocate(this.col1 as usize);
        this.col1 = 0 as B*;
      }
      if ((this.col2 as usize) != 0) {
        Heap.deallocate(this.col2 as usize);
        this.col2 = 0 as C*;
      }
    }
    this.len = 0;
    this.cap = 0;
  }

  isEmpty(): bool {
    return this.len == 0;
  }

  reserve(extra: isize): void {
    if (this.len + extra <= this.cap) return;
    let newCap = growCapacity(this.cap as usize, (this.len + extra) as usize, 8) as isize;
    let sz0: isize = (sizeof(usize) as isize) if comptimeIsRefType<A>() else (sizeof(A) as isize);
    let sz1: isize = (sizeof(usize) as isize) if comptimeIsRefType<B>() else (sizeof(B) as isize);
    let sz2: isize = (sizeof(usize) as isize) if comptimeIsRefType<C>() else (sizeof(C) as isize);
    let next0: A* = 0 as A*;
    let next1: B* = 0 as B*;
    let next2: C* = 0 as C*;
    unsafe {
      next0 = (Heap.allocate(newCap * sz0) if this.backingHeap else alloc(newCap * sz0)) as A*;
      next1 = (Heap.allocate(newCap * sz1) if this.backingHeap else alloc(newCap * sz1)) as B*;
      next2 = (Heap.allocate(newCap * sz2) if this.backingHeap else alloc(newCap * sz2)) as C*;
    }
    if (this.len > 0) {
      if ((this.col0 as usize) != 0) copyBytes(next0 as usize, this.col0 as usize, this.len * sz0);
      if ((this.col1 as usize) != 0) copyBytes(next1 as usize, this.col1 as usize, this.len * sz1);
      if ((this.col2 as usize) != 0) copyBytes(next2 as usize, this.col2 as usize, this.len * sz2);
    }
    if (this.backingHeap) {
      if ((this.col0 as usize) != 0) Heap.deallocate(this.col0 as usize);
      if ((this.col1 as usize) != 0) Heap.deallocate(this.col1 as usize);
      if ((this.col2 as usize) != 0) Heap.deallocate(this.col2 as usize);
    }
    this.col0 = next0;
    this.col1 = next1;
    this.col2 = next2;
    this.cap = newCap;
  }

  push(a: A, b: B, c: C): void {
    this.reserve(1);
    let i = this.len;
    unsafe {
      this.col0[i] = a;
      this.col1[i] = b;
      this.col2[i] = c;
    }
    this.len = i + 1;
  }

  col0Slice(): A[] {
    return this.col0[0..this.len];
  }

  col1Slice(): B[] {
    return this.col1[0..this.len];
  }

  col2Slice(): C[] {
    return this.col2[0..this.len];
  }

  clear(): void {
    this.len = 0;
  }
}

export class SoA4<A, B, C, D> implements Closeable {
  col0: A*;
  col1: B*;
  col2: C*;
  col3: D*;
  len: isize;
  cap: isize;
  backingHeap: bool;

  constructor(initCap: isize) {
    let cap = initCap;
    if (cap < 8) cap = 8;
    let sz0: isize = (sizeof(usize) as isize) if comptimeIsRefType<A>() else (sizeof(A) as isize);
    let sz1: isize = (sizeof(usize) as isize) if comptimeIsRefType<B>() else (sizeof(B) as isize);
    let sz2: isize = (sizeof(usize) as isize) if comptimeIsRefType<C>() else (sizeof(C) as isize);
    let sz3: isize = (sizeof(usize) as isize) if comptimeIsRefType<D>() else (sizeof(D) as isize);
    unsafe {
      this.col0 = alloc(cap * sz0) as A*;
      this.col1 = alloc(cap * sz1) as B*;
      this.col2 = alloc(cap * sz2) as C*;
      this.col3 = alloc(cap * sz3) as D*;
    }
    this.len = 0;
    this.cap = cap;
    this.backingHeap = false;
  }

  static withHeap(initCap: isize): SoA4<A, B, C, D> {
    let cap = initCap;
    if (cap < 8) cap = 8;
    let sz0: isize = (sizeof(usize) as isize) if comptimeIsRefType<A>() else (sizeof(A) as isize);
    let sz1: isize = (sizeof(usize) as isize) if comptimeIsRefType<B>() else (sizeof(B) as isize);
    let sz2: isize = (sizeof(usize) as isize) if comptimeIsRefType<C>() else (sizeof(C) as isize);
    let sz3: isize = (sizeof(usize) as isize) if comptimeIsRefType<D>() else (sizeof(D) as isize);
    unsafe {
      let s = Heap.allocate(sizeof(SoA4<A, B, C, D>)) as SoA4<A, B, C, D>;
      s.col0 = Heap.allocate(cap * sz0) as A*;
      s.col1 = Heap.allocate(cap * sz1) as B*;
      s.col2 = Heap.allocate(cap * sz2) as C*;
      s.col3 = Heap.allocate(cap * sz3) as D*;
      s.len = 0;
      s.cap = cap;
      s.backingHeap = true;
      return s;
    }
  }

  close(): void {
    this.free();
  }

  free(): void {
    if (this.backingHeap) {
      if ((this.col0 as usize) != 0) {
        Heap.deallocate(this.col0 as usize);
        this.col0 = 0 as A*;
      }
      if ((this.col1 as usize) != 0) {
        Heap.deallocate(this.col1 as usize);
        this.col1 = 0 as B*;
      }
      if ((this.col2 as usize) != 0) {
        Heap.deallocate(this.col2 as usize);
        this.col2 = 0 as C*;
      }
      if ((this.col3 as usize) != 0) {
        Heap.deallocate(this.col3 as usize);
        this.col3 = 0 as D*;
      }
    }
    this.len = 0;
    this.cap = 0;
  }

  isEmpty(): bool {
    return this.len == 0;
  }

  reserve(extra: isize): void {
    if (this.len + extra <= this.cap) return;
    let newCap = growCapacity(this.cap as usize, (this.len + extra) as usize, 8) as isize;
    let sz0: isize = (sizeof(usize) as isize) if comptimeIsRefType<A>() else (sizeof(A) as isize);
    let sz1: isize = (sizeof(usize) as isize) if comptimeIsRefType<B>() else (sizeof(B) as isize);
    let sz2: isize = (sizeof(usize) as isize) if comptimeIsRefType<C>() else (sizeof(C) as isize);
    let sz3: isize = (sizeof(usize) as isize) if comptimeIsRefType<D>() else (sizeof(D) as isize);
    let next0: A* = 0 as A*;
    let next1: B* = 0 as B*;
    let next2: C* = 0 as C*;
    let next3: D* = 0 as D*;
    unsafe {
      next0 = (Heap.allocate(newCap * sz0) if this.backingHeap else alloc(newCap * sz0)) as A*;
      next1 = (Heap.allocate(newCap * sz1) if this.backingHeap else alloc(newCap * sz1)) as B*;
      next2 = (Heap.allocate(newCap * sz2) if this.backingHeap else alloc(newCap * sz2)) as C*;
      next3 = (Heap.allocate(newCap * sz3) if this.backingHeap else alloc(newCap * sz3)) as D*;
    }
    if (this.len > 0) {
      if ((this.col0 as usize) != 0) copyBytes(next0 as usize, this.col0 as usize, this.len * sz0);
      if ((this.col1 as usize) != 0) copyBytes(next1 as usize, this.col1 as usize, this.len * sz1);
      if ((this.col2 as usize) != 0) copyBytes(next2 as usize, this.col2 as usize, this.len * sz2);
      if ((this.col3 as usize) != 0) copyBytes(next3 as usize, this.col3 as usize, this.len * sz3);
    }
    if (this.backingHeap) {
      if ((this.col0 as usize) != 0) Heap.deallocate(this.col0 as usize);
      if ((this.col1 as usize) != 0) Heap.deallocate(this.col1 as usize);
      if ((this.col2 as usize) != 0) Heap.deallocate(this.col2 as usize);
      if ((this.col3 as usize) != 0) Heap.deallocate(this.col3 as usize);
    }
    this.col0 = next0;
    this.col1 = next1;
    this.col2 = next2;
    this.col3 = next3;
    this.cap = newCap;
  }

  push(a: A, b: B, c: C, d: D): void {
    this.reserve(1);
    let i = this.len;
    unsafe {
      this.col0[i] = a;
      this.col1[i] = b;
      this.col2[i] = c;
      this.col3[i] = d;
    }
    this.len = i + 1;
  }

  col0Slice(): A[] {
    return this.col0[0..this.len];
  }

  col1Slice(): B[] {
    return this.col1[0..this.len];
  }

  col2Slice(): C[] {
    return this.col2[0..this.len];
  }

  col3Slice(): D[] {
    return this.col3[0..this.len];
  }

  clear(): void {
    this.len = 0;
  }
}
