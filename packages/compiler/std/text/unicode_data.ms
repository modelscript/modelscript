// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-alloc Unicode BiDi_Class, BidiMirroring, and UAX #29 Grapheme Cluster utilities.
import { utf8DecodeAt } from "./utf8";

export const BIDI_L:   i32 = 0;
export const BIDI_R:   i32 = 1;
export const BIDI_AL:  i32 = 2;
export const BIDI_EN:  i32 = 3;
export const BIDI_AN:  i32 = 4;
export const BIDI_ES:  i32 = 5;
export const BIDI_ET:  i32 = 6;
export const BIDI_CS:  i32 = 7;
export const BIDI_NSM: i32 = 8;
export const BIDI_WS:  i32 = 9;
export const BIDI_ON:  i32 = 10;

export function unicodeIsGraphemeExtend(cp: i32): bool {
  if (cp >= 0x0300 && cp <= 0x036F) return true; // Combining Diacritical Marks
  if (cp >= 0x0483 && cp <= 0x0489) return true; // Cyrillic combining
  if (cp >= 0x0591 && cp <= 0x05BD) return true; // Hebrew points
  if (cp == 0x05BF || cp == 0x05C1 || cp == 0x05C2 || cp == 0x05C4 || cp == 0x05C5 || cp == 0x05C7) return true;
  if (cp >= 0x0610 && cp <= 0x061A) return true; // Arabic honorifics
  if (cp >= 0x064B && cp <= 0x065F) return true; // Arabic harakat
  if (cp == 0x0670) return true;                 // Superscript Alef
  if (cp >= 0x06D6 && cp <= 0x06ED) return true; // Quranic marks
  if (cp >= 0x0730 && cp <= 0x074A) return true; // Syriac points
  if (cp >= 0x0E31 && cp <= 0x0E3A) return true; // Thai vowels/marks
  if (cp >= 0x0E47 && cp <= 0x0E4E) return true;
  if (cp >= 0xFE00 && cp <= 0xFE0F) return true; // Variation Selectors
  if (cp >= 0xFE20 && cp <= 0xFE2F) return true; // Combining Half Marks
  if (cp == 0x200C || cp == 0x200D) return true; // ZWNJ / ZWJ
  return false;
}

export function unicodeBidiClass(cp: i32): i32 {
  if (unicodeIsGraphemeExtend(cp)) return BIDI_NSM;
  // Whitespace
  if (cp == 0x20 || cp == 0x09 || cp == 0x0A || cp == 0x0D || cp == 0x00A0 || cp == 0x2000 || cp == 0x3000) return BIDI_WS;
  if (cp >= 0x2001 && cp <= 0x200A) return BIDI_WS;
  // ASCII & Latin digits/punctuation
  if (cp >= 0x30 && cp <= 0x39) return BIDI_EN;
  if (cp == 0x2B || cp == 0x2D || cp == 0x2212) return BIDI_ES;
  if (cp == 0x23 || cp == 0x24 || cp == 0x25 || cp == 0x00A2 || cp == 0x00A3 || cp == 0x00A5 || cp == 0x20AC) return BIDI_ET;
  if (cp == 0x2C || cp == 0x2E || cp == 0x2F || cp == 0x3A || cp == 0x060C) return BIDI_CS;
  if ((cp >= 0x41 && cp <= 0x5A) || (cp >= 0x61 && cp <= 0x7A)) return BIDI_L;
  if (cp >= 0x00C0 && cp <= 0x02AF) return BIDI_L; // Latin Extended + IPA
  if (cp >= 0x0370 && cp <= 0x052F) return BIDI_L; // Greek, Cyrillic
  if (cp >= 0x0531 && cp <= 0x058F) return BIDI_L; // Armenian

  // RTL Scripts: Hebrew, Syriac, Thaana, N'Ko, Samaritan, Mandaic, Adlam
  if (cp >= 0x0590 && cp <= 0x05FF) return BIDI_R;
  if (cp >= 0x0700 && cp <= 0x074F) return BIDI_AL; // Syriac
  if (cp >= 0x0780 && cp <= 0x07BF) return BIDI_AL; // Thaana
  if (cp >= 0x07C0 && cp <= 0x07FF) return BIDI_R;  // N'Ko
  if (cp >= 0x0800 && cp <= 0x085F) return BIDI_R;  // Samaritan, Mandaic
  if (cp >= 0x1E900 && cp <= 0x1E95F) return BIDI_R; // Adlam

  // Arabic blocks + Arabic-Indic digits
  if (cp >= 0x0660 && cp <= 0x0669) return BIDI_AN;
  if (cp >= 0x06F0 && cp <= 0x06F9) return BIDI_EN; // Extended Arabic-Indic (Persian/Urdu)
  if ((cp >= 0x0600 && cp <= 0x06FF) || (cp >= 0x0750 && cp <= 0x077F)
    || (cp >= 0x08A0 && cp <= 0x08FF) || (cp >= 0xFB50 && cp <= 0xFDFF)
    || (cp >= 0xFE70 && cp <= 0xFEFF)) return BIDI_AL;

  // Indic, Thai, Tibetan, Hangul, CJK -> LTR
  if (cp >= 0x0900 && cp <= 0x1FFF) return BIDI_L;
  if (cp >= 0x3040 && cp <= 0xD7AF) return BIDI_L;
  if (cp >= 0x1F300 && cp <= 0x1FAFF) return BIDI_ON; // Emoji
  return BIDI_ON;
}

