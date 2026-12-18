// SPDX-License-Identifier: AGPL-3.0-or-later
// Unified Static Modelica + Dynamic ModelingToolkit/CasADi DAE Layer:
// - Zero-copy view over .rodata SymBlockHeader / SymNode tables (DAE_KIND_STATIC)
// - Programmatic runtime DaeGraph builder (DAE_KIND_DYNAMIC)
// - Seamless mix-and-match composition (DAE_KIND_COMPOSED)
// - Structural simplification (alias/const elimination + Pantelides + Tarjan BLT SCC)
// - Zero-allocation stack-slot forward-mode Dual AD Jacobian (daeLinearize)
// - Backward Euler + Newton-Raphson time-domain DAE solver (daeSolve)

import { copyBytes } from "../core/mem";
import { stdAlloc, stdArenaInit, stdArenaMark, stdArenaReset } from "../alloc/arena";
import { daeTable1DEval, daeTable2DEval } from "./tables";
import { absF64, cosApprox, expApprox, floorF64, sinApprox } from "../math/ad/dual-unboxed";
import {
  acosF64,
  asinF64,
  atan2F64,
  atanF64,
  ceilF64,
  coshF64,
  log10F64,
  logF64,
  MATH_LN10,
  sigmoidF64,
  sinhF64,
  sqrtF64,
  tanhF64,
  truncF64,
} from "../math/elementary";
import {
  NK_ASSIGN,
  NK_BINARY,
  NK_BLOCK,
  NK_CALL,
  NK_EXPR_STMT,
  NK_FLOAT,
  NK_IDENT,
  NK_INT,
  NK_MEMBER,
  NK_UNARY,
} from "../../stage0/ast";
import {
  TK_CARET,
  TK_EQ,
  TK_EQEQ,
  TK_GT,
  TK_GTE,
  TK_LT,
  TK_LTE,
  TK_MINUS,
  TK_NEQ,
  TK_PLUS,
  TK_SLASH,
  TK_STAR,
} from "../../stage0/lexer";
import { reloc, SymBlockHeader, SymNode, symLitEq, symStrEq } from "../../dsl/sym";
import { topoAddEdge, topoNew, topoTarjanScc } from "../graph/topology";
import { newtonStepDense } from "../math/newton";
import {
  pantelidesAddIncidence,
  pantelidesNew,
  pantelidesSetDer,
  pantelidesStructuralIndex,
} from "../math/pantelides";
import { tearSccGreedy } from "./tearing";


export * from "./dae-model-core";
export * from "./dae-flat-emit";


@no_gc
function daeAbs(x: f64): f64 {
  return -x if x < 0.0 else x;
}

function ensureVarCap(m: DaeModel, needed: i32): void {
  if (needed <= m.varCap) return;
  let newCap: i32 = m.varCap * 2 if m.varCap > 0 else 32;
  while (newCap < needed) newCap = newCap * 2;
  let newBuf: usize = stdAlloc(newCap * sizeof(DaeVar));
  if (m.varCount > 0) {
    copyBytes(newBuf, m.varsPtr, m.varCount * sizeof(DaeVar));
  }
  m.varsPtr = newBuf;
  m.varCap = newCap;
}

function ensureExprCap(m: DaeModel, needed: i32): void {
  if (needed <= m.exprCap) return;
  let newCap: i32 = m.exprCap * 2 if m.exprCap > 0 else 128;
  while (newCap < needed) newCap = newCap * 2;
  let newBuf: usize = stdAlloc(newCap * sizeof(DaeExpr));
  if (m.exprCount > 0) {
    copyBytes(newBuf, m.exprsPtr, m.exprCount * sizeof(DaeExpr));
  }
  m.exprsPtr = newBuf;
  m.exprCap = newCap;
}

function ensureEqCap(m: DaeModel, needed: i32): void {
  if (needed <= m.eqCap) return;
  let newCap: i32 = m.eqCap * 2 if m.eqCap > 0 else 32;
  while (newCap < needed) newCap = newCap * 2;
  let newBuf: usize = stdAlloc(newCap * sizeof(DaeEq));
  if (m.eqCount > 0) {
    copyBytes(newBuf, m.eqsPtr, m.eqCount * sizeof(DaeEq));
  }
  m.eqsPtr = newBuf;
  m.eqCap = newCap;
}

function ensureCustomArgCap(m: DaeModel, needed: i32): void {
  if (needed <= m.customArgCap) return;
  let newCap: i32 = m.customArgCap * 2 if m.customArgCap > 0 else 64;
  while (newCap < needed) newCap = newCap * 2;
  let newBuf: usize = stdAlloc(newCap * 4);
  if (m.customArgCount > 0) {
    copyBytes(newBuf, m.customArgsPtr, m.customArgCount * 4);
  }
  m.customArgsPtr = newBuf;
  m.customArgCap = newCap;
}

function allocModel(kind: i32, varCap: i32, exprCap: i32, eqCap: i32): usize {
  stdArenaInit(32);
  let mp: usize = stdAlloc(sizeof(DaeModel));
  let m: DaeModel = mp as DaeModel;
  m.kind = kind;
  m.varCount = 0;
  m.varCap = varCap if varCap > 0 else 32;
  m.varsPtr = stdAlloc(m.varCap * sizeof(DaeVar));
  m.exprCount = 0;
  m.exprCap = exprCap if exprCap > 0 else 128;
  m.exprsPtr = stdAlloc(m.exprCap * sizeof(DaeExpr));
  m.eqCount = 0;
  m.eqCap = eqCap if eqCap > 0 else 32;
  m.eqsPtr = stdAlloc(m.eqCap * sizeof(DaeEq));
  m.dualSlotPtr = stdAlloc(32);
  m.customArgCount = 0;
  m.customArgCap = 64;
  m.customArgsPtr = stdAlloc(64 * 4);
  m.curTime = 0.0;
  m.prevTime = 0.0;
  m.lastEventTime = -1.0;
  m.whensPtr = 0;
  m.whenCount = 0;
  m.whenCap = 0;
  m.solverMethod = DAE_SOLVER_BDF2;
  m.useBdf2Step = 0;
  m.xPrev2Ptr = 0;
  m.recFieldsPtr = 0;
  m.recFieldCount = 0;
  m.recFieldCap = 0;
  m.recCount = 0;
  m.userFnsPtr = 0;
  m.userFnCount = 0;
  m.userFnCap = 0;
  m.simplified = 0;
  m.activeVarCount = 0;
  m.activeEqCount = 0;
  m.sccCount = 0;
  m.structuralSingular = 0;
  m.tearCount = 0;
  m.isInitialPhase = 0;
  m.isTerminalPhase = 0;
  m.terminated = 0;
  m.assertFailed = 0;
  m.completedSteps = 0;
  m.assertsPtr = 0;
  m.assertCount = 0;
  m.assertCap = 0;
  m.eqOfActiveVarPtr = 0;
  m.indexReduced = 0;
  m.inWhenRhs = 0;
  m.initDerPtr = 0;
  m.initStateMapPtr = 0;
  m.bdfC0 = 0.0;
  m.bdfC1 = 0.0;
  m.bdfC2 = 0.0;
  return mp;
}

export function daeNew(): usize {
  return allocModel(DAE_KIND_DYNAMIC, 32, 128, 32);
}

export function daeDynamicNew(): usize {
  return allocModel(DAE_KIND_DYNAMIC, 32, 128, 32);
}

function addVarInternal(m: DaeModel, namePtr: usize, nameLen: i32, startVal: f64, isParam: i32): i32 {
  ensureVarCap(m, m.varCount + 1);
  let id: i32 = m.varCount;
  let v: DaeVar = getVar(m, id);
  v.startVal = startVal;
  v.aliasConst = 0.0;
  v.curVal = startVal;
  v.preVal = startVal;
  v.namePtr = namePtr;
  v.nameLen = nameLen;
  v.strPtr = 0;
  v.strLen = 0;
  v.isParam = isParam;
  v.isState = 0;
  v.aliasTo = ALIAS_ACTIVE;
  v.activeIdx = -1;
  v.varType = DAE_TYPE_REAL;
  v.variability = DAE_VAR_PARAM if isParam != 0 else DAE_VAR_CONTINUOUS;
  v.arrayLen = 0;
  m.varCount += 1;
  m.simplified = 0;
  return id;
}

export function daeTypedVar(
  mPtr: usize,
  namePtr: usize,
  nameLen: i32,
  varType: i32,
  variability: i32,
  startVal: f64
): i32 {
  if (mPtr == 0) return -1;
  let m: DaeModel = mPtr as DaeModel;
  let isP: i32 = 1 if (variability == DAE_VAR_PARAM || variability == DAE_VAR_CONST) else 0;
  let id: i32 = addVarInternal(m, namePtr, nameLen, startVal, isP);
  let v: DaeVar = getVar(m, id);
  v.varType = varType;
  v.variability = variability;
  return id;
}

export function daeStringVar(mPtr: usize, namePtr: usize, nameLen: i32, valPtr: usize, valLen: i32): i32 {
  let id: i32 = daeTypedVar(mPtr, namePtr, nameLen, DAE_TYPE_STRING, DAE_VAR_PARAM, 0.0);
  if (id < 0) return -1;
  let m: DaeModel = mPtr as DaeModel;
  let v: DaeVar = getVar(m, id);
  v.strPtr = valPtr;
  v.strLen = valLen if valLen > 0 else 0;
  return id;
}

export function daeArrayVar(mPtr: usize, namePtr: usize, nameLen: i32, len: i32, startVal: f64): i32 {
  if (mPtr == 0 || len <= 0) return -1;
  let m: DaeModel = mPtr as DaeModel;
  let baseId: i32 = addVarInternal(m, namePtr, nameLen, startVal, 0);
  getVar(m, baseId).arrayLen = len;
  for (let i: i32 = 1; i < len; i++) {
    let elemId: i32 = addVarInternal(m, 0, 0, startVal, 0);
    getVar(m, elemId).arrayLen = 1;
  }
  return baseId;
}

export function daeArrayElem(baseVarId: i32, idx: i32): i32 {
  if (baseVarId < 0 || idx < 0) return -1;
  return baseVarId + idx;
}

function findVarInRange(m: DaeModel, startIdx: i32, endIdx: i32, namePtr: usize, nameLen: i32): i32 {
  if (namePtr == 0 || nameLen <= 0) return -1;
  let hi: i32 = endIdx if endIdx < m.varCount else m.varCount;
  for (let i: i32 = startIdx; i < hi; i++) {
    let v: DaeVar = getVar(m, i);
    if (symStrEq(v.namePtr, v.nameLen, namePtr, nameLen)) return i;
  }
  return -1;
}

function getOrAddVar(m: DaeModel, namePtr: usize, nameLen: i32, startVal: f64, isParam: i32): i32 {
  let existing: i32 = findVarInRange(m, 0, m.varCount, namePtr, nameLen);
  if (existing >= 0) return existing;
  return addVarInternal(m, namePtr, nameLen, startVal, isParam);
}

export function daeVar(mPtr: usize, namePtr: usize, nameLen: i32, startVal: f64): i32 {
  if (mPtr == 0) return -1;
  let m: DaeModel = mPtr as DaeModel;
  return addVarInternal(m, namePtr, nameLen, startVal, 0);
}

export function daeParam(mPtr: usize, namePtr: usize, nameLen: i32, val: f64): i32 {
  if (mPtr == 0) return -1;
  let m: DaeModel = mPtr as DaeModel;
  return addVarInternal(m, namePtr, nameLen, val, 1);
}

function addExprInternal(m: DaeModel, kind: i32, varId: i32, left: i32, right: i32, val: f64): i32 {
  ensureExprCap(m, m.exprCount + 1);
  let id: i32 = m.exprCount;
  let e: DaeExpr = getExpr(m, id);
  e.val = val;
  e.kind = kind;
  e.varId = varId;
  e.left = left;
  e.right = right;
  m.exprCount += 1;
  return id;
}

export function daeDer(mPtr: usize, varId: i32): i32 {
  if (mPtr == 0) return -1;
  let m: DaeModel = mPtr as DaeModel;
  if (varId < 0 || varId >= m.varCount) return -1;
  let v: DaeVar = getVar(m, varId);
  v.isState = 1;
  m.simplified = 0;
  return addExprInternal(m, EXPR_DER, varId, -1, -1, 0.0);
}

export function daeExprVar(mPtr: usize, varId: i32): i32 {
  if (mPtr == 0) return -1;
  let m: DaeModel = mPtr as DaeModel;
  if (varId < 0 || varId >= m.varCount) return -1;
  return addExprInternal(m, EXPR_VAR, varId, -1, -1, 0.0);
}

export function daeExprConst(mPtr: usize, val: f64): i32 {
  if (mPtr == 0) return -1;
  let m: DaeModel = mPtr as DaeModel;
  return addExprInternal(m, EXPR_CONST, -1, -1, -1, val);
}

export function daeExprAdd(mPtr: usize, lhsExprId: i32, rhsExprId: i32): i32 {
  if (mPtr == 0) return -1;
  let m: DaeModel = mPtr as DaeModel;
  return addExprInternal(m, EXPR_ADD, -1, lhsExprId, rhsExprId, 0.0);
}

export function daeExprSub(mPtr: usize, lhsExprId: i32, rhsExprId: i32): i32 {
  if (mPtr == 0) return -1;
  let m: DaeModel = mPtr as DaeModel;
  return addExprInternal(m, EXPR_SUB, -1, lhsExprId, rhsExprId, 0.0);
}

export function daeExprMul(mPtr: usize, lhsExprId: i32, rhsExprId: i32): i32 {
  if (mPtr == 0) return -1;
  let m: DaeModel = mPtr as DaeModel;
  return addExprInternal(m, EXPR_MUL, -1, lhsExprId, rhsExprId, 0.0);
}

export function daeExprDiv(mPtr: usize, lhsExprId: i32, rhsExprId: i32): i32 {
  if (mPtr == 0) return -1;
  let m: DaeModel = mPtr as DaeModel;
  return addExprInternal(m, EXPR_DIV, -1, lhsExprId, rhsExprId, 0.0);
}

export function daeExprNeg(mPtr: usize, innerExprId: i32): i32 {
  if (mPtr == 0) return -1;
  let m: DaeModel = mPtr as DaeModel;
  return addExprInternal(m, EXPR_NEG, -1, innerExprId, -1, 0.0);
}

export function daeExprPow(mPtr: usize, baseExprId: i32, expExprId: i32): i32 {
  if (mPtr == 0) return -1;
  let m: DaeModel = mPtr as DaeModel;
  return addExprInternal(m, EXPR_POW, -1, baseExprId, expExprId, 0.0);
}

export function daeExprTime(mPtr: usize): i32 {
  if (mPtr == 0) return -1;
  return addExprInternal(mPtr as DaeModel, EXPR_TIME, -1, -1, -1, 0.0);
}

export function daeExprPre(mPtr: usize, varId: i32): i32 {
  if (mPtr == 0) return -1;
  let m: DaeModel = mPtr as DaeModel;
  if (varId < 0 || varId >= m.varCount) return -1;
  return addExprInternal(m, EXPR_PRE, varId, -1, -1, 0.0);
}

export function daeExprIf(mPtr: usize, condId: i32, thenId: i32, elseId: i32): i32 {
  if (mPtr == 0) return -1;
  return addExprInternal(mPtr as DaeModel, EXPR_IF, condId, thenId, elseId, 0.0);
}

export function daeExprCmp(mPtr: usize, cmpOp: i32, lhsId: i32, rhsId: i32): i32 {
  if (mPtr == 0 || cmpOp < EXPR_CMP_LT || cmpOp > EXPR_CMP_NE) return -1;
  return addExprInternal(mPtr as DaeModel, cmpOp, -1, lhsId, rhsId, 0.0);
}

export function daeExprEdge(mPtr: usize, condId: i32): i32 {
  if (mPtr == 0) return -1;
  return addExprInternal(mPtr as DaeModel, EXPR_EDGE, 0, condId, -1, 0.0);
}

export function daeExprSample(mPtr: usize, startExprId: i32, intervalExprId: i32): i32 {
  if (mPtr == 0) return -1;
  return addExprInternal(mPtr as DaeModel, EXPR_SAMPLE, -1, startExprId, intervalExprId, 0.0);
}

export function daeExprChange(mPtr: usize, varId: i32): i32 {
  if (mPtr == 0) return -1;
  let m: DaeModel = mPtr as DaeModel;
  if (varId < 0 || varId >= m.varCount) return -1;
  return addExprInternal(m, EXPR_CHANGE, varId, -1, -1, 0.0);
}

export function daeExprInitial(mPtr: usize): i32 {
  if (mPtr == 0) return -1;
  return addExprInternal(mPtr as DaeModel, EXPR_INITIAL, -1, -1, -1, 0.0);
}

export function daeExprTerminal(mPtr: usize): i32 {
  if (mPtr == 0) return -1;
  return addExprInternal(mPtr as DaeModel, EXPR_TERMINAL, -1, -1, -1, 0.0);
}

// Modelica 3.3+ Synchronous Clocked Partitions: Clock(start, period), previous(x), holdOnClock(u, clk)
export function daeClock(mPtr: usize, startSec: f64, periodSec: f64): i32 {
  if (mPtr == 0 || periodSec <= 0.0) return -1;
  return daeExprSample(mPtr, daeExprConst(mPtr, startSec), daeExprConst(mPtr, periodSec));
}

export function daePrevious(mPtr: usize, varId: i32): i32 {
  return daeExprPre(mPtr, varId);
}

export function daeHoldOnClock(mPtr: usize, srcVarId: i32, heldVarId: i32, clockExprId: i32): i32 {
  if (mPtr == 0 || srcVarId < 0 || heldVarId < 0 || clockExprId < 0) return -1;
  return daeExprIf(mPtr, clockExprId, daeExprVar(mPtr, srcVarId), daeExprPre(mPtr, heldVarId));
}

export function daeExprTable1D(mPtr: usize, tablePtr: usize, colIdx: i32, uExprId: i32): i32 {
  if (mPtr == 0 || tablePtr == 0 || uExprId < 0) return -1;
  let opId: i32 = daeRegisterCustomOp("table1d" as usize, 7, 1, CUSTOM_OP_TABLE1D, tablePtr, colIdx, 0.0);
  if (opId < 0) return -1;
  return daeExprCustom1(mPtr, opId, uExprId);
}

export function daeExprTable2D(mPtr: usize, tablePtr: usize, u1ExprId: i32, u2ExprId: i32): i32 {
  if (mPtr == 0 || tablePtr == 0 || u1ExprId < 0 || u2ExprId < 0) return -1;
  let opId: i32 = daeRegisterCustomOp("table2d" as usize, 7, 2, CUSTOM_OP_TABLE2D, tablePtr, 0, 0.0);
  if (opId < 0) return -1;
  return daeExprCustom2(mPtr, opId, u1ExprId, u2ExprId);
}

// C-infinity regularized @advected(by: m_flow) junction mixing:
//   w_k = 0.5 * (sqrt(m_k^2 + eps^2) - m_k)
//   (sum(w_k) + eps) * h_mix = sum(w_k * h_k) + eps * h_avg
// Returns the newly created mix variable ID.
export function daeAddAdvectedMix(
  mPtr: usize,
  count: i32,
  flowVarIds: ptr<i32>,
  propVarIds: ptr<i32>,
  eps: f64
): i32 {
  if (mPtr == 0 || count <= 0 || (flowVarIds as usize) == 0 || (propVarIds as usize) == 0) return -1;
  let m: DaeModel = mPtr as DaeModel;
  let mixVarId: i32 = addVarInternal(m, "_adv_mix" as usize, 8, 0.0, 0);
  if (mixVarId < 0) return -1;

  if (count == 1) {
    daeEq(mPtr, daeExprVar(mPtr, mixVarId), daeExprVar(mPtr, propVarIds[0]));
    return mixVarId;
  }

  let regEps: f64 = eps if eps > 0.0 else 1e-6;
  let epsExpr: i32 = daeExprConst(mPtr, regEps);
  let eps2Expr: i32 = daeExprConst(mPtr, regEps * regEps);
  let halfExpr: i32 = daeExprConst(mPtr, 0.5);

  let sumW: i32 = -1;
  let sumWH: i32 = -1;
  let sumH: i32 = -1;

  for (let k: i32 = 0; k < count; k++) {
    let mExpr: i32 = daeExprVar(mPtr, flowVarIds[k]);
    let hExpr: i32 = daeExprVar(mPtr, propVarIds[k]);
    let mSq: i32 = daeExprMul(mPtr, mExpr, mExpr);
    let rad: i32 = daeExprPow(mPtr, daeExprAdd(mPtr, mSq, eps2Expr), halfExpr);
    let wExpr: i32 = daeExprMul(mPtr, halfExpr, daeExprSub(mPtr, rad, mExpr));
    let whExpr: i32 = daeExprMul(mPtr, wExpr, hExpr);

    sumW = wExpr if sumW < 0 else daeExprAdd(mPtr, sumW, wExpr);
    sumWH = whExpr if sumWH < 0 else daeExprAdd(mPtr, sumWH, whExpr);
    sumH = hExpr if sumH < 0 else daeExprAdd(mPtr, sumH, hExpr);
  }

  let hAvg: i32 = daeExprDiv(mPtr, sumH, daeExprConst(mPtr, count as f64));
  let lhs: i32 = daeExprMul(mPtr, daeExprAdd(mPtr, sumW, epsExpr), daeExprVar(mPtr, mixVarId));
  let rhs: i32 = daeExprAdd(mPtr, sumWH, daeExprMul(mPtr, epsExpr, hAvg));
  daeEq(mPtr, lhs, rhs);
  return mixVarId;
}

function ensureWhenCap(m: DaeModel, needed: i32): void {
  if (needed <= m.whenCap) return;
  let newCap: i32 = m.whenCap * 2 if m.whenCap > 0 else 16;
  while (newCap < needed) newCap = newCap * 2;
  let newBuf: usize = stdAlloc(newCap * sizeof(DaeWhenClause));
  if (m.whenCount > 0 && m.whensPtr != 0) {
    copyBytes(newBuf, m.whensPtr, m.whenCount * sizeof(DaeWhenClause));
  }
  m.whensPtr = newBuf;
  m.whenCap = newCap;
}

function getWhen(m: DaeModel, idx: i32): DaeWhenClause {
  return (m.whensPtr + ((idx * sizeof(DaeWhenClause)) as usize)) as DaeWhenClause;
}

function addWhenInternal(
  m: DaeModel,
  condExprId: i32,
  actionKind: i32,
  targetVarId: i32,
  rhsExprId: i32,
  isAlgorithm: i32
): i32 {
  ensureWhenCap(m, m.whenCount + 1);
  let id: i32 = m.whenCount;
  let w: DaeWhenClause = getWhen(m, id);
  w.condExprId = condExprId;
  w.actionKind = actionKind;
  w.targetVarId = targetVarId;
  w.rhsExprId = rhsExprId;
  w.prevCond = 0;
  w.isAlgorithm = isAlgorithm;
  m.whenCount += 1;
  return id;
}

export function daeWhenReinit(mPtr: usize, condExprId: i32, stateVarId: i32, newExprId: i32): i32 {
  if (mPtr == 0) return -1;
  let m: DaeModel = mPtr as DaeModel;
  if (stateVarId < 0 || stateVarId >= m.varCount) return -1;
  return addWhenInternal(m, condExprId, DAE_ACT_REINIT, stateVarId, newExprId, 0);
}

export function daeWhenAssign(mPtr: usize, condExprId: i32, discreteVarId: i32, rhsExprId: i32): i32 {
  if (mPtr == 0) return -1;
  let m: DaeModel = mPtr as DaeModel;
  if (discreteVarId < 0 || discreteVarId >= m.varCount) return -1;
  return addWhenInternal(m, condExprId, DAE_ACT_ASSIGN, discreteVarId, rhsExprId, 0);
}

export function daeAlgorithmAssign(mPtr: usize, targetVarId: i32, rhsExprId: i32): i32 {
  if (mPtr == 0) return -1;
  let m: DaeModel = mPtr as DaeModel;
  if (targetVarId < 0 || targetVarId >= m.varCount) return -1;
  return addWhenInternal(m, -1, DAE_ACT_ASSIGN, targetVarId, rhsExprId, 1);
}

export function daeWhenAssert(mPtr: usize, condExprId: i32, assertCondExprId: i32, msgPtr: usize, msgLen: i32): i32 {
  if (mPtr == 0) return -1;
  let m: DaeModel = mPtr as DaeModel;
  return addWhenInternal(m, condExprId, DAE_ACT_ASSERT, -1, assertCondExprId, 0);
}

export function daeWhenTerminate(mPtr: usize, condExprId: i32, msgPtr: usize, msgLen: i32): i32 {
  if (mPtr == 0) return -1;
  let m: DaeModel = mPtr as DaeModel;
  return addWhenInternal(m, condExprId, DAE_ACT_TERMINATE, -1, -1, 0);
}

function ensureAssertCap(m: DaeModel, needed: i32): void {
  if (needed <= m.assertCap) return;
  let newCap: i32 = m.assertCap * 2 if m.assertCap > 0 else 16;
  while (newCap < needed) newCap = newCap * 2;
  let newBuf: usize = stdAlloc(newCap * sizeof(DaeAssertRec));
  if (m.assertCount > 0 && m.assertsPtr != 0) {
    copyBytes(newBuf, m.assertsPtr, m.assertCount * sizeof(DaeAssertRec));
  }
  m.assertsPtr = newBuf;
  m.assertCap = newCap;
}

function getAssertRec(m: DaeModel, idx: i32): DaeAssertRec {
  return (m.assertsPtr + ((idx * sizeof(DaeAssertRec)) as usize)) as DaeAssertRec;
}

function addAssertInternal(m: DaeModel, condExprId: i32, msgPtr: usize, msgLen: i32, isInitial: i32, isTerminate: i32): i32 {
  ensureAssertCap(m, m.assertCount + 1);
  let id: i32 = m.assertCount;
  let a: DaeAssertRec = getAssertRec(m, id);
  a.condExprId = condExprId;
  a.msgPtr = msgPtr;
  a.msgLen = msgLen;
  a.isInitial = isInitial;
  a.isTerminate = isTerminate;
  m.assertCount += 1;
  return id;
}

export function daeAssert(mPtr: usize, condExprId: i32, msgPtr: usize, msgLen: i32): i32 {
  if (mPtr == 0 || condExprId < 0) return -1;
  return addAssertInternal(mPtr as DaeModel, condExprId, msgPtr, msgLen, 0, 0);
}

export function daeAssertInitial(mPtr: usize, condExprId: i32, msgPtr: usize, msgLen: i32): i32 {
  if (mPtr == 0 || condExprId < 0) return -1;
  return addAssertInternal(mPtr as DaeModel, condExprId, msgPtr, msgLen, 1, 0);
}

export function daeTerminate(mPtr: usize, condExprId: i32, msgPtr: usize, msgLen: i32): i32 {
  if (mPtr == 0) return -1;
  if (condExprId >= 0) {
    return daeWhenTerminate(mPtr, condExprId, msgPtr, msgLen);
  }
  return addAssertInternal(mPtr as DaeModel, -1, msgPtr, msgLen, 0, 1);
}

export function daeForEq(
  mPtr: usize,
  startIdx: i32,
  endIdx: i32,
  lhsBaseVar: i32,
  rhsBaseVar: i32,
  gain: f64
): i32 {
  if (mPtr == 0 || endIdx < startIdx || lhsBaseVar < 0 || rhsBaseVar < 0) return 0;
  let added: i32 = 0;
  for (let i: i32 = startIdx; i <= endIdx; i++) {
    let lv: i32 = daeExprVar(mPtr, lhsBaseVar + i);
    let rv: i32 = daeExprVar(mPtr, rhsBaseVar + i);
    if (lv >= 0 && rv >= 0) {
      let scaled: i32 = rv;
      if (gain != 1.0) scaled = daeExprMul(mPtr, daeExprConst(mPtr, gain), rv);
      daeEq(mPtr, lv, scaled);
      added += 1;
    }
  }
  return added;
}

function ensureCustomOpTable(): void {
  if (gCustomOpsPtr == 0) {
    stdArenaInit(32);
    gCustomOpsPtr = stdAlloc(MAX_CUSTOM_OPS * sizeof(DaeCustomOp));
    gCustomOpCount = 0;
  }
}

export function daeFindCustomOp(namePtr: usize, nameLen: i32): i32 {
  if (gCustomOpsPtr == 0 || namePtr == 0 || nameLen <= 0) return -1;
  for (let i: i32 = 0; i < gCustomOpCount; i++) {
    let op: DaeCustomOp = getCustomOp(i);
    if (op.active != 0 && op.namePtr != 0 && symStrEq(op.namePtr, op.nameLen, namePtr, nameLen)) {
      return i;
    }
  }
  return -1;
}

export function daeRegisterCustomOp(
  namePtr: usize,
  nameLen: i32,
  arity: i32,
  evalCallbackId: i32,
  paramPtr: usize,
  paramCount: i32,
  tangentSlope: f64
): i32 {
  if (arity < 1 || arity > MAX_CUSTOM_ARITY) return -1;
  ensureCustomOpTable();
  let opId: i32 = -1;
  if (namePtr != 0 && nameLen > 0) {
    opId = daeFindCustomOp(namePtr, nameLen);
  }
  if (opId < 0) {
    if (gCustomOpCount >= MAX_CUSTOM_OPS) return -1;
    opId = gCustomOpCount;
    gCustomOpCount += 1;
  }
  let op: DaeCustomOp = getCustomOp(opId);
  op.opId = opId;
  op.arity = arity;
  op.evalCallbackId = evalCallbackId;
  op.paramPtr = paramPtr;
  op.paramCount = paramCount if paramCount > 0 else 0;
  op.tangentSlope = tangentSlope;
  op.bias = load<f64>(paramPtr) if (paramPtr != 0 && paramCount > 0) else 0.0;
  op.namePtr = namePtr;
  op.nameLen = nameLen if nameLen > 0 else 0;
  op.active = 1;
  return opId;
}

export function daeUpdateCustomOp(opId: i32, paramPtr: usize, paramCount: i32, tangentSlope: f64): i32 {
  if (gCustomOpsPtr == 0 || opId < 0 || opId >= gCustomOpCount) return -1;
  let op: DaeCustomOp = getCustomOp(opId);
  if (op.active == 0) return -1;
  op.paramPtr = paramPtr;
  op.paramCount = paramCount if paramCount > 0 else 0;
  op.tangentSlope = tangentSlope;
  op.bias = load<f64>(paramPtr) if (paramPtr != 0 && paramCount > 0) else 0.0;
  return opId;
}

export function daeCustomOpCount(): i32 {
  return gCustomOpCount;
}

export function daeExprCustom(mPtr: usize, opId: i32, argsPtr: ptr<i32>, argCount: i32): i32 {
  if (mPtr == 0 || gCustomOpsPtr == 0 || opId < 0 || opId >= gCustomOpCount) return -1;
  if ((argsPtr as usize) == 0 || argCount < 1 || argCount > MAX_CUSTOM_ARITY) return -1;
  let op: DaeCustomOp = getCustomOp(opId);
  if (op.active == 0) return -1;
  let m: DaeModel = mPtr as DaeModel;
  ensureCustomArgCap(m, m.customArgCount + argCount);
  let argOffset: i32 = m.customArgCount;
  let dst: ptr<i32> = m.customArgsPtr as ptr<i32>;
  for (let i: i32 = 0; i < argCount; i++) {
    dst[argOffset + i] = argsPtr[i];
  }
  m.customArgCount += argCount;
  return addExprInternal(m, EXPR_CUSTOM, opId, argOffset, argCount, 0.0);
}

export function daeExprCustom1(mPtr: usize, opId: i32, arg0: i32): i32 {
  if (mPtr == 0 || gCustomOpsPtr == 0 || opId < 0 || opId >= gCustomOpCount) return -1;
  let op: DaeCustomOp = getCustomOp(opId);
  if (op.active == 0) return -1;
  let m: DaeModel = mPtr as DaeModel;
  ensureCustomArgCap(m, m.customArgCount + 1);
  let argOffset: i32 = m.customArgCount;
  let dst: ptr<i32> = m.customArgsPtr as ptr<i32>;
  dst[argOffset] = arg0;
  m.customArgCount += 1;
  return addExprInternal(m, EXPR_CUSTOM, opId, argOffset, 1, 0.0);
}

export function daeExprCustom2(mPtr: usize, opId: i32, arg0: i32, arg1: i32): i32 {
  if (mPtr == 0 || gCustomOpsPtr == 0 || opId < 0 || opId >= gCustomOpCount) return -1;
  let op: DaeCustomOp = getCustomOp(opId);
  if (op.active == 0) return -1;
  let m: DaeModel = mPtr as DaeModel;
  ensureCustomArgCap(m, m.customArgCount + 2);
  let argOffset: i32 = m.customArgCount;
  let dst: ptr<i32> = m.customArgsPtr as ptr<i32>;
  dst[argOffset] = arg0;
  dst[argOffset + 1] = arg1;
  m.customArgCount += 2;
  return addExprInternal(m, EXPR_CUSTOM, opId, argOffset, 2, 0.0);
}

