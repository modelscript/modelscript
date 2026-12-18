// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-alloc Arabic Contextual Shaper (Isolated/Initial/Medial/Final + Lam-Alif ligatures)
// and Minimalist BiDi Line Reordering (RTL Arabic + LTR ASCII/Digits).
import { utf8DecodeAt } from "./utf8";

function isArabicDiacritic(cp: i32): bool {
  return cp >= 0x064B && cp <= 0x065F;
}

export function isArabicLetter(cp: i32): bool {
  return cp >= 0x0621 && cp <= 0x064A && cp != 0x0640;
}

export function isArabicPresentation(cp: i32): bool {
  return cp >= 0xFE70 && cp <= 0xFEFC;
}

// Right-joining only (does not connect to following letter)
function arabicConnectsNext(cp: i32): bool {
  if (!isArabicLetter(cp)) return cp == 0x0640; // tatweel
  if (
    cp == 0x0621 || // hamza
    cp == 0x0622 || cp == 0x0623 || cp == 0x0624 || cp == 0x0625 || cp == 0x0627 || // alif/waw-hamza
    cp == 0x0629 || // teh marbuta
    cp == 0x062F || cp == 0x0630 || // dal, thal
    cp == 0x0631 || cp == 0x0632 || // reh, zain
    cp == 0x0648 || // waw
    cp == 0x0649    // alef maksura
  ) {
    return false;
  }
  return true;
}

// Returns base Presentation Form-B codepoint (Isolated), or 0 if not in U+0621..U+064A
function arabicIsolatedBase(cp: i32): i32 {
  if (cp == 0x0621) return 0xFE80;
  if (cp == 0x0622) return 0xFE81;
  if (cp == 0x0623) return 0xFE83;
  if (cp == 0x0624) return 0xFE85;
  if (cp == 0x0625) return 0xFE87;
  if (cp == 0x0626) return 0xFE89;
  if (cp == 0x0627) return 0xFE8D;
  if (cp == 0x0628) return 0xFE8F;
  if (cp == 0x0629) return 0xFE93;
  if (cp == 0x062A) return 0xFE95;
  if (cp == 0x062B) return 0xFE99;
  if (cp == 0x062C) return 0xFE9D;
  if (cp == 0x062D) return 0xFEA1;
  if (cp == 0x062E) return 0xFEA5;
  if (cp == 0x062F) return 0xFEA9;
  if (cp == 0x0630) return 0xFEAB;
  if (cp == 0x0631) return 0xFEAD;
  if (cp == 0x0632) return 0xFEAF;
  if (cp == 0x0633) return 0xFEB1;
  if (cp == 0x0634) return 0xFEB5;
  if (cp == 0x0635) return 0xFEB9;
  if (cp == 0x0636) return 0xFEBD;
  if (cp == 0x0637) return 0xFEC1;
  if (cp == 0x0638) return 0xFEC5;
  if (cp == 0x0639) return 0xFEC9;
  if (cp == 0x063A) return 0xFECD;
  if (cp == 0x0641) return 0xFED1;
  if (cp == 0x0642) return 0xFED5;
  if (cp == 0x0643) return 0xFED9;
  if (cp == 0x0644) return 0xFEDD;
  if (cp == 0x0645) return 0xFEE1;
  if (cp == 0x0646) return 0xFEE5;
  if (cp == 0x0647) return 0xFEE9;
  if (cp == 0x0648) return 0xFEED;
  if (cp == 0x0649) return 0xFEEF;
  if (cp == 0x064A) return 0xFEF1;
  return 0;
}

function shapeFormOffset(prevConn: bool, nextConn: bool, canJoinNext: bool): i32 {
  if (!prevConn && (!nextConn || !canJoinNext)) return 0; // Isolated
  if (prevConn && (!nextConn || !canJoinNext)) return 1;  // Final
  if (!prevConn && nextConn && canJoinNext) return 2;     // Initial
  return 3;                                                // Medial
}

function reverseRange(buf: usize, lo: i32, hi: i32): void {
  let l: i32 = lo;
  let r: i32 = hi;
  while (l < r) {
    let a: i32 = load<i32>(buf + ((l * 4) as usize));
    let b: i32 = load<i32>(buf + ((r * 4) as usize));
    store<i32>(buf + ((l * 4) as usize), b);
    store<i32>(buf + ((r * 4) as usize), a);
    l += 1;
    r -= 1;
  }
}

function isLtrChar(cp: i32): bool {
  return (cp >= 0x30 && cp <= 0x39) || (cp >= 0x41 && cp <= 0x5A) || (cp >= 0x61 && cp <= 0x7A) || cp == 0x2E || cp == 0x2F || cp == 0x5C || cp == 0x3A;
}

function isRtlChar(cp: i32): bool {
  return isArabicLetter(cp) || isArabicPresentation(cp);
}

