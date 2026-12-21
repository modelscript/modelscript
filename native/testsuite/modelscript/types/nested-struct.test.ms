// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc } from "@modelscript/std/mem/arena";
// Struct-typed fields are references: they must be allocated explicitly.
struct Vec2 { x: i32; y: i32; }
struct Seg { a: Vec2; b: Vec2; }
export function test_nested_struct(): i32 {
  unsafe {
    let s: Seg = alloc(sizeof(Seg)) as Seg;
    s.a = alloc(sizeof(Vec2)) as Vec2;
    s.b = alloc(sizeof(Vec2)) as Vec2;
    s.a.x = 1; s.a.y = 2; s.b.x = 4; s.b.y = 6;
    let dx: i32 = s.b.x - s.a.x;
    let dy: i32 = s.b.y - s.a.y;
    if (dx * dx + dy * dy != 25) return 1;
  }
  return 0;
}
