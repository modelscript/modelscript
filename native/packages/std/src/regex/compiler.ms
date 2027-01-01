// SPDX-License-Identifier: AGPL-3.0-or-later
// Thompson NFA compiler for linear-time regular expressions (`@modelscript/std/regex/compiler`).
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { Vector } from "@modelscript/std/coll/vector";
import { String } from "@modelscript/std/text/string";

function byteAt(data: u8*, idx: isize): u8 {
  unsafe {
    return data[idx];
  }
}

export const OP_LITERAL: i32 = 0;
export const OP_ANY: i32 = 1;
export const OP_CLASS: i32 = 2;
export const OP_BOL: i32 = 3;
export const OP_EOL: i32 = 4;
export const OP_SPLIT: i32 = 5;
export const OP_MATCH: i32 = 6;
export const OP_WB: i32 = 7;
export const OP_NWB: i32 = 8;
export const OP_LITERAL_CI: i32 = 9;
export const OP_ANY_DOTALL: i32 = 10;
export const OP_BOL_ML: i32 = 11;
export const OP_EOL_ML: i32 = 12;
export const OP_SAVE: i32 = 13;
export const OP_UNICODE_CLASS: i32 = 14;
export const OP_UTF8_CLASS: i32 = 15;

export const UCLASS_LETTER: i32 = 0;
export const UCLASS_NUMBER: i32 = 1;
export const UCLASS_SEPARATOR: i32 = 2;
export const UCLASS_NEG: i32 = 16;

export const MAX_CAPTURE_GROUPS: i32 = 16;

const MAX_REGEX_DEPTH: i32 = 64;
const MAX_REGEX_REPEAT: i32 = 1024;

export struct RegexFlags {
  ignoreCase: bool;
  multiline: bool;
  dotAll: bool;

  static none(): RegexFlags {
    return RegexFlags { ignoreCase: false, multiline: false, dotAll: false };
  }

  static of(ignoreCase: bool, multiline: bool, dotAll: bool): RegexFlags {
    return RegexFlags { ignoreCase: ignoreCase, multiline: multiline, dotAll: dotAll };
  }
}

function regexErr(pos: isize, msg: u8*): Error {
  return Error.withMessage(ErrorKind.InvalidInput, pos as i32, String.fromCString(msg as usize));
}

export function isAsciiAlpha(b: i32): bool {
  return (b >= 65 && b <= 90) || (b >= 97 && b <= 122);
}

export function asciiLower(b: i32): i32 {
  if (b >= 65 && b <= 90) return b + 32;
  return b;
}

// 256-bit byte set (4 x u64) for O(1) character class matching.
export struct CharClass {
  w0: u64;
  w1: u64;
  w2: u64;
  w3: u64;

  empty(): CharClass {
    return CharClass { w0: 0 as u64, w1: 0 as u64, w2: 0 as u64, w3: 0 as u64 };
  }
}

function classSet(cc: CharClass, byte: i32): CharClass {
  let b = byte & 255;
  let word = b >> 6;
  let bit = (1 as u64) << ((b & 63) as u64);
  if (word == 0) return CharClass { w0: cc.w0 | bit, w1: cc.w1, w2: cc.w2, w3: cc.w3 };
  if (word == 1) return CharClass { w0: cc.w0, w1: cc.w1 | bit, w2: cc.w2, w3: cc.w3 };
  if (word == 2) return CharClass { w0: cc.w0, w1: cc.w1, w2: cc.w2 | bit, w3: cc.w3 };
  return CharClass { w0: cc.w0, w1: cc.w1, w2: cc.w2, w3: cc.w3 | bit };
}

function classSetRange(cc: CharClass, lo: i32, hi: i32): CharClass {
  let out = cc;
  let c = lo;
  while (c <= hi) {
    out = classSet(out, c);
    c += 1;
  }
  return out;
}

function classInvert(cc: CharClass): CharClass {
  return CharClass {
    w0: ~cc.w0,
    w1: ~cc.w1,
    w2: ~cc.w2,
    w3: ~cc.w3,
  };
}

export function classContains(cc: CharClass, byte: i32): bool {
  let b = byte & 255;
  let word = b >> 6;
  let bit = (1 as u64) << ((b & 63) as u64);
  if (word == 0) return (cc.w0 & bit) != (0 as u64);
  if (word == 1) return (cc.w1 & bit) != (0 as u64);
  if (word == 2) return (cc.w2 & bit) != (0 as u64);
  return (cc.w3 & bit) != (0 as u64);
}

