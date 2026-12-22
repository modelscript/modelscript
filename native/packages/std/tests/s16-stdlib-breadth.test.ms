// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 1C tests: @modelscript/std/time, @modelscript/std/compress,
// extended @modelscript/std/regex, and extended @modelscript/std/http.
import { ErrorKind } from "@modelscript/std/core/error";
import { alloc } from "@modelscript/std/mem/arena";
import { bytesEqual } from "@modelscript/std/mem/bytes";
import { Vector } from "@modelscript/std/coll/vector";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import {
  DateTime,
  Instant,
  daysInMonth,
  isLeapYear,
  monotonicNowMs,
  monotonicNowNs,
  unixTimeNanoseconds,
  unixTimeSeconds,
} from "@modelscript/std/time";
import {
  adler32,
  crc32,
  crc32View,
  deflateRaw,
  gzipCompress,
  gzipDecompress,
  inflateRaw,
} from "@modelscript/std/compress";
import { RegexMatch, compileRegex } from "@modelscript/std/regex";
import {
  QueryParam,
  UrlParts,
  decodeChunkedBody,
  parseQueryString,
  parseUrl,
  urlDecode,
} from "@modelscript/std/http";

function sv(cstr: u8*): String {
  return String.fromCString(cstr as usize);
}

function s(cstr: u8*): String {
  return String.fromCString(cstr as usize);
}

// ---------- @modelscript/std/time ----------

export function test_datetime_leap_and_calendar(): i32 {
  if (isLeapYear(1900)) return 1;
  if (!isLeapYear(2000)) return 2;
  if (!isLeapYear(2024)) return 3;
  if (isLeapYear(2023)) return 4;
  if (isLeapYear(2100)) return 5;
  if (!isLeapYear(1996)) return 6;
  if (!isLeapYear(0)) return 7;
  if (isLeapYear(-100)) return 8;
  if (!isLeapYear(-400)) return 9;

  if (daysInMonth(1900, 2) != 28) return 10;
  if (daysInMonth(2000, 2) != 29) return 11;
  if (daysInMonth(2024, 2) != 29) return 12;
  if (daysInMonth(2023, 2) != 28) return 13;
  if (daysInMonth(2024, 1) != 31) return 14;
  if (daysInMonth(2024, 4) != 30) return 15;
  if (daysInMonth(2024, 6) != 30) return 16;
  if (daysInMonth(2024, 9) != 30) return 17;
  if (daysInMonth(2024, 11) != 30) return 18;
  if (daysInMonth(2024, 12) != 31) return 19;
  if (daysInMonth(2024, 0) != 0) return 20;
  if (daysInMonth(2024, 13) != 0) return 21;

  // Validate DateTime.utc with 7 args (compiler currently requires explicit millisecond arg).
  let epoch = DateTime.utc(1970, 1, 1, 0, 0, 0, 0) catch (e) { let _e = e; return 22; };
  if (epoch.millisecond != 0) return 23;
  if (epoch.toUnixSeconds() != (0 as i64)) return 24;
  if (epoch.toUnixMillis() != (0 as i64)) return 25;
  if (epoch.dayOfWeek() != 4) return 26; // Thursday

  let dtMs = DateTime.utc(2024, 2, 29, 12, 34, 56, 789) catch (e) { let _e = e; return 27; };
  if (dtMs.millisecond != 789) return 28;
  if (dtMs.dayOfWeek() != 4) return 29; // 2024-02-29 is Thursday

  // Invalid dates rejected
  let bad1 = false;
  DateTime.utc(1900, 2, 29, 0, 0, 0, 0) catch (e) { bad1 = e.kind == ErrorKind.InvalidInput; };
  if (!bad1) return 30;
  let bad2 = false;
  DateTime.utc(2024, 13, 1, 0, 0, 0, 0) catch (e) { bad2 = e.kind == ErrorKind.InvalidInput; };
  if (!bad2) return 31;
  let bad3 = false;
  DateTime.utc(2024, 4, 31, 0, 0, 0, 0) catch (e) { bad3 = e.kind == ErrorKind.InvalidInput; };
  if (!bad3) return 32;
  let bad4 = false;
  DateTime.utc(2024, 1, 1, 24, 0, 0, 0) catch (e) { bad4 = e.kind == ErrorKind.InvalidInput; };
  if (!bad4) return 33;
  let bad5 = false;
  DateTime.utc(2024, 1, 1, 0, 60, 0, 0) catch (e) { bad5 = e.kind == ErrorKind.InvalidInput; };
  if (!bad5) return 34;
  let bad6 = false;
  DateTime.utc(2024, 1, 1, 0, 0, 60, 0) catch (e) { bad6 = e.kind == ErrorKind.InvalidInput; };
  if (!bad6) return 35;
  let bad7 = false;
  DateTime.utc(2024, 1, 1, 0, 0, 0, 1000) catch (e) { bad7 = e.kind == ErrorKind.InvalidInput; };
  if (!bad7) return 36;

  // Ordering & equality
  if (!epoch.equals(DateTime.fromUnixSeconds(0 as i64))) return 37;
  if (epoch.compare(dtMs) >= 0) return 38;
  if (dtMs.compare(epoch) <= 0) return 39;
  if (epoch.compare(epoch) != 0) return 40;

  return 0;
}

