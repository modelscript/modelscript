// SPDX-License-Identifier: AGPL-3.0-or-later
// Generic open-addressing hash map (`HashMap<K, V>`).
// Key type `K` must provide `hash(): u64` and `equals(other: K): bool` (`StringView`, `i64`, `i32`, `u64`, `usize`, or any user struct/class).
import { alloc } from "@modelscript/std/mem/arena";
import { Heap } from "@modelscript/std/mem/heap";
import { rcRetain, rcRelease, rcStrongCount } from "@modelscript/std/mem/rc";
import { hashInteger } from "@modelscript/std/core/hash";
import { Iterator } from "@modelscript/std/core/iter";
import { Option, none, some } from "@modelscript/std/core/option";

export struct HashMapEntry<K, V> {
  key: K;
  value: V;
}

const SLOT_EMPTY: u8 = 0;
const SLOT_USED: u8 = 1;
const SLOT_DELETED: u8 = 2;

export const OWN_NONE: i32 = 0;
export const OWN_HEAP: i32 = 1;
export const OWN_RC: i32 = 2;

function hashTableInitialCap(minCap: isize): isize {
  let cap: isize = 8;
  while (cap < minCap) cap *= 2;
  return cap;
}

function invokeMapValDtor(dtor: (usize) => void, ptr: usize): void {
  dtor(ptr);
}

export class HashMap<K, V> {
  states: u8*;
  keys: K*;
  values: V*;
  len: isize;
  used: isize;
  cap: isize;
  valOwner: i32;
  valDtor: ((usize) => void)?;

  constructor(initCap: isize) {
    let cap = hashTableInitialCap(initCap);
    this.states = alloc(cap) as u8*;
    this.keys = alloc(cap * sizeof(K)) as K*;
    this.values = alloc(cap * sizeof(V)) as V*;
    this.len = 0;
    this.used = 0;
    this.cap = cap;
    this.valOwner = OWN_NONE;
    this.valDtor = null;
  }

  // Enable automatic Heap deallocation of values on overwrite, remove, clear, and destructor.
  ownHeapValues(): void {
    this.valOwner = OWN_HEAP;
  }

  // Enable automatic intrusive reference counting (rcRetain on insert, rcRelease on eviction/drop).
  ownRcValues(): void {
    this.valOwner = OWN_RC;
  }

  // Register a custom element destructor invoked before eviction/deallocation.
  setValueDestructor(dtor: (usize) => void): void {
    this.valDtor = dtor;
  }

  private readSlotPtr(i: isize): usize {
    return (this.values as usize*)[i];
  }

  private releasePtr(p: usize): void {
    if (p == 0) return;
    let dtor = this.valDtor;
    if (this.valOwner == OWN_HEAP) {
      if (dtor != null) invokeMapValDtor(dtor, p);
      Heap.deallocate(p);
    } else if (this.valOwner == OWN_RC) {
      if (dtor != null && rcStrongCount(p) == 1) invokeMapValDtor(dtor, p);
      rcRelease(p);
    } else if (dtor != null) {
      invokeMapValDtor(dtor, p);
    }
  }

  private releaseSlot(i: isize): void {
    this.releasePtr(this.readSlotPtr(i));
  }

  destructor(): void {
    if (this.valOwner != OWN_NONE || this.valDtor != null) {
      this.clear();
    }
  }

  find(key: K): isize {
    let mask = this.cap - 1;
    let i = (key.hash() & (mask as u64)) as isize;
    for (let probes: isize = 0; probes < this.cap; probes += 1) {
      let s = this.states[i];
      if (s == SLOT_EMPTY) return -1;
      if (s == SLOT_USED && this.keys[i].equals(key)) return i;
      i = (i + 1) & mask;
    }
    return -1;
  }

  rehash(newCap: isize): void {
    let oldStates = this.states;
    let oldKeys = this.keys;
    let oldValues = this.values;
    let oldCap = this.cap;
    let savedOwner = this.valOwner;
    let savedDtor = this.valDtor;
    this.states = alloc(newCap) as u8*;
    this.keys = alloc(newCap * sizeof(K)) as K*;
    this.values = alloc(newCap * sizeof(V)) as V*;
    this.cap = newCap;
    this.len = 0;
    this.used = 0;
    this.valOwner = OWN_NONE;
    this.valDtor = null;
    for (let i: isize = 0; i < oldCap; i += 1) {
      if (oldStates[i] == SLOT_USED) this.put(oldKeys[i], oldValues[i]);
    }
    this.valOwner = savedOwner;
    this.valDtor = savedDtor;
  }

  put(key: K, value: V): void {
    if ((this.used + 1) * 4 > this.cap * 3) {
      this.rehash(this.cap * 2 if this.len * 2 >= this.cap else this.cap);
    }
    let existing = this.find(key);
    if (existing >= 0) {
      if (this.valOwner != OWN_NONE || this.valDtor != null) {
        let oldPtr = this.readSlotPtr(existing);
        this.values[existing] = value;
        let newPtr = this.readSlotPtr(existing);
        if (oldPtr != newPtr) {
          if (this.valOwner == OWN_RC) {
            if (newPtr != 0) rcRetain(newPtr);
          }
          this.releasePtr(oldPtr);
        }
      } else {
        this.values[existing] = value;
      }
      return;
    }
    let mask = this.cap - 1;
    let i = (key.hash() & (mask as u64)) as isize;
    while (this.states[i] == SLOT_USED) i = (i + 1) & mask;
    if (this.states[i] == SLOT_EMPTY) this.used += 1;
    this.states[i] = SLOT_USED;
    this.keys[i] = key;
    this.values[i] = value;
    if (this.valOwner == OWN_RC) {
      let newPtr = this.readSlotPtr(i);
      if (newPtr != 0) rcRetain(newPtr);
    }
    this.len += 1;
  }

