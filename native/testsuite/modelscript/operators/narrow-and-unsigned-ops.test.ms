// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc } from "@modelscript/std/mem/arena";

struct NarrowRec {
  a: i8;
  b: u8;
  c: i16;
  d: u16;
  e: i32;
}

struct FloatRec {
  x: f32;
  y: f64;
}

export function test_narrow_struct_fields(): i32 {
  let r = NarrowRec {
    a: -5 as i8,
    b: 200 as u8,
    c: -1000 as i16,
    d: 50000 as u16,
    e: 123456,
  };
  if ((r.a as i32) != -5) return 1;
  if ((r.b as i32) != 200) return 2;
  if ((r.c as i32) != -1000) return 3;
  if ((r.d as i32) != 50000) return 4;
  if (r.e != 123456) return 5;

  // Mutate narrow fields and verify no adjacent clobbering
  r.a = -120 as i8;
  r.c = -30000 as i16;
  r.d = 65000 as u16;
  if ((r.a as i32) != -120) return 6;
  if ((r.b as i32) != 200) return 7;
  if ((r.c as i32) != -30000) return 8;
  if ((r.d as i32) != 65000) return 9;
  if (r.e != 123456) return 10;
  return 0;
}

export function test_narrow_arrays(): i32 {
  unsafe {
    let a8 = alloc(4) as i8*;
    a8[0] = -1 as i8;
    a8[1] = -128 as i8;
    a8[2] = 127 as i8;
    a8[3] = -42 as i8;
    if ((a8[0] as i32) != -1) return 1;
    if ((a8[1] as i32) != -128) return 2;
    if ((a8[2] as i32) != 127) return 3;
    if ((a8[3] as i32) != -42) return 4;
  }

  unsafe {
    let a16 = alloc(8) as i16*;
    a16[0] = -1 as i16;
    a16[1] = -32000 as i16;
    a16[2] = 32000 as i16;
    if ((a16[0] as i32) != -1) return 5;
    if ((a16[1] as i32) != -32000) return 6;
    if ((a16[2] as i32) != 32000) return 7;
  }

  unsafe {
    let u16a = alloc(8) as u16*;
    u16a[0] = 40000 as u16;
    u16a[1] = 65535 as u16;
    u16a[2] = 1234 as u16;
    if ((u16a[0] as i32) != 40000) return 8;
    if ((u16a[1] as i32) != 65535) return 9;
    if ((u16a[2] as i32) != 1234) return 10;
  }
  return 0;
}

export function test_typed_array_literals(): i32 {
  unsafe {
    let arr64 = [10000000000i64, -20000000000i64, 30000000000i64] as i64*;
    if (arr64[0] != 10000000000i64) return 1;
    if (arr64[1] != -20000000000i64) return 2;
    if (arr64[2] != 30000000000i64) return 3;
  }

  unsafe {
    let uarr64 = [10000000000u64, 50000000000u64] as u64*;
    if (uarr64[0] != 10000000000u64) return 4;
    if (uarr64[1] != 50000000000u64) return 5;
  }

  unsafe {
    let bytes = [10 as u8, 200 as u8, 255 as u8, 7 as u8] as u8*;
    if ((bytes[0] as i32) != 10) return 6;
    if ((bytes[1] as i32) != 200) return 7;
    if ((bytes[2] as i32) != 255) return 8;
    if ((bytes[3] as i32) != 7) return 9;
  }
  return 0;
}

export function test_unsigned_float_and_i64_casts(): i32 {
  // 0x80000000 = 2147483648 (negative if treated as signed i32)
  let bigU32: u32 = (2147483647 as u32) + (1 as u32);
  let f64Val: f64 = bigU32 as f64;
  if (f64Val != 2147483648.0) return 1;

  let f32Val: f32 = bigU32 as f32;
  if ((f32Val as f64) != 2147483648.0) return 2;

  let backU32: u32 = 3000000000.0 as u32;
  if (backU32 != (3000000000u64 as u32)) return 3;

  let backU32FromF32: u32 = (2147483648.0 as f32) as u32;
  if (backU32FromF32 != bigU32) return 4;

  let asI64: i64 = bigU32 as i64;
  if (asI64 != 2147483648i64) return 5;

  let sz: usize = bigU32 as usize;
  let szI64: i64 = sz as i64;
  if (szI64 != 2147483648i64) return 6;
  return 0;
}

export function test_deref_and_f32_compound_assign(): i32 {
  unsafe {
    let pi = alloc(4) as i32*;
    *pi = 10;
    *pi += 7;
    if (*pi != 17) return 1;
    *pi -= 5;
    if (*pi != 12) return 2;
  }

  unsafe {
    let pu64 = alloc(8) as u64*;
    *pu64 = 10000000000u64;
    *pu64 += 5000000000u64;
    if (*pu64 != 15000000000u64) return 3;
    *pu64 -= 2000000000u64;
    if (*pu64 != 13000000000u64) return 4;
  }

  unsafe {
    let pf32 = alloc(4) as f32*;
    *pf32 = 1.5 as f32;
    *pf32 += 2.25 as f32;
    if (((*pf32) as f64) != 3.75) return 5;
    *pf32 -= 0.5 as f32;
    if (((*pf32) as f64) != 3.25) return 6;
  }

  let fl: f32 = 2.0 as f32;
  fl += 1.5 as f32;
  if ((fl as f64) != 3.5) return 7;
  fl -= 0.25 as f32;
  if ((fl as f64) != 3.25) return 8;

  let fr = FloatRec { x: 4.0 as f32, y: 1.0 };
  fr.x += 0.5 as f32;
  if ((fr.x as f64) != 4.5) return 9;
  fr.x -= 1.25 as f32;
  if ((fr.x as f64) != 3.25) return 10;
  return 0;
}
