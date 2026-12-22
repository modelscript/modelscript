// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 17 verification: OrderedHashMap, HashSet/BTreeSet set ops, HashMap.withHeap,
// Rc<T>, Region/RegionGuard, mem barrel completeness, Semaphore, and Barrier.
import {
  BTreeSet,
  HashMap,
  HashSet,
  OrderedHashMap,
  Vector,
} from "@modelscript/std/coll";
import { newHeapHashMap } from "@modelscript/std/coll/hash-map";
import {
  Rc,
  Region,
  RegionGuard,
  ScratchPlanner,
  allocAligned,
  arenaAllocatedBytes,
  arenaInit,
  arenaMark,
  arenaReset,
  arenaThreadInit,
  rcAlloc,
  rcCollectCycles,
  rcCycleVisitChild,
  rcSetCycleTracer,
  rcStrongCount,
  rcWeakCount,
  regionActiveDepth,
  regionAllocatedBytes,
} from "@modelscript/std/mem";
import { Barrier, Semaphore } from "@modelscript/std/sync";
import { String } from "@modelscript/std/text";
import { assertEqual, assertFalse, assertTrue } from "@modelscript/std/test/assert";

export function test_ordered_hash_map(): i32 {
  arenaInit(16);
  let m = new OrderedHashMap<i64, i32>(4);
  if (assertEqual(m.len(), 0 as isize) != 0) return 1;
  if (assertTrue(m.isEmpty()) != 0) return 2;
  if (assertFalse(m.has(1 as i64)) != 0) return 3;
  if (assertTrue(m.get(1 as i64) == null) != 0) return 4;

  // Insert in specific non-sorted order across growth boundary (> 8 entries)
  m.set(30 as i64, 3);
  m.set(10 as i64, 1);
  m.set(20 as i64, 2);
  m.set(5 as i64, 5);
  m.set(40 as i64, 4);
  m.set(15 as i64, 15);
  m.set(25 as i64, 25);
  m.set(35 as i64, 35);
  m.set(50 as i64, 50);
  m.set(45 as i64, 45);
  if (assertEqual(m.len(), 10 as isize) != 0) return 5;
  if (assertFalse(m.isEmpty()) != 0) return 6;
  if (assertTrue(m.has(20 as i64)) != 0) return 7;
  if (assertEqual(m.get(20 as i64) ?? -1, 2) != 0) return 8;

  // Updating an existing key preserves its original insertion position
  m.set(10 as i64, 100);
  if (assertEqual(m.len(), 10 as isize) != 0) return 9;
  if (assertEqual(m.get(10 as i64) ?? -1, 100) != 0) return 10;

  let ks = m.keys();
  let vs = m.values();
  if (assertEqual(ks.len, 10 as isize) != 0) return 11;
  if (assertEqual(ks.get(0), 30 as i64) != 0) return 12;
  if (assertEqual(ks.get(1), 10 as i64) != 0) return 13;
  if (assertEqual(ks.get(2), 20 as i64) != 0) return 14;
  if (assertEqual(ks.get(9), 45 as i64) != 0) return 15;
  if (assertEqual(vs.get(0), 3) != 0) return 16;
  if (assertEqual(vs.get(1), 100) != 0) return 17;
  if (assertEqual(vs.get(9), 45) != 0) return 18;

  // Remove head, middle, tail; re-insert appends at tail (slot recycling)
  if (assertFalse(m.remove(999 as i64)) != 0) return 19;
  if (assertTrue(m.remove(30 as i64)) != 0) return 20; // head
  if (assertTrue(m.remove(40 as i64)) != 0) return 21; // middle
  if (assertTrue(m.remove(45 as i64)) != 0) return 22; // tail
  if (assertEqual(m.len(), 7 as isize) != 0) return 23;
  if (assertFalse(m.has(30 as i64)) != 0) return 24;
  m.set(30 as i64, 300);
  let ks2 = m.keys();
  if (assertEqual(ks2.get(0), 10 as i64) != 0) return 25;
  if (assertEqual(ks2.get(ks2.len - 1), 30 as i64) != 0) return 26;
  if (assertEqual(m.get(30 as i64) ?? -1, 300) != 0) return 27;

  // Clear and reuse
  m.clear();
  if (assertEqual(m.len(), 0 as isize) != 0) return 28;
  if (assertTrue(m.isEmpty()) != 0) return 29;
  if (assertEqual(m.keys().len, 0 as isize) != 0) return 30;
  m.set(7 as i64, 70);
  if (assertEqual(m.get(7 as i64) ?? -1, 70) != 0) return 31;

  // String keys
  let sm = new OrderedHashMap<String, i32>(4);
  sm.set("gamma", 3);
  sm.set("alpha", 1);
  sm.set("beta", 2);
  let sks = sm.keys();
  if (assertTrue(sks.get(0).equals("gamma")) != 0) return 32;
  if (assertTrue(sks.get(1).equals("alpha")) != 0) return 33;
  if (assertTrue(sks.get(2).equals("beta")) != 0) return 34;
  return 0;
}