export function daeEq(mPtr: usize, lhsExprId: i32, rhsExprId: i32): i32 {
  if (mPtr == 0 || lhsExprId < 0 || rhsExprId < 0) return -1;
  let m: DaeModel = mPtr as DaeModel;
  let resExpr: i32 = addExprInternal(m, EXPR_SUB, -1, lhsExprId, rhsExprId, 0.0);
  ensureEqCap(m, m.eqCount + 1);
  let eqId: i32 = m.eqCount;
  let eq: DaeEq = getEq(m, eqId);
  eq.isSym = 0;
  eq.exprId = resExpr;
  eq.lhsId = lhsExprId;
  eq.rhsId = rhsExprId;
  eq.symNodePtr = 0;
  eq.symDelta = 0;
  eq.varOffset = 0;
  eq.symSubCount = m.varCount;
  eq.eliminated = 0;
  eq.sccId = -1;
  eq.symMapPtr = 0;
  eq.symMapMask = 0;
  eq.isInitial = 0;
  m.eqCount += 1;
  m.simplified = 0;
  return eqId;
}

export function daeInitialEq(mPtr: usize, lhsExprId: i32, rhsExprId: i32): i32 {
  let eqId: i32 = daeEq(mPtr, lhsExprId, rhsExprId);
  if (eqId < 0) return -1;
  let m: DaeModel = mPtr as DaeModel;
  getEq(m, eqId).isInitial = 1;
  return eqId;
}

export function daeSetSolverMethod(mPtr: usize, method: i32): void {
  if (mPtr == 0) return;
  (mPtr as DaeModel).solverMethod = DAE_SOLVER_BDF2 if method == DAE_SOLVER_BDF2 else DAE_SOLVER_BEULER;
}

export function daeLastEventTime(mPtr: usize): f64 {
  if (mPtr == 0) return -1.0;
  return (mPtr as DaeModel).lastEventTime;
}

export function daeDefineRecord(mPtr: usize, namePtr: usize, nameLen: i32): i32 {
  if (mPtr == 0) return -1;
  let m: DaeModel = mPtr as DaeModel;
  let rid: i32 = m.recCount;
  m.recCount += 1;
  return rid;
}

function ensureRecFieldCap(m: DaeModel, needed: i32): void {
  if (needed <= m.recFieldCap) return;
  let nc: i32 = m.recFieldCap * 2 if m.recFieldCap > 0 else 32;
  while (nc < needed) nc = nc * 2;
  let nb: usize = stdAlloc(nc * sizeof(DaeRecField));
  if (m.recFieldCount > 0 && m.recFieldsPtr != 0) {
    copyBytes(nb, m.recFieldsPtr, m.recFieldCount * sizeof(DaeRecField));
  }
  m.recFieldsPtr = nb;
  m.recFieldCap = nc;
}

export function daeRecordAddField(
  mPtr: usize,
  recId: i32,
  fieldNamePtr: usize,
  fieldNameLen: i32,
  startVal: f64
): i32 {
  if (mPtr == 0 || recId < 0) return -1;
  let m: DaeModel = mPtr as DaeModel;
  let vid: i32 = addVarInternal(m, fieldNamePtr, fieldNameLen, startVal, 0);
  ensureRecFieldCap(m, m.recFieldCount + 1);
  let rf: DaeRecField = (m.recFieldsPtr + ((m.recFieldCount * sizeof(DaeRecField)) as usize)) as DaeRecField;
  rf.recId = recId;
  rf.namePtr = fieldNamePtr;
  rf.nameLen = fieldNameLen;
  rf.varId = vid;
  m.recFieldCount += 1;
  return vid;
}

export function daeRecordGetField(mPtr: usize, recId: i32, fieldNamePtr: usize, fieldNameLen: i32): i32 {
  if (mPtr == 0 || recId < 0) return -1;
  let m: DaeModel = mPtr as DaeModel;
  for (let i: i32 = 0; i < m.recFieldCount; i++) {
    let rf: DaeRecField = (m.recFieldsPtr + ((i * sizeof(DaeRecField)) as usize)) as DaeRecField;
    if (rf.recId == recId && symStrEq(rf.namePtr, rf.nameLen, fieldNamePtr, fieldNameLen)) {
      return rf.varId;
    }
  }
  return -1;
}

function ensureUserFnCap(m: DaeModel, needed: i32): void {
  if (needed <= m.userFnCap) return;
  let nc: i32 = m.userFnCap * 2 if m.userFnCap > 0 else 16;
  while (nc < needed) nc = nc * 2;
  let nb: usize = stdAlloc(nc * sizeof(DaeUserFn));
  if (m.userFnCount > 0 && m.userFnsPtr != 0) {
    copyBytes(nb, m.userFnsPtr, m.userFnCount * sizeof(DaeUserFn));
  }
  m.userFnsPtr = nb;
  m.userFnCap = nc;
}

export function daeDefineFn(mPtr: usize, arity: i32, p0VarId: i32, p1VarId: i32, bodyExprId: i32): i32 {
  if (mPtr == 0 || bodyExprId < 0) return -1;
  let m: DaeModel = mPtr as DaeModel;
  ensureUserFnCap(m, m.userFnCount + 1);
  let fid: i32 = m.userFnCount;
  let uf: DaeUserFn = (m.userFnsPtr + ((fid * sizeof(DaeUserFn)) as usize)) as DaeUserFn;
  uf.arity = arity;
  uf.p0VarId = p0VarId;
  uf.p1VarId = p1VarId;
  uf.bodyExprId = bodyExprId;
  m.userFnCount += 1;
  return fid;
}

function cloneExprSubst(
  m: DaeModel,
  exprId: i32,
  p0: i32,
  a0: i32,
  p1: i32,
  a1: i32,
  depth: i32
): i32 {
  if (exprId < 0 || depth > 64) return -1;
  let e: DaeExpr = getExpr(m, exprId);
  let k: i32 = e.kind;
  if (k == EXPR_VAR) {
    if (p0 >= 0 && e.varId == p0 && a0 >= 0) return a0;
    if (p1 >= 0 && e.varId == p1 && a1 >= 0) return a1;
    return exprId;
  }
  if (k == EXPR_CONST || k == EXPR_DER || k == EXPR_TIME || k == EXPR_PRE || k == EXPR_CHANGE || k == EXPR_INITIAL || k == EXPR_TERMINAL) return exprId;
  if (k == EXPR_CUSTOM) {
    let nArgs: i32 = e.right;
    let srcOff: i32 = e.left;
    let opId: i32 = e.varId;
    let eVal: f64 = e.val;
    ensureCustomArgCap(m, m.customArgCount + nArgs);
    let newOff: i32 = m.customArgCount;
    m.customArgCount += nArgs;
    for (let i: i32 = 0; i < nArgs; i++) {
      let srcArg: i32 = (m.customArgsPtr as ptr<i32>)[srcOff + i];
      let rwArg: i32 = cloneExprSubst(m, srcArg, p0, a0, p1, a1, depth + 1);
      (m.customArgsPtr as ptr<i32>)[newOff + i] = rwArg;
    }
    return addExprInternal(m, EXPR_CUSTOM, opId, newOff, nArgs, eVal);
  }
  let nVarId: i32 = e.varId;
  if (k == EXPR_IF && e.varId >= 0) {
    nVarId = cloneExprSubst(m, e.varId, p0, a0, p1, a1, depth + 1);
  }
  let nl: i32 = cloneExprSubst(m, e.left, p0, a0, p1, a1, depth + 1) if e.left >= 0 else -1;
  let nr: i32 = cloneExprSubst(m, e.right, p0, a0, p1, a1, depth + 1) if e.right >= 0 else -1;
  return addExprInternal(m, k, nVarId, nl, nr, e.val);
}

export function daeCallFn(mPtr: usize, fnId: i32, arg0ExprId: i32, arg1ExprId: i32): i32 {
  if (mPtr == 0 || fnId < 0) return -1;
  let m: DaeModel = mPtr as DaeModel;
  if (fnId >= m.userFnCount || m.userFnsPtr == 0) return -1;
  let uf: DaeUserFn = (m.userFnsPtr + ((fnId * sizeof(DaeUserFn)) as usize)) as DaeUserFn;
  return cloneExprSubst(m, uf.bodyExprId, uf.p0VarId, arg0ExprId, uf.p1VarId, arg1ExprId, 0);
}

// ============================================================================
// Zero-Copy Static Entity SymNode View (DAE_KIND_STATIC)
// ============================================================================

function hashPtr(p: usize): i32 {
  let x: i32 = p as i32;
  x = (x ^ (x >> 16)) * 73244475;
  x = x ^ (x >> 16);
  return -x if x < 0 else x;
}

function symMapPut(mapPtr: usize, mask: i32, nodeAddr: usize, varId: i32): void {
  if (mapPtr == 0 || nodeAddr == 0) return;
  let idx: i32 = hashPtr(nodeAddr) & mask;
  let cap: i32 = mask + 1;
  for (let probe: i32 = 0; probe < cap; probe++) {
    let slot: SymVarSlot = (mapPtr + ((idx * sizeof(SymVarSlot)) as usize)) as SymVarSlot;
    if (slot.nodeAddr == 0 || slot.nodeAddr == nodeAddr) {
      slot.nodeAddr = nodeAddr;
      slot.varId = varId;
      return;
    }
    idx = (idx + 1) & mask;
  }
}

function symMapGet(mapPtr: usize, mask: i32, nodeAddr: usize): i32 {
  if (mapPtr == 0 || nodeAddr == 0) return -1;
  let idx: i32 = hashPtr(nodeAddr) & mask;
  let cap: i32 = mask + 1;
  for (let probe: i32 = 0; probe < cap; probe++) {
    let slot: SymVarSlot = (mapPtr + ((idx * sizeof(SymVarSlot)) as usize)) as SymVarSlot;
    if (slot.nodeAddr == 0) return -1;
    if (slot.nodeAddr == nodeAddr) return slot.varId;
    idx = (idx + 1) & mask;
  }
  return -1;
}

function countSymIdents(nodePtr: usize, delta: usize): i32 {
  if (nodePtr == 0) return 0;
  let n: SymNode = reloc(nodePtr, delta) as SymNode;
  if (n.kind == NK_IDENT || n.kind == NK_MEMBER) return 1;
  return countSymIdents(n.leftPtr, delta) + countSymIdents(n.rightPtr, delta);
}

function flattenMemberName(nodePtr: usize, delta: usize, dst: usize, pos: i32): i32 {
  if (nodePtr == 0) return pos;
  let n: SymNode = reloc(nodePtr, delta) as SymNode;
  if (n.kind == NK_IDENT) {
    let np: usize = reloc(n.namePtr, delta);
    for (let i: i32 = 0; i < n.nameLen; i++) {
      store<u8>(dst + (pos as usize), load<u8>(np + (i as usize)));
      pos += 1;
    }
    return pos;
  }
  if (n.kind == NK_MEMBER) {
    pos = flattenMemberName(n.leftPtr, delta, dst, pos);
    store<u8>(dst + (pos as usize), 95); // '_'
    pos += 1;
    let np: usize = reloc(n.namePtr, delta);
    for (let i: i32 = 0; i < n.nameLen; i++) {
      store<u8>(dst + (pos as usize), load<u8>(np + (i as usize)));
      pos += 1;
    }
    return pos;
  }
  return pos;
}

function registerSymNodeVars(
  m: DaeModel,
  nodePtr: usize,
  delta: usize,
  inDer: bool,
  mapPtr: usize,
  mask: i32
): void {
  if (nodePtr == 0) return;
  let relAddr: usize = reloc(nodePtr, delta);
  let n: SymNode = relAddr as SymNode;
  if (n.kind == NK_IDENT) {
    let np: usize = reloc(n.namePtr, delta);
    if (symLitEq(np, n.nameLen, "time" as usize)) return;
    let vid: i32 = getOrAddVar(m, np, n.nameLen, 0.0, 0);
    if (inDer && vid >= 0) {
      getVar(m, vid).isState = 1;
    }
    symMapPut(mapPtr, mask, relAddr, vid);
    return;
  }
  if (n.kind == NK_MEMBER) {
    let tmp: usize = stdAlloc(256);
    let len: i32 = flattenMemberName(nodePtr, delta, tmp, 0);
    let vid: i32 = findVarInRange(m, 0, m.varCount, tmp, len);
    if (vid < 0) {
      let perm: usize = stdAlloc(len + 1);
      copyBytes(perm, tmp, len);
      vid = addVarInternal(m, perm, len, 0.0, 0);
    }
    if (inDer && vid >= 0) {
      getVar(m, vid).isState = 1;
    }
    symMapPut(mapPtr, mask, relAddr, vid);
    return;
  }
  if (n.kind == NK_CALL) {
    let cname: usize = reloc(n.namePtr, delta);
    let isDerCall: bool = symLitEq(cname, n.nameLen, "der" as usize);
    let arg: usize = n.leftPtr;
    while (arg != 0) {
      registerSymNodeVars(m, arg, delta, inDer || isDerCall, mapPtr, mask);
      arg = (reloc(arg, delta) as SymNode).nextPtr;
    }
    registerSymNodeVars(m, n.rightPtr, delta, inDer, mapPtr, mask);
    return;
  }
  registerSymNodeVars(m, n.leftPtr, delta, inDer, mapPtr, mask);
  registerSymNodeVars(m, n.rightPtr, delta, inDer, mapPtr, mask);
}

function addPinVarExprFromNode(m: DaeModel, pinNodePtr: usize, delta: usize, suffixChar: i32): i32 {
  let buf: usize = stdAlloc(256);
  let len: i32 = flattenMemberName(pinNodePtr, delta, buf, 0);
  store<u8>(buf + (len as usize), 95); // '_'
  store<u8>(buf + ((len + 1) as usize), suffixChar as u8);
  let total: i32 = len + 2;
  let vid: i32 = findVarInRange(m, 0, m.varCount, buf, total);
  if (vid < 0) {
    let perm: usize = stdAlloc(total + 1);
    copyBytes(perm, buf, total);
    vid = addVarInternal(m, perm, total, 0.0, 0);
  }
  return daeExprVar(m as usize, vid);
}

function symNeedsLoweredExpr(nodePtr: usize, delta: usize): bool {
  if (nodePtr == 0) return false;
  let n: SymNode = reloc(nodePtr, delta) as SymNode;
  if (n.kind == NK_IDENT) {
    return symLitEq(reloc(n.namePtr, delta), n.nameLen, "time" as usize);
  }
  if (n.kind == NK_CALL) {
    let cname: usize = reloc(n.namePtr, delta);
    if (symLitEq(cname, n.nameLen, "if_else" as usize)) return true;
    let arg: usize = n.leftPtr;
    while (arg != 0) {
      if (symNeedsLoweredExpr(arg, delta)) return true;
      arg = (reloc(arg, delta) as SymNode).nextPtr;
    }
    return false;
  }
  if (n.kind == NK_BINARY && (n.op == TK_LT || n.op == TK_LTE || n.op == TK_GT || n.op == TK_GTE || n.op == TK_NEQ)) {
    return true;
  }
  return symNeedsLoweredExpr(n.leftPtr, delta) || symNeedsLoweredExpr(n.rightPtr, delta);
}

function addStaticEqStmtListMode(
  m: DaeModel,
  firstStmt: usize,
  delta: usize,
  mapPtr: usize,
  mask: i32,
  isInitial: i32
): void {
  let cur: usize = firstStmt;
  while (cur != 0) {
    let relAddr: usize = reloc(cur, delta);
    let eqNode: SymNode = relAddr as SymNode;
    if (eqNode.kind == NK_BLOCK) {
      addStaticEqStmtListMode(m, eqNode.leftPtr, delta, mapPtr, mask, isInitial);
    } else if (eqNode.kind == NK_EXPR_STMT && eqNode.leftPtr != 0) {
      addStaticEqStmtListMode(m, eqNode.leftPtr, delta, mapPtr, mask, isInitial);
    } else if (eqNode.kind == NK_CALL && symLitEq(reloc(eqNode.namePtr, delta), eqNode.nameLen, "connect" as usize)) {
      let argAPtr: usize = eqNode.leftPtr;
      let argCur: usize = (reloc(argAPtr, delta) as SymNode).nextPtr if argAPtr != 0 else 0;
      if (argAPtr != 0 && argCur != 0) {
        let av: i32 = addPinVarExprFromNode(m, argAPtr, delta, 118); // 'v'
        let sumI: i32 = addPinVarExprFromNode(m, argAPtr, delta, 105); // 'i'
        while (argCur != 0) {
          let bv: i32 = addPinVarExprFromNode(m, argCur, delta, 118);
          daeEq(m as usize, av, bv);
          let bi: i32 = addPinVarExprFromNode(m, argCur, delta, 105);
          sumI = daeExprAdd(m as usize, sumI, bi);
          argCur = (reloc(argCur, delta) as SymNode).nextPtr;
        }
        let zero: i32 = daeExprConst(m as usize, 0.0);
        daeEq(m as usize, sumI, zero);
      }
    } else if (eqNode.kind == NK_CALL && (
      symLitEq(reloc(eqNode.namePtr, delta), eqNode.nameLen, "assert" as usize) ||
      symLitEq(reloc(eqNode.namePtr, delta), eqNode.nameLen, "when" as usize)
    )) {
      registerSymNodeVars(m, cur, delta, false, mapPtr, mask);
      lowerSymCallStmt(m, relAddr, delta, isInitial);
    } else if (
      (eqNode.kind == NK_ASSIGN && eqNode.op == TK_EQ) ||
      (eqNode.kind == NK_BINARY && eqNode.op == TK_EQEQ)
    ) {
      registerSymNodeVars(m, eqNode.leftPtr, delta, false, mapPtr, mask);
      registerSymNodeVars(m, eqNode.rightPtr, delta, false, mapPtr, mask);
      if (isInitial != 0 || symNeedsLoweredExpr(eqNode.leftPtr, delta) || symNeedsLoweredExpr(eqNode.rightPtr, delta)) {
        let lhsE: i32 = lowerSymExprNodeDelta(m, eqNode.leftPtr, delta);
        let rhsE: i32 = lowerSymExprNodeDelta(m, eqNode.rightPtr, delta);
        if (isInitial != 0) daeInitialEq(m as usize, lhsE, rhsE);
        else daeEq(m as usize, lhsE, rhsE);
      } else {
        ensureEqCap(m, m.eqCount + 1);
        let eqId: i32 = m.eqCount;
        let eq: DaeEq = getEq(m, eqId);
        eq.isSym = 1;
        eq.exprId = -1;
        eq.lhsId = -1;
        eq.rhsId = -1;
        eq.symNodePtr = relAddr;
        eq.symDelta = delta;
        eq.varOffset = 0;
        eq.symSubCount = m.varCount;
        eq.eliminated = 0;
        eq.sccId = -1;
        eq.symMapPtr = mapPtr;
        eq.symMapMask = mask;
        eq.isInitial = 0;
        m.eqCount += 1;
      }
    } else {
      registerSymNodeVars(m, cur, delta, false, mapPtr, mask);
      ensureEqCap(m, m.eqCount + 1);
      let eqId: i32 = m.eqCount;
      let eq: DaeEq = getEq(m, eqId);
      eq.isSym = 1;
      eq.exprId = -1;
      eq.lhsId = -1;
      eq.rhsId = -1;
      eq.symNodePtr = relAddr;
      eq.symDelta = delta;
      eq.varOffset = 0;
      eq.symSubCount = m.varCount;
      eq.eliminated = 0;
      eq.sccId = -1;
      eq.symMapPtr = mapPtr;
      eq.symMapMask = mask;
      eq.isInitial = 0;
      m.eqCount += 1;
    }
    cur = eqNode.nextPtr;
  }
}

function addStaticEqStmtList(
  m: DaeModel,
  firstStmt: usize,
  delta: usize,
  mapPtr: usize,
  mask: i32
): void {
  addStaticEqStmtListMode(m, firstStmt, delta, mapPtr, mask, 0);
}

function countEqBlockIdents(firstStmt: usize, delta: usize): i32 {
  let cnt: i32 = 0;
  let cur: usize = firstStmt;
  while (cur != 0) {
    let n: SymNode = reloc(cur, delta) as SymNode;
    if (n.kind == NK_BLOCK) {
      cnt += countEqBlockIdents(n.leftPtr, delta);
    } else if (n.kind == NK_EXPR_STMT && n.leftPtr != 0) {
      cnt += countEqBlockIdents(n.leftPtr, delta);
    } else {
      cnt += countSymIdents(n.leftPtr, delta) + countSymIdents(n.rightPtr, delta);
    }
    cur = n.nextPtr;
  }
  return cnt;
}

export function daeFromStaticSym(
  symPtr: usize,
  symCount: i32,
  baseDelta: usize,
  namePtr: usize,
  nameLen: i32
): usize {
  if (symPtr == 0 || symCount <= 0) return 0;
  let mp: usize = allocModel(DAE_KIND_STATIC, 32, 64, 32);
  let m: DaeModel = mp as DaeModel;
  m.symPtr = symPtr;
  m.symCount = symCount;
  m.baseDelta = baseDelta;
  m.entNamePtr = namePtr;
  m.entNameLen = nameLen;

  let relSymPtr: usize = symPtr + baseDelta;
  let totalIdents: i32 = 0;
  for (let i: i32 = 0; i < symCount; i++) {
    let hdr: SymBlockHeader = (relSymPtr + ((i * 24) as usize)) as SymBlockHeader;
    let entMatch: bool = nameLen <= 0 || symStrEq(reloc(hdr.entPtr, baseDelta), hdr.entLen, namePtr, nameLen);
    let blkPtr: usize = reloc(hdr.blkPtr, baseDelta);
    if (entMatch && (symLitEq(blkPtr, hdr.blkLen, "equation" as usize) || symLitEq(blkPtr, hdr.blkLen, "initial_equation" as usize))) {
      totalIdents += countEqBlockIdents(hdr.firstExpr, baseDelta);
    }
  }

  let mapCap: i32 = 64;
  while (mapCap < totalIdents * 3) mapCap = mapCap * 2;
  let mapPtr: usize = stdAlloc(mapCap * sizeof(SymVarSlot));
  let mask: i32 = mapCap - 1;
  m.symMapPtr = mapPtr;
  m.symMapMask = mask;

  for (let i: i32 = 0; i < symCount; i++) {
    let hdr: SymBlockHeader = (relSymPtr + ((i * 24) as usize)) as SymBlockHeader;
    let entMatch: bool = nameLen <= 0 || symStrEq(reloc(hdr.entPtr, baseDelta), hdr.entLen, namePtr, nameLen);
    let blkPtr: usize = reloc(hdr.blkPtr, baseDelta);
    if (entMatch && symLitEq(blkPtr, hdr.blkLen, "equation" as usize)) {
      addStaticEqStmtListMode(m, hdr.firstExpr, baseDelta, mapPtr, mask, 0);
    } else if (entMatch && symLitEq(blkPtr, hdr.blkLen, "initial_equation" as usize)) {
      addStaticEqStmtListMode(m, hdr.firstExpr, baseDelta, mapPtr, mask, 1);
    }
  }

  for (let i: i32 = 0; i < m.eqCount; i++) {
    let eq: DaeEq = getEq(m, i);
    if (eq.isSym != 0) eq.symSubCount = m.varCount;
  }
  return mp;
}

function symContainsLhs(firstStmt: usize, delta: usize, namePtr: usize, nameLen: i32): bool {
  let cur: usize = firstStmt;
  while (cur != 0) {
    let n: SymNode = reloc(cur, delta) as SymNode;
    if (n.kind == NK_BLOCK && symContainsLhs(n.leftPtr, delta, namePtr, nameLen)) return true;
    if (n.kind == NK_EXPR_STMT && n.leftPtr != 0 && symContainsLhs(n.leftPtr, delta, namePtr, nameLen)) return true;
    if (n.kind == NK_ASSIGN && n.op == TK_EQ && n.leftPtr != 0) {
      let lhs: SymNode = reloc(n.leftPtr, delta) as SymNode;
      if (lhs.kind == NK_IDENT && symStrEq(reloc(lhs.namePtr, delta), lhs.nameLen, namePtr, nameLen)) {
        return true;
      }
    }
    cur = n.nextPtr;
  }
  return false;
}

// Optional helper to bind static entity PropEntry defaults/parameters from __ms_prop_ptr().
export function daeBindStaticProps(mPtr: usize, propPtr: usize, propCount: i32, baseDelta: usize): i32 {
  if (mPtr == 0 || propPtr == 0 || propCount <= 0) return 0;
  let m: DaeModel = mPtr as DaeModel;
  let relPropPtr: usize = propPtr + baseDelta;
  let activeVars: i32 = 0;
  for (let vi: i32 = 0; vi < m.varCount; vi++) {
    if (getVar(m, vi).isParam == 0) activeVars += 1;
  }
  let activeEqsTotal: i32 = 0;
  for (let ei: i32 = 0; ei < m.eqCount; ei++) {
    let eqCheck: DaeEq = getEq(m, ei);
    if (eqCheck.isInitial == 0 && eqCheck.eliminated == 0) activeEqsTotal += 1;
  }
  let bound: i32 = 0;
  for (let i: i32 = 0; i < propCount; i++) {
    let pr: StaticPropEntry = (relPropPtr + ((i * 32) as usize)) as StaticPropEntry;
    let entMatch: bool = m.entNameLen <= 0 ||
      symStrEq(reloc(pr.entPtr, baseDelta), pr.entLen, m.entNamePtr, m.entNameLen);
    if (!entMatch) continue;
    let pName: usize = reloc(pr.propPtr, baseDelta);
    let vid: i32 = findVarInRange(m, 0, m.varCount, pName, pr.propLen);
    if (vid >= 0) {
      let v: DaeVar = getVar(m, vid);
      v.startVal = pr.defaultVal;
      v.curVal = pr.defaultVal;
      if (v.isParam == 0 && v.isState == 0 && activeVars > activeEqsTotal && m.symPtr != 0) {
        let isLhs: bool = false;
        let relSymPtr: usize = m.symPtr + m.baseDelta;
        for (let si: i32 = 0; si < m.symCount; si++) {
          let hdr: SymBlockHeader = (relSymPtr + ((si * 24) as usize)) as SymBlockHeader;
          let hdrEntMatch: bool = m.entNameLen <= 0 ||
            symStrEq(reloc(hdr.entPtr, m.baseDelta), hdr.entLen, m.entNamePtr, m.entNameLen);
          if (hdrEntMatch && symLitEq(reloc(hdr.blkPtr, m.baseDelta), hdr.blkLen, "equation" as usize)) {
            if (symContainsLhs(hdr.firstExpr, m.baseDelta, pName, pr.propLen)) {
              isLhs = true;
              break;
            }
          }
        }
        if (!isLhs) {
          v.isParam = 1;
          activeVars -= 1;
        }
      }
      bound += 1;
    }
  }
  m.simplified = 0;
  return bound;
}

function resolveBuiltinOrCustomOp(namePtr: usize, nameLen: i32, arity: i32): i32 {
  if (namePtr == 0 || nameLen <= 0) return -1;
  let existing: i32 = daeFindCustomOp(namePtr, nameLen);
  if (existing >= 0) return existing;
  if (symLitEq(namePtr, nameLen, "sin" as usize)) {
    return daeRegisterCustomOp(namePtr, nameLen, 1, CUSTOM_OP_SIN, 0, 0, 0.0);
  }
  if (symLitEq(namePtr, nameLen, "cos" as usize)) {
    return daeRegisterCustomOp(namePtr, nameLen, 1, CUSTOM_OP_COS, 0, 0, 0.0);
  }
  if (symLitEq(namePtr, nameLen, "exp" as usize)) {
    return daeRegisterCustomOp(namePtr, nameLen, 1, CUSTOM_OP_EXP, 0, 0, 0.0);
  }
  if (symLitEq(namePtr, nameLen, "tanh" as usize)) {
    return daeRegisterCustomOp(namePtr, nameLen, 1, CUSTOM_OP_TANH, 0, 0, 0.0);
  }
  if (symLitEq(namePtr, nameLen, "sigmoid" as usize)) {
    return daeRegisterCustomOp(namePtr, nameLen, 1, CUSTOM_OP_SIGMOID, 0, 0, 0.0);
  }
  if (symLitEq(namePtr, nameLen, "relu" as usize)) {
    return daeRegisterCustomOp(namePtr, nameLen, 1, CUSTOM_OP_RELU, 0, 0, 0.0);
  }
  if (symLitEq(namePtr, nameLen, "softplus" as usize)) {
    return daeRegisterCustomOp(namePtr, nameLen, 1, CUSTOM_OP_SOFTPLUS, 0, 0, 0.0);
  }
  if (symLitEq(namePtr, nameLen, "abs" as usize)) {
    return daeRegisterCustomOp(namePtr, nameLen, 1, CUSTOM_OP_ABS, 0, 0, 0.0);
  }
  if (symLitEq(namePtr, nameLen, "square" as usize)) {
    return daeRegisterCustomOp(namePtr, nameLen, 1, CUSTOM_OP_SQUARE, 0, 0, 0.0);
  }
  if (symLitEq(namePtr, nameLen, "pow" as usize) && arity == 2) {
    return daeRegisterCustomOp(namePtr, nameLen, 2, CUSTOM_OP_POW, 0, 0, 0.0);
  }
  if (symLitEq(namePtr, nameLen, "asin" as usize)) {
    return daeRegisterCustomOp(namePtr, nameLen, 1, CUSTOM_OP_ASIN, 0, 0, 0.0);
  }
  if (symLitEq(namePtr, nameLen, "acos" as usize)) {
    return daeRegisterCustomOp(namePtr, nameLen, 1, CUSTOM_OP_ACOS, 0, 0, 0.0);
  }
  if (symLitEq(namePtr, nameLen, "atan" as usize)) {
    return daeRegisterCustomOp(namePtr, nameLen, 1, CUSTOM_OP_ATAN, 0, 0, 0.0);
  }
  if (symLitEq(namePtr, nameLen, "atan2" as usize) && arity == 2) {
    return daeRegisterCustomOp(namePtr, nameLen, 2, CUSTOM_OP_ATAN2, 0, 0, 0.0);
  }
  if (symLitEq(namePtr, nameLen, "log" as usize)) {
    return daeRegisterCustomOp(namePtr, nameLen, 1, CUSTOM_OP_LOG, 0, 0, 0.0);
  }
  if (symLitEq(namePtr, nameLen, "log10" as usize)) {
    return daeRegisterCustomOp(namePtr, nameLen, 1, CUSTOM_OP_LOG10, 0, 0, 0.0);
  }
  if (symLitEq(namePtr, nameLen, "sinh" as usize)) {
    return daeRegisterCustomOp(namePtr, nameLen, 1, CUSTOM_OP_SINH, 0, 0, 0.0);
  }
  if (symLitEq(namePtr, nameLen, "cosh" as usize)) {
    return daeRegisterCustomOp(namePtr, nameLen, 1, CUSTOM_OP_COSH, 0, 0, 0.0);
  }
  if (symLitEq(namePtr, nameLen, "floor" as usize)) {
    return daeRegisterCustomOp(namePtr, nameLen, 1, CUSTOM_OP_FLOOR, 0, 0, 0.0);
  }
  if (symLitEq(namePtr, nameLen, "ceil" as usize)) {
    return daeRegisterCustomOp(namePtr, nameLen, 1, CUSTOM_OP_CEIL, 0, 0, 0.0);
  }
  if (symLitEq(namePtr, nameLen, "mod" as usize) && arity == 2) {
    return daeRegisterCustomOp(namePtr, nameLen, 2, CUSTOM_OP_MOD, 0, 0, 0.0);
  }
  if (symLitEq(namePtr, nameLen, "rem" as usize) && arity == 2) {
    return daeRegisterCustomOp(namePtr, nameLen, 2, CUSTOM_OP_REM, 0, 0, 0.0);
  }
  return -1;
}

function getOrAddMemberVar(m: DaeModel, nodePtr: usize): i32 {
  let mark: usize = stdArenaMark();
  let tmp: usize = stdAlloc(256);
  let len: i32 = flattenMemberName(nodePtr, 0, tmp, 0);
  let vid: i32 = findVarInRange(m, 0, m.varCount, tmp, len);
  if (vid < 0) {
    let perm: usize = stdAlloc(len + 1);
    copyBytes(perm, tmp, len);
    vid = addVarInternal(m, perm, len, 0.0, 0);
  }
  stdArenaReset(mark);
  return vid;
}

