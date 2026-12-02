// SPDX-License-Identifier: AGPL-3.0-or-later

import { atomicChunkAlloc, atomicChunkFree } from "../core/array";
import { DaeBuilder } from "./builder";
import {
  VAR_STRIDE,
  VAR_NAME,
  VAR_TYPE,
  VAR_VARIABILITY,
  VAR_CAUSALITY,
  VAR_START_HI,
  VAR_START_LO,
  VAR_FLAGS,
  EQ_STRIDE,
  EQ_KIND,
  EQ_LHS,
  EQ_RHS,
  EQ_AUX,
  STMT_STRIDE,
  STMT_KIND,
  STMT_DATA1,
  STMT_LEFT,
  STMT_RIGHT,
  OBJ_STRIDE,
  OBJ_MAYER_EXPR,
  OBJ_LAGRANGE_EXPR,
  OBJ_SENSE,
  OBJ_FLAGS,
  CON_STRIDE,
  CON_EXPR,
  CON_LB_HI,
  CON_LB_LO,
  CON_UB_HI,
  CON_UB_LO,
  CON_KIND_FLAGS,
  CONE_STRIDE,
  CONE_KIND,
  CONE_MEMBER_START,
  CONE_MEMBER_COUNT,
  CONE_DIM,
  DIFF_STRIDE,
  DIFF_STATE_VAR,
  DIFF_NOISE_CH,
  DIFF_EXPR,
  DIFF_FLAGS,
  DELAY_STRIDE,
  DELAY_TARGET_EXPR,
  DELAY_TAU_EXPR,
  DELAY_HISTORY_EXPR,
  DELAY_HISTORY_DERIV_EXPR,
  DELAY_FLAGS,
  JUMP_STRIDE,
  JUMP_PROPENSITY_EXPR,
  JUMP_AFFECT_START,
  JUMP_AFFECT_COUNT,
  JUMP_FLAGS,
  AFFECT_STRIDE,
  AFFECT_VAR,
  AFFECT_EXPR,
  AFFECT_MODE,
  UNC_STRIDE,
  UNC_VAR,
  UNC_DIST_KIND,
  UNC_P1_HI,
  UNC_P1_LO,
  UNC_P2_HI,
  UNC_P2_LO,
  STL_STRIDE,
  STL_OP,
  STL_LEFT,
  STL_RIGHT,
  STL_TLO_HI,
  STL_TLO_LO,
  STL_THI_HI,
  STL_THI_LO,
  STL_FLAGS,
  INV_STRIDE,
  INV_STATE,
  INV_VAR,
  INV_LO_HI,
  INV_LO_LO,
  INV_HI_HI,
  INV_HI_LO,
} from "./types";

// ─────────────────────────────────────────────────────────────────────────────
// Exported C/WASM Bridge Functions
// ─────────────────────────────────────────────────────────────────────────────

const DAE_BUILDER_SIZE: u32 = offsetof<DaeBuilder>() > 1024 ? (offsetof<DaeBuilder>() as u32) : 1024;

export function dae_createBuilder(): u32 {
  let ptr = atomicChunkAlloc(DAE_BUILDER_SIZE);
  let builder = changetype<DaeBuilder>(ptr);
  builder.init();
  return ptr as u32;
}

export function dae_clone(srcPtr: u32): u32 {
  if (srcPtr == 0) return 0;
  let dstPtr = dae_createBuilder();
  changetype<DaeBuilder>(srcPtr).cloneTo(changetype<DaeBuilder>(dstPtr));
  return dstPtr;
}

export function dae_getStringPool(ptr: u32): usize {
  if (ptr == 0) return 0;
  return changetype<usize>(changetype<DaeBuilder>(ptr).stringPool);
}

export function dae_alloc(size: u32): u32 {
  return atomicChunkAlloc(size) as u32;
}

export function dae_allocInt32Array(length: u32): usize {
  let arr = new Int32Array(length);
  return changetype<usize>(arr.dataStart);
}

export function dae_setInt32(ptr: usize, index: u32, value: i32): void {
  store<i32>(ptr + (index << 2), value);
}

export function dae_getInt32(ptr: usize, index: u32): i32 {
  return load<i32>(ptr + (index << 2));
}

export function dae_free(ptr: u32): void {
  if (ptr == 0) return;
  changetype<DaeBuilder>(ptr).dispose();
  atomicChunkFree(ptr);
}

export function dae_snapshot(ptr: u32): void {
  changetype<DaeBuilder>(ptr).snapshot();
}

export function dae_rollback(ptr: u32): void {
  changetype<DaeBuilder>(ptr).rollback();
}

export function dae_addVariable(ptr: u32, nameId: u32, type: i32, variability: i32, causality: i32, startValue: f64, flags: i32): u32 {
  return changetype<DaeBuilder>(ptr).addVariable(nameId, type, variability, causality, startValue, flags);
}

export function dae_lookupVariable(ptr: u32, nameId: u32): i32 {
  return changetype<DaeBuilder>(ptr).lookupVariableByName(nameId);
}

export function dae_addAlias(ptr: u32, varIdx: u32, targetNameId: u32): void {
  changetype<DaeBuilder>(ptr).addAlias(varIdx, targetNameId);
}

