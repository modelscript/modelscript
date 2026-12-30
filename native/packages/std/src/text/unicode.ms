// SPDX-License-Identifier: AGPL-3.0-or-later
// Unicode character properties and simple case folding (`@modelscript/std/text/unicode`).
// Reuses strict RFC 3629 UTF-8 primitives from `@modelscript/std/text/string` with zero duplication and zero allocator cycles.
import { ByteBuffer } from "./byte-buffer";
import { String, utf8DecodeAt, utf8EncodeChar, utf8SeqLen } from "@modelscript/std/text/string";

// Decodes one UTF-8 scalar value at `pos`, writing the next byte offset into `outNextPos[0]` when non-null.
// Returns the decoded code point, or `-1` on invalid sequence / EOF / OOB.
export function decodeUtf8WithNext(data: u8*, len: isize, pos: isize, outNextPos: isize*): i32 {
  if ((data as usize) == 0 || len <= 0 || pos < 0 || pos >= len) {
    unsafe {
      if ((outNextPos as usize) != 0) outNextPos[0] = pos;
    }
    return -1;
  }
  let cp = utf8DecodeAt(data, len, pos);
  let step = utf8SeqLen(data, len, pos);
  unsafe {
    if ((outNextPos as usize) != 0) {
      outNextPos[0] = pos + (step if step > 0 else 1);
    }
  }
  return cp;
}

// Encodes scalar value `cp` into `outBuf[0..4)`. Returns byte count 1..4, or 0 if invalid/null.
export function encodeUtf8Into(cp: i32, outBuf: u8*): i32 {
  return utf8EncodeChar(cp, outBuf) as i32;
}

function appendUtf8Cp(buf: ByteBuffer, cp: i32): void {
  buf.ensure(4);
  let written: isize = 0;
  unsafe {
    written = utf8EncodeChar(cp, ((buf.data as usize) + (buf.len as usize)) as u8*);
  }
  buf.len += written;
}

export function isUnicodeUppercase(cp: i32): bool {
  // ASCII A..Z
  if (cp >= 0x41 && cp <= 0x5A) return true;
  // Latin-1 Supplement (excludes multiplication sign 0xD7 and sharp s 0xDF)
  if ((cp >= 0xC0 && cp <= 0xD6) || (cp >= 0xD8 && cp <= 0xDE)) return true;
  // Latin Extended-A (U+0100..U+017F)
  if (cp >= 0x100 && cp <= 0x12E && (cp & 1) == 0) return true;
  if (cp == 0x130) return true; // İ
  if (cp >= 0x132 && cp <= 0x136 && (cp & 1) == 0) return true;
  if (cp >= 0x139 && cp <= 0x147 && (cp & 1) == 1) return true;
  if (cp >= 0x14A && cp <= 0x176 && (cp & 1) == 0) return true;
  if (cp == 0x178) return true; // Ÿ
  if (cp >= 0x179 && cp <= 0x17D && (cp & 1) == 1) return true;
  // Greek and Coptic
  if (cp == 0x0386 || (cp >= 0x0388 && cp <= 0x038A) || cp == 0x038C || cp == 0x038E || cp == 0x038F) {
    return true;
  }
  if ((cp >= 0x0391 && cp <= 0x03A1) || (cp >= 0x03A3 && cp <= 0x03AB)) return true;
  // Cyrillic
  if ((cp >= 0x0400 && cp <= 0x040F) || (cp >= 0x0410 && cp <= 0x042F)) return true;
  return false;
}

export function isUnicodeLowercase(cp: i32): bool {
  // ASCII a..z
  if (cp >= 0x61 && cp <= 0x7A) return true;
  // Latin-1 Supplement (excludes division sign 0xF7)
  if ((cp >= 0xDF && cp <= 0xF6) || (cp >= 0xF8 && cp <= 0xFF)) return true;
  // Latin Extended-A (U+0100..U+017F)
  if (cp >= 0x101 && cp <= 0x12F && (cp & 1) == 1) return true;
  if (cp == 0x131) return true; // ı
  if (cp >= 0x133 && cp <= 0x137 && (cp & 1) == 1) return true;
  if (cp == 0x138) return true; // ĸ
  if (cp >= 0x13A && cp <= 0x148 && (cp & 1) == 0) return true;
  if (cp == 0x149) return true; // ŉ
  if (cp >= 0x14B && cp <= 0x177 && (cp & 1) == 1) return true;
  if (cp >= 0x17A && cp <= 0x17E && (cp & 1) == 0) return true;
  if (cp == 0x17F) return true; // ſ
  // Greek and Coptic
  if (cp >= 0x03AC && cp <= 0x03CE) return true;
  // Cyrillic
  if ((cp >= 0x0430 && cp <= 0x044F) || (cp >= 0x0450 && cp <= 0x045F)) return true;
  return false;
}