function classFoldAsciiCase(cc: CharClass): CharClass {
  let out = cc;
  let c = 65;
  while (c <= 90) {
    let lc = c + 32;
    let hasUpper = classContains(out, c);
    let hasLower = classContains(out, lc);
    if (hasUpper && !hasLower) out = classSet(out, lc);
    else if (hasLower && !hasUpper) out = classSet(out, c);
    c += 1;
  }
  return out;
}

function addShorthandClass(cc: CharClass, code: i32): CharClass {
  let out = cc;
  if (code == 100 || code == 68) {
    // \d / \D
    let d = classSetRange(CharClass.empty(), 48, 57);
    if (code == 68) d = classInvert(d);
    return CharClass { w0: out.w0 | d.w0, w1: out.w1 | d.w1, w2: out.w2 | d.w2, w3: out.w3 | d.w3 };
  }
  if (code == 119 || code == 87) {
    // \w / \W
    let w = CharClass.empty();
    w = classSetRange(w, 48, 57);
    w = classSetRange(w, 65, 90);
    w = classSetRange(w, 97, 122);
    w = classSet(w, 95);
    if (code == 87) w = classInvert(w);
    return CharClass { w0: out.w0 | w.w0, w1: out.w1 | w.w1, w2: out.w2 | w.w2, w3: out.w3 | w.w3 };
  }
  if (code == 115 || code == 83) {
    // \s / \S
    let s = CharClass.empty();
    s = classSet(s, 32);
    s = classSet(s, 9);
    s = classSet(s, 10);
    s = classSet(s, 13);
    s = classSet(s, 12);
    s = classSet(s, 11);
    if (code == 83) s = classInvert(s);
    return CharClass { w0: out.w0 | s.w0, w1: out.w1 | s.w1, w2: out.w2 | s.w2, w3: out.w3 | s.w3 };
  }
  return out;
}

function isShorthandEscape(code: i32): bool {
  return code == 100 || code == 68 || code == 119 || code == 87 || code == 115 || code == 83;
}

function decodeEscapeByte(code: i32): i32 {
  if (code == 110) return 10; // \n
  if (code == 114) return 13; // \r
  if (code == 116) return 9;  // \t
  if (code == 102) return 12; // \f
  if (code == 118) return 11; // \v
  if (code == 48) return 0;   // \0
  return code;
}

export class NfaState {
  op: i32;
  val: i32;
  out: i32;
  out1: i32;

  constructor(op: i32, val: i32, out: i32, out1: i32) {
    this.op = op;
    this.val = val;
    this.out = out;
    this.out1 = out1;
  }
}

export struct CodepointRange {
  lo: i32;
  hi: i32;
}

export class Utf8CharClass {
  ascii: CharClass;
  ranges: Vector<CodepointRange>;
  negated: bool;

  constructor(ascii: CharClass, ranges: Vector<CodepointRange>, negated: bool) {
    this.ascii = ascii;
    this.ranges = ranges;
    this.negated = negated;
  }
}

export function utf8ClassContains(uc: Utf8CharClass, cp: i32): bool {
  let hit = false;
  if (cp >= 0 && cp < 128) {
    hit = classContains(uc.ascii, cp);
  } else if (cp >= 128) {
    let n = uc.ranges.len;
    for (let i: isize = 0; i < n; i += 1) {
      let r = uc.ranges.getUnchecked(i);
      if (cp >= r.lo && cp <= r.hi) {
        hit = true;
        break;
      }
    }
  }
  return !hit if uc.negated else hit;
}

struct Utf8Dec {
  cp: i32;
  nextPos: isize;
}