export function unicodeBidiMirror(cp: i32): i32 {
  if (cp == 0x0028) return 0x0029; if (cp == 0x0029) return 0x0028; // ( )
  if (cp == 0x003C) return 0x003E; if (cp == 0x003E) return 0x003C; // < >
  if (cp == 0x005B) return 0x005D; if (cp == 0x005D) return 0x005B; // [ ]
  if (cp == 0x007B) return 0x007D; if (cp == 0x007D) return 0x007B; // { }
  if (cp == 0x00AB) return 0x00BB; if (cp == 0x00BB) return 0x00AB; // « »
  if (cp == 0x2039) return 0x203A; if (cp == 0x203A) return 0x2039; // ‹ ›
  if (cp == 0x27E8) return 0x27E9; if (cp == 0x27E9) return 0x27E8; // ⟨ ⟩
  if (cp == 0x27EA) return 0x27EB; if (cp == 0x27EB) return 0x27EA; // ⟪ ⟫
  if (cp == 0x27E6) return 0x27E7; if (cp == 0x27E7) return 0x27E6; // ⟦ ⟧
  if (cp == 0x3008) return 0x3009; if (cp == 0x3009) return 0x3008; // 〈 〉
  if (cp == 0x300A) return 0x300B; if (cp == 0x300B) return 0x300A; // 《 》
  if (cp == 0x300C) return 0x300D; if (cp == 0x300D) return 0x300C; // 「 」
  if (cp == 0x300E) return 0x300F; if (cp == 0x300F) return 0x300E; // 『 』
  if (cp == 0x3010) return 0x3011; if (cp == 0x3011) return 0x3010; // 【 】
  return cp;
}

// UAX #29 Grapheme Cluster boundary: advances `posPtr` by 1 full grapheme cluster.
// Returns the leading codepoint of the cluster, or -1 at end of string.
export function utf8NextGrapheme(ptr: usize, len: i32, posPtr: usize): i32 {
  let pos: i32 = load<i32>(posPtr);
  if (ptr == 0 || pos < 0 || pos >= len) return -1;
  let lead: i32 = utf8DecodeAt(ptr, len, posPtr);
  if (lead < 0) return -1;
  let prevWasZwj: bool = lead == 0x200D;
  while (load<i32>(posPtr) < len) {
    let saved: i32 = load<i32>(posPtr);
    let nxt: i32 = utf8DecodeAt(ptr, len, posPtr);
    if (nxt < 0) { store<i32>(posPtr, saved); break; }
    if (prevWasZwj) {
      prevWasZwj = nxt == 0x200D;
      continue;
    }
    if (unicodeIsGraphemeExtend(nxt)) {
      prevWasZwj = nxt == 0x200D;
      continue;
    }
    store<i32>(posPtr, saved);
    break;
  }
  return lead;
}