export function dae_getAlias(ptr: u32, varIdx: u32): u32 {
  return changetype<DaeBuilder>(ptr).getAlias(varIdx);
}

export function dae_setVarAttrExpr(ptr: u32, varIdx: u32, attrKind: u32, exprId: u32): void {
  changetype<DaeBuilder>(ptr).setVarAttrExpr(varIdx, attrKind, exprId);
}

export function dae_getVarAttrExpr(ptr: u32, varIdx: u32, attrKind: u32): u32 {
  return changetype<DaeBuilder>(ptr).getVarAttrExpr(varIdx, attrKind);
}

export function dae_setVarShapeDim(ptr: u32, varIdx: u32, dimIdx: u32, size: i32): void {
  changetype<DaeBuilder>(ptr).setVarShapeDim(varIdx, dimIdx, size);
}

export function dae_getVarShapeDim(ptr: u32, varIdx: u32, dimIdx: u32): i32 {
  return changetype<DaeBuilder>(ptr).getVarShapeDim(varIdx, dimIdx);
}

export function dae_setVarSymbolicShapeExpr(ptr: u32, varIdx: u32, dimIdx: u32, exprId: u32): void {
  changetype<DaeBuilder>(ptr).setVarSymbolicShapeExpr(varIdx, dimIdx, exprId);
}

export function dae_getVarSymbolicShapeExpr(ptr: u32, varIdx: u32, dimIdx: u32): u32 {
  return changetype<DaeBuilder>(ptr).getVarSymbolicShapeExpr(varIdx, dimIdx);
}

export function dae_addClock(ptr: u32, intervalExprId: u32, resolutionExprId: u32, shiftExprId: u32): u32 {
  return changetype<DaeBuilder>(ptr).addClock(intervalExprId, resolutionExprId, shiftExprId);
}

export function dae_setVarClock(ptr: u32, varIdx: u32, clockId: u32): void {
  changetype<DaeBuilder>(ptr).setVarClock(varIdx, clockId);
}

export function dae_getVarClock(ptr: u32, varIdx: u32): u32 {
  return changetype<DaeBuilder>(ptr).getVarClock(varIdx);
}

export function dae_setEqClock(ptr: u32, eqIdx: u32, clockId: u32): void {
  changetype<DaeBuilder>(ptr).setEqClock(eqIdx, clockId);
}

export function dae_getEqClock(ptr: u32, eqIdx: u32): u32 {
  return changetype<DaeBuilder>(ptr).getEqClock(eqIdx);
}

export function dae_getPointers(ptr: u32): u32 {
  let b = changetype<DaeBuilder>(ptr);
  return (changetype<u32>(b.clocksData) & 0xffff) | ((changetype<u32>(b.varClockMap) & 0xffff) << 16);
}

export function dae_getOffsets(): u32 {
  let varOffset = offsetof<DaeBuilder>("varCount");
  let clockOffset = offsetof<DaeBuilder>("clockCount");
  return ((varOffset as u32) << 16) | ((clockOffset as u32) & 0xffff);
}

export function dae_getClockCount(ptr: u32): u32 {
  return changetype<DaeBuilder>(ptr).clockCount;
}

export function dae_addWhenEquation(ptr: u32, conditionExprId: u32): u32 {
  return changetype<DaeBuilder>(ptr).addWhenEquation(conditionExprId);
}

export function dae_addWhenBodyEquation(ptr: u32, whenIdx: u32, kind: i32, lhsId: u32, rhsId: u32): u32 {
  return changetype<DaeBuilder>(ptr).addWhenBodyEquation(whenIdx, kind, lhsId, rhsId);
}

export function dae_addForEquation(ptr: u32, indexNameId: u32, rangeExprId: u32): u32 {
  return changetype<DaeBuilder>(ptr).addForEquation(indexNameId, rangeExprId);
}

export function dae_addForBodyEquation(ptr: u32, forIdx: u32, kind: i32, lhsId: u32, rhsId: u32): u32 {
  return changetype<DaeBuilder>(ptr).addForBodyEquation(forIdx, kind, lhsId, rhsId);
}

export function dae_addIfEquation(ptr: u32, conditionExprId: u32): u32 {
  return changetype<DaeBuilder>(ptr).addIfEquation(conditionExprId);
}

export function dae_addIfThenEquation(ptr: u32, ifIdx: u32, kind: i32, lhsId: u32, rhsId: u32): u32 {
  return changetype<DaeBuilder>(ptr).addIfThenEquation(ifIdx, kind, lhsId, rhsId);
}

export function dae_addStateMachine(ptr: u32, nameId: u32, initialStateId: u32): u32 {
  return changetype<DaeBuilder>(ptr).addStateMachine(nameId, initialStateId);
}

export function dae_addState(ptr: u32, smId: u32, nameId: u32): u32 {
  return changetype<DaeBuilder>(ptr).addState(smId, nameId);
}

export function dae_addStateEquation(ptr: u32, smId: u32, stateId: u32, targetNameId: u32, exprId: u32, isDerivative: boolean): u32 {
  return changetype<DaeBuilder>(ptr).addStateEquation(smId, stateId, targetNameId, exprId, isDerivative);
}

