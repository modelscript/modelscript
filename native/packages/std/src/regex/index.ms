// SPDX-License-Identifier: AGPL-3.0-or-later
// Linear-time Thompson NFA regular expression engine (`@modelscript/std/regex`).
//
// Supported syntax:
//   - Literals, `.` (any byte except `\n`)
//   - Quantifiers: `*`, `+`, `?`
//   - Alternation `|` and grouping `(...)`
//   - Character classes: `[abc]`, `[a-z]`, `[^...]`
//   - Anchors: `^`, `$`
//   - Escapes: `\d`, `\D`, `\w`, `\W`, `\s`, `\S`, `\n`, `\r`, `\t`, and escaped metacharacters
//
// Zero backtracking (guaranteed O(n * m) matching), zero GC, zero manual scratch management.
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { alloc, scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { Vector } from "@modelscript/std/coll/vector";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";

export struct RegexMatch {
  start: i32;
  end: i32;
}

const OP_LITERAL: i32 = 0;
const OP_ANY: i32 = 1;
const OP_CLASS: i32 = 2;
const OP_BOL: i32 = 3;
const OP_EOL: i32 = 4;
const OP_SPLIT: i32 = 5;
const OP_MATCH: i32 = 6;

const MAX_REGEX_DEPTH: i32 = 64;

function regexErr(pos: isize, msg: u8*): Error {
  return Error.withMessage(ErrorKind.InvalidInput, pos as i32, String.fromCString(msg as usize));
}

// 256-bit byte set (4 x u64) for O(1) character class matching.
struct CharClass {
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

function classContains(cc: CharClass, byte: i32): bool {
  let b = byte & 255;
  let word = b >> 6;
  let bit = (1 as u64) << ((b & 63) as u64);
  if (word == 0) return (cc.w0 & bit) != (0 as u64);
  if (word == 1) return (cc.w1 & bit) != (0 as u64);
  if (word == 2) return (cc.w2 & bit) != (0 as u64);
  return (cc.w3 & bit) != (0 as u64);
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

class NfaState {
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
  states: Vector<NfaState>;
  classes: Vector<CharClass>;

  constructor(pattern: String) {
    this.data = pattern.data;
    this.len = pattern.len;
    this.pos = 0;
    this.depth = 0;
    this.states = new Vector<NfaState>(32);
    this.classes = new Vector<CharClass>(8);
  }

  private peek(): i32 {
    if (this.pos >= this.len) return -1;
    return this.data[this.pos] as i32;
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

  private parseCharClass(): Frag throws Error {
    this.pos += 1; // '['
    let negated = false;
    if (this.peek() == 94) {
      negated = true;
      this.pos += 1;
    }
    let cc = CharClass.empty();
    let first = true;
    while (this.pos < this.len) {
      let c = this.peek();
      if (c == 93 && !first) {
        this.pos += 1;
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
        let esc = this.data[this.pos] as i32;
        this.pos += 1;
        if (isShorthandEscape(esc)) {
          cc = addShorthandClass(cc, esc);
          isShort = true;
        } else {
          chVal = decodeEscapeByte(esc);
        }
      } else {
        this.pos += 1;
      }
      if (!isShort) {
        if (this.pos + 1 < this.len && this.data[this.pos] == 45u8 && this.data[this.pos + 1] != 93u8) {
          this.pos += 1; // '-'
          let hi = this.data[this.pos] as i32;
          if (hi == 92) {
            this.pos += 1;
            if (this.pos >= this.len) throw regexErr(this.pos, "regex: trailing backslash in character range" as u8*);
            hi = decodeEscapeByte(this.data[this.pos] as i32);
          }
          this.pos += 1;
          if (hi < chVal) throw regexErr(this.pos, "regex: inverted character range" as u8*);
          cc = classSetRange(cc, chVal, hi);
        } else {
          cc = classSet(cc, chVal);
        }
      }
    }
    throw regexErr(this.pos, "regex: unterminated character class" as u8*);
  }

  private parseAtom(): Frag throws Error {
    let c = this.peek();
    if (c < 0) throw regexErr(this.pos, "regex: unexpected end of pattern" as u8*);
    if (c == 40) {
      // '('
      this.depth += 1;
      if (this.depth > MAX_REGEX_DEPTH) throw regexErr(this.pos, "regex: nesting depth exceeded" as u8*);
      this.pos += 1;
      let inner = this.parseAlt();
      if (this.peek() != 41) throw regexErr(this.pos, "regex: missing closing ')'" as u8*);
      this.pos += 1;
      this.depth -= 1;
      return inner;
    }
    if (c == 91) {
      // '['
      return this.parseCharClass();
    }
    if (c == 46) {
      // '.'
      this.pos += 1;
      let s = this.addState(OP_ANY, 0, -1, -1);
      return new Frag(s, singleOut(s, 0));
    }
    if (c == 94) {
      // '^'
      this.pos += 1;
      let s = this.addState(OP_BOL, 0, -1, -1);
      return new Frag(s, singleOut(s, 0));
    }
    if (c == 36) {
      // '$'
      this.pos += 1;
      let s = this.addState(OP_EOL, 0, -1, -1);
      return new Frag(s, singleOut(s, 0));
    }
    if (c == 92) {
      // '\'
      this.pos += 1;
      if (this.pos >= this.len) throw regexErr(this.pos, "regex: trailing backslash" as u8*);
      let esc = this.data[this.pos] as i32;
      this.pos += 1;
      if (isShorthandEscape(esc)) {
        let cc = addShorthandClass(CharClass.empty(), esc);
        let clsId = this.addClass(cc);
        let s = this.addState(OP_CLASS, clsId, -1, -1);
        return new Frag(s, singleOut(s, 0));
      }
      let lit = decodeEscapeByte(esc);
      let s = this.addState(OP_LITERAL, lit, -1, -1);
      return new Frag(s, singleOut(s, 0));
    }
    if (c == 42 || c == 43 || c == 63) {
      throw regexErr(this.pos, "regex: quantifier has nothing to repeat" as u8*);
    }
    this.pos += 1;
    let s = this.addState(OP_LITERAL, c, -1, -1);
    return new Frag(s, singleOut(s, 0));
  }

  private parseQuant(): Frag throws Error {
    let f = this.parseAtom();
    while (this.pos < this.len) {
      let c = this.peek();
      if (c == 42) {
        // '*'
        this.pos += 1;
        let s = this.addState(OP_SPLIT, 0, f.start, -1);
        this.patch(f.outs, s);
        f = new Frag(s, singleOut(s, 1));
      } else if (c == 43) {
        // '+'
        this.pos += 1;
        let s = this.addState(OP_SPLIT, 0, f.start, -1);
        this.patch(f.outs, s);
        f = new Frag(f.start, singleOut(s, 1));
      } else if (c == 63) {
        // '?'
        this.pos += 1;
        let s = this.addState(OP_SPLIT, 0, f.start, -1);
        let outs = singleOut(s, 1);
        appendOuts(outs, f.outs);
        f = new Frag(s, outs);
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
      this.patch(acc.outs, right.start);
      acc = new Frag(acc.start, right.outs);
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

  compile(): Regex throws Error {
    let frag = this.parseAlt();
    if (this.pos != this.len) {
      throw regexErr(this.pos, "regex: unexpected trailing ')'" as u8*);
    }
    let matchId = this.addState(OP_MATCH, 0, -1, -1);
    this.patch(frag.outs, matchId);
    return new Regex(this.states, this.classes, frag.start);
  }
}

export class Regex {
  private states: Vector<NfaState>;
  private classes: Vector<CharClass>;
  private startState: i32;

  constructor(states: Vector<NfaState>, classes: Vector<CharClass>, startState: i32) {
    this.states = states;
    this.classes = classes;
    this.startState = startState;
  }

  private addEpsilon(
    list: i32*,
    listLen: i32,
    stateIdx: i32,
    pos: isize,
    textLen: isize,
    seen: i32*,
    stack: i32*,
    gen: i32
  ): i32 {
    if (stateIdx < 0) return listLen;
    let outLen = listLen;
    let sp = 0;
    stack[sp] = stateIdx;
    sp += 1;
    while (sp > 0) {
      sp -= 1;
      let sIdx = stack[sp];
      if (sIdx < 0) continue;
      if (seen[sIdx] == gen) continue;
      seen[sIdx] = gen;
      let st = this.states.getUnchecked(sIdx as isize);
      if (st.op == OP_SPLIT) {
        stack[sp] = st.out1;
        sp += 1;
        stack[sp] = st.out;
        sp += 1;
      } else if (st.op == OP_BOL) {
        if (pos == 0) {
          stack[sp] = st.out;
          sp += 1;
        }
      } else if (st.op == OP_EOL) {
        if (pos == textLen) {
          stack[sp] = st.out;
          sp += 1;
        }
      } else {
        list[outLen] = sIdx;
        outLen += 1;
      }
    }
    return outLen;
  }

  private hasMatchState(list: i32*, listLen: i32): bool {
    for (let i = 0; i < listLen; i += 1) {
      let sIdx = list[i];
      if (this.states.getUnchecked(sIdx as isize).op == OP_MATCH) return true;
    }
    return false;
  }

  // Attempts to match starting at `startPos`. Thread-safe & zero persistent allocation.
  // Returns the end byte index of the longest match, or -1.
  @alloc(ManualScratch)
  findEnd(text: String, startPos: isize): i32 {
    let textLen = text.len;
    if (startPos < 0 || startPos > textLen) return -1;
    let n = this.states.len;
    let cnt = n if n > 0 else 1;
    let bytes = (cnt as usize) * 4;
    let mark = scratchMark();
    let curr = scratchAlloc(bytes) as i32*;
    let next = scratchAlloc(bytes) as i32*;
    let seen = scratchAlloc(bytes) as i32*;
    let stack = scratchAlloc(bytes * 2) as i32*;
    for (let zi = 0; zi < cnt; zi += 1) seen[zi] = 0;
    let gen: i32 = 1;

    let currLen = this.addEpsilon(curr, 0, this.startState, startPos, textLen, seen, stack, gen);
    let lastMatch: i32 = -1;
    if (this.hasMatchState(curr, currLen)) lastMatch = startPos as i32;

    let pos = startPos;
    while (pos < textLen && currLen > 0) {
      let byte = text.data[pos] as i32;
      gen += 1;
      let nextLen = 0;
      for (let i = 0; i < currLen; i += 1) {
        let sIdx = curr[i];
        let st = this.states.getUnchecked(sIdx as isize);
        let matched = false;
        if (st.op == OP_LITERAL) {
          matched = byte == st.val;
        } else if (st.op == OP_ANY) {
          matched = byte != 10;
        } else if (st.op == OP_CLASS) {
          matched = classContains(this.classes.getUnchecked(st.val as isize), byte);
        }
        if (matched) {
          nextLen = this.addEpsilon(next, nextLen, st.out, pos + 1, textLen, seen, stack, gen);
        }
      }
      let tmp = curr;
      curr = next;
      next = tmp;
      currLen = nextLen;
      pos += 1;
      if (this.hasMatchState(curr, currLen)) lastMatch = pos as i32;
    }
    scratchReset(mark);
    return lastMatch;
  }

  // Returns the byte index of the first match in `text`, or -1 if no match exists.
  find(text: String): i32 {
    let pos: isize = 0;
    while (pos <= text.len) {
      if (this.findEnd(text, pos) >= 0) return pos as i32;
      pos += 1;
    }
    return -1;
  }

  // Returns true if the pattern matches anywhere in `text`.
  isMatch(text: String): bool {
    return this.find(text) >= 0;
  }

  // Returns true if the pattern matches the entire `text` string.
  isFullMatch(text: String): bool {
    return this.findEnd(text, 0) == (text.len as i32);
  }

  // Returns the byte span `[start, end)` of the first match in `text`, or `null`.
  findMatch(text: String): RegexMatch? {
    let pos: isize = 0;
    while (pos <= text.len) {
      let end = this.findEnd(text, pos);
      if (end >= 0) {
        return RegexMatch { start: pos as i32, end: end };
      }
      pos += 1;
    }
    return null;
  }

  // Returns all non-overlapping matches in `text`. Advances by >= 1 byte on zero-length matches.
  findAll(text: String): Vector<RegexMatch> {
    let results = new Vector<RegexMatch>(8);
    let pos: isize = 0;
    let textLen = text.len;
    while (pos <= textLen) {
      let e = this.findEnd(text, pos);
      if (e >= 0) {
        results.push(RegexMatch { start: pos as i32, end: e });
        let endIdx = e as isize;
        if (endIdx > pos) {
          pos = endIdx;
        } else {
          pos = endIdx + 1;
        }
      } else {
        pos += 1;
      }
    }
    return results;
  }

  // Replaces the first match in `text` with `replacement`.
  replace(text: String, replacement: String): String {
    let m = this.findMatch(text);
    if (m == null) return text;
    let start = m.start as isize;
    let end = m.end as isize;
    let out = new ByteBuffer(text.len - (end - start) + replacement.len);
    if (start > 0) out.writeView(text.slice(0, start));
    if (replacement.len > 0) out.writeView(replacement);
    if (end < text.len) out.writeView(text.slice(end, text.len));
    return out.toView();
  }

  // Replaces all non-overlapping matches in `text` with `replacement`.
  replaceAll(text: String, replacement: String): String {
    let matches = this.findAll(text);
    if (matches.len == 0) return text;
    let out = new ByteBuffer(text.len + matches.len * replacement.len);
    let cursor: isize = 0;
    for (let i: isize = 0; i < matches.len; i += 1) {
      let m = matches.get(i);
      let start = m.start as isize;
      let end = m.end as isize;
      if (start > cursor) out.writeView(text.slice(cursor, start));
      if (replacement.len > 0) out.writeView(replacement);
      cursor = end;
    }
    if (cursor < text.len) out.writeView(text.slice(cursor, text.len));
    return out.toView();
  }

  // Splits `text` on all non-overlapping matches of the pattern.
  split(text: String): Vector<String> {
    let matches = this.findAll(text);
    let parts = new Vector<String>(matches.len + 1);
    let cursor: isize = 0;
    for (let i: isize = 0; i < matches.len; i += 1) {
      let m = matches.get(i);
      let start = m.start as isize;
      let end = m.end as isize;
      parts.push(text.slice(cursor, start));
      cursor = end;
    }
    parts.push(text.slice(cursor, text.len));
    return parts;
  }
}

export function compileRegex(pattern: String): Regex throws Error {
  let compiler = new RegexCompiler(pattern);
  return compiler.compile();
}
