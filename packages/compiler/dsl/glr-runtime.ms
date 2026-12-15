// SPDX-License-Identifier: AGPL-3.0-or-later
// Table-Driven GLR Parser Runtime with Stack Splitting & Cost-Ranked Recovery in ModelScript
import { scratchAlloc, scratchMark, scratchReset } from "../stage0/arena";
import { DslLexer, dslTokAt, DslTok, LEX_EOF, LEX_IDENT } from "./automata";
import { cstAddChild, cstNewNode, CST_ERROR } from "./linear-cst";
import {
  cloneStackList,
  glrCompleteAtEof,
  glrRecoverLocal,
  GlrRecoveryResult,
  glrRecoverUnwind,
  GlrStack,
  glrStepToken,
  mapTokToTerm,
  newStack,
  pushFrame,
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

@unsafe
export function glrParse(
  tblPtr: usize,
  lexPtr: usize,
  arenaPtr: usize,
  termMapPtr: usize,
  termMapCount: i32
): i32 {
  let scMark: usize = scratchMark();
  let activeHead: usize = newStack(64);
  pushFrame(activeHead, 0, -1);

  let errNodes: ptr<i32> = scratchAlloc(256 * 4) as ptr<i32>;
  let errCount: i32 = 0;
  let consecErrs: i32 = 0;
  let accOut: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  let recPtr: usize = scratchAlloc(sizeof(GlrRecoveryResult));
  let rec: GlrRecoveryResult = changetype<GlrRecoveryResult>(recPtr);

  let tokCount: i32 = lexPtr != 0 ? changetype<DslLexer>(lexPtr).tokCount : 0;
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
  while (steps < maxSteps) {
    steps += 1;
    let tok: DslTok = changetype<DslTok>(dslTokAt(lexPtr, tokIdx));
    let termIdx: i32 = mapTokToTerm(tok.kind, termMapPtr, termMapCount);

    let savedHead: usize = cloneStackList(activeHead, 4);
    let nextHead: usize = glrStepToken(tblPtr, arenaPtr, activeHead, termIdx, tok, accOut);
    let acceptedNode: i32 = accOut[0];

    if (acceptedNode >= 0) {
      for (let ei: i32 = 0; ei < errCount; ei++) cstAddChild(arenaPtr, acceptedNode, errNodes[ei]);
      scratchReset(scMark);
      return acceptedNode;
    }

    if (nextHead == 0) {
      if (tok.kind == LEX_EOF) {
        if (savedHead != 0) {
          let completedRoot: i32 = glrCompleteAtEof(tblPtr, arenaPtr, savedHead, termMapPtr, termMapCount, tok);
          if (completedRoot >= 0) {
            let eSpanStart: i32 = tok.start;
            let eSpanEnd: i32 = tok.end;
            if (tokIdx > 0) {
              let prevTok: DslTok = changetype<DslTok>(dslTokAt(lexPtr, tokIdx - 1));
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
          let eRoot: i32 = cstNewNode(arenaPtr, CST_ERROR, 0, 0);
          if (savedHead != 0) {
            let st: GlrStack = changetype<GlrStack>(savedHead);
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
        let pTok: DslTok = changetype<DslTok>(dslTokAt(lexPtr, prevTokIdx));
        if (pTok.kind == LEX_IDENT) {
          glrRecoverLocal(tblPtr, arenaPtr, prevSavedHead, lexPtr, prevTokIdx, termMapPtr, termMapCount, recPtr);
          if (rec.nextHead != 0 && rec.kind == 3 && rec.cost <= 80) {
            let errNodeP: i32 = cstNewNode(arenaPtr, CST_ERROR, rec.errStart, rec.errEnd);
            if (errCount < 256) { errNodes[errCount] = errNodeP; errCount += 1; }
            consecErrs = 1;
            activeHead = rec.nextHead;
            tokIdx = rec.nextTokIdx;
            prevSavedHead = 0;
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
          continue;
        }
      }

      let errNode: i32 = cstNewNode(arenaPtr, CST_ERROR, tok.start, tok.end);
      if (errCount < 256) { errNodes[errCount] = errNode; errCount += 1; }
      consecErrs += 1;
      tokIdx += 1;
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
    prevSavedHead = savedHead;
    prevTokIdx = tokIdx;
    activeHead = nextHead;
    if (tok.kind != LEX_EOF) tokIdx += 1;
  }
  scratchReset(scMark);
  return -1;
}