export function isUnicodeAlphabetic(cp: i32): bool {
  if (isUnicodeUppercase(cp) || isUnicodeLowercase(cp)) return true;
  // Greek and Coptic letters (U+0370..U+03FF, excluding non-letter punctuation/reserved slots)
  if (cp >= 0x0370 && cp <= 0x03FF) {
    if (
      cp == 0x0374 ||
      cp == 0x0375 ||
      cp == 0x0378 ||
      cp == 0x0379 ||
      cp == 0x037E ||
      (cp >= 0x0380 && cp <= 0x0385) ||
      cp == 0x0387 ||
      cp == 0x038B ||
      cp == 0x038D ||
      cp == 0x03A2 ||
      cp == 0x03F6
    ) {
      return false;
    }
    return true;
  }
  // Cyrillic letters (U+0400..U+04FF, excluding combining/numeric signs 0x0482..0x0489)
  if ((cp >= 0x0400 && cp <= 0x0481) || (cp >= 0x048A && cp <= 0x04FF)) return true;
  // Arabic letters (U+0600..U+06FF)
  if (
    (cp >= 0x0620 && cp <= 0x064A) ||
    (cp >= 0x066E && cp <= 0x06D3) ||
    cp == 0x06D5 ||
    cp == 0x06EE ||
    cp == 0x06EF ||
    (cp >= 0x06FA && cp <= 0x06FC) ||
    cp == 0x06FF
  ) {
    return true;
  }
  // CJK Unified Ideographs (U+4E00..U+9FFF)
  if (cp >= 0x4E00 && cp <= 0x9FFF) return true;
  return false;
}

export function isUnicodeNumeric(cp: i32): bool {
  // ASCII digits 0..9
  if (cp >= 0x30 && cp <= 0x39) return true;
  // Arabic-Indic digits (U+0660..U+0669)
  if (cp >= 0x0660 && cp <= 0x0669) return true;
  // Extended Arabic-Indic digits (U+06F0..U+06F9)
  if (cp >= 0x06F0 && cp <= 0x06F9) return true;
  return false;
}

export function isUnicodeAlphanumeric(cp: i32): bool {
  return isUnicodeAlphabetic(cp) || isUnicodeNumeric(cp);
}

export function isUnicodeWhitespace(cp: i32): bool {
  if (cp >= 0x0009 && cp <= 0x000D) return true;
  if (cp == 0x0020 || cp == 0x0085 || cp == 0x00A0 || cp == 0x1680) return true;
  if (cp >= 0x2000 && cp <= 0x200A) return true;
  if (cp == 0x2028 || cp == 0x2029 || cp == 0x202F || cp == 0x205F || cp == 0x3000) return true;
  return false;
}

export function toLowerCodepoint(cp: i32): i32 {
  // ASCII
  if (cp >= 0x41 && cp <= 0x5A) return cp + 32;
  // Latin-1 Supplement
  if ((cp >= 0xC0 && cp <= 0xD6) || (cp >= 0xD8 && cp <= 0xDE)) return cp + 32;
  // Latin Extended-A
  if (cp >= 0x100 && cp <= 0x12E && (cp & 1) == 0) return cp + 1;
  if (cp == 0x130) return 0x69; // İ -> i
  if (cp >= 0x132 && cp <= 0x136 && (cp & 1) == 0) return cp + 1;
  if (cp >= 0x139 && cp <= 0x147 && (cp & 1) == 1) return cp + 1;
  if (cp >= 0x14A && cp <= 0x176 && (cp & 1) == 0) return cp + 1;
  if (cp == 0x178) return 0xFF; // Ÿ -> ÿ
  if (cp >= 0x179 && cp <= 0x17D && (cp & 1) == 1) return cp + 1;
  // Greek
  if ((cp >= 0x0391 && cp <= 0x03A1) || (cp >= 0x03A3 && cp <= 0x03AB)) return cp + 32;
  if (cp == 0x0386) return 0x03AC;
  if (cp >= 0x0388 && cp <= 0x038A) return cp + 37;
  if (cp == 0x038C) return 0x03CC;
  if (cp == 0x038E || cp == 0x038F) return cp + 63;
  // Cyrillic
  if (cp >= 0x0410 && cp <= 0x042F) return cp + 32;
  if (cp >= 0x0400 && cp <= 0x040F) return cp + 80; // includes Ё (0x0401) -> ё (0x0451)
  return cp;
}

export function toUpperCodepoint(cp: i32): i32 {
  // ASCII
  if (cp >= 0x61 && cp <= 0x7A) return cp - 32;
  // Latin-1 Supplement
  if ((cp >= 0xE0 && cp <= 0xF6) || (cp >= 0xF8 && cp <= 0xFE)) return cp - 32;
  if (cp == 0xFF) return 0x178; // ÿ -> Ÿ
  // Latin Extended-A
  if (cp >= 0x101 && cp <= 0x12F && (cp & 1) == 1) return cp - 1;
  if (cp == 0x131) return 0x49; // ı -> I
  if (cp >= 0x133 && cp <= 0x137 && (cp & 1) == 1) return cp - 1;
  if (cp >= 0x13A && cp <= 0x148 && (cp & 1) == 0) return cp - 1;
  if (cp >= 0x14B && cp <= 0x177 && (cp & 1) == 1) return cp - 1;
  if (cp >= 0x17A && cp <= 0x17E && (cp & 1) == 0) return cp - 1;
  // Greek
  if ((cp >= 0x03B1 && cp <= 0x03C1) || (cp >= 0x03C3 && cp <= 0x03CB)) return cp - 32;
  if (cp == 0x03C2) return 0x03A3; // final sigma ς -> Σ
  if (cp == 0x03AC) return 0x0386;
  if (cp >= 0x03AD && cp <= 0x03AF) return cp - 37;
  if (cp == 0x03CC) return 0x038C;
  if (cp == 0x03CD || cp == 0x03CE) return cp - 63;
  // Cyrillic
  if (cp >= 0x0430 && cp <= 0x044F) return cp - 32;
  if (cp >= 0x0450 && cp <= 0x045F) return cp - 80; // includes ё (0x0451) -> Ё (0x0401)
  return cp;
}