  contains(key: K): bool {
    return this.find(key) >= 0;
  }

  get(key: K): Option<V> {
    let i = this.find(key);
    if (i < 0) return none();
    return some(this.values[i]);
  }

  getOr(key: K, fallback: V): V {
    let i = this.find(key);
    if (i < 0) return fallback;
    return this.values[i];
  }

  remove(key: K): bool {
    let i = this.find(key);
    if (i < 0) return false;
    if (this.valOwner != OWN_NONE || this.valDtor != null) {
      this.releaseSlot(i);
    }
    this.states[i] = SLOT_DELETED;
    this.len -= 1;
    return true;
  }

  clear(): void {
    if (this.valOwner != OWN_NONE || this.valDtor != null) {
      for (let i: isize = 0; i < this.cap; i += 1) {
        if (this.states[i] == SLOT_USED) this.releaseSlot(i);
      }
    }
    for (let i: isize = 0; i < this.cap; i += 1) this.states[i] = SLOT_EMPTY;
    this.len = 0;
    this.used = 0;
  }

  slotCount(): isize {
    return this.cap;
  }

  slotUsed(i: isize): bool {
    return this.states[i] == SLOT_USED;
  }

  slotKey(i: isize): K {
    return this.keys[i];
  }

  slotValue(i: isize): V {
    return this.values[i];
  }

  // Invokes `f` on each occupied key/value pair.
  forEach(f: (K, V) => void): void rethrows {
    let n = this.slotCount();
    for (let i: isize = 0; i < n; i += 1) {
      if (this.slotUsed(i)) f(this.slotKey(i), this.slotValue(i));
    }
  }

  // Returns a new map containing entries for which `pred` returns `true`.
  filter(pred: (K, V) => bool): HashMap<K, V> rethrows {
    let out: HashMap<K, V> = new HashMap<K, V>(this.cap);
    let n = this.slotCount();
    for (let i: isize = 0; i < n; i += 1) {
      if (this.slotUsed(i)) {
        let k: K = this.slotKey(i);
        let v: V = this.slotValue(i);
        if (pred(k, v)) out.put(k, v);
      }
    }
    return out;
  }

  // Returns `true` if `pred` returns `true` for at least one occupied entry.
  any(pred: (K, V) => bool): bool rethrows {
    let n = this.slotCount();
    for (let i: isize = 0; i < n; i += 1) {
      if (this.slotUsed(i)) {
        if (pred(this.slotKey(i), this.slotValue(i))) return true;
      }
    }
    return false;
  }

  // Returns `true` if `pred` returns `true` for every occupied entry.
  all(pred: (K, V) => bool): bool rethrows {
    let n = this.slotCount();
    for (let i: isize = 0; i < n; i += 1) {
      if (this.slotUsed(i)) {
        if (!pred(this.slotKey(i), this.slotValue(i))) return false;
      }
    }
    return true;
  }

  iter(): HashMapIter<K, V> {
    return new HashMapIter<K, V>(this);
  }

  keysIter(): HashMapKeyIter<K, V> {
    return new HashMapKeyIter<K, V>(this);
  }

  valuesIter(): HashMapValueIter<K, V> {
    return new HashMapValueIter<K, V>(this);
  }
}

export class HashMapIter<K, V> implements Iterator<HashMapEntry<K, V>> {
  map: HashMap<K, V>;
  idx: isize;

  constructor(map: HashMap<K, V>) {
    this.map = map;
    this.idx = 0;
    this.advance();
  }

  private advance(): void {
    while (this.idx < this.map.cap && this.map.states[this.idx] != SLOT_USED) {
      this.idx += 1;
    }
  }

  hasNext(): bool {
    return this.idx < this.map.cap;
  }

  next(): HashMapEntry<K, V> {
    let i = this.idx;
    let entry = HashMapEntry<K, V> { key: this.map.keys[i], value: this.map.values[i] };
    this.idx = i + 1;
    this.advance();
    return entry;
  }
}

export class HashMapKeyIter<K, V> implements Iterator<K> {
  map: HashMap<K, V>;
  idx: isize;

  constructor(map: HashMap<K, V>) {
    this.map = map;
    this.idx = 0;
    this.advance();
  }

  private advance(): void {
    while (this.idx < this.map.cap && this.map.states[this.idx] != SLOT_USED) {
      this.idx += 1;
    }
  }

  hasNext(): bool {
    return this.idx < this.map.cap;
  }

  next(): K {
    let i = this.idx;
    let k: K = this.map.keys[i];
    this.idx = i + 1;
    this.advance();
    return k;
  }
}

export class HashMapValueIter<K, V> implements Iterator<V> {
  map: HashMap<K, V>;
  idx: isize;

  constructor(map: HashMap<K, V>) {
    this.map = map;
    this.idx = 0;
    this.advance();
  }

  private advance(): void {
    while (this.idx < this.map.cap && this.map.states[this.idx] != SLOT_USED) {
      this.idx += 1;
    }
  }

  hasNext(): bool {
    return this.idx < this.map.cap;
  }

  next(): V {
    let i = this.idx;
    let v: V = this.map.values[i];
    this.idx = i + 1;
    this.advance();
    return v;
  }
}
