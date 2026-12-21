// SPDX-License-Identifier: AGPL-3.0-or-later
// Table-Driven GLR Parser Runtime with:
//   - Zero-allocation deterministic LR fast path on `Gss` (`isDeterministic()`)
//   - Linear-memory Graph-Structured Stack (`Gss`) + RNGLR epsilon-cycle suppression on splits
//   - Direct O(1) comb table lookup (`glrLookupActionComb` / `glrLookupGotoComb`)
//   - Cursor-breakdown O(1) subtree-reuse incremental GLR parsing
import { ScratchGuard, alloc, scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import {
  DslLexer,
  Token,
  LEX_EOF,
  LEX_IDENT,
  LEX_PUNCT_BASE,
} from "./lexer";
import {
  glrActivePrecTable,
  glrIsPassThroughPrecRule,
  glrIsPreferredSubtree,
  glrPruneStacksByPrec,
} from "./disambig";
import {
  CST_ANON_LIST,
  CST_ERROR,
  CST_NODE_SIZE,
  CstArena,
  CstNode,
  TextEdit,
} from "./cst";
import {
  GlrAction,
  cloneStack,
  cloneStackList,
  copyI32s,
  copyStackInto,
  glrCompleteAtEof,
  glrRecoverLocal,
  GlrRecoveryResult,
  RecoveryKind,
  glrRecoverUnwind,
  GlrStack,
  GlrTableView,
  mapTokToTerm,
  newStack,
  pushFrame,
} from "./recovery";
import { Gss, GSS_NONE } from "./gss";
import {
  GlrCombTable,
  glrLookupActionComb,
  glrLookupGotoComb,
} from "./table-codec";

export function glrAct(op: i32, arg: i32): i32 {
  return (op << 24) | (arg & 0xffffff);
}

export class GlrTable {
  numStates: i32;
  numTerms: i32;
  numNonTerms: i32;
  actionPtr: usize;   // [state * numTerms + termIdx] -> glrAct(op, arg)
  gotoPtr: usize;     // [state * numNonTerms + lhsIdx] -> nextState
  ruleLhsPtr: usize;  // [ruleId] -> lhsIdx
  ruleLenPtr: usize;  // [ruleId] -> rhs symbol count
  ruleKindPtr: usize; // [ruleId] -> CST node kind
  conflictPtr: usize; // [offset]: count, act0, act1, ...
}

// ============================================================================
// Low-level explicit pointer arithmetic helpers (Stage-0 / C23 / WASM safe)
// ============================================================================

@inline
function glrLoadI32(base: usize, idx: i32): i32 {
  let p = (base + ((idx as usize) * 4usize)) as i32*;
  return p[0];
}

@inline
function glrStoreI32(base: usize, idx: i32, val: i32): void {
  let p = (base + ((idx as usize) * 4usize)) as i32*;
  p[0] = val;
}

@inline
function glrLoadU8(base: usize, idx: i32): i32 {
  let p = (base + (idx as usize)) as u8*;
  return p[0] as i32;
}

@inline
function glrStoreU8(base: usize, idx: i32, val: i32): void {
  let p = (base + (idx as usize)) as u8*;
  p[0] = val as u8;
}

@inline
function glrLoadTok(toksPtr: usize, idx: i32): Token {
  return (toksPtr + (((idx as usize) * (sizeof(Token) as usize)))) as Token;
}

// ============================================================================
// Active comb table binding & runtime telemetry
// ============================================================================

let gActiveCombTblPtr: usize = 0;
let gLastCombLookups: i32 = 0;
let gLastGssUsed: bool = false;
let gLastGssMerges: i32 = 0;
let gLastGssEdgeDedups: i32 = 0;
let gLastGssEpsDedups: i32 = 0;
let gLastGssPeakNodes: i32 = 0;
let gLastIncReused: bool = false;
let gLastIncSubtreeShifts: i32 = 0;
let gLastIncReuseCandidates: i32 = 0;

export function glrSetActiveCombTable(ctPtr: usize): void {
  gActiveCombTblPtr = ctPtr;
}

export function glrActiveCombTable(): usize {
  return gActiveCombTblPtr;
}

export function glrLastCombLookups(): i32 {
  return gLastCombLookups;
}

export function glrLastGssUsed(): bool {
  return gLastGssUsed;
}

export function glrLastGssMerges(): i32 {
  return gLastGssMerges;
}

export function glrLastGssEdgeDedups(): i32 {
  return gLastGssEdgeDedups;
}

export function glrLastGssEpsDedups(): i32 {
  return gLastGssEpsDedups;
}

export function glrLastGssPeakNodes(): i32 {
  return gLastGssPeakNodes;
}

export function glrLastIncrementalReused(): bool {
  return gLastIncReused;
}

export function glrLastIncSubtreeShifts(): i32 {
  return gLastIncSubtreeShifts;
}

export function glrLastIncReuseCandidates(): i32 {
  return gLastIncReuseCandidates;
}

@inline
function glrLookupAction(
  combTblPtr: usize,
  actionPtr: usize,
  numTerms: i32,
  st: i32,
  termIdx: i32
): i32 {
  if (combTblPtr != 0) {
    gLastCombLookups += 1;
    return glrLookupActionComb(combTblPtr as GlrCombTable, st, termIdx);
  }
  return glrLoadI32(actionPtr, st * numTerms + termIdx);
}

@inline
function glrLookupGoto(
  combTblPtr: usize,
  gotoPtr: usize,
  numNonTerms: i32,
  st: i32,
  lhs: i32
): i32 {
  if (combTblPtr != 0) {
    gLastCombLookups += 1;
    return glrLookupGotoComb(combTblPtr as GlrCombTable, st, lhs);
  }
  return glrLoadI32(gotoPtr, st * numNonTerms + lhs);
}

// ============================================================================
// Deterministic stack undo buffer (for zero-alloc error recovery & split-gt)
// ============================================================================

class GlrUndoBuffer {
  idxPtr: usize;
  stPtr: usize;
  ndPtr: usize;
  gnPtr: usize;
  soPtr: usize;
  eoPtr: usize;
  cap: i32;
  count: i32;
  watermark: i32;
  savedDepth: i32;
  savedReduce: i32;
}

@alloc(ManualScratch)
function initUndoBuf(cap: i32): GlrUndoBuffer {
  let uPtr = scratchAlloc(sizeof(GlrUndoBuffer) as usize);
  let u = uPtr as GlrUndoBuffer;
  let bytes = (cap as usize) * 4usize;
  u.idxPtr = scratchAlloc(bytes);
  u.stPtr = scratchAlloc(bytes);
  u.ndPtr = scratchAlloc(bytes);
  u.gnPtr = scratchAlloc(bytes);
  u.soPtr = scratchAlloc(bytes);
  u.eoPtr = scratchAlloc(bytes);
  u.cap = cap;
  u.count = 0;
  u.watermark = 0;
  u.savedDepth = 0;
  u.savedReduce = 0;
  return u;
}

@alloc(ManualScratch)
function growUndoBuf(u: GlrUndoBuffer, newCap: i32): void {
  if (newCap <= u.cap) return;
  let bytes = (newCap as usize) * 4usize;
  let ni = scratchAlloc(bytes);
  let ns = scratchAlloc(bytes);
  let nn = scratchAlloc(bytes);
  let ng = scratchAlloc(bytes);
  let nso = scratchAlloc(bytes);
  let neo = scratchAlloc(bytes);
  if (u.count > 0) {
    copyI32s(ni, u.idxPtr, u.count);
    copyI32s(ns, u.stPtr, u.count);
    copyI32s(nn, u.ndPtr, u.count);
    copyI32s(ng, u.gnPtr, u.count);
    copyI32s(nso, u.soPtr, u.count);
    copyI32s(neo, u.eoPtr, u.count);
  }
  u.idxPtr = ni;
  u.stPtr = ns;
  u.ndPtr = nn;
  u.gnPtr = ng;
  u.soPtr = nso;
  u.eoPtr = neo;
  u.cap = newCap;
}

@alloc(ManualScratch)
function copyGssDetIntoStack(gss: Gss, dstPtr: usize): void {
  let dLen = gss.detLen;
  let dst = dstPtr as GlrStack;
  if (dLen > dst.cap) {
    let nc = dLen * 2;
    let ns = scratchAlloc((nc as usize) * 4usize);
    let nn = scratchAlloc((nc as usize) * 4usize);
    dst.statesPtr = ns;
    dst.nodesPtr = nn;
    dst.cap = nc;
  }
  if (dLen > 0) {
    copyI32s(dst.statesPtr, gss.detStatesPtr, dLen);
    copyI32s(dst.nodesPtr, gss.detCstValsPtr, dLen);
  }
  dst.depth = dLen;
  dst.reduceCount = gss.detReduceCount;
  dst.next = 0;
}

@alloc(ManualScratch)
function applyUndoToStack(u: GlrUndoBuffer, stackPtr: usize): void {
  let s = stackPtr as GlrStack;
  if (u.savedDepth > s.cap) {
    let nc = u.savedDepth * 2;
    let ns = scratchAlloc((nc as usize) * 4usize);
    let nn = scratchAlloc((nc as usize) * 4usize);
    if (s.depth > 0) {
      copyI32s(ns, s.statesPtr, s.depth);
      copyI32s(nn, s.nodesPtr, s.depth);
    }
    s.statesPtr = ns;
    s.nodesPtr = nn;
    s.cap = nc;
  }
  let cnt = u.count;
  for (let i = 0; i < cnt; i += 1) {
    let k = glrLoadI32(u.idxPtr, i);
    glrStoreI32(s.statesPtr, k, glrLoadI32(u.stPtr, i));
    glrStoreI32(s.nodesPtr, k, glrLoadI32(u.ndPtr, i));
  }
  s.depth = u.savedDepth;
  s.reduceCount = u.savedReduce;
}

function importStackIntoGssDet(gss: Gss, stackPtr: usize, curGen: i32): void {
  let s = stackPtr as GlrStack;
  gss.reset();
  let d = s.depth;
  for (let i = 0; i < d; i += 1) {
    let st = glrLoadI32(s.statesPtr, i);
    let nd = glrLoadI32(s.nodesPtr, i);
    gss.detPushAt(st, nd, curGen if i == d - 1 else i, -1, -1);
  }
  gss.detReduceCount = s.reduceCount;
}

@alloc(ManualScratch)
function ensureBackupCap(stackPtr: usize, minCap: i32): void {
  let s = stackPtr as GlrStack;
  if (minCap <= s.cap) return;
  let nc = minCap * 2;
  let ns = scratchAlloc((nc as usize) * 4usize);
  let nn = scratchAlloc((nc as usize) * 4usize);
  if (s.depth > 0) {
    copyI32s(ns, s.statesPtr, s.depth);
    copyI32s(nn, s.nodesPtr, s.depth);
  }
  s.statesPtr = ns;
  s.nodesPtr = nn;
  s.cap = nc;
}

// ============================================================================
// CST reduction helpers (shared between deterministic fast path & GSS/RNGLR)
// ============================================================================

@inline
function fastNewNode(a: CstArena, kind: i32, start: i32, end: i32): i32 {
  let id = a.nodeCount;
  if (id >= a.nodeCap) {
    a.growNodes();
  }
  a.nodeCount = id + 1;
  let n = (a.nodesPtr + ((id as usize) * (CST_NODE_SIZE as usize))) as CstNode;
  n.kind = kind;
  n.start = start;
  n.end = end;
  n.firstChild = -1;
  n.lastChild = -1;
  n.nextSibling = -1;
  n.fieldId = -1;
  return id;
}

@inline
function attachChildrenFast(
  arenaPtr: CstArena,
  a: CstArena,
  outNode: i32,
  sNodes: usize,
  base: i32,
  rlen: i32,
  tokStart: i32,
  setEmptySpan: bool
): void {
  let aNodes = a.nodesPtr;
  let pn = (aNodes + ((outNode as usize) * (CST_NODE_SIZE as usize))) as CstNode;
  let pFirst = -1;
  let pLast = -1;
  let pStart = -1;
  let pEnd = -1;
  for (let i = 0; i < rlen; i += 1) {
    let cid = glrLoadI32(sNodes, base + i);
    if (cid < 0) continue;
    let cn = (aNodes + ((cid as usize) * (CST_NODE_SIZE as usize))) as CstNode;
    if (cn.kind == CST_ANON_LIST) {
      if (cn.fieldId < 0) {
        let f = cn.firstChild;
        let l = cn.lastChild;
        if (f >= 0) {
          if (pFirst < 0) pFirst = f;
          else ((aNodes + ((pLast as usize) * (CST_NODE_SIZE as usize))) as CstNode).nextSibling = f;
          pLast = l;
          ((aNodes + ((l as usize) * (CST_NODE_SIZE as usize))) as CstNode).nextSibling = -1;
          if (cn.start >= 0 && (pStart < 0 || cn.start < pStart)) pStart = cn.start;
          if (cn.end > pEnd) pEnd = cn.end;
        }
      } else {
        pn.firstChild = pFirst;
        pn.lastChild = pLast;
        pn.start = pStart;
        pn.end = pEnd;
        arenaPtr.spliceOrAdd(outNode, cid, false, -1);
        pn = (a.nodesPtr + ((outNode as usize) * (CST_NODE_SIZE as usize))) as CstNode;
        pFirst = pn.firstChild;
        pLast = pn.lastChild;
        pStart = pn.start;
        pEnd = pn.end;
      }
    } else {
      cn.nextSibling = -1;
      if (pFirst < 0) pFirst = cid;
      else ((aNodes + ((pLast as usize) * (CST_NODE_SIZE as usize))) as CstNode).nextSibling = cid;
      pLast = cid;
      if (cn.start >= 0 && (pStart < 0 || cn.start < pStart)) pStart = cn.start;
      if (cn.end > pEnd) pEnd = cn.end;
    }
  }
  pn.firstChild = pFirst;
  pn.lastChild = pLast;
  pn.end = pEnd;
  if (setEmptySpan && pStart < 0) {
    pn.start = tokStart;
    pn.end = tokStart;
  } else {
    pn.start = pStart;
  }
}

function buildReducedNodeShared(
  a: CstArena,
  rawKind: i32,
  rhsPtr: usize,
  rlen: i32,
  tokStart: i32
): i32 {
  let isAnon = (rawKind & 0x40000000) != 0;
  let fieldId = (rawKind >> 16) & 0x3fff;
  if (isAnon) {
    if (rlen == 0) return -1;
    if (rlen == 1) {
      let cid = glrLoadI32(rhsPtr, 0);
      if (cid < 0) return -1;
      if (fieldId > 0) {
        let outN = a.detachCopy(cid);
        if ((a.nodePtr(outN) as CstNode).fieldId < 0) a.setField(outN, fieldId);
        return outN;
      }
      return cid;
    }
    let nonEmpty = 0;
    let onlyId = -1;
    for (let i = 0; i < rlen; i += 1) {
      let cid = glrLoadI32(rhsPtr, i);
      if (cid >= 0) {
        nonEmpty += 1;
        onlyId = cid;
      }
    }
    if (nonEmpty == 0) return -1;
    if (nonEmpty == 1) {
      if (fieldId > 0) {
        let outN = a.detachCopy(onlyId);
        if ((a.nodePtr(outN) as CstNode).fieldId < 0) a.setField(outN, fieldId);
        return outN;
      }
      return onlyId;
    }
    let listNode = fastNewNode(a, CST_ANON_LIST, -1, -1);
    if (fieldId > 0) a.setField(listNode, fieldId);
    for (let j = 0; j < rlen; j += 1) {
      let cid = glrLoadI32(rhsPtr, j);
      if (cid >= 0) a.spliceOrAdd(listNode, cid, true, -1);
    }
    return listNode;
  }

  let rkind = rawKind & 0xffff;
  if (fieldId == 0 && rlen >= 1 && rlen <= 2 && glrIsPassThroughPrecRule(rkind)) {
    if (rlen == 1) {
      let cid = glrLoadI32(rhsPtr, 0);
      if (cid >= 0 && (a.nodePtr(cid) as CstNode).kind != CST_ANON_LIST) return cid;
    } else {
      let c0 = glrLoadI32(rhsPtr, 0);
      let c1 = glrLoadI32(rhsPtr, 1);
      if (c0 >= 0 && c1 < 0 && (a.nodePtr(c0) as CstNode).kind != CST_ANON_LIST) return c0;
    }
  }

  let outNode = fastNewNode(a, rkind, -1, -1);
  if (fieldId > 0) a.setField(outNode, fieldId);
  for (let i = 0; i < rlen; i += 1) {
    let cid = glrLoadI32(rhsPtr, i);
    if (cid >= 0) a.spliceOrAdd(outNode, cid, true, -1);
  }
  let pn = a.nodePtr(outNode) as CstNode;
  if (pn.start < 0) {
    pn.start = tokStart;
    pn.end = tokStart;
  }
  return outNode;
}

// ============================================================================
// Split-`>>` helpers for nested generics
// ============================================================================

function isSplittableGtRun(lex: DslLexer, tok: Token): bool {
  if ((lex as usize) == 0 || tok.kind == LEX_EOF) return false;
  if (tok.end - tok.start < 2) return false;
  for (let i = tok.start; i < tok.end; i += 1) {
    if (glrLoadU8(lex.srcPtr, i) != '>') return false;
  }
  return true;
}

function makeSplitGtToken(synTokPtr: usize, origTok: Token, gtTokKind: i32, offset: i32): Token {
  let t = synTokPtr as Token;
  t.kind = gtTokKind;
  t.start = origTok.start + offset;
  t.end = t.start + 1;
  return t;
}

// ============================================================================
// Linear-memory GSS + RNGLR Step Engine (ACTOR + REDUCER worklists)
// ============================================================================

const GSS_ACTOR_INIT_CAP: i32 = 128;
const GSS_RED_INIT_CAP: i32 = 256;
const GSS_MAX_REDUCE_PATHS: i32 = 64;
const GSS_MAX_STEP_ITERS: i32 = 32768;

class GssStepCtx {
  actorQueuePtr: usize;
  actorHead: i32;
  actorTail: i32;
  actorCap: i32;

  redFromPtr: usize;
  redEdgePtr: usize;
  redProdPtr: usize;
  redHead: i32;
  redTail: i32;
  redCap: i32;

  queuedTagPtr: usize;
  actorDoneTagPtr: usize;
  nodeTagCap: i32;
  stepTag: i32;

  pathBufPtr: usize;
  rhsBufPtr: usize;
  pathCap: i32;
  rhsCap: i32;
}

@alloc(ManualScratch)
function initGssStepCtx(): GssStepCtx {
  let p = scratchAlloc(sizeof(GssStepCtx) as usize);
  let ctx = p as GssStepCtx;
  ctx.actorCap = GSS_ACTOR_INIT_CAP;
  ctx.actorQueuePtr = scratchAlloc((ctx.actorCap as usize) * 4usize);
  ctx.actorHead = 0;
  ctx.actorTail = 0;

  ctx.redCap = GSS_RED_INIT_CAP;
  ctx.redFromPtr = scratchAlloc((ctx.redCap as usize) * 4usize);
  ctx.redEdgePtr = scratchAlloc((ctx.redCap as usize) * 4usize);
  ctx.redProdPtr = scratchAlloc((ctx.redCap as usize) * 4usize);
  ctx.redHead = 0;
  ctx.redTail = 0;

  ctx.nodeTagCap = 256;
  ctx.queuedTagPtr = scratchAlloc((ctx.nodeTagCap as usize) * 4usize);
  ctx.actorDoneTagPtr = scratchAlloc((ctx.nodeTagCap as usize) * 4usize);
  for (let i = 0; i < ctx.nodeTagCap; i += 1) {
    glrStoreI32(ctx.queuedTagPtr, i, 0);
    glrStoreI32(ctx.actorDoneTagPtr, i, 0);
  }
  ctx.stepTag = 0;

  ctx.pathCap = 512;
  ctx.pathBufPtr = scratchAlloc((ctx.pathCap as usize) * 4usize);
  ctx.rhsCap = 64;
  ctx.rhsBufPtr = scratchAlloc((ctx.rhsCap as usize) * 4usize);
  return ctx;
}

@alloc(ManualScratch)
function ensureStepNodeTagCap(ctx: GssStepCtx, needed: i32): void {
  if (needed <= ctx.nodeTagCap) return;
  let nc = ctx.nodeTagCap;
  while (nc < needed) nc = nc * 2;
  let nq = scratchAlloc((nc as usize) * 4usize);
  let nd = scratchAlloc((nc as usize) * 4usize);
  copyI32s(nq, ctx.queuedTagPtr, ctx.nodeTagCap);
  copyI32s(nd, ctx.actorDoneTagPtr, ctx.nodeTagCap);
  for (let i = ctx.nodeTagCap; i < nc; i += 1) {
    glrStoreI32(nq, i, 0);
    glrStoreI32(nd, i, 0);
  }
  ctx.queuedTagPtr = nq;
  ctx.actorDoneTagPtr = nd;
  ctx.nodeTagCap = nc;
}

@alloc(ManualScratch)
function pushActorNode(ctx: GssStepCtx, gss: Gss, nid: i32): void {
  if (nid < 0) return;
  ensureStepNodeTagCap(ctx, nid + 1);
  if (glrLoadI32(ctx.queuedTagPtr, nid) == ctx.stepTag) return;
  glrStoreI32(ctx.queuedTagPtr, nid, ctx.stepTag);
  if (ctx.actorTail >= ctx.actorCap) {
    let nc = ctx.actorCap * 2;
    let nq = scratchAlloc((nc as usize) * 4usize);
    copyI32s(nq, ctx.actorQueuePtr, ctx.actorTail);
    ctx.actorQueuePtr = nq;
    ctx.actorCap = nc;
  }
  glrStoreI32(ctx.actorQueuePtr, ctx.actorTail, nid);
  ctx.actorTail += 1;
}

@alloc(ManualScratch)
function pushReducerItem(ctx: GssStepCtx, fromNode: i32, firstEdgeId: i32, prodId: i32): void {
  if (ctx.redTail >= ctx.redCap) {
    let nc = ctx.redCap * 2;
    let nf = scratchAlloc((nc as usize) * 4usize);
    let ne = scratchAlloc((nc as usize) * 4usize);
    let np = scratchAlloc((nc as usize) * 4usize);
    copyI32s(nf, ctx.redFromPtr, ctx.redTail);
    copyI32s(ne, ctx.redEdgePtr, ctx.redTail);
    copyI32s(np, ctx.redProdPtr, ctx.redTail);
    ctx.redFromPtr = nf;
    ctx.redEdgePtr = ne;
    ctx.redProdPtr = np;
    ctx.redCap = nc;
  }
  let idx = ctx.redTail;
  glrStoreI32(ctx.redFromPtr, idx, fromNode);
  glrStoreI32(ctx.redEdgePtr, idx, firstEdgeId);
  glrStoreI32(ctx.redProdPtr, idx, prodId);
  ctx.redTail = idx + 1;
}

@alloc(ManualScratch)
function ensureStepPathCap(ctx: GssStepCtx, pathInts: i32, rhsInts: i32): void {
  if (pathInts > ctx.pathCap) {
    let nc = ctx.pathCap;
    while (nc < pathInts) nc = nc * 2;
    ctx.pathBufPtr = scratchAlloc((nc as usize) * 4usize);
    ctx.pathCap = nc;
  }
  if (rhsInts > ctx.rhsCap) {
    let nc = ctx.rhsCap;
    while (nc < rhsInts) nc = nc * 2;
    ctx.rhsBufPtr = scratchAlloc((nc as usize) * 4usize);
    ctx.rhsCap = nc;
  }
}

// Local ambiguity packing: when an edge (w -> targetNode) already exists with the same
// (kind, start, end), keep only the precedence-preferred subtree instead of creating
// exponential parallel duplicate-span edges.
function gssAddOrPackEdge(
  gss: Gss,
  a: CstArena,
  w: i32,
  targetNode: i32,
  outNode: i32,
  startOff: i32,
  endOff: i32,
  redCnt: i32,
  precTblPtr: usize
): i32 {
  if (outNode >= 0 && gss.nodeEdgeCount(w) > 0) {
    let outN = a.nodePtr(outNode) as CstNode;
    let oKind = outN.kind;
    let oStart = outN.start;
    let oEnd = outN.end;
    let eid = gss.nodeFirstEdge(w);
    while (eid >= 0) {
      if (gss.edgeTarget(eid) == targetNode) {
        let existingCst = gss.edgeCstVal(eid);
        if (existingCst == outNode) {
          gss.edgeDedupCount += 1;
          return eid;
        }
        if (existingCst >= 0) {
          let exN = a.nodePtr(existingCst) as CstNode;
          if (exN.kind == oKind && exN.start == oStart && exN.end == oEnd) {
            let exRed = gss.edgeReduceCount(eid);
            if (glrIsPreferredSubtree(a, outNode, existingCst, redCnt, exRed, precTblPtr)) {
              glrStoreI32(gss.edgeCstValPtr, eid, outNode);
              glrStoreI32(gss.edgeReduceCountPtr, eid, redCnt);
            }
            gss.edgeDedupCount += 1;
            return eid;
          }
        }
      }
      eid = gss.edgeNext(eid);
    }
  }
  return gss.addEdgeEx(w, targetNode, outNode, startOff, endOff, 0, redCnt);
}

function enqueueNewEdgeReductions(
  ctx: GssStepCtx,
  combTblPtr: usize,
  tbl: GlrTableView,
  gss: Gss,
  w: i32,
  newEdgeId: i32,
  termIdx: i32,
  identTermIdx: i32,
  isCtxTok: bool,
  curStepGen: i32
): void {
  let wState = gss.nodeState(w);
  let ruleLenPtr = tbl.ruleLenPtr;
  let ruleLhsPtr = tbl.ruleLhsPtr;
  let conflictPtr = tbl.conflictPtr;

  for (let pass = 0; pass < 2; pass += 1) {
    let tIdx = termIdx if pass == 0 else identTermIdx;
    if (pass == 1 && (!isCtxTok || identTermIdx < 0 || identTermIdx == termIdx)) break;
    if (tIdx < 0) continue;
    let act = glrLookupAction(combTblPtr, tbl.actionPtr, tbl.numTerms, wState, tIdx);
    let op = (act >> 24) & 0xff;
    let arg = act & 0xffffff;
    if (op == GlrAction.Reduce) {
      if (glrLoadI32(ruleLenPtr, arg) >= 1) {
        pushReducerItem(ctx, w, newEdgeId, arg);
      } else {
        let lhs = glrLoadI32(ruleLhsPtr, arg);
        let nextSt = glrLookupGoto(combTblPtr, tbl.gotoPtr, tbl.numNonTerms, wState, lhs);
        let wEps = gss.mergeOrGetNode(nextSt, curStepGen);
        ensureStepNodeTagCap(ctx, wEps + 1);
        if (glrLoadI32(ctx.actorDoneTagPtr, wEps) == ctx.stepTag) {
          let ee = gss.nodeFirstEdge(wEps);
          while (ee >= 0) {
            if (gss.edgeTarget(ee) == w) {
              enqueueNewEdgeReductions(ctx, combTblPtr, tbl, gss, wEps, ee, termIdx, identTermIdx, isCtxTok, curStepGen);
            }
            ee = gss.edgeNext(ee);
          }
        }
      }
    } else if (op == GlrAction.Split) {
      let cnt = glrLoadI32(conflictPtr, arg);
      for (let ci = 0; ci < cnt; ci += 1) {
        let subAct = glrLoadI32(conflictPtr, arg + 1 + ci);
        let subOp = (subAct >> 24) & 0xff;
        let subArg = subAct & 0xffffff;
        if (subOp == GlrAction.Reduce) {
          if (glrLoadI32(ruleLenPtr, subArg) >= 1) {
            pushReducerItem(ctx, w, newEdgeId, subArg);
          } else {
            let lhs = glrLoadI32(ruleLhsPtr, subArg);
            let nextSt = glrLookupGoto(combTblPtr, tbl.gotoPtr, tbl.numNonTerms, wState, lhs);
            let wEps = gss.mergeOrGetNode(nextSt, curStepGen);
            ensureStepNodeTagCap(ctx, wEps + 1);
            if (glrLoadI32(ctx.actorDoneTagPtr, wEps) == ctx.stepTag) {
              let ee = gss.nodeFirstEdge(wEps);
              while (ee >= 0) {
                if (gss.edgeTarget(ee) == w) {
                  enqueueNewEdgeReductions(ctx, combTblPtr, tbl, gss, wEps, ee, termIdx, identTermIdx, isCtxTok, curStepGen);
                }
                ee = gss.edgeNext(ee);
              }
            }
          }
        }
      }
    }
  }
}

@alloc(ManualScratch)
function gssProcessOneAction(
  ctx: GssStepCtx,
  gss: Gss,
  combTblPtr: usize,
  tbl: GlrTableView,
  a: CstArena,
  u: i32,
  uState: i32,
  act: i32,
  tok: Token,
  curStepGen: i32,
  nextStepGen: i32,
  termIdx: i32,
  identTermIdx: i32,
  isCtxTok: bool,
  leafId: i32,
  precTblPtr: usize,
  acceptOut: i32*,
  acceptRedOut: i32*
): void {
  let op = (act >> 24) & 0xff;
  let arg = act & 0xffffff;

  if (op == GlrAction.Accept) {
    let eid = gss.nodeFirstEdge(u);
    while (eid >= 0) {
      let candCst = gss.edgeCstVal(eid);
      let candRed = gss.edgeReduceCount(eid);
      if (candCst >= 0) {
        let curBest = acceptOut[0];
        if (curBest < 0 || glrIsPreferredSubtree(a, candCst, curBest, candRed, acceptRedOut[0], precTblPtr)) {
          acceptOut[0] = candCst;
          acceptRedOut[0] = candRed;
        }
      }
      eid = gss.edgeNext(eid);
    }
    return;
  }

  if (op == GlrAction.Shift) {
    let prevNodes = gss.nodeCount;
    let v = gss.mergeOrGetNode(arg, nextStepGen);
    let uRed = gss.nodeReduceCount(u);
    if (gss.nodeCount > prevNodes) {
      gss.setNodeReduceCount(v, uRed);
      gss.pushNextHead(v);
    } else if (uRed < gss.nodeReduceCount(v)) {
      gss.setNodeReduceCount(v, uRed);
    }
    gss.addEdgeEx(v, u, leafId, tok.start, tok.end, 0, uRed);
    return;
  }

  if (op == GlrAction.Reduce) {
    let rlen = glrLoadI32(tbl.ruleLenPtr, arg);
    if (rlen == 0) {
      // RNGLR epsilon / 0-pop reduction with cycle suppression on (state, gen, ruleId).
      ensureStepPathCap(ctx, 8, 4);
      let emitted = gss.rnglrEnumerateRightNullable(u, 0, 0, arg, ctx.pathBufPtr as i32*, 1);
      if (emitted <= 0) return;
      let rawKind = glrLoadI32(tbl.ruleKindPtr, arg);
      let outNode = buildReducedNodeShared(a, rawKind, ctx.rhsBufPtr, 0, tok.start);
      let lhs = glrLoadI32(tbl.ruleLhsPtr, arg);
      let nextSt = glrLookupGoto(combTblPtr, tbl.gotoPtr, tbl.numNonTerms, uState, lhs);
      let redCnt = gss.nodeReduceCount(u) + 1;
      let prevNodes = gss.nodeCount;
      let w = gss.mergeOrGetNode(nextSt, curStepGen);
      let isNewW = gss.nodeCount > prevNodes;
      if (isNewW || redCnt < gss.nodeReduceCount(w)) {
        gss.setNodeReduceCount(w, redCnt);
      }
      let prevEdges = gss.edgeCount;
      let eid = gssAddOrPackEdge(gss, a, w, u, outNode, tok.start, tok.start, redCnt, precTblPtr);
      let edgeUpdated = gss.edgeCount > prevEdges || (outNode >= 0 && gss.edgeCstVal(eid) == outNode);
      ensureStepNodeTagCap(ctx, w + 1);
      if (glrLoadI32(ctx.queuedTagPtr, w) != ctx.stepTag) {
        pushActorNode(ctx, gss, w);
      } else if (edgeUpdated && glrLoadI32(ctx.actorDoneTagPtr, w) == ctx.stepTag) {
        enqueueNewEdgeReductions(ctx, combTblPtr, tbl, gss, w, eid, termIdx, identTermIdx, isCtxTok, curStepGen);
      }
    } else {
      let eid = gss.nodeFirstEdge(u);
      while (eid >= 0) {
        pushReducerItem(ctx, u, eid, arg);
        eid = gss.edgeNext(eid);
      }
    }
  }
}

@alloc(ManualScratch)
function gssStepToken(
  ctx: GssStepCtx,
  gss: Gss,
  combTblPtr: usize,
  tbl: GlrTableView,
  a: CstArena,
  termIdx: i32,
  identTermIdx: i32,
  isCtxTok: bool,
  tok: Token,
  curStepGen: i32,
  nextStepGen: i32,
  acceptOut: i32*
): i32 {
  acceptOut[0] = -1;
  let acceptRedBox = scratchAlloc(4) as i32*;
  acceptRedBox[0] = 0x3fffffff;

  ctx.stepTag += 1;
  if (ctx.stepTag == 0) {
    ctx.stepTag = 1;
    for (let i = 0; i < ctx.nodeTagCap; i += 1) {
      glrStoreI32(ctx.queuedTagPtr, i, 0);
      glrStoreI32(ctx.actorDoneTagPtr, i, 0);
    }
  }
  ctx.actorHead = 0;
  ctx.actorTail = 0;
  ctx.redHead = 0;
  ctx.redTail = 0;
  gss.nextHeadCount = 0;
  gss.rnglrClearEpsilon();

  let precTblPtr = glrActivePrecTable();
  let kwLeaf = -1;
  let idLeaf = -1;
  let ruleLhsPtr = tbl.ruleLhsPtr;
  let ruleLenPtr = tbl.ruleLenPtr;
  let ruleKindPtr = tbl.ruleKindPtr;
  let conflictPtr = tbl.conflictPtr;

  ensureStepNodeTagCap(ctx, gss.nodeCount + 4);
  for (let hi = 0; hi < gss.activeHeadCount; hi += 1) {
    let hid = gss.activeHeadAt(hi);
    pushActorNode(ctx, gss, hid);
  }

  let iters = 0;
  while (iters < GSS_MAX_STEP_ITERS && (ctx.actorHead < ctx.actorTail || ctx.redHead < ctx.redTail)) {
    iters += 1;
    if (ctx.actorHead < ctx.actorTail) {
      let u = glrLoadI32(ctx.actorQueuePtr, ctx.actorHead);
      ctx.actorHead += 1;
      ensureStepNodeTagCap(ctx, u + 1);
      glrStoreI32(ctx.actorDoneTagPtr, u, ctx.stepTag);
      let uState = gss.nodeState(u);

      for (let pass = 0; pass < 2; pass += 1) {
        let tIdx = termIdx if pass == 0 else identTermIdx;
        if (pass == 1 && (!isCtxTok || identTermIdx < 0 || identTermIdx == termIdx)) break;
        if (tIdx < 0) continue;
        let act = glrLookupAction(combTblPtr, tbl.actionPtr, tbl.numTerms, uState, tIdx);
        let op = (act >> 24) & 0xff;
        if (op == GlrAction.Err) continue;

        let leafId = -1;
        if (op == GlrAction.Shift || op == GlrAction.Split) {
          if (pass == 0) {
            if (kwLeaf < 0) kwLeaf = fastNewNode(a, tok.kind, tok.start, tok.end);
            leafId = kwLeaf;
          } else {
            if (idLeaf < 0) idLeaf = fastNewNode(a, LEX_IDENT, tok.start, tok.end);
            leafId = idLeaf;
          }
        }

        if (op == GlrAction.Split) {
          let cOff = act & 0xffffff;
          let cnt = glrLoadI32(conflictPtr, cOff);
          for (let ci = 0; ci < cnt; ci += 1) {
            let subAct = glrLoadI32(conflictPtr, cOff + 1 + ci);
            gssProcessOneAction(
              ctx, gss, combTblPtr, tbl, a, u, uState, subAct, tok,
              curStepGen, nextStepGen, termIdx, identTermIdx, isCtxTok,
              leafId, precTblPtr, acceptOut, acceptRedBox
            );
          }
        } else {
          gssProcessOneAction(
            ctx, gss, combTblPtr, tbl, a, u, uState, act, tok,
            curStepGen, nextStepGen, termIdx, identTermIdx, isCtxTok,
            leafId, precTblPtr, acceptOut, acceptRedBox
          );
        }
      }
      continue;
    }

    // Drain REDUCER queue entry
    let rIdx = ctx.redHead;
    ctx.redHead += 1;
    let firstEdgeId = glrLoadI32(ctx.redEdgePtr, rIdx);
    let prodId = glrLoadI32(ctx.redProdPtr, rIdx);
    let rlen = glrLoadI32(ruleLenPtr, prodId);
    let rawKind = glrLoadI32(ruleKindPtr, prodId);
    let lhs = glrLoadI32(ruleLhsPtr, prodId);
    let rem = rlen - 1;
    let midNode = gss.edgeTarget(firstEdgeId);
    let firstCst = gss.edgeCstVal(firstEdgeId);
    let baseRed = gss.edgeReduceCount(firstEdgeId);

    ensureStepPathCap(ctx, GSS_MAX_REDUCE_PATHS * (rem + 2), rlen + 2);
    let nPaths = gss.enumeratePaths(midNode, rem, ctx.pathBufPtr as i32*, GSS_MAX_REDUCE_PATHS);
    let stride = rem + 1;

    for (let pi = 0; pi < nPaths; pi += 1) {
      let pOff = pi * stride;
      let targetNode = glrLoadI32(ctx.pathBufPtr, pOff);
      for (let k = 0; k < rem; k += 1) {
        glrStoreI32(ctx.rhsBufPtr, k, glrLoadI32(ctx.pathBufPtr, pOff + 1 + k));
      }
      glrStoreI32(ctx.rhsBufPtr, rem, firstCst);

      let outNode = buildReducedNodeShared(a, rawKind, ctx.rhsBufPtr, rlen, tok.start);
      let tState = gss.nodeState(targetNode);
      let nextSt = glrLookupGoto(combTblPtr, tbl.gotoPtr, tbl.numNonTerms, tState, lhs);
      let eStart = tok.start;
      let eEnd = tok.start;
      if (outNode >= 0) {
        let on = a.nodePtr(outNode) as CstNode;
        if (on.start >= 0) {
          eStart = on.start;
          eEnd = on.end;
        }
      }
      let redCnt = baseRed + 1;
      let prevNodes = gss.nodeCount;
      let w = gss.mergeOrGetNode(nextSt, curStepGen);
      let isNewW = gss.nodeCount > prevNodes;
      if (isNewW || redCnt < gss.nodeReduceCount(w)) {
        gss.setNodeReduceCount(w, redCnt);
      }
      let prevEdges = gss.edgeCount;
      let eid = gssAddOrPackEdge(gss, a, w, targetNode, outNode, eStart, eEnd, redCnt, precTblPtr);
      let edgeUpdated = gss.edgeCount > prevEdges || (outNode >= 0 && gss.edgeCstVal(eid) == outNode);
      ensureStepNodeTagCap(ctx, w + 1);
      if (glrLoadI32(ctx.queuedTagPtr, w) != ctx.stepTag) {
        pushActorNode(ctx, gss, w);
      } else if (edgeUpdated && glrLoadI32(ctx.actorDoneTagPtr, w) == ctx.stepTag) {
        enqueueNewEdgeReductions(ctx, combTblPtr, tbl, gss, w, eid, termIdx, identTermIdx, isCtxTok, curStepGen);
      }
    }
  }

  gLastGssMerges = gss.mergeCount;
  gLastGssEdgeDedups = gss.edgeDedupCount;
  gLastGssEpsDedups = gss.epsDedupCount;
  if (gss.nodeCount > gLastGssPeakNodes) gLastGssPeakNodes = gss.nodeCount;

  return gss.nextHeadCount;
}

@alloc(ManualScratch)
function gssExtractLinearStack(gss: Gss, headNode: i32): usize {
  let cap = 64;
  let states = scratchAlloc((cap as usize) * 4usize);
  let nodes = scratchAlloc((cap as usize) * 4usize);
  let len = 0;
  let cur = headNode;
  while (cur >= 0 && len < 4096) {
    if (len >= cap) {
      let nc = cap * 2;
      let ns = scratchAlloc((nc as usize) * 4usize);
      let nn = scratchAlloc((nc as usize) * 4usize);
      copyI32s(ns, states, len);
      copyI32s(nn, nodes, len);
      states = ns;
      nodes = nn;
      cap = nc;
    }
    glrStoreI32(states, len, gss.nodeState(cur));
    let eid = gss.nodeFirstEdge(cur);
    if (eid >= 0) {
      glrStoreI32(nodes, len, gss.edgeCstVal(eid));
      cur = gss.edgeTarget(eid);
    } else {
      glrStoreI32(nodes, len, -1);
      cur = GSS_NONE;
    }
    len += 1;
  }
  let sPtr = newStack(len if len > 64 else 64);
  let s = sPtr as GlrStack;
  for (let i = len - 1; i >= 0; i -= 1) {
    pushFrame(sPtr, glrLoadI32(states, i), glrLoadI32(nodes, i));
  }
  s.reduceCount = gss.nodeReduceCount(headNode);
  return sPtr;
}

// ============================================================================
// Cursor-breakdown O(1) subtree-reuse context (incremental GLR)
// ============================================================================

class IncReuseCtx {
  kindToLhsPtr: usize;
  kindToLhsCap: i32;

  reuseIdPtr: usize;
  reuseNewStartPtr: usize;
  reuseNewEndPtr: usize;
  reuseDeltaPtr: usize;
  reuseSidePtr: usize;
  reuseCount: i32;
  reuseCur: i32;

  deferredOrigPtr: usize;
  deferredDeltaPtr: usize;
  deferredCount: i32;
  deferredCap: i32;

  editStart: i32;
  editOldEnd: i32;
  editNewEnd: i32;
  shiftsApplied: i32;
}

let gCachedK2LCombPtr: usize = 0;
let gCachedK2LTblPtr: usize = 0;
let gCachedK2LPtr: usize = 0;
let gCachedK2LCap: i32 = 0;

function getOrBuildKindToLhs(
  combTblPtr: usize,
  tblPtr: usize,
  ruleLhsPtr: usize,
  ruleKindPtr: usize,
  numProds: i32
): usize {
  if (combTblPtr != 0 && combTblPtr == gCachedK2LCombPtr && gCachedK2LPtr != 0) {
    return gCachedK2LPtr;
  }
  if (combTblPtr == 0 && tblPtr == gCachedK2LTblPtr && gCachedK2LPtr != 0) {
    return gCachedK2LPtr;
  }
  if (numProds <= 0) return 0;

  let maxKind = 0;
  for (let p = 0; p < numProds; p += 1) {
    let raw = glrLoadI32(ruleKindPtr, p);
    if ((raw & 0x40000000) != 0) continue;
    let rk = raw & 0xffff;
    if (rk > maxKind) maxKind = rk;
  }
  let cap = maxKind + 1;
  if (cap <= 0 || cap > 65536) return 0;
  let arr = alloc((cap as usize) * 4usize);
  for (let i = 0; i < cap; i += 1) {
    glrStoreI32(arr, i, -1);
  }
  for (let p = 0; p < numProds; p += 1) {
    let raw = glrLoadI32(ruleKindPtr, p);
    if ((raw & 0x40000000) != 0) continue;
    let rk = raw & 0xffff;
    let lhs = glrLoadI32(ruleLhsPtr, p);
    let cur = glrLoadI32(arr, rk);
    if (cur == -1) {
      glrStoreI32(arr, rk, lhs);
    } else if (cur != lhs) {
      glrStoreI32(arr, rk, -2);
    }
  }
  gCachedK2LCombPtr = combTblPtr;
  gCachedK2LTblPtr = tblPtr;
  gCachedK2LPtr = arr;
  gCachedK2LCap = cap;
  return arr;
}

function findFirstTokAtOrAfter(toksPtr: usize, tokCount: i32, byteOff: i32): i32 {
  let lo = 0;
  let hi = tokCount;
  while (lo < hi) {
    let mid = (lo + hi) >> 1;
    let t = glrLoadTok(toksPtr, mid);
    if (t.kind == LEX_EOF || t.start >= byteOff) {
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }
  return lo;
}

function isContinuationBoundaryTok(lex: DslLexer, tok: Token): bool {
  if (tok.kind == LEX_EOF) return false;
  let len = tok.end - tok.start;
  if (len <= 0) return false;
  let src = lex.srcPtr;
  let c0 = glrLoadU8(src, tok.start);
  if (len == 4 && c0 == 'e' && glrLoadU8(src, tok.start + 1) == 'l' && glrLoadU8(src, tok.start + 2) == 's' && glrLoadU8(src, tok.start + 3) == 'e') return true;
  if (len == 5 && c0 == 'c' && glrLoadU8(src, tok.start + 1) == 'a' && glrLoadU8(src, tok.start + 2) == 't' && glrLoadU8(src, tok.start + 3) == 'c' && glrLoadU8(src, tok.start + 4) == 'h') return true;
  if (len == 7 && c0 == 'f' && glrLoadU8(src, tok.start + 1) == 'i' && glrLoadU8(src, tok.start + 2) == 'n' && glrLoadU8(src, tok.start + 3) == 'a' && glrLoadU8(src, tok.start + 4) == 'l' && glrLoadU8(src, tok.start + 5) == 'l' && glrLoadU8(src, tok.start + 6) == 'y') return true;
  if (len == 5 && c0 == 'w' && glrLoadU8(src, tok.start + 1) == 'h' && glrLoadU8(src, tok.start + 2) == 'i' && glrLoadU8(src, tok.start + 3) == 'l' && glrLoadU8(src, tok.start + 4) == 'e') return true;
  if (len == 5 && c0 == 'w' && glrLoadU8(src, tok.start + 1) == 'h' && glrLoadU8(src, tok.start + 2) == 'e' && glrLoadU8(src, tok.start + 3) == 'r' && glrLoadU8(src, tok.start + 4) == 'e') return true;
  if (len == 8 && c0 == 'e' && glrLoadU8(src, tok.start + 1) == 'l' && glrLoadU8(src, tok.start + 2) == 's' && glrLoadU8(src, tok.start + 3) == 'e' && glrLoadU8(src, tok.start + 4) == 'w') return true;
  return false;
}

@alloc(ManualScratch)
function recordDeferredShift(ctx: IncReuseCtx, origId: i32, delta: i32): void {
  if (delta == 0) return;
  if (ctx.deferredCount >= ctx.deferredCap) {
    let nc = ctx.deferredCap * 2;
    let no = scratchAlloc((nc as usize) * 4usize);
    let nd = scratchAlloc((nc as usize) * 4usize);
    if (ctx.deferredCount > 0) {
      copyI32s(no, ctx.deferredOrigPtr, ctx.deferredCount);
      copyI32s(nd, ctx.deferredDeltaPtr, ctx.deferredCount);
    }
    ctx.deferredOrigPtr = no;
    ctx.deferredDeltaPtr = nd;
    ctx.deferredCap = nc;
  }
  let idx = ctx.deferredCount;
  glrStoreI32(ctx.deferredOrigPtr, idx, origId);
  glrStoreI32(ctx.deferredDeltaPtr, idx, delta);
  ctx.deferredCount = idx + 1;
}

@alloc(ManualScratch)
function commitDeferredShifts(ctx: IncReuseCtx, arena: CstArena): void {
  let cnt = ctx.deferredCount;
  for (let i = 0; i < cnt; i += 1) {
    let origId = glrLoadI32(ctx.deferredOrigPtr, i);
    let delta = glrLoadI32(ctx.deferredDeltaPtr, i);
    if (delta == 0) continue;
    let c = (arena.nodePtr(origId) as CstNode).firstChild;
    while (c >= 0 && c < arena.nodeCount) {
      arena.shiftSubtree(c, delta);
      c = (arena.nodePtr(c) as CstNode).nextSibling;
    }
  }
}

@alloc(ManualScratch)
function tryReuseSubtreeAtCursor(
  ctx: IncReuseCtx,
  a: CstArena,
  lex: DslLexer,
  combTblPtr: usize,
  actionPtr: usize,
  gotoPtr: usize,
  numTerms: i32,
  numNonTerms: i32,
  tokLutPtr: usize,
  useByteLut: bool,
  lutSize: i32,
  termMapPtr: usize,
  termMapCount: i32,
  toksPtr: usize,
  tokCount: i32,
  tokIdx: i32,
  tokStart: i32,
  curState: i32,
  outNextTokIdx: i32*,
  outNextState: i32*,
  outNodeId: i32*
): bool {
  let cur = ctx.reuseCur;
  let total = ctx.reuseCount;
  while (cur < total && glrLoadI32(ctx.reuseNewStartPtr, cur) < tokStart) {
    cur += 1;
  }
  ctx.reuseCur = cur;
  if (cur >= total || glrLoadI32(ctx.reuseNewStartPtr, cur) != tokStart) {
    return false;
  }

  let candId = glrLoadI32(ctx.reuseIdPtr, cur);
  let candN = a.nodePtr(candId) as CstNode;
  if (candN.firstChild < 0 || candN.fieldId != -1) return false;
  let candKind = candN.kind;
  if (candKind < 0 || candKind >= ctx.kindToLhsCap) return false;
  let lhs = glrLoadI32(ctx.kindToLhsPtr, candKind);
  if (lhs < 0) return false;

  let gotoState = glrLookupGoto(combTblPtr, gotoPtr, numNonTerms, curState, lhs);
  if (gotoState <= 0) return false;

  let candNewEnd = glrLoadI32(ctx.reuseNewEndPtr, cur);
  let afterTokIdx = findFirstTokAtOrAfter(toksPtr, tokCount, candNewEnd);
  if (afterTokIdx <= tokIdx || afterTokIdx >= tokCount) return false;

  let prevEndTok = glrLoadTok(toksPtr, afterTokIdx - 1);
  if (prevEndTok.end != candNewEnd) return false;

  let afterTok = glrLoadTok(toksPtr, afterTokIdx);
  let afterTk = afterTok.kind;
  let afterTermIdx = -1;
  if (afterTk >= 0 && afterTk < lutSize) {
    let raw = glrLoadU8(tokLutPtr, afterTk) if useByteLut else glrLoadI32(tokLutPtr, afterTk);
    afterTermIdx = raw - 1;
  } else {
    afterTermIdx = mapTokToTerm(afterTk, termMapPtr, termMapCount);
  }
  if (afterTermIdx < 0) return false;

  let afterAct = glrLookupAction(combTblPtr, actionPtr, numTerms, gotoState, afterTermIdx);
  if (((afterAct >> 24) & 0xff) == GlrAction.Err) {
    if (lex.hasContextualKeywords() && lex.isContextualTok(afterTk)) {
      let idT = mapTokToTerm(LEX_IDENT, termMapPtr, termMapCount);
      if (idT < 0) return false;
      let idAct = glrLookupAction(combTblPtr, actionPtr, numTerms, gotoState, idT);
      if (((idAct >> 24) & 0xff) == GlrAction.Err) return false;
    } else {
      return false;
    }
  }

  let side = glrLoadI32(ctx.reuseSidePtr, cur);
  let lastTk = prevEndTok.kind;
  let isDelimitedEnd = lastTk == (LEX_PUNCT_BASE + ';') || lastTk == (LEX_PUNCT_BASE + '}');
  if (side == 0) {
    // Pre-edit subtree: safe if its LR(1) lookahead is untouched or subtree is closed by ';' / '}'.
    if (afterTok.end >= ctx.editStart && !(afterTok.start > ctx.editNewEnd && isDelimitedEnd)) {
      return false;
    }
  } else {
    // Post-edit subtree: require clean left/right statement/decl boundaries.
    if (tokStart <= ctx.editNewEnd) return false;
    if (!isDelimitedEnd) return false;
    if (tokIdx > 0) {
      let pTk = glrLoadTok(toksPtr, tokIdx - 1).kind;
      if (pTk != (LEX_PUNCT_BASE + ';') && pTk != (LEX_PUNCT_BASE + '{') && pTk != (LEX_PUNCT_BASE + '}')) {
        return false;
      }
    }
    let firstTok = glrLoadTok(toksPtr, tokIdx);
    if (isContinuationBoundaryTok(lex, firstTok)) return false;
  }

  // O(1) reuse: allocate only a 1-node header copy (28B); defer child span shifts until commit.
  let delta = glrLoadI32(ctx.reuseDeltaPtr, cur);
  let hdrCopy = a.detachCopy(candId);
  let hn = a.nodePtr(hdrCopy) as CstNode;
  hn.start = tokStart;
  hn.end = candNewEnd;
  hn.nextSibling = -1;
  if (delta != 0) {
    recordDeferredShift(ctx, candId, delta);
  }
  ctx.reuseCur = cur + 1;
  ctx.shiftsApplied += 1;

  outNextTokIdx[0] = afterTokIdx;
  outNextState[0] = gotoState;
  outNodeId[0] = hdrCopy;
  return true;
}

// ============================================================================
// Core GLR parse loop (deterministic Gss fast path + full GSS/RNGLR split)
// ============================================================================

@alloc(ManualScratch)
function glrParseCore(
  tblPtr: usize,
  combTblPtr: usize,
  lex: DslLexer,
  arenaPtr: CstArena,
  termMapPtr: usize,
  termMapCount: i32,
  incCtx: IncReuseCtx?
): i32 {
  let _scGuard = new ScratchGuard(0);
  gLastCombLookups = 0;
  gLastGssUsed = false;
  gLastGssMerges = 0;
  gLastGssEdgeDedups = 0;
  gLastGssEpsDedups = 0;
  gLastGssPeakNodes = 0;

  let gss = Gss.createScratch(64, 128);
  gss.detPushAt(0, -1, 0, -1, -1);
  let gssCtxPtr: usize = 0;
  let curStepGen = 0;

  let errNodes: usize = 0;
  let errCount = 0;
  let consecErrs = 0;
  let accOut = 0 as i32*;
  let recPtr: usize = 0;
  let rec = 0 as GlrRecoveryResult;

  let lutSize = 1280;
  let useByteLut = termMapCount < 255;
  let tokLutPtr = scratchAlloc((lutSize if useByteLut else lutSize * 4) as usize);
  let hasHighTok = false;
  for (let ti = 0; ti < termMapCount; ti += 1) {
    let mtk = glrLoadI32(termMapPtr, ti);
    if (mtk >= 0 && mtk < lutSize) {
      if (useByteLut) glrStoreU8(tokLutPtr, mtk, ti + 1);
      else glrStoreI32(tokLutPtr, mtk, ti + 1);
    } else {
      hasHighTok = true;
    }
  }

  let tokCount = lex.tokCount if (lex as usize) != 0 else 0;
  let toksPtr: usize = lex.toksPtr if (lex as usize) != 0 else 0;
  let maxSteps = 262144;
  if (tokCount > 33554431) {
    maxSteps = 2147483647;
  } else {
    let scaled = tokCount * 64;
    if (scaled > maxSteps) maxSteps = scaled;
  }

  let tokIdx = 0;
  let steps = 0;
  let prevSavedHead: usize = 0;
  let prevTokIdx = -1;
  let tbl = tblPtr as GlrTableView;
  let actionPtr = tbl.actionPtr;
  let gotoPtr = tbl.gotoPtr;
  let ruleLhsPtr = tbl.ruleLhsPtr;
  let ruleLenPtr = tbl.ruleLenPtr;
  let ruleKindPtr = tbl.ruleKindPtr;
  let numTerms = tbl.numTerms;
  let numNonTerms = tbl.numNonTerms;

  let detBackup: usize = 0;
  let prevBackup: usize = 0;
  let uCur = initUndoBuf(64);
  let uPrev = initUndoBuf(64);
  let hasPrevBackup = false;
  let needLoopReset = false;

  let gtTokKind = 1000 + '>';
  let gtTermIdx = (glrLoadU8(tokLutPtr, gtTokKind) if useByteLut else glrLoadI32(tokLutPtr, gtTokKind)) - 1;
  let identTermIdx = (glrLoadU8(tokLutPtr, LEX_IDENT) if useByteLut else glrLoadI32(tokLutPtr, LEX_IDENT)) - 1;
  let hasContextual = lex.hasContextualKeywords() if (lex as usize) != 0 else false;

  let synTokPtr = scratchAlloc(sizeof(Token) as usize);
  let splitGtOffset = 0;

  let reuseOutIdx = scratchAlloc(4) as i32*;
  let reuseOutState = scratchAlloc(4) as i32*;
  let reuseOutNode = scratchAlloc(4) as i32*;

  let savedGssHeadsCap = 64;
  let savedGssHeadsPtr = scratchAlloc((savedGssHeadsCap as usize) * 4usize);
  let savedGssHeadCount = 0;

  let loopScMk = scratchMark();
  let markDetCap = gss.detCap;
  let markUndoCap = uCur.cap;
  let markGssBytes = gss.estimatedBytes();

  while (steps < maxSteps) {
    steps += 1;
    let clampedIdx = tokIdx if tokIdx < tokCount else tokCount - 1;
    let origTok = glrLoadTok(toksPtr, clampedIdx);
    let tok = synTokPtr as Token;
    if (splitGtOffset > 0) {
      tok.kind = gtTokKind;
      tok.start = origTok.start + splitGtOffset;
      tok.end = tok.start + 1;
    } else {
      tok.kind = origTok.kind;
      tok.start = origTok.start;
      tok.end = origTok.end;
    }
    let tk = tok.kind;
    let termIdx = -1;
    if (tk >= 0 && tk < lutSize) {
      termIdx = (glrLoadU8(tokLutPtr, tk) if useByteLut else glrLoadI32(tokLutPtr, tk)) - 1;
    } else if (hasHighTok) {
      termIdx = mapTokToTerm(tk, termMapPtr, termMapCount);
    }

    let savedHead: usize = 0;
    let acceptedNode = -1;
    let stepNextHeads = 0;
    let isCtxTok = hasContextual && identTermIdx >= 0 && lex.isContextualTok(tk);

    // ------------------------------------------------------------------
    // Fast path: zero-allocation deterministic single stack inside `Gss`
    // ------------------------------------------------------------------
    if (gss.isDeterministic() && termIdx >= 0 && !isCtxTok) {
      let a = arenaPtr;
      let sStates = gss.detStatesPtr;
      let sNodes = gss.detCstValsPtr;
      let sGens = gss.detGensPtr;
      let sStarts = gss.detStartsPtr;
      let sEnds = gss.detEndsPtr;
      let sDepth = gss.detLen;
      let sCap = gss.detCap;
      let sReduceCount = gss.detReduceCount;
      let tokStart = tok.start;
      let tokEnd = tok.end;

      let rSteps = 0;
      let fallBackGlr = false;
      uCur.savedDepth = sDepth;
      uCur.savedReduce = sReduceCount;
      let uWatermark = sDepth;
      let uCount = 0;
      let uIdxPtr = uCur.idxPtr;
      let uStPtr = uCur.stPtr;
      let uNdPtr = uCur.ndPtr;
      let uGnPtr = uCur.gnPtr;
      let uSoPtr = uCur.soPtr;
      let uEoPtr = uCur.eoPtr;

      while (rSteps < 4096) {
        rSteps += 1;
        let st = glrLoadI32(sStates, sDepth - 1);

        // Cursor-breakdown O(1) subtree reuse hook (active only during incremental parse)
        if (incCtx != null && splitGtOffset == 0 && tk != LEX_EOF) {
          if (tryReuseSubtreeAtCursor(
            incCtx, a, lex, combTblPtr, actionPtr, gotoPtr,
            numTerms, numNonTerms, tokLutPtr, useByteLut, lutSize,
            termMapPtr, termMapCount, toksPtr, tokCount,
            tokIdx, tokStart, st, reuseOutIdx, reuseOutState, reuseOutNode
          )) {
            if (sDepth >= sCap) {
              gss.detLen = sDepth;
              gss.detReduceCount = sReduceCount;
              gss.detPushAt(reuseOutState[0], reuseOutNode[0], tokIdx, tokStart, (a.nodePtr(reuseOutNode[0]) as CstNode).end);
              sStates = gss.detStatesPtr;
              sNodes = gss.detCstValsPtr;
              sGens = gss.detGensPtr;
              sStarts = gss.detStartsPtr;
              sEnds = gss.detEndsPtr;
              sCap = gss.detCap;
              sDepth = gss.detLen;
              uCur.count = uCount;
              if (sCap > uCur.cap) {
                growUndoBuf(uCur, sCap);
                growUndoBuf(uPrev, sCap);
              }
              needLoopReset = false;
              loopScMk = scratchMark();
              markDetCap = sCap;
              markUndoCap = uCur.cap;
              markGssBytes = gss.estimatedBytes();
            } else {
              let rnEnd = (a.nodePtr(reuseOutNode[0]) as CstNode).end;
              glrStoreI32(sStates, sDepth, reuseOutState[0]);
              glrStoreI32(sNodes, sDepth, reuseOutNode[0]);
              glrStoreI32(sGens, sDepth, tokIdx);
              glrStoreI32(sStarts, sDepth, tokStart);
              glrStoreI32(sEnds, sDepth, rnEnd);
              sDepth += 1;
            }
            consecErrs = 0;
            hasPrevBackup = false;
            prevSavedHead = 0;
            tokIdx = reuseOutIdx[0];
            if (steps >= maxSteps) {
              gss.detLen = sDepth;
              gss.detReduceCount = sReduceCount;
              break;
            }
            steps += 1;
            let nextClamped = tokIdx if tokIdx < tokCount else tokCount - 1;
            let nextOrigTok = glrLoadTok(toksPtr, nextClamped);
            tk = nextOrigTok.kind;
            tokStart = nextOrigTok.start;
            tokEnd = nextOrigTok.end;
            if (tk >= 0 && tk < lutSize) {
              termIdx = (glrLoadU8(tokLutPtr, tk) if useByteLut else glrLoadI32(tokLutPtr, tk)) - 1;
            } else if (hasHighTok) {
              termIdx = mapTokToTerm(tk, termMapPtr, termMapCount);
            } else {
              termIdx = -1;
            }
            uCur.savedDepth = sDepth;
            uCur.savedReduce = sReduceCount;
            uWatermark = sDepth;
            uCount = 0;
            uIdxPtr = uCur.idxPtr;
            uStPtr = uCur.stPtr;
            uNdPtr = uCur.ndPtr;
            uGnPtr = uCur.gnPtr;
            uSoPtr = uCur.soPtr;
            uEoPtr = uCur.eoPtr;
            let nextIsCtxR = hasContextual && identTermIdx >= 0 && lex.isContextualTok(tk);
            if (termIdx < 0 || nextIsCtxR) {
              if (nextIsCtxR) fallBackGlr = true;
              gss.detLen = sDepth;
              gss.detReduceCount = sReduceCount;
              break;
            }
            rSteps = 0;
            continue;
          }
        }

        let act = glrLookupAction(combTblPtr, actionPtr, numTerms, st, termIdx);
        let op = (act >> 24) & 0xff;
        let arg = act & 0xffffff;

        if (op == GlrAction.Reduce) {
          let lhs = glrLoadI32(ruleLhsPtr, arg);
          let rlen = glrLoadI32(ruleLenPtr, arg);
          let rawKind = glrLoadI32(ruleKindPtr, arg);
          let isAnon = (rawKind & 0x40000000) != 0;
          let fieldId = (rawKind >> 16) & 0x3fff;
          let base = sDepth - rlen;
          let outNode = -1;

          if (isAnon) {
            if (rlen == 1) {
              let cid = glrLoadI32(sNodes, base);
              if (cid >= 0 && fieldId > 0) {
                let cn = a.nodePtr(cid) as CstNode;
                if (cn.fieldId < 0) cn.fieldId = fieldId;
              }
              outNode = cid;
            } else if (rlen > 1) {
              let nonEmpty = 0;
              let onlyId = -1;
              for (let i = 0; i < rlen; i += 1) {
                let cid = glrLoadI32(sNodes, base + i);
                if (cid >= 0) {
                  nonEmpty += 1;
                  onlyId = cid;
                }
              }
              if (nonEmpty == 1) {
                if (fieldId > 0) {
                  let cn = a.nodePtr(onlyId) as CstNode;
                  if (cn.fieldId < 0) cn.fieldId = fieldId;
                }
                outNode = onlyId;
              } else if (nonEmpty > 1) {
                outNode = fastNewNode(a, CST_ANON_LIST, -1, -1);
                if (fieldId > 0) (a.nodePtr(outNode) as CstNode).fieldId = fieldId;
                attachChildrenFast(arenaPtr, a, outNode, sNodes, base, rlen, tokStart, false);
              }
            }
          } else {
            let rkind = rawKind & 0xffff;
            let collapsed = -1;
            if (fieldId == 0 && rlen >= 1 && rlen <= 2 && glrIsPassThroughPrecRule(rkind)) {
              if (rlen == 1) {
                let cid = glrLoadI32(sNodes, base);
                if (cid >= 0 && (a.nodePtr(cid) as CstNode).kind != CST_ANON_LIST) collapsed = cid;
              } else {
                let c0 = glrLoadI32(sNodes, base);
                let c1 = glrLoadI32(sNodes, base + 1);
                if (c0 >= 0 && c1 < 0 && (a.nodePtr(c0) as CstNode).kind != CST_ANON_LIST) collapsed = c0;
              }
            }
            if (collapsed >= 0) {
              outNode = collapsed;
            } else {
              outNode = fastNewNode(a, rkind, -1, -1);
              let aNodes = a.nodesPtr;
              let pn = (aNodes + ((outNode as usize) * (CST_NODE_SIZE as usize))) as CstNode;
              if (fieldId > 0) pn.fieldId = fieldId;
              if (rlen == 1) {
                let cid = glrLoadI32(sNodes, base);
                if (cid >= 0) {
                  let cn = (aNodes + ((cid as usize) * (CST_NODE_SIZE as usize))) as CstNode;
                  if (cn.kind != CST_ANON_LIST) {
                    cn.nextSibling = -1;
                    pn.firstChild = cid;
                    pn.lastChild = cid;
                    if (cn.start >= 0) {
                      pn.start = cn.start;
                      pn.end = cn.end;
                    } else {
                      pn.start = tokStart;
                      pn.end = tokStart;
                    }
                  } else {
                    arenaPtr.spliceOrAdd(outNode, cid, false, -1);
                    pn = (a.nodesPtr + ((outNode as usize) * (CST_NODE_SIZE as usize))) as CstNode;
                    if (pn.start < 0) {
                      pn.start = tokStart;
                      pn.end = tokStart;
                    }
                  }
                } else {
                  pn.start = tokStart;
                  pn.end = tokStart;
                }
              } else {
                attachChildrenFast(arenaPtr, a, outNode, sNodes, base, rlen, tokStart, true);
              }
            }
          }

          let stPrev = glrLoadI32(sStates, base - 1);
          let nextSt = glrLookupGoto(combTblPtr, gotoPtr, numNonTerms, stPrev, lhs);
          if (base < uWatermark) {
            for (let uk = base; uk < uWatermark; uk += 1) {
              glrStoreI32(uIdxPtr, uCount, uk);
              glrStoreI32(uStPtr, uCount, glrLoadI32(sStates, uk));
              glrStoreI32(uNdPtr, uCount, glrLoadI32(sNodes, uk));
              glrStoreI32(uGnPtr, uCount, glrLoadI32(sGens, uk));
              glrStoreI32(uSoPtr, uCount, glrLoadI32(sStarts, uk));
              glrStoreI32(uEoPtr, uCount, glrLoadI32(sEnds, uk));
              uCount += 1;
            }
            uWatermark = base;
          }
          let outStart = tokStart;
          let outEnd = tokStart;
          if (outNode >= 0) {
            let on = a.nodePtr(outNode) as CstNode;
            if (on.start >= 0) {
              outStart = on.start;
              outEnd = on.end;
            }
          }
          if (base >= sCap) {
            gss.detLen = base;
            gss.detReduceCount = sReduceCount + 1;
            gss.detPushAt(nextSt, outNode, tokIdx, outStart, outEnd);
            sStates = gss.detStatesPtr;
            sNodes = gss.detCstValsPtr;
            sGens = gss.detGensPtr;
            sStarts = gss.detStartsPtr;
            sEnds = gss.detEndsPtr;
            sCap = gss.detCap;
            sDepth = gss.detLen;
            sReduceCount = gss.detReduceCount;
            uCur.count = uCount;
            if (sCap > uCur.cap) {
              growUndoBuf(uCur, sCap);
              growUndoBuf(uPrev, sCap);
            }
            uIdxPtr = uCur.idxPtr;
            uStPtr = uCur.stPtr;
            uNdPtr = uCur.ndPtr;
            uGnPtr = uCur.gnPtr;
            uSoPtr = uCur.soPtr;
            uEoPtr = uCur.eoPtr;
            needLoopReset = false;
            loopScMk = scratchMark();
            markDetCap = sCap;
            markUndoCap = uCur.cap;
            markGssBytes = gss.estimatedBytes();
          } else {
            glrStoreI32(sStates, base, nextSt);
            glrStoreI32(sNodes, base, outNode);
            glrStoreI32(sGens, base, tokIdx);
            glrStoreI32(sStarts, base, outStart);
            glrStoreI32(sEnds, base, outEnd);
            sDepth = base + 1;
            sReduceCount += 1;
          }
          continue;
        }

        if (op == GlrAction.Shift) {
          let leaf = fastNewNode(a, tk, tokStart, tokEnd);
          prevSavedHead = 0;
          if (needLoopReset) {
            if (
              errCount == 0 &&
              sCap == markDetCap &&
              uCur.cap == markUndoCap &&
              uPrev.cap == markUndoCap &&
              gss.estimatedBytes() == markGssBytes
            ) {
              scratchReset(loopScMk);
              detBackup = 0;
              prevBackup = 0;
              accOut = 0 as i32*;
              recPtr = 0;
              rec = 0 as GlrRecoveryResult;
              gssCtxPtr = 0;
            } else if (errCount == 0) {
              loopScMk = scratchMark();
              markDetCap = sCap;
              markUndoCap = uCur.cap;
              markGssBytes = gss.estimatedBytes();
            }
            needLoopReset = false;
          }
          if (sDepth >= sCap) {
            gss.detLen = sDepth;
            gss.detReduceCount = sReduceCount;
            gss.detPushAt(arg, leaf, tokIdx, tokStart, tokEnd);
            sStates = gss.detStatesPtr;
            sNodes = gss.detCstValsPtr;
            sGens = gss.detGensPtr;
            sStarts = gss.detStartsPtr;
            sEnds = gss.detEndsPtr;
            sCap = gss.detCap;
            sDepth = gss.detLen;
            uCur.count = uCount;
            if (sCap > uCur.cap) {
              growUndoBuf(uCur, sCap);
              growUndoBuf(uPrev, sCap);
            }
            loopScMk = scratchMark();
            markDetCap = sCap;
            markUndoCap = uCur.cap;
            markGssBytes = gss.estimatedBytes();
          } else {
            glrStoreI32(sStates, sDepth, arg);
            glrStoreI32(sNodes, sDepth, leaf);
            glrStoreI32(sGens, sDepth, tokIdx);
            glrStoreI32(sStarts, sDepth, tokStart);
            glrStoreI32(sEnds, sDepth, tokEnd);
            sDepth += 1;
          }

          consecErrs = 0;
          prevTokIdx = tokIdx;
          uCur.count = uCount;
          uCur.watermark = uWatermark;
          let tmpU = uPrev;
          uPrev = uCur;
          uCur = tmpU;
          hasPrevBackup = true;

          if (splitGtOffset > 0) {
            let curClamped = tokIdx if tokIdx < tokCount else tokCount - 1;
            let curOrig = glrLoadTok(toksPtr, curClamped);
            if (curOrig.start + splitGtOffset + 1 < curOrig.end) {
              splitGtOffset += 1;
            } else {
              splitGtOffset = 0;
              tokIdx += 1;
            }
          } else if (tk != LEX_EOF) {
            tokIdx += 1;
          }

          if (steps >= maxSteps) {
            gss.detLen = sDepth;
            gss.detReduceCount = sReduceCount;
            break;
          }
          steps += 1;
          let nextClamped = tokIdx if tokIdx < tokCount else tokCount - 1;
          let nextOrigTok = glrLoadTok(toksPtr, nextClamped);
          if (splitGtOffset > 0) {
            let splitNext = makeSplitGtToken(synTokPtr, nextOrigTok, gtTokKind, splitGtOffset);
            tk = splitNext.kind;
            tokStart = splitNext.start;
            tokEnd = splitNext.end;
          } else {
            tk = nextOrigTok.kind;
            tokStart = nextOrigTok.start;
            tokEnd = nextOrigTok.end;
          }
          if (tk >= 0 && tk < lutSize) {
            termIdx = (glrLoadU8(tokLutPtr, tk) if useByteLut else glrLoadI32(tokLutPtr, tk)) - 1;
          } else if (hasHighTok) {
            termIdx = mapTokToTerm(tk, termMapPtr, termMapCount);
          } else {
            termIdx = -1;
          }
          uCur.savedDepth = sDepth;
          uCur.savedReduce = sReduceCount;
          uWatermark = sDepth;
          uCount = 0;
          uIdxPtr = uCur.idxPtr;
          uStPtr = uCur.stPtr;
          uNdPtr = uCur.ndPtr;
          uGnPtr = uCur.gnPtr;
          uSoPtr = uCur.soPtr;
          uEoPtr = uCur.eoPtr;
          let nextIsCtx = hasContextual && identTermIdx >= 0 && lex.isContextualTok(tk);
          if (termIdx < 0 || nextIsCtx) {
            if (nextIsCtx) fallBackGlr = true;
            uCur.watermark = uWatermark;
            uCur.count = 0;
            gss.detLen = sDepth;
            gss.detReduceCount = sReduceCount;
            break;
          }
          rSteps = 0;
          continue;
        }

        if (op == GlrAction.Accept) {
          let accNode = glrLoadI32(sNodes, sDepth - 1);
          for (let ei = 0; ei < errCount; ei += 1) {
            arenaPtr.addChild(accNode, glrLoadI32(errNodes, ei));
          }
          return accNode;
        }

        if (op == GlrAction.Split) fallBackGlr = true;
        break;
      }

      if (steps >= maxSteps && termIdx >= 0 && !fallBackGlr) {
        break;
      }

      tok.kind = tk;
      tok.start = tokStart;
      tok.end = tokEnd;

      uCur.count = uCount;
      uCur.watermark = uWatermark;
      gss.detLen = sDepth;
      gss.detReduceCount = sReduceCount;

      if (detBackup == 0) {
        detBackup = newStack(uCur.savedDepth if uCur.savedDepth > gss.detCap else gss.detCap);
      } else if (uCur.savedDepth > (detBackup as GlrStack).cap) {
        ensureBackupCap(detBackup, uCur.savedDepth);
      }
      copyGssDetIntoStack(gss, detBackup);
      applyUndoToStack(uCur, detBackup);
      savedHead = cloneStack(detBackup);

      if (hasPrevBackup && prevTokIdx == tokIdx - 1) {
        let needPrevCap = uPrev.savedDepth if uPrev.savedDepth > uCur.savedDepth else uCur.savedDepth;
        if (prevBackup == 0) {
          prevBackup = newStack(needPrevCap if needPrevCap > 64 else 64);
        } else if (needPrevCap > (prevBackup as GlrStack).cap) {
          ensureBackupCap(prevBackup, needPrevCap);
        }
        copyStackInto(detBackup, prevBackup);
        applyUndoToStack(uPrev, prevBackup);
        prevSavedHead = prevBackup;
      }
      hasPrevBackup = false;

      if (fallBackGlr) {
        gLastGssUsed = true;
        curStepGen += 1;
        gss.promoteToGssAt(curStepGen);
        if (gssCtxPtr == 0) {
          gssCtxPtr = initGssStepCtx() as usize;
        }
        let activeCtx = gssCtxPtr as GssStepCtx;
        if ((accOut as usize) == 0) accOut = scratchAlloc(4) as i32*;
        savedGssHeadCount = gss.activeHeadCount;
        if (savedGssHeadCount > savedGssHeadsCap) {
          savedGssHeadsCap = savedGssHeadCount * 2;
          savedGssHeadsPtr = scratchAlloc((savedGssHeadsCap as usize) * 4usize);
        }
        for (let si = 0; si < savedGssHeadCount; si += 1) {
          glrStoreI32(savedGssHeadsPtr, si, gss.activeHeadAt(si));
        }
        let nextStepGen = curStepGen + 1;
        stepNextHeads = gssStepToken(
          activeCtx, gss, combTblPtr, tbl, arenaPtr,
          termIdx, identTermIdx, hasContextual && identTermIdx >= 0 && lex.isContextualTok(tk),
          tok, curStepGen, nextStepGen, accOut
        );
        acceptedNode = accOut[0];
        if (stepNextHeads > 0) {
          gss.swapFrontiers();
          curStepGen = nextStepGen;
        }
      }
    } else {
      // ------------------------------------------------------------------
      // Full linear-memory GSS + RNGLR step
      // ------------------------------------------------------------------
      hasPrevBackup = false;
      gLastGssUsed = true;
      if (gss.isDeterministic()) {
        savedHead = newStack(gss.detCap);
        copyGssDetIntoStack(gss, savedHead);
        curStepGen += 1;
        gss.promoteToGssAt(curStepGen);
      } else if (gss.activeHeadCount > 0) {
        savedHead = gssExtractLinearStack(gss, gss.activeHeadAt(0));
      }
      if (gssCtxPtr == 0) {
        gssCtxPtr = initGssStepCtx() as usize;
      }
      let activeCtx = gssCtxPtr as GssStepCtx;
      if ((accOut as usize) == 0) accOut = scratchAlloc(4) as i32*;
      savedGssHeadCount = gss.activeHeadCount;
      if (savedGssHeadCount > savedGssHeadsCap) {
        savedGssHeadsCap = savedGssHeadCount * 2;
        savedGssHeadsPtr = scratchAlloc((savedGssHeadsCap as usize) * 4usize);
      }
      for (let si = 0; si < savedGssHeadCount; si += 1) {
        glrStoreI32(savedGssHeadsPtr, si, gss.activeHeadAt(si));
      }
      let nextStepGen = curStepGen + 1;
      stepNextHeads = gssStepToken(
        activeCtx, gss, combTblPtr, tbl, arenaPtr,
        termIdx, identTermIdx, isCtxTok,
        tok, curStepGen, nextStepGen, accOut
      );
      acceptedNode = accOut[0];
      if (stepNextHeads > 0) {
        gss.swapFrontiers();
        curStepGen = nextStepGen;
      }
    }

    if (acceptedNode >= 0) {
      for (let ei = 0; ei < errCount; ei += 1) {
        arenaPtr.addChild(acceptedNode, glrLoadI32(errNodes, ei));
      }
      return acceptedNode;
    }

    if (stepNextHeads == 0) {
      // Split `>>` -> `>` + `>` for nested generics (`Vec<Vec<i32>>`).
      if (splitGtOffset == 0 && gtTermIdx >= 0 && isSplittableGtRun(lex, tok)) {
        let synGt = makeSplitGtToken(synTokPtr, tok, gtTokKind, 0);
        if ((accOut as usize) == 0) accOut = scratchAlloc(4) as i32*;
        if (!gss.isDeterministic() && savedGssHeadCount > 0 && gssCtxPtr != 0) {
          let retryGen = curStepGen + 2;
          gss.activeHeadCount = 0;
          for (let si = 0; si < savedGssHeadCount; si += 1) {
            gss.pushActiveHead(glrLoadI32(savedGssHeadsPtr, si));
          }
          let retryHeads = gssStepToken(
            gssCtxPtr as GssStepCtx, gss, combTblPtr, tbl, arenaPtr,
            gtTermIdx, identTermIdx, false,
            synGt, curStepGen, retryGen, accOut
          );
          if (accOut[0] >= 0) {
            let tAcc = accOut[0];
            for (let ei = 0; ei < errCount; ei += 1) {
              arenaPtr.addChild(tAcc, glrLoadI32(errNodes, ei));
            }
            return tAcc;
          }
          if (retryHeads > 0) {
            gss.swapFrontiers();
            curStepGen = retryGen;
            consecErrs = 0;
            prevSavedHead = savedHead;
            prevTokIdx = tokIdx;
            splitGtOffset = 1;
            needLoopReset = true;
            continue;
          }
        } else if (savedHead != 0) {
          let testGss = Gss.createScratch(32, 64);
          importStackIntoGssDet(testGss, savedHead, 0);
          let tGen = 1;
          testGss.promoteToGssAt(tGen);
          let tCtx = initGssStepCtx();
          let tHeads = gssStepToken(
            tCtx, testGss, combTblPtr, tbl, arenaPtr,
            gtTermIdx, identTermIdx, false,
            synGt, tGen, tGen + 1, accOut
          );
          if (accOut[0] >= 0) {
            let tAcc = accOut[0];
            for (let ei = 0; ei < errCount; ei += 1) {
              arenaPtr.addChild(tAcc, glrLoadI32(errNodes, ei));
            }
            return tAcc;
          }
          if (tHeads > 0) {
            testGss.swapFrontiers();
            gss = testGss;
            gssCtxPtr = tCtx as usize;
            curStepGen = tGen + 1;
            gLastGssUsed = true;
            consecErrs = 0;
            prevSavedHead = savedHead;
            prevTokIdx = tokIdx;
            splitGtOffset = 1;
            needLoopReset = true;
            continue;
          }
        }
      }

      splitGtOffset = 0;
      if (errNodes == 0) errNodes = scratchAlloc(256 * 4);
      if (recPtr == 0) {
        recPtr = scratchAlloc(sizeof(GlrRecoveryResult) as usize);
        rec = recPtr as GlrRecoveryResult;
      }

      if (tok.kind == LEX_EOF) {
        if (savedHead != 0) {
          let completedRoot = glrCompleteAtEof(tblPtr, arenaPtr, savedHead, termMapPtr, termMapCount, tok);
          if (completedRoot >= 0) {
            let eSpanStart = tok.start;
            let eSpanEnd = tok.end;
            if (tokIdx > 0) {
              let prevTok = lex.tokenAt(tokIdx - 1) as Token;
              eSpanStart = prevTok.start;
              eSpanEnd = prevTok.end;
            }
            let eofErr = arenaPtr.newNode(CST_ERROR, eSpanStart, eSpanEnd);
            if (errCount < 256) { glrStoreI32(errNodes, errCount, eofErr); errCount += 1; }
            for (let ei = 0; ei < errCount; ei += 1) {
              arenaPtr.addChild(completedRoot, glrLoadI32(errNodes, ei));
            }
            return completedRoot;
          }
        }
        if (errCount > 0) {
          let eRoot = arenaPtr.newNode(CST_ANON_LIST, 0, 0);
          if (savedHead != 0) {
            let st = savedHead as GlrStack;
            for (let si = 1; si < st.depth; si += 1) {
              let nid = glrLoadI32(st.nodesPtr, si);
              if (nid >= 0) arenaPtr.addChild(eRoot, nid);
            }
          }
          for (let ei = 0; ei < errCount; ei += 1) {
            arenaPtr.addChild(eRoot, glrLoadI32(errNodes, ei));
          }
          return eRoot;
        }
        return -1;
      }

      if (consecErrs == 0 && prevSavedHead != 0 && prevTokIdx == tokIdx - 1 && prevTokIdx >= 0) {
        let pTok = lex.tokenAt(prevTokIdx) as Token;
        let isPrevIdent: bool = pTok.kind == LEX_IDENT || (hasContextual && lex.isContextualTok(pTok.kind));
        let isPrevDot: bool =
          pTok.end == pTok.start + 1 &&
          glrLoadU8(lex.srcPtr, pTok.start) == '.';
        if (isPrevIdent || isPrevDot) {
          glrRecoverLocal(tblPtr, arenaPtr, prevSavedHead, lex, prevTokIdx, termMapPtr, termMapCount, rec);
          if (
            rec.nextHead != 0 &&
            (
              (isPrevIdent && rec.kind == RecoveryKind.Substitute && rec.cost <= 80) ||
              (isPrevDot && (rec.kind == RecoveryKind.Delete || rec.kind == RecoveryKind.Substitute))
            )
          ) {
            let errNodeP = arenaPtr.newNode(CST_ERROR, rec.errStart, rec.errEnd);
            if (errCount < 256) { glrStoreI32(errNodes, errCount, errNodeP); errCount += 1; }
            consecErrs = 1;
            importStackIntoGssDet(gss, rec.nextHead, tokIdx);
            tokIdx = rec.nextTokIdx;
            prevSavedHead = 0;
            needLoopReset = true;
            continue;
          }
        }
      }

      if (savedHead != 0 && consecErrs < 2 && (termIdx >= 0 || isCtxTok)) {
        glrRecoverLocal(tblPtr, arenaPtr, savedHead, lex, tokIdx, termMapPtr, termMapCount, rec);
        if (rec.nextHead != 0) {
          let errNode = arenaPtr.newNode(CST_ERROR, rec.errStart, rec.errEnd);
          if (errCount < 256) { glrStoreI32(errNodes, errCount, errNode); errCount += 1; }
          consecErrs += 1;
          importStackIntoGssDet(gss, rec.nextHead, tokIdx);
          tokIdx = rec.nextTokIdx;
          needLoopReset = true;
          continue;
        }
      }

      let errNode = arenaPtr.newNode(CST_ERROR, tok.start, tok.end);
      if (errCount < 256) { glrStoreI32(errNodes, errCount, errNode); errCount += 1; }
      consecErrs += 1;
      tokIdx += 1;
      needLoopReset = true;
      if (savedHead != 0 && consecErrs <= 2) {
        importStackIntoGssDet(gss, savedHead, tokIdx);
      } else if (savedHead != 0) {
        if (glrRecoverUnwind(tblPtr, arenaPtr, savedHead, lex, tokIdx, termMapPtr, termMapCount, rec)) {
          importStackIntoGssDet(gss, rec.nextHead, tokIdx);
          tokIdx = rec.nextTokIdx;
          continue;
        }
        importStackIntoGssDet(gss, savedHead, tokIdx);
      } else {
        gss.reset();
        gss.detPushAt(0, -1, 0, -1, -1);
      }
      continue;
    }

    consecErrs = 0;
    prevTokIdx = tokIdx;
    prevSavedHead = savedHead;
    needLoopReset = gss.isDeterministic();

    // If GSS converged back to a single unambiguous linear chain, collapse back to zero-alloc `detMode`.
    if (!gss.isDeterministic() && gss.activeHeadCount == 1) {
      let headId = gss.activeHeadAt(0);
      let isLinear = true;
      let walk = headId;
      let hops = 0;
      while (walk >= 0 && hops < 512) {
        let ec = gss.nodeEdgeCount(walk);
        if (ec > 1) {
          isLinear = false;
          break;
        }
        if (ec == 0) break;
        walk = gss.edgeTarget(gss.nodeFirstEdge(walk));
        hops += 1;
      }
      if (isLinear && walk >= 0 && gss.nodeEdgeCount(walk) == 0) {
        let collapsedStack = gssExtractLinearStack(gss, headId);
        importStackIntoGssDet(gss, collapsedStack, tokIdx);
        needLoopReset = false;
      }
    }

    if (splitGtOffset > 0) {
      let curClamped = tokIdx if tokIdx < tokCount else tokCount - 1;
      let curOrig = glrLoadTok(toksPtr, curClamped);
      if (curOrig.start + splitGtOffset + 1 < curOrig.end) {
        splitGtOffset += 1;
      } else {
        splitGtOffset = 0;
        tokIdx += 1;
      }
    } else if (tok.kind != LEX_EOF) {
      tokIdx += 1;
    }
  }
  return -1;
}

@alloc(ManualScratch)
export function glrParse(
  tblPtr: usize,
  lex: DslLexer,
  arenaPtr: CstArena,
  termMapPtr: usize,
  termMapCount: i32
): i32 {
  return glrParseCore(tblPtr, gActiveCombTblPtr, lex, arenaPtr, termMapPtr, termMapCount, null);
}

// ============================================================================
// Incremental GLR parser: cursor-breakdown O(1) subtree reuse
// ============================================================================

function glrFallbackFull(
  tblPtr: usize,
  lex: DslLexer,
  arena: CstArena,
  newSrcPtr: usize,
  newSrcLen: i32,
  termMapPtr: usize,
  termMapCount: i32
): i32 {
  gLastIncReused = false;
  gLastIncSubtreeShifts = 0;
  gLastIncReuseCandidates = 0;
  arena.reset(newSrcPtr, newSrcLen);
  return glrParse(tblPtr, lex, arena, termMapPtr, termMapCount);
}

function arenaHasError(arena: CstArena, rootId: i32): bool {
  let cnt = arena.nodeCount;
  for (let i = 0; i < cnt; i += 1) {
    if ((arena.nodePtr(i) as CstNode).kind == CST_ERROR) return true;
  }
  return rootId < 0;
}

function isTopLevelDeclCountChanged(arena: CstArena, prevRootId: i32, newRootId: i32): bool {
  if (prevRootId < 0 || newRootId < 0) return true;
  let pr = arena.nodePtr(prevRootId) as CstNode;
  let nr = arena.nodePtr(newRootId) as CstNode;
  if (pr.kind != nr.kind) return true;
  let pc = arena.childCount(prevRootId);
  let nc = arena.childCount(newRootId);
  return pc != nc;
}

@alloc(ManualScratch)
export function glrParseIncremental(
  tblPtr: usize,
  lex: DslLexer,
  prevArena: CstArena,
  prevRootId: i32,
  newSrcPtr: usize,
  newSrcLen: i32,
  edit: TextEdit,
  termMapPtr: usize,
  termMapCount: i32
): i32 {
  gLastIncReused = false;
  gLastIncSubtreeShifts = 0;
  gLastIncReuseCandidates = 0;
  if ((prevArena as usize) == 0 || (lex as usize) == 0) return -1;
  if (
    prevRootId < 0 ||
    prevRootId >= prevArena.nodeCount ||
    prevArena.isDirty(prevRootId) ||
    newSrcPtr == 0 ||
    newSrcLen <= 0 ||
    lex.tokCount <= 1 ||
    lex.toksPtr == 0
  ) {
    return glrFallbackFull(tblPtr, lex, prevArena, newSrcPtr, newSrcLen, termMapPtr, termMapCount);
  }

  let prevLen = prevArena.srcLen;
  let s = edit.startByte;
  let oe = edit.oldEndByte;
  let ne = edit.newEndByte;
  if (s < 0 || oe < s || ne < s || oe > prevLen || ne > newSrcLen) {
    return glrFallbackFull(tblPtr, lex, prevArena, newSrcPtr, newSrcLen, termMapPtr, termMapCount);
  }
  let delta = ne - oe;
  if (prevLen + delta != newSrcLen) {
    return glrFallbackFull(tblPtr, lex, prevArena, newSrcPtr, newSrcLen, termMapPtr, termMapCount);
  }

  if (arenaHasError(prevArena, prevRootId)) {
    return glrFallbackFull(tblPtr, lex, prevArena, newSrcPtr, newSrcLen, termMapPtr, termMapCount);
  }

  let combTblPtr = gActiveCombTblPtr;
  let tbl = tblPtr as GlrTableView;
  let numProds = 0;
  if (combTblPtr != 0) {
    numProds = (combTblPtr as GlrCombTable).numProds;
  }
  if (numProds <= 0) {
    return glrFallbackFull(tblPtr, lex, prevArena, newSrcPtr, newSrcLen, termMapPtr, termMapCount);
  }

  let k2lPtr = getOrBuildKindToLhs(combTblPtr, tblPtr, tbl.ruleLhsPtr, tbl.ruleKindPtr, numProds);
  if (k2lPtr == 0) {
    return glrFallbackFull(tblPtr, lex, prevArena, newSrcPtr, newSrcLen, termMapPtr, termMapCount);
  }

  let _scGuard = new ScratchGuard(0);

  // Build ordered list of clean non-terminal subtrees by descending ONLY dirty nodes.
  let reuseCap = 256;
  let reuseIdPtr = scratchAlloc((reuseCap as usize) * 4usize);
  let reuseStartPtr = scratchAlloc((reuseCap as usize) * 4usize);
  let reuseEndPtr = scratchAlloc((reuseCap as usize) * 4usize);
  let reuseDeltaPtr = scratchAlloc((reuseCap as usize) * 4usize);
  let reuseSidePtr = scratchAlloc((reuseCap as usize) * 4usize);
  let reuseCount = 0;

  let dfsCap = 256;
  let dfsPtr = scratchAlloc((dfsCap as usize) * 4usize);
  let dfsTop = 0;
  glrStoreI32(dfsPtr, dfsTop, prevRootId);
  dfsTop += 1;

  let kidCap = 64;
  let kidPtr = scratchAlloc((kidCap as usize) * 4usize);

  while (dfsTop > 0) {
    dfsTop -= 1;
    let nid = glrLoadI32(dfsPtr, dfsTop);
    let n = prevArena.nodePtr(nid) as CstNode;
    if (n.start < 0 || n.end < 0 || n.end < n.start) continue;

    if (n.end < s) {
      // Pre-edit clean subtree: reuse in O(1), do not descend.
      if (n.firstChild >= 0 && n.fieldId == -1) {
        if (reuseCount >= reuseCap) {
          let nc = reuseCap * 2;
          let ni = scratchAlloc((nc as usize) * 4usize);
          let ns = scratchAlloc((nc as usize) * 4usize);
          let ne2 = scratchAlloc((nc as usize) * 4usize);
          let nd = scratchAlloc((nc as usize) * 4usize);
          let nsd = scratchAlloc((nc as usize) * 4usize);
          copyI32s(ni, reuseIdPtr, reuseCount);
          copyI32s(ns, reuseStartPtr, reuseCount);
          copyI32s(ne2, reuseEndPtr, reuseCount);
          copyI32s(nd, reuseDeltaPtr, reuseCount);
          copyI32s(nsd, reuseSidePtr, reuseCount);
          reuseIdPtr = ni;
          reuseStartPtr = ns;
          reuseEndPtr = ne2;
          reuseDeltaPtr = nd;
          reuseSidePtr = nsd;
          reuseCap = nc;
        }
        glrStoreI32(reuseIdPtr, reuseCount, nid);
        glrStoreI32(reuseStartPtr, reuseCount, n.start);
        glrStoreI32(reuseEndPtr, reuseCount, n.end);
        glrStoreI32(reuseDeltaPtr, reuseCount, 0);
        glrStoreI32(reuseSidePtr, reuseCount, 0);
        reuseCount += 1;
      }
      continue;
    }

    if (n.start > oe) {
      // Post-edit clean subtree: reuse in O(1) with deferred span shift `delta`.
      if (n.firstChild >= 0 && n.fieldId == -1) {
        if (reuseCount >= reuseCap) {
          let nc = reuseCap * 2;
          let ni = scratchAlloc((nc as usize) * 4usize);
          let ns = scratchAlloc((nc as usize) * 4usize);
          let ne2 = scratchAlloc((nc as usize) * 4usize);
          let nd = scratchAlloc((nc as usize) * 4usize);
          let nsd = scratchAlloc((nc as usize) * 4usize);
          copyI32s(ni, reuseIdPtr, reuseCount);
          copyI32s(ns, reuseStartPtr, reuseCount);
          copyI32s(ne2, reuseEndPtr, reuseCount);
          copyI32s(nd, reuseDeltaPtr, reuseCount);
          copyI32s(nsd, reuseSidePtr, reuseCount);
          reuseIdPtr = ni;
          reuseStartPtr = ns;
          reuseEndPtr = ne2;
          reuseDeltaPtr = nd;
          reuseSidePtr = nsd;
          reuseCap = nc;
        }
        glrStoreI32(reuseIdPtr, reuseCount, nid);
        glrStoreI32(reuseStartPtr, reuseCount, n.start + delta);
        glrStoreI32(reuseEndPtr, reuseCount, n.end + delta);
        glrStoreI32(reuseDeltaPtr, reuseCount, delta);
        glrStoreI32(reuseSidePtr, reuseCount, 1);
        reuseCount += 1;
      }
      continue;
    }

    // Dirty node overlapping [s, oe]: descend into its children in left-to-right order.
    let kCount = 0;
    let c = n.firstChild;
    while (c >= 0 && c < prevArena.nodeCount) {
      if (kCount >= kidCap) {
        let nc = kidCap * 2;
        let nk = scratchAlloc((nc as usize) * 4usize);
        copyI32s(nk, kidPtr, kCount);
        kidPtr = nk;
        kidCap = nc;
      }
      glrStoreI32(kidPtr, kCount, c);
      kCount += 1;
      c = (prevArena.nodePtr(c) as CstNode).nextSibling;
    }
    if (dfsTop + kCount > dfsCap) {
      let nc = dfsCap * 2;
      while (nc < dfsTop + kCount) nc = nc * 2;
      let nd = scratchAlloc((nc as usize) * 4usize);
      copyI32s(nd, dfsPtr, dfsTop);
      dfsPtr = nd;
      dfsCap = nc;
    }
    for (let ki = kCount - 1; ki >= 0; ki -= 1) {
      glrStoreI32(dfsPtr, dfsTop, glrLoadI32(kidPtr, ki));
      dfsTop += 1;
    }
  }

  gLastIncReuseCandidates = reuseCount;
  if (reuseCount <= 0) {
    return glrFallbackFull(tblPtr, lex, prevArena, newSrcPtr, newSrcLen, termMapPtr, termMapCount);
  }

  let ctxPtr = scratchAlloc(sizeof(IncReuseCtx) as usize);
  let ctx = ctxPtr as IncReuseCtx;
  ctx.kindToLhsPtr = k2lPtr;
  ctx.kindToLhsCap = gCachedK2LCap;
  ctx.reuseIdPtr = reuseIdPtr;
  ctx.reuseNewStartPtr = reuseStartPtr;
  ctx.reuseNewEndPtr = reuseEndPtr;
  ctx.reuseDeltaPtr = reuseDeltaPtr;
  ctx.reuseSidePtr = reuseSidePtr;
  ctx.reuseCount = reuseCount;
  ctx.reuseCur = 0;
  ctx.deferredCap = 64;
  ctx.deferredOrigPtr = scratchAlloc((ctx.deferredCap as usize) * 4usize);
  ctx.deferredDeltaPtr = scratchAlloc((ctx.deferredCap as usize) * 4usize);
  ctx.deferredCount = 0;
  ctx.editStart = s;
  ctx.editOldEnd = oe;
  ctx.editNewEnd = ne;
  ctx.shiftsApplied = 0;

  let savedNodeCount = prevArena.nodeCount;
  let savedSrcPtr = prevArena.srcPtr;
  let savedSrcLen = prevArena.srcLen;
  prevArena.srcPtr = newSrcPtr;
  prevArena.srcLen = newSrcLen;

  let newRootId = glrParseCore(tblPtr, combTblPtr, lex, prevArena, termMapPtr, termMapCount, ctx);

  // Check clean commit conditions: valid root, at least 1 subtree reused, zero errors,
  // and top-level declaration count preserved (matches incremental-glr structural fallback contract).
  let ok = newRootId >= 0 && ctx.shiftsApplied > 0 && !arenaHasError(prevArena, newRootId);
  if (ok && isTopLevelDeclCountChanged(prevArena, prevRootId, newRootId)) {
    ok = false;
  }

  if (!ok) {
    prevArena.nodeCount = savedNodeCount;
    prevArena.srcPtr = savedSrcPtr;
    prevArena.srcLen = savedSrcLen;
    return glrFallbackFull(tblPtr, lex, prevArena, newSrcPtr, newSrcLen, termMapPtr, termMapCount);
  }

  commitDeferredShifts(ctx, prevArena);
  gLastIncReused = true;
  gLastIncSubtreeShifts = ctx.shiftsApplied;
  return newRootId;
}