export function dae_addTransition(ptr: u32, smId: u32, fromStateId: u32, toStateId: u32, conditionExprId: u32, flags: i32, priority: i32): u32 {
  return changetype<DaeBuilder>(ptr).addTransition(smId, fromStateId, toStateId, conditionExprId, flags, priority);
}

export function dae_addEventIndicator(ptr: u32, exprId: u32): u32 {
  return changetype<DaeBuilder>(ptr).addEventIndicator(exprId);
}

export function dae_getEventIndicatorCount(ptr: u32): u32 {
  return changetype<DaeBuilder>(ptr).getEventIndicatorCount();
}

export function dae_getEventIndicatorExprId(ptr: u32, idx: u32): u32 {
  return changetype<DaeBuilder>(ptr).getEventIndicatorExprId(idx);
}

export function dae_setOptimizationObjective(ptr: u32, objExpr: u32, integrandExpr: u32, startExpr: u32, finalExpr: u32): void {
  changetype<DaeBuilder>(ptr).setOptimizationObjective(objExpr, integrandExpr, startExpr, finalExpr);
}

export function dae_addExpression(ptr: u32, kind: i32, data1: u32, left: u32, right: u32): u32 {
  return changetype<DaeBuilder>(ptr).addExpression(kind, data1, left, right);
}

export function dae_addStatement(ptr: u32, kind: i32, data1: u32, left: u32, right: u32): u32 {
  return changetype<DaeBuilder>(ptr).addStatement(kind, data1, left, right);
}

export function dae_addDer(ptr: u32, varId: u32): u32 {
  return changetype<DaeBuilder>(ptr).addDer(varId);
}

export function dae_addIfElse(ptr: u32, condExpr: u32, trueExpr: u32, falseExpr: u32): u32 {
  return changetype<DaeBuilder>(ptr).addIfElse(condExpr, trueExpr, falseExpr);
}

export function dae_addCall(ptr: u32, funcId: i32, firstArg: u32, argCount: u32): u32 {
  return changetype<DaeBuilder>(ptr).addCall(funcId, firstArg, argCount);
}

export function dae_addName(ptr: u32, varId: u32): u32 {
  return changetype<DaeBuilder>(ptr).addName(varId);
}

export function dae_addBinaryExpr(ptr: u32, op: i32, left: u32, right: u32): u32 {
  return changetype<DaeBuilder>(ptr).addBinaryExpr(op as u16, left, right);
}

export function dae_addUnaryExpr(ptr: u32, op: u32, left: u32): u32 {
  return changetype<DaeBuilder>(ptr).addUnaryExpr(op, left);
}

export function dae_addDerExpr(ptr: u32, operand: u32): u32 {
  return changetype<DaeBuilder>(ptr).addDerExpr(operand);
}

export function dae_addPreExpr(ptr: u32, operand: u32): u32 {
  return changetype<DaeBuilder>(ptr).addPreExpr(operand);
}

export function dae_addRealLiteral(ptr: u32, value: f64): u32 {
  return changetype<DaeBuilder>(ptr).addRealLiteral(value);
}

export function dae_addIntLiteral(ptr: u32, value: i32): u32 {
  return changetype<DaeBuilder>(ptr).addIntLiteral(value);
}

export function dae_addBoolLiteral(ptr: u32, value: bool): u32 {
  return changetype<DaeBuilder>(ptr).addBoolLiteral(value);
}

export function dae_addEquation(ptr: u32, kind: i32, lhsId: u32, rhsId: u32, auxId: u32): u32 {
  return changetype<DaeBuilder>(ptr).addEquation(kind, lhsId, rhsId, auxId);
}

export function dae_setVarFlag(ptr: u32, varId: u32, flag: i32): void {
  changetype<DaeBuilder>(ptr).setVarFlag(varId, flag);
}

export function dae_setVarFlags(ptr: u32, varId: u32, flags: i32): void {
  changetype<DaeBuilder>(ptr).getVarData().set(varId * VAR_STRIDE + VAR_FLAGS, flags);
}

export function dae_setVarStartValue(ptr: u32, varId: u32, val: f64): void {
  changetype<DaeBuilder>(ptr).setVarStartValue(varId, val);
}

export function dae_getEqCount(ptr: u32): u32 {
  return changetype<DaeBuilder>(ptr).eqCount;
}

export function dae_getVarCount(ptr: u32): u32 {
  return changetype<DaeBuilder>(ptr).varCount;
}

export function dae_getStmtCount(ptr: u32): u32 {
  return changetype<DaeBuilder>(ptr).stmtCount;
}

export function dae_getStmtKind(ptr: u32, stmtId: u32): i32 {
  return changetype<DaeBuilder>(ptr).getStmtData().get(stmtId * STMT_STRIDE + STMT_KIND);
}

export function dae_getStmtData1(ptr: u32, stmtId: u32): u32 {
  return changetype<DaeBuilder>(ptr).getStmtData().get(stmtId * STMT_STRIDE + STMT_DATA1) as u32;
}

export function dae_getStmtLeft(ptr: u32, stmtId: u32): u32 {
  return changetype<DaeBuilder>(ptr).getStmtData().get(stmtId * STMT_STRIDE + STMT_LEFT) as u32;
}

export function dae_getStmtRight(ptr: u32, stmtId: u32): u32 {
  return changetype<DaeBuilder>(ptr).getStmtData().get(stmtId * STMT_STRIDE + STMT_RIGHT) as u32;
}

