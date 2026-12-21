// SPDX-License-Identifier: AGPL-3.0-or-later
// Arena-backed doubly-linked list (`LinkedList<T>`) with parallel slot arrays and
// recycled free-stack so `pushFront`, `pushBack`, `popFront`, and `popBack` are O(1) amortized.
import { alloc } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { Vector } from "./vector";

// Stage0 / bootstrap fallback: compilers supporting Track 2C type traits fold
// `comptimeIsRefType<T>()` to a boolean literal in `passes/monomorph.ms` before checking.
function comptimeIsRefType<T>(): bool {
  return false;
}

function listInitialCap(minCap: isize): isize {
  let cap: isize = 8;
  while (cap < minCap) {
    let doubled = cap * 2;
    if (doubled <= cap) return cap;
    cap = doubled;
  }
  return cap;
}

export class LinkedList<T> {
  private valsBuf: T*;
  private prev: isize*;
  private next: isize*;
  private freeStack: isize*;
  private freeTop: isize;
  private bump: isize;
  private head: isize;
  private tail: isize;
  private cap: isize;
  private count: isize;

  constructor(initCap: isize = 8) {
    let c = listInitialCap(initCap);
    let vSz: isize = (sizeof(usize) as isize) if comptimeIsRefType<T>() else (sizeof(T) as isize);
    let iSz: isize = sizeof(isize) as isize;
    unsafe {
      this.valsBuf = alloc((c * vSz) as usize) as T*;
      this.prev = alloc((c * iSz) as usize) as isize*;
      this.next = alloc((c * iSz) as usize) as isize*;
      this.freeStack = alloc((c * iSz) as usize) as isize*;
    }
    this.freeTop = 0;
    this.bump = 0;
    this.head = -1;
    this.tail = -1;
    this.cap = c;
    this.count = 0;
  }

  private grow(): void {
    let newCap = this.cap * 2;
    if (newCap <= this.cap) return;
    let vSz: isize = (sizeof(usize) as isize) if comptimeIsRefType<T>() else (sizeof(T) as isize);
    let iSz: isize = sizeof(isize) as isize;
    let newVals: T* = 0 as T*;
    let newPrev: isize* = 0 as isize*;
    let newNext: isize* = 0 as isize*;
    let newFree: isize* = 0 as isize*;
    unsafe {
      newVals = alloc((newCap * vSz) as usize) as T*;
      newPrev = alloc((newCap * iSz) as usize) as isize*;
      newNext = alloc((newCap * iSz) as usize) as isize*;
      newFree = alloc((newCap * iSz) as usize) as isize*;
    }
    if (this.bump > 0) {
      copyBytes(newVals as usize, this.valsBuf as usize, (this.bump * vSz) as usize);
      copyBytes(newPrev as usize, this.prev as usize, (this.bump * iSz) as usize);
      copyBytes(newNext as usize, this.next as usize, (this.bump * iSz) as usize);
    }
    if (this.freeTop > 0) {
      copyBytes(newFree as usize, this.freeStack as usize, (this.freeTop * iSz) as usize);
    }
    this.valsBuf = newVals;
    this.prev = newPrev;
    this.next = newNext;
    this.freeStack = newFree;
    this.cap = newCap;
  }

  private allocSlot(): isize {
    if (this.freeTop > 0) {
      this.freeTop -= 1;
      unsafe {
        return this.freeStack[this.freeTop];
      }
    }
    if (this.bump >= this.cap) {
      this.grow();
    }
    let idx = this.bump;
    this.bump += 1;
    return idx;
  }

  pushFront(val: T): void {
    let idx = this.allocSlot();
    unsafe {
      this.valsBuf[idx] = val;
      this.prev[idx] = -1;
      this.next[idx] = this.head;
      if (this.head >= 0) {
        this.prev[this.head] = idx;
      } else {
        this.tail = idx;
      }
    }
    this.head = idx;
    this.count += 1;
  }

  pushBack(val: T): void {
    let idx = this.allocSlot();
    unsafe {
      this.valsBuf[idx] = val;
      this.prev[idx] = this.tail;
      this.next[idx] = -1;
      if (this.tail >= 0) {
        this.next[this.tail] = idx;
      } else {
        this.head = idx;
      }
    }
    this.tail = idx;
    this.count += 1;
  }

  popFront(): T? {
    if (this.head < 0) return null;
    let idx = this.head;
    unsafe {
      let val: T = this.valsBuf[idx];
      let n = this.next[idx];
      this.head = n;
      if (n >= 0) {
        this.prev[n] = -1;
      } else {
        this.tail = -1;
      }
      this.prev[idx] = -1;
      this.next[idx] = -1;
      this.freeStack[this.freeTop] = idx;
      this.freeTop += 1;
      this.count -= 1;
      return val;
    }
  }

  popBack(): T? {
    if (this.tail < 0) return null;
    let idx = this.tail;
    unsafe {
      let val: T = this.valsBuf[idx];
      let p = this.prev[idx];
      this.tail = p;
      if (p >= 0) {
        this.next[p] = -1;
      } else {
        this.head = -1;
      }
      this.prev[idx] = -1;
      this.next[idx] = -1;
      this.freeStack[this.freeTop] = idx;
      this.freeTop += 1;
      this.count -= 1;
      return val;
    }
  }

  front(): T? {
    if (this.head < 0) return null;
    unsafe {
      return this.valsBuf[this.head];
    }
  }

  back(): T? {
    if (this.tail < 0) return null;
    unsafe {
      return this.valsBuf[this.tail];
    }
  }

  len(): isize {
    return this.count;
  }

  isEmpty(): bool {
    return this.count == 0;
  }

  clear(): void {
    this.freeTop = 0;
    this.bump = 0;
    this.head = -1;
    this.tail = -1;
    this.count = 0;
  }

  toVector(): Vector<T> {
    let initCap = this.count if this.count > 8 else 8;
    let out = new Vector<T>(initCap);
    let cur = this.head;
    unsafe {
      while (cur >= 0) {
        out.push(this.valsBuf[cur]);
        cur = this.next[cur];
      }
    }
    return out;
  }
}
