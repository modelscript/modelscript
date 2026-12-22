// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 18 tests: NAN constant, Decimal, checked/saturating i32/u64, formatTemplate specs, UTF-16LE/BE & Latin-1 codecs.
import { Vector } from "@modelscript/std/coll/vector";
import {
  Decimal,
  NAN,
  checkedAddI32,
  checkedAddU64,
  checkedMulI32,
  checkedMulU64,
  checkedSubI32,
  checkedSubU64,
  isNaN,
  saturatingAddI32,
  saturatingAddU64,
  saturatingSubI32,
  saturatingSubU64,
} from "@modelscript/std/core";
import { formatTemplate } from "@modelscript/std/fmt";
import { arenaInit } from "@modelscript/std/mem/arena";
import {
  String,
  latin1Decode,
  latin1Encode,
  utf16BeDecode,
  utf16BeEncode,
  utf16LeDecode,
  utf16LeEncode,
} from "@modelscript/std/text";
import { assertEqual, assertFalse, assertTrue } from "@modelscript/std/test/assert";

function sv(s: u8*): String {
  return String.fromCString(s as usize);
}

function makeArgs2(a: u8*, b: u8*): Vector<String> {
  let v = new Vector<String>(4);
  v.push(sv(a));
  v.push(sv(b));
  return v;
}

export function test_nan_constant(): i32 {
  if (assertTrue(isNaN(NAN)) != 0) return 1;
  if (assertTrue(NAN != NAN) != 0) return 2;
  if (assertFalse(NAN == NAN) != 0) return 3;
  return 0;
}

export function test_decimal_arithmetic(): i32 {
  arenaInit(32);
  try {
    // Classic exact decimal arithmetic: 0.1 + 0.2 == 0.3
    let a = Decimal.fromString(sv("0.1" as u8*));
    let b = Decimal.fromString(sv("0.2" as u8*));
    let c = Decimal.fromString(sv("0.3" as u8*));
    let sum = a.add(b);
    if (assertTrue(sum.equals(c)) != 0) return 1;
    if (assertTrue(sum.toString().equals(sv("0.3" as u8*))) != 0) return 2;

    // Subtraction, zero, neg, abs, compare
    let diff = sum.sub(a);
    if (assertTrue(diff.equals(b)) != 0) return 3;
    if (assertTrue(diff.toString().equals(sv("0.2" as u8*))) != 0) return 4;
    if (assertTrue(a.sub(a).isZero()) != 0) return 5;
    if (assertTrue(a.sub(a).toString().equals(sv("0" as u8*))) != 0) return 6;
    if (assertTrue(a.neg().toString().equals(sv("-0.1" as u8*))) != 0) return 7;
    if (assertTrue(a.neg().abs().equals(a)) != 0) return 8;
    if (assertEqual(a.compare(b), -1) != 0) return 9;
    if (assertEqual(b.compare(a), 1) != 0) return 10;
    if (assertTrue(Decimal.fromString(sv("1.20" as u8*)).equals(Decimal.fromString(sv("1.2" as u8*)))) != 0) return 11;

    // Multiplication & large arbitrary precision
    let m1 = Decimal.fromString(sv("12345678901234567890.125" as u8*));
    let m2 = Decimal.fromI64(8 as i64);
    if (assertTrue(m1.mul(m2).toString().equals(sv("98765431209876543121" as u8*))) != 0) return 12;

    // Scientific notation parsing
    let sci = Decimal.fromString(sv("1.25e-3" as u8*));
    if (assertTrue(sci.toString().equals(sv("0.00125" as u8*))) != 0) return 13;
    let sciPos = Decimal.fromString(sv("2.5E3" as u8*));
    if (assertTrue(sciPos.toString().equals(sv("2500" as u8*))) != 0) return 14;

    // Division with default scale (12) and explicit scale
    let one = Decimal.fromI64(1 as i64);
    let three = Decimal.fromI64(3 as i64);
    let two = Decimal.fromI64(2 as i64);
    let dDefault = one.div(three);
    if (assertTrue(dDefault.toString().equals(sv("0.333333333333" as u8*))) != 0) return 15;
    let dTwo = two.div(three, 4);
    if (assertTrue(dTwo.toString().equals(sv("0.6667" as u8*))) != 0) return 16;
    let dExact = one.div(two);
    if (assertTrue(dExact.toString().equals(sv("0.5" as u8*))) != 0) return 17;
    let dNeg = one.neg().div(two, 4);
    if (assertTrue(dNeg.toString().equals(sv("-0.5" as u8*))) != 0) return 18;

    // Rounding (half away from zero)
    let pi = Decimal.fromString(sv("3.14159" as u8*));
    if (assertTrue(pi.round(2).toString().equals(sv("3.14" as u8*))) != 0) return 19;
    if (assertTrue(pi.round(3).toString().equals(sv("3.142" as u8*))) != 0) return 20;
    if (assertTrue(pi.round(0).toString().equals(sv("3" as u8*))) != 0) return 21;
    let half = Decimal.fromString(sv("2.345" as u8*));
    if (assertTrue(half.round(2).toString().equals(sv("2.35" as u8*))) != 0) return 22;
    let negHalf = Decimal.fromString(sv("-2.345" as u8*));
    if (assertTrue(negHalf.round(2).toString().equals(sv("-2.35" as u8*))) != 0) return 23;
  } catch (_e) {
    return 90;
  }

  // Error cases
  let divZeroThrew = false;
  try {
    let _x = Decimal.fromI64(1 as i64).div(Decimal.fromI64(0 as i64));
  } catch (_e) {
    divZeroThrew = true;
  }
  if (assertTrue(divZeroThrew) != 0) return 30;

  let badStrThrew = false;
  try {
    let _y = Decimal.fromString(sv("12.3.4" as u8*));
  } catch (_e) {
    badStrThrew = true;
  }
  if (assertTrue(badStrThrew) != 0) return 31;

  return 0;
}