function foldCaseForCompare(cp: i32): i32 {
  let lo = toLowerCodepoint(cp);
  // Treat Greek final sigma (ς) equal to medial sigma (σ / Σ) during case-insensitive compare.
  if (lo == 0x03C2) return 0x03C3;
  return lo;
}

export function toLowerUtf8(s: String): String {
  if (s.len <= 0 || (s.data as usize) == 0) return String.new(0, 0);
  let buf = new ByteBuffer(s.len);
  let pos: isize = 0;
  while (pos < s.len) {
    let cp = utf8DecodeAt(s.data, s.len, pos);
    let step = utf8SeqLen(s.data, s.len, pos);
    if (cp < 0) {
      unsafe {
        buf.writeByte(s.data[pos] as i32);
      }
      pos += 1;
    } else {
      appendUtf8Cp(buf, toLowerCodepoint(cp));
      pos += step if step > 0 else 1;
    }
  }
  return buf.toView();
}

export function toUpperUtf8(s: String): String {
  if (s.len <= 0 || (s.data as usize) == 0) return String.new(0, 0);
  let buf = new ByteBuffer(s.len);
  let pos: isize = 0;
  while (pos < s.len) {
    let cp = utf8DecodeAt(s.data, s.len, pos);
    let step = utf8SeqLen(s.data, s.len, pos);
    if (cp < 0) {
      unsafe {
        buf.writeByte(s.data[pos] as i32);
      }
      pos += 1;
    } else {
      appendUtf8Cp(buf, toUpperCodepoint(cp));
      pos += step if step > 0 else 1;
    }
  }
  return buf.toView();
}

export function equalsIgnoreCaseUtf8(a: String, b: String): bool {
  let aLen = a.len if a.len > 0 else 0;
  let bLen = b.len if b.len > 0 else 0;
  let posA: isize = 0;
  let posB: isize = 0;
  while (posA < aLen && posB < bLen) {
    let cpA = utf8DecodeAt(a.data, aLen, posA);
    let cpB = utf8DecodeAt(b.data, bLen, posB);
    let stepA = utf8SeqLen(a.data, aLen, posA);
    let stepB = utf8SeqLen(b.data, bLen, posB);
    if (cpA < 0 || cpB < 0) {
      if (cpA >= 0 || cpB >= 0) return false;
      unsafe {
        if (a.data[posA] != b.data[posB]) return false;
      }
      posA += 1;
      posB += 1;
    } else {
      if (foldCaseForCompare(cpA) != foldCaseForCompare(cpB)) return false;
      posA += stepA if stepA > 0 else 1;
      posB += stepB if stepB > 0 else 1;
    }
  }
  return posA == aLen && posB == bLen;
}

// Combining marks, Arabic harakat, emoji skin tone modifiers, and variation selectors.
export function isCombiningMark(cp: i32): bool {
  if (cp >= 0x0300 && cp <= 0x036F) return true; // Combining Diacritical Marks
  if (cp >= 0x064B && cp <= 0x065F) return true; // Arabic Combining Marks
  if (cp >= 0x1AB0 && cp <= 0x1AFF) return true; // Combining Diacritical Marks Extended
  if (cp >= 0x1DC0 && cp <= 0x1DFF) return true; // Combining Diacritical Marks Supplement
  if (cp >= 0x20D0 && cp <= 0x20FF) return true; // Combining Diacritical Marks for Symbols
  if (cp >= 0xFE00 && cp <= 0xFE0F) return true; // Variation Selectors
  if (cp >= 0xFE20 && cp <= 0xFE2F) return true; // Combining Half Marks
  if (cp >= 0x1F3FB && cp <= 0x1F3FF) return true; // Emoji Fitzpatrick skin tone modifiers
  return false;
}

// Regional Indicator symbols U+1F1E6..U+1F1FF (paired for flag emoji).
export function isRegionalIndicator(cp: i32): bool {
  return cp >= 0x1F1E6 && cp <= 0x1F1FF;
}

// Hangul Jamo / Syllable type helpers (Unicode §3.12 / UAX #29).
const HANGUL_S_BASE: i32 = 0xAC00;
const HANGUL_L_BASE: i32 = 0x1100;
const HANGUL_V_BASE: i32 = 0x1161;
const HANGUL_T_BASE: i32 = 0x11A7;
const HANGUL_L_COUNT: i32 = 19;
const HANGUL_V_COUNT: i32 = 21;
const HANGUL_T_COUNT: i32 = 28;
const HANGUL_N_COUNT: i32 = 588; // V_COUNT * T_COUNT
const HANGUL_S_COUNT: i32 = 11172; // L_COUNT * N_COUNT

