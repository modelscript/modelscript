// SPDX-License-Identifier: AGPL-3.0-or-later
// Symbolic Differentiation of DaeBuilder Expressions (for Pantelides index reduction & dummy derivatives).

import { stdAlloc } from "../alloc/arena";
import {
  DB_EXPR_BIN,
  DB_EXPR_DER,
  DB_EXPR_INT,
  DB_EXPR_NEG,
  DB_EXPR_REAL,
  DB_EXPR_VAR,
  DB_OP_ADD,
  DB_OP_DIV,
  DB_OP_MUL,
  DB_OP_POW,
  DB_OP_SUB,
  DaeBuilder,
  DaeExprRec,
  ExprId,
  VarId,
  dbExprBin,
  dbExprDer,
  dbExprNeg,
  dbExprPtr,
  dbExprReal,
  dbExprVar,
} from "./dae-builder";
import { dbFoldExpr } from "./simplify";

// Differentiates `exprId` symbolically with respect to `wrtVarId`, then simplifies constants.
export fn dbDiffExpr(bp: usize, exprId: i32, wrtVarId: i32): i32 {
  let ep: usize = dbExprPtr(bp, exprId);
  if (ep == 0) return dbExprReal(bp, 0.0);
  let e: DaeExprRec = changetype<DaeExprRec>(ep);

  if (e.kind == DB_EXPR_REAL || e.kind == DB_EXPR_INT) {
    return dbExprReal(bp, 0.0);
  }
  if (e.kind == DB_EXPR_VAR) {
    return dbExprReal(bp, e.data1 == wrtVarId ? 1.0 : 0.0);
  }
  if (e.kind == DB_EXPR_DER) {
    return dbExprReal(bp, 0.0);
  }
  if (e.kind == DB_EXPR_NEG) {
    return dbFoldExpr(bp, dbExprNeg(bp, dbDiffExpr(bp, e.left, wrtVarId)));
  }
  if (e.kind == DB_EXPR_BIN) {
    let u: i32 = e.left;
    let v: i32 = e.right;
    let du: i32 = dbDiffExpr(bp, u, wrtVarId);
    let dv: i32 = dbDiffExpr(bp, v, wrtVarId);
    if (e.op == DB_OP_ADD) return dbFoldExpr(bp, dbExprBin(bp, DB_OP_ADD, du, dv));
    if (e.op == DB_OP_SUB) return dbFoldExpr(bp, dbExprBin(bp, DB_OP_SUB, du, dv));
    if (e.op == DB_OP_MUL) {
      let term1: i32 = dbExprBin(bp, DB_OP_MUL, du, v);
      let term2: i32 = dbExprBin(bp, DB_OP_MUL, u, dv);
      return dbFoldExpr(bp, dbExprBin(bp, DB_OP_ADD, term1, term2));
    }
    if (e.op == DB_OP_DIV) {
      let num: i32 = dbExprBin(
        bp,
        DB_OP_SUB,
        dbExprBin(bp, DB_OP_MUL, du, v),
        dbExprBin(bp, DB_OP_MUL, u, dv)
      );
      let den: i32 = dbExprBin(bp, DB_OP_MUL, v, v);
      return dbFoldExpr(bp, dbExprBin(bp, DB_OP_DIV, num, den));
    }
    if (e.op == DB_OP_POW) {
      let ve: DaeExprRec = changetype<DaeExprRec>(dbExprPtr(bp, v));
      if (ve.kind == DB_EXPR_REAL || ve.kind == DB_EXPR_INT) {
        let nVal: f64 = ve.realVal;
        let coeff: i32 = dbExprReal(bp, nVal);
        let expMinus1: i32 = dbExprReal(bp, nVal - 1.0);
        let powTerm: i32 = dbExprBin(bp, DB_OP_POW, u, expMinus1);
        return dbFoldExpr(bp, dbExprBin(bp, DB_OP_MUL, dbExprBin(bp, DB_OP_MUL, coeff, powTerm), du));
      }
    }
  }
  return dbExprReal(bp, 0.0);
}

