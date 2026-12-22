// SPDX-License-Identifier: AGPL-3.0-or-later
// Regex -> Thompson NFA -> Subset-Construction DFA Table Compiler in ModelScript
// Supports:
//   - Escapes: \n, \t, \r, \d, \D, \w, \W, \s, \S, \., \\, \", \', \xHH, and escaped metachars
//   - Multi-range & negated character classes: [a-zA-Z0-9_], [^a-z0-9_], [\d_]
//   - Dynamic NFA state, class bitset, and DFA state capacity growth
//   - AOT `LDFA` binary codec for TBLB v2 `LEXT` (`encodeLextDfa`, `decodeLextDfa`, `lextDfaMatch`)
import { alloc } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";

const NFA_EPS: i32 = -1;
const NFA_ANY: i32 = -2;
const NFA_RANGE: i32 = -3;
const NFA_CLASS: i32 = -4;

// Serialized `LDFA` (LEXT AOT DFA) format constants.
// Layout (all little-endian, 4-byte aligned):
//   [0..3]   magic = 0x4146444C ("LDFA")
//   [4..7]   version = 1
//   [8..11]  stateCount (i32 >= 1)
//   [12..15] defaultTokKind (i32)
//   [16..19] flags (bit 0: 0 = u16 nextState 4-byte runs, 1 = i32 nextState 8-byte runs)
//   [20..]   stateOffsets: i32[stateCount] (byte offset from start of LDFA blob)
//   per state:
//     accept: i32
//     runCount: u16
//     pad: u16 (0)
//     runs[runCount] sorted by startCh:
//       flags&1 == 0: startCh: u8, endCh: u8, nextState: u16
//       flags&1 != 0: startCh: u8, endCh: u8, pad: u16, nextState: i32
export const LDFA_MAGIC: i32 = 0x4146444C; // "LDFA"
export const LDFA_VERSION: i32 = 1;
export const LDFA_FLAG_WIDE_STATES: i32 = 1;

class NfaState {
  kind: i32; // char code >= 0, or NFA_EPS, NFA_ANY, NFA_RANGE, NFA_CLASS (lo = classId)
  lo: i32;
  hi: i32;
  out1: i32;
  out2: i32;
}

struct NfaFragment {
  start: i32;
  end: i32;

  new(start: i32, end: i32): NfaFragment {
    this.start = start;
    this.end = end;
  }
}

class NfaBuilder {
  statesPtr: usize;
  count: i32;
  cap: i32;
  classBitsPtr: usize; // 4 x i32 (128 ASCII bits) per class
  classCount: i32;
  classCap: i32;
  overflow: bool; // retained for compatibility; dynamic growth avoids overflow
  pat: String;
  pos: isize;

  constructor(pat: String) {
    this.cap = 128;
    this.statesPtr = alloc((128 as usize) * (sizeof(NfaState) as usize));
    this.count = 0;
    this.classCap = 16;
    this.classBitsPtr = alloc((16 as usize) * 16);
    this.classCount = 0;
    this.overflow = false;
    this.pat = pat;
    this.pos = 0;
  }

  private growStates(): void {
    let oldCap = this.cap;
    let newCap = oldCap * 2;
    let stSz = sizeof(NfaState) as usize;
    let nb = alloc((newCap as usize) * stSz);
    copyBytes(nb, this.statesPtr, (oldCap as usize) * stSz);
    this.statesPtr = nb;
    this.cap = newCap;
  }

  private growClasses(): void {
    let oldCap = this.classCap;
    let newCap = oldCap * 2;
    let nb = alloc((newCap as usize) * 16);
    copyBytes(nb, this.classBitsPtr, (oldCap as usize) * 16);
    this.classBitsPtr = nb;
    this.classCap = newCap;
  }

  stateAt(id: i32): NfaState {
    unsafe { return (this.statesPtr + ((id as usize) * (sizeof(NfaState) as usize))) as NfaState; }
  }

