// SPDX-License-Identifier: AGPL-3.0-or-later
import { Closeable } from "@modelscript/std/core/closeable";
import { alloc } from "@modelscript/std/mem/arena";

let gLog: i32 = 0;

class Handle implements Closeable {
  id: i32;

  constructor(id: i32) {
    this.id = id;
  }

  close(): void {
    gLog = gLog * 10 + this.id;
  }
}

function runNormal(): void {
  let a = new Handle(1);
  let b = new Handle(2);
  gLog = gLog * 10 + 9;
}

function runEarlyReturn(early: bool): i32 {
  let a = new Handle(3);
  let b = new Handle(4);
  if (early) {
    return 11;
  }
  return 22;
}

export function test_using_stmt(): i32 {
  gLog = 0;
  runNormal();
  // Normal body records 9, then LIFO close: b (2), then a (1) -> 921
  if (gLog != 921) return 1;

  gLog = 0;
  let r = runEarlyReturn(true);
  if (r != 11) return 2;
  // LIFO close on early return: b (4), then a (3) -> 43
  if (gLog != 43) return 3;
  return 0;
}