function lowerSymExprNodeDelta(m: DaeModel, nodePtr: usize, delta: usize): i32 {
  let mPtr: usize = m as usize;
  if (nodePtr == 0) return daeExprConst(mPtr, 0.0);
  let relAddr: usize = reloc(nodePtr, delta);
  let n: SymNode = relAddr as SymNode;
  if (n.kind == NK_FLOAT) {
    return daeExprConst(mPtr, n.floatVal);
  }
  if (n.kind == NK_INT) {
    return daeExprConst(mPtr, n.intVal as f64);
  }
  if (n.kind == NK_IDENT) {
    let np: usize = reloc(n.namePtr, delta);
    if (symLitEq(np, n.nameLen, "time" as usize)) return daeExprTime(mPtr);
    let vid: i32 = getOrAddVar(m, np, n.nameLen, 0.0, 0);
    return daeExprVar(mPtr, vid);
  }
  if (n.kind == NK_MEMBER) {
    let tmp: usize = stdAlloc(256);
    let len: i32 = flattenMemberName(nodePtr, delta, tmp, 0);
    let vid: i32 = findVarInRange(m, 0, m.varCount, tmp, len);
    if (vid < 0) {
      let perm: usize = stdAlloc(len + 1);
      copyBytes(perm, tmp, len);
      vid = addVarInternal(m, perm, len, 0.0, 0);
    }
    return daeExprVar(mPtr, vid);
  }
  if (n.kind == NK_UNARY) {
    let inner: i32 = lowerSymExprNodeDelta(m, n.leftPtr, delta);
    if (n.op == TK_MINUS) return daeExprNeg(mPtr, inner);
    return inner;
  }
  if (n.kind == NK_BINARY) {
    let lhs: i32 = lowerSymExprNodeDelta(m, n.leftPtr, delta);
    let rhs: i32 = lowerSymExprNodeDelta(m, n.rightPtr, delta);
    if (n.op == TK_PLUS) return daeExprAdd(mPtr, lhs, rhs);
    if (n.op == TK_MINUS) return daeExprSub(mPtr, lhs, rhs);
    if (n.op == TK_STAR) return daeExprMul(mPtr, lhs, rhs);
    if (n.op == TK_SLASH) return daeExprDiv(mPtr, lhs, rhs);
    if (n.op == TK_CARET) return daeExprPow(mPtr, lhs, rhs);
    if (n.op == TK_LT) return daeExprCmp(mPtr, DAE_CMP_LT, lhs, rhs);
    if (n.op == TK_LTE) return daeExprCmp(mPtr, DAE_CMP_LE, lhs, rhs);
    if (n.op == TK_GT) return daeExprCmp(mPtr, DAE_CMP_GT, lhs, rhs);
    if (n.op == TK_GTE) return daeExprCmp(mPtr, DAE_CMP_GE, lhs, rhs);
    if (n.op == TK_EQEQ) return daeExprCmp(mPtr, DAE_CMP_EQ, lhs, rhs);
    if (n.op == TK_NEQ) return daeExprCmp(mPtr, DAE_CMP_NE, lhs, rhs);
    return daeExprSub(mPtr, lhs, rhs);
  }
  if (n.kind == NK_CALL) {
    let cname: usize = reloc(n.namePtr, delta);
    if (symLitEq(cname, n.nameLen, "der" as usize) && n.leftPtr != 0) {
      let argAddr: usize = reloc(n.leftPtr, delta);
      let argN: SymNode = argAddr as SymNode;
      if (argN.kind == NK_IDENT) {
        let vid: i32 = getOrAddVar(m, reloc(argN.namePtr, delta), argN.nameLen, 0.0, 0);
        return daeDer(mPtr, vid);
      }
      if (argN.kind == NK_MEMBER) {
        let tmp: usize = stdAlloc(256);
        let len: i32 = flattenMemberName(n.leftPtr, delta, tmp, 0);
        let vid: i32 = findVarInRange(m, 0, m.varCount, tmp, len);
        if (vid < 0) {
          let perm: usize = stdAlloc(len + 1);
          copyBytes(perm, tmp, len);
          vid = addVarInternal(m, perm, len, 0.0, 0);
        }
        return daeDer(mPtr, vid);
      }
    }
    if (symLitEq(cname, n.nameLen, "if_else" as usize) && n.leftPtr != 0) {
      let cPtr: usize = n.leftPtr;
      let tPtr: usize = (reloc(cPtr, delta) as SymNode).nextPtr;
      let ePtr: usize = (reloc(tPtr, delta) as SymNode).nextPtr if tPtr != 0 else 0;
      return daeExprIf(mPtr, lowerSymExprNodeDelta(m, cPtr, delta), lowerSymExprNodeDelta(m, tPtr, delta), lowerSymExprNodeDelta(m, ePtr, delta));
    }
    let argCount: i32 = 0;
    let ac: usize = n.leftPtr;
    while (ac != 0) {
      argCount += 1;
      ac = (reloc(ac, delta) as SymNode).nextPtr;
    }
    let opId: i32 = resolveBuiltinOrCustomOp(cname, n.nameLen, argCount);
    if (opId >= 0 && argCount > 0 && argCount <= MAX_CUSTOM_ARITY) {
      let mark: usize = stdArenaMark();
      let argExprs: ptr<i32> = stdAlloc(argCount * 4) as ptr<i32>;
      let ai: i32 = 0;
      let curArg: usize = n.leftPtr;
      while (curArg != 0 && ai < argCount) {
        argExprs[ai] = lowerSymExprNodeDelta(m, curArg, delta);
        ai += 1;
        curArg = (reloc(curArg, delta) as SymNode).nextPtr;
      }
      let ce: i32 = daeExprCustom(mPtr, opId, argExprs, argCount);
      stdArenaReset(mark);
      return ce;
    }
    if (n.leftPtr != 0) return lowerSymExprNodeDelta(m, n.leftPtr, delta);
  }
  return daeExprConst(mPtr, 0.0);
}

function lowerSymExprNode(m: DaeModel, nodePtr: usize): i32 {
  return lowerSymExprNodeDelta(m, nodePtr, 0);
}

function lowerSymCallStmt(m: DaeModel, relCallAddr: usize, delta: usize, isInitial: i32): void {
  let mPtr: usize = m as usize;
  let eqNode: SymNode = relCallAddr as SymNode;
  let cname: usize = reloc(eqNode.namePtr, delta);
  if (symLitEq(cname, eqNode.nameLen, "assert" as usize) && eqNode.leftPtr != 0) {
    let condId: i32 = lowerSymExprNodeDelta(m, eqNode.leftPtr, delta);
    if (isInitial != 0) daeAssertInitial(mPtr, condId, 0, 0);
    else daeAssert(mPtr, condId, 0, 0);
    return;
  }
  if (symLitEq(cname, eqNode.nameLen, "when" as usize) && eqNode.leftPtr != 0) {
    let condPtr: usize = eqNode.leftPtr;
    let actPtr: usize = (reloc(condPtr, delta) as SymNode).nextPtr;
    if (actPtr == 0) return;
    let condId: i32 = lowerSymExprNodeDelta(m, condPtr, delta);
    let actNode: SymNode = reloc(actPtr, delta) as SymNode;
    if (actNode.kind == NK_CALL) {
      let aname: usize = reloc(actNode.namePtr, delta);
      if (symLitEq(aname, actNode.nameLen, "reinit" as usize) && actNode.leftPtr != 0) {
        let vPtr: usize = actNode.leftPtr;
        let valPtr: usize = (reloc(vPtr, delta) as SymNode).nextPtr;
        let vExpr: i32 = lowerSymExprNodeDelta(m, vPtr, delta);
        let ve: DaeExpr = getExpr(m, vExpr);
        let valExpr: i32 = lowerSymExprNodeDelta(m, valPtr, delta);
        if (ve.kind == EXPR_VAR) daeWhenReinit(mPtr, condId, ve.varId, valExpr);
        return;
      }
      if (symLitEq(aname, actNode.nameLen, "terminate" as usize)) {
        daeWhenTerminate(mPtr, condId, 0, 0);
        return;
      }
      if (symLitEq(aname, actNode.nameLen, "assert" as usize) && actNode.leftPtr != 0) {
        daeWhenAssert(mPtr, condId, lowerSymExprNodeDelta(m, actNode.leftPtr, delta), 0, 0);
        return;
      }
    } else if (
      (actNode.kind == NK_ASSIGN && actNode.op == TK_EQ) ||
      (actNode.kind == NK_BINARY && actNode.op == TK_EQEQ)
    ) {
      let lExpr: i32 = lowerSymExprNodeDelta(m, actNode.leftPtr, delta);
      let le: DaeExpr = getExpr(m, lExpr);
      let rExpr: i32 = lowerSymExprNodeDelta(m, actNode.rightPtr, delta);
      if (le.kind == EXPR_VAR) daeWhenAssign(mPtr, condId, le.varId, rExpr);
    }
  }
}

function lowerSymEqListMode(m: DaeModel, firstStmt: usize, isInitial: i32): void {
  let mPtr: usize = m as usize;
  let cur: usize = firstStmt;
  while (cur != 0) {
    let eqNode: SymNode = cur as SymNode;
    if (eqNode.kind == NK_BLOCK) {
      lowerSymEqListMode(m, eqNode.leftPtr, isInitial);
    } else if (eqNode.kind == NK_EXPR_STMT && eqNode.leftPtr != 0) {
      lowerSymEqListMode(m, eqNode.leftPtr, isInitial);
    } else if (eqNode.kind == NK_CALL && symLitEq(eqNode.namePtr, eqNode.nameLen, "connect" as usize)) {
      let argAPtr: usize = eqNode.leftPtr;
      let argCur: usize = (argAPtr as SymNode).nextPtr if argAPtr != 0 else 0;
      if (argAPtr != 0 && argCur != 0) {
        let av: i32 = addPinVarExprFromNode(m, argAPtr, 0, 118); // 'v'
        let sumI: i32 = addPinVarExprFromNode(m, argAPtr, 0, 105); // 'i'
        while (argCur != 0) {
          let bv: i32 = addPinVarExprFromNode(m, argCur, 0, 118);
          daeEq(mPtr, av, bv);
          let bi: i32 = addPinVarExprFromNode(m, argCur, 0, 105);
          sumI = daeExprAdd(mPtr, sumI, bi);
          argCur = (argCur as SymNode).nextPtr;
        }
        let zero: i32 = daeExprConst(mPtr, 0.0);
        daeEq(mPtr, sumI, zero);
      }
    } else if (eqNode.kind == NK_CALL && (
      symLitEq(eqNode.namePtr, eqNode.nameLen, "assert" as usize) ||
      symLitEq(eqNode.namePtr, eqNode.nameLen, "when" as usize)
    )) {
      lowerSymCallStmt(m, cur, 0, isInitial);
    } else if (
      (eqNode.kind == NK_ASSIGN && eqNode.op == TK_EQ) ||
      (eqNode.kind == NK_BINARY && eqNode.op == TK_EQEQ)
    ) {
      let lhsExpr: i32 = lowerSymExprNode(m, eqNode.leftPtr);
      let rhsExpr: i32 = lowerSymExprNode(m, eqNode.rightPtr);
      if (isInitial != 0) daeInitialEq(mPtr, lhsExpr, rhsExpr);
      else daeEq(mPtr, lhsExpr, rhsExpr);
    } else {
      let exprId: i32 = lowerSymExprNode(m, cur);
      let zero: i32 = daeExprConst(mPtr, 0.0);
      if (isInitial != 0) daeInitialEq(mPtr, exprId, zero);
      else daeEq(mPtr, exprId, zero);
    }
    cur = eqNode.nextPtr;
  }
}

function lowerSymEqList(m: DaeModel, firstStmt: usize): void {
  lowerSymEqListMode(m, firstStmt, 0);
}

export function daeFromEntity(entNamePtr: usize, entNameLen: i32): usize {
  let symPtr: usize = __ms_sym_ptr();
  let symCount: i32 = __ms_sym_count();
  let propPtr: usize = __ms_prop_ptr();
  let propCount: i32 = __ms_prop_count();

  if (entNamePtr == 0 && entNameLen > 0) return 0;

  let hasSymMatch: bool = false;
  if (symPtr != 0 && symCount > 0) {
    for (let i: i32 = 0; i < symCount; i++) {
      let hdr: SymBlockHeader = (symPtr + ((i * 24) as usize)) as SymBlockHeader;
      let entMatch: bool = entNameLen <= 0 || symStrEq(hdr.entPtr, hdr.entLen, entNamePtr, entNameLen);
      if (entMatch && symLitEq(hdr.blkPtr, hdr.blkLen, "equation" as usize)) {
        hasSymMatch = true;
        break;
      }
    }
  }

  let hasPropMatch: bool = false;
  if (!hasSymMatch && propPtr != 0 && propCount > 0) {
    for (let i: i32 = 0; i < propCount; i++) {
      let pr: StaticPropEntry = (propPtr + ((i * 32) as usize)) as StaticPropEntry;
      if (entNameLen <= 0 || symStrEq(pr.entPtr, pr.entLen, entNamePtr, entNameLen)) {
        hasPropMatch = true;
        break;
      }
    }
  }

  if (!hasSymMatch && !hasPropMatch) return 0;

  let mp: usize = daeNew();
  let m: DaeModel = mp as DaeModel;
  m.symPtr = symPtr;
  m.symCount = symCount;
  m.baseDelta = 0;
  m.entNamePtr = entNamePtr;
  m.entNameLen = entNameLen;

  if (symPtr != 0 && symCount > 0) {
    for (let i: i32 = 0; i < symCount; i++) {
      let hdr: SymBlockHeader = (symPtr + ((i * 24) as usize)) as SymBlockHeader;
      let entMatch: bool = entNameLen <= 0 || symStrEq(hdr.entPtr, hdr.entLen, entNamePtr, entNameLen);
      if (entMatch && symLitEq(hdr.blkPtr, hdr.blkLen, "equation" as usize)) {
        lowerSymEqListMode(m, hdr.firstExpr, 0);
      } else if (entMatch && symLitEq(hdr.blkPtr, hdr.blkLen, "initial_equation" as usize)) {
        lowerSymEqListMode(m, hdr.firstExpr, 1);
      }
    }
  }

  let rawVarCount: i32 = m.varCount;
  if (propPtr != 0 && propCount > 0) {
    for (let i: i32 = 0; i < propCount; i++) {
      let pr: StaticPropEntry = (propPtr + ((i * 32) as usize)) as StaticPropEntry;
      let entMatch: bool = entNameLen <= 0 || symStrEq(pr.entPtr, pr.entLen, entNamePtr, entNameLen);
      if (!entMatch) continue;
      let vid: i32 = findVarInRange(m, 0, m.varCount, pr.propPtr, pr.propLen);
      if (vid >= 0) {
        let v: DaeVar = getVar(m, vid);
        v.startVal = pr.defaultVal;
        v.curVal = pr.defaultVal;
        if (v.isState == 0 && rawVarCount > m.eqCount && symPtr != 0 && symCount > 0) {
          let isLhs: bool = false;
          for (let si: i32 = 0; si < symCount; si++) {
            let hdr: SymBlockHeader = (symPtr + ((si * 24) as usize)) as SymBlockHeader;
            let hdrMatch: bool = entNameLen <= 0 || symStrEq(hdr.entPtr, hdr.entLen, entNamePtr, entNameLen);
            if (hdrMatch && symLitEq(hdr.blkPtr, hdr.blkLen, "equation" as usize)) {
              if (symContainsLhs(hdr.firstExpr, 0, pr.propPtr, pr.propLen)) {
                isLhs = true;
                break;
              }
            }
          }
          if (!isLhs) v.isParam = 1;
        }
      } else {
        addVarInternal(m, pr.propPtr, pr.propLen, pr.defaultVal, 1);
      }
    }
  }

  return mp;
}

// ============================================================================
// Mix-and-Match Model Composition (DAE_KIND_COMPOSED)
// ============================================================================

function appendModelInto(dst: DaeModel, src: DaeModel, varOffset: i32): void {
  ensureVarCap(dst, dst.varCount + src.varCount);
  for (let i: i32 = 0; i < src.varCount; i++) {
    let sv: DaeVar = getVar(src, i);
    let dv: DaeVar = getVar(dst, dst.varCount);
    dv.startVal = sv.startVal;
    dv.aliasConst = sv.aliasConst;
    dv.curVal = sv.curVal;
    dv.namePtr = sv.namePtr;
    dv.nameLen = sv.nameLen;
    dv.isParam = sv.isParam;
    dv.isState = sv.isState;
    dv.aliasTo = ALIAS_ACTIVE;
    dv.aliasConst = 0.0;
    dv.activeIdx = -1;
    dst.varCount += 1;
  }

  let exprOffset: i32 = dst.exprCount;
  ensureExprCap(dst, dst.exprCount + src.exprCount);
  for (let i: i32 = 0; i < src.exprCount; i++) {
    let se: DaeExpr = getExpr(src, i);
    let de: DaeExpr = getExpr(dst, dst.exprCount);
    de.val = se.val;
    de.kind = se.kind;
    if (se.kind == EXPR_CUSTOM) {
      de.varId = se.varId;
      let nArgs: i32 = se.right;
      if (nArgs > 0 && src.customArgsPtr != 0) {
        ensureCustomArgCap(dst, dst.customArgCount + nArgs);
        let dstArgOff: i32 = dst.customArgCount;
        let sArgs: ptr<i32> = src.customArgsPtr as ptr<i32>;
        let dArgs: ptr<i32> = dst.customArgsPtr as ptr<i32>;
        for (let ai: i32 = 0; ai < nArgs; ai++) {
          let ae: i32 = sArgs[se.left + ai];
          dArgs[dstArgOff + ai] = ae + exprOffset if ae >= 0 else -1;
        }
        dst.customArgCount += nArgs;
        de.left = dstArgOff;
      } else {
        de.left = -1;
      }
      de.right = nArgs;
    } else {
      de.varId = se.varId + varOffset if se.varId >= 0 else -1;
      de.left = se.left + exprOffset if se.left >= 0 else -1;
      de.right = se.right + exprOffset if se.right >= 0 else -1;
    }
    dst.exprCount += 1;
  }

  ensureEqCap(dst, dst.eqCount + src.eqCount);
  for (let i: i32 = 0; i < src.eqCount; i++) {
    let sq: DaeEq = getEq(src, i);
    let dq: DaeEq = getEq(dst, dst.eqCount);
    dq.isSym = sq.isSym;
    dq.exprId = sq.exprId + exprOffset if sq.exprId >= 0 else -1;
    dq.lhsId = sq.lhsId + exprOffset if sq.lhsId >= 0 else -1;
    dq.rhsId = sq.rhsId + exprOffset if sq.rhsId >= 0 else -1;
    dq.symNodePtr = sq.symNodePtr;
    dq.symDelta = sq.symDelta;
    dq.varOffset = sq.varOffset + varOffset;
    dq.symSubCount = sq.symSubCount;
    dq.eliminated = 0;
    dq.sccId = -1;
    dq.symMapPtr = sq.symMapPtr;
    dq.symMapMask = sq.symMapMask;
    dst.eqCount += 1;
  }
}

export function daeCompose(modelA: usize, modelB: usize): usize {
  if (modelA == 0 && modelB == 0) return 0;
  if (modelA == 0) return modelB;
  if (modelB == 0) return modelA;
  let a: DaeModel = modelA as DaeModel;
  let b: DaeModel = modelB as DaeModel;
  let totalVars: i32 = a.varCount + b.varCount;
  let totalExprs: i32 = a.exprCount + b.exprCount + 32;
  let totalEqs: i32 = a.eqCount + b.eqCount + 16;
  let cp: usize = allocModel(DAE_KIND_COMPOSED, totalVars + 16, totalExprs, totalEqs);
  let c: DaeModel = cp as DaeModel;
  c.subModelA = modelA;
  c.subModelB = modelB;
  c.subOffsetB = a.varCount;
  appendModelInto(c, a, 0);
  appendModelInto(c, b, a.varCount);
  return cp;
}

// ============================================================================
// Alias Resolution, Structural Simplification, Pantelides & BLT Tarjan SCC
// ============================================================================

export function resolveSymNodeVar(m: DaeModel, eq: DaeEq, relAddr: usize): i32 {
  let localId: i32 = symMapGet(eq.symMapPtr, eq.symMapMask, relAddr);
  if (localId >= 0) return localId + eq.varOffset;
  let n: SymNode = relAddr as SymNode;
  if (n.kind == NK_IDENT) {
    let endIdx: i32 = eq.varOffset + eq.symSubCount if eq.symSubCount > 0 else m.varCount;
    let vid: i32 = findVarInRange(m, eq.varOffset, endIdx, reloc(n.namePtr, eq.symDelta), n.nameLen);
    if (vid >= 0) return vid;
    return findVarInRange(m, 0, m.varCount, reloc(n.namePtr, eq.symDelta), n.nameLen);
  }
  if (n.kind == NK_MEMBER) {
    let mark: usize = stdArenaMark();
    let buf: usize = stdAlloc(256);
    let len: i32 = flattenMemberName(relAddr, eq.symDelta, buf, 0);
    let endIdx: i32 = eq.varOffset + eq.symSubCount if eq.symSubCount > 0 else m.varCount;
    let vid: i32 = findVarInRange(m, eq.varOffset, endIdx, buf, len);
    if (vid < 0) vid = findVarInRange(m, 0, m.varCount, buf, len);
    stdArenaReset(mark);
    return vid;
  }
  return -1;
}

function isConstDynExpr(m: DaeModel, exprId: i32, outVal: ptr<f64>): bool {
  if (exprId < 0) return false;
  let e: DaeExpr = getExpr(m, exprId);
  if (e.kind == EXPR_CONST) {
    outVal[0] = e.val;
    return true;
  }
  if (e.kind == EXPR_VAR) {
    let rv: i32 = resolveRootVar(m, e.varId);
    if (rv < 0) return false;
    let v: DaeVar = getVar(m, rv);
    if (v.isParam != 0) {
      outVal[0] = v.startVal;
      return true;
    }
    if (v.aliasTo == ALIAS_CONST) {
      outVal[0] = v.aliasConst;
      return true;
    }
    return false;
  }
  if (e.kind == EXPR_DER) return false;
  if (e.kind == EXPR_NEG) {
    if (!isConstDynExpr(m, e.left, outVal)) return false;
    outVal[0] = -outVal[0];
    return true;
  }
  if (e.kind == EXPR_CUSTOM) {
    if (gCustomOpsPtr == 0 || e.varId < 0 || e.varId >= gCustomOpCount) return false;
    let nArgs: i32 = e.right;
    if (nArgs <= 0 || nArgs > MAX_CUSTOM_ARITY || m.customArgsPtr == 0) return false;
    let mark: usize = stdArenaMark();
    let argVals: ptr<f64> = stdAlloc(nArgs * 8) as ptr<f64>;
    let argsIds: ptr<i32> = m.customArgsPtr as ptr<i32>;
    for (let i: i32 = 0; i < nArgs; i++) {
      if (!isConstDynExpr(m, argsIds[e.left + i], outVal)) {
        stdArenaReset(mark);
        return false;
      }
      argVals[i] = outVal[0];
    }
    outVal[0] = evalCustomOp(e.varId, argVals, nArgs, 0 as ptr<f64>);
    stdArenaReset(mark);
    return true;
  }
  let lv: f64 = 0.0;
  if (!isConstDynExpr(m, e.left, outVal)) return false;
  lv = outVal[0];
  if (!isConstDynExpr(m, e.right, outVal)) return false;
  let rv: f64 = outVal[0];
  if (e.kind == EXPR_ADD) { outVal[0] = lv + rv; return true; }
  if (e.kind == EXPR_SUB) { outVal[0] = lv - rv; return true; }
  if (e.kind == EXPR_MUL) { outVal[0] = lv * rv; return true; }
  if (e.kind == EXPR_DIV && rv != 0.0) { outVal[0] = lv / rv; return true; }
  if (e.kind == EXPR_POW) { outVal[0] = evalPowF64(lv, rv); return true; }
  return false;
}

function matchDynSimpleVar(m: DaeModel, exprId: i32, outSign: ptr<i32>): i32 {
  if (exprId < 0) return -1;
  let e: DaeExpr = getExpr(m, exprId);
  if (e.kind == EXPR_VAR) {
    let rv: i32 = resolveRootVar(m, e.varId);
    if (rv < 0) return -1;
    let v: DaeVar = getVar(m, rv);
    if (v.isParam != 0 || v.aliasTo == ALIAS_CONST) return -1;
    outSign[0] = 1;
    return rv;
  }
  if (e.kind == EXPR_NEG) {
    let inner: i32 = matchDynSimpleVar(m, e.left, outSign);
    if (inner >= 0) outSign[0] = -outSign[0];
    return inner;
  }
  return -1;
}

function bindVarConst(m: DaeModel, varId: i32, val: f64): bool {
  let rv: i32 = resolveRootVar(m, varId);
  if (rv < 0) return false;
  let v: DaeVar = getVar(m, rv);
  if (v.isParam != 0 || v.variability != DAE_VAR_CONTINUOUS || v.isState != 0) return false;
  if (v.aliasTo == ALIAS_CONST) {
    return daeAbs(v.aliasConst - val) < 1.0e-12;
  }
  v.aliasTo = ALIAS_CONST;
  v.aliasConst = val;
  v.startVal = val;
  v.curVal = val;
  return true;
}

function bindVarAlias(m: DaeModel, varA: i32, varB: i32): bool {
  let ra: i32 = resolveRootVar(m, varA);
  let rb: i32 = resolveRootVar(m, varB);
  if (ra < 0 || rb < 0) return false;
  if (ra == rb) return true;
  let va: DaeVar = getVar(m, ra);
  let vb: DaeVar = getVar(m, rb);
  if (va.isParam != 0 || vb.isParam != 0 || va.variability != DAE_VAR_CONTINUOUS || vb.variability != DAE_VAR_CONTINUOUS) return false;
  if (va.isState != 0 && vb.isState != 0) return false;
  if (va.isState == 0) {
    if (vb.startVal == 0.0 && va.startVal != 0.0) {
      vb.startVal = va.startVal;
      vb.curVal = va.startVal;
      vb.preVal = va.startVal;
    }
    va.aliasTo = rb;
    return true;
  }
  if (va.startVal == 0.0 && vb.startVal != 0.0) {
    va.startVal = vb.startVal;
    va.curVal = vb.startVal;
    va.preVal = vb.startVal;
  }
  vb.aliasTo = ra;
  return true;
}

function trySimplifyDynPair(m: DaeModel, lhs: i32, rhs: i32, tmpF: ptr<f64>, tmpI: ptr<i32>): bool {
  let s1: i32 = 0;
  let s2: i32 = 0;
  if (isConstDynExpr(m, rhs, tmpF)) {
    let c: f64 = tmpF[0];
    if (isConstDynExpr(m, lhs, tmpF)) {
      return daeAbs(tmpF[0] - c) < 1.0e-12;
    }
    let v1: i32 = matchDynSimpleVar(m, lhs, tmpI);
    if (v1 >= 0) {
      return bindVarConst(m, v1, c if tmpI[0] > 0 else -c);
    }
    if (c == 0.0 && lhs >= 0) {
      let le: DaeExpr = getExpr(m, lhs);
      if (le.kind == EXPR_SUB) {
        return trySimplifyDynPair(m, le.left, le.right, tmpF, tmpI);
      }
      if (le.kind == EXPR_ADD) {
        if (isConstDynExpr(m, le.right, tmpF)) {
          let k: f64 = tmpF[0];
          let lv: i32 = matchDynSimpleVar(m, le.left, tmpI);
          if (lv >= 0) return bindVarConst(m, lv, -k if tmpI[0] > 0 else k);
        }
        if (isConstDynExpr(m, le.left, tmpF)) {
          let k: f64 = tmpF[0];
          let rv: i32 = matchDynSimpleVar(m, le.right, tmpI);
          if (rv >= 0) return bindVarConst(m, rv, -k if tmpI[0] > 0 else k);
        }
        let va: i32 = matchDynSimpleVar(m, le.left, tmpI);
        s1 = tmpI[0];
        let vb: i32 = matchDynSimpleVar(m, le.right, tmpI);
        s2 = tmpI[0];
        if (va >= 0 && vb >= 0 && s1 == -s2) {
          return bindVarAlias(m, va, vb);
        }
      }
    }
    return false;
  }
  if (isConstDynExpr(m, lhs, tmpF)) {
    return trySimplifyDynPair(m, rhs, lhs, tmpF, tmpI);
  }
  let va: i32 = matchDynSimpleVar(m, lhs, tmpI);
  s1 = tmpI[0];
  let vb: i32 = matchDynSimpleVar(m, rhs, tmpI);
  s2 = tmpI[0];
  if (va >= 0 && vb >= 0 && s1 == s2) {
    return bindVarAlias(m, va, vb);
  }
  return false;
}

function isConstSymExpr(m: DaeModel, eq: DaeEq, nodePtr: usize, outVal: ptr<f64>): bool {
  if (nodePtr == 0) return false;
  let relAddr: usize = reloc(nodePtr, eq.symDelta);
  let n: SymNode = relAddr as SymNode;
  if (n.kind == NK_FLOAT) { outVal[0] = n.floatVal; return true; }
  if (n.kind == NK_INT) { outVal[0] = n.intVal as f64; return true; }
  if (n.kind == NK_IDENT || n.kind == NK_MEMBER) {
    let vid: i32 = resolveSymNodeVar(m, eq, relAddr);
    let rv: i32 = resolveRootVar(m, vid);
    if (rv < 0) return false;
    let v: DaeVar = getVar(m, rv);
    if (v.isParam != 0) { outVal[0] = v.startVal; return true; }
    if (v.aliasTo == ALIAS_CONST) { outVal[0] = v.aliasConst; return true; }
    return false;
  }
  if (n.kind == NK_UNARY) {
    if (!isConstSymExpr(m, eq, n.leftPtr, outVal)) return false;
    if (n.op == TK_MINUS) outVal[0] = -outVal[0];
    return true;
  }
  if (n.kind == NK_BINARY) {
    if (!isConstSymExpr(m, eq, n.leftPtr, outVal)) return false;
    let lv: f64 = outVal[0];
    if (!isConstSymExpr(m, eq, n.rightPtr, outVal)) return false;
    let rv: f64 = outVal[0];
    if (n.op == TK_PLUS) { outVal[0] = lv + rv; return true; }
    if (n.op == TK_MINUS) { outVal[0] = lv - rv; return true; }
    if (n.op == TK_STAR) { outVal[0] = lv * rv; return true; }
    if (n.op == TK_SLASH && rv != 0.0) { outVal[0] = lv / rv; return true; }
  }
  return false;
}

function matchSymSimpleVar(m: DaeModel, eq: DaeEq, nodePtr: usize, outSign: ptr<i32>): i32 {
  if (nodePtr == 0) return -1;
  let relAddr: usize = reloc(nodePtr, eq.symDelta);
  let n: SymNode = relAddr as SymNode;
  if (n.kind == NK_IDENT || n.kind == NK_MEMBER) {
    let vid: i32 = resolveSymNodeVar(m, eq, relAddr);
    let rv: i32 = resolveRootVar(m, vid);
    if (rv < 0) return -1;
    let v: DaeVar = getVar(m, rv);
    if (v.isParam != 0 || v.aliasTo == ALIAS_CONST) return -1;
    outSign[0] = 1;
    return rv;
  }
  if (n.kind == NK_UNARY && (n.op == TK_MINUS || n.op == TK_PLUS)) {
    let inner: i32 = matchSymSimpleVar(m, eq, n.leftPtr, outSign);
    if (inner >= 0 && n.op == TK_MINUS) outSign[0] = -outSign[0];
    return inner;
  }
  return -1;
}

function trySimplifySymPair(
  m: DaeModel,
  eq: DaeEq,
  lhsPtr: usize,
  rhsPtr: usize,
  tmpF: ptr<f64>,
  tmpI: ptr<i32>
): bool {
  let s1: i32 = 0;
  let s2: i32 = 0;
  if (isConstSymExpr(m, eq, rhsPtr, tmpF)) {
    let c: f64 = tmpF[0];
    let v1: i32 = matchSymSimpleVar(m, eq, lhsPtr, tmpI);
    if (v1 >= 0) {
      return bindVarConst(m, v1, c if tmpI[0] > 0 else -c);
    }
    if (c == 0.0 && lhsPtr != 0) {
      let ln: SymNode = reloc(lhsPtr, eq.symDelta) as SymNode;
      if (ln.kind == NK_BINARY && ln.op == TK_MINUS) {
        return trySimplifySymPair(m, eq, ln.leftPtr, ln.rightPtr, tmpF, tmpI);
      }
      if (ln.kind == NK_BINARY && ln.op == TK_PLUS) {
        if (isConstSymExpr(m, eq, ln.rightPtr, tmpF)) {
          let k: f64 = tmpF[0];
          let lv: i32 = matchSymSimpleVar(m, eq, ln.leftPtr, tmpI);
          if (lv >= 0) return bindVarConst(m, lv, -k if tmpI[0] > 0 else k);
        }
        if (isConstSymExpr(m, eq, ln.leftPtr, tmpF)) {
          let k: f64 = tmpF[0];
          let rv: i32 = matchSymSimpleVar(m, eq, ln.rightPtr, tmpI);
          if (rv >= 0) return bindVarConst(m, rv, -k if tmpI[0] > 0 else k);
        }
        let va: i32 = matchSymSimpleVar(m, eq, ln.leftPtr, tmpI);
        s1 = tmpI[0];
        let vb: i32 = matchSymSimpleVar(m, eq, ln.rightPtr, tmpI);
        s2 = tmpI[0];
        if (va >= 0 && vb >= 0 && s1 == -s2) {
          return bindVarAlias(m, va, vb);
        }
      }
    }
    return false;
  }
  if (isConstSymExpr(m, eq, lhsPtr, tmpF)) {
    return trySimplifySymPair(m, eq, rhsPtr, lhsPtr, tmpF, tmpI);
  }
  let va: i32 = matchSymSimpleVar(m, eq, lhsPtr, tmpI);
  s1 = tmpI[0];
  let vb: i32 = matchSymSimpleVar(m, eq, rhsPtr, tmpI);
  s2 = tmpI[0];
  if (va >= 0 && vb >= 0 && s1 == s2) {
    return bindVarAlias(m, va, vb);
  }
  return false;
}