function decodeUtf8Codepoint(data: u8*, len: isize, pos: isize): Utf8Dec {
  let b0 = byteAt(data, pos) as i32;
  if ((b0 & 0x80) == 0) {
    return Utf8Dec { cp: b0, nextPos: pos + 1 };
  }
  if ((b0 & 0xE0) == 0xC0 && pos + 1 < len) {
    let b1 = byteAt(data, pos + 1) as i32;
    if ((b1 & 0xC0) == 0x80) {
      let cp = ((b0 & 0x1F) << 6) | (b1 & 0x3F);
      if (cp >= 0x80) return Utf8Dec { cp: cp, nextPos: pos + 2 };
    }
  } else if ((b0 & 0xF0) == 0xE0 && pos + 2 < len) {
    let b1 = byteAt(data, pos + 1) as i32;
    let b2 = byteAt(data, pos + 2) as i32;
    if ((b1 & 0xC0) == 0x80 && (b2 & 0xC0) == 0x80) {
      let cp = ((b0 & 0x0F) << 12) | ((b1 & 0x3F) << 6) | (b2 & 0x3F);
      if (cp >= 0x800 && (cp < 0xD800 || cp > 0xDFFF)) {
        return Utf8Dec { cp: cp, nextPos: pos + 3 };
      }
    }
  } else if ((b0 & 0xF8) == 0xF0 && pos + 3 < len) {
    let b1 = byteAt(data, pos + 1) as i32;
    let b2 = byteAt(data, pos + 2) as i32;
    let b3 = byteAt(data, pos + 3) as i32;
    if ((b1 & 0xC0) == 0x80 && (b2 & 0xC0) == 0x80 && (b3 & 0xC0) == 0x80) {
      let cp = ((b0 & 0x07) << 18) | ((b1 & 0x3F) << 12) | ((b2 & 0x3F) << 6) | (b3 & 0x3F);
      if (cp >= 0x10000 && cp <= 0x10FFFF) {
        return Utf8Dec { cp: cp, nextPos: pos + 4 };
      }
    }
  }
  return Utf8Dec { cp: b0, nextPos: pos + 1 };
}

export struct CompiledNfa {
  states: Vector<NfaState>;
  classes: Vector<CharClass>;
  utf8Classes: Vector<Utf8CharClass>;
  startState: i32;
  groupCount: i32;
}

class Frag {
  start: i32;
  outs: Vector<i32>;

  constructor(start: i32, outs: Vector<i32>) {
    this.start = start;
    this.outs = outs;
  }
}

function singleOut(stateIdx: i32, slot: i32): Vector<i32> {
  let v = new Vector<i32>(4);
  v.push((stateIdx << 1) | slot);
  return v;
}

function appendOuts(dst: Vector<i32>, src: Vector<i32>): Vector<i32> {
  for (let i: isize = 0; i < src.len; i += 1) {
    dst.push(src.getUnchecked(i));
  }
  return dst;
}

class RegexCompiler {
  data: u8*;
  len: isize;
  pos: isize;
  depth: i32;
  ignoreCase: bool;
  multiline: bool;
  dotAll: bool;
  groupCount: i32;
  states: Vector<NfaState>;
  classes: Vector<CharClass>;
  utf8Classes: Vector<Utf8CharClass>;

  constructor(pattern: String, flags: RegexFlags) {
    this.data = pattern.data;
    this.len = pattern.len;
    this.pos = 0;
    this.depth = 0;
    this.ignoreCase = flags.ignoreCase;
    this.multiline = flags.multiline;
    this.dotAll = flags.dotAll;
    this.groupCount = 0;
    this.states = new Vector<NfaState>(32);
    this.classes = new Vector<CharClass>(8);
    this.utf8Classes = new Vector<Utf8CharClass>(4);
  }

  private peek(): i32 {
    if (this.pos >= this.len) return -1;
    return byteAt(this.data, this.pos) as i32;
  }

  private addState(op: i32, val: i32, out: i32, out1: i32): i32 {
    let id = this.states.len as i32;
    this.states.push(new NfaState(op, val, out, out1));
    return id;
  }

  private addClass(cc: CharClass): i32 {
    let id = this.classes.len as i32;
    this.classes.push(cc);
    return id;
  }

  private addUtf8Class(uc: Utf8CharClass): i32 {
    let id = this.utf8Classes.len as i32;
    this.utf8Classes.push(uc);
    return id;
  }

  private addLiteral(ch: i32): Frag {
    if (this.ignoreCase && isAsciiAlpha(ch)) {
      let s = this.addState(OP_LITERAL_CI, asciiLower(ch), -1, -1);
      return new Frag(s, singleOut(s, 0));
    }
    let s = this.addState(OP_LITERAL, ch, -1, -1);
    return new Frag(s, singleOut(s, 0));
  }

  private patch(outs: Vector<i32>, target: i32): void {
    for (let i: isize = 0; i < outs.len; i += 1) {
      let entry = outs.getUnchecked(i);
      let sIdx = entry >> 1;
      let slot = entry & 1;
      let st = this.states.getUnchecked(sIdx as isize);
      if (slot == 0) st.out = target;
      else st.out1 = target;
    }
  }

