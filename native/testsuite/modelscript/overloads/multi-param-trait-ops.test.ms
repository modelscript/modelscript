// SPDX-License-Identifier: AGPL-3.0-or-later
// Multi-parameter trait operator overloading (`Mul<i32, Vec2>` and `Mul<Vec2, i32>` on the same struct).
import { Mul } from "@modelscript/std/core/ops";

struct Vec2 {
  x: i32;
  y: i32;
}

extend Vec2 implements Mul<i32, Vec2> {
  mul(s: i32): Vec2 {
    return Vec2 { x: this.x * s, y: this.y * s };
  }
}

extend Vec2 implements Mul<Vec2, i32> {
  mul(rhs: Vec2): i32 {
    return this.x * rhs.x + this.y * rhs.y;
  }
}

export function test_multi_param_trait_ops(): i32 {
  let a = Vec2 { x: 3, y: 4 };
  let b = Vec2 { x: 2, y: 5 };
  let scaled = a * 2;
  if (scaled.x != 6 || scaled.y != 8) return 1;
  let dot = a * b;
  if (dot != 26) return 2;
  return 0;
}
