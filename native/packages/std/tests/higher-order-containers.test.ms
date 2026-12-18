// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { Deque, HashMap, HashSet } from "@modelscript/std/coll";
import { assertEqual, assertFalse, assertTrue } from "@modelscript/std/test/assert";

export function test_deque_higher_order(): i32 {
  arenaInit(16);
  let empty = new Deque<i32>(4);
  let emptyCalls = 0;
  empty.forEach((_x: i32) => {
    emptyCalls += 1;
  });
  if (assertEqual(emptyCalls, 0) != 0) return 21;
  if (assertFalse(empty.any((x: i32) => x == 0)) != 0) return 1;
  if (assertTrue(empty.all((x: i32) => x == 0)) != 0) return 2;
  let emptyFiltered = empty.filter((x: i32) => x > 0);
  if (assertEqual(emptyFiltered.len, 0 as isize) != 0) return 3;

  // Also test pushFront wrap-around from head=0 -> head=cap-1
  let frontWrap = new Deque<i32>(8);
  frontWrap.pushFront(20);
  frontWrap.pushFront(10);
  frontWrap.pushBack(30);
  let fwSum = 0;
  let fwOrder = 10;
  let fwOk = true;
  frontWrap.forEach((x: i32) => {
    if (x != fwOrder) fwOk = false;
    fwOrder += 10;
    fwSum += x;
  });
  if (assertTrue(fwOk) != 0) return 22;
  if (assertEqual(fwSum, 60) != 0) return 23;

  // Trigger circular wrap-around (default min cap is 8):
  // pushBack 6 items [0..5], popFront 4 -> head=4, len=2 ([4, 5]),
  // pushBack 4 -> wraps past cap=8 ([4, 5, 6, 7, 8, 9]),
  // pushFront 1 -> head=3 ([3, 4, 5, 6, 7, 8, 9]),
  // popFront 1 -> head=4 ([4, 5, 6, 7, 8, 9]),
  // pushBack 1 -> wraps ([4, 5, 6, 7, 8, 9, 10]).
  let d = new Deque<i32>(8);
  for (let i = 0; i < 6; i += 1) d.pushBack(i);
  for (let i = 0; i < 4; i += 1) {
    if (d.popFront().isNone()) return 4;
  }
  for (let i = 6; i < 10; i += 1) d.pushBack(i);
  d.pushFront(3);
  if (assertEqual(d.popFront().unwrapOr(-1), 3) != 0) return 5;
  d.pushBack(10);
  // Logical sequence is [4, 5, 6, 7, 8, 9, 10], head=4, len=7, cap=8 (wrapped).
  if (assertEqual(d.len, 7 as isize) != 0) return 6;
  if (assertEqual(d.cap, 8 as isize) != 0) return 7;

  // forEach with mutable capture verifying front-to-back order
  let sum = 0;
  let expected = 4;
  let orderOk = true;
  d.forEach((x: i32) => {
    if (x != expected) orderOk = false;
    expected += 1;
    sum += x;
  });
  if (assertTrue(orderOk) != 0) return 8;
  if (assertEqual(sum, 49) != 0) return 9;

  // filter preserves front-to-back order on wrapped deque
  let evens = d.filter((x: i32) => x % 2 == 0);
  if (assertEqual(evens.len, 4 as isize) != 0) return 10;
  if (assertEqual(evens.get(0), 4) != 0) return 11;
  if (assertEqual(evens.get(1), 6) != 0) return 12;
  if (assertEqual(evens.get(2), 8) != 0) return 13;
  if (assertEqual(evens.get(3), 10) != 0) return 14;

  // any / all including short-circuiting verification
  let anyCalls = 0;
  let found = d.any((x: i32) => {
    anyCalls += 1;
    return x == 6;
  });
  if (assertTrue(found) != 0) return 15;
  if (assertEqual(anyCalls, 3) != 0) return 16;
  if (assertFalse(d.any((x: i32) => x > 100)) != 0) return 17;

  if (assertTrue(d.all((x: i32) => x >= 4)) != 0) return 18;
  let allCalls = 0;
  let allUnder8 = d.all((x: i32) => {
    allCalls += 1;
    return x < 8;
  });
  if (assertFalse(allUnder8) != 0) return 19;
  if (assertEqual(allCalls, 5) != 0) return 20;

  return 0;
}

