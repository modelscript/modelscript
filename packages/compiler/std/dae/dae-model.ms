// SPDX-License-Identifier: AGPL-3.0-or-later
// Unified Static Modelica + Dynamic ModelingToolkit/CasADi DAE Layer:
// - Zero-copy view over .rodata SymBlockHeader / SymNode tables (DAE_KIND_STATIC)
// - Programmatic runtime DaeGraph builder (DAE_KIND_DYNAMIC)
// - Seamless mix-and-match composition (DAE_KIND_COMPOSED)
// - Structural simplification (alias/const elimination + Pantelides + Tarjan BLT SCC)
// - Zero-allocation stack-slot forward-mode Dual AD Jacobian (daeLinearize)
// - Backward Euler + Newton-Raphson time-domain DAE solver (daeSolve)

import { stdAlloc, stdArenaInit, stdArenaMark, stdArenaReset } from "../alloc/arena";
import { absF64, cosApprox, expApprox, floorF64, sinApprox } from "../math/ad-dual-unboxed";
import { sigmoidF64, tanhF64 } from "../math/elementary";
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
  TK_MINUS,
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

export const DAE_KIND_STATIC: i32 = 1;
export const DAE_KIND_DYNAMIC: i32 = 2;
export const DAE_KIND_COMPOSED: i32 = 3;

export const DAE_TYPE_REAL: i32 = 0;
export const DAE_TYPE_INT: i32 = 1;
export const DAE_TYPE_BOOL: i32 = 2;
export const DAE_TYPE_STRING: i32 = 3;
export const DAE_TYPE_ENUM: i32 = 4;

export const DAE_VAR_CONTINUOUS: i32 = 0;
export const DAE_VAR_DISCRETE: i32 = 1;
export const DAE_VAR_PARAM: i32 = 2;
export const DAE_VAR_CONST: i32 = 3;

export const DAE_CMP_LT: i32 = 14;
export const DAE_CMP_LE: i32 = 15;
export const DAE_CMP_GT: i32 = 16;
export const DAE_CMP_GE: i32 = 17;
export const DAE_CMP_EQ: i32 = 18;
export const DAE_CMP_NE: i32 = 19;

export const DAE_SOLVER_BEULER: i32 = 0;
export const DAE_SOLVER_BDF2: i32 = 1;

const DAE_ACT_REINIT: i32 = 1;
const DAE_ACT_ASSIGN: i32 = 2;

const EXPR_CONST: i32 = 1;
const EXPR_VAR: i32 = 2;
const EXPR_DER: i32 = 3;
const EXPR_ADD: i32 = 4;
const EXPR_SUB: i32 = 5;
const EXPR_MUL: i32 = 6;
const EXPR_DIV: i32 = 7;
const EXPR_NEG: i32 = 8;
const EXPR_CUSTOM: i32 = 9;
const EXPR_POW: i32 = 10;
const EXPR_TIME: i32 = 11;
const EXPR_PRE: i32 = 12;
const EXPR_IF: i32 = 13;
const EXPR_CMP_LT: i32 = 14;
const EXPR_CMP_LE: i32 = 15;
const EXPR_CMP_GT: i32 = 16;
const EXPR_CMP_GE: i32 = 17;
const EXPR_CMP_EQ: i32 = 18;
const EXPR_CMP_NE: i32 = 19;
const EXPR_EDGE: i32 = 20;
const EXPR_SAMPLE: i32 = 21;

export const MAX_CUSTOM_OPS: i32 = 64;
export const MAX_CUSTOM_ARITY: i32 = 8;

export const CUSTOM_OP_LINEAR_HOOK: i32 = 0;
export const CUSTOM_OP_AFFINE: i32 = 1;
export const CUSTOM_OP_POLY: i32 = 2;
export const CUSTOM_OP_LUT1D: i32 = 3;
export const CUSTOM_OP_MLP: i32 = 4;
export const CUSTOM_OP_SIN: i32 = 5;
export const CUSTOM_OP_COS: i32 = 6;
export const CUSTOM_OP_EXP: i32 = 7;
export const CUSTOM_OP_TANH: i32 = 8;
export const CUSTOM_OP_SIGMOID: i32 = 9;
export const CUSTOM_OP_RELU: i32 = 10;
export const CUSTOM_OP_SOFTPLUS: i32 = 11;
export const CUSTOM_OP_SQUARE: i32 = 12;
export const CUSTOM_OP_ABS: i32 = 13;
export const CUSTOM_OP_POW: i32 = 14;
export const CUSTOM_OP_HOOK_VAL_GRAD: i32 = 15;

const ALIAS_ACTIVE: i32 = -1;
const ALIAS_CONST: i32 = -2;

struct DaeCustomOp {
  tangentSlope: f64;
  bias: f64;
  opId: i32;
  arity: i32;
  evalCallbackId: i32;
  paramCount: i32;
  paramPtr: usize;
  namePtr: usize;
  nameLen: i32;
  active: i32;
}

let gCustomOpsPtr: usize = 0;
let gCustomOpCount: i32 = 0;

struct DaeVar {
  startVal: f64;
  aliasConst: f64;
  curVal: f64;
  preVal: f64;
  namePtr: usize;
  strPtr: usize;
  nameLen: i32;
  strLen: i32;
  isParam: i32;
  isState: i32;
  aliasTo: i32;
  activeIdx: i32;
  varType: i32;
  variability: i32;
  arrayLen: i32;
  pad: i32;
}

struct DaeWhenClause {
  condExprId: i32;
  actionKind: i32;
  targetVarId: i32;
  rhsExprId: i32;
  prevCond: i32;
  isAlgorithm: i32;
}

struct DaeRecField {
  recId: i32;
  namePtr: usize;
  nameLen: i32;
  varId: i32;
}

struct DaeUserFn {
  arity: i32;
  p0VarId: i32;
  p1VarId: i32;
  bodyExprId: i32;
}

struct DaeExpr {
  val: f64;
  kind: i32;
  varId: i32;
  left: i32;
  right: i32;
}

struct DaeEq {
  isSym: i32;
  exprId: i32;
  lhsId: i32;
  rhsId: i32;
  symNodePtr: usize;
  symDelta: usize;
  varOffset: i32;
  symSubCount: i32;
  eliminated: i32;
  sccId: i32;
  symMapPtr: usize;
  symMapMask: i32;
  isInitial: i32;
}

struct SymVarSlot {
  nodeAddr: usize;
  varId: i32;
}

struct StaticPropEntry {
  entPtr: usize;
  entLen: i32;
  propPtr: usize;
  propLen: i32;
  typePtr: usize;
  typeLen: i32;
  defaultVal: f64;
}

export struct DaeModel {
  curTime: f64;
  prevTime: f64;
  lastEventTime: f64;
  kind: i32;
  varCount: i32;
  varCap: i32;
  varsPtr: usize;
  exprCount: i32;
  exprCap: i32;
  exprsPtr: usize;
  eqCount: i32;
  eqCap: i32;
  eqsPtr: usize;
  symPtr: usize;
  symCount: i32;
  baseDelta: usize;
  entNamePtr: usize;
  entNameLen: i32;
  simplified: i32;
  activeVarCount: i32;
  activeEqCount: i32;
  activeVarsPtr: usize;
  activeEqsPtr: usize;
  sccCount: i32;
  structuralSingular: i32;
  dualSlotPtr: usize;
  symMapPtr: usize;
  symMapMask: i32;
  subModelA: usize;
  subModelB: usize;
  subOffsetB: i32;
  customArgsPtr: usize;
  customArgCount: i32;
  customArgCap: i32;
  whensPtr: usize;
  whenCount: i32;
  whenCap: i32;
  solverMethod: i32;
  useBdf2Step: i32;
  xPrev2Ptr: usize;
  recFieldsPtr: usize;
  recFieldCount: i32;
  recFieldCap: i32;
  recCount: i32;
  userFnsPtr: usize;
  userFnCount: i32;
  userFnCap: i32;
}

fn daeAbs(x: f64): f64 {
  return x < 0.0 ? -x : x;
}

fn getVar(m: DaeModel, idx: i32): DaeVar {
  return changetype<DaeVar>(m.varsPtr + ((idx * sizeof(DaeVar)) as usize));
}

fn getExpr(m: DaeModel, idx: i32): DaeExpr {
  return changetype<DaeExpr>(m.exprsPtr + ((idx * sizeof(DaeExpr)) as usize));
}

fn getEq(m: DaeModel, idx: i32): DaeEq {
  return changetype<DaeEq>(m.eqsPtr + ((idx * sizeof(DaeEq)) as usize));
}

fn copyBytes(dst: usize, src: usize, bytes: i32): void {
  for (let i: i32 = 0; i < bytes; i++) {
    store<u8>(dst + (i as usize), load<u8>(src + (i as usize)));
  }
}

fn ensureVarCap(m: DaeModel, needed: i32): void {
  if (needed <= m.varCap) return;
  let newCap: i32 = m.varCap > 0 ? m.varCap * 2 : 32;
  while (newCap < needed) newCap = newCap * 2;
  let newBuf: usize = stdAlloc(newCap * sizeof(DaeVar));
  if (m.varCount > 0) {
    copyBytes(newBuf, m.varsPtr, m.varCount * sizeof(DaeVar));
  }
  m.varsPtr = newBuf;
  m.varCap = newCap;
}

fn ensureExprCap(m: DaeModel, needed: i32): void {
  if (needed <= m.exprCap) return;
  let newCap: i32 = m.exprCap > 0 ? m.exprCap * 2 : 128;
  while (newCap < needed) newCap = newCap * 2;
  let newBuf: usize = stdAlloc(newCap * sizeof(DaeExpr));
  if (m.exprCount > 0) {
    copyBytes(newBuf, m.exprsPtr, m.exprCount * sizeof(DaeExpr));
  }
  m.exprsPtr = newBuf;
  m.exprCap = newCap;
}

fn ensureEqCap(m: DaeModel, needed: i32): void {
  if (needed <= m.eqCap) return;
  let newCap: i32 = m.eqCap > 0 ? m.eqCap * 2 : 32;
  while (newCap < needed) newCap = newCap * 2;
  let newBuf: usize = stdAlloc(newCap * sizeof(DaeEq));
  if (m.eqCount > 0) {
    copyBytes(newBuf, m.eqsPtr, m.eqCount * sizeof(DaeEq));
  }
  m.eqsPtr = newBuf;
  m.eqCap = newCap;
}

fn ensureCustomArgCap(m: DaeModel, needed: i32): void {
  if (needed <= m.customArgCap) return;
  let newCap: i32 = m.customArgCap > 0 ? m.customArgCap * 2 : 64;
  while (newCap < needed) newCap = newCap * 2;
  let newBuf: usize = stdAlloc(newCap * 4);
  if (m.customArgCount > 0) {
    copyBytes(newBuf, m.customArgsPtr, m.customArgCount * 4);
  }
  m.customArgsPtr = newBuf;
  m.customArgCap = newCap;
}

fn allocModel(kind: i32, varCap: i32, exprCap: i32, eqCap: i32): usize {
  stdArenaInit(32);
  let mp: usize = stdAlloc(sizeof(DaeModel));
  let m: DaeModel = changetype<DaeModel>(mp);
  m.kind = kind;
  m.varCount = 0;
  m.varCap = varCap > 0 ? varCap : 32;
  m.varsPtr = stdAlloc(m.varCap * sizeof(DaeVar));
  m.exprCount = 0;
  m.exprCap = exprCap > 0 ? exprCap : 128;
  m.exprsPtr = stdAlloc(m.exprCap * sizeof(DaeExpr));
  m.eqCount = 0;
  m.eqCap = eqCap > 0 ? eqCap : 32;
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
  m.solverMethod = DAE_SOLVER_BEULER;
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
  return mp;
}

export fn daeNew(): usize {
  return allocModel(DAE_KIND_DYNAMIC, 32, 128, 32);
}

export fn daeDynamicNew(): usize {
  return allocModel(DAE_KIND_DYNAMIC, 32, 128, 32);
}

fn addVarInternal(m: DaeModel, namePtr: usize, nameLen: i32, startVal: f64, isParam: i32): i32 {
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
  v.variability = isParam != 0 ? DAE_VAR_PARAM : DAE_VAR_CONTINUOUS;
  v.arrayLen = 0;
  m.varCount += 1;
  m.simplified = 0;
  return id;
}

export fn daeTypedVar(
  mPtr: usize,
  namePtr: usize,
  nameLen: i32,
  varType: i32,
  variability: i32,
  startVal: f64
): i32 {
  if (mPtr == 0) return -1;
  let m: DaeModel = changetype<DaeModel>(mPtr);
  let isP: i32 = (variability == DAE_VAR_PARAM || variability == DAE_VAR_CONST) ? 1 : 0;
  let id: i32 = addVarInternal(m, namePtr, nameLen, startVal, isP);
  let v: DaeVar = getVar(m, id);
  v.varType = varType;
  v.variability = variability;
  return id;
}

export fn daeStringVar(mPtr: usize, namePtr: usize, nameLen: i32, valPtr: usize, valLen: i32): i32 {
  let id: i32 = daeTypedVar(mPtr, namePtr, nameLen, DAE_TYPE_STRING, DAE_VAR_PARAM, 0.0);
  if (id < 0) return -1;
  let m: DaeModel = changetype<DaeModel>(mPtr);
  let v: DaeVar = getVar(m, id);
  v.strPtr = valPtr;
  v.strLen = valLen > 0 ? valLen : 0;
  return id;
}