function isHangulL(cp: i32): bool {
  return (cp >= 0x1100 && cp <= 0x115F) || (cp >= 0xA960 && cp <= 0xA97C);
}
function isHangulV(cp: i32): bool {
  return (cp >= 0x1160 && cp <= 0x11A7) || (cp >= 0xD7B0 && cp <= 0xD7C6);
}
function isHangulT(cp: i32): bool {
  return (cp >= 0x11A8 && cp <= 0x11FF) || (cp >= 0xD7CB && cp <= 0xD7FB);
}
function isHangulLV(cp: i32): bool {
  return cp >= HANGUL_S_BASE && cp < HANGUL_S_BASE + HANGUL_S_COUNT && ((cp - HANGUL_S_BASE) % HANGUL_T_COUNT) == 0;
}
function isHangulLVT(cp: i32): bool {
  return cp >= HANGUL_S_BASE && cp < HANGUL_S_BASE + HANGUL_S_COUNT && ((cp - HANGUL_S_BASE) % HANGUL_T_COUNT) != 0;
}

function hangulPairs(prev: i32, cur: i32): bool {
  if (isHangulL(prev) && (isHangulL(cur) || isHangulV(cur) || isHangulLV(cur) || isHangulLVT(cur))) return true;
  if ((isHangulLV(prev) || isHangulV(prev)) && (isHangulV(cur) || isHangulT(cur))) return true;
  if ((isHangulLVT(prev) || isHangulT(prev)) && isHangulT(cur)) return true;
  return false;
}

// Canonical combining class (CCC) for Latin/European/Cyrillic/Arabic/Greek combining marks.
function combiningClass(cp: i32): i32 {
  if (cp == 0x0327) return 202; // Combining Cedilla
  if (cp == 0x0655) return 220; // Arabic Hamza Below
  if (
    cp == 0x0300 ||
    cp == 0x0301 ||
    cp == 0x0302 ||
    cp == 0x0303 ||
    cp == 0x0306 ||
    cp == 0x0308 ||
    cp == 0x030A ||
    cp == 0x0653 ||
    cp == 0x0654
  ) {
    return 230; // Above
  }
  return 0;
}

// Returns the byte offset immediately after the extended grapheme cluster starting at `start`.
export function nextGraphemeEnd(s: String, start: isize): isize {
  if (start >= s.len || (s.data as usize) == 0) return s.len;
  let pos = start;
  let cp = utf8DecodeAt(s.data, s.len, pos);
  let step = utf8SeqLen(s.data, s.len, pos);
  pos += step if step > 0 else 1;
  if (cp < 0) return pos;

  let prevCp = cp;
  let prevWasRiOdd = isRegionalIndicator(cp);
  let afterZwj = cp == 0x200D;

  while (pos < s.len) {
    let nextCp = utf8DecodeAt(s.data, s.len, pos);
    let nextStep = utf8SeqLen(s.data, s.len, pos);
    let adv = nextStep if nextStep > 0 else 1;
    if (nextCp < 0) break;

    if (prevCp == 0x0D && nextCp == 0x0A) {
      pos += adv;
      break;
    } else if (isCombiningMark(nextCp)) {
      prevCp = nextCp;
      prevWasRiOdd = false;
      afterZwj = false;
      pos += adv;
    } else if (nextCp == 0x200D) {
      prevCp = nextCp;
      prevWasRiOdd = false;
      afterZwj = true;
      pos += adv;
    } else if (afterZwj) {
      prevCp = nextCp;
      prevWasRiOdd = false;
      afterZwj = false;
      pos += adv;
    } else if (prevWasRiOdd && isRegionalIndicator(nextCp)) {
      prevCp = nextCp;
      prevWasRiOdd = false;
      afterZwj = false;
      pos += adv;
    } else if (hangulPairs(prevCp, nextCp)) {
      prevCp = nextCp;
      prevWasRiOdd = false;
      afterZwj = false;
      pos += adv;
    } else {
      break;
    }
  }
  return pos;
}

// Counts extended grapheme clusters in UTF-8 string `s` per UAX #29:
//   - CRLF (`\r\n`) counts as 1 cluster
//   - base + trailing combining marks / variation selectors / emoji skin tones count as 1 cluster
//   - ZWJ (U+200D) joins adjacent code points into 1 cluster
//   - Regional Indicator pairs count as 1 cluster each
//   - Hangul Jamo L/V/T/LV/LVT syllable sequences count as 1 cluster
export function graphemeClusterCount(s: String): isize {
  if (s.len <= 0 || (s.data as usize) == 0) return 0;
  let clusters: isize = 0;
  let pos: isize = 0;
  while (pos < s.len) {
    let end = nextGraphemeEnd(s, pos);
    pos = end if end > pos else pos + 1;
    clusters += 1;
  }
  return clusters;
}

