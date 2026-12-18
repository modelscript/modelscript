// SPDX-License-Identifier: AGPL-3.0-or-later
// Table-Driven GLR Parser Runtime with Stack Splitting & Cost-Ranked Recovery in ModelScript
import { alloc, scratchAlloc, scratchMark, scratchReset } from "../stage0/arena";
import { DslLexer, dslTokAt, DslTok, LEX_EOF, LEX_IDENT } from "./automata";
import { glrIsPassThroughPrecRule } from "./glr-disambig";
import { CST_ANON_LIST, CST_ERROR, CST_NODE_SIZE, CstArena, CstNode, cstAddChild, cstNewNode, cstNodePtr, cstSetField, cstSpliceOrAdd } from "./linear-cst";
import {
  cloneStack,
  cloneStackList,
  copyStackInto,
  glrCompleteAtEof,
  glrRecoverLocal,
  GlrRecoveryResult,
  glrRecoverUnwind,
  GlrStack,
  glrStepToken,
  GlrTableView,
  mapTokToTerm,
  newStack,
  pushFrame,
  topState,
} from "./glr-recovery";

export const ACT_ERR: i32 = 0;
export const ACT_SHIFT: i32 = 1;
export const ACT_REDUCE: i32 = 2;
export const ACT_ACCEPT: i32 = 3;
export const ACT_SPLIT: i32 = 4;

export function glrAct(op: i32, arg: i32): i32 {
  return (op << 24) | (arg & 0xffffff);
}

