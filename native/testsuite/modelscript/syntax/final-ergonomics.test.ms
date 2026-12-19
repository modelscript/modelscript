// SPDX-License-Identifier: AGPL-3.0-or-later
// Final ergonomics batch: untyped destructuring, interface property getters, and implicit prelude.
import { arenaInit } from "@modelscript/std/mem/arena";

struct Point {
  x: i32;
  y: i32;
}

interface HasVal {
  get val(): i32;
}

struct Box implements HasVal {
  raw: i32;
  get val(): i32 {
    return this.raw;
  }
}

function readIfaceVal(h: HasVal): i32 {
  return h.val;
}

export function test_untyped_destructuring(): i32 {
  let p = Point { x: 13, y: 29 };
  let { x, y } = p;
  if (x != 13 || y != 29) return 1;
  const { x: a, y: b } = p;
  if (a + b != 42) return 2;
  return 0;
}

export function test_interface_property_getter(): i32 {
  arenaInit(4);
  let bx = Box { raw: 77 };
  if (bx.val != 77) return 1;
  if (readIfaceVal(bx) != 77) return 2;
  return 0;
}

export function test_implicit_prelude(): i32 {
  arenaInit(4);
  let s: String = "hello";
  if (s.len != 5) return 1;
  let v = new Vector<i32>();
  v.push(10);
  v.push(32);
  if (v.len != 2 || v[0] + v[1] != 42) return 2;
  let m = new HashMap<String, i32>();
  m.put(s, 99);
  if (m.getOr("hello", -1) != 99) return 3;
  return 0;
}
