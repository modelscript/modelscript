// SPDX-License-Identifier: AGPL-3.0-or-later
// O(1) fixed-capacity Least-Recently-Used cache (`LruCache<K, V>`).
// Backed by `HashMap<K, isize>` + flat pre-allocated parallel arrays with a doubly-linked
// recency list and recycled slot free-stack so `get`, `peek`, `put`, `remove`, and eviction
// are all strictly O(1). Supports both arena (`new LruCache<K, V>(cap)`) and TLSF heap
// (`LruCache<K, V>.withHeap(cap)`) backing with zero leaks via `destructor()`.
import { Closeable } from "@modelscript/std/core/closeable";
import { alloc } from "@modelscript/std/mem/arena";
import { Heap } from "@modelscript/std/mem/heap";
import { zeroBytes } from "@modelscript/std/mem/bytes";
import { HashMap, newHeapHashMap } from "@modelscript/std/coll/hash-map";

// Stage0 / bootstrap fallback: compilers supporting Track 2C type traits fold
// `comptimeIsRefType<T>()` to a boolean literal in `passes/monomorph.ms` before checking.
function comptimeIsRefType<T>(): bool {
  return false;
}

function initLruCacheHeap<K, V>(c: LruCache<K, V>, cap: isize): LruCache<K, V> {
  let kSz: isize = (sizeof(usize) as isize) if comptimeIsRefType<K>() else (sizeof(K) as isize);
  let vSz: isize = (sizeof(usize) as isize) if comptimeIsRefType<V>() else (sizeof(V) as isize);
  let iSz: isize = sizeof(isize) as isize;
  c.map = newHeapHashMap<K, isize>(cap if cap > 0 else 8);
  c.ownedMapHeader = true;
  c.backingHeap = true;
  c.destroyed = false;
  c.cap = cap;
  c.count = 0;
  c.head = -1;
  c.tail = -1;
  c.bump = 0;
  c.freeTop = 0;
  if (cap > 0) {
    unsafe {
      c.keys = Heap.allocate((cap * kSz) as usize) as K*;
      c.vals = Heap.allocate((cap * vSz) as usize) as V*;
      c.prev = Heap.allocate((cap * iSz) as usize) as isize*;
      c.next = Heap.allocate((cap * iSz) as usize) as isize*;
      c.used = Heap.allocate(cap as usize) as u8*;
      zeroBytes(c.used as usize, cap as usize);
      c.freeStack = Heap.allocate((cap * iSz) as usize) as isize*;
    }
  } else {
    c.keys = 0 as K*;
    c.vals = 0 as V*;
    c.prev = 0 as isize*;
    c.next = 0 as isize*;
    c.used = 0 as u8*;
    c.freeStack = 0 as isize*;
  }
  return c;
}

export class LruCache<K, V> implements Closeable {
  map: HashMap<K, isize>;
  keys: K*;
  vals: V*;
  prev: isize*;
  next: isize*;
  used: u8*;
  freeStack: isize*;
  freeTop: isize;
  bump: isize;
  head: isize;
  tail: isize;
  cap: isize;
  count: isize;
  backingHeap: bool;
  ownedMapHeader: bool;
  destroyed: bool;

  constructor(capacity: isize) {
    if (capacity == -1) {
      this.keys = 0 as K*;
      this.vals = 0 as V*;
      this.prev = 0 as isize*;
      this.next = 0 as isize*;
      this.used = 0 as u8*;
      this.freeStack = 0 as isize*;
      this.freeTop = 0;
      this.bump = 0;
      this.head = -1;
      this.tail = -1;
      this.cap = 0;
      this.count = 0;
      this.backingHeap = true;
      this.ownedMapHeader = true;
      this.destroyed = false;
      return;
    }
    let c: isize = capacity if capacity > 0 else 0;
    let kSz: isize = (sizeof(usize) as isize) if comptimeIsRefType<K>() else (sizeof(K) as isize);
    let vSz: isize = (sizeof(usize) as isize) if comptimeIsRefType<V>() else (sizeof(V) as isize);
    let iSz: isize = sizeof(isize) as isize;
    this.map = new HashMap<K, isize>(c if c > 0 else 8);
    this.cap = c;
    this.count = 0;
    this.head = -1;
    this.tail = -1;
    this.bump = 0;
    this.freeTop = 0;
    this.backingHeap = false;
    this.ownedMapHeader = false;
    this.destroyed = false;
    if (c > 0) {
      unsafe {
        this.keys = alloc((c * kSz) as usize) as K*;
        this.vals = alloc((c * vSz) as usize) as V*;
        this.prev = alloc((c * iSz) as usize) as isize*;
        this.next = alloc((c * iSz) as usize) as isize*;
        this.used = alloc(c as usize) as u8*;
        this.freeStack = alloc((c * iSz) as usize) as isize*;
      }
    } else {
      this.keys = 0 as K*;
      this.vals = 0 as V*;
      this.prev = 0 as isize*;
      this.next = 0 as isize*;
      this.used = 0 as u8*;
      this.freeStack = 0 as isize*;
    }
  }

