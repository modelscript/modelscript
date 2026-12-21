// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc } from "@modelscript/std/mem/arena";

unsafe function writeWord(addr: usize, val: i32): i32 {
  let p = addr as i32*;
  p[0] = val;
  return p[0];
}

export function main(): i32 {
  let raw = alloc(8);
  let a = 0;
  unsafe {
    let p = raw as i32*;
    p[0] = 20;
    a = p[0];
  }
  let b = 0;
  unsafe {
    b = writeWord(raw, 22);
  }
  return 0 if (a + b == 42) else 1;
}
