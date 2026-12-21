// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 17 tests: core (math/num/bigint/index), fmt (split/overloads/template), encoding (base32), text (parse radix/join/writeToBuffer).
import { arenaInit } from "@modelscript/std/mem/arena";
import { Vector } from "@modelscript/std/coll/vector";
import {
  BigInt,
  INFINITY,
  NAN,
  Send,
  SipHasher,
  Sync,
  absF32,
  acosh,
  asinh,
  atanh,
  cbrt,
  ceil,
  ceilF32,
  checkedAddI64,
  checkedMulI64,
  checkedSubI64,
  checkedSubUsize,
  clampI64,
  clz32,
  clz64,
  copysign,
  copysignF32,
  cosh,
  ctz32,
  ctz64,
  floor,
  floorF32,
  fma,
  fmod,
  hypot,
  isFinite,
  isInf,
  isNaN,
  maxF32,
  minF32,
  nearest,
  nearestF32,
  popcount32,
  popcount64,
  rotl32,
  rotl64,
  rotr32,
  rotr64,
  saturatingAddI64,
  saturatingSubI64,
  sipHash24,
  sipHash24Slice,
  sinh,
  sqrt,
  sqrtF32,
  tanh,
  trunc,
  truncF32,
} from "@modelscript/std/core";
import {
  abs as mathAbs,
  ceil as mathCeil,
  floor as mathFloor,
  max as mathMax,
  min as mathMin,
  sqrt as mathSqrt,
} from "@modelscript/std/core/math";
import {
  Formatter,
  fmtFloat,
  fmtInt,
  fmtStr,
  fmtU64,
  format,
  formatF64,
  formatI32,
  formatTemplate,
} from "@modelscript/std/fmt";
import { base32Decode, base32Encode } from "@modelscript/std/encoding";
import {
  ByteBuffer,
  String,
  parseI64Radix,
  parseU64,
  parseU64Radix,
  writeToBuffer,
} from "@modelscript/std/text";
import { assertEqual, assertFalse, assertNearF64, assertTrue } from "@modelscript/std/test/assert";

function sv(s: u8*): String {
  return String.fromCString(s as usize);
}

class MarkerSendSync implements Send, Sync {
  v: i32;
  constructor(v: i32) { this.v = v; }
}

export function test_core_barrel_and_hash(): i32 {
  arenaInit(16);
  // SipHash-2-4 RFC/reference vector: key 00..0f, msg 00..0e (15 bytes) => a129ca6149be45e5
  let k0: u64 = 0x0706050403020100 as u64;
  let k1: u64 = 0x0f0e0d0c0b0a0908 as u64;
  let msg = b"\x00\x01\x02\x03\x04\x05\x06\x07\x08\x09\x0a\x0b\x0c\x0d\x0e";
  let h1 = sipHash24(k0, k1, msg.data, msg.len as usize);
  let h2 = sipHash24Slice(k0, k1, msg);
  if (h1 != (0xa129ca6149be45e5 as u64)) return 1;
  if (h2 != h1) return 2;

  let sh = new SipHasher(k0, k1);
  sh.write(msg.data, 5);
  sh.write(msg.data + 5, 10);
  if (sh.finish() != h1) return 3;

  let mk = new MarkerSendSync(99);
  if (assertEqual(mk.v, 99) != 0) return 4;

  // Remaining math barrel re-exports compile & work
  if (assertNearF64(hypot(3.0, 4.0), 5.0, 1.0e-12) != 0) return 5;
  if (assertNearF64(nearest(2.5), 2.0, 0.0) != 0) return 6;
  if (assertNearF64(trunc(-2.9), -2.0, 0.0) != 0) return 7;
  if (assertNearF64(copysign(3.0, -1.0), -3.0, 0.0) != 0) return 8;
  if (assertTrue(absF32(-2.5 as f32) == (2.5 as f32)) != 0) return 9;
  if (assertTrue(sqrtF32(9.0 as f32) == (3.0 as f32)) != 0) return 10;
  if (assertTrue(floorF32(2.7 as f32) == (2.0 as f32)) != 0) return 11;
  if (assertTrue(ceilF32(2.1 as f32) == (3.0 as f32)) != 0) return 12;
  if (assertTrue(nearestF32(2.5 as f32) == (2.0 as f32)) != 0) return 13;
  if (assertTrue(truncF32(-2.9 as f32) == (-2.0 as f32)) != 0) return 14;
  if (assertTrue(minF32(1.0 as f32, 2.0 as f32) == (1.0 as f32)) != 0) return 15;
  if (assertTrue(maxF32(1.0 as f32, 2.0 as f32) == (2.0 as f32)) != 0) return 16;
  if (assertTrue(copysignF32(3.0 as f32, -1.0 as f32) == (-3.0 as f32)) != 0) return 17;
  if (clampI64(50 as i64, 0 as i64, 10 as i64) != (10 as i64)) return 18;
  if (checkedSubUsize(10, 3) != (7 as usize)) return 19;
  return 0;
}

