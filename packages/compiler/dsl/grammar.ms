// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 2: Grammar Combinators & Linear-CST Parser Engine in ModelScript (.ms)
import { alloc } from "../stage0/arena";
import { DslTok, dslTokAt } from "./automata";
import { cstAddChild, cstNewNode } from "./linear-cst";

export const RK_TOK: i32 = 1;
export const RK_SEQ: i32 = 2;
export const RK_ALT: i32 = 3;
export const RK_MANY: i32 = 4;
export const RK_OPT: i32 = 5;
export const RK_NODE: i32 = 6;
export const RK_REF: i32 = 7;
export const RK_REPEAT1: i32 = 8;
export const RK_FIELD: i32 = 9;
export const RK_BLANK: i32 = 10;

export struct Rule {
  kind: i32;
  arg0: i32; // token kind, node kind, or ref rule id
  left: usize;
  right: usize;
}

export struct Grammar {
  rulesPtr: usize; // array of Rule* (usize)
  ruleCount: i32;
  ruleCap: i32;
}

export struct ParseState {
  gramPtr: usize;
  lexPtr: usize;
  arenaPtr: usize;
  pos: i32;
}

export function newGrammar(cap: i32): usize {
  let c: i32 = cap > 16 ? cap : 64;
  let gPtr: usize = alloc(16);
  let g: Grammar = changetype<Grammar>(gPtr);
  g.rulesPtr = alloc(c * 4);
  g.ruleCount = 0;
  g.ruleCap = c;
  return gPtr;
}

@unsafe
export function defRule(gramPtr: usize, id: i32, rulePtr: usize): void {
  let g: Grammar = changetype<Grammar>(gramPtr);
  if (id >= g.ruleCount) g.ruleCount = id + 1;
  store<i32>(g.rulesPtr + ((id * 4) as usize), rulePtr as i32);
}

function mkRule(kind: i32, arg0: i32, left: usize, right: usize): usize {
  let p: usize = alloc(16);
  let r: Rule = changetype<Rule>(p);
  r.kind = kind;
  r.arg0 = arg0;
  r.left = left;
  r.right = right;
  return p;
}

export function rTok(tokKind: i32): usize { return mkRule(RK_TOK, tokKind, 0, 0); }
export function rSeq(a: usize, b: usize): usize { return mkRule(RK_SEQ, 0, a, b); }
export function rAlt(a: usize, b: usize): usize { return mkRule(RK_ALT, 0, a, b); }
export function rMany(a: usize): usize { return mkRule(RK_MANY, 0, a, 0); }
export function rOpt(a: usize): usize { return mkRule(RK_OPT, 0, a, 0); }
export function rNode(nodeKind: i32, inner: usize): usize { return mkRule(RK_NODE, nodeKind, inner, 0); }
export function rRef(ruleId: i32): usize { return mkRule(RK_REF, ruleId, 0, 0); }
export function rRepeat1(a: usize): usize { return mkRule(RK_REPEAT1, 0, a, 0); }
export function rField(fieldId: i32, inner: usize): usize { return mkRule(RK_FIELD, fieldId, inner, 0); }
export function rBlank(): usize { return mkRule(RK_BLANK, 0, 0, 0); }

@unsafe
function parseRuleInto(stPtr: usize, rulePtr: usize, parentId: i32): bool {
  if (rulePtr == 0) return true;
  let st: ParseState = changetype<ParseState>(stPtr);
  let r: Rule = changetype<Rule>(rulePtr);
  let k: i32 = r.kind;

  if (k == RK_TOK) {
    let t: DslTok = changetype<DslTok>(dslTokAt(st.lexPtr, st.pos));
    if (t.kind != r.arg0) return false;
    let leafId: i32 = cstNewNode(st.arenaPtr, t.kind, t.start, t.end);
    if (parentId >= 0) cstAddChild(st.arenaPtr, parentId, leafId);
    st.pos += 1;
    return true;
  }
  if (k == RK_SEQ) {
    let saved: i32 = st.pos;
    if (!parseRuleInto(stPtr, r.left, parentId)) {
      st.pos = saved;
      return false;
    }
    if (!parseRuleInto(stPtr, r.right, parentId)) {
      st.pos = saved;
      return false;
    }
    return true;
  }
  if (k == RK_ALT) {
    let saved: i32 = st.pos;
    if (parseRuleInto(stPtr, r.left, parentId)) return true;
    st.pos = saved;
    return parseRuleInto(stPtr, r.right, parentId);
  }
  if (k == RK_MANY) {
    while (true) {
      let before: i32 = st.pos;
      if (!parseRuleInto(stPtr, r.left, parentId) || st.pos == before) break;
    }
    return true;
  }
  if (k == RK_REPEAT1) {
    if (!parseRuleInto(stPtr, r.left, parentId)) return false;
    while (true) {
      let before: i32 = st.pos;
      if (!parseRuleInto(stPtr, r.left, parentId) || st.pos == before) break;
    }
    return true;
  }
  if (k == RK_OPT) {
    let saved: i32 = st.pos;
    if (!parseRuleInto(stPtr, r.left, parentId)) st.pos = saved;
    return true;
  }
  if (k == RK_FIELD) {
    return parseRuleInto(stPtr, r.left, parentId);
  }
  if (k == RK_BLANK) {
    return true;
  }
  if (k == RK_NODE) {
    let t0: DslTok = changetype<DslTok>(dslTokAt(st.lexPtr, st.pos));
    let nid: i32 = cstNewNode(st.arenaPtr, r.arg0, t0.start, t0.start);
    let saved: i32 = st.pos;
    if (!parseRuleInto(stPtr, r.left, nid)) {
      st.pos = saved;
      return false;
    }
    if (parentId >= 0) cstAddChild(st.arenaPtr, parentId, nid);
    return true;
  }
  if (k == RK_REF) {
    let g: Grammar = changetype<Grammar>(st.gramPtr);
    let target: usize = load<i32>(g.rulesPtr + ((r.arg0 * 4) as usize)) as usize;
    return parseRuleInto(stPtr, target, parentId);
  }
  return false;
}

@unsafe
export function dslParse(gramPtr: usize, rootRuleId: i32, lexPtr: usize, arenaPtr: usize): i32 {
  let stPtr: usize = alloc(16);
  let st: ParseState = changetype<ParseState>(stPtr);
  st.gramPtr = gramPtr;
  st.lexPtr = lexPtr;
  st.arenaPtr = arenaPtr;
  st.pos = 0;

  let rootId: i32 = cstNewNode(arenaPtr, 1, 0, 0);
  let g: Grammar = changetype<Grammar>(gramPtr);
  let rootRule: usize = load<i32>(g.rulesPtr + ((rootRuleId * 4) as usize)) as usize;
  if (!parseRuleInto(stPtr, rootRule, rootId)) return -1;
  return rootId;
}
