// SPDX-License-Identifier: AGPL-3.0-or-later
import { arenaInit } from "@modelscript/std/mem/arena";
import { Vector } from "@modelscript/std/coll/vector";
import { none, Option, some } from "@modelscript/std/core/option";
import { FnvHasher } from "@modelscript/std/core/hash";
import { assertEqual, assertFalse, assertNotEqual, assertTrue } from "@modelscript/std/test/assert";
import { ByteBuffer, writeToBuffer } from "@modelscript/std/text/byte-buffer";
import { StringView } from "@modelscript/std/text/string-view";
import { parseI32 } from "@modelscript/std/text/parse";

export function test_str_methods(): i32 {
  arenaInit(16);
  let a: StringView = StringView.fromCString("modelscript" as usize);
  let b: StringView = StringView.new("modelscript" as usize, 11);
  let p: StringView = StringView.fromCString("model" as usize);
  let sub: StringView = a.slice(0, 5);
  if (assertTrue(a.equals(b)) != 0) return 1;
  if (assertTrue(a.startsWith(p)) != 0) return 2;
  if (assertTrue(sub.equals(p)) != 0) return 3;
  if (assertFalse(a.equals(p)) != 0) return 4;

  let n1: StringView = StringView.fromCString("42" as usize);
  let n2: StringView = StringView.fromCString("-137" as usize);
  if (assertEqual(try parseI32(n1) catch -1, 42) != 0) return 5;
  if (assertEqual(try parseI32(n2) catch 0, -137) != 0) return 6;
  return 0;
}

export function test_buf_methods_and_option(): i32 {
  arenaInit(16);
  let b: ByteBuffer = new ByteBuffer(8);
  b.writeString("x=" as u8*);
  b.writeDecimalI32(42);
  let got: StringView = StringView.new(b.data as usize, b.len);
  let exp: StringView = StringView.fromCString("x=42" as usize);
  if (assertTrue(got.equals(exp)) != 0) return 1;

  let bin: ByteBuffer = new ByteBuffer(16);
  writeToBuffer(bin, 0x12345678);
  writeToBuffer(bin, 2.5);
  if (assertEqual(bin.len, 12) != 0) return 9;
  if (assertEqual((bin.data as i32*)[0], 0x12345678) != 0) return 10;

  let s: Option<i32> = some(99);
  let n: Option<i32> = none<i32>();
  if (assertTrue(s.isSome()) != 0) return 2;
  if (assertFalse(n.isSome()) != 0) return 3;
  if (assertEqual(s.unwrapOr(-1), 99) != 0) return 4;
  if (assertEqual(n.unwrapOr(-1), -1) != 0) return 5;

  let sf: Option<f64> = some(2.5);
  let nf: Option<f64> = none<f64>();
  if (assertEqual(sf.unwrapOr(0.0), 2.5) != 0) return 6;
  if (assertEqual(nf.unwrapOr(1.25), 1.25) != 0) return 7;

  let h: FnvHasher = FnvHasher.new();
  let h1: u64 = h.hashBytes("hello" as u8*, 5);
  let h2: u64 = h.hashBytes("world" as u8*, 5);
  if (assertNotEqual(h1, h2) != 0) return 8;
  return 0;
}

export function test_vec_methods(): i32 {
  arenaInit(16);
  let v: Vector<i32> = new Vector<i32>(4);
  for (let i: isize = 0; i < 20; i += 1) {
    v.push(i * 3);
  }
  if (assertEqual(v.len, 20) != 0) return 1;
  if (assertEqual(v.get(7), 21) != 0) return 2;
  v.set(7, 99);
  if (assertEqual(v.get(7), 99) != 0) return 3;
  v.clear();
  if (assertEqual(v.len, 0) != 0) return 4;

  let vf: Vector<f64> = new Vector<f64>(4);
  vf.push(1.5);
  vf.push(2.25);
  if (assertEqual(vf.get(0) + vf.get(1), 3.75) != 0) return 5;
  return 0;
}
