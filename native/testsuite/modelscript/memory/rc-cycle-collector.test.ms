// SPDX-License-Identifier: AGPL-3.0-or-later
// Verifies Bacon-Rajan 3-phase trial-deletion cycle collection (`rcSetCycleTracer` + `rcCollectCycles`):
//   1. Unreachable 2-node reference cycle (`a <-> b`) is reclaimed and `@closes` hooks run.
//   2. Reachable 2-node cycle (external root still held) is preserved with intact strongCount.
import {
  rcAlloc,
  rcCollectCycles,
  rcCycleVisitChild,
  rcRelease,
  rcRetain,
  rcSetCycleTracer,
  rcSetRawDtor,
  rcStrongCount,
} from "@modelscript/std/mem/rc";

let gCyclesClosed: i32 = 0;

class CycleNode {
  id: i32;
  peer: CycleNode?;
}

function traceCycleNode(ptr: usize): i32 {
  unsafe {
    let n = ptr as CycleNode;
    if (n.peer != null) {
      rcCycleVisitChild(n.peer as usize);
    }
  }
  return 0;
}

function closeCycleNode(ptr: usize): i32 {
  unsafe {
    let n = ptr as CycleNode;
    gCyclesClosed += n.id;
  }
  return 0;
}

function makeNode(id: i32): CycleNode {
  let raw = rcAlloc(sizeof(CycleNode) as usize);
  unsafe {
    let n = raw as CycleNode;
    n.id = id;
    n.peer = null;
    rcSetRawDtor(raw, fnAddr(closeCycleNode) as usize);
    rcSetCycleTracer(raw, fnAddr(traceCycleNode) as usize);
    return n;
  }
}

export function test_rc_cycle_collector(): i32 {
  gCyclesClosed = 0;

  // 1. Create an unreachable 2-node cycle: a <-> b
  let a = makeNode(10);
  let b = makeNode(20);
  a.peer = b;
  rcRetain(b as usize);
  b.peer = a;
  rcRetain(a as usize);

  // Drop external references; both nodes still have strongCount == 1 from each other.
  rcRelease(a as usize);
  rcRelease(b as usize);
  if (gCyclesClosed != 0) return 1;

  // Trial-deletion reclaims both nodes and runs their cleanup hooks!
  let collected = rcCollectCycles();
  if (collected != 2) return 2;
  if (gCyclesClosed != 30) return 3;

  // 2. Create a LIVE 2-node cycle where `c` is still rooted externally
  let c = makeNode(100);
  let d = makeNode(200);
  c.peer = d;
  rcRetain(d as usize);
  d.peer = c;
  rcRetain(c as usize);

  // Drop only `d`'s external reference (`c` is still alive with strongCount == 2)
  rcRelease(d as usize);
  let collectedLive = rcCollectCycles();
  if (collectedLive != 0) return 4;
  if (rcStrongCount(c as usize) != 2) return 5;
  if (gCyclesClosed != 30) return 6;

  // Now drop `c`'s external reference and collect the now-dead cycle
  rcRelease(c as usize);
  let collectedDead = rcCollectCycles();
  if (collectedDead != 2) return 7;
  if (gCyclesClosed != 330) return 8;

  return 0;
}