  private makeEmptyFrag(): Frag {
    let s = this.addState(OP_SPLIT, 0, -1, -1);
    let outs = new Vector<i32>(2);
    outs.push(s << 1);
    return new Frag(s, outs);
  }

  private makeOptional(f: Frag, lazy: bool): Frag {
    if (lazy) {
      let s = this.addState(OP_SPLIT, 0, -1, f.start);
      let outs = singleOut(s, 0);
      appendOuts(outs, f.outs);
      return new Frag(s, outs);
    }
    let s = this.addState(OP_SPLIT, 0, f.start, -1);
    let outs = singleOut(s, 1);
    appendOuts(outs, f.outs);
    return new Frag(s, outs);
  }

  private makeStar(f: Frag, lazy: bool): Frag {
    if (lazy) {
      let s = this.addState(OP_SPLIT, 0, -1, f.start);
      this.patch(f.outs, s);
      return new Frag(s, singleOut(s, 0));
    }
    let s = this.addState(OP_SPLIT, 0, f.start, -1);
    this.patch(f.outs, s);
    return new Frag(s, singleOut(s, 1));
  }

  private makePlus(f: Frag, lazy: bool): Frag {
    if (lazy) {
      let s = this.addState(OP_SPLIT, 0, -1, f.start);
      this.patch(f.outs, s);
      return new Frag(f.start, singleOut(s, 0));
    }
    let s = this.addState(OP_SPLIT, 0, f.start, -1);
    this.patch(f.outs, s);
    return new Frag(f.start, singleOut(s, 1));
  }

  private concatFrags(a: Frag, b: Frag): Frag {
    this.patch(a.outs, b.start);
    return new Frag(a.start, b.outs);
  }

  private reparseAtom(
    atomStart: isize,
    atomIgnore: bool,
    atomMultiline: bool,
    atomDotAll: bool,
    atomGroupCount: i32,
    afterGroupCount: i32
  ): Frag throws Error {
    let savedPos = this.pos;
    let savedIgnore = this.ignoreCase;
    let savedMultiline = this.multiline;
    let savedDotAll = this.dotAll;
    this.pos = atomStart;
    this.ignoreCase = atomIgnore;
    this.multiline = atomMultiline;
    this.dotAll = atomDotAll;
    this.groupCount = atomGroupCount;
    let copy = this.parseAtom();
    this.pos = savedPos;
    this.ignoreCase = savedIgnore;
    this.multiline = savedMultiline;
    this.dotAll = savedDotAll;
    this.groupCount = afterGroupCount;
    return copy;
  }

  private parseUint(): i32 throws Error {
    let start = this.pos;
    let acc: i32 = 0;
    while (this.pos < this.len) {
      let c = byteAt(this.data, this.pos) as i32;
      if (c < 48 || c > 57) break;
      let d = c - 48;
      if (acc > (MAX_REGEX_REPEAT - d) / 10) {
        throw regexErr(this.pos, "regex: repeat count exceeds maximum" as u8*);
      }
      acc = acc * 10 + d;
      this.pos += 1;
    }
    if (this.pos == start) {
      throw regexErr(this.pos, "regex: expected digit in repeat quantifier" as u8*);
    }
    return acc;
  }

  private parseUnicodeProperty(negated: bool): Frag throws Error {
    if (this.peek() != 123) {
      throw regexErr(this.pos, "regex: expected '{' after \\p or \\P" as u8*);
    }
    this.pos += 1; // '{'
    let nameStart = this.pos;
    while (this.pos < this.len && byteAt(this.data, this.pos) != 125u8) {
      this.pos += 1;
    }
    if (this.pos >= this.len) {
      throw regexErr(this.pos, "regex: unterminated unicode property class" as u8*);
    }
    let nameLen = this.pos - nameStart;
    this.pos += 1; // '}'
    if (nameLen != 1) {
      throw regexErr(nameStart, "regex: unsupported unicode property class" as u8*);
    }
    let ch = byteAt(this.data, nameStart) as i32;
    let kind: i32 = -1;
    if (ch == 76) kind = UCLASS_LETTER;         // L
    else if (ch == 78) kind = UCLASS_NUMBER;    // N
    else if (ch == 90) kind = UCLASS_SEPARATOR; // Z
    else throw regexErr(nameStart, "regex: unsupported unicode property class" as u8*);
    if (negated) kind = kind | UCLASS_NEG;
    let s = this.addState(OP_UNICODE_CLASS, kind, -1, -1);
    return new Frag(s, singleOut(s, 0));
  }

