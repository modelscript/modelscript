// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: mismatch
import { alloc, arenaInit } from "@modelscript/std/mem/arena";

function applyI32(f: (i32) => i32, x: i32): i32 {
  return f(x);
}

export function test_main(): i32 {
  arenaInit(4);
  let badRet = (x: i32) => 3.5;
  return applyI32(badRet, 5);
}
