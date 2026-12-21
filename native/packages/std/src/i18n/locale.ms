// SPDX-License-Identifier: AGPL-3.0-or-later
// BCP 47 locale tag parsing and representation (`@modelscript/std/i18n/locale`).
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";

function strByteAt(s: String, idx: isize): u8 {
  unsafe {
    return s.data[idx];
  }
}

function isAsciiLetter(b: i32): bool {
  return (b >= 65 && b <= 90) || (b >= 97 && b <= 122);
}

function isAsciiDigit(b: i32): bool {
  return b >= 48 && b <= 57;
}

function allAsciiLetters(s: String): bool {
  if (s.len <= 0) return false;
  for (let i: isize = 0; i < s.len; i += 1) {
    if (!isAsciiLetter(strByteAt(s, i) as i32)) return false;
  }
  return true;
}

function allAsciiDigits(s: String): bool {
  if (s.len <= 0) return false;
  for (let i: isize = 0; i < s.len; i += 1) {
    if (!isAsciiDigit(strByteAt(s, i) as i32)) return false;
  }
  return true;
}

function asciiLowerByte(b: i32): i32 {
  if (b >= 65 && b <= 90) return b + 32;
  return b;
}

function asciiUpperByte(b: i32): i32 {
  if (b >= 97 && b <= 122) return b - 32;
  return b;
}

function toLowerCopy(s: String): String {
  if (s.len <= 0) return String.new(0, 0);
  let buf = new ByteBuffer(s.len);
  for (let i: isize = 0; i < s.len; i += 1) {
    buf.writeByte(asciiLowerByte(strByteAt(s, i) as i32));
  }
  return buf.toView();
}

function toUpperCopy(s: String): String {
  if (s.len <= 0) return String.new(0, 0);
  let buf = new ByteBuffer(s.len);
  for (let i: isize = 0; i < s.len; i += 1) {
    buf.writeByte(asciiUpperByte(strByteAt(s, i) as i32));
  }
  return buf.toView();
}

function toTitleCopy(s: String): String {
  if (s.len <= 0) return String.new(0, 0);
  let buf = new ByteBuffer(s.len);
  for (let i: isize = 0; i < s.len; i += 1) {
    let b = strByteAt(s, i) as i32;
    buf.writeByte(asciiUpperByte(b) if i == 0 else asciiLowerByte(b));
  }
  return buf.toView();
}

// Parsed BCP 47 locale identifier (e.g. "en-US", "zh-Hant-TW", "de-DE").
export struct Locale {
  language: String;
  script: String;
  region: String;

  static parse(tag: String): Locale {
    let language = String.new(0, 0);
    let script = String.new(0, 0);
    let region = String.new(0, 0);

    let trimmed = tag.trim();
    if (trimmed.len <= 0) {
      return Locale { language: language, script: script, region: region };
    }

    let pos: isize = 0;
    let partIndex = 0;
    while (pos <= trimmed.len) {
      let start = pos;
      while (pos < trimmed.len && strByteAt(trimmed, pos) != 45u8 && strByteAt(trimmed, pos) != 95u8) {
        pos += 1;
      }
      let part = trimmed.slice(start, pos);
      if (part.len > 0) {
        if (partIndex == 0) {
          language = toLowerCopy(part);
        } else if (script.len == 0 && part.len == 4 && allAsciiLetters(part)) {
          script = toTitleCopy(part);
        } else if (
          region.len == 0 &&
          ((part.len == 2 && allAsciiLetters(part)) || (part.len == 3 && allAsciiDigits(part)))
        ) {
          region = toUpperCopy(part);
        }
        partIndex += 1;
      }
      pos += 1;
    }

    return Locale { language: language, script: script, region: region };
  }

  toString(): String {
    let totalLen = this.language.len + this.script.len + this.region.len + 2;
    let buf = new ByteBuffer(totalLen);
    if (this.language.len > 0) {
      buf.writeView(this.language);
    }
    if (this.script.len > 0) {
      if (buf.len > 0) buf.writeByte(45);
      buf.writeView(this.script);
    }
    if (this.region.len > 0) {
      if (buf.len > 0) buf.writeByte(45);
      buf.writeView(this.region);
    }
    return buf.toView();
  }

  equals(other: Locale): bool {
    return this.language.equals(other.language) &&
      this.script.equals(other.script) &&
      this.region.equals(other.region);
  }
}