export function test_core_math_new_functions(): i32 {
  let nanVal = 0.0 / 0.0;
  let infVal = 1.0 / 0.0;
  if (assertTrue(isNaN(nanVal)) != 0) return 1;
  if (assertFalse(isFinite(nanVal)) != 0) return 2;
  if (assertFalse(isInf(nanVal)) != 0) return 3;
  if (assertTrue(isInf(INFINITY)) != 0) return 4;
  if (assertTrue(isInf(-INFINITY)) != 0) return 5;
  if (assertFalse(isFinite(INFINITY)) != 0) return 6;
  if (assertTrue(isFinite(42.5)) != 0) return 7;

  // cbrt
  if (assertNearF64(cbrt(27.0), 3.0, 1.0e-14) != 0) return 10;
  if (assertNearF64(cbrt(-8.0), -2.0, 1.0e-14) != 0) return 11;
  if (assertNearF64(cbrt(0.0), 0.0, 0.0) != 0) return 12;
  if (assertNearF64(cbrt(1.0e30), 1.0e10, 1.0e-4) != 0) return 13;
  if (assertNearF64(cbrt(1.0e-30), 1.0e-10, 1.0e-24) != 0) return 14;
  if (assertTrue(isInf(cbrt(infVal))) != 0) return 15;
  if (assertTrue(isNaN(cbrt(nanVal))) != 0) return 16;

  // asinh / acosh / atanh
  if (assertNearF64(asinh(0.0), 0.0, 0.0) != 0) return 20;
  if (assertNearF64(sinh(asinh(1.5)), 1.5, 1.0e-12) != 0) return 21;
  if (assertNearF64(sinh(asinh(-1.0e-10)), -1.0e-10, 1.0e-22) != 0) return 22;
  if (assertNearF64(asinh(1.0e10), 23.7189981105004, 1.0e-10) != 0) return 23;
  if (assertNearF64(acosh(1.0), 0.0, 0.0) != 0) return 24;
  if (assertNearF64(cosh(acosh(1.05)), 1.05, 1.0e-12) != 0) return 25;
  if (assertNearF64(cosh(acosh(5.0)), 5.0, 1.0e-12) != 0) return 26;
  if (assertTrue(isNaN(acosh(0.5))) != 0) return 27;
  if (assertNearF64(atanh(0.0), 0.0, 0.0) != 0) return 28;
  if (assertNearF64(tanh(atanh(0.5)), 0.5, 1.0e-12) != 0) return 29;
  if (assertNearF64(tanh(atanh(-0.9)), -0.9, 1.0e-12) != 0) return 30;
  if (assertTrue(isInf(atanh(1.0)) && atanh(1.0) > 0.0) != 0) return 31;
  if (assertTrue(isInf(atanh(-1.0)) && atanh(-1.0) < 0.0) != 0) return 32;
  if (assertTrue(isNaN(atanh(1.5))) != 0) return 33;

  // fma: exact cancellation test where naive (1 + 2^-27)*(1 + 2^-27) - (1 + 2^-26) loses 2^-54
  let eps = 1.0 / 134217728.0; // 2^-27
  let x = 1.0 + eps;
  let exactRem = fma(x, x, -(1.0 + 2.0 * eps));
  if (assertNearF64(exactRem, eps * eps, 1.0e-30) != 0) return 40;
  if (assertNearF64(fma(3.0, 4.0, 5.0), 17.0, 0.0) != 0) return 41;
  if (assertTrue(isNaN(fma(nanVal, 1.0, 2.0))) != 0) return 42;
  if (assertNearF64(fma(1.0e200, 1.0e-200, 2.0), 3.0, 1.0e-14) != 0) return 43;

  // fmod
  if (assertNearF64(fmod(5.3, 2.0), 1.3, 1.0e-14) != 0) return 50;
  if (assertNearF64(fmod(-5.3, 2.0), -1.3, 1.0e-14) != 0) return 51;
  if (assertNearF64(fmod(5.3, -2.0), 1.3, 1.0e-14) != 0) return 52;
  if (assertNearF64(fmod(1.5, 5.0), 1.5, 0.0) != 0) return 53;
  if (assertTrue(isNaN(fmod(1.0, 0.0))) != 0) return 54;
  if (assertTrue(isNaN(fmod(infVal, 1.0))) != 0) return 55;
  if (assertNearF64(fmod(1.5, infVal), 1.5, 0.0) != 0) return 56;
  return 0;
}

