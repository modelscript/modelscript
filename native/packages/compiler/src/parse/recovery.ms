// SPDX-License-Identifier: AGPL-3.0-or-later
// Cost-ranked GLR Error Recovery & EOF Completion Engine
// Ported from packages/dsl/src/codegen/runtime/parser/{recovery-config,recovery,recovery-repair}.ts
import { scratchAlloc } from "@modelscript/std/mem/arena";
import { StringView } from "@modelscript/std/text/string-view";
import {
  DslLexer,
  Token,
  KeywordEntry,
  LEX_EOF,
  LEX_IDENT,
  LEX_KW_BASE,
  LEX_OP_BASE,
} from "./lexer";
import {
  CST_ANON_LIST,
  CST_ERROR,
  CstArena,
  CstNode,
} from "./cst";
import { glrActivePrecTable, glrIsPreferredSubtree, glrPruneStacksByPrec } from "./disambig";

export enum GlrAction {
  Err = 0,
  Shift = 1,
  Reduce = 2,
  Accept = 3,
  Split = 4,
}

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

export class GlrStack {
  statesPtr: usize;
  nodesPtr: usize;
  depth: i32;
  cap: i32;
  next: usize;
  reduceCount: i32;

  @alloc(ManualScratch)
  constructor(cap: i32) {
    let c = cap if cap > 8 else 64;
    this.statesPtr = scratchAlloc(c * 4);
    this.nodesPtr = scratchAlloc(c * 4);
    this.depth = 0;
    this.cap = c;
    this.next = 0;
    this.reduceCount = 0;
  }

  @alloc(ManualScratch)
  pushFrame(state: i32, nodeId: i32): void {
    let idx = this.depth;
    if (idx >= this.cap) {
      let newCap = this.cap * 2;
      let ns = scratchAlloc(newCap * 4);
      let nn = scratchAlloc(newCap * 4);
      if (idx > 0) {
        copyI32s(ns, this.statesPtr, idx);
        copyI32s(nn, this.nodesPtr, idx);
      }
      this.statesPtr = ns;
      this.nodesPtr = nn;
      this.cap = newCap;
    }
    (this.statesPtr as i32*)[idx] = state;
    (this.nodesPtr as i32*)[idx] = nodeId;
    this.depth = idx + 1;
  }

  topState(): i32 {
    return (this.statesPtr as i32*)[this.depth - 1];
  }

  @alloc(ManualScratch)
  copyInto(dst: GlrStack): void {
    if (this.depth > dst.cap) {
      let nc = this.cap if this.cap > this.depth else this.depth * 2;
      dst.statesPtr = scratchAlloc(nc * 4);
      dst.nodesPtr = scratchAlloc(nc * 4);
      dst.cap = nc;
    }
    dst.depth = this.depth;
    dst.reduceCount = this.reduceCount;
    dst.next = 0;
    if (this.depth > 0) {
      copyI32s(dst.statesPtr, this.statesPtr, this.depth);
      copyI32s(dst.nodesPtr, this.nodesPtr, this.depth);
    }
  }

  clone(): GlrStack {
    let dst = newStack(this.cap) as GlrStack;
    dst.depth = this.depth;
    dst.reduceCount = this.reduceCount;
    if (this.depth > 0) {
      copyI32s(dst.statesPtr, this.statesPtr, this.depth);
      copyI32s(dst.nodesPtr, this.nodesPtr, this.depth);
    }
    return dst;
  }
}

export enum RecoveryKind {
  None = 0,
  Delete = 1,
  Insert = 2,
  Substitute = 3,
  Multi = 4,
}

export class GlrRecoveryResult {
  nextHead: usize;
  nextTokIdx: i32;
  errStart: i32;
  errEnd: i32;
  cost: i32;
  kind: i32;
}

@inline
export function copyI32s(dst: usize, src: usize, count: i32): void {
  let d = dst as i32*;
  let s = src as i32*;
  for (let i = 0; i < count; i++) {
    d[i] = s[i];
  }
}

@alloc(ManualScratch)
export function newStack(cap: i32): usize {
  let c = cap if cap > 16 else 64;
  let p = scratchAlloc(sizeof(GlrStack));
  let s = p as GlrStack;
  s.statesPtr = scratchAlloc(c * 4);
  s.nodesPtr = scratchAlloc(c * 4);
  s.depth = 0;
  s.cap = c;
  s.next = 0;
  s.reduceCount = 0;
  return p;
}

export function cloneStack(srcPtr: usize): usize {
  return ((srcPtr as GlrStack).clone()) as usize;
}

