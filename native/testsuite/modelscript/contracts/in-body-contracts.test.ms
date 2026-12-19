// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc } from "@modelscript/std/mem/arena";

class Counter {
  val: i32;
  maxVal: i32;

  require {
    val >= 0;
    val <= maxVal;
  }

  constructor(init: i32, maxVal: i32) {
    this.val = init;
    this.maxVal = maxVal;
  }

  bump(delta: i32): i32 {
    require {
      delta >= 0;
      this.val + delta <= this.maxVal;
    }
    ensure {
      result == this.val;
      this.val == old(this.val) + delta;
    }
    this.val += delta;
    return this.val;
  }
}

function clamp(x: i32, lo: i32, hi: i32): i32 {
  require lo <= hi;
  ensure {
    result >= lo;
    result <= hi;
  }
  if (x < lo) return lo;
  if (x > hi) return hi;
  return x;
}

function checkConditional(mode: i32, dt: f64): f64 {
  if (mode == 1) {
    require dt > 0.0;
    return 1.0 / dt;
  }
  return 0.0;
}

function verifyArraySortedPrefix(a: i32[], n: isize): void {
  require {
    n >= 0;
    n <= a.len;
    if (n > 1) {
      for (i in 0..n - 1) a[i] <= a[i + 1];
    }
  }
}

export function test_in_body_contracts(): i32 {
  let c = new Counter(2, 10);
  if (c.bump(3) != 5) return 1;
  if (c.bump(5) != 10) return 2;

  if (clamp(-5, 0, 10) != 0) return 3;
  if (clamp(5, 0, 10) != 5) return 4;
  if (clamp(50, 0, 10) != 10) return 5;

  if (checkConditional(0, -1.0) != 0.0) return 6;
  if (checkConditional(1, 0.5) != 2.0) return 7;

  let arr = [1, 2, 3, 4];
  verifyArraySortedPrefix(arr[0..4], 4);
  return 0;
}
