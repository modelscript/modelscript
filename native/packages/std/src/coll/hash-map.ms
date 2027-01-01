// SPDX-License-Identifier: AGPL-3.0-or-later
// Generic open-addressing hash map (`HashMap<K, V>`).
// Key type `K` must provide `hash(): u64` and `equals(other: K): bool` (`String`, `i64`, `i32`, `u64`, `usize`, or any user struct/class).
import { alloc } from "@modelscript/std/mem/arena";
import { Allocator } from "@modelscript/std/mem/allocator";
import { Heap } from "@modelscript/std/mem/heap";
import { rcHasDtor, rcRetain, rcRelease, rcStrongCount } from "@modelscript/std/mem/rc";
import { Closeable } from "@modelscript/std/core/closeable";
import { hashInteger } from "@modelscript/std/core/hash";
import { Iterable, Iterator } from "@modelscript/std/core/iter";
import { fillRandomBytes } from "@modelscript/std/sys/pal/random";

let gHashMapSeedInit: bool = false;
let gHashMapSeed: u64 = 0 as u64;

function ensureHashMapSeed(): u64 {
  if (gHashMapSeedInit) return gHashMapSeed;
  let seed: u64 = 0x9e3779b97f4a7c15 as u64;
  let buf = alloc(8);
  if (fillRandomBytes(buf, 8) == 0) {
    let raw: u64 = 0 as u64;
    unsafe {
      raw = (buf as u64*)[0];
    }
    if (raw != (0 as u64)) seed = raw;
  }
  gHashMapSeed = seed;
  gHashMapSeedInit = true;
  return seed;
}

function mixHashKey(rawHash: u64, seed: u64): u64 {
  let x = rawHash ^ seed;
  x = (x ^ (x >> (30 as u64))) * (0xbf58476d1ce4e5b9 as u64);
  x = (x ^ (x >> (27 as u64))) * (0x94d049bb133111eb as u64);
  return x ^ (x >> (31 as u64));
}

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

// Statically verified masked slot index in `[0, mask]`.
export function hashSlotIndex(hash: u64, mask: isize): isize {
  require mask >= 0;
  ensure result >= 0 && result <= mask;
  let masked = (hash & (mask as u64)) as isize;
  if (masked < 0 || masked > mask) return 0;
  return masked;
}