// Shape UTF-8 text into Presentation Forms-B codepoints and apply BiDi reordering.
// Requires a scratch buffer `scratchBuf` of at least `maxOut * 4` bytes.
export function arabicShapeAndReorder(
  utf8Ptr: usize,
  len: i32,
  outRunes: usize,
  maxOut: i32,
  rtlBase: i32,
  scratchBuf: usize
): i32 {
  if (utf8Ptr == 0 || outRunes == 0 || scratchBuf == 0 || maxOut <= 0) return 0;

  // 1. Decode UTF-8 into scratchBuf
  let pos: i32 = 0;
  let inCount: i32 = 0;
  let posCell: i64 = 0;
  let posPtr: usize = scratchBuf + ((maxOut * 4) as usize); // Wait: keep caller scratch exact; use local loop
  let i: i32 = 0;
  while (i < len && inCount < maxOut) {
    let b0: i32 = load<u8>(utf8Ptr + (i as usize)) as i32;
    let cp: i32 = b0;
    if ((b0 & 0x80) == 0) {
      i += 1;
    } else if ((b0 & 0xE0) == 0xC0 && i + 1 < len) {
      let b1: i32 = load<u8>(utf8Ptr + ((i + 1) as usize)) as i32;
      cp = ((b0 & 0x1F) << 6) | (b1 & 0x3F);
      i += 2;
    } else if ((b0 & 0xF0) == 0xE0 && i + 2 < len) {
      let b1: i32 = load<u8>(utf8Ptr + ((i + 1) as usize)) as i32;
      let b2: i32 = load<u8>(utf8Ptr + ((i + 2) as usize)) as i32;
      cp = ((b0 & 0x0F) << 12) | ((b1 & 0x3F) << 6) | (b2 & 0x3F);
      i += 3;
    } else {
      i += 1;
      cp = 0xFFFD;
    }
    if (!isArabicDiacritic(cp)) {
      store<i32>(scratchBuf + ((inCount * 4) as usize), cp);
      inCount += 1;
    }
  }

  // 2. Shape Arabic letters & Lam-Alif ligatures into outRunes
  let outCount: i32 = 0;
  let idx: i32 = 0;
  while (idx < inCount && outCount < maxOut) {
    let cur: i32 = load<i32>(scratchBuf + ((idx * 4) as usize));
    let prev: i32 = load<i32>(scratchBuf + (((idx - 1) * 4) as usize)) if idx > 0 else 0;
    let next: i32 = load<i32>(scratchBuf + (((idx + 1) * 4) as usize)) if idx + 1 < inCount else 0;
    let prevConn: bool = arabicConnectsNext(prev);

    // Lam-Alif ligature (ل + ا/أ/إ/آ)
    if (cur == 0x0644 && (next == 0x0627 || next == 0x0623 || next == 0x0625 || next == 0x0622)) {
      let ligBase: i32 = 0xFEFB;
      if (next == 0x0622) ligBase = 0xFEF5;
      else if (next == 0x0623) ligBase = 0xFEF7;
      else if (next == 0x0625) ligBase = 0xFEF9;
      let shaped: i32 = ligBase + (1 if prevConn else 0);
      store<i32>(outRunes + ((outCount * 4) as usize), shaped);
      outCount += 1;
      idx += 2;
      continue;
    }

    let iso: i32 = arabicIsolatedBase(cur);
    if (iso != 0) {
      let nextConn: bool = isArabicLetter(next) || next == 0x0640;
      let canJoinNext: bool = arabicConnectsNext(cur);
      let form: i32 = shapeFormOffset(prevConn, nextConn, canJoinNext);
      store<i32>(outRunes + ((outCount * 4) as usize), iso + form);
    } else {
      store<i32>(outRunes + ((outCount * 4) as usize), cur);
    }
    outCount += 1;
    idx += 1;
  }

  // 3. Minimalist BiDi reordering
  if (rtlBase != 0 && outCount > 1) {
    reverseRange(outRunes, 0, outCount - 1);
    let k: i32 = 0;
    while (k < outCount) {
      if (isLtrChar(load<i32>(outRunes + ((k * 4) as usize)))) {
        let start: i32 = k;
        while (k + 1 < outCount && isLtrChar(load<i32>(outRunes + (((k + 1) * 4) as usize)))) {
          k += 1;
        }
        if (k > start) reverseRange(outRunes, start, k);
      }
      k += 1;
    }
  } else if (rtlBase == 0 && outCount > 1) {
    let k: i32 = 0;
    while (k < outCount) {
      if (isRtlChar(load<i32>(outRunes + ((k * 4) as usize)))) {
        let start: i32 = k;
        while (k + 1 < outCount && isRtlChar(load<i32>(outRunes + (((k + 1) * 4) as usize)))) {
          k += 1;
        }
        if (k > start) reverseRange(outRunes, start, k);
      }
      k += 1;
    }
  }

  return outCount;
}
