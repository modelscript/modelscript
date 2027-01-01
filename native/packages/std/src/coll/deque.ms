// SPDX-License-Identifier: AGPL-3.0-or-later
// Arena-backed double-ended queue (`Deque<T>`) on a growable ring buffer.
import { alloc } from "@modelscript/std/mem/arena";
import { Heap } from "@modelscript/std/mem/heap";
import { Closeable } from "@modelscript/std/core/closeable";
import { Iterable, Iterator } from "@modelscript/std/core/iter";
import { panic } from "@modelscript/std/core/panic";

// Statically verified ring-buffer slot index `(head + offset) mod cap` without overflow or division.
export function dequeRingIndex(head: isize, offset: isize, cap: isize): isize {
  require cap > 0 && head >= 0 && head < cap && offset >= 0 && offset < cap;
  ensure result >= 0 && result < cap;
  let rem = cap - head;
  if (offset >= rem) return offset - rem;
  return head + offset;
}

// Stage0 / bootstrap fallback: compilers supporting Track 2C type traits fold
// `comptimeIsRefType<T>()` to a boolean literal in `passes/monomorph.ms` before checking.
function comptimeIsRefType<T>(): bool {
  return false;
}

function initDequeHeap<T>(d: Deque<T>, cap: isize): Deque<T> {
  let esz: isize = (sizeof(usize) as isize) if comptimeIsRefType<T>() else (sizeof(T) as isize);
  unsafe {
    d.data = Heap.allocate(cap * esz) as T*;
  }
  d.head = 0;
  d.len = 0;
  d.cap = cap;
  d.backingHeap = true;
  return d;
}

export class Deque<T> implements Iterable<T, DequeIter<T>>, Closeable {
  data: T*;
  head: isize;
  len: isize;
  cap: isize;
  backingHeap: bool;

  constructor(initCap: isize = 8) {
    if (initCap == -1) {
      this.data = 0 as T*;
      this.head = 0;
      this.len = 0;
      this.cap = 0;
      this.backingHeap = true;
      return;
    }
    let cap = initCap;
    if (cap < 8) cap = 8;
    let esz: isize = (sizeof(usize) as isize) if comptimeIsRefType<T>() else (sizeof(T) as isize);
    unsafe {
      this.data = alloc(cap * esz) as T*;
    }
    this.head = 0;
    this.len = 0;
    this.cap = cap;
    this.backingHeap = false;
  }

  // Construct a deque whose header and ring buffer live on the TLSF `Heap` (0 arena bytes).
  // `destructor()` reclaims the backing buffer and returns it to TLSF free lists.
  static withHeap(initCap: isize): Deque<T> {
    let cap = initCap;
    if (cap < 8) cap = 8;
    unsafe {
      return initDequeHeap<T>(Heap.allocate(sizeof(Deque<T>)) as Deque<T>, cap);
    }
  }

  close(): void {
    this.free();
  }

  free(): void {
    if (this.backingHeap && (this.data as usize) != 0) {
      Heap.deallocate(this.data as usize);
      this.data = 0 as T*;
      this.head = 0;
      this.len = 0;
      this.cap = 0;
    }
  }

  isEmpty(): bool {
    return this.len == 0;
  }

  size(): isize {
    ensure result >= 0;
    return this.len if this.len >= 0 else 0;
  }

  peekFront(): T? {
    if (this.len <= 0 || this.cap <= 0) return null;
    unsafe {
      return this.data[this.head];
    }
  }

  peekBack(): T? {
    if (this.len <= 0 || this.cap <= 0) return null;
    let slot = dequeRingIndex(this.head, this.len - 1, this.cap);
    unsafe {
      return this.data[slot];
    }
  }

