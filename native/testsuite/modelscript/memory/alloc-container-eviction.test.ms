// SPDX-License-Identifier: AGPL-3.0-or-later
// Verify container eviction RAII in HashMap<K, V> and Vector<T>:
// - ownHeapValues() / ownHeapElems(): auto-frees overwritten, removed, truncated, cleared, and dropped Heap entries
// - ownRcValues() / ownRcElems(): rcRetain on insert, rcRelease on overwrite/remove/truncate/clear/destructor
// - non-owned containers (default) remain unaffected for scalars and value structs
import { arenaInit } from "@modelscript/std/mem/arena";
import { HashMap } from "@modelscript/std/coll/hash-map";
import { Vector } from "@modelscript/std/coll/vector";
import { Heap } from "@modelscript/std/mem/heap";
import { rcAlloc, rcStrongCount, rcRelease } from "@modelscript/std/mem/rc";
import { String } from "@modelscript/std/text/string";

class BoxedVal {
  a: i64;
  b: i64;
  constructor(a: i64, b: i64) {
    this.a = a;
    this.b = b;
  }
}

function allocHeapBox(v: i64): BoxedVal {
  let p = Heap.allocate(sizeof(BoxedVal));
  unsafe {
    let b = p as BoxedVal;
    b.a = v;
    b.b = v * 2;
    return b;
  }
}

function allocRcBox(v: i64): BoxedVal {
  let p = rcAlloc(sizeof(BoxedVal));
  unsafe {
    let b = p as BoxedVal;
    b.a = v;
    b.b = v * 3;
    return b;
  }
}

export function test_hashmap_heap_eviction(): i32 {
  arenaInit(4);
  let firstAddr: usize = 0;
  let reusedCount: i32 = 0;
  {
    let m = new HashMap<i32, BoxedVal>(8);
    m.ownHeapValues();
    let b0 = allocHeapBox(10);
    firstAddr = b0 as usize;
    m.put(1, b0);

    // Self-overwrite must NOT free b0
    m.put(1, b0);
    let g1 = m.get(1);
    if (g1 == null || g1.a != 10) return 1;

    // Overwriting key 1 frees old entry, allowing Heap free-list reuse
    for (let i: i32 = 0; i < 40; i += 1) {
      let next = allocHeapBox(i as i64);
      if ((next as usize) == firstAddr) reusedCount += 1;
      m.put(1, next);
    }
    if (reusedCount <= 0) return 2;
    let g2 = m.get(1);
    if (g2 == null || g2.a != 39) return 3;

    // Remove frees entry
    if (!m.remove(1)) return 4;
    if (m.len != 0) return 5;

    // Insert several entries and let scope-exit destructor free them
    for (let k: i32 = 0; k < 12; k += 1) {
      m.put(k, allocHeapBox(k as i64));
    }
    if (m.len != 12) return 6;
  }
  let after = allocHeapBox(99);
  if ((after as usize) == 0) return 7;
  Heap.deallocate(after as usize);
  return 0;
}

export function test_hashmap_rc_eviction(): i32 {
  arenaInit(4);
  let a = allocRcBox(1);
  let b = allocRcBox(2);
  let c = allocRcBox(3);
  if (rcStrongCount(a as usize) != 1) return 10;
  if (rcStrongCount(b as usize) != 1) return 11;
  if (rcStrongCount(c as usize) != 1) return 12;

  {
    let m = new HashMap<i32, BoxedVal>(4);
    m.ownRcValues();
    m.put(10, a);
    if (rcStrongCount(a as usize) != 2) return 13;

    // Self-overwrite keeps strongCount == 2
    m.put(10, a);
    if (rcStrongCount(a as usize) != 2) return 14;

    // Overwrite releases a (2 -> 1) and retains b (1 -> 2)
    m.put(10, b);
    if (rcStrongCount(a as usize) != 1) return 15;
    if (rcStrongCount(b as usize) != 2) return 16;

    // Rehash must NOT double-retain
    for (let k: i32 = 20; k < 35; k += 1) {
      m.put(k, c);
    }
    if (rcStrongCount(b as usize) != 2) return 17;
    if (rcStrongCount(c as usize) != 16) return 18;

    // Remove releases b (2 -> 1)
    if (!m.remove(10)) return 19;
    if (rcStrongCount(b as usize) != 1) return 20;
  }
  // Scope-exit destructor released all 15 references to c (16 -> 1)
  if (rcStrongCount(c as usize) != 1) return 21;

  rcRelease(a as usize);
  rcRelease(b as usize);
  rcRelease(c as usize);
  return 0;
}

