// SPDX-License-Identifier: AGPL-3.0-or-later
// Verifies zero-annotation RAII cleanup for `implements Closeable` (no `@resource`, `@closes`, or `destructor()`):
//   1. Automatic scope-exit `close()` in LIFO order.
//   2. Early explicit `close()` suppresses duplicate scope-exit cleanup.
import { Closeable } from "@modelscript/std/core/closeable";

let gCloseTrace: i32 = 0;

class Handle implements Closeable {
  id: i32;

  constructor(id: i32) {
    this.id = id;
  }

  close(): void {
    gCloseTrace = gCloseTrace * 10 + this.id;
  }
}

function runAutoClose(): void {
  let a = new Handle(1);
  let b = new Handle(2);
  let _ = a.id + b.id;
}

function runEarlyClose(): void {
  let h = new Handle(3);
  h.close();
}

export function test_inferred_close_raii(): i32 {
  gCloseTrace = 0;
  runAutoClose();
  if (gCloseTrace != 21) return 1;
  gCloseTrace = 0;
  runEarlyClose();
  if (gCloseTrace != 3) return 2;
  return 0;
}
