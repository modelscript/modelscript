// SPDX-License-Identifier: AGPL-3.0-or-later
import { arenaAllocatedBytes, arenaInit, scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { fillBytes } from "@modelscript/std/mem/bytes";
import { Vector, sortVector } from "@modelscript/std/coll/vector";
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

export function test_byte_buffer_scratch_and_formatting(): i32 {
  arenaInit(16);
  // Scratch-pool-0 ByteBuffer must not suffer UAF when writeF32/writeF64/writeToBuffer grows it.
  let mark = scratchMark();
  let sb: ByteBuffer = new ByteBuffer(4);
  sb.initWithPool(4, 1);
  sb.writeF64(2.5);
  sb.writeF32(1.5);
  writeToBuffer(sb, 0x12345678);
  writeToBuffer(sb, 0x55667788);
  // Clobber newly allocated scratch space to detect UAF if sb.data was freed by scratchReset.
  let poison = scratchAlloc(64);
  fillBytes(poison, 0xAAu8, 64);
  if (assertEqual(sb.len, 20 as isize) != 0) return 1;
  if (assertEqual((sb.data as f64*)[0], 2.5) != 0) return 2;
  if (assertEqual((((sb.data as usize) + 8) as f32*)[0] as f64, 1.5) != 0) return 3;
  if (assertEqual((((sb.data as usize) + 12) as i32*)[0], 0x12345678) != 0) return 4;
  if (assertEqual((((sb.data as usize) + 16) as i32*)[0], 0x55667788) != 0) return 14;
  scratchReset(mark);

  let hex0 = new ByteBuffer(8);
  hex0.writeHexU32(0, 0);
  if (assertTrue(hex0.toView().equals(StringView.fromCString("0" as usize))) != 0) return 5;
  hex0.clear();
  hex0.writeHexU32(0, 4);
  if (assertTrue(hex0.toView().equals(StringView.fromCString("0000" as usize))) != 0) return 6;
  hex0.clear();
  hex0.writeHexU32(0x1a, 0);
  if (assertTrue(hex0.toView().equals(StringView.fromCString("1a" as usize))) != 0) return 7;

  let dec = new ByteBuffer(64);
  dec.writeDecimalF64(10000000000000000.0, 0);
  if (assertTrue(dec.toView().equals(StringView.fromCString("10000000000000000" as usize))) != 0) return 8;
  dec.clear();
  dec.writeDecimalF64(100000000000000000000.0, 2);
  if (assertTrue(dec.toView().equals(StringView.fromCString("1.00e+20" as usize))) != 0) return 9;
  dec.clear();
  dec.writeDecimalF64(10000000000.0, 12);
  if (assertTrue(dec.toView().equals(StringView.fromCString("10000000000.000000000000" as usize))) != 0) return 10;
  dec.clear();
  dec.writeDecimalF64(1.0 / 0.0, 2);
  if (assertTrue(dec.toView().equals(StringView.fromCString("inf" as usize))) != 0) return 11;
  dec.clear();
  dec.writeDecimalF64(-1.0 / 0.0, 2);
  if (assertTrue(dec.toView().equals(StringView.fromCString("-inf" as usize))) != 0) return 12;
  dec.clear();
  dec.writeDecimalF64(0.0 / 0.0, 2);
  if (assertTrue(dec.toView().equals(StringView.fromCString("nan" as usize))) != 0) return 13;
  return 0;
}

export function test_sort_vector_uses_scratch(): i32 {
  arenaInit(16);
  let v: Vector<i32> = new Vector<i32>(32);
  for (let i = 20; i > 0; i -= 1) v.push(i);
  let before = arenaAllocatedBytes();
  sortVector<i32>(v);
  let after = arenaAllocatedBytes();
  if (assertEqual(after, before) != 0) return 1;
  if (assertEqual(v.get(0), 1) != 0) return 2;
  if (assertEqual(v.get(19), 20) != 0) return 3;
  return 0;
}
