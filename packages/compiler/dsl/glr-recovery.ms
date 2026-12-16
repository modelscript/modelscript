// SPDX-License-Identifier: AGPL-3.0-or-later
// Cost-ranked GLR Error Recovery & EOF Completion Engine
// Ported from packages/dsl/src/codegen/runtime/parser/{recovery-config,recovery,recovery-repair}.ts
import { scratchAlloc } from "../stage0/arena";
import { DslLexer, dslTokAt, DslTok, KwEntry, LEX_EOF, LEX_IDENT, LEX_KW_BASE, LEX_OP_BASE } from "./automata";
import {
  CST_ANON_LIST,
  CST_ERROR,
  CstArena,
  CstNode,
  cstAddChild,
  cstDetachCopy,
  cstKind,
  cstNewNode,
  cstNodePtr,
  cstSetField,
  cstSpliceOrAdd,
} from "./linear-cst";
import { glrActivePrecTable, glrIsPreferredSubtree, glrPruneStacksByPrec } from "./glr-disambig";

const ACT_ERR: i32 = 0;
const ACT_SHIFT: i32 = 1;
const ACT_REDUCE: i32 = 2;
const ACT_ACCEPT: i32 = 3;
const ACT_SPLIT: i32 = 4;

// Recovery configuration constants (ported from packages/dsl/src/codegen/runtime/parser/recovery-config.ts)
export const MAX_SUMMARY_DEPTH: i32 = 16;
export const MAX_LOCAL_EDITS: i32 = 2;
export const LOCAL_CONFIRM_SHIFTS: i32 = 3;
export const MAX_EOF_COMPLETIONS: i32 = 4;

const COST_INSERT_CLOSER: i32 = 80;
const COST_INSERT_IDENT: i32 = 95;
const COST_INSERT_BASE: i32 = 110;
const COST_INSERT_SEMI: i32 = 140;
const COST_INSERT_OPENER: i32 = 260;

const COST_DELETE_BASE: i32 = 110;
const COST_DELETE_BRACKET_PENALTY: i32 = 80;
const COST_SUBSTITUTE_BASE: i32 = 180;
const PENALTY_DELETE_NEWLINE_CROSS: i32 = 40;

export struct GlrTableView {
  numStates: i32;
  numTerms: i32;
  numNonTerms: i32;
  actionPtr: usize;
  gotoPtr: usize;
  ruleLhsPtr: usize;
  ruleLenPtr: usize;
  ruleKindPtr: usize;
  conflictPtr: usize;
}

export struct GlrStack {
  statesPtr: usize;
  nodesPtr: usize;
  depth: i32;
  cap: i32;
  next: usize;
  reduceCount: i32;
}

export struct GlrRecoveryResult {
  nextHead: usize;
  nextTokIdx: i32;
  errStart: i32;
  errEnd: i32;
  cost: i32;
  kind: i32; // 0 = none, 1 = delete, 2 = insert, 3 = substitute
}

@inline
@unsafe
function copyI32s(dst: usize, src: usize, count: i32): void {
  for (let i: i32 = 0; i < count; i++) {
    let off: usize = (i * 4) as usize;
    store<i32>(dst + off, load<i32>(src + off));
  }
}

export function newStack(cap: i32): usize {
  let c: i32 = cap > 16 ? cap : 64;
  let p: usize = scratchAlloc(sizeof(GlrStack));
  let s: GlrStack = changetype<GlrStack>(p);
  s.statesPtr = scratchAlloc(c * 4);
  s.nodesPtr = scratchAlloc(c * 4);
  s.depth = 0;
  s.cap = c;
  s.next = 0;
  s.reduceCount = 0;
  return p;
}

@unsafe
export function cloneStack(srcPtr: usize): usize {
  let src: GlrStack = changetype<GlrStack>(srcPtr);
  let dstPtr: usize = newStack(src.cap);
  let dst: GlrStack = changetype<GlrStack>(dstPtr);
  dst.depth = src.depth;
  dst.reduceCount = src.reduceCount;
  if (src.depth > 0) {
    copyI32s(dst.statesPtr, src.statesPtr, src.depth);
    copyI32s(dst.nodesPtr, src.nodesPtr, src.depth);
  }
  return dstPtr;
}

export function cloneStackList(head: usize, limit: i32): usize {
  let out: usize = 0;
  let cur: usize = head;
  let cnt: i32 = 0;
  while (cur != 0 && cnt < limit) {
    let cl: usize = cloneStack(cur);
    changetype<GlrStack>(cl).next = out;
    out = cl;
    cur = changetype<GlrStack>(cur).next;
    cnt += 1;
  }
  return out;
}

@unsafe
export function copyStackInto(srcPtr: usize, dstPtr: usize): void {
  let src: GlrStack = changetype<GlrStack>(srcPtr);
  let dst: GlrStack = changetype<GlrStack>(dstPtr);
  if (src.depth > dst.cap) {
    let nc: i32 = src.cap > src.depth ? src.cap : src.depth * 2;
    dst.statesPtr = scratchAlloc(nc * 4);
    dst.nodesPtr = scratchAlloc(nc * 4);
    dst.cap = nc;
  }
  dst.depth = src.depth;
  dst.reduceCount = src.reduceCount;
  dst.next = 0;
  if (src.depth > 0) {
    copyI32s(dst.statesPtr, src.statesPtr, src.depth);
    copyI32s(dst.nodesPtr, src.nodesPtr, src.depth);
  }
}