export fn daeArrayVar(mPtr: usize, namePtr: usize, nameLen: i32, len: i32, startVal: f64): i32 {
  if (mPtr == 0 || len <= 0) return -1;
  let m: DaeModel = changetype<DaeModel>(mPtr);
  let baseId: i32 = addVarInternal(m, namePtr, nameLen, startVal, 0);
  getVar(m, baseId).arrayLen = len;
  for (let i: i32 = 1; i < len; i++) {
    let elemId: i32 = addVarInternal(m, 0, 0, startVal, 0);
    getVar(m, elemId).arrayLen = 1;
  }
  return baseId;
}

export fn daeArrayElem(baseVarId: i32, idx: i32): i32 {
  if (baseVarId < 0 || idx < 0) return -1;
  return baseVarId + idx;
}

fn findVarInRange(m: DaeModel, startIdx: i32, endIdx: i32, namePtr: usize, nameLen: i32): i32 {
  if (namePtr == 0 || nameLen <= 0) return -1;
  let hi: i32 = endIdx < m.varCount ? endIdx : m.varCount;
  for (let i: i32 = startIdx; i < hi; i++) {
    let v: DaeVar = getVar(m, i);
    if (symStrEq(v.namePtr, v.nameLen, namePtr, nameLen)) return i;
  }
  return -1;
}

fn getOrAddVar(m: DaeModel, namePtr: usize, nameLen: i32, startVal: f64, isParam: i32): i32 {
  let existing: i32 = findVarInRange(m, 0, m.varCount, namePtr, nameLen);
  if (existing >= 0) return existing;
  return addVarInternal(m, namePtr, nameLen, startVal, isParam);
}

export fn daeVar(mPtr: usize, namePtr: usize, nameLen: i32, startVal: f64): i32 {
  if (mPtr == 0) return -1;
  let m: DaeModel = changetype<DaeModel>(mPtr);
  return addVarInternal(m, namePtr, nameLen, startVal, 0);
}

export fn daeParam(mPtr: usize, namePtr: usize, nameLen: i32, val: f64): i32 {
  if (mPtr == 0) return -1;
  let m: DaeModel = changetype<DaeModel>(mPtr);
  return addVarInternal(m, namePtr, nameLen, val, 1);
}

fn addExprInternal(m: DaeModel, kind: i32, varId: i32, left: i32, right: i32, val: f64): i32 {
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

export fn daeDer(mPtr: usize, varId: i32): i32 {
  if (mPtr == 0) return -1;
  let m: DaeModel = changetype<DaeModel>(mPtr);
  if (varId < 0 || varId >= m.varCount) return -1;
  let v: DaeVar = getVar(m, varId);
  v.isState = 1;
  m.simplified = 0;
  return addExprInternal(m, EXPR_DER, varId, -1, -1, 0.0);
}

export fn daeExprVar(mPtr: usize, varId: i32): i32 {
  if (mPtr == 0) return -1;
  let m: DaeModel = changetype<DaeModel>(mPtr);
  if (varId < 0 || varId >= m.varCount) return -1;
  return addExprInternal(m, EXPR_VAR, varId, -1, -1, 0.0);
}

export fn daeExprConst(mPtr: usize, val: f64): i32 {
  if (mPtr == 0) return -1;
  let m: DaeModel = changetype<DaeModel>(mPtr);
  return addExprInternal(m, EXPR_CONST, -1, -1, -1, val);
}

export fn daeExprAdd(mPtr: usize, lhsExprId: i32, rhsExprId: i32): i32 {
  if (mPtr == 0) return -1;
  let m: DaeModel = changetype<DaeModel>(mPtr);
  return addExprInternal(m, EXPR_ADD, -1, lhsExprId, rhsExprId, 0.0);
}

export fn daeExprSub(mPtr: usize, lhsExprId: i32, rhsExprId: i32): i32 {
  if (mPtr == 0) return -1;
  let m: DaeModel = changetype<DaeModel>(mPtr);
  return addExprInternal(m, EXPR_SUB, -1, lhsExprId, rhsExprId, 0.0);
}

export fn daeExprMul(mPtr: usize, lhsExprId: i32, rhsExprId: i32): i32 {
  if (mPtr == 0) return -1;
  let m: DaeModel = changetype<DaeModel>(mPtr);
  return addExprInternal(m, EXPR_MUL, -1, lhsExprId, rhsExprId, 0.0);
}

export fn daeExprDiv(mPtr: usize, lhsExprId: i32, rhsExprId: i32): i32 {
  if (mPtr == 0) return -1;
  let m: DaeModel = changetype<DaeModel>(mPtr);
  return addExprInternal(m, EXPR_DIV, -1, lhsExprId, rhsExprId, 0.0);
}

export fn daeExprNeg(mPtr: usize, innerExprId: i32): i32 {
  if (mPtr == 0) return -1;
  let m: DaeModel = changetype<DaeModel>(mPtr);
  return addExprInternal(m, EXPR_NEG, -1, innerExprId, -1, 0.0);
}

export fn daeExprPow(mPtr: usize, baseExprId: i32, expExprId: i32): i32 {
  if (mPtr == 0) return -1;
  let m: DaeModel = changetype<DaeModel>(mPtr);
  return addExprInternal(m, EXPR_POW, -1, baseExprId, expExprId, 0.0);
}

export fn daeExprTime(mPtr: usize): i32 {
  if (mPtr == 0) return -1;
  return addExprInternal(changetype<DaeModel>(mPtr), EXPR_TIME, -1, -1, -1, 0.0);
}

export fn daeExprPre(mPtr: usize, varId: i32): i32 {
  if (mPtr == 0) return -1;
  let m: DaeModel = changetype<DaeModel>(mPtr);
  if (varId < 0 || varId >= m.varCount) return -1;
  return addExprInternal(m, EXPR_PRE, varId, -1, -1, 0.0);
}

export fn daeExprIf(mPtr: usize, condId: i32, thenId: i32, elseId: i32): i32 {
  if (mPtr == 0) return -1;
  return addExprInternal(changetype<DaeModel>(mPtr), EXPR_IF, condId, thenId, elseId, 0.0);
}

export fn daeExprCmp(mPtr: usize, cmpOp: i32, lhsId: i32, rhsId: i32): i32 {
  if (mPtr == 0 || cmpOp < EXPR_CMP_LT || cmpOp > EXPR_CMP_NE) return -1;
  return addExprInternal(changetype<DaeModel>(mPtr), cmpOp, -1, lhsId, rhsId, 0.0);
}

export fn daeExprEdge(mPtr: usize, condId: i32): i32 {
  if (mPtr == 0) return -1;
  return addExprInternal(changetype<DaeModel>(mPtr), EXPR_EDGE, 0, condId, -1, 0.0);
}

export fn daeExprSample(mPtr: usize, startExprId: i32, intervalExprId: i32): i32 {
  if (mPtr == 0) return -1;
  return addExprInternal(changetype<DaeModel>(mPtr), EXPR_SAMPLE, -1, startExprId, intervalExprId, 0.0);
}

// Modelica 3.3+ Synchronous Clocked Partitions: Clock(start, period), previous(x), holdOnClock(u, clk)
export fn daeClock(mPtr: usize, startSec: f64, periodSec: f64): i32 {
  if (mPtr == 0 || periodSec <= 0.0) return -1;
  return daeExprSample(mPtr, daeExprConst(mPtr, startSec), daeExprConst(mPtr, periodSec));
}

export fn daePrevious(mPtr: usize, varId: i32): i32 {
  return daeExprPre(mPtr, varId);
}

export fn daeHoldOnClock(mPtr: usize, srcVarId: i32, heldVarId: i32, clockExprId: i32): i32 {
  if (mPtr == 0 || srcVarId < 0 || heldVarId < 0 || clockExprId < 0) return -1;
  return daeExprIf(mPtr, clockExprId, daeExprVar(mPtr, srcVarId), daeExprPre(mPtr, heldVarId));
}

// C-infinity regularized @advected(by: m_flow) junction mixing:
//   w_k = 0.5 * (sqrt(m_k^2 + eps^2) - m_k)
//   (sum(w_k) + eps) * h_mix = sum(w_k * h_k) + eps * h_avg
// Returns the newly created mix variable ID.
export fn daeAddAdvectedMix(
  mPtr: usize,
  count: i32,
  flowVarIds: ptr<i32>,
  propVarIds: ptr<i32>,
  eps: f64
): i32 {
  if (mPtr == 0 || count <= 0 || (flowVarIds as usize) == 0 || (propVarIds as usize) == 0) return -1;
  let m: DaeModel = changetype<DaeModel>(mPtr);
  let mixVarId: i32 = addVarInternal(m, "_adv_mix" as usize, 8, 0.0, 0);
  if (mixVarId < 0) return -1;

  if (count == 1) {
    daeEq(mPtr, daeExprVar(mPtr, mixVarId), daeExprVar(mPtr, propVarIds[0]));
    return mixVarId;
  }

  let regEps: f64 = eps > 0.0 ? eps : 1e-6;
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

    sumW = sumW < 0 ? wExpr : daeExprAdd(mPtr, sumW, wExpr);
    sumWH = sumWH < 0 ? whExpr : daeExprAdd(mPtr, sumWH, whExpr);
    sumH = sumH < 0 ? hExpr : daeExprAdd(mPtr, sumH, hExpr);
  }

  let hAvg: i32 = daeExprDiv(mPtr, sumH, daeExprConst(mPtr, count as f64));
  let lhs: i32 = daeExprMul(mPtr, daeExprAdd(mPtr, sumW, epsExpr), daeExprVar(mPtr, mixVarId));
  let rhs: i32 = daeExprAdd(mPtr, sumWH, daeExprMul(mPtr, epsExpr, hAvg));
  daeEq(mPtr, lhs, rhs);
  return mixVarId;
}

fn ensureWhenCap(m: DaeModel, needed: i32): void {
  if (needed <= m.whenCap) return;
  let newCap: i32 = m.whenCap > 0 ? m.whenCap * 2 : 16;
  while (newCap < needed) newCap = newCap * 2;
  let newBuf: usize = stdAlloc(newCap * sizeof(DaeWhenClause));
  if (m.whenCount > 0 && m.whensPtr != 0) {
    copyBytes(newBuf, m.whensPtr, m.whenCount * sizeof(DaeWhenClause));
  }
  m.whensPtr = newBuf;
  m.whenCap = newCap;
}

fn getWhen(m: DaeModel, idx: i32): DaeWhenClause {
  return changetype<DaeWhenClause>(m.whensPtr + ((idx * sizeof(DaeWhenClause)) as usize));
}