  classBitsAt(cid: i32): i32* {
    unsafe { return (this.classBitsPtr + ((cid as usize) * 16)) as i32*; }
  }

  addClass(): i32 {
    if (this.classCount >= this.classCap) {
      this.growClasses();
    }
    let cid = this.classCount;
    this.classCount += 1;
    let w = this.classBitsAt(cid);
    unsafe { w[0] = 0;
    w[1] = 0;
    w[2] = 0;
    w[3] = 0; }
    return cid;
  }

  addState(kind: i32, lo: i32, hi: i32): i32 {
    if (this.count >= this.cap) {
      this.growStates();
    }
    let id = this.count;
    this.count += 1;
    let s = this.stateAt(id);
    s.kind = kind;
    s.lo = lo;
    s.hi = hi;
    s.out1 = -1;
    s.out2 = -1;
    return id;
  }
}

export class DfaTable {
  trans: i32*;  // state * 128 + ch -> nextState (-1 = dead)
  accept: i32*; // state -> tokKind (0 = non-accepting)
  stateCount: i32;
}

function classSetChar(bits: i32*, ch: i32): void {
  if (ch < 0 || ch >= 128) return;
  let wi = ch >> 5;
  unsafe { bits[wi] = bits[wi] | (1 << (ch & 31)); }
}

function classHasChar(bits: i32*, ch: i32): bool {
  if (ch < 0 || ch >= 128) return false;
  unsafe { return (bits[ch >> 5] & (1 << (ch & 31))) != 0; }
}

function classSetRange(bits: i32*, lo: i32, hi: i32): void {
  let a = lo if lo >= 0 else 0;
  let b = hi if hi < 128 else 127;
  let ch = a;
  while (ch <= b) {
    classSetChar(bits, ch);
    ch += 1;
  }
}

function classInvert(bits: i32*): void {
  unsafe { bits[0] = bits[0] ^ -1;
  bits[1] = bits[1] ^ -1;
  bits[2] = bits[2] ^ -1;
  bits[3] = bits[3] ^ -1; }
}

function addShorthandClass(bits: i32*, esc: i32): bool {
  if (esc == 'd') {
    classSetRange(bits, '0', '9');
    return true;
  }
  if (esc == 'D') {
    unsafe { let tmp = alloc(16) as i32*;
    tmp[0] = 0; tmp[1] = 0; tmp[2] = 0; tmp[3] = 0;
    classSetRange(tmp, '0', '9');
    classInvert(tmp);
    bits[0] = bits[0] | tmp[0];
    bits[1] = bits[1] | tmp[1];
    bits[2] = bits[2] | tmp[2];
    bits[3] = bits[3] | tmp[3]; }
    return true;
  }
  if (esc == 'w') {
    classSetRange(bits, '0', '9');
    classSetRange(bits, 'A', 'Z');
    classSetRange(bits, 'a', 'z');
    classSetChar(bits, '_');
    return true;
  }
  if (esc == 'W') {
    unsafe { let tmp = alloc(16) as i32*;
    tmp[0] = 0; tmp[1] = 0; tmp[2] = 0; tmp[3] = 0;
    classSetRange(tmp, '0', '9');
    classSetRange(tmp, 'A', 'Z');
    classSetRange(tmp, 'a', 'z');
    classSetChar(tmp, '_');
    classInvert(tmp);
    bits[0] = bits[0] | tmp[0];
    bits[1] = bits[1] | tmp[1];
    bits[2] = bits[2] | tmp[2];
    bits[3] = bits[3] | tmp[3]; }
    return true;
  }
  if (esc == 's') {
    classSetChar(bits, ' ');
    classSetChar(bits, '\t');
    classSetChar(bits, '\n');
    classSetChar(bits, '\r');
    classSetChar(bits, 11); // \v
    classSetChar(bits, 12); // \f
    return true;
  }
  if (esc == 'S') {
    unsafe { let tmp = alloc(16) as i32*;
    tmp[0] = 0; tmp[1] = 0; tmp[2] = 0; tmp[3] = 0;
    classSetChar(tmp, ' ');
    classSetChar(tmp, '\t');
    classSetChar(tmp, '\n');
    classSetChar(tmp, '\r');
    classSetChar(tmp, 11);
    classSetChar(tmp, 12);
    classInvert(tmp);
    bits[0] = bits[0] | tmp[0];
    bits[1] = bits[1] | tmp[1];
    bits[2] = bits[2] | tmp[2];
    bits[3] = bits[3] | tmp[3]; }
    return true;
  }
  return false;
}

