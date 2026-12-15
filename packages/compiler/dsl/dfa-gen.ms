// SPDX-License-Identifier: AGPL-3.0-or-later
// Regex -> Thompson NFA -> Subset-Construction DFA Table Compiler in ModelScript
import { alloc, arenaInit } from "../stage0/arena";

const NFA_EPS: i32 = -1;
const NFA_ANY: i32 = -2;
const NFA_RANGE: i32 = -3;

struct NfaState {
  kind: i32; // char code >= 0, or NFA_EPS, NFA_ANY, NFA_RANGE
  lo: i32;
  hi: i32;
  out1: i32;
  out2: i32;
}

struct NfaFrag {
  start: i32;
  end: i32;
}

struct NfaBuilder {
  statesPtr: usize;
  count: i32;
  cap: i32;
  patPtr: usize;
  patLen: i32;
  pos: i32;
}

export struct DfaTable {
  transPtr: usize;  // state * 128 + ch -> nextState (-1 = dead)
  acceptPtr: usize; // state -> tokKind (0 = non-accepting)
  stateCount: i32;
}

function newNfaState(bPtr: usize, kind: i32, lo: i32, hi: i32): i32 {
  let b: NfaBuilder = changetype<NfaBuilder>(bPtr);
  if (b.count >= b.cap) return b.cap - 1;
  let id: i32 = b.count;
  b.count += 1;
  let s: NfaState = changetype<NfaState>(b.statesPtr + ((id * 20) as usize));
  s.kind = kind;
  s.lo = lo;
  s.hi = hi;
  s.out1 = -1;
  s.out2 = -1;
  return id;
}

function mkFrag(start: i32, end: i32): usize {
  let p: usize = alloc(8);
  let f: NfaFrag = changetype<NfaFrag>(p);
  f.start = start;
  f.end = end;
  return p;
}

function nfaStatePtr(bPtr: usize, id: i32): NfaState {
  return changetype<NfaState>(changetype<NfaBuilder>(bPtr).statesPtr + ((id * 20) as usize));
}

@unsafe
function parseAtom(bPtr: usize): usize {
  let b: NfaBuilder = changetype<NfaBuilder>(bPtr);
  if (b.pos >= b.patLen) {
    let s: i32 = newNfaState(bPtr, NFA_EPS, 0, 0);
    return mkFrag(s, s);
  }
  let c: i32 = load<u8>(b.patPtr + (b.pos as usize)) as i32;
  if (c == 40) {
    // '(' ... ')'
    b.pos += 1;
    let inner: usize = parseAlt(bPtr);
    if (b.pos < b.patLen && (load<u8>(b.patPtr + (b.pos as usize)) as i32) == 41) b.pos += 1;
    return inner;
  }
  if (c == 91) {
    // '[' lo '-' hi ']'
    b.pos += 1;
    let lo: i32 = load<u8>(b.patPtr + (b.pos as usize)) as i32;
    b.pos += 1;
    let hi: i32 = lo;
    if (b.pos + 1 < b.patLen && (load<u8>(b.patPtr + (b.pos as usize)) as i32) == 45) {
      b.pos += 1;
      hi = load<u8>(b.patPtr + (b.pos as usize)) as i32;
      b.pos += 1;
    }
    if (b.pos < b.patLen && (load<u8>(b.patPtr + (b.pos as usize)) as i32) == 93) b.pos += 1;
    let s1: i32 = newNfaState(bPtr, NFA_RANGE, lo, hi);
    let s2: i32 = newNfaState(bPtr, NFA_EPS, 0, 0);
    nfaStatePtr(bPtr, s1).out1 = s2;
    return mkFrag(s1, s2);
  }
  if (c == 46) {
    // '.'
    b.pos += 1;
    let s1: i32 = newNfaState(bPtr, NFA_ANY, 0, 0);
    let s2: i32 = newNfaState(bPtr, NFA_EPS, 0, 0);
    nfaStatePtr(bPtr, s1).out1 = s2;
    return mkFrag(s1, s2);
  }
  b.pos += 1;
  let s1: i32 = newNfaState(bPtr, c, 0, 0);
  let s2: i32 = newNfaState(bPtr, NFA_EPS, 0, 0);
  nfaStatePtr(bPtr, s1).out1 = s2;
  return mkFrag(s1, s2);
}

