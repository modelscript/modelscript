// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 31 regression tests:
// - Full BMP Unicode UCD tables (combiningClass, recursive NFD/NFC, composition exclusions, properties)
// - parseF64 special IEEE-754 values (inf, +Inf, -INFINITY, nan, -nan) and invalid suffix rejections
// - Dns IPv6 literal/localhost resolution and isIpv4Literal/isIpv6Literal dual-stack helpers
import { ErrorKind } from "@modelscript/std/core/error";
import { arenaInit } from "@modelscript/std/mem/arena";
import { Dns, Ipv6Address } from "@modelscript/std/net";
import {
  ByteBuffer,
  String,
  combiningClass,
  composeCanonical,
  decodeUtf8WithNext,
  encodeUtf8Into,
  isCombiningMark,
  isUnicodeAlphabetic,
  isUnicodeNumeric,
  normalizeNfcUtf8,
  normalizeNfdUtf8,
  parseF64,
} from "@modelscript/std/text";

function makeStrFromCps(cps: i32*, count: isize): String {
  let buf = new ByteBuffer(count * 4 + 4);
  let tmp = new ByteBuffer(4);
  for (let i: isize = 0; i < count; i += 1) {
    let cp: i32 = 0;
    let n: i32 = 0;
    unsafe {
      cp = cps[i];
      n = encodeUtf8Into(cp, tmp.data);
      for (let k = 0; k < n; k += 1) {
        buf.writeByte(tmp.data[k] as i32);
      }
    }
  }
  return buf.toView();
}

function makeStr1(c0: i32): String {
  let b = new ByteBuffer(4);
  unsafe {
    b.writeU32(c0);
    return makeStrFromCps(b.data as i32*, 1);
  }
}

function makeStr3(c0: i32, c1: i32, c2: i32): String {
  let b = new ByteBuffer(12);
  unsafe {
    b.writeU32(c0);
    b.writeU32(c1);
    b.writeU32(c2);
    return makeStrFromCps(b.data as i32*, 3);
  }
}

function expectCps1(s: String, e0: i32): i32 {
  let nextBuf = new ByteBuffer(8);
  let pos: isize = 0;
  let cp: i32 = 0;
  unsafe {
    let nextPtr = nextBuf.data as isize*;
    cp = decodeUtf8WithNext(s.data, s.len, pos, nextPtr);
    pos = nextPtr[0];
  }
  if (cp != e0 || pos != s.len) return 1;
  return 0;
}

function expectCps2(s: String, e0: i32, e1: i32): i32 {
  let nextBuf = new ByteBuffer(8);
  let pos: isize = 0;
  let c0: i32 = 0;
  let c1: i32 = 0;
  unsafe {
    let nextPtr = nextBuf.data as isize*;
    c0 = decodeUtf8WithNext(s.data, s.len, pos, nextPtr);
    pos = nextPtr[0];
    c1 = decodeUtf8WithNext(s.data, s.len, pos, nextPtr);
    pos = nextPtr[0];
  }
  if (c0 != e0 || c1 != e1 || pos != s.len) return 1;
  return 0;
}

function expectCps3(s: String, e0: i32, e1: i32, e2: i32): i32 {
  let nextBuf = new ByteBuffer(8);
  let pos: isize = 0;
  let c0: i32 = 0;
  let c1: i32 = 0;
  let c2: i32 = 0;
  unsafe {
    let nextPtr = nextBuf.data as isize*;
    c0 = decodeUtf8WithNext(s.data, s.len, pos, nextPtr);
    pos = nextPtr[0];
    c1 = decodeUtf8WithNext(s.data, s.len, pos, nextPtr);
    pos = nextPtr[0];
    c2 = decodeUtf8WithNext(s.data, s.len, pos, nextPtr);
    pos = nextPtr[0];
  }
  if (c0 != e0 || c1 != e1 || c2 != e2 || pos != s.len) return 1;
  return 0;
}

function expectCps4(s: String, e0: i32, e1: i32, e2: i32, e3: i32): i32 {
  let nextBuf = new ByteBuffer(8);
  let pos: isize = 0;
  let c0: i32 = 0;
  let c1: i32 = 0;
  let c2: i32 = 0;
  let c3: i32 = 0;
  unsafe {
    let nextPtr = nextBuf.data as isize*;
    c0 = decodeUtf8WithNext(s.data, s.len, pos, nextPtr);
    pos = nextPtr[0];
    c1 = decodeUtf8WithNext(s.data, s.len, pos, nextPtr);
    pos = nextPtr[0];
    c2 = decodeUtf8WithNext(s.data, s.len, pos, nextPtr);
    pos = nextPtr[0];
    c3 = decodeUtf8WithNext(s.data, s.len, pos, nextPtr);
    pos = nextPtr[0];
  }
  if (c0 != e0 || c1 != e1 || c2 != e2 || c3 != e3 || pos != s.len) return 1;
  return 0;
}