function hexNibble(c: i32): i32 {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return 10 + (c - 'a');
  if (c >= 'A' && c <= 'F') return 10 + (c - 'A');
  return -1;
}

// Consumes an escape body (after '\\'). Returns decoded char code 0..255, or -1 if shorthand class.
// When returning -1, caller reads the shorthand char at b.pat.data[escCharPos].
function decodeEscapeChar(b: NfaBuilder, esc: i32): i32 {
  if (esc == 'n') return '\n';
  if (esc == 't') return '\t';
  if (esc == 'r') return '\r';
  if (esc == '0') return 0;
  if (esc == 'v') return 11;
  if (esc == 'f') return 12;
  if (esc == 'd' || esc == 'D' || esc == 'w' || esc == 'W' || esc == 's' || esc == 'S') {
    return -1;
  }
  if (esc == 'x' && b.pos + 1 < b.pat.len) {
    unsafe { let h1 = hexNibble(b.pat.data[b.pos] as i32);
    let h2 = hexNibble(b.pat.data[b.pos + 1] as i32);
    if (h1 >= 0 && h2 >= 0) {
      b.pos += 2;
      return (h1 << 4) | h2;
    } }
  }
  return esc;
}

// Parses a character class after '['. Supports multi-range, negation '^', escapes, and shorthand classes.
function parseCharClass(b: NfaBuilder): NfaFragment {
  b.pos += 1; // skip '['
  let cid = b.addClass();
  let bits = b.classBitsAt(cid);
  let negated = false;
  unsafe { if (b.pos < b.pat.len && (b.pat.data[b.pos] as i32) == '^') {
    negated = true;
    b.pos += 1;
  } }

  let first = true;
  while (b.pos < b.pat.len) {
    unsafe { let c = b.pat.data[b.pos] as i32;
    if (c == ']' && !first) {
      b.pos += 1;
      break;
    }
    first = false;

    let itemIsClass = false;
    let lo = c;
    b.pos += 1;
    if (c == '\\' && b.pos < b.pat.len) {
      let esc = b.pat.data[b.pos] as i32;
      b.pos += 1;
      let dec = decodeEscapeChar(b, esc);
      if (dec < 0) {
        addShorthandClass(bits, esc);
        itemIsClass = true;
      } else {
        lo = dec;
      }
    }

    if (itemIsClass) continue;

    // Range `lo-hi` (unless '-' is immediately followed by ']' or end of pattern).
    if (
      b.pos + 1 < b.pat.len &&
      (b.pat.data[b.pos] as i32) == '-' &&
      (b.pat.data[b.pos + 1] as i32) != ']'
    ) {
      b.pos += 1; // skip '-'
      let hc = b.pat.data[b.pos] as i32;
      let hi = hc;
      let hiIsClass = false;
      b.pos += 1;
      if (hc == '\\' && b.pos < b.pat.len) {
        let esc2 = b.pat.data[b.pos] as i32;
        b.pos += 1;
        let dec2 = decodeEscapeChar(b, esc2);
        if (dec2 < 0) {
          classSetChar(bits, lo);
          classSetChar(bits, '-');
          addShorthandClass(bits, esc2);
          hiIsClass = true;
        } else {
          hi = dec2;
        }
      }
      if (!hiIsClass) {
        classSetRange(bits, lo, hi);
      }
    } else {
      classSetChar(bits, lo);
    } }
  }

  if (negated) {
    classInvert(bits);
  }
  let s1 = b.addState(NFA_CLASS, cid, 0);
  let s2 = b.addState(NFA_EPS, 0, 0);
  b.stateAt(s1).out1 = s2;
  return NfaFragment.new(s1, s2);
}

