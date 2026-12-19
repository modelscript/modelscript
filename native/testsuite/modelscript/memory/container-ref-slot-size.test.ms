// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 7A: Exact container element slot sizing via `comptimeIsRefType<T>()`.
// Reference types (`class` / `@reference struct`) occupy 4-byte (`sizeof(usize)`) slots
// in backing arrays, while value types occupy `sizeof(T)` inline bytes.
import { arenaAllocatedBytes, arenaInit } from "@modelscript/std/mem/arena";
import { Vector } from "@modelscript/std/coll/vector";
import { Deque } from "@modelscript/std/coll/deque";
import { HashMap } from "@modelscript/std/coll/hash-map";
import { BTreeMap } from "@modelscript/std/coll/btree-map";
import { SmallVec } from "@modelscript/std/coll/small-vec";

class BigRecord {
  f0: i64;
  f1: i64;
  f2: i64;
  f3: i64;
  f4: i64;
  f5: i64;
  f6: i64;
  f7: i64;
  f8: i64;
  f9: i64;
  f10: i64;
  f11: i64;
  f12: i64;
  f13: i64;
  f14: i64;
  f15: i64;

  constructor(seed: i64) {
    this.f0 = seed;
    this.f1 = seed + 1;
    this.f2 = seed + 2;
    this.f3 = seed + 3;
    this.f4 = seed + 4;
    this.f5 = seed + 5;
    this.f6 = seed + 6;
    this.f7 = seed + 7;
    this.f8 = seed + 8;
    this.f9 = seed + 9;
    this.f10 = seed + 10;
    this.f11 = seed + 11;
    this.f12 = seed + 12;
    this.f13 = seed + 13;
    this.f14 = seed + 14;
    this.f15 = seed + 15;
  }

  check(seed: i64): bool {
    return this.f0 == seed &&
      this.f1 == seed + 1 &&
      this.f2 == seed + 2 &&
      this.f3 == seed + 3 &&
      this.f4 == seed + 4 &&
      this.f5 == seed + 5 &&
      this.f6 == seed + 6 &&
      this.f7 == seed + 7 &&
      this.f8 == seed + 8 &&
      this.f9 == seed + 9 &&
      this.f10 == seed + 10 &&
      this.f11 == seed + 11 &&
      this.f12 == seed + 12 &&
      this.f13 == seed + 13 &&
      this.f14 == seed + 14 &&
      this.f15 == seed + 15;
  }
}

struct SmallVal {
  a: i64;
  b: i64;
}

export function test_sizes(): i32 {
  if (sizeof(BigRecord) != 128) return 1;
  if (sizeof(SmallVal) != 16) return 2;
  return 0;
}

export function test_vector_big_record_with_heap(): i32 {
  arenaInit(4);
  // Pre-allocate records so arena measurement tracks container operations only.
  let recs = new Vector<BigRecord>(24);
  for (let i: i64 = 0; i < 20; i += 1) {
    recs.push(new BigRecord(i * 100));
  }
  let extra = new BigRecord(9999);

  // Warmup once so TLSF control page is initialized.
  {
    let w = Vector<BigRecord>.withHeap(8);
    for (let i: isize = 0; i < 20; i += 1) w.push(recs.get(i));
    w.insert(2, extra);
    let _ = w.removeAt(5);
    w.free();
  }

  let beforeArena = arenaAllocatedBytes();
  let v = Vector<BigRecord>.withHeap(8);
  for (let i: isize = 0; i < 20; i += 1) {
    v.push(recs.get(i));
  }
  if (v.len != 20) return 1;
  v.insert(2, extra);
  if (v.len != 21) return 2;
  let removed = v.removeAt(5);
  if (!removed.check(400)) return 3;
  if (v.len != 20) return 4;

  // Expected sequence of seeds: 0, 100, 9999, 200, 300, (removed 400), 500..1900.
  if (!v.get(0).check(0)) return 5;
  if (!v.get(1).check(100)) return 6;
  if (!v.get(2).check(9999)) return 7;
  if (!v.get(3).check(200)) return 8;
  if (!v.get(4).check(300)) return 9;
  for (let i: isize = 5; i < 20; i += 1) {
    let expectedSeed = (i as i64) * 100;
    if (!v.get(i).check(expectedSeed)) return 10 + (i as i32);
  }
  v.free();

  let afterArena = arenaAllocatedBytes();
  if (afterArena != beforeArena) return 99;
  return 0;
}

export function test_vector_big_record_arena_slot_size(): i32 {
  arenaInit(4);
  let before = arenaAllocatedBytes();
  let v = new Vector<BigRecord>(100);
  let delta = arenaAllocatedBytes() - before;
  // 100 * 4 bytes = 400 bytes + small object header (NOT 100 * 128 = 12,800 bytes).
  if (delta >= 600) return 1;
  if (delta < 400) return 2;
  if (v.cap != 100) return 3;

  // Test useHeapBacking() preserves elements with 4-byte slots.
  let r0 = new BigRecord(11);
  let r1 = new BigRecord(22);
  v.push(r0);
  v.push(r1);
  v.useHeapBacking();
  if (!v.get(0).check(11) || !v.get(1).check(22)) return 4;
  return 0;
}

