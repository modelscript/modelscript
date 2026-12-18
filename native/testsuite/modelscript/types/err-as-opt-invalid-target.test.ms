// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: Type mismatch
import { arenaInit } from "@modelscript/std/mem/arena";

class Box {
  public v: i32;
  constructor(v: i32) {
    this.v = v;
  }
}

export function test_main(): i32 {
  arenaInit(4);
  let b = new Box(10);
  let x = b as? i32;
  if (x != null) return x;
  return 0;
}
