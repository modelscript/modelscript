// SPDX-License-Identifier: AGPL-3.0-or-later
// Builder helpers for populating a SoA DaeModel with variables, equations, and expressions.
import { String } from "../text/string";
import {
  DAE_CAUS_INPUT,
  DAE_CAUS_LOCAL,
  DAE_CAUS_OUTPUT,
  DAE_EFLAG_NONE,
  DAE_EQ_FOR,
  DAE_EQ_INITIAL,
  DAE_EQ_REMOVED,
  DAE_EQ_SIMPLE,
  DAE_EQ_WHEN,
  DAE_EX_BIN,
  DAE_EX_BOOL,
  DAE_EX_CALL,
  DAE_EX_DER,
  DAE_EX_IF,
  DAE_EX_INT,
  DAE_EX_NEG,
  DAE_EX_PRE,
  DAE_EX_REAL,
  DAE_EX_SUBSCRIPT,
  DAE_EX_TIME,
  DAE_EX_VAR,
  DAE_OP_ADD,
  DAE_OP_DIV,
  DAE_OP_MUL,
  DAE_OP_POW,
  DAE_OP_SUB,
  DAE_TYPE_REAL,
  DAE_VAR_CONST,
  DAE_VAR_CONTINUOUS,
  DAE_VAR_DISCRETE,
  DAE_VAR_PARAM,
  DAE_VFLAG_FLOW,
  DAE_VFLAG_NONE,
  DAE_VFLAG_REMOVED,
  DAE_VFLAG_STATE,
  DAE_VFLAG_STREAM,
  DaeModel,
  daeGrowEqs,
  daeGrowExprs,
  daeGrowVars,
  daeGrowZeroCrossings,
  daeInternStr,
  daeVarName,
} from "./dae-model";

// -----------------------------------------------------------------------------
// Variables
// -----------------------------------------------------------------------------

export function daeAddVar(
  m: DaeModel,
  name: String,
  varType: i32,
  variability: i32,
  causality: i32,
  flags: i32,
  startVal: f64
): i32 {
  daeGrowVars(m);
  let id: i32 = m.varCount;
  let off: i32 = daeInternStr(m, name);
  unsafe {
    m.varNameOff[id] = off;
    m.varNameLen[id] = name.len as i32;
    m.varType[id] = varType;
    m.varVariability[id] = variability;
    m.varCausality[id] = causality;
    m.varFlags[id] = flags;
    m.varStart[id] = startVal;
    m.varNominal[id] = 1.0;
    m.varMin[id] = -1.0e30;
    m.varMax[id] = 1.0e30;
    m.varShapeId[id] = 0;
    m.varBinding[id] = -1;
    m.varDerOf[id] = -1;
  }
  m.varCount = id + 1;
  return id;
}

export function daeAddRealVar(m: DaeModel, name: String, startVal: f64): i32 {
  return daeAddVar(m, name, DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DAE_CAUS_LOCAL, DAE_VFLAG_NONE, startVal);
}

export function daeAddStateVar(m: DaeModel, name: String, startVal: f64): i32 {
  return daeAddVar(m, name, DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DAE_CAUS_LOCAL, DAE_VFLAG_STATE, startVal);
}

export function daeAddParam(m: DaeModel, name: String, value: f64): i32 {
  return daeAddVar(m, name, DAE_TYPE_REAL, DAE_VAR_PARAM, DAE_CAUS_LOCAL, DAE_VFLAG_NONE, value);
}

export function daeAddConst(m: DaeModel, name: String, value: f64): i32 {
  return daeAddVar(m, name, DAE_TYPE_REAL, DAE_VAR_CONST, DAE_CAUS_LOCAL, DAE_VFLAG_NONE, value);
}

export function daeAddInput(m: DaeModel, name: String, startVal: f64): i32 {
  return daeAddVar(m, name, DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DAE_CAUS_INPUT, DAE_VFLAG_NONE, startVal);
}

export function daeAddOutput(m: DaeModel, name: String, startVal: f64): i32 {
  return daeAddVar(m, name, DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DAE_CAUS_OUTPUT, DAE_VFLAG_NONE, startVal);
}

export function daeAddFlowVar(m: DaeModel, name: String, startVal: f64): i32 {
  return daeAddVar(m, name, DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DAE_CAUS_LOCAL, DAE_VFLAG_FLOW, startVal);
}

export function daeAddStreamVar(m: DaeModel, name: String, startVal: f64): i32 {
  return daeAddVar(m, name, DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DAE_CAUS_LOCAL, DAE_VFLAG_STREAM, startVal);
}