// Total time derivative d/dt(exprId) for Pantelides equation differentiation.
export fn dbDiffTime(bp: usize, exprId: i32): i32 {
  let ep: usize = dbExprPtr(bp, exprId);
  if (ep == 0) return dbExprReal(bp, 0.0);
  let e: DaeExprRec = changetype<DaeExprRec>(ep);

  if (e.kind == DB_EXPR_REAL || e.kind == DB_EXPR_INT) {
    return dbExprReal(bp, 0.0);
  }
  if (e.kind == DB_EXPR_VAR) {
    return dbExprDer(bp, dbExprVar(bp, e.data1));
  }
  if (e.kind == DB_EXPR_DER) {
    return dbExprDer(bp, exprId);
  }
  if (e.kind == DB_EXPR_NEG) {
    return dbFoldExpr(bp, dbExprNeg(bp, dbDiffTime(bp, e.left)));
  }
  if (e.kind == DB_EXPR_BIN) {
    let u: i32 = e.left;
    let v: i32 = e.right;
    let du: i32 = dbDiffTime(bp, u);
    let dv: i32 = dbDiffTime(bp, v);
    if (e.op == DB_OP_ADD) return dbFoldExpr(bp, dbExprBin(bp, DB_OP_ADD, du, dv));
    if (e.op == DB_OP_SUB) return dbFoldExpr(bp, dbExprBin(bp, DB_OP_SUB, du, dv));
    if (e.op == DB_OP_MUL) {
      return dbFoldExpr(
        bp,
        dbExprBin(bp, DB_OP_ADD, dbExprBin(bp, DB_OP_MUL, du, v), dbExprBin(bp, DB_OP_MUL, u, dv))
      );
    }
    if (e.op == DB_OP_DIV) {
      let num: i32 = dbExprBin(
        bp,
        DB_OP_SUB,
        dbExprBin(bp, DB_OP_MUL, du, v),
        dbExprBin(bp, DB_OP_MUL, u, dv)
      );
      return dbFoldExpr(bp, dbExprBin(bp, DB_OP_DIV, num, dbExprBin(bp, DB_OP_MUL, v, v)));
    }
  }
  return dbExprReal(bp, 0.0);
}

export enum DiffMode {
  PartialVar = 0,
  TotalTime = 1,
}

export struct SymbolicDiff {
  daePtr: usize;
  mode: i32;
  diffCount: i32;

  fn create(daePtr: usize): ptr<SymbolicDiff> {
    let p: usize = stdAlloc(sizeof(SymbolicDiff));
    let d: ptr<SymbolicDiff> = p as ptr<SymbolicDiff>;
    d.daePtr = daePtr;
    d.mode = DiffMode.PartialVar as i32;
    d.diffCount = 0;
    return d;
  }

  fn fromBuilder(b: ptr<DaeBuilder>): ptr<SymbolicDiff> {
    return SymbolicDiff.create(b as usize);
  }

  fn setMode(self: ptr<SymbolicDiff>, mode: DiffMode): void {
    if ((self as usize) == 0) return;
    self.mode = mode as i32;
  }

  fn diffWrt(self: ptr<SymbolicDiff>, exprId: ExprId, wrtVarId: VarId): ExprId {
    if ((self as usize) == 0) return (-1) as ExprId;
    self.diffCount += 1;
    return dbDiffExpr(self.daePtr, exprId as i32, wrtVarId as i32) as ExprId;
  }

  fn diffTime(self: ptr<SymbolicDiff>, exprId: ExprId): ExprId {
    if ((self as usize) == 0) return (-1) as ExprId;
    self.diffCount += 1;
    return dbDiffTime(self.daePtr, exprId as i32) as ExprId;
  }

  fn differentiate(self: ptr<SymbolicDiff>, exprId: ExprId, wrtVarId: VarId): ExprId {
    if ((self as usize) == 0) return (-1) as ExprId;
    if (self.mode == (DiffMode.TotalTime as i32)) {
      return self.diffTime(exprId);
    }
    return self.diffWrt(exprId, wrtVarId);
  }

  fn totalDiffs(self: ptr<SymbolicDiff>): i32 {
    if ((self as usize) == 0) return 0;
    return self.diffCount;
  }
}
