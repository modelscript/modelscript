// SPDX-License-Identifier: AGPL-3.0-or-later
// Generic binary min-heap (`BinaryHeap<T>`) parameterized by comparator `cmp: (T, T) => i32`,
// where `cmp(a, b) < 0` means `a` has higher priority than `b` (surfaces first on `peek`/`pop`).
import { Closeable } from "@modelscript/std/core/closeable";
import { alloc } from "@modelscript/std/mem/arena";
import { Heap } from "@modelscript/std/mem/heap";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { growCapacity } from "@modelscript/std/core/num";

// Stage0 / bootstrap fallback: compilers supporting Track 2C type traits fold
// `comptimeIsRefType<T>()` to a boolean literal in `passes/monomorph.ms` before checking.
function comptimeIsRefType<T>(): bool {
  return false;
}

function invokeCmp<T>(cmp: (T, T) => i32, a: T, b: T): i32 {
  return cmp(a, b);
}

function initBinaryHeapHeap<T>(h: BinaryHeap<T>, cap: isize, cmp: (T, T) => i32): BinaryHeap<T> {
  let esz: isize = (sizeof(usize) as isize) if comptimeIsRefType<T>() else (sizeof(T) as isize);
  unsafe {
    h.data = Heap.allocate((cap * esz) as usize) as T*;
  }
  h.len = 0;
  h.cap = cap;
  h.cmp = cmp;
  h.backingHeap = true;
  return h;
}

export class BinaryHeap<T> implements Closeable {
  data: T*;
  len: isize;
  cap: isize;
  cmp: (T, T) => i32;
  backingHeap: bool;

  constructor(initCap: isize, cmp: (T, T) => i32) {
    if (initCap == -1) {
      this.data = 0 as T*;
      this.len = 0;
      this.cap = 0;
      this.cmp = cmp;
      this.backingHeap = true;
      return;
    }
    let cap = initCap;
    if (cap < 8) cap = 8;
    let esz: isize = (sizeof(usize) as isize) if comptimeIsRefType<T>() else (sizeof(T) as isize);
    unsafe {
      this.data = alloc((cap * esz) as usize) as T*;
    }
    this.len = 0;
    this.cap = cap;
    this.cmp = cmp;
    this.backingHeap = false;
  }

  // Construct a heap whose header and backing buffer live on the TLSF `Heap` (0 arena bytes).
  // `destructor()` reclaims the backing buffer and returns it to TLSF free lists.
  static withHeap(initCap: isize, cmp: (T, T) => i32): BinaryHeap<T> {
    let cap = initCap;
    if (cap < 8) cap = 8;
    unsafe {
      return initBinaryHeapHeap<T>(Heap.allocate(sizeof(BinaryHeap<T>)) as BinaryHeap<T>, cap, cmp);
    }
  }

  close(): void {
    this.free();
  }

  free(): void {
    if (this.backingHeap && (this.data as usize) != 0) {
      Heap.deallocate(this.data as usize);
      this.data = 0 as T*;
      this.len = 0;
      this.cap = 0;
    }
  }

  isEmpty(): bool {
    return this.len == 0;
  }

  size(): isize {
    ensure result >= 0;
    return this.len;
  }

  // Ensures the backing buffer can hold at least `minCap` elements.
  reserve(minCap: isize): void {
    if (minCap <= this.cap) return;
    let esz: isize = (sizeof(usize) as isize) if comptimeIsRefType<T>() else (sizeof(T) as isize);
    let newCap = growCapacity(this.cap as usize, minCap as usize, 8) as isize;
    if (this.backingHeap) {
      let oldData = this.data;
      let next: T* = 0 as T*;
      unsafe {
        next = Heap.allocate((newCap * esz) as usize) as T*;
      }
      if (this.len > 0 && (oldData as usize) != 0) {
        copyBytes(next as usize, oldData as usize, (this.len * esz) as usize);
      }
      if ((oldData as usize) != 0) {
        Heap.deallocate(oldData as usize);
      }
      this.data = next;
      this.cap = newCap;
      return;
    }
    let next: T* = 0 as T*;
    unsafe {
      next = alloc((newCap * esz) as usize) as T*;
    }
    if (this.len > 0 && (this.data as usize) != 0) {
      copyBytes(next as usize, this.data as usize, (this.len * esz) as usize);
    }
    this.data = next;
    this.cap = newCap;
  }

  clear(): void {
    this.len = 0;
  }

  private siftUp(idx: isize): void {
    let i = idx;
    let cmp = this.cmp;
    unsafe {
      let val = this.data[i];
      while (i > 0) {
        let parent = (i - 1) >> 1;
        let pVal = this.data[parent];
        if (invokeCmp<T>(cmp, val, pVal) >= 0) break;
        this.data[i] = pVal;
        i = parent;
      }
      this.data[i] = val;
    }
  }

  private siftDown(idx: isize): void {
    let n = this.len;
    let i = idx;
    let cmp = this.cmp;
    unsafe {
      let val = this.data[i];
      while (true) {
        let left = (i << 1) + 1;
        if (left >= n) break;
        let best = left;
        let bestVal = this.data[left];
        let right = left + 1;
        if (right < n) {
          let rightVal = this.data[right];
          if (invokeCmp<T>(cmp, rightVal, bestVal) < 0) {
            best = right;
            bestVal = rightVal;
          }
        }
        if (invokeCmp<T>(cmp, bestVal, val) >= 0) break;
        this.data[i] = bestVal;
        i = best;
      }
      this.data[i] = val;
    }
  }

  push(val: T): void {
    if (this.len >= this.cap) {
      this.reserve(this.len + 1);
    }
    unsafe {
      this.data[this.len] = val;
    }
    this.siftUp(this.len);
    this.len += 1;
  }

  peek(): T? {
    if (this.len == 0) return null;
    unsafe {
      return this.data[0];
    }
  }

  pop(): T? {
    if (this.len == 0) return null;
    unsafe {
      let top = this.data[0];
      this.len -= 1;
      if (this.len > 0) {
        this.data[0] = this.data[this.len];
        this.siftDown(0);
      }
      return top;
    }
  }

  // Logically pushes `val` and immediately pops the highest-priority element in one step.
  pushPop(val: T): T {
    if (this.len == 0) return val;
    unsafe {
      let top = this.data[0];
      if (invokeCmp<T>(this.cmp, val, top) <= 0) return val;
      this.data[0] = val;
      this.siftDown(0);
      return top;
    }
  }

  // Replaces heap contents with `items[0..count)` using O(n) Floyd bottom-up heapify.
  heapifyFrom(items: T*, count: isize): void {
    if (count <= 0) {
      this.len = 0;
      return;
    }
    if (count > this.cap) {
      this.reserve(count);
    }
    let esz: isize = (sizeof(usize) as isize) if comptimeIsRefType<T>() else (sizeof(T) as isize);
    if ((items as usize) != (this.data as usize)) {
      copyBytes(this.data as usize, items as usize, (count * esz) as usize);
    }
    this.len = count;
    if (count > 1) {
      let i = (count >> 1) - 1;
      while (i >= 0) {
        this.siftDown(i);
        i -= 1;
      }
    }
  }
}