export function graphemeCount(s: String): isize {
  return graphemeClusterCount(s);
}

// Canonical decomposition for common precomposed Latin-1 / European letters.
// Writes `(base, combining)` into `outBase[0]` / `outComb[0]` and returns `true` when decomposable.
export function decomposeCanonical(cp: i32, outBase: i32*, outComb: i32*): bool {
  let base: i32 = 0;
  let comb: i32 = 0;
  if (cp == 0x00C0) { base = 0x0041; comb = 0x0300; } // À
  else if (cp == 0x00C1) { base = 0x0041; comb = 0x0301; } // Á
  else if (cp == 0x00C2) { base = 0x0041; comb = 0x0302; } // Â
  else if (cp == 0x00C3) { base = 0x0041; comb = 0x0303; } // Ã
  else if (cp == 0x00C4) { base = 0x0041; comb = 0x0308; } // Ä
  else if (cp == 0x00C5) { base = 0x0041; comb = 0x030A; } // Å
  else if (cp == 0x00C7) { base = 0x0043; comb = 0x0327; } // Ç
  else if (cp == 0x00C8) { base = 0x0045; comb = 0x0300; } // È
  else if (cp == 0x00C9) { base = 0x0045; comb = 0x0301; } // É
  else if (cp == 0x00CA) { base = 0x0045; comb = 0x0302; } // Ê
  else if (cp == 0x00CB) { base = 0x0045; comb = 0x0308; } // Ë
  else if (cp == 0x00CC) { base = 0x0049; comb = 0x0300; } // Ì
  else if (cp == 0x00CD) { base = 0x0049; comb = 0x0301; } // Í
  else if (cp == 0x00CE) { base = 0x0049; comb = 0x0302; } // Î
  else if (cp == 0x00CF) { base = 0x0049; comb = 0x0308; } // Ï
  else if (cp == 0x00D1) { base = 0x004E; comb = 0x0303; } // Ñ
  else if (cp == 0x00D2) { base = 0x004F; comb = 0x0300; } // Ò
  else if (cp == 0x00D3) { base = 0x004F; comb = 0x0301; } // Ó
  else if (cp == 0x00D4) { base = 0x004F; comb = 0x0302; } // Ô
  else if (cp == 0x00D5) { base = 0x004F; comb = 0x0303; } // Õ
  else if (cp == 0x00D6) { base = 0x004F; comb = 0x0308; } // Ö
  else if (cp == 0x00D9) { base = 0x0055; comb = 0x0300; } // Ù
  else if (cp == 0x00DA) { base = 0x0055; comb = 0x0301; } // Ú
  else if (cp == 0x00DB) { base = 0x0055; comb = 0x0302; } // Û
  else if (cp == 0x00DC) { base = 0x0055; comb = 0x0308; } // Ü
  else if (cp == 0x00DD) { base = 0x0059; comb = 0x0301; } // Ý
  else if (cp == 0x00E0) { base = 0x0061; comb = 0x0300; } // à
  else if (cp == 0x00E1) { base = 0x0061; comb = 0x0301; } // á
  else if (cp == 0x00E2) { base = 0x0061; comb = 0x0302; } // â
  else if (cp == 0x00E3) { base = 0x0061; comb = 0x0303; } // ã
  else if (cp == 0x00E4) { base = 0x0061; comb = 0x0308; } // ä
  else if (cp == 0x00E5) { base = 0x0061; comb = 0x030A; } // å
  else if (cp == 0x00E7) { base = 0x0063; comb = 0x0327; } // ç
  else if (cp == 0x00E8) { base = 0x0065; comb = 0x0300; } // è
  else if (cp == 0x00E9) { base = 0x0065; comb = 0x0301; } // é
  else if (cp == 0x00EA) { base = 0x0065; comb = 0x0302; } // ê
  else if (cp == 0x00EB) { base = 0x0065; comb = 0x0308; } // ë
  else if (cp == 0x00EC) { base = 0x0069; comb = 0x0300; } // ì
  else if (cp == 0x00ED) { base = 0x0069; comb = 0x0301; } // í
  else if (cp == 0x00EE) { base = 0x0069; comb = 0x0302; } // î
  else if (cp == 0x00EF) { base = 0x0069; comb = 0x0308; } // ï
  else if (cp == 0x00F1) { base = 0x006E; comb = 0x0303; } // ñ
  else if (cp == 0x00F2) { base = 0x006F; comb = 0x0300; } // ò
  else if (cp == 0x00F3) { base = 0x006F; comb = 0x0301; } // ó
  else if (cp == 0x00F4) { base = 0x006F; comb = 0x0302; } // ô
  else if (cp == 0x00F5) { base = 0x006F; comb = 0x0303; } // õ
  else if (cp == 0x00F6) { base = 0x006F; comb = 0x0308; } // ö
  else if (cp == 0x00F9) { base = 0x0075; comb = 0x0300; } // ù
  else if (cp == 0x00FA) { base = 0x0075; comb = 0x0301; } // ú
  else if (cp == 0x00FB) { base = 0x0075; comb = 0x0302; } // û
  else if (cp == 0x00FC) { base = 0x0075; comb = 0x0308; } // ü
  else if (cp == 0x00FD) { base = 0x0079; comb = 0x0301; } // ý
  else if (cp == 0x00FF) { base = 0x0079; comb = 0x0308; } // ÿ
  // Cyrillic
  else if (cp == 0x0401) { base = 0x0415; comb = 0x0308; } // Ё
  else if (cp == 0x0451) { base = 0x0435; comb = 0x0308; } // ё
  else if (cp == 0x0407) { base = 0x0406; comb = 0x0308; } // Ї
  else if (cp == 0x0457) { base = 0x0456; comb = 0x0308; } // ї
  else if (cp == 0x0419) { base = 0x0418; comb = 0x0306; } // Й
  else if (cp == 0x0439) { base = 0x0438; comb = 0x0306; } // й
  // Arabic
  else if (cp == 0x0622) { base = 0x0627; comb = 0x0653; } // آ
  else if (cp == 0x0623) { base = 0x0627; comb = 0x0654; } // أ
  else if (cp == 0x0625) { base = 0x0627; comb = 0x0655; } // إ
  else if (cp == 0x0624) { base = 0x0648; comb = 0x0654; } // ؤ
  else if (cp == 0x0626) { base = 0x064A; comb = 0x0654; } // ئ
  else if (cp == 0x06C0) { base = 0x06D5; comb = 0x0654; } // ۀ
  // Greek
  else if (cp == 0x03AC) { base = 0x03B1; comb = 0x0301; } // ά
  else if (cp == 0x03AD) { base = 0x03B5; comb = 0x0301; } // έ
  else if (cp == 0x03AE) { base = 0x03B7; comb = 0x0301; } // ή
  else if (cp == 0x03AF) { base = 0x03B9; comb = 0x0301; } // ί
  else if (cp == 0x03CC) { base = 0x03BF; comb = 0x0301; } // ό
  else if (cp == 0x03CD) { base = 0x03C5; comb = 0x0301; } // ύ
  else if (cp == 0x03CE) { base = 0x03C9; comb = 0x0301; } // ώ
  else {
    return false;
  }
  unsafe {
    if ((outBase as usize) != 0) outBase[0] = base;
    if ((outComb as usize) != 0) outComb[0] = comb;
  }
  return true;
}

