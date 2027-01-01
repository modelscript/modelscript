// SPDX-License-Identifier: AGPL-3.0-or-later
import { Closeable } from "@modelscript/std/core/closeable";
import { alloc } from "@modelscript/std/mem/arena";
import { LockGuard, Locked } from "@modelscript/std/sync/mutex";

let gTxLog: i32 = 0;

class Transaction implements Closeable {
  id: i32;
  private active: bool;

  constructor(id: i32) {
    this.id = id;
    this.active = true;
  }

  commit(): void {
    if (this.active) {
      this.active = false;
      gTxLog = gTxLog * 10 + 1;
    }
  }

  rollback(): void {
    if (this.active) {
      this.active = false;
      gTxLog = gTxLog * 10 + 9;
    }
  }

  close(): void {
    this.rollback();
  }
}

function runTx(shouldCommit: bool): i32 {
  let tx = new Transaction(1);
  if (!shouldCommit) {
    return 0;
  }
  tx.commit();
  return 1;
}

struct LocalView {
  val: i32;
}

function readLocal(v: i32): i32 {
  let lv = LocalView { val: v };
  return lv.val + 1;
}

export function test_local_and_resource(): i32 {
  gTxLog = 0;
  if (runTx(true) != 1) return 1;
  // Explicit commit -> rollback must be elided (log = 1, NOT 19)
  if (gTxLog != 1) return 2;

  gTxLog = 0;
  if (runTx(false) != 0) return 3;
  // Early return before commit -> auto-rollback (log = 9)
  if (gTxLog != 9) return 4;

  if (readLocal(41) != 42) return 5;

  // Inferred-local `Closeable` LockGuard with early `unlock()` (no double-unlock)
  let cell = new Locked<i32>(10);
  {
    let g = new LockGuard<i32>(cell);
    g.set(25);
    g.unlock();
  }
  if (cell.isLocked()) return 6;
  if (cell.get() != 25) return 7;
  return 0;
}
