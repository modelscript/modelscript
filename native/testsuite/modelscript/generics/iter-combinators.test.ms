// SPDX-License-Identifier: AGPL-3.0-or-later
import { Iterator } from "@modelscript/std/core/iter";
import {
  Deque,
  EnumerateItem,
  EnumerateIter,
  FilterIter,
  HashMap,
  HashMapEntry,
  HashMapIter,
  MapIter,
  SkipIter,
  TakeIter,
  Vector,
  VectorIter,
  ZipItem,
  ZipIter,
  allIter,
  anyIter,
  collectVector,
  countIter,
  findIter,
  foldIter,
} from "@modelscript/std/coll";

class SeqIter implements Iterator<i32> {
  cur: i32;
  end: i32;

  constructor(start: i32, end: i32) {
    this.cur = start;
    this.end = end;
  }

  next(): i32? {
    if (this.cur >= this.end) return null;
    let v = this.cur;
    this.cur += 1;
    return v;
  }
}

export function test_map_filter_take_skip(): i32 {
  // 0, 1, 2, 3, 4, 5, 6, 7, 8, 9
  // skip 1 -> 1..9
  // filter even -> 2, 4, 6, 8
  // map *10 -> 20, 40, 60, 80
  // take 3 -> 20, 40, 60
  let skipped = new SkipIter<SeqIter, i32>(new SeqIter(0, 10), 1);
  let evens = new FilterIter<SkipIter<SeqIter, i32>, i32>(skipped, (x: i32): bool => x % 2 == 0);
  let scaled = new MapIter<FilterIter<SkipIter<SeqIter, i32>, i32>, i32, i32>(evens, (x: i32): i32 => x * 10);
  let taken = new TakeIter<MapIter<FilterIter<SkipIter<SeqIter, i32>, i32>, i32, i32>, i32>(scaled, 3);

  let out = collectVector<TakeIter<MapIter<FilterIter<SkipIter<SeqIter, i32>, i32>, i32, i32>, i32>, i32>(taken);
  if (out.len != 3) return 1;
  if (out.get(0) != 20) return 2;
  if (out.get(1) != 40) return 3;
  if (out.get(2) != 60) return 4;

  // Verify zero elements survive FilterIter + MapIter + for..in
  let v = new Vector<i32>(4);
  v.push(0);
  v.push(1);
  v.push(0);
  v.push(2);
  let zeros = new FilterIter<VectorIter<i32>, i32>(v.iter(), (x: i32): bool => x == 0);
  let zCount = 0;
  let zSum = 0;
  for (let z in zeros) {
    zCount += 1;
    zSum += z;
  }
  if (zCount != 2 || zSum != 0) return 5;

  return 0;
}

export function test_enumerate_and_zip(): i32 {
  let v = new Vector<i32>(4);
  v.push(10);
  v.push(20);
  v.push(30);

  let en = new EnumerateIter<VectorIter<i32>, i32>(v.iter());
  let idxSum: isize = 0;
  let valSum = 0;
  for (let item in en) {
    idxSum += item.index;
    valSum += item.value;
  }
  if (idxSum != 3 || valSum != 60) return 1;

  let d = new Deque<i32>(4);
  d.pushBack(1);
  d.pushBack(2);
  let zipped = new ZipIter<SeqIter, SeqIter, i32, i32>(new SeqIter(10, 15), new SeqIter(1, 3));
  let zOut = collectVector<ZipIter<SeqIter, SeqIter, i32, i32>, ZipItem<i32, i32>>(zipped);
  if (zOut.len != 2) return 2;
  let p0 = zOut.get(0);
  let p1 = zOut.get(1);
  if (p0.first != 10 || p0.second != 1) return 3;
  if (p1.first != 11 || p1.second != 2) return 4;

  return 0;
}

export function test_terminal_sinks(): i32 {
  let total = foldIter<SeqIter, i32, i32>(new SeqIter(1, 6), 0, (acc: i32, x: i32): i32 => acc + x);
  if (total != 15) return 1;

  let n = countIter<SeqIter>(new SeqIter(0, 7));
  if (n != 7) return 2;

  if (!anyIter<SeqIter, i32>(new SeqIter(0, 5), (x: i32): bool => x == 0)) return 3;
  if (anyIter<SeqIter, i32>(new SeqIter(1, 5), (x: i32): bool => x == 9)) return 4;

  if (!allIter<SeqIter, i32>(new SeqIter(0, 5), (x: i32): bool => x >= 0)) return 5;
  if (allIter<SeqIter, i32>(new SeqIter(0, 5), (x: i32): bool => x < 4)) return 6;

  let found0 = findIter<SeqIter, i32>(new SeqIter(0, 5), (x: i32): bool => x == 0);
  if (found0 == null || found0 != 0) return 7;

  let foundNone = findIter<SeqIter, i32>(new SeqIter(0, 5), (x: i32): bool => x == 99);
  if (foundNone != null) return 8;

  // Test Skip past end & Take 0
  if (countIter<SkipIter<SeqIter, i32>>(new SkipIter<SeqIter, i32>(new SeqIter(0, 3), 10)) != 0) return 9;
  if (countIter<TakeIter<SeqIter, i32>>(new TakeIter<SeqIter, i32>(new SeqIter(0, 5), 0)) != 0) return 10;

  return 0;
}

function callWithEntry(e: HashMapEntry<i32, i32>): i32 {
  return e.value;
}

export function test_iter_ops_over_hashmap(): i32 {
  let m = new HashMap<i32, i32>(8);
  m.put(1, 10);
  m.put(2, 20);
  m.put(3, 30);

  let valSum = foldIter(m.valuesIter(), 0, (acc: i32, v: i32): i32 => acc + v);
  if (valSum != 60) return 1;

  let keyCount = countIter(m.keysIter());
  if (keyCount != 3) return 2;

  // Test direct call vs closure call with HashMapEntry
  let itRaw = m.iter();
  let cRaw = 0;
  let sRaw = 0;
  while (true) {
    let e = itRaw.next();
    if (e == null) break;
    cRaw += 1;
    sRaw += callWithEntry(e);
  }
  if (cRaw != 3 || sRaw != 60) return 20 + sRaw;

  let itRaw2 = m.iter();
  let getVal = (e: HashMapEntry<i32, i32>): i32 => e.value;
  let sCl = 0;
  while (true) {
    let e = itRaw2.next();
    if (e == null) break;
    sCl += getVal(e);
  }
  if (sCl != 60) return 30 + sCl;

  // Test generic TakeIter & EnumerateIter over HashMapEntry (non-closure adapters)
  let tkEntries = new TakeIter<HashMapIter<i32, i32>, HashMapEntry<i32, i32>>(m.iter(), 2);
  let enEntries = new EnumerateIter<TakeIter<HashMapIter<i32, i32>, HashMapEntry<i32, i32>>, HashMapEntry<i32, i32>>(tkEntries);
  let enSum = 0;
  let enIdx: isize = 0;
  for (let en in enEntries) {
    enIdx += en.index;
    enSum += en.value.value;
  }
  if (enIdx != 1 || enSum <= 0) return 40;

  return 0;
}
