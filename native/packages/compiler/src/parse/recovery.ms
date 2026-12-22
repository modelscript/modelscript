// SPDX-License-Identifier: AGPL-3.0-or-later
// Cost-ranked GLR Error Recovery & EOF Completion Engine
// Ported from packages/dsl/src/codegen/runtime/parser/{recovery-config,recovery,recovery-repair}.ts
import { alloc, scratchAlloc } from "@modelscript/std/mem/arena";
import { String } from "@modelscript/std/text/string";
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
import { HabitSuggestion, detectParserHabitAt, habitRecordAtSpan } from "../check/habit-detectors";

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

// Mirrors `table-codec.ms:GlrCombTable` layout exactly (avoids circular import with table-codec.ms).
struct RecCombView {
  numStates: i32;
  numTerms: i32;
  numNonTerms: i32;
  numProds: i32;
  conflictLen: i32;
  actCombLen: i32;
  actMaskWords: i32;
  actMaskRowCount: i32;
  gotoCombLen: i32;
  wideIds: i32;
  actNzRaw: i32;
  gotoNzRaw: i32;
  actBasePtr: usize;
  actGroupPtr: usize;
  actDefaultPtr: usize;
  actDefMaskRowPtr: usize;
  actMaskBitsPtr: usize;
  actCheckPtr: usize;
  actValPtr: usize;
  gotoBasePtr: usize;
  gotoGroupPtr: usize;
  gotoCheckPtr: usize;
  gotoValPtr: usize;
  ruleLhsPtr: usize;
  ruleLenPtr: usize;
  ruleKindPtr: usize;
  conflictPtr: usize;
  termMapPtr: usize;
}

// Mirrors `table-codec.ms:GlrRecv{Pair,Sync,Table}` layouts exactly.
struct RecRecvPair {
  openTokId: i32;
  closeTokId: i32;
  closeInsertCost: i32;
  bracketDeletePenalty: i32;
}

struct RecRecvSync {
  tokId: i32;
  insertCost: i32;
  eofPriority: i32;
  flags: i32; // bit 0 = panicSync, bit 1 = eofCloser
}

struct RecRecvView {
  costIdentInsert: i32;
  costBaseInsert: i32;
  costOpenerInsert: i32;
  costBaseDelete: i32;
  costSubstituteBase: i32;
  penaltyNewlineCross: i32;
  eofMaxCompletions: i32;
  pairCount: i32;
  pairsPtr: usize;
  syncCount: i32;
  syncsPtr: usize;
}

let gRecCombTblPtr: usize = 0;
let gRecRecvTblPtr: usize = 0;

export function recSetActiveCombTable(ctPtr: usize): void {
  gRecCombTblPtr = ctPtr;
}

export function recSetActiveRecvTable(rtPtr: usize): void {
  gRecRecvTblPtr = rtPtr;
}

@inline
function recReadU32(p: usize, idx: i32): i32 {
  unsafe { return ((p + (idx as usize) * 4) as i32*)[0]; }
}

function recLookupActionComb(tbl: RecCombView, state: i32, term: i32): i32 {
  if (state < 0 || state >= tbl.numStates || term < 0 || term >= tbl.numTerms) return 0;
  let base = recReadU32(tbl.actBasePtr, state);
  let slot = base + term;
  if (slot >= 0 && slot < tbl.actCombLen) {
    let grp = 0;
    let chk = 0;
    if (tbl.wideIds == 0) {
      unsafe { grp = ((tbl.actGroupPtr + (state as usize) * 2) as u16*)[0] as i32;
      chk = ((tbl.actCheckPtr + (slot as usize) * 2) as u16*)[0] as i32; }
    } else {
      grp = recReadU32(tbl.actGroupPtr, state);
      chk = recReadU32(tbl.actCheckPtr, slot);
    }
    if (grp != 0 && chk == grp) {
      return recReadU32(tbl.actValPtr, slot);
    }
  }
  let defAct = recReadU32(tbl.actDefaultPtr, state);
  if (defAct != 0) {
    let mRow = recReadU32(tbl.actDefMaskRowPtr, state);
    if (mRow >= 0) {
      let wordIdx = mRow * tbl.actMaskWords + (term >> 5);
      let word = recReadU32(tbl.actMaskBitsPtr, wordIdx);
      if (((word >> (term & 31)) & 1) != 0) return defAct;
    }
  }
  return 0;
}