export function dae_setStmtData1(ptr: u32, stmtId: u32, data1: u32): void {
  changetype<DaeBuilder>(ptr).getStmtData().set(stmtId * STMT_STRIDE + STMT_DATA1, data1 as i32);
}

export function dae_setStmtLeft(ptr: u32, stmtId: u32, left: u32): void {
  changetype<DaeBuilder>(ptr).getStmtData().set(stmtId * STMT_STRIDE + STMT_LEFT, left as i32);
}

export function dae_getExprCount(ptr: u32): u32 {
  return changetype<DaeBuilder>(ptr).exprCount;
}

export function dae_getExprRealValue(ptr: u32, exprId: u32): f64 {
  let builder = changetype<DaeBuilder>(ptr);
  let lo = (builder.getExprData().get(exprId * 4 + 1) as u64) & 0xffffffff;
  let hi = (builder.getExprData().get(exprId * 4 + 2) as u64) << 32;
  let bits = hi | lo;
  return f64.reinterpret_i64(bits as i64);
}

export function dae_getExprKind(ptr: u32, exprId: u32): i32 {
  return changetype<DaeBuilder>(ptr).getExprData().get(exprId * 4 + 0);
}

export function dae_getExprData1(ptr: u32, exprId: u32): u32 {
  return changetype<DaeBuilder>(ptr).getExprData().get(exprId * 4 + 1);
}

export function dae_setExprData1(ptr: u32, exprId: u32, data1: u32): void {
  changetype<DaeBuilder>(ptr).getExprData().set(exprId * 4 + 1, data1);
}

export function dae_getExprLeft(ptr: u32, exprId: u32): u32 {
  return changetype<DaeBuilder>(ptr).getExprData().get(exprId * 4 + 2);
}

export function dae_getExprRight(ptr: u32, exprId: u32): u32 {
  return changetype<DaeBuilder>(ptr).getExprData().get(exprId * 4 + 3);
}

export function dae_getVarNameId(ptr: u32, varId: u32): u32 {
  return changetype<DaeBuilder>(ptr).getVarData().get(varId * VAR_STRIDE + VAR_NAME) as u32;
}

export function dae_getVarType(ptr: u32, varId: u32): i32 {
  return changetype<DaeBuilder>(ptr).getVarData().get(varId * VAR_STRIDE + VAR_TYPE);
}

export function dae_getVarVariability(ptr: u32, varId: u32): i32 {
  return changetype<DaeBuilder>(ptr).getVarData().get(varId * VAR_STRIDE + VAR_VARIABILITY);
}

export function dae_getVarCausality(ptr: u32, varId: u32): i32 {
  return changetype<DaeBuilder>(ptr).getVarData().get(varId * VAR_STRIDE + VAR_CAUSALITY);
}

export function dae_getVarFlags(ptr: u32, varId: u32): i32 {
  return changetype<DaeBuilder>(ptr).getVarData().get(varId * VAR_STRIDE + VAR_FLAGS);
}

export function dae_isVarRemoved(ptr: u32, varId: u32): bool {
  return changetype<DaeBuilder>(ptr).isVarRemoved(varId);
}

export function dae_getVarStartValue(ptr: u32, varId: u32): f64 {
  let builder = changetype<DaeBuilder>(ptr);
  let hi = (builder.getVarData().get(varId * VAR_STRIDE + VAR_START_HI) as u64) << 32;
  let lo = (builder.getVarData().get(varId * VAR_STRIDE + VAR_START_LO) as u64) & 0xffffffff;
  let bits = hi | lo;
  return f64.reinterpret_i64(bits as i64);
}

export function dae_getEqKind(ptr: u32, eqId: u32): i32 {
  return changetype<DaeBuilder>(ptr).getEqData().get(eqId * EQ_STRIDE + EQ_KIND);
}

export function dae_setEqKind(ptr: u32, eqId: u32, kind: i32): void {
  changetype<DaeBuilder>(ptr).getEqData().set(eqId * EQ_STRIDE + EQ_KIND, kind);
}

export function dae_getEqLhs(ptr: u32, eqId: u32): u32 {
  return changetype<DaeBuilder>(ptr).getEqData().get(eqId * EQ_STRIDE + EQ_LHS) as u32;
}

export function dae_getEqRhs(ptr: u32, eqId: u32): u32 {
  return changetype<DaeBuilder>(ptr).getEqData().get(eqId * EQ_STRIDE + EQ_RHS) as u32;
}

export function dae_getEqAux(ptr: u32, eqId: u32): u32 {
  return changetype<DaeBuilder>(ptr).getEqData().get(eqId * EQ_STRIDE + EQ_AUX) as u32;
}

export function dae_setEqLhs(ptr: u32, eqId: u32, lhsId: u32): void {
  changetype<DaeBuilder>(ptr).getEqData().set(eqId * EQ_STRIDE + EQ_LHS, lhsId as i32);
}

export function dae_setEqRhs(ptr: u32, eqId: u32, rhsId: u32): void {
  changetype<DaeBuilder>(ptr).getEqData().set(eqId * EQ_STRIDE + EQ_RHS, rhsId as i32);
}

