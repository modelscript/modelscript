// SPDX-License-Identifier: AGPL-3.0-or-later
import { arenaInit } from "@modelscript/std/mem/arena";
import {
  rcAlloc,
  rcCollectCycles,
  rcCollectCyclesBudget,
  rcCycleVisitChild,
  rcRelease,
  rcRetain,
  rcSetCycleTracer,
  rcSetRawDtor,
  rcStrongCount,
} from "@modelscript/std/mem/rc";
import { assertEqual, assertTrue } from "@modelscript/std/test/assert";

// Each node stores a single `usize` payload pointing to its cycle partner/successor.
function traceSingleChild(ptr: usize): i32 {
  unsafe {
    let next = (ptr as usize*)[0];
    if (next != 0) {
      rcCycleVisitChild(next);
    }
  }
  return 0;
}

let gCycleDtorCount: i32 = 0;

function countNodeDtor(ptr: usize): i32 {
  gCycleDtorCount += 1;
  return 0;
}

function allocCyclicNode(): usize {
  let node = rcAlloc(sizeof(usize) as usize);
  if (node != 0) {
    unsafe {
      (node as usize*)[0] = 0;
    }
    rcSetCycleTracer(node, fnAddr(traceSingleChild) as usize);
    rcSetRawDtor(node, fnAddr(countNodeDtor) as usize);
  }
  return node;
}

function linkNode(src: usize, dst: usize): void {
  rcRetain(dst);
  unsafe {
    (src as usize*)[0] = dst;
  }
}

export function test_rc_cycle_unbounded_full_collect(): i32 {
  arenaInit(8);
  gCycleDtorCount = 0;

  // 600 disjoint 2-node cycles = 1,200 cyclic nodes (>4x old 256 cap).
  let numPairs: i32 = 600;
  let totalNodes = numPairs * 2;
  for (let i: i32 = 0; i < numPairs; i += 1) {
    let a = allocCyclicNode();
    let b = allocCyclicNode();
    if (assertTrue(a != 0 && b != 0) != 0) return 1;
    linkNode(a, b);
    linkNode(b, a);
    // Drop external references so only the internal cycle edges remain (strongCount == 1).
    rcRelease(a);
    rcRelease(b);
  }

  let collected = rcCollectCycles();
  if (assertEqual(collected, totalNodes) != 0) return 2;
  if (assertEqual(gCycleDtorCount, totalNodes) != 0) return 3;
  // Subsequent sweep finds nothing left.
  if (assertEqual(rcCollectCycles(), 0) != 0) return 4;
  return 0;
}

export function test_rc_cycle_unbounded_budget_sweep(): i32 {
  arenaInit(8);
  gCycleDtorCount = 0;

  // 550 disjoint 2-node cycles = 1,100 cyclic nodes collected in bounded batches of 64.
  let numPairs: i32 = 550;
  let totalNodes = numPairs * 2;
  for (let i: i32 = 0; i < numPairs; i += 1) {
    let a = allocCyclicNode();
    let b = allocCyclicNode();
    if (assertTrue(a != 0 && b != 0) != 0) return 1;
    linkNode(a, b);
    linkNode(b, a);
    rcRelease(a);
    rcRelease(b);
  }

  if (assertEqual(rcCollectCyclesBudget(0), 0) != 0) return 2;
  if (assertEqual(rcCollectCyclesBudget(-5), 0) != 0) return 3;

  let batches: i32 = 0;
  let processedTotal: i32 = 0;
  while (true) {
    let processed = rcCollectCyclesBudget(64);
    if (processed == 0) break;
    if (assertTrue(processed <= 64) != 0) return 4;
    processedTotal += processed;
    batches += 1;
    if (assertTrue(batches <= 64) != 0) return 5;
  }

  if (assertEqual(processedTotal, totalNodes) != 0) return 6;
  if (assertTrue(batches > 1) != 0) return 7;
  if (assertEqual(gCycleDtorCount, totalNodes) != 0) return 8;
  return 0;
}

export function test_rc_cycle_large_ring_and_live_survivor(): i32 {
  arenaInit(8);
  gCycleDtorCount = 0;

  // Build a 1,024-node single ring with one externally rooted node kept alive.
  let ringLen: i32 = 1024;
  let first = allocCyclicNode();
  if (assertTrue(first != 0) != 0) return 1;
  let prev = first;
  for (let i: i32 = 1; i < ringLen; i += 1) {
    let cur = allocCyclicNode();
    if (assertTrue(cur != 0) != 0) return 2;
    linkNode(prev, cur);
    rcRelease(cur);
    prev = cur;
  }
  linkNode(prev, first);

  // `first` still has an external strong reference, so the entire ring must survive!
  if (assertEqual(rcStrongCount(first), 2) != 0) return 3;
  // Trigger buffering of `first` by adding and dropping a temporary ref.
  rcRetain(first);
  rcRelease(first);
  let liveCollected = rcCollectCycles();
  if (assertEqual(liveCollected, 0) != 0) return 4;
  if (assertEqual(gCycleDtorCount, 0) != 0) return 5;
  if (assertEqual(rcStrongCount(first), 2) != 0) return 6;

  // Now drop the final external reference to `first`: the entire 1,024-node ring must be reclaimed.
  rcRelease(first);
  let deadCollected = rcCollectCycles();
  if (assertEqual(deadCollected, ringLen) != 0) return 7;
  if (assertEqual(gCycleDtorCount, ringLen) != 0) return 8;
  return 0;
}