// Canonical composition for common Latin-1 / European letters.
// Returns the composed scalar value, or `-1` when no canonical composition exists.
export function composeCanonical(base: i32, comb: i32): i32 {
  if (base == 0x0041) {
    if (comb == 0x0300) return 0x00C0; // À
    if (comb == 0x0301) return 0x00C1; // Á
    if (comb == 0x0302) return 0x00C2; // Â
    if (comb == 0x0303) return 0x00C3; // Ã
    if (comb == 0x0308) return 0x00C4; // Ä
    if (comb == 0x030A) return 0x00C5; // Å
  } else if (base == 0x0043) {
    if (comb == 0x0327) return 0x00C7; // Ç
  } else if (base == 0x0045) {
    if (comb == 0x0300) return 0x00C8; // È
    if (comb == 0x0301) return 0x00C9; // É
    if (comb == 0x0302) return 0x00CA; // Ê
    if (comb == 0x0308) return 0x00CB; // Ë
  } else if (base == 0x0049) {
    if (comb == 0x0300) return 0x00CC; // Ì
    if (comb == 0x0301) return 0x00CD; // Í
    if (comb == 0x0302) return 0x00CE; // Î
    if (comb == 0x0308) return 0x00CF; // Ï
  } else if (base == 0x004E) {
    if (comb == 0x0303) return 0x00D1; // Ñ
  } else if (base == 0x004F) {
    if (comb == 0x0300) return 0x00D2; // Ò
    if (comb == 0x0301) return 0x00D3; // Ó
    if (comb == 0x0302) return 0x00D4; // Ô
    if (comb == 0x0303) return 0x00D5; // Õ
    if (comb == 0x0308) return 0x00D6; // Ö
  } else if (base == 0x0055) {
    if (comb == 0x0300) return 0x00D9; // Ù
    if (comb == 0x0301) return 0x00DA; // Ú
    if (comb == 0x0302) return 0x00DB; // Û
    if (comb == 0x0308) return 0x00DC; // Ü
  } else if (base == 0x0059) {
    if (comb == 0x0301) return 0x00DD; // Ý
  } else if (base == 0x0061) {
    if (comb == 0x0300) return 0x00E0; // à
    if (comb == 0x0301) return 0x00E1; // á
    if (comb == 0x0302) return 0x00E2; // â
    if (comb == 0x0303) return 0x00E3; // ã
    if (comb == 0x0308) return 0x00E4; // ä
    if (comb == 0x030A) return 0x00E5; // å
  } else if (base == 0x0063) {
    if (comb == 0x0327) return 0x00E7; // ç
  } else if (base == 0x0065) {
    if (comb == 0x0300) return 0x00E8; // è
    if (comb == 0x0301) return 0x00E9; // é
    if (comb == 0x0302) return 0x00EA; // ê
    if (comb == 0x0308) return 0x00EB; // ë
  } else if (base == 0x0069) {
    if (comb == 0x0300) return 0x00EC; // ì
    if (comb == 0x0301) return 0x00ED; // í
    if (comb == 0x0302) return 0x00EE; // î
    if (comb == 0x0308) return 0x00EF; // ï
  } else if (base == 0x006E) {
    if (comb == 0x0303) return 0x00F1; // ñ
  } else if (base == 0x006F) {
    if (comb == 0x0300) return 0x00F2; // ò
    if (comb == 0x0301) return 0x00F3; // ó
    if (comb == 0x0302) return 0x00F4; // ô
    if (comb == 0x0303) return 0x00F5; // õ
    if (comb == 0x0308) return 0x00F6; // ö
  } else if (base == 0x0075) {
    if (comb == 0x0300) return 0x00F9; // ù
    if (comb == 0x0301) return 0x00FA; // ú
    if (comb == 0x0302) return 0x00FB; // û
    if (comb == 0x0308) return 0x00FC; // ü
  } else if (base == 0x0079) {
    if (comb == 0x0301) return 0x00FD; // ý
    if (comb == 0x0308) return 0x00FF; // ÿ
  // Cyrillic
  } else if (base == 0x0415 && comb == 0x0308) {
    return 0x0401; // Ё
  } else if (base == 0x0435 && comb == 0x0308) {
    return 0x0451; // ё
  } else if (base == 0x0406 && comb == 0x0308) {
    return 0x0407; // Ї
  } else if (base == 0x0456 && comb == 0x0308) {
    return 0x0457; // ї
  } else if (base == 0x0418 && comb == 0x0306) {
    return 0x0419; // Й
  } else if (base == 0x0438 && comb == 0x0306) {
    return 0x0439; // й
  // Arabic
  } else if (base == 0x0627) {
    if (comb == 0x0653) return 0x0622; // آ
    if (comb == 0x0654) return 0x0623; // أ
    if (comb == 0x0655) return 0x0625; // إ
  } else if (base == 0x0648 && comb == 0x0654) {
    return 0x0624; // ؤ
  } else if (base == 0x064A && comb == 0x0654) {
    return 0x0626; // ئ
  } else if (base == 0x06D5 && comb == 0x0654) {
    return 0x06C0; // ۀ
  // Greek
  } else if (base == 0x03B1 && comb == 0x0301) {
    return 0x03AC; // ά
  } else if (base == 0x03B5 && comb == 0x0301) {
    return 0x03AD; // έ
  } else if (base == 0x03B7 && comb == 0x0301) {
    return 0x03AE; // ή
  } else if (base == 0x03B9 && comb == 0x0301) {
    return 0x03AF; // ί
  } else if (base == 0x03BF && comb == 0x0301) {
    return 0x03CC; // ό
  } else if (base == 0x03C5 && comb == 0x0301) {
    return 0x03CD; // ύ
  } else if (base == 0x03C9 && comb == 0x0301) {
    return 0x03CE; // ώ
  }
  // Algorithmic Hangul Jamo composition (Unicode §3.12).
  if (base >= HANGUL_L_BASE && base < HANGUL_L_BASE + HANGUL_L_COUNT &&
      comb >= HANGUL_V_BASE && comb < HANGUL_V_BASE + HANGUL_V_COUNT) {
    let lIdx = base - HANGUL_L_BASE;
    let vIdx = comb - HANGUL_V_BASE;
    return HANGUL_S_BASE + (lIdx * HANGUL_V_COUNT + vIdx) * HANGUL_T_COUNT;
  }
  if (base >= HANGUL_S_BASE && base < HANGUL_S_BASE + HANGUL_S_COUNT &&
      ((base - HANGUL_S_BASE) % HANGUL_T_COUNT) == 0 &&
      comb > HANGUL_T_BASE && comb < HANGUL_T_BASE + HANGUL_T_COUNT) {
    return base + (comb - HANGUL_T_BASE);
  }
  return -1;
}

