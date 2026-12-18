// SPDX-License-Identifier: AGPL-3.0-or-later
// Compile-time / Flatten-time Constant & Parameter Expression Evaluator and Substitution for DaeBuilder.

import { stdAlloc } from "../alloc/arena";
import {
  acosF64,
  asinF64,
  atan2F64,
  atanF64,
  ceilF64,
  cosF64,
  coshF64,
  expF64,
  fabs,
  fmax,
  fmin,
  logF64,
  powF64,
  sinF64,
  sinhF64,
  sqrtF64,
  tanF64,
  tanhF64,
  truncF64,
} from "../math/elementary";
import { DAE_VFLAG_EVALUATE, DAE_VAR_CONST, DAE_VAR_PARAM } from "./dae-model";
import {
  DB_EQ_REMOVED,
  DB_EXPR_BIN,
  DB_EXPR_BOOL,
  DB_EXPR_CALL,
  DB_EXPR_IF,
  DB_EXPR_INT,
  DB_EXPR_NEG,
  DB_EXPR_REAL,
  DB_EXPR_VAR,
  DB_FN_ABS,
  DB_FN_ACOS,
  DB_FN_ASIN,
  DB_FN_ATAN,
  DB_FN_ATAN2,
  DB_FN_CEIL,
  DB_FN_COS,
  DB_FN_COSH,
  DB_FN_EXP,
  DB_FN_FLOOR,
  DB_FN_LOG,
  DB_FN_MAX,
  DB_FN_MIN,
  DB_FN_MOD,
  DB_FN_REM,
  DB_FN_SIGN,
  DB_FN_SIN,
  DB_FN_SINH,
  DB_FN_SQRT,
  DB_FN_TAN,
  DB_FN_TANH,
  DB_OP_ADD,
  DB_OP_DIV,
  DB_OP_EQ,
  DB_OP_GE,
  DB_OP_GT,
  DB_OP_LE,
  DB_OP_LT,
  DB_OP_MUL,
  DB_OP_NE,
  DB_OP_POW,
  DB_OP_SUB,
  dbEqPtr,
  dbExprPtr,
  dbExprReal,
  dbVarPtr,
  DaeBuilder,
  DaeEqRec,
  DaeExprRec,
  DaeVarRec,
  ExprId,
  VarId,
} from "./dae-builder";