export function cloneStackList(head: usize, limit: i32): usize {
  let out: usize = 0;
  let cur = head;
  let cnt = 0;
  while (cur != 0 && cnt < limit) {
    let cl = (cur as GlrStack).clone();
    cl.next = out;
    out = cl as usize;
    cur = (cur as GlrStack).next;
    cnt += 1;
  }
  return out;
}

export function copyStackInto(srcPtr: usize, dstPtr: usize): void {
  (srcPtr as GlrStack).copyInto(dstPtr as GlrStack);
}

export function pushFrame(sPtr: usize, state: i32, nodeId: i32): void {
  (sPtr as GlrStack).pushFrame(state, nodeId);
}

function topState(sPtr: usize): i32 {
  return (sPtr as GlrStack).topState();
}

export function mapTokToTerm(tokKind: i32, termMapPtr: usize, termMapCount: i32): i32 {
  let i = 0;
  while (i < termMapCount) {
    if ((termMapPtr as i32*)[i ] == tokKind) return i;
    i += 1;
  }
  return -1;
}

function glrReduceOne(
  tbl: GlrTableView,
  arenaPtr: CstArena,
  sPtr: usize,
  prodId: i32,
  tokStart: i32,
  singleStack: bool
): void {
  let lhs = (tbl.ruleLhsPtr as i32*)[prodId ];
  let rlen = (tbl.ruleLenPtr as i32*)[prodId ];
  let rawKind = (tbl.ruleKindPtr as i32*)[prodId ];
  let isAnon = (rawKind & 0x40000000) != 0;
  let fieldId = (rawKind >> 16) & 0x3fff;
  let rkind = rawKind & 0xffff;

  let s = sPtr as GlrStack;
  let base = s.depth - rlen;
  let copyChildren = !singleStack;
  let outNode = -1;

  if (isAnon) {
    if (rlen == 0) {
      outNode = -1;
    } else if (rlen == 1) {
      let cid = (s.nodesPtr as i32*)[base ];
      if (cid >= 0) {
        if (fieldId > 0) {
          outNode = arenaPtr.detachCopy(cid) if copyChildren else cid;
          if ((arenaPtr.nodePtr(outNode) as CstNode).fieldId < 0) {
            arenaPtr.setField(outNode, fieldId);
          }
        } else {
          outNode = cid;
        }
      }
    } else {
      let nonEmpty = 0;
      let onlyId = -1;
      let i = 0;
      while (i < rlen) {
        let cid = (s.nodesPtr as i32*)[base + i];
        if (cid >= 0) {
          nonEmpty += 1;
          onlyId = cid;
        }
        i += 1;
      }
      if (nonEmpty == 1) {
        if (fieldId > 0) {
          outNode = arenaPtr.detachCopy(onlyId) if copyChildren else onlyId;
          if ((arenaPtr.nodePtr(outNode) as CstNode).fieldId < 0) {
            arenaPtr.setField(outNode, fieldId);
          }
        } else {
          outNode = onlyId;
        }
      } else if (nonEmpty > 1) {
        outNode = arenaPtr.newNode(CST_ANON_LIST, -1, -1);
        if (fieldId > 0) arenaPtr.setField(outNode, fieldId);
        let j = 0;
        while (j < rlen) {
          let cid = (s.nodesPtr as i32*)[base + j];
          if (cid >= 0) arenaPtr.spliceOrAdd(outNode, cid, copyChildren, -1);
          j += 1;
        }
      }
    }
  } else {
    outNode = arenaPtr.newNode(rkind, -1, -1);
    if (fieldId > 0) arenaPtr.setField(outNode, fieldId);
    let i = 0;
    while (i < rlen) {
      let cid = (s.nodesPtr as i32*)[base + i];
      if (cid >= 0) arenaPtr.spliceOrAdd(outNode, cid, copyChildren, -1);
      i += 1;
    }
    let pn = arenaPtr.nodePtr(outNode) as CstNode;
    if (pn.start < 0) {
      pn.start = tokStart;
      pn.end = tokStart;
    }
  }

  s.depth = base;
  s.reduceCount += 1;
  let st = topState(sPtr);
  let nextSt = (tbl.gotoPtr as i32*)[st * tbl.numNonTerms + lhs];
  pushFrame(sPtr, nextSt, outNode);
}