export function test_ucd_ccc_and_reorder(): i32 {
  arenaInit(16);
  if (combiningClass(0x0327) != 202) return 1;
  if (combiningClass(0x0301) != 230) return 2;
  if (combiningClass(0x0323) != 220) return 3;
  if (combiningClass(0x0591) != 220) return 4;
  if (combiningClass(0x05B8) != 18) return 5;
  if (combiningClass(0x05BC) != 21) return 6;
  if (combiningClass(0x064E) != 30) return 7;
  if (combiningClass(0x0651) != 33) return 8;
  if (combiningClass(0x0041) != 0) return 9;

  // Latin: 'e' + acute(230) + dot below(220) -> 'e' + dot below(220) + acute(230)
  let lat = normalizeNfdUtf8(makeStr3(0x0065, 0x0301, 0x0323));
  if (expectCps3(lat, 0x0065, 0x0323, 0x0301) != 0) return 10;

  // Hebrew: Bet + Dagesh(21) + Qamats(18) -> Bet + Qamats(18) + Dagesh(21)
  let heb = normalizeNfdUtf8(makeStr3(0x05D1, 0x05BC, 0x05B8));
  if (expectCps3(heb, 0x05D1, 0x05B8, 0x05BC) != 0) return 11;

  // Arabic: Lam + Shadda(33) + Fatha(30) -> Lam + Fatha(30) + Shadda(33)
  let ara = normalizeNfdUtf8(makeStr3(0x0644, 0x0651, 0x064E));
  if (expectCps3(ara, 0x0644, 0x064E, 0x0651) != 0) return 12;

  return 0;
}

export function test_ucd_nfd_nfc_multilevel(): i32 {
  arenaInit(16);
  // Vietnamese Ệ (U+1EC6) -> NFD [E, dot below, circumflex] -> NFC [Ệ]
  let vie = makeStr1(0x1EC6);
  if (expectCps3(normalizeNfdUtf8(vie), 0x0045, 0x0323, 0x0302) != 0) return 1;
  if (expectCps1(normalizeNfcUtf8(vie), 0x1EC6) != 0) return 2;

  // Latin Extended-A ā (U+0101)
  let latA = makeStr1(0x0101);
  if (expectCps2(normalizeNfdUtf8(latA), 0x0061, 0x0304) != 0) return 3;
  if (expectCps1(normalizeNfcUtf8(latA), 0x0101) != 0) return 4;

  // Polytonic Greek ᾄ (U+1F84) -> [α, smooth breathing, acute, iota subscript]
  let grk = makeStr1(0x1F84);
  if (expectCps4(normalizeNfdUtf8(grk), 0x03B1, 0x0313, 0x0301, 0x0345) != 0) return 5;
  if (expectCps1(normalizeNfcUtf8(grk), 0x1F84) != 0) return 6;

  // Katakana ガ (U+30AC) -> [カ, voiced sound mark]
  let kata = makeStr1(0x30AC);
  if (expectCps2(normalizeNfdUtf8(kata), 0x30AB, 0x3099) != 0) return 7;
  if (expectCps1(normalizeNfcUtf8(kata), 0x30AC) != 0) return 8;

  // Singleton Ångström sign U+212B -> NFD [A, ring above] -> NFC Å (U+00C5)
  let ang = makeStr1(0x212B);
  if (expectCps2(normalizeNfdUtf8(ang), 0x0041, 0x030A) != 0) return 9;
  if (expectCps1(normalizeNfcUtf8(ang), 0x00C5) != 0) return 10;

  // Composition exclusion: Hebrew Yod with Hiriq U+FB1D decomposes to [0x05D9, 0x05B4] and must NOT recompose
  let excl = makeStr1(0xFB1D);
  if (expectCps2(normalizeNfdUtf8(excl), 0x05D9, 0x05B4) != 0) return 11;
  if (expectCps2(normalizeNfcUtf8(excl), 0x05D9, 0x05B4) != 0) return 12;
  if (composeCanonical(0x05D9, 0x05B4) != -1) return 13;

  return 0;
}