export function test_hash_map_higher_order(): i32 {
  arenaInit(16);
  let empty = new HashMap<i32, i32>(4);
  let emptyCalls = 0;
  empty.forEach((_k: i32, _v: i32) => {
    emptyCalls += 1;
  });
  if (assertEqual(emptyCalls, 0) != 0) return 20;
  if (assertFalse(empty.any((k: i32, v: i32) => k == 0 && v == 0)) != 0) return 1;
  if (assertTrue(empty.all((k: i32, v: i32) => k > 0 && v > 0)) != 0) return 2;
  let emptyFiltered = empty.filter((k: i32, v: i32) => k > 0);
  if (assertEqual(emptyFiltered.len, 0 as isize) != 0) return 3;

  let m = new HashMap<i32, i32>(4);
  m.put(1, 10);
  m.put(2, 20);
  m.put(3, 30);
  m.put(4, 40);
  m.put(5, 50);
  // Remove one entry so a tombstone slot exists
  if (assertTrue(m.remove(3)) != 0) return 4;

  let keySum = 0;
  let valSum = 0;
  let count = 0;
  m.forEach((k: i32, v: i32) => {
    keySum += k;
    valSum += v;
    count += 1;
  });
  if (assertEqual(count, 4) != 0) return 5;
  if (assertEqual(keySum, 12) != 0) return 6;
  if (assertEqual(valSum, 120) != 0) return 7;

  let filtered = m.filter((k: i32, v: i32) => v >= 25 && k != 4);
  if (assertEqual(filtered.len, 1 as isize) != 0) return 8;
  if (assertEqual(filtered.getOr(5, -1), 50) != 0) return 9;
  if (assertFalse(filtered.contains(1)) != 0) return 10;
  if (assertFalse(filtered.contains(3)) != 0) return 11;
  if (assertFalse(filtered.contains(4)) != 0) return 12;

  let anyCalls = 0;
  let has20 = m.any((k: i32, v: i32) => {
    anyCalls += 1;
    return k == 2 && v == 20;
  });
  if (assertTrue(has20) != 0) return 13;
  if (assertTrue(anyCalls <= 4) != 0) return 14;
  let anyMissCalls = 0;
  if (assertFalse(m.any((k: i32, v: i32) => {
    anyMissCalls += 1;
    return k == 3 || v == 999;
  })) != 0) return 15;
  if (assertEqual(anyMissCalls, 4) != 0) return 21;

  let allHitCalls = 0;
  if (assertTrue(m.all((k: i32, v: i32) => {
    allHitCalls += 1;
    return v == k * 10;
  })) != 0) return 16;
  if (assertEqual(allHitCalls, 4) != 0) return 22;
  let allCalls = 0;
  let allSmall = m.all((_k: i32, v: i32) => {
    allCalls += 1;
    return v < 40;
  });
  if (assertFalse(allSmall) != 0) return 17;
  if (assertTrue(allCalls <= 4) != 0) return 18;

  // Verify alloc import also works if needed
  let buf = alloc(16);
  if (buf == (0 as usize)) return 19;

  return 0;
}

export function test_hash_set_higher_order(): i32 {
  arenaInit(16);
  let empty = new HashSet<i32>(4);
  let emptyCalls = 0;
  empty.forEach((_k: i32) => {
    emptyCalls += 1;
  });
  if (assertEqual(emptyCalls, 0) != 0) return 17;
  if (assertFalse(empty.any((k: i32) => k == 0)) != 0) return 1;
  if (assertTrue(empty.all((k: i32) => k > 0)) != 0) return 2;
  let emptyFiltered = empty.filter((k: i32) => k > 0);
  if (assertEqual(emptyFiltered.len(), 0 as isize) != 0) return 3;

  let s = new HashSet<i32>(4);
  s.add(2);
  s.add(4);
  s.add(5);
  s.add(6);
  s.add(8);
  // Remove 5 so a tombstone slot exists
  if (assertTrue(s.remove(5)) != 0) return 4;

  let sum = 0;
  let count = 0;
  s.forEach((k: i32) => {
    sum += k;
    count += 1;
  });
  if (assertEqual(count, 4) != 0) return 5;
  if (assertEqual(sum, 20) != 0) return 6;

  let big = s.filter((k: i32) => k >= 6);
  if (assertEqual(big.len(), 2 as isize) != 0) return 7;
  if (assertTrue(big.contains(6)) != 0) return 8;
  if (assertTrue(big.contains(8)) != 0) return 9;
  if (assertFalse(big.contains(2)) != 0) return 10;
  if (assertFalse(big.contains(5)) != 0) return 11;

  if (assertTrue(s.any((k: i32) => k == 8)) != 0) return 12;
  let anyMissCalls = 0;
  if (assertFalse(s.any((k: i32) => {
    anyMissCalls += 1;
    return k == 5 || k == 99;
  })) != 0) return 13;
  if (assertEqual(anyMissCalls, 4) != 0) return 18;

  let allHitCalls = 0;
  if (assertTrue(s.all((k: i32) => {
    allHitCalls += 1;
    return k % 2 == 0;
  })) != 0) return 14;
  if (assertEqual(allHitCalls, 4) != 0) return 19;
  let allCalls = 0;
  let allUnder6 = s.all((k: i32) => {
    allCalls += 1;
    return k < 6;
  });
  if (assertFalse(allUnder6) != 0) return 15;
  if (assertTrue(allCalls <= 4) != 0) return 16;

  return 0;
}