function stepAction(
  tbl: GlrTableView,
  arenaPtr: CstArena,
  sPtr: usize,
  action: i32,
  tok: Token,
  nextHeadPtr: usize*,
  reduceQueuePtr: usize*
): i32 {
  let op = (action >> 24) & 0xff;
  let arg = action & 0xffffff;

  if (op == GlrAction.Accept) {
    let s = sPtr as GlrStack;
    return (s.nodesPtr as i32*)[s.depth - 1];
  }
  if (op == GlrAction.Shift) {
    let cur = nextHeadPtr[0];
    let cnt = 0;
    let sNew = sPtr as GlrStack;
    let newDepth = sNew.depth + 1;
    let prevSt = (sNew.statesPtr as i32*)[sNew.depth - 1] if sNew.depth > 0 else -1;
    while (cur != 0) {
      let cSt = cur as GlrStack;
      if (cSt.depth == newDepth && topState(cur) == arg) {
        let sameStack = true;
        let si = 0;
        while (si < newDepth - 1) {
          if ((cSt.statesPtr as i32*)[si] != (sNew.statesPtr as i32*)[si]) {
            sameStack = false;
            break;
          }
          si += 1;
        }
        if (sameStack) {
          let topNodeNew = (sNew.nodesPtr as i32*)[sNew.depth - 1] if sNew.depth > 0 else -1;
          let topNodeCur = (cSt.nodesPtr as i32*)[cSt.depth - 2] if cSt.depth > 1 else -1;
          if (glrIsPreferredSubtree(arenaPtr, topNodeNew, topNodeCur, sNew.reduceCount, cSt.reduceCount, glrActivePrecTable())) {
            let leafWin = arenaPtr.newNode(tok.kind, tok.start, tok.end);
            pushFrame(sPtr, arg, leafWin);
            let savedNext = cSt.next;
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
    let leaf = arenaPtr.newNode(tok.kind, tok.start, tok.end);
    pushFrame(sPtr, arg, leaf);
    let s = sPtr as GlrStack;
    s.next = nextHeadPtr[0];
    nextHeadPtr[0] = sPtr;
    return -2;
  }
  if (op == GlrAction.Reduce) {
    glrReduceOne(tbl, arenaPtr, sPtr, arg, tok.start, false);
    let s = sPtr as GlrStack;
    s.next = reduceQueuePtr[0];
    reduceQueuePtr[0] = sPtr;
    return -2;
  }
  return -1;
}

@alloc(ManualScratch)
export function glrStepToken(
  tblPtr: usize,
  arenaPtr: CstArena,
  startHead: usize,
  termIdx: i32,
  tok: Token,
  acceptedOut: i32*
): usize {
  let tbl = tblPtr as GlrTableView;
  acceptedOut[0] = -1;
  let reduceSteps = 0;

  // Pure-LR deterministic fast path: avoid stack cloning, queue allocs, and prec pruning
  if (startHead != 0 && (startHead as GlrStack).next == 0 && termIdx >= 0) {
    let sFast = startHead as GlrStack;
    while (reduceSteps < 4096) {
      let st = (sFast.statesPtr as i32*)[sFast.depth - 1];
      let act = (tbl.actionPtr as i32*)[st * tbl.numTerms + termIdx];
      let op = (act >> 24) & 0xff;
      if (op == GlrAction.Reduce) {
        glrReduceOne(tbl, arenaPtr, startHead, act & 0xffffff, tok.start, false);
        reduceSteps += 1;
        continue;
      }
      if (op == GlrAction.Shift) {
        let leaf = arenaPtr.newNode(tok.kind, tok.start, tok.end);
        pushFrame(startHead, act & 0xffffff, leaf);
        sFast.next = 0;
        return startHead;
      }
      if (op == GlrAction.Accept) {
        acceptedOut[0] = (sFast.nodesPtr as i32*)[sFast.depth - 1];
        return 0;
      }
      if (op == GlrAction.Err) {
        return 0;
      }
      break;
    }
  }

  let nextHeadPtr = scratchAlloc(8) as usize*;
  nextHeadPtr[0] = 0;
  let reduceHeadPtr = scratchAlloc(8) as usize*;
  reduceHeadPtr[0] = startHead;

  while (reduceHeadPtr[0] != 0 && reduceSteps < 4096) {
    reduceSteps += 1;
    let sPtr = reduceHeadPtr[0];
    let s = sPtr as GlrStack;
    reduceHeadPtr[0] = s.next;
    s.next = 0;

    if (termIdx < 0) continue;
    let st = topState(sPtr);
    let act = (tbl.actionPtr as i32*)[st * tbl.numTerms + termIdx];
    let op = (act >> 24) & 0xff;
    if (op == GlrAction.Err) continue;

    if (op == GlrAction.Split) {
      let cOff = act & 0xffffff;
      let cnt = (tbl.conflictPtr as i32*)[cOff];
      let ci = 1;
      while (ci < cnt) {
        let subAct = (tbl.conflictPtr as i32*)[cOff + 1 + ci];
        let cloned = cloneStack(sPtr);
        let res = stepAction(tbl, arenaPtr, cloned, subAct, tok, nextHeadPtr, reduceHeadPtr);
        if (res >= 0) acceptedOut[0] = res;
        ci += 1;
      }
      let firstAct = (tbl.conflictPtr as i32*)[cOff + 1];
      let res0 = stepAction(tbl, arenaPtr, sPtr, firstAct, tok, nextHeadPtr, reduceHeadPtr);
      if (res0 >= 0) acceptedOut[0] = res0;
    } else {
      let res = stepAction(tbl, arenaPtr, sPtr, act, tok, nextHeadPtr, reduceHeadPtr);
      if (res >= 0) acceptedOut[0] = res;
    }
  }
  let nh = nextHeadPtr[0];
  if (nh == 0 || (nh as GlrStack).next == 0) return nh;
  return glrPruneStacksByPrec(arenaPtr, nh, 64, glrActivePrecTable());
}

function recIsCloserKind(kind: i32): bool {
  return kind == 1000 + ')' || kind == 1000 + ']' || kind == 1000 + '}';
}

function recIsOpenerKind(kind: i32): bool {
  return kind == 1000 + '(' || kind == 1000 + '[' || kind == 1000 + '{';
}

function recIsBracketKind(kind: i32): bool {
  return recIsCloserKind(kind) || recIsOpenerKind(kind);
}

function recInsertCost(kind: i32): i32 {
  if (recIsCloserKind(kind)) return COST_INSERT_CLOSER;
  if (kind == LEX_IDENT) return COST_INSERT_IDENT;
  if (kind == 1000 + ';') return COST_INSERT_SEMI;
  if (recIsOpenerKind(kind)) return COST_INSERT_OPENER;
  return COST_INSERT_BASE;
}

function recHasNewlineBetween(a: CstArena, startPos: i32, endPos: i32): bool {
  let s = startPos if startPos > 0 else 0;
  let e = endPos if endPos < a.srcLen else a.srcLen;
  for (let i = s; i < e; i++) {
    if (((a.srcPtr as u8*)[i] as i32) == '\n') return true;
  }
  return false;
}

function recLineIndentAt(srcPtr: usize, pos: i32): i32 {
  let ls = pos;
  while (ls > 0 && ((srcPtr as u8*)[ls - 1] as i32) != '\n') {
    ls -= 1;
  }
  let ind = 0;
  let i = ls;
  while (i < pos) {
    let ch = (srcPtr as u8*)[i] as i32;
    if (ch == ' ') ind += 1;
    else if (ch == '\t') ind += 4;
    else break;
    i += 1;
  }
  return ind;
}

function recIsDamerauDist1(a: StringView, b: StringView): bool {
  let aLen = a.len as i32;
  let bLen = b.len as i32;
  if (aLen < 2 || bLen < 2) return false;
  let diff = aLen - bLen;
  if (diff < -1 || diff > 1) return false;
  if (aLen == bLen) {
    let firstDiff = -1;
    let secondDiff = -1;
    for (let i = 0; i < aLen; i++) {
      if (a.data[i as isize] != b.data[i as isize]) {
        if (firstDiff < 0) firstDiff = i;
        else if (secondDiff < 0) secondDiff = i;
        else return false;
      }
    }
    if (firstDiff < 0) return false;
    if (secondDiff < 0) return true; // 1 substitution
    return secondDiff == firstDiff + 1 &&
      a.data[firstDiff as isize] == b.data[secondDiff as isize] &&
      a.data[secondDiff as isize] == b.data[firstDiff as isize];
  }
  let s = a;
  let l = b;
  if (aLen > bLen) {
    s = b;
    l = a;
  }
  let sLen = s.len as i32;
  let lLen = l.len as i32;
  let si = 0;
  let li = 0;
  let skipped = false;
  while (si < sLen && li < lLen) {
    if (s.data[si as isize] == l.data[li as isize]) {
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

function recKeywordTypoBonus(lex: DslLexer, tok: Token, candKind: i32): i32 {
  if (candKind < LEX_KW_BASE || candKind >= LEX_OP_BASE) return 0;
  if (tok.kind != LEX_IDENT && !((lex as usize) != 0 && lex.hasContextualKeywords() && lex.isContextualTok(tok.kind))) return 0;
  let tokView = lex.tokenView(tok);
  let kwPtr = lex.firstKw;
  while (kwPtr != 0) {
    let kw = kwPtr as KeywordEntry;
    if (kw.kind == candKind && (kw.langMask == 0 || (kw.langMask & lex.activeLangMask) != 0)) {
      if (recIsDamerauDist1(tokView, kw.view())) {
        return 120;
      }
    }
    kwPtr = kw.next;
  }
  return 0;
}

function recDeleteCost(arenaPtr: CstArena, lexPtr: DslLexer, tok: Token, nextTok: Token): i32 {
  let a = arenaPtr;
  let cost = COST_DELETE_BASE;
  if (recIsBracketKind(tok.kind)) cost += COST_DELETE_BRACKET_PENALTY;
  if (recHasNewlineBetween(arenaPtr, tok.end, nextTok.start)) {
    cost += PENALTY_DELETE_NEWLINE_CROSS;
    let curInd = recLineIndentAt(a.srcPtr, tok.start);
    let nextInd = recLineIndentAt(a.srcPtr, nextTok.start);
    if (nextInd <= curInd) cost += 60;
  }
  return cost;
}

function recHeadAllowsTerm(tbl: GlrTableView, head: usize, termIdx: i32): bool {
  if (termIdx < 0) return false;
  let sc = head;
  while (sc != 0) {
    let st = topState(sc);
    let act = (tbl.actionPtr as i32*)[st * tbl.numTerms + termIdx];
    if (((act >> 24) & 0xff) != GlrAction.Err) return true;
    sc = (sc as GlrStack).next;
  }
  return false;
}

function recStepToken(
  tblPtr: usize,
  arenaPtr: CstArena,
  head: usize,
  lexPtr: DslLexer,
  tIdx: i32,
  identTermIdx: i32,
  tok: Token,
  synIdentTok: Token,
  acc: i32*
): usize {
  let isCtx = (lexPtr as usize) != 0 && identTermIdx >= 0 && lexPtr.hasContextualKeywords() && lexPtr.isContextualTok(tok.kind);
  if (!isCtx) {
    if (tIdx < 0) {
      acc[0] = -1;
      return 0;
    }
    return glrStepToken(tblPtr, arenaPtr, head, tIdx, tok, acc);
  }
  let kwHead: usize = 0;
  let kwAcc = -1;
  if (tIdx >= 0) {
    let kwIn = cloneStackList(head, 4);
    kwHead = glrStepToken(tblPtr, arenaPtr, kwIn, tIdx, tok, acc);
    kwAcc = acc[0];
  }
  synIdentTok.kind = LEX_IDENT;
  synIdentTok.start = tok.start;
  synIdentTok.end = tok.end;
  let idIn = cloneStackList(head, 4);
  let idHead = glrStepToken(tblPtr, arenaPtr, idIn, identTermIdx, synIdentTok, acc);
  let idAcc = acc[0];
  if (kwAcc >= 0) {
    acc[0] = kwAcc;
  } else {
    acc[0] = idAcc;
  }
  if (kwHead == 0) return idHead;
  if (idHead == 0) return kwHead;
  let tail = kwHead;
  while ((tail as GlrStack).next != 0) {
    tail = (tail as GlrStack).next;
  }
  (tail as GlrStack).next = idHead;
  return glrPruneStacksByPrec(arenaPtr, kwHead, 4, glrActivePrecTable());
}

// Ported from confirmTwoTokenLookahead (packages/dsl/src/codegen/runtime/parser/recovery.ts)
@alloc(ManualScratch)
function glrConfirmLookahead(
  tblPtr: usize,
  arenaPtr: CstArena,
  head: usize,
  lexPtr: DslLexer,
  startTokIdx: i32,
  termMapPtr: usize,
  termMapCount: i32,
  maxShifts: i32
): i32 {
  let tbl = tblPtr as GlrTableView;
  let a = arenaPtr;
  let savedNodes = a.nodeCount;
  let acc = scratchAlloc(4) as i32*;
  let hasCtx = (lexPtr as usize) != 0 && lexPtr.hasContextualKeywords();
  let identTermIdx = mapTokToTerm(LEX_IDENT, termMapPtr, termMapCount) if hasCtx else -1;
  let synIdTok = scratchAlloc(sizeof(Token)) as Token;
  let curHead = cloneStackList(head, 4);
  let shifts = 0;

  while (shifts < maxShifts && curHead != 0) {
    let t = lexPtr.tokenAt(startTokIdx + shifts) as Token;
    let tIdx = mapTokToTerm(t.kind, termMapPtr, termMapCount);
    let isCtx = hasCtx && identTermIdx >= 0 && lexPtr.isContextualTok(t.kind);
    if (tIdx < 0 && !isCtx) break;
    let nextH = recStepToken(tblPtr, arenaPtr, curHead, lexPtr, tIdx, identTermIdx, t, synIdTok, acc);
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

@alloc(ManualScratch)
export function glrRecoverLocal(
  tblPtr: usize,
  arenaPtr: CstArena,
  savedHead: usize,
  lexPtr: DslLexer,
  tokIdx: i32,
  termMapPtr: usize,
  termMapCount: i32,
  out: GlrRecoveryResult
): void {
  out.nextHead = 0;
  out.nextTokIdx = tokIdx;
  out.errStart = 0;
  out.errEnd = 0;
  out.cost = 0x3fffffff;
  out.kind = RecoveryKind.None;

  let tbl = tblPtr as GlrTableView;
  let a = arenaPtr;
  let savedNodeCount = a.nodeCount;

  let tok = lexPtr.tokenAt(tokIdx) as Token;
  let curTermIdx = mapTokToTerm(tok.kind, termMapPtr, termMapCount);
  let nextTok = lexPtr.tokenAt(tokIdx + 1) as Token;

  let bestScore = 0x3fffffff;
  let bestKind = RecoveryKind.None;
  let bestTerm = -1;
  let bestTerm2 = -1;

  // 1. Candidate: single-token deletion (skip tok, confirm tokens[tokIdx + 1 ..])
  let delConf: i32 = glrConfirmLookahead(
    tblPtr, arenaPtr, savedHead, lexPtr, tokIdx + 1, termMapPtr, termMapCount, LOCAL_CONFIRM_SHIFTS
  );
  if (delConf >= 1) {
    let dCost = recDeleteCost(arenaPtr, lexPtr, tok, nextTok);
    let dScore = dCost - delConf * 150;
    bestScore = dScore;
    bestKind = RecoveryKind.Delete;
    out.cost = dCost;
  }

  // 2. Candidate: single-token insertion (insert legal term, confirm tokens[tokIdx ..])
  // 3. Candidate: single-token substitution (replace tok with legal term, confirm tokens[tokIdx + 1 ..])
  let synTokPtr = scratchAlloc(sizeof(Token));
  let synTok = synTokPtr as Token;
  let insAcc = scratchAlloc(4) as i32*;
  let limit = tbl.numTerms if tbl.numTerms < termMapCount else termMapCount;

  for (let candTerm = 0; candTerm < limit; candTerm++) {
    let candKind = (termMapPtr as i32*)[candTerm ];
    if (candKind == LEX_EOF || candTerm == curTermIdx) continue;
    if (!recHeadAllowsTerm(tbl, savedHead, candTerm)) continue;

    // Probe insertion
    synTok.kind = candKind;
    synTok.start = tok.start;
    synTok.end = tok.start;
    let probeNodes = a.nodeCount;
    let clonedForIns = cloneStackList(savedHead, 4);
    let insNext = glrStepToken(tblPtr, arenaPtr, clonedForIns, candTerm, synTok, insAcc);
    if (insNext != 0) {
      let insConf: i32 = glrConfirmLookahead(
        tblPtr, arenaPtr, insNext, lexPtr, tokIdx, termMapPtr, termMapCount, LOCAL_CONFIRM_SHIFTS
      );
      if (insConf >= 1) {
        let iCost = recInsertCost(candKind);
        let iScore = iCost - insConf * 150;
        if (iScore < bestScore) {
          bestScore = iScore;
          bestKind = RecoveryKind.Insert;
          bestTerm = candTerm;
          out.cost = iCost;
        }
      }

      // Probe substitution (same synthetic token step, confirm from tokIdx + 1)
      let subConf: i32 = glrConfirmLookahead(
        tblPtr, arenaPtr, insNext, lexPtr, tokIdx + 1, termMapPtr, termMapCount, LOCAL_CONFIRM_SHIFTS
      );
      if (subConf >= 1) {
        let sCost = COST_SUBSTITUTE_BASE + (recInsertCost(candKind) - 100) - recKeywordTypoBonus(lexPtr, tok, candKind);
        if (recIsBracketKind(tok.kind) && !recIsBracketKind(candKind)) sCost += COST_DELETE_BRACKET_PENALTY;
        let sScore = sCost - subConf * 150;
        if (sScore < bestScore) {
          bestScore = sScore;
          bestKind = RecoveryKind.Substitute;
          bestTerm = candTerm;
          out.cost = sCost;
        }
      }
    }
    a.nodeCount = probeNodes;
  }

  // 4. Candidate: bounded Local A* multi-edit search (insert/delete/substitute/shift up to 3 edits)
  if (bestKind == RecoveryKind.None) {
    let hasCtx = (lexPtr as usize) != 0 && lexPtr.hasContextualKeywords();
    let identTermIdx = mapTokToTerm(LEX_IDENT, termMapPtr, termMapCount) if hasCtx else -1;
    let synIdTok = scratchAlloc(sizeof(Token)) as Token;
    let maxNodes = 48;
    let maxEdits = 3;
    let qHeads = scratchAlloc(maxNodes * 8) as usize*;
    let qTokIdx = scratchAlloc(maxNodes * 4) as i32*;
    let qEdits = scratchAlloc(maxNodes * 4) as i32*;
    let qShifts = scratchAlloc(maxNodes * 4) as i32*;
    let qCost = scratchAlloc(maxNodes * 4) as i32*;
    let qUsed = scratchAlloc(maxNodes * 4) as i32*;
    let qCnt = 1;
    qHeads[0] = cloneStackList(savedHead, 2);
    qTokIdx[0] = tokIdx;
    qEdits[0] = 0;
    qShifts[0] = 0;
    qCost[0] = 0;
    qUsed[0] = 0;

    let winNode = -1;
    for (let exp = 0; exp < maxNodes; exp++) {
      let bestN = -1;
      let bestC = 0x3fffffff;
      for (let ni = 0; ni < qCnt; ni++) {
        if (qUsed[ni] == 0 && qCost[ni] < bestC) {
          bestC = qCost[ni];
          bestN = ni;
        }
      }
      if (bestN < 0) break;
      qUsed[bestN] = 1;

      let nHead = qHeads[bestN];
      let nTokIdx = qTokIdx[bestN];
      let nEdits = qEdits[bestN];
      let nShifts = qShifts[bestN];
      let nCost = qCost[bestN];

      if (nEdits > 0 && nShifts >= 2) {
        winNode = bestN;
        break;
      }

      let curT = lexPtr.tokenAt(nTokIdx) as Token;
      let curTIdx = mapTokToTerm(curT.kind, termMapPtr, termMapCount);
      let curIsCtx = hasCtx && identTermIdx >= 0 && lexPtr.isContextualTok(curT.kind);

      // 4a. Clean shift on curT
      if (curTIdx >= 0 || curIsCtx) {
        let shH = recStepToken(tblPtr, arenaPtr, cloneStackList(nHead, 2), lexPtr, curTIdx, identTermIdx, curT, synIdTok, insAcc);
        if (insAcc[0] >= 0 && nEdits > 0) {
          winNode = bestN;
          break;
        }
        if (shH != 0) {
          if (nEdits > 0 && (nShifts + 1 >= 2 || curT.kind == LEX_EOF)) {
            qHeads[bestN] = shH;
            qTokIdx[bestN] = nTokIdx if curT.kind == LEX_EOF else (nTokIdx + 1);
            winNode = bestN;
            break;
          }
          if (qCnt < maxNodes) {
            qHeads[qCnt] = shH;
            qTokIdx[qCnt] = nTokIdx if curT.kind == LEX_EOF else (nTokIdx + 1);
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
        let nxtT = lexPtr.tokenAt(nTokIdx + 1) as Token;
        let dC = recDeleteCost(arenaPtr, lexPtr, curT, nxtT);
        qHeads[qCnt] = cloneStackList(nHead, 2);
        qTokIdx[qCnt] = nTokIdx + 1;
        qEdits[qCnt] = nEdits + 1;
        qShifts[qCnt] = 0;
        qCost[qCnt] = nCost + dC;
        qUsed[qCnt] = 0;
        qCnt += 1;
      }

      // 4c. Insert legal term at nTokIdx
      for (let ct = 0; ct < limit && qCnt < maxNodes; ct++) {
        let ck = (termMapPtr as i32*)[ct ];
        if (ck == LEX_EOF || ct == curTIdx) continue;
        if (!recHeadAllowsTerm(tbl, nHead, ct)) continue;
        synTok.kind = ck;
        synTok.start = curT.start;
        synTok.end = curT.start;
        let ih = glrStepToken(tblPtr, arenaPtr, cloneStackList(nHead, 2), ct, synTok, insAcc);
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
      out.kind = RecoveryKind.Multi;
      out.errStart = tok.start;
      out.errEnd = tok.end;
      out.cost = qCost[winNode];
      out.nextHead = qHeads[winNode];
      out.nextTokIdx = qTokIdx[winNode];
      return;
    }
  }

  a.nodeCount = savedNodeCount;
  if (bestKind == RecoveryKind.None) return;

  out.kind = bestKind;
  out.errStart = tok.start;
  out.errEnd = tok.end;

  if (bestKind == RecoveryKind.Delete) {
    out.nextHead = cloneStackList(savedHead, 4);
    out.nextTokIdx = tokIdx + 1;
    return;
  }

  let winKind = (termMapPtr as i32*)[bestTerm ];
  synTok.kind = winKind;
  synTok.start = tok.start if bestKind == RecoveryKind.Substitute else tok.start;
  synTok.end = tok.end if bestKind == RecoveryKind.Substitute else tok.start;
  let winHead = glrStepToken(tblPtr, arenaPtr, cloneStackList(savedHead, 4), bestTerm, synTok, insAcc);
  out.nextHead = winHead;
  out.nextTokIdx = tokIdx + 1 if bestKind == RecoveryKind.Substitute else tokIdx;
}

// EOF completion: close unclosed delimiters/blocks at LEX_EOF (ported from recovery-repair.ts)
@alloc(ManualScratch)
export function glrCompleteAtEof(
  tblPtr: usize,
  arenaPtr: CstArena,
  savedHead: usize,
  termMapPtr: usize,
  termMapCount: i32,
  eofTok: Token
): i32 {
  let tbl = tblPtr as GlrTableView;
  let eofTermIdx = mapTokToTerm(LEX_EOF, termMapPtr, termMapCount);
  if (savedHead == 0 || eofTermIdx < 0) return -1;

  let curHead = cloneStackList(savedHead, 4);
  let accOut = scratchAlloc(4) as i32*;
  let synTokPtr = scratchAlloc(sizeof(Token));
  let synTok = synTokPtr as Token;
  synTok.start = eofTok.start;
  synTok.end = eofTok.start;

  let limit = tbl.numTerms if tbl.numTerms < termMapCount else termMapCount;
  let step = 0;
  while (step < MAX_EOF_COMPLETIONS && curHead != 0) {
    step += 1;
    // Try preferred EOF closers first: '}', ')', ']', ';'
    let chosenTerm = -1;
    let bestCost = 0x3fffffff;
    for (let candTerm = 0; candTerm < limit; candTerm++) {
      let candKind = (termMapPtr as i32*)[candTerm ];
      if (candKind == LEX_EOF) continue;
      if (!recHeadAllowsTerm(tbl, curHead, candTerm)) continue;
      let c = 10 if candKind == (1000 + '}') else (20 if candKind == (1000 + ')') else (30 if candKind == (1000 + ';') else (40 if candKind == (1000 + ']') else 100)));
      if (c < bestCost) {
        bestCost = c;
        chosenTerm = candTerm;
      }
    }
    if (chosenTerm < 0) break;

    synTok.kind = (termMapPtr as i32*)[chosenTerm ];
    curHead = glrStepToken(tblPtr, arenaPtr, curHead, chosenTerm, synTok, accOut);
    if (curHead == 0) break;

    let probeEof = cloneStackList(curHead, 4);
    let afterEof1 = glrStepToken(tblPtr, arenaPtr, probeEof, eofTermIdx, eofTok, accOut);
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
export function glrRecoverUnwind(
  tblPtr: usize,
  arenaPtr: CstArena,
  savedHead: usize,
  lexPtr: DslLexer,
  tokIdx: i32,
  termMapPtr: usize,
  termMapCount: i32,
  out: GlrRecoveryResult
): bool {
  if (savedHead == 0) return false;
  let tbl = tblPtr as GlrTableView;
  let st = savedHead as GlrStack;
  let hasCtx = (lexPtr as usize) != 0 && lexPtr.hasContextualKeywords();
  let identTermIdx = mapTokToTerm(LEX_IDENT, termMapPtr, termMapCount) if hasCtx else -1;

  for (let skip = 0; skip <= 2; skip++) {
    let t = lexPtr.tokenAt(tokIdx + skip) as Token;
    let tIdx = mapTokToTerm(t.kind, termMapPtr, termMapCount);
    let isCtx = hasCtx && identTermIdx >= 0 && lexPtr.isContextualTok(t.kind);
    if (tIdx < 0 && !isCtx) continue;
    for (let d = st.depth - 1; d >= 1; d--) {
      let fState = (st.statesPtr as i32*)[d ];
      let canAct = false;
      if (tIdx >= 0) {
        let act = (tbl.actionPtr as i32*)[fState * tbl.numTerms + tIdx];
        if (((act >> 24) & 0xff) != GlrAction.Err) canAct = true;
      }
      if (!canAct && isCtx) {
        let idAct = (tbl.actionPtr as i32*)[fState * tbl.numTerms + identTermIdx];
        if (((idAct >> 24) & 0xff) != GlrAction.Err) canAct = true;
      }
      if (canAct) {
        let firstTok = lexPtr.tokenAt(tokIdx) as Token;
        let errNode = arenaPtr.newNode(CST_ERROR, firstTok.start, t.start if t.start > firstTok.start else firstTok.end);
        for (let pi = d + 1; pi < st.depth; pi++) {
          let popNid = (st.nodesPtr as i32*)[pi ];
          if (popNid >= 0) arenaPtr.addChild(errNode, arenaPtr.detachCopy(popNid));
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
