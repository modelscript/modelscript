// SPDX-License-Identifier: AGPL-3.0-or-later
// Verifies bare `@alloc(Stack|Heap) let x = ClassName { ... }` (without `new`)
// and class `invariant` enforcement on `new Type { ... }` object literals.
import { Heap } from "@modelscript/std/mem/heap";

let gBareClosed: i32 = 0;

class BarePacket {
  id: i32;
  len: i32;

  @closes
  free(): void {
    gBareClosed += this.id;
  }
}

class PositiveBox {
  val: i32;
  require {
    val > 0;
  }

  @closes
  free(): void {
    this.val = 0;
  }
}

function runBareStack(): i32 {
  @alloc(Stack) let p = BarePacket { id: 11, len: 22 };
  return p.id + p.len;
}

function runBareHeap(): i32 {
  @alloc(Heap) let p = BarePacket { id: 13, len: 26 };
  return p.id + p.len;
}

export function test_bare_class_literal_alloc_and_invariant(): i32 {
  gBareClosed = 0;
  if (runBareStack() != 33) return 1;
  if (gBareClosed != 11) return 2;

  if (runBareHeap() != 39) return 3;
  if (gBareClosed != 24) return 4;

  // `new PositiveBox { val: 42 }` passes invariant (`val > 0`), and `@closes free()`
  // is allowed to clear `this.val = 0` without triggering postcondition invariant failure.
  {
    let b = new PositiveBox { val: 42 };
    if (b.val != 42) return 5;
  }
  return 0;
}