export function daeAddDiscreteVar(m: DaeModel, name: String, varType: i32, startVal: f64): i32 {
  return daeAddVar(m, name, varType, DAE_VAR_DISCRETE, DAE_CAUS_LOCAL, DAE_VFLAG_NONE, startVal);
}

export function daeSetStart(m: DaeModel, varId: i32, val: f64): void {
  if (varId < 0 || varId >= m.varCount) return;
  unsafe { m.varStart[varId] = val; }
}

export function daeSetNominal(m: DaeModel, varId: i32, nominal: f64): void {
  if (varId < 0 || varId >= m.varCount) return;
  unsafe { m.varNominal[varId] = nominal; }
}

export function daeSetBounds(m: DaeModel, varId: i32, minVal: f64, maxVal: f64): void {
  if (varId < 0 || varId >= m.varCount) return;
  unsafe {
    m.varMin[varId] = minVal;
    m.varMax[varId] = maxVal;
  }
}

export function daeSetBinding(m: DaeModel, varId: i32, exprId: i32): void {
  if (varId < 0 || varId >= m.varCount) return;
  unsafe { m.varBinding[varId] = exprId; }
}

export function daeSetShape(m: DaeModel, varId: i32, shapeId: i32): void {
  if (varId < 0 || varId >= m.varCount) return;
  unsafe { m.varShapeId[varId] = shapeId; }
}

export function daeSetVarFlag(m: DaeModel, varId: i32, flag: i32): void {
  if (varId < 0 || varId >= m.varCount) return;
  unsafe { m.varFlags[varId] = m.varFlags[varId] | flag; }
}

export function daeRemoveVar(m: DaeModel, varId: i32): void {
  if (varId < 0 || varId >= m.varCount) return;
  unsafe { m.varFlags[varId] = m.varFlags[varId] | DAE_VFLAG_REMOVED; }
}

export function daeFindVar(m: DaeModel, name: String): i32 {
  for (let i: i32 = 0; i < m.varCount; i += 1) {
    unsafe {
      if ((m.varFlags[i] & DAE_VFLAG_REMOVED) != 0) continue;
    }
    if (daeVarName(m, i).equals(name)) return i;
  }
  return -1;
}

// -----------------------------------------------------------------------------
// Expression DAG nodes
// -----------------------------------------------------------------------------

function dbNewExpr(
  m: DaeModel,
  kind: i32,
  op: i32,
  data1: i32,
  left: i32,
  right: i32,
  extra: i32,
  realVal: f64
): i32 {
  daeGrowExprs(m);
  let id: i32 = m.exCount;
  unsafe {
    m.exKind[id] = kind;
    m.exOp[id] = op;
    m.exData1[id] = data1;
    m.exLeft[id] = left;
    m.exRight[id] = right;
    m.exExtra[id] = extra;
    m.exReal[id] = realVal;
  }
  m.exCount = id + 1;
  return id;
}

export function daeExprInt(m: DaeModel, val: i32): i32 {
  return dbNewExpr(m, DAE_EX_INT, 0, val, -1, -1, -1, val as f64);
}

export function daeExprReal(m: DaeModel, val: f64): i32 {
  return dbNewExpr(m, DAE_EX_REAL, 0, 0, -1, -1, -1, val);
}

export function daeExprBool(m: DaeModel, val: bool): i32 {
  return dbNewExpr(m, DAE_EX_BOOL, 0, 1 if val else 0, -1, -1, -1, 1.0 if val else 0.0);
}

export function daeExprTime(m: DaeModel): i32 {
  return dbNewExpr(m, DAE_EX_TIME, 0, 0, -1, -1, -1, 0.0);
}

export function daeExprVar(m: DaeModel, varId: i32): i32 {
  return dbNewExpr(m, DAE_EX_VAR, 0, varId, -1, -1, -1, 0.0);
}

export function daeExprPre(m: DaeModel, varId: i32): i32 {
  return dbNewExpr(m, DAE_EX_PRE, 0, varId, -1, -1, -1, 0.0);
}

export function daeExprDer(m: DaeModel, innerExprId: i32): i32 {
  return dbNewExpr(m, DAE_EX_DER, 0, 0, innerExprId, -1, -1, 0.0);
}

export function daeExprDerVar(m: DaeModel, varId: i32): i32 {
  return daeExprDer(m, daeExprVar(m, varId));
}

export function daeExprNeg(m: DaeModel, innerExprId: i32): i32 {
  return dbNewExpr(m, DAE_EX_NEG, 0, 0, innerExprId, -1, -1, 0.0);
}

