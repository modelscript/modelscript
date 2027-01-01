// SPDX-License-Identifier: AGPL-3.0-or-later
// Generic hash set (`HashSet<K>`) on top of `HashMap<K, u8>`.
// Key type `K` must provide `hash(): u64` and `equals(other: K): bool`.
import { Closeable } from "@modelscript/std/core/closeable";
import { Iterable, Iterator } from "@modelscript/std/core/iter";
import { Heap } from "@modelscript/std/mem/heap";
import { HashMap, newHeapHashMap } from "@modelscript/std/coll/hash-map";

function initHashSetHeap<K>(s: HashSet<K>, initCap: isize): HashSet<K> {
  s.map = newHeapHashMap<K, u8>(initCap);
  s.ownedMapHeader = true;
  s.destroyed = false;
  return s;
}

export class HashSet<K> implements Iterable<K, HashSetIter<K>>, Closeable {
  map: HashMap<K, u8>;
  ownedMapHeader: bool;
  destroyed: bool;

  constructor(initCap: isize = 8) {
    this.destroyed = false;
    if (initCap == -1) {
      this.ownedMapHeader = true;
      return;
    }
    this.map = new HashMap<K, u8>(initCap);
    this.ownedMapHeader = false;
  }

  // Construct a set whose header and underlying `HashMap` storage live on the TLSF `Heap` (0 arena bytes).
  // `destructor()` reclaims all backing storage and returns it to TLSF free lists.
  static withHeap(initCap: isize): HashSet<K> {
    unsafe {
      return initHashSetHeap<K>(Heap.allocate(sizeof(HashSet<K>)) as HashSet<K>, initCap);
    }
  }

  close(): void {
    this.free();
  }

  free(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if ((this.map as usize) != 0) {
      this.map.free();
      if (this.ownedMapHeader) {
        Heap.deallocate(this.map as usize);
        this.ownedMapHeader = false;
      }
    }
  }

  len(): isize {
    return this.map.len;
  }

  // Adds `key`; returns true when it was not already present.
  add(key: K): bool {
    if (this.map.contains(key)) return false;
    this.map.put(key, 1u8);
    return true;
  }

  contains(key: K): bool {
    return this.map.contains(key);
  }

  remove(key: K): bool {
    return this.map.remove(key);
  }

  clear(): void {
    this.map.clear();
  }

  // Returns a new set containing all elements present in either `this` or `other`.
  union(other: HashSet<K>): HashSet<K> {
    let capSum = this.map.cap + other.map.cap;
    let out = new HashSet<K>(capSum if capSum > 8 else 8);
    let n1 = this.map.slotCount();
    for (let i: isize = 0; i < n1; i += 1) {
      if (this.map.slotUsed(i)) out.add(this.map.slotKey(i));
    }
    let n2 = other.map.slotCount();
    for (let i: isize = 0; i < n2; i += 1) {
      if (other.map.slotUsed(i)) out.add(other.map.slotKey(i));
    }
    return out;
  }

  // Returns a new set containing elements present in both `this` and `other`.
  intersection(other: HashSet<K>): HashSet<K> {
    let minCap = this.map.cap if this.map.cap < other.map.cap else other.map.cap;
    let out = new HashSet<K>(minCap if minCap > 8 else 8);
    let n = this.map.slotCount();
    for (let i: isize = 0; i < n; i += 1) {
      if (this.map.slotUsed(i)) {
        let k: K = this.map.slotKey(i);
        if (other.contains(k)) out.add(k);
      }
    }
    return out;
  }

  // Returns a new set containing elements present in `this` but not in `other`.
  difference(other: HashSet<K>): HashSet<K> {
    let out = new HashSet<K>(this.map.cap if this.map.cap > 8 else 8);
    let n = this.map.slotCount();
    for (let i: isize = 0; i < n; i += 1) {
      if (this.map.slotUsed(i)) {
        let k: K = this.map.slotKey(i);
        if (!other.contains(k)) out.add(k);
      }
    }
    return out;
  }

  // Returns `true` if every element in `this` is also contained in `other`.
  isSubsetOf(other: HashSet<K>): bool {
    if (this.len() > other.len()) return false;
    let n = this.map.slotCount();
    for (let i: isize = 0; i < n; i += 1) {
      if (this.map.slotUsed(i)) {
        if (!other.contains(this.map.slotKey(i))) return false;
      }
    }
    return true;
  }

  // Invokes `f` on each element in the set.
  forEach(f: (K) => void): void rethrows {
    let n = this.map.slotCount();
    for (let i: isize = 0; i < n; i += 1) {
      if (this.map.slotUsed(i)) f(this.map.slotKey(i));
    }
  }

  // Returns a new set containing elements for which `pred` returns `true`.
  filter(pred: (K) => bool): HashSet<K> rethrows {
    let out: HashSet<K> = new HashSet<K>(this.map.cap);
    let n = this.map.slotCount();
    for (let i: isize = 0; i < n; i += 1) {
      if (this.map.slotUsed(i)) {
        let k: K = this.map.slotKey(i);
        if (pred(k)) out.add(k);
      }
    }
    return out;
  }

  // Returns `true` if `pred` returns `true` for at least one element.
  any(pred: (K) => bool): bool rethrows {
    let n = this.map.slotCount();
    for (let i: isize = 0; i < n; i += 1) {
      if (this.map.slotUsed(i)) {
        if (pred(this.map.slotKey(i))) return true;
      }
    }
    return false;
  }

  // Returns `true` if `pred` returns `true` for every element.
  all(pred: (K) => bool): bool rethrows {
    let n = this.map.slotCount();
    for (let i: isize = 0; i < n; i += 1) {
      if (this.map.slotUsed(i)) {
        if (!pred(this.map.slotKey(i))) return false;
      }
    }
    return true;
  }

  iter(): HashSetIter<K> {
    return new HashSetIter<K>(this.map);
  }
}

export class HashSetIter<K> implements Iterator<K> {
  map: HashMap<K, u8>;
  idx: isize;

  constructor(map: HashMap<K, u8>) {
    this.map = map;
    this.idx = 0;
    this.advance();
  }

  private advance(): void {
    let n = this.map.slotCount();
    while (this.idx < n && !this.map.slotUsed(this.idx)) {
      this.idx += 1;
    }
  }

  next(): K? {
    this.advance();
    if (this.idx >= this.map.slotCount() || !this.map.slotUsed(this.idx)) {
      return null;
    }
    let i = this.idx;
    let k: K = this.map.slotKey(i);
    this.idx = i + 1;
    this.advance();
    return k;
  }
}