function collectDynIncidence(
  m: DaeModel,
  exprId: i32,
  eqRow: i32,
  pg: usize,
  derNodeOf: ptr<i32>,
  eqTouchMask: ptr<i32>
): void {
  if (exprId < 0) return;
  let e: DaeExpr = getExpr(m, exprId);
  if (e.kind == EXPR_CONST || e.kind == EXPR_TIME || e.kind == EXPR_PRE || e.kind == EXPR_CHANGE || e.kind == EXPR_INITIAL || e.kind == EXPR_TERMINAL) return;
  if (e.kind == EXPR_IF) {
    collectDynIncidence(m, e.varId, eqRow, pg, derNodeOf, eqTouchMask);
    collectDynIncidence(m, e.left, eqRow, pg, derNodeOf, eqTouchMask);
    collectDynIncidence(m, e.right, eqRow, pg, derNodeOf, eqTouchMask);
    return;
  }
  if (e.kind == EXPR_VAR) {
    let rv: i32 = resolveRootVar(m, e.varId);
    if (rv < 0) return;
    let v: DaeVar = getVar(m, rv);
    if (v.activeIdx >= 0) {
      pantelidesAddIncidence(pg, eqRow, v.activeIdx);
      eqTouchMask[v.activeIdx] = 1;
    }
    return;
  }
  if (e.kind == EXPR_DER) {
    let rv: i32 = resolveRootVar(m, e.varId);
    if (rv < 0) return;
    let v: DaeVar = getVar(m, rv);
    if (v.activeIdx >= 0) {
      let dn: i32 = derNodeOf[v.activeIdx];
      if (dn >= 0) pantelidesAddIncidence(pg, eqRow, dn);
      pantelidesAddIncidence(pg, eqRow, v.activeIdx);
      eqTouchMask[v.activeIdx] = 1;
    }
    return;
  }
  if (e.kind == EXPR_CUSTOM) {
    let nArgs: i32 = e.right;
    if (nArgs > 0 && m.customArgsPtr != 0) {
      let argIds: ptr<i32> = m.customArgsPtr as ptr<i32>;
      for (let i: i32 = 0; i < nArgs; i++) {
        collectDynIncidence(m, argIds[e.left + i], eqRow, pg, derNodeOf, eqTouchMask);
      }
    }
    return;
  }
  collectDynIncidence(m, e.left, eqRow, pg, derNodeOf, eqTouchMask);
  collectDynIncidence(m, e.right, eqRow, pg, derNodeOf, eqTouchMask);
}

function collectSymIncidence(
  m: DaeModel,
  eq: DaeEq,
  nodePtr: usize,
  inDer: bool,
  eqRow: i32,
  pg: usize,
  derNodeOf: ptr<i32>,
  eqTouchMask: ptr<i32>
): void {
  if (nodePtr == 0) return;
  let relAddr: usize = reloc(nodePtr, eq.symDelta);
  let n: SymNode = relAddr as SymNode;
  if (n.kind == NK_IDENT || n.kind == NK_MEMBER) {
    let vid: i32 = resolveSymNodeVar(m, eq, relAddr);
    let rv: i32 = resolveRootVar(m, vid);
    if (rv < 0) return;
    let v: DaeVar = getVar(m, rv);
    if (v.activeIdx >= 0) {
      if (inDer) {
        let dn: i32 = derNodeOf[v.activeIdx];
        if (dn >= 0) pantelidesAddIncidence(pg, eqRow, dn);
      }
      pantelidesAddIncidence(pg, eqRow, v.activeIdx);
      eqTouchMask[v.activeIdx] = 1;
    }
    return;
  }
  if (n.kind == NK_CALL) {
    if (symLitEq(reloc(n.namePtr, eq.symDelta), n.nameLen, "der" as usize)) {
      collectSymIncidence(m, eq, n.leftPtr, true, eqRow, pg, derNodeOf, eqTouchMask);
      return;
    }
    let curArg: usize = n.leftPtr;
    while (curArg != 0) {
      collectSymIncidence(m, eq, curArg, inDer, eqRow, pg, derNodeOf, eqTouchMask);
      curArg = (reloc(curArg, eq.symDelta) as SymNode).nextPtr;
    }
    return;
  }
  collectSymIncidence(m, eq, n.leftPtr, inDer, eqRow, pg, derNodeOf, eqTouchMask);
  collectSymIncidence(m, eq, n.rightPtr, inDer, eqRow, pg, derNodeOf, eqTouchMask);
}

function isDynConstVal(m: DaeModel, exprId: i32, val: f64): bool {
  if (exprId < 0) return false;
  let e: DaeExpr = getExpr(m, exprId);
  return e.kind == EXPR_CONST && e.val == val;
}

function foldDynNeg(m: DaeModel, x: i32): i32 {
  if (x < 0) return addExprInternal(m, EXPR_CONST, -1, -1, -1, 0.0);
  let e: DaeExpr = getExpr(m, x);
  if (e.kind == EXPR_CONST) return addExprInternal(m, EXPR_CONST, -1, -1, -1, -e.val);
  if (e.kind == EXPR_NEG) return e.left;
  return addExprInternal(m, EXPR_NEG, -1, x, -1, 0.0);
}

function foldDynAdd(m: DaeModel, l: i32, r: i32): i32 {
  if (isDynConstVal(m, l, 0.0)) return r;
  if (isDynConstVal(m, r, 0.0)) return l;
  let le: DaeExpr = getExpr(m, l);
  let re: DaeExpr = getExpr(m, r);
  if (le.kind == EXPR_CONST && re.kind == EXPR_CONST) {
    return addExprInternal(m, EXPR_CONST, -1, -1, -1, le.val + re.val);
  }
  return addExprInternal(m, EXPR_ADD, -1, l, r, 0.0);
}

function foldDynSub(m: DaeModel, l: i32, r: i32): i32 {
  if (isDynConstVal(m, r, 0.0)) return l;
  if (isDynConstVal(m, l, 0.0)) return foldDynNeg(m, r);
  let le: DaeExpr = getExpr(m, l);
  let re: DaeExpr = getExpr(m, r);
  if (le.kind == EXPR_CONST && re.kind == EXPR_CONST) {
    return addExprInternal(m, EXPR_CONST, -1, -1, -1, le.val - re.val);
  }
  return addExprInternal(m, EXPR_SUB, -1, l, r, 0.0);
}

function foldDynMul(m: DaeModel, l: i32, r: i32): i32 {
  if (isDynConstVal(m, l, 0.0) || isDynConstVal(m, r, 0.0)) {
    return addExprInternal(m, EXPR_CONST, -1, -1, -1, 0.0);
  }
  if (isDynConstVal(m, l, 1.0)) return r;
  if (isDynConstVal(m, r, 1.0)) return l;
  let le: DaeExpr = getExpr(m, l);
  let re: DaeExpr = getExpr(m, r);
  if (le.kind == EXPR_CONST && re.kind == EXPR_CONST) {
    return addExprInternal(m, EXPR_CONST, -1, -1, -1, le.val * re.val);
  }
  return addExprInternal(m, EXPR_MUL, -1, l, r, 0.0);
}

function foldDynDiv(m: DaeModel, l: i32, r: i32): i32 {
  if (isDynConstVal(m, l, 0.0)) return addExprInternal(m, EXPR_CONST, -1, -1, -1, 0.0);
  if (isDynConstVal(m, r, 1.0)) return l;
  return addExprInternal(m, EXPR_DIV, -1, l, r, 0.0);
}

function normalizeOrderExpr(m: DaeModel, exprId: i32): i32 {
  if (exprId < 0) return addExprInternal(m, EXPR_CONST, -1, -1, -1, 0.0);
  let e: DaeExpr = getExpr(m, exprId);
  if (e.kind == EXPR_VAR) {
    let rv: i32 = resolveRootVar(m, e.varId);
    if (rv < 0) return addExprInternal(m, EXPR_CONST, -1, -1, -1, 0.0);
    let v: DaeVar = getVar(m, rv);
    if (v.aliasTo == ALIAS_CONST) return addExprInternal(m, EXPR_CONST, -1, -1, -1, v.aliasConst);
    return addExprInternal(m, EXPR_VAR, rv, -1, -1, 0.0);
  }
  if (e.kind == EXPR_DER) {
    let rv: i32 = resolveRootVar(m, e.varId);
    if (rv < 0) return addExprInternal(m, EXPR_CONST, -1, -1, -1, 0.0);
    let ord: i32 = e.left if e.left > 1 else 1;
    return addExprInternal(m, EXPR_DER, rv, ord, -1, 0.0);
  }
  if (e.kind == EXPR_NEG) return foldDynNeg(m, normalizeOrderExpr(m, e.left));
  if (e.kind == EXPR_ADD) return foldDynAdd(m, normalizeOrderExpr(m, e.left), normalizeOrderExpr(m, e.right));
  if (e.kind == EXPR_SUB) return foldDynSub(m, normalizeOrderExpr(m, e.left), normalizeOrderExpr(m, e.right));
  if (e.kind == EXPR_MUL) return foldDynMul(m, normalizeOrderExpr(m, e.left), normalizeOrderExpr(m, e.right));
  if (e.kind == EXPR_DIV) return foldDynDiv(m, normalizeOrderExpr(m, e.left), normalizeOrderExpr(m, e.right));
  if (e.kind == EXPR_POW) return addExprInternal(m, EXPR_POW, -1, normalizeOrderExpr(m, e.left), normalizeOrderExpr(m, e.right), 0.0);
  return exprId;
}

function diffOrderExprTime(m: DaeModel, exprId: i32): i32 {
  if (exprId < 0) return addExprInternal(m, EXPR_CONST, -1, -1, -1, 0.0);
  let e: DaeExpr = getExpr(m, exprId);
  if (e.kind == EXPR_CONST || e.kind == EXPR_PRE || e.kind == EXPR_INITIAL || e.kind == EXPR_TERMINAL) {
    return addExprInternal(m, EXPR_CONST, -1, -1, -1, 0.0);
  }
  if (e.kind == EXPR_TIME) {
    return addExprInternal(m, EXPR_CONST, -1, -1, -1, 1.0);
  }
  if (e.kind == EXPR_VAR) {
    let rv: i32 = resolveRootVar(m, e.varId);
    if (rv < 0) return addExprInternal(m, EXPR_CONST, -1, -1, -1, 0.0);
    let v: DaeVar = getVar(m, rv);
    if (v.isParam != 0 || v.variability != DAE_VAR_CONTINUOUS || v.aliasTo == ALIAS_CONST) {
      return addExprInternal(m, EXPR_CONST, -1, -1, -1, 0.0);
    }
    return addExprInternal(m, EXPR_DER, rv, 1, -1, 0.0);
  }
  if (e.kind == EXPR_DER) {
    let rv: i32 = resolveRootVar(m, e.varId);
    if (rv < 0) return addExprInternal(m, EXPR_CONST, -1, -1, -1, 0.0);
    let ord: i32 = e.left if e.left > 1 else 1;
    return addExprInternal(m, EXPR_DER, rv, ord + 1, -1, 0.0);
  }
  if (e.kind == EXPR_NEG) {
    return foldDynNeg(m, diffOrderExprTime(m, e.left));
  }
  if (e.kind == EXPR_ADD) {
    return foldDynAdd(m, diffOrderExprTime(m, e.left), diffOrderExprTime(m, e.right));
  }
  if (e.kind == EXPR_SUB) {
    return foldDynSub(m, diffOrderExprTime(m, e.left), diffOrderExprTime(m, e.right));
  }
  if (e.kind == EXPR_MUL) {
    let du: i32 = diffOrderExprTime(m, e.left);
    let dv: i32 = diffOrderExprTime(m, e.right);
    return foldDynAdd(m, foldDynMul(m, du, e.right), foldDynMul(m, e.left, dv));
  }
  if (e.kind == EXPR_DIV) {
    let du: i32 = diffOrderExprTime(m, e.left);
    let dv: i32 = diffOrderExprTime(m, e.right);
    let num: i32 = foldDynSub(m, foldDynMul(m, du, e.right), foldDynMul(m, e.left, dv));
    let den: i32 = foldDynMul(m, e.right, e.right);
    return foldDynDiv(m, num, den);
  }
  if (e.kind == EXPR_POW) {
    let re: DaeExpr = getExpr(m, e.right);
    if (re.kind == EXPR_CONST) {
      let c: f64 = re.val;
      if (c == 0.0) return addExprInternal(m, EXPR_CONST, -1, -1, -1, 0.0);
      let du: i32 = diffOrderExprTime(m, e.left);
      if (c == 1.0) return du;
      let cExpr: i32 = addExprInternal(m, EXPR_CONST, -1, -1, -1, c);
      let pExpr: i32 = e.left if c == 2.0 else addExprInternal(m, EXPR_POW, -1, e.left, addExprInternal(m, EXPR_CONST, -1, -1, -1, c - 1.0), 0.0);
      return foldDynMul(m, foldDynMul(m, cExpr, pExpr), du);
    }
  }
  if (e.kind == EXPR_CUSTOM && e.right == 1 && m.customArgsPtr != 0) {
    let argId: i32 = (m.customArgsPtr as ptr<i32>)[e.left];
    let da: i32 = diffOrderExprTime(m, argId);
    if (isDynConstVal(m, da, 0.0)) return da;
    let op: DaeCustomOp = getCustomOp(e.varId);
    if (op.evalCallbackId == CUSTOM_OP_SIN) {
      let cosId: i32 = daeFindCustomOp("cos" as usize, 3);
      if (cosId < 0) cosId = daeRegisterCustomOp("cos" as usize, 3, 1, CUSTOM_OP_COS, 0, 0, 0.0);
      return foldDynMul(m, daeExprCustom1(m as usize, cosId, argId), da);
    }
    if (op.evalCallbackId == CUSTOM_OP_COS) {
      let sinId: i32 = daeFindCustomOp("sin" as usize, 3);
      if (sinId < 0) sinId = daeRegisterCustomOp("sin" as usize, 3, 1, CUSTOM_OP_SIN, 0, 0, 0.0);
      return foldDynMul(m, foldDynNeg(m, daeExprCustom1(m as usize, sinId, argId)), da);
    }
    if (op.evalCallbackId == CUSTOM_OP_EXP) {
      return foldDynMul(m, exprId, da);
    }
  }
  return addExprInternal(m, EXPR_CONST, -1, -1, -1, 0.0);
}

function evalOrderExprDual(
  m: DaeModel,
  exprId: i32,
  seedBaseU: i32,
  seedOrd: i32,
  slot: ptr<f64>
): void {
  if (exprId < 0) {
    slot[0] = 0.0;
    slot[1] = 0.0;
    return;
  }
  let e: DaeExpr = getExpr(m, exprId);
  if (e.kind == EXPR_CONST) {
    slot[0] = e.val;
    slot[1] = 0.0;
    return;
  }
  if (e.kind == EXPR_TIME || e.kind == EXPR_INITIAL || e.kind == EXPR_TERMINAL) {
    slot[0] = 0.0;
    slot[1] = 0.0;
    return;
  }
  if (e.kind == EXPR_VAR) {
    let rv: i32 = resolveRootVar(m, e.varId);
    if (rv < 0) {
      slot[0] = 0.0;
      slot[1] = 0.0;
      return;
    }
    let v: DaeVar = getVar(m, rv);
    if (v.isParam != 0 || v.variability != DAE_VAR_CONTINUOUS || v.aliasTo == ALIAS_CONST) {
      slot[0] = v.aliasConst if v.aliasTo == ALIAS_CONST else v.startVal;
      slot[1] = 0.0;
      return;
    }
    slot[0] = v.startVal;
    slot[1] = 1.0 if (v.activeIdx == seedBaseU && seedOrd == 0) else 0.0;
    return;
  }
  if (e.kind == EXPR_DER) {
    let rv: i32 = resolveRootVar(m, e.varId);
    let ord: i32 = e.left if e.left > 1 else 1;
    slot[0] = 0.0;
    if (rv >= 0 && getVar(m, rv).activeIdx == seedBaseU && ord == seedOrd) {
      slot[1] = 1.0;
    } else {
      slot[1] = 0.0;
    }
    return;
  }
  if (e.kind == EXPR_NEG) {
    evalOrderExprDual(m, e.left, seedBaseU, seedOrd, slot);
    slot[0] = -slot[0];
    slot[1] = -slot[1];
    return;
  }
  if (e.kind == EXPR_CUSTOM) {
    let nArgs: i32 = e.right;
    if (nArgs <= 0 || nArgs > MAX_CUSTOM_ARITY || m.customArgsPtr == 0) {
      slot[0] = 0.0;
      slot[1] = 0.0;
      return;
    }
    let mark: usize = stdArenaMark();
    let argVals: ptr<f64> = stdAlloc(nArgs * 8) as ptr<f64>;
    let argDers: ptr<f64> = stdAlloc(nArgs * 8) as ptr<f64>;
    let partials: ptr<f64> = stdAlloc(nArgs * 8) as ptr<f64>;
    let argIds: ptr<i32> = m.customArgsPtr as ptr<i32>;
    for (let i: i32 = 0; i < nArgs; i++) {
      evalOrderExprDual(m, argIds[e.left + i], seedBaseU, seedOrd, slot);
      argVals[i] = slot[0];
      argDers[i] = slot[1];
    }
    let val: f64 = evalCustomOp(e.varId, argVals, nArgs, partials);
    let derAcc: f64 = 0.0;
    for (let i: i32 = 0; i < nArgs; i++) derAcc += partials[i] * argDers[i];
    stdArenaReset(mark);
    slot[0] = val;
    slot[1] = derAcc;
    return;
  }
  evalOrderExprDual(m, e.left, seedBaseU, seedOrd, slot);
  let lv: f64 = slot[0];
  let ld: f64 = slot[1];
  evalOrderExprDual(m, e.right, seedBaseU, seedOrd, slot);
  let rv: f64 = slot[0];
  let rd: f64 = slot[1];
  if (e.kind == EXPR_ADD) {
    slot[0] = lv + rv;
    slot[1] = ld + rd;
  } else if (e.kind == EXPR_SUB) {
    slot[0] = lv - rv;
    slot[1] = ld - rd;
  } else if (e.kind == EXPR_MUL) {
    slot[0] = lv * rv;
    slot[1] = ld * rv + lv * rd;
  } else if (e.kind == EXPR_DIV) {
    slot[0] = lv / rv if rv != 0.0 else 0.0;
    slot[1] = (ld * rv - lv * rd) / (rv * rv) if rv != 0.0 else 0.0;
  } else if (e.kind == EXPR_POW) {
    let ei: i32 = rv as i32;
    if ((ei as f64) == rv && ei >= 0 && ei <= 16) {
      slot[0] = powConstF64(lv, ei);
      slot[1] = 0.0 if ei == 0 else (ei as f64) * powConstF64(lv, ei - 1) * ld;
    } else {
      slot[0] = 0.0;
      slot[1] = 0.0;
    }
  } else {
    slot[0] = 0.0;
    slot[1] = 0.0;
  }
}

struct PantelidesIdxState {
  nVars: i32;
  maxPVars: i32;
  pVarCount: i32;
  pvBase: ptr<i32>;
  pvOrder: ptr<i32>;
  pvDer: ptr<i32>;
  pvParent: ptr<i32>;
  pAssign: ptr<i32>;
  maxPEqs: i32;
  pEqCount: i32;
  peExpr: ptr<i32>;
  peLevel: ptr<i32>;
  peDer: ptr<i32>;
  eqTouch: ptr<i32>;
}

function getOrCreatePVarNode(st: PantelidesIdxState, u: i32, ord: i32): i32 {
  if (u < 0 || u >= st.nVars || ord < 0 || ord > 8) return -1;
  let cur: i32 = u;
  let curOrd: i32 = 0;
  while (curOrd < ord) {
    let nxt: i32 = st.pvDer[cur];
    if (nxt < 0) {
      if (st.pVarCount >= st.maxPVars) return -1;
      nxt = st.pVarCount;
      st.pVarCount += 1;
      st.pvBase[nxt] = u;
      st.pvOrder[nxt] = curOrd + 1;
      st.pvDer[nxt] = -1;
      st.pvParent[nxt] = cur;
      st.pAssign[nxt] = -1;
      st.pvDer[cur] = nxt;
    }
    cur = nxt;
    curOrd += 1;
  }
  return cur;
}

function markPEqIncidence(
  m: DaeModel,
  st: PantelidesIdxState,
  exprId: i32,
  peIdx: i32
): void {
  if (exprId < 0) return;
  let e: DaeExpr = getExpr(m, exprId);
  if (e.kind == EXPR_CONST || e.kind == EXPR_TIME || e.kind == EXPR_PRE || e.kind == EXPR_INITIAL || e.kind == EXPR_TERMINAL) return;
  if (e.kind == EXPR_VAR) {
    let rv: i32 = resolveRootVar(m, e.varId);
    if (rv < 0) return;
    let v: DaeVar = getVar(m, rv);
    if (v.activeIdx >= 0) {
      let pv: i32 = getOrCreatePVarNode(st, v.activeIdx, 0);
      if (pv >= 0) st.eqTouch[peIdx * st.maxPVars + pv] = 1;
    }
    return;
  }
  if (e.kind == EXPR_DER) {
    let rv: i32 = resolveRootVar(m, e.varId);
    if (rv < 0) return;
    let v: DaeVar = getVar(m, rv);
    if (v.activeIdx >= 0) {
      let ord: i32 = e.left if e.left > 1 else 1;
      let pv: i32 = getOrCreatePVarNode(st, v.activeIdx, ord);
      if (pv >= 0) st.eqTouch[peIdx * st.maxPVars + pv] = 1;
      let p0: i32 = getOrCreatePVarNode(st, v.activeIdx, 0);
      if (p0 >= 0) st.eqTouch[peIdx * st.maxPVars + p0] = 1;
    }
    return;
  }
  if (e.kind == EXPR_CUSTOM) {
    let nArgs: i32 = e.right;
    if (nArgs > 0 && m.customArgsPtr != 0) {
      let argIds: ptr<i32> = m.customArgsPtr as ptr<i32>;
      for (let i: i32 = 0; i < nArgs; i++) {
        markPEqIncidence(m, st, argIds[e.left + i], peIdx);
      }
    }
    return;
  }
  if (e.kind == EXPR_IF) markPEqIncidence(m, st, e.varId, peIdx);
  markPEqIncidence(m, st, e.left, peIdx);
  markPEqIncidence(m, st, e.right, peIdx);
}

function pIdxAugment(
  st: PantelidesIdxState,
  peIdx: i32,
  visEq: ptr<i32>,
  visVar: ptr<i32>
): bool {
  if (visEq[peIdx] != 0) return false;
  visEq[peIdx] = 1;
  let rowOff: i32 = peIdx * st.maxPVars;
  for (let p: i32 = 0; p < st.pVarCount; p++) {
    if (st.eqTouch[rowOff + p] != 0 && st.pvDer[p] < 0) {
      if (st.pAssign[p] < 0) {
        st.pAssign[p] = peIdx;
        return true;
      }
    }
  }
  for (let p: i32 = 0; p < st.pVarCount; p++) {
    if (st.eqTouch[rowOff + p] != 0 && st.pvDer[p] < 0 && visVar[p] == 0) {
      visVar[p] = 1;
      let prevEq: i32 = st.pAssign[p];
      if (prevEq < 0 || pIdxAugment(st, prevEq, visEq, visVar)) {
        st.pAssign[p] = peIdx;
        return true;
      }
    }
  }
  return false;
}

function ddAugmentLimit(
  nEqs: i32,
  nCands: i32,
  candLimit: i32,
  eqIdx: i32,
  adj: ptr<i32>,
  asg: ptr<i32>,
  visC: ptr<i32>
): bool {
  for (let c: i32 = 0; c < candLimit; c++) {
    if (adj[eqIdx * nCands + c] != 0 && asg[c] < 0) {
      asg[c] = eqIdx;
      return true;
    }
  }
  for (let c: i32 = 0; c < candLimit; c++) {
    if (adj[eqIdx * nCands + c] != 0 && visC[c] == 0) {
      visC[c] = 1;
      let prev: i32 = asg[c];
      if (prev < 0 || ddAugmentLimit(nEqs, nCands, candLimit, prev, adj, asg, visC)) {
        asg[c] = eqIdx;
        return true;
      }
    }
  }
  return false;
}

function rewriteReducedExpr(
  m: DaeModel,
  st: PantelidesIdxState,
  exprId: i32,
  isDummy: ptr<i32>,
  finalVarId: ptr<i32>
): i32 {
  if (exprId < 0) return -1;
  let e: DaeExpr = getExpr(m, exprId);
  if (e.kind == EXPR_CONST || e.kind == EXPR_TIME || e.kind == EXPR_PRE || e.kind == EXPR_INITIAL || e.kind == EXPR_TERMINAL) {
    return exprId;
  }
  if (e.kind == EXPR_VAR) {
    return exprId;
  }
  if (e.kind == EXPR_DER) {
    let rv: i32 = resolveRootVar(m, e.varId);
    if (rv < 0) return exprId;
    let v: DaeVar = getVar(m, rv);
    if (v.activeIdx < 0) return exprId;
    let ord: i32 = e.left if e.left > 1 else 1;
    let p: i32 = getOrCreatePVarNode(st, v.activeIdx, ord);
    if (p < 0) return exprId;
    if (isDummy[p] != 0 && finalVarId[p] >= 0) {
      return addExprInternal(m, EXPR_VAR, finalVarId[p], -1, -1, 0.0);
    }
    let parent: i32 = st.pvParent[p];
    if (parent >= 0 && finalVarId[parent] >= 0) {
      let sv: i32 = finalVarId[parent];
      getVar(m, sv).isState = 1;
      return addExprInternal(m, EXPR_DER, sv, -1, -1, 0.0);
    }
    return exprId;
  }
  if (e.kind == EXPR_NEG) {
    return addExprInternal(m, EXPR_NEG, -1, rewriteReducedExpr(m, st, e.left, isDummy, finalVarId), -1, 0.0);
  }
  if (e.kind == EXPR_CUSTOM) {
    let nArgs: i32 = e.right;
    let srcOff: i32 = e.left;
    let opId: i32 = e.varId;
    let eVal: f64 = e.val;
    if (nArgs > 0 && m.customArgsPtr != 0) {
      ensureCustomArgCap(m, m.customArgCount + nArgs);
      let newOff: i32 = m.customArgCount;
      m.customArgCount += nArgs;
      for (let i: i32 = 0; i < nArgs; i++) {
        let srcArg: i32 = (m.customArgsPtr as ptr<i32>)[srcOff + i];
        let rwArg: i32 = rewriteReducedExpr(m, st, srcArg, isDummy, finalVarId);
        (m.customArgsPtr as ptr<i32>)[newOff + i] = rwArg;
      }
      return addExprInternal(m, EXPR_CUSTOM, opId, newOff, nArgs, eVal);
    }
    return exprId;
  }
  let nVar: i32 = rewriteReducedExpr(m, st, e.varId, isDummy, finalVarId) if e.kind == EXPR_IF else e.varId;
  let nl: i32 = rewriteReducedExpr(m, st, e.left, isDummy, finalVarId) if e.left >= 0 else -1;
  let nr: i32 = rewriteReducedExpr(m, st, e.right, isDummy, finalVarId) if e.right >= 0 else -1;
  return addExprInternal(m, e.kind, nVar, nl, nr, e.val);
}

