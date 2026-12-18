// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: Use of consumed value 'tx'
import { arenaInit } from "@modelscript/std/mem/arena";

class Tx {
  id: i32;

  constructor(id: i32) {
    this.id = id;
  }

  @consumes
  commit(): i32 {
    return this.id;
  }
}

export function main(): i32 {
  arenaInit(4);
  let tx = new Tx(42);
  let a = tx.commit();
  let b = tx.commit();
  return a + b;
}
