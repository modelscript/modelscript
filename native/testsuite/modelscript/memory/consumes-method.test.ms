// SPDX-License-Identifier: AGPL-3.0-or-later
// Tests @consumes method attribute: single-use state transitions, non-consuming
// method calls prior to consumption, re-initialization after consumption, and
// mutually exclusive branch consumption.
import { arenaInit } from "@modelscript/std/mem/arena";

let gCommitted: i32 = 0;
let gRolledBack: i32 = 0;

class Tx {
  id: i32;

  constructor(id: i32) {
    this.id = id;
  }

  peek(): i32 {
    return this.id;
  }

  @consumes
  commit(): i32 {
    gCommitted += this.id;
    return this.id;
  }

  @consumes
  rollback(): i32 {
    gRolledBack += this.id;
    return -this.id;
  }
}

function runConditional(ok: bool): i32 {
  let tx = new Tx(10);
  let before = tx.peek();
  if (ok) {
    return before + tx.commit();
  } else {
    return before + tx.rollback();
  }
}

export function test_consumes_method(): i32 {
  arenaInit(4);
  gCommitted = 0;
  gRolledBack = 0;

  // 1. Non-consuming method calls allowed before @consumes call
  let tx = new Tx(1);
  if (tx.peek() != 1) return 1;
  if (tx.commit() != 1) return 2;
  if (gCommitted != 1) return 3;

  // 2. Re-initializing a consumed local makes it usable again
  tx = new Tx(2);
  if (tx.peek() != 2) return 4;
  if (tx.commit() != 2) return 5;
  if (gCommitted != 3) return 6;

  // 3. Conditional branch consumption (each branch consumes independently)
  if (runConditional(true) != 20) return 7;
  if (gCommitted != 13) return 8;
  if (runConditional(false) != 0) return 9;
  if (gRolledBack != 10) return 10;

  // 4. `own` is a normal identifier
  let own = 7;
  if (own != 7) return 11;

  return 0;
}
