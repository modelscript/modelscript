// SPDX-License-Identifier: AGPL-3.0-or-later
// Verifies implicit scope-exit auto-close for `implements Closeable` (no `using` or `destructor()`),
// plus explicit `close()` elision.
import { Closeable } from "@modelscript/std/core/closeable";
import { alloc } from "@modelscript/std/mem/arena";

let gLockCount: i32 = 0;

class SimpleLock implements Closeable {
  id: i32;

  close(): void {
    gLockCount -= this.id;
  }
}

function acquireAndAutoRelease(id: i32): i32 {
  gLockCount += id;
  let _guard = new SimpleLock { id: id };
  return gLockCount;
}

function acquireAndManualRelease(id: i32): i32 {
  gLockCount += id;
  let guard = new SimpleLock { id: id };
  guard.close();
  return gLockCount;
}

export function test_implicit_single_outcome_resource(): i32 {
  gLockCount = 0;
  let inside = acquireAndAutoRelease(7);
  if (inside != 7) return 1;
  // Auto-closed on scope exit without `using` or `destructor()`
  if (gLockCount != 0) return 2;

  // Explicit `close()` suppresses scope-exit auto-close (no double decrement)
  let afterManual = acquireAndManualRelease(5);
  if (afterManual != 0) return 3;
  if (gLockCount != 0) return 4;

  return 0;
}