// Pantelides Index Reduction + Mattsson-Soderlind Dummy Derivatives on dynamic DAEModel.
function daeReduceIndexInternal(
  m: DaeModel,
  activeVars: ptr<i32>,
  nVars: i32,
  activeEqs: ptr<i32>,
  nEqs: i32
): bool {
  if (m.kind != DAE_KIND_DYNAMIC || nVars <= 0 || nEqs != nVars || m.indexReduced != 0) return false;
  for (let r: i32 = 0; r < nEqs; r++) {
    if (getEq(m, activeEqs[r]).isSym != 0) return false;
  }
  m.indexReduced = 1;

  let maxPVars: i32 = nVars * 8 + 16;
  let maxPEqs: i32 = nEqs * 8 + 16;
  let stPtr: usize = stdAlloc(sizeof(PantelidesIdxState));
  let st: PantelidesIdxState = stPtr as PantelidesIdxState;
  st.nVars = nVars;
  st.maxPVars = maxPVars;
  st.pVarCount = nVars;
  st.pvBase = stdAlloc(maxPVars * 4) as ptr<i32>;
  st.pvOrder = stdAlloc(maxPVars * 4) as ptr<i32>;
  st.pvDer = stdAlloc(maxPVars * 4) as ptr<i32>;
  st.pvParent = stdAlloc(maxPVars * 4) as ptr<i32>;
  st.pAssign = stdAlloc(maxPVars * 4) as ptr<i32>;
  st.maxPEqs = maxPEqs;
  st.pEqCount = nEqs;
  st.peExpr = stdAlloc(maxPEqs * 4) as ptr<i32>;
  st.peLevel = stdAlloc(maxPEqs * 4) as ptr<i32>;
  st.peDer = stdAlloc(maxPEqs * 4) as ptr<i32>;
  st.eqTouch = stdAlloc(maxPEqs * maxPVars * 4) as ptr<i32>;

  for (let i: i32 = 0; i < maxPVars; i++) {
    st.pvBase[i] = -1;
    st.pvOrder[i] = 0;
    st.pvDer[i] = -1;
    st.pvParent[i] = -1;
    st.pAssign[i] = -1;
  }
  for (let u: i32 = 0; u < nVars; u++) {
    st.pvBase[u] = u;
    st.pvOrder[u] = 0;
    if (getVar(m, activeVars[u]).isState != 0) {
      getOrCreatePVarNode(st, u, 1);
    }
  }
  for (let r: i32 = 0; r < maxPEqs; r++) {
    st.peExpr[r] = -1;
    st.peLevel[r] = 0;
    st.peDer[r] = -1;
  }
  for (let r: i32 = 0; r < nEqs; r++) {
    let eq: DaeEq = getEq(m, activeEqs[r]);
    let normE: i32 = normalizeOrderExpr(m, eq.exprId);
    st.peExpr[r] = normE;
    markPEqIncidence(m, st, normE, r);
  }

  let visEq: ptr<i32> = stdAlloc(maxPEqs * 4) as ptr<i32>;
  let visVar: ptr<i32> = stdAlloc(maxPVars * 4) as ptr<i32>;

  let curEq: i32 = 0;
  let safety: i32 = 0;
  while (curEq < st.pEqCount && safety < maxPEqs) {
    safety += 1;
    if (st.peDer[curEq] >= 0) {
      curEq += 1;
      continue;
    }
    for (let i: i32 = 0; i < st.pEqCount; i++) visEq[i] = 0;
    for (let i: i32 = 0; i < st.pVarCount; i++) visVar[i] = 0;
    if (pIdxAugment(st, curEq, visEq, visVar)) {
      curEq += 1;
      continue;
    }
    // Check max differentiation level to prevent runaway on genuinely singular systems
    let maxCurLv: i32 = 0;
    let visEqCnt: i32 = 0;
    for (let e: i32 = 0; e < st.pEqCount; e++) {
      if (visEq[e] != 0 && st.peDer[e] < 0) {
        visEqCnt += 1;
        if (st.peLevel[e] > maxCurLv) maxCurLv = st.peLevel[e];
      }
    }
    if (visEqCnt == 0 || maxCurLv >= 5 || st.pEqCount + visEqCnt >= maxPEqs) return false;

    // Differentiate visited highest-order variables
    let snapVars: i32 = st.pVarCount;
    for (let p: i32 = 0; p < snapVars; p++) {
      if (visVar[p] != 0) {
        getOrCreatePVarNode(st, st.pvBase[p], st.pvOrder[p] + 1);
      }
    }

    // Differentiate visited MSS equations
    let snapEqs: i32 = st.pEqCount;
    for (let e: i32 = 0; e < snapEqs; e++) {
      if (visEq[e] != 0 && st.peDer[e] < 0) {
        let dExpr: i32 = diffOrderExprTime(m, st.peExpr[e]);
        let ne: i32 = st.pEqCount;
        st.pEqCount += 1;
        st.peExpr[ne] = dExpr;
        st.peLevel[ne] = st.peLevel[e] + 1;
        st.peDer[e] = ne;
        st.peDer[ne] = -1;
        markPEqIncidence(m, st, dExpr, ne);
      }
    }
    curEq += 1;
  }

  // Verify every top-level equation (peDer < 0) is matched
  let topMatched: i32 = 0;
  let topTotal: i32 = 0;
  for (let e: i32 = 0; e < st.pEqCount; e++) {
    if (st.peDer[e] < 0) topTotal += 1;
  }
  for (let p: i32 = 0; p < st.pVarCount; p++) {
    if (st.pvDer[p] < 0 && st.pAssign[p] >= 0 && st.peDer[st.pAssign[p]] < 0) {
      topMatched += 1;
    }
  }
  if (topMatched != topTotal || st.pEqCount <= nEqs) return false;

  // Phase B: Mattsson-Soderlind Dummy Derivatives selection from maxOrder down to 1
  let eqMaxOrd: ptr<i32> = stdAlloc(st.pEqCount * 4) as ptr<i32>;
  let maxOrd: i32 = 0;
  for (let e: i32 = 0; e < st.pEqCount; e++) {
    let mo: i32 = 0;
    let rowOff: i32 = e * st.maxPVars;
    for (let p: i32 = 0; p < st.pVarCount; p++) {
      if (st.eqTouch[rowOff + p] != 0 && st.pvOrder[p] > mo) mo = st.pvOrder[p];
    }
    eqMaxOrd[e] = mo;
    if (mo > maxOrd) maxOrd = mo;
  }
  let isDummy: ptr<i32> = stdAlloc(st.pVarCount * 4) as ptr<i32>;
  let slot: ptr<f64> = m.dualSlotPtr as ptr<f64>;

  let eqLvList: ptr<i32> = stdAlloc(st.pEqCount * 4) as ptr<i32>;
  let candList: ptr<i32> = stdAlloc(st.pVarCount * 4) as ptr<i32>;
  let visC: ptr<i32> = stdAlloc(st.pVarCount * 4) as ptr<i32>;
  let asgC: ptr<i32> = stdAlloc(st.pVarCount * 4) as ptr<i32>;
  let inEPrev: ptr<i32> = stdAlloc(st.pEqCount * 4) as ptr<i32>;
  let inMPrev: ptr<i32> = stdAlloc(st.pVarCount * 4) as ptr<i32>;
  let inECur: ptr<i32> = stdAlloc(st.pEqCount * 4) as ptr<i32>;
  let inMCur: ptr<i32> = stdAlloc(st.pVarCount * 4) as ptr<i32>;

  for (let ord: i32 = maxOrd; ord >= 1; ord--) {
    for (let e: i32 = 0; e < st.pEqCount; e++) inECur[e] = 0;
    let kEqs: i32 = 0;
    for (let e: i32 = 0; e < st.pEqCount; e++) {
      let fromChild: bool = st.peDer[e] >= 0 && inEPrev[st.peDer[e]] != 0;
      let newConstraintAtOrd: bool = st.peDer[e] < 0 && st.peLevel[e] >= 1 && eqMaxOrd[e] == ord;
      if (fromChild || newConstraintAtOrd) {
        inECur[e] = 1;
        eqLvList[kEqs] = e;
        kEqs += 1;
      }
    }
    if (kEqs == 0) continue;

    let kCands: i32 = 0;
    let nTier1: i32 = 0;
    for (let ordPass: i32 = ord; ordPass >= 0; ordPass--) {
      for (let tierPass: i32 = 0; tierPass < 3; tierPass++) {
        if (ordPass == ord && tierPass == 2) continue;
        for (let p: i32 = 0; p < st.pVarCount; p++) {
          if (st.pvOrder[p] != ordPass || isDummy[p] != 0) continue;
          let fromPrev: bool = st.pvDer[p] >= 0 && inMPrev[st.pvDer[p]] != 0;
          let atOrdUnmatched: bool = false;
          if (st.pvOrder[p] == ord && st.pvDer[p] < 0) {
            for (let ei: i32 = 0; ei < kEqs; ei++) {
              if (st.eqTouch[eqLvList[ei] * st.maxPVars + p] != 0) {
                atOrdUnmatched = true;
                break;
              }
            }
          }
          let lowerInCur: bool = st.pvOrder[p] >= 1 && st.pvOrder[p] < ord && st.pvDer[p] < 0;
          if (lowerInCur) {
            lowerInCur = false;
            for (let ei: i32 = 0; ei < kEqs; ei++) {
              if (st.eqTouch[eqLvList[ei] * st.maxPVars + p] != 0) {
                lowerInCur = true;
                break;
              }
            }
          }
          if (!(fromPrev || atOrdUnmatched || lowerInCur)) continue;
          let baseU: i32 = st.pvBase[p];
          let hasNzStart: bool = baseU >= 0 && baseU < nVars && getVar(m, activeVars[baseU]).startVal != 0.0;
          let peAsg: i32 = st.pAssign[p];
          let onUndiffEq: bool = ordPass < ord && peAsg >= 0 && st.peLevel[peAsg] == 0 && st.peDer[peAsg] < 0;
          if (ordPass == ord) {
            if ((tierPass == 0 && !hasNzStart) || (tierPass == 1 && hasNzStart)) {
              candList[kCands] = p;
              kCands += 1;
            }
          } else {
            if (
              (tierPass == 0 && !onUndiffEq && !hasNzStart) ||
              (tierPass == 1 && !onUndiffEq && hasNzStart) ||
              (tierPass == 2 && onUndiffEq)
            ) {
              candList[kCands] = p;
              kCands += 1;
            }
          }
        }
      }
      if (ordPass == ord) nTier1 = kCands;
    }
    if (kCands < kEqs) return false;

    let adjNum: ptr<i32> = stdAlloc(kEqs * kCands * 4) as ptr<i32>;
    let adjStr: ptr<i32> = stdAlloc(kEqs * kCands * 4) as ptr<i32>;
    for (let ei: i32 = 0; ei < kEqs; ei++) {
      let peId: i32 = eqLvList[ei];
      for (let ci: i32 = 0; ci < kCands; ci++) {
        let p: i32 = candList[ci];
        if (st.eqTouch[peId * st.maxPVars + p] != 0) {
          adjStr[ei * kCands + ci] = 1;
          evalOrderExprDual(m, st.peExpr[peId], st.pvBase[p], st.pvOrder[p], slot);
          if (daeAbs(slot[1]) > 1.0e-12) {
            adjNum[ei * kCands + ci] = 1;
          }
        }
      }
    }

    for (let ci: i32 = 0; ci < kCands; ci++) asgC[ci] = -1;
    let numOk: bool = true;
    for (let ei: i32 = 0; ei < kEqs; ei++) {
      let matched: bool = false;
      if (nTier1 > 0) {
        for (let ci: i32 = 0; ci < kCands; ci++) visC[ci] = 0;
        matched = ddAugmentLimit(kEqs, kCands, nTier1, ei, adjNum, asgC, visC);
      }
      if (!matched) {
        for (let ci: i32 = 0; ci < kCands; ci++) visC[ci] = 0;
        matched = ddAugmentLimit(kEqs, kCands, kCands, ei, adjNum, asgC, visC);
      }
      if (!matched) {
        numOk = false;
        break;
      }
    }
    if (!numOk) {
      for (let ci: i32 = 0; ci < kCands; ci++) asgC[ci] = -1;
      for (let ei: i32 = 0; ei < kEqs; ei++) {
        let matched: bool = false;
        if (nTier1 > 0) {
          for (let ci: i32 = 0; ci < kCands; ci++) visC[ci] = 0;
          matched = ddAugmentLimit(kEqs, kCands, nTier1, ei, adjStr, asgC, visC);
        }
        if (!matched) {
          for (let ci: i32 = 0; ci < kCands; ci++) visC[ci] = 0;
          matched = ddAugmentLimit(kEqs, kCands, kCands, ei, adjStr, asgC, visC);
        }
        if (!matched) return false;
      }
    }

    for (let p: i32 = 0; p < st.pVarCount; p++) inMCur[p] = 0;
    for (let ci: i32 = 0; ci < kCands; ci++) {
      let matchedEi: i32 = asgC[ci];
      if (matchedEi >= 0) {
        let p: i32 = candList[ci];
        let eqIdx: i32 = eqLvList[matchedEi];
        inMCur[p] = 1;
        if (st.pvOrder[p] >= 1 && st.peLevel[eqIdx] >= 1) {
          isDummy[p] = 1;
        }
      }
    }
    for (let e: i32 = 0; e < st.pEqCount; e++) inEPrev[e] = inECur[e];
    for (let p: i32 = 0; p < st.pVarCount; p++) inMPrev[p] = inMCur[p];
  }

  // Allocate DaeVars for kept dummies and auxiliary higher-order states
  let finalVarId: ptr<i32> = stdAlloc(st.pVarCount * 4) as ptr<i32>;
  for (let p: i32 = 0; p < st.pVarCount; p++) finalVarId[p] = -1;
  for (let u: i32 = 0; u < nVars; u++) {
    let origId: i32 = activeVars[u];
    getVar(m, origId).isState = 0;
    finalVarId[u] = origId;
  }
  let dummyCount: i32 = 0;
  for (let p: i32 = nVars; p < st.pVarCount; p++) {
    if (isDummy[p] != 0) {
      finalVarId[p] = daeVar(m as usize, "_dummy" as usize, 6, 0.0);
      dummyCount += 1;
    } else if (st.pvDer[p] >= 0 && isDummy[st.pvDer[p]] == 0) {
      finalVarId[p] = daeVar(m as usize, "_state" as usize, 6, 0.0);
      dummyCount += 1;
    }
  }
  if (nVars + dummyCount != st.pEqCount) return false;

  // Rewrite active equations in-place for 0..nEqs-1 and append nEqs..pEqCount-1
  for (let e: i32 = 0; e < st.pEqCount; e++) {
    let rw: i32 = rewriteReducedExpr(m, st, st.peExpr[e], isDummy, finalVarId);
    if (e < nEqs) {
      let eq: DaeEq = getEq(m, activeEqs[e]);
      eq.exprId = rw;
      eq.lhsId = -1;
      eq.rhsId = -1;
    } else {
      ensureEqCap(m, m.eqCount + 1);
      let eqId: i32 = m.eqCount;
      let eq: DaeEq = getEq(m, eqId);
      eq.isSym = 0;
      eq.exprId = rw;
      eq.lhsId = -1;
      eq.rhsId = -1;
      eq.symNodePtr = 0;
      eq.symDelta = 0;
      eq.varOffset = 0;
      eq.symSubCount = m.varCount;
      eq.eliminated = 0;
      eq.sccId = -1;
      eq.symMapPtr = 0;
      eq.symMapMask = 0;
      eq.isInitial = 0;
      m.eqCount += 1;
    }
  }
  for (let i: i32 = 0; i < m.eqCount; i++) {
    let eq: DaeEq = getEq(m, i);
    if (eq.isInitial != 0 && eq.eliminated == 0 && eq.isSym == 0 && eq.exprId >= 0) {
      eq.exprId = rewriteReducedExpr(m, st, eq.exprId, isDummy, finalVarId);
    }
  }
  return true;
}

function trySimplifySymResidual(
  m: DaeModel,
  eq: DaeEq,
  unrelPtr: usize,
  tmpF: ptr<f64>,
  tmpI: ptr<i32>
): bool {
  if (unrelPtr == 0) return false;
  let sn: SymNode = reloc(unrelPtr, eq.symDelta) as SymNode;
  let v0: i32 = matchSymSimpleVar(m, eq, unrelPtr, tmpI);
  if (v0 >= 0) return bindVarConst(m, v0, 0.0);
  if (sn.kind == NK_BINARY && sn.op == TK_MINUS) {
    return trySimplifySymPair(m, eq, sn.leftPtr, sn.rightPtr, tmpF, tmpI);
  }
  if (sn.kind == NK_BINARY && sn.op == TK_PLUS) {
    if (isConstSymExpr(m, eq, sn.rightPtr, tmpF)) {
      let k: f64 = tmpF[0];
      let lv: i32 = matchSymSimpleVar(m, eq, sn.leftPtr, tmpI);
      if (lv >= 0) return bindVarConst(m, lv, -k if tmpI[0] > 0 else k);
    }
    if (isConstSymExpr(m, eq, sn.leftPtr, tmpF)) {
      let k: f64 = tmpF[0];
      let rv: i32 = matchSymSimpleVar(m, eq, sn.rightPtr, tmpI);
      if (rv >= 0) return bindVarConst(m, rv, -k if tmpI[0] > 0 else k);
    }
    let va: i32 = matchSymSimpleVar(m, eq, sn.leftPtr, tmpI);
    let s1: i32 = tmpI[0];
    let vb: i32 = matchSymSimpleVar(m, eq, sn.rightPtr, tmpI);
    let s2: i32 = tmpI[0];
    if (va >= 0 && vb >= 0 && s1 == -s2) {
      return bindVarAlias(m, va, vb);
    }
  }
  return false;
}

export function daeStructuralSimplify(modelPtr: usize): i32 {
  if (modelPtr == 0) return -1;
  let m: DaeModel = modelPtr as DaeModel;

  // Reset prior simplification metadata cleanly
  for (let i: i32 = 0; i < m.varCount; i++) {
    let v: DaeVar = getVar(m, i);
    if (v.aliasTo != ALIAS_ACTIVE) {
      v.aliasTo = ALIAS_ACTIVE;
      v.aliasConst = 0.0;
    }
    v.activeIdx = -1;
  }
  for (let i: i32 = 0; i < m.eqCount; i++) {
    let eq: DaeEq = getEq(m, i);
    eq.eliminated = 0;
    eq.sccId = -1;
  }

  let tmpF: ptr<f64> = m.dualSlotPtr as ptr<f64>;
  let tmpI: ptr<i32> = (m.dualSlotPtr + 16) as ptr<i32>;

  // 1. Fixpoint elimination of trivial alias equations (x - y = 0, x - c = 0, x = y, x = c)
  let changed: bool = true;
  while (changed) {
    changed = false;
    for (let i: i32 = 0; i < m.eqCount; i++) {
      let eq: DaeEq = getEq(m, i);
      if (eq.eliminated != 0 || eq.isInitial != 0) continue;
      let ok: bool = false;
      if (eq.isSym != 0) {
        let sn: SymNode = eq.symNodePtr as SymNode;
        if ((sn.kind == NK_ASSIGN && sn.op == TK_EQ) || (sn.kind == NK_BINARY && sn.op == TK_EQEQ)) {
          ok = trySimplifySymPair(m, eq, sn.leftPtr, sn.rightPtr, tmpF, tmpI);
        } else {
          ok = trySimplifySymResidual(m, eq, eq.symNodePtr - eq.symDelta, tmpF, tmpI);
        }
      } else {
        if (eq.lhsId >= 0 && eq.rhsId >= 0) {
          ok = trySimplifyDynPair(m, eq.lhsId, eq.rhsId, tmpF, tmpI);
        } else if (eq.exprId >= 0) {
          let re: DaeExpr = getExpr(m, eq.exprId);
          if (re.kind == EXPR_SUB) {
            ok = trySimplifyDynPair(m, re.left, re.right, tmpF, tmpI);
          }
        }
      }
      if (ok) {
        eq.eliminated = 1;
        changed = true;
      }
    }
  }

  // 2 & 3. Assign active indices, build Pantelides incidence graph, and reduce index if higher-index
  let nVars: i32 = 0;
  let nEqs: i32 = 0;
  let activeVars: ptr<i32> = 0 as ptr<i32>;
  let activeEqs: ptr<i32> = 0 as ptr<i32>;
  let derNodeOf: ptr<i32> = 0 as ptr<i32>;
  let pg: usize = 0;
  let touchMat: ptr<i32> = 0 as ptr<i32>;
  let singular: i32 = 0;

  for (let idxPass: i32 = 0; idxPass < 2; idxPass++) {
    for (let i: i32 = 0; i < m.varCount; i++) {
      getVar(m, i).activeIdx = -1;
    }
    nVars = 0;
    for (let i: i32 = 0; i < m.varCount; i++) {
      let v: DaeVar = getVar(m, i);
      if (v.isParam == 0 && v.variability == DAE_VAR_CONTINUOUS && v.aliasTo == ALIAS_ACTIVE) {
        v.activeIdx = nVars;
        nVars += 1;
      }
    }
    nEqs = 0;
    for (let i: i32 = 0; i < m.eqCount; i++) {
      let eq: DaeEq = getEq(m, i);
      if (eq.eliminated == 0 && eq.isInitial == 0) nEqs += 1;
    }

    m.activeVarCount = nVars;
    m.activeEqCount = nEqs;
    if (nEqs == 0 || nVars == 0) {
      m.sccCount = 0;
      m.tearCount = 0;
      m.eqOfActiveVarPtr = 0;
      m.structuralSingular = 0 if nEqs == nVars else (nEqs - nVars if nEqs > nVars else nVars - nEqs);
      m.simplified = 1;
      return 0;
    }

    activeVars = stdAlloc(nVars * 4) as ptr<i32>;
    activeEqs = stdAlloc(nEqs * 4) as ptr<i32>;
    m.activeVarsPtr = activeVars as usize;
    m.activeEqsPtr = activeEqs as usize;

    let vi: i32 = 0;
    for (let i: i32 = 0; i < m.varCount; i++) {
      let v: DaeVar = getVar(m, i);
      if (v.activeIdx >= 0) {
        activeVars[vi] = i;
        vi += 1;
      }
    }
    let ei: i32 = 0;
    for (let i: i32 = 0; i < m.eqCount; i++) {
      let eq: DaeEq = getEq(m, i);
      if (eq.eliminated == 0 && eq.isInitial == 0) {
        activeEqs[ei] = i;
        ei += 1;
      }
    }

    derNodeOf = stdAlloc(nVars * 4) as ptr<i32>;
    let nDer: i32 = 0;
    for (let u: i32 = 0; u < nVars; u++) {
      let v: DaeVar = getVar(m, activeVars[u]);
      if (v.isState != 0) {
        derNodeOf[u] = nVars + nDer;
        nDer += 1;
      } else {
        derNodeOf[u] = -1;
      }
    }

    let totalPVars: i32 = nVars + nDer;
    pg = pantelidesNew(nEqs, totalPVars);
    for (let u: i32 = 0; u < nVars; u++) {
      if (derNodeOf[u] >= 0) {
        pantelidesSetDer(pg, u, derNodeOf[u]);
      }
    }

    touchMat = stdAlloc(nEqs * nVars * 4) as ptr<i32>;
    for (let r: i32 = 0; r < nEqs; r++) {
      let eq: DaeEq = getEq(m, activeEqs[r]);
      let rowSlice: ptr<i32> = (touchMat as usize + ((r * nVars * 4) as usize)) as ptr<i32>;
      if (eq.isSym != 0) {
        let sn: SymNode = eq.symNodePtr as SymNode;
        if ((sn.kind == NK_ASSIGN && sn.op == TK_EQ) || (sn.kind == NK_BINARY && sn.op == TK_EQEQ)) {
          collectSymIncidence(m, eq, sn.leftPtr, false, r, pg, derNodeOf, rowSlice);
          collectSymIncidence(m, eq, sn.rightPtr, false, r, pg, derNodeOf, rowSlice);
        } else {
          collectSymIncidence(m, eq, eq.symNodePtr - eq.symDelta, false, r, pg, derNodeOf, rowSlice);
        }
      } else {
        collectDynIncidence(m, eq.exprId, r, pg, derNodeOf, rowSlice);
      }
    }

    singular = pantelidesStructuralIndex(pg);
    if (idxPass == 0 && singular > 0 && nEqs == nVars && m.indexReduced == 0) {
      if (daeReduceIndexInternal(m, activeVars, nVars, activeEqs, nEqs)) {
        continue;
      }
    }
    break;
  }
  m.structuralSingular = singular;

  // Recover Pantelides equation->variable matching for BLT causalization
  let asg: ptr<i32> = (pg as PantelidesGraphPtrShim).assignPtr as ptr<i32>;
  let eqOfVar: ptr<i32> = stdAlloc(nVars * 4) as ptr<i32>;
  for (let u: i32 = 0; u < nVars; u++) {
    let pNode: i32 = derNodeOf[u] if derNodeOf[u] >= 0 else u;
    let matchedEq: i32 = asg[pNode];
    eqOfVar[u] = matchedEq if matchedEq >= 0 else (u if u < nEqs else 0);
  }
  m.eqOfActiveVarPtr = eqOfVar as usize;

  // 4. Build BLT dependency graph & run Tarjan SCC causalization + algebraic tearing
  let blt: usize = topoNew(nEqs, nEqs * nVars + 8);
  for (let r: i32 = 0; r < nEqs; r++) {
    for (let u: i32 = 0; u < nVars; u++) {
      if (touchMat[r * nVars + u] != 0) {
        let producerEq: i32 = eqOfVar[u];
        if (producerEq >= 0 && producerEq != r) {
          topoAddEdge(blt, r, producerEq);
        }
      }
    }
  }

  let sccOut: ptr<i32> = stdAlloc(nEqs * 4) as ptr<i32>;
  let sccCnt: i32 = topoTarjanScc(blt, sccOut);
  for (let r: i32 = 0; r < nEqs; r++) {
    getEq(m, activeEqs[r]).sccId = sccOut[r];
  }

  // Run greedy algebraic tearing on coupled SCCs of size > 1
  let totalTears: i32 = 0;
  let sccEqBuf: ptr<i32> = stdAlloc(nEqs * 4) as ptr<i32>;
  let sccVarBuf: ptr<i32> = stdAlloc(nVars * 4) as ptr<i32>;
  for (let cid: i32 = 0; cid < sccCnt; cid++) {
    let ke: i32 = 0;
    for (let r: i32 = 0; r < nEqs; r++) {
      if (sccOut[r] == cid) {
        sccEqBuf[ke] = r;
        ke += 1;
      }
    }
    if (ke <= 1) continue;
    let kv: i32 = 0;
    for (let u: i32 = 0; u < nVars; u++) {
      let pe: i32 = eqOfVar[u];
      if (pe >= 0 && pe < nEqs && sccOut[pe] == cid) {
        sccVarBuf[kv] = u;
        kv += 1;
      }
    }
    if (kv == ke) {
      let subInc: ptr<i32> = stdAlloc(ke * ke * 4) as ptr<i32>;
      let isTear: ptr<i32> = stdAlloc(ke * 4) as ptr<i32>;
      let eqOrd: ptr<i32> = stdAlloc(ke * 4) as ptr<i32>;
      for (let ei: i32 = 0; ei < ke; ei++) {
        let rr: i32 = sccEqBuf[ei];
        for (let vi: i32 = 0; vi < ke; vi++) {
          let uu: i32 = sccVarBuf[vi];
          subInc[ei * ke + vi] = touchMat[rr * nVars + uu];
        }
      }
      totalTears += tearSccGreedy(ke, subInc, isTear, eqOrd);
    }
  }
  m.tearCount = totalTears;
  m.sccCount = sccCnt;
  m.simplified = 1;
  return sccCnt;
}

struct PantelidesGraphPtrShim {
  numEqs: i32;
  numVars: i32;
  adjPtr: usize;
  varDerPtr: usize;
  assignPtr: usize;
}

// ============================================================================
// Zero-Allocation Stack-Slot Forward-Mode Dual AD Evaluator
// ============================================================================

function powConstF64(base: f64, exp: i32): f64 {
  if (exp == 0) return 1.0;
  let neg: bool = exp < 0;
  let e: i32 = -exp if neg else exp;
  let acc: f64 = 1.0;
  let b: f64 = base;
  while (e > 0) {
    if ((e & 1) != 0) acc = acc * b;
    b = b * b;
    e = e >> 1;
  }
  return 1.0 / acc if neg else acc;
}

function lnApprox(x: f64): f64 {
  if (x <= 0.0) return -1.0e308;
  let k: i32 = 0;
  let m: f64 = x;
  while (m >= 1.4142135623730951) {
    m = m * 0.5;
    k += 1;
  }
  while (m < 0.7071067811865476) {
    m = m * 2.0;
    k -= 1;
  }
  let u: f64 = (m - 1.0) / (m + 1.0);
  let u2: f64 = u * u;
  let acc: f64 = 1.0 / 15.0;
  acc = (1.0 / 13.0) + u2 * acc;
  acc = (1.0 / 11.0) + u2 * acc;
  acc = (1.0 / 9.0) + u2 * acc;
  acc = (1.0 / 7.0) + u2 * acc;
  acc = (1.0 / 5.0) + u2 * acc;
  acc = (1.0 / 3.0) + u2 * acc;
  acc = 1.0 + u2 * acc;
  return 2.0 * u * acc + (k as f64) * 0.6931471805599453;
}

function evalPowF64(base: f64, exp: f64): f64 {
  let ei: i32 = exp as i32;
  if ((ei as f64) == exp && ei >= -64 && ei <= 64) {
    return powConstF64(base, ei);
  }
  if (base == 0.0) return 0.0 if exp > 0.0 else 1.0;
  if (base > 0.0) return expApprox(exp * lnApprox(base));
  return 0.0;
}

function tanhApprox(x: f64): f64 {
  return tanhF64(x);
}

function sigmoidApprox(x: f64): f64 {
  return sigmoidF64(x);
}

// Evaluates custom/surrogate op primal value and analytical partial derivatives wrt each input arg.
function evalCustomOp(opId: i32, args: ptr<f64>, nArgs: i32, outPartials: ptr<f64>): f64 {
  let hasOut: bool = (outPartials as usize) != 0;
  if (hasOut) {
    for (let i: i32 = 0; i < nArgs; i++) outPartials[i] = 0.0;
  }
  if (gCustomOpsPtr == 0 || opId < 0 || opId >= gCustomOpCount || nArgs <= 0) return 0.0;
  let op: DaeCustomOp = getCustomOp(opId);
  if (op.active == 0) return 0.0;
  let kind: i32 = op.evalCallbackId;
  let p: ptr<f64> = op.paramPtr as ptr<f64>;
  let pCnt: i32 = op.paramCount;
  let u: f64 = args[0];

  if (kind == CUSTOM_OP_LINEAR_HOOK) {
    if (op.paramPtr != 0 && pCnt >= nArgs + 1) {
      let y: f64 = p[0];
      for (let i: i32 = 0; i < nArgs; i++) {
        let w: f64 = p[i + 1];
        y += w * args[i];
        if (hasOut) outPartials[i] = w;
      }
      return y;
    }
    if (op.paramPtr != 0 && pCnt == 1) {
      if (hasOut) outPartials[0] = op.tangentSlope;
      return p[0] + op.tangentSlope * u;
    }
    let y: f64 = 0.0;
    for (let i: i32 = 0; i < nArgs; i++) {
      y += op.tangentSlope * args[i];
      if (hasOut) outPartials[i] = op.tangentSlope;
    }
    return y;
  }

  if (kind == CUSTOM_OP_AFFINE) {
    if (op.paramPtr == 0 || pCnt <= 0) return 0.0;
    let y: f64 = p[0];
    for (let i: i32 = 0; i < nArgs; i++) {
      let w: f64 = p[i + 1] if (i + 1 < pCnt) else op.tangentSlope;
      y += w * args[i];
      if (hasOut) outPartials[i] = w;
    }
    return y;
  }

  if (kind == CUSTOM_OP_POLY) {
    if (op.paramPtr == 0 || pCnt <= 0) return 0.0;
    let v: f64 = p[pCnt - 1];
    let d: f64 = 0.0;
    let i: i32 = pCnt - 2;
    while (i >= 0) {
      d = d * u + v;
      v = v * u + p[i];
      i -= 1;
    }
    if (hasOut) outPartials[0] = d;
    return v;
  }

  if (kind == CUSTOM_OP_LUT1D) {
    let nPts: i32 = pCnt / 2;
    if (op.paramPtr == 0 || nPts <= 0) return 0.0;
    if (nPts == 1 || u <= p[0]) {
      return p[1];
    }
    let lastX: f64 = p[(nPts - 1) * 2];
    let lastY: f64 = p[(nPts - 1) * 2 + 1];
    if (u >= lastX) {
      return lastY;
    }
    for (let i: i32 = 0; i < nPts - 1; i++) {
      let x0: f64 = p[i * 2];
      let y0: f64 = p[i * 2 + 1];
      let x1: f64 = p[(i + 1) * 2];
      let y1: f64 = p[(i + 1) * 2 + 1];
      if (u <= x1) {
        let dx: f64 = x1 - x0;
        let sl: f64 = (y1 - y0) / dx if dx != 0.0 else 0.0;
        if (hasOut) outPartials[0] = sl;
        return y0 + sl * (u - x0);
      }
    }
    return lastY;
  }

  if (kind == CUSTOM_OP_MLP) {
    if (op.paramPtr == 0 || pCnt < 3) return 0.0;
    let H: i32 = p[0] as i32;
    let actKind: i32 = p[1] as i32;
    let minNeeded: i32 = 2 + H * nArgs + H + H + 1;
    if (H <= 0 || pCnt < minNeeded) return 0.0;
    let w1Base: i32 = 2;
    let b1Base: i32 = w1Base + H * nArgs;
    let w2Base: i32 = b1Base + H;
    let b2Idx: i32 = w2Base + H;
    let y: f64 = p[b2Idx];
    for (let h: i32 = 0; h < H; h++) {
      let z: f64 = p[b1Base + h];
      let rowOff: i32 = w1Base + h * nArgs;
      for (let j: i32 = 0; j < nArgs; j++) {
        z += p[rowOff + j] * args[j];
      }
      let a: f64 = 0.0;
      let da: f64 = 0.0;
      if (actKind == 1) {
        a = z if z > 0.0 else 0.0;
        da = 1.0 if z > 0.0 else 0.0;
      } else if (actKind == 2) {
        a = sigmoidApprox(z);
        da = a * (1.0 - a);
      } else {
        a = tanhApprox(z);
        da = 1.0 - a * a;
      }
      let w2h: f64 = p[w2Base + h];
      y += w2h * a;
      if (hasOut) {
        let g: f64 = w2h * da;
        for (let j: i32 = 0; j < nArgs; j++) {
          outPartials[j] = outPartials[j] + g * p[rowOff + j];
        }
      }
    }
    return y;
  }

  if (kind == CUSTOM_OP_SIN) {
    if (hasOut) outPartials[0] = cosApprox(u);
    return sinApprox(u);
  }
  if (kind == CUSTOM_OP_COS) {
    if (hasOut) outPartials[0] = -sinApprox(u);
    return cosApprox(u);
  }
  if (kind == CUSTOM_OP_EXP) {
    let ev: f64 = expApprox(u);
    if (hasOut) outPartials[0] = ev;
    return ev;
  }
  if (kind == CUSTOM_OP_TANH) {
    let tv: f64 = tanhApprox(u);
    if (hasOut) outPartials[0] = 1.0 - tv * tv;
    return tv;
  }
  if (kind == CUSTOM_OP_SIGMOID) {
    let sv: f64 = sigmoidApprox(u);
    if (hasOut) outPartials[0] = sv * (1.0 - sv);
    return sv;
  }
  if (kind == CUSTOM_OP_RELU) {
    let leak: f64 = p[0] if (op.paramPtr != 0 && pCnt > 0) else 0.0;
    if (hasOut) outPartials[0] = 1.0 if u > 0.0 else leak;
    return u if u > 0.0 else leak * u;
  }
  if (kind == CUSTOM_OP_SOFTPLUS) {
    if (u > 30.0) {
      if (hasOut) outPartials[0] = 1.0;
      return u;
    }
    let e: f64 = expApprox(u);
    if (hasOut) outPartials[0] = e / (1.0 + e);
    if (u < -30.0) return e;
    return lnApprox(1.0 + e);
  }
  if (kind == CUSTOM_OP_SQUARE) {
    if (hasOut) outPartials[0] = 2.0 * u;
    return u * u;
  }
  if (kind == CUSTOM_OP_ABS) {
    if (hasOut) outPartials[0] = 1.0 if u > 0.0 else (-1.0 if u < 0.0 else 0.0);
    return absF64(u);
  }
  if (kind == CUSTOM_OP_POW) {
    let expVal: f64 = args[1] if nArgs >= 2 else (p[0] if (op.paramPtr != 0 && pCnt > 0) else op.tangentSlope);
    let ei: i32 = expVal as i32;
    if ((ei as f64) == expVal && ei >= -64 && ei <= 64) {
      let y: f64 = powConstF64(u, ei);
      if (hasOut) {
        outPartials[0] = 0.0 if ei == 0 else (ei as f64) * powConstF64(u, ei - 1);
        if (nArgs >= 2 && u > 0.0) outPartials[1] = y * lnApprox(u);
      }
      return y;
    }
    if (u > 0.0) {
      let lu: f64 = lnApprox(u);
      let y: f64 = expApprox(expVal * lu);
      if (hasOut) {
        outPartials[0] = expVal * expApprox((expVal - 1.0) * lu);
        if (nArgs >= 2) outPartials[1] = y * lu;
      }
      return y;
    }
    return 0.0;
  }
  if (kind == CUSTOM_OP_HOOK_VAL_GRAD) {
    if (op.paramPtr == 0 || pCnt <= 0) return 0.0;
    if (hasOut) {
      if (pCnt >= nArgs + 1) {
        for (let i: i32 = 0; i < nArgs; i++) outPartials[i] = p[i + 1];
      } else {
        outPartials[0] = op.tangentSlope;
      }
    }
    return p[0];
  }
  if (kind == CUSTOM_OP_ASIN) {
    if (hasOut) {
      let d2: f64 = 1.0 - u * u;
      outPartials[0] = (1.0 / sqrtF64(d2)) if d2 > 1.0e-15 else 0.0;
    }
    if (u < -1.0) return asinF64(-1.0);
    if (u > 1.0) return asinF64(1.0);
    return asinF64(u);
  }
  if (kind == CUSTOM_OP_ACOS) {
    if (hasOut) {
      let d2: f64 = 1.0 - u * u;
      outPartials[0] = (-1.0 / sqrtF64(d2)) if d2 > 1.0e-15 else 0.0;
    }
    if (u < -1.0) return acosF64(-1.0);
    if (u > 1.0) return acosF64(1.0);
    return acosF64(u);
  }
  if (kind == CUSTOM_OP_ATAN) {
    if (hasOut) outPartials[0] = 1.0 / (1.0 + u * u);
    return atanF64(u);
  }
  if (kind == CUSTOM_OP_ATAN2) {
    let x2v: f64 = args[1] if nArgs >= 2 else 1.0;
    if (hasOut) {
      let r2: f64 = u * u + x2v * x2v;
      if (r2 > 1.0e-30) {
        outPartials[0] = x2v / r2;
        if (nArgs >= 2) outPartials[1] = -u / r2;
      }
    }
    return atan2F64(u, x2v);
  }
  if (kind == CUSTOM_OP_LOG) {
    if (u > 0.0) {
      if (hasOut) outPartials[0] = 1.0 / u;
      return logF64(u);
    }
    return -1.0e308;
  }
  if (kind == CUSTOM_OP_LOG10) {
    if (u > 0.0) {
      if (hasOut) outPartials[0] = 1.0 / (u * MATH_LN10);
      return log10F64(u);
    }
    return -1.0e308;
  }
  if (kind == CUSTOM_OP_SINH) {
    if (hasOut) outPartials[0] = coshF64(u);
    return sinhF64(u);
  }
  if (kind == CUSTOM_OP_COSH) {
    if (hasOut) outPartials[0] = sinhF64(u);
    return coshF64(u);
  }
  if (kind == CUSTOM_OP_FLOOR) {
    return floorF64(u);
  }
  if (kind == CUSTOM_OP_CEIL) {
    return ceilF64(u);
  }
  if (kind == CUSTOM_OP_MOD) {
    let bv: f64 = args[1] if nArgs >= 2 else 1.0;
    if (bv == 0.0) return 0.0;
    let q: f64 = floorF64(u / bv);
    if (hasOut) {
      outPartials[0] = 1.0;
      if (nArgs >= 2) outPartials[1] = -q;
    }
    return u - q * bv;
  }
  if (kind == CUSTOM_OP_REM) {
    let bv: f64 = args[1] if nArgs >= 2 else 1.0;
    if (bv == 0.0) return 0.0;
    let q: f64 = truncF64(u / bv);
    if (hasOut) {
      outPartials[0] = 1.0;
      if (nArgs >= 2) outPartials[1] = -q;
    }
    return u - q * bv;
  }
  if (kind == CUSTOM_OP_TABLE1D) {
    let val: f64 = daeTable1DEval(op.paramPtr, op.paramCount, u);
    if (hasOut) {
      let eps: f64 = 1.0e-6;
      let vp: f64 = daeTable1DEval(op.paramPtr, op.paramCount, u + eps);
      let vm: f64 = daeTable1DEval(op.paramPtr, op.paramCount, u - eps);
      outPartials[0] = (vp - vm) / (2.0 * eps);
    }
    return val;
  }
  if (kind == CUSTOM_OP_TABLE2D) {
    let u2: f64 = args[1] if nArgs >= 2 else 0.0;
    let val: f64 = daeTable2DEval(op.paramPtr, u, u2);
    if (hasOut) {
      let eps: f64 = 1.0e-6;
      let v1p: f64 = daeTable2DEval(op.paramPtr, u + eps, u2);
      let v1m: f64 = daeTable2DEval(op.paramPtr, u - eps, u2);
      outPartials[0] = (v1p - v1m) / (2.0 * eps);
      if (nArgs >= 2) {
        let v2p: f64 = daeTable2DEval(op.paramPtr, u, u2 + eps);
        let v2m: f64 = daeTable2DEval(op.paramPtr, u, u2 - eps);
        outPartials[1] = (v2p - v2m) / (2.0 * eps);
      }
    }
    return val;
  }
  return 0.0;
}

