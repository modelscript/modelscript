// SPDX-License-Identifier: AGPL-3.0-or-later
// Unicode-aware string collation using NFD decomposition, accent stripping, and case folding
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

function strByteAt(s: String, idx: isize): u8 {
  unsafe {
    return s.data[idx];
  }
}

function foldCp(cp: i32): i32 {
  let lo = toLowerCodepoint(cp);
  // Fold Greek final sigma (ς) to medial sigma (σ).
  if (lo == 0x03C2) return 0x03C3;
  return lo;
}

function nextBaseCp(s: String, posPtr: isize*, foldCase: bool): i32 {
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
    if (foldCase) return foldCp(cp);
    return cp;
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

  // Compares `a` and `b` using NFD accent stripping and case folding.
  // Returns < 0 if a < b, 0 if equal, > 0 if a > b.
  compare(a: String, b: String): i32 {
    let na = normalizeNfdUtf8(a);
    let nb = normalizeNfdUtf8(b);

    let posBuf = new ByteBuffer(16);
    unsafe {
      let pos = posBuf.data as isize*;

      // Primary pass: accent-stripped, case-folded code point order.
      pos[0] = 0;
      pos[1] = 0;
      while (true) {
        let ca = nextBaseCp(na, &pos[0], true);
        let cb = nextBaseCp(nb, &pos[1], true);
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