export function test_hash_set_algebra(): i32 {
  arenaInit(16);
  let a = new HashSet<i64>(4);
  let b = new HashSet<i64>(4);
  a.add(1 as i64);
  a.add(2 as i64);
  a.add(3 as i64);
  b.add(2 as i64);
  b.add(3 as i64);
  b.add(4 as i64);

  let u = a.union(b);
  if (assertEqual(u.len(), 4 as isize) != 0) return 1;
  if (assertTrue(u.contains(1 as i64) && u.contains(2 as i64) && u.contains(3 as i64) && u.contains(4 as i64)) != 0) return 2;

  let inter = a.intersection(b);
  if (assertEqual(inter.len(), 2 as isize) != 0) return 3;
  if (assertTrue(inter.contains(2 as i64) && inter.contains(3 as i64)) != 0) return 4;
  if (assertFalse(inter.contains(1 as i64)) != 0) return 5;

  let diff = a.difference(b);
  if (assertEqual(diff.len(), 1 as isize) != 0) return 6;
  if (assertTrue(diff.contains(1 as i64)) != 0) return 7;
  if (assertFalse(diff.contains(2 as i64)) != 0) return 8;

  if (assertTrue(inter.isSubsetOf(a)) != 0) return 9;
  if (assertTrue(inter.isSubsetOf(b)) != 0) return 10;
  if (assertFalse(a.isSubsetOf(b)) != 0) return 11;
  if (assertTrue(a.isSubsetOf(u)) != 0) return 12;

  let empty = new HashSet<i64>(4);
  if (assertTrue(empty.isSubsetOf(a)) != 0) return 13;
  if (assertFalse(a.isSubsetOf(empty)) != 0) return 14;
  if (assertEqual(empty.union(a).len(), 3 as isize) != 0) return 15;
  if (assertEqual(empty.intersection(a).len(), 0 as isize) != 0) return 16;

  // Originals untouched
  if (assertEqual(a.len(), 3 as isize) != 0) return 17;
  if (assertEqual(b.len(), 3 as isize) != 0) return 18;
  return 0;
}

