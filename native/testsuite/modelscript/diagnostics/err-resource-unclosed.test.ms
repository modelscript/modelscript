// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: must be closed before scope exit
import { alloc } from "@modelscript/std/mem/arena";

@resource
class StrictTx {
  id: i32;
  constructor(id: i32) {
    this.id = id;
  }
  @closes
  commit(): void {}
  @closes
  rollback(): void {}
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
