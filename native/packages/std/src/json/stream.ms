// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-copy pull-token RFC 8259 JSON streaming reader (`@modelscript/std/json/stream`).
// Parses directly over a `StringView` with O(1) memory (no heap/DOM allocations).
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { StringView } from "@modelscript/std/text/string-view";
import { parseF64 } from "@modelscript/std/text/parse";

const MAX_JSON_DEPTH: i32 = 128;

// Parser state machine values.
const STATE_EXPECT_VALUE: i32 = 0;
const STATE_EXPECT_VALUE_OR_END: i32 = 1;
const STATE_EXPECT_KEY_OR_END: i32 = 2;
const STATE_EXPECT_KEY: i32 = 3;
const STATE_EXPECT_COLON: i32 = 4;
const STATE_EXPECT_COMMA_OR_END: i32 = 5;
const STATE_DONE: i32 = 6;

export enum JsonTokenKind {
  ObjectStart,
  ObjectEnd,
  ArrayStart,
  ArrayEnd,
  Key,
  String,
  Number,
  Bool,
  Null,
  Eof,
}

export struct JsonToken {
  kind: JsonTokenKind;
  text: StringView;
  boolVal: bool;
  numVal: f64;
}

function makeToken(kind: JsonTokenKind, text: StringView, boolVal: bool, numVal: f64): JsonToken {
  return JsonToken {
    kind: kind,
    text: text,
    boolVal: boolVal,
    numVal: numVal,
  };
}

function emptyView(): StringView {
  return StringView.new(0, 0);
}