function parseAtom(b: NfaBuilder): NfaFragment {
  if (b.pos >= b.pat.len) {
    let s = b.addState(NFA_EPS, 0, 0);
    return NfaFragment.new(s, s);
  }
  unsafe { let c = b.pat.data[b.pos] as i32;
  if (c == '(') {
    b.pos += 1;
    let inner = parseAlt(b);
    if (b.pos < b.pat.len && (b.pat.data[b.pos] as i32) == ')') b.pos += 1;
    return inner;
  }
  if (c == '[') {
    return parseCharClass(b);
  }
  if (c == '\\' && b.pos + 1 < b.pat.len) {
    b.pos += 1;
    let esc = b.pat.data[b.pos] as i32;
    b.pos += 1;
    let dec = decodeEscapeChar(b, esc);
    if (dec < 0) {
      let cid = b.addClass();
      addShorthandClass(b.classBitsAt(cid), esc);
      let s1 = b.addState(NFA_CLASS, cid, 0);
      let s2 = b.addState(NFA_EPS, 0, 0);
      b.stateAt(s1).out1 = s2;
      return NfaFragment.new(s1, s2);
    }
    let s1 = b.addState(dec, 0, 0);
    let s2 = b.addState(NFA_EPS, 0, 0);
    b.stateAt(s1).out1 = s2;
    return NfaFragment.new(s1, s2);
  }
  if (c == '.') {
    b.pos += 1;
    let s1 = b.addState(NFA_ANY, 0, 0);
    let s2 = b.addState(NFA_EPS, 0, 0);
    b.stateAt(s1).out1 = s2;
    return NfaFragment.new(s1, s2);
  }
  b.pos += 1;
  let s1 = b.addState(c, 0, 0);
  let s2 = b.addState(NFA_EPS, 0, 0);
  b.stateAt(s1).out1 = s2;
  return NfaFragment.new(s1, s2); }
}

function parsePostfix(b: NfaBuilder): NfaFragment {
  let f = parseAtom(b);
  while (b.pos < b.pat.len) {
    unsafe { let op = b.pat.data[b.pos] as i32;
    if (op == '*') {
      b.pos += 1;
      let s0 = b.addState(NFA_EPS, 0, 0);
      let s1 = b.addState(NFA_EPS, 0, 0);
      b.stateAt(s0).out1 = f.start;
      b.stateAt(s0).out2 = s1;
      b.stateAt(f.end).out1 = f.start;
      b.stateAt(f.end).out2 = s1;
      f = NfaFragment.new(s0, s1);
    } else if (op == '+') {
      b.pos += 1;
      let s1 = b.addState(NFA_EPS, 0, 0);
      b.stateAt(f.end).out1 = f.start;
      b.stateAt(f.end).out2 = s1;
      f = NfaFragment.new(f.start, s1);
    } else if (op == '?') {
      b.pos += 1;
      let s0 = b.addState(NFA_EPS, 0, 0);
      let s1 = b.addState(NFA_EPS, 0, 0);
      b.stateAt(s0).out1 = f.start;
      b.stateAt(s0).out2 = s1;
      b.stateAt(f.end).out1 = s1;
      f = NfaFragment.new(s0, s1);
    } else {
      break;
    } }
  }
  return f;
}

function parseConcat(b: NfaBuilder): NfaFragment {
  let acc = parsePostfix(b);
  while (b.pos < b.pat.len) {
    unsafe { let ch = b.pat.data[b.pos] as i32;
    if (ch == '|' || ch == ')') break; }
    let rhs = parsePostfix(b);
    b.stateAt(acc.end).out1 = rhs.start;
    acc = NfaFragment.new(acc.start, rhs.end);
  }
  return acc;
}

