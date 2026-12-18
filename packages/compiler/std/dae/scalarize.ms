// SPDX-License-Identifier: AGPL-3.0-or-later
// Array Variable & for-Equation Scalarization Helpers for DaeBuilder.

import { stdAlloc } from "../alloc/arena";
import { StdBuf, stdBufByte, stdBufDataPtr, stdBufI32, stdBufLen, stdBufNew, stdBufSlice, stdBufStr } from "../text/buf";
import {
  DB_EQ_SIMPLE,
  DB_EXPR_BIN,
  DB_EXPR_DER,
  DB_EXPR_NEG,
  DB_EXPR_VAR,
  dbAddEq,
  dbAddVar,
  dbExprBin,
  dbExprDer,
  dbExprInt,
  dbExprNeg,
  dbExprPtr,
  DaeBuilder,
  DaeCausality,
  DaeExprRec,
  ExprId,
  VarId,
} from "./dae-builder";

// Creates `count` scalar variables named `<prefix>[1]` .. `<prefix>[count]` and returns base varId.
export function dbAddArrayVar(
  bp: usize,
  prefixPtr: usize,
  prefixLen: i32,
  count: i32,
  varType: i32,
  variability: i32,
  causality: i32,
  flags: i32,
  startVal: f64
): i32 {
  if (count <= 0) return -1;
  let buf: StdBuf = stdBufNew(prefixLen + 16);
  let firstId: i32 = -1;
  for (let i: i32 = 1; i <= count; i += 1) {
    // Reset buffer by reusing a fresh slice each iteration
    let b: StdBuf = stdBufNew(prefixLen + 16);
    stdBufSlice(b, prefixPtr, prefixLen);
    stdBufByte(b, 91); // '['
    stdBufI32(b, i);
    stdBufByte(b, 93); // ']'
    let vid: i32 = dbAddVar(bp, stdBufDataPtr(b), stdBufLen(b), varType, variability, causality, flags, startVal);
    if (i == 1) firstId = vid;
  }
  return firstId;
}

function cloneExprSubstLoopVar(bp: usize, exprId: i32, loopVarId: i32, iterVal: i32): i32 {
  let ep: usize = dbExprPtr(bp, exprId);
  if (ep == 0) return exprId;
  let e: DaeExprRec = ep as DaeExprRec;
  if (e.kind == DB_EXPR_VAR && e.data1 == loopVarId) {
    return dbExprInt(bp, iterVal);
  }
  if (e.kind == DB_EXPR_NEG) {
    return dbExprNeg(bp, cloneExprSubstLoopVar(bp, e.left, loopVarId, iterVal));
  }
  if (e.kind == DB_EXPR_DER) {
    return dbExprDer(bp, cloneExprSubstLoopVar(bp, e.left, loopVarId, iterVal));
  }
  if (e.kind == DB_EXPR_BIN) {
    let nl: i32 = cloneExprSubstLoopVar(bp, e.left, loopVarId, iterVal);
    let nr: i32 = cloneExprSubstLoopVar(bp, e.right, loopVarId, iterVal);
    return dbExprBin(bp, e.op, nl, nr);
  }
  return exprId;
}

// Expands `for i in start:step:stop` equation template `lhs = rhs` into scalar equations.
export function dbExpandForEq(
  bp: usize,
  loopVarId: i32,
  start: i32,
  step: i32,
  stop: i32,
  lhsTemplate: i32,
  rhsTemplate: i32,
  isInitial: i32
): i32 {
  if (step == 0) return 0;
  let emitted: i32 = 0;
  let i: i32 = start;
  while ((step > 0 && i <= stop) || (step < 0 && i >= stop)) {
    let l: i32 = cloneExprSubstLoopVar(bp, lhsTemplate, loopVarId, i);
    let r: i32 = cloneExprSubstLoopVar(bp, rhsTemplate, loopVarId, i);
    dbAddEq(bp, DB_EQ_SIMPLE, l, r, isInitial);
    emitted += 1;
    i += step;
  }
  return emitted;
}

export enum ScalarizeIndexing {
  OneBased = 1,
  ZeroBased = 0,
}

export struct Scalarizer {
  daePtr: usize;
  indexing: i32;
  expandedVars: i32;
  expandedEqs: i32;

  create(daePtr: usize): ptr<Scalarizer> {
    let p: usize = stdAlloc(sizeof(Scalarizer));
    let s: ptr<Scalarizer> = p as ptr<Scalarizer>;
    s.daePtr = daePtr;
    s.indexing = ScalarizeIndexing.OneBased as i32;
    s.expandedVars = 0;
    s.expandedEqs = 0;
    return s;
  }

  fromBuilder(b: ptr<DaeBuilder>): ptr<Scalarizer> {
    return Scalarizer.create(b as usize);
  }

  setIndexing(indexing: ScalarizeIndexing): void {
    if ((this as usize) == 0) return;
    this.indexing = indexing as i32;
  }

  addArrayVar(
    prefixPtr: usize,
    prefixLen: i32,
    count: i32,
    varType: i32,
    variability: i32,
    causality: DaeCausality,
    flags: i32,
    startVal: f64
  ): VarId {
    if ((this as usize) == 0 || count <= 0) return (-1) as VarId;
    let firstId: i32 = dbAddArrayVar(
      this.daePtr,
      prefixPtr,
      prefixLen,
      count,
      varType,
      variability,
      causality as i32,
      flags,
      startVal
    );
    if (firstId >= 0) this.expandedVars += count;
    return firstId as VarId;
  }

  expandForEq(
    loopVar: VarId,
    start: i32,
    step: i32,
    stop: i32,
    lhsTemplate: ExprId,
    rhsTemplate: ExprId,
    isInitial: bool
  ): i32 {
    if ((this as usize) == 0) return 0;
    let n: i32 = dbExpandForEq(
      this.daePtr,
      loopVar as i32,
      start,
      step,
      stop,
      lhsTemplate as i32,
      rhsTemplate as i32,
      1 if isInitial else 0
    );
    this.expandedEqs += n;
    return n;
  }

  totalExpandedVars(): i32 {
    if ((this as usize) == 0) return 0;
    return this.expandedVars;
  }

  totalExpandedEqs(): i32 {
    if ((this as usize) == 0) return 0;
    return this.expandedEqs;
  }
}