// Algorithmic Hangul Jamo composition (UAX #15 / Unicode Section 3.12):
// L (0x1100..0x1112) + V (0x1161..0x1175) -> LV syllable; LV + T (0x11A8..0x11C2) -> LVT syllable.
export function unicodeHangulCompose(a: i32, b: i32): i32 {
  if (a >= 0x1100 && a <= 0x1112 && b >= 0x1161 && b <= 0x1175) {
    let lIdx: i32 = a - 0x1100;
    let vIdx: i32 = b - 0x1161;
    return 0xAC00 + (lIdx * 21 + vIdx) * 28;
  }
  if (a >= 0xAC00 && a <= 0xD7A3 && ((a - 0xAC00) % 28) == 0 && b >= 0x11A8 && b <= 0x11C2) {
    return a + (b - 0x11A7);
  }
  return -1;
}

// Canonical (NFD) & Compatibility (NFKD) decomposition for common Latin/Arabic/Hangul codepoints.
// Writes 1..3 decomposed codepoints into `outCps` (i32[]) and returns count.
export function unicodeDecomposeChar(cp: i32, compat: bool, outCps: usize): i32 {
  // Hangul algorithmic decomposition (0xAC00..0xD7A3)
  if (cp >= 0xAC00 && cp <= 0xD7A3) {
    let sIdx: i32 = cp - 0xAC00;
    let l: i32 = 0x1100 + sIdx / 588;
    let v: i32 = 0x1161 + (sIdx % 588) / 28;
    let t: i32 = sIdx % 28;
    store<i32>(outCps, l);
    store<i32>(outCps + 4, v);
    if (t > 0) {
      store<i32>(outCps + 8, 0x11A7 + t);
      return 3;
    }
    return 2;
  }
  // Arabic NFD canonical decompositions
  if (cp == 0x0622) { store<i32>(outCps, 0x0627); store<i32>(outCps + 4, 0x0653); return 2; } // ALEF WITH MADDA
  if (cp == 0x0623) { store<i32>(outCps, 0x0627); store<i32>(outCps + 4, 0x0654); return 2; } // ALEF WITH HAMZA ABOVE
  if (cp == 0x0624) { store<i32>(outCps, 0x0648); store<i32>(outCps + 4, 0x0654); return 2; } // WAW WITH HAMZA ABOVE
  if (cp == 0x0625) { store<i32>(outCps, 0x0627); store<i32>(outCps + 4, 0x0655); return 2; } // ALEF WITH HAMZA BELOW
  if (cp == 0x0626) { store<i32>(outCps, 0x064A); store<i32>(outCps + 4, 0x0654); return 2; } // YEH WITH HAMZA ABOVE
  // Common Latin NFD decompositions
  if (cp == 0x00C0) { store<i32>(outCps, 0x0041); store<i32>(outCps + 4, 0x0300); return 2; }
  if (cp == 0x00C1) { store<i32>(outCps, 0x0041); store<i32>(outCps + 4, 0x0301); return 2; }
  if (cp == 0x00C2) { store<i32>(outCps, 0x0041); store<i32>(outCps + 4, 0x0302); return 2; }
  if (cp == 0x00C4) { store<i32>(outCps, 0x0041); store<i32>(outCps + 4, 0x0308); return 2; }
  if (cp == 0x00C7) { store<i32>(outCps, 0x0043); store<i32>(outCps + 4, 0x0327); return 2; }
  if (cp == 0x00C8) { store<i32>(outCps, 0x0045); store<i32>(outCps + 4, 0x0300); return 2; }
  if (cp == 0x00C9) { store<i32>(outCps, 0x0045); store<i32>(outCps + 4, 0x0301); return 2; }
  if (cp == 0x00E0) { store<i32>(outCps, 0x0061); store<i32>(outCps + 4, 0x0300); return 2; }
  if (cp == 0x00E1) { store<i32>(outCps, 0x0061); store<i32>(outCps + 4, 0x0301); return 2; }
  if (cp == 0x00E2) { store<i32>(outCps, 0x0061); store<i32>(outCps + 4, 0x0302); return 2; }
  if (cp == 0x00E4) { store<i32>(outCps, 0x0061); store<i32>(outCps + 4, 0x0308); return 2; }
  if (cp == 0x00E7) { store<i32>(outCps, 0x0063); store<i32>(outCps + 4, 0x0327); return 2; }
  if (cp == 0x00E8) { store<i32>(outCps, 0x0065); store<i32>(outCps + 4, 0x0300); return 2; }
  if (cp == 0x00E9) { store<i32>(outCps, 0x0065); store<i32>(outCps + 4, 0x0301); return 2; }
  if (cp == 0x00F1) { store<i32>(outCps, 0x006E); store<i32>(outCps + 4, 0x0303); return 2; }
  if (cp == 0x00F6) { store<i32>(outCps, 0x006F); store<i32>(outCps + 4, 0x0308); return 2; }
  if (cp == 0x00FC) { store<i32>(outCps, 0x0075); store<i32>(outCps + 4, 0x0308); return 2; }
  // Latin Extended-A/B common decompositions
  if (cp == 0x0100) { store<i32>(outCps, 0x0041); store<i32>(outCps + 4, 0x0304); return 2; }
  if (cp == 0x0101) { store<i32>(outCps, 0x0061); store<i32>(outCps + 4, 0x0304); return 2; }
  if (cp == 0x0106) { store<i32>(outCps, 0x0043); store<i32>(outCps + 4, 0x0301); return 2; }
  if (cp == 0x0107) { store<i32>(outCps, 0x0063); store<i32>(outCps + 4, 0x0301); return 2; }
  if (cp == 0x0112) { store<i32>(outCps, 0x0045); store<i32>(outCps + 4, 0x0304); return 2; }
  if (cp == 0x0113) { store<i32>(outCps, 0x0065); store<i32>(outCps + 4, 0x0304); return 2; }
  if (cp == 0x014C) { store<i32>(outCps, 0x004F); store<i32>(outCps + 4, 0x0304); return 2; }
  if (cp == 0x014D) { store<i32>(outCps, 0x006F); store<i32>(outCps + 4, 0x0304); return 2; }
  if (cp == 0x015A) { store<i32>(outCps, 0x0053); store<i32>(outCps + 4, 0x0301); return 2; }
  if (cp == 0x015B) { store<i32>(outCps, 0x0073); store<i32>(outCps + 4, 0x0301); return 2; }
  if (cp == 0x0160) { store<i32>(outCps, 0x0053); store<i32>(outCps + 4, 0x030C); return 2; }
  if (cp == 0x0161) { store<i32>(outCps, 0x0073); store<i32>(outCps + 4, 0x030C); return 2; }
  if (cp == 0x017D) { store<i32>(outCps, 0x005A); store<i32>(outCps + 4, 0x030C); return 2; }
  if (cp == 0x017E) { store<i32>(outCps, 0x007A); store<i32>(outCps + 4, 0x030C); return 2; }
  // Greek NFD (tonos / dialytika)
  if (cp == 0x0386) { store<i32>(outCps, 0x0391); store<i32>(outCps + 4, 0x0301); return 2; }
  if (cp == 0x0388) { store<i32>(outCps, 0x0395); store<i32>(outCps + 4, 0x0301); return 2; }
  if (cp == 0x03AC) { store<i32>(outCps, 0x03B1); store<i32>(outCps + 4, 0x0301); return 2; }
  if (cp == 0x03AD) { store<i32>(outCps, 0x03B5); store<i32>(outCps + 4, 0x0301); return 2; }
  if (cp == 0x03AE) { store<i32>(outCps, 0x03B7); store<i32>(outCps + 4, 0x0301); return 2; }
  if (cp == 0x03AF) { store<i32>(outCps, 0x03B9); store<i32>(outCps + 4, 0x0301); return 2; }
  if (cp == 0x03CC) { store<i32>(outCps, 0x03BF); store<i32>(outCps + 4, 0x0301); return 2; }
  if (cp == 0x03CD) { store<i32>(outCps, 0x03C5); store<i32>(outCps + 4, 0x0301); return 2; }
  if (cp == 0x03CE) { store<i32>(outCps, 0x03C9); store<i32>(outCps + 4, 0x0301); return 2; }
  // Cyrillic NFD (Й/й, Ё/ё, Ў/ў)
  if (cp == 0x0401) { store<i32>(outCps, 0x0415); store<i32>(outCps + 4, 0x0308); return 2; }
  if (cp == 0x0419) { store<i32>(outCps, 0x0418); store<i32>(outCps + 4, 0x0306); return 2; }
  if (cp == 0x0439) { store<i32>(outCps, 0x0438); store<i32>(outCps + 4, 0x0306); return 2; }
  if (cp == 0x0451) { store<i32>(outCps, 0x0435); store<i32>(outCps + 4, 0x0308); return 2; }
  // Compatibility (NFKD / NFKC) Arabic presentation form Lam-Alif, ligatures & Roman/fullwidth
  if (compat) {
    if (cp == 0xFEFB || cp == 0xFEFC) { store<i32>(outCps, 0x0644); store<i32>(outCps + 4, 0x0627); return 2; }
    if (cp == 0xFEF7 || cp == 0xFEF8) { store<i32>(outCps, 0x0644); store<i32>(outCps + 4, 0x0623); return 2; }
    if (cp == 0xFEF9 || cp == 0xFEFA) { store<i32>(outCps, 0x0644); store<i32>(outCps + 4, 0x0625); return 2; }
    if (cp == 0xFEF5 || cp == 0xFEF6) { store<i32>(outCps, 0x0644); store<i32>(outCps + 4, 0x0622); return 2; }
    if (cp == 0xFB01) { store<i32>(outCps, 0x0066); store<i32>(outCps + 4, 0x0069); return 2; } // fi
    if (cp == 0xFB02) { store<i32>(outCps, 0x0066); store<i32>(outCps + 4, 0x006C); return 2; } // fl
    if (cp == 0x00A0) { store<i32>(outCps, 0x0020); return 1; } // NBSP -> SPACE
    if (cp == 0x2026) { store<i32>(outCps, 0x002E); store<i32>(outCps + 4, 0x002E); store<i32>(outCps + 8, 0x002E); return 3; }
    if (cp >= 0xFF01 && cp <= 0xFF5E) { store<i32>(outCps, cp - 0xFF01 + 0x0021); return 1; }
  }
  store<i32>(outCps, cp);
  return 1;
}