export function test_ucd_properties(): i32 {
  // Alphabetic across scripts
  if (!isUnicodeAlphabetic(0x0041)) return 1; // A
  if (!isUnicodeAlphabetic(0x0101)) return 2; // ā
  if (!isUnicodeAlphabetic(0x05D0)) return 3; // Hebrew Alef
  if (!isUnicodeAlphabetic(0x0905)) return 4; // Devanagari A
  if (!isUnicodeAlphabetic(0x3042)) return 5; // Hiragana A
  if (!isUnicodeAlphabetic(0x30A2)) return 6; // Katakana A
  if (!isUnicodeAlphabetic(0x4E2D)) return 7; // CJK 中
  if (isUnicodeAlphabetic(0x0030)) return 8; // '0'
  if (isUnicodeAlphabetic(0x0020)) return 9; // ' '
  if (isUnicodeAlphabetic(0x0301)) return 10; // combining acute

  // Numeric (Nd)
  if (!isUnicodeNumeric(0x0030)) return 11; // '0'
  if (!isUnicodeNumeric(0x0660)) return 12; // Arabic-Indic ٠
  if (!isUnicodeNumeric(0x0966)) return 13; // Devanagari ०
  if (!isUnicodeNumeric(0xFF15)) return 14; // Fullwidth ５
  if (isUnicodeNumeric(0x0041)) return 15; // 'A'
  if (isUnicodeNumeric(0x2160)) return 16; // Roman numeral I (Nl, not Nd)

  // Combining marks (Mn/Mc/Me + variation selectors + Fitzpatrick skin tones)
  if (!isCombiningMark(0x0301)) return 17;
  if (!isCombiningMark(0x05BC)) return 18; // Hebrew Dagesh
  if (!isCombiningMark(0x093E)) return 19; // Devanagari AA sign (Mc)
  if (!isCombiningMark(0x3099)) return 20; // Katakana voiced sound mark (Mn)
  if (!isCombiningMark(0xFE0F)) return 21; // VS16
  if (!isCombiningMark(0x1F3FB)) return 22; // Fitzpatrick skin tone
  if (isCombiningMark(0x0041)) return 23;
  if (isCombiningMark(0x0020)) return 24;

  return 0;
}

export function test_parse_f64_specials(): i32 {
  arenaInit(16);
  let pInf = parseF64(String.fromCString("inf" as usize)) catch (_e) {
    return 1;
  };
  if (!(pInf > 1.0e308 && pInf == pInf)) return 2;

  let pInf2 = parseF64(String.fromCString("+Inf" as usize)) catch (_e) {
    return 3;
  };
  if (!(pInf2 > 1.0e308 && pInf2 == pInf2)) return 4;

  let nInf = parseF64(String.fromCString("-INFINITY" as usize)) catch (_e) {
    return 5;
  };
  if (!(nInf < -1.0e308 && nInf == nInf)) return 6;

  let nan1 = parseF64(String.fromCString("NaN" as usize)) catch (_e) {
    return 7;
  };
  if (nan1 == nan1) return 8;

  let nan2 = parseF64(String.fromCString("-nan" as usize)) catch (_e) {
    return 9;
  };
  if (nan2 == nan2) return 10;

  let bad1 = false;
  try {
    let _b1 = parseF64(String.fromCString("inff" as usize));
  } catch (_e) {
    bad1 = true;
  }
  if (!bad1) return 11;

  let bad2 = false;
  try {
    let _b2 = parseF64(String.fromCString("nan0" as usize));
  } catch (_e) {
    bad2 = true;
  }
  if (!bad2) return 12;

  let bad3 = false;
  try {
    let _b3 = parseF64(String.fromCString("+" as usize));
  } catch (_e) {
    bad3 = true;
  }
  if (!bad3) return 13;

  let bad4 = false;
  try {
    let _b4 = parseF64(String.fromCString("-" as usize));
  } catch (_e) {
    bad4 = true;
  }
  if (!bad4) return 14;

  return 0;
}

export function test_dns_ipv6_helpers(): i32 {
  arenaInit(16);
  let lo = Dns.resolveIpv6(String.fromCString("::1" as usize)) catch (_e) {
    return 1;
  };
  if (!lo.equals(Ipv6Address.loopback())) return 2;

  let doc = Dns.resolveIpv6(String.fromCString("[2001:db8::1]" as usize)) catch (_e) {
    return 3;
  };
  let expDoc = Ipv6Address.new(0x2001u16, 0x0db8u16, 0u16, 0u16, 0u16, 0u16, 0u16, 1u16);
  if (!doc.equals(expDoc)) return 4;

  let lh = Dns.resolveIpv6(String.fromCString("LOCALHOST" as usize)) catch (_e) {
    return 5;
  };
  if (!lh.equals(Ipv6Address.loopback())) return 6;

  if (!Dns.isIpv4Literal(String.fromCString("127.0.0.1" as usize))) return 7;
  if (Dns.isIpv4Literal(String.fromCString("999.0.0.1" as usize))) return 8;
  if (Dns.isIpv4Literal(String.fromCString("localhost" as usize))) return 9;

  if (!Dns.isIpv6Literal(String.fromCString("::1" as usize))) return 10;
  if (!Dns.isIpv6Literal(String.fromCString("[2001:db8::1]" as usize))) return 11;
  if (Dns.isIpv6Literal(String.fromCString(":::1" as usize))) return 12;
  if (Dns.isIpv6Literal(String.fromCString("127.0.0.1" as usize))) return 13;

  let badKind: ErrorKind = ErrorKind.None;
  try {
    let _bad = Dns.resolveIpv6(String.fromCString(":::1" as usize));
  } catch (e) {
    badKind = e.kind;
  }
  if (badKind != ErrorKind.InvalidInput) return 14;

  let unsupKind: ErrorKind = ErrorKind.None;
  try {
    let _unsup = Dns.resolveIpv6(String.fromCString("example.com" as usize));
  } catch (e) {
    unsupKind = e.kind;
  }
  if (unsupKind != ErrorKind.Unsupported) return 15;

  return 0;
}