export function test_datetime_unix_and_negative_timestamps(): i32 {
  // Known Unix timestamps
  let y2k = DateTime.fromUnixSeconds(946684800 as i64);
  if (y2k.year != 2000 || y2k.month != 1 || y2k.day != 1 || y2k.hour != 0 || y2k.minute != 0 || y2k.second != 0) return 1;
  if (y2k.toUnixSeconds() != (946684800 as i64)) return 2;
  if (y2k.dayOfWeek() != 6) return 3; // Saturday

  // Leap day 2000-02-29T00:00:00Z = 951782400
  let leap2k = DateTime.fromUnixSeconds(951782400 as i64);
  if (leap2k.year != 2000 || leap2k.month != 2 || leap2k.day != 29) return 4;
  if (leap2k.toUnixSeconds() != (951782400 as i64)) return 5;
  if (leap2k.dayOfWeek() != 2) return 6; // Tuesday

  // Negative pre-1970 timestamps
  let neg1 = DateTime.fromUnixSeconds(-1 as i64);
  if (neg1.year != 1969 || neg1.month != 12 || neg1.day != 31 || neg1.hour != 23 || neg1.minute != 59 || neg1.second != 59) return 7;
  if (neg1.toUnixSeconds() != (-1 as i64)) return 8;
  if (neg1.dayOfWeek() != 3) return 9; // Wednesday

  let negDay = DateTime.fromUnixSeconds(-86400 as i64);
  if (negDay.year != 1969 || negDay.month != 12 || negDay.day != 31 || negDay.hour != 0 || negDay.minute != 0 || negDay.second != 0) return 10;
  if (negDay.toUnixSeconds() != (-86400 as i64)) return 11;

  // Negative milliseconds: -1ms => 1969-12-31T23:59:59.999Z
  let negMs = DateTime.fromUnixMillis(-1 as i64);
  if (negMs.year != 1969 || negMs.month != 12 || negMs.day != 31 || negMs.hour != 23 || negMs.minute != 59 || negMs.second != 59 || negMs.millisecond != 999) return 12;
  if (negMs.toUnixMillis() != (-1 as i64)) return 13;

  // Moon landing: 1969-07-20T20:17:40Z = -14182940
  let moon = DateTime.fromUnixSeconds(-14182940 as i64);
  if (moon.year != 1969 || moon.month != 7 || moon.day != 20 || moon.hour != 20 || moon.minute != 17 || moon.second != 40) return 14;
  if (moon.toUnixSeconds() != (-14182940 as i64)) return 15;
  if (moon.dayOfWeek() != 0) return 16; // Sunday

  // addSeconds / addDays across leap year boundary
  let beforeLeap = DateTime.utc(2024, 2, 28, 23, 59, 59, 250) catch (e) { let _e = e; return 17; };
  let onLeap = beforeLeap.addSeconds(1 as i64);
  if (onLeap.year != 2024 || onLeap.month != 2 || onLeap.day != 29 || onLeap.hour != 0 || onLeap.minute != 0 || onLeap.second != 0 || onLeap.millisecond != 250) return 18;
  let afterLeap = onLeap.addDays(1 as i64);
  if (afterLeap.year != 2024 || afterLeap.month != 3 || afterLeap.day != 1 || afterLeap.millisecond != 250) return 19;
  let backBefore = afterLeap.addDays(-2 as i64);
  if (backBefore.year != 2024 || backBefore.month != 2 || backBefore.day != 28) return 20;

  return 0;
}

