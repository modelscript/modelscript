// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc } from "@modelscript/std/mem/arena";

function safeGet(a: i32[], idx: isize): i32 {
  require idx >= 0 && idx < a.len;
  return a[idx];
}

function safeDiv(a: i32, b: i32): i32 {
  require b != 0;
  return a / b;
}

function checkedCaller(a: i32[], i: isize, d: i32): i32 {
  let out = 0;
  if (i >= 0 && i < a.len) {
    out += safeGet(a, i);
  }
  if (d > 0) {
    out += safeDiv(100, d);
  }
  return out;
}

export function test_static_discharge_and_bce(): i32 {
  let arr = [10, 20, 30, 40];
  let s = arr[0..4];
  if (checkedCaller(s, 2, 5) != 50) return 1;
  if (checkedCaller(s, -1, 0) != 0) return 2;
  if (safeGet(s, 0) != 10) return 3;
  if (safeDiv(42, 6) != 7) return 4;
  return 0;
}
