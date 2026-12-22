// SPDX-License-Identifier: AGPL-3.0-or-later
// Bridge lowering flattened Modelica systems (MoFlatSystem) into the SoA DAE engine (DaeModel).
// Stage-0 compatible (zero generics, zero closures, strict unsafe).
import { alloc } from "@modelscript/std/mem/arena";
import { String } from "@modelscript/std/text/string";
import {
  DAE_CAUS_INPUT,
  DAE_CAUS_LOCAL,
  DAE_CAUS_OUTPUT,
  DAE_EFLAG_NONE,
  DAE_EQ_CONNECT,
  DAE_EQ_INITIAL,
  DAE_EQ_SIMPLE,
  DAE_FN_ABS,
  DAE_FN_ATAN2,
  DAE_FN_COS,
  DAE_FN_EXP,
  DAE_FN_HOMOTOPY,
  DAE_FN_LOG,
  DAE_FN_MAX,
  DAE_FN_MIN,
  DAE_FN_NOEVENT,
  DAE_FN_POW,
  DAE_FN_SIN,
  DAE_FN_SQRT,
  DAE_FN_TAN,
  DAE_FN_TANH,
  DAE_KIND_DYNAMIC,
  DAE_OP_ADD,
  DAE_OP_DIV,
  DAE_OP_MUL,
  DAE_OP_POW,
  DAE_OP_SUB,
  DAE_TYPE_BOOL,
  DAE_TYPE_INT,
  DAE_TYPE_REAL,
  DAE_TYPE_STRING,
  DAE_VAR_CONST,
  DAE_VAR_CONTINUOUS,
  DAE_VAR_DISCRETE,
  DAE_VAR_PARAM,
  DAE_VFLAG_FLOW,
  DAE_VFLAG_NONE,
  DAE_VFLAG_STATE,
  DaeModel,
  daeAddEq,
  daeAddVar,
  daeEmitFmu3Xml,
  daeExprBin,
  daeExprBool,
  daeExprCall1,
  daeExprCall2,
  daeExprDer,
  daeExprInt,
  daeExprNeg,
  daeExprReal,
  daeExprTime,
  daeExprVar,
  daeNew,
} from "@modelscript/std/dae/index";
import {
  MoCausality,
  MoEquation,
  MoExpr,
  MoExprKind,
  MoFlatSystem,
  MoFlatVar,
  MoStringPool,
  MoVariability,
} from "./ast";
import { moFlattenModel } from "./flattener";
import { moParseProgram } from "./parser";

function moPoolToString(pool: MoStringPool, id: i32): String {
  if (id < 0) return String.new(0, 0);
  let len: i32 = pool.getLen(id);
  if (len <= 0) return String.new(0, 0);
  return String.new(pool.getPtr(id), len as isize);
}

function moMapType(pool: MoStringPool, typeNameId: i32): i32 {
  unsafe {
    if (pool.eqLit(typeNameId, "Integer" as u8*)) return DAE_TYPE_INT;
    if (pool.eqLit(typeNameId, "Boolean" as u8*)) return DAE_TYPE_BOOL;
    if (pool.eqLit(typeNameId, "String" as u8*)) return DAE_TYPE_STRING;
  }
  return DAE_TYPE_REAL;
}

function moMapVariability(v: i32): i32 {
  if (v == (MoVariability.Parameter as i32)) return DAE_VAR_PARAM;
  if (v == (MoVariability.Constant as i32)) return DAE_VAR_CONST;
  if (v == (MoVariability.Discrete as i32)) return DAE_VAR_DISCRETE;
  return DAE_VAR_CONTINUOUS;
}

function moMapCausality(c: i32): i32 {
  if (c == (MoCausality.Input as i32)) return DAE_CAUS_INPUT;
  if (c == (MoCausality.Output as i32)) return DAE_CAUS_OUTPUT;
  return DAE_CAUS_LOCAL;
}

function moMapBuiltinFn(pool: MoStringPool, nameId: i32): i32 {
  if (nameId < 0) return -1;
  unsafe {
    if (pool.eqLit(nameId, "sin" as u8*)) return DAE_FN_SIN;
    if (pool.eqLit(nameId, "cos" as u8*)) return DAE_FN_COS;
    if (pool.eqLit(nameId, "tan" as u8*)) return DAE_FN_TAN;
    if (pool.eqLit(nameId, "exp" as u8*)) return DAE_FN_EXP;
    if (pool.eqLit(nameId, "log" as u8*)) return DAE_FN_LOG;
    if (pool.eqLit(nameId, "sqrt" as u8*)) return DAE_FN_SQRT;
    if (pool.eqLit(nameId, "abs" as u8*)) return DAE_FN_ABS;
    if (pool.eqLit(nameId, "tanh" as u8*)) return DAE_FN_TANH;
    if (pool.eqLit(nameId, "min" as u8*)) return DAE_FN_MIN;
    if (pool.eqLit(nameId, "max" as u8*)) return DAE_FN_MAX;
    if (pool.eqLit(nameId, "pow" as u8*)) return DAE_FN_POW;
    if (pool.eqLit(nameId, "atan2" as u8*)) return DAE_FN_ATAN2;
    if (pool.eqLit(nameId, "noEvent" as u8*)) return DAE_FN_NOEVENT;
    if (pool.eqLit(nameId, "homotopy" as u8*)) return DAE_FN_HOMOTOPY;
  }
  return -1;
}

