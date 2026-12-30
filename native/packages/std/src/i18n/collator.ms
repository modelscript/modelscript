// SPDX-License-Identifier: AGPL-3.0-or-later
// Locale-aware Unicode string collation using NFD decomposition, accent stripping,
// case folding, and language-specific rules (`tr`, `de`, `es`, `sv`)
// (`@modelscript/std/i18n/collator`).
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import {
  decodeUtf8WithNext,
  isCombiningMark,
  normalizeNfdUtf8,
  toLowerCodepoint,
} from "@modelscript/std/text/unicode";
import { Locale } from "./locale";

const LOCALE_DEFAULT: i32 = 0;
const LOCALE_TR: i32 = 1;
const LOCALE_DE: i32 = 2;
const LOCALE_ES: i32 = 3;
const LOCALE_SV: i32 = 4;

// Synthetic primary collation weights ordered strictly relative to ASCII codepoints.
// Scale ASCII codepoints by 2 so tailored letters fit cleanly between neighbors (e.g. ñ between n and o).
const WEIGHT_ES_NTILDE: i32 = 0x006E * 2 + 1; // between 'n' and 'o'
const WEIGHT_SV_ARING: i32 = 0x007A * 2 + 1;  // after 'z'
const WEIGHT_SV_AUML: i32 = 0x007A * 2 + 2;
const WEIGHT_SV_OUML: i32 = 0x007A * 2 + 3;

function strByteAt(s: String, idx: isize): u8 {
  unsafe {
    return s.data[idx];
  }
}

function langCodeOf(locale: Locale): i32 {
  let lang = locale.language;
  if (lang.len < 2) return LOCALE_DEFAULT;
  let c0 = strByteAt(lang, 0) as i32;
  let c1 = strByteAt(lang, 1) as i32;
  if (c0 >= 65 && c0 <= 90) c0 += 32;
  if (c1 >= 65 && c1 <= 90) c1 += 32;
  if (lang.len == 2) {
    if (c0 == 116 && c1 == 114) return LOCALE_TR; // tr
    if (c0 == 100 && c1 == 101) return LOCALE_DE; // de
    if (c0 == 101 && c1 == 115) return LOCALE_ES; // es
    if (c0 == 115 && c1 == 118) return LOCALE_SV; // sv
  }
  return LOCALE_DEFAULT;
}

function appendUtf8Inline(buf: ByteBuffer, cp: i32): void {
  if (cp < 0x80) {
    buf.writeByte(cp);
  } else if (cp < 0x800) {
    buf.writeByte(0xC0 | (cp >> 6));
    buf.writeByte(0x80 | (cp & 0x3F));
  } else if (cp < 0x10000) {
    buf.writeByte(0xE0 | (cp >> 12));
    buf.writeByte(0x80 | ((cp >> 6) & 0x3F));
    buf.writeByte(0x80 | (cp & 0x3F));
  } else {
    buf.writeByte(0xF0 | (cp >> 18));
    buf.writeByte(0x80 | ((cp >> 12) & 0x3F));
    buf.writeByte(0x80 | ((cp >> 6) & 0x3F));
    buf.writeByte(0x80 | (cp & 0x3F));
  }
}

// Applies Turkish dotted/dotless I case folding BEFORE NFD decomposition.
function foldTurkishPreNfd(s: String): String {
  let out = new ByteBuffer(s.len + 4);
  let posBuf = new ByteBuffer(8);
  unsafe {
    let pos = posBuf.data as isize*;
    pos[0] = 0;
    while (pos[0] < s.len) {
      let cur = pos[0];
      let cp = decodeUtf8WithNext(s.data, s.len, cur, &pos[0]);
      if (cp < 0) {
        if (pos[0] <= cur) pos[0] = cur + 1;
        out.writeByte(strByteAt(s, cur) as i32);
      } else if (cp == 0x0049) {
        // I -> ı (dotless i)
        appendUtf8Inline(out, 0x0131);
      } else if (cp == 0x0130) {
        // İ -> i (dotted i)
        appendUtf8Inline(out, 0x0069);
      } else {
        appendUtf8Inline(out, cp);
      }
    }
  }
  return out.toView();
}

function foldCp(cp: i32, langMode: i32): i32 {
  if (langMode == LOCALE_TR) {
    if (cp == 0x0049) return 0x0131; // I -> ı
    if (cp == 0x0130) return 0x0069; // İ -> i
  }
  let lo = toLowerCodepoint(cp);
  // Fold Greek final sigma (ς) to medial sigma (σ).
  if (lo == 0x03C2) return 0x03C3;
  return lo;
}