fn addWhenInternal(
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

export fn daeWhenReinit(mPtr: usize, condExprId: i32, stateVarId: i32, newExprId: i32): i32 {
  if (mPtr == 0) return -1;
  let m: DaeModel = changetype<DaeModel>(mPtr);
  if (stateVarId < 0 || stateVarId >= m.varCount) return -1;
  return addWhenInternal(m, condExprId, DAE_ACT_REINIT, stateVarId, newExprId, 0);
}

export fn daeWhenAssign(mPtr: usize, condExprId: i32, discreteVarId: i32, rhsExprId: i32): i32 {
  if (mPtr == 0) return -1;
  let m: DaeModel = changetype<DaeModel>(mPtr);
  if (discreteVarId < 0 || discreteVarId >= m.varCount) return -1;
  return addWhenInternal(m, condExprId, DAE_ACT_ASSIGN, discreteVarId, rhsExprId, 0);
}

export fn daeAlgorithmAssign(mPtr: usize, targetVarId: i32, rhsExprId: i32): i32 {
  if (mPtr == 0) return -1;
  let m: DaeModel = changetype<DaeModel>(mPtr);
  if (targetVarId < 0 || targetVarId >= m.varCount) return -1;
  return addWhenInternal(m, -1, DAE_ACT_ASSIGN, targetVarId, rhsExprId, 1);
}

export fn daeForEq(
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

fn ensureCustomOpTable(): void {
  if (gCustomOpsPtr == 0) {
    stdArenaInit(32);
    gCustomOpsPtr = stdAlloc(MAX_CUSTOM_OPS * sizeof(DaeCustomOp));
    gCustomOpCount = 0;
  }
}

fn getCustomOp(opId: i32): DaeCustomOp {
  return changetype<DaeCustomOp>(gCustomOpsPtr + ((opId * sizeof(DaeCustomOp)) as usize));
}

export fn daeFindCustomOp(namePtr: usize, nameLen: i32): i32 {
  if (gCustomOpsPtr == 0 || namePtr == 0 || nameLen <= 0) return -1;
  for (let i: i32 = 0; i < gCustomOpCount; i++) {
    let op: DaeCustomOp = getCustomOp(i);
    if (op.active != 0 && op.namePtr != 0 && symStrEq(op.namePtr, op.nameLen, namePtr, nameLen)) {
      return i;
    }
  }
  return -1;
}

export fn daeRegisterCustomOp(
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
  op.paramCount = paramCount > 0 ? paramCount : 0;
  op.tangentSlope = tangentSlope;
  op.bias = (paramPtr != 0 && paramCount > 0) ? load<f64>(paramPtr) : 0.0;
  op.namePtr = namePtr;
  op.nameLen = nameLen > 0 ? nameLen : 0;
  op.active = 1;
  return opId;
}

export fn daeUpdateCustomOp(opId: i32, paramPtr: usize, paramCount: i32, tangentSlope: f64): i32 {
  if (gCustomOpsPtr == 0 || opId < 0 || opId >= gCustomOpCount) return -1;
  let op: DaeCustomOp = getCustomOp(opId);
  if (op.active == 0) return -1;
  op.paramPtr = paramPtr;
  op.paramCount = paramCount > 0 ? paramCount : 0;
  op.tangentSlope = tangentSlope;
  op.bias = (paramPtr != 0 && paramCount > 0) ? load<f64>(paramPtr) : 0.0;
  return opId;
}

export fn daeCustomOpCount(): i32 {
  return gCustomOpCount;
}

export fn daeExprCustom(mPtr: usize, opId: i32, argsPtr: ptr<i32>, argCount: i32): i32 {
  if (mPtr == 0 || gCustomOpsPtr == 0 || opId < 0 || opId >= gCustomOpCount) return -1;
  if ((argsPtr as usize) == 0 || argCount < 1 || argCount > MAX_CUSTOM_ARITY) return -1;
  let op: DaeCustomOp = getCustomOp(opId);
  if (op.active == 0) return -1;
  let m: DaeModel = changetype<DaeModel>(mPtr);
  ensureCustomArgCap(m, m.customArgCount + argCount);
  let argOffset: i32 = m.customArgCount;
  let dst: ptr<i32> = m.customArgsPtr as ptr<i32>;
  for (let i: i32 = 0; i < argCount; i++) {
    dst[argOffset + i] = argsPtr[i];
  }
  m.customArgCount += argCount;
  return addExprInternal(m, EXPR_CUSTOM, opId, argOffset, argCount, 0.0);
}

export fn daeExprCustom1(mPtr: usize, opId: i32, arg0: i32): i32 {
  if (mPtr == 0 || gCustomOpsPtr == 0 || opId < 0 || opId >= gCustomOpCount) return -1;
  let op: DaeCustomOp = getCustomOp(opId);
  if (op.active == 0) return -1;
  let m: DaeModel = changetype<DaeModel>(mPtr);
  ensureCustomArgCap(m, m.customArgCount + 1);
  let argOffset: i32 = m.customArgCount;
  let dst: ptr<i32> = m.customArgsPtr as ptr<i32>;
  dst[argOffset] = arg0;
  m.customArgCount += 1;
  return addExprInternal(m, EXPR_CUSTOM, opId, argOffset, 1, 0.0);
}

export fn daeExprCustom2(mPtr: usize, opId: i32, arg0: i32, arg1: i32): i32 {
  if (mPtr == 0 || gCustomOpsPtr == 0 || opId < 0 || opId >= gCustomOpCount) return -1;
  let op: DaeCustomOp = getCustomOp(opId);
  if (op.active == 0) return -1;
  let m: DaeModel = changetype<DaeModel>(mPtr);
  ensureCustomArgCap(m, m.customArgCount + 2);
  let argOffset: i32 = m.customArgCount;
  let dst: ptr<i32> = m.customArgsPtr as ptr<i32>;
  dst[argOffset] = arg0;
  dst[argOffset + 1] = arg1;
  m.customArgCount += 2;
  return addExprInternal(m, EXPR_CUSTOM, opId, argOffset, 2, 0.0);
}

export fn daeEq(mPtr: usize, lhsExprId: i32, rhsExprId: i32): i32 {
  if (mPtr == 0 || lhsExprId < 0 || rhsExprId < 0) return -1;
  let m: DaeModel = changetype<DaeModel>(mPtr);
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

export fn daeInitialEq(mPtr: usize, lhsExprId: i32, rhsExprId: i32): i32 {
  let eqId: i32 = daeEq(mPtr, lhsExprId, rhsExprId);
  if (eqId < 0) return -1;
  let m: DaeModel = changetype<DaeModel>(mPtr);
  getEq(m, eqId).isInitial = 1;
  return eqId;
}

export fn daeSetSolverMethod(mPtr: usize, method: i32): void {
  if (mPtr == 0) return;
  changetype<DaeModel>(mPtr).solverMethod = method == DAE_SOLVER_BDF2 ? DAE_SOLVER_BDF2 : DAE_SOLVER_BEULER;
}

export fn daeLastEventTime(mPtr: usize): f64 {
  if (mPtr == 0) return -1.0;
  return changetype<DaeModel>(mPtr).lastEventTime;
}

export fn daeDefineRecord(mPtr: usize, namePtr: usize, nameLen: i32): i32 {
  if (mPtr == 0) return -1;
  let m: DaeModel = changetype<DaeModel>(mPtr);
  let rid: i32 = m.recCount;
  m.recCount += 1;
  return rid;
}

function ensureRecFieldCap(m: DaeModel, needed: i32): void {
  if (needed <= m.recFieldCap) return;
  let nc: i32 = m.recFieldCap > 0 ? m.recFieldCap * 2 : 32;
  while (nc < needed) nc = nc * 2;
  let nb: usize = stdAlloc(nc * sizeof(DaeRecField));
  if (m.recFieldCount > 0 && m.recFieldsPtr != 0) {
    copyBytes(nb, m.recFieldsPtr, m.recFieldCount * sizeof(DaeRecField));
  }
  m.recFieldsPtr = nb;
  m.recFieldCap = nc;
}

export fn daeRecordAddField(
  mPtr: usize,
  recId: i32,
  fieldNamePtr: usize,
  fieldNameLen: i32,
  startVal: f64
): i32 {
  if (mPtr == 0 || recId < 0) return -1;
  let m: DaeModel = changetype<DaeModel>(mPtr);
  let vid: i32 = addVarInternal(m, fieldNamePtr, fieldNameLen, startVal, 0);
  ensureRecFieldCap(m, m.recFieldCount + 1);
  let rf: DaeRecField = changetype<DaeRecField>(m.recFieldsPtr + ((m.recFieldCount * sizeof(DaeRecField)) as usize));
  rf.recId = recId;
  rf.namePtr = fieldNamePtr;
  rf.nameLen = fieldNameLen;
  rf.varId = vid;
  m.recFieldCount += 1;
  return vid;
}

export fn daeRecordGetField(mPtr: usize, recId: i32, fieldNamePtr: usize, fieldNameLen: i32): i32 {
  if (mPtr == 0 || recId < 0) return -1;
  let m: DaeModel = changetype<DaeModel>(mPtr);
  for (let i: i32 = 0; i < m.recFieldCount; i++) {
    let rf: DaeRecField = changetype<DaeRecField>(m.recFieldsPtr + ((i * sizeof(DaeRecField)) as usize));
    if (rf.recId == recId && symStrEq(rf.namePtr, rf.nameLen, fieldNamePtr, fieldNameLen)) {
      return rf.varId;
    }
  }
  return -1;
}

function ensureUserFnCap(m: DaeModel, needed: i32): void {
  if (needed <= m.userFnCap) return;
  let nc: i32 = m.userFnCap > 0 ? m.userFnCap * 2 : 16;
  while (nc < needed) nc = nc * 2;
  let nb: usize = stdAlloc(nc * sizeof(DaeUserFn));
  if (m.userFnCount > 0 && m.userFnsPtr != 0) {
    copyBytes(nb, m.userFnsPtr, m.userFnCount * sizeof(DaeUserFn));
  }
  m.userFnsPtr = nb;
  m.userFnCap = nc;
}

export fn daeDefineFn(mPtr: usize, arity: i32, p0VarId: i32, p1VarId: i32, bodyExprId: i32): i32 {
  if (mPtr == 0 || bodyExprId < 0) return -1;
  let m: DaeModel = changetype<DaeModel>(mPtr);
  ensureUserFnCap(m, m.userFnCount + 1);
  let fid: i32 = m.userFnCount;
  let uf: DaeUserFn = changetype<DaeUserFn>(m.userFnsPtr + ((fid * sizeof(DaeUserFn)) as usize));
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
  if (k == EXPR_CONST || k == EXPR_DER || k == EXPR_TIME || k == EXPR_PRE) return exprId;
  if (k == EXPR_CUSTOM) {
    let nArgs: i32 = e.right;
    ensureCustomArgCap(m, m.customArgCount + nArgs);
    let newOff: i32 = m.customArgCount;
    let dst: ptr<i32> = m.customArgsPtr as ptr<i32>;
    for (let i: i32 = 0; i < nArgs; i++) {
      let srcArg: i32 = dst[e.left + i];
      dst[newOff + i] = cloneExprSubst(m, srcArg, p0, a0, p1, a1, depth + 1);
    }
    m.customArgCount += nArgs;
    return addExprInternal(m, EXPR_CUSTOM, e.varId, newOff, nArgs, e.val);
  }
  let nVarId: i32 = e.varId;
  if (k == EXPR_IF && e.varId >= 0) {
    nVarId = cloneExprSubst(m, e.varId, p0, a0, p1, a1, depth + 1);
  }
  let nl: i32 = e.left >= 0 ? cloneExprSubst(m, e.left, p0, a0, p1, a1, depth + 1) : -1;
  let nr: i32 = e.right >= 0 ? cloneExprSubst(m, e.right, p0, a0, p1, a1, depth + 1) : -1;
  return addExprInternal(m, k, nVarId, nl, nr, e.val);
}

export fn daeCallFn(mPtr: usize, fnId: i32, arg0ExprId: i32, arg1ExprId: i32): i32 {
  if (mPtr == 0 || fnId < 0) return -1;
  let m: DaeModel = changetype<DaeModel>(mPtr);
  if (fnId >= m.userFnCount || m.userFnsPtr == 0) return -1;
  let uf: DaeUserFn = changetype<DaeUserFn>(m.userFnsPtr + ((fnId * sizeof(DaeUserFn)) as usize));
  return cloneExprSubst(m, uf.bodyExprId, uf.p0VarId, arg0ExprId, uf.p1VarId, arg1ExprId, 0);
}

// ============================================================================
// Zero-Copy Static Entity SymNode View (DAE_KIND_STATIC)
// ============================================================================

function hashPtr(p: usize): i32 {
  let x: i32 = p as i32;
  x = (x ^ (x >> 16)) * 73244475;
  x = x ^ (x >> 16);
  return x < 0 ? -x : x;
}

function symMapPut(mapPtr: usize, mask: i32, nodeAddr: usize, varId: i32): void {
  if (mapPtr == 0 || nodeAddr == 0) return;
  let idx: i32 = hashPtr(nodeAddr) & mask;
  let cap: i32 = mask + 1;
  for (let probe: i32 = 0; probe < cap; probe++) {
    let slot: SymVarSlot = changetype<SymVarSlot>(mapPtr + ((idx * sizeof(SymVarSlot)) as usize));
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
    let slot: SymVarSlot = changetype<SymVarSlot>(mapPtr + ((idx * sizeof(SymVarSlot)) as usize));
    if (slot.nodeAddr == 0) return -1;
    if (slot.nodeAddr == nodeAddr) return slot.varId;
    idx = (idx + 1) & mask;
  }
  return -1;
}

function countSymIdents(nodePtr: usize, delta: usize): i32 {
  if (nodePtr == 0) return 0;
  let n: SymNode = changetype<SymNode>(reloc(nodePtr, delta));
  if (n.kind == NK_IDENT || n.kind == NK_MEMBER) return 1;
  return countSymIdents(n.leftPtr, delta) + countSymIdents(n.rightPtr, delta);
}

function flattenMemberName(nodePtr: usize, delta: usize, dst: usize, pos: i32): i32 {
  if (nodePtr == 0) return pos;
  let n: SymNode = changetype<SymNode>(reloc(nodePtr, delta));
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
  let n: SymNode = changetype<SymNode>(relAddr);
  if (n.kind == NK_IDENT) {
    let np: usize = reloc(n.namePtr, delta);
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
    registerSymNodeVars(m, n.leftPtr, delta, inDer || isDerCall, mapPtr, mask);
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

function addStaticEqStmtList(
  m: DaeModel,
  firstStmt: usize,
  delta: usize,
  mapPtr: usize,
  mask: i32
): void {
  let cur: usize = firstStmt;
  while (cur != 0) {
    let relAddr: usize = reloc(cur, delta);
    let eqNode: SymNode = changetype<SymNode>(relAddr);
    if (eqNode.kind == NK_BLOCK) {
      addStaticEqStmtList(m, eqNode.leftPtr, delta, mapPtr, mask);
    } else if (eqNode.kind == NK_EXPR_STMT && eqNode.leftPtr != 0) {
      addStaticEqStmtList(m, eqNode.leftPtr, delta, mapPtr, mask);
    } else if (eqNode.kind == NK_CALL && symLitEq(reloc(eqNode.namePtr, delta), eqNode.nameLen, "connect" as usize)) {
      let argAPtr: usize = eqNode.leftPtr;
      let argBPtr: usize = argAPtr != 0 ? changetype<SymNode>(reloc(argAPtr, delta)).nextPtr : 0;
      if (argAPtr != 0 && argBPtr != 0) {
        let av: i32 = addPinVarExprFromNode(m, argAPtr, delta, 118); // 'v'
        let bv: i32 = addPinVarExprFromNode(m, argBPtr, delta, 118);
        daeEq(m as usize, av, bv);
        let ai: i32 = addPinVarExprFromNode(m, argAPtr, delta, 105); // 'i'
        let bi: i32 = addPinVarExprFromNode(m, argBPtr, delta, 105);
        let sumI: i32 = daeExprAdd(m as usize, ai, bi);
        let zero: i32 = daeExprConst(m as usize, 0.0);
        daeEq(m as usize, sumI, zero);
      }
    } else if (
      (eqNode.kind == NK_ASSIGN && eqNode.op == TK_EQ) ||
      (eqNode.kind == NK_BINARY && eqNode.op == TK_EQEQ)
    ) {
      registerSymNodeVars(m, eqNode.leftPtr, delta, false, mapPtr, mask);
      registerSymNodeVars(m, eqNode.rightPtr, delta, false, mapPtr, mask);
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

function countEqBlockIdents(firstStmt: usize, delta: usize): i32 {
  let cnt: i32 = 0;
  let cur: usize = firstStmt;
  while (cur != 0) {
    let n: SymNode = changetype<SymNode>(reloc(cur, delta));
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

export fn daeFromStaticSym(
  symPtr: usize,
  symCount: i32,
  baseDelta: usize,
  namePtr: usize,
  nameLen: i32
): usize {
  if (symPtr == 0 || symCount <= 0) return 0;
  let mp: usize = allocModel(DAE_KIND_STATIC, 32, 64, 32);
  let m: DaeModel = changetype<DaeModel>(mp);
  m.symPtr = symPtr;
  m.symCount = symCount;
  m.baseDelta = baseDelta;
  m.entNamePtr = namePtr;
  m.entNameLen = nameLen;

  let relSymPtr: usize = symPtr + baseDelta;
  let totalIdents: i32 = 0;
  for (let i: i32 = 0; i < symCount; i++) {
    let hdr: SymBlockHeader = changetype<SymBlockHeader>(relSymPtr + ((i * 24) as usize));
    let entMatch: bool = nameLen <= 0 || symStrEq(reloc(hdr.entPtr, baseDelta), hdr.entLen, namePtr, nameLen);
    if (entMatch && symLitEq(reloc(hdr.blkPtr, baseDelta), hdr.blkLen, "equation" as usize)) {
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
    let hdr: SymBlockHeader = changetype<SymBlockHeader>(relSymPtr + ((i * 24) as usize));
    let entMatch: bool = nameLen <= 0 || symStrEq(reloc(hdr.entPtr, baseDelta), hdr.entLen, namePtr, nameLen);
    if (entMatch && symLitEq(reloc(hdr.blkPtr, baseDelta), hdr.blkLen, "equation" as usize)) {
      addStaticEqStmtList(m, hdr.firstExpr, baseDelta, mapPtr, mask);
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
    let n: SymNode = changetype<SymNode>(reloc(cur, delta));
    if (n.kind == NK_BLOCK && symContainsLhs(n.leftPtr, delta, namePtr, nameLen)) return true;
    if (n.kind == NK_EXPR_STMT && n.leftPtr != 0 && symContainsLhs(n.leftPtr, delta, namePtr, nameLen)) return true;
    if (n.kind == NK_ASSIGN && n.op == TK_EQ && n.leftPtr != 0) {
      let lhs: SymNode = changetype<SymNode>(reloc(n.leftPtr, delta));
      if (lhs.kind == NK_IDENT && symStrEq(reloc(lhs.namePtr, delta), lhs.nameLen, namePtr, nameLen)) {
        return true;
      }
    }
    cur = n.nextPtr;
  }
  return false;
}

// Optional helper to bind static entity PropEntry defaults/parameters from __ms_prop_ptr().
export fn daeBindStaticProps(mPtr: usize, propPtr: usize, propCount: i32, baseDelta: usize): i32 {
  if (mPtr == 0 || propPtr == 0 || propCount <= 0) return 0;
  let m: DaeModel = changetype<DaeModel>(mPtr);
  let relPropPtr: usize = propPtr + baseDelta;
  let bound: i32 = 0;
  for (let i: i32 = 0; i < propCount; i++) {
    let pr: StaticPropEntry = changetype<StaticPropEntry>(relPropPtr + ((i * 32) as usize));
    let entMatch: bool = m.entNameLen <= 0 ||
      symStrEq(reloc(pr.entPtr, baseDelta), pr.entLen, m.entNamePtr, m.entNameLen);
    if (!entMatch) continue;
    let pName: usize = reloc(pr.propPtr, baseDelta);
    let vid: i32 = findVarInRange(m, 0, m.varCount, pName, pr.propLen);
    if (vid >= 0) {
      let v: DaeVar = getVar(m, vid);
      v.startVal = pr.defaultVal;
      v.curVal = pr.defaultVal;
      if (v.isState == 0 && m.symPtr != 0) {
        let isLhs: bool = false;
        let relSymPtr: usize = m.symPtr + m.baseDelta;
        for (let si: i32 = 0; si < m.symCount; si++) {
          let hdr: SymBlockHeader = changetype<SymBlockHeader>(relSymPtr + ((si * 24) as usize));
          let hdrEntMatch: bool = m.entNameLen <= 0 ||
            symStrEq(reloc(hdr.entPtr, m.baseDelta), hdr.entLen, m.entNamePtr, m.entNameLen);
          if (hdrEntMatch && symLitEq(reloc(hdr.blkPtr, m.baseDelta), hdr.blkLen, "equation" as usize)) {
            if (symContainsLhs(hdr.firstExpr, m.baseDelta, pName, pr.propLen)) {
              isLhs = true;
              break;
            }
          }
        }
        if (!isLhs) v.isParam = 1;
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

function lowerSymExprNode(m: DaeModel, nodePtr: usize): i32 {
  let mPtr: usize = m as usize;
  if (nodePtr == 0) return daeExprConst(mPtr, 0.0);
  let n: SymNode = changetype<SymNode>(nodePtr);
  if (n.kind == NK_FLOAT) {
    return daeExprConst(mPtr, n.floatVal);
  }
  if (n.kind == NK_INT) {
    return daeExprConst(mPtr, n.intVal as f64);
  }
  if (n.kind == NK_IDENT) {
    let vid: i32 = getOrAddVar(m, n.namePtr, n.nameLen, 0.0, 0);
    return daeExprVar(mPtr, vid);
  }
  if (n.kind == NK_MEMBER) {
    let vid: i32 = getOrAddMemberVar(m, nodePtr);
    return daeExprVar(mPtr, vid);
  }
  if (n.kind == NK_UNARY) {
    let inner: i32 = lowerSymExprNode(m, n.leftPtr);
    if (n.op == TK_MINUS) return daeExprNeg(mPtr, inner);
    return inner;
  }
  if (n.kind == NK_BINARY) {
    let lhs: i32 = lowerSymExprNode(m, n.leftPtr);
    let rhs: i32 = lowerSymExprNode(m, n.rightPtr);
    if (n.op == TK_PLUS) return daeExprAdd(mPtr, lhs, rhs);
    if (n.op == TK_MINUS) return daeExprSub(mPtr, lhs, rhs);
    if (n.op == TK_STAR) return daeExprMul(mPtr, lhs, rhs);
    if (n.op == TK_SLASH) return daeExprDiv(mPtr, lhs, rhs);
    if (n.op == TK_CARET) return daeExprPow(mPtr, lhs, rhs);
    return daeExprSub(mPtr, lhs, rhs);
  }
  if (n.kind == NK_CALL) {
    if (symLitEq(n.namePtr, n.nameLen, "der" as usize) && n.leftPtr != 0) {
      let argN: SymNode = changetype<SymNode>(n.leftPtr);
      if (argN.kind == NK_IDENT) {
        let vid: i32 = getOrAddVar(m, argN.namePtr, argN.nameLen, 0.0, 0);
        return daeDer(mPtr, vid);
      }
      if (argN.kind == NK_MEMBER) {
        let vid: i32 = getOrAddMemberVar(m, n.leftPtr);
        return daeDer(mPtr, vid);
      }
    }
    let argCount: i32 = 0;
    let ac: usize = n.leftPtr;
    while (ac != 0) {
      argCount += 1;
      ac = changetype<SymNode>(ac).nextPtr;
    }
    let opId: i32 = resolveBuiltinOrCustomOp(n.namePtr, n.nameLen, argCount);
    if (opId >= 0 && argCount > 0 && argCount <= MAX_CUSTOM_ARITY) {
      let mark: usize = stdArenaMark();
      let argExprs: ptr<i32> = stdAlloc(argCount * 4) as ptr<i32>;
      let ai: i32 = 0;
      let curArg: usize = n.leftPtr;
      while (curArg != 0 && ai < argCount) {
        argExprs[ai] = lowerSymExprNode(m, curArg);
        ai += 1;
        curArg = changetype<SymNode>(curArg).nextPtr;
      }
      let ce: i32 = daeExprCustom(mPtr, opId, argExprs, argCount);
      stdArenaReset(mark);
      return ce;
    }
    if (n.leftPtr != 0) return lowerSymExprNode(m, n.leftPtr);
  }
  return daeExprConst(mPtr, 0.0);
}

function lowerSymEqList(m: DaeModel, firstStmt: usize): void {
  let mPtr: usize = m as usize;
  let cur: usize = firstStmt;
  while (cur != 0) {
    let eqNode: SymNode = changetype<SymNode>(cur);
    if (eqNode.kind == NK_BLOCK) {
      lowerSymEqList(m, eqNode.leftPtr);
    } else if (eqNode.kind == NK_EXPR_STMT && eqNode.leftPtr != 0) {
      lowerSymEqList(m, eqNode.leftPtr);
    } else if (eqNode.kind == NK_CALL && symLitEq(eqNode.namePtr, eqNode.nameLen, "connect" as usize)) {
      let argAPtr: usize = eqNode.leftPtr;
      let argBPtr: usize = argAPtr != 0 ? changetype<SymNode>(argAPtr).nextPtr : 0;
      if (argAPtr != 0 && argBPtr != 0) {
        let av: i32 = addPinVarExprFromNode(m, argAPtr, 0, 118); // 'v'
        let bv: i32 = addPinVarExprFromNode(m, argBPtr, 0, 118);
        daeEq(mPtr, av, bv);
        let ai: i32 = addPinVarExprFromNode(m, argAPtr, 0, 105); // 'i'
        let bi: i32 = addPinVarExprFromNode(m, argBPtr, 0, 105);
        let sumI: i32 = daeExprAdd(mPtr, ai, bi);
        let zero: i32 = daeExprConst(mPtr, 0.0);
        daeEq(mPtr, sumI, zero);
      }
    } else if (
      (eqNode.kind == NK_ASSIGN && eqNode.op == TK_EQ) ||
      (eqNode.kind == NK_BINARY && eqNode.op == TK_EQEQ)
    ) {
      let lhsExpr: i32 = lowerSymExprNode(m, eqNode.leftPtr);
      let rhsExpr: i32 = lowerSymExprNode(m, eqNode.rightPtr);
      daeEq(mPtr, lhsExpr, rhsExpr);
    } else {
      let exprId: i32 = lowerSymExprNode(m, cur);
      let zero: i32 = daeExprConst(mPtr, 0.0);
      daeEq(mPtr, exprId, zero);
    }
    cur = eqNode.nextPtr;
  }
}

export fn daeFromEntity(entNamePtr: usize, entNameLen: i32): usize {
  let symPtr: usize = __ms_sym_ptr();
  let symCount: i32 = __ms_sym_count();
  let propPtr: usize = __ms_prop_ptr();
  let propCount: i32 = __ms_prop_count();

  if (entNamePtr == 0 && entNameLen > 0) return 0;

  let hasSymMatch: bool = false;
  if (symPtr != 0 && symCount > 0) {
    for (let i: i32 = 0; i < symCount; i++) {
      let hdr: SymBlockHeader = changetype<SymBlockHeader>(symPtr + ((i * 24) as usize));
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
      let pr: StaticPropEntry = changetype<StaticPropEntry>(propPtr + ((i * 32) as usize));
      if (entNameLen <= 0 || symStrEq(pr.entPtr, pr.entLen, entNamePtr, entNameLen)) {
        hasPropMatch = true;
        break;
      }
    }
  }

  if (!hasSymMatch && !hasPropMatch) return 0;

  let mp: usize = daeNew();
  let m: DaeModel = changetype<DaeModel>(mp);
  m.symPtr = symPtr;
  m.symCount = symCount;
  m.baseDelta = 0;
  m.entNamePtr = entNamePtr;
  m.entNameLen = entNameLen;

  if (symPtr != 0 && symCount > 0) {
    for (let i: i32 = 0; i < symCount; i++) {
      let hdr: SymBlockHeader = changetype<SymBlockHeader>(symPtr + ((i * 24) as usize));
      let entMatch: bool = entNameLen <= 0 || symStrEq(hdr.entPtr, hdr.entLen, entNamePtr, entNameLen);
      if (entMatch && symLitEq(hdr.blkPtr, hdr.blkLen, "equation" as usize)) {
        lowerSymEqList(m, hdr.firstExpr);
      }
    }
  }

  let rawVarCount: i32 = m.varCount;
  if (propPtr != 0 && propCount > 0) {
    for (let i: i32 = 0; i < propCount; i++) {
      let pr: StaticPropEntry = changetype<StaticPropEntry>(propPtr + ((i * 32) as usize));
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
            let hdr: SymBlockHeader = changetype<SymBlockHeader>(symPtr + ((si * 24) as usize));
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
          dArgs[dstArgOff + ai] = ae >= 0 ? ae + exprOffset : -1;
        }
        dst.customArgCount += nArgs;
        de.left = dstArgOff;
      } else {
        de.left = -1;
      }
      de.right = nArgs;
    } else {
      de.varId = se.varId >= 0 ? se.varId + varOffset : -1;
      de.left = se.left >= 0 ? se.left + exprOffset : -1;
      de.right = se.right >= 0 ? se.right + exprOffset : -1;
    }
    dst.exprCount += 1;
  }

  ensureEqCap(dst, dst.eqCount + src.eqCount);
  for (let i: i32 = 0; i < src.eqCount; i++) {
    let sq: DaeEq = getEq(src, i);
    let dq: DaeEq = getEq(dst, dst.eqCount);
    dq.isSym = sq.isSym;
    dq.exprId = sq.exprId >= 0 ? sq.exprId + exprOffset : -1;
    dq.lhsId = sq.lhsId >= 0 ? sq.lhsId + exprOffset : -1;
    dq.rhsId = sq.rhsId >= 0 ? sq.rhsId + exprOffset : -1;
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

export fn daeCompose(modelA: usize, modelB: usize): usize {
  if (modelA == 0 && modelB == 0) return 0;
  if (modelA == 0) return modelB;
  if (modelB == 0) return modelA;
  let a: DaeModel = changetype<DaeModel>(modelA);
  let b: DaeModel = changetype<DaeModel>(modelB);
  let totalVars: i32 = a.varCount + b.varCount;
  let totalExprs: i32 = a.exprCount + b.exprCount + 32;
  let totalEqs: i32 = a.eqCount + b.eqCount + 16;
  let cp: usize = allocModel(DAE_KIND_COMPOSED, totalVars + 16, totalExprs, totalEqs);
  let c: DaeModel = changetype<DaeModel>(cp);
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

function resolveRootVar(m: DaeModel, varId: i32): i32 {
  let cur: i32 = varId;
  let steps: i32 = 0;
  while (cur >= 0 && cur < m.varCount && steps < m.varCount) {
    let v: DaeVar = getVar(m, cur);
    if (v.aliasTo < 0) return cur;
    cur = v.aliasTo;
    steps += 1;
  }
  return cur;
}

function resolveSymNodeVar(m: DaeModel, eq: DaeEq, relAddr: usize): i32 {
  let localId: i32 = symMapGet(eq.symMapPtr, eq.symMapMask, relAddr);
  if (localId >= 0) return localId + eq.varOffset;
  let n: SymNode = changetype<SymNode>(relAddr);
  if (n.kind == NK_IDENT) {
    let endIdx: i32 = eq.symSubCount > 0 ? eq.varOffset + eq.symSubCount : m.varCount;
    let vid: i32 = findVarInRange(m, eq.varOffset, endIdx, reloc(n.namePtr, eq.symDelta), n.nameLen);
    if (vid >= 0) return vid;
    return findVarInRange(m, 0, m.varCount, reloc(n.namePtr, eq.symDelta), n.nameLen);
  }
  if (n.kind == NK_MEMBER) {
    let mark: usize = stdArenaMark();
    let buf: usize = stdAlloc(256);
    let len: i32 = flattenMemberName(relAddr, eq.symDelta, buf, 0);
    let endIdx: i32 = eq.symSubCount > 0 ? eq.varOffset + eq.symSubCount : m.varCount;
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
  if (v.isParam != 0 || v.variability != DAE_VAR_CONTINUOUS || v.aliasTo == ALIAS_CONST || v.isState != 0) return false;
  v.aliasTo = ALIAS_CONST;
  v.aliasConst = val;
  v.startVal = val;
  v.curVal = val;
  return true;
}

function bindVarAlias(m: DaeModel, varA: i32, varB: i32): bool {
  let ra: i32 = resolveRootVar(m, varA);
  let rb: i32 = resolveRootVar(m, varB);
  if (ra < 0 || rb < 0 || ra == rb) return false;
  let va: DaeVar = getVar(m, ra);
  let vb: DaeVar = getVar(m, rb);
  if (va.isParam != 0 || vb.isParam != 0 || va.variability != DAE_VAR_CONTINUOUS || vb.variability != DAE_VAR_CONTINUOUS) return false;
  if (va.isState != 0 && vb.isState != 0) return false;
  if (va.isState == 0) {
    va.aliasTo = rb;
    return true;
  }
  vb.aliasTo = ra;
  return true;
}

function trySimplifyDynPair(m: DaeModel, lhs: i32, rhs: i32, tmpF: ptr<f64>, tmpI: ptr<i32>): bool {
  let s1: i32 = 0;
  let s2: i32 = 0;
  if (isConstDynExpr(m, rhs, tmpF)) {
    let c: f64 = tmpF[0];
    let v1: i32 = matchDynSimpleVar(m, lhs, tmpI);
    if (v1 >= 0) {
      return bindVarConst(m, v1, tmpI[0] > 0 ? c : -c);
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
          if (lv >= 0) return bindVarConst(m, lv, tmpI[0] > 0 ? -k : k);
        }
        if (isConstDynExpr(m, le.left, tmpF)) {
          let k: f64 = tmpF[0];
          let rv: i32 = matchDynSimpleVar(m, le.right, tmpI);
          if (rv >= 0) return bindVarConst(m, rv, tmpI[0] > 0 ? -k : k);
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
  let n: SymNode = changetype<SymNode>(relAddr);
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
  let n: SymNode = changetype<SymNode>(relAddr);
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
      return bindVarConst(m, v1, tmpI[0] > 0 ? c : -c);
    }
    if (c == 0.0 && lhsPtr != 0) {
      let ln: SymNode = changetype<SymNode>(reloc(lhsPtr, eq.symDelta));
      if (ln.kind == NK_BINARY && ln.op == TK_MINUS) {
        return trySimplifySymPair(m, eq, ln.leftPtr, ln.rightPtr, tmpF, tmpI);
      }
      if (ln.kind == NK_BINARY && ln.op == TK_PLUS) {
        if (isConstSymExpr(m, eq, ln.rightPtr, tmpF)) {
          let k: f64 = tmpF[0];
          let lv: i32 = matchSymSimpleVar(m, eq, ln.leftPtr, tmpI);
          if (lv >= 0) return bindVarConst(m, lv, tmpI[0] > 0 ? -k : k);
        }
        if (isConstSymExpr(m, eq, ln.leftPtr, tmpF)) {
          let k: f64 = tmpF[0];
          let rv: i32 = matchSymSimpleVar(m, eq, ln.rightPtr, tmpI);
          if (rv >= 0) return bindVarConst(m, rv, tmpI[0] > 0 ? -k : k);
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
  if (e.kind == EXPR_CONST) return;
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
  let n: SymNode = changetype<SymNode>(relAddr);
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
      curArg = changetype<SymNode>(reloc(curArg, eq.symDelta)).nextPtr;
    }
    return;
  }
  collectSymIncidence(m, eq, n.leftPtr, inDer, eqRow, pg, derNodeOf, eqTouchMask);
  collectSymIncidence(m, eq, n.rightPtr, inDer, eqRow, pg, derNodeOf, eqTouchMask);
}

function trySimplifySymResidual(
  m: DaeModel,
  eq: DaeEq,
  unrelPtr: usize,
  tmpF: ptr<f64>,
  tmpI: ptr<i32>
): bool {
  if (unrelPtr == 0) return false;
  let sn: SymNode = changetype<SymNode>(reloc(unrelPtr, eq.symDelta));
  let v0: i32 = matchSymSimpleVar(m, eq, unrelPtr, tmpI);
  if (v0 >= 0) return bindVarConst(m, v0, 0.0);
  if (sn.kind == NK_BINARY && sn.op == TK_MINUS) {
    return trySimplifySymPair(m, eq, sn.leftPtr, sn.rightPtr, tmpF, tmpI);
  }
  if (sn.kind == NK_BINARY && sn.op == TK_PLUS) {
    if (isConstSymExpr(m, eq, sn.rightPtr, tmpF)) {
      let k: f64 = tmpF[0];
      let lv: i32 = matchSymSimpleVar(m, eq, sn.leftPtr, tmpI);
      if (lv >= 0) return bindVarConst(m, lv, tmpI[0] > 0 ? -k : k);
    }
    if (isConstSymExpr(m, eq, sn.leftPtr, tmpF)) {
      let k: f64 = tmpF[0];
      let rv: i32 = matchSymSimpleVar(m, eq, sn.rightPtr, tmpI);
      if (rv >= 0) return bindVarConst(m, rv, tmpI[0] > 0 ? -k : k);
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

export fn daeStructuralSimplify(modelPtr: usize): i32 {
  if (modelPtr == 0) return -1;
  let m: DaeModel = changetype<DaeModel>(modelPtr);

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
        let sn: SymNode = changetype<SymNode>(eq.symNodePtr);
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

  // 2. Assign compact active indices for remaining continuous unknowns and equations
  let nVars: i32 = 0;
  for (let i: i32 = 0; i < m.varCount; i++) {
    let v: DaeVar = getVar(m, i);
    if (v.isParam == 0 && v.variability == DAE_VAR_CONTINUOUS && v.aliasTo == ALIAS_ACTIVE) {
      v.activeIdx = nVars;
      nVars += 1;
    }
  }
  let nEqs: i32 = 0;
  for (let i: i32 = 0; i < m.eqCount; i++) {
    let eq: DaeEq = getEq(m, i);
    if (eq.eliminated == 0 && eq.isInitial == 0) nEqs += 1;
  }

  m.activeVarCount = nVars;
  m.activeEqCount = nEqs;
  if (nEqs == 0 || nVars == 0) {
    m.sccCount = 0;
    m.structuralSingular = nEqs == nVars ? 0 : (nEqs > nVars ? nEqs - nVars : nVars - nEqs);
    m.simplified = 1;
    return 0;
  }

  let activeVars: ptr<i32> = stdAlloc(nVars * 4) as ptr<i32>;
  let activeEqs: ptr<i32> = stdAlloc(nEqs * 4) as ptr<i32>;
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

  // 3. Build Pantelides variable-equation incidence graph & run structural singularity check
  let derNodeOf: ptr<i32> = stdAlloc(nVars * 4) as ptr<i32>;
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
  let pg: usize = pantelidesNew(nEqs, totalPVars);
  for (let u: i32 = 0; u < nVars; u++) {
    if (derNodeOf[u] >= 0) {
      pantelidesSetDer(pg, u, derNodeOf[u]);
    }
  }

  let touchMat: ptr<i32> = stdAlloc(nEqs * nVars * 4) as ptr<i32>;
  for (let r: i32 = 0; r < nEqs; r++) {
    let eq: DaeEq = getEq(m, activeEqs[r]);
    let rowSlice: ptr<i32> = (touchMat as usize + ((r * nVars * 4) as usize)) as ptr<i32>;
    if (eq.isSym != 0) {
      let sn: SymNode = changetype<SymNode>(eq.symNodePtr);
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

  let singular: i32 = pantelidesStructuralIndex(pg);
  m.structuralSingular = singular;

  // Recover Pantelides equation->variable matching for BLT causalization
  let asg: ptr<i32> = (changetype<PantelidesGraphPtrShim>(pg)).assignPtr as ptr<i32>;
  let eqOfVar: ptr<i32> = stdAlloc(nVars * 4) as ptr<i32>;
  for (let u: i32 = 0; u < nVars; u++) {
    let pNode: i32 = derNodeOf[u] >= 0 ? derNodeOf[u] : u;
    let matchedEq: i32 = asg[pNode];
    eqOfVar[u] = matchedEq >= 0 ? matchedEq : (u < nEqs ? u : 0);
  }

  // 4. Build BLT dependency graph & run Tarjan SCC causalization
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
  let e: i32 = neg ? -exp : exp;
  let acc: f64 = 1.0;
  let b: f64 = base;
  while (e > 0) {
    if ((e & 1) != 0) acc = acc * b;
    b = b * b;
    e = e >> 1;
  }
  return neg ? 1.0 / acc : acc;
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
  if (base == 0.0) return exp > 0.0 ? 0.0 : 1.0;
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
      let w: f64 = (i + 1 < pCnt) ? p[i + 1] : op.tangentSlope;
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
        let sl: f64 = dx != 0.0 ? (y1 - y0) / dx : 0.0;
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
        a = z > 0.0 ? z : 0.0;
        da = z > 0.0 ? 1.0 : 0.0;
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
    let leak: f64 = (op.paramPtr != 0 && pCnt > 0) ? p[0] : 0.0;
    if (hasOut) outPartials[0] = u > 0.0 ? 1.0 : leak;
    return u > 0.0 ? u : leak * u;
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
    if (hasOut) outPartials[0] = u > 0.0 ? 1.0 : (u < 0.0 ? -1.0 : 0.0);
    return absF64(u);
  }
  if (kind == CUSTOM_OP_POW) {
    let expVal: f64 = nArgs >= 2 ? args[1] : ((op.paramPtr != 0 && pCnt > 0) ? p[0] : op.tangentSlope);
    let ei: i32 = expVal as i32;
    if ((ei as f64) == expVal && ei >= -64 && ei <= 64) {
      let y: f64 = powConstF64(u, ei);
      if (hasOut) {
        outPartials[0] = ei == 0 ? 0.0 : (ei as f64) * powConstF64(u, ei - 1);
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
      slot[0] = v.aliasTo == ALIAS_CONST ? v.aliasConst : v.startVal;
      slot[1] = 0.0;
    }
    return;
  }
  let aIdx: i32 = m.simplified != 0 ? v.activeIdx : unsimplifiedUnknownIdx(m, rv);
  if (aIdx < 0 || (xVals as usize) == 0) {
    slot[0] = v.curVal;
    slot[1] = 0.0;
    return;
  }
  if (isDer) {
    if (dt > 0.0) {
      let prev: f64 = (xPrev as usize) != 0 ? xPrev[aIdx] : 0.0;
      if (m.useBdf2Step != 0 && m.xPrev2Ptr != 0) {
        let prev2Arr: ptr<f64> = m.xPrev2Ptr as ptr<f64>;
        let prev2: f64 = prev2Arr[aIdx];
        slot[0] = (3.0 * xVals[aIdx] - 4.0 * prev + prev2) / (2.0 * dt);
        slot[1] = aIdx == seedCol ? (1.5 / dt) : 0.0;
      } else {
        slot[0] = (xVals[aIdx] - prev) / dt;
        slot[1] = aIdx == seedCol ? (1.0 / dt) : 0.0;
      }
    } else {
      slot[0] = 0.0;
      slot[1] = 0.0;
    }
    return;
  }
  slot[0] = xVals[aIdx];
  slot[1] = aIdx == seedCol ? 1.0 : 0.0;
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
    if (rvPre >= 0) preOut = getVar(m, rvPre).preVal;
    slot[0] = preOut;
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
    if (curEdge > 0.5 && e.varId == 0) edgeOut = 1.0;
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
      let kCur: f64 = floorF64((m.curTime - stT + 1.0e-12) / ivT);
      let kPrev: f64 = -1.0;
      if (m.prevTime + 1.0e-12 >= stT) {
        kPrev = floorF64((m.prevTime - stT + 1.0e-12) / ivT);
      }
      if (kCur > kPrev) sampOut = 1.0;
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
      let d: f64 = ei == 0 ? 0.0 : (ei as f64) * powConstF64(lv, ei - 1) * ld;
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
  let n: SymNode = changetype<SymNode>(relAddr);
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
        let argN: SymNode = changetype<SymNode>(argAddr);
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
      ac = changetype<SymNode>(reloc(ac, eq.symDelta)).nextPtr;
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
        curA = changetype<SymNode>(reloc(curA, eq.symDelta)).nextPtr;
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
      slot[1] = expI == 0 ? 0.0 : (expI as f64) * powConstF64(lv, expI - 1) * ld;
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
    let sn: SymNode = changetype<SymNode>(eq.symNodePtr);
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

export fn daeLinearize(modelPtr: usize, x0Ptr: ptr<f64>, outJPtr: ptr<f64>): i32 {
  if (modelPtr == 0 || x0Ptr == 0 || outJPtr == 0) return -1;
  let m: DaeModel = changetype<DaeModel>(modelPtr);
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

export fn daeSolve(modelPtr: usize, tEnd: f64, steps: i32, outStates: ptr<f64>): i32 {
  if (modelPtr == 0 || steps <= 0 || tEnd <= 0.0 || outStates == 0) return -1;
  let m: DaeModel = changetype<DaeModel>(modelPtr);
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
  let xInterp: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;
  let fVec: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;
  let jMat: ptr<f64> = stdAlloc(n * n * 8) as ptr<f64>;

  m.curTime = 0.0;
  m.prevTime = 0.0;
  m.lastEventTime = -1.0;
  m.useBdf2Step = 0;
  m.xPrev2Ptr = 0;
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
  }

  // Initial equation solving phase at t = 0.0 (when initial equations match active unknown count)
  let initEqs: ptr<i32> = stdAlloc((m.eqCount > 0 ? m.eqCount : 1) * 4) as ptr<i32>;
  let nInit: i32 = 0;
  for (let i: i32 = 0; i < m.eqCount; i++) {
    if (getEq(m, i).isInitial != 0) {
      initEqs[nInit] = i;
      nInit += 1;
    }
  }
  if (nInit == n && n > 0) {
    for (let it: i32 = 0; it < 24; it++) {
      let maxRes0: f64 = 0.0;
      for (let col: i32 = 0; col < n; col++) {
        for (let row: i32 = 0; row < n; row++) {
          evalEqDualSlot(m, initEqs[row], xVec, col, xVec, 0.0, slot);
          let fv0: f64 = slot[0];
          if (col == 0) {
            fVec[row] = fv0;
            let af0: f64 = daeAbs(fv0);
            if (af0 > maxRes0) maxRes0 = af0;
          }
          jMat[row * n + col] = slot[1];
        }
      }
      if (maxRes0 < 1.0e-12) break;
      let iMark0: usize = stdArenaMark();
      let step0: f64 = newtonStepDense(n, xVec, fVec, jMat);
      stdArenaReset(iMark0);
      if (step0 < 0.0 || step0 < 1.0e-12) break;
    }
    for (let i: i32 = 0; i < n; i++) {
      let tv0: DaeVar = getVar(m, activeVars[i]);
      tv0.curVal = xVec[i];
      tv0.preVal = xVec[i];
      xPrev[i] = xVec[i];
      xPrev2[i] = xVec[i];
    }
  }

  for (let wi: i32 = 0; wi < m.whenCount; wi++) {
    let w0: DaeWhenClause = getWhen(m, wi);
    if (w0.isAlgorithm == 0 && w0.condExprId >= 0) {
      evalDynDualSlot(m, w0.condExprId, xVec, -1, xVec, 0.0, slot);
      w0.prevCond = slot[0] > 0.5 ? 1 : 0;
    } else {
      w0.prevCond = 0;
    }
  }

  let dt: f64 = tEnd / (steps as f64);
  let hadReinit: bool = false;

  for (let s: i32 = 0; s < steps; s++) {
    m.prevTime = m.curTime;
    m.curTime = ((s + 1) as f64) * dt;
    for (let i: i32 = 0; i < m.varCount; i++) {
      let vs: DaeVar = getVar(m, i);
      vs.preVal = vs.curVal;
    }
    for (let i: i32 = 0; i < n; i++) {
      xPrev2[i] = xPrev[i];
      xPrev[i] = xVec[i];
    }
    if (s > 0 && !hadReinit && m.solverMethod == DAE_SOLVER_BDF2) {
      m.useBdf2Step = 1;
      m.xPrev2Ptr = xPrev2 as usize;
    } else {
      m.useBdf2Step = 0;
      m.xPrev2Ptr = 0;
    }
    hadReinit = false;

    for (let it: i32 = 0; it < 24; it++) {
      let maxRes: f64 = 0.0;
      for (let col: i32 = 0; col < n; col++) {
        for (let row: i32 = 0; row < n; row++) {
          evalEqDualSlot(m, activeEqs[row], xVec, col, xPrev, dt, slot);
          let fv: f64 = slot[0];
          if (col == 0) {
            fVec[row] = fv;
            let af: f64 = daeAbs(fv);
            if (af > maxRes) maxRes = af;
          }
          jMat[row * n + col] = slot[1];
        }
      }
      if (maxRes < 1.0e-12) break;

      let iterMark: usize = stdArenaMark();
      let stepSize: f64 = newtonStepDense(n, xVec, fVec, jMat);
      stdArenaReset(iterMark);
      if (stepSize < 0.0) {
        m.useBdf2Step = 0;
        m.xPrev2Ptr = 0;
        stdArenaReset(mark);
        return -1;
      }
      if (stepSize < 1.0e-12) break;
    }

    // Sync solved continuous values and aliases before evaluating when/algorithm clauses
    for (let i: i32 = 0; i < n; i++) {
      getVar(m, activeVars[i]).curVal = xVec[i];
    }
    for (let i: i32 = 0; i < m.varCount; i++) {
      let va: DaeVar = getVar(m, i);
      if (va.aliasTo >= 0) {
        let rva: i32 = resolveRootVar(m, i);
        if (rva >= 0) {
          let rRoot: DaeVar = getVar(m, rva);
          va.curVal = rRoot.aliasTo == ALIAS_CONST ? rRoot.aliasConst : rRoot.curVal;
        }
      }
    }

    for (let wi: i32 = 0; wi < m.whenCount; wi++) {
      let w: DaeWhenClause = getWhen(m, wi);
      if (w.isAlgorithm != 0) {
        evalDynDualSlot(m, w.rhsExprId, xVec, -1, xPrev, dt, slot);
        let tv: DaeVar = getVar(m, w.targetVarId);
        let valAlg: f64 = slot[0];
        if (tv.varType == DAE_TYPE_INT || tv.varType == DAE_TYPE_ENUM) {
          let iValAlg: i32 = valAlg as i32;
          valAlg = iValAlg as f64;
        } else if (tv.varType == DAE_TYPE_BOOL) {
          valAlg = valAlg > 0.5 ? 1.0 : 0.0;
        }
        tv.curVal = valAlg;
        if (tv.activeIdx >= 0) xVec[tv.activeIdx] = valAlg;
      } else if (w.condExprId >= 0) {
        evalDynDualSlot(m, w.condExprId, xVec, -1, xPrev, dt, slot);
        let curCond: i32 = slot[0] > 0.5 ? 1 : 0;
        if (w.prevCond == 0 && curCond != 0) {
          // Localize zero-crossing event via 16-step bisection along [xPrev, xVec]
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
              m.curTime = m.prevTime + mid * dt;
              evalDynDualSlot(m, w.condExprId, xInterp, -1, xPrev, dt, slot);
              if (slot[0] > 0.5) hi = mid;
              else lo = mid;
            }
            for (let k: i32 = 0; k < n; k++) {
              xInterp[k] = xPrev[k] + hi * (xVec[k] - xPrev[k]);
            }
            m.curTime = m.prevTime + hi * dt;
            m.lastEventTime = m.curTime;
            evalStatePtr = xInterp;
          } else {
            m.lastEventTime = m.curTime;
          }
          evalDynDualSlot(m, w.rhsExprId, evalStatePtr, -1, xPrev, dt, slot);
          m.curTime = savedCurT;
          let tv: DaeVar = getVar(m, w.targetVarId);
          let newVal: f64 = slot[0];
          if (w.actionKind == DAE_ACT_REINIT) {
            tv.curVal = newVal;
            if (tv.activeIdx >= 0) xVec[tv.activeIdx] = newVal;
            hadReinit = true;
          } else {
            if (tv.varType == DAE_TYPE_INT || tv.varType == DAE_TYPE_ENUM) {
              let iNewVal: i32 = newVal as i32;
              newVal = iNewVal as f64;
            } else if (tv.varType == DAE_TYPE_BOOL) {
              newVal = newVal > 0.5 ? 1.0 : 0.0;
            }
            tv.curVal = newVal;
          }
        }
        w.prevCond = curCond;
      }
    }

    for (let ei: i32 = 0; ei < m.exprCount; ei++) {
      let ee: DaeExpr = getExpr(m, ei);
      if (ee.kind == EXPR_EDGE) {
        evalDynDualSlot(m, ee.left, xVec, -1, xPrev, dt, slot);
        ee.varId = slot[0] > 0.5 ? 1 : 0;
      }
    }

    let rowBase: i32 = s * n;
    for (let i: i32 = 0; i < n; i++) {
      outStates[rowBase + i] = xVec[i];
    }
  }

  m.useBdf2Step = 0;
  m.xPrev2Ptr = 0;

  for (let i: i32 = 0; i < n; i++) {
    getVar(m, activeVars[i]).curVal = xVec[i];
  }
  for (let i: i32 = 0; i < m.varCount; i++) {
    let v: DaeVar = getVar(m, i);
    if (v.aliasTo >= 0) {
      let rv: i32 = resolveRootVar(m, i);
      if (rv >= 0) {
        let rootV: DaeVar = getVar(m, rv);
        v.curVal = rootV.aliasTo == ALIAS_CONST ? rootV.aliasConst : rootV.curVal;
      }
    }
  }

  stdArenaReset(mark);
  return n;
}

// ============================================================================
// Inspection & Configuration Helpers
// ============================================================================

export fn daeKind(modelPtr: usize): i32 {
  return modelPtr != 0 ? changetype<DaeModel>(modelPtr).kind : 0;
}

export fn daeGetVarType(mPtr: usize, varId: i32): i32 {
  if (mPtr == 0) return -1;
  let m: DaeModel = changetype<DaeModel>(mPtr);
  if (varId < 0 || varId >= m.varCount) return -1;
  return getVar(m, varId).varType;
}

export fn daeGetPreVal(mPtr: usize, varId: i32): f64 {
  if (mPtr == 0) return 0.0;
  let m: DaeModel = changetype<DaeModel>(mPtr);
  if (varId < 0 || varId >= m.varCount) return 0.0;
  return getVar(m, varId).preVal;
}

export fn daeGetTime(mPtr: usize): f64 {
  if (mPtr == 0) return 0.0;
  return changetype<DaeModel>(mPtr).curTime;
}

export fn daeGetStringLen(mPtr: usize, varId: i32): i32 {
  if (mPtr == 0) return 0;
  let m: DaeModel = changetype<DaeModel>(mPtr);
  if (varId < 0 || varId >= m.varCount) return 0;
  return getVar(m, varId).strLen;
}

export fn daeVarCount(modelPtr: usize): i32 {
  return modelPtr != 0 ? changetype<DaeModel>(modelPtr).varCount : 0;
}

export fn daeEqCount(modelPtr: usize): i32 {
  return modelPtr != 0 ? changetype<DaeModel>(modelPtr).eqCount : 0;
}

export fn daeActiveVarCount(modelPtr: usize): i32 {
  return modelPtr != 0 ? changetype<DaeModel>(modelPtr).activeVarCount : 0;
}

export fn daeActiveEqCount(modelPtr: usize): i32 {
  return modelPtr != 0 ? changetype<DaeModel>(modelPtr).activeEqCount : 0;
}

export fn daeSccCount(modelPtr: usize): i32 {
  return modelPtr != 0 ? changetype<DaeModel>(modelPtr).sccCount : 0;
}

export fn daeStructuralSingularCount(modelPtr: usize): i32 {
  return modelPtr != 0 ? changetype<DaeModel>(modelPtr).structuralSingular : -1;
}

export fn daeFindVar(modelPtr: usize, namePtr: usize, nameLen: i32): i32 {
  if (modelPtr == 0) return -1;
  let m: DaeModel = changetype<DaeModel>(modelPtr);
  return findVarInRange(m, 0, m.varCount, namePtr, nameLen);
}

function findSubOffsetRec(modelPtr: usize, subModelPtr: usize, accOffset: i32): i32 {
  if (modelPtr == 0 || subModelPtr == 0) return -1;
  if (modelPtr == subModelPtr) return accOffset;
  let m: DaeModel = changetype<DaeModel>(modelPtr);
  if (m.kind == DAE_KIND_COMPOSED) {
    let leftOff: i32 = findSubOffsetRec(m.subModelA, subModelPtr, accOffset);
    if (leftOff >= 0) return leftOff;
    return findSubOffsetRec(m.subModelB, subModelPtr, accOffset + m.subOffsetB);
  }
  return -1;
}

export fn daeComposedVarId(composedPtr: usize, subModelPtr: usize, localVarId: i32): i32 {
  let off: i32 = findSubOffsetRec(composedPtr, subModelPtr, 0);
  if (off < 0) return -1;
  return off + localVarId;
}

export fn daeActiveIndexOfVar(modelPtr: usize, varId: i32): i32 {
  if (modelPtr == 0) return -1;
  let m: DaeModel = changetype<DaeModel>(modelPtr);
  let rv: i32 = resolveRootVar(m, varId);
  if (rv < 0 || rv >= m.varCount) return -1;
  return getVar(m, rv).activeIdx;
}

export fn daeSetVarStart(modelPtr: usize, varId: i32, val: f64): void {
  if (modelPtr == 0) return;
  let m: DaeModel = changetype<DaeModel>(modelPtr);
  if (varId < 0 || varId >= m.varCount) return;
  let v: DaeVar = getVar(m, varId);
  v.startVal = val;
  v.curVal = val;
}

export fn daeSetParam(modelPtr: usize, namePtr: usize, nameLen: i32, val: f64): i32 {
  if (modelPtr == 0) return -1;
  let m: DaeModel = changetype<DaeModel>(modelPtr);
  let vid: i32 = findVarInRange(m, 0, m.varCount, namePtr, nameLen);
  if (vid < 0) return -1;
  let v: DaeVar = getVar(m, vid);
  v.isParam = 1;
  v.startVal = val;
  v.curVal = val;
  m.simplified = 0;
  return vid;
}

export fn daeGetState(modelPtr: usize, varId: i32): f64 {
  if (modelPtr == 0) return 0.0;
  let m: DaeModel = changetype<DaeModel>(modelPtr);
  if (varId < 0 || varId >= m.varCount) return 0.0;
  let v: DaeVar = getVar(m, varId);
  if (v.aliasTo == ALIAS_CONST) return v.aliasConst;
  if (v.aliasTo >= 0) {
    let rv: i32 = resolveRootVar(m, varId);
    if (rv >= 0) {
      let rootV: DaeVar = getVar(m, rv);
      return rootV.aliasTo == ALIAS_CONST ? rootV.aliasConst : rootV.curVal;
    }
  }
  return v.curVal;
}

// ============================================================================
// Residual, Forward-Mode Jacobian Entry, & Reverse-Mode AD Evaluators
// ============================================================================

function resolveEvalEqId(m: DaeModel, eqIdx: i32): i32 {
  if (m.simplified != 0) {
    if (eqIdx < 0 || eqIdx >= m.activeEqCount || m.activeEqsPtr == 0) return -1;
    let activeEqs: ptr<i32> = m.activeEqsPtr as ptr<i32>;
    return activeEqs[eqIdx];
  }
  if (eqIdx < 0 || eqIdx >= m.eqCount) return -1;
  return eqIdx;
}

export fn daeEvalResidual(
  modelPtr: usize,
  eqIdx: i32,
  xVals: ptr<f64>,
  xPrev: ptr<f64>,
  dt: f64
): f64 {
  if (modelPtr == 0) return 0.0;
  let m: DaeModel = changetype<DaeModel>(modelPtr);
  let eqId: i32 = resolveEvalEqId(m, eqIdx);
  if (eqId < 0) return 0.0;
  let slot: ptr<f64> = m.dualSlotPtr as ptr<f64>;
  evalEqDualSlot(m, eqId, xVals, -1, xPrev, dt, slot);
  return slot[0];
}

export fn daeEvalAllResiduals(
  modelPtr: usize,
  xVals: ptr<f64>,
  xPrev: ptr<f64>,
  dt: f64,
  outRes: ptr<f64>
): i32 {
  if (modelPtr == 0 || (outRes as usize) == 0) return -1;
  let m: DaeModel = changetype<DaeModel>(modelPtr);
  let nEqs: i32 = m.simplified != 0 ? m.activeEqCount : m.eqCount;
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

export fn daeEvalJacobianEntry(
  modelPtr: usize,
  eqIdx: i32,
  varCol: i32,
  xVals: ptr<f64>,
  xPrev: ptr<f64>,
  dt: f64
): f64 {
  if (modelPtr == 0) return 0.0;
  let m: DaeModel = changetype<DaeModel>(modelPtr);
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
        res = v.aliasTo == ALIAS_CONST ? v.aliasConst : v.startVal;
      } else {
        let aIdx: i32 = m.simplified != 0 ? v.activeIdx : unsimplifiedUnknownIdx(m, rv);
        res = (aIdx >= 0 && (xVals as usize) != 0) ? xVals[aIdx] : v.curVal;
      }
    }
  } else if (e.kind == EXPR_DER) {
    let rv: i32 = resolveRootVar(m, e.varId);
    if (rv >= 0 && dt > 0.0) {
      let v: DaeVar = getVar(m, rv);
      if (v.isParam == 0 && v.aliasTo != ALIAS_CONST) {
        let aIdx: i32 = m.simplified != 0 ? v.activeIdx : unsimplifiedUnknownIdx(m, rv);
        if (aIdx >= 0 && (xVals as usize) != 0) {
          let prev: f64 = (xPrev as usize) != 0 ? xPrev[aIdx] : 0.0;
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
            let aIdx: i32 = m.simplified != 0 ? v.activeIdx : unsimplifiedUnknownIdx(m, rv);
            if (aIdx >= 0) outGrad[aIdx] = outGrad[aIdx] + adj;
          }
        }
      } else if (e.kind == EXPR_DER) {
        if (dt > 0.0) {
          let rv: i32 = resolveRootVar(m, e.varId);
          if (rv >= 0) {
            let v: DaeVar = getVar(m, rv);
            if (v.isParam == 0 && v.aliasTo != ALIAS_CONST) {
              let aIdx: i32 = m.simplified != 0 ? v.activeIdx : unsimplifiedUnknownIdx(m, rv);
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
            let dL: f64 = ei == 0 ? 0.0 : (ei as f64) * powConstF64(lVal, ei - 1);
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
  let n: SymNode = changetype<SymNode>(relAddr);
  if (n.kind == NK_IDENT || n.kind == NK_MEMBER) {
    let vid: i32 = resolveSymNodeVar(m, eq, relAddr);
    let rv: i32 = resolveRootVar(m, vid);
    if (rv >= 0) {
      let v: DaeVar = getVar(m, rv);
      if (v.isParam == 0 && v.aliasTo != ALIAS_CONST) {
        let aIdx: i32 = m.simplified != 0 ? v.activeIdx : unsimplifiedUnknownIdx(m, rv);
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
        let argN: SymNode = changetype<SymNode>(argAddr);
        if (argN.kind == NK_IDENT || argN.kind == NK_MEMBER) {
          let vid: i32 = resolveSymNodeVar(m, eq, argAddr);
          let rv: i32 = resolveRootVar(m, vid);
          if (rv >= 0) {
            let v: DaeVar = getVar(m, rv);
            if (v.isParam == 0 && v.aliasTo != ALIAS_CONST) {
              let aIdx: i32 = m.simplified != 0 ? v.activeIdx : unsimplifiedUnknownIdx(m, rv);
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
      ac = changetype<SymNode>(reloc(ac, eq.symDelta)).nextPtr;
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
        curA = changetype<SymNode>(reloc(curA, eq.symDelta)).nextPtr;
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
    let s: f64 = n.op == TK_MINUS ? -adj : adj;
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
      let dL: f64 = expI == 0 ? 0.0 : (expI as f64) * powConstF64(lv, expI - 1);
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
    let sn: SymNode = changetype<SymNode>(eq.symNodePtr);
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
export fn daeEvalReverseGrad(
  modelPtr: usize,
  eqIdx: i32,
  xVals: ptr<f64>,
  xPrev: ptr<f64>,
  dt: f64,
  outGrad: ptr<f64>
): f64 {
  if (modelPtr == 0 || (outGrad as usize) == 0) return 0.0;
  let m: DaeModel = changetype<DaeModel>(modelPtr);
  let nVars: i32 = m.simplified != 0 ? m.activeVarCount : unsimplifiedUnknownCount(m);
  for (let i: i32 = 0; i < nVars; i++) outGrad[i] = 0.0;
  let eqId: i32 = resolveEvalEqId(m, eqIdx);
  if (eqId < 0) return 0.0;
  return reverseAccumEq(m, eqId, 1.0, xVals, xPrev, dt, outGrad);
}

// Full reverse-mode VJP: outGradX = J^T * cotangentRes, optionally writes primal residuals to outRes.
export fn daeEvalReverseVjp(
  modelPtr: usize,
  xVals: ptr<f64>,
  xPrev: ptr<f64>,
  dt: f64,
  cotangentRes: ptr<f64>,
  outGradX: ptr<f64>,
  outRes: ptr<f64>
): i32 {
  if (modelPtr == 0 || (cotangentRes as usize) == 0 || (outGradX as usize) == 0) return -1;
  let m: DaeModel = changetype<DaeModel>(modelPtr);
  let nVars: i32 = m.simplified != 0 ? m.activeVarCount : unsimplifiedUnknownCount(m);
  let nEqs: i32 = m.simplified != 0 ? m.activeEqCount : m.eqCount;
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
// ============================================================================

struct FlatEmitBuf {
  buf: usize;
  cap: i32;
  pos: i32;
}

function feByte(eb: FlatEmitBuf, ch: i32): void {
  if (eb.pos < eb.cap) {
    store<u8>(eb.buf + (eb.pos as usize), (ch & 255) as u8);
    eb.pos += 1;
  }
}

function feBytes(eb: FlatEmitBuf, p: usize, len: i32): void {
  if (p == 0 || len <= 0) return;
  for (let i: i32 = 0; i < len; i++) {
    if (eb.pos >= eb.cap) break;
    store<u8>(eb.buf + (eb.pos as usize), load<u8>(p + (i as usize)));
    eb.pos += 1;
  }
}

function feStr(eb: FlatEmitBuf, s: usize): void {
  if (s == 0) return;
  let i: i32 = 0;
  while (load<u8>(s + (i as usize)) != 0) {
    feByte(eb, load<u8>(s + (i as usize)) as i32);
    i += 1;
  }
}

function feI32(eb: FlatEmitBuf, val: i32): void {
  if (val == 0) {
    feByte(eb, 48);
    return;
  }
  let n: i32 = val;
  if (n < 0) {
    feByte(eb, 45);
    if (n == -2147483648) {
      feStr(eb, "2147483648" as usize);
      return;
    }
    n = -n;
  }
  let div: i32 = 1;
  while (n / div >= 10) div = div * 10;
  while (div > 0) {
    let d: i32 = n / div;
    feByte(eb, 48 + d);
    n = n - d * div;
    div = div / 10;
  }
}

function feF64PosMantissa(eb: FlatEmitBuf, val: f64): void {
  let v: f64 = val + 0.5e-10;
  let ip: i32 = floorF64(v) as i32;
  let frac: f64 = v - (ip as f64);
  if (frac < 0.0) frac = 0.0;
  feI32(eb, ip);
  feByte(eb, 46); // '.'
  let mark: usize = stdArenaMark();
  let digs: ptr<u8> = stdAlloc(10) as ptr<u8>;
  for (let i: i32 = 0; i < 10; i++) {
    frac = frac * 10.0;
    let d: i32 = floorF64(frac) as i32;
    if (d < 0) d = 0;
    if (d > 9) d = 9;
    digs[i] = (48 + d) as u8;
    frac = frac - (d as f64);
  }
  let lastNonZero: i32 = 0;
  for (let i: i32 = 9; i >= 1; i--) {
    if (digs[i] != 48) {
      lastNonZero = i;
      break;
    }
  }
  for (let i: i32 = 0; i <= lastNonZero; i++) {
    feByte(eb, digs[i] as i32);
  }
  stdArenaReset(mark);
}

function feF64(eb: FlatEmitBuf, val: f64): void {
  if (val != val) {
    feStr(eb, "0.0" as usize);
    return;
  }
  if (val == 0.0) {
    feStr(eb, "0.0" as usize);
    return;
  }
  let neg: bool = val < 0.0;
  let av: f64 = neg ? -val : val;
  if (neg) feByte(eb, 45);
  if (av > 1.0e308) {
    feStr(eb, "1.0e308" as usize);
    return;
  }
  if (av >= 1.0e-4 && av < 1.0e9) {
    feF64PosMantissa(eb, av);
    return;
  }
  let exp10: i32 = 0;
  while (av >= 10.0 && exp10 < 308) {
    av = av * 0.1;
    exp10 += 1;
  }
  while (av < 1.0 && exp10 > -308) {
    av = av * 10.0;
    exp10 -= 1;
  }
  feF64PosMantissa(eb, av);
  feByte(eb, 101); // 'e'
  if (exp10 >= 0) feByte(eb, 43); // '+'
  feI32(eb, exp10);
}

function emitFlatVarRef(
  eb: FlatEmitBuf,
  m: DaeModel,
  varId: i32,
  isDer: bool,
  varKind: ptr<i32>,
  varSlot: ptr<i32>
): void {
  let rv: i32 = resolveRootVar(m, varId);
  if (rv < 0 || rv >= m.varCount) {
    feStr(eb, "0.0" as usize);
    return;
  }
  let vk: i32 = varKind[rv];
  if (vk == 2) {
    if (isDer) {
      feStr(eb, "0.0" as usize);
    } else {
      let cVal: f64 = getVar(m, rv).aliasConst;
      if (cVal < 0.0) {
        feByte(eb, 40);
        feF64(eb, cVal);
        feByte(eb, 41);
      } else {
        feF64(eb, cVal);
      }
    }
    return;
  }
  if (vk == 1) {
    if (isDer) {
      feStr(eb, "0.0" as usize);
    } else {
      feStr(eb, "p[" as usize);
      feI32(eb, varSlot[rv]);
      feByte(eb, 93);
    }
    return;
  }
  feStr(eb, (isDer ? "dx[" : "x[") as usize);
  feI32(eb, varSlot[rv]);
  feByte(eb, 93);
}

function emitFlatCustomOpExpr(
  eb: FlatEmitBuf,
  m: DaeModel,
  opId: i32,
  argIds: ptr<i32>,
  argOffset: i32,
  nArgs: i32,
  varKind: ptr<i32>,
  varSlot: ptr<i32>
): void {
  if (gCustomOpsPtr != 0 && opId >= 0 && opId < gCustomOpCount) {
    let op: DaeCustomOp = getCustomOp(opId);
    if (op.evalCallbackId == CUSTOM_OP_SQUARE && nArgs >= 1) {
      feByte(eb, 40);
      emitFlatDynExpr(eb, m, argIds[argOffset], varKind, varSlot);
      feStr(eb, " * " as usize);
      emitFlatDynExpr(eb, m, argIds[argOffset], varKind, varSlot);
      feByte(eb, 41);
      return;
    }
    if ((op.evalCallbackId == CUSTOM_OP_AFFINE || op.evalCallbackId == CUSTOM_OP_LINEAR_HOOK) && op.paramPtr != 0 && op.paramCount >= nArgs + 1) {
      let cp: ptr<f64> = op.paramPtr as ptr<f64>;
      feByte(eb, 40);
      feF64(eb, cp[0]);
      for (let i: i32 = 0; i < nArgs; i++) {
        feStr(eb, " + " as usize);
        feF64(eb, cp[i + 1]);
        feStr(eb, " * " as usize);
        emitFlatDynExpr(eb, m, argIds[argOffset + i], varKind, varSlot);
      }
      feByte(eb, 41);
      return;
    }
    if (op.namePtr != 0 && op.nameLen > 0) {
      feBytes(eb, op.namePtr, op.nameLen);
    } else {
      feStr(eb, "custom_op_" as usize);
      feI32(eb, opId);
    }
  } else {
    feStr(eb, "custom_op_" as usize);
    feI32(eb, opId);
  }
  feByte(eb, 40);
  for (let i: i32 = 0; i < nArgs; i++) {
    if (i > 0) feStr(eb, ", " as usize);
    emitFlatDynExpr(eb, m, argIds[argOffset + i], varKind, varSlot);
  }
  feByte(eb, 41);
}

function emitFlatDynExpr(
  eb: FlatEmitBuf,
  m: DaeModel,
  exprId: i32,
  varKind: ptr<i32>,
  varSlot: ptr<i32>
): void {
  if (exprId < 0 || exprId >= m.exprCount) {
    feStr(eb, "0.0" as usize);
    return;
  }
  let e: DaeExpr = getExpr(m, exprId);
  if (e.kind == EXPR_CONST) {
    if (e.val < 0.0) {
      feByte(eb, 40);
      feF64(eb, e.val);
      feByte(eb, 41);
    } else {
      feF64(eb, e.val);
    }
    return;
  }
  if (e.kind == EXPR_VAR) {
    emitFlatVarRef(eb, m, e.varId, false, varKind, varSlot);
    return;
  }
  if (e.kind == EXPR_DER) {
    emitFlatVarRef(eb, m, e.varId, true, varKind, varSlot);
    return;
  }
  if (e.kind == EXPR_NEG) {
    feStr(eb, "(-" as usize);
    emitFlatDynExpr(eb, m, e.left, varKind, varSlot);
    feByte(eb, 41);
    return;
  }
  if (e.kind == EXPR_CUSTOM) {
    let nArgs: i32 = e.right;
    if (nArgs > 0 && m.customArgsPtr != 0) {
      emitFlatCustomOpExpr(eb, m, e.varId, m.customArgsPtr as ptr<i32>, e.left, nArgs, varKind, varSlot);
    } else {
      feStr(eb, "0.0" as usize);
    }
    return;
  }
  if (e.kind == EXPR_POW) {
    let re: DaeExpr = e.right >= 0 ? getExpr(m, e.right) : getExpr(m, 0);
    if (e.right >= 0 && re.kind == EXPR_CONST) {
      let ei: i32 = re.val as i32;
      if ((ei as f64) == re.val && ei >= 1 && ei <= 4) {
        feByte(eb, 40);
        for (let k: i32 = 0; k < ei; k++) {
          if (k > 0) feStr(eb, " * " as usize);
          emitFlatDynExpr(eb, m, e.left, varKind, varSlot);
        }
        feByte(eb, 41);
        return;
      }
    }
    feStr(eb, "pow(" as usize);
    emitFlatDynExpr(eb, m, e.left, varKind, varSlot);
    feStr(eb, ", " as usize);
    emitFlatDynExpr(eb, m, e.right, varKind, varSlot);
    feByte(eb, 41);
    return;
  }
  feByte(eb, 40);
  emitFlatDynExpr(eb, m, e.left, varKind, varSlot);
  if (e.kind == EXPR_ADD) feStr(eb, " + " as usize);
  else if (e.kind == EXPR_SUB) feStr(eb, " - " as usize);
  else if (e.kind == EXPR_MUL) feStr(eb, " * " as usize);
  else if (e.kind == EXPR_DIV) feStr(eb, " / " as usize);
  else feStr(eb, " + " as usize);
  emitFlatDynExpr(eb, m, e.right, varKind, varSlot);
  feByte(eb, 41);
}

function emitFlatSymNode(
  eb: FlatEmitBuf,
  m: DaeModel,
  eq: DaeEq,
  nodePtr: usize,
  varKind: ptr<i32>,
  varSlot: ptr<i32>
): void {
  if (nodePtr == 0) {
    feStr(eb, "0.0" as usize);
    return;
  }
  let relAddr: usize = reloc(nodePtr, eq.symDelta);
  let n: SymNode = changetype<SymNode>(relAddr);
  if (n.kind == NK_FLOAT) {
    if (n.floatVal < 0.0) {
      feByte(eb, 40);
      feF64(eb, n.floatVal);
      feByte(eb, 41);
    } else {
      feF64(eb, n.floatVal);
    }
    return;
  }
  if (n.kind == NK_INT) {
    let fv: f64 = n.intVal as f64;
    if (fv < 0.0) {
      feByte(eb, 40);
      feF64(eb, fv);
      feByte(eb, 41);
    } else {
      feF64(eb, fv);
    }
    return;
  }
  if (n.kind == NK_IDENT || n.kind == NK_MEMBER) {
    let vid: i32 = resolveSymNodeVar(m, eq, relAddr);
    emitFlatVarRef(eb, m, vid, false, varKind, varSlot);
    return;
  }
  if (n.kind == NK_CALL) {
    let cname: usize = reloc(n.namePtr, eq.symDelta);
    if (symLitEq(cname, n.nameLen, "der" as usize)) {
      if (n.leftPtr != 0) {
        let argAddr: usize = reloc(n.leftPtr, eq.symDelta);
        let argN: SymNode = changetype<SymNode>(argAddr);
        if (argN.kind == NK_IDENT || argN.kind == NK_MEMBER) {
          let vid: i32 = resolveSymNodeVar(m, eq, argAddr);
          emitFlatVarRef(eb, m, vid, true, varKind, varSlot);
          return;
        }
      }
      feStr(eb, "0.0" as usize);
      return;
    }
    feBytes(eb, cname, n.nameLen);
    feByte(eb, 40);
    let curA: usize = n.leftPtr;
    let first: bool = true;
    while (curA != 0) {
      if (!first) feStr(eb, ", " as usize);
      first = false;
      emitFlatSymNode(eb, m, eq, curA, varKind, varSlot);
      curA = changetype<SymNode>(reloc(curA, eq.symDelta)).nextPtr;
    }
    feByte(eb, 41);
    return;
  }
  if (n.kind == NK_UNARY) {
    if (n.op == TK_MINUS) {
      feStr(eb, "(-" as usize);
      emitFlatSymNode(eb, m, eq, n.leftPtr, varKind, varSlot);
      feByte(eb, 41);
    } else {
      emitFlatSymNode(eb, m, eq, n.leftPtr, varKind, varSlot);
    }
    return;
  }
  if (n.kind == NK_BINARY || (n.kind == NK_ASSIGN && n.op == TK_EQ)) {
    if (n.op == TK_CARET) {
      feStr(eb, "pow(" as usize);
      emitFlatSymNode(eb, m, eq, n.leftPtr, varKind, varSlot);
      feStr(eb, ", " as usize);
      emitFlatSymNode(eb, m, eq, n.rightPtr, varKind, varSlot);
      feByte(eb, 41);
      return;
    }
    feByte(eb, 40);
    emitFlatSymNode(eb, m, eq, n.leftPtr, varKind, varSlot);
    if (n.op == TK_PLUS) feStr(eb, " + " as usize);
    else if (n.op == TK_STAR) feStr(eb, " * " as usize);
    else if (n.op == TK_SLASH) feStr(eb, " / " as usize);
    else feStr(eb, " - " as usize);
    emitFlatSymNode(eb, m, eq, n.rightPtr, varKind, varSlot);
    feByte(eb, 41);
    return;
  }
  feStr(eb, "0.0" as usize);
}

export fn daeEmitFlatResidualMs(mPtr: usize, outBuf: usize, outCap: i32): i32 {
  if (mPtr == 0 || outBuf == 0 || outCap <= 0) return 0;
  let m: DaeModel = changetype<DaeModel>(mPtr);
  let mark: usize = stdArenaMark();
  let ebPtr: usize = stdAlloc(sizeof(FlatEmitBuf));
  let eb: FlatEmitBuf = changetype<FlatEmitBuf>(ebPtr);
  eb.buf = outBuf;
  eb.cap = outCap;
  eb.pos = 0;

  let varCount: i32 = m.varCount;
  let varKind: ptr<i32> = stdAlloc((varCount > 0 ? varCount : 1) * 4) as ptr<i32>;
  let varSlot: ptr<i32> = stdAlloc((varCount > 0 ? varCount : 1) * 4) as ptr<i32>;

  let xCount: i32 = 0;
  let pCount: i32 = 0;
  for (let i: i32 = 0; i < varCount; i++) {
    let v: DaeVar = getVar(m, i);
    if (v.isParam != 0) {
      varKind[i] = 1;
      varSlot[i] = pCount;
      pCount += 1;
    } else if (m.simplified != 0 && v.aliasTo == ALIAS_CONST) {
      varKind[i] = 2;
      varSlot[i] = -1;
    } else if (m.simplified != 0 && v.aliasTo >= 0) {
      varKind[i] = 0;
      varSlot[i] = -1;
    } else if (m.simplified != 0) {
      varKind[i] = 0;
      varSlot[i] = v.activeIdx >= 0 ? v.activeIdx : xCount;
      if (v.activeIdx < 0) xCount += 1;
    } else {
      varKind[i] = 0;
      varSlot[i] = xCount;
      xCount += 1;
    }
  }

  feStr(eb, "export fn residual(x: ptr<f64>, dx: ptr<f64>, res: ptr<f64>, p: ptr<f64>, t: f64): void {" as usize);
  feByte(eb, 10);

  for (let i: i32 = 0; i < varCount; i++) {
    let v: DaeVar = getVar(m, i);
    if (varKind[i] == 0 && varSlot[i] >= 0) {
      feStr(eb, "  // x[" as usize);
      feI32(eb, varSlot[i]);
      feStr(eb, "]: " as usize);
      if (v.namePtr != 0 && v.nameLen > 0) feBytes(eb, v.namePtr, v.nameLen);
      else { feStr(eb, "v" as usize); feI32(eb, i); }
      if (v.isState != 0) feStr(eb, " (state)" as usize);
      feByte(eb, 10);
    } else if (varKind[i] == 1) {
      feStr(eb, "  // p[" as usize);
      feI32(eb, varSlot[i]);
      feStr(eb, "]: " as usize);
      if (v.namePtr != 0 && v.nameLen > 0) feBytes(eb, v.namePtr, v.nameLen);
      else { feStr(eb, "p" as usize); feI32(eb, i); }
      feStr(eb, " = " as usize);
      feF64(eb, v.startVal);
      feByte(eb, 10);
    }
  }

  let nEqs: i32 = m.simplified != 0 ? m.activeEqCount : m.eqCount;
  for (let r: i32 = 0; r < nEqs; r++) {
    let eqId: i32 = resolveEvalEqId(m, r);
    if (eqId < 0) continue;
    let eq: DaeEq = getEq(m, eqId);
    feStr(eb, "  res[" as usize);
    feI32(eb, r);
    feStr(eb, "] = " as usize);
    if (eq.isSym != 0) {
      let sn: SymNode = changetype<SymNode>(eq.symNodePtr);
      if ((sn.kind == NK_ASSIGN && sn.op == TK_EQ) || (sn.kind == NK_BINARY && sn.op == TK_EQEQ)) {
        emitFlatSymNode(eb, m, eq, sn.leftPtr, varKind, varSlot);
        feStr(eb, " - " as usize);
        emitFlatSymNode(eb, m, eq, sn.rightPtr, varKind, varSlot);
      } else {
        let unrel: usize = eq.symNodePtr - eq.symDelta;
        emitFlatSymNode(eb, m, eq, unrel, varKind, varSlot);
      }
    } else if (eq.lhsId >= 0 && eq.rhsId >= 0) {
      emitFlatDynExpr(eb, m, eq.lhsId, varKind, varSlot);
      feStr(eb, " - " as usize);
      emitFlatDynExpr(eb, m, eq.rhsId, varKind, varSlot);
    } else {
      emitFlatDynExpr(eb, m, eq.exprId, varKind, varSlot);
    }
    feByte(eb, 59); // ';'
    feByte(eb, 10);
  }

  feByte(eb, 125); // '}'
  feByte(eb, 10);
  let written: i32 = eb.pos;
  if (eb.pos < eb.cap) {
    store<u8>(eb.buf + (eb.pos as usize), 0);
  }
  stdArenaReset(mark);
  return written;
}
