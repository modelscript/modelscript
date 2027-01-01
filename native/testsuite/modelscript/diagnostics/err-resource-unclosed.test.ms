// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: must be closed before scope exit
import { MustClose } from "@modelscript/std/core/closeable";
import { alloc } from "@modelscript/std/mem/arena";

class StrictTx implements MustClose {
  id: i32;
  private active: bool;
  constructor(id: i32) {
    this.id = id;
    this.active = true;
  }
  commit(): void {
    this.active = false;
  }
  rollback(): void {
    this.active = false;
  }
  close(): void {
    this.rollback();
  }
}

function badEarlyReturn(ok: bool): i32 {
  let tx = new StrictTx(1);
  if (!ok) {
    return 0;
  }
  tx.commit();
  return 1;
}

export function main(): i32 {
  return badEarlyReturn(true);
}