  private parseCharClass(): Frag throws Error {
    this.pos += 1; // '['
    let negated = false;
    if (this.peek() == 94) {
      negated = true;
      this.pos += 1;
    }
    let cc = CharClass.empty();
    let ranges = new Vector<CodepointRange>(4);
    let hasUnicode = false;
    let first = true;
    while (this.pos < this.len) {
      let c = this.peek();
      if (c == 93 && !first) {
        this.pos += 1;
        if (this.ignoreCase) cc = classFoldAsciiCase(cc);
        if (hasUnicode) {
          let uId = this.addUtf8Class(new Utf8CharClass(cc, ranges, negated));
          let s = this.addState(OP_UTF8_CLASS, uId, -1, -1);
          return new Frag(s, singleOut(s, 0));
        }
        if (negated) cc = classInvert(cc);
        let clsId = this.addClass(cc);
        let s = this.addState(OP_CLASS, clsId, -1, -1);
        return new Frag(s, singleOut(s, 0));
      }
      first = false;
      let chVal = c;
      let isShort = false;
      if (c == 92) {
        this.pos += 1;
        if (this.pos >= this.len) throw regexErr(this.pos, "regex: trailing backslash in character class" as u8*);
        let esc = byteAt(this.data, this.pos) as i32;
        this.pos += 1;
        if (isShorthandEscape(esc)) {
          cc = addShorthandClass(cc, esc);
          isShort = true;
        } else {
          chVal = decodeEscapeByte(esc);
        }
      } else {
        let dec = decodeUtf8Codepoint(this.data, this.len, this.pos);
        chVal = dec.cp;
        this.pos = dec.nextPos;
      }
      if (!isShort) {
        if (this.pos + 1 < this.len && byteAt(this.data, this.pos) == 45u8 && byteAt(this.data, this.pos + 1) != 93u8) {
          this.pos += 1; // '-'
          let hi = byteAt(this.data, this.pos) as i32;
          if (hi == 92) {
            this.pos += 1;
            if (this.pos >= this.len) throw regexErr(this.pos, "regex: trailing backslash in character range" as u8*);
            hi = decodeEscapeByte(byteAt(this.data, this.pos) as i32);
            this.pos += 1;
          } else {
            let decHi = decodeUtf8Codepoint(this.data, this.len, this.pos);
            hi = decHi.cp;
            this.pos = decHi.nextPos;
          }
          if (hi < chVal) throw regexErr(this.pos, "regex: inverted character range" as u8*);
          if (chVal < 128 && hi < 128) {
            cc = classSetRange(cc, chVal, hi);
          } else if (chVal < 128) {
            cc = classSetRange(cc, chVal, 127);
            ranges.push(CodepointRange { lo: 128, hi: hi });
            hasUnicode = true;
          } else {
            ranges.push(CodepointRange { lo: chVal, hi: hi });
            hasUnicode = true;
          }
        } else {
          if (chVal < 128) {
            cc = classSet(cc, chVal);
          } else {
            ranges.push(CodepointRange { lo: chVal, hi: chVal });
            hasUnicode = true;
          }
        }
      }
    }
    throw regexErr(this.pos, "regex: unterminated character class" as u8*);
  }

