// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --alloc-fallback=rc-cycle
// Verifies compiler-synthesized `__rc_trace_<Type>` + automatic `rcSetCycleTracer` registration
// under `--alloc-fallback=rc-cycle` (zero manual tracer boilerplate!).
import {
  rcAlloc,
  rcCollectCycles,
  rcCycleVisitChild,
  rcRelease,
  rcRetain,
  rcSetCycleTracer,
  rcSetRawDtor,
} from "@modelscript/std/mem/rc";

let gAutoClosed: i32 = 0;

class AutoNode {
  id: i32;
  peer: AutoNode?;

  constructor(id: i32) {
    this.id = id;
    this.peer = null;
  }

  @closes
  close(): void {
    gAutoClosed += this.id;
  }
}

function makeCyclicPair(): AutoNode {
  let a = new AutoNode(11);
  let b = new AutoNode(22);
  a.peer = b;
  b.peer = a;
  return a;
}

function buildDeadCycle(): void {
  let root = makeCyclicPair();
  rcRelease(root as usize);
}

export function test_rc_cycle_auto_tracer(): i32 {
  // Keep runtime helpers linked for compiler synthesis
  rcRetain(0);
  rcRelease(0);
  rcSetCycleTracer(0, 0);
  rcCycleVisitChild(0);
  rcSetRawDtor(0, 0);
  if (rcAlloc(0) == 1) return 99;

  gAutoClosed = 0;
  buildDeadCycle();
  if (gAutoClosed != 0) return 1;

  // Compiler auto-synthesized `__rc_trace_AutoNode` and registered it on `a` and `b`!
  let collected = rcCollectCycles();
  if (collected != 2) return 2;
  if (gAutoClosed != 33) return 3;
  return 0;
}