function recLookupGotoComb(tbl: RecCombView, state: i32, nt: i32): i32 {
  if (state < 0 || state >= tbl.numStates || nt < 0 || nt >= tbl.numNonTerms) return 0;
  let base = recReadU32(tbl.gotoBasePtr, state);
  let slot = base + nt;
  if (slot >= 0 && slot < tbl.gotoCombLen) {
    let grp = 0;
    let chk = 0;
    if (tbl.wideIds == 0) {
      unsafe { grp = ((tbl.gotoGroupPtr + (state as usize) * 2) as u16*)[0] as i32;
      chk = ((tbl.gotoCheckPtr + (slot as usize) * 2) as u16*)[0] as i32; }
      if (grp != 0 && chk == grp) {
        unsafe { return ((tbl.gotoValPtr + (slot as usize) * 2) as u16*)[0] as i32; }
      }
    } else {
      grp = recReadU32(tbl.gotoGroupPtr, state);
      chk = recReadU32(tbl.gotoCheckPtr, slot);
      if (grp != 0 && chk == grp) {
        return recReadU32(tbl.gotoValPtr, slot);
      }
    }
  }
  return 0;
}

@inline
function recLookupAction(tbl: GlrTableView, state: i32, termIdx: i32): i32 {
  if (gRecCombTblPtr != 0) {
    unsafe { return recLookupActionComb(gRecCombTblPtr as RecCombView, state, termIdx); }
  }
  if (tbl.actionPtr == 0) return 0;
  return recReadU32(tbl.actionPtr, state * tbl.numTerms + termIdx);
}

@inline
function recLookupGoto(tbl: GlrTableView, state: i32, lhs: i32): i32 {
  if (gRecCombTblPtr != 0) {
    unsafe { return recLookupGotoComb(gRecCombTblPtr as RecCombView, state, lhs); }
  }
  if (tbl.gotoPtr == 0) return 0;
  return recReadU32(tbl.gotoPtr, state * tbl.numNonTerms + lhs);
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
    unsafe { (this.statesPtr as i32*)[idx] = state;
    (this.nodesPtr as i32*)[idx] = nodeId; }
    this.depth = idx + 1;
  }

  topState(): i32 {
    unsafe { return (this.statesPtr as i32*)[this.depth - 1]; }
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
    unsafe { let dst = newStack(this.cap) as GlrStack;
    dst.depth = this.depth;
    dst.reduceCount = this.reduceCount;
    if (this.depth > 0) {
      copyI32s(dst.statesPtr, this.statesPtr, this.depth);
      copyI32s(dst.nodesPtr, this.nodesPtr, this.depth);
    }
    return dst; }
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
  unsafe { let d = dst as i32*;
  let s = src as i32*;
  for (let i = 0; i < count; i++) {
    d[i] = s[i];
  } }
}

@alloc(ManualScratch)
export function newStack(cap: i32): usize {
  let c = cap if cap > 16 else 64;
  let p = scratchAlloc(sizeof(GlrStack));
  unsafe { let s = p as GlrStack;
  s.statesPtr = scratchAlloc(c * 4);
  s.nodesPtr = scratchAlloc(c * 4);
  s.depth = 0;
  s.cap = c;
  s.next = 0;
  s.reduceCount = 0; }
  return p;
}

export function cloneStack(srcPtr: usize): usize {
  unsafe { return ((srcPtr as GlrStack).clone()) as usize; }
}

