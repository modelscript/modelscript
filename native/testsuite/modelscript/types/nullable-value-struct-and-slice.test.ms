// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc, arenaInit } from "@modelscript/std/mem/arena";

struct Point {
  x: i32;
  y: i32;
}

class Holder {
  tag: i32;
  p: Point?;

  constructor(tag: i32, p: Point?) {
    this.tag = tag;
    this.p = p;
  }
}

struct Vec2 {
  x: i32;
  y: i32;

  add(other: Vec2): Vec2 {
    return Vec2 { x: this.x + other.x, y: this.y + other.y };
  }

  sub(other: Vec2): Vec2 {
    return Vec2 { x: this.x - other.x, y: this.y - other.y };
  }
}

class Tx {
  id: i32;

  constructor(id: i32) {
    this.id = id;
  }

  @consumes
  commit(): i32 {
    return this.id;
  }

  @consumes
  rollback(): i32 {
    return -this.id;
  }
}

function maybePoint(flag: bool): Point? {
  if (!flag) return null;
  return Point { x: 1, y: 2 };
}

export function test_nullable_value_struct_and_slice(): i32 {
  arenaInit(4);

  // 1. Function returning Point? (null vs Point { x: 1, y: 2 })
  let p0 = maybePoint(false);
  if (p0 != null) return 1;
  let p1 = maybePoint(true);
  if (p1 == null) return 2;
  if (p1.x != 1 || p1.y != 2) return 3;

  // 2. Class with nullable value-struct field `p: Point?`
  let h0 = new Holder(10, null);
  if (h0.tag != 10 || h0.p != null) return 4;
  let h1 = new Holder(20, Point { x: 7, y: 9 });
  let hp = h1.p;
  if (h1.tag != 20 || hp == null) return 5;
  if (hp.x != 7 || hp.y != 9) return 6;

  // 3. Slice<Point> indexing stride
  unsafe {
    let raw = alloc(2 * sizeof(Point)) as Point*;
    raw[0] = Point { x: 11, y: 22 };
    raw[1] = Point { x: 33, y: 44 };
    let s = Slice<Point> { data: raw, len: 2 };
    if (s[0].x != 11 || s[0].y != 22) return 7;
    if (s[1].x != 33 || s[1].y != 44) return 8;
  }

  // 4. sizeof(Point[10]) and alignof(i32[10])
  if (sizeof(Point[10]) != 10 * sizeof(Point)) return 9;
  if (alignof(i32[10]) != 4) return 10;

  // 5. Operator overloading += and -= on struct implementing Add / Sub
  let v = Vec2 { x: 3, y: 4 };
  v += Vec2 { x: 10, y: 20 };
  if (v.x != 13 || v.y != 24) return 11;
  v -= Vec2 { x: 5, y: 6 };
  if (v.x != 8 || v.y != 18) return 12;

  // 6. checkExprIs on non-pointer primitives
  if (true is f64) return 13;
  if ("hi" is i32) return 14;

  // 7. Ternary @consumes branch join
  let tx = new Tx(7);
  let res = tx.commit() if true else tx.rollback();
  if (res != 7) return 15;

  return 0;
}