function moMarkDerStates(flat: MoFlatSystem, exprId: i32, isState: u8*): void {
  if (exprId < 0 || exprId >= flat.exprCount) return;
  let kind: i32 = 0;
  let left: i32 = -1;
  let right: i32 = -1;
  unsafe {
    let e: MoExpr = flat.exprs[exprId];
    kind = e.kind;
    left = e.left;
    right = e.right;
  }
  if (kind == (MoExprKind.Der as i32)) {
    if (left >= 0 && left < flat.exprCount) {
      let innerKind: i32 = 0;
      let innerNameId: i32 = -1;
      unsafe {
        let ie: MoExpr = flat.exprs[left];
        innerKind = ie.kind;
        innerNameId = ie.nameId;
      }
      if (innerKind == (MoExprKind.Ident as i32) || innerKind == (MoExprKind.Member as i32)) {
        let vi: i32 = flat.findVar(innerNameId);
        if (vi >= 0 && vi < flat.varCount) {
          unsafe { isState[vi] = 1u8; }
        }
      }
    }
    moMarkDerStates(flat, left, isState);
    return;
  }
  if (left >= 0) moMarkDerStates(flat, left, isState);
  if (right >= 0) moMarkDerStates(flat, right, isState);
}

function moLowerExprToDae(
  flat: MoFlatSystem,
  m: DaeModel,
  varMap: i32*,
  exprId: i32
): i32 {
  if (exprId < 0 || exprId >= flat.exprCount) return daeExprReal(m, 0.0);
  let kind: i32 = 0;
  let numVal: f64 = 0.0;
  let nameId: i32 = -1;
  let left: i32 = -1;
  let right: i32 = -1;
  unsafe {
    let e: MoExpr = flat.exprs[exprId];
    kind = e.kind;
    numVal = e.numVal;
    nameId = e.nameId;
    left = e.left;
    right = e.right;
  }
  if (kind == (MoExprKind.RealLit as i32)) return daeExprReal(m, numVal);
  if (kind == (MoExprKind.IntLit as i32)) return daeExprInt(m, numVal as i32);
  if (kind == (MoExprKind.BoolLit as i32)) return daeExprBool(m, numVal != 0.0);
  if (kind == (MoExprKind.Ident as i32) || kind == (MoExprKind.Member as i32)) {
    let vi: i32 = flat.findVar(nameId);
    if (vi >= 0 && vi < flat.varCount) {
      let daeId: i32 = -1;
      unsafe { daeId = varMap[vi]; }
      if (daeId >= 0) return daeExprVar(m, daeId);
    }
    unsafe {
      if (flat.pool.eqLit(nameId, "time" as u8*)) return daeExprTime(m);
    }
    return daeExprReal(m, 0.0);
  }
  if (kind == (MoExprKind.Der as i32)) {
    let inner: i32 = moLowerExprToDae(flat, m, varMap, left);
    return daeExprDer(m, inner);
  }
  if (kind == (MoExprKind.Neg as i32)) {
    let inner: i32 = moLowerExprToDae(flat, m, varMap, left);
    return daeExprNeg(m, inner);
  }
  if (kind == (MoExprKind.Add as i32)) {
    let l: i32 = moLowerExprToDae(flat, m, varMap, left);
    let r: i32 = moLowerExprToDae(flat, m, varMap, right);
    return daeExprBin(m, DAE_OP_ADD, l, r);
  }
  if (kind == (MoExprKind.Sub as i32)) {
    let l: i32 = moLowerExprToDae(flat, m, varMap, left);
    let r: i32 = moLowerExprToDae(flat, m, varMap, right);
    return daeExprBin(m, DAE_OP_SUB, l, r);
  }
  if (kind == (MoExprKind.Mul as i32)) {
    let l: i32 = moLowerExprToDae(flat, m, varMap, left);
    let r: i32 = moLowerExprToDae(flat, m, varMap, right);
    return daeExprBin(m, DAE_OP_MUL, l, r);
  }
  if (kind == (MoExprKind.Div as i32)) {
    let l: i32 = moLowerExprToDae(flat, m, varMap, left);
    let r: i32 = moLowerExprToDae(flat, m, varMap, right);
    return daeExprBin(m, DAE_OP_DIV, l, r);
  }
  if (kind == (MoExprKind.Pow as i32)) {
    let l: i32 = moLowerExprToDae(flat, m, varMap, left);
    let r: i32 = moLowerExprToDae(flat, m, varMap, right);
    return daeExprBin(m, DAE_OP_POW, l, r);
  }
  if (kind == (MoExprKind.Call as i32)) {
    let fnId: i32 = moMapBuiltinFn(flat.pool, nameId);
    if (fnId < 0) return daeExprReal(m, 0.0);
    let a0: i32 = moLowerExprToDae(flat, m, varMap, left);
    if (right >= 0) {
      let a1: i32 = moLowerExprToDae(flat, m, varMap, right);
      return daeExprCall2(m, fnId, a0, a1);
    }
    return daeExprCall1(m, fnId, a0);
  }
  return daeExprReal(m, 0.0);
}

