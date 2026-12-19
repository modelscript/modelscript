// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave S13 / S5: Named function and method call arguments (`name: expr`) + default parameters.
import { arenaInit } from "@modelscript/std/mem/arena";

function sub(a: i32, b: i32): i32 {
  return a - b;
}

function clamp(v: i32, min: i32, max: i32): i32 {
  if (v < min) return min;
  if (v > max) return max;
  return v;
}

function weightedSum(a: i32, b: i32 = 10, c: i32 = 100): i32 {
  return a + b * 2 + c * 3;
}

struct Rect {
  w: i32;
  h: i32;

  static new(w: i32, h: i32): Rect {
    return Rect { w: w, h: h };
  }

  scale(x: i32, y: i32 = 1): i32 {
    return this.w * x + this.h * y;
  }
}

export function test_named_args(): i32 {
  arenaInit(4);
  // 1. Out-of-order named args on free function
  if (sub(b: 3, a: 10) != 7) return 1;
  if (sub(a: 10, b: 3) != 7) return 2;

  // 2. Mixed positional + named args
  if (clamp(5, max: 10, min: 0) != 5) return 3;
  if (clamp(-4, max: 10, min: 0) != 0) return 4;
  if (clamp(99, max: 10, min: 0) != 10) return 5;

  // 3. Default parameter filling when skipping middle parameter
  if (weightedSum(a: 1, c: 2) != 1 + 20 + 6) return 6;
  if (weightedSum(1, c: 2) != 27) return 7;
  if (weightedSum(b: 5, a: 1) != 1 + 10 + 300) return 8;

  // 4. Static method named args
  let r = Rect.new(h: 4, w: 5);
  if (r.w != 5 || r.h != 4) return 9;

  // 5. Instance method named args (out-of-order and defaulted)
  if (r.scale(y: 2, x: 3) != 23) return 10;
  if (r.scale(x: 4) != 24) return 11;

  return 0;
}
