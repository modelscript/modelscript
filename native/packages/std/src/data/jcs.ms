// SPDX-License-Identifier: AGPL-3.0-or-later
// RFC 8785 JSON Canonicalization Scheme (JCS) (`@modelscript/std/data/jcs`).
import { Vector } from "@modelscript/std/coll/vector";
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String, utf8DecodeAt, utf8EncodeChar, utf8SeqLen } from "@modelscript/std/text/string";

const MAX_JCS_DEPTH: i32 = 128;

function jcsErr(pos: isize, msg: u8*): Error {
  return Error.withMessage(ErrorKind.InvalidInput, pos as i32, String.fromCString(msg as usize));
}

function byteAt(data: u8*, idx: isize): u8 {
  unsafe {
    return data[idx];
  }
}

function isWs(c: u8): bool {
  return c == 32u8 || c == 9u8 || c == 10u8 || c == 13u8;
}

function isDigit(c: u8): bool {
  return c >= 48u8 && c <= 57u8;
}

function hexVal(c: u8): i32 {
  if (c >= 48u8 && c <= 57u8) return (c as i32) - 48;
  if (c >= 65u8 && c <= 70u8) return (c as i32) - 55;
  if (c >= 97u8 && c <= 102u8) return (c as i32) - 87;
  return -1;
}

function writeBufSlice(out: ByteBuffer, src: ByteBuffer, offset: isize, count: isize): void {
  if (count <= 0) return;
  let ptr: u8* = 0 as u8*;
  unsafe {
    ptr = ((src.data as usize) + (offset as usize)) as u8*;
  }
  out.writeBytes(ptr, count);
}

function writeUtf8Cp(buf: ByteBuffer, cp: i32): void {
  let tmp: u8* = 0 as u8*;
  buf.ensure(4);
  unsafe {
    tmp = ((buf.data as usize) + (buf.len as usize)) as u8*;
  }
  let n = utf8EncodeChar(cp, tmp);
  if (n > 0) {
    buf.len += n;
  }
}

function writeHexLowerByte(buf: ByteBuffer, b: i32): void {
  let digits = "0123456789abcdef" as u8*;
  unsafe {
    buf.writeByte(digits[(b >> 4) & 15] as i32);
    buf.writeByte(digits[b & 15] as i32);
  }
}

// Writes a decoded UTF-8 string using RFC 8785 §3.2.2.2 minimal JSON escaping.
function writeCanonicalString(buf: ByteBuffer, s: String): void {
  buf.writeByte(34); // '"'
  for (let i: isize = 0; i < s.len; i += 1) {
    let c = byteAt(s.data, i) as i32;
    if (c == 34) buf.writeString("\\\"" as u8*);
    else if (c == 92) buf.writeString("\\\\" as u8*);
    else if (c == 8) buf.writeString("\\b" as u8*);
    else if (c == 12) buf.writeString("\\f" as u8*);
    else if (c == 10) buf.writeString("\\n" as u8*);
    else if (c == 13) buf.writeString("\\r" as u8*);
    else if (c == 9) buf.writeString("\\t" as u8*);
    else if (c < 32) {
      buf.writeString("\\u00" as u8*);
      writeHexLowerByte(buf, c);
    } else {
      buf.writeByte(c);
    }
  }
  buf.writeByte(34); // '"'
}

// Compares two valid UTF-8 strings by UTF-16 code unit order (RFC 8785 §3.2.3).
// ASCII and BMP characters compare directly by code point; supplementary code points
// (>= 0x10000) decompose into UTF-16 surrogate pairs (0xD800..0xDBFF, 0xDC00..0xDFFF).
function compareUtf16(a: String, b: String): i32 {
  let pa: isize = 0;
  let pb: isize = 0;
  let pendA: i32 = -1;
  let pendB: i32 = -1;

  while (true) {
    let ua: i32 = -1;
    if (pendA >= 0) {
      ua = pendA;
      pendA = -1;
    } else if (pa < a.len) {
      let cpA = utf8DecodeAt(a.data, a.len, pa);
      let stepA = utf8SeqLen(a.data, a.len, pa);
      if (cpA < 0) {
        ua = byteAt(a.data, pa) as i32;
        pa += 1;
      } else {
        pa += stepA;
        if (cpA >= 0x10000) {
          let u = cpA - 0x10000;
          ua = 0xD800 | (u >> 10);
          pendA = 0xDC00 | (u & 0x3FF);
        } else {
          ua = cpA;
        }
      }
    }

    let ub: i32 = -1;
    if (pendB >= 0) {
      ub = pendB;
      pendB = -1;
    } else if (pb < b.len) {
      let cpB = utf8DecodeAt(b.data, b.len, pb);
      let stepB = utf8SeqLen(b.data, b.len, pb);
      if (cpB < 0) {
        ub = byteAt(b.data, pb) as i32;
        pb += 1;
      } else {
        pb += stepB;
        if (cpB >= 0x10000) {
          let u = cpB - 0x10000;
          ub = 0xD800 | (u >> 10);
          pendB = 0xDC00 | (u & 0x3FF);
        } else {
          ub = cpB;
        }
      }
    }

    if (ua < 0 && ub < 0) return 0;
    if (ua < 0) return -1;
    if (ub < 0) return 1;
    if (ua < ub) return -1;
    if (ua > ub) return 1;
  }
}

