// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 23 regression tests:
// - Exact Dragon4 shortest round-trip float formatting (formatF64Ecma / formatF64Shortest / JSON)
// - RFC 8785 JCS binary64 round-trip canonicalization & overflow rejection
// - Regex UTF-8 `.`, `$1`/`$2`/`$$` capture expansion, and O(n*m) unanchored find()
// - TzifZone RFC 8536 TZif v2 binary parser + Asia/Riyadh & Europe/Istanbul lookup
// - CBOR IEEE-754 float16 (0xf9) decoding (normal, negative, subnormal, +Inf, NaN)
import { CborReader } from "@modelscript/std/data/cbor";
import { canonicalizeJson } from "@modelscript/std/data/jcs";
import { JsonValue, stringifyJson } from "@modelscript/std/json/value";
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { compileRegex } from "@modelscript/std/regex";
import { assertEqual, assertTrue } from "@modelscript/std/test/assert";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { formatF64Ecma, formatF64Shortest } from "@modelscript/std/text/float-fmt";
import { parseF64 } from "@modelscript/std/text/parse";
import { String } from "@modelscript/std/text/string";
import { TimeZone, TzifZone } from "@modelscript/std/time";

function bitsOf(v: f64): u64 {
  let out: u64 = 0 as u64;
  unsafe {
    let slot = alloc(8);
    store<f64>(slot, v);
    out = load<u64>(slot);
  }
  return out;
}

function checkRoundTrip(v: f64): bool {
  let s = formatF64Ecma(v);
  let p = parseF64(s) catch (_e) {
    return false;
  };
  return bitsOf(p) == bitsOf(v);
}

export function test_dragon4_float_fmt_and_json(): i32 {
  arenaInit(16);
  if (!formatF64Ecma(0.0).equals("0")) return 1;
  if (!formatF64Ecma(-0.0).equals("0")) return 2;
  if (!formatF64Shortest(-0.0).equals("-0")) return 3;
  if (!formatF64Ecma(0.1).equals("0.1")) return 4;
  if (!formatF64Ecma(0.2).equals("0.2")) return 5;
  if (!formatF64Ecma(0.3).equals("0.3")) return 6;
  if (!formatF64Ecma(1.0e-7).equals("1e-7")) return 7;
  if (!formatF64Ecma(1.0e20).equals("100000000000000000000")) return 8;
  if (!formatF64Ecma(1.0e21).equals("1e+21")) return 9;
  if (!formatF64Ecma(1.0000000000000002).equals("1.0000000000000002")) return 10;
  if (!formatF64Ecma(5.0e-324).equals("5e-324")) return 11;
  if (!formatF64Ecma(1.7976931348623157e308).equals("1.7976931348623157e+308")) return 12;

  // Bit-for-bit round-trip check across tricky values.
  if (!checkRoundTrip(0.1)) return 13;
  if (!checkRoundTrip(0.3)) return 14;
  if (!checkRoundTrip(1.0000000000000002)) return 15;
  if (!checkRoundTrip(5.0e-324)) return 16;
  if (!checkRoundTrip(1.7976931348623157e308)) return 17;
  if (!checkRoundTrip(-3.141592653589793)) return 18;
  if (!checkRoundTrip(1.0e21)) return 19;

  // JSON serializer uses exact formatting.
  let j = stringifyJson(JsonValue.Number(1.0000000000000002));
  if (!j.equals("1.0000000000000002")) return 20;
  return 0;
}

export function test_jcs_rfc8785_numbers(): i32 {
  arenaInit(16);
  try {
    let c1 = canonicalizeJson("{\"n\":0.1000000000000000055511151231257827021181583404541015625}");
    if (!c1.equals("{\"n\":0.1}")) return 1;
    let c2 = canonicalizeJson("{\"n\":1e20}");
    if (!c2.equals("{\"n\":100000000000000000000}")) return 2;
    let c3 = canonicalizeJson("{\"n\":1e21}");
    if (!c3.equals("{\"n\":1e+21}")) return 3;
    let c4 = canonicalizeJson("{\"n\":-0.0}");
    if (!c4.equals("{\"n\":0}")) return 4;
  } catch (_e) {
    return 99;
  }

  // Out-of-range 1e999 must be rejected.
  let rejected = false;
  try {
    let _bad = canonicalizeJson("{\"n\":1e999}");
  } catch (_e) {
    rejected = true;
  }
  if (!rejected) return 5;
  return 0;
}

export function test_regex_utf8_dot_captures_and_linear_find(): i32 {
  arenaInit(16);
  try {
    // UTF-8 `.` matches multi-byte codepoints cleanly.
    let r1 = compileRegex("^caf.$");
    if (!r1.isFullMatch("café")) return 1;
    let r2 = compileRegex("^.$");
    if (!r2.isFullMatch("😀")) return 2;
    if (r2.isFullMatch("ab")) return 3;

    // `$1`, `$2`, `$$` capture expansion in replaceAll.
    let r3 = compileRegex("([a-z]+)=([0-9]+)");
    let replaced = r3.replaceAll("a=1 b=2", "$2:$1($$)");
    if (!replaced.equals("1:a($) 2:b($)")) return 4;

    // Unanchored find() returns leftmost match index in O(n*m).
    let buf = new ByteBuffer(2048);
    for (let i: i32 = 0; i < 2000; i += 1) {
      buf.writeByte(97); // 'a'
    }
    buf.writeByte(98); // 'b'
    let r4 = compileRegex("a+b");
    if (assertEqual(r4.find(buf.toView()), 0) != 0) return 5;
    let r5 = compileRegex("ab");
    if (assertEqual(r5.find(buf.toView()), 1999) != 0) return 6;
    let r6 = compileRegex("xyz");
    if (assertEqual(r6.find(buf.toView()), -1) != 0) return 7;
    return 0;
  } catch (_e) {
    return 99;
  }
}

