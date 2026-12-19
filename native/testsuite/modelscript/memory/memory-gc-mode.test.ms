// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --memory=gc
// Verifies seamless `--memory=gc` compilation & execution:
//   - `@alloc(Stack)` / `@alloc(Heap)` annotations become advisory no-ops (no placement errors).
//   - `@resource` + `@closes` + `using` still run deterministically on scope exit.
//   - `new Type { ... }` and constructors work identically without source changes.
import { alloc } from "@modelscript/std/mem/arena";

let gGcClosed: i32 = 0;

@resource
class GcHandle {
  id: i32;

  @closes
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
  // Under `--memory=auto`, `@alloc(Stack)` on an escaping return is a hard error.
  // Under `--memory=gc`, `@alloc(Stack)` is advisory so the exact same code upgrades cleanly.
  @alloc(Stack) let n = new GcNode(v);
  return n;
}

export function test_memory_gc_mode(): i32 {
  gGcClosed = 0;
  {
    using h = new GcHandle { id: 7 };
    if (h.id != 7) return 1;
  }
  if (gGcClosed != 7) return 2;

  let n = makeEscapingWithAdvisoryAlloc(99);
  if (n.val != 99) return 3;
  return 0;
}