function dbEvalExprDepth(bp: usize, exprId: i32, okOut: ptr<i32>, depth: i32): f64 {
  if (okOut != (0 as ptr<i32>)) okOut[0] = 0;
  if (depth > 64) return 0.0;
  let ep: usize = dbExprPtr(bp, exprId);
  if (ep == 0) return 0.0;
  let e: DaeExprRec = ep as DaeExprRec;

  if (e.kind == DB_EXPR_REAL || e.kind == DB_EXPR_INT || e.kind == DB_EXPR_BOOL) {
    if (okOut != (0 as ptr<i32>)) okOut[0] = 1;
    return (e.data1 as f64) if e.kind == DB_EXPR_INT else e.realVal;
  }

  if (e.kind == DB_EXPR_VAR) {
    let vp: usize = dbVarPtr(bp, e.data1);
    if (vp == 0) return 0.0;
    let v: DaeVarRec = vp as DaeVarRec;
    if (v.variability != DAE_VAR_CONST && v.variability != DAE_VAR_PARAM) return 0.0;
    if (v.bindExpr >= 0) {
      return dbEvalExprDepth(bp, v.bindExpr, okOut, depth + 1);
    }
    if (v.hasStart != 0) {
      if (okOut != (0 as ptr<i32>)) okOut[0] = 1;
      return v.startVal;
    }
    return 0.0;
  }

  if (e.kind == DB_EXPR_NEG) {
    let val: f64 = dbEvalExprDepth(bp, e.left, okOut, depth + 1);
    return -val;
  }

  if (e.kind == DB_EXPR_IF) {
    let cond: f64 = dbEvalExprDepth(bp, e.data1, okOut, depth + 1);
    if (okOut != (0 as ptr<i32>) && okOut[0] == 0) return 0.0;
    return dbEvalExprDepth(bp, e.left, okOut, depth + 1) if cond != 0.0 else dbEvalExprDepth(bp, e.right, okOut, depth + 1);
  }

  if (e.kind == DB_EXPR_BIN) {
    let lv: f64 = dbEvalExprDepth(bp, e.left, okOut, depth + 1);
    if (okOut != (0 as ptr<i32>) && okOut[0] == 0) return 0.0;
    let rv: f64 = dbEvalExprDepth(bp, e.right, okOut, depth + 1);
    if (okOut != (0 as ptr<i32>) && okOut[0] == 0) return 0.0;
    if (e.op == DB_OP_ADD) return lv + rv;
    if (e.op == DB_OP_SUB) return lv - rv;
    if (e.op == DB_OP_MUL) return lv * rv;
    if (e.op == DB_OP_DIV) {
      if (rv == 0.0) {
        if (okOut != (0 as ptr<i32>)) okOut[0] = 0;
        return 0.0;
      }
      return lv / rv;
    }
    if (e.op == DB_OP_POW) return powF64(lv, rv);
    if (e.op == DB_OP_EQ) return 1.0 if lv == rv else 0.0;
    if (e.op == DB_OP_NE) return 1.0 if lv != rv else 0.0;
    if (e.op == DB_OP_LT) return 1.0 if lv < rv else 0.0;
    if (e.op == DB_OP_LE) return 1.0 if lv <= rv else 0.0;
    if (e.op == DB_OP_GT) return 1.0 if lv > rv else 0.0;
    if (e.op == DB_OP_GE) return 1.0 if lv >= rv else 0.0;
  }

  if (e.kind == DB_EXPR_CALL) {
    let fnId: i32 = e.data1;
    if (e.left < 0) return 0.0;
    let av: f64 = dbEvalExprDepth(bp, e.left, okOut, depth + 1);
    if (okOut != (0 as ptr<i32>) && okOut[0] == 0) return 0.0;
    if (fnId == DB_FN_SIN) return sinF64(av);
    if (fnId == DB_FN_COS) return cosF64(av);
    if (fnId == DB_FN_TAN) return tanF64(av);
    if (fnId == DB_FN_ASIN) return asinF64(av);
    if (fnId == DB_FN_ACOS) return acosF64(av);
    if (fnId == DB_FN_ATAN) return atanF64(av);
    if (fnId == DB_FN_SINH) return sinhF64(av);
    if (fnId == DB_FN_COSH) return coshF64(av);
    if (fnId == DB_FN_TANH) return tanhF64(av);
    if (fnId == DB_FN_EXP) return expF64(av);
    if (fnId == DB_FN_LOG) return logF64(av) if av > 0.0 else 0.0;
    if (fnId == DB_FN_SQRT) return sqrtF64(av) if av >= 0.0 else 0.0;
    if (fnId == DB_FN_ABS) return fabs(av);
    if (fnId == DB_FN_FLOOR) return -ceilF64(-av);
    if (fnId == DB_FN_CEIL) return ceilF64(av);
    if (fnId == DB_FN_SIGN) return 1.0 if av > 0.0 else (-1.0 if av < 0.0 else 0.0);
    if (e.right >= 0) {
      let bv: f64 = dbEvalExprDepth(bp, e.right, okOut, depth + 1);
      if (okOut != (0 as ptr<i32>) && okOut[0] == 0) return 0.0;
      if (fnId == DB_FN_MIN) return fmin(av, bv);
      if (fnId == DB_FN_MAX) return fmax(av, bv);
      if (fnId == DB_FN_ATAN2) return atan2F64(av, bv);
      if (fnId == DB_FN_MOD && bv != 0.0) {
        let fl: f64 = -ceilF64(-(av / bv));
        return av - fl * bv;
      }
      if (fnId == DB_FN_REM && bv != 0.0) {
        return av - truncF64(av / bv) * bv;
      }
    }
    if (okOut != (0 as ptr<i32>)) okOut[0] = 0;
    return 0.0;
  }

  if (okOut != (0 as ptr<i32>)) okOut[0] = 0;
  return 0.0;
}

export function dbEvalExpr(bp: usize, exprId: i32, okOut: ptr<i32>): f64 {
  return dbEvalExprDepth(bp, exprId, okOut, 0);
}

function dbSubstituteVarDepth(bp: usize, exprId: i32, targetVarId: i32, replExprId: i32, depth: i32): i32 {
  if (depth > 64) return exprId;
  let ep: usize = dbExprPtr(bp, exprId);
  if (ep == 0) return exprId;
  let e: DaeExprRec = ep as DaeExprRec;
  if (e.kind == DB_EXPR_VAR && e.data1 == targetVarId) {
    return replExprId;
  }
  if (e.kind == DB_EXPR_NEG || e.kind == DB_EXPR_DER) {
    e.left = dbSubstituteVarDepth(bp, e.left, targetVarId, replExprId, depth + 1);
  } else if (e.kind == DB_EXPR_BIN || e.kind == DB_EXPR_CALL) {
    if (e.left >= 0) e.left = dbSubstituteVarDepth(bp, e.left, targetVarId, replExprId, depth + 1);
    if (e.right >= 0) e.right = dbSubstituteVarDepth(bp, e.right, targetVarId, replExprId, depth + 1);
  } else if (e.kind == DB_EXPR_IF) {
    e.data1 = dbSubstituteVarDepth(bp, e.data1, targetVarId, replExprId, depth + 1);
    e.left = dbSubstituteVarDepth(bp, e.left, targetVarId, replExprId, depth + 1);
    e.right = dbSubstituteVarDepth(bp, e.right, targetVarId, replExprId, depth + 1);
  }
  return exprId;
}