export function test_vector_heap_and_rc_eviction(): i32 {
  arenaInit(4);
  let a = allocRcBox(10);
  let b = allocRcBox(20);
  {
    let v = new Vector<BoxedVal>(4);
    v.ownRcElems();
    v.push(a);
    v.push(a);
    v.push(b);
    if (rcStrongCount(a as usize) != 3) return 30;
    if (rcStrongCount(b as usize) != 2) return 31;

    // Self-set keeps counts unchanged
    v.set(0, a);
    if (rcStrongCount(a as usize) != 3) return 32;

    // Overwrite slot 0 with b: a (3 -> 2), b (2 -> 3)
    v.set(0, b);
    if (rcStrongCount(a as usize) != 2) return 33;
    if (rcStrongCount(b as usize) != 3) return 34;

    // Truncate drops slot 2 (b: 3 -> 2)
    v.truncate(2);
    if (rcStrongCount(b as usize) != 2) return 35;
  }
  // Destructor clears slots 0 (b) and 1 (a)
  if (rcStrongCount(a as usize) != 1) return 36;
  if (rcStrongCount(b as usize) != 1) return 37;
  rcRelease(a as usize);
  rcRelease(b as usize);

  // Heap-owned Vector overwrite & destructor
  let firstPtr: usize = 0;
  let reused = false;
  {
    let hv = new Vector<BoxedVal>(4);
    hv.ownHeapElems();
    let x0 = allocHeapBox(1);
    firstPtr = x0 as usize;
    hv.push(x0);
    for (let i: i32 = 0; i < 30; i += 1) {
      let nxt = allocHeapBox(i as i64);
      if ((nxt as usize) == firstPtr) reused = true;
      hv.set(0, nxt);
    }
    if (!reused) return 38;
    if (hv.get(0).a != 29) return 39;
  }
  return 0;
}

export function test_non_owned_containers_unchanged(): i32 {
  arenaInit(4);
  let m = new HashMap<i32, String>(4);
  m.put(1, String.fromCString("hello" as usize));
  m.put(1, String.fromCString("world" as usize));
  let g3 = m.get(1);
  if (g3 == null || !g3.equals(String.fromCString("world" as usize))) return 40;

  let v = new Vector<i32>(4);
  v.push(42);
  v.set(0, 99);
  if (v.get(0) != 99) return 41;
  return 0;
}

let gEvictedSum: i64 = 0;

function onEvictBox(p: usize): void {
  unsafe {
    let b = p as BoxedVal;
    gEvictedSum += b.a;
  }
}

export function test_custom_element_destructor_chaining(): i32 {
  arenaInit(4);
  gEvictedSum = 0;
  {
    let m = new HashMap<i32, BoxedVal>(4);
    m.ownHeapValues();
    m.setValueDestructor((p: usize) => { onEvictBox(p); });
    m.put(1, allocHeapBox(10));
    m.put(2, allocHeapBox(20));
    // Overwrite key 1 -> invokes onEvictBox(10) before Heap.deallocate
    m.put(1, allocHeapBox(30));
    if (gEvictedSum != 10) return 50;
    // Remove key 2 -> invokes onEvictBox(20)
    if (!m.remove(2)) return 51;
    if (gEvictedSum != 30) return 52;
  }
  // Scope-exit destructor evicts key 1 (30) -> total 60
  if (gEvictedSum != 60) return 53;

  // RC container: custom destructor ONLY runs when strongCount drops 1 -> 0
  gEvictedSum = 0;
  let shared = allocRcBox(100);
  {
    let v = new Vector<BoxedVal>(4);
    v.ownRcElems();
    v.setElemDestructor((p: usize) => { onEvictBox(p); });
    v.push(shared); // strongCount = 2
    v.push(allocRcBox(7)); // strongCount = 2 (wait: allocRcBox starts at 1, push retains -> 2)
    // Drop caller's local ref to slot 1 so container holds sole ref (strongCount == 1)
    rcRelease(v.get(1) as usize);
    if (rcStrongCount(v.get(1) as usize) != 1) return 54;
    // Truncate slot 1 -> strongCount 1 -> 0: invokes onEvictBox(7)!
    v.truncate(1);
    if (gEvictedSum != 7) return 55;
  }
  // `shared` still has caller's ref (strongCount 2 -> 1), so destructor must NOT have run on `shared`!
  if (gEvictedSum != 7) return 56;
  if (rcStrongCount(shared as usize) != 1) return 57;
  rcRelease(shared as usize);
  return 0;
}
