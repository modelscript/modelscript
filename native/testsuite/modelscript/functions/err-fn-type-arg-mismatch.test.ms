// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: mismatch
import { alloc, arenaInit } from "@modelscript/std/mem/arena";

function applyI32(f: (i32) => i32, x: i32): i32 {
  return f(x);
}

export function test_main(): i32 {
  arenaInit(4);
  let bad = (flag: bool) => 1 if flag else 0;
  return applyI32(bad, 5);
}