// Statically verified 75% load-factor check (`count / cap >= 3 / 4` without division).
export function hashLoadExceeds(count: isize, cap: isize): bool {
  require count >= 0 && cap >= 0;
  return count * 4 >= cap * 3;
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

// Stage0 / bootstrap fallback: compilers supporting Track 2C type traits fold
// `comptimeIsRefType<T>()` to a boolean literal in `passes/monomorph.ms` before checking.
function comptimeIsRefType<T>(): bool {
  return false;
}

function initHashMapHeap<K, V>(m: HashMap<K, V>, cap: isize): HashMap<K, V> {
  let kSz: isize = (sizeof(usize) as isize) if comptimeIsRefType<K>() else (sizeof(K) as isize);
  let vSz: isize = (sizeof(usize) as isize) if comptimeIsRefType<V>() else (sizeof(V) as isize);
  unsafe {
    m.states = Heap.allocate(cap) as u8*;
    m.keys = Heap.allocate(cap * kSz) as K*;
    m.values = Heap.allocate(cap * vSz) as V*;
  }
  m.len = 0;
  m.used = 0;
  m.cap = cap;
  m.seed = ensureHashMapSeed();
  m.valOwner = ElemOwner.None;
  m.valDtor = null;
  m.backingHeap = true;
  m.allocator = null;
  return m;
}

export function newHeapHashMap<K, V>(initCap: isize): HashMap<K, V> {
  let cap = hashTableInitialCap(initCap);
  unsafe {
    return initHashMapHeap<K, V>(Heap.allocate(sizeof(HashMap<K, V>)) as HashMap<K, V>, cap);
  }
}

export class HashMap<K, V> implements Iterable<HashMapEntry<K, V>, HashMapIter<K, V>>, Closeable {
  states: u8*;
  keys: K*;
  values: V*;
  len: isize;
  used: isize;
  cap: isize;
  seed: u64;
  valOwner: ElemOwner;
  valDtor: ((usize) => void)?;
  backingHeap: bool;
  allocator: Allocator?;

  constructor(initCap: isize = 8) {
    if (initCap == -1) {
      this.states = 0 as u8*;
      this.keys = 0 as K*;
      this.values = 0 as V*;
      this.len = 0;
      this.used = 0;
      this.cap = 0;
      this.seed = ensureHashMapSeed();
      this.valOwner = ElemOwner.None;
      this.valDtor = null;
      this.backingHeap = true;
      this.allocator = null;
      return;
    }
    let cap = hashTableInitialCap(initCap);
    let kSz: isize = (sizeof(usize) as isize) if comptimeIsRefType<K>() else (sizeof(K) as isize);
    let vSz: isize = (sizeof(usize) as isize) if comptimeIsRefType<V>() else (sizeof(V) as isize);
    unsafe {
      this.states = alloc(cap) as u8*;
      this.keys = alloc(cap * kSz) as K*;
      this.values = alloc(cap * vSz) as V*;
    }
    this.len = 0;
    this.used = 0;
    this.cap = cap;
    this.seed = ensureHashMapSeed();
    this.valOwner = ElemOwner.None;
    this.valDtor = null;
    this.backingHeap = false;
    this.allocator = null;
  }

  // Construct a map whose header and backing arrays live on the TLSF `Heap` (0 arena bytes).
  // `destructor()` reclaims all backing arrays and returns them to TLSF free lists.
  static withHeap(initCap: isize): HashMap<K, V> {
    let cap = hashTableInitialCap(initCap);
    unsafe {
      return initHashMapHeap<K, V>(Heap.allocate(sizeof(HashMap<K, V>)) as HashMap<K, V>, cap);
    }
  }

  // Construct a map whose backing arrays are allocated and freed via `allocator`.
  static withAllocator(allocator: Allocator, initCap: isize = 8): HashMap<K, V> {
    let cap = hashTableInitialCap(initCap);
    let m = new HashMap<K, V>(-1);
    let kSz: isize = (sizeof(usize) as isize) if comptimeIsRefType<K>() else (sizeof(K) as isize);
    let vSz: isize = (sizeof(usize) as isize) if comptimeIsRefType<V>() else (sizeof(V) as isize);
    m.allocator = allocator;
    m.backingHeap = false;
    unsafe {
      m.states = allocator.allocate(cap as usize) as u8*;
      m.keys = allocator.allocate((cap * kSz) as usize) as K*;
      m.values = allocator.allocate((cap * vSz) as usize) as V*;
    }
    m.len = 0;
    m.used = 0;
    m.cap = cap;
    m.seed = ensureHashMapSeed();
    m.valOwner = ElemOwner.None;
    m.valDtor = null;
    return m;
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
    unsafe {
      return (this.values as usize*)[i];
    }
  }

  private releasePtr(p: usize): void {
    if (p == 0) return;
    if (comptimeIsRefType<V>()) {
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
      return;
    }
    let dtor = this.valDtor;
    if (dtor != null) {
      if (this.valOwner == ElemOwner.Heap) {
        invokeMapValDtor(dtor, p);
        Heap.deallocate(p);
      } else if (this.valOwner == ElemOwner.Rc) {
        if (!rcHasDtor(p) && rcStrongCount(p) == 1) invokeMapValDtor(dtor, p);
        rcRelease(p);
      } else {
        invokeMapValDtor(dtor, p);
      }
    }
  }

  private releaseSlot(i: isize): void {
    this.releasePtr(this.readSlotPtr(i));
  }

  close(): void {
    this.free();
  }

  free(): void {
    if (comptimeIsRefType<V>()) {
      if (this.valOwner != ElemOwner.None || this.valDtor != null) {
        this.clear();
      }
    } else if (this.valDtor != null) {
      this.clear();
    }
    let customAlloc = this.allocator;
    if (customAlloc != null) {
      if ((this.states as usize) != 0) {
        customAlloc.free(this.states as usize);
        this.states = 0 as u8*;
      }
      if ((this.keys as usize) != 0) {
        customAlloc.free(this.keys as usize);
        this.keys = 0 as K*;
      }
      if ((this.values as usize) != 0) {
        customAlloc.free(this.values as usize);
        this.values = 0 as V*;
      }
      this.cap = 0;
      this.len = 0;
      this.used = 0;
      return;
    }
    if (this.backingHeap) {
      if ((this.states as usize) != 0) {
        Heap.deallocate(this.states as usize);
        this.states = 0 as u8*;
      }
      if ((this.keys as usize) != 0) {
        Heap.deallocate(this.keys as usize);
        this.keys = 0 as K*;
      }
      if ((this.values as usize) != 0) {
        Heap.deallocate(this.values as usize);
        this.values = 0 as V*;
      }
      this.cap = 0;
      this.len = 0;
      this.used = 0;
    }
  }

  find(key: K): isize {
    let mask = this.cap - 1;
    let i = (mixHashKey(key.hash(), this.seed) & (mask as u64)) as isize;
    unsafe {
      for (let probes: isize = 0; probes < this.cap; probes += 1) {
        let s = this.states[i];
        if (s == (SlotState.Empty as u8)) return -1;
        if (s == (SlotState.Used as u8) && this.keys[i].equals(key)) return i;
        i = (i + 1) & mask;
      }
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
    let kSz: isize = (sizeof(usize) as isize) if comptimeIsRefType<K>() else (sizeof(K) as isize);
    let vSz: isize = (sizeof(usize) as isize) if comptimeIsRefType<V>() else (sizeof(V) as isize);
    let customAlloc = this.allocator;
    unsafe {
      if (customAlloc != null) {
        this.states = customAlloc.allocate(newCap as usize) as u8*;
        this.keys = customAlloc.allocate((newCap * kSz) as usize) as K*;
        this.values = customAlloc.allocate((newCap * vSz) as usize) as V*;
      } else if (this.backingHeap) {
        this.states = Heap.allocate(newCap) as u8*;
        this.keys = Heap.allocate(newCap * kSz) as K*;
        this.values = Heap.allocate(newCap * vSz) as V*;
      } else {
        this.states = alloc(newCap) as u8*;
        this.keys = alloc(newCap * kSz) as K*;
        this.values = alloc(newCap * vSz) as V*;
      }
    }
    this.cap = newCap;
    this.len = 0;
    this.used = 0;
    this.valOwner = ElemOwner.None;
    this.valDtor = null;
    unsafe {
      for (let i: isize = 0; i < oldCap; i += 1) {
        if (oldStates[i] == (SlotState.Used as u8)) this.put(oldKeys[i], oldValues[i]);
      }
    }
    if (customAlloc != null) {
      if ((oldStates as usize) != 0) customAlloc.free(oldStates as usize);
      if ((oldKeys as usize) != 0) customAlloc.free(oldKeys as usize);
      if ((oldValues as usize) != 0) customAlloc.free(oldValues as usize);
    } else if (this.backingHeap) {
      if ((oldStates as usize) != 0) Heap.deallocate(oldStates as usize);
      if ((oldKeys as usize) != 0) Heap.deallocate(oldKeys as usize);
      if ((oldValues as usize) != 0) Heap.deallocate(oldValues as usize);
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
      if (comptimeIsRefType<V>()) {
        if (this.valOwner != ElemOwner.None || this.valDtor != null) {
          let oldPtr = this.readSlotPtr(existing);
          unsafe {
            this.values[existing] = value;
          }
          let newPtr = this.readSlotPtr(existing);
          if (oldPtr != newPtr) {
            if (this.valOwner == ElemOwner.Rc) {
              if (newPtr != 0) rcRetain(newPtr);
            }
            this.releasePtr(oldPtr);
          }
          return;
        }
      } else if (this.valDtor != null) {
        let oldPtr = this.readSlotPtr(existing);
        unsafe {
          this.values[existing] = value;
        }
        let newPtr = this.readSlotPtr(existing);
        if (oldPtr != newPtr) {
          if (this.valOwner == ElemOwner.Rc) {
            if (newPtr != 0) rcRetain(newPtr);
          }
          this.releasePtr(oldPtr);
        }
        return;
      }
      unsafe {
        this.values[existing] = value;
      }
      return;
    }
    let mask = this.cap - 1;
    let i = (mixHashKey(key.hash(), this.seed) & (mask as u64)) as isize;
    unsafe {
      while (this.states[i] == (SlotState.Used as u8)) i = (i + 1) & mask;
      if (this.states[i] == (SlotState.Empty as u8)) this.used += 1;
      this.states[i] = SlotState.Used as u8;
      this.keys[i] = key;
      this.values[i] = value;
    }
    if (comptimeIsRefType<V>() || this.valDtor != null) {
      if (this.valOwner == ElemOwner.Rc) {
        let newPtr = this.readSlotPtr(i);
        if (newPtr != 0) rcRetain(newPtr);
      }
    }
    this.len += 1;
  }

  contains(key: K): bool {
    return this.find(key) >= 0;
  }

  get(key: K): V? {
    let i = this.find(key);
    if (i < 0) return null;
    unsafe {
      return this.values[i];
    }
  }

  getOr(key: K, fallback: V): V {
    let i = this.find(key);
    if (i < 0) return fallback;
    unsafe {
      return this.values[i];
    }
  }

  remove(key: K): bool {
    let i = this.find(key);
    if (i < 0) return false;
    if (comptimeIsRefType<V>()) {
      if (this.valOwner != ElemOwner.None || this.valDtor != null) {
        this.releaseSlot(i);
      }
    } else if (this.valDtor != null) {
      this.releaseSlot(i);
    }
    unsafe {
      this.states[i] = SlotState.Deleted as u8;
    }
    this.len -= 1;
    return true;
  }

  clear(): void {
    unsafe {
      if (comptimeIsRefType<V>()) {
        if (this.valOwner != ElemOwner.None || this.valDtor != null) {
          for (let i: isize = 0; i < this.cap; i += 1) {
            if (this.states[i] == (SlotState.Used as u8)) this.releaseSlot(i);
          }
        }
      } else if (this.valDtor != null) {
        for (let i: isize = 0; i < this.cap; i += 1) {
          if (this.states[i] == (SlotState.Used as u8)) this.releaseSlot(i);
        }
      }
      for (let i: isize = 0; i < this.cap; i += 1) this.states[i] = SlotState.Empty as u8;
    }
    this.len = 0;
    this.used = 0;
  }

  slotCount(): isize {
    return this.cap;
  }

  slotUsed(i: isize): bool {
    unsafe {
      return this.states[i] == (SlotState.Used as u8);
    }
  }

  slotKey(i: isize): K {
    unsafe {
      return this.keys[i];
    }
  }

  slotValue(i: isize): V {
    unsafe {
      return this.values[i];
    }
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
    while (this.idx < this.map.cap && !this.map.slotUsed(this.idx)) {
      this.idx += 1;
    }
  }

  next(): HashMapEntry<K, V>? {
    this.advance();
    if (this.idx >= this.map.cap || !this.map.slotUsed(this.idx)) {
      return null;
    }
    let i = this.idx;
    let entry = HashMapEntry<K, V> { key: this.map.slotKey(i), value: this.map.slotValue(i) };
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
    while (this.idx < this.map.cap && !this.map.slotUsed(this.idx)) {
      this.idx += 1;
    }
  }

  next(): K? {
    this.advance();
    if (this.idx >= this.map.cap || !this.map.slotUsed(this.idx)) {
      return null;
    }
    let i = this.idx;
    let k: K = this.map.slotKey(i);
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
    while (this.idx < this.map.cap && !this.map.slotUsed(this.idx)) {
      this.idx += 1;
    }
  }

  next(): V? {
    this.advance();
    if (this.idx >= this.map.cap || !this.map.slotUsed(this.idx)) {
      return null;
    }
    let i = this.idx;
    let v: V = this.map.slotValue(i);
    this.idx = i + 1;
    this.advance();
    return v;
  }
}