@unsafe
export function pushFrame(sPtr: usize, state: i32, nodeId: i32): void {
  let s: GlrStack = changetype<GlrStack>(sPtr);
  let idx: i32 = s.depth;
  if (idx >= s.cap) {
    let newCap: i32 = s.cap * 2;
    let ns: usize = scratchAlloc(newCap * 4);
    let nn: usize = scratchAlloc(newCap * 4);
    if (idx > 0) {
      copyI32s(ns, s.statesPtr, idx);
      copyI32s(nn, s.nodesPtr, idx);
    }
    s.statesPtr = ns;
    s.nodesPtr = nn;
    s.cap = newCap;
  }
  store<i32>(s.statesPtr + ((idx * 4) as usize), state);
  store<i32>(s.nodesPtr + ((idx * 4) as usize), nodeId);
  s.depth = idx + 1;
}

@unsafe
export function topState(sPtr: usize): i32 {
  let s: GlrStack = changetype<GlrStack>(sPtr);
  return load<i32>(s.statesPtr + (((s.depth - 1) * 4) as usize));
}

@unsafe
export function mapTokToTerm(tokKind: i32, termMapPtr: usize, termMapCount: i32): i32 {
  let i: i32 = 0;
  while (i < termMapCount) {
    if (load<i32>(termMapPtr + ((i * 4) as usize)) == tokKind) return i;
    i += 1;
  }
  return -1;
}

@unsafe
export function glrReduceOne(
  tbl: GlrTableView,
  arenaPtr: usize,
  sPtr: usize,
  prodId: i32,
  tokStart: i32,
  singleStack: bool
): void {
  let lhs: i32 = load<i32>(tbl.ruleLhsPtr + ((prodId * 4) as usize));
  let rlen: i32 = load<i32>(tbl.ruleLenPtr + ((prodId * 4) as usize));
  let rawKind: i32 = load<i32>(tbl.ruleKindPtr + ((prodId * 4) as usize));
  let isAnon: bool = (rawKind & 0x40000000) != 0;
  let fieldId: i32 = (rawKind >> 16) & 0x3fff;
  let rkind: i32 = rawKind & 0xffff;

  let s: GlrStack = changetype<GlrStack>(sPtr);
  let base: i32 = s.depth - rlen;
  let copyChildren: bool = !singleStack;
  let outNode: i32 = -1;

  if (isAnon) {
    if (rlen == 0) {
      outNode = -1;
    } else if (rlen == 1) {
      let cid: i32 = load<i32>(s.nodesPtr + ((base * 4) as usize));
      if (cid >= 0) {
        if (fieldId > 0) {
          outNode = copyChildren ? cstDetachCopy(arenaPtr, cid) : cid;
          if (changetype<CstNode>(cstNodePtr(arenaPtr, outNode)).fieldId < 0) {
            cstSetField(arenaPtr, outNode, fieldId);
          }
        } else {
          outNode = cid;
        }
      }
    } else {
      let nonEmpty: i32 = 0;
      let onlyId: i32 = -1;
      let i: i32 = 0;
      while (i < rlen) {
        let cid: i32 = load<i32>(s.nodesPtr + (((base + i) * 4) as usize));
        if (cid >= 0) {
          nonEmpty += 1;
          onlyId = cid;
        }
        i += 1;
      }
      if (nonEmpty == 1) {
        if (fieldId > 0) {
          outNode = copyChildren ? cstDetachCopy(arenaPtr, onlyId) : onlyId;
          if (changetype<CstNode>(cstNodePtr(arenaPtr, outNode)).fieldId < 0) {
            cstSetField(arenaPtr, outNode, fieldId);
          }
        } else {
          outNode = onlyId;
        }
      } else if (nonEmpty > 1) {
        outNode = cstNewNode(arenaPtr, CST_ANON_LIST, -1, -1);
        if (fieldId > 0) cstSetField(arenaPtr, outNode, fieldId);
        let j: i32 = 0;
        while (j < rlen) {
          let cid: i32 = load<i32>(s.nodesPtr + (((base + j) * 4) as usize));
          if (cid >= 0) cstSpliceOrAdd(arenaPtr, outNode, cid, copyChildren, -1);
          j += 1;
        }
      }
    }
  } else {
    outNode = cstNewNode(arenaPtr, rkind, -1, -1);
    if (fieldId > 0) cstSetField(arenaPtr, outNode, fieldId);
    let i: i32 = 0;
    while (i < rlen) {
      let cid: i32 = load<i32>(s.nodesPtr + (((base + i) * 4) as usize));
      if (cid >= 0) cstSpliceOrAdd(arenaPtr, outNode, cid, copyChildren, -1);
      i += 1;
    }
    let pn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, outNode));
    if (pn.start < 0) {
      pn.start = tokStart;
      pn.end = tokStart;
    }
  }

  s.depth = base;
  s.reduceCount += 1;
  let st: i32 = topState(sPtr);
  let nextSt: i32 = load<i32>(tbl.gotoPtr + (((st * tbl.numNonTerms + lhs) * 4) as usize));
  pushFrame(sPtr, nextSt, outNode);
}

