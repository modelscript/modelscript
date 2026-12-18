// SPDX-License-Identifier: AGPL-3.0-or-later
// Arena-backed double-ended queue (`Deque<T>`) on a growable ring buffer.
import { alloc } from "@modelscript/std/mem/arena";
import { Iterable, Iterator } from "@modelscript/std/core/iter";
import { panic } from "@modelscript/std/core/panic";

export class Deque<T> implements Iterable<T, DequeIter<T>> {
  data: T*;
  head: isize;
  len: isize;
  cap: isize;

  constructor(initCap: isize) {
    let cap = initCap;
    if (cap < 8) cap = 8;
    this.data = alloc(cap * sizeof(T)) as T*;
    this.head = 0;
    this.len = 0;
    this.cap = cap;
  }

  isEmpty(): bool {
    return this.len == 0;
  }

  grow(): void {
    if (this.len < this.cap) return;
    let newCap = this.cap * 2;
    let next = alloc(newCap * sizeof(T)) as T*;
    for (let i: isize = 0; i < this.len; i += 1) {
      next[i] = this.data[(this.head + i) % this.cap];
    }
    this.data = next;
    this.head = 0;
    this.cap = newCap;
  }

  pushBack(val: T): void {
    this.grow();
    this.data[(this.head + this.len) % this.cap] = val;
    this.len += 1;
  }

  pushFront(val: T): void {
    this.grow();
    this.head = (this.head + this.cap - 1) % this.cap;
    this.data[this.head] = val;
    this.len += 1;
  }

  popFront(): T? {
    if (this.len == 0) return null;
    let val = this.data[this.head];
    this.head = (this.head + 1) % this.cap;
    this.len -= 1;
    return val;
  }

  popBack(): T? {
    if (this.len == 0) return null;
    this.len -= 1;
    return this.data[(this.head + this.len) % this.cap];
  }

  // Element `idx` counted from the front.
  get(idx: isize): T {
    if (idx < 0 || idx >= this.len) panic("Deque.get: index out of bounds" as u8*);
    return this.data[(this.head + idx) % this.cap];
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

  hasNext(): bool {
    return this.idx < this.deque.len;
  }

  next(): T {
    if (this.idx >= this.deque.len) {
      panic("DequeIter.next: iterator exhausted" as u8*);
    }
    let val: T = this.deque.get(this.idx);
    this.idx += 1;
    return val;
  }
}