struct JcsMember {
  key: String;
  valueJson: String;
}

class JcsParser {
  data: u8*;
  len: isize;
  pos: isize;
  depth: i32;

  constructor(input: String) {
    this.data = input.data;
    this.len = input.len;
    this.pos = 0;
    this.depth = 0;
  }

  private peek(): i32 {
    if (this.pos >= this.len) return -1;
    return byteAt(this.data, this.pos) as i32;
  }

  skipWs(): void {
    while (this.pos < this.len && isWs(byteAt(this.data, this.pos))) {
      this.pos += 1;
    }
  }

  private matchLit(lit: u8*, litLen: isize): bool {
    if (this.pos + litLen > this.len) return false;
    for (let i: isize = 0; i < litLen; i += 1) {
      if (byteAt(this.data, this.pos + i) != byteAt(lit, i)) return false;
    }
    this.pos += litLen;
    return true;
  }

  private parseHex4(): i32 throws Error {
    if (this.pos + 4 > this.len) {
      throw jcsErr(this.pos, "jcs: incomplete unicode escape" as u8*);
    }
    let acc = 0;
    for (let i: isize = 0; i < 4; i += 1) {
      let d = hexVal(byteAt(this.data, this.pos + i));
      if (d < 0) throw jcsErr(this.pos + i, "jcs: invalid hex digit in unicode escape" as u8*);
      acc = (acc << 4) | d;
    }
    this.pos += 4;
    return acc;
  }

  private parseStringDecoded(): String throws Error {
    if (this.peek() != 34) throw jcsErr(this.pos, "jcs: expected string" as u8*);
    this.pos += 1;
    let buf = new ByteBuffer(32);
    while (this.pos < this.len) {
      let c = byteAt(this.data, this.pos);
      if (c == 34u8) {
        this.pos += 1;
        return buf.toView();
      }
      if (c < 32u8) {
        throw jcsErr(this.pos, "jcs: unescaped control character in string" as u8*);
      }
      if (c == 92u8) {
        this.pos += 1;
        if (this.pos >= this.len) {
          throw jcsErr(this.pos, "jcs: unterminated escape sequence" as u8*);
        }
        let esc = byteAt(this.data, this.pos);
        this.pos += 1;
        if (esc == 34u8) buf.writeByte(34);
        else if (esc == 92u8) buf.writeByte(92);
        else if (esc == 47u8) buf.writeByte(47);
        else if (esc == 98u8) buf.writeByte(8);
        else if (esc == 102u8) buf.writeByte(12);
        else if (esc == 110u8) buf.writeByte(10);
        else if (esc == 114u8) buf.writeByte(13);
        else if (esc == 116u8) buf.writeByte(9);
        else if (esc == 117u8) {
          let cp = this.parseHex4();
          if (cp >= 0xD800 && cp <= 0xDBFF) {
            if (this.pos + 2 > this.len || byteAt(this.data, this.pos) != 92u8 || byteAt(this.data, this.pos + 1) != 117u8) {
              throw jcsErr(this.pos, "jcs: lone high surrogate" as u8*);
            }
            this.pos += 2;
            let low = this.parseHex4();
            if (low < 0xDC00 || low > 0xDFFF) {
              throw jcsErr(this.pos, "jcs: invalid low surrogate" as u8*);
            }
            let combined = 0x10000 + (((cp - 0xD800) << 10) | (low - 0xDC00));
            writeUtf8Cp(buf, combined);
          } else if (cp >= 0xDC00 && cp <= 0xDFFF) {
            throw jcsErr(this.pos, "jcs: lone low surrogate" as u8*);
          } else {
            writeUtf8Cp(buf, cp);
          }
        } else {
          throw jcsErr(this.pos - 1, "jcs: invalid escape character" as u8*);
        }
      } else {
        buf.writeByte(c as i32);
        this.pos += 1;
      }
    }
    throw jcsErr(this.pos, "jcs: unterminated string" as u8*);
  }

