// SPDX-License-Identifier: AGPL-3.0-or-later
// Overloaded methods and static methods on value structs.

struct Point {
  x: i32;
  y: i32;

  static make(v: i32): Point {
    return Point { x: v, y: v };
  }

  static make(x: i32, y: i32): Point {
    return Point { x: x, y: y };
  }

  scale(k: i32): Point {
    return Point { x: this.x * k, y: this.y * k };
  }

  scale(kx: i32, ky: i32): Point {
    return Point { x: this.x * kx, y: this.y * ky };
  }
}

export function test_struct_overloads(): i32 {
  let a = Point.make(5);
  if (a.x != 5 || a.y != 5) return 1;
  let b = Point.make(2, 3);
  if (b.x != 2 || b.y != 3) return 2;
  let c = b.scale(4);
  if (c.x != 8 || c.y != 12) return 3;
  let d = b.scale(2, 5);
  if (d.x != 4 || d.y != 15) return 4;
  return 0;
}
