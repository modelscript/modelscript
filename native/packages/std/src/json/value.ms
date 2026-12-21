// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-GC RFC 8259 JSON parser and serializer (`@modelscript/std/json/value`).
// Uses arena-backed `Vector`, `HashMap`, and `StringBuffer` with zero manual scratch management.
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { Vector } from "@modelscript/std/coll/vector";
import { HashMap } from "@modelscript/std/coll/hash-map";
import { String } from "@modelscript/std/text/string";
import { StringBuffer } from "@modelscript/std/text/string-buffer";
import { parseF64 } from "@modelscript/std/text/parse";

function byteAt(data: u8*, idx: isize): u8 {
  unsafe {
    return data[idx];
  }
}

const MAX_JSON_DEPTH: i32 = 128;

export enum JsonValue {
  Null,
  Bool(bool),
  Number(f64),
  Str(String),
  Array(Vector<JsonValue>),
  Object(HashMap<String, JsonValue>),
}

function jsonErr(pos: isize, msg: u8*): Error {
  return Error.withMessage(ErrorKind.InvalidInput, pos as i32, String.fromCString(msg as usize));
}

function isJsonWs(c: u8): bool {
  return c == 32u8 || c == 9u8 || c == 10u8 || c == 13u8;
}

function isJsonDigit(c: u8): bool {
  return c >= 48u8 && c <= 57u8;
}

function hexDigitVal(c: u8): i32 {
  if (c >= 48u8 && c <= 57u8) return (c as i32) - 48;
  if (c >= 65u8 && c <= 70u8) return (c as i32) - 55;
  if (c >= 97u8 && c <= 102u8) return (c as i32) - 87;
  return -1;
}

function appendUtf8CodePoint(buf: StringBuffer, cp: i32): void {
  if (cp <= 0x7F) {
    buf.appendByte(cp);
  } else if (cp <= 0x7FF) {
    buf.appendByte(0xC0 | (cp >> 6));
    buf.appendByte(0x80 | (cp & 0x3F));
  } else if (cp <= 0xFFFF) {
    buf.appendByte(0xE0 | (cp >> 12));
    buf.appendByte(0x80 | ((cp >> 6) & 0x3F));
    buf.appendByte(0x80 | (cp & 0x3F));
  } else {
    buf.appendByte(0xF0 | (cp >> 18));
    buf.appendByte(0x80 | ((cp >> 12) & 0x3F));
    buf.appendByte(0x80 | ((cp >> 6) & 0x3F));
    buf.appendByte(0x80 | (cp & 0x3F));
  }
}