function sortCombiningRun(cps: i32*, start: isize, end: isize): void {
  unsafe {
    for (let i: isize = start + 1; i < end; i += 1) {
      let key = cps[i];
      let keyCcc = combiningClass(key);
      let j: isize = i;
      while (j > start && combiningClass(cps[j - 1]) > keyCcc) {
        cps[j] = cps[j - 1];
        j -= 1;
      }
      cps[j] = key;
    }
  }
}

// Canonical Decomposition (NFD) for UTF-8 strings covering common Latin-1 / European letters.
export function normalizeNfdUtf8(s: String): String {
  if (s.len <= 0 || (s.data as usize) == 0) return String.new(0, 0);
  // Store decoded code points (or negative sentinel for invalid raw byte as -256 - byte).
  let cpBuf = new ByteBuffer(s.len * 8);
  let pairBuf = new ByteBuffer(8);
  let pair: i32* = 0 as i32*;
  unsafe {
    pair = pairBuf.data as i32*;
  }
  let cpCount: isize = 0;
  let pos: isize = 0;

  while (pos < s.len) {
    let cp = utf8DecodeAt(s.data, s.len, pos);
    let step = utf8SeqLen(s.data, s.len, pos);
    if (cp < 0) {
      unsafe {
        cpBuf.writeU32(-256 - (s.data[pos] as i32));
      }
      cpCount += 1;
      pos += 1;
    } else if (cp >= HANGUL_S_BASE && cp < HANGUL_S_BASE + HANGUL_S_COUNT) {
      // Algorithmic Hangul Syllable decomposition (Unicode §3.12).
      let sIdx = cp - HANGUL_S_BASE;
      let l = HANGUL_L_BASE + sIdx / HANGUL_N_COUNT;
      let v = HANGUL_V_BASE + (sIdx % HANGUL_N_COUNT) / HANGUL_T_COUNT;
      let t = HANGUL_T_BASE + (sIdx % HANGUL_T_COUNT);
      cpBuf.writeU32(l);
      cpBuf.writeU32(v);
      cpCount += 2;
      if (t != HANGUL_T_BASE) {
        cpBuf.writeU32(t);
        cpCount += 1;
      }
      pos += step if step > 0 else 1;
    } else {
      let dec = false;
      let p0: i32 = 0;
      let p1: i32 = 0;
      unsafe {
        dec = decomposeCanonical(cp, &pair[0], &pair[1]);
        if (dec) {
          p0 = pair[0];
          p1 = pair[1];
        }
      }
      if (dec) {
        cpBuf.writeU32(p0);
        cpBuf.writeU32(p1);
        cpCount += 2;
        pos += step if step > 0 else 1;
      } else {
        cpBuf.writeU32(cp);
        cpCount += 1;
        pos += step if step > 0 else 1;
      }
    }
  }

  let cps: i32* = 0 as i32*;
  unsafe {
    cps = cpBuf.data as i32*;
    let i: isize = 0;
    while (i < cpCount) {
      if (cps[i] >= 0 && combiningClass(cps[i]) > 0) {
        let runStart = i;
        while (i < cpCount && cps[i] >= 0 && combiningClass(cps[i]) > 0) {
          i += 1;
        }
        if (i - runStart > 1) {
          sortCombiningRun(cps, runStart, i);
        }
      } else {
        i += 1;
      }
    }
  }

  let out = new ByteBuffer(s.len + 16);
  for (let k: isize = 0; k < cpCount; k += 1) {
    let val: i32 = 0;
    unsafe {
      val = cps[k];
    }
    if (val < 0) {
      out.writeByte((-256 - val) & 255);
    } else {
      appendUtf8Cp(out, val);
    }
  }
  return out.toView();
}