export function dae_setEqRemoved(ptr: u32, eqId: u32, removed: bool): void {
  changetype<DaeBuilder>(ptr).setEqRemoved(eqId, removed);
}

export function dae_isEqRemoved(ptr: u32, eqId: u32): bool {
  return changetype<DaeBuilder>(ptr).isEqRemoved(eqId);
}

export function dae_setMemF64(ptr: u32, val: f64): void {
  store<f64>(ptr, val);
}

export function dae_getMemF64(ptr: u32): f64 {
  return load<f64>(ptr);
}

/**
 * Zero-copy strided array slice view descriptor in WASM linear memory.
 */
@unmanaged
export class ArraySliceView {
  baseVarId: u32;
  offset: u32;
  stride: u32;
  length: u32;

  init(baseVarId: u32, offset: u32, stride: u32, length: u32): void {
    this.baseVarId = baseVarId;
    this.offset = offset;
    this.stride = stride;
    this.length = length;
  }

  getVarId(index: u32): u32 {
    if (index >= this.length) return 0;
    return this.baseVarId + this.offset + index * this.stride;
  }

  getValue(index: u32, varValuesPtr: u32): f64 {
    let vId = this.getVarId(index);
    return load<f64>(varValuesPtr + vId * 8);
  }

  setValue(index: u32, varValuesPtr: u32, val: f64): void {
    let vId = this.getVarId(index);
    store<f64>(varValuesPtr + vId * 8, val);
  }
}

export function dae_createSliceView(baseVarId: u32, offset: u32, stride: u32, length: u32): u32 {
  let ptr = atomicChunkAlloc(32);
  let view = changetype<ArraySliceView>(ptr);
  view.init(baseVarId, offset, stride, length);
  return ptr as u32;
}

export function dae_getSliceVarId(viewPtr: u32, index: u32): u32 {
  if (viewPtr == 0) return 0;
  return changetype<ArraySliceView>(viewPtr).getVarId(index);
}

export function dae_getSliceValue(viewPtr: u32, index: u32, varValuesPtr: u32): f64 {
  if (viewPtr == 0) return 0.0;
  return changetype<ArraySliceView>(viewPtr).getValue(index, varValuesPtr);
}

export function dae_setSliceValue(viewPtr: u32, index: u32, varValuesPtr: u32, val: f64): void {
  if (viewPtr == 0) return;
  changetype<ArraySliceView>(viewPtr).setValue(index, varValuesPtr, val);
}

// ─────────────────────────────────────────────────────────────────────────────
// Exported Multi-Problem Side-Table C/WASM Bridge Functions
// ─────────────────────────────────────────────────────────────────────────────

@inline
function unpackF64(hi: i32, lo: i32): f64 {
  let bits = ((hi as u64) << 32) | ((lo as u64) & 0xffffffff);
  return f64.reinterpret_i64(bits as i64);
}

// ── Problem Flags ──

export function dae_getProblemFlags(ptr: u32): u32 {
  return changetype<DaeBuilder>(ptr).getProblemFlags();
}

export function dae_setProblemFlag(ptr: u32, flag: u32): void {
  changetype<DaeBuilder>(ptr).setProblemFlag(flag);
}

export function dae_clearProblemFlag(ptr: u32, flag: u32): void {
  changetype<DaeBuilder>(ptr).clearProblemFlag(flag);
}

// ── 1. Optimization ──

export function dae_opt_addObjective(ptr: u32, mayerExprId: u32, lagrangeExprId: u32, sense: i32, flags: i32): u32 {
  return changetype<DaeBuilder>(ptr).addObjective(mayerExprId, lagrangeExprId, sense, flags);
}

export function dae_opt_getObjectiveCount(ptr: u32): u32 {
  return changetype<DaeBuilder>(ptr).objectiveCount;
}

export function dae_opt_getObjectiveMayer(ptr: u32, idx: u32): u32 {
  return changetype<DaeBuilder>(ptr).getObjectivesData().get(idx * OBJ_STRIDE + OBJ_MAYER_EXPR) as u32;
}

export function dae_opt_getObjectiveLagrange(ptr: u32, idx: u32): u32 {
  return changetype<DaeBuilder>(ptr).getObjectivesData().get(idx * OBJ_STRIDE + OBJ_LAGRANGE_EXPR) as u32;
}

export function dae_opt_getObjectiveSense(ptr: u32, idx: u32): i32 {
  return changetype<DaeBuilder>(ptr).getObjectivesData().get(idx * OBJ_STRIDE + OBJ_SENSE);
}

export function dae_opt_getObjectiveFlags(ptr: u32, idx: u32): i32 {
  return changetype<DaeBuilder>(ptr).getObjectivesData().get(idx * OBJ_STRIDE + OBJ_FLAGS);
}

export function dae_opt_addConstraint(ptr: u32, exprId: u32, lb: f64, ub: f64, kindAndFlags: i32): u32 {
  return changetype<DaeBuilder>(ptr).addConstraint(exprId, lb, ub, kindAndFlags);
}

export function dae_opt_getConstraintCount(ptr: u32): u32 {
  return changetype<DaeBuilder>(ptr).constraintCount;
}

export function dae_opt_getConstraintExpr(ptr: u32, idx: u32): u32 {
  return changetype<DaeBuilder>(ptr).getConstraintsData().get(idx * CON_STRIDE + CON_EXPR) as u32;
}

