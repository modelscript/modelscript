// SPDX-License-Identifier: AGPL-3.0-or-later
// Unicode character properties and simple case folding (`@modelscript/std/text/unicode`).
// Reuses strict RFC 3629 UTF-8 primitives from `@modelscript/std/text/string` with zero duplication and zero allocator cycles.
import { ByteBuffer } from "./byte-buffer";
import {
  ucdCombiningClass,
  ucdComposePair,
  ucdDecomposeFull,
  ucdDecomposePair,
  ucdIsAlphabetic,
  ucdIsCombiningMark,
  ucdIsNumeric,
} from "./ucd-tables";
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
  if ((cp >= 0x41 && cp <= 0x5A) || (cp >= 0x61 && cp <= 0x7A)) return true;
  if (cp < 0x80) return false;
  return ucdIsAlphabetic(cp);
}

export function isUnicodeNumeric(cp: i32): bool {
  // ASCII digits 0..9
  if (cp >= 0x30 && cp <= 0x39) return true;
  if (cp < 0x80) return false;
  return ucdIsNumeric(cp);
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

// Combining marks (full BMP UCD Mn/Mc/Me), variation selectors, and emoji skin tone modifiers.
export function isCombiningMark(cp: i32): bool {
  if (cp < 0x300) return false;
  if (ucdIsCombiningMark(cp)) return true;
  if (cp >= 0xFE00 && cp <= 0xFE0F) return true; // Variation Selectors
  if (cp >= 0xE0100 && cp <= 0xE01EF) return true; // Variation Selectors Supplement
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

// Canonical combining class (CCC, 0..254) from full BMP Unicode Character Database.
export function combiningClass(cp: i32): i32 {
  return ucdCombiningClass(cp);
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

// Canonical decomposition for BMP Unicode scalar values (UAX #15).
// Writes `(base, combining)` into `outBase[0]` / `outComb[0]` and returns `true` for 2-cp decompositions.
export function decomposeCanonical(cp: i32, outBase: i32*, outComb: i32*): bool {
  return ucdDecomposePair(cp, outBase, outComb);
}

// Canonical composition for BMP Unicode scalar values + algorithmic Hangul Jamo (§3.12).
// Returns the composed scalar value, or `-1` when no canonical composition exists.
export function composeCanonical(base: i32, comb: i32): i32 {
  let composed = ucdComposePair(base, comb);
  if (composed >= 0) return composed;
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

// Recursively decomposes `cp` (UAX #15 canonical decomposition + Hangul §3.12) into `cpBuf`.
function emitCanonicalDecomposition(cp: i32, cpBuf: ByteBuffer, stack: i32*, pair: i32*): isize {
  let emitted: isize = 0;
  let sp: isize = 0;
  unsafe {
    stack[0] = cp;
    sp = 1;
  }
  while (sp > 0) {
    let cur: i32 = 0;
    unsafe {
      sp -= 1;
      cur = stack[sp];
    }
    if (cur >= HANGUL_S_BASE && cur < HANGUL_S_BASE + HANGUL_S_COUNT) {
      let sIdx = cur - HANGUL_S_BASE;
      let l = HANGUL_L_BASE + sIdx / HANGUL_N_COUNT;
      let v = HANGUL_V_BASE + (sIdx % HANGUL_N_COUNT) / HANGUL_T_COUNT;
      let t = HANGUL_T_BASE + (sIdx % HANGUL_T_COUNT);
      cpBuf.writeU32(l);
      cpBuf.writeU32(v);
      emitted += 2;
      if (t != HANGUL_T_BASE) {
        cpBuf.writeU32(t);
        emitted += 1;
      }
    } else {
      let kind = 0;
      let p0: i32 = 0;
      let p1: i32 = 0;
      unsafe {
        kind = ucdDecomposeFull(cur, &pair[0], &pair[1]);
        if (kind > 0) {
          p0 = pair[0];
          p1 = pair[1];
        }
      }
      if (kind == 2 && sp + 2 <= 8) {
        unsafe {
          stack[sp] = p1;
          stack[sp + 1] = p0;
          sp += 2;
        }
      } else if (kind == 1 && sp + 1 <= 8) {
        unsafe {
          stack[sp] = p0;
          sp += 1;
        }
      } else {
        cpBuf.writeU32(cur);
        emitted += 1;
      }
    }
  }
  return emitted;
}

// Canonical Decomposition (NFD) for UTF-8 strings using full BMP UCD tables + Hangul §3.12.
export function normalizeNfdUtf8(s: String): String {
  if (s.len <= 0 || (s.data as usize) == 0) return String.new(0, 0);
  // Store decoded code points (or negative sentinel for invalid raw byte as -256 - byte).
  let cpBuf = new ByteBuffer(s.len * 8);
  let pairBuf = new ByteBuffer(8);
  let stackBuf = new ByteBuffer(32);
  let pair: i32* = 0 as i32*;
  let stack: i32* = 0 as i32*;
  unsafe {
    pair = pairBuf.data as i32*;
    stack = stackBuf.data as i32*;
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
    } else {
      cpCount += emitCanonicalDecomposition(cp, cpBuf, stack, pair);
      pos += step if step > 0 else 1;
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
