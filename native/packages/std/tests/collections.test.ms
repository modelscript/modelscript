// SPDX-License-Identifier: AGPL-3.0-or-later
import { arenaInit } from "@modelscript/std/mem/arena";
import { Vector, binarySearchVector, sortVector } from "@modelscript/std/coll/vector";
import { binarySearch, reverseSlice, sortSlice } from "@modelscript/std/coll/sort";
import { Deque } from "@modelscript/std/coll/deque";
import { HashMap } from "@modelscript/std/coll/hash-map";
import { HashSet } from "@modelscript/std/coll/hash-set";
import { StringView } from "@modelscript/std/text/string-view";
import { assertEqual, assertFalse, assertTrue } from "@modelscript/std/test/assert";

export function test_vector_extended(): i32 {
  arenaInit(16);
  let v: Vector<i32> = new Vector<i32>(2);
  for (let i = 0; i < 10; i += 1) v.push(i);
  if (assertEqual(v.len, 10) != 0) return 1;
  v.insert(0, 100);
  if (assertEqual(v.get(0), 100) != 0) return 2;
  if (assertEqual(v.removeAt(0), 100) != 0) return 3;
  if (assertEqual(v.swapRemove(0), 0) != 0) return 4;
  if (assertEqual(v.get(0), 9) != 0) return 5;
  if (assertEqual(v.indexOf(5), 5) != 0) return 6;
  if (assertTrue(v.contains(3)) != 0) return 7;
  if (assertEqual(v.pop().unwrapOr(-1), 8) != 0) return 8;
  if (assertTrue(v.at(100).isNone()) != 0) return 9;
  v.reverse();
  if (assertEqual(v.get(0), 7) != 0) return 10;
  return 0;
}

export function test_deque(): i32 {
  arenaInit(16);
  let d: Deque<i32> = new Deque<i32>(2);
  for (let i = 0; i < 20; i += 1) d.pushBack(i);
  d.pushFront(-1);
  if (assertEqual(d.len, 21) != 0) return 1;
  if (assertEqual(d.popFront().unwrapOr(0), -1) != 0) return 2;
  if (assertEqual(d.popBack().unwrapOr(0), 19) != 0) return 3;
  if (assertEqual(d.get(3), 3) != 0) return 4;
  return 0;
}

export function test_int_map(): i32 {
  arenaInit(16);
  let m = new HashMap<i64, i32>(4);
  for (let i = 0; i < 200; i += 1) m.put(i as i64, i * 2);
  if (assertEqual(m.len, 200) != 0) return 1;
  if (assertEqual(m.getOr(77 as i64, -1), 154) != 0) return 2;
  if (assertTrue(m.remove(77 as i64)) != 0) return 3;
  if (assertFalse(m.contains(77 as i64)) != 0) return 4;
  m.put(77 as i64, 5);
  if (assertEqual(m.get(77 as i64).unwrapOr(0), 5) != 0) return 5;
  if (assertEqual(m.getOr(1000 as i64, -9), -9) != 0) return 6;
  return 0;
}

export function test_string_map(): i32 {
  arenaInit(16);
  let m = new HashMap<StringView, i32>(4);
  let a: StringView = StringView.fromCString("alpha" as usize);
  let b: StringView = StringView.fromCString("beta" as usize);
  m.put(a, 1);
  m.put(b, 2);
  for (let i = 0; i < 50; i += 1) m.put(StringView.new(("k" as usize) + 0, 1), i);
  if (assertEqual(m.get(a).unwrapOr(0), 1) != 0) return 1;
  if (assertEqual(m.getOr(StringView.fromCString("beta" as usize), 0), 2) != 0) return 2;
  if (assertFalse(m.contains(StringView.fromCString("gamma" as usize))) != 0) return 3;
  if (assertEqual(m.len, 3) != 0) return 4;
  return 0;
}

export function test_vector_sort_and_search(): i32 {
  arenaInit(16);
  let v: Vector<i32> = new Vector<i32>(4);
  let seed = 7;
  for (let i = 0; i < 50; i += 1) {
    seed = (seed * 31 + 11) % 101;
    v.push(seed);
  }
  sortVector(v);
  for (let k: isize = 1; k < v.len; k += 1) {
    if (v.get(k - 1) > v.get(k)) return 1;
  }
  let probe = v.get(20);
  if (v.get(binarySearchVector(v, probe)) != probe) return 2;
  if (assertEqual(binarySearchVector(v, -5), -1 as isize) != 0) return 3;
  let f: Vector<f64> = new Vector<f64>(2);
  f.push(2.5);
  f.push(-1.0);
  f.push(9.0);
  sortVector(f);
  if (assertEqual(f.get(0), -1.0) != 0) return 4;
  return 0;
}