@unsafe
function stepAction(
  tbl: GlrTableView,
  arenaPtr: usize,
  sPtr: usize,
  action: i32,
  tok: DslTok,
  nextHeadPtr: usize,
  reduceQueuePtr: usize
): i32 {
  let op: i32 = (action >> 24) & 0xff;
  let arg: i32 = action & 0xffffff;

  if (op == ACT_ACCEPT) {
    let s: GlrStack = changetype<GlrStack>(sPtr);
    return load<i32>(s.nodesPtr + (((s.depth - 1) * 4) as usize));
  }
  if (op == ACT_SHIFT) {
    let cur: usize = load<usize>(nextHeadPtr);
    let cnt: i32 = 0;
    let sNew: GlrStack = changetype<GlrStack>(sPtr);
    let newDepth: i32 = sNew.depth + 1;
    let prevSt: i32 = sNew.depth > 0 ? load<i32>(sNew.statesPtr + (((sNew.depth - 1) * 4) as usize)) : -1;
    while (cur != 0) {
      let cSt: GlrStack = changetype<GlrStack>(cur);
      if (cSt.depth == newDepth && topState(cur) == arg) {
        let sameStack: bool = true;
        let si: i32 = 0;
        while (si < newDepth - 1) {
          if (load<i32>(cSt.statesPtr + ((si * 4) as usize)) != load<i32>(sNew.statesPtr + ((si * 4) as usize))) {
            sameStack = false;
            break;
          }
          si += 1;
        }
        if (sameStack) {
          let topNodeNew: i32 = sNew.depth > 0 ? load<i32>(sNew.nodesPtr + (((sNew.depth - 1) * 4) as usize)) : -1;
          let topNodeCur: i32 = cSt.depth > 1 ? load<i32>(cSt.nodesPtr + (((cSt.depth - 2) * 4) as usize)) : -1;
          if (glrIsPreferredSubtree(arenaPtr, topNodeNew, topNodeCur, sNew.reduceCount, cSt.reduceCount, glrActivePrecTable())) {
            let leafWin: i32 = cstNewNode(arenaPtr, tok.kind, tok.start, tok.end);
            pushFrame(sPtr, arg, leafWin);
            let savedNext: usize = cSt.next;
            copyStackInto(sPtr, cur);
            cSt.next = savedNext;
          }
          return -2;
        }
      }
      cnt += 1;
      if (cnt >= 256) return -2;
      cur = cSt.next;
    }
    let leaf: i32 = cstNewNode(arenaPtr, tok.kind, tok.start, tok.end);
    pushFrame(sPtr, arg, leaf);
    let s: GlrStack = changetype<GlrStack>(sPtr);
    s.next = load<usize>(nextHeadPtr);
    store<usize>(nextHeadPtr, sPtr);
    return -2;
  }
  if (op == ACT_REDUCE) {
    glrReduceOne(tbl, arenaPtr, sPtr, arg, tok.start, false);
    let s: GlrStack = changetype<GlrStack>(sPtr);
    s.next = load<usize>(reduceQueuePtr);
    store<usize>(reduceQueuePtr, sPtr);
    return -2;
  }
  return -1;
}