@unsafe
function parsePostfix(bPtr: usize): usize {
  let b: NfaBuilder = changetype<NfaBuilder>(bPtr);
  let fPtr: usize = parseAtom(bPtr);
  while (b.pos < b.patLen) {
    let op: i32 = load<u8>(b.patPtr + (b.pos as usize)) as i32;
    if (op == 42) {
      // '*'
      b.pos += 1;
      let f: NfaFrag = changetype<NfaFrag>(fPtr);
      let s0: i32 = newNfaState(bPtr, NFA_EPS, 0, 0);
      let s1: i32 = newNfaState(bPtr, NFA_EPS, 0, 0);
      nfaStatePtr(bPtr, s0).out1 = f.start;
      nfaStatePtr(bPtr, s0).out2 = s1;
      nfaStatePtr(bPtr, f.end).out1 = f.start;
      nfaStatePtr(bPtr, f.end).out2 = s1;
      fPtr = mkFrag(s0, s1);
    } else if (op == 43) {
      // '+'
      b.pos += 1;
      let f: NfaFrag = changetype<NfaFrag>(fPtr);
      let s1: i32 = newNfaState(bPtr, NFA_EPS, 0, 0);
      nfaStatePtr(bPtr, f.end).out1 = f.start;
      nfaStatePtr(bPtr, f.end).out2 = s1;
      fPtr = mkFrag(f.start, s1);
    } else if (op == 63) {
      // '?'
      b.pos += 1;
      let f: NfaFrag = changetype<NfaFrag>(fPtr);
      let s0: i32 = newNfaState(bPtr, NFA_EPS, 0, 0);
      let s1: i32 = newNfaState(bPtr, NFA_EPS, 0, 0);
      nfaStatePtr(bPtr, s0).out1 = f.start;
      nfaStatePtr(bPtr, s0).out2 = s1;
      nfaStatePtr(bPtr, f.end).out1 = s1;
      fPtr = mkFrag(s0, s1);
    } else {
      break;
    }
  }
  return fPtr;
}

@unsafe
function parseConcat(bPtr: usize): usize {
  let b: NfaBuilder = changetype<NfaBuilder>(bPtr);
  let acc: usize = parsePostfix(bPtr);
  while (b.pos < b.patLen) {
    let ch: i32 = load<u8>(b.patPtr + (b.pos as usize)) as i32;
    if (ch == 124 || ch == 41) break;
    let rhs: usize = parsePostfix(bPtr);
    let af: NfaFrag = changetype<NfaFrag>(acc);
    let rf: NfaFrag = changetype<NfaFrag>(rhs);
    nfaStatePtr(bPtr, af.end).out1 = rf.start;
    acc = mkFrag(af.start, rf.end);
  }
  return acc;
}

@unsafe
function parseAlt(bPtr: usize): usize {
  let b: NfaBuilder = changetype<NfaBuilder>(bPtr);
  let acc: usize = parseConcat(bPtr);
  while (b.pos < b.patLen && (load<u8>(b.patPtr + (b.pos as usize)) as i32) == 124) {
    b.pos += 1;
    let rhs: usize = parseConcat(bPtr);
    let af: NfaFrag = changetype<NfaFrag>(acc);
    let rf: NfaFrag = changetype<NfaFrag>(rhs);
    let s0: i32 = newNfaState(bPtr, NFA_EPS, 0, 0);
    let s1: i32 = newNfaState(bPtr, NFA_EPS, 0, 0);
    nfaStatePtr(bPtr, s0).out1 = af.start;
    nfaStatePtr(bPtr, s0).out2 = rf.start;
    nfaStatePtr(bPtr, af.end).out1 = s1;
    nfaStatePtr(bPtr, rf.end).out1 = s1;
    acc = mkFrag(s0, s1);
  }
  return acc;
}

@unsafe
function setBit(bits: usize, id: i32): void {
  let w: usize = bits + (((id >> 5) * 4) as usize);
  store<i32>(w, load<i32>(w) | (1 << (id & 31)));
}

@unsafe
function hasBit(bits: usize, id: i32): bool {
  let w: usize = bits + (((id >> 5) * 4) as usize);
  return (load<i32>(w) & (1 << (id & 31))) != 0;
}

function epsClosure(bPtr: usize, bits: usize, words: i32): void {
  let nfaCount: i32 = changetype<NfaBuilder>(bPtr).count;
  let changed: bool = true;
  while (changed) {
    changed = false;
    let i: i32 = 0;
    while (i < nfaCount) {
      if (hasBit(bits, i)) {
        let s: NfaState = nfaStatePtr(bPtr, i);
        if (s.kind == NFA_EPS) {
          if (s.out1 >= 0 && !hasBit(bits, s.out1)) { setBit(bits, s.out1); changed = true; }
          if (s.out2 >= 0 && !hasBit(bits, s.out2)) { setBit(bits, s.out2); changed = true; }
        }
      }
      i += 1;
    }
  }
}

@unsafe
function setsEqual(a: usize, b: usize, words: i32): bool {
  let i: i32 = 0;
  while (i < words) {
    if (load<i32>(a + ((i * 4) as usize)) != load<i32>(b + ((i * 4) as usize))) return false;
    i += 1;
  }
  return true;
}