  private parseNumberCanonical(out: ByteBuffer): void throws Error {
    let negative = false;
    if (this.peek() == 45) {
      negative = true;
      this.pos += 1;
    }

    let rawDigits = new ByteBuffer(24);
    let first = this.peek();
    if (first < 0) throw jcsErr(this.pos, "jcs: expected digit in number" as u8*);

    let fracLen: i64 = 0 as i64;
    if (first == 48) {
      rawDigits.writeByte(48);
      this.pos += 1;
      let afterZero = this.peek();
      if (afterZero >= 48 && afterZero <= 57) {
        throw jcsErr(this.pos, "jcs: leading zero in number" as u8*);
      }
    } else if (first >= 49 && first <= 57) {
      while (this.pos < this.len && isDigit(byteAt(this.data, this.pos))) {
        rawDigits.writeByte(byteAt(this.data, this.pos) as i32);
        this.pos += 1;
      }
    } else {
      throw jcsErr(this.pos, "jcs: invalid number" as u8*);
    }

    if (this.peek() == 46) {
      this.pos += 1;
      let fracStart = this.pos;
      while (this.pos < this.len && isDigit(byteAt(this.data, this.pos))) {
        rawDigits.writeByte(byteAt(this.data, this.pos) as i32);
        this.pos += 1;
        fracLen += (1 as i64);
      }
      if (this.pos == fracStart) {
        throw jcsErr(this.pos, "jcs: missing fractional digits" as u8*);
      }
    }

    let expVal: i64 = 0 as i64;
    let eChar = this.peek();
    if (eChar == 101 || eChar == 69) {
      this.pos += 1;
      let expNeg = false;
      let signChar = this.peek();
      if (signChar == 43) {
        this.pos += 1;
      } else if (signChar == 45) {
        expNeg = true;
        this.pos += 1;
      }
      let expStart = this.pos;
      while (this.pos < this.len && isDigit(byteAt(this.data, this.pos))) {
        let d = (byteAt(this.data, this.pos) - 48u8) as i64;
        if (expVal < (1000000 as i64)) {
          expVal = expVal * (10 as i64) + d;
        }
        this.pos += 1;
      }
      if (this.pos == expStart) {
        throw jcsErr(this.pos, "jcs: missing exponent digits" as u8*);
      }
      if (expNeg) expVal = -expVal;
    }

    // Trim leading and trailing zeros from significant digits.
    let lo: isize = 0;
    while (lo < rawDigits.len && byteAt(rawDigits.data, lo) == 48u8) {
      lo += 1;
    }
    if (lo == rawDigits.len) {
      // Zero (normalizes -0, -0.0, 0e5 -> "0").
      out.writeByte(48);
      return;
    }
    let hi: isize = rawDigits.len;
    while (hi > lo && byteAt(rawDigits.data, hi - 1) == 48u8) {
      hi -= 1;
    }

    let trimmedTrailing: i64 = (rawDigits.len - hi) as i64;
    let k: isize = hi - lo;
    // Value = sig * 10^(expVal - fracLen + trimmedTrailing)
    // n = position of decimal point from left of `sig` (ECMA-262 Number::toString).
    let n: i64 = (k as i64) + expVal - fracLen + trimmedTrailing;

    if (negative) out.writeByte(45); // '-'

    if ((k as i64) <= n && n <= (21 as i64)) {
      writeBufSlice(out, rawDigits, lo, k);
      let zeros = n - (k as i64);
      for (let z: i64 = 0 as i64; z < zeros; z += (1 as i64)) {
        out.writeByte(48);
      }
    } else if (n > (0 as i64) && n <= (21 as i64)) {
      let split = n as isize;
      writeBufSlice(out, rawDigits, lo, split);
      out.writeByte(46); // '.'
      writeBufSlice(out, rawDigits, lo + split, k - split);
    } else if (n > (-6 as i64) && n <= (0 as i64)) {
      out.writeString("0." as u8*);
      let zeros = -n;
      for (let z: i64 = 0 as i64; z < zeros; z += (1 as i64)) {
        out.writeByte(48);
      }
      writeBufSlice(out, rawDigits, lo, k);
    } else {
      out.writeByte(byteAt(rawDigits.data, lo) as i32);
      if (k > 1) {
        out.writeByte(46); // '.'
        writeBufSlice(out, rawDigits, lo + 1, k - 1);
      }
      out.writeByte(101); // 'e'
      let sciExp = n - (1 as i64);
      if (sciExp >= (0 as i64)) {
        out.writeByte(43); // '+'
        out.writeDecimalI64(sciExp);
      } else {
        out.writeDecimalI64(sciExp);
      }
    }
  }

