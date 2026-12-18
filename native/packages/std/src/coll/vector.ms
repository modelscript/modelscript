// SPDX-License-Identifier: AGPL-3.0-or-later
// Arena-backed growable generic vector (`Vector<T>`). `len` / `cap` / indices are `isize`.
// Indexed access is bounds-checked and panics; use `getUnchecked` / `setUnchecked` on hot paths.
import { alloc } from "@modelscript/std/mem/arena";
import { Heap } from "@modelscript/std/mem/heap";
import { rcHasDtor, rcRetain, rcRelease, rcStrongCount } from "@modelscript/std/mem/rc";
import { copyBytes, moveBytes } from "@modelscript/std/mem/bytes";
import { growCapacity } from "@modelscript/std/core/num";
import { Iterable, Iterator } from "@modelscript/std/core/iter";
import { panic } from "@modelscript/std/core/panic";
import { ElemOwner } from "@modelscript/std/coll/hash-map";
import { sortBy } from "@modelscript/std/coll/sort";

function invokeVecElemDtor(dtor: (usize) => void, ptr: usize): void {
  dtor(ptr);
}

export class Vector<T> implements Iterable<T, VectorIter<T>> {
  data: T*;
  len: isize;
  cap: isize;
  elemOwner: ElemOwner;
  elemDtor: ((usize) => void)?;

  constructor(initCap: isize) {
    let cap = initCap;
    if (cap < 8) cap = 8;
    this.data = alloc(cap * sizeof(T)) as T*;
    this.len = 0;
    this.cap = cap;
    this.elemOwner = ElemOwner.None;
    this.elemDtor = null;
  }

  // Enable automatic Heap deallocation of elements on overwrite, truncate, clear, and destructor.
  ownHeapElems(): void {
    this.elemOwner = ElemOwner.Heap;
  }

  // Enable automatic intrusive reference counting (rcRetain on insert, rcRelease on eviction/drop).
  ownRcElems(): void {
    this.elemOwner = ElemOwner.Rc;
  }

  // Register a custom element destructor invoked before eviction/deallocation.
  setElemDestructor(dtor: (usize) => void): void {
    this.elemDtor = dtor;
  }

  private readElemPtr(i: isize): usize {
    return (this.data as usize*)[i];
  }

  private releasePtr(p: usize): void {
    if (p == 0) return;
    let dtor = this.elemDtor;
    if (this.elemOwner == ElemOwner.Heap) {
      if (dtor != null) invokeVecElemDtor(dtor, p);
      Heap.deallocate(p);
    } else if (this.elemOwner == ElemOwner.Rc) {
      if (dtor != null && !rcHasDtor(p) && rcStrongCount(p) == 1) invokeVecElemDtor(dtor, p);
      rcRelease(p);
    } else if (dtor != null) {
      invokeVecElemDtor(dtor, p);
    }
  }

  private releaseElem(i: isize): void {
    this.releasePtr(this.readElemPtr(i));
  }

  destructor(): void {
    if (this.elemOwner != ElemOwner.None || this.elemDtor != null) {
      this.clear();
    }
  }

  // Ensures room for `extra` more elements without reallocating.
  reserve(extra: isize): void {
    if (this.len + extra <= this.cap) return;
    let esz = sizeof(T);
    let newCap = growCapacity(this.cap as usize, (this.len + extra) as usize, 8) as isize;
    let next = alloc(newCap * esz) as T*;
    copyBytes(next as usize, this.data as usize, this.len * esz);
    this.data = next;
    this.cap = newCap;
  }

  push(val: T): void {
    this.reserve(1);
    this.data[this.len] = val;
    if (this.elemOwner == ElemOwner.Rc) {
      let p = this.readElemPtr(this.len);
      if (p != 0) rcRetain(p);
    }
    this.len += 1;
  }

  isEmpty(): bool {
    return this.len == 0;
  }

  // Returns a fat slice view over the vector's initialized elements `[0, len)`.
  asSlice(): T[] {
    return this.data[0..this.len];
  }

  get(idx: isize): T {
    if (idx < 0 || idx >= this.len) panic("Vector.get: index out of bounds" as u8*);
    return this.data[idx];
  }

  set(idx: isize, val: T): void {
    if (idx < 0 || idx >= this.len) panic("Vector.set: index out of bounds" as u8*);
    this.setUnchecked(idx, val);
  }

