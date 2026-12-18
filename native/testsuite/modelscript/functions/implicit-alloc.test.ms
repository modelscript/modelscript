// SPDX-License-Identifier: AGPL-3.0-or-later
// `new Type(...)` constructors allocate without the module importing `alloc` (the arena is an implicit prelude).
class Box {
  v: i32;
  constructor(v: i32) { this.v = v; }
}
export function test_new_without_alloc_import(): i32 { let b = new Box(3); return b.v - 3; }