export function test_vector_small_val_inline(): i32 {
  arenaInit(4);
  let before = arenaAllocatedBytes();
  let v = new Vector<SmallVal>(100);
  let delta = arenaAllocatedBytes() - before;
  // 100 * 16 bytes = 1,600 bytes inline + header.
  if (delta < 1600) return 1;

  // Also test grow, insert, and removeAt preserve all fields.
  let w = new Vector<SmallVal>(4);
  for (let i: i64 = 0; i < 20; i += 1) {
    w.push(SmallVal { a: i, b: i * 10 + 7 });
  }
  w.insert(3, SmallVal { a: 777, b: 888 });
  let rem = w.removeAt(6);
  if (rem.a != 5 || rem.b != 57) return 2;
  if (w.len != 20) return 3;
  let item3 = w.get(3);
  if (item3.a != 777 || item3.b != 888) return 4;
  for (let i: isize = 0; i < 3; i += 1) {
    let s = w.get(i);
    if (s.a != (i as i64) || s.b != (i as i64) * 10 + 7) return 10;
  }
  for (let i: isize = 4; i < 6; i += 1) {
    let s = w.get(i);
    let orig = (i - 1) as i64;
    if (s.a != orig || s.b != orig * 10 + 7) return 11;
  }
  for (let i: isize = 6; i < 20; i += 1) {
    let s = w.get(i);
    if (s.a != (i as i64) || s.b != (i as i64) * 10 + 7) return 12;
  }
  return 0;
}

export function test_deque_big_record(): i32 {
  arenaInit(4);
  let before = arenaAllocatedBytes();
  let d100 = new Deque<BigRecord>(100);
  let delta = arenaAllocatedBytes() - before;
  if (delta >= 600) return 1;
  if (delta < 400) return 2;
  if (d100.cap != 100) return 3;

  let d = new Deque<BigRecord>(8);
  for (let i: i64 = 0; i < 20; i += 1) {
    d.pushBack(new BigRecord(i * 10));
  }
  if (d.len != 20) return 4;
  for (let i: isize = 0; i < 20; i += 1) {
    if (!d.get(i).check((i as i64) * 10)) return 5;
  }
  d.pushFront(new BigRecord(555));
  if (!d.get(0).check(555)) return 6;
  if (!d.get(20).check(190)) return 7;
  return 0;
}

export function test_hashmap_big_record(): i32 {
  arenaInit(4);
  let before = arenaAllocatedBytes();
  let m128 = new HashMap<i64, BigRecord>(128);
  let delta = arenaAllocatedBytes() - before;
  // states(128) + keys(128*8=1024) + values(128*4=512) + header (~32) < 1900
  // (would be > 17,000 if values used sizeof(BigRecord)=128!)
  if (delta >= 2000) return 1;
  if (m128.cap != 128) return 2;

  let m = new HashMap<i64, BigRecord>(8);
  for (let i: i64 = 0; i < 24; i += 1) {
    m.put(i + 1, new BigRecord((i + 1) * 33));
  }
  if (m.len != 24) return 3;
  for (let i: i64 = 0; i < 24; i += 1) {
    let got = m.get(i + 1);
    if (got == null || !got.check((i + 1) * 33)) return 4;
  }
  return 0;
}

export function test_btreemap_big_record(): i32 {
  arenaInit(4);
  let before = arenaAllocatedBytes();
  let bt = new BTreeMap<i64, BigRecord>();
  let delta = arenaAllocatedBytes() - before;
  // Root node: keys(7*8=56) + values(7*4=28) + children(8*4=32) + node/map headers < 250
  // (would be > 950 if values used sizeof(BigRecord)=128!)
  if (delta >= 300) return 1;

  for (let i: i64 = 0; i < 40; i += 1) {
    bt.set(i * 3, new BigRecord(i * 7 + 5));
  }
  if (bt.len() != 40) return 2;
  for (let i: i64 = 0; i < 40; i += 1) {
    let got = bt.get(i * 3);
    if (got == null || !got.check(i * 7 + 5)) return 3;
  }
  return 0;
}

export function test_small_vec_big_record(): i32 {
  arenaInit(4);
  let recs = new Vector<BigRecord>(24);
  for (let i: i64 = 0; i < 20; i += 1) {
    recs.push(new BigRecord(i * 11 + 3));
  }

  let sv = new SmallVec<BigRecord>();
  for (let i: isize = 0; i < 8; i += 1) {
    sv.push(recs.get(i));
  }
  if (sv.isSpilled()) return 1;

  let before = arenaAllocatedBytes();
  // Pushing 9th element spills to capacity 16 -> 16 * 4 = 64 bytes (NOT 16 * 128 = 2048 bytes!)
  sv.push(recs.get(8));
  let delta = arenaAllocatedBytes() - before;
  if (!sv.isSpilled()) return 2;
  if (delta >= 128) return 3;

  for (let i: isize = 9; i < 20; i += 1) {
    sv.push(recs.get(i));
  }
  if (sv.len() != 20) return 4;
  for (let i: isize = 0; i < 20; i += 1) {
    if (!sv.get(i).check((i as i64) * 11 + 3)) return 5;
  }
  return 0;
}