// Convert a flattened Modelica system directly into a SoA DaeModel.
// Variables appearing inside der(...) are marked with DAE_VFLAG_STATE;
// flow variables receive DAE_VFLAG_FLOW; potential-equality and KCL flow-sum
// equations generated by moFlattenModel are lowered directly as DAE_EQ_SIMPLE.
export function moFlatToDaeModel(flat: MoFlatSystem): DaeModel {
  let modelName: String = moPoolToString(flat.pool, flat.rootNameId);
  if (modelName.isEmpty()) {
    let fallback: String = "ModelicaModel";
    modelName = fallback;
  }
  let m: DaeModel = daeNew(modelName, DAE_KIND_DYNAMIC);

  let nVars: i32 = flat.varCount;
  let allocVars: i32 = nVars if nVars > 0 else 1;
  let isState: u8* = 0 as u8*;
  let varMap: i32* = 0 as i32*;
  unsafe {
    isState = alloc(allocVars as usize) as u8*;
    varMap = alloc((allocVars as usize) * 4usize) as i32*;
    for (let i: i32 = 0; i < allocVars; i += 1) {
      isState[i] = 0u8;
      varMap[i] = -1;
    }
  }

  // Pass 1: discover continuous state variables referenced inside der(...)
  for (let i: i32 = 0; i < flat.eqCount; i += 1) {
    let lhsId: i32 = -1;
    let rhsId: i32 = -1;
    let isConn: bool = false;
    unsafe {
      let eq: MoEquation = flat.eqs[i];
      lhsId = eq.lhsExpr;
      rhsId = eq.rhsExpr;
      isConn = eq.isConnect;
    }
    if (!isConn) {
      moMarkDerStates(flat, lhsId, isState);
      moMarkDerStates(flat, rhsId, isState);
    }
  }

  // Pass 2: populate DaeModel variable SoA tables
  for (let i: i32 = 0; i < nVars; i += 1) {
    let vNameId: i32 = -1;
    let vTypeId: i32 = -1;
    let vVar: i32 = 0;
    let vCaus: i32 = 0;
    let vFlow: bool = false;
    let vHasVal: bool = false;
    let vVal: f64 = 0.0;
    let stFlag: u8 = 0u8;
    unsafe {
      let fv: MoFlatVar = flat.vars[i];
      vNameId = fv.nameId;
      vTypeId = fv.typeNameId;
      vVar = fv.variability;
      vCaus = fv.causality;
      vFlow = fv.isFlow;
      vHasVal = fv.hasValue;
      vVal = fv.value;
      stFlag = isState[i];
    }
    let name: String = moPoolToString(flat.pool, vNameId);
    let dType: i32 = moMapType(flat.pool, vTypeId);
    let dVar: i32 = moMapVariability(vVar);
    let dCaus: i32 = moMapCausality(vCaus);
    let dFlags: i32 = DAE_VFLAG_NONE;
    if (vFlow) dFlags = dFlags | DAE_VFLAG_FLOW;
    if (stFlag != 0u8 && dVar == DAE_VAR_CONTINUOUS) dFlags = dFlags | DAE_VFLAG_STATE;
    let startVal: f64 = vVal if vHasVal else 0.0;
    let vid: i32 = daeAddVar(m, name, dType, dVar, dCaus, dFlags, startVal);
    unsafe { varMap[i] = vid; }
  }

  // Pass 3: lower equations (including potential-equality & KCL flow-sum eqs)
  for (let i: i32 = 0; i < flat.eqCount; i += 1) {
    let isInit: bool = false;
    let isConn: bool = false;
    let lhsId: i32 = -1;
    let rhsId: i32 = -1;
    unsafe {
      let eq: MoEquation = flat.eqs[i];
      isInit = eq.isInitial;
      isConn = eq.isConnect;
      lhsId = eq.lhsExpr;
      rhsId = eq.rhsExpr;
    }
    let dl: i32 = moLowerExprToDae(flat, m, varMap, lhsId);
    let dr: i32 = moLowerExprToDae(flat, m, varMap, rhsId);
    let eqKind: i32 = DAE_EQ_SIMPLE;
    if (isConn) eqKind = DAE_EQ_CONNECT;
    else if (isInit) eqKind = DAE_EQ_INITIAL;
    let _ = daeAddEq(m, eqKind, dl, dr, DAE_EFLAG_NONE);
  }

  return m;
}

// End-to-end helper: parse Modelica source -> flatten rootClassLit -> DaeModel -> FMI 3.0 XML.
export function moSourceToFmu3Xml(srcPtr: usize, srcLen: i32, rootClassLit: u8*): String {
  let prog = moParseProgram(srcPtr, srcLen);
  let flat = moFlattenModel(prog, rootClassLit);
  let dae: DaeModel = moFlatToDaeModel(flat);
  let tok: String = "modelscript-fmu3";
  return daeEmitFmu3Xml(dae, tok);
}