export function test_datetime_iso8601_and_reexports(): i32 {
  let dt = DateTime.utc(2026, 4, 7, 9, 5, 3, 42) catch (e) { let _e = e; return 1; };
  if (!dt.formatIso8601().equals(sv("2026-04-07T09:05:03Z" as u8*))) return 2;
  if (!dt.formatIso8601Millis().equals(sv("2026-04-07T09:05:03.042Z" as u8*))) return 3;

  // Parse Z with milliseconds
  let p1 = DateTime.parseIso8601(sv("2026-04-07T09:05:03.042Z" as u8*)) catch (e) { let _e = e; return 4; };
  if (!p1.equals(dt)) return 5;

  // Parse short fractional seconds (.5 -> 500ms)
  let pShort = DateTime.parseIso8601(sv("2026-04-07T09:05:03.5Z" as u8*)) catch (e) { let _e = e; return 6; };
  if (pShort.millisecond != 500) return 7;

  // Parse +02:30 offset -> subtract 2h30m to get UTC
  let pPlus = DateTime.parseIso8601(sv("2024-03-01T01:00:00+02:30" as u8*)) catch (e) { let _e = e; return 8; };
  if (!pPlus.formatIso8601().equals(sv("2024-02-29T22:30:00Z" as u8*))) return 9;

  // Parse -05:00 offset -> add 5h to get UTC
  let pMinus = DateTime.parseIso8601(sv("2023-12-31T21:15:30-05:00" as u8*)) catch (e) { let _e = e; return 10; };
  if (!pMinus.formatIso8601().equals(sv("2024-01-01T02:15:30Z" as u8*))) return 11;

  // Valid leap day Feb 29 2024
  let pLeap = DateTime.parseIso8601(sv("2024-02-29T12:00:00Z" as u8*)) catch (e) { let _e = e; return 12; };
  if (pLeap.year != 2024 || pLeap.month != 2 || pLeap.day != 29) return 13;

  // Invalid Feb 29 on non-leap year
  let badLeap = false;
  DateTime.parseIso8601(sv("2023-02-29T12:00:00Z" as u8*)) catch (e) { badLeap = e.kind == ErrorKind.InvalidInput; };
  if (!badLeap) return 14;

  // Missing timezone
  let badTz = false;
  DateTime.parseIso8601(sv("2024-01-01T00:00:00" as u8*)) catch (e) { badTz = e.kind == ErrorKind.InvalidInput; };
  if (!badTz) return 15;

  // Trailing characters
  let badTrail = false;
  DateTime.parseIso8601(sv("2024-01-01T00:00:00Z!" as u8*)) catch (e) { badTrail = e.kind == ErrorKind.InvalidInput; };
  if (!badTrail) return 16;

  // Invalid offset hour
  let badOff = false;
  DateTime.parseIso8601(sv("2024-01-01T00:00:00+25:00" as u8*)) catch (e) { badOff = e.kind == ErrorKind.InvalidInput; };
  if (!badOff) return 17;

  // Verify re-exported sys/time clock functions are accessible and return sane values.
  let _t0 = Instant.now() catch (e) { let _e = e; return 18; };
  let _ns = monotonicNowNs();
  let _ms = monotonicNowMs();
  let _uns = unixTimeNanoseconds() catch (e) { let _e = e; return 19; };
  let _usec = unixTimeSeconds() catch (e) { let _e = e; return 20; };
  if (_uns < (0 as i64) && _usec < (0 as i64)) return 21;
  let _check = _t0.nanoseconds + (_ns as i64) + (_ms as i64);
  if (_check == (-123456789 as i64)) return 22;

  return 0;
}