  private parseGroup(): Frag throws Error {
    // At '('
    if (this.pos + 2 < this.len && byteAt(this.data, this.pos + 1) == 63u8) {
      let idx = this.pos + 2;
      let neg = false;
      let newIgnore = this.ignoreCase;
      let newMultiline = this.multiline;
      let newDotAll = this.dotAll;
      let sawFlag = false;
      let validFlags = true;
      while (idx < this.len) {
        let ch = byteAt(this.data, idx) as i32;
        if (ch == 41 || ch == 58) break;
        if (ch == 45) {
          neg = true;
          idx += 1;
        } else if (ch == 105) {
          newIgnore = !neg;
          sawFlag = true;
          idx += 1;
        } else if (ch == 109) {
          newMultiline = !neg;
          sawFlag = true;
          idx += 1;
        } else if (ch == 115) {
          newDotAll = !neg;
          sawFlag = true;
          idx += 1;
        } else {
          validFlags = false;
          break;
        }
      }
      if (validFlags && idx < this.len) {
        let term = byteAt(this.data, idx) as i32;
        if (term == 41 && sawFlag) {
          // (?flags) applies to remainder of enclosing group/pattern
          this.pos = idx + 1;
          this.ignoreCase = newIgnore;
          this.multiline = newMultiline;
          this.dotAll = newDotAll;
          return this.makeEmptyFrag();
        }
        if (term == 58) {
          // (?:...) or (?flags:...) non-capturing scoped group
          this.depth += 1;
          if (this.depth > MAX_REGEX_DEPTH) throw regexErr(this.pos, "regex: nesting depth exceeded" as u8*);
          let prevIgnore = this.ignoreCase;
          let prevMultiline = this.multiline;
          let prevDotAll = this.dotAll;
          this.ignoreCase = newIgnore;
          this.multiline = newMultiline;
          this.dotAll = newDotAll;
          this.pos = idx + 1;
          let inner = this.parseAlt();
          if (this.peek() != 41) throw regexErr(this.pos, "regex: missing closing ')'" as u8*);
          this.pos += 1;
          this.ignoreCase = prevIgnore;
          this.multiline = prevMultiline;
          this.dotAll = prevDotAll;
          this.depth -= 1;
          return inner;
        }
      }
      throw regexErr(this.pos, "regex: invalid inline flag or group modifier" as u8*);
    }

    // Regular capturing group (...)
    this.depth += 1;
    if (this.depth > MAX_REGEX_DEPTH) throw regexErr(this.pos, "regex: nesting depth exceeded" as u8*);
    let prevIgnore = this.ignoreCase;
    let prevMultiline = this.multiline;
    let prevDotAll = this.dotAll;
    let groupIdx: i32 = -1;
    if (this.groupCount < MAX_CAPTURE_GROUPS) {
      groupIdx = this.groupCount;
      this.groupCount += 1;
    }
    this.pos += 1;
    let inner = this.parseAlt();
    if (this.peek() != 41) throw regexErr(this.pos, "regex: missing closing ')'" as u8*);
    this.pos += 1;
    this.ignoreCase = prevIgnore;
    this.multiline = prevMultiline;
    this.dotAll = prevDotAll;
    this.depth -= 1;
    if (groupIdx >= 0) {
      let openState = this.addState(OP_SAVE, groupIdx * 2, inner.start, -1);
      let closeState = this.addState(OP_SAVE, groupIdx * 2 + 1, -1, -1);
      this.patch(inner.outs, closeState);
      return new Frag(openState, singleOut(closeState, 0));
    }
    return inner;
  }