export function test_core_math_f64_and_f32(): i32 {
  if (assertTrue(sqrtF32(16.0 as f32) == (4.0 as f32)) != 0) return 17;
  if (assertNearF64(mathSqrt(25.0), 5.0, 0.0) != 0) return 18;
  if (assertTrue(floorF32(2.9 as f32) == (2.0 as f32)) != 0) return 19;
  if (assertNearF64(mathFloor(2.9), 2.0, 0.0) != 0) return 20;
  if (assertTrue(ceilF32(2.1 as f32) == (3.0 as f32)) != 0) return 21;
  if (assertNearF64(mathCeil(2.1), 3.0, 0.0) != 0) return 22;
  // Also verify sqrt/floor/ceil from core barrel
  if (assertNearF64(sqrt(9.0), 3.0, 0.0) != 0) return 23;
  if (assertNearF64(floor(1.9), 1.0, 0.0) != 0) return 24;
  if (assertNearF64(ceil(1.1), 2.0, 0.0) != 0) return 25;
  // Verify f64 abs/min/max remain intact
  if (assertNearF64(mathAbs(-9.0), 9.0, 0.0) != 0) return 26;
  if (assertNearF64(mathMin(-9.0, 4.0), -9.0, 0.0) != 0) return 27;
  if (assertNearF64(mathMax(-9.0, 4.0), 4.0, 0.0) != 0) return 28;
  return 0;
}