@unsafe
export function glrStepToken(
  tblPtr: usize,
  arenaPtr: usize,
  startHead: usize,
  termIdx: i32,
  tok: DslTok,
  acceptedOut: ptr<i32>
): usize {
  let tbl: GlrTableView = changetype<GlrTableView>(tblPtr);
  acceptedOut[0] = -1;
  let reduceSteps: i32 = 0;

  // Pure-LR deterministic fast path: avoid stack cloning, queue allocs, and prec pruning
  if (startHead != 0 && changetype<GlrStack>(startHead).next == 0 && termIdx >= 0) {
    let sFast: GlrStack = changetype<GlrStack>(startHead);
    while (reduceSteps < 4096) {
      let st: i32 = load<i32>(sFast.statesPtr + (((sFast.depth - 1) * 4) as usize));
      let act: i32 = load<i32>(tbl.actionPtr + (((st * tbl.numTerms + termIdx) * 4) as usize));
      let op: i32 = (act >> 24) & 0xff;
      if (op == ACT_REDUCE) {
        glrReduceOne(tbl, arenaPtr, startHead, act & 0xffffff, tok.start, false);
        reduceSteps += 1;
        continue;
      }
      if (op == ACT_SHIFT) {
        let leaf: i32 = cstNewNode(arenaPtr, tok.kind, tok.start, tok.end);
        pushFrame(startHead, act & 0xffffff, leaf);
        sFast.next = 0;
        return startHead;
      }
      if (op == ACT_ACCEPT) {
        acceptedOut[0] = load<i32>(sFast.nodesPtr + (((sFast.depth - 1) * 4) as usize));
        return 0;
      }
      if (op == ACT_ERR) {
        return 0;
      }
      break;
    }
  }

  let nextHeadPtr: usize = scratchAlloc(8);
  store<usize>(nextHeadPtr, 0);
  let reduceHeadPtr: usize = scratchAlloc(8);
  store<usize>(reduceHeadPtr, startHead);

  while (load<usize>(reduceHeadPtr) != 0 && reduceSteps < 4096) {
    reduceSteps += 1;
    let sPtr: usize = load<usize>(reduceHeadPtr);
    let s: GlrStack = changetype<GlrStack>(sPtr);
    store<usize>(reduceHeadPtr, s.next);
    s.next = 0;

    if (termIdx < 0) continue;
    let st: i32 = topState(sPtr);
    let act: i32 = load<i32>(tbl.actionPtr + (((st * tbl.numTerms + termIdx) * 4) as usize));
    let op: i32 = (act >> 24) & 0xff;
    if (op == ACT_ERR) continue;

    if (op == ACT_SPLIT) {
      let cOff: i32 = act & 0xffffff;
      let cnt: i32 = load<i32>(tbl.conflictPtr + ((cOff * 4) as usize));
      let ci: i32 = 1;
      while (ci < cnt) {
        let subAct: i32 = load<i32>(tbl.conflictPtr + (((cOff + 1 + ci) * 4) as usize));
        let cloned: usize = cloneStack(sPtr);
        let res: i32 = stepAction(tbl, arenaPtr, cloned, subAct, tok, nextHeadPtr, reduceHeadPtr);
        if (res >= 0) acceptedOut[0] = res;
        ci += 1;
      }
      let firstAct: i32 = load<i32>(tbl.conflictPtr + (((cOff + 1) * 4) as usize));
      let res0: i32 = stepAction(tbl, arenaPtr, sPtr, firstAct, tok, nextHeadPtr, reduceHeadPtr);
      if (res0 >= 0) acceptedOut[0] = res0;
    } else {
      let res: i32 = stepAction(tbl, arenaPtr, sPtr, act, tok, nextHeadPtr, reduceHeadPtr);
      if (res >= 0) acceptedOut[0] = res;
    }
  }
  let nh: usize = load<usize>(nextHeadPtr);
  if (nh == 0 || changetype<GlrStack>(nh).next == 0) return nh;
  return glrPruneStacksByPrec(arenaPtr, nh, 64, 0);
}

function recIsCloserKind(kind: i32): bool {
  // ')' = 1041, ']' = 1093, '}' = 1125
  return kind == 1041 || kind == 1093 || kind == 1125;
}

function recIsOpenerKind(kind: i32): bool {
  // '(' = 1040, '[' = 1091, '{' = 1123
  return kind == 1040 || kind == 1091 || kind == 1123;
}

function recIsBracketKind(kind: i32): bool {
  return recIsCloserKind(kind) || recIsOpenerKind(kind);
}

function recInsertCost(kind: i32): i32 {
  if (recIsCloserKind(kind)) return COST_INSERT_CLOSER;
  if (kind == LEX_IDENT) return COST_INSERT_IDENT;
  if (kind == 1059) return COST_INSERT_SEMI; // ';'
  if (recIsOpenerKind(kind)) return COST_INSERT_OPENER;
  return COST_INSERT_BASE;
}

@unsafe
function recHasNewlineBetween(arenaPtr: usize, startPos: i32, endPos: i32): bool {
  let a: CstArena = changetype<CstArena>(arenaPtr);
  let s: i32 = startPos > 0 ? startPos : 0;
  let e: i32 = endPos < a.srcLen ? endPos : a.srcLen;
  for (let i: i32 = s; i < e; i++) {
    if ((load<u8>(a.srcPtr + (i as usize)) as i32) == 10) return true;
  }
  return false;
}

@unsafe
function recLineIndentAt(srcPtr: usize, pos: i32): i32 {
  let ls: i32 = pos;
  while (ls > 0 && (load<u8>(srcPtr + ((ls - 1) as usize)) as i32) != 10) {
    ls -= 1;
  }
  let ind: i32 = 0;
  let i: i32 = ls;
  while (i < pos) {
    let ch: i32 = load<u8>(srcPtr + (i as usize)) as i32;
    if (ch == 32) ind += 1;
    else if (ch == 9) ind += 4;
    else break;
    i += 1;
  }
  return ind;
}

