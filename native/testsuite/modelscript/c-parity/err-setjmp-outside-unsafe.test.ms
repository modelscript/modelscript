// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: requires an 'unsafe' block
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { JmpBuf } from "@modelscript/std/core/setjmp";

export function test_err_setjmp_outside_unsafe(): i32 {
  arenaInit(4);
  let env = alloc(sizeof(JmpBuf)) as JmpBuf*;
  return setjmp(env);
}
