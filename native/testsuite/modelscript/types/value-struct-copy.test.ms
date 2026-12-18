// SPDX-License-Identifier: AGPL-3.0-or-later
// `@value struct` has value semantics: binding a value copies it; `class` stays a reference.
import { alloc } from "@modelscript/std/mem/arena";

@value
struct Point {
  x: i32;
  y: i32;

  move(dx: i32): void {
    this.x += dx;
  }
}

@value
struct Segment {
  start: Point;
  finish: Point;
}

class Cell {
  value: i32;
}

function bump(p: Point): i32 {
  p.x += 100;
  return p.x;
}

function origin(): Point {
  return Point { x: 0, y: 0 };
}

function firstOf(s: Segment): Point {
  return s.start;
}

export function test_let_copies(): i32 {
  let a = Point { x: 1, y: 2 };
  let b = a;
  b.x = 10;
  if (a.x != 1) return 1;
  if (b.x != 10) return 2;
  return 0;
}

export function test_assignment_copies(): i32 {
  let a = Point { x: 1, y: 2 };
  let b = origin();
  b = a;
  b.y = 9;
  if (a.y != 2) return 1;
  return 0;
}

export function test_argument_is_copied(): i32 {
  let a = Point { x: 1, y: 2 };
  if (bump(a) != 101) return 1;
  if (a.x != 1) return 2;
  return 0;
}

export function test_method_mutates_receiver(): i32 {
  let a = Point { x: 1, y: 2 };
  a.move(4);
  if (a.x != 5) return 1;
  return 0;
}

export function test_return_of_field_copies(): i32 {
  let s = Segment { start: Point { x: 1, y: 1 }, finish: Point { x: 2, y: 2 } };
  let f = firstOf(s);
  f.x = 50;
  if (s.start.x != 1) return 1;
  return 0;
}

export function test_nested_value_fields_deep_copy(): i32 {
  let s = Segment { start: Point { x: 1, y: 1 }, finish: Point { x: 2, y: 2 } };
  let t = s;
  t.start.x = 7;
  t.finish.y = 8;
  if (s.start.x != 1) return 1;
  if (s.finish.y != 2) return 2;
  if (t.start.x != 7) return 3;
  return 0;
}

export function test_field_assignment_copies(): i32 {
  let s = Segment { start: Point { x: 1, y: 1 }, finish: Point { x: 2, y: 2 } };
  let p = Point { x: 5, y: 5 };
  s.start = p;
  p.x = 6;
  if (s.start.x != 5) return 1;
  return 0;
}

export function test_class_is_still_a_reference(): i32 {
  let a = Cell { value: 1 };
  let b = a;
  b.value = 4;
  if (a.value != 4) return 1;
  return 0;
}

export function test_value_struct_memberwise_equality(): i32 {
  let a = Point { x: 3, y: 4 };
  let b = Point { x: 3, y: 4 };
  let c = Point { x: 3, y: 5 };
  if (!(a == b)) return 1;
  if (a != b) return 2;
  if (a == c) return 3;
  if (!(a != c)) return 4;
  let s1 = Segment { start: Point { x: 1, y: 2 }, finish: Point { x: 3, y: 4 } };
  let s2 = Segment { start: Point { x: 1, y: 2 }, finish: Point { x: 3, y: 4 } };
  if (!(s1 == s2)) return 5;
  s2.finish.y = 9;
  if (s1 == s2) return 6;
  return 0;
}
