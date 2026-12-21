// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc } from "@modelscript/std/mem/arena";
import { Vector } from "@modelscript/std/coll/vector";
import { String } from "@modelscript/std/text/string";

function sumSlice(s: i32[]): i32 {
  let acc: i32 = 0;
  for (let i: isize = 0; i < s.len; i += 1) {
    acc += s[i];
  }
  return acc;
}

export function test_fat_slice_i32(): i32 {
  unsafe {
    let s: i32[] = alloc(16) as i32[];
    s.data = alloc(16) as i32*;
    s.len = 4;
    s[0] = 10;
    s[1] = 20;
    s[2] = 5;
    s[3] = 7;
    if (sumSlice(s) != 42) return 1;
  }
  return 0;
}

export function test_fat_slice_u8_and_f64(): i32 {
  unsafe {
    let bs: u8[] = alloc(16) as u8[];
    bs.data = alloc(8) as u8*;
    bs.len = 2;
    bs[0] = 65u8;
    bs[1] = 66u8;
    if (bs[0] != 65u8 || bs[1] != 66u8) return 1;
  }

  unsafe {
    let fs: f64[] = alloc(16) as f64[];
    fs.data = alloc(16) as f64*;
    fs.len = 2;
    fs[0] = 1.5;
    fs[1] = 2.5;
    if (fs[0] + fs[1] != 4.0) return 2;
  }
  return 0;
}

export function test_struct_data_indexing(): i32 {
  let s: String = String.fromCString("hello" as usize);
  if (s[0] != 104u8 || s[4] != 111u8) return 1;

  let v: Vector<i32> = new Vector<i32>(4);
  v.push(11);
  v.push(31);
  if (v[0] + v[1] != 42) return 2;
  v[1] = 100;
  if (v[1] != 100) return 3;
  return 0;
}