// ---------- @modelscript/std/compress ----------

export function test_checksums_known_vectors(): i32 {
  let digits = sv("123456789" as u8*);
  // Standard IEEE 802.3 CRC-32("123456789") = 0xCBF43926
  if (crc32(digits.data, digits.len) != (0xCBF43926 as u32)) return 1;
  if (crc32View(digits) != (0xCBF43926 as u32)) return 2;
  if (crc32(sv("" as u8*).data, 0) != (0 as u32)) return 3;

  // Test CRC-32 table path (>= 32 bytes): "123456789" repeated 5 times (45 bytes)
  let rep = sv("123456789123456789123456789123456789123456789" as u8*);
  let repCrc = crc32(rep.data, rep.len);
  // Compute bitwise reference on same input to verify table path matches
  let refCrc: u32 = 0xFFFFFFFF as u32;
  for (let i: isize = 0; i < rep.len; i += 1) {
    unsafe { refCrc = refCrc ^ (rep.data[i] as u32); }
    for (let b = 0; b < 8; b += 1) {
      if ((refCrc & (1 as u32)) != (0 as u32)) refCrc = (refCrc >> (1 as u32)) ^ (0xEDB88320 as u32);
      else refCrc = refCrc >> (1 as u32);
    }
  }
  refCrc = refCrc ^ (0xFFFFFFFF as u32);
  if (repCrc != refCrc) return 4;

  // Standard Adler-32("123456789") = 0x091E01DE
  if (adler32(digits.data, digits.len) != (0x091E01DE as u32)) return 5;
  if (adler32(sv("" as u8*).data, 0) != (1 as u32)) return 6;
  return 0;
}

export function test_gzip_and_deflate_roundtrip(): i32 {
  // 1. Empty input
  let emptyGz = gzipCompress(0 as u8*, 0);
  let emptyOut = gzipDecompress(emptyGz.data, emptyGz.len) catch (e) { let _e = e; return 1; };
  if (emptyOut.len != 0) return 2;

  // 2. Small input
  let small = sv("hello, modelscript compress!" as u8*);
  let smallGz = gzipCompress(small.data, small.len);
  let smallOut = gzipDecompress(smallGz.data, smallGz.len) catch (e) { let _e = e; return 3; };
  if (smallOut.len != small.len) return 4;
  if (!bytesEqual(smallOut.data as usize, small.data as usize, small.len as usize)) return 5;

  // 3. Repetitive input (must achieve strong compression ratio)
  let repBuf = new ByteBuffer(4096);
  let phrase = sv("ModelScript zero-GC DEFLATE/gzip compression test! " as u8*);
  for (let i = 0; i < 60; i += 1) {
    repBuf.writeView(phrase);
  }
  let repGz = gzipCompress(repBuf.data, repBuf.len);
  if (repGz.len * 5 >= repBuf.len) return 6; // expect < 20% of original size
  let repOut = gzipDecompress(repGz.data, repGz.len) catch (e) { let _e = e; return 7; };
  if (repOut.len != repBuf.len) return 8;
  if (!bytesEqual(repOut.data as usize, repBuf.data as usize, repBuf.len as usize)) return 9;

  // 4. Incompressible pseudo-random input (triggers stored-block fallback)
  let randLen: isize = 512;
  unsafe {
    let randData = alloc(randLen) as u8*;
    let seed: u32 = 0x12345678 as u32;
    for (let i: isize = 0; i < randLen; i += 1) {
      seed = seed * (1664525 as u32) + (1013904223 as u32);
      randData[i] = ((seed >> (24 as u32)) & (255 as u32)) as u8;
    }
    let randDef = deflateRaw(randData, randLen);
    let randInf = inflateRaw(randDef.data, randDef.len) catch (e) { let _e = e; return 10; };
    if (randInf.len != randLen) return 11;
    if (!bytesEqual(randInf.data as usize, randData as usize, randLen as usize)) return 12;

    let randGz = gzipCompress(randData, randLen);
    let randGzOut = gzipDecompress(randGz.data, randGz.len) catch (e) { let _e = e; return 13; };
    if (randGzOut.len != randLen) return 14;
    if (!bytesEqual(randGzOut.data as usize, randData as usize, randLen as usize)) return 15;
  }

  return 0;
}