function parseAlt(b: NfaBuilder): NfaFragment {
  let acc = parseConcat(b);
  unsafe { while (b.pos < b.pat.len && (b.pat.data[b.pos] as i32) == '|') {
    b.pos += 1;
    let rhs = parseConcat(b);
    let s0 = b.addState(NFA_EPS, 0, 0);
    let s1 = b.addState(NFA_EPS, 0, 0);
    b.stateAt(s0).out1 = acc.start;
    b.stateAt(s0).out2 = rhs.start;
    b.stateAt(acc.end).out1 = s1;
    b.stateAt(rhs.end).out1 = s1;
    acc = NfaFragment.new(s0, s1);
  } }
  return acc;
}

function setBit(bits: i32*, id: i32): void {
  let wi = id >> 5;
  unsafe { bits[wi] = bits[wi] | (1 << (id & 31)); }
}

function hasBit(bits: i32*, id: i32): bool {
  unsafe { return (bits[id >> 5] & (1 << (id & 31))) != 0; }
}

function epsClosure(b: NfaBuilder, bits: i32*, words: i32): void {
  let nfaCount = b.count;
  let changed = true;
  while (changed) {
    changed = false;
    let i = 0;
    while (i < nfaCount) {
      if (hasBit(bits, i)) {
        let s = b.stateAt(i);
        if (s.kind == NFA_EPS) {
          if (s.out1 >= 0 && !hasBit(bits, s.out1)) { setBit(bits, s.out1); changed = true; }
          if (s.out2 >= 0 && !hasBit(bits, s.out2)) { setBit(bits, s.out2); changed = true; }
        }
      }
      i += 1;
    }
  }
}

function setsEqual(a: i32*, b: i32*, words: i32): bool {
  for (let i = 0; i < words; i++) {
    unsafe { if (a[i] != b[i]) return false; }
  }
  return true;
}

function setEmpty(a: i32*, words: i32): bool {
  for (let i = 0; i < words; i++) {
    unsafe { if (a[i] != 0) return false; }
  }
  return true;
}