function streamErr(pos: isize, msg: u8*): Error {
  return Error.withMessage(ErrorKind.InvalidInput, pos as i32, StringView.fromCString(msg as usize));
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

// Pull-based RFC 8259 JSON tokenizer over a borrowed `StringView`.
// Tracks container nesting in a 128-bit inline bitset (two `u64` words) for O(1) memory.
// For unescaped strings and keys, `token.text` is a zero-copy slice of the input.
// For strings containing escape sequences, all escapes and UTF-16 surrogate pairs are
// strictly validated and `token.text` returns the raw unquoted slice without allocation.
export class JsonReader {
  private data: u8*;
  private len: isize;
  private pos: isize;
  private state: i32;
  private depth: i32;
  // Bit at index d is 1 for Object, 0 for Array.
  private stackLo: u64;
  private stackHi: u64;

  constructor(input: StringView) {
    this.data = input.data;
    this.len = input.len;
    this.pos = 0;
    this.state = STATE_EXPECT_VALUE;
    this.depth = 0;
    this.stackLo = 0 as u64;
    this.stackHi = 0 as u64;
  }

  position(): isize {
    return this.pos;
  }

  private isInObject(): bool {
    let idx = this.depth - 1;
    if (idx < 0) return false;
    if (idx < 64) {
      return ((this.stackLo >> (idx as u64)) & (1 as u64)) != (0 as u64);
    }
    return ((this.stackHi >> ((idx - 64) as u64)) & (1 as u64)) != (0 as u64);
  }

  private pushContainer(isObject: bool): void throws Error {
    if (this.depth >= MAX_JSON_DEPTH) {
      throw streamErr(this.pos, "json: nesting depth exceeded" as u8*);
    }
    let idx = this.depth;
    if (idx < 64) {
      let mask = (1 as u64) << (idx as u64);
      if (isObject) this.stackLo = this.stackLo | mask;
      else this.stackLo = this.stackLo & (~mask);
    } else {
      let mask = (1 as u64) << ((idx - 64) as u64);
      if (isObject) this.stackHi = this.stackHi | mask;
      else this.stackHi = this.stackHi & (~mask);
    }
    this.depth += 1;
  }

  private popContainer(): void {
    this.depth -= 1;
    if (this.depth == 0) this.state = STATE_DONE;
    else this.state = STATE_EXPECT_COMMA_OR_END;
  }

  private peek(): i32 {
    if (this.pos >= this.len) return -1;
    return this.data[this.pos] as i32;
  }

  private skipWs(): void {
    while (this.pos < this.len && isWs(this.data[this.pos])) {
      this.pos += 1;
    }
  }

  private matchLiteral(lit: u8*, litLen: isize): bool {
    if (this.pos + litLen > this.len) return false;
    for (let i: isize = 0; i < litLen; i += 1) {
      if (this.data[this.pos + i] != lit[i]) return false;
    }
    this.pos += litLen;
    return true;
  }

  private validateHex4(): i32 throws Error {
    if (this.pos + 4 > this.len) {
      throw streamErr(this.pos, "json: incomplete unicode escape" as u8*);
    }
    let acc = 0;
    for (let i: isize = 0; i < 4; i += 1) {
      let d = hexVal(this.data[this.pos + i]);
      if (d < 0) {
        throw streamErr(this.pos + i, "json: invalid hex digit in unicode escape" as u8*);
      }
      acc = (acc << 4) | d;
    }
    this.pos += 4;
    return acc;
  }

  private readStringSlice(): StringView throws Error {
    if (this.peek() != 34) {
      throw streamErr(this.pos, "json: expected string" as u8*);
    }
    this.pos += 1;
    let start = this.pos;
    while (this.pos < this.len) {
      let c = this.data[this.pos];
      if (c == 34u8) {
        let s = StringView.new((this.data as usize) + (start as usize), this.pos - start);
        this.pos += 1;
        return s;
      }
      if (c < 32u8) {
        throw streamErr(this.pos, "json: unescaped control character in string" as u8*);
      }
      if (c == 92u8) {
        this.pos += 1;
        if (this.pos >= this.len) {
          throw streamErr(this.pos, "json: unterminated escape sequence" as u8*);
        }
        let esc = this.data[this.pos];
        this.pos += 1;
        if (esc == 34u8 || esc == 92u8 || esc == 47u8 || esc == 98u8 || esc == 102u8 || esc == 110u8 || esc == 114u8 || esc == 116u8) {
          continue;
        }
        if (esc == 117u8) {
          let hi = this.validateHex4();
          if (hi >= 0xD800 && hi <= 0xDBFF) {
            if (this.pos + 2 > this.len || this.data[this.pos] != 92u8 || this.data[this.pos + 1] != 117u8) {
              throw streamErr(this.pos, "json: unpaired high surrogate" as u8*);
            }
            this.pos += 2;
            let lo = this.validateHex4();
            if (lo < 0xDC00 || lo > 0xDFFF) {
              throw streamErr(this.pos, "json: invalid low surrogate" as u8*);
            }
          } else if (hi >= 0xDC00 && hi <= 0xDFFF) {
            throw streamErr(this.pos, "json: unexpected low surrogate" as u8*);
          }
          continue;
        }
        throw streamErr(this.pos - 1, "json: invalid escape sequence" as u8*);
      }
      this.pos += 1;
    }
    throw streamErr(this.pos, "json: unterminated string" as u8*);
  }

  private readNumber(): JsonToken throws Error {
    let start = this.pos;
    if (this.pos < this.len && this.data[this.pos] == 45u8) this.pos += 1;
    if (this.pos >= this.len || !isDigit(this.data[this.pos])) {
      throw streamErr(this.pos, "json: invalid number" as u8*);
    }
    if (this.data[this.pos] == 48u8) {
      this.pos += 1;
      if (this.pos < this.len && isDigit(this.data[this.pos])) {
        throw streamErr(this.pos, "json: leading zero in number" as u8*);
      }
    } else {
      while (this.pos < this.len && isDigit(this.data[this.pos])) this.pos += 1;
    }
    if (this.pos < this.len && this.data[this.pos] == 46u8) {
      this.pos += 1;
      if (this.pos >= this.len || !isDigit(this.data[this.pos])) {
        throw streamErr(this.pos, "json: expected digit after decimal point" as u8*);
      }
      while (this.pos < this.len && isDigit(this.data[this.pos])) this.pos += 1;
    }
    if (this.pos < this.len && (this.data[this.pos] == 101u8 || this.data[this.pos] == 69u8)) {
      this.pos += 1;
      if (this.pos < this.len && (this.data[this.pos] == 43u8 || this.data[this.pos] == 45u8)) {
        this.pos += 1;
      }
      if (this.pos >= this.len || !isDigit(this.data[this.pos])) {
        throw streamErr(this.pos, "json: expected digit in exponent" as u8*);
      }
      while (this.pos < this.len && isDigit(this.data[this.pos])) this.pos += 1;
    }
    let slice = StringView.new((this.data as usize) + (start as usize), this.pos - start);
    let num = parseF64(slice);
    this.state = STATE_DONE if this.depth == 0 else STATE_EXPECT_COMMA_OR_END;
    return makeToken(JsonTokenKind.Number, slice, false, num);
  }

  private readValue(): JsonToken throws Error {
    let c = this.peek();
    if (c < 0) throw streamErr(this.pos, "json: unexpected end of input" as u8*);
    if (c == 123) {
      // '{'
      let start = this.pos;
      this.pushContainer(true);
      this.pos += 1;
      this.state = STATE_EXPECT_KEY_OR_END;
      return makeToken(JsonTokenKind.ObjectStart, StringView.new((this.data as usize) + (start as usize), 1), false, 0.0);
    }
    if (c == 91) {
      // '['
      let start = this.pos;
      this.pushContainer(false);
      this.pos += 1;
      this.state = STATE_EXPECT_VALUE_OR_END;
      return makeToken(JsonTokenKind.ArrayStart, StringView.new((this.data as usize) + (start as usize), 1), false, 0.0);
    }
    if (c == 34) {
      let s = this.readStringSlice();
      this.state = STATE_DONE if this.depth == 0 else STATE_EXPECT_COMMA_OR_END;
      return makeToken(JsonTokenKind.String, s, false, 0.0);
    }
    if (c == 116) {
      let start = this.pos;
      if (this.matchLiteral("true" as u8*, 4)) {
        this.state = STATE_DONE if this.depth == 0 else STATE_EXPECT_COMMA_OR_END;
        return makeToken(JsonTokenKind.Bool, StringView.new((this.data as usize) + (start as usize), 4), true, 0.0);
      }
      throw streamErr(this.pos, "json: invalid literal" as u8*);
    }
    if (c == 102) {
      let start = this.pos;
      if (this.matchLiteral("false" as u8*, 5)) {
        this.state = STATE_DONE if this.depth == 0 else STATE_EXPECT_COMMA_OR_END;
        return makeToken(JsonTokenKind.Bool, StringView.new((this.data as usize) + (start as usize), 5), false, 0.0);
      }
      throw streamErr(this.pos, "json: invalid literal" as u8*);
    }
    if (c == 110) {
      let start = this.pos;
      if (this.matchLiteral("null" as u8*, 4)) {
        this.state = STATE_DONE if this.depth == 0 else STATE_EXPECT_COMMA_OR_END;
        return makeToken(JsonTokenKind.Null, StringView.new((this.data as usize) + (start as usize), 4), false, 0.0);
      }
      throw streamErr(this.pos, "json: invalid literal" as u8*);
    }
    if (c == 45 || (c >= 48 && c <= 57)) {
      return this.readNumber();
    }
    throw streamErr(this.pos, "json: unexpected token" as u8*);
  }

  nextToken(): JsonToken throws Error {
    this.skipWs();

    if (this.state == STATE_DONE) {
      if (this.pos != this.len) {
        throw streamErr(this.pos, "json: trailing characters after value" as u8*);
      }
      return makeToken(JsonTokenKind.Eof, emptyView(), false, 0.0);
    }

    if (this.state == STATE_EXPECT_VALUE) {
      return this.readValue();
    }

    if (this.state == STATE_EXPECT_VALUE_OR_END) {
      if (this.peek() == 93) {
        let start = this.pos;
        this.pos += 1;
        this.popContainer();
        return makeToken(JsonTokenKind.ArrayEnd, StringView.new((this.data as usize) + (start as usize), 1), false, 0.0);
      }
      return this.readValue();
    }

    if (this.state == STATE_EXPECT_KEY_OR_END) {
      if (this.peek() == 125) {
        let start = this.pos;
        this.pos += 1;
        this.popContainer();
        return makeToken(JsonTokenKind.ObjectEnd, StringView.new((this.data as usize) + (start as usize), 1), false, 0.0);
      }
      if (this.peek() != 34) {
        throw streamErr(this.pos, "json: expected object key or '}'" as u8*);
      }
      let key = this.readStringSlice();
      this.state = STATE_EXPECT_COLON;
      return makeToken(JsonTokenKind.Key, key, false, 0.0);
    }

    if (this.state == STATE_EXPECT_KEY) {
      if (this.peek() != 34) {
        throw streamErr(this.pos, "json: expected object key" as u8*);
      }
      let key = this.readStringSlice();
      this.state = STATE_EXPECT_COLON;
      return makeToken(JsonTokenKind.Key, key, false, 0.0);
    }

    if (this.state == STATE_EXPECT_COLON) {
      if (this.peek() != 58) {
        throw streamErr(this.pos, "json: expected ':' after object key" as u8*);
      }
      this.pos += 1;
      this.skipWs();
      return this.readValue();
    }

    // STATE_EXPECT_COMMA_OR_END
    let c = this.peek();
    if (this.isInObject()) {
      if (c == 125) {
        let start = this.pos;
        this.pos += 1;
        this.popContainer();
        return makeToken(JsonTokenKind.ObjectEnd, StringView.new((this.data as usize) + (start as usize), 1), false, 0.0);
      }
      if (c == 44) {
        this.pos += 1;
        this.skipWs();
        if (this.peek() != 34) {
          throw streamErr(this.pos, "json: expected object key after ','" as u8*);
        }
        let key = this.readStringSlice();
        this.state = STATE_EXPECT_COLON;
        return makeToken(JsonTokenKind.Key, key, false, 0.0);
      }
      throw streamErr(this.pos, "json: expected ',' or '}' in object" as u8*);
    }

    if (c == 93) {
      let start = this.pos;
      this.pos += 1;
      this.popContainer();
      return makeToken(JsonTokenKind.ArrayEnd, StringView.new((this.data as usize) + (start as usize), 1), false, 0.0);
    }
    if (c == 44) {
      this.pos += 1;
      this.skipWs();
      return this.readValue();
    }
    throw streamErr(this.pos, "json: expected ',' or ']' in array" as u8*);
  }

  // Skips the next JSON value (scalar or arbitrarily nested object/array).
  skipValue(): void throws Error {
    let tok = this.nextToken();
    if (tok.kind == JsonTokenKind.String || tok.kind == JsonTokenKind.Number || tok.kind == JsonTokenKind.Bool || tok.kind == JsonTokenKind.Null) {
      return;
    }
    if (tok.kind != JsonTokenKind.ObjectStart && tok.kind != JsonTokenKind.ArrayStart) {
      throw streamErr(this.pos, "json: expected value to skip" as u8*);
    }
    let relDepth: i32 = 1;
    while (relDepth > 0) {
      let t = this.nextToken();
      if (t.kind == JsonTokenKind.ObjectStart || t.kind == JsonTokenKind.ArrayStart) {
        relDepth += 1;
      } else if (t.kind == JsonTokenKind.ObjectEnd || t.kind == JsonTokenKind.ArrayEnd) {
        relDepth -= 1;
      } else if (t.kind == JsonTokenKind.Eof) {
        throw streamErr(this.pos, "json: unexpected end of input while skipping value" as u8*);
      }
    }
  }

  // Consumes the next token if it is a `Key` matching `key`; otherwise restores reader state and returns `false`.
  expectKey(key: StringView): bool {
    let savedPos = this.pos;
    let savedState = this.state;
    let savedDepth = this.depth;
    let savedLo = this.stackLo;
    let savedHi = this.stackHi;
    let tok = this.nextToken() catch (e) {
      let _e = e;
      this.pos = savedPos;
      this.state = savedState;
      this.depth = savedDepth;
      this.stackLo = savedLo;
      this.stackHi = savedHi;
      return false;
    };
    if (tok.kind == JsonTokenKind.Key && tok.text.equals(key)) {
      return true;
    }
    this.pos = savedPos;
    this.state = savedState;
    this.depth = savedDepth;
    this.stackLo = savedLo;
    this.stackHi = savedHi;
    return false;
  }
}