  grow(): void {
    if (this.len < this.cap) return;
    let esz: isize = (sizeof(usize) as isize) if comptimeIsRefType<T>() else (sizeof(T) as isize);
    let newCap = this.cap * 2;
    let next: T* = 0 as T*;
    unsafe {
      if (this.backingHeap) {
        next = Heap.allocate(newCap * esz) as T*;
      } else {
        next = alloc(newCap * esz) as T*;
      }
      for (let i: isize = 0; i < this.len; i += 1) {
        next[i] = this.data[(this.head + i) % this.cap];
      }
    }
    if (this.backingHeap && (this.data as usize) != 0) {
      Heap.deallocate(this.data as usize);
    }
    this.data = next;
    this.head = 0;
    this.cap = newCap;
  }

  pushBack(val: T): void {
    this.grow();
    unsafe {
      this.data[(this.head + this.len) % this.cap] = val;
    }
    this.len += 1;
  }

  pushFront(val: T): void {
    this.grow();
    this.head = (this.head + this.cap - 1) % this.cap;
    unsafe {
      this.data[this.head] = val;
    }
    this.len += 1;
  }

  popFront(): T? {
    if (this.len == 0) return null;
    unsafe {
      let val = this.data[this.head];
      this.head = (this.head + 1) % this.cap;
      this.len -= 1;
      return val;
    }
  }

  popBack(): T? {
    if (this.len == 0) return null;
    this.len -= 1;
    unsafe {
      return this.data[(this.head + this.len) % this.cap];
    }
  }

  // Element `idx` counted from the front.
  get(idx: isize): T {
    require idx >= 0 && idx < this.len;
    if (idx < 0 || idx >= this.len) panic("Deque.get: index out of bounds" as u8*);
    unsafe {
      return this.data[(this.head + idx) % this.cap];
    }
  }

  // Unchecked element access for verified call sites where `0 <= idx < this.len`.
  getUnchecked(idx: isize): T {
    require idx >= 0 && idx < this.len;
    unsafe {
      return this.data[(this.head + idx) % this.cap];
    }
  }

  clear(): void {
    this.head = 0;
    this.len = 0;
  }

  // Invokes `f` on each element from front (`0`) to back (`len - 1`).
  forEach(f: (T) => void): void rethrows {
    for (let i: isize = 0; i < this.len; i += 1) {
      f(this.get(i));
    }
  }

  // Returns a new deque containing elements for which `pred` returns `true`.
  filter(pred: (T) => bool): Deque<T> rethrows {
    let out: Deque<T> = new Deque<T>(this.cap);
    for (let i: isize = 0; i < this.len; i += 1) {
      let item: T = this.get(i);
      if (pred(item)) out.pushBack(item);
    }
    return out;
  }

  // Returns `true` if `pred` returns `true` for at least one element.
  any(pred: (T) => bool): bool rethrows {
    for (let i: isize = 0; i < this.len; i += 1) {
      if (pred(this.get(i))) return true;
    }
    return false;
  }

  // Returns `true` if `pred` returns `true` for every element.
  all(pred: (T) => bool): bool rethrows {
    for (let i: isize = 0; i < this.len; i += 1) {
      if (!pred(this.get(i))) return false;
    }
    return true;
  }

  // Returns a new deque formed by applying `f` to each element from front to back.
  map<U>(f: (T) => U): Deque<U> rethrows {
    let out: Deque<U> = new Deque<U>(this.cap);
    for (let i: isize = 0; i < this.len; i += 1) {
      out.pushBack(f(this.get(i)));
    }
    return out;
  }

  // Reduces elements front-to-back starting from `init` using `f(acc, elem)`.
  fold<U>(init: U, f: (U, T) => U): U rethrows {
    let acc: U = init;
    for (let i: isize = 0; i < this.len; i += 1) {
      acc = f(acc, this.get(i));
    }
    return acc;
  }

  iter(): DequeIter<T> {
    return new DequeIter<T>(this);
  }
}

export class DequeIter<T> implements Iterator<T> {
  deque: Deque<T>;
  idx: isize;

  constructor(deque: Deque<T>) {
    this.deque = deque;
    this.idx = 0;
  }

  next(): T? {
    if (this.idx >= this.deque.len) {
      return null;
    }
    let val: T = this.deque.get(this.idx);
    this.idx += 1;
    return val;
  }
}
