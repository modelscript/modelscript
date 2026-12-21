// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc } from "@modelscript/std/mem/arena";
export function test_ptr_index(): i32 {
  unsafe {
    let p: i32* = alloc(16) as i32*;
    p[0] = 10; p[1] = 20; p[2] = 30;
    if (p[0] + p[1] + p[2] != 60) return 1;
  }
  return 0;
}