@unsafe
function recIsDamerauDist1(aPtr: usize, aLen: i32, bPtr: usize, bLen: i32): bool {
  if (aLen < 2 || bLen < 2) return false;
  let diff: i32 = aLen - bLen;
  if (diff < -1 || diff > 1) return false;
  if (aLen == bLen) {
    let firstDiff: i32 = -1;
    let secondDiff: i32 = -1;
    for (let i: i32 = 0; i < aLen; i++) {
      if (load<u8>(aPtr + (i as usize)) != load<u8>(bPtr + (i as usize))) {
        if (firstDiff < 0) firstDiff = i;
        else if (secondDiff < 0) secondDiff = i;
        else return false;
      }
    }
    if (firstDiff < 0) return false;
    if (secondDiff < 0) return true; // 1 substitution
    return secondDiff == firstDiff + 1 &&
      load<u8>(aPtr + (firstDiff as usize)) == load<u8>(bPtr + (secondDiff as usize)) &&
      load<u8>(aPtr + (secondDiff as usize)) == load<u8>(bPtr + (firstDiff as usize));
  }
  let sPtr: usize = aLen < bLen ? aPtr : bPtr;
  let sLen: i32 = aLen < bLen ? aLen : bLen;
  let lPtr: usize = aLen < bLen ? bPtr : aPtr;
  let lLen: i32 = aLen < bLen ? bLen : aLen;
  let si: i32 = 0;
  let li: i32 = 0;
  let skipped: bool = false;
  while (si < sLen && li < lLen) {
    if (load<u8>(sPtr + (si as usize)) == load<u8>(lPtr + (li as usize))) {
      si += 1;
      li += 1;
    } else if (!skipped) {
      skipped = true;
      li += 1;
    } else {
      return false;
    }
  }
  return true;
}

@unsafe
function recKeywordTypoBonus(lexPtr: usize, tok: DslTok, candKind: i32): i32 {
  if (candKind < LEX_KW_BASE || candKind >= LEX_OP_BASE) return 0;
  if (tok.kind != LEX_IDENT) return 0;
  let lex: DslLexer = changetype<DslLexer>(lexPtr);
  let tokLen: i32 = tok.end - tok.start;
  let kwPtr: usize = lex.firstKw;
  while (kwPtr != 0) {
    let kw: KwEntry = changetype<KwEntry>(kwPtr);
    if (kw.kind == candKind) {
      if (recIsDamerauDist1(lex.srcPtr + (tok.start as usize), tokLen, kw.ptr, kw.len)) {
        return 120;
      }
      return 0;
    }
    kwPtr = kw.next;
  }
  return 0;
}

@unsafe
function recDeleteCost(arenaPtr: usize, lexPtr: usize, tok: DslTok, nextTok: DslTok): i32 {
  let a: CstArena = changetype<CstArena>(arenaPtr);
  let cost: i32 = COST_DELETE_BASE;
  if (recIsBracketKind(tok.kind)) cost += COST_DELETE_BRACKET_PENALTY;
  if (recHasNewlineBetween(arenaPtr, tok.end, nextTok.start)) {
    cost += PENALTY_DELETE_NEWLINE_CROSS;
    let curInd: i32 = recLineIndentAt(a.srcPtr, tok.start);
    let nextInd: i32 = recLineIndentAt(a.srcPtr, nextTok.start);
    if (nextInd <= curInd) cost += 60;
  }
  return cost;
}

@unsafe
function recHeadAllowsTerm(tbl: GlrTableView, head: usize, termIdx: i32): bool {
  if (termIdx < 0) return false;
  let sc: usize = head;
  while (sc != 0) {
    let st: i32 = topState(sc);
    let act: i32 = load<i32>(tbl.actionPtr + (((st * tbl.numTerms + termIdx) * 4) as usize));
    if (((act >> 24) & 0xff) != ACT_ERR) return true;
    sc = changetype<GlrStack>(sc).next;
  }
  return false;
}

// Ported from confirmTwoTokenLookahead (packages/dsl/src/codegen/runtime/parser/recovery.ts)
@unsafe
export function glrConfirmLookahead(
  tblPtr: usize,
  arenaPtr: usize,
  head: usize,
  lexPtr: usize,
  startTokIdx: i32,
  termMapPtr: usize,
  termMapCount: i32,
  maxShifts: i32
): i32 {
  let tbl: GlrTableView = changetype<GlrTableView>(tblPtr);
  let a: CstArena = changetype<CstArena>(arenaPtr);
  let savedNodes: i32 = a.nodeCount;
  let acc: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  let curHead: usize = cloneStackList(head, 4);
  let shifts: i32 = 0;

  while (shifts < maxShifts && curHead != 0) {
    let t: DslTok = changetype<DslTok>(dslTokAt(lexPtr, startTokIdx + shifts));
    let tIdx: i32 = mapTokToTerm(t.kind, termMapPtr, termMapCount);
    if (tIdx < 0) break;
    let nextH: usize = glrStepToken(tblPtr, arenaPtr, curHead, tIdx, t, acc);
    if (acc[0] >= 0) {
      shifts = maxShifts;
      break;
    }
    if (nextH == 0) break;
    shifts += 1;
    if (t.kind == LEX_EOF) break;
    curHead = nextH;
  }

  a.nodeCount = savedNodes;
  return shifts;
}