export function dae_opt_getConstraintLb(ptr: u32, idx: u32): f64 {
  let tbl = changetype<DaeBuilder>(ptr).getConstraintsData();
  let off = idx * CON_STRIDE;
  return unpackF64(tbl.get(off + CON_LB_HI), tbl.get(off + CON_LB_LO));
}

export function dae_opt_getConstraintUb(ptr: u32, idx: u32): f64 {
  let tbl = changetype<DaeBuilder>(ptr).getConstraintsData();
  let off = idx * CON_STRIDE;
  return unpackF64(tbl.get(off + CON_UB_HI), tbl.get(off + CON_UB_LO));
}

export function dae_opt_getConstraintKind(ptr: u32, idx: u32): i32 {
  return changetype<DaeBuilder>(ptr).getConstraintsData().get(idx * CON_STRIDE + CON_KIND_FLAGS);
}

export function dae_opt_addCone(ptr: u32, kind: i32, dim: u32): u32 {
  return changetype<DaeBuilder>(ptr).addConeConstraint(kind, dim);
}

export function dae_opt_addConeMember(ptr: u32, coneIdx: u32, exprId: u32): u32 {
  return changetype<DaeBuilder>(ptr).addConeMember(coneIdx, exprId);
}

export function dae_opt_getConeCount(ptr: u32): u32 {
  return changetype<DaeBuilder>(ptr).coneCount;
}

export function dae_opt_getConeKind(ptr: u32, idx: u32): i32 {
  return changetype<DaeBuilder>(ptr).getConeData().get(idx * CONE_STRIDE + CONE_KIND);
}

export function dae_opt_getConeMemberStart(ptr: u32, idx: u32): u32 {
  return changetype<DaeBuilder>(ptr).getConeData().get(idx * CONE_STRIDE + CONE_MEMBER_START) as u32;
}

export function dae_opt_getConeMemberCount(ptr: u32, idx: u32): u32 {
  return changetype<DaeBuilder>(ptr).getConeData().get(idx * CONE_STRIDE + CONE_MEMBER_COUNT) as u32;
}

export function dae_opt_getConeDim(ptr: u32, idx: u32): u32 {
  return changetype<DaeBuilder>(ptr).getConeData().get(idx * CONE_STRIDE + CONE_DIM) as u32;
}

export function dae_opt_getConeMember(ptr: u32, memberIdx: u32): u32 {
  return changetype<DaeBuilder>(ptr).getConeMembers().get(memberIdx) as u32;
}

// ── 2. SDE ──

export function dae_sde_addDiffusion(ptr: u32, stateVarId: u32, noiseChannelId: u32, exprId: u32, flags: i32): u32 {
  return changetype<DaeBuilder>(ptr).addDiffusion(stateVarId, noiseChannelId, exprId, flags);
}

export function dae_sde_getDiffusionCount(ptr: u32): u32 {
  return changetype<DaeBuilder>(ptr).diffusionCount;
}

export function dae_sde_getDiffusionStateVar(ptr: u32, idx: u32): u32 {
  return changetype<DaeBuilder>(ptr).getDiffusionData().get(idx * DIFF_STRIDE + DIFF_STATE_VAR) as u32;
}

export function dae_sde_getDiffusionNoiseChannel(ptr: u32, idx: u32): u32 {
  return changetype<DaeBuilder>(ptr).getDiffusionData().get(idx * DIFF_STRIDE + DIFF_NOISE_CH) as u32;
}

export function dae_sde_getDiffusionExpr(ptr: u32, idx: u32): u32 {
  return changetype<DaeBuilder>(ptr).getDiffusionData().get(idx * DIFF_STRIDE + DIFF_EXPR) as u32;
}

export function dae_sde_getDiffusionFlags(ptr: u32, idx: u32): i32 {
  return changetype<DaeBuilder>(ptr).getDiffusionData().get(idx * DIFF_STRIDE + DIFF_FLAGS);
}

export function dae_sde_setConfig(ptr: u32, noiseType: i32, calculus: i32, brownianDim: u32, seed: u32, ensemblePaths: u32): void {
  changetype<DaeBuilder>(ptr).setSdeConfig(noiseType, calculus, brownianDim, seed, ensemblePaths);
}

export function dae_sde_getNoiseType(ptr: u32): i32 {
  return changetype<DaeBuilder>(ptr).sdeNoiseType;
}

export function dae_sde_getCalculus(ptr: u32): i32 {
  return changetype<DaeBuilder>(ptr).sdeCalculus;
}

export function dae_sde_getBrownianDim(ptr: u32): u32 {
  return changetype<DaeBuilder>(ptr).sdeBrownianDim;
}

export function dae_sde_getSeed(ptr: u32): u32 {
  return changetype<DaeBuilder>(ptr).sdeSeed;
}

export function dae_sde_getEnsemblePaths(ptr: u32): u32 {
  return changetype<DaeBuilder>(ptr).sdeEnsemblePaths;
}

// ── 3. BVP ──

export function dae_bvp_addBoundaryEquation(ptr: u32, lhsId: u32, rhsId: u32, flags: i32): u32 {
  return changetype<DaeBuilder>(ptr).addBoundaryEquation(lhsId, rhsId, flags);
}