export function compileRegexToDfa(pat: String, tokKind: i32): DfaTable {
  let b = new NfaBuilder(pat);
  let frag = parseAlt(b);
  let dfaCap = 64;
  unsafe { let trans = alloc((dfaCap as usize) * 128 * 4) as i32*;
  let accept = alloc((dfaCap as usize) * 4) as i32*;
  if (b.count <= 0) {
    for (let ch = 0; ch < 128; ch++) trans[ch] = -1;
    accept[0] = 0;
    return DfaTable { trans: trans, accept: accept, stateCount: 1 };
  }
  let words = (b.count + 31) >> 5;
  if (words < 1) words = 1;
  let wordsBytes = (words as usize) * 4;

  let dfaSets = alloc((dfaCap as usize) * wordsBytes);

  let s0 = dfaSets as i32*;
  for (let wi = 0; wi < words; wi++) s0[wi] = 0;
  setBit(s0, frag.start);
  epsClosure(b, s0, words);

  let stateCount = 1;
  let curState = 0;
  let tmpSet = alloc(wordsBytes) as i32*;

  while (curState < stateCount) {
    let curSet = (dfaSets + ((curState as usize) * wordsBytes)) as i32*;
    accept[curState] = tokKind if hasBit(curSet, frag.end) else 0;

    let ch = 0;
    while (ch < 128) {
      for (let wi = 0; wi < words; wi++) tmpSet[wi] = 0;
      let ni = 0;
      while (ni < b.count) {
        if (hasBit(curSet, ni)) {
          let ns = b.stateAt(ni);
          let matchChar: bool = false;
          if (ns.kind == ch) {
            matchChar = true;
          } else if (ns.kind == NFA_ANY && ch != '\n') {
            matchChar = true;
          } else if (ns.kind == NFA_RANGE && ch >= ns.lo && ch <= ns.hi) {
            matchChar = true;
          } else if (ns.kind == NFA_CLASS && classHasChar(b.classBitsAt(ns.lo), ch)) {
            matchChar = true;
          }
          if (matchChar && ns.out1 >= 0) setBit(tmpSet, ns.out1);
        }
        ni += 1;
      }
      if (setEmpty(tmpSet, words)) {
        trans[curState * 128 + ch] = -1;
      } else {
        epsClosure(b, tmpSet, words);
        let found = -1;
        for (let si = 0; si < stateCount; si++) {
          let existing = (dfaSets + ((si as usize) * wordsBytes)) as i32*;
          if (setsEqual(tmpSet, existing, words)) {
            found = si;
            break;
          }
        }
        if (found < 0) {
          if (stateCount >= dfaCap) {
            let newCap = dfaCap * 2;
            let nTrans = alloc((newCap as usize) * 128 * 4) as i32*;
            let nAccept = alloc((newCap as usize) * 4) as i32*;
            let nSets = alloc((newCap as usize) * wordsBytes);
            copyBytes(nTrans as usize, trans as usize, (dfaCap as usize) * 128 * 4);
            copyBytes(nAccept as usize, accept as usize, (dfaCap as usize) * 4);
            copyBytes(nSets, dfaSets, (dfaCap as usize) * wordsBytes);
            trans = nTrans;
            accept = nAccept;
            dfaSets = nSets;
            dfaCap = newCap;
            curSet = (dfaSets + ((curState as usize) * wordsBytes)) as i32*;
          }
          found = stateCount;
          let dst = (dfaSets + ((found as usize) * wordsBytes)) as i32*;
          for (let wi = 0; wi < words; wi++) dst[wi] = tmpSet[wi];
          stateCount += 1;
        }
        trans[curState * 128 + ch] = found;
      }
      ch += 1;
    }
    curState += 1;
  }

  return DfaTable { trans: trans, accept: accept, stateCount: stateCount }; }
}

export function dfaMatch(dt: DfaTable, src: String, start: isize): isize {
  let state = 0;
  let lastAcceptEnd: isize = -1;
  unsafe { if (dt.accept[0] != 0) lastAcceptEnd = start; }
  let i = start;
  while (i < src.len) {
    unsafe { let ch = src.data[i] as i32;
    if (ch < 0 || ch >= 128) break;
    let next = dt.trans[state * 128 + ch];
    if (next < 0) break;
    state = next; }
    i += 1;
    unsafe { if (dt.accept[state] != 0) {
      lastAcceptEnd = i;
    } }
  }
  return lastAcceptEnd;
}

// ============================================================================
// AOT `LDFA` Binary Serialization & Direct Matcher (for TBLB v2 `LEXT`)
// ============================================================================

function readLeU16(b: u8*, pos: i32): i32 {
  unsafe { return (b[pos] as i32) | ((b[pos + 1] as i32) << 8); }
}

function readLeU32(b: u8*, pos: i32): i32 {
  unsafe { return (b[pos] as i32) |
    ((b[pos + 1] as i32) << 8) |
    ((b[pos + 2] as i32) << 16) |
    ((b[pos + 3] as i32) << 24); }
}

function writeLeU32At(b: u8*, pos: i32, v: i32): void {
  unsafe { b[pos] = (v & 255) as u8;
  b[pos + 1] = ((v >> 8) & 255) as u8;
  b[pos + 2] = ((v >> 16) & 255) as u8;
  b[pos + 3] = ((v >> 24) & 255) as u8; }
}

function writeLeU16(out: ByteBuffer, v: i32): void {
  out.writeByte(v & 255);
  out.writeByte((v >> 8) & 255);
}