export function test_inflate_dynamic_huffman_and_gzip_flags(): i32 {
  // Real zlib-produced RFC 1951 dynamic Huffman (BTYPE=2) stream.
  let dynBuf = new ByteBuffer(106);
  let dyn: u8*;
  unsafe { dyn = alloc(106) as u8*; }
  unsafe {
    dyn[0] = 237u8; dyn[1] = 202u8; dyn[2] = 73u8; dyn[3] = 22u8; dyn[4] = 130u8; dyn[5] = 48u8; dyn[6] = 16u8; dyn[7] = 69u8;
    dyn[8] = 209u8; dyn[9] = 185u8; dyn[10] = 171u8; dyn[11] = 248u8; dyn[12] = 238u8; dyn[13] = 192u8; dyn[14] = 22u8; dyn[15] = 97u8;
    dyn[16] = 57u8; dyn[17] = 105u8; dyn[18] = 10u8; dyn[19] = 141u8; dyn[20] = 36u8; dyn[21] = 84u8; dyn[22] = 76u8; dyn[23] = 21u8;
    dyn[24] = 216u8; dyn[25] = 172u8; dyn[26] = 94u8; dyn[27] = 14u8; dyn[28] = 139u8; dyn[29] = 96u8; dyn[30] = 32u8; dyn[31] = 14u8;
    dyn[32] = 223u8; dyn[33] = 121u8; dyn[34] = 87u8; dyn[35] = 111u8; dyn[36] = 132u8; dyn[37] = 199u8; dyn[38] = 16u8; dyn[39] = 92u8;
    dyn[40] = 7u8; dyn[41] = 91u8; dyn[42] = 248u8; dyn[43] = 217u8; dyn[44] = 163u8; dyn[45] = 229u8; dyn[46] = 23u8; dyn[47] = 238u8;
    dyn[48] = 67u8; dyn[49] = 202u8; dyn[50] = 2u8; dyn[51] = 30u8; dyn[52] = 169u8; dyn[53] = 64u8; dyn[54] = 167u8; dyn[55] = 29u8;
    dyn[56] = 205u8; dyn[57] = 231u8; dyn[58] = 13u8; dyn[59] = 207u8; dyn[60] = 215u8; dyn[61] = 237u8; dyn[62] = 92u8; dyn[63] = 127u8;
    dyn[64] = 188u8; dyn[65] = 26u8; dyn[66] = 188u8; dyn[67] = 219u8; dyn[68] = 31u8; dyn[69] = 142u8; dyn[70] = 167u8; dyn[71] = 115u8;
    dyn[72] = 117u8; dyn[73] = 169u8; dyn[74] = 27u8; dyn[75] = 99u8; dyn[76] = 157u8; dyn[77] = 167u8; dyn[78] = 118u8; dyn[79] = 233u8;
    dyn[80] = 78u8; dyn[81] = 236u8; dyn[82] = 41u8; dyn[83] = 138u8; dyn[84] = 43u8; dyn[85] = 33u8; dyn[86] = 43u8; dyn[87] = 122u8;
    dyn[88] = 163u8; dyn[89] = 97u8; dyn[90] = 36u8; dyn[91] = 136u8; dyn[92] = 250u8; dyn[93] = 24u8; dyn[94] = 44u8; dyn[95] = 28u8;
    dyn[96] = 167u8; dyn[97] = 92u8; dyn[98] = 72u8; dyn[99] = 4u8; dyn[100] = 74u8; dyn[101] = 162u8; dyn[102] = 155u8; dyn[103] = 95u8;
    dyn[104] = 113u8; dyn[105] = 95u8;
  }
  dynBuf.writeBytes(dyn, 106);

  let expected = new ByteBuffer(1024);
  for (let i = 0; i < 12; i += 1) expected.writeView(sv("the quick brown fox jumps over the lazy dog! " as u8*));
  for (let i = 0; i < 8; i += 1) expected.writeView(sv("0123456789abcdef" as u8*));
  for (let i = 0; i < 6; i += 1) expected.writeView(sv("modelscript native stdlib compress test\n" as u8*));

  let dynOut = inflateRaw(dynBuf.data, dynBuf.len) catch (e) { let _e = e; return 1; };
  if (dynOut.len != expected.len) return 2;
  if (!bytesEqual(dynOut.data as usize, expected.data as usize, expected.len as usize)) return 3;

  // Real RFC 1952 gzip with FEXTRA + FNAME + FCOMMENT + FHCRC set.
  let gz: u8*;
  unsafe { gz = alloc(61) as u8*; }
  unsafe {
    gz[0] = 31u8; gz[1] = 139u8; gz[2] = 8u8; gz[3] = 30u8; gz[4] = 0u8; gz[5] = 0u8; gz[6] = 0u8; gz[7] = 0u8;
    gz[8] = 0u8; gz[9] = 255u8; gz[10] = 4u8; gz[11] = 0u8; gz[12] = 65u8; gz[13] = 66u8; gz[14] = 67u8; gz[15] = 68u8;
    gz[16] = 116u8; gz[17] = 101u8; gz[18] = 115u8; gz[19] = 116u8; gz[20] = 46u8; gz[21] = 116u8; gz[22] = 120u8; gz[23] = 116u8;
    gz[24] = 0u8; gz[25] = 97u8; gz[26] = 32u8; gz[27] = 110u8; gz[28] = 111u8; gz[29] = 116u8; gz[30] = 101u8; gz[31] = 0u8;
    gz[32] = 81u8; gz[33] = 43u8; gz[34] = 203u8; gz[35] = 72u8; gz[36] = 205u8; gz[37] = 201u8; gz[38] = 201u8; gz[39] = 87u8;
    gz[40] = 72u8; gz[41] = 175u8; gz[42] = 202u8; gz[43] = 44u8; gz[44] = 80u8; gz[45] = 72u8; gz[46] = 203u8; gz[47] = 73u8;
    gz[48] = 76u8; gz[49] = 47u8; gz[50] = 86u8; gz[51] = 4u8; gz[52] = 0u8; gz[53] = 150u8; gz[54] = 151u8; gz[55] = 236u8;
    gz[56] = 128u8; gz[57] = 17u8; gz[58] = 0u8; gz[59] = 0u8; gz[60] = 0u8;
  }

  let flagOut = gzipDecompress(gz, 61) catch (e) { let _e = e; return 4; };
  if (!flagOut.toView().equals(sv("hello gzip flags!" as u8*))) return 5;

  // Error cases: bad magic, bad CRC, truncated stream
  let badMagic = new ByteBuffer(61);
  badMagic.writeBytes(gz, 61);
  unsafe { badMagic.data[0] = 0x1Eu8; }
  let caughtMagic = false;
  gzipDecompress(badMagic.data, badMagic.len) catch (e) { caughtMagic = e.kind == ErrorKind.InvalidInput; };
  if (!caughtMagic) return 6;

  let badCrc = new ByteBuffer(61);
  badCrc.writeBytes(gz, 61);
  unsafe { badCrc.data[53] = badCrc.data[53] ^ 1u8; }
  let caughtCrc = false;
  gzipDecompress(badCrc.data, badCrc.len) catch (e) { caughtCrc = e.kind == ErrorKind.InvalidInput; };
  if (!caughtCrc) return 7;

  let caughtTrunc = false;
  gzipDecompress(gz, 10) catch (e) { caughtTrunc = e.kind == ErrorKind.UnexpectedEof; };
  if (!caughtTrunc) return 8;

  return 0;
}

