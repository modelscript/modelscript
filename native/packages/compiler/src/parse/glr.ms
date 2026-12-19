// SPDX-License-Identifier: AGPL-3.0-or-later
// Table-Driven GLR Parser Runtime with Stack Splitting & Cost-Ranked Recovery in ModelScript
import { alloc, scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import {
  DslLexer,
  Token,
  LEX_EOF,
  LEX_IDENT,
} from "./lexer";
import { glrActivePrecTable, glrIsPassThroughPrecRule, glrPruneStacksByPrec } from "./disambig";
import {
  CST_ANON_LIST,
  CST_ERROR,
  CST_NODE_SIZE,
  CstArena,
  CstNode,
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
  glrStepToken,
  GlrTableView,
  mapTokToTerm,
  newStack,
  pushFrame, } from "./recovery";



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

class GlrUndoBuffer {
  idxPtr: usize;
  stPtr: usize;
  ndPtr: usize;
  cap: i32;
  count: i32;
  watermark: i32;
  savedDepth: i32;
  savedReduce: i32;
}

@alloc(ManualScratch)
function initUndoBuf(cap: i32): GlrUndoBuffer {
  let uPtr = scratchAlloc(sizeof(GlrUndoBuffer));
  let u = uPtr as GlrUndoBuffer;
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

@alloc(ManualScratch)
function growUndoBuf(u: GlrUndoBuffer, newCap: i32): void {
  if (newCap <= u.cap) return;
  let ni = scratchAlloc(newCap * 4);
  let ns = scratchAlloc(newCap * 4);
  let nn = scratchAlloc(newCap * 4);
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

@alloc(ManualScratch)
function applyUndoToStack(u: GlrUndoBuffer, stackPtr: usize): void {
  let s = stackPtr as GlrStack;
  if (u.savedDepth > s.cap) {
    let nc = u.savedDepth * 2;
    let ns = scratchAlloc(nc * 4);
    let nn = scratchAlloc(nc * 4);
    if (s.depth > 0) {
      copyI32s(ns, s.statesPtr, s.depth);
      copyI32s(nn, s.nodesPtr, s.depth);
    }
    s.statesPtr = ns;
    s.nodesPtr = nn;
    s.cap = nc;
  }
  let sp = s.statesPtr as i32*;
  let np = s.nodesPtr as i32*;
  let cnt = u.count;
  let uiPtr = u.idxPtr as i32*;
  let usPtr = u.stPtr as i32*;
  let unPtr = u.ndPtr as i32*;
  for (let i = 0; i < cnt; i++) {
    let k = uiPtr[i];
    sp[k] = usPtr[i];
    np[k] = unPtr[i];
  }
  s.depth = u.savedDepth;
  s.reduceCount = u.savedReduce;
}

@alloc(ManualScratch)
function ensureBackupCap(stackPtr: usize, minCap: i32): void {
  let s = stackPtr as GlrStack;
  if (minCap <= s.cap) return;
  let nc = minCap * 2;
  let ns = scratchAlloc(nc * 4);
  let nn = scratchAlloc(nc * 4);
  if (s.depth > 0) {
    copyI32s(ns, s.statesPtr, s.depth);
    copyI32s(nn, s.nodesPtr, s.depth);
  }
  s.statesPtr = ns;
  s.nodesPtr = nn;
  s.cap = nc;
}

@inline
function fastNewNode(a: CstArena, kind: i32, start: i32, end: i32): i32 {
  let id = a.nodeCount;
  if (id >= a.nodeCap) {
    let newCap = a.nodeCap * 2;
    let newBuf = alloc(newCap * CST_NODE_SIZE);
    if (id > 0) {
      copyI32s(newBuf, a.nodesPtr, id * (CST_NODE_SIZE >> 2));
    }
    a.nodesPtr = newBuf;
    a.nodeCap = newCap;
  }
  a.nodeCount = id + 1;
  let n = (a.nodesPtr + ((id * CST_NODE_SIZE) as usize)) as CstNode;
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
  let pn = (aNodes + ((outNode * CST_NODE_SIZE) as usize)) as CstNode;
  let pFirst = -1;
  let pLast = -1;
  let pStart = -1;
  let pEnd = -1;
  for (let i = 0; i < rlen; i++) {
    let cid = (sNodes as i32*)[base + i];
    if (cid < 0) continue;
    let cn = (aNodes + ((cid * CST_NODE_SIZE) as usize)) as CstNode;
    if (cn.kind == CST_ANON_LIST) {
      if (cn.fieldId < 0) {
        let f = cn.firstChild;
        let l = cn.lastChild;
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
        arenaPtr.spliceOrAdd(outNode, cid, false, -1);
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

function isSplittableGtRun(lex: DslLexer, tok: Token): bool {
  if ((lex as usize) == 0 || tok.kind == LEX_EOF) return false;
  if (tok.end - tok.start < 2) return false;
  let src = lex.srcPtr as u8*;
  for (let i = tok.start; i < tok.end; i++) {
    if ((src[i] as i32) != '>') return false;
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

function glrStepWithContextual(
  tblPtr: usize,
  arenaPtr: CstArena,
  head: usize,
  termIdx: i32,
  identTermIdx: i32,
  tok: Token,
  synIdentTokPtr: usize,
  accOut: i32*
): usize {
  let idTok = synIdentTokPtr as Token;
  idTok.kind = LEX_IDENT;
  idTok.start = tok.start;
  idTok.end = tok.end;

  let kwInput = cloneStackList(head, 64);
  let idInput = cloneStackList(head, 64);
  let kwHead = glrStepToken(tblPtr, arenaPtr, kwInput, termIdx, tok, accOut);
  let kwAcc = accOut[0];
  let idHead = glrStepToken(tblPtr, arenaPtr, idInput, identTermIdx, idTok, accOut);
  let idAcc = accOut[0];

  if (kwAcc >= 0) {
    accOut[0] = kwAcc;
  } else {
    accOut[0] = idAcc;
  }

  if (kwHead == 0) return idHead;
  if (idHead == 0) return kwHead;
  let tail = kwHead;
  while ((tail as GlrStack).next != 0) {
    tail = (tail as GlrStack).next;
  }
  (tail as GlrStack).next = idHead;
  return glrPruneStacksByPrec(arenaPtr, kwHead, 64, glrActivePrecTable());
}

@alloc(ManualScratch)
export function glrParse(
  tblPtr: usize,
  lex: DslLexer,
  arenaPtr: CstArena,
  termMapPtr: usize,
  termMapCount: i32
): i32 {
  let scMark = scratchMark();
  try {
  let singleStack = newStack(64);
  pushFrame(singleStack, 0, -1);
  let activeHead = singleStack;

  let errNodes = 0 as i32*;
  let errCount = 0;
  let consecErrs = 0;
  let accOut = 0 as i32*;
  let recPtr: usize = 0;
  let rec = 0 as GlrRecoveryResult;

  let lutSize = 1280;
  let useByteLut = termMapCount < 255;
  let tokLutPtr = scratchAlloc(lutSize if useByteLut else lutSize * 4);
  let hasHighTok = false;
  for (let ti = 0; ti < termMapCount; ti++) {
    let mtk = (termMapPtr as i32*)[ti ];
    if (mtk >= 0 && mtk < lutSize) {
      if (useByteLut) (tokLutPtr as u8*)[mtk] = (ti + 1) as u8;
      else (tokLutPtr as i32*)[mtk ] = ti + 1;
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

  let curBackup: usize = 0;
  let prevBackup: usize = 0;
  let uCur = initUndoBuf(64);
  let uPrev = initUndoBuf(64);
  let hasPrevBackup = false;
  let needLoopReset = false;
  let gtTokKind = 1000 + '>';
  let gtTermIdx = (((tokLutPtr as u8*)[gtTokKind] as i32) if useByteLut else (tokLutPtr as i32*)[gtTokKind]) - 1;
  let identTermIdx = (((tokLutPtr as u8*)[LEX_IDENT] as i32) if useByteLut else (tokLutPtr as i32*)[LEX_IDENT]) - 1;
  let hasContextual = lex.hasContextualKeywords() if (lex as usize) != 0 else false;
  let synTokPtr = scratchAlloc(sizeof(Token));
  let synIdentTokPtr = scratchAlloc(sizeof(Token));
  let splitGtOffset = 0;
  let loopScMark = scratchMark();
  let markCap = 64;

  while (steps < maxSteps) {
    steps += 1;
    let clampedIdx = tokIdx if tokIdx < tokCount else tokCount - 1;
    let tok = (toksPtr + ((clampedIdx * sizeof(Token)) as usize)) as Token;
    if (splitGtOffset > 0) {
      tok = makeSplitGtToken(synTokPtr, tok, gtTokKind, splitGtOffset);
    }
    let tk = tok.kind;
    let termIdx = -1;
    if (tk >= 0 && tk < lutSize) {
      termIdx = (((tokLutPtr as u8*)[tk] as i32) if useByteLut else (tokLutPtr as i32*)[tk ]) - 1;
    } else if (hasHighTok) {
      termIdx = mapTokToTerm(tk, termMapPtr, termMapCount);
    }

    let savedHead: usize = 0;
    let nextHead: usize = 0;
    let acceptedNode = -1;

    let isCtxTok = hasContextual && identTermIdx >= 0 && lex.isContextualTok(tk);
    if (activeHead != 0 && (activeHead as GlrStack).next == 0 && termIdx >= 0 && !isCtxTok) {
      if (activeHead != singleStack) {
        let prevCap = (singleStack as GlrStack).cap;
        copyStackInto(activeHead, singleStack);
        let newSCap = (singleStack as GlrStack).cap;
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

      let a = arenaPtr;
      let s = singleStack as GlrStack;
      let sStates = s.statesPtr;
      let sNodes = s.nodesPtr;
      let sDepth = s.depth;
      let sCap = s.cap;
      let sReduceCount = s.reduceCount;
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

      while (rSteps < 4096) {
        rSteps += 1;
        let st = (sStates as i32*)[sDepth - 1];
        let act = (actionPtr as i32*)[st * numTerms + termIdx];
        let op = (act >> 24) & 0xff;
        let arg = act & 0xffffff;

        if (op == GlrAction.Reduce) {
          let lhs = (ruleLhsPtr as i32*)[arg ];
          let rlen = (ruleLenPtr as i32*)[arg ];
          let rawKind = (ruleKindPtr as i32*)[arg ];
          let isAnon = (rawKind & 0x40000000) != 0;
          let fieldId = (rawKind >> 16) & 0x3fff;
          let base = sDepth - rlen;
          let outNode = -1;

          if (isAnon) {
            if (rlen == 1) {
              let cid = (sNodes as i32*)[base ];
              if (cid >= 0 && fieldId > 0) {
                let cn = (a.nodesPtr + ((cid * CST_NODE_SIZE) as usize)) as CstNode;
                if (cn.fieldId < 0) cn.fieldId = fieldId;
              }
              outNode = cid;
            } else if (rlen > 1) {
              let nonEmpty = 0;
              let onlyId = -1;
              for (let i = 0; i < rlen; i++) {
                let cid = (sNodes as i32*)[base + i];
                if (cid >= 0) {
                  nonEmpty += 1;
                  onlyId = cid;
                }
              }
              if (nonEmpty == 1) {
                if (fieldId > 0) {
                  let cn = (a.nodesPtr + ((onlyId * CST_NODE_SIZE) as usize)) as CstNode;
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
            let rkind = rawKind & 0xffff;
            let collapsed = -1;
            if (fieldId == 0 && rlen >= 1 && rlen <= 2 && glrIsPassThroughPrecRule(rkind)) {
              if (rlen == 1) {
                let cid = (sNodes as i32*)[base ];
                if (cid >= 0 && ((a.nodesPtr + ((cid * CST_NODE_SIZE) as usize)) as CstNode).kind != CST_ANON_LIST) collapsed = cid;
              } else {
                let c0 = (sNodes as i32*)[base ];
                let c1 = (sNodes as i32*)[base + 1];
                if (c0 >= 0 && c1 < 0 && ((a.nodesPtr + ((c0 * CST_NODE_SIZE) as usize)) as CstNode).kind != CST_ANON_LIST) collapsed = c0;
              }
            }
            if (collapsed >= 0) {
              outNode = collapsed;
            } else {
            outNode = fastNewNode(a, rkind, -1, -1);
            let aNodes = a.nodesPtr;
            let pn = (aNodes + ((outNode * CST_NODE_SIZE) as usize)) as CstNode;
            if (fieldId > 0) pn.fieldId = fieldId;
            if (rlen == 1) {
              let cid = (sNodes as i32*)[base ];
              if (cid >= 0) {
                let cn = (aNodes + ((cid * CST_NODE_SIZE) as usize)) as CstNode;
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

          let stPrev = (sStates as i32*)[base - 1];
          let nextSt = (gotoPtr as i32*)[stPrev * numNonTerms + lhs];
          if (base < uWatermark) {
            for (let uk = base; uk < uWatermark; uk++) {
              (uIdxPtr as i32*)[uCount] = uk;
              (uStPtr as i32*)[uCount] = (sStates as i32*)[uk];
              (uNdPtr as i32*)[uCount] = (sNodes as i32*)[uk];
              uCount += 1;
            }
            uWatermark = base;
          }
          if (base >= sCap) {
            let newCap = sCap * 2;
            let ns = scratchAlloc(newCap * 4);
            let nn = scratchAlloc(newCap * 4);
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
          (sStates as i32*)[base] = nextSt;
          (sNodes as i32*)[base] = outNode;
          sDepth = base + 1;
          sReduceCount += 1;
          continue;
        }

        if (op == GlrAction.Shift) {
          let leaf = fastNewNode(a, tk, tokStart, tokEnd);
          prevSavedHead = 0;
          if (needLoopReset) {
            if (errCount == 0 && sCap == markCap && uCur.cap == markCap && uPrev.cap == markCap) {
              scratchReset(loopScMark);
              curBackup = 0;
              prevBackup = 0;
              accOut = 0 as i32*;
            } else if (errCount == 0) {
              loopScMark = scratchMark();
              markCap = sCap;
            }
            needLoopReset = false;
          }
          if (sDepth >= sCap) {
            let newCap = sCap * 2;
            let ns = scratchAlloc(newCap * 4);
            let nn = scratchAlloc(newCap * 4);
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
          (sStates as i32*)[sDepth] = arg;
          (sNodes as i32*)[sDepth] = leaf;
          sDepth += 1;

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
            let curOrig = (toksPtr + ((curClamped * sizeof(Token)) as usize)) as Token;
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
            s.depth = sDepth;
            s.reduceCount = sReduceCount;
            break;
          }
          steps += 1;
          let nextClamped = tokIdx if tokIdx < tokCount else tokCount - 1;
          tok = (toksPtr + ((nextClamped * sizeof(Token)) as usize)) as Token;
          if (splitGtOffset > 0) {
            tok = makeSplitGtToken(synTokPtr, tok, gtTokKind, splitGtOffset);
          }
          tk = tok.kind;
          tokStart = tok.start;
          tokEnd = tok.end;
          if (tk >= 0 && tk < lutSize) {
            termIdx = (((tokLutPtr as u8*)[tk] as i32) if useByteLut else (tokLutPtr as i32*)[tk ]) - 1;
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
          let nextIsCtx = hasContextual && identTermIdx >= 0 && lex.isContextualTok(tk);
          if (termIdx < 0 || nextIsCtx) {
            if (nextIsCtx) fallBackGlr = true;
            uCur.watermark = uWatermark;
            uCur.count = 0;
            s.depth = sDepth;
            s.reduceCount = sReduceCount;
            break;
          }
          rSteps = 0;
          continue;
        }

        if (op == GlrAction.Accept) {
          let accNode = (sNodes as i32*)[sDepth - 1];
          for (let ei = 0; ei < errCount; ei++) arenaPtr.addChild(accNode, errNodes[ei]);
          return accNode;
        }

        if (op == GlrAction.Split) fallBackGlr = true;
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
        let needPrevCap = uPrev.savedDepth if uPrev.savedDepth > uCur.savedDepth else uCur.savedDepth;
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
        if ((accOut as usize) == 0) accOut = scratchAlloc(4) as i32*;
        if (hasContextual && identTermIdx >= 0 && lex.isContextualTok(tk)) {
          nextHead = glrStepWithContextual(tblPtr, arenaPtr, activeHead, termIdx, identTermIdx, tok, synIdentTokPtr, accOut);
        } else {
          nextHead = glrStepToken(tblPtr, arenaPtr, activeHead, termIdx, tok, accOut);
        }
        acceptedNode = accOut[0];
      }
    } else {
      hasPrevBackup = false;
      savedHead = cloneStackList(activeHead, 4);
      if ((accOut as usize) == 0) accOut = scratchAlloc(4) as i32*;
      if (hasContextual && identTermIdx >= 0 && lex.isContextualTok(tk)) {
        nextHead = glrStepWithContextual(tblPtr, arenaPtr, activeHead, termIdx, identTermIdx, tok, synIdentTokPtr, accOut);
      } else {
        nextHead = glrStepToken(tblPtr, arenaPtr, activeHead, termIdx, tok, accOut);
      }
      acceptedNode = accOut[0];
    }

    if (acceptedNode >= 0) {
      for (let ei = 0; ei < errCount; ei++) arenaPtr.addChild(acceptedNode, errNodes[ei]);
      return acceptedNode;
    }

    if (nextHead == 0) {
      if (splitGtOffset == 0 && savedHead != 0 && gtTermIdx >= 0 && isSplittableGtRun(lex, tok)) {
        let synGt = makeSplitGtToken(synTokPtr, tok, gtTokKind, 0);
        if ((accOut as usize) == 0) accOut = scratchAlloc(4) as i32*;
        let testHead = glrStepToken(tblPtr, arenaPtr, cloneStackList(savedHead, 4), gtTermIdx, synGt, accOut);
        let testAcc = accOut[0];
        if (testAcc >= 0) {
          for (let ei = 0; ei < errCount; ei++) arenaPtr.addChild(testAcc, errNodes[ei]);
          return testAcc;
        }
        if (testHead != 0) {
          consecErrs = 0;
          prevSavedHead = savedHead;
          prevTokIdx = tokIdx;
          activeHead = testHead;
          splitGtOffset = 1;
          needLoopReset = true;
          continue;
        }
      }
      splitGtOffset = 0;
      if ((errNodes as usize) == 0) errNodes = scratchAlloc(256 * 4) as i32*;
      if (recPtr == 0) {
        recPtr = scratchAlloc(sizeof(GlrRecoveryResult));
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
            if (errCount < 256) { errNodes[errCount] = eofErr; errCount += 1; }
            for (let ei = 0; ei < errCount; ei++) arenaPtr.addChild(completedRoot, errNodes[ei]);
            return completedRoot;
          }
        }
        if (errCount > 0) {
          let eRoot = arenaPtr.newNode(CST_ANON_LIST, 0, 0);
          if (savedHead != 0) {
            let st = savedHead as GlrStack;
            for (let si = 1; si < st.depth; si++) {
              let nid = (st.nodesPtr as i32*)[si ];
              if (nid >= 0) arenaPtr.addChild(eRoot, nid);
            }
          }
          for (let ei = 0; ei < errCount; ei++) arenaPtr.addChild(eRoot, errNodes[ei]);
          return eRoot;
        }
        return -1;
      }

      if (consecErrs == 0 && prevSavedHead != 0 && prevTokIdx == tokIdx - 1 && prevTokIdx >= 0) {
        let pTok = lex.tokenAt(prevTokIdx) as Token;
        let isPrevIdent: bool = pTok.kind == LEX_IDENT || (hasContextual && lex.isContextualTok(pTok.kind));
        let isPrevDot: bool =
          pTok.end == pTok.start + 1 &&
          ((lex.srcPtr as u8*)[pTok.start] as i32) == '.';
        if (isPrevIdent || isPrevDot) {
          glrRecoverLocal(tblPtr, arenaPtr, prevSavedHead, lex, prevTokIdx, termMapPtr, termMapCount, rec);
          if (rec.nextHead != 0 && ((isPrevIdent && rec.kind == RecoveryKind.Substitute && rec.cost <= 80) || (isPrevDot && (rec.kind == RecoveryKind.Delete || rec.kind == RecoveryKind.Substitute)))) {
            let errNodeP = arenaPtr.newNode(CST_ERROR, rec.errStart, rec.errEnd);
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

      if (savedHead != 0 && consecErrs < 2 && (termIdx >= 0 || isCtxTok)) {
        glrRecoverLocal(tblPtr, arenaPtr, savedHead, lex, tokIdx, termMapPtr, termMapCount, rec);
        if (rec.nextHead != 0) {
          let errNode = arenaPtr.newNode(CST_ERROR, rec.errStart, rec.errEnd);
          if (errCount < 256) { errNodes[errCount] = errNode; errCount += 1; }
          consecErrs += 1;
          activeHead = rec.nextHead;
          tokIdx = rec.nextTokIdx;
          needLoopReset = true;
          continue;
        }
      }

      let errNode = arenaPtr.newNode(CST_ERROR, tok.start, tok.end);
      if (errCount < 256) { errNodes[errCount] = errNode; errCount += 1; }
      consecErrs += 1;
      tokIdx += 1;
      needLoopReset = true;
      if (savedHead != 0 && consecErrs <= 2) {
        activeHead = savedHead;
      } else if (savedHead != 0) {
        if (glrRecoverUnwind(tblPtr, arenaPtr, savedHead, lex, tokIdx, termMapPtr, termMapCount, rec)) {
          activeHead = rec.nextHead;
          tokIdx = rec.nextTokIdx;
          continue;
        }
        activeHead = savedHead;
      } else {
        let fallback = newStack(64);
        pushFrame(fallback, 0, -1);
        activeHead = fallback;
      }
      continue;
    }

    consecErrs = 0;
    prevTokIdx = tokIdx;
    if ((nextHead as GlrStack).next == 0) {
      if (nextHead != singleStack) copyStackInto(nextHead, singleStack);
      let newSCap = (singleStack as GlrStack).cap;
      if (newSCap > uCur.cap) {
        growUndoBuf(uCur, newSCap);
        growUndoBuf(uPrev, newSCap);
      }
      activeHead = singleStack;
      let canReset = errCount == 0 && newSCap == markCap && uCur.cap == markCap && uPrev.cap == markCap;
      if (savedHead != 0 && (savedHead as GlrStack).next == 0) {
        if (prevBackup == 0) prevBackup = newStack((savedHead as GlrStack).cap);
        copyStackInto(savedHead, prevBackup);
        prevSavedHead = prevBackup;
        if (canReset) {
          scratchReset(loopScMark);
          curBackup = 0;
          prevBackup = 0;
          accOut = 0 as i32*;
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
    if (splitGtOffset > 0) {
      let curClamped = tokIdx if tokIdx < tokCount else tokCount - 1;
      let curOrig = (toksPtr + ((curClamped * sizeof(Token)) as usize)) as Token;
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
  } finally {
    scratchReset(scMark);
  }
}
