// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --test-force-rung6
// Verifies seamless Rung 6 GC compilation & execution (via hidden `--test-force-rung6` flag):
//   - `@alloc(Stack)` / `@alloc(Heap)` annotations become advisory no-ops (no placement errors).
//   - `Closeable` still runs deterministically on scope exit.
//   - `new Type { ... }` and constructors work identically without source changes.
import { Closeable } from "@modelscript/std/core/closeable";
import { alloc } from "@modelscript/std/mem/arena";

let gGcClosed: i32 = 0;

class GcHandle implements Closeable {
  id: i32;

  close(): void {
    gGcClosed += this.id;
  }
}

class GcNode {
  val: i32;
  next: GcNode?;

  constructor(val: i32) {
    this.val = val;
    this.next = null;
  }
}

function makeEscapingWithAdvisoryAlloc(v: i32): GcNode {
  // Under Rung 6 (`--test-force-rung6`), advisory placement upgrades cleanly.
  @alloc(Stack) let n = new GcNode(v);
  return n;
}

export function test_memory_gc_mode(): i32 {
  gGcClosed = 0;
  {
    let h = new GcHandle { id: 7 };
    if (h.id != 7) return 1;
  }
  if (gGcClosed != 7) return 2;

  let n = makeEscapingWithAdvisoryAlloc(99);
  if (n.val != 99) return 3;
  return 0;
}