  // Construct a cache whose header, index map, and slot arrays live on the TLSF `Heap`
  // (0 arena bytes). `destructor()` reclaims every allocation back to TLSF free lists.
  static withHeap(capacity: isize): LruCache<K, V> {
    let c: isize = capacity if capacity > 0 else 0;
    unsafe {
      return initLruCacheHeap<K, V>(Heap.allocate(sizeof(LruCache<K, V>)) as LruCache<K, V>, c);
    }
  }

  close(): void {
    this.free();
  }

  free(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.backingHeap) {
      if ((this.keys as usize) != 0) {
        Heap.deallocate(this.keys as usize);
        this.keys = 0 as K*;
      }
      if ((this.vals as usize) != 0) {
        Heap.deallocate(this.vals as usize);
        this.vals = 0 as V*;
      }
      if ((this.prev as usize) != 0) {
        Heap.deallocate(this.prev as usize);
        this.prev = 0 as isize*;
      }
      if ((this.next as usize) != 0) {
        Heap.deallocate(this.next as usize);
        this.next = 0 as isize*;
      }
      if ((this.used as usize) != 0) {
        Heap.deallocate(this.used as usize);
        this.used = 0 as u8*;
      }
      if ((this.freeStack as usize) != 0) {
        Heap.deallocate(this.freeStack as usize);
        this.freeStack = 0 as isize*;
      }
    }
    if ((this.map as usize) != 0) {
      this.map.free();
      if (this.ownedMapHeader) {
        Heap.deallocate(this.map as usize);
        this.ownedMapHeader = false;
      }
    }
    this.head = -1;
    this.tail = -1;
    this.count = 0;
    this.bump = 0;
    this.freeTop = 0;
    this.cap = 0;
  }

  len(): isize {
    return this.count;
  }

  capacity(): isize {
    return this.cap;
  }

  isEmpty(): bool {
    return this.count == 0;
  }

  clear(): void {
    if ((this.map as usize) != 0) {
      this.map.clear();
    }
    if (this.cap > 0 && (this.used as usize) != 0) {
      zeroBytes(this.used as usize, this.cap as usize);
    }
    this.head = -1;
    this.tail = -1;
    this.count = 0;
    this.bump = 0;
    this.freeTop = 0;
  }

  private unlink(idx: isize): void {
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
  }

  private pushHead(idx: isize): void {
    unsafe {
      this.prev[idx] = -1;
      this.next[idx] = this.head;
      if (this.head >= 0) {
        this.prev[this.head] = idx;
      } else {
        this.tail = idx;
      }
    }
    this.head = idx;
  }

  private moveToHead(idx: isize): void {
    if (idx == this.head) return;
    this.unlink(idx);
    this.pushHead(idx);
  }

  private acquireSlot(): isize {
    if (this.freeTop > 0) {
      this.freeTop -= 1;
      unsafe {
        return this.freeStack[this.freeTop];
      }
    }
    let idx = this.bump;
    this.bump += 1;
    return idx;
  }

  // Returns the cached value for `key` and promotes it to MRU, or `null` if absent.
  get(key: K): V? {
    if (this.count == 0) return null;
    let slot = this.map.getOr(key, -1);
    if (slot < 0) return null;
    this.moveToHead(slot);
    unsafe {
      return this.vals[slot];
    }
  }

  // Returns the cached value for `key` without changing recency order, or `null` if absent.
  peek(key: K): V? {
    if (this.count == 0) return null;
    let slot = this.map.getOr(key, -1);
    if (slot < 0) return null;
    unsafe {
      return this.vals[slot];
    }
  }

  contains(key: K): bool {
    if (this.count == 0) return false;
    return this.map.contains(key);
  }

  // Inserts or updates `(key, val)`. When full, evicts the least-recently-used entry in O(1).
  put(key: K, val: V): void {
    if (this.cap <= 0) return;
    let existing = this.map.getOr(key, -1);
    if (existing >= 0) {
      unsafe {
        this.vals[existing] = val;
      }
      this.moveToHead(existing);
      return;
    }
    let slot: isize = -1;
    if (this.count >= this.cap) {
      let victim = this.tail;
      unsafe {
        this.map.remove(this.keys[victim]);
      }
      this.unlink(victim);
      unsafe {
        this.used[victim] = 0u8;
      }
      this.count -= 1;
      slot = victim;
    } else {
      slot = this.acquireSlot();
    }
    unsafe {
      this.keys[slot] = key;
      this.vals[slot] = val;
      this.used[slot] = 1u8;
    }
    this.pushHead(slot);
    this.map.put(key, slot);
    this.count += 1;
  }

  remove(key: K): bool {
    if (this.count == 0) return false;
    let slot = this.map.getOr(key, -1);
    if (slot < 0) return false;
    this.map.remove(key);
    this.unlink(slot);
    unsafe {
      this.used[slot] = 0u8;
      this.freeStack[this.freeTop] = slot;
    }
    this.freeTop += 1;
    this.count -= 1;
    return true;
  }
}