export function test_checked_saturating_i32_u64(): i32 {
  let i32Max: i32 = 2147483647;
  let i32Min: i32 = -2147483647 - 1;
  let u64Max: u64 = 0xFFFFFFFFFFFFFFFF as u64;

  // i32 checked
  if (assertTrue(checkedAddI32(10, 20) != null) != 0) return 1;
  if (assertEqual(checkedAddI32(10, 20) ?? 0, 30) != 0) return 2;
  if (assertTrue(checkedAddI32(i32Max, 1) == null) != 0) return 3;
  if (assertTrue(checkedAddI32(i32Min, -1) == null) != 0) return 4;

  if (assertEqual(checkedSubI32(20, 30) ?? 0, -10) != 0) return 5;
  if (assertTrue(checkedSubI32(i32Min, 1) == null) != 0) return 6;
  if (assertTrue(checkedSubI32(i32Max, -1) == null) != 0) return 7;

  if (assertEqual(checkedMulI32(1000, -2000) ?? 0, -2000000) != 0) return 8;
  if (assertTrue(checkedMulI32(i32Max, 2) == null) != 0) return 9;
  if (assertTrue(checkedMulI32(i32Min, -1) == null) != 0) return 10;

  // i32 saturating
  if (assertEqual(saturatingAddI32(i32Max, 5), i32Max) != 0) return 11;
  if (assertEqual(saturatingAddI32(i32Min, -5), i32Min) != 0) return 12;
  if (assertEqual(saturatingSubI32(i32Min, 5), i32Min) != 0) return 13;
  if (assertEqual(saturatingSubI32(i32Max, -5), i32Max) != 0) return 14;
  if (assertEqual(saturatingAddI32(100, 23), 123) != 0) return 15;
  if (assertEqual(saturatingSubI32(100, 23), 77) != 0) return 16;

  // u64 checked
  if (assertTrue(checkedAddU64(10 as u64, 20 as u64) != null) != 0) return 20;
  if (assertTrue((checkedAddU64(10 as u64, 20 as u64) ?? (0 as u64)) == (30 as u64)) != 0) return 21;
  if (assertTrue(checkedAddU64(u64Max, 1 as u64) == null) != 0) return 22;

  if (assertTrue((checkedSubU64(50 as u64, 20 as u64) ?? (0 as u64)) == (30 as u64)) != 0) return 23;
  if (assertTrue(checkedSubU64(10 as u64, 11 as u64) == null) != 0) return 24;

  if (assertTrue((checkedMulU64(0 as u64, u64Max) ?? (1 as u64)) == (0 as u64)) != 0) return 25;
  if (assertTrue((checkedMulU64(1000000 as u64, 1000000 as u64) ?? (0 as u64)) == (1000000000000 as u64)) != 0) return 26;
  if (assertTrue(checkedMulU64(u64Max, 2 as u64) == null) != 0) return 27;

  // u64 saturating
  if (assertTrue(saturatingAddU64(u64Max, 10 as u64) == u64Max) != 0) return 30;
  if (assertTrue(saturatingSubU64(5 as u64, 10 as u64) == (0 as u64)) != 0) return 31;
  if (assertTrue(saturatingAddU64(7 as u64, 8 as u64) == (15 as u64)) != 0) return 32;
  if (assertTrue(saturatingSubU64(15 as u64, 8 as u64) == (7 as u64)) != 0) return 33;

  return 0;
}