// Canonical NFC pairwise composition across Hangul, Latin, Greek, Cyrillic, and Arabic.
export function unicodeComposePair(a: i32, b: i32): i32 {
  let h: i32 = unicodeHangulCompose(a, b);
  if (h >= 0) return h;
  if (a == 0x0627 && b == 0x0653) return 0x0622;
  if (a == 0x0627 && b == 0x0654) return 0x0623;
  if (a == 0x0648 && b == 0x0654) return 0x0624;
  if (a == 0x0627 && b == 0x0655) return 0x0625;
  if (a == 0x064A && b == 0x0654) return 0x0626;
  if (a == 0x0041 && b == 0x0300) return 0x00C0;
  if (a == 0x0041 && b == 0x0301) return 0x00C1;
  if (a == 0x0041 && b == 0x0302) return 0x00C2;
  if (a == 0x0041 && b == 0x0308) return 0x00C4;
  if (a == 0x0043 && b == 0x0327) return 0x00C7;
  if (a == 0x0045 && b == 0x0301) return 0x00C9;
  if (a == 0x0061 && b == 0x0301) return 0x00E1;
  if (a == 0x0065 && b == 0x0301) return 0x00E9;
  if (a == 0x03B1 && b == 0x0301) return 0x03AC;
  if (a == 0x0418 && b == 0x0306) return 0x0419;
  if (a == 0x0438 && b == 0x0306) return 0x0439;
  if (a == 0x0415 && b == 0x0308) return 0x0401;
  if (a == 0x0435 && b == 0x0308) return 0x0451;
  return -1;
}

export function unicodeNormalizeDecompose(cps: usize, count: i32, compat: bool, outCps: usize, maxOut: i32): i32 {
  let outN: i32 = 0;
  for (let i: i32 = 0; i < count && outN + 3 <= maxOut; i++) {
    let c: i32 = load<i32>(cps + ((i * 4) as usize));
    let k: i32 = unicodeDecomposeChar(c, compat, outCps + ((outN * 4) as usize));
    outN += k;
  }
  return outN;
}

export function unicodeNormalizeNfc(cps: usize, count: i32, outCps: usize, maxOut: i32): i32 {
  let outN: i32 = 0;
  for (let i: i32 = 0; i < count && outN < maxOut; i++) {
    let c: i32 = load<i32>(cps + ((i * 4) as usize));
    if (outN > 0) {
      let prev: i32 = load<i32>(outCps + (((outN - 1) * 4) as usize));
      let comp: i32 = unicodeComposePair(prev, c);
      if (comp >= 0) {
        store<i32>(outCps + (((outN - 1) * 4) as usize), comp);
        continue;
      }
    }
    store<i32>(outCps + ((outN * 4) as usize), c);
    outN += 1;
  }
  return outN;
}