  getUnchecked(idx: isize): T {
    return this.data[idx];
  }

  setUnchecked(idx: isize, val: T): void {
    if (this.elemOwner != ElemOwner.None || this.elemDtor != null) {
      let oldPtr = this.readElemPtr(idx);
      this.data[idx] = val;
      let newPtr = this.readElemPtr(idx);
      if (oldPtr != newPtr) {
        if (this.elemOwner == ElemOwner.Rc) {
          if (newPtr != 0) rcRetain(newPtr);
        }
        this.releasePtr(oldPtr);
      }
      return;
    }
    this.data[idx] = val;
  }

  // Element at `idx`, or `null` when out of range.
  at(idx: isize): T? {
    if (idx < 0 || idx >= this.len) return null;
    return this.data[idx];
  }

  last(): T? {
    return this.at(this.len - 1);
  }

  pop(): T? {
    if (this.len == 0) return null;
    this.len -= 1;
    return this.data[this.len];
  }

  // Inserts before `idx` (0..=len), shifting the tail right.
  insert(idx: isize, val: T): void {
    if (idx < 0 || idx > this.len) panic("Vector.insert: index out of bounds" as u8*);
    this.reserve(1);
    let esz = sizeof(T);
    moveBytes((this.data as usize) + ((idx + 1) * esz) as usize, (this.data as usize) + (idx * esz) as usize, (this.len - idx) * esz);
    this.data[idx] = val;
    if (this.elemOwner == ElemOwner.Rc) {
      let p = this.readElemPtr(idx);
      if (p != 0) rcRetain(p);
    }
    this.len += 1;
  }

  // Removes and returns the element at `idx`, preserving order.
  removeAt(idx: isize): T {
    if (idx < 0 || idx >= this.len) panic("Vector.removeAt: index out of bounds" as u8*);
    let esz = sizeof(T);
    let removed = this.data[idx];
    moveBytes((this.data as usize) + (idx * esz) as usize, (this.data as usize) + ((idx + 1) * esz) as usize, (this.len - idx - 1) * esz);
    this.len -= 1;
    return removed;
  }

  // Removes `idx` in O(1) by moving the last element into its place (order not preserved).
  swapRemove(idx: isize): T {
    if (idx < 0 || idx >= this.len) panic("Vector.swapRemove: index out of bounds" as u8*);
    let removed = this.data[idx];
    this.len -= 1;
    this.data[idx] = this.data[this.len];
    return removed;
  }

  // Index of the first element equal to `val`, or -1.
  indexOf(val: T): isize {
    for (let i: isize = 0; i < this.len; i += 1) {
      if (this.data[i] == val) return i;
    }
    return -1;
  }

  contains(val: T): bool {
    return this.indexOf(val) >= 0;
  }

  reverse(): void {
    let i: isize = 0;
    let j = this.len - 1;
    while (i < j) {
      let t = this.data[i];
      this.data[i] = this.data[j];
      this.data[j] = t;
      i += 1;
      j -= 1;
    }
  }

  truncate(newLen: isize): void {
    if (newLen >= 0 && newLen < this.len) {
      if (this.elemOwner != ElemOwner.None || this.elemDtor != null) {
        for (let i = newLen; i < this.len; i += 1) {
          this.releaseElem(i);
        }
      }
      this.len = newLen;
    }
  }

  clear(): void {
    if (this.elemOwner != ElemOwner.None || this.elemDtor != null) {
      for (let i: isize = 0; i < this.len; i += 1) {
        this.releaseElem(i);
      }
    }
    this.len = 0;
  }

  // Invokes `f` on each element from index `0` to `len - 1`.
  forEach(f: (T) => void): void rethrows {
    for (let i: isize = 0; i < this.len; i += 1) {
      f(this.data[i]);
    }
  }

  // Returns a new vector containing elements for which `pred` returns `true`.
  filter(pred: (T) => bool): Vector<T> rethrows {
    let out: Vector<T> = new Vector<T>(this.len);
    for (let i: isize = 0; i < this.len; i += 1) {
      let item: T = this.data[i];
      if (pred(item)) out.push(item);
    }
    return out;
  }

  // Returns `true` if `pred` returns `true` for at least one element.
  any(pred: (T) => bool): bool rethrows {
    for (let i: isize = 0; i < this.len; i += 1) {
      if (pred(this.data[i])) return true;
    }
    return false;
  }