function unsimplifiedUnknownIdx(m: DaeModel, rv: i32): i32 {
  let idx: i32 = 0;
  for (let i: i32 = 0; i < rv; i++) {
    let pv: DaeVar = getVar(m, i);
    if (pv.isParam == 0 && pv.variability == DAE_VAR_CONTINUOUS && pv.aliasTo == ALIAS_ACTIVE) idx += 1;
  }
  return idx;
}

function unsimplifiedUnknownCount(m: DaeModel): i32 {
  let cnt: i32 = 0;
  for (let i: i32 = 0; i < m.varCount; i++) {
    let pv: DaeVar = getVar(m, i);
    if (pv.isParam == 0 && pv.variability == DAE_VAR_CONTINUOUS && pv.aliasTo == ALIAS_ACTIVE) cnt += 1;
  }
  return cnt;
}

function evalVarDualSlot(
  m: DaeModel,
  varId: i32,
  isDer: bool,
  xVals: ptr<f64>,
  seedCol: i32,
  xPrev: ptr<f64>,
  dt: f64,
  slot: ptr<f64>
): void {
  let rv: i32 = resolveRootVar(m, varId);
  if (rv < 0) {
    slot[0] = 0.0;
    slot[1] = 0.0;
    return;
  }
  let v: DaeVar = getVar(m, rv);
  if (v.isParam != 0 || v.variability != DAE_VAR_CONTINUOUS || v.aliasTo == ALIAS_CONST) {
    if (isDer) {
      slot[0] = 0.0;
      slot[1] = 0.0;
    } else if (v.variability == DAE_VAR_DISCRETE) {
      slot[0] = v.curVal;
      slot[1] = 0.0;
    } else {
      slot[0] = v.aliasConst if v.aliasTo == ALIAS_CONST else v.startVal;
      slot[1] = 0.0;
    }
    return;
  }
  let aIdx: i32 = v.activeIdx if m.simplified != 0 else unsimplifiedUnknownIdx(m, rv);
  if (aIdx < 0 || (xVals as usize) == 0) {
    slot[0] = v.curVal;
    slot[1] = 0.0;
    return;
  }
  if (isDer) {
    if (m.initDerPtr != 0 && m.initStateMapPtr != 0) {
      let initMap: ptr<i32> = m.initStateMapPtr as ptr<i32>;
      let sIdx: i32 = initMap[aIdx];
      if (sIdx >= 0) {
        slot[0] = (m.initDerPtr as ptr<f64>)[sIdx];
        slot[1] = 1.0 if (m.activeVarCount + sIdx) == seedCol else 0.0;
      } else {
        slot[0] = 0.0;
        slot[1] = 0.0;
      }
      return;
    }
    if (dt > 0.0) {
      let prev: f64 = xPrev[aIdx] if (xPrev as usize) != 0 else 0.0;
      if (m.useBdf2Step != 0 && m.xPrev2Ptr != 0) {
        let prev2Arr: ptr<f64> = m.xPrev2Ptr as ptr<f64>;
        let prev2: f64 = prev2Arr[aIdx];
        if (m.bdfC0 != 0.0) {
          slot[0] = m.bdfC0 * xVals[aIdx] + m.bdfC1 * prev + m.bdfC2 * prev2;
          slot[1] = m.bdfC0 if aIdx == seedCol else 0.0;
        } else {
          slot[0] = (3.0 * xVals[aIdx] - 4.0 * prev + prev2) / (2.0 * dt);
          slot[1] = (1.5 / dt) if aIdx == seedCol else 0.0;
        }
      } else {
        slot[0] = (xVals[aIdx] - prev) / dt;
        slot[1] = (1.0 / dt) if aIdx == seedCol else 0.0;
      }
    } else {
      slot[0] = 0.0;
      slot[1] = 0.0;
    }
    return;
  }
  slot[0] = xVals[aIdx];
  slot[1] = 1.0 if aIdx == seedCol else 0.0;
}

function evalDynDualSlot(
  m: DaeModel,
  exprId: i32,
  xVals: ptr<f64>,
  seedCol: i32,
  xPrev: ptr<f64>,
  dt: f64,
  slot: ptr<f64>
): void {
  if (exprId < 0) {
    slot[0] = 0.0;
    slot[1] = 0.0;
    return;
  }
  let e: DaeExpr = getExpr(m, exprId);
  if (e.kind == EXPR_CONST) {
    slot[0] = e.val;
    slot[1] = 0.0;
    return;
  }
  if (e.kind == EXPR_VAR) {
    evalVarDualSlot(m, e.varId, false, xVals, seedCol, xPrev, dt, slot);
    return;
  }
  if (e.kind == EXPR_DER) {
    evalVarDualSlot(m, e.varId, true, xVals, seedCol, xPrev, dt, slot);
    return;
  }
  if (e.kind == EXPR_TIME) {
    slot[0] = m.curTime;
    slot[1] = 0.0;
    return;
  }
  if (e.kind == EXPR_PRE) {
    let rvPre: i32 = resolveRootVar(m, e.varId);
    let preOut: f64 = 0.0;
    if (rvPre >= 0) {
      let vPre: DaeVar = getVar(m, rvPre);
      if (m.inWhenRhs != 0 && vPre.variability == DAE_VAR_CONTINUOUS && vPre.isParam == 0) {
        evalVarDualSlot(m, rvPre, false, xVals, -1, xPrev, dt, slot);
        return;
      }
      preOut = vPre.preVal;
    }
    slot[0] = preOut;
    slot[1] = 0.0;
    return;
  }
  if (e.kind == EXPR_CHANGE) {
    let rvChg: i32 = resolveRootVar(m, e.varId);
    let chgOut: f64 = 0.0;
    if (rvChg >= 0) {
      let vc: DaeVar = getVar(m, rvChg);
      let curV: f64 = vc.curVal;
      if (vc.isParam == 0 && vc.variability == DAE_VAR_CONTINUOUS && vc.aliasTo == ALIAS_ACTIVE) {
        let aIdx: i32 = vc.activeIdx if m.simplified != 0 else unsimplifiedUnknownIdx(m, rvChg);
        if (aIdx >= 0 && (xVals as usize) != 0) curV = xVals[aIdx];
      }
      if (m.isInitialPhase == 0 && curV != vc.preVal) chgOut = 1.0;
    }
    slot[0] = chgOut;
    slot[1] = 0.0;
    return;
  }
  if (e.kind == EXPR_INITIAL) {
    slot[0] = 1.0 if m.isInitialPhase != 0 else 0.0;
    slot[1] = 0.0;
    return;
  }
  if (e.kind == EXPR_TERMINAL) {
    slot[0] = 1.0 if m.isTerminalPhase != 0 else 0.0;
    slot[1] = 0.0;
    return;
  }
  if (e.kind == EXPR_IF) {
    evalDynDualSlot(m, e.varId, xVals, seedCol, xPrev, dt, slot);
    let condV: f64 = slot[0];
    let branchId: i32 = e.right;
    if (condV > 0.5) branchId = e.left;
    evalDynDualSlot(m, branchId, xVals, seedCol, xPrev, dt, slot);
    return;
  }
  if (e.kind == EXPR_EDGE) {
    evalDynDualSlot(m, e.left, xVals, seedCol, xPrev, dt, slot);
    let curEdge: f64 = slot[0];
    let edgeOut: f64 = 0.0;
    if (m.isInitialPhase == 0 && curEdge > 0.5 && e.varId == 0) edgeOut = 1.0;
    slot[0] = edgeOut;
    slot[1] = 0.0;
    return;
  }
  if (e.kind == EXPR_SAMPLE) {
    evalDynDualSlot(m, e.left, xVals, seedCol, xPrev, dt, slot);
    let stT: f64 = slot[0];
    evalDynDualSlot(m, e.right, xVals, seedCol, xPrev, dt, slot);
    let ivT: f64 = slot[0];
    let sampOut: f64 = 0.0;
    if (ivT > 0.0 && m.curTime + 1.0e-12 >= stT) {
      if (m.isInitialPhase != 0) {
        if (daeAbs(m.curTime - stT) <= 1.0e-12) sampOut = 1.0;
      } else {
        let kCur: f64 = floorF64((m.curTime - stT + 1.0e-12) / ivT);
        let kPrev: f64 = -1.0;
        if (m.prevTime + 1.0e-12 >= stT) {
          kPrev = floorF64((m.prevTime - stT + 1.0e-12) / ivT);
        }
        if (kCur > kPrev) sampOut = 1.0;
      }
    }
    slot[0] = sampOut;
    slot[1] = 0.0;
    return;
  }
  if (e.kind == EXPR_NEG) {
    evalDynDualSlot(m, e.left, xVals, seedCol, xPrev, dt, slot);
    slot[0] = -slot[0];
    slot[1] = -slot[1];
    return;
  }
  if (e.kind == EXPR_CUSTOM) {
    let nArgs: i32 = e.right;
    if (nArgs <= 0 || nArgs > MAX_CUSTOM_ARITY || m.customArgsPtr == 0) {
      slot[0] = 0.0;
      slot[1] = 0.0;
      return;
    }
    let mark: usize = stdArenaMark();
    let argVals: ptr<f64> = stdAlloc(nArgs * 8) as ptr<f64>;
    let argDers: ptr<f64> = stdAlloc(nArgs * 8) as ptr<f64>;
    let partials: ptr<f64> = stdAlloc(nArgs * 8) as ptr<f64>;
    let argIds: ptr<i32> = m.customArgsPtr as ptr<i32>;
    for (let i: i32 = 0; i < nArgs; i++) {
      evalDynDualSlot(m, argIds[e.left + i], xVals, seedCol, xPrev, dt, slot);
      argVals[i] = slot[0];
      argDers[i] = slot[1];
    }
    let val: f64 = evalCustomOp(e.varId, argVals, nArgs, partials);
    let derAcc: f64 = 0.0;
    for (let i: i32 = 0; i < nArgs; i++) {
      derAcc += partials[i] * argDers[i];
    }
    stdArenaReset(mark);
    slot[0] = val;
    slot[1] = derAcc;
    return;
  }
  evalDynDualSlot(m, e.left, xVals, seedCol, xPrev, dt, slot);
  let lv: f64 = slot[0];
  let ld: f64 = slot[1];
  evalDynDualSlot(m, e.right, xVals, seedCol, xPrev, dt, slot);
  let rv: f64 = slot[0];
  let rd: f64 = slot[1];
  if (e.kind == EXPR_ADD) {
    slot[0] = lv + rv;
    slot[1] = ld + rd;
  } else if (e.kind == EXPR_SUB) {
    slot[0] = lv - rv;
    slot[1] = ld - rd;
  } else if (e.kind == EXPR_MUL) {
    slot[0] = lv * rv;
    slot[1] = ld * rv + lv * rd;
  } else if (e.kind == EXPR_DIV) {
    let denom: f64 = rv * rv;
    slot[0] = lv / rv;
    slot[1] = (ld * rv - lv * rd) / denom;
  } else if (e.kind == EXPR_POW) {
    let ei: i32 = rv as i32;
    if ((ei as f64) == rv && ei >= -64 && ei <= 64) {
      let val: f64 = powConstF64(lv, ei);
      let d: f64 = 0.0 if ei == 0 else (ei as f64) * powConstF64(lv, ei - 1) * ld;
      if (rd != 0.0 && lv > 0.0) d += val * lnApprox(lv) * rd;
      slot[0] = val;
      slot[1] = d;
    } else if (lv > 0.0) {
      let ll: f64 = lnApprox(lv);
      let val: f64 = expApprox(rv * ll);
      slot[0] = val;
      slot[1] = rv * expApprox((rv - 1.0) * ll) * ld + val * ll * rd;
    } else {
      slot[0] = 0.0;
      slot[1] = 0.0;
    }
  } else if (e.kind >= EXPR_CMP_LT && e.kind <= EXPR_CMP_NE) {
    let cmpRes: f64 = 0.0;
    if (e.kind == EXPR_CMP_LT && lv < rv) cmpRes = 1.0;
    else if (e.kind == EXPR_CMP_LE && lv <= rv) cmpRes = 1.0;
    else if (e.kind == EXPR_CMP_GT && lv > rv) cmpRes = 1.0;
    else if (e.kind == EXPR_CMP_GE && lv >= rv) cmpRes = 1.0;
    else if (e.kind == EXPR_CMP_EQ && lv == rv) cmpRes = 1.0;
    else if (e.kind == EXPR_CMP_NE && lv != rv) cmpRes = 1.0;
    slot[0] = cmpRes;
    slot[1] = 0.0;
  } else {
    slot[0] = 0.0;
    slot[1] = 0.0;
  }
}

function evalSymDualSlot(
  m: DaeModel,
  eq: DaeEq,
  nodePtr: usize,
  xVals: ptr<f64>,
  seedCol: i32,
  xPrev: ptr<f64>,
  dt: f64,
  slot: ptr<f64>
): void {
  if (nodePtr == 0) {
    slot[0] = 0.0;
    slot[1] = 0.0;
    return;
  }
  let relAddr: usize = reloc(nodePtr, eq.symDelta);
  let n: SymNode = relAddr as SymNode;
  if (n.kind == NK_FLOAT) {
    slot[0] = n.floatVal;
    slot[1] = 0.0;
    return;
  }
  if (n.kind == NK_INT) {
    slot[0] = n.intVal as f64;
    slot[1] = 0.0;
    return;
  }
  if (n.kind == NK_IDENT || n.kind == NK_MEMBER) {
    let vid: i32 = resolveSymNodeVar(m, eq, relAddr);
    evalVarDualSlot(m, vid, false, xVals, seedCol, xPrev, dt, slot);
    return;
  }
  if (n.kind == NK_CALL) {
    let cname: usize = reloc(n.namePtr, eq.symDelta);
    if (symLitEq(cname, n.nameLen, "der" as usize)) {
      if (n.leftPtr != 0) {
        let argAddr: usize = reloc(n.leftPtr, eq.symDelta);
        let argN: SymNode = argAddr as SymNode;
        if (argN.kind == NK_IDENT || argN.kind == NK_MEMBER) {
          let vid: i32 = resolveSymNodeVar(m, eq, argAddr);
          evalVarDualSlot(m, vid, true, xVals, seedCol, xPrev, dt, slot);
          return;
        }
      }
      slot[0] = 0.0;
      slot[1] = 0.0;
      return;
    }
    let nArgs: i32 = 0;
    let ac: usize = n.leftPtr;
    while (ac != 0) {
      nArgs += 1;
      ac = (reloc(ac, eq.symDelta) as SymNode).nextPtr;
    }
    let opId: i32 = resolveBuiltinOrCustomOp(cname, n.nameLen, nArgs);
    if (opId >= 0 && nArgs > 0 && nArgs <= MAX_CUSTOM_ARITY) {
      let mark: usize = stdArenaMark();
      let argVals: ptr<f64> = stdAlloc(nArgs * 8) as ptr<f64>;
      let argDers: ptr<f64> = stdAlloc(nArgs * 8) as ptr<f64>;
      let partials: ptr<f64> = stdAlloc(nArgs * 8) as ptr<f64>;
      let curA: usize = n.leftPtr;
      let ai: i32 = 0;
      while (curA != 0 && ai < nArgs) {
        evalSymDualSlot(m, eq, curA, xVals, seedCol, xPrev, dt, slot);
        argVals[ai] = slot[0];
        argDers[ai] = slot[1];
        ai += 1;
        curA = (reloc(curA, eq.symDelta) as SymNode).nextPtr;
      }
      let val: f64 = evalCustomOp(opId, argVals, nArgs, partials);
      let derAcc: f64 = 0.0;
      for (let i: i32 = 0; i < nArgs; i++) {
        derAcc += partials[i] * argDers[i];
      }
      stdArenaReset(mark);
      slot[0] = val;
      slot[1] = derAcc;
      return;
    }
    slot[0] = 0.0;
    slot[1] = 0.0;
    return;
  }
  if (n.kind == NK_UNARY) {
    evalSymDualSlot(m, eq, n.leftPtr, xVals, seedCol, xPrev, dt, slot);
    if (n.op == TK_MINUS) {
      slot[0] = -slot[0];
      slot[1] = -slot[1];
    }
    return;
  }
  if (n.kind == NK_BINARY || (n.kind == NK_ASSIGN && n.op == TK_EQ)) {
    evalSymDualSlot(m, eq, n.leftPtr, xVals, seedCol, xPrev, dt, slot);
    let lv: f64 = slot[0];
    let ld: f64 = slot[1];
    evalSymDualSlot(m, eq, n.rightPtr, xVals, seedCol, xPrev, dt, slot);
    let rv: f64 = slot[0];
    let rd: f64 = slot[1];
    if (n.op == TK_PLUS) {
      slot[0] = lv + rv;
      slot[1] = ld + rd;
    } else if (n.op == TK_MINUS || n.op == TK_EQ || n.op == TK_EQEQ) {
      slot[0] = lv - rv;
      slot[1] = ld - rd;
    } else if (n.op == TK_STAR) {
      slot[0] = lv * rv;
      slot[1] = ld * rv + lv * rd;
    } else if (n.op == TK_SLASH) {
      let denom: f64 = rv * rv;
      slot[0] = lv / rv;
      slot[1] = (ld * rv - lv * rd) / denom;
    } else if (n.op == TK_CARET) {
      let expI: i32 = rv as i32;
      slot[0] = powConstF64(lv, expI);
      slot[1] = 0.0 if expI == 0 else (expI as f64) * powConstF64(lv, expI - 1) * ld;
    } else {
      slot[0] = 0.0;
      slot[1] = 0.0;
    }
    return;
  }
  slot[0] = 0.0;
  slot[1] = 0.0;
}

function evalEqDualSlot(
  m: DaeModel,
  eqId: i32,
  xVals: ptr<f64>,
  seedCol: i32,
  xPrev: ptr<f64>,
  dt: f64,
  slot: ptr<f64>
): void {
  let eq: DaeEq = getEq(m, eqId);
  if (eq.isSym != 0) {
    // eq.symNodePtr is already relocated
    let sn: SymNode = eq.symNodePtr as SymNode;
    if ((sn.kind == NK_ASSIGN && sn.op == TK_EQ) || (sn.kind == NK_BINARY && sn.op == TK_EQEQ)) {
      evalSymDualSlot(m, eq, sn.leftPtr, xVals, seedCol, xPrev, dt, slot);
      let lv: f64 = slot[0];
      let ld: f64 = slot[1];
      evalSymDualSlot(m, eq, sn.rightPtr, xVals, seedCol, xPrev, dt, slot);
      slot[0] = lv - slot[0];
      slot[1] = ld - slot[1];
      return;
    }
    // Zero-copy raw expression residual: nodeAddr - symDelta restores base before reloc
    let unrel: usize = eq.symNodePtr - eq.symDelta;
    evalSymDualSlot(m, eq, unrel, xVals, seedCol, xPrev, dt, slot);
    return;
  }
  evalDynDualSlot(m, eq.exprId, xVals, seedCol, xPrev, dt, slot);
}

// ============================================================================
// Linearization (daeLinearize) & Time-Domain Backward Euler + Newton (daeSolve)
// ============================================================================

export function daeLinearize(modelPtr: usize, x0Ptr: ptr<f64>, outJPtr: ptr<f64>): i32 {
  if (modelPtr == 0 || x0Ptr == 0 || outJPtr == 0) return -1;
  let m: DaeModel = modelPtr as DaeModel;
  if (m.simplified == 0) {
    daeStructuralSimplify(modelPtr);
  }
  let nVars: i32 = m.activeVarCount;
  let nEqs: i32 = m.activeEqCount;
  if (nVars <= 0 || nEqs <= 0) return 0;

  let activeEqs: ptr<i32> = m.activeEqsPtr as ptr<i32>;
  let slot: ptr<f64> = m.dualSlotPtr as ptr<f64>;

  for (let col: i32 = 0; col < nVars; col++) {
    for (let row: i32 = 0; row < nEqs; row++) {
      evalEqDualSlot(m, activeEqs[row], x0Ptr, col, x0Ptr, 0.0, slot);
      outJPtr[row * nVars + col] = slot[1];
    }
  }
  return nVars;
}

function solveNewtonDense(
  m: DaeModel,
  n: i32,
  eqList: ptr<i32>,
  xVec: ptr<f64>,
  xPrev: ptr<f64>,
  dt: f64,
  fVec: ptr<f64>,
  jMat: ptr<f64>,
  slot: ptr<f64>
): bool {
  for (let it: i32 = 0; it < 24; it++) {
    let maxRes: f64 = 0.0;
    for (let col: i32 = 0; col < n; col++) {
      for (let row: i32 = 0; row < n; row++) {
        evalEqDualSlot(m, eqList[row], xVec, col, xPrev, dt, slot);
        let fv: f64 = slot[0];
        if (col == 0) {
          fVec[row] = fv;
          let af: f64 = daeAbs(fv);
          if (af > maxRes) maxRes = af;
        }
        jMat[row * n + col] = slot[1];
      }
    }
    if (maxRes < 1.0e-12) return true;
    let iterMark: usize = stdArenaMark();
    let stepSize: f64 = newtonStepDense(n, xVec, fVec, jMat);
    stdArenaReset(iterMark);
    if (stepSize < 0.0) return false;
    if (stepSize < 1.0e-12) return true;
  }
  return true;
}

function solveNewtonBlt(
  m: DaeModel,
  n: i32,
  activeEqs: ptr<i32>,
  sccCnt: i32,
  sccEqOff: ptr<i32>,
  sccEqList: ptr<i32>,
  sccVarOff: ptr<i32>,
  sccVarList: ptr<i32>,
  xVec: ptr<f64>,
  xPrev: ptr<f64>,
  dt: f64,
  xSub: ptr<f64>,
  fVec: ptr<f64>,
  jMat: ptr<f64>,
  slot: ptr<f64>
): bool {
  for (let cid: i32 = 0; cid < sccCnt; cid++) {
    let eStart: i32 = sccEqOff[cid];
    let eEnd: i32 = sccEqOff[cid + 1];
    let k: i32 = eEnd - eStart;
    if (k <= 0) continue;
    let vStart: i32 = sccVarOff[cid];
    if (k == 1) {
      let eqId: i32 = activeEqs[sccEqList[eStart]];
      let vCol: i32 = sccVarList[vStart];
      let conv1: bool = false;
      for (let it: i32 = 0; it < 24; it++) {
        evalEqDualSlot(m, eqId, xVec, vCol, xPrev, dt, slot);
        let fv: f64 = slot[0];
        if (daeAbs(fv) < 1.0e-12) {
          conv1 = true;
          break;
        }
        let df: f64 = slot[1];
        if (daeAbs(df) < 1.0e-15) return false;
        let dx: f64 = fv / df;
        xVec[vCol] = xVec[vCol] - dx;
        if (daeAbs(dx) < 1.0e-12) {
          conv1 = true;
          break;
        }
      }
      if (!conv1) {
        evalEqDualSlot(m, eqId, xVec, -1, xPrev, dt, slot);
        if (daeAbs(slot[0]) > 1.0e-8) return false;
      }
    } else {
      for (let i: i32 = 0; i < k; i++) xSub[i] = xVec[sccVarList[vStart + i]];
      let convK: bool = false;
      for (let it: i32 = 0; it < 24; it++) {
        let maxRes: f64 = 0.0;
        for (let c: i32 = 0; c < k; c++) {
          let vCol: i32 = sccVarList[vStart + c];
          xVec[vCol] = xSub[c];
        }
        for (let c: i32 = 0; c < k; c++) {
          let vCol: i32 = sccVarList[vStart + c];
          for (let r: i32 = 0; r < k; r++) {
            let eqId: i32 = activeEqs[sccEqList[eStart + r]];
            evalEqDualSlot(m, eqId, xVec, vCol, xPrev, dt, slot);
            let fv: f64 = slot[0];
            if (c == 0) {
              fVec[r] = fv;
              let af: f64 = daeAbs(fv);
              if (af > maxRes) maxRes = af;
            }
            jMat[r * k + c] = slot[1];
          }
        }
        if (maxRes < 1.0e-12) {
          convK = true;
          break;
        }
        let iterMark: usize = stdArenaMark();
        let stepSize: f64 = newtonStepDense(k, xSub, fVec, jMat);
        stdArenaReset(iterMark);
        if (stepSize < 0.0) return false;
        for (let i: i32 = 0; i < k; i++) xVec[sccVarList[vStart + i]] = xSub[i];
        if (stepSize < 1.0e-12) {
          convK = true;
          break;
        }
      }
      if (!convK) return false;
    }
  }
  return true;
}

function exprHasTimeOrState(m: DaeModel, exprId: i32, depth: i32): bool {
  if (exprId < 0 || depth > 32) return false;
  let e: DaeExpr = getExpr(m, exprId);
  if (e.kind == EXPR_TIME || e.kind == EXPR_DER) return true;
  if (e.kind == EXPR_VAR) {
    let rv: i32 = resolveRootVar(m, e.varId);
    if (rv < 0) return false;
    let v: DaeVar = getVar(m, rv);
    return v.isParam == 0 && v.variability == DAE_VAR_CONTINUOUS && v.aliasTo != ALIAS_CONST;
  }
  if (e.kind == EXPR_CONST || e.kind == EXPR_PRE || e.kind == EXPR_INITIAL || e.kind == EXPR_TERMINAL) return false;
  if (e.kind == EXPR_IF && exprHasTimeOrState(m, e.varId, depth + 1)) return true;
  return exprHasTimeOrState(m, e.left, depth + 1) || exprHasTimeOrState(m, e.right, depth + 1);
}

function collectEqCmpIds(
  m: DaeModel,
  exprId: i32,
  outIds: ptr<i32>,
  outCnt: ptr<i32>,
  maxCnt: i32,
  depth: i32
): void {
  if (exprId < 0 || depth > 48 || outCnt[0] >= maxCnt) return;
  let e: DaeExpr = getExpr(m, exprId);
  if (e.kind >= EXPR_CMP_LT && e.kind <= EXPR_CMP_GE && exprHasTimeOrState(m, exprId, 0)) {
    let nCur: i32 = outCnt[0];
    let dup: bool = false;
    for (let i: i32 = 0; i < nCur; i++) {
      if (outIds[i] == exprId) {
        dup = true;
        break;
      }
    }
    if (!dup) {
      outIds[nCur] = exprId;
      outCnt[0] = nCur + 1;
    }
  }
  if (e.kind == EXPR_CUSTOM) {
    let nArgs: i32 = e.right;
    if (nArgs > 0 && m.customArgsPtr != 0) {
      let argIds: ptr<i32> = m.customArgsPtr as ptr<i32>;
      for (let i: i32 = 0; i < nArgs; i++) {
        collectEqCmpIds(m, argIds[e.left + i], outIds, outCnt, maxCnt, depth + 1);
      }
    }
    return;
  }
  if (e.kind == EXPR_IF) collectEqCmpIds(m, e.varId, outIds, outCnt, maxCnt, depth + 1);
  collectEqCmpIds(m, e.left, outIds, outCnt, maxCnt, depth + 1);
  collectEqCmpIds(m, e.right, outIds, outCnt, maxCnt, depth + 1);
}

function syncVarsFromVec(m: DaeModel, n: i32, activeVars: ptr<i32>, xVec: ptr<f64>): void {
  for (let i: i32 = 0; i < n; i++) {
    getVar(m, activeVars[i]).curVal = xVec[i];
  }
  for (let i: i32 = 0; i < m.varCount; i++) {
    let va: DaeVar = getVar(m, i);
    if (va.aliasTo >= 0) {
      let rva: i32 = resolveRootVar(m, i);
      if (rva >= 0) {
        let rRoot: DaeVar = getVar(m, rva);
        va.curVal = rRoot.aliasConst if rRoot.aliasTo == ALIAS_CONST else rRoot.curVal;
      }
    }
  }
}

function markInitExprTouches(
  m: DaeModel,
  exprId: i32,
  varFlags: ptr<i32>,
  derFlags: ptr<i32>,
  depth: i32
): bool {
  if (exprId < 0 || depth > 48) return false;
  let e: DaeExpr = getExpr(m, exprId);
  if (e.kind == EXPR_VAR) {
    let rv: i32 = resolveRootVar(m, e.varId);
    if (rv >= 0) {
      let v: DaeVar = getVar(m, rv);
      if (v.activeIdx >= 0) {
        varFlags[v.activeIdx] = 1;
        return true;
      }
    }
    return false;
  }
  if (e.kind == EXPR_DER) {
    let rv: i32 = resolveRootVar(m, e.varId);
    if (rv >= 0) {
      let v: DaeVar = getVar(m, rv);
      if (v.activeIdx >= 0) {
        derFlags[v.activeIdx] = 1;
        return true;
      }
    }
    return false;
  }
  if (e.kind == EXPR_CONST || e.kind == EXPR_TIME || e.kind == EXPR_PRE || e.kind == EXPR_CHANGE || e.kind == EXPR_INITIAL || e.kind == EXPR_TERMINAL) {
    return false;
  }
  if (e.kind == EXPR_CUSTOM) {
    let anyC: bool = false;
    let nArgs: i32 = e.right;
    if (nArgs > 0 && m.customArgsPtr != 0) {
      let argIds: ptr<i32> = m.customArgsPtr as ptr<i32>;
      for (let i: i32 = 0; i < nArgs; i++) {
        if (markInitExprTouches(m, argIds[e.left + i], varFlags, derFlags, depth + 1)) anyC = true;
      }
    }
    return anyC;
  }
  let touched: bool = false;
  if (e.kind == EXPR_IF && markInitExprTouches(m, e.varId, varFlags, derFlags, depth + 1)) touched = true;
  if (markInitExprTouches(m, e.left, varFlags, derFlags, depth + 1)) touched = true;
  if (markInitExprTouches(m, e.right, varFlags, derFlags, depth + 1)) touched = true;
  return touched;
}