// Reads the next primary collation weight (handling German ß->ss, Spanish ñ, Swedish å/ä/ö).
function nextPrimaryWeight(
  s: String,
  posPtr: isize*,
  pendingPtr: i32*,
  langMode: i32,
): i32 {
  unsafe {
    if (pendingPtr[0] != 0) {
      let p = pendingPtr[0];
      pendingPtr[0] = 0;
      return p;
    }
  }
  while (true) {
    let cur: isize = 0;
    unsafe {
      if (posPtr[0] >= s.len) break;
      cur = posPtr[0];
    }
    let cp = decodeUtf8WithNext(s.data, s.len, cur, posPtr);
    if (cp < 0) {
      let raw = strByteAt(s, cur) as i32;
      unsafe {
        if (posPtr[0] <= cur) posPtr[0] = cur + 1;
      }
      return -256 - raw;
    }
    if (isCombiningMark(cp)) {
      continue;
    }
    let folded = foldCp(cp, langMode);

    // German: ß / ẞ expands to "ss".
    if (langMode == LOCALE_DE && (cp == 0x00DF || cp == 0x1E9E)) {
      let sWeight = 0x0073 * 2;
      unsafe { pendingPtr[0] = sWeight; }
      return sWeight;
    }

    // Spanish: n + U+0303 (ñ) sorts strictly between n and o.
    if (langMode == LOCALE_ES && folded == 0x006E) {
      let peekCur: isize = 0;
      unsafe { peekCur = posPtr[0]; }
      if (peekCur < s.len) {
        let tmpNext = new ByteBuffer(8);
        unsafe {
          let np = tmpNext.data as isize*;
          np[0] = peekCur;
          let comb = decodeUtf8WithNext(s.data, s.len, peekCur, &np[0]);
          if (comb == 0x0303) {
            posPtr[0] = np[0];
            return WEIGHT_ES_NTILDE;
          }
        }
      }
    }

    // Swedish: å/ä/ö sort after z in order å < ä < ö.
    if (langMode == LOCALE_SV && (folded == 0x0061 || folded == 0x006F)) {
      let peekCur: isize = 0;
      unsafe { peekCur = posPtr[0]; }
      if (peekCur < s.len) {
        let tmpNext = new ByteBuffer(8);
        unsafe {
          let np = tmpNext.data as isize*;
          np[0] = peekCur;
          let comb = decodeUtf8WithNext(s.data, s.len, peekCur, &np[0]);
          if (folded == 0x0061 && comb == 0x030A) {
            posPtr[0] = np[0];
            return WEIGHT_SV_ARING;
          }
          if (folded == 0x0061 && comb == 0x0308) {
            posPtr[0] = np[0];
            return WEIGHT_SV_AUML;
          }
          if (folded == 0x006F && comb == 0x0308) {
            posPtr[0] = np[0];
            return WEIGHT_SV_OUML;
          }
        }
      }
    }

    return folded * 2;
  }
  return -1;
}

function nextRawCp(s: String, posPtr: isize*): i32 {
  let cur: isize = 0;
  unsafe {
    if (posPtr[0] >= s.len) return -1;
    cur = posPtr[0];
  }
  let cp = decodeUtf8WithNext(s.data, s.len, cur, posPtr);
  if (cp < 0) {
    let raw = strByteAt(s, cur) as i32;
    unsafe {
      if (posPtr[0] <= cur) posPtr[0] = cur + 1;
    }
    return -256 - raw;
  }
  return cp;
}

export class Collator {
  locale: Locale;
  ignoreCase: bool;

  constructor(locale: Locale, ignoreCase: bool = false) {
    this.locale = locale;
    this.ignoreCase = ignoreCase;
  }

  // Compares `a` and `b` using locale-aware NFD rules, accent stripping, and case folding.
  // Returns < 0 if a < b, 0 if equal, > 0 if a > b.
  compare(a: String, b: String): i32 {
    let langMode = langCodeOf(this.locale);
    let na = normalizeNfdUtf8(foldTurkishPreNfd(a) if langMode == LOCALE_TR else a);
    let nb = normalizeNfdUtf8(foldTurkishPreNfd(b) if langMode == LOCALE_TR else b);

    let posBuf = new ByteBuffer(16);
    let pendBuf = new ByteBuffer(8);
    unsafe {
      let pos = posBuf.data as isize*;
      let pend = pendBuf.data as i32*;

      // Primary pass: locale-aware accent-stripped, case-folded weight order.
      pos[0] = 0;
      pos[1] = 0;
      pend[0] = 0;
      pend[1] = 0;
      while (true) {
        let ca = nextPrimaryWeight(na, &pos[0], &pend[0], langMode);
        let cb = nextPrimaryWeight(nb, &pos[1], &pend[1], langMode);
        if (ca == -1 && cb == -1) break;
        if (ca == -1) return -1;
        if (cb == -1) return 1;
        if (ca != cb) return -1 if ca < cb else 1;
      }

      if (this.ignoreCase) return 0;

      // Tie-breaker pass when case/accent-sensitive: compare NFD code points directly.
      pos[0] = 0;
      pos[1] = 0;
      while (true) {
        let ca = nextRawCp(na, &pos[0]);
        let cb = nextRawCp(nb, &pos[1]);
        if (ca == -1 && cb == -1) return 0;
        if (ca == -1) return -1;
        if (cb == -1) return 1;
        if (ca != cb) return -1 if ca < cb else 1;
      }
    }
    return 0;
  }

  equals(a: String, b: String): bool {
    return this.compare(a, b) == 0;
  }
}