@unsafe
function setEmpty(a: usize, words: i32): bool {
  let i: i32 = 0;
  while (i < words) {
    if (load<i32>(a + ((i * 4) as usize)) != 0) return false;
    i += 1;
  }
  return true;
}

@unsafe
export function compileRegexToDfa(patPtr: usize, patLen: i32, tokKind: i32): usize {
  let bPtr: usize = alloc(24);
  let b: NfaBuilder = changetype<NfaBuilder>(bPtr);
  b.cap = 128;
  b.statesPtr = alloc(128 * 20);
  b.count = 0;
  b.patPtr = patPtr;
  b.patLen = patLen;
  b.pos = 0;

  let fragPtr: usize = parseAlt(bPtr);
  let frag: NfaFrag = changetype<NfaFrag>(fragPtr);
  let words: i32 = (b.count + 31) >> 5;
  if (words < 1) words = 1;

  let maxDfaStates: i32 = 64;
  let dfaSets: usize = alloc(maxDfaStates * words * 4);
  let transPtr: usize = alloc(maxDfaStates * 128 * 4);
  let acceptPtr: usize = alloc(maxDfaStates * 4);

  let s0: usize = dfaSets;
  let wi: i32 = 0;
  while (wi < words) { store<i32>(s0 + ((wi * 4) as usize), 0); wi += 1; }
  setBit(s0, frag.start);
  epsClosure(bPtr, s0, words);

  let stateCount: i32 = 1;
  let curState: i32 = 0;
  let tmpSet: usize = alloc(words * 4);

  while (curState < stateCount) {
    let curSet: usize = dfaSets + ((curState * words * 4) as usize);
    store<i32>(acceptPtr + ((curState * 4) as usize), hasBit(curSet, frag.end) ? tokKind : 0);

    let ch: i32 = 0;
    while (ch < 128) {
      wi = 0;
      while (wi < words) { store<i32>(tmpSet + ((wi * 4) as usize), 0); wi += 1; }
      let ni: i32 = 0;
      while (ni < b.count) {
        if (hasBit(curSet, ni)) {
          let ns: NfaState = nfaStatePtr(bPtr, ni);
          let matchChar: bool =
            (ns.kind == ch) ||
            (ns.kind == NFA_ANY && ch != 10) ||
            (ns.kind == NFA_RANGE && ch >= ns.lo && ch <= ns.hi);
          if (matchChar && ns.out1 >= 0) setBit(tmpSet, ns.out1);
        }
        ni += 1;
      }
      if (setEmpty(tmpSet, words)) {
        store<i32>(transPtr + (((curState * 128 + ch) * 4) as usize), -1);
      } else {
        epsClosure(bPtr, tmpSet, words);
        let found: i32 = -1;
        let si: i32 = 0;
        while (si < stateCount) {
          if (setsEqual(tmpSet, dfaSets + ((si * words * 4) as usize), words)) {
            found = si;
            break;
          }
          si += 1;
        }
        if (found < 0 && stateCount < maxDfaStates) {
          found = stateCount;
          let dst: usize = dfaSets + ((found * words * 4) as usize);
          wi = 0;
          while (wi < words) {
            store<i32>(dst + ((wi * 4) as usize), load<i32>(tmpSet + ((wi * 4) as usize)));
            wi += 1;
          }
          stateCount += 1;
        }
        store<i32>(transPtr + (((curState * 128 + ch) * 4) as usize), found);
      }
      ch += 1;
    }
    curState += 1;
  }

  let dPtr: usize = alloc(16);
  let dt: DfaTable = changetype<DfaTable>(dPtr);
  dt.transPtr = transPtr;
  dt.acceptPtr = acceptPtr;
  dt.stateCount = stateCount;
  return dPtr;
}

@unsafe
export function dfaMatch(dfaPtr: usize, srcPtr: usize, start: i32, srcLen: i32): i32 {
  let dt: DfaTable = changetype<DfaTable>(dfaPtr);
  let state: i32 = 0;
  let lastAcceptEnd: i32 = -1;
  if (load<i32>(dt.acceptPtr) != 0) lastAcceptEnd = start;
  let i: i32 = start;
  while (i < srcLen) {
    let ch: i32 = load<u8>(srcPtr + (i as usize)) as i32;
    if (ch < 0 || ch >= 128) break;
    let next: i32 = load<i32>(dt.transPtr + (((state * 128 + ch) * 4) as usize));
    if (next < 0) break;
    state = next;
    i += 1;
    if (load<i32>(dt.acceptPtr + ((state * 4) as usize)) != 0) {
      lastAcceptEnd = i;
    }
  }
  return lastAcceptEnd;
}
