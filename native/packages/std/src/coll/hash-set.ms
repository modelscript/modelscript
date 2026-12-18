// SPDX-License-Identifier: AGPL-3.0-or-later
// Generic hash set (`HashSet<K>`) on top of `HashMap<K, u8>`.
// Key type `K` must provide `hash(): u64` and `equals(other: K): bool`.
import { Iterable, Iterator } from "@modelscript/std/core/iter";
import { panic } from "@modelscript/std/core/panic";
import { HashMap } from "@modelscript/std/coll/hash-map";

export class HashSet<K> implements Iterable<K, HashSetIter<K>> {
  map: HashMap<K, u8>;

  constructor(initCap: isize) {
    this.map = new HashMap<K, u8>(initCap);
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

  hasNext(): bool {
    this.advance();
    return this.idx < this.map.slotCount();
  }

  next(): K {
    this.advance();
    if (this.idx >= this.map.slotCount() || !this.map.slotUsed(this.idx)) {
      panic("HashSetIter.next: iterator exhausted" as u8*);
    }
    let i = this.idx;
    let k: K = this.map.slotKey(i);
    this.idx = i + 1;
    this.advance();
    return k;
  }
}
