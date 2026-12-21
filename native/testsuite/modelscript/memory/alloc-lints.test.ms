// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --stack-alloc-limit=256
// expect-stderr: warning: 'subopt' does not escape; removing @alloc(Arena) allows Stack placement
// expect-stderr: warning: redundant @alloc(Arena): 'red' is already placed in Arena
// expect-stderr: warning: allocation 'big' (512B) exceeds target stack limit (256B); consider @alloc(Scratch)
import { alloc, arenaInit } from "@modelscript/std/mem/arena";

let gEscape: usize = 0;

export function test_alloc_lint_warnings(): i32 { unsafe {
  arenaInit(4);
  @alloc(Arena) let subopt = alloc(32) as i32*;
  subopt[0] = 1;

  @alloc(Arena) let red = alloc(32) as i32*;
  red[0] = 2;
  gEscape = red as usize;

  @alloc(Stack) let big = alloc(512) as i32*;
  big[0] = 3;

  return 0 if (subopt[0] + red[0] + big[0] == 6) else 1;
}}
