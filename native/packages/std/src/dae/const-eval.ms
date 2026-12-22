// SPDX-License-Identifier: AGPL-3.0-or-later
// Constant expression evaluation and parameter propagation for SoA DaeModel.
import { abs, cos, exp, log, max, min, pow, sin, sqrt, tan, tanh } from "../core/math";
import {
  DAE_EX_BIN,
  DAE_EX_BOOL,
  DAE_EX_CALL,
  DAE_EX_IF,
  DAE_EX_INT,
  DAE_EX_NEG,
  DAE_EX_REAL,
  DAE_EX_VAR,
  DAE_FN_ABS,
  DAE_FN_COS,
  DAE_FN_EXP,
  DAE_FN_LOG,
  DAE_FN_MAX,
  DAE_FN_MIN,
  DAE_FN_SIN,
  DAE_FN_SQRT,
  DAE_FN_TAN,
  DAE_FN_TANH,
  DAE_OP_ADD,
  DAE_OP_AND,
  DAE_OP_DIV,
  DAE_OP_EQ,
  DAE_OP_GE,
  DAE_OP_GT,
  DAE_OP_LE,
  DAE_OP_LT,
  DAE_OP_MUL,
  DAE_OP_NE,
  DAE_OP_OR,
  DAE_OP_POW,
  DAE_OP_SUB,
  DAE_VAR_CONST,
  DAE_VAR_PARAM,
  DaeModel,
} from "./dae-model";
import { daeExprReal } from "./dae-builder";

export function daeIsConstExpr(m: DaeModel, exprId: i32, includeParams: bool): bool {
  if (exprId < 0 || exprId >= m.exCount) return false;
  let kind: i32 = 0;
  let d1: i32 = 0;
  let left: i32 = -1;
  let right: i32 = -1;
  let extra: i32 = -1;
  unsafe {
    kind = m.exKind[exprId];
    d1 = m.exData1[exprId];
    left = m.exLeft[exprId];
    right = m.exRight[exprId];
    extra = m.exExtra[exprId];
  }
  if (kind == DAE_EX_INT || kind == DAE_EX_REAL || kind == DAE_EX_BOOL) return true;
  if (kind == DAE_EX_VAR) {
    if (d1 < 0 || d1 >= m.varCount) return false;
    let vb: i32 = 0;
    unsafe { vb = m.varVariability[d1]; }
    if (vb == DAE_VAR_CONST) return true;
    if (includeParams && vb == DAE_VAR_PARAM) return true;
    return false;
  }
  if (kind == DAE_EX_NEG) return daeIsConstExpr(m, left, includeParams);
  if (kind == DAE_EX_BIN) {
    return daeIsConstExpr(m, left, includeParams) && daeIsConstExpr(m, right, includeParams);
  }
  if (kind == DAE_EX_IF) {
    return daeIsConstExpr(m, left, includeParams)
      && daeIsConstExpr(m, right, includeParams)
      && daeIsConstExpr(m, extra, includeParams);
  }
  if (kind == DAE_EX_CALL) {
    if (!daeIsConstExpr(m, left, includeParams)) return false;
    if (right >= 0 && !daeIsConstExpr(m, right, includeParams)) return false;
    return true;
  }
  return false;
}

export function daeEvalConstExpr(m: DaeModel, exprId: i32): f64 {
  if (exprId < 0 || exprId >= m.exCount) return 0.0;
  let kind: i32 = 0;
  let op: i32 = 0;
  let d1: i32 = 0;
  let left: i32 = -1;
  let right: i32 = -1;
  let extra: i32 = -1;
  let rval: f64 = 0.0;
  unsafe {
    kind = m.exKind[exprId];
    op = m.exOp[exprId];
    d1 = m.exData1[exprId];
    left = m.exLeft[exprId];
    right = m.exRight[exprId];
    extra = m.exExtra[exprId];
    rval = m.exReal[exprId];
  }
  if (kind == DAE_EX_INT) return d1 as f64;
  if (kind == DAE_EX_REAL) return rval;
  if (kind == DAE_EX_BOOL) return 1.0 if d1 != 0 else 0.0;
  if (kind == DAE_EX_VAR) {
    if (d1 < 0 || d1 >= m.varCount) return 0.0;
    let bind: i32 = -1;
    let sv: f64 = 0.0;
    unsafe {
      bind = m.varBinding[d1];
      sv = m.varStart[d1];
    }
    if (bind >= 0 && daeIsConstExpr(m, bind, true)) {
      return daeEvalConstExpr(m, bind);
    }
    return sv;
  }
  if (kind == DAE_EX_NEG) return -daeEvalConstExpr(m, left);
  if (kind == DAE_EX_IF) {
    if (daeEvalConstExpr(m, left) != 0.0) return daeEvalConstExpr(m, right);
    return daeEvalConstExpr(m, extra);
  }
  if (kind == DAE_EX_BIN) {
    let a: f64 = daeEvalConstExpr(m, left);
    let b: f64 = daeEvalConstExpr(m, right);
    if (op == DAE_OP_ADD) return a + b;
    if (op == DAE_OP_SUB) return a - b;
    if (op == DAE_OP_MUL) return a * b;
    if (op == DAE_OP_DIV) return a / b;
    if (op == DAE_OP_POW) return pow(a, b);
    if (op == DAE_OP_LT) return 1.0 if a < b else 0.0;
    if (op == DAE_OP_LE) return 1.0 if a <= b else 0.0;
    if (op == DAE_OP_GT) return 1.0 if a > b else 0.0;
    if (op == DAE_OP_GE) return 1.0 if a >= b else 0.0;
    if (op == DAE_OP_EQ) return 1.0 if a == b else 0.0;
    if (op == DAE_OP_NE) return 1.0 if a != b else 0.0;
    if (op == DAE_OP_AND) return 1.0 if (a != 0.0 && b != 0.0) else 0.0;
    if (op == DAE_OP_OR) return 1.0 if (a != 0.0 || b != 0.0) else 0.0;
  }
  if (kind == DAE_EX_CALL) {
    let a: f64 = daeEvalConstExpr(m, left);
    if (d1 == DAE_FN_SIN) return sin(a);
    if (d1 == DAE_FN_COS) return cos(a);
    if (d1 == DAE_FN_TAN) return tan(a);
    if (d1 == DAE_FN_EXP) return exp(a);
    if (d1 == DAE_FN_LOG) return log(a);
    if (d1 == DAE_FN_SQRT) return sqrt(a);
    if (d1 == DAE_FN_ABS) return abs(a);
    if (d1 == DAE_FN_TANH) return tanh(a);
    let b: f64 = daeEvalConstExpr(m, right);
    if (d1 == DAE_FN_MIN) return min(a, b);
    if (d1 == DAE_FN_MAX) return max(a, b);
  }
  return 0.0;
}

// Evaluates constant/parameter bindings and updates their `varStart` values.
export function daePropagateParams(m: DaeModel): i32 {
  let updated: i32 = 0;
  for (let i: i32 = 0; i < m.varCount; i += 1) {
    let vb: i32 = 0;
    let bind: i32 = -1;
    unsafe {
      vb = m.varVariability[i];
      bind = m.varBinding[i];
    }
    if ((vb == DAE_VAR_PARAM || vb == DAE_VAR_CONST) && bind >= 0 && daeIsConstExpr(m, bind, true)) {
      let val: f64 = daeEvalConstExpr(m, bind);
      unsafe {
        m.varStart[i] = val;
        m.varBinding[i] = daeExprReal(m, val);
      }
      updated += 1;
    }
  }
  return updated;
}