class JsonParser {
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
    while (this.pos < this.len && isJsonWs(byteAt(this.data, this.pos))) {
      this.pos += 1;
    }
  }

  private matchLiteral(lit: u8*, litLen: isize): bool {
    if (this.pos + litLen > this.len) return false;
    for (let i: isize = 0; i < litLen; i += 1) {
      if (byteAt(this.data, this.pos + i) != byteAt(lit, i)) return false;
    }
    this.pos += litLen;
    return true;
  }

  private parseHex4(): i32 throws Error {
    if (this.pos + 4 > this.len) throw jsonErr(this.pos, "json: incomplete unicode escape" as u8*);
    let acc = 0;
    for (let i: isize = 0; i < 4; i += 1) {
      let d = hexDigitVal(byteAt(this.data, this.pos + i));
      if (d < 0) throw jsonErr(this.pos + i, "json: invalid hex digit in unicode escape" as u8*);
      acc = (acc << 4) | d;
    }
    this.pos += 4;
    return acc;
  }

  private parseStringRaw(): String throws Error {
    if (this.peek() != 34) throw jsonErr(this.pos, "json: expected string" as u8*);
    this.pos += 1;
    let start = this.pos;
    let hasEscape = false;
    while (this.pos < this.len) {
      let c = byteAt(this.data, this.pos);
      if (c == 34u8) {
        if (!hasEscape) {
          let s = String.new((this.data as usize) + (start as usize), this.pos - start);
          this.pos += 1;
          return s;
        }
        break;
      }
      if (c == 92u8) {
        hasEscape = true;
        break;
      }
      if (c < 32u8) throw jsonErr(this.pos, "json: unescaped control character in string" as u8*);
      this.pos += 1;
    }
    if (!hasEscape) throw jsonErr(this.pos, "json: unterminated string" as u8*);

    let buf = new StringBuffer((this.pos - start) + 16);
    if (this.pos > start) {
      buf.append(String.new((this.data as usize) + (start as usize), this.pos - start));
    }
    while (this.pos < this.len) {
      let c = byteAt(this.data, this.pos);
      if (c == 34u8) {
        this.pos += 1;
        return buf.toString();
      }
      if (c < 32u8) throw jsonErr(this.pos, "json: unescaped control character in string" as u8*);
      if (c == 92u8) {
        this.pos += 1;
        if (this.pos >= this.len) throw jsonErr(this.pos, "json: unterminated escape sequence" as u8*);
        let esc = byteAt(this.data, this.pos);
        this.pos += 1;
        if (esc == 34u8) buf.appendByte(34);
        else if (esc == 92u8) buf.appendByte(92);
        else if (esc == 47u8) buf.appendByte(47);
        else if (esc == 98u8) buf.appendByte(8);
        else if (esc == 102u8) buf.appendByte(12);
        else if (esc == 110u8) buf.appendByte(10);
        else if (esc == 114u8) buf.appendByte(13);
        else if (esc == 116u8) buf.appendByte(9);
        else if (esc == 117u8) {
          let hi = this.parseHex4();
          if (hi >= 0xD800 && hi <= 0xDBFF) {
            if (this.pos + 2 > this.len || byteAt(this.data, this.pos) != 92u8 || byteAt(this.data, this.pos + 1) != 117u8) {
              throw jsonErr(this.pos, "json: unpaired high surrogate" as u8*);
            }
            this.pos += 2;
            let lo = this.parseHex4();
            if (lo < 0xDC00 || lo > 0xDFFF) {
              throw jsonErr(this.pos, "json: invalid low surrogate" as u8*);
            }
            let cp = 0x10000 + ((hi - 0xD800) << 10) + (lo - 0xDC00);
            appendUtf8CodePoint(buf, cp);
          } else if (hi >= 0xDC00 && hi <= 0xDFFF) {
            throw jsonErr(this.pos, "json: unexpected low surrogate" as u8*);
          } else {
            appendUtf8CodePoint(buf, hi);
          }
        } else {
          throw jsonErr(this.pos - 1, "json: invalid escape sequence" as u8*);
        }
      } else {
        buf.appendByte(c as i32);
        this.pos += 1;
      }
    }
    throw jsonErr(this.pos, "json: unterminated string" as u8*);
  }

  private parseNumber(): JsonValue throws Error {
    let start = this.pos;
    if (this.pos < this.len && byteAt(this.data, this.pos) == 45u8) this.pos += 1;
    if (this.pos >= this.len || !isJsonDigit(byteAt(this.data, this.pos))) {
      throw jsonErr(this.pos, "json: invalid number" as u8*);
    }
    if (byteAt(this.data, this.pos) == 48u8) {
      this.pos += 1;
      if (this.pos < this.len && isJsonDigit(byteAt(this.data, this.pos))) {
        throw jsonErr(this.pos, "json: leading zero in number" as u8*);
      }
    } else {
      while (this.pos < this.len && isJsonDigit(byteAt(this.data, this.pos))) this.pos += 1;
    }
    if (this.pos < this.len && byteAt(this.data, this.pos) == 46u8) {
      this.pos += 1;
      if (this.pos >= this.len || !isJsonDigit(byteAt(this.data, this.pos))) {
        throw jsonErr(this.pos, "json: expected digit after decimal point" as u8*);
      }
      while (this.pos < this.len && isJsonDigit(byteAt(this.data, this.pos))) this.pos += 1;
    }
    if (this.pos < this.len && (byteAt(this.data, this.pos) == 101u8 || byteAt(this.data, this.pos) == 69u8)) {
      this.pos += 1;
      if (this.pos < this.len && (byteAt(this.data, this.pos) == 43u8 || byteAt(this.data, this.pos) == 45u8)) this.pos += 1;
      if (this.pos >= this.len || !isJsonDigit(byteAt(this.data, this.pos))) {
        throw jsonErr(this.pos, "json: expected digit in exponent" as u8*);
      }
      while (this.pos < this.len && isJsonDigit(byteAt(this.data, this.pos))) this.pos += 1;
    }
    let slice = String.new((this.data as usize) + (start as usize), this.pos - start);
    let num = parseF64(slice);
    return JsonValue.Number(num);
  }

  private parseArray(): JsonValue throws Error {
    this.depth += 1;
    if (this.depth > MAX_JSON_DEPTH) throw jsonErr(this.pos, "json: nesting depth exceeded" as u8*);
    this.pos += 1; // '['
    let arr = new Vector<JsonValue>(8);
    this.skipWs();
    if (this.peek() == 93) {
      this.pos += 1;
      this.depth -= 1;
      return JsonValue.Array(arr);
    }
    while (true) {
      this.skipWs();
      let item = this.parseValue();
      arr.push(item);
      this.skipWs();
      let c = this.peek();
      if (c == 44) {
        this.pos += 1;
        continue;
      }
      if (c == 93) {
        this.pos += 1;
        this.depth -= 1;
        return JsonValue.Array(arr);
      }
      throw jsonErr(this.pos, "json: expected ',' or ']' in array" as u8*);
    }
  }

  private parseObject(): JsonValue throws Error {
    this.depth += 1;
    if (this.depth > MAX_JSON_DEPTH) throw jsonErr(this.pos, "json: nesting depth exceeded" as u8*);
    this.pos += 1; // '{'
    let map = new HashMap<String, JsonValue>(8);
    this.skipWs();
    if (this.peek() == 125) {
      this.pos += 1;
      this.depth -= 1;
      return JsonValue.Object(map);
    }
    while (true) {
      this.skipWs();
      let key = this.parseStringRaw();
      this.skipWs();
      if (this.peek() != 58) throw jsonErr(this.pos, "json: expected ':' after object key" as u8*);
      this.pos += 1;
      this.skipWs();
      let val = this.parseValue();
      map.put(key, val);
      this.skipWs();
      let c = this.peek();
      if (c == 44) {
        this.pos += 1;
        continue;
      }
      if (c == 125) {
        this.pos += 1;
        this.depth -= 1;
        return JsonValue.Object(map);
      }
      throw jsonErr(this.pos, "json: expected ',' or '}' in object" as u8*);
    }
  }

  parseValue(): JsonValue throws Error {
    this.skipWs();
    let c = this.peek();
    if (c < 0) throw jsonErr(this.pos, "json: unexpected end of input" as u8*);
    if (c == 110) {
      if (this.matchLiteral("null" as u8*, 4)) return JsonValue.Null;
      throw jsonErr(this.pos, "json: invalid literal" as u8*);
    }
    if (c == 116) {
      if (this.matchLiteral("true" as u8*, 4)) return JsonValue.Bool(true);
      throw jsonErr(this.pos, "json: invalid literal" as u8*);
    }
    if (c == 102) {
      if (this.matchLiteral("false" as u8*, 5)) return JsonValue.Bool(false);
      throw jsonErr(this.pos, "json: invalid literal" as u8*);
    }
    if (c == 34) return JsonValue.Str(this.parseStringRaw());
    if (c == 91) return this.parseArray();
    if (c == 123) return this.parseObject();
    if (c == 45 || (c >= 48 && c <= 57)) return this.parseNumber();
    throw jsonErr(this.pos, "json: unexpected token" as u8*);
  }
}