// Encodes a compiled `DfaTable` into compact `LDFA` v1 binary format on `out`.
// Returns total bytes written, or -1 on invalid input.
export function encodeLextDfa(dt: DfaTable, defaultTokKind: i32, out: ByteBuffer): i32 {
  if ((dt as usize) == 0 || dt.stateCount <= 0) return -1;
  let startLen = out.len as i32;
  let sc = dt.stateCount;
  let wide = 1 if sc > 65535 else 0;
  let flags = LDFA_FLAG_WIDE_STATES if wide != 0 else 0;

  // 20-byte header
  out.writeU32(LDFA_MAGIC);
  out.writeU32(LDFA_VERSION);
  out.writeU32(sc);
  out.writeU32(defaultTokKind);
  out.writeU32(flags);

  // Reserve stateOffsets[stateCount]
  let offTableRel = 20;
  for (let s = 0; s < sc; s++) {
    out.writeU32(0);
  }

  for (let s = 0; s < sc; s++) {
    let relOff = (out.len as i32) - startLen;
    writeLeU32At(out.data, startLen + offTableRel + s * 4, relOff);

    unsafe { out.writeU32(dt.accept[s]); }

    let rowBase = s * 128;
    let runCount = 0;
    let ch = 0;
    while (ch < 128) {
      unsafe { let nx = dt.trans[rowBase + ch];
      if (nx < 0) {
        ch += 1;
        continue;
      }
      let endCh = ch;
      while (endCh + 1 < 128 && dt.trans[rowBase + endCh + 1] == nx) {
        endCh += 1;
      }
      runCount += 1;
      ch = endCh + 1; }
    }

    writeLeU16(out, runCount);
    writeLeU16(out, 0);

    ch = 0;
    while (ch < 128) {
      unsafe { let nx = dt.trans[rowBase + ch];
      if (nx < 0) {
        ch += 1;
        continue;
      }
      let endCh = ch;
      while (endCh + 1 < 128 && dt.trans[rowBase + endCh + 1] == nx) {
        endCh += 1;
      }
      out.writeByte(ch);
      out.writeByte(endCh);
      if (wide == 0) {
        writeLeU16(out, nx);
      } else {
        writeLeU16(out, 0);
        out.writeU32(nx);
      }
      ch = endCh + 1; }
    }
  }

  return (out.len as i32) - startLen;
}

// Decodes an `LDFA` v1 blob into an arena-allocated `DfaTable` (returned as `usize`, 0 on error).
// If `outConsumed != 0`, writes the exact byte span consumed from `blobPtr`.
export function decodeLextDfa(blobPtr: usize, blobLen: i32, outConsumed: i32*): usize {
  unsafe { if ((outConsumed as usize) != 0) outConsumed[0] = 0; }
  if (blobPtr == 0 || blobLen < 20) return 0;
  unsafe { let b = blobPtr as u8*;
  if (readLeU32(b, 0) != LDFA_MAGIC) return 0;
  if (readLeU32(b, 4) != LDFA_VERSION) return 0;
  let sc = readLeU32(b, 8);
  let _defTok = readLeU32(b, 12);
  let flags = readLeU32(b, 16);
  if (sc <= 0) return 0;
  let wide = 1 if (flags & LDFA_FLAG_WIDE_STATES) != 0 else 0;
  let runBytes = 8 if wide != 0 else 4;
  let headerEnd = 20 + sc * 4;
  if (headerEnd < 20 || headerEnd > blobLen) return 0;

  let trans = alloc((sc as usize) * 128 * 4) as i32*;
  let accept = alloc((sc as usize) * 4) as i32*;
  let maxEnd = headerEnd;

  for (let s = 0; s < sc; s++) {
    let sOff = readLeU32(b, 20 + s * 4);
    if (sOff < headerEnd || sOff + 8 > blobLen) return 0;
    let acc = readLeU32(b, sOff);
    let runCount = readLeU16(b, sOff + 4);
    if (runCount < 0 || runCount > 128) return 0;
    let stateEnd = sOff + 8 + runCount * runBytes;
    if (stateEnd > blobLen) return 0;
    if (stateEnd > maxEnd) maxEnd = stateEnd;

    accept[s] = acc;
    let rowBase = s * 128;
    for (let c = 0; c < 128; c++) trans[rowBase + c] = -1;

    let rp = sOff + 8;
    for (let r = 0; r < runCount; r++) {
      let c0 = b[rp] as i32;
      let c1 = b[rp + 1] as i32;
      let nx = readLeU32(b, rp + 4) if wide != 0 else readLeU16(b, rp + 2);
      if (c0 > c1 || c1 >= 128 || nx < 0 || nx >= sc) return 0;
      for (let c = c0; c <= c1; c++) {
        trans[rowBase + c] = nx;
      }
      rp += runBytes;
    }
  }

  if ((outConsumed as usize) != 0) outConsumed[0] = maxEnd;
  let dt = DfaTable { trans: trans, accept: accept, stateCount: sc };
  return dt as usize; }
}