export function dae_bvp_addAtBoundaryExpr(ptr: u32, varId: u32, boundaryPointIdx: u32): u32 {
  return changetype<DaeBuilder>(ptr).addAtBoundaryExpr(varId, boundaryPointIdx);
}

export function dae_bvp_setConfig(ptr: u32, method: i32, intervals: u32): void {
  changetype<DaeBuilder>(ptr).setBvpConfig(method, intervals);
}

export function dae_bvp_getMethod(ptr: u32): i32 {
  return changetype<DaeBuilder>(ptr).bvpMethod;
}

export function dae_bvp_getIntervals(ptr: u32): u32 {
  return changetype<DaeBuilder>(ptr).bvpIntervals;
}

export function dae_bvp_addBoundaryPoint(ptr: u32, tVal: f64): u32 {
  return changetype<DaeBuilder>(ptr).addBvpBoundaryPoint(tVal);
}

export function dae_bvp_getBoundaryPointCount(ptr: u32): u32 {
  return changetype<DaeBuilder>(ptr).bvpBoundaryPointCount;
}

export function dae_bvp_getBoundaryPoint(ptr: u32, idx: u32): f64 {
  let tbl = changetype<DaeBuilder>(ptr).getBvpBoundaryPoints();
  return unpackF64(tbl.get(idx * 2), tbl.get(idx * 2 + 1));
}

// ── 4. DDE / NDDE ──

export function dae_delay_addChannel(ptr: u32, targetExprId: u32, tauExprId: u32, historyExprId: u32, historyDerivExprId: u32, flags: i32): u32 {
  return changetype<DaeBuilder>(ptr).addDelayChannel(targetExprId, tauExprId, historyExprId, historyDerivExprId, flags);
}

export function dae_delay_addExpr(ptr: u32, delayChannelIdx: u32, targetExprId: u32, tauExprId: u32): u32 {
  return changetype<DaeBuilder>(ptr).addDelayExpr(delayChannelIdx, targetExprId, tauExprId);
}

export function dae_delay_getCount(ptr: u32): u32 {
  return changetype<DaeBuilder>(ptr).delayCount;
}

export function dae_delay_getTargetExpr(ptr: u32, idx: u32): u32 {
  return changetype<DaeBuilder>(ptr).getDelayData().get(idx * DELAY_STRIDE + DELAY_TARGET_EXPR) as u32;
}

export function dae_delay_getTauExpr(ptr: u32, idx: u32): u32 {
  return changetype<DaeBuilder>(ptr).getDelayData().get(idx * DELAY_STRIDE + DELAY_TAU_EXPR) as u32;
}

export function dae_delay_getHistoryExpr(ptr: u32, idx: u32): u32 {
  return changetype<DaeBuilder>(ptr).getDelayData().get(idx * DELAY_STRIDE + DELAY_HISTORY_EXPR) as u32;
}

export function dae_delay_getHistoryDerivExpr(ptr: u32, idx: u32): u32 {
  return changetype<DaeBuilder>(ptr).getDelayData().get(idx * DELAY_STRIDE + DELAY_HISTORY_DERIV_EXPR) as u32;
}

export function dae_delay_getFlags(ptr: u32, idx: u32): i32 {
  return changetype<DaeBuilder>(ptr).getDelayData().get(idx * DELAY_STRIDE + DELAY_FLAGS);
}

// ── 5. Jump Process / SSA ──

export function dae_jump_add(ptr: u32, propensityExprId: u32, flags: i32): u32 {
  return changetype<DaeBuilder>(ptr).addJump(propensityExprId, flags);
}

export function dae_jump_addAffect(ptr: u32, jumpIdx: u32, targetVarId: u32, deltaExprId: u32, mode: i32): u32 {
  return changetype<DaeBuilder>(ptr).addJumpAffect(jumpIdx, targetVarId, deltaExprId, mode);
}

export function dae_jump_getCount(ptr: u32): u32 {
  return changetype<DaeBuilder>(ptr).jumpCount;
}

export function dae_jump_getPropensityExpr(ptr: u32, idx: u32): u32 {
  return changetype<DaeBuilder>(ptr).getJumpData().get(idx * JUMP_STRIDE + JUMP_PROPENSITY_EXPR) as u32;
}

export function dae_jump_getAffectStart(ptr: u32, idx: u32): u32 {
  return changetype<DaeBuilder>(ptr).getJumpData().get(idx * JUMP_STRIDE + JUMP_AFFECT_START) as u32;
}

export function dae_jump_getAffectCount(ptr: u32, idx: u32): u32 {
  return changetype<DaeBuilder>(ptr).getJumpData().get(idx * JUMP_STRIDE + JUMP_AFFECT_COUNT) as u32;
}

export function dae_jump_getFlags(ptr: u32, idx: u32): i32 {
  return changetype<DaeBuilder>(ptr).getJumpData().get(idx * JUMP_STRIDE + JUMP_FLAGS);
}

export function dae_jump_getAffectVar(ptr: u32, affectIdx: u32): u32 {
  return changetype<DaeBuilder>(ptr).getJumpAffects().get(affectIdx * AFFECT_STRIDE + AFFECT_VAR) as u32;
}