export function test_sets(): i32 {
  arenaInit(16);
  let ints = new HashSet<i64>(4);
  if (assertTrue(ints.add(5 as i64)) != 0) return 1;
  if (assertFalse(ints.add(5 as i64)) != 0) return 2;
  ints.add(9 as i64);
  if (assertEqual(ints.len(), 2 as isize) != 0) return 3;
  if (assertTrue(ints.remove(5 as i64)) != 0) return 4;
  if (assertFalse(ints.contains(5 as i64)) != 0) return 5;
  let words = new HashSet<StringView>(4);
  if (assertTrue(words.add(StringView.fromCString("alpha" as usize))) != 0) return 6;
  if (assertFalse(words.add(StringView.fromCString("alpha" as usize))) != 0) return 7;
  if (assertTrue(words.contains(StringView.fromCString("alpha" as usize))) != 0) return 8;
  if (assertFalse(words.contains(StringView.fromCString("beta" as usize))) != 0) return 9;
  return 0;
}

struct PointKey {
  x: i32;
  y: i32;

  hash(): u64 {
    return ((this.x as u64) * (2654435761 as u64)) ^ ((this.y as u64) * (2246822519 as u64));
  }

  equals(other: PointKey): bool {
    return this.x == other.x && this.y == other.y;
  }
}

export function test_generic_hash_map_and_set(): i32 {
  arenaInit(16);
  let sm: HashMap<StringView, i32> = new HashMap<StringView, i32>(4);
  let k1: StringView = StringView.fromCString("one" as usize);
  let k2: StringView = StringView.fromCString("two" as usize);
  sm.put(k1, 1);
  sm.put(k2, 2);
  if (assertEqual(sm.getOr(StringView.fromCString("one" as usize), 0), 1) != 0) return 1;
  if (assertEqual(sm.get(k2).unwrapOr(0), 2) != 0) return 2;
  if (assertTrue(sm.remove(k1)) != 0) return 3;
  if (assertFalse(sm.contains(k1)) != 0) return 4;

  let pm: HashMap<PointKey, i32> = new HashMap<PointKey, i32>(4);
  for (let i = 0; i < 30; i += 1) {
    pm.put(PointKey { x: i, y: i * 2 }, i * 10);
  }
  if (assertEqual(pm.len, 30 as isize) != 0) return 5;
  if (assertEqual(pm.getOr(PointKey { x: 17, y: 34 }, -1), 170) != 0) return 6;
  if (assertFalse(pm.contains(PointKey { x: 17, y: 35 })) != 0) return 7;

  let ps: HashSet<PointKey> = new HashSet<PointKey>(4);
  if (assertTrue(ps.add(PointKey { x: 1, y: 2 })) != 0) return 8;
  if (assertFalse(ps.add(PointKey { x: 1, y: 2 })) != 0) return 9;
  if (assertTrue(ps.contains(PointKey { x: 1, y: 2 })) != 0) return 10;
  if (assertTrue(ps.remove(PointKey { x: 1, y: 2 })) != 0) return 11;
  if (assertFalse(ps.contains(PointKey { x: 1, y: 2 })) != 0) return 12;
  return 0;
}

export function test_sort_slice_and_for_in_vector(): i32 {
  arenaInit(16);
  let v = new Vector<i32>(8);
  v.push(40);
  v.push(10);
  v.push(30);
  v.push(20);
  sortSlice<i32>(v.data, v.len);
  if (assertEqual(binarySearch<i32>(v.data, v.len, 30), 2 as isize) != 0) return 1;
  if (assertEqual(binarySearch<i32>(v.data, v.len, 99), -1 as isize) != 0) return 2;
  let sum = 0;
  for (let x in v) {
    sum += x;
  }
  if (assertEqual(sum, 100) != 0) return 3;
  reverseSlice<i32>(v.data, v.len);
  if (assertEqual(v.get(0), 40) != 0) return 4;
  if (assertEqual(v.get(3), 10) != 0) return 5;
  return 0;
}