export function test_core_num_bitops_and_checked(): i32 {
  // 32-bit bit ops
  if (assertEqual(clz32(0 as u32), 32) != 0) return 1;
  if (assertEqual(clz32(1 as u32), 31) != 0) return 2;
  if (assertEqual(clz32(0x80000000 as u32), 0) != 0) return 3;
  if (assertEqual(clz32(0x00F00000 as u32), 8) != 0) return 4;

  if (assertEqual(ctz32(0 as u32), 32) != 0) return 5;
  if (assertEqual(ctz32(1 as u32), 0) != 0) return 6;
  if (assertEqual(ctz32(0x80000000 as u32), 31) != 0) return 7;
  if (assertEqual(ctz32(0x00000100 as u32), 8) != 0) return 8;

  if (assertEqual(popcount32(0 as u32), 0) != 0) return 9;
  if (assertEqual(popcount32(0xFFFFFFFF as u32), 32) != 0) return 10;
  if (assertEqual(popcount32(0xA5A5A5A5 as u32), 16) != 0) return 11;

  if (rotl32(0x12345678 as u32, 0 as u32) != (0x12345678 as u32)) return 12;
  if (rotl32(0x12345678 as u32, 32 as u32) != (0x12345678 as u32)) return 13;
  if (rotl32(0x12345678 as u32, 4 as u32) != (0x23456781 as u32)) return 14;
  if (rotr32(0x12345678 as u32, 4 as u32) != (0x81234567 as u32)) return 15;
  if (rotr32(0x12345678 as u32, 0 as u32) != (0x12345678 as u32)) return 16;

  // 64-bit bit ops
  if (assertEqual(clz64(0 as u64), 64) != 0) return 20;
  if (assertEqual(clz64(1 as u64), 63) != 0) return 21;
  if (assertEqual(clz64((1 as u64) << (63 as u64)), 0) != 0) return 22;
  if (assertEqual(clz64(0x0000000080000000 as u64), 32) != 0) return 23;

  if (assertEqual(ctz64(0 as u64), 64) != 0) return 24;
  if (assertEqual(ctz64(1 as u64), 0) != 0) return 25;
  if (assertEqual(ctz64((1 as u64) << (63 as u64)), 63) != 0) return 26;
  if (assertEqual(ctz64((1 as u64) << (32 as u64)), 32) != 0) return 27;

  if (assertEqual(popcount64(0 as u64), 0) != 0) return 28;
  if (assertEqual(popcount64(0xFFFFFFFFFFFFFFFF as u64), 64) != 0) return 29;
  if (assertEqual(popcount64(0x0123456789ABCDEF as u64), 32) != 0) return 30;

  if (rotl64(0x0123456789ABCDEF as u64, 0 as u64) != (0x0123456789ABCDEF as u64)) return 31;
  if (rotl64(0x0123456789ABCDEF as u64, 64 as u64) != (0x0123456789ABCDEF as u64)) return 32;
  if (rotl64(0x0123456789ABCDEF as u64, 8 as u64) != (0x23456789ABCDEF01 as u64)) return 33;
  if (rotr64(0x0123456789ABCDEF as u64, 8 as u64) != (0xEF0123456789ABCD as u64)) return 34;

  // Checked & saturating i64 arithmetic
  let maxI64: i64 = 9223372036854775807 as i64;
  let minI64: i64 = (-9223372036854775807 as i64) - (1 as i64);

  if (assertTrue(checkedAddI64(maxI64, 1 as i64) == null) != 0) return 40;
  if (assertTrue(checkedAddI64(minI64, -1 as i64) == null) != 0) return 41;
  if ((checkedAddI64(10 as i64, 32 as i64) ?? (0 as i64)) != (42 as i64)) return 42;

  if (assertTrue(checkedSubI64(minI64, 1 as i64) == null) != 0) return 43;
  if (assertTrue(checkedSubI64(maxI64, -1 as i64) == null) != 0) return 44;
  if ((checkedSubI64(50 as i64, 8 as i64) ?? (0 as i64)) != (42 as i64)) return 45;

  if (assertTrue(checkedMulI64(maxI64, 2 as i64) == null) != 0) return 46;
  if (assertTrue(checkedMulI64(minI64, -1 as i64) == null) != 0) return 47;
  if (assertTrue(checkedMulI64(-1 as i64, minI64) == null) != 0) return 48;
  if ((checkedMulI64(6 as i64, 7 as i64) ?? (0 as i64)) != (42 as i64)) return 49;
  if ((checkedMulI64(minI64, 0 as i64) ?? (-1 as i64)) != (0 as i64)) return 50;

  if (saturatingAddI64(maxI64, 100 as i64) != maxI64) return 51;
  if (saturatingAddI64(minI64, -100 as i64) != minI64) return 52;
  if (saturatingAddI64(10 as i64, 5 as i64) != (15 as i64)) return 53;

  if (saturatingSubI64(minI64, 100 as i64) != minI64) return 54;
  if (saturatingSubI64(maxI64, -100 as i64) != maxI64) return 55;
  if (saturatingSubI64(10 as i64, 5 as i64) != (5 as i64)) return 56;
  return 0;
}

