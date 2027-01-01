// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { JmpBuf } from "@modelscript/std/core/setjmp";

function deepThrow(env: JmpBuf*, code: i32, depth: i32): void {
  if (depth > 0) {
    deepThrow(env, code, depth - 1);
    return;
  }
  unsafe {
    longjmp(env, code);
  }
}

export function test_setjmp_longjmp(): i32 {
  if (targetMode() != 1) return 0;
  arenaInit(4);
  unsafe {
    let env = alloc(sizeof(JmpBuf)) as JmpBuf*;
    let stage = 0;
    let r = setjmp(env);
    if (r == 0) {
      stage = 1;
      deepThrow(env, 42, 4);
      return 1; // unreachable
    }
    if (r != 42) return 2;
    if (stage != 1) return 3;

    // longjmp(env, 0) must return 1 per C standard.
    let r2 = setjmp(env);
    if (r2 == 0) {
      stage = 2;
      deepThrow(env, 0, 2);
      return 4; // unreachable
    }
    if (r2 != 1) return 5;
    if (stage != 2) return 6;
  }
  return 0;
}