export function cloneStackList(head: usize, limit: i32): usize {
  let out: usize = 0;
  let cur = head;
  let cnt = 0;
  while (cur != 0 && cnt < limit) {
    unsafe { let cl = (cur as GlrStack).clone();
    cl.next = out;
    out = cl as usize;
    cur = (cur as GlrStack).next; }
    cnt += 1;
  }
  return out;
}

export function copyStackInto(srcPtr: usize, dstPtr: usize): void {
  unsafe { (srcPtr as GlrStack).copyInto(dstPtr as GlrStack); }
}

export function pushFrame(sPtr: usize, state: i32, nodeId: i32): void {
  unsafe { (sPtr as GlrStack).pushFrame(state, nodeId); }
}

function topState(sPtr: usize): i32 {
  unsafe { return (sPtr as GlrStack).topState(); }
}

export function mapTokToTerm(tokKind: i32, termMapPtr: usize, termMapCount: i32): i32 {
  let i = 0;
  while (i < termMapCount) {
    unsafe { if ((termMapPtr as i32*)[i ] == tokKind) return i; }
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
  unsafe { let lhs = (tbl.ruleLhsPtr as i32*)[prodId ];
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
          if (arenaPtr.fieldOf(outNode) < 0) {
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
          if (arenaPtr.fieldOf(outNode) < 0) {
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
    if (pn.byteLen < 0) {
      pn.padLen = tokStart;
      pn.byteLen = 0;
    }
  }

  s.depth = base;
  s.reduceCount += 1;
  let st = topState(sPtr);
  let nextSt = recLookupGoto(tbl, st, lhs);
  pushFrame(sPtr, nextSt, outNode); }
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
    unsafe { let s = sPtr as GlrStack;
    return (s.nodesPtr as i32*)[s.depth - 1]; }
  }
  if (op == GlrAction.Shift) {
    unsafe { let cur = nextHeadPtr[0];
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
    } }
    let leaf = arenaPtr.newNode(tok.kind, tok.start, tok.end);
    pushFrame(sPtr, arg, leaf);
    unsafe { let s = sPtr as GlrStack;
    s.next = nextHeadPtr[0];
    nextHeadPtr[0] = sPtr; }
    return -2;
  }
  if (op == GlrAction.Reduce) {
    glrReduceOne(tbl, arenaPtr, sPtr, arg, tok.start, false);
    unsafe { let s = sPtr as GlrStack;
    s.next = reduceQueuePtr[0];
    reduceQueuePtr[0] = sPtr; }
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
  unsafe { let tbl = tblPtr as GlrTableView;
  acceptedOut[0] = -1;
  let reduceSteps = 0;

  // Pure-LR deterministic fast path: avoid stack cloning, queue allocs, and prec pruning
  if (startHead != 0 && (startHead as GlrStack).next == 0 && termIdx >= 0) {
    let sFast = startHead as GlrStack;
    while (reduceSteps < 4096) {
      let st = (sFast.statesPtr as i32*)[sFast.depth - 1];
      let act = recLookupAction(tbl, st, termIdx);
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
    let act = recLookupAction(tbl, st, termIdx);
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
  return glrPruneStacksByPrec(arenaPtr, nh, 64, glrActivePrecTable()); }
}

function recIsCloserKind(kind: i32): bool {
  if (gRecRecvTblPtr != 0) {
    unsafe { let rt = gRecRecvTblPtr as RecRecvView;
    let pSz = sizeof(RecRecvPair) as usize;
    for (let i = 0; i < rt.pairCount; i++) {
      let pe = (rt.pairsPtr + (i as usize) * pSz) as RecRecvPair;
      if (pe.closeTokId == kind) return true;
    } }
    return false;
  }
  return kind == 1000 + ')' || kind == 1000 + ']' || kind == 1000 + '}';
}

function recIsOpenerKind(kind: i32): bool {
  if (gRecRecvTblPtr != 0) {
    unsafe { let rt = gRecRecvTblPtr as RecRecvView;
    let pSz = sizeof(RecRecvPair) as usize;
    for (let i = 0; i < rt.pairCount; i++) {
      let pe = (rt.pairsPtr + (i as usize) * pSz) as RecRecvPair;
      if (pe.openTokId == kind) return true;
    } }
    return false;
  }
  return kind == 1000 + '(' || kind == 1000 + '[' || kind == 1000 + '{';
}

function recIsBracketKind(kind: i32): bool {
  return recIsCloserKind(kind) || recIsOpenerKind(kind);
}

function recBracketDeletePenalty(kind: i32): i32 {
  if (gRecRecvTblPtr != 0) {
    unsafe { let rt = gRecRecvTblPtr as RecRecvView;
    let pSz = sizeof(RecRecvPair) as usize;
    for (let i = 0; i < rt.pairCount; i++) {
      let pe = (rt.pairsPtr + (i as usize) * pSz) as RecRecvPair;
      if (pe.openTokId == kind || pe.closeTokId == kind) return pe.bracketDeletePenalty;
    } }
    return 0;
  }
  return COST_DELETE_BRACKET_PENALTY if recIsBracketKind(kind) else 0;
}

function recIsPanicSyncKind(kind: i32): bool {
  if (gRecRecvTblPtr != 0) {
    unsafe { let rt = gRecRecvTblPtr as RecRecvView;
    let sSz = sizeof(RecRecvSync) as usize;
    for (let i = 0; i < rt.syncCount; i++) {
      let se = (rt.syncsPtr + (i as usize) * sSz) as RecRecvSync;
      if (se.tokId == kind && (se.flags & 1) != 0) return true;
    } }
    return false;
  }
  return kind == 1000 + ';' || kind == 1000 + '}';
}

function recEofCloserPriority(kind: i32): i32 {
  if (gRecRecvTblPtr != 0) {
    unsafe { let rt = gRecRecvTblPtr as RecRecvView;
    let sSz = sizeof(RecRecvSync) as usize;
    for (let i = 0; i < rt.syncCount; i++) {
      let se = (rt.syncsPtr + (i as usize) * sSz) as RecRecvSync;
      if (se.tokId == kind && (se.flags & 2) != 0) return se.eofPriority;
    } }
    return 100;
  }
  return 10 if kind == (1000 + '}') else (20 if kind == (1000 + ')') else (30 if kind == (1000 + ';') else (40 if kind == (1000 + ']') else 100)));
}

function recEofMaxCompletions(): i32 {
  if (gRecRecvTblPtr != 0) {
    unsafe { let v = (gRecRecvTblPtr as RecRecvView).eofMaxCompletions;
    if (v > 0) return v; }
  }
  return MAX_EOF_COMPLETIONS;
}

function recInsertCost(kind: i32): i32 {
  if (gRecRecvTblPtr != 0) {
    unsafe { let rt = gRecRecvTblPtr as RecRecvView;
    let pSz = sizeof(RecRecvPair) as usize;
    for (let i = 0; i < rt.pairCount; i++) {
      let pe = (rt.pairsPtr + (i as usize) * pSz) as RecRecvPair;
      if (pe.closeTokId == kind) return pe.closeInsertCost;
    }
    let sSz = sizeof(RecRecvSync) as usize;
    for (let i = 0; i < rt.syncCount; i++) {
      let se = (rt.syncsPtr + (i as usize) * sSz) as RecRecvSync;
      if (se.tokId == kind) return se.insertCost;
    }
    if (kind == LEX_IDENT) return rt.costIdentInsert;
    if (recIsOpenerKind(kind)) return rt.costOpenerInsert;
    return rt.costBaseInsert; }
  }
  if (recIsCloserKind(kind)) return COST_INSERT_CLOSER;
  if (kind == LEX_IDENT) return COST_INSERT_IDENT;
  if (kind == 1000 + ';') return COST_INSERT_SEMI;
  if (recIsOpenerKind(kind)) return COST_INSERT_OPENER;
  return COST_INSERT_BASE;
}

function recSubstituteBaseCost(): i32 {
  unsafe { if (gRecRecvTblPtr != 0) return (gRecRecvTblPtr as RecRecvView).costSubstituteBase; }
  return COST_SUBSTITUTE_BASE;
}

function recExpectedPriority(kind: i32): i32 {
  if (kind == LEX_EOF) return 4;
  if (recIsPanicSyncKind(kind) || recIsCloserKind(kind)) return 0;
  if (kind >= 1000) return 1;
  if (kind >= LEX_OP_BASE) return 1;
  if (kind >= LEX_KW_BASE) return 2;
  return 3;
}

// Collects up to 4 highest-priority expected terminal tokIds from the failing GLR state(s).
function recCollectExpectedToks(
  tbl: GlrTableView,
  head: usize,
  termMapPtr: usize,
  termMapCount: i32,
  outToks: i32*
): i32 {
  let limit = tbl.numTerms if tbl.numTerms < termMapCount else termMapCount;
  unsafe { let bestPrio = alloc(16) as i32*;
  for (let k = 0; k < 4; k++) {
    outToks[k] = -1;
    bestPrio[k] = 99;
  }
  let count = 0;
  for (let t = 0; t < limit; t++) {
    let tokKind = ((termMapPtr + (t as usize) * 4) as i32*)[0];
    if (tokKind == LEX_EOF) continue;
    if (!recHeadAllowsTerm(tbl, head, t)) continue;
    let prio = recExpectedPriority(tokKind);
    if (count < 4) {
      let ins = count;
      while (ins > 0 && prio < bestPrio[ins - 1]) {
        outToks[ins] = outToks[ins - 1];
        bestPrio[ins] = bestPrio[ins - 1];
        ins -= 1;
      }
      outToks[ins] = tokKind;
      bestPrio[ins] = prio;
      count += 1;
    } else if (prio < bestPrio[3]) {
      let ins = 3;
      while (ins > 0 && prio < bestPrio[ins - 1]) {
        outToks[ins] = outToks[ins - 1];
        bestPrio[ins] = bestPrio[ins - 1];
        ins -= 1;
      }
      outToks[ins] = tokKind;
      bestPrio[ins] = prio;
    }
  }
  return count; }
}

function recHasNewlineBetween(a: CstArena, startPos: i32, endPos: i32): bool {
  let s = startPos if startPos > 0 else 0;
  let e = endPos if endPos < a.srcLen else a.srcLen;
  for (let i = s; i < e; i++) {
    unsafe { if (((a.srcPtr as u8*)[i] as i32) == '\n') return true; }
  }
  return false;
}

function recLineIndentAt(srcPtr: usize, pos: i32): i32 {
  let ls = pos;
  unsafe { while (ls > 0 && ((srcPtr as u8*)[ls - 1] as i32) != '\n') {
    ls -= 1;
  } }
  let ind = 0;
  let i = ls;
  while (i < pos) {
    unsafe { let ch = (srcPtr as u8*)[i] as i32;
    if (ch == ' ') ind += 1;
    else if (ch == '\t') ind += 4;
    else break; }
    i += 1;
  }
  return ind;
}

function recIsDamerauDist1(a: String, b: String): bool {
  let aLen = a.len as i32;
  let bLen = b.len as i32;
  if (aLen < 2 || bLen < 2) return false;
  let diff = aLen - bLen;
  if (diff < -1 || diff > 1) return false;
  if (aLen == bLen) {
    let firstDiff = -1;
    let secondDiff = -1;
    for (let i = 0; i < aLen; i++) {
      unsafe { if (a.data[i as isize] != b.data[i as isize]) {
        if (firstDiff < 0) firstDiff = i;
        else if (secondDiff < 0) secondDiff = i;
        else return false;
      } }
    }
    if (firstDiff < 0) return false;
    if (secondDiff < 0) return true; // 1 substitution
    unsafe { return secondDiff == firstDiff + 1 &&
      a.data[firstDiff as isize] == b.data[secondDiff as isize] &&
      a.data[secondDiff as isize] == b.data[firstDiff as isize]; }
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
    unsafe { if (s.data[si as isize] == l.data[li as isize]) {
      si += 1;
      li += 1;
    } else if (!skipped) {
      skipped = true;
      li += 1;
    } else {
      return false;
    } }
  }
  return true;
}

function recKeywordTypoBonus(lex: DslLexer, tok: Token, candKind: i32): i32 {
  if (candKind < LEX_KW_BASE || candKind >= LEX_OP_BASE) return 0;
  if (tok.kind != LEX_IDENT && !((lex as usize) != 0 && lex.hasContextualKeywords() && lex.isContextualTok(tok.kind))) return 0;
  let tokView = lex.tokenView(tok);
  let kwPtr = lex.firstKw;
  while (kwPtr != 0) {
    unsafe { let kw = kwPtr as KeywordEntry;
    if (kw.kind == candKind && (kw.langMask == 0 || (kw.langMask & lex.activeLangMask) != 0)) {
      if (recIsDamerauDist1(tokView, kw.view())) {
        return 120;
      }
    }
    kwPtr = kw.next; }
  }
  return 0;
}

function recDeleteCost(arenaPtr: CstArena, lexPtr: DslLexer, tok: Token, nextTok: Token): i32 {
  let a = arenaPtr;
  unsafe { let baseDel = (gRecRecvTblPtr as RecRecvView).costBaseDelete if gRecRecvTblPtr != 0 else COST_DELETE_BASE;
  let nlPen = (gRecRecvTblPtr as RecRecvView).penaltyNewlineCross if gRecRecvTblPtr != 0 else PENALTY_DELETE_NEWLINE_CROSS;
  let cost = baseDel + recBracketDeletePenalty(tok.kind);
  if (recHasNewlineBetween(arenaPtr, tok.end, nextTok.start)) {
    cost += nlPen;
    let curInd = recLineIndentAt(a.srcPtr, tok.start);
    let nextInd = recLineIndentAt(a.srcPtr, nextTok.start);
    if (nextInd <= curInd) cost += 60;
  }
  return cost; }
}

function recHeadAllowsTerm(tbl: GlrTableView, head: usize, termIdx: i32): bool {
  if (termIdx < 0) return false;
  let sc = head;
  while (sc != 0) {
    let st = topState(sc);
    let act = recLookupAction(tbl, st, termIdx);
    if (((act >> 24) & 0xff) != GlrAction.Err) return true;
    unsafe { sc = (sc as GlrStack).next; }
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
      unsafe { acc[0] = -1; }
      return 0;
    }
    return glrStepToken(tblPtr, arenaPtr, head, tIdx, tok, acc);
  }
  let kwHead: usize = 0;
  let kwAcc = -1;
  if (tIdx >= 0) {
    let kwIn = cloneStackList(head, 4);
    kwHead = glrStepToken(tblPtr, arenaPtr, kwIn, tIdx, tok, acc);
    unsafe { kwAcc = acc[0]; }
  }
  synIdentTok.kind = LEX_IDENT;
  synIdentTok.start = tok.start;
  synIdentTok.end = tok.end;
  let idIn = cloneStackList(head, 4);
  let idHead = glrStepToken(tblPtr, arenaPtr, idIn, identTermIdx, synIdentTok, acc);
  unsafe { let idAcc = acc[0];
  if (kwAcc >= 0) {
    acc[0] = kwAcc;
  } else {
    acc[0] = idAcc;
  } }
  if (kwHead == 0) return idHead;
  if (idHead == 0) return kwHead;
  let tail = kwHead;
  unsafe { while ((tail as GlrStack).next != 0) {
    tail = (tail as GlrStack).next;
  }
  (tail as GlrStack).next = idHead; }
  return glrPruneStacksByPrec(arenaPtr, kwHead, 4, glrActivePrecTable());
}

// Ported from confirmTwoTokenLookahead (packages/dsl/src/codegen/runtime/parser/recovery.ts)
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
  unsafe { let tbl = tblPtr as GlrTableView; }
  let a = arenaPtr;
  let savedNodes = a.nodeCount;
  unsafe { let acc = alloc(4) as i32*;
  let hasCtx = (lexPtr as usize) != 0 && lexPtr.hasContextualKeywords();
  let identTermIdx = mapTokToTerm(LEX_IDENT, termMapPtr, termMapCount) if hasCtx else -1;
  let synIdTok = alloc(sizeof(Token)) as Token;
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
  return shifts; }
}

export function recDetectHabitAt(arenaPtr: CstArena, tokStart: i32, tokEnd: i32): HabitSuggestion? {
  if (arenaPtr.srcPtr == 0 || arenaPtr.srcLen <= 0) return null;
  let src = String.new(arenaPtr.srcPtr, arenaPtr.srcLen as isize);
  return detectParserHabitAt(src, tokStart, tokEnd);
}

function recRecordHabit(arenaPtr: CstArena, tokStart: i32, tokEnd: i32): void {
  let h = recDetectHabitAt(arenaPtr, tokStart, tokEnd);
  if (h != null) {
    habitRecordAtSpan(tokStart, tokEnd, h);
  }
}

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

  unsafe { let tbl = tblPtr as GlrTableView;
  let a = arenaPtr;
  let savedNodeCount = a.nodeCount;

  let tok = lexPtr.tokenAt(tokIdx) as Token;
  let curTermIdx = mapTokToTerm(tok.kind, termMapPtr, termMapCount);
  let nextTok = lexPtr.tokenAt(tokIdx + 1) as Token;
  let failState = topState(savedHead) if savedHead != 0 else -1;
  let expBuf = alloc(16) as i32*;
  let expCnt = recCollectExpectedToks(tbl, savedHead, termMapPtr, termMapCount, expBuf);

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
  let synTokPtr = alloc(sizeof(Token));
  let synTok = synTokPtr as Token;
  let insAcc = alloc(4) as i32*;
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
        let sCost = recSubstituteBaseCost() + (recInsertCost(candKind) - 100) - recKeywordTypoBonus(lexPtr, tok, candKind);
        if (recIsBracketKind(tok.kind) && !recIsBracketKind(candKind)) sCost += recBracketDeletePenalty(tok.kind);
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
    let synIdTok = alloc(sizeof(Token)) as Token;
    let maxNodes = 48;
    let maxEdits = 3;
    let qHeads = alloc(maxNodes * 8) as usize*;
    let qTokIdx = alloc(maxNodes * 4) as i32*;
    let qEdits = alloc(maxNodes * 4) as i32*;
    let qShifts = alloc(maxNodes * 4) as i32*;
    let qCost = alloc(maxNodes * 4) as i32*;
    let qUsed = alloc(maxNodes * 4) as i32*;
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
      a.recordErrorMeta(-1, tok.start, tok.end, tok.kind, failState, out.kind, expBuf[0], expBuf[1], expBuf[2], expBuf[3], expCnt);
      recRecordHabit(a, tok.start, tok.end);
      return;
    }
  }

  a.nodeCount = savedNodeCount;
  if (bestKind == RecoveryKind.None) {
    a.recordErrorMeta(-1, tok.start, tok.end, tok.kind, failState, RecoveryKind.None, expBuf[0], expBuf[1], expBuf[2], expBuf[3], expCnt);
    recRecordHabit(a, tok.start, tok.end);
    return;
  }

  out.kind = bestKind;
  out.errStart = tok.start;
  out.errEnd = tok.end;
  a.recordErrorMeta(-1, tok.start, tok.end, tok.kind, failState, bestKind, expBuf[0], expBuf[1], expBuf[2], expBuf[3], expCnt);
  recRecordHabit(a, tok.start, tok.end);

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
  out.nextTokIdx = tokIdx + 1 if bestKind == RecoveryKind.Substitute else tokIdx; }
}