export function test_core_bigint(): i32 {
  arenaInit(64);
  let z = BigInt.fromI64(0 as i64);
  if (assertTrue(z.isZero()) != 0) return 1;
  if (assertTrue(z.toString().equals(sv("0" as u8*))) != 0) return 2;

  let minI64: i64 = (-9223372036854775807 as i64) - (1 as i64);
  let bMin = BigInt.fromI64(minI64);
  if (assertTrue(bMin.toString().equals(sv("-9223372036854775808" as u8*))) != 0) return 3;
  if (assertTrue(bMin.abs().toString().equals(sv("9223372036854775808" as u8*))) != 0) return 4;

  let negZero = BigInt.fromString(sv("-0000" as u8*)) catch (e) { return 5; };
  if (assertTrue(negZero.isZero() && negZero.equals(z)) != 0) return 6;

  // Reject invalid strings
  let bad1 = BigInt.fromString(sv("" as u8*)) catch BigInt.fromI64(-999 as i64);
  if (assertTrue(bad1.equals(BigInt.fromI64(-999 as i64))) != 0) return 7;
  let bad2 = BigInt.fromString(sv("-" as u8*)) catch BigInt.fromI64(-999 as i64);
  if (assertTrue(bad2.equals(BigInt.fromI64(-999 as i64))) != 0) return 8;
  let bad3 = BigInt.fromString(sv("12a3" as u8*)) catch BigInt.fromI64(-999 as i64);
  if (assertTrue(bad3.equals(BigInt.fromI64(-999 as i64))) != 0) return 9;

  // Large arithmetic (> 128-bit)
  let a = BigInt.fromString(sv("123456789012345678901234567890" as u8*)) catch (e) { return 10; };
  let b = BigInt.fromString(sv("987654321098765432109876543210" as u8*)) catch (e) { return 11; };
  let sum = a.add(b);
  if (assertTrue(sum.toString().equals(sv("1111111110111111111011111111100" as u8*))) != 0) return 12;

  let diff = a.sub(b);
  if (assertTrue(diff.toString().equals(sv("-864197532086419753208641975320" as u8*))) != 0) return 13;

  let prod = a.mul(b);
  if (assertTrue(prod.toString().equals(sv("121932631137021795226185032733622923332237463801111263526900" as u8*))) != 0) return 14;

  // div/rem identity: q * b + r == prod + 7
  let seven = BigInt.fromI64(7 as i64);
  let dividend = prod.add(seven);
  let q = dividend.div(b) catch (e) { return 15; };
  let r = dividend.rem(b) catch (e) { return 16; };
  if (assertTrue(q.equals(a)) != 0) return 17;
  if (assertTrue(r.equals(seven)) != 0) return 18;
  if (assertTrue(q.mul(b).add(r).equals(dividend)) != 0) return 19;

  // Negative div/rem semantics (truncate toward zero)
  let n7 = BigInt.fromI64(-7 as i64);
  let p3 = BigInt.fromI64(3 as i64);
  let n3 = BigInt.fromI64(-3 as i64);
  let q1 = n7.div(p3) catch (e) { return 20; };
  let r1 = n7.rem(p3) catch (e) { return 21; };
  if (assertTrue(q1.toString().equals(sv("-2" as u8*))) != 0) return 22;
  if (assertTrue(r1.toString().equals(sv("-1" as u8*))) != 0) return 23;
  let q2 = n7.div(n3) catch (e) { return 24; };
  let r2 = n7.rem(n3) catch (e) { return 25; };
  if (assertTrue(q2.toString().equals(sv("2" as u8*))) != 0) return 26;
  if (assertTrue(r2.toString().equals(sv("-1" as u8*))) != 0) return 27;

  // Division by zero throws
  let dz = a.div(z) catch BigInt.fromI64(-77 as i64);
  if (assertTrue(dz.equals(BigInt.fromI64(-77 as i64))) != 0) return 28;
  let rz = a.rem(z) catch BigInt.fromI64(-77 as i64);
  if (assertTrue(rz.equals(BigInt.fromI64(-77 as i64))) != 0) return 29;

  // compare / neg
  if (assertTrue(a.compare(b) < 0) != 0) return 30;
  if (assertTrue(b.compare(a) > 0) != 0) return 31;
  if (assertTrue(a.compare(a) == 0) != 0) return 32;
  if (assertTrue(a.neg().compare(a) < 0) != 0) return 33;
  if (assertTrue(a.neg().neg().equals(a)) != 0) return 34;
  return 0;
}

