// SPDX-License-Identifier: AGPL-3.0-or-later
// Tests value-struct CSE non-aliasing (`a + b`), pointer-aliased mutation in loops (`&box.val` / `*p`),
// and value struct implementing `Eq` with custom `==` / `!=`.
import { Add, Eq } from "@modelscript/std/core/ops";

struct Vec2 implements Add<Vec2, Vec2>, Eq<Vec2> {
  x: i32;
  y: i32;

  add(other: Vec2): Vec2 {
    return Vec2 { x: this.x + other.x, y: this.y + other.y };
  }

  equals(other: Vec2): bool {
    // Custom equality: ignore `y`, compare only `x`
    return this.x == other.x;
  }
}

class LicmBox {
  val: i32;

  constructor(val: i32) {
    this.val = val;
  }
}

export function test_value_struct_cse_no_aliasing(): i32 {
  let a = Vec2 { x: 1, y: 2 };
  let b = Vec2 { x: 3, y: 4 };
  let c = a + b;
  let d = a + b;
  c.x = 99;
  if (c.x != 99) return 1;
  if (d.x != 4 || d.y != 6) return 2;
  return 0;
}

export function test_pointer_aliased_licm(): i32 {
  let box = new LicmBox(1);
  let p = &box.val;
  let sum: i32 = 0;
  let i: i32 = 0;
  while (i < 4) {
    let v = box.val + 1;
    sum += v;
    unsafe {
      *p = *p + 1;
    }
    i += 1;
  }
  // Iterations: val=1 (v=2), val=2 (v=3), val=3 (v=4), val=4 (v=5) => sum = 14
  if (sum != 14) return 1;
  if (box.val != 5) return 2;
  return 0;
}

export function test_value_struct_custom_eq(): i32 {
  let v1 = Vec2 { x: 10, y: 1 };
  let v2 = Vec2 { x: 10, y: 999 };
  let v3 = Vec2 { x: 20, y: 1 };
  if (!(v1 == v2)) return 1;
  if (v1 != v2) return 2;
  if (v1 == v3) return 3;
  if (!(v1 != v3)) return 4;
  return 0;
}