  private parseAtom(): Frag throws Error {
    let c = this.peek();
    if (c < 0) throw regexErr(this.pos, "regex: unexpected end of pattern" as u8*);
    if (c == 40) {
      return this.parseGroup();
    }
    if (c == 91) {
      // '['
      return this.parseCharClass();
    }
    if (c == 46) {
      // '.'
      this.pos += 1;
      let op = OP_ANY_DOTALL if this.dotAll else OP_ANY;
      let s = this.addState(op, 0, -1, -1);
      return new Frag(s, singleOut(s, 0));
    }
    if (c == 94) {
      // '^'
      this.pos += 1;
      let op = OP_BOL_ML if this.multiline else OP_BOL;
      let s = this.addState(op, 0, -1, -1);
      return new Frag(s, singleOut(s, 0));
    }
    if (c == 36) {
      // '$'
      this.pos += 1;
      let op = OP_EOL_ML if this.multiline else OP_EOL;
      let s = this.addState(op, 0, -1, -1);
      return new Frag(s, singleOut(s, 0));
    }
    if (c == 92) {
      // '\'
      this.pos += 1;
      if (this.pos >= this.len) throw regexErr(this.pos, "regex: trailing backslash" as u8*);
      let esc = byteAt(this.data, this.pos) as i32;
      this.pos += 1;
      if (esc == 98) {
        // \b word boundary
        let s = this.addState(OP_WB, 0, -1, -1);
        return new Frag(s, singleOut(s, 0));
      }
      if (esc == 66) {
        // \B non-word boundary
        let s = this.addState(OP_NWB, 0, -1, -1);
        return new Frag(s, singleOut(s, 0));
      }
      if (esc == 112) {
        // \p{...}
        return this.parseUnicodeProperty(false);
      }
      if (esc == 80) {
        // \P{...}
        return this.parseUnicodeProperty(true);
      }
      if (isShorthandEscape(esc)) {
        let cc = addShorthandClass(CharClass.empty(), esc);
        let clsId = this.addClass(cc);
        let s = this.addState(OP_CLASS, clsId, -1, -1);
        return new Frag(s, singleOut(s, 0));
      }
      let lit = decodeEscapeByte(esc);
      return this.addLiteral(lit);
    }
    if (c == 42 || c == 43 || c == 63 || c == 123) {
      throw regexErr(this.pos, "regex: quantifier has nothing to repeat" as u8*);
    }
    if (c >= 0x80) {
      let seqLen: isize = 0;
      if (c >= 0xC2 && c <= 0xDF && this.pos + 2 <= this.len) {
        let b1 = byteAt(this.data, this.pos + 1) as i32;
        if ((b1 & 0xC0) == 0x80) seqLen = 2;
      } else if (c >= 0xE0 && c <= 0xEF && this.pos + 3 <= this.len) {
        let b1 = byteAt(this.data, this.pos + 1) as i32;
        let b2 = byteAt(this.data, this.pos + 2) as i32;
        if ((b1 & 0xC0) == 0x80 && (b2 & 0xC0) == 0x80) seqLen = 3;
      } else if (c >= 0xF0 && c <= 0xF4 && this.pos + 4 <= this.len) {
        let b1 = byteAt(this.data, this.pos + 1) as i32;
        let b2 = byteAt(this.data, this.pos + 2) as i32;
        let b3 = byteAt(this.data, this.pos + 3) as i32;
        if ((b1 & 0xC0) == 0x80 && (b2 & 0xC0) == 0x80 && (b3 & 0xC0) == 0x80) seqLen = 4;
      }
      if (seqLen > 1) {
        let acc = this.addLiteral(c);
        for (let k: isize = 1; k < seqLen; k += 1) {
          acc = this.concatFrags(acc, this.addLiteral(byteAt(this.data, this.pos + k) as i32));
        }
        this.pos += seqLen;
        return acc;
      }
    }
    this.pos += 1;
    return this.addLiteral(c);
  }

  private parseBracedQuant(
    firstFrag: Frag,
    atomStart: isize,
    atomIgnore: bool,
    atomMultiline: bool,
    atomDotAll: bool,
    atomGroupCount: i32,
    afterGroupCount: i32
  ): Frag throws Error {
    let openPos = this.pos;
    this.pos += 1; // '{'
    let minCount = this.parseUint();
    let maxCount = minCount;
    let unbounded = false;
    let c = this.peek();
    if (c == 44) {
      // ','
      this.pos += 1;
      if (this.peek() == 125) {
        unbounded = true;
        this.pos += 1;
      } else {
        maxCount = this.parseUint();
        if (this.peek() != 125) {
          throw regexErr(this.pos, "regex: expected '}' in repeat quantifier" as u8*);
        }
        this.pos += 1;
      }
    } else if (c == 125) {
      this.pos += 1;
    } else {
      throw regexErr(this.pos, "regex: expected ',' or '}' in repeat quantifier" as u8*);
    }

    if (!unbounded && maxCount < minCount) {
      throw regexErr(openPos, "regex: invalid repeat bounds {m,n}" as u8*);
    }

    let lazy = false;
    if (this.peek() == 63) {
      this.pos += 1;
      lazy = true;
    }

    if (unbounded) {
      if (minCount == 0) {
        return this.makeStar(firstFrag, lazy);
      }
      if (minCount == 1) {
        return this.makePlus(firstFrag, lazy);
      }
      let acc = firstFrag;
      let k = 1;
      while (k < minCount - 1) {
        let copy = this.reparseAtom(atomStart, atomIgnore, atomMultiline, atomDotAll, atomGroupCount, afterGroupCount);
        acc = this.concatFrags(acc, copy);
        k += 1;
      }
      let tail = this.makePlus(
        this.reparseAtom(atomStart, atomIgnore, atomMultiline, atomDotAll, atomGroupCount, afterGroupCount),
        lazy
      );
      return this.concatFrags(acc, tail);
    }

    if (minCount == 0 && maxCount == 0) {
      return this.makeEmptyFrag();
    }

    let hasAcc = false;
    let acc = firstFrag;
    if (minCount > 0) {
      hasAcc = true;
      let k = 1;
      while (k < minCount) {
        let copy = this.reparseAtom(atomStart, atomIgnore, atomMultiline, atomDotAll, atomGroupCount, afterGroupCount);
        acc = this.concatFrags(acc, copy);
        k += 1;
      }
    }

    let optCount = maxCount - minCount;
    let j = 0;
    while (j < optCount) {
      let optBase = firstFrag if (!hasAcc && j == 0) else this.reparseAtom(
        atomStart,
        atomIgnore,
        atomMultiline,
        atomDotAll,
        atomGroupCount,
        afterGroupCount
      );
      let optFrag = this.makeOptional(optBase, lazy);
      if (!hasAcc) {
        acc = optFrag;
        hasAcc = true;
      } else {
        acc = this.concatFrags(acc, optFrag);
      }
      j += 1;
    }
    return acc;
  }