export function test_fmt_overloads_and_template(): i32 {
  arenaInit(16);
  // Overloaded format(...)
  if (assertTrue(format(-42 as i32).equals(sv("-42" as u8*))) != 0) return 1;
  if (assertTrue(format(-9223372036854775807 as i64).equals(sv("-9223372036854775807" as u8*))) != 0) return 2;
  if (assertTrue(format(18446744073709551615 as u64).equals(sv("18446744073709551615" as u8*))) != 0) return 3;
  if (assertTrue(format(3.14 as f64).equals(sv("3.14" as u8*))) != 0) return 4;
  if (assertTrue(format(2.0 as f64).equals(sv("2" as u8*))) != 0) return 5;
  if (assertTrue(format(0.0 / 0.0).equals(sv("nan" as u8*))) != 0) return 6;
  if (assertTrue(format(INFINITY).equals(sv("inf" as u8*))) != 0) return 7;
  if (assertTrue(format(-INFINITY).equals(sv("-inf" as u8*))) != 0) return 8;
  if (assertTrue(format(true).equals(sv("true" as u8*))) != 0) return 9;
  if (assertTrue(format(false).equals(sv("false" as u8*))) != 0) return 10;
  if (assertTrue(format(sv("hello" as u8*)).equals(sv("hello" as u8*))) != 0) return 11;

  // Backwards-compatible functions
  if (assertTrue(formatI32(12).equals(sv("12" as u8*))) != 0) return 12;
  if (assertTrue(formatF64(1.5, 2).equals(sv("1.50" as u8*))) != 0) return 13;
  if (assertTrue(fmtInt(255 as i64, sv(":X" as u8*)).equals(sv("FF" as u8*))) != 0) return 14;
  if (assertTrue(fmtU64(10 as u64, sv(":04x" as u8*)).equals(sv("000a" as u8*))) != 0) return 15;
  if (assertTrue(fmtFloat(2.5, sv(":.1f" as u8*)).equals(sv("2.5" as u8*))) != 0) return 16;
  if (assertTrue(fmtStr(sv("a" as u8*), sv(":>3" as u8*)).equals(sv("  a" as u8*))) != 0) return 17;

  let fm = new Formatter();
  fm.text("ok");
  if (assertTrue(fm.toView().equals(sv("ok" as u8*))) != 0) return 18;

  // formatTemplate
  let args = new Vector<String>(4);
  args.push(sv("Alice" as u8*));
  args.push(sv("42" as u8*));
  if (assertTrue(formatTemplate(sv("Hello, {}! Count={}" as u8*), args).equals(sv("Hello, Alice! Count=42" as u8*))) != 0) return 19;
  if (assertTrue(formatTemplate(sv("{1} before {0}, again {1}" as u8*), args).equals(sv("42 before Alice, again 42" as u8*))) != 0) return 20;
  if (assertTrue(formatTemplate(sv("{{escaped}} {} {9}" as u8*), args).equals(sv("{escaped} Alice {9}" as u8*))) != 0) return 21;
  return 0;
}

export function test_encoding_base32_rfc4648(): i32 {
  arenaInit(16);
  // RFC 4648 Section 10 test vectors
  if (assertTrue(base32Encode("" as u8*, 0).equals(sv("" as u8*))) != 0) return 1;
  if (assertTrue(base32Encode("f" as u8*, 1).equals(sv("MY======" as u8*))) != 0) return 2;
  if (assertTrue(base32Encode("fo" as u8*, 2).equals(sv("MZXQ====" as u8*))) != 0) return 3;
  if (assertTrue(base32Encode("foo" as u8*, 3).equals(sv("MZXW6===" as u8*))) != 0) return 4;
  if (assertTrue(base32Encode("foob" as u8*, 4).equals(sv("MZXW6YQ=" as u8*))) != 0) return 5;
  if (assertTrue(base32Encode("fooba" as u8*, 5).equals(sv("MZXW6YTB" as u8*))) != 0) return 6;
  if (assertTrue(base32Encode("foobar" as u8*, 6).equals(sv("MZXW6YTBOI======" as u8*))) != 0) return 7;

  let d0 = base32Decode(sv("" as u8*)) catch (e) { return 10; };
  if (assertEqual(d0.len, 0 as isize) != 0) return 11;
  let d1 = base32Decode(sv("MY======" as u8*)) catch (e) { return 12; };
  if (assertTrue(d1.toView().equals(sv("f" as u8*))) != 0) return 13;
  let d2 = base32Decode(sv("MZXQ====" as u8*)) catch (e) { return 14; };
  if (assertTrue(d2.toView().equals(sv("fo" as u8*))) != 0) return 15;
  let d3 = base32Decode(sv("MZXW6===" as u8*)) catch (e) { return 16; };
  if (assertTrue(d3.toView().equals(sv("foo" as u8*))) != 0) return 17;
  let d4 = base32Decode(sv("MZXW6YQ=" as u8*)) catch (e) { return 18; };
  if (assertTrue(d4.toView().equals(sv("foob" as u8*))) != 0) return 19;
  let d5 = base32Decode(sv("MZXW6YTB" as u8*)) catch (e) { return 20; };
  if (assertTrue(d5.toView().equals(sv("fooba" as u8*))) != 0) return 21;
  let d6 = base32Decode(sv("MZXW6YTBOI======" as u8*)) catch (e) { return 22; };
  if (assertTrue(d6.toView().equals(sv("foobar" as u8*))) != 0) return 23;

  // Reject invalid inputs
  let badLen = false;
  try {
    let _r1 = base32Decode(sv("ABC" as u8*));
    let _u1 = _r1.len;
  } catch (e) {
    badLen = true;
  }
  if (assertTrue(badLen) != 0) return 30;
  let badChar = false;
  try {
    let _r2 = base32Decode(sv("MZXW6Y0=" as u8*));
    let _u2 = _r2.len;
  } catch (e) {
    badChar = true;
  }
  if (assertTrue(badChar) != 0) return 31;
  let badPad = false;
  try {
    let _r3 = base32Decode(sv("MY==MY==" as u8*));
    let _u3 = _r3.len;
  } catch (e) {
    badPad = true;
  }
  if (assertTrue(badPad) != 0) return 32;
  let badPadLen = false;
  try {
    let _r4 = base32Decode(sv("MZXW6Y==" as u8*));
    let _u4 = _r4.len;
  } catch (e) {
    badPadLen = true;
  }
  if (assertTrue(badPadLen) != 0) return 33;
  let badTrailBits = false;
  try {
    let _r5 = base32Decode(sv("MZ======" as u8*));
    let _u5 = _r5.len;
  } catch (e) {
    badTrailBits = true;
  }
  if (assertTrue(badTrailBits) != 0) return 34;
  return 0;
}

