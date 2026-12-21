// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-trap
import { alloc } from "@modelscript/std/mem/arena";

struct IntSlice {
  data: i32*;
  len: i32;
}

function readAt(s: IntSlice, i: i32): i32 {
  return s[i];
}

export function main(): i32 {
  unsafe {
    let buf = alloc(16) as i32*;
    let s = IntSlice { data: buf, len: 4 };
    return readAt(s, 4);
  }
}
