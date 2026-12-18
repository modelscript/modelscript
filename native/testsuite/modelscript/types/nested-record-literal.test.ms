// SPDX-License-Identifier: AGPL-3.0-or-later
// A record literal inside a record literal keeps both objects intact (regression: inner literals
// used to clobber the outer object's pointer).
import { alloc } from "@modelscript/std/mem/arena";
struct Point { x: i32; y: i32; }
struct Segment { a: Point; b: Point; }
struct Pair3 { first: Segment; tag: i32; }

export function test_nested_literal(): i32 {
  let s = Segment { a: Point { x: 1, y: 1 }, b: Point { x: 2, y: 3 } };
  if (s.a.x != 1) return 1;
  if (s.b.y != 3) return 2;
  return 0;
}

export function test_doubly_nested_literal(): i32 {
  let p = Pair3 { first: Segment { a: Point { x: 4, y: 5 }, b: Point { x: 6, y: 7 } }, tag: 9 };
  if (p.first.a.y != 5) return 1;
  if (p.first.b.x != 6) return 2;
  if (p.tag != 9) return 3;
  return 0;
}
