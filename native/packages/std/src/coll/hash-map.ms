// SPDX-License-Identifier: AGPL-3.0-or-later
// Generic open-addressing hash map (`HashMap<K, V>`).
// Key type `K` must provide `hash(): u64` and `equals(other: K): bool` (`StringView`, `i64`, `i32`, `u64`, `usize`, or any user struct/class).
import { alloc } from "@modelscript/std/mem/arena";
import { Heap } from "@modelscript/std/mem/heap";
import { rcHasDtor, rcRetain, rcRelease, rcStrongCount } from "@modelscript/std/mem/rc";
import { hashInteger } from "@modelscript/std/core/hash";
import { Iterable, Iterator } from "@modelscript/std/core/iter";
import { panic } from "@modelscript/std/core/panic";

export struct HashMapEntry<K, V> {
  key: K;
  value: V;
}

enum SlotState {
  Empty = 0,
  Used = 1,
  Deleted = 2,
}

export enum ElemOwner {
  None = 0,
  Heap = 1,
  Rc = 2,
}

function hashTableInitialCap(minCap: isize): isize {
  let cap: isize = 8;
  while (cap < minCap) {
    let doubled = cap * 2;
    if (doubled <= cap) return cap;
    cap = doubled;
  }
  return cap;
}

function invokeMapValDtor(dtor: (usize) => void, ptr: usize): void {
  dtor(ptr);
}

export class HashMap<K, V> implements Iterable<HashMapEntry<K, V>, HashMapIter<K, V>> {
  states: u8*;
  keys: K*;
  values: V*;
  len: isize;
  used: isize;
  cap: isize;
  valOwner: ElemOwner;
  valDtor: ((usize) => void)?;

  constructor(initCap: isize) {
    let cap = hashTableInitialCap(initCap);
    this.states = alloc(cap) as u8*;
    this.keys = alloc(cap * sizeof(K)) as K*;
    this.values = alloc(cap * sizeof(V)) as V*;
    this.len = 0;
    this.used = 0;
    this.cap = cap;
    this.valOwner = ElemOwner.None;
    this.valDtor = null;
  }

  // Enable automatic Heap deallocation of values on overwrite, remove, clear, and destructor.
  ownHeapValues(): void {
    this.valOwner = ElemOwner.Heap;
  }

  // Enable automatic intrusive reference counting (rcRetain on insert, rcRelease on eviction/drop).
  ownRcValues(): void {
    this.valOwner = ElemOwner.Rc;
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
    if (this.valOwner == ElemOwner.Heap) {
      if (dtor != null) invokeMapValDtor(dtor, p);
      Heap.deallocate(p);
    } else if (this.valOwner == ElemOwner.Rc) {
      if (dtor != null && !rcHasDtor(p) && rcStrongCount(p) == 1) invokeMapValDtor(dtor, p);
      rcRelease(p);
    } else if (dtor != null) {
      invokeMapValDtor(dtor, p);
    }
  }

  private releaseSlot(i: isize): void {
    this.releasePtr(this.readSlotPtr(i));
  }

  destructor(): void {
    if (this.valOwner != ElemOwner.None || this.valDtor != null) {
      this.clear();
    }
  }