function writeBeU32(buf: ByteBuffer, v: u32): void {
  buf.writeByte(((v >> (24 as u32)) & 0xffu32) as i32);
  buf.writeByte(((v >> (16 as u32)) & 0xffu32) as i32);
  buf.writeByte(((v >> (8 as u32)) & 0xffu32) as i32);
  buf.writeByte((v & 0xffu32) as i32);
}

function writeBeI64(buf: ByteBuffer, v: i64): void {
  let u = v as u64;
  writeBeU32(buf, (u >> (32 as u64)) as u32);
  writeBeU32(buf, (u & (0xffffffff as u64)) as u32);
}

export function test_tzif_v2_parser_and_global_zones(): i32 {
  arenaInit(16);
  // New embedded fallback zones.
  let riyadh = TimeZone.find("Asia/Riyadh");
  if (riyadh == null || riyadh.stdOffsetMinutes != 180) return 1;
  let ist = TimeZone.find("Europe/Istanbul");
  if (ist == null || ist.stdOffsetMinutes != 180) return 2;

  // Build synthetic RFC 8536 TZif v2 binary with 2 64-bit transitions:
  // type 0: STD (+00:00), type 1: DST (+01:00)
  // t=1000 -> type 1 (+60 min), t=2000 -> type 0 (+0 min)
  let buf = new ByteBuffer(160);
  // v1 header (44 bytes, empty v1 data block)
  buf.writeString("TZif2" as u8*);
  for (let i: i32 = 0; i < 15; i += 1) buf.writeByte(0);
  writeBeU32(buf, 0u32); // isutcnt
  writeBeU32(buf, 0u32); // isstdcnt
  writeBeU32(buf, 0u32); // leapcnt
  writeBeU32(buf, 0u32); // timecnt
  writeBeU32(buf, 0u32); // typecnt
  writeBeU32(buf, 0u32); // charcnt

  // v2 header (44 bytes)
  buf.writeString("TZif2" as u8*);
  for (let i: i32 = 0; i < 15; i += 1) buf.writeByte(0);
  writeBeU32(buf, 0u32); // isutcnt
  writeBeU32(buf, 0u32); // isstdcnt
  writeBeU32(buf, 0u32); // leapcnt
  writeBeU32(buf, 2u32); // timecnt = 2
  writeBeU32(buf, 2u32); // typecnt = 2
  writeBeU32(buf, 0u32); // charcnt

  // 2 x 64-bit transition times
  writeBeI64(buf, 1000 as i64);
  writeBeI64(buf, 2000 as i64);
  // 2 x type indices
  buf.writeByte(1);
  buf.writeByte(0);
  // ttinfo 0: +0 sec, isdst=0, idx=0
  writeBeU32(buf, 0u32);
  buf.writeByte(0);
  buf.writeByte(0);
  // ttinfo 1: +3600 sec, isdst=1, idx=0
  writeBeU32(buf, 3600u32);
  buf.writeByte(1);
  buf.writeByte(0);

  try {
    let z = TzifZone.parse(buf.data, buf.len, "Test/Zone");
    if (assertEqual(z.offsetAtUnix(500 as i64).totalMinutes, 0) != 0) return 3;
    if (assertEqual(z.offsetAtUnix(1000 as i64).totalMinutes, 60) != 0) return 4;
    if (assertEqual(z.offsetAtUnix(1500 as i64).totalMinutes, 60) != 0) return 5;
    if (assertEqual(z.offsetAtUnix(2000 as i64).totalMinutes, 0) != 0) return 6;
    if (assertEqual(z.offsetAtUnix(9999 as i64).totalMinutes, 0) != 0) return 7;
    return 0;
  } catch (_e) {
    return 99;
  }
}

export function test_cbor_float16_decode(): i32 {
  arenaInit(16);
  let buf = new ByteBuffer(20);
  // 1.0 (0xf9 0x3c 0x00)
  buf.writeByte(0xf9); buf.writeByte(0x3c); buf.writeByte(0x00);
  // -2.0 (0xf9 0xc0 0x00)
  buf.writeByte(0xf9); buf.writeByte(0xc0); buf.writeByte(0x00);
  // smallest positive subnormal 2^-24 = 5.960464477539063e-8 (0xf9 0x00 0x01)
  buf.writeByte(0xf9); buf.writeByte(0x00); buf.writeByte(0x01);
  // +Infinity (0xf9 0x7c 0x00)
  buf.writeByte(0xf9); buf.writeByte(0x7c); buf.writeByte(0x00);
  // NaN (0xf9 0x7e 0x00)
  buf.writeByte(0xf9); buf.writeByte(0x7e); buf.writeByte(0x00);

  let r = new CborReader(buf.data, buf.len);
  try {
    let v1 = r.readF64();
    if (v1 != 1.0) return 1;
    let v2 = r.readF64();
    if (v2 != -2.0) return 2;
    let v3 = r.readF64();
    if (v3 != 5.9604644775390625e-8) return 3;
    let v4 = r.readF64();
    if (v4 != (1.0 / 0.0)) return 4;
    let v5 = r.readF64();
    if (assertTrue(v5 != v5) != 0) return 5;
    return 0;
  } catch (_e) {
    return 99;
  }
}
