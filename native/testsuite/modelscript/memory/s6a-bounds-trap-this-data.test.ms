// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-trap
import { alloc } from "@modelscript/std/mem/arena";

struct IntSlice {
  data: i32*;
  len: i32;

  readData(i: i32): i32 {
    let val: i32 = 0;
    unsafe { val = this.data[i]; }
    return val;
  }
}

export function main(): i32 {
  unsafe {
    let buf = alloc(16) as i32*;
    let s = IntSlice { data: buf, len: 4 };
    return s.readData(-1);
  }
}