@unsafe
export function glrRecoverLocal(
  tblPtr: usize,
  arenaPtr: usize,
  savedHead: usize,
  lexPtr: usize,
  tokIdx: i32,
  termMapPtr: usize,
  termMapCount: i32,
  outPtr: usize
): void {
  let out: GlrRecoveryResult = changetype<GlrRecoveryResult>(outPtr);
  out.nextHead = 0;
  out.nextTokIdx = tokIdx;
  out.errStart = 0;
  out.errEnd = 0;
  out.cost = 0x3fffffff;
  out.kind = 0;

  let tbl: GlrTableView = changetype<GlrTableView>(tblPtr);
  let a: CstArena = changetype<CstArena>(arenaPtr);
  let savedNodeCount: i32 = a.nodeCount;

  let tok: DslTok = changetype<DslTok>(dslTokAt(lexPtr, tokIdx));
  let curTermIdx: i32 = mapTokToTerm(tok.kind, termMapPtr, termMapCount);
  let nextTok: DslTok = changetype<DslTok>(dslTokAt(lexPtr, tokIdx + 1));

  let bestScore: i32 = 0x3fffffff;
  let bestKind: i32 = 0;
  let bestTerm: i32 = -1;
  let bestTerm2: i32 = -1;

  // 1. Candidate: single-token deletion (skip tok, confirm tokens[tokIdx + 1 ..])
  let delConf: i32 = glrConfirmLookahead(
    tblPtr, arenaPtr, savedHead, lexPtr, tokIdx + 1, termMapPtr, termMapCount, LOCAL_CONFIRM_SHIFTS
  );
  if (delConf >= 1) {
    let dCost: i32 = recDeleteCost(arenaPtr, lexPtr, tok, nextTok);
    let dScore: i32 = dCost - delConf * 150;
    bestScore = dScore;
    bestKind = 1;
    out.cost = dCost;
  }

  // 2. Candidate: single-token insertion (insert legal term, confirm tokens[tokIdx ..])
  // 3. Candidate: single-token substitution (replace tok with legal term, confirm tokens[tokIdx + 1 ..])
  let synTokPtr: usize = scratchAlloc(sizeof(DslTok));
  let synTok: DslTok = changetype<DslTok>(synTokPtr);
  let insAcc: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  let limit: i32 = tbl.numTerms < termMapCount ? tbl.numTerms : termMapCount;

  for (let candTerm: i32 = 0; candTerm < limit; candTerm++) {
    let candKind: i32 = load<i32>(termMapPtr + ((candTerm * 4) as usize));
    if (candKind == LEX_EOF || candTerm == curTermIdx) continue;
    if (!recHeadAllowsTerm(tbl, savedHead, candTerm)) continue;

    // Probe insertion
    synTok.kind = candKind;
    synTok.start = tok.start;
    synTok.end = tok.start;
    let probeNodes: i32 = a.nodeCount;
    let clonedForIns: usize = cloneStackList(savedHead, 4);
    let insNext: usize = glrStepToken(tblPtr, arenaPtr, clonedForIns, candTerm, synTok, insAcc);
    if (insNext != 0) {
      let insConf: i32 = glrConfirmLookahead(
        tblPtr, arenaPtr, insNext, lexPtr, tokIdx, termMapPtr, termMapCount, LOCAL_CONFIRM_SHIFTS
      );
      if (insConf >= 1) {
        let iCost: i32 = recInsertCost(candKind);
        let iScore: i32 = iCost - insConf * 150;
        if (iScore < bestScore) {
          bestScore = iScore;
          bestKind = 2;
          bestTerm = candTerm;
          out.cost = iCost;
        }
      }

      // Probe substitution (same synthetic token step, confirm from tokIdx + 1)
      let subConf: i32 = glrConfirmLookahead(
        tblPtr, arenaPtr, insNext, lexPtr, tokIdx + 1, termMapPtr, termMapCount, LOCAL_CONFIRM_SHIFTS
      );
      if (subConf >= 1) {
        let sCost: i32 = COST_SUBSTITUTE_BASE + (recInsertCost(candKind) - 100) - recKeywordTypoBonus(lexPtr, tok, candKind);
        if (recIsBracketKind(tok.kind) && !recIsBracketKind(candKind)) sCost += COST_DELETE_BRACKET_PENALTY;
        let sScore: i32 = sCost - subConf * 150;
        if (sScore < bestScore) {
          bestScore = sScore;
          bestKind = 3;
          bestTerm = candTerm;
          out.cost = sCost;
        }
      }
    }
    a.nodeCount = probeNodes;
  }

  // 4. Candidate: bounded Local A* multi-edit search (insert/delete/substitute/shift up to 3 edits)
  if (bestKind == 0) {
    let maxNodes: i32 = 48;
    let maxEdits: i32 = 3;
    let qHeads: ptr<usize> = scratchAlloc(maxNodes * 8) as ptr<usize>;
    let qTokIdx: ptr<i32> = scratchAlloc(maxNodes * 4) as ptr<i32>;
    let qEdits: ptr<i32> = scratchAlloc(maxNodes * 4) as ptr<i32>;
    let qShifts: ptr<i32> = scratchAlloc(maxNodes * 4) as ptr<i32>;
    let qCost: ptr<i32> = scratchAlloc(maxNodes * 4) as ptr<i32>;
    let qUsed: ptr<i32> = scratchAlloc(maxNodes * 4) as ptr<i32>;
    let qCnt: i32 = 1;
    qHeads[0] = cloneStackList(savedHead, 2);
    qTokIdx[0] = tokIdx;
    qEdits[0] = 0;
    qShifts[0] = 0;
    qCost[0] = 0;
    qUsed[0] = 0;

    let winNode: i32 = -1;
    for (let exp: i32 = 0; exp < maxNodes; exp++) {
      let bestN: i32 = -1;
      let bestC: i32 = 0x3fffffff;
      for (let ni: i32 = 0; ni < qCnt; ni++) {
        if (qUsed[ni] == 0 && qCost[ni] < bestC) {
          bestC = qCost[ni];
          bestN = ni;
        }
      }
      if (bestN < 0) break;
      qUsed[bestN] = 1;

      let nHead: usize = qHeads[bestN];
      let nTokIdx: i32 = qTokIdx[bestN];
      let nEdits: i32 = qEdits[bestN];
      let nShifts: i32 = qShifts[bestN];
      let nCost: i32 = qCost[bestN];

      if (nEdits > 0 && nShifts >= 2) {
        winNode = bestN;
        break;
      }

      let curT: DslTok = changetype<DslTok>(dslTokAt(lexPtr, nTokIdx));
      let curTIdx: i32 = mapTokToTerm(curT.kind, termMapPtr, termMapCount);

      // 4a. Clean shift on curT
      if (curTIdx >= 0) {
        let shH: usize = glrStepToken(tblPtr, arenaPtr, cloneStackList(nHead, 2), curTIdx, curT, insAcc);
        if (insAcc[0] >= 0 && nEdits > 0) {
          winNode = bestN;
          break;
        }
        if (shH != 0) {
          if (nEdits > 0 && (nShifts + 1 >= 2 || curT.kind == LEX_EOF)) {
            qHeads[bestN] = shH;
            qTokIdx[bestN] = curT.kind == LEX_EOF ? nTokIdx : (nTokIdx + 1);
            winNode = bestN;
            break;
          }
          if (qCnt < maxNodes) {
            qHeads[qCnt] = shH;
            qTokIdx[qCnt] = curT.kind == LEX_EOF ? nTokIdx : (nTokIdx + 1);
            qEdits[qCnt] = nEdits;
            qShifts[qCnt] = nShifts + 1;
            qCost[qCnt] = nCost;
            qUsed[qCnt] = 0;
            qCnt += 1;
          }
        }
      }

      if (nEdits >= maxEdits || curT.kind == LEX_EOF) continue;

      // 4b. Delete curT
      if (qCnt < maxNodes) {
        let nxtT: DslTok = changetype<DslTok>(dslTokAt(lexPtr, nTokIdx + 1));
        let dC: i32 = recDeleteCost(arenaPtr, lexPtr, curT, nxtT);
        qHeads[qCnt] = cloneStackList(nHead, 2);
        qTokIdx[qCnt] = nTokIdx + 1;
        qEdits[qCnt] = nEdits + 1;
        qShifts[qCnt] = 0;
        qCost[qCnt] = nCost + dC;
        qUsed[qCnt] = 0;
        qCnt += 1;
      }

      // 4c. Insert legal term at nTokIdx
      for (let ct: i32 = 0; ct < limit && qCnt < maxNodes; ct++) {
        let ck: i32 = load<i32>(termMapPtr + ((ct * 4) as usize));
        if (ck == LEX_EOF || ct == curTIdx) continue;
        if (!recHeadAllowsTerm(tbl, nHead, ct)) continue;
        synTok.kind = ck;
        synTok.start = curT.start;
        synTok.end = curT.start;
        let ih: usize = glrStepToken(tblPtr, arenaPtr, cloneStackList(nHead, 2), ct, synTok, insAcc);
        if (ih != 0) {
          qHeads[qCnt] = ih;
          qTokIdx[qCnt] = nTokIdx;
          qEdits[qCnt] = nEdits + 1;
          qShifts[qCnt] = 0;
          qCost[qCnt] = nCost + recInsertCost(ck);
          qUsed[qCnt] = 0;
          qCnt += 1;
        }
      }
    }

    if (winNode >= 0) {
      out.kind = 4;
      out.errStart = tok.start;
      out.errEnd = tok.end;
      out.cost = qCost[winNode];
      out.nextHead = qHeads[winNode];
      out.nextTokIdx = qTokIdx[winNode];
      return;
    }
  }

  a.nodeCount = savedNodeCount;
  if (bestKind == 0) return;

  out.kind = bestKind;
  out.errStart = tok.start;
  out.errEnd = tok.end;

  if (bestKind == 1) {
    out.nextHead = cloneStackList(savedHead, 4);
    out.nextTokIdx = tokIdx + 1;
    return;
  }

  let winKind: i32 = load<i32>(termMapPtr + ((bestTerm * 4) as usize));
  synTok.kind = winKind;
  synTok.start = bestKind == 3 ? tok.start : tok.start;
  synTok.end = bestKind == 3 ? tok.end : tok.start;
  let winHead: usize = glrStepToken(tblPtr, arenaPtr, cloneStackList(savedHead, 4), bestTerm, synTok, insAcc);
  out.nextHead = winHead;
  out.nextTokIdx = bestKind == 3 ? tokIdx + 1 : tokIdx;
}