export function test_btree_set_algebra(): i32 {
  arenaInit(16);
  let a = new BTreeSet<i64>();
  let b = new BTreeSet<i64>();
  for (let i: i64 = 0; i < 20; i += 1) a.insert(i);
  for (let i: i64 = 10; i < 30; i += 1) b.insert(i);

  let u = a.union(b);
  if (assertEqual(u.len(), 30 as isize) != 0) return 1;
  let uCount = 0;
  let prev: i64 = -1;
  u.forEach((k: i64) => {
    if (k > prev) uCount += 1;
    prev = k;
  });
  if (assertEqual(uCount, 30) != 0) return 2;

  let inter = a.intersection(b);
  if (assertEqual(inter.len(), 10 as isize) != 0) return 3;
  if (assertTrue(inter.contains(10 as i64) && inter.contains(19 as i64)) != 0) return 4;
  if (assertFalse(inter.contains(9 as i64) || inter.contains(20 as i64)) != 0) return 5;

  let diff = a.difference(b);
  if (assertEqual(diff.len(), 10 as isize) != 0) return 6;
  if (assertTrue(diff.contains(0 as i64) && diff.contains(9 as i64)) != 0) return 7;
  if (assertFalse(diff.contains(10 as i64)) != 0) return 8;

  if (assertTrue(inter.isSubsetOf(a)) != 0) return 9;
  if (assertTrue(inter.isSubsetOf(b)) != 0) return 10;
  if (assertFalse(a.isSubsetOf(b)) != 0) return 11;
  if (assertTrue(a.isSubsetOf(u)) != 0) return 12;

  let empty = new BTreeSet<i64>();
  if (assertTrue(empty.isSubsetOf(a)) != 0) return 13;
  if (assertFalse(a.isSubsetOf(empty)) != 0) return 14;
  if (assertEqual(a.len(), 20 as isize) != 0) return 15;
  if (assertEqual(b.len(), 20 as isize) != 0) return 16;
  return 0;
}

export function test_hashmap_with_heap(): i32 {
  arenaInit(16);
  // Warm up one-time TLSF HeapAllocator singleton initialization.
  let warm = newHeapHashMap<i64, i32>(8);
  warm.free();

  let before = arenaAllocatedBytes();
  let m = HashMap<i64, i32>.withHeap(8);
  for (let i: i64 = 0; i < 32; i += 1) {
    m.put(i, (i as i32) * 3);
  }
  if (assertEqual(m.len, 32 as isize) != 0) return 1;
  if (assertEqual(m.get(15 as i64) ?? -1, 45) != 0) return 2;
  if (assertTrue(m.remove(15 as i64)) != 0) return 3;
  if (assertFalse(m.contains(15 as i64)) != 0) return 4;
  m.free();
  let after = arenaAllocatedBytes();
  if (assertEqual(after, before) != 0) return 5;
  return 0;
}

export function test_rc_class(): i32 {
  arenaInit(16);
  let r1 = new Rc<i32>(42);
  if (assertEqual(r1.get(), 42) != 0) return 1;
  if (assertEqual(r1.strongCount(), 1) != 0) return 2;
  if (assertEqual(r1.weakCount(), 0) != 0) return 3;

  r1.set(99);
  if (assertEqual(r1.get(), 99) != 0) return 4;

  let r2 = r1.clone();
  if (assertEqual(r1.strongCount(), 2) != 0) return 5;
  if (assertEqual(r2.strongCount(), 2) != 0) return 6;
  if (assertEqual(r2.get(), 99) != 0) return 7;
  r2.set(123);
  if (assertEqual(r1.get(), 123) != 0) return 8;

  let w = r1.downgrade();
  if (assertEqual(r1.weakCount(), 1) != 0) return 9;
  if (assertTrue(w.isAlive()) != 0) return 10;

  let rawPtr = r1.raw();
  r2.release();
  if (assertEqual(rcStrongCount(rawPtr), 1) != 0) return 11;
  if (assertTrue(w.isAlive()) != 0) return 12;

  r1.release();
  if (assertEqual(rcStrongCount(rawPtr), 0) != 0) return 13;
  if (assertEqual(rcWeakCount(rawPtr), 1) != 0) return 14;
  if (assertFalse(w.isAlive()) != 0) return 15;
  w.release();

  // fromRaw interop
  let raw2 = rcAlloc(4);
  unsafe { (raw2 as i32*)[0] = 77; }
  let r3 = Rc<i32>.fromRaw(raw2);
  if (assertEqual(r3.get(), 77) != 0) return 16;
  r3.retain();
  if (assertEqual(r3.strongCount(), 2) != 0) return 17;
  r3.release();
  if (assertEqual(rcStrongCount(raw2), 1) != 0) return 18;
  r3 = Rc<i32>.fromRaw(raw2);
  r3.release();
  return 0;
}