export function dae_jump_getAffectExpr(ptr: u32, affectIdx: u32): u32 {
  return changetype<DaeBuilder>(ptr).getJumpAffects().get(affectIdx * AFFECT_STRIDE + AFFECT_EXPR) as u32;
}

export function dae_jump_getAffectMode(ptr: u32, affectIdx: u32): i32 {
  return changetype<DaeBuilder>(ptr).getJumpAffects().get(affectIdx * AFFECT_STRIDE + AFFECT_MODE);
}

// ── 6. Uncertainty, Reachability & STL ──

export function dae_unc_addVar(ptr: u32, varId: u32, distKind: i32, p1: f64, p2: f64): u32 {
  return changetype<DaeBuilder>(ptr).addVarUncertainty(varId, distKind, p1, p2);
}

export function dae_unc_getCount(ptr: u32): u32 {
  return changetype<DaeBuilder>(ptr).uncertaintyCount;
}

export function dae_unc_getVarId(ptr: u32, idx: u32): u32 {
  return changetype<DaeBuilder>(ptr).getUncertaintyData().get(idx * UNC_STRIDE + UNC_VAR) as u32;
}

export function dae_unc_getDistKind(ptr: u32, idx: u32): i32 {
  return changetype<DaeBuilder>(ptr).getUncertaintyData().get(idx * UNC_STRIDE + UNC_DIST_KIND);
}

export function dae_unc_getP1(ptr: u32, idx: u32): f64 {
  let tbl = changetype<DaeBuilder>(ptr).getUncertaintyData();
  let off = idx * UNC_STRIDE;
  return unpackF64(tbl.get(off + UNC_P1_HI), tbl.get(off + UNC_P1_LO));
}

export function dae_unc_getP2(ptr: u32, idx: u32): f64 {
  let tbl = changetype<DaeBuilder>(ptr).getUncertaintyData();
  let off = idx * UNC_STRIDE;
  return unpackF64(tbl.get(off + UNC_P2_HI), tbl.get(off + UNC_P2_LO));
}

export function dae_stl_addNode(ptr: u32, op: i32, leftId: u32, rightId: u32, tLo: f64, tHi: f64, flags: i32): u32 {
  return changetype<DaeBuilder>(ptr).addStlNode(op, leftId, rightId, tLo, tHi, flags);
}

export function dae_stl_getCount(ptr: u32): u32 {
  return changetype<DaeBuilder>(ptr).stlCount;
}

export function dae_stl_getOp(ptr: u32, idx: u32): i32 {
  return changetype<DaeBuilder>(ptr).getStlData().get(idx * STL_STRIDE + STL_OP);
}

export function dae_stl_getLeft(ptr: u32, idx: u32): u32 {
  return changetype<DaeBuilder>(ptr).getStlData().get(idx * STL_STRIDE + STL_LEFT) as u32;
}

export function dae_stl_getRight(ptr: u32, idx: u32): u32 {
  return changetype<DaeBuilder>(ptr).getStlData().get(idx * STL_STRIDE + STL_RIGHT) as u32;
}

export function dae_stl_getTLo(ptr: u32, idx: u32): f64 {
  let tbl = changetype<DaeBuilder>(ptr).getStlData();
  let off = idx * STL_STRIDE;
  return unpackF64(tbl.get(off + STL_TLO_HI), tbl.get(off + STL_TLO_LO));
}

export function dae_stl_getTHi(ptr: u32, idx: u32): f64 {
  let tbl = changetype<DaeBuilder>(ptr).getStlData();
  let off = idx * STL_STRIDE;
  return unpackF64(tbl.get(off + STL_THI_HI), tbl.get(off + STL_THI_LO));
}

export function dae_stl_getFlags(ptr: u32, idx: u32): i32 {
  return changetype<DaeBuilder>(ptr).getStlData().get(idx * STL_STRIDE + STL_FLAGS);
}

export function dae_inv_addStateInvariant(ptr: u32, stateId: u32, varId: u32, lo: f64, hi: f64): u32 {
  return changetype<DaeBuilder>(ptr).addStateInvariant(stateId, varId, lo, hi);
}

export function dae_inv_getCount(ptr: u32): u32 {
  return changetype<DaeBuilder>(ptr).stateInvariantCount;
}

export function dae_inv_getStateId(ptr: u32, idx: u32): u32 {
  return changetype<DaeBuilder>(ptr).getStateInvariants().get(idx * INV_STRIDE + INV_STATE) as u32;
}

export function dae_inv_getVarId(ptr: u32, idx: u32): u32 {
  return changetype<DaeBuilder>(ptr).getStateInvariants().get(idx * INV_STRIDE + INV_VAR) as u32;
}

export function dae_inv_getLo(ptr: u32, idx: u32): f64 {
  let tbl = changetype<DaeBuilder>(ptr).getStateInvariants();
  let off = idx * INV_STRIDE;
  return unpackF64(tbl.get(off + INV_LO_HI), tbl.get(off + INV_LO_LO));
}

export function dae_inv_getHi(ptr: u32, idx: u32): f64 {
  let tbl = changetype<DaeBuilder>(ptr).getStateInvariants();
  let off = idx * INV_STRIDE;
  return unpackF64(tbl.get(off + INV_HI_HI), tbl.get(off + INV_HI_LO));
}