export function parseJson(input: String): JsonValue throws Error {
  let parser = new JsonParser(input);
  let val = parser.parseValue();
  parser.skipWs();
  if (parser.pos != parser.len) {
    throw jsonErr(parser.pos, "json: trailing characters after value" as u8*);
  }
  return val;
}

function writeHexByte(buf: StringBuffer, b: i32): void {
  let digits = "0123456789abcdef" as u8*;
  unsafe {
    buf.appendByte(digits[(b >> 4) & 15] as i32);
    buf.appendByte(digits[b & 15] as i32);
  }
}

function writeJsonString(buf: StringBuffer, s: String): void {
  buf.appendByte(34);
  for (let i: isize = 0; i < s.len; i += 1) {
    let c = byteAt(s.data, i) as i32;
    if (c == 34) buf.appendCString("\\\"" as u8*);
    else if (c == 92) buf.appendCString("\\\\" as u8*);
    else if (c == 8) buf.appendCString("\\b" as u8*);
    else if (c == 12) buf.appendCString("\\f" as u8*);
    else if (c == 10) buf.appendCString("\\n" as u8*);
    else if (c == 13) buf.appendCString("\\r" as u8*);
    else if (c == 9) buf.appendCString("\\t" as u8*);
    else if (c < 32) {
      buf.appendCString("\\u00" as u8*);
      writeHexByte(buf, c);
    } else {
      buf.appendByte(c);
    }
  }
  buf.appendByte(34);
}