export struct GlrTable {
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

struct GlrUndoBuf {
  idxPtr: usize;
  stPtr: usize;
  ndPtr: usize;
  cap: i32;
  count: i32;
  watermark: i32;
  savedDepth: i32;
  savedReduce: i32;
}

@inline
@unsafe
function copyI32s(dst: usize, src: usize, count: i32): void {
  for (let i: i32 = 0; i < count; i++) {
    let off: usize = (i * 4) as usize;
    store<i32>(dst + off, load<i32>(src + off));
  }
}

@unsafe
function initUndoBuf(cap: i32): GlrUndoBuf {
  let uPtr: usize = scratchAlloc(sizeof(GlrUndoBuf));
  let u: GlrUndoBuf = uPtr as GlrUndoBuf;
  u.idxPtr = scratchAlloc(cap * 4);
  u.stPtr = scratchAlloc(cap * 4);
  u.ndPtr = scratchAlloc(cap * 4);
  u.cap = cap;
  u.count = 0;
  u.watermark = 0;
  u.savedDepth = 0;
  u.savedReduce = 0;
  return u;
}

@unsafe
function growUndoBuf(u: GlrUndoBuf, newCap: i32): void {
  if (newCap <= u.cap) return;
  let ni: usize = scratchAlloc(newCap * 4);
  let ns: usize = scratchAlloc(newCap * 4);
  let nn: usize = scratchAlloc(newCap * 4);
  if (u.count > 0) {
    copyI32s(ni, u.idxPtr, u.count);
    copyI32s(ns, u.stPtr, u.count);
    copyI32s(nn, u.ndPtr, u.count);
  }
  u.idxPtr = ni;
  u.stPtr = ns;
  u.ndPtr = nn;
  u.cap = newCap;
}

@unsafe
function applyUndoToStack(u: GlrUndoBuf, stackPtr: usize): void {
  let s: GlrStack = stackPtr as GlrStack;
  if (u.savedDepth > s.cap) {
    let nc: i32 = u.savedDepth * 2;
    let ns: usize = scratchAlloc(nc * 4);
    let nn: usize = scratchAlloc(nc * 4);
    if (s.depth > 0) {
      copyI32s(ns, s.statesPtr, s.depth);
      copyI32s(nn, s.nodesPtr, s.depth);
    }
    s.statesPtr = ns;
    s.nodesPtr = nn;
    s.cap = nc;
  }
  let sp: usize = s.statesPtr;
  let np: usize = s.nodesPtr;
  let cnt: i32 = u.count;
  let uiPtr: usize = u.idxPtr;
  let usPtr: usize = u.stPtr;
  let unPtr: usize = u.ndPtr;
  for (let i: i32 = 0; i < cnt; i++) {
    let off: usize = (i * 4) as usize;
    let kOff: usize = (load<i32>(uiPtr + off) * 4) as usize;
    store<i32>(sp + kOff, load<i32>(usPtr + off));
    store<i32>(np + kOff, load<i32>(unPtr + off));
  }
  s.depth = u.savedDepth;
  s.reduceCount = u.savedReduce;
}

@unsafe
function ensureBackupCap(stackPtr: usize, minCap: i32): void {
  let s: GlrStack = stackPtr as GlrStack;
  if (minCap <= s.cap) return;
  let nc: i32 = minCap * 2;
  let ns: usize = scratchAlloc(nc * 4);
  let nn: usize = scratchAlloc(nc * 4);
  if (s.depth > 0) {
    copyI32s(ns, s.statesPtr, s.depth);
    copyI32s(nn, s.nodesPtr, s.depth);
  }
  s.statesPtr = ns;
  s.nodesPtr = nn;
  s.cap = nc;
}

@inline
@unsafe
function fastNewNode(a: CstArena, kind: i32, start: i32, end: i32): i32 {
  let id: i32 = a.nodeCount;
  if (id >= a.nodeCap) {
    let newCap: i32 = a.nodeCap * 2;
    let newBuf: usize = alloc(newCap * CST_NODE_SIZE);
    if (id > 0) {
      copyI32s(newBuf, a.nodesPtr, id * (CST_NODE_SIZE >> 2));
    }
    a.nodesPtr = newBuf;
    a.nodeCap = newCap;
  }
  a.nodeCount = id + 1;
  let n: CstNode = (a.nodesPtr + ((id * CST_NODE_SIZE) as usize)) as CstNode;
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
@unsafe
function attachChildrenFast(
  arenaPtr: usize,
  a: CstArena,
  outNode: i32,
  sNodes: usize,
  base: i32,
  rlen: i32,
  tokStart: i32,
  setEmptySpan: bool
): void {
  let aNodes: usize = a.nodesPtr;
  let pn: CstNode = (aNodes + ((outNode * CST_NODE_SIZE) as usize)) as CstNode;
  let pFirst: i32 = -1;
  let pLast: i32 = -1;
  let pStart: i32 = -1;
  let pEnd: i32 = -1;
  for (let i: i32 = 0; i < rlen; i++) {
    let cid: i32 = load<i32>(sNodes + (((base + i) * 4) as usize));
    if (cid < 0) continue;
    let cn: CstNode = (aNodes + ((cid * CST_NODE_SIZE) as usize)) as CstNode;
    if (cn.kind == CST_ANON_LIST) {
      if (cn.fieldId < 0) {
        let f: i32 = cn.firstChild;
        let l: i32 = cn.lastChild;
        if (f >= 0) {
          if (pFirst < 0) pFirst = f;
          else ((aNodes + ((pLast * CST_NODE_SIZE) as usize)) as CstNode).nextSibling = f;
          pLast = l;
          ((aNodes + ((l * CST_NODE_SIZE) as usize)) as CstNode).nextSibling = -1;
          if (cn.start >= 0 && (pStart < 0 || cn.start < pStart)) pStart = cn.start;
          if (cn.end > pEnd) pEnd = cn.end;
        }
      } else {
        pn.firstChild = pFirst;
        pn.lastChild = pLast;
        pn.start = pStart;
        pn.end = pEnd;
        cstSpliceOrAdd(arenaPtr, outNode, cid, false, -1);
        pn = (a.nodesPtr + ((outNode * CST_NODE_SIZE) as usize)) as CstNode;
        pFirst = pn.firstChild;
        pLast = pn.lastChild;
        pStart = pn.start;
        pEnd = pn.end;
      }
    } else {
      cn.nextSibling = -1;
      if (pFirst < 0) pFirst = cid;
      else ((aNodes + ((pLast * CST_NODE_SIZE) as usize)) as CstNode).nextSibling = cid;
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

@unsafe
export function glrParse(
  tblPtr: usize,
  lexPtr: usize,
  arenaPtr: usize,
  termMapPtr: usize,
  termMapCount: i32
): i32 {
  let scMark: usize = scratchMark();
  let singleStack: usize = newStack(64);
  pushFrame(singleStack, 0, -1);
  let activeHead: usize = singleStack;

  let errNodes: ptr<i32> = 0 as ptr<i32>;
  let errCount: i32 = 0;
  let consecErrs: i32 = 0;
  let accOut: ptr<i32> = 0 as ptr<i32>;
  let recPtr: usize = 0;
  let rec: GlrRecoveryResult = 0 as GlrRecoveryResult;

  let lutSize: i32 = 1280;
  let useByteLut: bool = termMapCount < 255;
  let tokLutPtr: usize = scratchAlloc(lutSize if useByteLut else lutSize * 4);
  let hasHighTok: bool = false;
  for (let ti: i32 = 0; ti < termMapCount; ti++) {
    let mtk: i32 = load<i32>(termMapPtr + ((ti * 4) as usize));
    if (mtk >= 0 && mtk < lutSize) {
      if (useByteLut) store<u8>(tokLutPtr + (mtk as usize), (ti + 1) as u8);
      else store<i32>(tokLutPtr + ((mtk * 4) as usize), ti + 1);
    } else {
      hasHighTok = true;
    }
  }

  let tokCount: i32 = (lexPtr as DslLexer).tokCount if lexPtr != 0 else 0;
  let toksPtr: usize = (lexPtr as DslLexer).toksPtr if lexPtr != 0 else 0;
  let maxSteps: i32 = 262144;
  if (tokCount > 33554431) {
    maxSteps = 2147483647;
  } else {
    let scaled: i32 = tokCount * 64;
    if (scaled > maxSteps) maxSteps = scaled;
  }

  let tokIdx: i32 = 0;
  let steps: i32 = 0;
  let prevSavedHead: usize = 0;
  let prevTokIdx: i32 = -1;
  let tbl: GlrTableView = tblPtr as GlrTableView;
  let actionPtr: usize = tbl.actionPtr;
  let gotoPtr: usize = tbl.gotoPtr;
  let ruleLhsPtr: usize = tbl.ruleLhsPtr;
  let ruleLenPtr: usize = tbl.ruleLenPtr;
  let ruleKindPtr: usize = tbl.ruleKindPtr;
  let numTerms: i32 = tbl.numTerms;
  let numNonTerms: i32 = tbl.numNonTerms;

  let curBackup: usize = 0;
  let prevBackup: usize = 0;
  let uCur: GlrUndoBuf = initUndoBuf(64);
  let uPrev: GlrUndoBuf = initUndoBuf(64);
  let hasPrevBackup: bool = false;
  let needLoopReset: bool = false;
  let loopScMark: usize = scratchMark();
  let markCap: i32 = 64;

  while (steps < maxSteps) {
    steps += 1;
    let clampedIdx: i32 = tokIdx if tokIdx < tokCount else tokCount - 1;
    let tok: DslTok = (toksPtr + ((clampedIdx * 12) as usize)) as DslTok;
    let tk: i32 = tok.kind;
    let termIdx: i32 = -1;
    if (tk >= 0 && tk < lutSize) {
      termIdx = ((load<u8>(tokLutPtr + (tk as usize)) as i32) if useByteLut else load<i32>(tokLutPtr + ((tk * 4) as usize))) - 1;
    } else if (hasHighTok) {
      termIdx = mapTokToTerm(tk, termMapPtr, termMapCount);
    }

    let savedHead: usize = 0;
    let nextHead: usize = 0;
    let acceptedNode: i32 = -1;

    if (activeHead != 0 && (activeHead as GlrStack).next == 0 && termIdx >= 0) {
      if (activeHead != singleStack) {
        let prevCap: i32 = (singleStack as GlrStack).cap;
        copyStackInto(activeHead, singleStack);
        let newSCap: i32 = (singleStack as GlrStack).cap;
        if (newSCap > uCur.cap) {
          growUndoBuf(uCur, newSCap);
          growUndoBuf(uPrev, newSCap);
        }
        if (newSCap > prevCap) {
          needLoopReset = false;
          loopScMark = scratchMark();
          markCap = newSCap;
        }
        activeHead = singleStack;
      }

      let a: CstArena = arenaPtr as CstArena;
      let s: GlrStack = singleStack as GlrStack;
      let sStates: usize = s.statesPtr;
      let sNodes: usize = s.nodesPtr;
      let sDepth: i32 = s.depth;
      let sCap: i32 = s.cap;
      let sReduceCount: i32 = s.reduceCount;
      let tokStart: i32 = tok.start;
      let tokEnd: i32 = tok.end;

      let rSteps: i32 = 0;
      let fallBackGlr: bool = false;
      uCur.savedDepth = sDepth;
      uCur.savedReduce = sReduceCount;
      let uWatermark: i32 = sDepth;
      let uCount: i32 = 0;
      let uIdxPtr: usize = uCur.idxPtr;
      let uStPtr: usize = uCur.stPtr;
      let uNdPtr: usize = uCur.ndPtr;

      while (rSteps < 4096) {
        rSteps += 1;
        let st: i32 = load<i32>(sStates + (((sDepth - 1) * 4) as usize));
        let act: i32 = load<i32>(actionPtr + (((st * numTerms + termIdx) * 4) as usize));
        let op: i32 = (act >> 24) & 0xff;
        let arg: i32 = act & 0xffffff;

        if (op == ACT_REDUCE) {
          let lhs: i32 = load<i32>(ruleLhsPtr + ((arg * 4) as usize));
          let rlen: i32 = load<i32>(ruleLenPtr + ((arg * 4) as usize));
          let rawKind: i32 = load<i32>(ruleKindPtr + ((arg * 4) as usize));
          let isAnon: bool = (rawKind & 0x40000000) != 0;
          let fieldId: i32 = (rawKind >> 16) & 0x3fff;
          let base: i32 = sDepth - rlen;
          let outNode: i32 = -1;

          if (isAnon) {
            if (rlen == 1) {
              let cid: i32 = load<i32>(sNodes + ((base * 4) as usize));
              if (cid >= 0 && fieldId > 0) {
                let cn: CstNode = (a.nodesPtr + ((cid * CST_NODE_SIZE) as usize)) as CstNode;
                if (cn.fieldId < 0) cn.fieldId = fieldId;
              }
              outNode = cid;
            } else if (rlen > 1) {
              let nonEmpty: i32 = 0;
              let onlyId: i32 = -1;
              for (let i: i32 = 0; i < rlen; i++) {
                let cid: i32 = load<i32>(sNodes + (((base + i) * 4) as usize));
                if (cid >= 0) {
                  nonEmpty += 1;
                  onlyId = cid;
                }
              }
              if (nonEmpty == 1) {
                if (fieldId > 0) {
                  let cn: CstNode = (a.nodesPtr + ((onlyId * CST_NODE_SIZE) as usize)) as CstNode;
                  if (cn.fieldId < 0) cn.fieldId = fieldId;
                }
                outNode = onlyId;
              } else if (nonEmpty > 1) {
                outNode = fastNewNode(a, CST_ANON_LIST, -1, -1);
                if (fieldId > 0) ((a.nodesPtr + ((outNode * CST_NODE_SIZE) as usize)) as CstNode).fieldId = fieldId;
                attachChildrenFast(arenaPtr, a, outNode, sNodes, base, rlen, tokStart, false);
              }
            }
          } else {
            let rkind: i32 = rawKind & 0xffff;
            let collapsed: i32 = -1;
            if (fieldId == 0 && rlen >= 1 && rlen <= 2 && glrIsPassThroughPrecRule(rkind)) {
              if (rlen == 1) {
                let cid: i32 = load<i32>(sNodes + ((base * 4) as usize));
                if (cid >= 0 && ((a.nodesPtr + ((cid * CST_NODE_SIZE) as usize)) as CstNode).kind != CST_ANON_LIST) collapsed = cid;
              } else {
                let c0: i32 = load<i32>(sNodes + ((base * 4) as usize));
                let c1: i32 = load<i32>(sNodes + (((base + 1) * 4) as usize));
                if (c0 >= 0 && c1 < 0 && ((a.nodesPtr + ((c0 * CST_NODE_SIZE) as usize)) as CstNode).kind != CST_ANON_LIST) collapsed = c0;
              }
            }
            if (collapsed >= 0) {
              outNode = collapsed;
            } else {
            outNode = fastNewNode(a, rkind, -1, -1);
            let aNodes: usize = a.nodesPtr;
            let pn: CstNode = (aNodes + ((outNode * CST_NODE_SIZE) as usize)) as CstNode;
            if (fieldId > 0) pn.fieldId = fieldId;
            if (rlen == 1) {
              let cid: i32 = load<i32>(sNodes + ((base * 4) as usize));
              if (cid >= 0) {
                let cn: CstNode = (aNodes + ((cid * CST_NODE_SIZE) as usize)) as CstNode;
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
                  cstSpliceOrAdd(arenaPtr, outNode, cid, false, -1);
                  pn = (a.nodesPtr + ((outNode * CST_NODE_SIZE) as usize)) as CstNode;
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

          let stPrev: i32 = load<i32>(sStates + (((base - 1) * 4) as usize));
          let nextSt: i32 = load<i32>(gotoPtr + (((stPrev * numNonTerms + lhs) * 4) as usize));
          if (base < uWatermark) {
            for (let uk: i32 = base; uk < uWatermark; uk++) {
              let uOff: usize = (uCount * 4) as usize;
              let kOff: usize = (uk * 4) as usize;
              store<i32>(uIdxPtr + uOff, uk);
              store<i32>(uStPtr + uOff, load<i32>(sStates + kOff));
              store<i32>(uNdPtr + uOff, load<i32>(sNodes + kOff));
              uCount += 1;
            }
            uWatermark = base;
          }
          if (base >= sCap) {
            let newCap: i32 = sCap * 2;
            let ns: usize = scratchAlloc(newCap * 4);
            let nn: usize = scratchAlloc(newCap * 4);
            if (base > 0) {
              copyI32s(ns, sStates, base);
              copyI32s(nn, sNodes, base);
            }
            sStates = ns;
            sNodes = nn;
            sCap = newCap;
            s.statesPtr = ns;
            s.nodesPtr = nn;
            s.cap = newCap;
            uCur.count = uCount;
            growUndoBuf(uCur, newCap);
            growUndoBuf(uPrev, newCap);
            uIdxPtr = uCur.idxPtr;
            uStPtr = uCur.stPtr;
            uNdPtr = uCur.ndPtr;
            needLoopReset = false;
            loopScMark = scratchMark();
            markCap = sCap;
          }
          let bOff: usize = (base * 4) as usize;
          store<i32>(sStates + bOff, nextSt);
          store<i32>(sNodes + bOff, outNode);
          sDepth = base + 1;
          sReduceCount += 1;
          continue;
        }

        if (op == ACT_SHIFT) {
          let leaf: i32 = fastNewNode(a, tk, tokStart, tokEnd);
          prevSavedHead = 0;
          if (needLoopReset) {
            if (errCount == 0 && sCap == markCap && uCur.cap == markCap && uPrev.cap == markCap) {
              scratchReset(loopScMark);
              curBackup = 0;
              prevBackup = 0;
              accOut = 0 as ptr<i32>;
            } else if (errCount == 0) {
              loopScMark = scratchMark();
              markCap = sCap;
            }
            needLoopReset = false;
          }
          if (sDepth >= sCap) {
            let newCap: i32 = sCap * 2;
            let ns: usize = scratchAlloc(newCap * 4);
            let nn: usize = scratchAlloc(newCap * 4);
            if (sDepth > 0) {
              copyI32s(ns, sStates, sDepth);
              copyI32s(nn, sNodes, sDepth);
            }
            sStates = ns;
            sNodes = nn;
            sCap = newCap;
            s.statesPtr = ns;
            s.nodesPtr = nn;
            s.cap = newCap;
            uCur.count = uCount;
            growUndoBuf(uCur, newCap);
            growUndoBuf(uPrev, newCap);
            loopScMark = scratchMark();
            markCap = sCap;
          }
          let dOff: usize = (sDepth * 4) as usize;
          store<i32>(sStates + dOff, arg);
          store<i32>(sNodes + dOff, leaf);
          sDepth += 1;

          consecErrs = 0;
          prevTokIdx = tokIdx;
          uCur.count = uCount;
          uCur.watermark = uWatermark;
          let tmpU: GlrUndoBuf = uPrev;
          uPrev = uCur;
          uCur = tmpU;
          hasPrevBackup = true;
          if (tk != LEX_EOF) tokIdx += 1;

          if (steps >= maxSteps) {
            s.depth = sDepth;
            s.reduceCount = sReduceCount;
            break;
          }
          steps += 1;
          let nextClamped: i32 = tokIdx if tokIdx < tokCount else tokCount - 1;
          tok = (toksPtr + ((nextClamped * 12) as usize)) as DslTok;
          tk = tok.kind;
          tokStart = tok.start;
          tokEnd = tok.end;
          if (tk >= 0 && tk < lutSize) {
            termIdx = ((load<u8>(tokLutPtr + (tk as usize)) as i32) if useByteLut else load<i32>(tokLutPtr + ((tk * 4) as usize))) - 1;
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
          if (termIdx < 0) {
            uCur.watermark = uWatermark;
            uCur.count = 0;
            s.depth = sDepth;
            s.reduceCount = sReduceCount;
            break;
          }
          rSteps = 0;
          continue;
        }

        if (op == ACT_ACCEPT) {
          let accNode: i32 = load<i32>(sNodes + (((sDepth - 1) * 4) as usize));
          for (let ei: i32 = 0; ei < errCount; ei++) cstAddChild(arenaPtr, accNode, errNodes[ei]);
          scratchReset(scMark);
          return accNode;
        }

        if (op == ACT_SPLIT) fallBackGlr = true;
        break;
      }

      if (steps >= maxSteps && termIdx >= 0 && !fallBackGlr) {
        break;
      }

      uCur.count = uCount;
      uCur.watermark = uWatermark;
      s.depth = sDepth;
      s.reduceCount = sReduceCount;

      if (curBackup == 0) {
        curBackup = newStack(uCur.savedDepth if uCur.savedDepth > s.cap else s.cap);
      } else if (uCur.savedDepth > (curBackup as GlrStack).cap) {
        ensureBackupCap(curBackup, uCur.savedDepth);
      }
      copyStackInto(singleStack, curBackup);
      applyUndoToStack(uCur, curBackup);
      savedHead = cloneStack(curBackup);

      if (hasPrevBackup && prevTokIdx == tokIdx - 1) {
        let needPrevCap: i32 = uPrev.savedDepth if uPrev.savedDepth > uCur.savedDepth else uCur.savedDepth;
        if (prevBackup == 0) {
          prevBackup = newStack(needPrevCap if needPrevCap > 64 else 64);
        } else if (needPrevCap > (prevBackup as GlrStack).cap) {
          ensureBackupCap(prevBackup, needPrevCap);
        }
        copyStackInto(curBackup, prevBackup);
        applyUndoToStack(uPrev, prevBackup);
        prevSavedHead = prevBackup;
      }
      hasPrevBackup = false;

      if (fallBackGlr) {
        if ((accOut as usize) == 0) accOut = scratchAlloc(4) as ptr<i32>;
        nextHead = glrStepToken(tblPtr, arenaPtr, activeHead, termIdx, tok, accOut);
        acceptedNode = accOut[0];
      }
    } else {
      hasPrevBackup = false;
      savedHead = cloneStackList(activeHead, 4);
      if ((accOut as usize) == 0) accOut = scratchAlloc(4) as ptr<i32>;
      nextHead = glrStepToken(tblPtr, arenaPtr, activeHead, termIdx, tok, accOut);
      acceptedNode = accOut[0];
    }

    if (acceptedNode >= 0) {
      for (let ei: i32 = 0; ei < errCount; ei++) cstAddChild(arenaPtr, acceptedNode, errNodes[ei]);
      scratchReset(scMark);
      return acceptedNode;
    }

    if (nextHead == 0) {
      if ((errNodes as usize) == 0) errNodes = scratchAlloc(256 * 4) as ptr<i32>;
      if (recPtr == 0) {
        recPtr = scratchAlloc(sizeof(GlrRecoveryResult));
        rec = recPtr as GlrRecoveryResult;
      }
      if (tok.kind == LEX_EOF) {
        if (savedHead != 0) {
          let completedRoot: i32 = glrCompleteAtEof(tblPtr, arenaPtr, savedHead, termMapPtr, termMapCount, tok);
          if (completedRoot >= 0) {
            let eSpanStart: i32 = tok.start;
            let eSpanEnd: i32 = tok.end;
            if (tokIdx > 0) {
              let prevTok: DslTok = dslTokAt(lexPtr, tokIdx - 1) as DslTok;
              eSpanStart = prevTok.start;
              eSpanEnd = prevTok.end;
            }
            let eofErr: i32 = cstNewNode(arenaPtr, CST_ERROR, eSpanStart, eSpanEnd);
            if (errCount < 256) { errNodes[errCount] = eofErr; errCount += 1; }
            for (let ei: i32 = 0; ei < errCount; ei++) cstAddChild(arenaPtr, completedRoot, errNodes[ei]);
            scratchReset(scMark);
            return completedRoot;
          }
        }
        if (errCount > 0) {
          let eRoot: i32 = cstNewNode(arenaPtr, CST_ANON_LIST, 0, 0);
          if (savedHead != 0) {
            let st: GlrStack = savedHead as GlrStack;
            for (let si: i32 = 1; si < st.depth; si++) {
              let nid: i32 = load<i32>(st.nodesPtr + ((si * 4) as usize));
              if (nid >= 0) cstAddChild(arenaPtr, eRoot, nid);
            }
          }
          for (let ei: i32 = 0; ei < errCount; ei++) cstAddChild(arenaPtr, eRoot, errNodes[ei]);
          scratchReset(scMark);
          return eRoot;
        }
        scratchReset(scMark);
        return -1;
      }

      if (consecErrs == 0 && prevSavedHead != 0 && prevTokIdx == tokIdx - 1 && prevTokIdx >= 0) {
        let pTok: DslTok = dslTokAt(lexPtr, prevTokIdx) as DslTok;
        let isPrevDot: bool =
          pTok.end == pTok.start + 1 &&
          (load<u8>((lexPtr as DslLexer).srcPtr + (pTok.start as usize)) as i32) == 46;
        if (pTok.kind == LEX_IDENT || isPrevDot) {
          glrRecoverLocal(tblPtr, arenaPtr, prevSavedHead, lexPtr, prevTokIdx, termMapPtr, termMapCount, recPtr);
          if (rec.nextHead != 0 && ((pTok.kind == LEX_IDENT && rec.kind == 3 && rec.cost <= 80) || (isPrevDot && (rec.kind == 1 || rec.kind == 3)))) {
            let errNodeP: i32 = cstNewNode(arenaPtr, CST_ERROR, rec.errStart, rec.errEnd);
            if (errCount < 256) { errNodes[errCount] = errNodeP; errCount += 1; }
            consecErrs = 1;
            activeHead = rec.nextHead;
            tokIdx = rec.nextTokIdx;
            prevSavedHead = 0;
            needLoopReset = true;
            continue;
          }
        }
      }

      if (savedHead != 0 && consecErrs < 2 && termIdx >= 0) {
        glrRecoverLocal(tblPtr, arenaPtr, savedHead, lexPtr, tokIdx, termMapPtr, termMapCount, recPtr);
        if (rec.nextHead != 0) {
          let errNode: i32 = cstNewNode(arenaPtr, CST_ERROR, rec.errStart, rec.errEnd);
          if (errCount < 256) { errNodes[errCount] = errNode; errCount += 1; }
          consecErrs += 1;
          activeHead = rec.nextHead;
          tokIdx = rec.nextTokIdx;
          needLoopReset = true;
          continue;
        }
      }

      let errNode: i32 = cstNewNode(arenaPtr, CST_ERROR, tok.start, tok.end);
      if (errCount < 256) { errNodes[errCount] = errNode; errCount += 1; }
      consecErrs += 1;
      tokIdx += 1;
      needLoopReset = true;
      if (savedHead != 0 && consecErrs <= 2) {
        activeHead = savedHead;
      } else if (savedHead != 0) {
        if (glrRecoverUnwind(tblPtr, arenaPtr, savedHead, lexPtr, tokIdx, termMapPtr, termMapCount, recPtr)) {
          activeHead = rec.nextHead;
          tokIdx = rec.nextTokIdx;
          continue;
        }
        activeHead = savedHead;
      } else {
        let fallback: usize = newStack(64);
        pushFrame(fallback, 0, -1);
        activeHead = fallback;
      }
      continue;
    }

    consecErrs = 0;
    prevTokIdx = tokIdx;
    if ((nextHead as GlrStack).next == 0) {
      if (nextHead != singleStack) copyStackInto(nextHead, singleStack);
      let newSCap: i32 = (singleStack as GlrStack).cap;
      if (newSCap > uCur.cap) {
        growUndoBuf(uCur, newSCap);
        growUndoBuf(uPrev, newSCap);
      }
      activeHead = singleStack;
      let canReset: bool = errCount == 0 && newSCap == markCap && uCur.cap == markCap && uPrev.cap == markCap;
      if (savedHead != 0 && (savedHead as GlrStack).next == 0) {
        if (prevBackup == 0) prevBackup = newStack((savedHead as GlrStack).cap);
        copyStackInto(savedHead, prevBackup);
        prevSavedHead = prevBackup;
        if (canReset) {
          scratchReset(loopScMark);
          curBackup = 0;
          prevBackup = 0;
          accOut = 0 as ptr<i32>;
          prevSavedHead = 0;
          needLoopReset = false;
        } else {
          needLoopReset = false;
          if (errCount == 0) {
            loopScMark = scratchMark();
            markCap = newSCap;
          }
        }
      } else {
        prevSavedHead = savedHead;
        if (canReset) {
          needLoopReset = true;
        } else if (errCount == 0) {
          needLoopReset = false;
          loopScMark = scratchMark();
          markCap = newSCap;
        } else {
          needLoopReset = false;
        }
      }
    } else {
      prevSavedHead = savedHead;
      activeHead = nextHead;
      needLoopReset = true;
    }
    if (tok.kind != LEX_EOF) tokIdx += 1;
  }
  scratchReset(scMark);
  return -1;
}