  private parseArrayCanonical(out: ByteBuffer): void throws Error {
    this.pos += 1; // '['
    this.depth += 1;
    if (this.depth > MAX_JCS_DEPTH) throw jcsErr(this.pos, "jcs: maximum nesting depth exceeded" as u8*);
    out.writeByte(91); // '['
    this.skipWs();
    if (this.peek() == 93) {
      this.pos += 1;
      this.depth -= 1;
      out.writeByte(93); // ']'
      return;
    }
    let first = true;
    while (true) {
      if (!first) out.writeByte(44); // ','
      first = false;
      this.skipWs();
      this.parseValueCanonical(out);
      this.skipWs();
      let c = this.peek();
      if (c == 44) {
        this.pos += 1;
        this.skipWs();
        if (this.peek() == 93) throw jcsErr(this.pos, "jcs: trailing comma in array" as u8*);
      } else if (c == 93) {
        this.pos += 1;
        this.depth -= 1;
        out.writeByte(93); // ']'
        return;
      } else {
        throw jcsErr(this.pos, "jcs: expected ',' or ']' in array" as u8*);
      }
    }
  }

  private parseObjectCanonical(out: ByteBuffer): void throws Error {
    this.pos += 1; // '{'
    this.depth += 1;
    if (this.depth > MAX_JCS_DEPTH) throw jcsErr(this.pos, "jcs: maximum nesting depth exceeded" as u8*);
    let members = new Vector<JcsMember>(8);
    this.skipWs();
    if (this.peek() == 125) {
      this.pos += 1;
      this.depth -= 1;
      out.writeString("{}" as u8*);
      return;
    }
    while (true) {
      this.skipWs();
      if (this.peek() != 34) throw jcsErr(this.pos, "jcs: expected object key string" as u8*);
      let key = this.parseStringDecoded();
      this.skipWs();
      if (this.peek() != 58) throw jcsErr(this.pos, "jcs: expected ':' after object key" as u8*);
      this.pos += 1;
      this.skipWs();
      let valBuf = new ByteBuffer(32);
      this.parseValueCanonical(valBuf);
      members.push(JcsMember { key: key, valueJson: valBuf.toView() });
      this.skipWs();
      let c = this.peek();
      if (c == 44) {
        this.pos += 1;
        this.skipWs();
        if (this.peek() == 125) throw jcsErr(this.pos, "jcs: trailing comma in object" as u8*);
      } else if (c == 125) {
        this.pos += 1;
        this.depth -= 1;
        break;
      } else {
        throw jcsErr(this.pos, "jcs: expected ',' or '}' in object" as u8*);
      }
    }

    // Insertion sort members by UTF-16 code unit order (RFC 8785 §3.2.3).
    for (let i: isize = 1; i < members.len; i += 1) {
      let cur = members.get(i);
      let j = i - 1;
      while (j >= 0 && compareUtf16(members.get(j).key, cur.key) > 0) {
        members.set(j + 1, members.get(j));
        j -= 1;
      }
      members.set(j + 1, cur);
    }

    out.writeByte(123); // '{'
    for (let i: isize = 0; i < members.len; i += 1) {
      if (i > 0) out.writeByte(44); // ','
      let m = members.get(i);
      writeCanonicalString(out, m.key);
      out.writeByte(58); // ':'
      out.writeView(m.valueJson);
    }
    out.writeByte(125); // '}'
  }

  parseValueCanonical(out: ByteBuffer): void throws Error {
    this.skipWs();
    let c = this.peek();
    if (c < 0) throw jcsErr(this.pos, "jcs: unexpected end of JSON input" as u8*);
    if (c == 123) {
      this.parseObjectCanonical(out);
    } else if (c == 91) {
      this.parseArrayCanonical(out);
    } else if (c == 34) {
      let s = this.parseStringDecoded();
      writeCanonicalString(out, s);
    } else if (c == 116) {
      if (!this.matchLit("true" as u8*, 4)) throw jcsErr(this.pos, "jcs: invalid literal" as u8*);
      out.writeString("true" as u8*);
    } else if (c == 102) {
      if (!this.matchLit("false" as u8*, 5)) throw jcsErr(this.pos, "jcs: invalid literal" as u8*);
      out.writeString("false" as u8*);
    } else if (c == 110) {
      if (!this.matchLit("null" as u8*, 4)) throw jcsErr(this.pos, "jcs: invalid literal" as u8*);
      out.writeString("null" as u8*);
    } else if (c == 45 || (c >= 48 && c <= 57)) {
      this.parseNumberCanonical(out);
    } else {
      throw jcsErr(this.pos, "jcs: unexpected character" as u8*);
    }
  }
}

// Canonicalizes a JSON document according to RFC 8785 (JCS):
// - strips insignificant whitespace
// - sorts object keys by UTF-16 code unit order
// - emits minimal canonical string escapes
// - normalizes numeric tokens (-0 -> 0, canonical decimals/exponents)
export function canonicalizeJson(input: String): String throws Error {
  let parser = new JcsParser(input);
  let out = new ByteBuffer(input.len + 16);
  parser.parseValueCanonical(out);
  parser.skipWs();
  if (parser.pos != parser.len) {
    throw jcsErr(parser.pos, "jcs: unexpected trailing tokens" as u8*);
  }
  return out.toView();
}
