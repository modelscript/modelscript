// SPDX-License-Identifier: AGPL-3.0-or-later
// Verifies unified `@closes` / `@closes(default)` cleanup without `destructor()`:
//   1. Automatic RAII scope-exit on non-`@resource` classes.
//   2. Nested scope exit invoking the `@closes` hook automatically.
//   3. Multi-outcome `@resource` with `@closes(default)` + `using` + elision on explicit `@closes`.
//   4. `@alloc(Heap)` RAII cleanup chaining `@closes` before `Heap.deallocate`.
import { Heap } from "@modelscript/std/mem/heap";

let gTrace: i32 = 0;

class AutoBuf {
  id: i32;

  constructor(id: i32) {
    this.id = id;
  }

  @closes
  free(): void {
    gTrace = gTrace * 10 + this.id;
  }
}

@resource
class Tx {
  id: i32;

  constructor(id: i32) {
    this.id = id;
  }

  @closes
  commit(): void {
    gTrace = gTrace * 10 + this.id;
  }

  @closes("default")
  rollback(): void {
    gTrace = gTrace * 10 + (this.id + 5);
  }
}

function testAutoScope(): void {
  let a = new AutoBuf(1);
  let b = new AutoBuf(2);
  let _sum = a.id + b.id;
}

function testTxCommit(): void {
  let tx = new Tx(1);
  tx.commit();
}

function testTxRollback(abort: bool): i32 {
  let tx = new Tx(2);
  if (abort) return 99;
  tx.commit();
  return 0;
}

function testHeapAllocCloses(): void {
  @alloc(Heap) let h = new AutoBuf(4);
  let _id = h.id;
}

export function test_closes_unified_cleanup(): i32 {
  // 1. Automatic LIFO RAII without `destructor()`
  gTrace = 0;
  testAutoScope();
  if (gTrace != 21) return 1;

  // 2. Scoped plain `new` invokes `@closes free()` automatically on exit
  gTrace = 0;
  {
    let p = new AutoBuf(3);
    let _ = p.id;
  }
  if (gTrace != 3) return 2;

  // 3. Multi-outcome `@resource`: explicit `commit()` suppresses `@closes(default) rollback()`
  gTrace = 0;
  testTxCommit();
  if (gTrace != 1) return 3;

  // 4. Multi-outcome `@resource`: early return runs `@closes(default) rollback()` (2 + 5 = 7)
  gTrace = 0;
  let r = testTxRollback(true);
  if (r != 99) return 4;
  if (gTrace != 7) return 5;

  // 5. `@alloc(Heap)` RAII runs `@closes free()` before `Heap.deallocate`
  gTrace = 0;
  testHeapAllocCloses();
  if (gTrace != 4) return 6;

  return 0;
}
