// SPDX-License-Identifier: AGPL-3.0-or-later
// Regex -> Thompson NFA -> Subset-Construction DFA Table Compiler in ModelScript
import { alloc } from "@modelscript/std/mem/arena";
import { StringView } from "@modelscript/std/text/string-view";

const NFA_EPS: i32 = -1;
const NFA_ANY: i32 = -2;
const NFA_RANGE: i32 = -3;

class NfaState {
  kind: i32; // char code >= 0, or NFA_EPS, NFA_ANY, NFA_RANGE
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
  overflow: bool;
  pat: StringView;
  pos: isize;

  constructor(pat: StringView) {
    this.cap = 128;
    this.statesPtr = alloc(128 * sizeof(NfaState));
    this.count = 0;
    this.overflow = false;
    this.pat = pat;
    this.pos = 0;
  }

  stateAt(id: i32): NfaState {
    return (this.statesPtr + ((id * sizeof(NfaState)) as usize)) as NfaState;
  }

  addState(kind: i32, lo: i32, hi: i32): i32 {
    if (this.count >= this.cap) {
      this.overflow = true;
      return this.cap - 1;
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

function parseAtom(b: NfaBuilder): NfaFragment {
  if (b.pos >= b.pat.len) {
    let s = b.addState(NFA_EPS, 0, 0);
    return NfaFragment.new(s, s);
  }
  let c = b.pat.data[b.pos] as i32;
  if (c == '(') {
    // '(' ... ')'
    b.pos += 1;
    let inner = parseAlt(b);
    if (b.pos < b.pat.len && (b.pat.data[b.pos] as i32) == ')') b.pos += 1;
    return inner;
  }
  if (c == '[') {
    // '[' lo '-' hi ']'
    b.pos += 1;
    if (b.pos >= b.pat.len) {
      let s = b.addState(NFA_EPS, 0, 0);
      return NfaFragment.new(s, s);
    }
    let lo = b.pat.data[b.pos] as i32;
    b.pos += 1;
    let hi = lo;
    if (b.pos + 1 < b.pat.len && (b.pat.data[b.pos] as i32) == '-') {
      b.pos += 1;
      hi = b.pat.data[b.pos] as i32;
      b.pos += 1;
    }
    if (b.pos < b.pat.len && (b.pat.data[b.pos] as i32) == ']') b.pos += 1;
    let s1 = b.addState(NFA_RANGE, lo, hi);
    let s2 = b.addState(NFA_EPS, 0, 0);
    b.stateAt(s1).out1 = s2;
    return NfaFragment.new(s1, s2);
  }
  if (c == '.') {
    // '.'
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
  return NfaFragment.new(s1, s2);
}

function parsePostfix(b: NfaBuilder): NfaFragment {
  let f = parseAtom(b);
  while (b.pos < b.pat.len) {
    let op = b.pat.data[b.pos] as i32;
    if (op == '*') {
      // '*'
      b.pos += 1;
      let s0 = b.addState(NFA_EPS, 0, 0);
      let s1 = b.addState(NFA_EPS, 0, 0);
      b.stateAt(s0).out1 = f.start;
      b.stateAt(s0).out2 = s1;
      b.stateAt(f.end).out1 = f.start;
      b.stateAt(f.end).out2 = s1;
      f = NfaFragment.new(s0, s1);
    } else if (op == '+') {
      // '+'
      b.pos += 1;
      let s1 = b.addState(NFA_EPS, 0, 0);
      b.stateAt(f.end).out1 = f.start;
      b.stateAt(f.end).out2 = s1;
      f = NfaFragment.new(f.start, s1);
    } else if (op == '?') {
      // '?'
      b.pos += 1;
      let s0 = b.addState(NFA_EPS, 0, 0);
      let s1 = b.addState(NFA_EPS, 0, 0);
      b.stateAt(s0).out1 = f.start;
      b.stateAt(s0).out2 = s1;
      b.stateAt(f.end).out1 = s1;
      f = NfaFragment.new(s0, s1);
    } else {
      break;
    }
  }
  return f;
}

function parseConcat(b: NfaBuilder): NfaFragment {
  let acc = parsePostfix(b);
  while (b.pos < b.pat.len) {
    let ch = b.pat.data[b.pos] as i32;
    if (ch == '|' || ch == ')') break;
    let rhs = parsePostfix(b);
    b.stateAt(acc.end).out1 = rhs.start;
    acc = NfaFragment.new(acc.start, rhs.end);
  }
  return acc;
}

function parseAlt(b: NfaBuilder): NfaFragment {
  let acc = parseConcat(b);
  while (b.pos < b.pat.len && (b.pat.data[b.pos] as i32) == '|') {
    b.pos += 1;
    let rhs = parseConcat(b);
    let s0 = b.addState(NFA_EPS, 0, 0);
    let s1 = b.addState(NFA_EPS, 0, 0);
    b.stateAt(s0).out1 = acc.start;
    b.stateAt(s0).out2 = rhs.start;
    b.stateAt(acc.end).out1 = s1;
    b.stateAt(rhs.end).out1 = s1;
    acc = NfaFragment.new(s0, s1);
  }
  return acc;
}

function setBit(bits: i32*, id: i32): void {
  let wi = id >> 5;
  bits[wi] = bits[wi] | (1 << (id & 31));
}

function hasBit(bits: i32*, id: i32): bool {
  return (bits[id >> 5] & (1 << (id & 31))) != 0;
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
    if (a[i] != b[i]) return false;
  }
  return true;
}

function setEmpty(a: i32*, words: i32): bool {
  for (let i = 0; i < words; i++) {
    if (a[i] != 0) return false;
  }
  return true;
}

export function compileRegexToDfa(pat: StringView, tokKind: i32): DfaTable {
  let b = new NfaBuilder(pat);
  let frag = parseAlt(b);
  let maxDfaStates = 64;
  let trans = alloc(maxDfaStates * 128 * 4) as i32*;
  let accept = alloc(maxDfaStates * 4) as i32*;
  if (b.overflow || b.count <= 0) {
    for (let ch = 0; ch < 128; ch++) trans[ch] = -1;
    accept[0] = 0;
    return DfaTable { trans: trans, accept: accept, stateCount: 1 };
  }
  let words = (b.count + 31) >> 5;
  if (words < 1) words = 1;

  let dfaSets = alloc(maxDfaStates * words * 4);

  let s0 = dfaSets as i32*;
  for (let wi = 0; wi < words; wi++) s0[wi] = 0;
  setBit(s0, frag.start);
  epsClosure(b, s0, words);

  let stateCount = 1;
  let curState = 0;
  let tmpSet = alloc(words * 4) as i32*;

  while (curState < stateCount) {
    let curSet = (dfaSets + ((curState * words * 4) as usize)) as i32*;
    accept[curState] = tokKind if hasBit(curSet, frag.end) else 0;

    let ch = 0;
    while (ch < 128) {
      for (let wi = 0; wi < words; wi++) tmpSet[wi] = 0;
      let ni = 0;
      while (ni < b.count) {
        if (hasBit(curSet, ni)) {
          let ns = b.stateAt(ni);
          let matchChar: bool =
            (ns.kind == ch) ||
            (ns.kind == NFA_ANY && ch != '\n') ||
            (ns.kind == NFA_RANGE && ch >= ns.lo && ch <= ns.hi);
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
          let existing = (dfaSets + ((si * words * 4) as usize)) as i32*;
          if (setsEqual(tmpSet, existing, words)) {
            found = si;
            break;
          }
        }
        if (found < 0) {
          if (stateCount < maxDfaStates) {
            found = stateCount;
            let dst = (dfaSets + ((found * words * 4) as usize)) as i32*;
            for (let wi = 0; wi < words; wi++) dst[wi] = tmpSet[wi];
            stateCount += 1;
          } else {
            // DFA state cap reached: treat excess transition as dead state (-1)
            found = -1;
          }
        }
        trans[curState * 128 + ch] = found;
      }
      ch += 1;
    }
    curState += 1;
  }

  return DfaTable { trans: trans, accept: accept, stateCount: stateCount };
}

export function dfaMatch(dt: DfaTable, src: StringView, start: isize): isize {
  let state = 0;
  let lastAcceptEnd: isize = -1;
  if (dt.accept[0] != 0) lastAcceptEnd = start;
  let i = start;
  while (i < src.len) {
    let ch = src.data[i] as i32;
    if (ch < 0 || ch >= 128) break;
    let next = dt.trans[state * 128 + ch];
    if (next < 0) break;
    state = next;
    i += 1;
    if (dt.accept[state] != 0) {
      lastAcceptEnd = i;
    }
  }
  return lastAcceptEnd;
}