function solveInitNK(
  m: DaeModel,
  n: i32,
  k: i32,
  activeVars: ptr<i32>,
  activeEqs: ptr<i32>,
  initEqs: ptr<i32>,
  nInitUse: i32,
  pinActiveIdx: ptr<i32>,
  xVec: ptr<f64>,
  xdotActiveOut: ptr<f64>,
  stateMap: ptr<i32>,
  slot: ptr<f64>
): bool {
  let nTot: i32 = n + k;
  let mark: usize = stdArenaMark();
  let zVec: ptr<f64> = stdAlloc(nTot * 8) as ptr<f64>;
  let fInit: ptr<f64> = stdAlloc(nTot * 8) as ptr<f64>;
  let jInit: ptr<f64> = stdAlloc(nTot * nTot * 8) as ptr<f64>;
  let startVals: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;
  for (let i: i32 = 0; i < n; i++) {
    let sv: f64 = getVar(m, activeVars[i]).startVal;
    startVals[i] = sv;
    zVec[i] = xVec[i];
  }
  for (let i: i32 = 0; i < k; i++) zVec[n + i] = 0.0;

  let xdotPtr: usize = (zVec as usize) + ((n * 8) as usize);
  m.initDerPtr = xdotPtr;
  m.initStateMapPtr = stateMap as usize;

  let conv: bool = false;
  let nPins: i32 = k - nInitUse;
  for (let it: i32 = 0; it < 24; it++) {
    let maxRes: f64 = 0.0;
    for (let col: i32 = 0; col < nTot; col++) {
      for (let row: i32 = 0; row < n; row++) {
        evalEqDualSlot(m, activeEqs[row], zVec, col, zVec, 0.0, slot);
        if (col == 0) {
          let fv: f64 = slot[0];
          fInit[row] = fv;
          let af: f64 = daeAbs(fv);
          if (af > maxRes) maxRes = af;
        }
        jInit[row * nTot + col] = slot[1];
      }
      for (let ii: i32 = 0; ii < nInitUse; ii++) {
        let row: i32 = n + ii;
        evalEqDualSlot(m, initEqs[ii], zVec, col, zVec, 0.0, slot);
        if (col == 0) {
          let fv: f64 = slot[0];
          fInit[row] = fv;
          let af: f64 = daeAbs(fv);
          if (af > maxRes) maxRes = af;
        }
        jInit[row * nTot + col] = slot[1];
      }
      for (let pi: i32 = 0; pi < nPins; pi++) {
        let row: i32 = n + nInitUse + pi;
        let aIdx: i32 = pinActiveIdx[pi];
        if (col == 0) {
          let fv: f64 = zVec[aIdx] - startVals[aIdx];
          fInit[row] = fv;
          let af: f64 = daeAbs(fv);
          if (af > maxRes) maxRes = af;
        }
        jInit[row * nTot + col] = 1.0 if col == aIdx else 0.0;
      }
    }
    if (maxRes < 1.0e-11) {
      conv = true;
      break;
    }
    let iterMark: usize = stdArenaMark();
    let stepSize: f64 = newtonStepDense(nTot, zVec, fInit, jInit);
    stdArenaReset(iterMark);
    if (stepSize < 0.0) {
      conv = false;
      break;
    }
    if (stepSize < 1.0e-11) {
      conv = true;
      break;
    }
  }

  m.initDerPtr = 0;
  m.initStateMapPtr = 0;

  if (conv) {
    for (let i: i32 = 0; i < n; i++) {
      let zv: f64 = zVec[i];
      if (zv == zv && zv < 1.0e300 && zv > -1.0e300) {
        xVec[i] = zv;
      }
      if ((xdotActiveOut as usize) != 0) {
        let si: i32 = stateMap[i];
        if (si >= 0) {
          let dv: f64 = zVec[n + si];
          xdotActiveOut[i] = dv if (dv == dv && dv < 1.0e300 && dv > -1.0e300) else 0.0;
        } else {
          xdotActiveOut[i] = 0.0;
        }
      }
    }
  }
  stdArenaReset(mark);
  return conv;
}

function solveConsistentInit(
  m: DaeModel,
  n: i32,
  activeVars: ptr<i32>,
  activeEqs: ptr<i32>,
  xVec: ptr<f64>,
  xdotActiveOut: ptr<f64>,
  fVec: ptr<f64>,
  jMat: ptr<f64>,
  slot: ptr<f64>
): void {
  if (n <= 0) return;
  let mark: usize = stdArenaMark();
  let initEqs: ptr<i32> = stdAlloc((m.eqCount if m.eqCount > 0 else 1) * 4) as ptr<i32>;
  let initHasVar: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  let initHasDer: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  let tmpVarFlags: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  let tmpDerFlags: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  let nInit: i32 = 0;

  for (let i: i32 = 0; i < m.eqCount; i++) {
    let eq: DaeEq = getEq(m, i);
    if (eq.isInitial == 0 || eq.eliminated != 0) continue;
    // Handle `pre(v) = rhs` initial equations directly
    if (eq.isSym == 0 && eq.exprId >= 0) {
      let ee: DaeExpr = getExpr(m, eq.exprId);
      if (ee.kind == EXPR_SUB && ee.left >= 0) {
        let le: DaeExpr = getExpr(m, ee.left);
        if (le.kind == EXPR_PRE) {
          let rv: i32 = resolveRootVar(m, le.varId);
          if (rv >= 0) {
            evalDynDualSlot(m, ee.right, xVec, -1, xVec, 0.0, slot);
            let tv: DaeVar = getVar(m, rv);
            tv.preVal = slot[0];
            tv.curVal = slot[0];
          }
          continue;
        }
      }
    }
    if (eq.isSym != 0) {
      initEqs[nInit] = i;
      nInit += 1;
      continue;
    }
    for (let u: i32 = 0; u < n; u++) {
      tmpVarFlags[u] = 0;
      tmpDerFlags[u] = 0;
    }
    if (markInitExprTouches(m, eq.exprId, tmpVarFlags, tmpDerFlags, 0)) {
      initEqs[nInit] = i;
      nInit += 1;
      for (let u: i32 = 0; u < n; u++) {
        if (tmpVarFlags[u] != 0) initHasVar[u] = 1;
        if (tmpDerFlags[u] != 0) initHasDer[u] = 1;
      }
    }
  }

  if (nInit == n) {
    solveNewtonDense(m, n, initEqs, xVec, xVec, 0.0, fVec, jMat, slot);
    stdArenaReset(mark);
    return;
  }

  let stateMap: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  let stateActiveIdx: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  let k: i32 = 0;
  for (let i: i32 = 0; i < n; i++) {
    if (getVar(m, activeVars[i]).isState != 0) {
      stateMap[i] = k;
      stateActiveIdx[k] = i;
      k += 1;
    } else {
      stateMap[i] = -1;
    }
  }

  let anyZeroOrDer: bool = false;
  for (let s: i32 = 0; s < k; s++) {
    let aIdx: i32 = stateActiveIdx[s];
    if (initHasDer[aIdx] != 0 || (initHasVar[aIdx] != 0 && getVar(m, activeVars[aIdx]).startVal == 0.0)) {
      anyZeroOrDer = true;
      break;
    }
  }
  let ok: bool = false;
  if (nInit > 0 && nInit <= k && (nInit == k || anyZeroOrDer)) {
    let nPins: i32 = k - nInit;
    let pinActiveIdx: ptr<i32> = stdAlloc((nPins if nPins > 0 else 1) * 4) as ptr<i32>;
    let statePinned: ptr<i32> = stdAlloc((k if k > 0 else 1) * 4) as ptr<i32>;
    let pPos: i32 = 0;
    for (let s: i32 = 0; s < k && pPos < nPins; s++) {
      let aIdx: i32 = stateActiveIdx[s];
      if (initHasVar[aIdx] == 0 && initHasDer[aIdx] == 0) {
        pinActiveIdx[pPos] = aIdx;
        statePinned[s] = 1;
        pPos += 1;
      }
    }
    for (let s: i32 = 0; s < k && pPos < nPins; s++) {
      if (statePinned[s] != 0) continue;
      let aIdx: i32 = stateActiveIdx[s];
      if (initHasVar[aIdx] == 0) {
        pinActiveIdx[pPos] = aIdx;
        statePinned[s] = 1;
        pPos += 1;
      }
    }
    for (let s: i32 = 0; s < k && pPos < nPins; s++) {
      if (statePinned[s] != 0) continue;
      pinActiveIdx[pPos] = stateActiveIdx[s];
      statePinned[s] = 1;
      pPos += 1;
    }
    if (pPos == nPins) {
      ok = solveInitNK(m, n, k, activeVars, activeEqs, initEqs, nInit, pinActiveIdx, xVec, xdotActiveOut, stateMap, slot);
    }
  }

  if (!ok) {
    let pinAll: ptr<i32> = stdAlloc((k if k > 0 else 1) * 4) as ptr<i32>;
    for (let s: i32 = 0; s < k; s++) pinAll[s] = stateActiveIdx[s];
    solveInitNK(m, n, k, activeVars, activeEqs, initEqs, 0, pinAll, xVec, xdotActiveOut, stateMap, slot);
  }
  stdArenaReset(mark);
}

export function daeSolve(modelPtr: usize, tEnd: f64, steps: i32, outStates: ptr<f64>): i32 {
  if (modelPtr == 0 || steps <= 0 || tEnd <= 0.0 || outStates == 0) return -1;
  let m: DaeModel = modelPtr as DaeModel;
  if (m.simplified == 0) {
    daeStructuralSimplify(modelPtr);
  }
  let n: i32 = m.activeVarCount;
  let mEq: i32 = m.activeEqCount;
  if (n == 0 && mEq == 0) return 0;
  if (n != mEq || n <= 0) return -1;

  let mark: usize = stdArenaMark();
  let activeVars: ptr<i32> = m.activeVarsPtr as ptr<i32>;
  let activeEqs: ptr<i32> = m.activeEqsPtr as ptr<i32>;
  let slot: ptr<f64> = m.dualSlotPtr as ptr<f64>;

  let xVec: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;
  let xPrev: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;
  let xPrev2: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;
  let xPrev3: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;
  let xPred: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;
  let xdot0: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;
  let xInterp: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;
  let xSave: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;
  let fVec: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;
  let jMat: ptr<f64> = stdAlloc(n * n * 8) as ptr<f64>;
  let isStateActive: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  let stateActiveCnt: i32 = 0;
  for (let i: i32 = 0; i < n; i++) {
    if (getVar(m, activeVars[i]).isState != 0) {
      isStateActive[i] = 1;
      stateActiveCnt += 1;
    } else {
      isStateActive[i] = 0;
    }
  }
  if (stateActiveCnt == 0) {
    for (let i: i32 = 0; i < n; i++) isStateActive[i] = 1;
  }

  // Build BLT block schedule when structural simplification produced >1 regular SCCs
  let bltOk: bool = false;
  let sccCnt: i32 = m.sccCount;
  let sccEqOff: ptr<i32> = 0 as ptr<i32>;
  let sccEqList: ptr<i32> = 0 as ptr<i32>;
  let sccVarOff: ptr<i32> = 0 as ptr<i32>;
  let sccVarList: ptr<i32> = 0 as ptr<i32>;
  if (m.structuralSingular == 0 && sccCnt > 1 && m.eqOfActiveVarPtr != 0) {
    sccEqOff = stdAlloc((sccCnt + 1) * 4) as ptr<i32>;
    sccEqList = stdAlloc(n * 4) as ptr<i32>;
    sccVarOff = stdAlloc((sccCnt + 1) * 4) as ptr<i32>;
    sccVarList = stdAlloc(n * 4) as ptr<i32>;
    let eqOfVar: ptr<i32> = m.eqOfActiveVarPtr as ptr<i32>;
    let eqPos: i32 = 0;
    let varPos: i32 = 0;
    bltOk = true;
    for (let cid: i32 = 0; cid < sccCnt; cid++) {
      sccEqOff[cid] = eqPos;
      for (let r: i32 = 0; r < n; r++) {
        if (getEq(m, activeEqs[r]).sccId == cid) {
          sccEqList[eqPos] = r;
          eqPos += 1;
        }
      }
      sccVarOff[cid] = varPos;
      for (let u: i32 = 0; u < n; u++) {
        let pe: i32 = eqOfVar[u];
        if (pe >= 0 && pe < n && getEq(m, activeEqs[pe]).sccId == cid) {
          sccVarList[varPos] = u;
          varPos += 1;
        }
      }
      if ((eqPos - sccEqOff[cid]) != (varPos - sccVarOff[cid]) || (eqPos - sccEqOff[cid]) <= 0) {
        bltOk = false;
        break;
      }
    }
    sccEqOff[sccCnt] = eqPos;
    sccVarOff[sccCnt] = varPos;
    if (eqPos != n || varPos != n) bltOk = false;
  }

  // Collect continuous relation crossing expressions in active equations (depending on time or continuous vars)
  let maxIfCond: i32 = m.exprCount if m.exprCount > 0 else 1;
  let ifCondIds: ptr<i32> = stdAlloc(maxIfCond * 4) as ptr<i32>;
  let ifCondCntBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  ifCondCntBox[0] = 0;
  for (let r: i32 = 0; r < n; r++) {
    let eqC: DaeEq = getEq(m, activeEqs[r]);
    if (eqC.isSym == 0 && eqC.exprId >= 0) {
      collectEqCmpIds(m, eqC.exprId, ifCondIds, ifCondCntBox, maxIfCond, 0);
    }
  }
  let ifCondCnt: i32 = ifCondCntBox[0];

  m.curTime = 0.0;
  m.prevTime = 0.0;
  m.lastEventTime = -1.0;
  m.useBdf2Step = 0;
  m.xPrev2Ptr = 0;
  m.bdfC0 = 0.0;
  m.bdfC1 = 0.0;
  m.bdfC2 = 0.0;
  m.inWhenRhs = 0;
  m.isInitialPhase = 1;
  m.isTerminalPhase = 0;
  m.terminated = 0;
  m.assertFailed = 0;
  m.completedSteps = 0;

  for (let i: i32 = 0; i < m.varCount; i++) {
    let vInit: DaeVar = getVar(m, i);
    vInit.preVal = vInit.startVal;
    vInit.curVal = vInit.startVal;
  }
  for (let i: i32 = 0; i < n; i++) {
    let sv: f64 = getVar(m, activeVars[i]).startVal;
    xVec[i] = sv;
    xPrev[i] = sv;
    xPrev2[i] = sv;
    xPrev3[i] = sv;
    xdot0[i] = 0.0;
  }

  // Consistent DAE initialization phase at t = 0.0
  solveConsistentInit(m, n, activeVars, activeEqs, xVec, xdot0, fVec, jMat, slot);
  for (let i: i32 = 0; i < n; i++) {
    let tv0: DaeVar = getVar(m, activeVars[i]);
    tv0.curVal = xVec[i];
    tv0.preVal = xVec[i];
    xPrev[i] = xVec[i];
    xPrev2[i] = xVec[i];
    xPrev3[i] = xVec[i];
  }
  syncVarsFromVec(m, n, activeVars, xVec);

  // Initialize edge() states and evaluate t = 0 sample()/initial() when triggers
  for (let ei: i32 = 0; ei < m.exprCount; ei++) {
    let ee: DaeExpr = getExpr(m, ei);
    if (ee.kind == EXPR_EDGE) {
      evalDynDualSlot(m, ee.left, xVec, -1, xVec, 0.0, slot);
      ee.varId = 1 if slot[0] > 0.5 else 0;
    }
  }
  for (let wi: i32 = 0; wi < m.whenCount; wi++) {
    let w0: DaeWhenClause = getWhen(m, wi);
    if (w0.isAlgorithm == 0 && w0.condExprId >= 0) {
      evalDynDualSlot(m, w0.condExprId, xVec, -1, xVec, 0.0, slot);
      let initC: i32 = 1 if slot[0] > 0.5 else 0;
      let ce0: DaeExpr = getExpr(m, w0.condExprId);
      if (initC != 0 && (ce0.kind == EXPR_SAMPLE || ce0.kind == EXPR_INITIAL)) {
        m.lastEventTime = 0.0;
        if (w0.actionKind == DAE_ACT_TERMINATE) {
          m.terminated = 1;
          m.isTerminalPhase = 1;
        } else if (w0.actionKind == DAE_ACT_ASSERT) {
          evalDynDualSlot(m, w0.rhsExprId, xVec, -1, xVec, 0.0, slot);
          if (slot[0] <= 0.5) {
            m.assertFailed = 1;
            m.terminated = 1;
          }
        } else {
          evalDynDualSlot(m, w0.rhsExprId, xVec, -1, xVec, 0.0, slot);
          let tv0: DaeVar = getVar(m, w0.targetVarId);
          let nv0: f64 = slot[0];
          if (tv0.varType == DAE_TYPE_INT || tv0.varType == DAE_TYPE_ENUM) nv0 = (nv0 as i32) as f64;
          else if (tv0.varType == DAE_TYPE_BOOL) nv0 = 1.0 if nv0 > 0.5 else 0.0;
          tv0.curVal = nv0;
          if (w0.actionKind == DAE_ACT_REINIT && tv0.activeIdx >= 0) {
            xVec[tv0.activeIdx] = nv0;
            xPrev[tv0.activeIdx] = nv0;
            xPrev2[tv0.activeIdx] = nv0;
          }
        }
      }
      w0.prevCond = initC;
    } else {
      w0.prevCond = 0;
    }
  }

  // Evaluate initial assertions / terminate hooks
  for (let ai: i32 = 0; ai < m.assertCount; ai++) {
    let ar: DaeAssertRec = getAssertRec(m, ai);
    if (ar.isTerminate != 0 && ar.isInitial != 0) {
      m.terminated = 1;
      m.isTerminalPhase = 1;
    } else if (ar.isInitial != 0 && ar.condExprId >= 0) {
      evalDynDualSlot(m, ar.condExprId, xVec, -1, xVec, 0.0, slot);
      if (slot[0] <= 0.5) {
        m.assertFailed = 1;
        m.terminated = 1;
      }
    }
  }
  if (m.terminated != 0) {
    m.isInitialPhase = 0;
    stdArenaReset(mark);
    return -2 if m.assertFailed != 0 else n;
  }

  let dtOut: f64 = tEnd / (steps as f64);
  let hCur: f64 = dtOut;
  let hMin: f64 = dtOut * 1.0e-5;
  let hPrev: f64 = 0.0;
  let hPrev2: f64 = 0.0;
  let hasH1: bool = false;
  let hasH2: bool = false;
  let rtol: f64 = 8.0e-6;
  let atol: f64 = 1.0e-8;
  let hadReinit: bool = false;
  let reinitFired: ptr<i32> = stdAlloc((m.whenCount if m.whenCount > 0 else 1) * 4) as ptr<i32>;
  let reinitVals: ptr<f64> = stdAlloc((m.whenCount if m.whenCount > 0 else 1) * 8) as ptr<f64>;

  for (let s: i32 = 0; s < steps; s++) {
    let tEndStep: f64 = ((s + 1) as f64) * dtOut;
    let tSub: f64 = m.curTime;
    let subCount: i32 = 0;

    while (tSub < tEndStep - 1.0e-12 * dtOut && subCount < 512 && m.terminated == 0) {
      subCount += 1;
      let tRem: f64 = tEndStep - tSub;
      let hTry: f64 = hCur if hCur < tRem else tRem;
      if (tRem - hTry < 1.0e-9 * dtOut || subCount >= 500) {
        hTry = tRem;
      }

      m.isInitialPhase = 0;
      m.isTerminalPhase = 1 if (s == steps - 1 && tSub + hTry >= tEndStep - 1.0e-12 * dtOut) else 0;
      m.prevTime = tSub;
      m.curTime = tSub + hTry;
      for (let i: i32 = 0; i < m.varCount; i++) {
        let vs: DaeVar = getVar(m, i);
        vs.preVal = vs.curVal;
      }
      for (let i: i32 = 0; i < n; i++) {
        xPrev[i] = xVec[i];
        xSave[i] = xVec[i];
      }

      // Compute predictor xPred (quadratic Lagrange when 3 history points exist)
      if (hasH2 && !hadReinit && m.solverMethod == DAE_SOLVER_BDF2 && hPrev > 0.0 && hPrev2 > 0.0) {
        let denomL: f64 = hPrev * hPrev2 * (hPrev + hPrev2);
        let l0: f64 = (hTry * (hTry + hPrev) * hPrev) / denomL;
        let l1: f64 = (-hTry * (hTry + hPrev + hPrev2) * (hPrev + hPrev2)) / denomL;
        let l2: f64 = ((hTry + hPrev) * (hTry + hPrev + hPrev2) * hPrev2) / denomL;
        for (let i: i32 = 0; i < n; i++) {
          xPred[i] = l0 * xPrev3[i] + l1 * xPrev2[i] + l2 * xPrev[i];
          if (ifCondCnt == 0 && m.whenCount == 0) xVec[i] = xPred[i];
        }
      } else if (hasH1 && !hadReinit && hPrev > 0.0) {
        let rLin: f64 = hTry / hPrev;
        for (let i: i32 = 0; i < n; i++) {
          xPred[i] = xPrev[i] + rLin * (xPrev[i] - xPrev2[i]);
          if (ifCondCnt == 0 && m.whenCount == 0) xVec[i] = xPred[i];
        }
      } else if (!hasH1 && !hadReinit) {
        for (let i: i32 = 0; i < n; i++) {
          xPred[i] = xPrev[i] + hTry * xdot0[i];
        }
      } else {
        for (let i: i32 = 0; i < n; i++) {
          xPred[i] = xPrev[i];
        }
      }

      if (hasH1 && !hadReinit && m.solverMethod == DAE_SOLVER_BDF2 && hPrev > 0.0) {
        let rBdf: f64 = hTry / hPrev;
        let dBdf: f64 = hTry * (1.0 + rBdf);
        m.useBdf2Step = 1;
        m.xPrev2Ptr = xPrev2 as usize;
        m.bdfC0 = (1.0 + 2.0 * rBdf) / dBdf;
        m.bdfC1 = -(1.0 + rBdf) / hTry;
        m.bdfC2 = (rBdf * rBdf) / dBdf;
      } else {
        m.useBdf2Step = 0;
        m.xPrev2Ptr = 0;
        m.bdfC0 = 0.0;
        m.bdfC1 = 0.0;
        m.bdfC2 = 0.0;
      }

      let stepOk: bool = false;
      if (bltOk) {
        stepOk = solveNewtonBlt(m, n, activeEqs, sccCnt, sccEqOff, sccEqList, sccVarOff, sccVarList, xVec, xPrev, hTry, xInterp, fVec, jMat, slot);
        if (!stepOk) {
          for (let i: i32 = 0; i < n; i++) xVec[i] = xSave[i];
        }
      }
      if (!stepOk) {
        stepOk = solveNewtonDense(m, n, activeEqs, xVec, xPrev, hTry, fVec, jMat, slot);
      }
      if (!stepOk) {
        for (let i: i32 = 0; i < n; i++) xVec[i] = xSave[i];
        if (hTry > hMin * 1.5 && subCount < 500) {
          hCur = hTry * 0.5;
          if (hCur < hMin) hCur = hMin;
          m.curTime = tSub;
          continue;
        }
        m.useBdf2Step = 0;
        m.xPrev2Ptr = 0;
        m.bdfC0 = 0.0;
        stdArenaReset(mark);
        return -1;
      }

      // Adaptive LTE check for BDF2 and initial Backward Euler / 2-point transition steps
      let errNorm: f64 = 0.0;
      if (hasH2 && !hadReinit && m.solverMethod == DAE_SOLVER_BDF2 && hTry > hMin * 1.5 && subCount < 500) {
        for (let i: i32 = 0; i < n; i++) {
          if (isStateActive[i] == 0) continue;
          let ax: f64 = daeAbs(xVec[i]);
          let ap: f64 = daeAbs(xPrev[i]);
          let sc: f64 = atol + rtol * (ax if ax > ap else ap);
          let eVal: f64 = (daeAbs(xVec[i] - xPred[i]) * 0.25) / sc;
          if (eVal > errNorm) errNorm = eVal;
        }
        if (errNorm > 1.0) {
          for (let i: i32 = 0; i < n; i++) xVec[i] = xSave[i];
          hCur = hTry * 0.5;
          if (hCur < hMin) hCur = hMin;
          m.curTime = tSub;
          continue;
        }
      } else if (hasH1 && !hasH2 && !hadReinit && m.solverMethod == DAE_SOLVER_BDF2 && hTry > hMin * 1.5 && subCount < 500) {
        for (let i: i32 = 0; i < n; i++) {
          if (isStateActive[i] == 0) continue;
          let ax: f64 = daeAbs(xVec[i]);
          let ap: f64 = daeAbs(xPrev[i]);
          let sc: f64 = atol + rtol * (ax if ax > ap else ap);
          let eVal: f64 = (daeAbs(xVec[i] - xPred[i]) * 0.15) / sc;
          if (eVal > errNorm) errNorm = eVal;
        }
        if (errNorm > 1.0) {
          for (let i: i32 = 0; i < n; i++) xVec[i] = xSave[i];
          hCur = hTry * 0.5;
          if (hCur < hMin) hCur = hMin;
          m.curTime = tSub;
          continue;
        }
      } else if (!hasH1 && !hadReinit && m.solverMethod == DAE_SOLVER_BDF2 && hTry > hMin * 1.5 && subCount < 500) {
        for (let i: i32 = 0; i < n; i++) {
          if (isStateActive[i] == 0) continue;
          let ax: f64 = daeAbs(xVec[i]);
          let ap: f64 = daeAbs(xPrev[i]);
          let sc: f64 = atol + rtol * (ax if ax > ap else ap);
          let eVal: f64 = (daeAbs(xVec[i] - xPred[i]) * 0.5) / sc;
          if (eVal > errNorm) errNorm = eVal;
        }
        if (errNorm > 1.0) {
          for (let i: i32 = 0; i < n; i++) xVec[i] = xSave[i];
          hCur = hTry * 0.5;
          if (hCur < hMin) hCur = hMin;
          m.curTime = tSub;
          continue;
        }
      }

      let didCross: bool = false;
      // Relation zero-crossing localization for time/state-dependent `if` and comparison expressions
      if (ifCondCnt > 0) {
        let savedT: f64 = m.curTime;
        let earliestMid: f64 = 2.0;
        let earliestLo: f64 = 0.0;
        let anyIfCross: bool = false;
        for (let ii: i32 = 0; ii < ifCondCnt; ii++) {
          let cidExpr: i32 = ifCondIds[ii];
          m.curTime = m.prevTime;
          evalDynDualSlot(m, cidExpr, xPrev, -1, xPrev, hTry, slot);
          let c0: i32 = 1 if slot[0] > 0.5 else 0;
          m.curTime = savedT;
          evalDynDualSlot(m, cidExpr, xVec, -1, xPrev, hTry, slot);
          let c1: i32 = 1 if slot[0] > 0.5 else 0;
          if (c0 != c1) {
            anyIfCross = true;
            let lo: f64 = 0.0;
            let hi: f64 = 1.0;
            for (let bi: i32 = 0; bi < 16; bi++) {
              let mid: f64 = 0.5 * (lo + hi);
              for (let k: i32 = 0; k < n; k++) xInterp[k] = xPrev[k] + mid * (xVec[k] - xPrev[k]);
              m.curTime = m.prevTime + mid * hTry;
              evalDynDualSlot(m, cidExpr, xInterp, -1, xPrev, hTry, slot);
              let cm: i32 = 1 if slot[0] > 0.5 else 0;
              if (cm == c0) lo = mid;
              else hi = mid;
            }
            if (hi < earliestMid) {
              earliestMid = hi;
              earliestLo = lo;
            }
          }
        }
        m.curTime = savedT;
        if (anyIfCross) {
          didCross = true;
          if (earliestMid > 1.0e-6) {
            let dt1: f64 = earliestLo * hTry if earliestMid < 1.0 - 1.0e-6 else (hTry - 1.0e-9 if hTry > 1.0e-7 else hTry * 0.99);
            let dt2: f64 = savedT - (m.prevTime + dt1);
            if (dt1 > 1.0e-9 && dt2 > 0.0) {
              m.useBdf2Step = 0;
              m.xPrev2Ptr = 0;
              m.bdfC0 = 0.0;
              let fracGuess: f64 = dt1 / hTry if hTry > 0.0 else 1.0;
              for (let k: i32 = 0; k < n; k++) xVec[k] = xPrev[k] + fracGuess * (xVec[k] - xPrev[k]);
              m.curTime = m.prevTime + dt1;
              m.lastEventTime = m.curTime;
              if (solveNewtonDense(m, n, activeEqs, xVec, xPrev, dt1, fVec, jMat, slot)) {
                for (let k: i32 = 0; k < n; k++) xInterp[k] = xVec[k];
                m.curTime = savedT;
                if (!solveNewtonDense(m, n, activeEqs, xVec, xInterp, dt2, fVec, jMat, slot)) {
                  for (let k: i32 = 0; k < n; k++) xVec[k] = xInterp[k];
                }
              } else {
                m.curTime = savedT;
                for (let k: i32 = 0; k < n; k++) xVec[k] = xSave[k];
                solveNewtonDense(m, n, activeEqs, xVec, xPrev, hTry, fVec, jMat, slot);
              }
            }
          }
        }
      }

      // Sync solved continuous values and aliases before evaluating when/algorithm clauses
      syncVarsFromVec(m, n, activeVars, xVec);

      let anyReinit: bool = false;
      let reinitTime: f64 = m.curTime;
      let reinitHasInterp: bool = false;
      for (let wi: i32 = 0; wi < m.whenCount; wi++) reinitFired[wi] = 0;

      for (let wi: i32 = 0; wi < m.whenCount; wi++) {
        let w: DaeWhenClause = getWhen(m, wi);
        if (w.isAlgorithm != 0) {
          evalDynDualSlot(m, w.rhsExprId, xVec, -1, xPrev, hTry, slot);
          let tv: DaeVar = getVar(m, w.targetVarId);
          let valAlg: f64 = slot[0];
          if (tv.varType == DAE_TYPE_INT || tv.varType == DAE_TYPE_ENUM) {
            let iValAlg: i32 = valAlg as i32;
            valAlg = iValAlg as f64;
          } else if (tv.varType == DAE_TYPE_BOOL) {
            valAlg = 1.0 if valAlg > 0.5 else 0.0;
          }
          tv.curVal = valAlg;
          if (tv.activeIdx >= 0) xVec[tv.activeIdx] = valAlg;
        } else if (w.condExprId >= 0) {
          evalDynDualSlot(m, w.condExprId, xVec, -1, xPrev, hTry, slot);
          let curCond: i32 = 1 if slot[0] > 0.5 else 0;
          if (w.prevCond == 0 && curCond != 0) {
            let savedCurT: f64 = m.curTime;
            let evalStatePtr: ptr<f64> = xVec;
            let ce: DaeExpr = getExpr(m, w.condExprId);
            if (ce.kind >= EXPR_CMP_LT && ce.kind <= EXPR_CMP_GE) {
              let lo: f64 = 0.0;
              let hi: f64 = 1.0;
              for (let bi: i32 = 0; bi < 16; bi++) {
                let mid: f64 = 0.5 * (lo + hi);
                for (let k: i32 = 0; k < n; k++) {
                  xInterp[k] = xPrev[k] + mid * (xVec[k] - xPrev[k]);
                }
                m.curTime = m.prevTime + mid * hTry;
                evalDynDualSlot(m, w.condExprId, xInterp, -1, xPrev, hTry, slot);
                if (slot[0] > 0.5) hi = mid;
                else lo = mid;
              }
              for (let k: i32 = 0; k < n; k++) {
                xInterp[k] = xPrev[k] + hi * (xVec[k] - xPrev[k]);
              }
              m.curTime = m.prevTime + hi * hTry;
              m.lastEventTime = m.curTime;
              evalStatePtr = xInterp;
            } else if (ce.kind == EXPR_EDGE && ce.left >= 0 && getExpr(m, ce.left).kind >= EXPR_CMP_LT && getExpr(m, ce.left).kind <= EXPR_CMP_GE) {
              let lo: f64 = 0.0;
              let hi: f64 = 1.0;
              for (let bi: i32 = 0; bi < 16; bi++) {
                let mid: f64 = 0.5 * (lo + hi);
                for (let k: i32 = 0; k < n; k++) {
                  xInterp[k] = xPrev[k] + mid * (xVec[k] - xPrev[k]);
                }
                m.curTime = m.prevTime + mid * hTry;
                evalDynDualSlot(m, ce.left, xInterp, -1, xPrev, hTry, slot);
                if (slot[0] > 0.5) hi = mid;
                else lo = mid;
              }
              for (let k: i32 = 0; k < n; k++) {
                xInterp[k] = xPrev[k] + hi * (xVec[k] - xPrev[k]);
              }
              m.curTime = m.prevTime + hi * hTry;
              m.lastEventTime = m.curTime;
              evalStatePtr = xInterp;
            } else if (ce.kind == EXPR_SAMPLE) {
              evalDynDualSlot(m, ce.left, xVec, -1, xPrev, hTry, slot);
              let stT: f64 = slot[0];
              evalDynDualSlot(m, ce.right, xVec, -1, xPrev, hTry, slot);
              let ivT: f64 = slot[0];
              if (ivT > 0.0) {
                let kCur: f64 = floorF64((savedCurT - stT + 1.0e-12) / ivT);
                let tEv: f64 = stT + kCur * ivT;
                if (tEv < m.prevTime) tEv = m.prevTime;
                if (tEv > savedCurT) tEv = savedCurT;
                let frac: f64 = (tEv - m.prevTime) / hTry if hTry > 0.0 else 1.0;
                for (let k: i32 = 0; k < n; k++) {
                  xInterp[k] = xPrev[k] + frac * (xVec[k] - xPrev[k]);
                }
                m.curTime = tEv;
                m.lastEventTime = tEv;
                evalStatePtr = xInterp;
              } else {
                m.lastEventTime = m.curTime;
              }
            } else {
              m.lastEventTime = m.curTime;
            }

            if (w.actionKind == DAE_ACT_TERMINATE) {
              m.terminated = 1;
              m.isTerminalPhase = 1;
              if (evalStatePtr == xInterp) {
                for (let k: i32 = 0; k < n; k++) xVec[k] = xInterp[k];
              }
              m.curTime = savedCurT;
              w.prevCond = curCond;
              break;
            } else if (w.actionKind == DAE_ACT_ASSERT) {
              m.inWhenRhs = 1;
              evalDynDualSlot(m, w.rhsExprId, evalStatePtr, -1, xPrev, hTry, slot);
              m.inWhenRhs = 0;
              m.curTime = savedCurT;
              if (slot[0] <= 0.5) {
                m.assertFailed = 1;
                m.terminated = 1;
                w.prevCond = curCond;
                break;
              }
            } else if (w.actionKind == DAE_ACT_REINIT) {
              m.inWhenRhs = 1;
              evalDynDualSlot(m, w.rhsExprId, evalStatePtr, -1, xPrev, hTry, slot);
              m.inWhenRhs = 0;
              reinitFired[wi] = 1;
              reinitVals[wi] = slot[0];
              anyReinit = true;
              if (evalStatePtr == xInterp && (!reinitHasInterp || m.curTime < reinitTime)) {
                reinitTime = m.curTime;
                reinitHasInterp = true;
                for (let k: i32 = 0; k < n; k++) xSave[k] = xInterp[k];
              }
              m.curTime = savedCurT;
            } else {
              m.inWhenRhs = 1;
              evalDynDualSlot(m, w.rhsExprId, evalStatePtr, -1, xPrev, hTry, slot);
              m.inWhenRhs = 0;
              m.curTime = savedCurT;
              let tv: DaeVar = getVar(m, w.targetVarId);
              let newVal: f64 = slot[0];
              if (tv.varType == DAE_TYPE_INT || tv.varType == DAE_TYPE_ENUM) {
                let iNewVal: i32 = newVal as i32;
                newVal = iNewVal as f64;
              } else if (tv.varType == DAE_TYPE_BOOL) {
                newVal = 1.0 if newVal > 0.5 else 0.0;
              }
              tv.curVal = newVal;
              if (tv.activeIdx >= 0) xVec[tv.activeIdx] = newVal;
            }
          }
          w.prevCond = curCond;
        }
      }

      if (anyReinit && m.terminated == 0) {
        let savedCurT2: f64 = m.curTime;
        if (reinitHasInterp) {
          for (let k: i32 = 0; k < n; k++) xVec[k] = xSave[k];
        }
        for (let wi: i32 = 0; wi < m.whenCount; wi++) {
          if (reinitFired[wi] != 0) {
            let wR: DaeWhenClause = getWhen(m, wi);
            let tvR: DaeVar = getVar(m, wR.targetVarId);
            tvR.curVal = reinitVals[wi];
            if (tvR.activeIdx >= 0) xVec[tvR.activeIdx] = reinitVals[wi];
          }
        }
        let dtRem: f64 = savedCurT2 - reinitTime;
        if (reinitHasInterp && dtRem > 1.0e-9) {
          for (let k: i32 = 0; k < n; k++) xInterp[k] = xVec[k];
          m.useBdf2Step = 0;
          m.xPrev2Ptr = 0;
          m.bdfC0 = 0.0;
          if (solveNewtonDense(m, n, activeEqs, xVec, xInterp, dtRem, fVec, jMat, slot)) {
            syncVarsFromVec(m, n, activeVars, xVec);
            for (let wi: i32 = 0; wi < m.whenCount; wi++) {
              let wUp: DaeWhenClause = getWhen(m, wi);
              if (wUp.isAlgorithm == 0 && wUp.condExprId >= 0) {
                evalDynDualSlot(m, wUp.condExprId, xVec, -1, xInterp, dtRem, slot);
                wUp.prevCond = 1 if slot[0] > 0.5 else 0;
              }
            }
          }
        }
        syncVarsFromVec(m, n, activeVars, xVec);
      }

      for (let ei: i32 = 0; ei < m.exprCount; ei++) {
        let ee: DaeExpr = getExpr(m, ei);
        if (ee.kind == EXPR_EDGE) {
          evalDynDualSlot(m, ee.left, xVec, -1, xPrev, hTry, slot);
          ee.varId = 1 if slot[0] > 0.5 else 0;
        }
      }

      // Check top-level assertions & terminate hooks
      for (let ai: i32 = 0; ai < m.assertCount; ai++) {
        let ar: DaeAssertRec = getAssertRec(m, ai);
        if (ar.isInitial != 0) continue;
        if (ar.isTerminate != 0) {
          m.terminated = 1;
          m.isTerminalPhase = 1;
          break;
        }
        if (ar.condExprId >= 0) {
          evalDynDualSlot(m, ar.condExprId, xVec, -1, xPrev, hTry, slot);
          if (slot[0] <= 0.5) {
            m.assertFailed = 1;
            m.terminated = 1;
            break;
          }
        }
      }

      if (anyReinit || didCross) {
        hadReinit = true;
        hasH1 = false;
        hasH2 = false;
        hPrev = 0.0;
        hPrev2 = 0.0;
      } else {
        for (let i: i32 = 0; i < n; i++) {
          xPrev3[i] = xPrev2[i];
          xPrev2[i] = xPrev[i];
        }
        hPrev2 = hPrev;
        hPrev = hTry;
        hasH2 = hasH1;
        hasH1 = true;
        hadReinit = false;
        if (hTry >= hCur * 0.99) {
          if (errNorm < 0.05) {
            let hGrow: f64 = hCur * 1.6;
            hCur = hGrow if hGrow < dtOut else dtOut;
          } else if (errNorm < 0.3) {
            let hGrow: f64 = hCur * 1.25;
            hCur = hGrow if hGrow < dtOut else dtOut;
          }
        }
      }

      tSub = tSub + hTry;
    }

    let rowBase: i32 = s * n;
    for (let i: i32 = 0; i < n; i++) {
      outStates[rowBase + i] = xVec[i];
    }
    m.completedSteps = s + 1;
    if (m.terminated != 0) break;
  }

  m.useBdf2Step = 0;
  m.xPrev2Ptr = 0;
  m.bdfC0 = 0.0;
  m.bdfC1 = 0.0;
  m.bdfC2 = 0.0;
  m.isInitialPhase = 0;

  syncVarsFromVec(m, n, activeVars, xVec);

  let exitCode: i32 = -2 if m.assertFailed != 0 else n;
  stdArenaReset(mark);
  return exitCode;
}