  // Returns `true` if `pred` returns `true` for every element.
  all(pred: (T) => bool): bool rethrows {
    for (let i: isize = 0; i < this.len; i += 1) {
      if (!pred(this.data[i])) return false;
    }
    return true;
  }

  // Returns a new vector formed by applying `f` to each element.
  map<U>(f: (T) => U): Vector<U> rethrows {
    let out: Vector<U> = new Vector<U>(this.len);
    for (let i: isize = 0; i < this.len; i += 1) {
      out.push(f(this.data[i]));
    }
    return out;
  }

  // Reduces elements left-to-right starting from `init` using `f(acc, elem)`.
  fold<U>(init: U, f: (U, T) => U): U rethrows {
    let acc: U = init;
    for (let i: isize = 0; i < this.len; i += 1) {
      acc = f(acc, this.data[i]);
    }
    return acc;
  }

  // Sorts elements in-place using comparator `cmp(a, b)` (< 0 if a < b).
  sortBy(cmp: (T, T) => i32): void rethrows {
    sortBy<T>(this.data, this.len, cmp);
  }

  iter(): VectorIter<T> {
    return new VectorIter<T>(this);
  }
}

export class VectorIter<T> implements Iterator<T> {
  vec: Vector<T>;
  idx: isize;

  constructor(vec: Vector<T>) {
    this.vec = vec;
    this.idx = 0;
  }

  hasNext(): bool {
    return this.idx < this.vec.len;
  }

  next(): T {
    if (this.idx >= this.vec.len) {
      panic("VectorIter.next: iterator exhausted" as u8*);
    }
    let val: T = this.vec.data[this.idx];
    this.idx += 1;
    return val;
  }
}

// Returns a new vector formed by applying `f` to each element of `src`.
export function mapVector<T, U>(src: Vector<T>, f: (T) => U): Vector<U> rethrows {
  let out: Vector<U> = new Vector<U>(src.len);
  for (let i: isize = 0; i < src.len; i += 1) {
    out.push(f(src.data[i]));
  }
  return out;
}

// Reduces `src` left-to-right starting from `init` using `f(acc, elem)`.
export function foldVector<T, U>(src: Vector<T>, init: U, f: (U, T) => U): U rethrows {
  let acc: U = init;
  for (let i: isize = 0; i < src.len; i += 1) {
    acc = f(acc, src.data[i]);
  }
  return acc;
}

// Stable merge sort in ascending order using `<` (for ordered primitives).
// Free function rather than a method so `Vector<T>` can hold non-ordered types like structs and classes.
export function sortVector<T>(v: Vector<T>): void {
  if (v.len < 2) return;
  let scratch = alloc((v.len as usize) * (sizeof(T) as usize)) as T*;
  mergeSortRange<T>(v.data, scratch, 0, v.len);
}

// Index of `val` in a vector sorted ascending, or -1 (for ordered primitives).
export function binarySearchVector<T>(v: Vector<T>, val: T): isize {
  let lo: isize = 0;
  let hi = v.len - 1;
  while (lo <= hi) {
    let mid = lo + (hi - lo) / 2;
    let probe = v.data[mid];
    if (probe == val) return mid;
    if (probe < val) lo = mid + 1;
    else hi = mid - 1;
  }
  return -1;
}

// Sorts `data[lo, hi)` ascending; `scratch` must hold at least `hi` elements.
@alloc(NoRetain)
function mergeSortRange<T>(data: T*, scratch: T*, lo: isize, hi: isize): void {
  if (hi - lo < 2) return;
  let mid = lo + (hi - lo) / 2;
  mergeSortRange<T>(data, scratch, lo, mid);
  mergeSortRange<T>(data, scratch, mid, hi);
  let i = lo;
  let j = mid;
  let k = lo;
  while (i < mid && j < hi) {
    if (data[j] < data[i]) {
      scratch[k] = data[j];
      j += 1;
    } else {
      scratch[k] = data[i];
      i += 1;
    }
    k += 1;
  }
  while (i < mid) {
    scratch[k] = data[i];
    i += 1;
    k += 1;
  }
  while (j < hi) {
    scratch[k] = data[j];
    j += 1;
    k += 1;
  }
  for (let m = lo; m < hi; m += 1) data[m] = scratch[m];
}