// EOF completion: close unclosed delimiters/blocks at LEX_EOF (ported from recovery-repair.ts)
export function glrCompleteAtEof(
  tblPtr: usize,
  arenaPtr: CstArena,
  savedHead: usize,
  termMapPtr: usize,
  termMapCount: i32,
  eofTok: Token
): i32 {
  unsafe { let tbl = tblPtr as GlrTableView;
  let eofTermIdx = mapTokToTerm(LEX_EOF, termMapPtr, termMapCount);
  if (savedHead == 0 || eofTermIdx < 0) return -1;

  let failState = topState(savedHead);
  let expBuf = alloc(16) as i32*;
  let expCnt = recCollectExpectedToks(tbl, savedHead, termMapPtr, termMapCount, expBuf);
  arenaPtr.recordErrorMeta(-1, eofTok.start, eofTok.end, LEX_EOF, failState, RecoveryKind.Insert, expBuf[0], expBuf[1], expBuf[2], expBuf[3], expCnt);

  let curHead = cloneStackList(savedHead, 4);
  let accOut = alloc(4) as i32*;
  let synTokPtr = alloc(sizeof(Token));
  let synTok = synTokPtr as Token;
  synTok.start = eofTok.start;
  synTok.end = eofTok.start;

  let limit = tbl.numTerms if tbl.numTerms < termMapCount else termMapCount;
  let maxSteps = recEofMaxCompletions();
  let step = 0;
  while (step < maxSteps && curHead != 0) {
    step += 1;
    // Try preferred EOF closers from RECV table first
    let chosenTerm = -1;
    let bestCost = 0x3fffffff;
    for (let candTerm = 0; candTerm < limit; candTerm++) {
      let candKind = (termMapPtr as i32*)[candTerm ];
      if (candKind == LEX_EOF) continue;
      if (!recHeadAllowsTerm(tbl, curHead, candTerm)) continue;
      let c = recEofCloserPriority(candKind);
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
  } }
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
  unsafe { let tbl = tblPtr as GlrTableView;
  let st = savedHead as GlrStack;
  let hasCtx = (lexPtr as usize) != 0 && lexPtr.hasContextualKeywords();
  let identTermIdx = mapTokToTerm(LEX_IDENT, termMapPtr, termMapCount) if hasCtx else -1;
  let failState = topState(savedHead);
  let expBuf = alloc(16) as i32*;
  let expCnt = recCollectExpectedToks(tbl, savedHead, termMapPtr, termMapCount, expBuf);

  for (let skip = 0; skip <= 4; skip++) {
    let t = lexPtr.tokenAt(tokIdx + skip) as Token;
    let tIdx = mapTokToTerm(t.kind, termMapPtr, termMapCount);
    let isCtx = hasCtx && identTermIdx >= 0 && lexPtr.isContextualTok(t.kind);
    if (skip > 2 && !recIsPanicSyncKind(t.kind) && t.kind != LEX_EOF) {
      continue;
    }
    if (tIdx < 0 && !isCtx) continue;
    for (let d = st.depth - 1; d >= 1; d--) {
      let fState = (st.statesPtr as i32*)[d ];
      let canAct = false;
      if (tIdx >= 0) {
        let act = recLookupAction(tbl, fState, tIdx);
        if (((act >> 24) & 0xff) != GlrAction.Err) canAct = true;
      }
      if (!canAct && isCtx) {
        let idAct = recLookupAction(tbl, fState, identTermIdx);
        if (((idAct >> 24) & 0xff) != GlrAction.Err) canAct = true;
      }
      if (canAct) {
        let firstTok = lexPtr.tokenAt(tokIdx) as Token;
        let errNode = arenaPtr.newNode(CST_ERROR, firstTok.start, t.start if t.start > firstTok.start else firstTok.end);
        arenaPtr.recordErrorMeta(errNode, firstTok.start, t.start if t.start > firstTok.start else firstTok.end, firstTok.kind, failState, RecoveryKind.Delete, expBuf[0], expBuf[1], expBuf[2], expBuf[3], expCnt);
        recRecordHabit(arenaPtr, firstTok.start, firstTok.end);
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
  } }
  return false;
}
