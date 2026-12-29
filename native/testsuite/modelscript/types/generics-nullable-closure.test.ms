// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 2 tests: nullable value structs, nullable classes, nullable scalars, and bare closures inside `Vector<T>`.
import { arenaInit } from "@modelscript/std/mem/arena";
import { String } from "@modelscript/std/text/string";
import { Vector } from "@modelscript/std/coll/vector";

class Item {
  id: i32;
}

export function test_vector_nullable_string(): i32 {
  arenaInit(4);
  let v = new Vector<String?>();
  v.push(null);
  v.push("");
  v.push("café مرحبا");
  if (v.len != 3) return 1;

  let s0 = v.get(0);
  if (s0 != null) return 2;

  let s1 = v.get(1);
  if (s1 == null) return 3;
  if (s1.len != 0) return 4;

  let s2 = v.get(2);
  if (s2 == null) return 5;
  if (s2 != "café مرحبا") return 6;

  let nonNull = v.filter((s: String?) => s != null);
  if (nonNull.len != 2) return 7;

  let count = 0;
  v.forEach((s: String?) => {
    if (s != null) count += 1;
  });
  if (count != 2) return 8;

  let lens = v.map<isize>((s: String?) => s.len if s != null else (-1 as isize));
  if (lens.len != 3) return 9;
  if (lens.get(0) != (-1 as isize)) return 10;
  if (lens.get(1) != (0 as isize)) return 11;
  if (lens.get(2) <= (5 as isize)) return 12;
  return 0;
}

export function test_vector_nullable_class(): i32 {
  arenaInit(4);
  let v = new Vector<Item?>();
  v.push(null);
  v.push(Item { id: 10 });
  v.push(null);
  v.push(Item { id: 25 });
  if (v.len != 4) return 1;

  if (v.get(0) != null) return 2;
  let i1 = v.get(1);
  if (i1 == null) return 3;
  if (i1.id != 10) return 4;
  if (v.get(2) != null) return 5;
  let i3 = v.get(3);
  if (i3 == null) return 6;
  if (i3.id != 25) return 7;

  let present = v.filter((it: Item?) => it != null);
  if (present.len != 2) return 8;
  return 0;
}

export function test_vector_nullable_i32(): i32 {
  arenaInit(4);
  let v = new Vector<i32?>();
  v.push(null);
  v.push(0);
  v.push(42);
  if (v.len != 3) return 1;

  if (v.get(0) != null) return 2;
  let x1 = v.get(1);
  if (x1 == null) return 3;
  if (x1 != 0) return 4;
  let x2 = v.get(2);
  if (x2 == null) return 5;
  if (x2 != 42) return 6;
  return 0;
}

export function test_vector_closure_elements(): i32 {
  arenaInit(4);
  let v = new Vector<(i32) => i32>();
  let offset = 7;
  v.push((x: i32) => x * 2);
  v.push((x: i32) => x + offset);
  if (v.len != 2) return 1;

  let f0 = v.get(0);
  let f1 = v.get(1);
  if (f0(5) != 10) return 2;
  if (f1(5) != 12) return 3;
  return 0;
}
