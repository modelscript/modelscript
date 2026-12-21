// SPDX-License-Identifier: AGPL-3.0-or-later
// Abstract base class exhaustiveness: only concrete subclasses are required.
import { alloc } from "@modelscript/std/mem/arena";

abstract class Shape {
  tag: i32;
  constructor(tag: i32) { this.tag = tag; }
}

class Circle extends Shape {
  r: i32;
  constructor(r: i32) { super(1); this.r = r; }
}

class Rect extends Shape {
  w: i32;
  h: i32;
  constructor(w: i32, h: i32) { super(2); this.w = w; this.h = h; }
}

function area(c: Circle): i32 {
  return c.r * c.r * 3;
}

function area(r: Rect): i32 {
  return r.w * r.h;
}

function getArea(s: Shape): i32 {
  return area(s);
}

export function test_abstract_class_exhaustive(): i32 {
  let c: Shape = new Circle(2);
  let r: Shape = new Rect(3, 5);
  if (getArea(c) != 12) return 1;
  if (getArea(r) != 15) return 2;
  return 0;
}
