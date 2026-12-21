// SPDX-License-Identifier: AGPL-3.0-or-later
// Insertion-order-preserving generic hash map (`OrderedHashMap<K, V>`).
// Key type `K` must provide `hash(): u64` and `equals(other: K): bool`.
// Backed by `HashMap<K, isize>` + parallel dynamic arrays linked in insertion order
// with a recycled slot free-stack so `set`, `get`, `has`, and `remove` are O(1) amortized.
import { alloc } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { HashMap } from "@modelscript/std/coll/hash-map";
import { Vector } from "@modelscript/std/coll/vector";

// Stage0 / bootstrap fallback: compilers supporting Track 2C type traits fold
// `comptimeIsRefType<T>()` to a boolean literal in `passes/monomorph.ms` before checking.
function comptimeIsRefType<T>(): bool {
  return false;
}

function initialCap(minCap: isize): isize {
  let cap: isize = 8;
  while (cap < minCap) {
    let doubled = cap * 2;
    if (doubled <= cap) return cap;
    cap = doubled;
  }
  return cap;
}

export class OrderedHashMap<K, V> {
  private index: HashMap<K, isize>;
  private keysBuf: K*;
  private valsBuf: V*;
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
    let c = initialCap(initCap);
    let kSz: isize = (sizeof(usize) as isize) if comptimeIsRefType<K>() else (sizeof(K) as isize);
    let vSz: isize = (sizeof(usize) as isize) if comptimeIsRefType<V>() else (sizeof(V) as isize);
    let iSz: isize = sizeof(isize) as isize;
    this.index = new HashMap<K, isize>(c);
    unsafe {
      this.keysBuf = alloc((c * kSz) as usize) as K*;
      this.valsBuf = alloc((c * vSz) as usize) as V*;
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
    let kSz: isize = (sizeof(usize) as isize) if comptimeIsRefType<K>() else (sizeof(K) as isize);
    let vSz: isize = (sizeof(usize) as isize) if comptimeIsRefType<V>() else (sizeof(V) as isize);
    let iSz: isize = sizeof(isize) as isize;
    let newKeys: K* = 0 as K*;
    let newVals: V* = 0 as V*;
    let newPrev: isize* = 0 as isize*;
    let newNext: isize* = 0 as isize*;
    let newFree: isize* = 0 as isize*;
    unsafe {
      newKeys = alloc((newCap * kSz) as usize) as K*;
      newVals = alloc((newCap * vSz) as usize) as V*;
      newPrev = alloc((newCap * iSz) as usize) as isize*;
      newNext = alloc((newCap * iSz) as usize) as isize*;
      newFree = alloc((newCap * iSz) as usize) as isize*;
    }
    if (this.bump > 0) {
      copyBytes(newKeys as usize, this.keysBuf as usize, (this.bump * kSz) as usize);
      copyBytes(newVals as usize, this.valsBuf as usize, (this.bump * vSz) as usize);
      copyBytes(newPrev as usize, this.prev as usize, (this.bump * iSz) as usize);
      copyBytes(newNext as usize, this.next as usize, (this.bump * iSz) as usize);
    }
    if (this.freeTop > 0) {
      copyBytes(newFree as usize, this.freeStack as usize, (this.freeTop * iSz) as usize);
    }
    this.keysBuf = newKeys;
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

  // Inserts or updates `key -> value`. Updating an existing key preserves its insertion order.
  set(key: K, value: V): void {
    let existing = this.index.get(key);
    if (existing != null) {
      unsafe {
        this.valsBuf[existing] = value;
      }
      return;
    }
    let idx = this.allocSlot();
    unsafe {
      this.keysBuf[idx] = key;
      this.valsBuf[idx] = value;
      this.prev[idx] = this.tail;
      this.next[idx] = -1;
      if (this.tail >= 0) {
        this.next[this.tail] = idx;
      } else {
        this.head = idx;
      }
    }
    this.tail = idx;
    this.index.put(key, idx);
    this.count += 1;
  }

  get(key: K): V? {
    let idx = this.index.get(key);
    if (idx == null) return null;
    unsafe {
      return this.valsBuf[idx];
    }
  }

  has(key: K): bool {
    return this.index.contains(key);
  }

  remove(key: K): bool {
    let idx = this.index.get(key);
    if (idx == null) return false;
    unsafe {
      let p = this.prev[idx];
      let n = this.next[idx];
      if (p >= 0) {
        this.next[p] = n;
      } else {
        this.head = n;
      }
      if (n >= 0) {
        this.prev[n] = p;
      } else {
        this.tail = p;
      }
      this.prev[idx] = -1;
      this.next[idx] = -1;
    }
    this.index.remove(key);
    unsafe {
      this.freeStack[this.freeTop] = idx;
    }
    this.freeTop += 1;
    this.count -= 1;
    return true;
  }

  len(): isize {
    return this.count;
  }

  isEmpty(): bool {
    return this.count == 0;
  }

  keys(): Vector<K> {
    let initCap = this.count if this.count > 8 else 8;
    let out = new Vector<K>(initCap);
    let cur = this.head;
    unsafe {
      while (cur >= 0) {
        out.push(this.keysBuf[cur]);
        cur = this.next[cur];
      }
    }
    return out;
  }

  values(): Vector<V> {
    let initCap = this.count if this.count > 8 else 8;
    let out = new Vector<V>(initCap);
    let cur = this.head;
    unsafe {
      while (cur >= 0) {
        out.push(this.valsBuf[cur]);
        cur = this.next[cur];
      }
    }
    return out;
  }

  clear(): void {
    this.index.clear();
    this.freeTop = 0;
    this.bump = 0;
    this.head = -1;
    this.tail = -1;
    this.count = 0;
  }
}
