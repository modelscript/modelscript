// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --target=arm-none
// expect-stderr: warning: allocation 'buf' (512B) exceeds target stack limit (256B); consider @alloc(Scratch)
// M4: Verifies multi-architecture target-aware stack threshold (`arm-none` defaults to 256 B).
import { alloc, arenaInit } from "@modelscript/std/mem/arena";

export function test_arm_none_stack_limit(): i32 { unsafe {
  arenaInit(4);
  @alloc(Stack) let buf = alloc(512) as i32*;
  buf[0] = 77;
  return 0 if buf[0] == 77 else 1;
}}