export function test_deque_for_in(): i32 {
  arenaInit(16);
  let d = new Deque<i32>(8);
  for (let i = 0; i < 6; i += 1) d.pushBack(i);
  for (let i = 0; i < 4; i += 1) {
    if (d.popFront().isNone()) return 1;
  }
  for (let i = 6; i < 11; i += 1) d.pushBack(i);
  // Logical wrapped sequence: [4, 5, 6, 7, 8, 9, 10]
  let expected = 4;
  let sum = 0;
  for (let x in d) {
    if (assertEqual(x, expected) != 0) return 2;
    expected += 1;
    sum += x;
  }
  if (assertEqual(expected, 11) != 0) return 3;
  if (assertEqual(sum, 49) != 0) return 4;
  return 0;
}

export function test_deque_map_fold(): i32 {
  arenaInit(16);
  let empty = new Deque<i32>(4);
  let emptyMapped = empty.map<f64>((x: i32) => (x as f64) * 2.0);
  if (assertEqual(emptyMapped.len, 0 as isize) != 0) return 1;
  let emptyFold = empty.fold<i32>(42, (acc: i32, x: i32) => acc + x);
  if (assertEqual(emptyFold, 42) != 0) return 2;

  // Wrapped deque: [4, 5, 6, 7, 8, 9, 10]
  let d = new Deque<i32>(8);
  for (let i = 0; i < 6; i += 1) d.pushBack(i);
  for (let i = 0; i < 4; i += 1) {
    if (d.popFront().isNone()) return 3;
  }
  for (let i = 6; i < 11; i += 1) d.pushBack(i);

  let bias = 1;
  let scaled = d.map<f64>((x: i32) => ((x + bias) as f64) * 0.5);
  if (assertEqual(scaled.len, 7 as isize) != 0) return 4;
  if (assertEqual(scaled.get(0), 2.5) != 0) return 5;
  if (assertEqual(scaled.get(6), 5.5) != 0) return 6;

  let foldedF = scaled.fold<f64>(0.0, (acc: f64, x: f64) => acc + x);
  // [2.5, 3.0, 3.5, 4.0, 4.5, 5.0, 5.5] -> sum = 28.0
  if (assertEqual(foldedF, 28.0) != 0) return 7;

  // Chained map -> filter -> fold preserving order
  let weighted = d
    .map<i32>((x: i32) => x * 2)
    .filter((x: i32) => x >= 14)
    .fold<i32>(1, (acc: i32, x: i32) => acc * 10 + (x - 10));
  // [14, 16, 18, 20] -> (((1*10+4)*10+6)*10+8)*10+10 = 14690
  if (assertEqual(weighted, 14690) != 0) return 8;

  return 0;
}

export function test_hash_set_for_in(): i32 {
  arenaInit(16);
  let empty = new HashSet<i32>(4);
  let emptyCount = 0;
  for (let k in empty) {
    emptyCount += 1;
  }
  if (assertEqual(emptyCount, 0) != 0) return 1;

  let s = new HashSet<i32>(4);
  s.add(3);
  s.add(6);
  s.add(9);
  s.add(12);
  s.add(15);
  if (assertTrue(s.remove(9)) != 0) return 2;

  let count = 0;
  let sum = 0;
  for (let k in s) {
    if (k == 9) return 3;
    count += 1;
    sum += k;
  }
  if (assertEqual(count, 4) != 0) return 4;
  if (assertEqual(sum, 36) != 0) return 5;

  // Verify continue works inside HashSet for..in
  let evenSum = 0;
  for (let k in s) {
    if (k % 2 != 0) continue;
    evenSum += k;
  }
  if (assertEqual(evenSum, 18) != 0) return 6;

  return 0;
}

export function test_loop_cond_closures(): i32 {
  arenaInit(16);
  let limit = 5;
  let whileCalls = 0;
  let whilePred = (x: i32) => {
    whileCalls += 1;
    return x < limit;
  };
  let wi = 0;
  let wSum = 0;
  while (whilePred(wi)) {
    wSum += wi;
    wi += 1;
  }
  if (assertEqual(wi, 5) != 0) return 1;
  if (assertEqual(wSum, 10) != 0) return 2;
  if (assertEqual(whileCalls, 6) != 0) return 3;

  let forCalls = 0;
  let forPred = (x: i32) => {
    forCalls += 1;
    return x < limit;
  };
  let fi = 0;
  let fSum = 0;
  for (; forPred(fi); fi += 1) {
    fSum += fi;
  }
  if (assertEqual(fi, 5) != 0) return 4;
  if (assertEqual(fSum, 10) != 0) return 5;
  if (assertEqual(forCalls, 6) != 0) return 6;

  // Closure in for-init, for-cond, and for-step
  let stepCalls = 0;
  let makeStart = () => 1;
  let nextStep = (x: i32) => {
    stepCalls += 1;
    return x + 2;
  };
  let oddSum = 0;
  for (let k = makeStart(); forPred(k); k = nextStep(k)) {
    oddSum += k;
  }
  // k = 1, 3 -> oddSum = 4; forPred called for 1, 3, 5 (3 more calls => 9)
  if (assertEqual(oddSum, 4) != 0) return 7;
  if (assertEqual(stepCalls, 2) != 0) return 8;
  if (assertEqual(forCalls, 9) != 0) return 9;

  return 0;
}