export function test_format_template_specs(): i32 {
  arenaInit(16);
  let args1 = makeArgs2("3.14159" as u8*, "255" as u8*);
  let r1 = formatTemplate(sv("pi={:.2f}, hex={:x}, HEX={1:X}, p0={0:.3f}" as u8*), args1);
  if (assertTrue(r1.equals(sv("pi=3.14, hex=ff, HEX=FF, p0=3.142" as u8*))) != 0) return 1;

  let args2 = makeArgs2("10" as u8*, "hi" as u8*);
  let r2 = formatTemplate(sv("bin={:b}, r=[{:>5}], l=[{1:<5}], z=[{0:0>5}]" as u8*), args2);
  if (assertTrue(r2.equals(sv("bin=1010, r=[   hi], l=[hi   ], z=[00010]" as u8*))) != 0) return 2;

  // Plain, positional, escaped braces, and out-of-range fallback
  let r3 = formatTemplate(sv("{{}} {} {0} {9} {9:.2f}" as u8*), makeArgs2("A" as u8*, "B" as u8*));
  if (assertTrue(r3.equals(sv("{} A A {9} {9:.2f}" as u8*))) != 0) return 3;

  // Non-numeric fallback for numeric spec
  let r4 = formatTemplate(sv("{:.2f}|{:x}|{:b}" as u8*), makeArgs2("nope" as u8*, "bad" as u8*));
  if (assertTrue(r4.equals(sv("nope|bad|{:b}" as u8*))) != 0) return 4;

  return 0;
}

export function test_text_codecs(): i32 {
  arenaInit(16);
  // UTF-16LE / BE with ASCII + BMP (é U+00E9, € U+20AC) + surrogate pair (😀 U+1F600)
  let sample = sv("A\xC3\xA9\xE2\x82\xAC\xF0\x9F\x98\x80" as u8*);

  let le = utf16LeEncode(sample);
  // Expected LE bytes: 'A' (41 00), 'é' (E9 00), '€' (AC 20), '😀' (3D D8 00 DE) => 10 bytes
  if (assertEqual(le.len, 10 as isize) != 0) return 1;
  unsafe {
    if (assertEqual(le.data[0], 0x41u8) != 0) return 2;
    if (assertEqual(le.data[1], 0x00u8) != 0) return 3;
    if (assertEqual(le.data[2], 0xE9u8) != 0) return 4;
    if (assertEqual(le.data[3], 0x00u8) != 0) return 5;
    if (assertEqual(le.data[4], 0xACu8) != 0) return 6;
    if (assertEqual(le.data[5], 0x20u8) != 0) return 7;
    if (assertEqual(le.data[6], 0x3Du8) != 0) return 8;
    if (assertEqual(le.data[7], 0xD8u8) != 0) return 9;
    if (assertEqual(le.data[8], 0x00u8) != 0) return 10;
    if (assertEqual(le.data[9], 0xDEu8) != 0) return 11;
  }

  let be = utf16BeEncode(sample);
  if (assertEqual(be.len, 10 as isize) != 0) return 12;
  unsafe {
    if (assertEqual(be.data[0], 0x00u8) != 0) return 13;
    if (assertEqual(be.data[1], 0x41u8) != 0) return 14;
    if (assertEqual(be.data[6], 0xD8u8) != 0) return 15;
    if (assertEqual(be.data[7], 0x3Du8) != 0) return 16;
    if (assertEqual(be.data[8], 0xDEu8) != 0) return 17;
    if (assertEqual(be.data[9], 0x00u8) != 0) return 18;
  }

  try {
    let decLe = utf16LeDecode(le.data, le.len);
    if (assertTrue(decLe.equals(sample)) != 0) return 20;
    let decBe = utf16BeDecode(be.data, be.len);
    if (assertTrue(decBe.equals(sample)) != 0) return 21;
    let decEmpty = utf16LeDecode(0 as u8*, 0);
    if (assertEqual(decEmpty.len, 0 as isize) != 0) return 22;
  } catch (_e) {
    return 90;
  }

  // Invalid UTF-16: odd length and lone high surrogate
  let oddThrew = false;
  try {
    let _o = utf16LeDecode(le.data, 3);
  } catch (_e) {
    oddThrew = true;
  }
  if (assertTrue(oddThrew) != 0) return 25;

  let loneThrew = false;
  try {
    let _l = utf16BeDecode(be.data + 6, 2);
  } catch (_e) {
    loneThrew = true;
  }
  if (assertTrue(loneThrew) != 0) return 26;

  // Latin-1 round-trip for ASCII + U+00E9 ('é') + U+00FF ('ÿ')
  let latStr = sv("caf\xC3\xA9\xC3\xBF" as u8*);
  let latBytes = latin1Encode(latStr);
  if (assertEqual(latBytes.len, 5 as isize) != 0) return 30;
  unsafe {
    if (assertEqual(latBytes.data[3], 0xE9u8) != 0) return 31;
    if (assertEqual(latBytes.data[4], 0xFFu8) != 0) return 32;
  }
  let latBack = latin1Decode(latBytes.data, latBytes.len);
  if (assertTrue(latBack.equals(latStr)) != 0) return 33;

  // Non-Latin-1 code point maps to '?'
  let replaced = latin1Encode(sv("a\xE2\x82\xACb" as u8*));
  if (assertEqual(replaced.len, 3 as isize) != 0) return 34;
  unsafe { if (assertEqual(replaced.data[1], 63u8) != 0) return 35; }

  return 0;
}
