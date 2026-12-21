// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc, arenaInit } from "@modelscript/std/mem/arena";

function applyFn(f: (i32) => i32, x: i32): i32 {
  return f(x);
}

export function test_closure_capture_direct_and_indirect(): i32 {
  arenaInit(4);
  let k = 10;
  let bias = 2;

  let addK = (x: i32) => x + k;
  if (addK(32) != 42) return 1;
  if (applyFn(addK, 5) != 15) return 2;

  let addBoth = (x: i32) => {
    let tmp = x + k;
    return tmp + bias;
  };
  if (addBoth(30) != 42) return 3;
  if (applyFn(addBoth, 8) != 20) return 4;

  // Nested expression-body capture after initializing heap closure box
  unsafe {
    let m: i32* = alloc(4) as i32*;
    m[0] = 7;
    let withPtr = (v: i32) => {
      let res = 0;
      unsafe { res = m[0]; }
      return v * res;
    };
    if (withPtr(6) != 42) return 5;
    if (applyFn(withPtr, 3) != 21) return 6;
  }
  return 0;
}