export function test_text_parse_radix_join_and_buffer(): i32 {
  arenaInit(16);
  // parseI64Radix
  if ((parseI64Radix(sv("ff" as u8*), 16) catch (0 as i64)) != (255 as i64)) return 1;
  if ((parseI64Radix(sv("-1010" as u8*), 2) catch (0 as i64)) != (-10 as i64)) return 2;
  if ((parseI64Radix(sv("77" as u8*), 8) catch (0 as i64)) != (63 as i64)) return 3;
  if ((parseI64Radix(sv("z" as u8*), 36) catch (0 as i64)) != (35 as i64)) return 4;
  if ((parseI64Radix(sv("-8000000000000000" as u8*), 16) catch (0 as i64)) != ((-9223372036854775807 as i64) - (1 as i64))) return 5;
  if ((parseI64Radix(sv("10" as u8*), 1) catch (-1 as i64)) != (-1 as i64)) return 6;
  if ((parseI64Radix(sv("10" as u8*), 37) catch (-1 as i64)) != (-1 as i64)) return 7;
  if ((parseI64Radix(sv("8" as u8*), 8) catch (-1 as i64)) != (-1 as i64)) return 8;
  if ((parseI64Radix(sv("8000000000000000" as u8*), 16) catch (-1 as i64)) != (-1 as i64)) return 9;

  // parseU64 / parseU64Radix
  if ((parseU64(sv("0" as u8*)) catch (99 as u64)) != (0 as u64)) return 10;
  if ((parseU64(sv("18446744073709551615" as u8*)) catch (0 as u64)) != (0xFFFFFFFFFFFFFFFF as u64)) return 11;
  if ((parseU64(sv("18446744073709551616" as u8*)) catch (42 as u64)) != (42 as u64)) return 12;
  if ((parseU64(sv("-1" as u8*)) catch (42 as u64)) != (42 as u64)) return 13;
  if ((parseU64Radix(sv("FFFFFFFFFFFFFFFF" as u8*), 16) catch (0 as u64)) != (0xFFFFFFFFFFFFFFFF as u64)) return 14;
  if ((parseU64Radix(sv("10000000000000000" as u8*), 16) catch (42 as u64)) != (42 as u64)) return 15;
  if ((parseU64Radix(sv("1111" as u8*), 2) catch (0 as u64)) != (15 as u64)) return 16;

  // writeToBuffer re-exported from @modelscript/std/text
  let bb = new ByteBuffer(16);
  writeToBuffer(bb, 0x11223344);
  if (assertEqual(bb.len, 4 as isize) != 0) return 20;

  // String.join
  let parts = new Vector<String>(4);
  parts.push(sv("one" as u8*));
  parts.push(sv("two" as u8*));
  parts.push(sv("three" as u8*));
  if (assertTrue(String.join(parts, sv(", " as u8*)).equals(sv("one, two, three" as u8*))) != 0) return 21;
  let empty = new Vector<String>(2);
  if (assertTrue(String.join(empty, sv("," as u8*)).equals(sv("" as u8*))) != 0) return 22;
  return 0;
}