export function daeExprBin(m: DaeModel, op: i32, left: i32, right: i32): i32 {
  return dbNewExpr(m, DAE_EX_BIN, op, 0, left, right, -1, 0.0);
}

export function daeExprIf(m: DaeModel, cond: i32, thenExpr: i32, elseExpr: i32): i32 {
  return dbNewExpr(m, DAE_EX_IF, 0, 0, cond, thenExpr, elseExpr, 0.0);
}

export function daeExprCall1(m: DaeModel, fnId: i32, arg0: i32): i32 {
  return dbNewExpr(m, DAE_EX_CALL, 0, fnId, arg0, -1, -1, 0.0);
}

export function daeExprCall2(m: DaeModel, fnId: i32, arg0: i32, arg1: i32): i32 {
  return dbNewExpr(m, DAE_EX_CALL, 0, fnId, arg0, arg1, -1, 0.0);
}

export function daeExprSubscript(m: DaeModel, varExprId: i32, idx0: i32, idx1: i32): i32 {
  return dbNewExpr(m, DAE_EX_SUBSCRIPT, 0, idx0, varExprId, idx1, -1, 0.0);
}

// Convenience arithmetic builders
export function daeAdd(m: DaeModel, a: i32, b: i32): i32 {
  return daeExprBin(m, DAE_OP_ADD, a, b);
}

export function daeSub(m: DaeModel, a: i32, b: i32): i32 {
  return daeExprBin(m, DAE_OP_SUB, a, b);
}

export function daeMul(m: DaeModel, a: i32, b: i32): i32 {
  return daeExprBin(m, DAE_OP_MUL, a, b);
}

export function daeDiv(m: DaeModel, a: i32, b: i32): i32 {
  return daeExprBin(m, DAE_OP_DIV, a, b);
}

export function daePow(m: DaeModel, a: i32, b: i32): i32 {
  return daeExprBin(m, DAE_OP_POW, a, b);
}

// -----------------------------------------------------------------------------
// Equations & Zero Crossings
// -----------------------------------------------------------------------------

export function daeAddEq(m: DaeModel, eqKind: i32, lhs: i32, rhs: i32, flags: i32): i32 {
  daeGrowEqs(m);
  let id: i32 = m.eqCount;
  unsafe {
    m.eqKind[id] = eqKind;
    m.eqLhs[id] = lhs;
    m.eqRhs[id] = rhs;
    m.eqCond[id] = -1;
    m.eqFlags[id] = flags;
    m.eqIterVar[id] = -1;
    m.eqIterLo[id] = 0;
    m.eqIterHi[id] = 0;
  }
  m.eqCount = id + 1;
  return id;
}

export function daeAddSimpleEq(m: DaeModel, lhs: i32, rhs: i32): i32 {
  return daeAddEq(m, DAE_EQ_SIMPLE, lhs, rhs, DAE_EFLAG_NONE);
}

export function daeAddInitialEq(m: DaeModel, lhs: i32, rhs: i32): i32 {
  return daeAddEq(m, DAE_EQ_INITIAL, lhs, rhs, DAE_EFLAG_NONE);
}

export function daeAddWhenEq(m: DaeModel, condExpr: i32, lhs: i32, rhs: i32, flags: i32): i32 {
  let id: i32 = daeAddEq(m, DAE_EQ_WHEN, lhs, rhs, flags);
  unsafe { m.eqCond[id] = condExpr; }
  return id;
}

export function daeAddForEq(m: DaeModel, iterVarId: i32, lo: i32, hi: i32, lhs: i32, rhs: i32): i32 {
  let id: i32 = daeAddEq(m, DAE_EQ_FOR, lhs, rhs, DAE_EFLAG_NONE);
  unsafe {
    m.eqIterVar[id] = iterVarId;
    m.eqIterLo[id] = lo;
    m.eqIterHi[id] = hi;
  }
  return id;
}

export function daeRemoveEq(m: DaeModel, eqId: i32): void {
  if (eqId < 0 || eqId >= m.eqCount) return;
  unsafe { m.eqKind[eqId] = DAE_EQ_REMOVED; }
}

export function daeAddZeroCrossing(m: DaeModel, exprId: i32, eqIdx: i32): i32 {
  daeGrowZeroCrossings(m);
  let id: i32 = m.zcCount;
  unsafe {
    m.zcExpr[id] = exprId;
    m.zcEqIdx[id] = eqIdx;
  }
  m.zcCount = id + 1;
  return id;
}