// ---------- @modelscript/std/regex ----------

export function test_regex_extended_apis(): i32 {
  let numRe = compileRegex(s("\\d+" as u8*)) catch (e) { let _e = e; return 1; };

  let m = numRe.findMatch(s("abc 123 def 456" as u8*));
  if (m == null) return 2;
  if (m.start != 4 || m.end != 7) return 3;

  if (numRe.findMatch(s("no digits here" as u8*)) != null) return 4;

  let all: Vector<RegexMatch> = numRe.findAll(s("a1 bb22 ccc333" as u8*));
  if (all.len != 3) return 5;
  if (all.get(0).start != 1 || all.get(0).end != 2) return 6;
  if (all.get(1).start != 5 || all.get(1).end != 7) return 7;
  if (all.get(2).start != 11 || all.get(2).end != 14) return 8;

  let rep1 = numRe.replace(s("x=10, y=20" as u8*), s("#" as u8*));
  if (!rep1.equals(s("x=#, y=20" as u8*))) return 9;

  let repAll = numRe.replaceAll(s("x=10, y=20, z=300" as u8*), s("#" as u8*));
  if (!repAll.equals(s("x=#, y=#, z=#" as u8*))) return 10;

  let repNone = numRe.replace(s("no match" as u8*), s("#" as u8*));
  if (!repNone.equals(s("no match" as u8*))) return 11;

  let sepRe = compileRegex(s("[,;]\\s*" as u8*)) catch (e) { let _e = e; return 12; };
  let parts = sepRe.split(s("one, two;  three,four" as u8*));
  if (parts.len != 4) return 13;
  if (!parts.get(0).equals(s("one" as u8*))) return 14;
  if (!parts.get(1).equals(s("two" as u8*))) return 15;
  if (!parts.get(2).equals(s("three" as u8*))) return 16;
  if (!parts.get(3).equals(s("four" as u8*))) return 17;

  // Zero-length match termination (must advance by >= 1 and never loop forever)
  let zeroRe = compileRegex(s("a*" as u8*)) catch (e) { let _e = e; return 18; };
  let zm = zeroRe.findAll(s("aba" as u8*));
  if (zm.len != 4) return 19; // [0..1) "a", [1..1) "", [2..3) "a", [3..3) ""
  if (zm.get(0).start != 0 || zm.get(0).end != 1) return 20;
  if (zm.get(1).start != 1 || zm.get(1).end != 1) return 21;
  if (zm.get(2).start != 2 || zm.get(2).end != 3) return 22;
  if (zm.get(3).start != 3 || zm.get(3).end != 3) return 23;

  let zeroEmpty = zeroRe.findAll(s("" as u8*));
  if (zeroEmpty.len != 1) return 24;
  if (zeroEmpty.get(0).start != 0 || zeroEmpty.get(0).end != 0) return 25;

  return 0;
}