export function test_region_raii_and_mem_barrel(): i32 {
  arenaThreadInit(16);
  let mark = arenaMark();
  let aligned = allocAligned(16, 32);
  if (assertEqual(aligned & 31usize, 0usize) != 0) return 1;
  arenaReset(mark);

  let planner = new ScratchPlanner(4);
  let b0 = planner.addBuffer(64, 16, 0, 1);
  let b1 = planner.addBuffer(64, 16, 2, 3);
  if (assertEqual(planner.plan(), 64) != 0) return 2;
  if (assertEqual(planner.offsetOf(b0), 0) != 0) return 3;
  if (assertEqual(planner.offsetOf(b1), 0) != 0) return 4;
  if (assertTrue(planner.verifyNoOverlap()) != 0) return 5;

  // Verify cycle collector barrel exports link and callable cleanly
  rcSetCycleTracer(0, 0);
  rcCycleVisitChild(0);
  if (assertEqual(rcCollectCycles(), 0) != 0) return 6;

  let baseDepth = regionActiveDepth();
  let baseBytes = regionAllocatedBytes();
  let arenaBefore = arenaAllocatedBytes();
  {
    let r = new Region();
    if (assertTrue(r.isActive()) != 0) return 7;
    if (assertEqual(r.depth(), baseDepth + 1) != 0) return 8;
    unsafe {
      let p = r.alloc(128) as u8*;
      if (assertEqual(p[0], 0u8) != 0) return 9;
      if (assertEqual(p[127], 0u8) != 0) return 10;
      p[0] = 55u8;
      if (assertEqual(p[0], 55u8) != 0) return 11;
    }
    if (assertTrue(r.allocatedBytes() >= baseBytes + 128) != 0) return 12;
    {
      let g = new RegionGuard();
      if (assertEqual(regionActiveDepth(), baseDepth + 2) != 0) return 13;
      unsafe {
        let q = g.allocUninit(64) as u8*;
        if (assertTrue((q as usize) != 0) != 0) return 14;
      }
      g.dispose();
    }
    if (assertEqual(regionActiveDepth(), baseDepth + 1) != 0) return 15;
  }
  if (assertEqual(regionActiveDepth(), baseDepth) != 0) return 16;
  if (assertEqual(regionAllocatedBytes(), baseBytes) != 0) return 17;
  if (assertEqual(arenaAllocatedBytes(), arenaBefore) != 0) return 18;
  return 0;
}

export function test_semaphore_and_barrier(): i32 {
  arenaInit(16);
  let sem = new Semaphore(2);
  if (assertEqual(sem.available(), 2) != 0) return 1;
  if (assertTrue(sem.tryAcquire()) != 0) return 2;
  if (assertEqual(sem.available(), 1) != 0) return 3;
  if (assertTrue(sem.tryAcquire()) != 0) return 4;
  if (assertEqual(sem.available(), 0) != 0) return 5;
  if (assertFalse(sem.tryAcquire()) != 0) return 6;

  sem.release();
  if (assertEqual(sem.available(), 1) != 0) return 7;
  sem.acquire();
  if (assertEqual(sem.available(), 0) != 0) return 8;

  sem.release(3);
  if (assertEqual(sem.available(), 3) != 0) return 9;
  sem.release(0);
  sem.release(-2);
  if (assertEqual(sem.available(), 3) != 0) return 10;

  let clamped = new Semaphore(-5);
  if (assertEqual(clamped.available(), 0) != 0) return 11;
  if (assertFalse(clamped.tryAcquire()) != 0) return 12;

  let b1 = new Barrier(1);
  if (assertEqual(b1.parties(), 1) != 0) return 13;
  if (assertTrue(b1.wait()) != 0) return 14;
  // Reusable across generations
  if (assertTrue(b1.wait()) != 0) return 15;
  if (assertTrue(b1.wait()) != 0) return 16;

  let b3 = new Barrier(3);
  if (assertEqual(b3.parties(), 3) != 0) return 17;
  return 0;
}