  private parseQuant(): Frag throws Error {
    let atomStart = this.pos;
    let atomIgnore = this.ignoreCase;
    let atomMultiline = this.multiline;
    let atomDotAll = this.dotAll;
    let atomGroupCount = this.groupCount;
    let f = this.parseAtom();
    let afterGroupCount = this.groupCount;
    let quantApplied = false;
    while (this.pos < this.len) {
      let c = this.peek();
      if (c == 42) {
        // '*' or '*?'
        this.pos += 1;
        let lazy = false;
        if (this.peek() == 63) {
          this.pos += 1;
          lazy = true;
        }
        f = this.makeStar(f, lazy);
        quantApplied = true;
      } else if (c == 43) {
        // '+' or '+?'
        this.pos += 1;
        let lazy = false;
        if (this.peek() == 63) {
          this.pos += 1;
          lazy = true;
        }
        f = this.makePlus(f, lazy);
        quantApplied = true;
      } else if (c == 63) {
        // '?' or '??'
        this.pos += 1;
        let lazy = false;
        if (this.peek() == 63) {
          this.pos += 1;
          lazy = true;
        }
        f = this.makeOptional(f, lazy);
        quantApplied = true;
      } else if (c == 123 && !quantApplied) {
        // '{m}', '{m,}', '{m,n}' (with optional lazy '?')
        f = this.parseBracedQuant(
          f,
          atomStart,
          atomIgnore,
          atomMultiline,
          atomDotAll,
          atomGroupCount,
          afterGroupCount
        );
        quantApplied = true;
      } else if (c == 123) {
        throw regexErr(this.pos, "regex: stacked braced quantifier is not supported" as u8*);
      } else {
        break;
      }
    }
    return f;
  }

  private parseConcat(): Frag throws Error {
    let c = this.peek();
    if (c < 0 || c == 124 || c == 41) {
      return this.makeEmptyFrag();
    }
    let acc = this.parseQuant();
    while (this.pos < this.len) {
      let nxt = this.peek();
      if (nxt < 0 || nxt == 124 || nxt == 41) break;
      let right = this.parseQuant();
      acc = this.concatFrags(acc, right);
    }
    return acc;
  }

  parseAlt(): Frag throws Error {
    let acc = this.parseConcat();
    while (this.peek() == 124) {
      // '|'
      this.pos += 1;
      let right = this.parseConcat();
      let s = this.addState(OP_SPLIT, 0, acc.start, right.start);
      let outs = appendOuts(acc.outs, right.outs);
      acc = new Frag(s, outs);
    }
    return acc;
  }

  compile(): CompiledNfa throws Error {
    let frag = this.parseAlt();
    if (this.pos != this.len) {
      throw regexErr(this.pos, "regex: unexpected trailing ')'" as u8*);
    }
    let matchId = this.addState(OP_MATCH, 0, -1, -1);
    this.patch(frag.outs, matchId);
    return CompiledNfa {
      states: this.states,
      classes: this.classes,
      utf8Classes: this.utf8Classes,
      startState: frag.start,
      groupCount: this.groupCount,
    };
  }
}

export function compileNfaWithFlags(pattern: String, flags: RegexFlags): CompiledNfa throws Error {
  let compiler = new RegexCompiler(pattern, flags);
  return compiler.compile();
}

export function compileNfa(pattern: String, ignoreCase: bool): CompiledNfa throws Error {
  return compileNfaWithFlags(pattern, RegexFlags.of(ignoreCase, false, false));
}
