// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 10C: Generic BinaryHeap<T> (priority queue) & packed BitSet tests.
import { alloc, arenaAllocatedBytes, arenaInit } from "@modelscript/std/mem/arena";
import { BinaryHeap } from "@modelscript/std/coll/binary-heap";
import { BitSet } from "@modelscript/std/coll/bit-set";

struct EdgeNode {
  dist: i64;
  node: i32;
}

class BigClass {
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
      this.f7 == seed + 7 &&
      this.f15 == seed + 15;
  }
}

function cmpMinI64(a: i64, b: i64): i32 {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function cmpMaxI64(a: i64, b: i64): i32 {
  if (a > b) return -1;
  if (a < b) return 1;
  return 0;
}

function cmpEdgeNode(a: EdgeNode, b: EdgeNode): i32 {
  if (a.dist < b.dist) return -1;
  if (a.dist > b.dist) return 1;
  if (a.node < b.node) return -1;
  if (a.node > b.node) return 1;
  return 0;
}

function cmpBigClass(a: BigClass, b: BigClass): i32 {
  if (a.f0 < b.f0) return -1;
  if (a.f0 > b.f0) return 1;
  return 0;
}

export function test_binary_heap_i64_min_and_max(): i32 {
  arenaInit(8);
  let minH = new BinaryHeap<i64>(4, cmpMinI64);
  if (!minH.isEmpty() || minH.size() != 0) return 1;
  if (minH.peek() != null || minH.pop() != null) return 2;

  // Push unsorted values (forces reserve/growth beyond initial min cap 8).
  unsafe {
    let values = alloc(12 * 8) as i64*;
    values[0] = 42; values[1] = -7; values[2] = 19; values[3] = 0;
    values[4] = 100; values[5] = 3; values[6] = -25; values[7] = 19;
    values[8] = 8; values[9] = 1; values[10] = 77; values[11] = 12;
    for (let i: isize = 0; i < 12; i += 1) {
      minH.push(values[i]);
    }
    if (minH.isEmpty() || minH.size() != 12) return 3;
    if (minH.peek() != -25) return 4;

    // pushPop with smaller value returns the new value without modifying the heap.
    let pp1 = minH.pushPop(-100);
    if (pp1 != -100 || minH.size() != 12 || minH.peek() != -25) return 5;
    // pushPop with equal value returns the value and keeps heap size.
    let ppEq = minH.pushPop(-25);
    if (ppEq != -25 || minH.size() != 12 || minH.peek() != -25) return 6;
    // pushPop with larger value pops -25 and inserts 5.
    let pp2 = minH.pushPop(5);
    if (pp2 != -25 || minH.size() != 12 || minH.peek() != -7) return 7;

    // Pop all 12 items and verify strictly non-decreasing order.
    let expectedMin = alloc(12 * 8) as i64*;
    expectedMin[0] = -7; expectedMin[1] = 0; expectedMin[2] = 1; expectedMin[3] = 3;
    expectedMin[4] = 5; expectedMin[5] = 8; expectedMin[6] = 12; expectedMin[7] = 19;
    expectedMin[8] = 19; expectedMin[9] = 42; expectedMin[10] = 77; expectedMin[11] = 100;
    for (let i: isize = 0; i < 12; i += 1) {
      let p = minH.pop();
      if (p == null || p != expectedMin[i]) return 10 + (i as i32);
    }
    if (!minH.isEmpty() || minH.pop() != null) return 25;

    // pushPop on empty heap simply returns val and stays empty.
    if (minH.pushPop(999) != 999 || !minH.isEmpty()) return 26;

    // Max-heap via inverted comparator + heapifyFrom (Floyd bottom-up).
    let maxH = new BinaryHeap<i64>(2, cmpMaxI64);
    maxH.heapifyFrom(values, 12);
    if (maxH.size() != 12 || maxH.peek() != 100) return 27;
    let prev = maxH.pop();
    if (prev == null || prev != 100) return 28;
    let count: isize = 1;
    while (!maxH.isEmpty()) {
      let cur = maxH.pop();
      if (cur == null || cur > prev) return 29;
      prev = cur;
      count += 1;
    }
    if (count != 12 || prev != -25) return 30;

    // Clear and heapifyFrom empty count.
    maxH.push(11);
    maxH.clear();
    if (!maxH.isEmpty() || maxH.size() != 0) return 31;
    maxH.push(22);
    maxH.heapifyFrom(values, 0);
    if (!maxH.isEmpty() || maxH.size() != 0) return 32;
  }
  return 0;
}

export function test_binary_heap_edge_node_and_big_class(): i32 {
  arenaInit(16);
  // Dijkstra-style value struct min-heap.
  let pq = new BinaryHeap<EdgeNode>(8, cmpEdgeNode);
  pq.push(EdgeNode { dist: 15, node: 4 });
  pq.push(EdgeNode { dist: 3, node: 2 });
  pq.push(EdgeNode { dist: 10, node: 1 });
  pq.push(EdgeNode { dist: 3, node: 0 });
  pq.push(EdgeNode { dist: 0, node: 5 });
  pq.push(EdgeNode { dist: 10, node: 3 });

  let p0 = pq.pop();
  let p1 = pq.pop();
  let p2 = pq.pop();
  let p3 = pq.pop();
  let p4 = pq.pop();
  let p5 = pq.pop();
  if (p0 == null || p0.dist != 0 || p0.node != 5) return 1;
  if (p1 == null || p1.dist != 3 || p1.node != 0) return 2;
  if (p2 == null || p2.dist != 3 || p2.node != 2) return 3;
  if (p3 == null || p3.dist != 10 || p3.node != 1) return 4;
  if (p4 == null || p4.dist != 10 || p4.node != 3) return 5;
  if (p5 == null || p5.dist != 15 || p5.node != 4) return 6;
  if (!pq.isEmpty()) return 7;

  // BigClass compact 4-byte reference-slot sizing (NOT 100 * 128 = 12,800 bytes).
  if (sizeof(BigClass) != 128) return 10;
  let b0 = arenaAllocatedBytes();
  let bh = new BinaryHeap<BigClass>(100, cmpBigClass);
  let delta = arenaAllocatedBytes() - b0;
  if (delta < 400 || delta >= 600) return 11;

  let c30 = new BigClass(30);
  let c10 = new BigClass(10);
  let c50 = new BigClass(50);
  let c20 = new BigClass(20);
  bh.push(c30);
  bh.push(c10);
  bh.push(c50);
  bh.push(c20);
  let r0 = bh.pop();
  let r1 = bh.pop();
  let r2 = bh.pop();
  let r3 = bh.pop();
  if (r0 == null || !r0.check(10)) return 12;
  if (r1 == null || !r1.check(20)) return 13;
  if (r2 == null || !r2.check(30)) return 14;
  if (r3 == null || !r3.check(50)) return 15;
  return 0;
}

export function test_binary_heap_with_heap_zero_leak(): i32 {
  arenaInit(4);
  let cmp: (i64, i64) => i32 = cmpMinI64;
  // Warm up TLSF heap before checking zero arena & zero page growth.
  {
    let w = BinaryHeap<i64>.withHeap(8, cmp);
    for (let i: isize = 0; i < 40; i += 1) {
      w.push((40 - i) as i64);
    }
    w.free();
  }

  let beforeArena = arenaAllocatedBytes();
  let beforePages = memory.grow(0);
  let firstAddr: usize = 0;
  let reused = false;

  for (let iter: i32 = 0; iter < 50; iter += 1) {
    let h = BinaryHeap<i64>.withHeap(8, cmp);
    if (iter == 0) firstAddr = h as usize;
    else if ((h as usize) == firstAddr) reused = true;

    for (let k: isize = 39; k >= 0; k -= 1) {
      h.push((k + (iter as isize)) as i64);
    }
    if (h.size() != 40) return 1;
    let first = h.pop();
    if (first == null || first != (iter as i64)) return 2;
    let second = h.peek();
    if (second == null || second != ((iter + 1) as i64)) return 3;
    h.free();
  }

  if (!reused) return 5;
  if (arenaAllocatedBytes() != beforeArena) return 6;
  if (memory.grow(0) != beforePages) return 7;
  return 0;
}

@effects(no_alloc)
function runBitSetOpsKernel(a: BitSet, b: BitSet, c: BitSet, expected: BitSet): i32 {
  a.clearAll();
  b.clearAll();
  c.clearAll();
  expected.clearAll();

  if (a.countOnes() != 0 || a.nextSetBit(0) != -1) return 1;

  // Multi-word bits across 4 u64 words (0..255).
  a.set(0);
  a.set(63);
  a.set(64);
  a.set(127);
  a.set(192);
  a.set(255);
  // Out-of-bounds operations are safe no-ops / return false.
  a.set(-1);
  a.set(256);
  if (a.test(-1) || a.test(256)) return 2;
  if (a.countOnes() != 6) return 3;
  if (!a.test(0) || !a.test(63) || !a.test(64) || !a.test(127) || !a.test(192) || !a.test(255)) return 4;
  if (a.test(1) || a.test(62) || a.test(128) || a.test(191) || a.test(254)) return 5;

  // nextSetBit across word boundaries and skipping empty word 2 (128..191).
  if (a.nextSetBit(0) != 0) return 6;
  if (a.nextSetBit(1) != 63) return 7;
  if (a.nextSetBit(64) != 64) return 8;
  if (a.nextSetBit(65) != 127) return 9;
  if (a.nextSetBit(128) != 192) return 10;
  if (a.nextSetBit(193) != 255) return 11;
  if (a.nextSetBit(256) != -1) return 12;

  // clear & toggle.
  a.clear(63);
  if (a.test(63) || a.countOnes() != 5) return 13;
  a.toggle(63);
  a.toggle(100);
  a.toggle(100);
  if (!a.test(63) || a.test(100) || a.countOnes() != 6) return 14;

  // Set b = {63, 128, 192, 200}.
  b.set(63);
  b.set(128);
  b.set(192);
  b.set(200);

  // Union: {0, 63, 64, 127, 128, 192, 200, 255}
  c.unionInPlace(a);
  c.unionInPlace(b);
  expected.set(0); expected.set(63); expected.set(64); expected.set(127);
  expected.set(128); expected.set(192); expected.set(200); expected.set(255);
  if (c.countOnes() != 8 || !c.equals(expected)) return 15;

  // Intersect: c & b == {63, 128, 192, 200}
  c.intersectInPlace(b);
  if (!c.equals(b) || c.countOnes() != 4) return 16;

  // Difference: a - b == {0, 64, 127, 255}
  c.clearAll();
  c.unionInPlace(a);
  c.differenceInPlace(b);
  expected.clearAll();
  expected.set(0); expected.set(64); expected.set(127); expected.set(255);
  if (c.countOnes() != 4 || !c.equals(expected)) return 17;
  if (c.equals(a) || c.equals(b)) return 18;

  // setAll & clearAll on full 256-bit set.
  a.setAll();
  if (a.countOnes() != 256 || !a.test(0) || !a.test(255)) return 19;
  a.clearAll();
  if (a.countOnes() != 0 || a.nextSetBit(0) != -1) return 20;
  return 0;
}

export function test_bitset_ops_and_no_alloc(): i32 {
  arenaInit(8);
  let a = new BitSet(256);
  let b = new BitSet(256);
  let c = new BitSet(256);
  let expected = new BitSet(256);

  // Also check non-multiple-of-64 capacity masking on setAll().
  let odd = new BitSet(100);
  odd.setAll();
  if (odd.countOnes() != 100 || !odd.test(99) || odd.test(100)) return 50;
  if (odd.nextSetBit(99) != 99 || odd.nextSetBit(100) != -1) return 51;

  // Verify 0 arena bytes allocated during @effects(no_alloc) bitset operations.
  let m0 = arenaAllocatedBytes();
  let rc = runBitSetOpsKernel(a, b, c, expected);
  let m1 = arenaAllocatedBytes();
  if (rc != 0) return rc;
  if (m1 != m0) return 99;
  return 0;
}

export function test_bitset_with_heap_zero_leak(): i32 {
  arenaInit(4);
  // Warm up TLSF heap before checking zero arena & zero page growth.
  {
    let w = BitSet.withHeap(256);
    w.set(17);
    w.set(200);
    w.free();
  }

  let beforeArena = arenaAllocatedBytes();
  let beforePages = memory.grow(0);
  let firstAddr: usize = 0;
  let reused = false;

  for (let iter: i32 = 0; iter < 50; iter += 1) {
    let bs = BitSet.withHeap(256);
    if (iter == 0) firstAddr = bs as usize;
    else if ((bs as usize) == firstAddr) reused = true;

    let bitA: isize = (iter as isize) * 3;
    let bitB: isize = 255 - (iter as isize);
    bs.set(bitA);
    bs.set(bitB);
    bs.set(128);
    if (!bs.test(bitA) || !bs.test(bitB) || !bs.test(128)) return 1;
    let expectedCount: isize = 3;
    if (bitA == bitB) expectedCount -= 1;
    if (bitA == 128 || bitB == 128) expectedCount -= 1;
    if (bs.countOnes() != expectedCount) return 2;
    bs.free();
  }

  if (!reused) return 4;
  if (arenaAllocatedBytes() != beforeArena) return 5;
  if (memory.grow(0) != beforePages) return 6;
  return 0;
}