export function dbSubstituteVar(bp: usize, exprId: i32, targetVarId: i32, replExprId: i32): i32 {
  return dbSubstituteVarDepth(bp, exprId, targetVarId, replExprId, 0);
}

// Evaluates constant/evaluate=true parameter bindings and propagates them into equations.
export function dbEvalAndPropagateParams(bp: usize): i32 {
  let b: DaeBuilder = bp as DaeBuilder;
  let okBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let propagated: i32 = 0;
  for (let i: i32 = 0; i < b.varCount; i += 1) {
    let v: DaeVarRec = dbVarPtr(bp, i) as DaeVarRec;
    if (v.removed != 0) continue;
    if (v.variability == DAE_VAR_CONST || ((v.flags & DAE_VFLAG_EVALUATE) != 0 && v.variability == DAE_VAR_PARAM)) {
      let val: f64 = 0.0;
      okBox[0] = 0;
      if (v.bindExpr >= 0) {
        val = dbEvalExpr(bp, v.bindExpr, okBox);
      } else if (v.hasStart != 0) {
        val = v.startVal;
        okBox[0] = 1;
      }
      if (okBox[0] != 0) {
        v.startVal = val;
        v.hasStart = 1;
        let litId: i32 = dbExprReal(bp, val);
        for (let eqi: i32 = 0; eqi < b.eqCount; eqi += 1) {
          let eq: DaeEqRec = dbEqPtr(bp, eqi) as DaeEqRec;
          if (eq.kind == DB_EQ_REMOVED) continue;
          eq.lhs = dbSubstituteVar(bp, eq.lhs, i, litId);
          eq.rhs = dbSubstituteVar(bp, eq.rhs, i, litId);
        }
        propagated += 1;
      }
    }
  }
  return propagated;
}

export enum ConstEvalStatus {
  Ok = 0,
  NonConstant = 1,
  InvalidExpr = 2,
}

export struct ConstEvaluator {
  daePtr: usize;
  lastStatus: i32;
  lastValue: f64;
  lastPropagated: i32;

  create(daePtr: usize): ptr<ConstEvaluator> {
    let p: usize = stdAlloc(sizeof(ConstEvaluator));
    let ce: ptr<ConstEvaluator> = p as ptr<ConstEvaluator>;
    ce.daePtr = daePtr;
    ce.lastStatus = ConstEvalStatus.NonConstant as i32;
    ce.lastValue = 0.0;
    ce.lastPropagated = 0;
    return ce;
  }

  fromBuilder(b: ptr<DaeBuilder>): ptr<ConstEvaluator> {
    return ConstEvaluator.create(b as usize);
  }

  evalExpr(exprId: ExprId): f64 {
    if ((this as usize) == 0) return 0.0;
    let okBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
    okBox[0] = 0;
    let val: f64 = dbEvalExpr(this.daePtr, exprId as i32, okBox);
    this.lastValue = val;
    if (okBox[0] != 0) {
      this.lastStatus = ConstEvalStatus.Ok as i32;
    } else if (dbExprPtr(this.daePtr, exprId as i32) == 0) {
      this.lastStatus = ConstEvalStatus.InvalidExpr as i32;
    } else {
      this.lastStatus = ConstEvalStatus.NonConstant as i32;
    }
    return val;
  }

  tryEval(exprId: ExprId, outVal: ptr<f64>): ConstEvalStatus {
    let v: f64 = this.evalExpr(exprId);
    if (outVal != (0 as ptr<f64>)) outVal[0] = v;
    return this.status();
  }

  status(): ConstEvalStatus {
    if ((this as usize) == 0) return ConstEvalStatus.InvalidExpr;
    if (this.lastStatus == (ConstEvalStatus.Ok as i32)) return ConstEvalStatus.Ok;
    if (this.lastStatus == (ConstEvalStatus.InvalidExpr as i32)) return ConstEvalStatus.InvalidExpr;
    return ConstEvalStatus.NonConstant;
  }

  substituteVar(exprId: ExprId, targetVar: VarId, replExpr: ExprId): ExprId {
    if ((this as usize) == 0) return exprId;
    return dbSubstituteVar(this.daePtr, exprId as i32, targetVar as i32, replExpr as i32) as ExprId;
  }

  propagateParams(): i32 {
    if ((this as usize) == 0) return 0;
    let n: i32 = dbEvalAndPropagateParams(this.daePtr);
    this.lastPropagated = n;
    return n;
  }

  propagatedCount(): i32 {
    if ((this as usize) == 0) return 0;
    return this.lastPropagated;
  }
}
