// SPDX-License-Identifier: AGPL-3.0-or-later
// Proves inline layout for nested value structs and contiguous `ValueStruct*` arrays.
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { Vector } from "@modelscript/std/coll/vector";

struct Point {
  x: i32;
  y: i32;
}

struct Segment {
  start: Point;
  finish: Point;
}

export function test_inline_nested_sizeof_and_offsets(): i32 {
  if (sizeof(Point) != 8) return 1;
  if (sizeof(Segment) != 16) return 2;
  let s = Segment { start: Point { x: 1, y: 2 }, finish: Point { x: 3, y: 4 } };
  let base = s as usize;
  let p0 = s.start as usize;
  let p1 = s.finish as usize;
  if (p0 != base) return 3;
  if (p1 != base + 8) return 4;
  // Direct memory check: the 4 i32s are laid out contiguously at base[0..3].
  unsafe {
    let raw = base as i32*;
    if (raw[0] != 1 || raw[1] != 2 || raw[2] != 3 || raw[3] != 4) return 5;
    s.finish.y = 99;
    if (raw[3] != 99) return 6;
  }
  return 0;
}

export function test_contiguous_value_struct_array(): i32 {
  arenaInit(16);
  unsafe {
    let arr: Point* = alloc(3 * sizeof(Point)) as Point*;
    arr[0] = Point { x: 10, y: 20 };
    arr[1] = Point { x: 30, y: 40 };
    arr[2] = Point { x: 50, y: 60 };
    if ((arr[1] as usize) - (arr[0] as usize) != 8) return 1;
    if (arr[1].x != 30 || arr[2].y != 60) return 2;
    let raw = (arr as usize) as i32*;
    if (raw[2] != 30 || raw[5] != 60) return 3;
  }

  let v: Vector<Point> = new Vector<Point>(4);
  v.push(Point { x: 7, y: 8 });
  v.push(Point { x: 9, y: 10 });
  if (v.get(0).x != 7 || v.get(1).y != 10) return 4;
  return 0;
}

function stepPoint(i: i32): i32 {
  let s = Segment { start: Point { x: i, y: i + 1 }, finish: Point { x: i + 2, y: i + 3 } };
  let copy = s;
  return copy.start.x + copy.finish.y;
}

function throwingStep(i: i32): i32 throws i32 {
  if (i == -1) throw 99;
  return i * 2;
}

function stepThrowing(i: i32): i32 {
  return throwingStep(i) catch 0;
}

export function test_shadow_stack_zero_heap_growth(): i32 {
  let beforePages = memory.grow(0);
  let sum = 0;
  for (let i = 0; i < 50000; i += 1) {
    sum += stepPoint(i);
    sum += stepThrowing(i);
  }
  let afterPages = memory.grow(0);
  if (afterPages != beforePages) return 1;
  if (sum == 0) return 2;
  return 0;
}
