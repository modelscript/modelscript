// SPDX-License-Identifier: AGPL-3.0-or-later
// Regression test: `T*` where `T` is a struct/class (even one with a `data: u8*` field like `String`)
// indexes as an array of `T` references, not as `T.data[i]`.
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { String } from "@modelscript/std/text/string";
import { Vector } from "@modelscript/std/coll/vector";

export function test_string_view_pointer_array(): i32 {
  arenaInit(16);
  unsafe {
    let arr: String* = alloc(16) as String*;
    arr[0] = String.fromCString("alpha" as usize);
    arr[1] = String.fromCString("beta" as usize);
    if (!arr[0].equals(String.fromCString("alpha" as usize))) return 1;
    if (!arr[1].equals(String.fromCString("beta" as usize))) return 2;
  }
  return 0;
}

export function test_vector_of_string_views(): i32 {
  arenaInit(16);
  let v: Vector<String> = new Vector<String>(4);
  v.push(String.fromCString("one" as usize));
  v.push(String.fromCString("two" as usize));
  v.push(String.fromCString("three" as usize));
  if (v.len != 3) return 1;
  if (!v.get(0).equals(String.fromCString("one" as usize))) return 2;
  if (!v.get(2).equals(String.fromCString("three" as usize))) return 3;
  return 0;
}