  find(key: K): isize {
    let mask = this.cap - 1;
    let i = (key.hash() & (mask as u64)) as isize;
    for (let probes: isize = 0; probes < this.cap; probes += 1) {
      let s = this.states[i];
      if (s == (SlotState.Empty as u8)) return -1;
      if (s == (SlotState.Used as u8) && this.keys[i].equals(key)) return i;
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
    this.valOwner = ElemOwner.None;
    this.valDtor = null;
    for (let i: isize = 0; i < oldCap; i += 1) {
      if (oldStates[i] == (SlotState.Used as u8)) this.put(oldKeys[i], oldValues[i]);
    }
    this.valOwner = savedOwner;
    this.valDtor = savedDtor;
  }

  put(key: K, value: V): void {
    if (this.used >= this.cap - (this.cap >> 2)) {
      let nextCap = this.cap;
      if (this.len >= (this.cap >> 1)) {
        let doubled = this.cap * 2;
        if (doubled > this.cap) nextCap = doubled;
      }
      this.rehash(nextCap);
    }
    let existing = this.find(key);
    if (existing >= 0) {
      if (this.valOwner != ElemOwner.None || this.valDtor != null) {
        let oldPtr = this.readSlotPtr(existing);
        this.values[existing] = value;
        let newPtr = this.readSlotPtr(existing);
        if (oldPtr != newPtr) {
          if (this.valOwner == ElemOwner.Rc) {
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
    while (this.states[i] == (SlotState.Used as u8)) i = (i + 1) & mask;
    if (this.states[i] == (SlotState.Empty as u8)) this.used += 1;
    this.states[i] = SlotState.Used as u8;
    this.keys[i] = key;
    this.values[i] = value;
    if (this.valOwner == ElemOwner.Rc) {
      let newPtr = this.readSlotPtr(i);
      if (newPtr != 0) rcRetain(newPtr);
    }
    this.len += 1;
  }

  contains(key: K): bool {
    return this.find(key) >= 0;
  }

  get(key: K): V? {
    let i = this.find(key);
    if (i < 0) return null;
    return this.values[i];
  }

  getOr(key: K, fallback: V): V {
    let i = this.find(key);
    if (i < 0) return fallback;
    return this.values[i];
  }

  remove(key: K): bool {
    let i = this.find(key);
    if (i < 0) return false;
    if (this.valOwner != ElemOwner.None || this.valDtor != null) {
      this.releaseSlot(i);
    }
    this.states[i] = SlotState.Deleted as u8;
    this.len -= 1;
    return true;
  }

  clear(): void {
    if (this.valOwner != ElemOwner.None || this.valDtor != null) {
      for (let i: isize = 0; i < this.cap; i += 1) {
        if (this.states[i] == (SlotState.Used as u8)) this.releaseSlot(i);
      }
    }
    for (let i: isize = 0; i < this.cap; i += 1) this.states[i] = SlotState.Empty as u8;
    this.len = 0;
    this.used = 0;
  }

  slotCount(): isize {
    return this.cap;
  }

  slotUsed(i: isize): bool {
    return this.states[i] == (SlotState.Used as u8);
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
    while (this.idx < this.map.cap && this.map.states[this.idx] != (SlotState.Used as u8)) {
      this.idx += 1;
    }
  }

  hasNext(): bool {
    this.advance();
    return this.idx < this.map.cap;
  }

  next(): HashMapEntry<K, V> {
    this.advance();
    if (this.idx >= this.map.cap || !this.map.slotUsed(this.idx)) {
      panic("HashMapIter.next: iterator exhausted" as u8*);
    }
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
    while (this.idx < this.map.cap && this.map.states[this.idx] != (SlotState.Used as u8)) {
      this.idx += 1;
    }
  }

  hasNext(): bool {
    this.advance();
    return this.idx < this.map.cap;
  }

  next(): K {
    this.advance();
    if (this.idx >= this.map.cap || !this.map.slotUsed(this.idx)) {
      panic("HashMapKeyIter.next: iterator exhausted" as u8*);
    }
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
    while (this.idx < this.map.cap && this.map.states[this.idx] != (SlotState.Used as u8)) {
      this.idx += 1;
    }
  }

  hasNext(): bool {
    this.advance();
    return this.idx < this.map.cap;
  }

  next(): V {
    this.advance();
    if (this.idx >= this.map.cap || !this.map.slotUsed(this.idx)) {
      panic("HashMapValueIter.next: iterator exhausted" as u8*);
    }
    let i = this.idx;
    let v: V = this.map.values[i];
    this.idx = i + 1;
    this.advance();
    return v;
  }
}