// EOF completion: close unclosed delimiters/blocks at LEX_EOF (ported from recovery-repair.ts)
@unsafe
export function glrCompleteAtEof(
  tblPtr: usize,
  arenaPtr: usize,
  savedHead: usize,
  termMapPtr: usize,
  termMapCount: i32,
  eofTok: DslTok
): i32 {
  let tbl: GlrTableView = changetype<GlrTableView>(tblPtr);
  let eofTermIdx: i32 = mapTokToTerm(LEX_EOF, termMapPtr, termMapCount);
  if (savedHead == 0 || eofTermIdx < 0) return -1;

  let curHead: usize = cloneStackList(savedHead, 4);
  let accOut: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  let synTokPtr: usize = scratchAlloc(sizeof(DslTok));
  let synTok: DslTok = changetype<DslTok>(synTokPtr);
  synTok.start = eofTok.start;
  synTok.end = eofTok.start;

  let limit: i32 = tbl.numTerms < termMapCount ? tbl.numTerms : termMapCount;
  let step: i32 = 0;
  while (step < MAX_EOF_COMPLETIONS && curHead != 0) {
    step += 1;
    // Try preferred EOF closers first: '}', ')', ']', ';'
    let chosenTerm: i32 = -1;
    let bestCost: i32 = 0x3fffffff;
    for (let candTerm: i32 = 0; candTerm < limit; candTerm++) {
      let candKind: i32 = load<i32>(termMapPtr + ((candTerm * 4) as usize));
      if (candKind == LEX_EOF) continue;
      if (!recHeadAllowsTerm(tbl, curHead, candTerm)) continue;
      let c: i32 = candKind == 1125 ? 10 : (candKind == 1041 ? 20 : (candKind == 1059 ? 30 : (candKind == 1093 ? 40 : 100)));
      if (c < bestCost) {
        bestCost = c;
        chosenTerm = candTerm;
      }
    }
    if (chosenTerm < 0) break;

    synTok.kind = load<i32>(termMapPtr + ((chosenTerm * 4) as usize));
    curHead = glrStepToken(tblPtr, arenaPtr, curHead, chosenTerm, synTok, accOut);
    if (curHead == 0) break;

    let probeEof: usize = cloneStackList(curHead, 4);
    let afterEof1: usize = glrStepToken(tblPtr, arenaPtr, probeEof, eofTermIdx, eofTok, accOut);
    if (accOut[0] >= 0) return accOut[0];
    if (afterEof1 != 0) {
      glrStepToken(tblPtr, arenaPtr, afterEof1, eofTermIdx, eofTok, accOut);
      if (accOut[0] >= 0) return accOut[0];
    }
  }
  return -1;
}