// Zero-allocation matcher directly over serialized `LDFA` v1 bytes.
// Returns the longest accepting end offset >= start (or -1 if no match).
// Writes the matched token kind to `outTokKind[0]` when `outTokKind != 0` and a match occurs.
export function lextDfaMatch(
  dfaBlobPtr: usize,
  dfaBlobLen: i32,
  src: String,
  start: isize,
  outTokKind: i32*
): isize {
  if (dfaBlobPtr == 0 || dfaBlobLen < 20) return -1;
  unsafe { let b = dfaBlobPtr as u8*;
  if (readLeU32(b, 0) != LDFA_MAGIC) return -1;
  if (readLeU32(b, 4) != LDFA_VERSION) return -1;
  let sc = readLeU32(b, 8);
  let flags = readLeU32(b, 16);
  if (sc <= 0) return -1;
  let wide = 1 if (flags & LDFA_FLAG_WIDE_STATES) != 0 else 0;
  let runBytes = 8 if wide != 0 else 4;
  let headerEnd = 20 + sc * 4;
  if (headerEnd < 20 || headerEnd > dfaBlobLen) return -1;

  let state = 0;
  let lastAcceptEnd: isize = -1;
  let lastAcceptKind = 0;

  let sOff0 = readLeU32(b, 20);
  if (sOff0 < headerEnd || sOff0 + 8 > dfaBlobLen) return -1;
  let acc0 = readLeU32(b, sOff0);
  if (acc0 != 0) {
    lastAcceptEnd = start;
    lastAcceptKind = acc0;
  }

  let i = start;
  while (i < src.len) {
    let ch = src.data[i] as i32;
    if (ch < 0 || ch >= 128) break;
    let sOff = readLeU32(b, 20 + state * 4);
    if (sOff < headerEnd || sOff + 8 > dfaBlobLen) break;
    let runCount = readLeU16(b, sOff + 4);
    if (sOff + 8 + runCount * runBytes > dfaBlobLen) break;

    let nextState = -1;
    let rp = sOff + 8;
    // Binary search sorted non-overlapping ASCII runs.
    let lo = 0;
    let hi = runCount - 1;
    while (lo <= hi) {
      let mid = (lo + hi) >> 1;
      let mp = rp + mid * runBytes;
      let c0 = b[mp] as i32;
      let c1 = b[mp + 1] as i32;
      if (ch < c0) {
        hi = mid - 1;
      } else if (ch > c1) {
        lo = mid + 1;
      } else {
        nextState = readLeU32(b, mp + 4) if wide != 0 else readLeU16(b, mp + 2);
        break;
      }
    }
    if (nextState < 0 || nextState >= sc) break;
    state = nextState;
    i += 1;

    let nOff = readLeU32(b, 20 + state * 4);
    if (nOff < headerEnd || nOff + 8 > dfaBlobLen) break;
    let acc = readLeU32(b, nOff);
    if (acc != 0) {
      lastAcceptEnd = i;
      lastAcceptKind = acc;
    }
  }

  if (lastAcceptEnd >= 0 && (outTokKind as usize) != 0) {
    outTokKind[0] = lastAcceptKind;
  }
  return lastAcceptEnd; }
}