// Canonical Composition (NFC) for UTF-8 strings covering common Latin-1 / European letters.
export function normalizeNfcUtf8(s: String): String {
  if (s.len <= 0 || (s.data as usize) == 0) return String.new(0, 0);
  let nfd = normalizeNfdUtf8(s);
  let out = new ByteBuffer(nfd.len);
  let pendingBuf = new ByteBuffer(64);
  let pendingCount: isize = 0;
  let hasStarter = false;
  let starter: i32 = 0;
  let lastCcc: i32 = 0;
  let pos: isize = 0;

  while (pos < nfd.len) {
    let cp = utf8DecodeAt(nfd.data, nfd.len, pos);
    let step = utf8SeqLen(nfd.data, nfd.len, pos);
    if (cp < 0) {
      if (hasStarter) {
        appendUtf8Cp(out, starter);
        unsafe {
          let pending = pendingBuf.data as i32*;
          for (let k: isize = 0; k < pendingCount; k += 1) appendUtf8Cp(out, pending[k]);
        }
        pendingBuf.clear();
        pendingCount = 0;
        hasStarter = false;
        lastCcc = 0;
      }
      unsafe {
        out.writeByte(nfd.data[pos] as i32);
      }
      pos += 1;
      continue;
    }

    let ccc = combiningClass(cp);
    if (hasStarter) {
      let blocked = pendingCount > 0 && (ccc == 0 || ccc <= lastCcc);
      let composed: i32 = -1;
      if (!blocked && ccc >= 0) {
        composed = composeCanonical(starter, cp);
      }
      if (composed >= 0) {
        starter = composed;
      } else if (ccc == 0) {
        appendUtf8Cp(out, starter);
        unsafe {
          let pending = pendingBuf.data as i32*;
          for (let k: isize = 0; k < pendingCount; k += 1) appendUtf8Cp(out, pending[k]);
        }
        pendingBuf.clear();
        pendingCount = 0;
        starter = cp;
        lastCcc = 0;
      } else {
        pendingBuf.writeU32(cp);
        pendingCount += 1;
        lastCcc = ccc;
      }
    } else if (ccc == 0) {
      starter = cp;
      hasStarter = true;
      lastCcc = 0;
    } else {
      appendUtf8Cp(out, cp);
    }
    pos += step if step > 0 else 1;
  }

  if (hasStarter) {
    appendUtf8Cp(out, starter);
    unsafe {
      let pending = pendingBuf.data as i32*;
      for (let k: isize = 0; k < pendingCount; k += 1) appendUtf8Cp(out, pending[k]);
    }
  }
  return out.toView();
}