// ---------- @modelscript/std/http ----------

export function test_http_url_query_and_chunked(): i32 {
  // HTTPS with default port, path, query, fragment
  let u1: UrlParts = parseUrl(sv("https://example.com/api/v1?a=1&b=2#top" as u8*)) catch (e) { let _e = e; return 1; };
  if (!u1.scheme.equals(sv("https" as u8*))) return 2;
  if (!u1.host.equals(sv("example.com" as u8*))) return 3;
  if (u1.port != 443) return 4;
  if (!u1.path.equals(sv("/api/v1" as u8*))) return 5;
  if (!u1.query.equals(sv("a=1&b=2" as u8*))) return 6;
  if (!u1.fragment.equals(sv("top" as u8*))) return 7;

  // HTTP default port
  let u2 = parseUrl(sv("http://localhost" as u8*)) catch (e) { let _e = e; return 8; };
  if (u2.port != 80) return 9;
  if (!u2.path.isEmpty()) return 10;

  // Explicit port + IPv6 host
  let u3 = parseUrl(sv("http://[::1]:8080/health" as u8*)) catch (e) { let _e = e; return 11; };
  if (!u3.host.equals(sv("::1" as u8*))) return 12;
  if (u3.port != 8080) return 13;
  if (!u3.path.equals(sv("/health" as u8*))) return 14;

  // Non-http scheme defaults to port -1
  let u4 = parseUrl(sv("ws://stream.local/ws" as u8*)) catch (e) { let _e = e; return 15; };
  if (u4.port != -1) return 16;

  // Invalid URLs
  let badUrl1 = false;
  parseUrl(sv("example.com/path" as u8*)) catch (e) { badUrl1 = e.kind == ErrorKind.InvalidInput; };
  if (!badUrl1) return 17;
  let badUrl2 = false;
  parseUrl(sv("http:///path" as u8*)) catch (e) { badUrl2 = e.kind == ErrorKind.InvalidInput; };
  if (!badUrl2) return 18;
  let badUrl3 = false;
  parseUrl(sv("http://example.com:99999/" as u8*)) catch (e) { badUrl3 = e.kind == ErrorKind.InvalidInput; };
  if (!badUrl3) return 19;
  let badUrl4 = false;
  parseUrl(sv("http://example.com:abc/" as u8*)) catch (e) { badUrl4 = e.kind == ErrorKind.InvalidInput; };
  if (!badUrl4) return 20;

  // urlDecode & parseQueryString
  if (!urlDecode(sv("hello+world%21%2F%3f" as u8*)).equals(s("hello world!/?" as u8*))) return 21;
  let params: Vector<QueryParam> = parseQueryString(sv("?q=a+b%26c&flag&empty=&x=42" as u8*));
  if (params.len != 4) return 22;
  if (!params.get(0).key.equals(s("q" as u8*)) || !params.get(0).value.equals(s("a b&c" as u8*))) return 23;
  if (!params.get(1).key.equals(s("flag" as u8*)) || !params.get(1).value.equals(s("" as u8*))) return 24;
  if (!params.get(2).key.equals(s("empty" as u8*)) || !params.get(2).value.equals(s("" as u8*))) return 25;
  if (!params.get(3).key.equals(s("x" as u8*)) || !params.get(3).value.equals(s("42" as u8*))) return 26;

  // RFC 9112 chunked transfer-coding (with extension & hex case)
  let chunked = sv("4;ext=1\r\nWiki\r\n5\r\npedia\r\ne\r\n in\r\n\r\nchunks.\r\n0\r\n\r\n" as u8*);
  let decoded = decodeChunkedBody(chunked) catch (e) { let _e = e; return 27; };
  if (!decoded.equals(s("Wikipedia in\r\n\r\nchunks." as u8*))) return 28;

  // Empty chunked body
  let emptyChunk = decodeChunkedBody(sv("0\r\n\r\n" as u8*)) catch (e) { let _e = e; return 29; };
  if (!emptyChunk.isEmpty()) return 30;

  // Malformed chunked bodies
  let badCh1 = false;
  decodeChunkedBody(sv("ZZ\r\nab\r\n0\r\n\r\n" as u8*)) catch (e) { badCh1 = e.kind == ErrorKind.InvalidInput; };
  if (!badCh1) return 31;
  let badCh2 = false;
  decodeChunkedBody(sv("5\r\nabc\r\n0\r\n\r\n" as u8*)) catch (e) { badCh2 = e.kind == ErrorKind.InvalidInput || e.kind == ErrorKind.UnexpectedEof; };
  if (!badCh2) return 32;
  let badCh3 = false;
  decodeChunkedBody(sv("3\r\nabc" as u8*)) catch (e) { badCh3 = e.kind == ErrorKind.UnexpectedEof; };
  if (!badCh3) return 33;
  let badCh4 = false;
  decodeChunkedBody(sv("3\r\nabc\r\n" as u8*)) catch (e) { badCh4 = e.kind == ErrorKind.InvalidInput; };
  if (!badCh4) return 34;

  return 0;
}
