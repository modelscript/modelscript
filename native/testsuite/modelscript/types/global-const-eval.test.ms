// SPDX-License-Identifier: AGPL-3.0-or-later
import { INVALID_DESCRIPTOR } from "@modelscript/std/sys/pal";

newtype MyId = i32;
const NEG_NT: MyId = -1 as MyId;

const I64_MAX: i64 = ((~(0 as u64)) >> (1 as u64)) as i64;
const I64_MIN: i64 = (-9223372036854775807 as i64) - (1 as i64);

const BIT_NOT_ZERO: i32 = ~0;
const SHIFT_OR: i32 = (1 << 5) | 3;
const ARITH_I32: i32 = (-4) * 3 + 2;
const U32_SHIFT: u32 = (0xFFu32 << 8) >> 4;
const MASK_40: i64 = (1i64 << 40) - 1i64;

const U32_SHR_LOGICAL: u32 = (0xFFFFFFFFu32) >> 1;
const I32_SHR_ARITH: i32 = (-1 as i32) >> 1;
const U32_TO_I64_ZEXT: i64 = (0xFFFFFFFFu32) as i64;
const I32_TO_I64_SEXT: i64 = (-1 as i32) as i64;
const U8_WRAP: i32 = (257 as u8) as i32;
const I8_SEXT: i32 = (255 as i8) as i32;
const U16_TO_I64: i64 = ((-1) as u16) as i64;
const I16_TO_I64: i64 = ((-1) as i16) as i64;
const DIV_REM_U32: u32 = (100u32 / 7u32) * 10u32 + (100u32 % 7u32);
const DIV_REM_I32: i32 = ((-17) / 5) * 10 + ((-17) % 5);
const BIT_XOR_AND: i32 = (0xF0 ^ 0x3C) & 0xFF;
const BANG_ZERO: i32 = (!0) as i32;
const BANG_NONZERO: i32 = (!5) as i32;
const U64_FROM_NEG_SHIFT: i64 = ((0x8000000000000000u64) >> (63 as u64)) as i64;

export function test_invalid_descriptor(): i32 {
  if ((INVALID_DESCRIPTOR as i32) != -1) return 1;
  return 0;
}

export function test_newtype_neg_cast(): i32 {
  if ((NEG_NT as i32) != -1) return 1;
  return 0;
}

export function test_i64_bounds(): i32 {
  if (I64_MAX != 9223372036854775807i64) return 1;
  let zero: i64 = 0i64;
  let maxRt: i64 = ((~zero as u64) >> (1 as u64)) as i64;
  if (I64_MAX != maxRt) return 2;
  let minBase: i64 = -9223372036854775807i64;
  let minRt: i64 = minBase - 1i64;
  if (I64_MIN != minRt) return 3;
  if (I64_MIN >= (0 as i64)) return 4;
  if (I64_MIN - 1i64 != I64_MAX) return 5;
  if (U64_FROM_NEG_SHIFT != 1i64) return 6;
  return 0;
}

export function test_const_i32_expressions(): i32 {
  if (BIT_NOT_ZERO != -1) return 1;
  if (SHIFT_OR != 35) return 2;
  if (ARITH_I32 != -10) return 3;
  if (U32_SHIFT != 0x0FF0u32) return 4;
  if (U32_SHR_LOGICAL != 0x7FFFFFFFu32) return 5;
  if (I32_SHR_ARITH != -1) return 6;
  if (DIV_REM_U32 != 142u32) return 7;
  if (DIV_REM_I32 != -32) return 8;
  if (BIT_XOR_AND != 0xCC) return 9;
  if (BANG_ZERO != 1) return 10;
  if (BANG_NONZERO != 0) return 11;
  return 0;
}

export function test_const_casts_and_i64(): i32 {
  if (MASK_40 != 1099511627775i64) return 1;
  if (U32_TO_I64_ZEXT != 4294967295i64) return 2;
  if (I32_TO_I64_SEXT != -1i64) return 3;
  if (U8_WRAP != 1) return 4;
  if (I8_SEXT != -1) return 5;
  if (U16_TO_I64 != 65535i64) return 6;
  if (I16_TO_I64 != -1i64) return 7;
  return 0;
}
