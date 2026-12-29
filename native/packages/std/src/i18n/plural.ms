// SPDX-License-Identifier: AGPL-3.0-or-later
// CLDR cardinal plural category selection, RTL language detection, and Unicode BiDi
// isolate helpers (`@modelscript/std/i18n/plural`) for MENA / Turkish / international apps.
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";

function strByteAt(s: String, idx: isize): u8 {
  unsafe {
    return s.data[idx];
  }
}

function asciiLower(b: u8): i32 {
  let c = b as i32;
  if (c >= 65 && c <= 90) return c + 32;
  return c;
}

// Extracts the lowercased primary language subtag (e.g. "ar-SA" -> "ar", "EN_US" -> "en").
function primarySubtagLower(lang: String): String {
  let trimmed = lang.trim();
  if (trimmed.len <= 0) return String.new(0, 0);
  let end: isize = 0;
  while (end < trimmed.len) {
    let c = strByteAt(trimmed, end);
    if (c == 45u8 || c == 95u8) break; // '-' or '_'
    end += 1;
  }
  if (end <= 0) return String.new(0, 0);
  let buf = new ByteBuffer(end);
  for (let i: isize = 0; i < end; i += 1) {
    buf.writeByte(asciiLower(strByteAt(trimmed, i)));
  }
  return buf.toView();
}

function equalsTwoAscii(s: String, c0: i32, c1: i32): bool {
  return s.len == 2 &&
    (strByteAt(s, 0) as i32) == c0 &&
    (strByteAt(s, 1) as i32) == c1;
}

// CLDR cardinal plural categories.
export enum PluralCategory {
  Zero = 0,
  One = 1,
  Two = 2,
  Few = 3,
  Many = 4,
  Other = 5,
}

// Selects the CLDR cardinal plural category for integer `n` and BCP 47 tag `lang`.
// Region/script subtags are stripped (e.g. "ar-SA" -> "ar").
// - Arabic ("ar"): 0=Zero, 1=One, 2=Two, n%100 in 3..10=Few, n%100 in 11..99=Many, else Other.
// - English ("en"), Turkish ("tr"), and default fallback: 1=One, else Other.
export function selectPluralCategory(lang: String, n: i64): PluralCategory {
  let primary = primarySubtagLower(lang);
  let mag: u64 = ((0 as u64) - (n as u64)) if n < (0 as i64) else (n as u64);

  // "ar"
  if (equalsTwoAscii(primary, 97, 114)) {
    if (mag == (0 as u64)) return PluralCategory.Zero;
    if (mag == (1 as u64)) return PluralCategory.One;
    if (mag == (2 as u64)) return PluralCategory.Two;
    let mod100 = (mag % (100 as u64)) as i64;
    if (mod100 >= (3 as i64) && mod100 <= (10 as i64)) return PluralCategory.Few;
    if (mod100 >= (11 as i64) && mod100 <= (99 as i64)) return PluralCategory.Many;
    return PluralCategory.Other;
  }

  // "en" (101, 110), "tr" (116, 114), and default integer cardinal rule.
  if (mag == (1 as u64)) return PluralCategory.One;
  return PluralCategory.Other;
}

// Returns true for right-to-left languages: Arabic ("ar"), Hebrew ("he"),
// Persian ("fa"), and Urdu ("ur"), matching case-insensitively on the primary subtag.
export function isRtlLanguage(lang: String): bool {
  let primary = primarySubtagLower(lang);
  if (equalsTwoAscii(primary, 97, 114)) return true;  // "ar"
  if (equalsTwoAscii(primary, 104, 101)) return true; // "he"
  if (equalsTwoAscii(primary, 102, 97)) return true;  // "fa"
  if (equalsTwoAscii(primary, 117, 114)) return true; // "ur"
  return false;
}

// Wraps `text` in Unicode directional isolate characters:
// - `rtl == true`:  RLI (U+2067: E2 81 A7) + text + PDI (U+2069: E2 81 A9)
// - `rtl == false`: LRI (U+2066: E2 81 A6) + text + PDI (U+2069: E2 81 A9)
export function wrapBidiIsolate(text: String, rtl: bool): String {
  let buf = new ByteBuffer(text.len + 6);
  buf.writeByte(0xE2);
  buf.writeByte(0x81);
  buf.writeByte(0xA7 if rtl else 0xA6);
  buf.writeView(text);
  buf.writeByte(0xE2);
  buf.writeByte(0x81);
  buf.writeByte(0xA9);
  return buf.toView();
}