// Bounded stack-summary ancestor unwinding: pops frames to nearest ancestor that can act on upcoming tokens
// and wraps popped CST subtrees inside a CST_ERROR node so outer structure is preserved.
@unsafe
export function glrRecoverUnwind(
  tblPtr: usize,
  arenaPtr: usize,
  savedHead: usize,
  lexPtr: usize,
  tokIdx: i32,
  termMapPtr: usize,
  termMapCount: i32,
  outPtr: usize
): bool {
  let out: GlrRecoveryResult = changetype<GlrRecoveryResult>(outPtr);
  if (savedHead == 0) return false;
  let tbl: GlrTableView = changetype<GlrTableView>(tblPtr);
  let st: GlrStack = changetype<GlrStack>(savedHead);

  for (let skip: i32 = 0; skip <= 2; skip++) {
    let t: DslTok = changetype<DslTok>(dslTokAt(lexPtr, tokIdx + skip));
    let tIdx: i32 = mapTokToTerm(t.kind, termMapPtr, termMapCount);
    if (tIdx < 0) continue;
    for (let d: i32 = st.depth - 1; d >= 1; d--) {
      let fState: i32 = load<i32>(st.statesPtr + ((d * 4) as usize));
      let act: i32 = load<i32>(tbl.actionPtr + (((fState * tbl.numTerms + tIdx) * 4) as usize));
      if (((act >> 24) & 0xff) != ACT_ERR) {
        let firstTok: DslTok = changetype<DslTok>(dslTokAt(lexPtr, tokIdx));
        let errNode: i32 = cstNewNode(arenaPtr, CST_ERROR, firstTok.start, t.start > firstTok.start ? t.start : firstTok.end);
        for (let pi: i32 = d + 1; pi < st.depth; pi++) {
          let popNid: i32 = load<i32>(st.nodesPtr + ((pi * 4) as usize));
          if (popNid >= 0) cstAddChild(arenaPtr, errNode, cstDetachCopy(arenaPtr, popNid));
        }
        st.depth = d + 1;
        out.nextHead = savedHead;
        out.nextTokIdx = tokIdx + skip;
        out.errStart = firstTok.start;
        out.errEnd = firstTok.end;
        return true;
      }
    }
    if (t.kind == LEX_EOF) break;
  }
  return false;
}