function writeJsonNumber(buf: StringBuffer, value: f64): void {
  // NaN or +/-Infinity serialize to `null` per RFC 8259.
  if (value != value) {
    buf.appendCString("null" as u8*);
    return;
  }
  let inf = 1.0 / 0.0;
  if (value == inf || value == -inf) {
    buf.appendCString("null" as u8*);
    return;
  }
  if (value == 0.0) {
    buf.appendByte(48);
    return;
  }
  if (value >= -9007199254740992.0 && value <= 9007199254740992.0) {
    let asInt = value as i64;
    if ((asInt as f64) == value) {
      buf.appendI64(asInt);
      return;
    }
  }
  let x = value;
  if (x < 0.0) {
    buf.appendByte(45); // '-'
    x = -x;
  }
  // Normalize x into [1.0, 10.0) computing base-10 exponent exp10.
  let exp10: i32 = 0;
  while (x >= 1.0e16) { x = x / 1.0e16; exp10 += 16; }
  while (x >= 1.0e8) { x = x / 1.0e8; exp10 += 8; }
  while (x >= 1.0e4) { x = x / 1.0e4; exp10 += 4; }
  while (x >= 1.0e2) { x = x / 1.0e2; exp10 += 2; }
  while (x >= 10.0) { x = x / 10.0; exp10 += 1; }
  while (x < 1.0e-16) { x = x * 1.0e16; exp10 -= 16; }
  while (x < 1.0e-8) { x = x * 1.0e8; exp10 -= 8; }
  while (x < 1.0e-4) { x = x * 1.0e4; exp10 -= 4; }
  while (x < 1.0e-2) { x = x * 1.0e2; exp10 -= 2; }
  while (x < 1.0) { x = x * 10.0; exp10 -= 1; }

  // Extract 15 significant decimal digits with round-to-nearest.
  let scaled = (x * 1.0e14 + 0.5) as u64;
  if (scaled >= (1000000000000000 as u64)) {
    scaled = scaled / (10 as u64);
    exp10 += 1;
  }
  let digits = [
    48u8, 48u8, 48u8, 48u8, 48u8,
    48u8, 48u8, 48u8, 48u8, 48u8,
    48u8, 48u8, 48u8, 48u8, 48u8,
  ];
  let tmp = scaled;
  let di: i32 = 14;
  while (di >= 0) {
    digits[di] = (48 + ((tmp % (10 as u64)) as i32)) as u8;
    tmp = tmp / (10 as u64);
    di -= 1;
  }
  let sigLen: i32 = 15;
  while (sigLen > 1 && digits[sigLen - 1] == 48u8) sigLen -= 1;

  if (exp10 < -4 || exp10 >= 15) {
    buf.appendByte(digits[0] as i32);
    if (sigLen > 1) {
      buf.appendByte(46); // '.'
      for (let k = 1; k < sigLen; k += 1) buf.appendByte(digits[k] as i32);
    }
    buf.appendByte(101); // 'e'
    if (exp10 >= 0) buf.appendByte(43); // '+'
    buf.appendI64(exp10 as i64);
    return;
  }

  let intDigits = exp10 + 1;
  if (intDigits <= 0) {
    buf.appendCString("0." as u8*);
    for (let z = 0; z < -intDigits; z += 1) buf.appendByte(48);
    for (let k = 0; k < sigLen; k += 1) buf.appendByte(digits[k] as i32);
  } else if (intDigits >= sigLen) {
    for (let k = 0; k < sigLen; k += 1) buf.appendByte(digits[k] as i32);
    for (let z = sigLen; z < intDigits; z += 1) buf.appendByte(48);
  } else {
    for (let k = 0; k < intDigits; k += 1) buf.appendByte(digits[k] as i32);
    buf.appendByte(46);
    for (let k = intDigits; k < sigLen; k += 1) buf.appendByte(digits[k] as i32);
  }
}

function writeJsonValue(buf: StringBuffer, v: JsonValue): void {
  switch (v) {
    JsonValue.Null => {
      buf.appendCString("null" as u8*);
    }
    JsonValue.Bool(b) => {
      buf.appendBool(b);
    }
    JsonValue.Number(n) => {
      writeJsonNumber(buf, n);
    }
    JsonValue.Str(s) => {
      writeJsonString(buf, s);
    }
    JsonValue.Array(arr) => {
      buf.appendByte(91);
      for (let i: isize = 0; i < arr.len; i += 1) {
        if (i > 0) buf.appendByte(44);
        writeJsonValue(buf, arr.getUnchecked(i));
      }
      buf.appendByte(93);
    }
    JsonValue.Object(map) => {
      buf.appendByte(123);
      let first = true;
      for (let i: isize = 0; i < map.cap; i += 1) {
        let state: u8 = 0u8;
        unsafe {
          state = map.states[i];
        }
        if (state == 1u8) {
          if (!first) buf.appendByte(44);
          first = false;
          let k = String.new(0, 0);
          unsafe {
            k = map.keys[i];
          }
          writeJsonString(buf, k);
          buf.appendByte(58);
          let v = JsonValue.Null;
          unsafe {
            v = map.values[i];
          }
          writeJsonValue(buf, v);
        }
      }
      buf.appendByte(125);
    }
  }
}

export function stringifyJson(v: JsonValue): String {
  let buf = new StringBuffer(64);
  writeJsonValue(buf, v);
  return buf.toString();
}

export class Json {
  static parse(input: String): JsonValue throws Error {
    return parseJson(input);
  }

  static stringify(value: JsonValue): String {
    return stringifyJson(value);
  }
}