// ============================================================================
// Inspection & Configuration Helpers
// ============================================================================

export function daeKind(modelPtr: usize): i32 {
  return (modelPtr as DaeModel).kind if modelPtr != 0 else 0;
}

export function daeGetVarType(mPtr: usize, varId: i32): i32 {
  if (mPtr == 0) return -1;
  let m: DaeModel = mPtr as DaeModel;
  if (varId < 0 || varId >= m.varCount) return -1;
  return getVar(m, varId).varType;
}

export function daeGetPreVal(mPtr: usize, varId: i32): f64 {
  if (mPtr == 0) return 0.0;
  let m: DaeModel = mPtr as DaeModel;
  if (varId < 0 || varId >= m.varCount) return 0.0;
  return getVar(m, varId).preVal;
}

export function daeGetTime(mPtr: usize): f64 {
  if (mPtr == 0) return 0.0;
  return (mPtr as DaeModel).curTime;
}

export function daeGetStringLen(mPtr: usize, varId: i32): i32 {
  if (mPtr == 0) return 0;
  let m: DaeModel = mPtr as DaeModel;
  if (varId < 0 || varId >= m.varCount) return 0;
  return getVar(m, varId).strLen;
}

export function daeVarCount(modelPtr: usize): i32 {
  return (modelPtr as DaeModel).varCount if modelPtr != 0 else 0;
}

export function daeEqCount(modelPtr: usize): i32 {
  return (modelPtr as DaeModel).eqCount if modelPtr != 0 else 0;
}

export function daeActiveVarCount(modelPtr: usize): i32 {
  return (modelPtr as DaeModel).activeVarCount if modelPtr != 0 else 0;
}

export function daeActiveEqCount(modelPtr: usize): i32 {
  return (modelPtr as DaeModel).activeEqCount if modelPtr != 0 else 0;
}

export function daeSccCount(modelPtr: usize): i32 {
  return (modelPtr as DaeModel).sccCount if modelPtr != 0 else 0;
}

export function daeStructuralSingularCount(modelPtr: usize): i32 {
  return (modelPtr as DaeModel).structuralSingular if modelPtr != 0 else -1;
}

export function daeTearCount(modelPtr: usize): i32 {
  return (modelPtr as DaeModel).tearCount if modelPtr != 0 else 0;
}

export function daeCompletedSteps(modelPtr: usize): i32 {
  return (modelPtr as DaeModel).completedSteps if modelPtr != 0 else 0;
}

export function daeTerminated(modelPtr: usize): i32 {
  return (modelPtr as DaeModel).terminated if modelPtr != 0 else 0;
}

export function daeAssertFailed(modelPtr: usize): i32 {
  return (modelPtr as DaeModel).assertFailed if modelPtr != 0 else 0;
}

export function daeActiveVarNamePtr(modelPtr: usize, activeIdx: i32): usize {
  if (modelPtr == 0 || activeIdx < 0) return 0;
  let m: DaeModel = modelPtr as DaeModel;
  if (activeIdx >= m.activeVarCount || m.activeVarsPtr == 0) return 0;
  let activeVars: ptr<i32> = m.activeVarsPtr as ptr<i32>;
  let vid: i32 = activeVars[activeIdx];
  if (vid < 0 || vid >= m.varCount) return 0;
  return getVar(m, vid).namePtr;
}

export function daeActiveVarNameLen(modelPtr: usize, activeIdx: i32): i32 {
  if (modelPtr == 0 || activeIdx < 0) return 0;
  let m: DaeModel = modelPtr as DaeModel;
  if (activeIdx >= m.activeVarCount || m.activeVarsPtr == 0) return 0;
  let activeVars: ptr<i32> = m.activeVarsPtr as ptr<i32>;
  let vid: i32 = activeVars[activeIdx];
  if (vid < 0 || vid >= m.varCount) return 0;
  return getVar(m, vid).nameLen;
}

export function daeFindVar(modelPtr: usize, namePtr: usize, nameLen: i32): i32 {
  if (modelPtr == 0) return -1;
  let m: DaeModel = modelPtr as DaeModel;
  return findVarInRange(m, 0, m.varCount, namePtr, nameLen);
}

function findSubOffsetRec(modelPtr: usize, subModelPtr: usize, accOffset: i32): i32 {
  if (modelPtr == 0 || subModelPtr == 0) return -1;
  if (modelPtr == subModelPtr) return accOffset;
  let m: DaeModel = modelPtr as DaeModel;
  if (m.kind == DAE_KIND_COMPOSED) {
    let leftOff: i32 = findSubOffsetRec(m.subModelA, subModelPtr, accOffset);
    if (leftOff >= 0) return leftOff;
    return findSubOffsetRec(m.subModelB, subModelPtr, accOffset + m.subOffsetB);
  }
  return -1;
}

export function daeComposedVarId(composedPtr: usize, subModelPtr: usize, localVarId: i32): i32 {
  let off: i32 = findSubOffsetRec(composedPtr, subModelPtr, 0);
  if (off < 0) return -1;
  return off + localVarId;
}

export function daeActiveIndexOfVar(modelPtr: usize, varId: i32): i32 {
  if (modelPtr == 0) return -1;
  let m: DaeModel = modelPtr as DaeModel;
  let rv: i32 = resolveRootVar(m, varId);
  if (rv < 0 || rv >= m.varCount) return -1;
  return getVar(m, rv).activeIdx;
}

export function daeSetVarStart(modelPtr: usize, varId: i32, val: f64): void {
  if (modelPtr == 0) return;
  let m: DaeModel = modelPtr as DaeModel;
  if (varId < 0 || varId >= m.varCount) return;
  let v: DaeVar = getVar(m, varId);
  v.startVal = val;
  v.curVal = val;
}

export function daeSetParam(modelPtr: usize, namePtr: usize, nameLen: i32, val: f64): i32 {
  if (modelPtr == 0) return -1;
  let m: DaeModel = modelPtr as DaeModel;
  let vid: i32 = findVarInRange(m, 0, m.varCount, namePtr, nameLen);
  if (vid < 0) return -1;
  let v: DaeVar = getVar(m, vid);
  v.isParam = 1;
  v.startVal = val;
  v.curVal = val;
  m.simplified = 0;
  return vid;
}

export function daeGetState(modelPtr: usize, varId: i32): f64 {
  if (modelPtr == 0) return 0.0;
  let m: DaeModel = modelPtr as DaeModel;
  if (varId < 0 || varId >= m.varCount) return 0.0;
  let v: DaeVar = getVar(m, varId);
  if (v.aliasTo == ALIAS_CONST) return v.aliasConst;
  if (v.aliasTo >= 0) {
    let rv: i32 = resolveRootVar(m, varId);
    if (rv >= 0) {
      let rootV: DaeVar = getVar(m, rv);
      return rootV.aliasConst if rootV.aliasTo == ALIAS_CONST else rootV.curVal;
    }
  }
  return v.curVal;
}

// ============================================================================
// Residual, Forward-Mode Jacobian Entry, & Reverse-Mode AD Evaluators
// ============================================================================

export function daeEvalResidual(
  modelPtr: usize,
  eqIdx: i32,
  xVals: ptr<f64>,
  xPrev: ptr<f64>,
  dt: f64
): f64 {
  if (modelPtr == 0) return 0.0;
  let m: DaeModel = modelPtr as DaeModel;
  let eqId: i32 = resolveEvalEqId(m, eqIdx);
  if (eqId < 0) return 0.0;
  let slot: ptr<f64> = m.dualSlotPtr as ptr<f64>;
  evalEqDualSlot(m, eqId, xVals, -1, xPrev, dt, slot);
  return slot[0];
}

export function daeEvalAllResiduals(
  modelPtr: usize,
  xVals: ptr<f64>,
  xPrev: ptr<f64>,
  dt: f64,
  outRes: ptr<f64>
): i32 {
  if (modelPtr == 0 || (outRes as usize) == 0) return -1;
  let m: DaeModel = modelPtr as DaeModel;
  let nEqs: i32 = m.activeEqCount if m.simplified != 0 else m.eqCount;
  let slot: ptr<f64> = m.dualSlotPtr as ptr<f64>;
  for (let r: i32 = 0; r < nEqs; r++) {
    let eqId: i32 = resolveEvalEqId(m, r);
    if (eqId >= 0) {
      evalEqDualSlot(m, eqId, xVals, -1, xPrev, dt, slot);
      outRes[r] = slot[0];
    } else {
      outRes[r] = 0.0;
    }
  }
  return nEqs;
}

export function daeEvalJacobianEntry(
  modelPtr: usize,
  eqIdx: i32,
  varCol: i32,
  xVals: ptr<f64>,
  xPrev: ptr<f64>,
  dt: f64
): f64 {
  if (modelPtr == 0) return 0.0;
  let m: DaeModel = modelPtr as DaeModel;
  let eqId: i32 = resolveEvalEqId(m, eqIdx);
  if (eqId < 0) return 0.0;
  let slot: ptr<f64> = m.dualSlotPtr as ptr<f64>;
  evalEqDualSlot(m, eqId, xVals, varCol, xPrev, dt, slot);
  return slot[1];
}

function forwardTapeDyn(
  m: DaeModel,
  exprId: i32,
  xVals: ptr<f64>,
  xPrev: ptr<f64>,
  dt: f64,
  vals: ptr<f64>,
  visited: ptr<u8>
): f64 {
  if (exprId < 0 || exprId >= m.exprCount) return 0.0;
  if (visited[exprId] != 0) return vals[exprId];
  visited[exprId] = 1;
  let e: DaeExpr = getExpr(m, exprId);
  let res: f64 = 0.0;
  if (e.kind == EXPR_CONST) {
    res = e.val;
  } else if (e.kind == EXPR_VAR) {
    let rv: i32 = resolveRootVar(m, e.varId);
    if (rv >= 0) {
      let v: DaeVar = getVar(m, rv);
      if (v.isParam != 0 || v.aliasTo == ALIAS_CONST) {
        res = v.aliasConst if v.aliasTo == ALIAS_CONST else v.startVal;
      } else {
        let aIdx: i32 = v.activeIdx if m.simplified != 0 else unsimplifiedUnknownIdx(m, rv);
        res = xVals[aIdx] if (aIdx >= 0 && (xVals as usize) != 0) else v.curVal;
      }
    }
  } else if (e.kind == EXPR_DER) {
    let rv: i32 = resolveRootVar(m, e.varId);
    if (rv >= 0 && dt > 0.0) {
      let v: DaeVar = getVar(m, rv);
      if (v.isParam == 0 && v.aliasTo != ALIAS_CONST) {
        let aIdx: i32 = v.activeIdx if m.simplified != 0 else unsimplifiedUnknownIdx(m, rv);
        if (aIdx >= 0 && (xVals as usize) != 0) {
          let prev: f64 = xPrev[aIdx] if (xPrev as usize) != 0 else 0.0;
          res = (xVals[aIdx] - prev) / dt;
        }
      }
    }
  } else if (e.kind == EXPR_NEG) {
    res = -forwardTapeDyn(m, e.left, xVals, xPrev, dt, vals, visited);
  } else if (e.kind == EXPR_ADD) {
    res = forwardTapeDyn(m, e.left, xVals, xPrev, dt, vals, visited) +
          forwardTapeDyn(m, e.right, xVals, xPrev, dt, vals, visited);
  } else if (e.kind == EXPR_SUB) {
    res = forwardTapeDyn(m, e.left, xVals, xPrev, dt, vals, visited) -
          forwardTapeDyn(m, e.right, xVals, xPrev, dt, vals, visited);
  } else if (e.kind == EXPR_MUL) {
    res = forwardTapeDyn(m, e.left, xVals, xPrev, dt, vals, visited) *
          forwardTapeDyn(m, e.right, xVals, xPrev, dt, vals, visited);
  } else if (e.kind == EXPR_DIV) {
    let lv: f64 = forwardTapeDyn(m, e.left, xVals, xPrev, dt, vals, visited);
    let rv: f64 = forwardTapeDyn(m, e.right, xVals, xPrev, dt, vals, visited);
    res = lv / rv;
  } else if (e.kind == EXPR_POW) {
    let lv: f64 = forwardTapeDyn(m, e.left, xVals, xPrev, dt, vals, visited);
    let rv: f64 = forwardTapeDyn(m, e.right, xVals, xPrev, dt, vals, visited);
    res = evalPowF64(lv, rv);
  } else if (e.kind == EXPR_CUSTOM) {
    let nArgs: i32 = e.right;
    if (nArgs > 0 && nArgs <= MAX_CUSTOM_ARITY && m.customArgsPtr != 0) {
      let argIds: ptr<i32> = m.customArgsPtr as ptr<i32>;
      let mark: usize = stdArenaMark();
      let argVals: ptr<f64> = stdAlloc(nArgs * 8) as ptr<f64>;
      for (let i: i32 = 0; i < nArgs; i++) {
        argVals[i] = forwardTapeDyn(m, argIds[e.left + i], xVals, xPrev, dt, vals, visited);
      }
      res = evalCustomOp(e.varId, argVals, nArgs, 0 as ptr<f64>);
      stdArenaReset(mark);
    }
  }
  vals[exprId] = res;
  return res;
}

function reverseAccumDyn(
  m: DaeModel,
  rootExprId: i32,
  seedWeight: f64,
  xVals: ptr<f64>,
  xPrev: ptr<f64>,
  dt: f64,
  outGrad: ptr<f64>
): f64 {
  if (rootExprId < 0 || rootExprId >= m.exprCount) return 0.0;
  let mark: usize = stdArenaMark();
  let nExpr: i32 = rootExprId + 1;
  let vals: ptr<f64> = stdAlloc(nExpr * 8) as ptr<f64>;
  let adjs: ptr<f64> = stdAlloc(nExpr * 8) as ptr<f64>;
  let visited: ptr<u8> = stdAlloc(nExpr) as ptr<u8>;

  let primal: f64 = forwardTapeDyn(m, rootExprId, xVals, xPrev, dt, vals, visited);
  adjs[rootExprId] = seedWeight;

  let customArgsScratch: ptr<f64> = stdAlloc(MAX_CUSTOM_ARITY * 8) as ptr<f64>;
  let customPartialsScratch: ptr<f64> = stdAlloc(MAX_CUSTOM_ARITY * 8) as ptr<f64>;

  let id: i32 = rootExprId;
  while (id >= 0) {
    if (visited[id] != 0 && adjs[id] != 0.0) {
      let adj: f64 = adjs[id];
      let e: DaeExpr = getExpr(m, id);
      if (e.kind == EXPR_VAR) {
        let rv: i32 = resolveRootVar(m, e.varId);
        if (rv >= 0) {
          let v: DaeVar = getVar(m, rv);
          if (v.isParam == 0 && v.aliasTo != ALIAS_CONST) {
            let aIdx: i32 = v.activeIdx if m.simplified != 0 else unsimplifiedUnknownIdx(m, rv);
            if (aIdx >= 0) outGrad[aIdx] = outGrad[aIdx] + adj;
          }
        }
      } else if (e.kind == EXPR_DER) {
        if (dt > 0.0) {
          let rv: i32 = resolveRootVar(m, e.varId);
          if (rv >= 0) {
            let v: DaeVar = getVar(m, rv);
            if (v.isParam == 0 && v.aliasTo != ALIAS_CONST) {
              let aIdx: i32 = v.activeIdx if m.simplified != 0 else unsimplifiedUnknownIdx(m, rv);
              if (aIdx >= 0) outGrad[aIdx] = outGrad[aIdx] + (adj / dt);
            }
          }
        }
      } else if (e.kind == EXPR_NEG) {
        if (e.left >= 0) adjs[e.left] = adjs[e.left] - adj;
      } else if (e.kind == EXPR_ADD) {
        if (e.left >= 0) adjs[e.left] = adjs[e.left] + adj;
        if (e.right >= 0) adjs[e.right] = adjs[e.right] + adj;
      } else if (e.kind == EXPR_SUB) {
        if (e.left >= 0) adjs[e.left] = adjs[e.left] + adj;
        if (e.right >= 0) adjs[e.right] = adjs[e.right] - adj;
      } else if (e.kind == EXPR_MUL) {
        if (e.left >= 0 && e.right >= 0) {
          adjs[e.left] = adjs[e.left] + adj * vals[e.right];
          adjs[e.right] = adjs[e.right] + adj * vals[e.left];
        }
      } else if (e.kind == EXPR_DIV) {
        if (e.left >= 0 && e.right >= 0) {
          let rVal: f64 = vals[e.right];
          adjs[e.left] = adjs[e.left] + (adj / rVal);
          adjs[e.right] = adjs[e.right] - (adj * vals[e.left]) / (rVal * rVal);
        }
      } else if (e.kind == EXPR_POW) {
        if (e.left >= 0 && e.right >= 0) {
          let lVal: f64 = vals[e.left];
          let rVal: f64 = vals[e.right];
          let ei: i32 = rVal as i32;
          if ((ei as f64) == rVal && ei >= -64 && ei <= 64) {
            let dL: f64 = 0.0 if ei == 0 else (ei as f64) * powConstF64(lVal, ei - 1);
            adjs[e.left] = adjs[e.left] + adj * dL;
            if (lVal > 0.0) {
              adjs[e.right] = adjs[e.right] + adj * vals[id] * lnApprox(lVal);
            }
          } else if (lVal > 0.0) {
            let ll: f64 = lnApprox(lVal);
            adjs[e.left] = adjs[e.left] + adj * rVal * expApprox((rVal - 1.0) * ll);
            adjs[e.right] = adjs[e.right] + adj * vals[id] * ll;
          }
        }
      } else if (e.kind == EXPR_CUSTOM) {
        let nArgs: i32 = e.right;
        if (nArgs > 0 && nArgs <= MAX_CUSTOM_ARITY && m.customArgsPtr != 0) {
          let argIds: ptr<i32> = m.customArgsPtr as ptr<i32>;
          for (let i: i32 = 0; i < nArgs; i++) {
            customArgsScratch[i] = vals[argIds[e.left + i]];
          }
          evalCustomOp(e.varId, customArgsScratch, nArgs, customPartialsScratch);
          for (let i: i32 = 0; i < nArgs; i++) {
            let ae: i32 = argIds[e.left + i];
            if (ae >= 0) adjs[ae] = adjs[ae] + adj * customPartialsScratch[i];
          }
        }
      }
    }
    id -= 1;
  }

  stdArenaReset(mark);
  return primal;
}

function evalSymNodeVal(m: DaeModel, eq: DaeEq, nodePtr: usize, xVals: ptr<f64>, xPrev: ptr<f64>, dt: f64): f64 {
  let slot: ptr<f64> = m.dualSlotPtr as ptr<f64>;
  evalSymDualSlot(m, eq, nodePtr, xVals, -1, xPrev, dt, slot);
  return slot[0];
}

function reverseAccumSymNode(
  m: DaeModel,
  eq: DaeEq,
  nodePtr: usize,
  adj: f64,
  xVals: ptr<f64>,
  xPrev: ptr<f64>,
  dt: f64,
  outGrad: ptr<f64>
): void {
  if (nodePtr == 0 || adj == 0.0) return;
  let relAddr: usize = reloc(nodePtr, eq.symDelta);
  let n: SymNode = relAddr as SymNode;
  if (n.kind == NK_IDENT || n.kind == NK_MEMBER) {
    let vid: i32 = resolveSymNodeVar(m, eq, relAddr);
    let rv: i32 = resolveRootVar(m, vid);
    if (rv >= 0) {
      let v: DaeVar = getVar(m, rv);
      if (v.isParam == 0 && v.aliasTo != ALIAS_CONST) {
        let aIdx: i32 = v.activeIdx if m.simplified != 0 else unsimplifiedUnknownIdx(m, rv);
        if (aIdx >= 0) outGrad[aIdx] = outGrad[aIdx] + adj;
      }
    }
    return;
  }
  if (n.kind == NK_CALL) {
    let cname: usize = reloc(n.namePtr, eq.symDelta);
    if (symLitEq(cname, n.nameLen, "der" as usize)) {
      if (dt > 0.0 && n.leftPtr != 0) {
        let argAddr: usize = reloc(n.leftPtr, eq.symDelta);
        let argN: SymNode = argAddr as SymNode;
        if (argN.kind == NK_IDENT || argN.kind == NK_MEMBER) {
          let vid: i32 = resolveSymNodeVar(m, eq, argAddr);
          let rv: i32 = resolveRootVar(m, vid);
          if (rv >= 0) {
            let v: DaeVar = getVar(m, rv);
            if (v.isParam == 0 && v.aliasTo != ALIAS_CONST) {
              let aIdx: i32 = v.activeIdx if m.simplified != 0 else unsimplifiedUnknownIdx(m, rv);
              if (aIdx >= 0) outGrad[aIdx] = outGrad[aIdx] + (adj / dt);
            }
          }
        }
      }
      return;
    }
    let nArgs: i32 = 0;
    let ac: usize = n.leftPtr;
    while (ac != 0) {
      nArgs += 1;
      ac = (reloc(ac, eq.symDelta) as SymNode).nextPtr;
    }
    let opId: i32 = resolveBuiltinOrCustomOp(cname, n.nameLen, nArgs);
    if (opId >= 0 && nArgs > 0 && nArgs <= MAX_CUSTOM_ARITY) {
      let mark: usize = stdArenaMark();
      let argVals: ptr<f64> = stdAlloc(nArgs * 8) as ptr<f64>;
      let partials: ptr<f64> = stdAlloc(nArgs * 8) as ptr<f64>;
      let argPtrs: ptr<usize> = stdAlloc(nArgs * 8) as ptr<usize>;
      let curA: usize = n.leftPtr;
      let ai: i32 = 0;
      while (curA != 0 && ai < nArgs) {
        argPtrs[ai] = curA;
        argVals[ai] = evalSymNodeVal(m, eq, curA, xVals, xPrev, dt);
        ai += 1;
        curA = (reloc(curA, eq.symDelta) as SymNode).nextPtr;
      }
      evalCustomOp(opId, argVals, nArgs, partials);
      for (let i: i32 = 0; i < nArgs; i++) {
        reverseAccumSymNode(m, eq, argPtrs[i], adj * partials[i], xVals, xPrev, dt, outGrad);
      }
      stdArenaReset(mark);
    }
    return;
  }
  if (n.kind == NK_UNARY) {
    let s: f64 = -adj if n.op == TK_MINUS else adj;
    reverseAccumSymNode(m, eq, n.leftPtr, s, xVals, xPrev, dt, outGrad);
    return;
  }
  if (n.kind == NK_BINARY || (n.kind == NK_ASSIGN && n.op == TK_EQ)) {
    if (n.op == TK_PLUS) {
      reverseAccumSymNode(m, eq, n.leftPtr, adj, xVals, xPrev, dt, outGrad);
      reverseAccumSymNode(m, eq, n.rightPtr, adj, xVals, xPrev, dt, outGrad);
    } else if (n.op == TK_MINUS || n.op == TK_EQ || n.op == TK_EQEQ) {
      reverseAccumSymNode(m, eq, n.leftPtr, adj, xVals, xPrev, dt, outGrad);
      reverseAccumSymNode(m, eq, n.rightPtr, -adj, xVals, xPrev, dt, outGrad);
    } else if (n.op == TK_STAR) {
      let lv: f64 = evalSymNodeVal(m, eq, n.leftPtr, xVals, xPrev, dt);
      let rv: f64 = evalSymNodeVal(m, eq, n.rightPtr, xVals, xPrev, dt);
      reverseAccumSymNode(m, eq, n.leftPtr, adj * rv, xVals, xPrev, dt, outGrad);
      reverseAccumSymNode(m, eq, n.rightPtr, adj * lv, xVals, xPrev, dt, outGrad);
    } else if (n.op == TK_SLASH) {
      let lv: f64 = evalSymNodeVal(m, eq, n.leftPtr, xVals, xPrev, dt);
      let rv: f64 = evalSymNodeVal(m, eq, n.rightPtr, xVals, xPrev, dt);
      reverseAccumSymNode(m, eq, n.leftPtr, adj / rv, xVals, xPrev, dt, outGrad);
      reverseAccumSymNode(m, eq, n.rightPtr, -(adj * lv) / (rv * rv), xVals, xPrev, dt, outGrad);
    } else if (n.op == TK_CARET) {
      let lv: f64 = evalSymNodeVal(m, eq, n.leftPtr, xVals, xPrev, dt);
      let rv: f64 = evalSymNodeVal(m, eq, n.rightPtr, xVals, xPrev, dt);
      let expI: i32 = rv as i32;
      let dL: f64 = 0.0 if expI == 0 else (expI as f64) * powConstF64(lv, expI - 1);
      reverseAccumSymNode(m, eq, n.leftPtr, adj * dL, xVals, xPrev, dt, outGrad);
    }
  }
}

function reverseAccumEq(
  m: DaeModel,
  eqId: i32,
  seedWeight: f64,
  xVals: ptr<f64>,
  xPrev: ptr<f64>,
  dt: f64,
  outGrad: ptr<f64>
): f64 {
  let eq: DaeEq = getEq(m, eqId);
  if (eq.isSym != 0) {
    let slot: ptr<f64> = m.dualSlotPtr as ptr<f64>;
    evalEqDualSlot(m, eqId, xVals, -1, xPrev, dt, slot);
    let resVal: f64 = slot[0];
    let sn: SymNode = eq.symNodePtr as SymNode;
    if ((sn.kind == NK_ASSIGN && sn.op == TK_EQ) || (sn.kind == NK_BINARY && sn.op == TK_EQEQ)) {
      reverseAccumSymNode(m, eq, sn.leftPtr, seedWeight, xVals, xPrev, dt, outGrad);
      reverseAccumSymNode(m, eq, sn.rightPtr, -seedWeight, xVals, xPrev, dt, outGrad);
    } else {
      let unrel: usize = eq.symNodePtr - eq.symDelta;
      reverseAccumSymNode(m, eq, unrel, seedWeight, xVals, xPrev, dt, outGrad);
    }
    return resVal;
  }
  return reverseAccumDyn(m, eq.exprId, seedWeight, xVals, xPrev, dt, outGrad);
}

// Single-equation reverse-mode AD gradient: zeroes outGrad[0..nVars-1], accumulates d(res[eqIdx])/dx, returns residual.
export function daeEvalReverseGrad(
  modelPtr: usize,
  eqIdx: i32,
  xVals: ptr<f64>,
  xPrev: ptr<f64>,
  dt: f64,
  outGrad: ptr<f64>
): f64 {
  if (modelPtr == 0 || (outGrad as usize) == 0) return 0.0;
  let m: DaeModel = modelPtr as DaeModel;
  let nVars: i32 = m.activeVarCount if m.simplified != 0 else unsimplifiedUnknownCount(m);
  for (let i: i32 = 0; i < nVars; i++) outGrad[i] = 0.0;
  let eqId: i32 = resolveEvalEqId(m, eqIdx);
  if (eqId < 0) return 0.0;
  return reverseAccumEq(m, eqId, 1.0, xVals, xPrev, dt, outGrad);
}

// Full reverse-mode VJP: outGradX = J^T * cotangentRes, optionally writes primal residuals to outRes.
export function daeEvalReverseVjp(
  modelPtr: usize,
  xVals: ptr<f64>,
  xPrev: ptr<f64>,
  dt: f64,
  cotangentRes: ptr<f64>,
  outGradX: ptr<f64>,
  outRes: ptr<f64>
): i32 {
  if (modelPtr == 0 || (cotangentRes as usize) == 0 || (outGradX as usize) == 0) return -1;
  let m: DaeModel = modelPtr as DaeModel;
  let nVars: i32 = m.activeVarCount if m.simplified != 0 else unsimplifiedUnknownCount(m);
  let nEqs: i32 = m.activeEqCount if m.simplified != 0 else m.eqCount;
  for (let i: i32 = 0; i < nVars; i++) outGradX[i] = 0.0;
  let hasOutRes: bool = (outRes as usize) != 0;
  for (let r: i32 = 0; r < nEqs; r++) {
    let eqId: i32 = resolveEvalEqId(m, r);
    if (eqId < 0) continue;
    let rv: f64 = reverseAccumEq(m, eqId, cotangentRes[r], xVals, xPrev, dt, outGradX);
    if (hasOutRes) outRes[r] = rv;
  }
  return nEqs;
}

// ============================================================================
// Flat ModelScript Residual Code Emitter (`daeEmitFlatResidualMs`)
