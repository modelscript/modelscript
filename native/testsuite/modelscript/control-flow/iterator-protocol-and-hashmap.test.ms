// SPDX-License-Identifier: AGPL-3.0-or-later
import { Iterable, Iterator } from "@modelscript/std/core/iter";
import { HashMap, HashSet } from "@modelscript/std/coll";

class CounterIter implements Iterator<i32> {
  cur: i32;
  end: i32;

  constructor(start: i32, end: i32) {
    this.cur = start;
    this.end = end;
  }

  hasNext(): bool {
    return this.cur < this.end;
  }

  next(): i32 {
    let v = this.cur;
    this.cur += 1;
    return v;
  }
}

class RangeIterable implements Iterable<i32, CounterIter> {
  start: i32;
  end: i32;

  constructor(start: i32, end: i32) {
    this.start = start;
    this.end = end;
  }

  iter(): CounterIter {
    return new CounterIter(this.start, this.end);
  }
}

export function test_hashmap_for_in(): i32 {
  let m = new HashMap<i32, i32>(8);
  m.put(1, 10);
  m.put(2, 20);
  m.put(3, 30);

  // 1. Entry iteration
  let keySum1 = 0;
  let valSum1 = 0;
  for (let entry in m) {
    keySum1 += entry.key;
    valSum1 += entry.value;
  }
  if (keySum1 != 6 || valSum1 != 60) return 1;

  // 2. Struct destructuring
  let keySum2 = 0;
  let valSum2 = 0;
  for (let HashMapEntry { key, value } in m) {
    keySum2 += key;
    valSum2 += value;
  }
  if (keySum2 != 6 || valSum2 != 60) return 2;

  // 3. Tuple destructuring
  let keySum3 = 0;
  let valSum3 = 0;
  for (let (k, v) in m) {
    keySum3 += k;
    valSum3 += v;
  }
  if (keySum3 != 6 || valSum3 != 60) return 3;

  // 4. keysIter()
  let keySum4 = 0;
  for (let k in m.keysIter()) {
    keySum4 += k;
  }
  if (keySum4 != 6) return 4;

  // 5. valuesIter()
  let valSum5 = 0;
  for (let v in m.valuesIter()) {
    valSum5 += v;
  }
  if (valSum5 != 60) return 5;

  return 0;
}

export function test_hashset_for_in_and_iter(): i32 {
  let s = new HashSet<i32>(8);
  s.add(5);
  s.add(10);
  s.add(15);

  let sum1 = 0;
  for (let k in s) {
    sum1 += k;
  }
  if (sum1 != 30) return 1;

  let sum2 = 0;
  for (let k in s.iter()) {
    sum2 += k;
  }
  if (sum2 != 30) return 2;

  return 0;
}

export function test_custom_iterator_and_iterable(): i32 {
  let it = new CounterIter(1, 5); // 1, 2, 3, 4
  let sum1 = 0;
  for (let x in it) {
    sum1 += x;
  }
  if (sum1 != 10) return 1;

  let rng = new RangeIterable(10, 14); // 10, 11, 12, 13
  let sum2 = 0;
  for (let x in rng) {
    sum2 += x;
  }
  if (sum2 != 46) return 2;

  return 0;
}
