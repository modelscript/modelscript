// SPDX-License-Identifier: AGPL-3.0-or-later
// Clean SoA Linear-Memory DAEBuilder for Modelica & ModelScript Modeling.
// Bridges directly into DAEModel (std/dae/dae-model.ms) for BLT/Pantelides/Dual-AD simulation.

import { stdAlloc } from "../alloc/arena";
import { hashMapU64Get, hashMapU64New, hashMapU64Set } from "../collections/hashmap-u64";
import { stringInternerIntern, stringInternerLen, stringInternerNew, stringInternerPtr } from "../text/interner";
import { diagBufNew, stdBufByte, stdBufDataPtr, stdBufI32, stdBufLen, stdBufNew, stdBufSlice, stdBufStr } from "../text/buf";
import { floorF64 } from "../math/ad-dual-unboxed";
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
import {
  CUSTOM_OP_ABS,
  CUSTOM_OP_ACOS,
  CUSTOM_OP_ASIN,
  CUSTOM_OP_ATAN,
  CUSTOM_OP_ATAN2,
  CUSTOM_OP_CEIL,
  CUSTOM_OP_COS,
  CUSTOM_OP_COSH,
  CUSTOM_OP_EXP,
  CUSTOM_OP_FLOOR,
  CUSTOM_OP_LOG,
  CUSTOM_OP_MOD,
  CUSTOM_OP_REM,
  CUSTOM_OP_SIN,
  CUSTOM_OP_SINH,
  CUSTOM_OP_TANH,
  DAE_CMP_EQ,
  DAE_CMP_GE,
  DAE_CMP_GT,
  DAE_CMP_LE,
  DAE_CMP_LT,
  DAE_CMP_NE,
  DAE_TYPE_BOOL,
  DAE_TYPE_ENUM,
  DAE_TYPE_INT,
  DAE_TYPE_REAL,
  DAE_TYPE_STRING,
  DAE_VAR_CONST,
  DAE_VAR_CONTINUOUS,
  DAE_VAR_DISCRETE,
  DAE_VAR_PARAM,
  daeActiveVarCount,
  daeActiveVarNameLen,
  daeActiveVarNamePtr,
  daeAssert,
  daeAssertInitial,
  daeCompletedSteps,
  daeDer,
  daeDynamicNew,
  daeEq,
  daeExprAdd,
  daeExprChange,
  daeExprCmp,
  daeExprConst,
  daeExprCustom1,
  daeExprCustom2,
  daeExprDiv,
  daeExprEdge,
  daeExprIf,
  daeExprInitial,
  daeExprMul,
  daeExprNeg,
  daeExprPow,
  daeExprPre,
  daeExprSample,
  daeExprSub,
  daeExprTable1D,
  daeExprTable2D,
  daeExprTerminal,
  daeExprTime,
  daeExprVar,
  daeFindCustomOp,
  daeInitialEq,
  daeParam,
  daeRegisterCustomOp,
  daeStructuralSimplify,
  daeTerminate,
  daeTerminated,
  daeTypedVar,
  daeVar,
  daeWhenAssert,
  daeWhenAssign,
  daeWhenReinit,
  daeWhenTerminate,
} from "./dae-model";

export newtype VarId = i32;
export newtype ExprId = i32;
export newtype EqId = i32;

export enum DaeCausality {
  Local = 0,
  Input = 1,
  Output = 2,
}

export enum DaeExprKind {
  Int = 1,
  Real = 2,
  Bool = 3,
  Str = 4,
  Var = 5,
  Der = 6,
  Neg = 7,
  Bin = 8,
  Call = 9,
  If = 10,
}

export enum DaeBinOp {
  Add = 1,
  Sub = 2,
  Mul = 3,
  Div = 4,
  Pow = 5,
  Eq = 6,
  Ne = 7,
  Lt = 8,
  Le = 9,
  Gt = 10,
  Ge = 11,
}

export enum DaeEqKind {
  Simple = 1,
  Initial = 2,
  When = 3,
  Assert = 4,
  Connect = 5,
  For = 6,
  If = 7,
  Removed = 99,
}

// Causality
export const DAE_CAUS_LOCAL: i32 = 0;
export const DAE_CAUS_INPUT: i32 = 1;
export const DAE_CAUS_OUTPUT: i32 = 2;

// Variable flags
export const DAE_VFLAG_NONE: i32 = 0;
export const DAE_VFLAG_FLOW: i32 = 1;
export const DAE_VFLAG_STREAM: i32 = 2;
export const DAE_VFLAG_PROTECTED: i32 = 4;
export const DAE_VFLAG_FINAL: i32 = 8;
export const DAE_VFLAG_EVALUATE: i32 = 16;
export const DAE_VFLAG_INNER: i32 = 32;
export const DAE_VFLAG_OUTER: i32 = 64;

// Expression kinds
export const DB_EXPR_INT: i32 = 1;
export const DB_EXPR_REAL: i32 = 2;
export const DB_EXPR_BOOL: i32 = 3;
export const DB_EXPR_STR: i32 = 4;
export const DB_EXPR_VAR: i32 = 5;
export const DB_EXPR_DER: i32 = 6;
export const DB_EXPR_NEG: i32 = 7;
export const DB_EXPR_BIN: i32 = 8;
export const DB_EXPR_CALL: i32 = 9;
export const DB_EXPR_IF: i32 = 10;

// Binary operators
export const DB_OP_ADD: i32 = 1;
export const DB_OP_SUB: i32 = 2;
export const DB_OP_MUL: i32 = 3;
export const DB_OP_DIV: i32 = 4;
export const DB_OP_POW: i32 = 5;
export const DB_OP_EQ: i32 = 6;
export const DB_OP_NE: i32 = 7;
export const DB_OP_LT: i32 = 8;
export const DB_OP_LE: i32 = 9;
export const DB_OP_GT: i32 = 10;
export const DB_OP_GE: i32 = 11;

// Equation kinds
export const DB_EQ_SIMPLE: i32 = 1;
export const DB_EQ_INITIAL: i32 = 2;
export const DB_EQ_WHEN: i32 = 3;
export const DB_EQ_ASSERT: i32 = 4;
export const DB_EQ_CONNECT: i32 = 5;
export const DB_EQ_FOR: i32 = 6;
export const DB_EQ_IF: i32 = 7;
export const DB_EQ_REMOVED: i32 = 99;

// Builtin function IDs for DB_EXPR_CALL
export const DB_FN_TIME: i32 = 1;
export const DB_FN_SIN: i32 = 2;
export const DB_FN_COS: i32 = 3;
export const DB_FN_EXP: i32 = 4;
export const DB_FN_LOG: i32 = 5;
export const DB_FN_SQRT: i32 = 6;
export const DB_FN_ABS: i32 = 7;
export const DB_FN_MIN: i32 = 8;
export const DB_FN_MAX: i32 = 9;
export const DB_FN_EDGE: i32 = 10;
export const DB_FN_PRE: i32 = 11;
export const DB_FN_SAMPLE: i32 = 12;
export const DB_FN_REINIT: i32 = 13;
export const DB_FN_TAN: i32 = 14;
export const DB_FN_ASIN: i32 = 15;
export const DB_FN_ACOS: i32 = 16;
export const DB_FN_ATAN: i32 = 17;
export const DB_FN_ATAN2: i32 = 18;
export const DB_FN_SINH: i32 = 19;
export const DB_FN_COSH: i32 = 20;
export const DB_FN_TANH: i32 = 21;
export const DB_FN_FLOOR: i32 = 22;
export const DB_FN_CEIL: i32 = 23;
export const DB_FN_MOD: i32 = 24;
export const DB_FN_REM: i32 = 25;
export const DB_FN_SIGN: i32 = 26;
export const DB_FN_DELAY: i32 = 27;
export const DB_FN_PREVIOUS: i32 = 28;
export const DB_FN_INTERVAL: i32 = 29;
export const DB_FN_HOLD: i32 = 30;
export const DB_FN_SUBSAMPLE: i32 = 31;
export const DB_FN_SUPERSAMPLE: i32 = 32;
export const DB_FN_CLOCK: i32 = 33;
export const DB_FN_INITIAL: i32 = 34;
export const DB_FN_TERMINAL: i32 = 35;
export const DB_FN_ASSERT: i32 = 36;
export const DB_FN_TERMINATE: i32 = 37;
export const DB_FN_CHANGE: i32 = 38;
export const DB_FN_TABLE1D: i32 = 39;
export const DB_FN_TABLE2D: i32 = 40;
export const DB_FN_DEF_INSTREAM: i32 = 901;
export const DB_FN_DEF_ACTSTREAM: i32 = 902;
export const DB_FN_DEF_CARD: i32 = 903;
export const DB_FN_DEF_ISROOT: i32 = 904;

export struct DaeVarRec {
  nameId: i32;
  varType: i32;
  variability: i32;
  causality: i32;
  flags: i32;
  startVal: f64;
  hasStart: i32;
  bindExpr: i32;
  unitId: i32;
  displayUnitId: i32;
  descId: i32;
  shapePtr: usize;
  removed: i32;
}

export struct DaeExprRec {
  kind: i32;
  op: i32;
  data1: i32;
  left: i32;
  right: i32;
  extra: i32;
  realVal: f64;
}

export struct DaeEqRec {
  kind: i32;
  lhs: i32;
  rhs: i32;
  isInitial: i32;
  modeId: i32;
  startByte: i32;
  endByte: i32;
}

export struct DaeBuilder {
  nameId: i32;
  internerPtr: usize;
  diagBufPtr: usize;
  exprDagMap: usize;
  varCount: i32;
  varCap: i32;
  varsPtr: ptr<DaeVarRec>;
  exprCount: i32;
  exprCap: i32;
  exprsPtr: ptr<DaeExprRec>;
  eqCount: i32;
  eqCap: i32;
  eqsPtr: ptr<DaeEqRec>;

  fn create(namePtr: usize, nameLen: i32): ptr<DaeBuilder> {
    return daeBuilderNew(namePtr, nameLen) as ptr<DaeBuilder>;
  }

  fn intern(self: ptr<DaeBuilder>, p: usize, len: i32): i32 {
    return dbIntern(self as usize, p, len);
  }

  fn strPtr(self: ptr<DaeBuilder>, id: i32): usize {
    return dbStrPtr(self as usize, id);
  }

  fn strLen(self: ptr<DaeBuilder>, id: i32): i32 {
    return dbStrLen(self as usize, id);
  }

  fn addVar(
    self: ptr<DaeBuilder>,
    namePtr: usize,
    nameLen: i32,
    varType: i32,
    variability: i32,
    causality: DaeCausality,
    flags: i32,
    startVal: f64
  ): VarId {
    return dbAddVar(
      self as usize,
      namePtr,
      nameLen,
      varType,
      variability,
      causality as i32,
      flags,
      startVal
    ) as VarId;
  }

  fn varPtr(self: ptr<DaeBuilder>, varId: VarId): ptr<DaeVarRec> {
    return dbVarPtr(self as usize, varId as i32) as ptr<DaeVarRec>;
  }

  fn setVarBind(self: ptr<DaeBuilder>, varId: VarId, exprId: ExprId): void {
    dbSetVarBind(self as usize, varId as i32, exprId as i32);
  }

  fn setVarUnit(self: ptr<DaeBuilder>, varId: VarId, unitPtr: usize, unitLen: i32): void {
    dbSetVarUnit(self as usize, varId as i32, unitPtr, unitLen);
  }

  fn findVar(self: ptr<DaeBuilder>, namePtr: usize, nameLen: i32): VarId {
    return dbFindVar(self as usize, namePtr, nameLen) as VarId;
  }

  fn exprPtr(self: ptr<DaeBuilder>, exprId: ExprId): ptr<DaeExprRec> {
    return dbExprPtr(self as usize, exprId as i32) as ptr<DaeExprRec>;
  }

  fn exprReal(self: ptr<DaeBuilder>, val: f64): ExprId {
    return dbExprReal(self as usize, val) as ExprId;
  }

  fn exprInt(self: ptr<DaeBuilder>, val: i32): ExprId {
    return dbExprInt(self as usize, val) as ExprId;
  }

  fn exprVar(self: ptr<DaeBuilder>, varId: VarId): ExprId {
    return dbExprVar(self as usize, varId as i32) as ExprId;
  }

  fn exprDer(self: ptr<DaeBuilder>, innerExprId: ExprId): ExprId {
    return dbExprDer(self as usize, innerExprId as i32) as ExprId;
  }

  fn exprNeg(self: ptr<DaeBuilder>, innerExprId: ExprId): ExprId {
    return dbExprNeg(self as usize, innerExprId as i32) as ExprId;
  }

  fn exprBin(self: ptr<DaeBuilder>, op: DaeBinOp, left: ExprId, right: ExprId): ExprId {
    return dbExprBin(self as usize, op as i32, left as i32, right as i32) as ExprId;
  }

  fn addEq(self: ptr<DaeBuilder>, kind: DaeEqKind, lhs: ExprId, rhs: ExprId, isInitial: bool): EqId {
    return dbAddEq(self as usize, kind as i32, lhs as i32, rhs as i32, isInitial ? 1 : 0) as EqId;
  }

  fn eqPtr(self: ptr<DaeBuilder>, eqId: EqId): ptr<DaeEqRec> {
    return dbEqPtr(self as usize, eqId as i32) as ptr<DaeEqRec>;
  }

  fn toModel(self: ptr<DaeBuilder>): usize {
    return daeBuilderToModel(self as usize);
  }
}

export fn daeBuilderNew(namePtr: usize, nameLen: i32): usize {
  let bp: usize = stdAlloc(sizeof(DaeBuilder));
  let b: DaeBuilder = changetype<DaeBuilder>(bp);
  b.internerPtr = stringInternerNew(0, 256, 8192);
  b.diagBufPtr = diagBufNew(0, 32);
  b.exprDagMap = hashMapU64New(0, 512);
  b.nameId = stringInternerIntern(b.internerPtr, namePtr, nameLen);

  b.varCount = 0;
  b.varCap = 64;
  b.varsPtr = stdAlloc(b.varCap * sizeof(DaeVarRec)) as ptr<DaeVarRec>;

  b.exprCount = 0;
  b.exprCap = 256;
  b.exprsPtr = stdAlloc(b.exprCap * sizeof(DaeExprRec)) as ptr<DaeExprRec>;

  b.eqCount = 0;
  b.eqCap = 128;
  b.eqsPtr = stdAlloc(b.eqCap * sizeof(DaeEqRec)) as ptr<DaeEqRec>;
  return bp;
}

export fn dbIntern(bp: usize, p: usize, len: i32): i32 {
  return stringInternerIntern(changetype<DaeBuilder>(bp).internerPtr, p, len);
}

export fn dbStrPtr(bp: usize, id: i32): usize {
  return stringInternerPtr(changetype<DaeBuilder>(bp).internerPtr, id);
}

export fn dbStrLen(bp: usize, id: i32): i32 {
  return stringInternerLen(changetype<DaeBuilder>(bp).internerPtr, id);
}

export fn dbAddVar(
  bp: usize,
  namePtr: usize,
  nameLen: i32,
  varType: i32,
  variability: i32,
  causality: i32,
  flags: i32,
  startVal: f64
): i32 {
  let b: DaeBuilder = changetype<DaeBuilder>(bp);
  if (b.varCount >= b.varCap) {
    let nc: i32 = b.varCap * 2;
    let nv: ptr<DaeVarRec> = stdAlloc(nc * sizeof(DaeVarRec)) as ptr<DaeVarRec>;
    memory.copy(nv as usize, b.varsPtr as usize, b.varCount * sizeof(DaeVarRec));
    b.varsPtr = nv;
    b.varCap = nc;
  }
  let id: i32 = b.varCount;
  let v: DaeVarRec = changetype<DaeVarRec>((b.varsPtr as usize) + ((id * sizeof(DaeVarRec)) as usize));
  v.nameId = dbIntern(bp, namePtr, nameLen);
  v.varType = varType;
  v.variability = variability;
  v.causality = causality;
  v.flags = flags;
  v.startVal = startVal;
  v.hasStart = 1;
  v.bindExpr = -1;
  v.unitId = -1;
  v.displayUnitId = -1;
  v.descId = -1;
  v.shapePtr = 0;
  v.removed = 0;
  b.varCount = id + 1;
  return id;
}

export fn dbSetVarShape(bp: usize, varId: i32, shapePtr: usize): void {
  let vp: usize = dbVarPtr(bp, varId);
  if (vp != 0) changetype<DaeVarRec>(vp).shapePtr = shapePtr;
}

export fn dbVarShape(bp: usize, varId: i32): usize {
  let vp: usize = dbVarPtr(bp, varId);
  return vp != 0 ? changetype<DaeVarRec>(vp).shapePtr : 0;
}

export fn dbVarPtr(bp: usize, varId: i32): usize {
  let b: DaeBuilder = changetype<DaeBuilder>(bp);
  if (varId < 0 || varId >= b.varCount) return 0;
  return (b.varsPtr as usize) + ((varId * sizeof(DaeVarRec)) as usize);
}

export fn dbSetVarBind(bp: usize, varId: i32, exprId: i32): void {
  let vp: usize = dbVarPtr(bp, varId);
  if (vp != 0) changetype<DaeVarRec>(vp).bindExpr = exprId;
}

export fn dbSetVarUnit(bp: usize, varId: i32, unitPtr: usize, unitLen: i32): void {
  let vp: usize = dbVarPtr(bp, varId);
  if (vp != 0 && unitPtr != 0 && unitLen > 0) {
    changetype<DaeVarRec>(vp).unitId = dbIntern(bp, unitPtr, unitLen);
  }
}

export fn dbFindVar(bp: usize, namePtr: usize, nameLen: i32): i32 {
  let b: DaeBuilder = changetype<DaeBuilder>(bp);
  let targetId: i32 = dbIntern(bp, namePtr, nameLen);
  for (let i: i32 = 0; i < b.varCount; i += 1) {
    let v: DaeVarRec = changetype<DaeVarRec>((b.varsPtr as usize) + ((i * sizeof(DaeVarRec)) as usize));
    if (v.removed == 0 && v.nameId == targetId) return i;
  }
  return -1;
}

function dbAllocExpr(bp: usize): i32 {
  let b: DaeBuilder = changetype<DaeBuilder>(bp);
  if (b.exprCount >= b.exprCap) {
    let nc: i32 = b.exprCap * 2;
    let ne: ptr<DaeExprRec> = stdAlloc(nc * sizeof(DaeExprRec)) as ptr<DaeExprRec>;
    memory.copy(ne as usize, b.exprsPtr as usize, b.exprCount * sizeof(DaeExprRec));
    b.exprsPtr = ne;
    b.exprCap = nc;
  }
  let id: i32 = b.exprCount;
  b.exprCount = id + 1;
  return id;
}

export fn dbExprPtr(bp: usize, exprId: i32): usize {
  let b: DaeBuilder = changetype<DaeBuilder>(bp);
  if (exprId < 0 || exprId >= b.exprCount) return 0;
  return (b.exprsPtr as usize) + ((exprId * sizeof(DaeExprRec)) as usize);
}

export fn dbExprReal(bp: usize, val: f64): i32 {
  let id: i32 = dbAllocExpr(bp);
  let e: DaeExprRec = changetype<DaeExprRec>(dbExprPtr(bp, id));
  e.kind = DB_EXPR_REAL;
  e.realVal = val;
  return id;
}

export fn dbExprInt(bp: usize, val: i32): i32 {
  let id: i32 = dbAllocExpr(bp);
  let e: DaeExprRec = changetype<DaeExprRec>(dbExprPtr(bp, id));
  e.kind = DB_EXPR_INT;
  e.data1 = val;
  e.realVal = val as f64;
  return id;
}

fn exprDagKey(kind: i32, op: i32, a: i32, b: i32): u64 {
  let hi: u64 = (((kind & 255) as u64) << (24 as u64)) | (((op & 255) as u64) << (16 as u64)) | ((a & 65535) as u64);
  let lo: u64 = ((a as u64) * (2654435761 as u64)) ^ ((b as u64) & (0xFFFFFFFF as u64));
  return (hi << (32 as u64)) | (lo & (0xFFFFFFFF as u64));
}

export fn dbExprVar(bp: usize, varId: i32): i32 {
  let b: DaeBuilder = changetype<DaeBuilder>(bp);
  let key: u64 = exprDagKey(DB_EXPR_VAR, 0, varId, 0);
  let hit: i64 = hashMapU64Get(b.exprDagMap, key, -1 as i64);
  if (hit >= 0) {
    let eHit: DaeExprRec = changetype<DaeExprRec>(dbExprPtr(bp, hit as i32));
    if (eHit.kind == DB_EXPR_VAR && eHit.data1 == varId) return hit as i32;
  }
  let id: i32 = dbAllocExpr(bp);
  let e: DaeExprRec = changetype<DaeExprRec>(dbExprPtr(bp, id));
  e.kind = DB_EXPR_VAR;
  e.data1 = varId;
  hashMapU64Set(b.exprDagMap, key, id as i64);
  return id;
}

export fn dbExprDer(bp: usize, innerExprId: i32): i32 {
  let b: DaeBuilder = changetype<DaeBuilder>(bp);
  let key: u64 = exprDagKey(DB_EXPR_DER, 0, innerExprId, 0);
  let hit: i64 = hashMapU64Get(b.exprDagMap, key, -1 as i64);
  if (hit >= 0) {
    let eHit: DaeExprRec = changetype<DaeExprRec>(dbExprPtr(bp, hit as i32));
    if (eHit.kind == DB_EXPR_DER && eHit.left == innerExprId) return hit as i32;
  }
  let id: i32 = dbAllocExpr(bp);
  let e: DaeExprRec = changetype<DaeExprRec>(dbExprPtr(bp, id));
  e.kind = DB_EXPR_DER;
  e.left = innerExprId;
  hashMapU64Set(b.exprDagMap, key, id as i64);
  return id;
}

export fn dbExprNeg(bp: usize, innerExprId: i32): i32 {
  let b: DaeBuilder = changetype<DaeBuilder>(bp);
  let key: u64 = exprDagKey(DB_EXPR_NEG, 0, innerExprId, 0);
  let hit: i64 = hashMapU64Get(b.exprDagMap, key, -1 as i64);
  if (hit >= 0) {
    let eHit: DaeExprRec = changetype<DaeExprRec>(dbExprPtr(bp, hit as i32));
    if (eHit.kind == DB_EXPR_NEG && eHit.left == innerExprId) return hit as i32;
  }
  let id: i32 = dbAllocExpr(bp);
  let e: DaeExprRec = changetype<DaeExprRec>(dbExprPtr(bp, id));
  e.kind = DB_EXPR_NEG;
  e.left = innerExprId;
  hashMapU64Set(b.exprDagMap, key, id as i64);
  return id;
}

export fn dbExprBin(bp: usize, op: i32, left: i32, right: i32): i32 {
  let b: DaeBuilder = changetype<DaeBuilder>(bp);
  let key: u64 = exprDagKey(DB_EXPR_BIN, op, left, right);
  let hit: i64 = hashMapU64Get(b.exprDagMap, key, -1 as i64);
  if (hit >= 0) {
    let eHit: DaeExprRec = changetype<DaeExprRec>(dbExprPtr(bp, hit as i32));
    if (eHit.kind == DB_EXPR_BIN && eHit.op == op && eHit.left == left && eHit.right == right) return hit as i32;
  }
  let id: i32 = dbAllocExpr(bp);
  let e: DaeExprRec = changetype<DaeExprRec>(dbExprPtr(bp, id));
  e.kind = DB_EXPR_BIN;
  e.op = op;
  e.left = left;
  e.right = right;
  hashMapU64Set(b.exprDagMap, key, id as i64);
  return id;
}

export fn dbExprCall(bp: usize, fnId: i32, arg0: i32, arg1: i32): i32 {
  let id: i32 = dbAllocExpr(bp);
  let e: DaeExprRec = changetype<DaeExprRec>(dbExprPtr(bp, id));
  e.kind = DB_EXPR_CALL;
  e.data1 = fnId;
  e.left = arg0;
  e.right = arg1;
  return id;
}

export fn dbExprIf(bp: usize, condId: i32, thenId: i32, elseId: i32): i32 {
  let id: i32 = dbAllocExpr(bp);
  let e: DaeExprRec = changetype<DaeExprRec>(dbExprPtr(bp, id));
  e.kind = DB_EXPR_IF;
  e.data1 = condId;
  e.left = thenId;
  e.right = elseId;
  return id;
}

export fn dbExprTime(bp: usize): i32 {
  return dbExprCall(bp, DB_FN_TIME, -1, -1);
}

export fn dbAddEq(bp: usize, kind: i32, lhs: i32, rhs: i32, isInitial: i32): i32 {
  let b: DaeBuilder = changetype<DaeBuilder>(bp);
  if (b.eqCount >= b.eqCap) {
    let nc: i32 = b.eqCap * 2;
    let nq: ptr<DaeEqRec> = stdAlloc(nc * sizeof(DaeEqRec)) as ptr<DaeEqRec>;
    memory.copy(nq as usize, b.eqsPtr as usize, b.eqCount * sizeof(DaeEqRec));
    b.eqsPtr = nq;
    b.eqCap = nc;
  }
  let id: i32 = b.eqCount;
  let eq: DaeEqRec = changetype<DaeEqRec>((b.eqsPtr as usize) + ((id * sizeof(DaeEqRec)) as usize));
  eq.kind = kind;
  eq.lhs = lhs;
  eq.rhs = rhs;
  eq.isInitial = isInitial;
  eq.modeId = -1;
  eq.startByte = 0;
  eq.endByte = 0;
  b.eqCount = id + 1;
  return id;
}

export fn dbSetEqMode(bp: usize, eqId: i32, modeId: i32): void {
  let ep: usize = dbEqPtr(bp, eqId);
  if (ep != 0) changetype<DaeEqRec>(ep).modeId = modeId;
}

export fn dbEqMode(bp: usize, eqId: i32): i32 {
  let ep: usize = dbEqPtr(bp, eqId);
  return ep != 0 ? changetype<DaeEqRec>(ep).modeId : -1;
}

function cloneExprInto(dstBp: usize, srcBp: usize, srcExprId: i32, varMap: ptr<i32>): i32 {
  let ep: usize = dbExprPtr(srcBp, srcExprId);
  if (ep == 0) return dbExprReal(dstBp, 0.0);
  let e: DaeExprRec = changetype<DaeExprRec>(ep);
  if (e.kind == DB_EXPR_REAL) return dbExprReal(dstBp, e.realVal);
  if (e.kind == DB_EXPR_INT) return dbExprInt(dstBp, e.data1);
  if (e.kind == DB_EXPR_VAR) return dbExprVar(dstBp, varMap[e.data1]);
  if (e.kind == DB_EXPR_DER) return dbExprDer(dstBp, cloneExprInto(dstBp, srcBp, e.left, varMap));
  if (e.kind == DB_EXPR_NEG) return dbExprNeg(dstBp, cloneExprInto(dstBp, srcBp, e.left, varMap));
  if (e.kind == DB_EXPR_BIN) {
    let l: i32 = cloneExprInto(dstBp, srcBp, e.left, varMap);
    let r: i32 = cloneExprInto(dstBp, srcBp, e.right, varMap);
    return dbExprBin(dstBp, e.op, l, r);
  }
  if (e.kind == DB_EXPR_CALL) {
    let a0: i32 = e.left >= 0 ? cloneExprInto(dstBp, srcBp, e.left, varMap) : -1;
    let a1: i32 = e.right >= 0 ? cloneExprInto(dstBp, srcBp, e.right, varMap) : -1;
    return dbExprCall(dstBp, e.data1, a0, a1);
  }
  if (e.kind == DB_EXPR_IF) {
    let c: i32 = cloneExprInto(dstBp, srcBp, e.data1, varMap);
    let t: i32 = cloneExprInto(dstBp, srcBp, e.left, varMap);
    let f: i32 = cloneExprInto(dstBp, srcBp, e.right, varMap);
    return dbExprIf(dstBp, c, t, f);
  }
  return dbExprReal(dstBp, 0.0);
}

// Composes a cached sub-component DaeBuilder `srcBp` into `dstBp` under `prefix.` (incremental linking).
export fn dbComposeInto(dstBp: usize, srcBp: usize, prefixPtr: usize, prefixLen: i32): i32 {
  let src: DaeBuilder = changetype<DaeBuilder>(srcBp);
  let varMap: ptr<i32> = stdAlloc((src.varCount > 0 ? src.varCount : 1) * 4) as ptr<i32>;
  let firstVar: i32 = -1;

  for (let i: i32 = 0; i < src.varCount; i += 1) {
    let sv: DaeVarRec = changetype<DaeVarRec>(dbVarPtr(srcBp, i));
    if (sv.removed != 0) {
      varMap[i] = -1;
      continue;
    }
    let nb: usize = stdBufNew(prefixLen + dbStrLen(srcBp, sv.nameId) + 4);
    if (prefixLen > 0) {
      stdBufSlice(nb, prefixPtr, prefixLen);
      stdBufByte(nb, 46); // '.'
    }
    stdBufSlice(nb, dbStrPtr(srcBp, sv.nameId), dbStrLen(srcBp, sv.nameId));
    let newId: i32 = dbAddVar(
      dstBp,
      stdBufDataPtr(nb),
      stdBufLen(nb),
      sv.varType,
      sv.variability,
      sv.causality,
      sv.flags,
      sv.startVal
    );
    dbSetVarShape(dstBp, newId, sv.shapePtr);
    varMap[i] = newId;
    if (firstVar < 0) firstVar = newId;
  }

  for (let i: i32 = 0; i < src.varCount; i += 1) {
    if (varMap[i] < 0) continue;
    let sv: DaeVarRec = changetype<DaeVarRec>(dbVarPtr(srcBp, i));
    if (sv.bindExpr >= 0) {
      dbSetVarBind(dstBp, varMap[i], cloneExprInto(dstBp, srcBp, sv.bindExpr, varMap));
    }
  }

  for (let i: i32 = 0; i < src.eqCount; i += 1) {
    let eq: DaeEqRec = changetype<DaeEqRec>(dbEqPtr(srcBp, i));
    if (eq.kind == DB_EQ_REMOVED) continue;
    let nl: i32 = cloneExprInto(dstBp, srcBp, eq.lhs, varMap);
    let nr: i32 = cloneExprInto(dstBp, srcBp, eq.rhs, varMap);
    let neqId: i32 = dbAddEq(dstBp, eq.kind, nl, nr, eq.isInitial);
    dbSetEqMode(dstBp, neqId, eq.modeId);
  }
  return firstVar;
}

export fn dbEqPtr(bp: usize, eqId: i32): usize {
  let b: DaeBuilder = changetype<DaeBuilder>(bp);
  if (eqId < 0 || eqId >= b.eqCount) return 0;
  return (b.eqsPtr as usize) + ((eqId * sizeof(DaeEqRec)) as usize);
}

function builtinCustomOp1(mPtr: usize, namePtr: usize, nameLen: i32, kind: i32, a0: i32): i32 {
  let opId: i32 = daeFindCustomOp(namePtr, nameLen);
  if (opId < 0) opId = daeRegisterCustomOp(namePtr, nameLen, 1, kind, 0, 0, 0.0);
  return daeExprCustom1(mPtr, opId, a0);
}

function builtinCustomOp2(mPtr: usize, namePtr: usize, nameLen: i32, kind: i32, a0: i32, a1: i32): i32 {
  let opId: i32 = daeFindCustomOp(namePtr, nameLen);
  if (opId < 0) opId = daeRegisterCustomOp(namePtr, nameLen, 2, kind, 0, 0, 0.0);
  return daeExprCustom2(mPtr, opId, a0, a1);
}

function evalConstDbExpr(bp: usize, exprId: i32, okOut: ptr<i32>): f64 {
  okOut[0] = 0;
  let ep: usize = dbExprPtr(bp, exprId);
  if (ep == 0) return 0.0;
  let e: DaeExprRec = changetype<DaeExprRec>(ep);
  if (e.kind == DB_EXPR_REAL) {
    okOut[0] = 1;
    return e.realVal;
  }
  if (e.kind == DB_EXPR_INT || e.kind == DB_EXPR_BOOL) {
    okOut[0] = 1;
    return e.data1 as f64;
  }
  if (e.kind == DB_EXPR_VAR) {
    let vp: usize = dbVarPtr(bp, e.data1);
    if (vp == 0) return 0.0;
    let v: DaeVarRec = changetype<DaeVarRec>(vp);
    if (v.variability != DAE_VAR_CONST && v.variability != DAE_VAR_PARAM) return 0.0;
    if (v.bindExpr >= 0 && v.bindExpr != exprId) {
      let bv: f64 = evalConstDbExpr(bp, v.bindExpr, okOut);
      if (okOut[0] != 0) return bv;
    }
    if (v.hasStart != 0) {
      okOut[0] = 1;
      return v.startVal;
    }
    return 0.0;
  }
  if (e.kind == DB_EXPR_NEG) {
    return -evalConstDbExpr(bp, e.left, okOut);
  }
  if (e.kind == DB_EXPR_IF) {
    let cond: f64 = evalConstDbExpr(bp, e.data1, okOut);
    if (okOut[0] == 0) return 0.0;
    return cond != 0.0 ? evalConstDbExpr(bp, e.left, okOut) : evalConstDbExpr(bp, e.right, okOut);
  }
  if (e.kind == DB_EXPR_BIN) {
    let lv: f64 = evalConstDbExpr(bp, e.left, okOut);
    if (okOut[0] == 0) return 0.0;
    let rv: f64 = evalConstDbExpr(bp, e.right, okOut);
    if (okOut[0] == 0) return 0.0;
    if (e.op == DB_OP_ADD) return lv + rv;
    if (e.op == DB_OP_SUB) return lv - rv;
    if (e.op == DB_OP_MUL) return lv * rv;
    if (e.op == DB_OP_DIV) {
      if (rv == 0.0) {
        okOut[0] = 0;
        return 0.0;
      }
      return lv / rv;
    }
    if (e.op == DB_OP_POW) return powF64(lv, rv);
    if (e.op == DB_OP_EQ) return lv == rv ? 1.0 : 0.0;
    if (e.op == DB_OP_NE) return lv != rv ? 1.0 : 0.0;
    if (e.op == DB_OP_LT) return lv < rv ? 1.0 : 0.0;
    if (e.op == DB_OP_LE) return lv <= rv ? 1.0 : 0.0;
    if (e.op == DB_OP_GT) return lv > rv ? 1.0 : 0.0;
    if (e.op == DB_OP_GE) return lv >= rv ? 1.0 : 0.0;
  }
  if (e.kind == DB_EXPR_CALL) {
    let fnId: i32 = e.data1;
    if (e.left < 0) return 0.0;
    let av: f64 = evalConstDbExpr(bp, e.left, okOut);
    if (okOut[0] == 0) return 0.0;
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
    if (fnId == DB_FN_LOG) return av > 0.0 ? logF64(av) : 0.0;
    if (fnId == DB_FN_SQRT) return av >= 0.0 ? sqrtF64(av) : 0.0;
    if (fnId == DB_FN_ABS) return fabs(av);
    if (fnId == DB_FN_FLOOR) return -ceilF64(-av);
    if (fnId == DB_FN_CEIL) return ceilF64(av);
    if (fnId == DB_FN_SIGN) return av > 0.0 ? 1.0 : (av < 0.0 ? -1.0 : 0.0);
    if (e.right >= 0) {
      let bv: f64 = evalConstDbExpr(bp, e.right, okOut);
      if (okOut[0] == 0) return 0.0;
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
    okOut[0] = 0;
    return 0.0;
  }
  okOut[0] = 0;
  return 0.0;
}

function isClockExpr(bp: usize, exprId: i32): bool {
  let ep: usize = dbExprPtr(bp, exprId);
  if (ep == 0) return false;
  let e: DaeExprRec = changetype<DaeExprRec>(ep);
  if (e.kind == DB_EXPR_CALL) {
    return e.data1 == DB_FN_CLOCK || e.data1 == DB_FN_SUBSAMPLE || e.data1 == DB_FN_SUPERSAMPLE;
  }
  if (e.kind == DB_EXPR_VAR && e.data1 >= 0) {
    let vp: usize = dbVarPtr(bp, e.data1);
    if (vp != 0) {
      let v: DaeVarRec = changetype<DaeVarRec>(vp);
      if (v.bindExpr >= 0) {
        let bep: usize = dbExprPtr(bp, v.bindExpr);
        if (bep != 0) {
          let be: DaeExprRec = changetype<DaeExprRec>(bep);
          if (be.kind == DB_EXPR_CALL && (be.data1 == DB_FN_CLOCK || be.data1 == DB_FN_SUBSAMPLE || be.data1 == DB_FN_SUPERSAMPLE)) {
            return true;
          }
        }
      }
      let np: usize = dbStrPtr(bp, v.nameId);
      let nl: i32 = dbStrLen(bp, v.nameId);
      if (nl >= 6 && np != 0) {
        if (
          load<u8>(np + ((nl - 6) as usize)) == (46 as u8) &&
          load<u8>(np + ((nl - 5) as usize)) == (99 as u8) &&
          load<u8>(np + ((nl - 4) as usize)) == (108 as u8) &&
          load<u8>(np + ((nl - 3) as usize)) == (111 as u8) &&
          load<u8>(np + ((nl - 2) as usize)) == (99 as u8) &&
          load<u8>(np + ((nl - 1) as usize)) == (107 as u8)
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

function markExprVarRefsDepth(bp: usize, exprId: i32, refs: ptr<i32>, nV: i32, depth: i32): void {
  if (depth > 64) return;
  let ep: usize = dbExprPtr(bp, exprId);
  if (ep == 0) return;
  let e: DaeExprRec = changetype<DaeExprRec>(ep);
  if (e.kind == DB_EXPR_VAR) {
    if (e.data1 >= 0 && e.data1 < nV) refs[e.data1] = 1;
    return;
  }
  if (e.kind == DB_EXPR_DER || e.kind == DB_EXPR_NEG) {
    if (e.left >= 0) markExprVarRefsDepth(bp, e.left, refs, nV, depth + 1);
    return;
  }
  if (e.kind == DB_EXPR_BIN || e.kind == DB_EXPR_CALL) {
    if (e.left >= 0) markExprVarRefsDepth(bp, e.left, refs, nV, depth + 1);
    if (e.right >= 0) markExprVarRefsDepth(bp, e.right, refs, nV, depth + 1);
    return;
  }
  if (e.kind == DB_EXPR_IF) {
    if (e.data1 >= 0) markExprVarRefsDepth(bp, e.data1, refs, nV, depth + 1);
    if (e.left >= 0) markExprVarRefsDepth(bp, e.left, refs, nV, depth + 1);
    if (e.right >= 0) markExprVarRefsDepth(bp, e.right, refs, nV, depth + 1);
  }
}

function lowerExprToModel(bp: usize, exprId: i32, mPtr: usize, varMap: ptr<i32>): i32 {
  let ep: usize = dbExprPtr(bp, exprId);
  if (ep == 0) return daeExprConst(mPtr, 0.0);
  let e: DaeExprRec = changetype<DaeExprRec>(ep);
  if (e.kind == DB_EXPR_REAL) return daeExprConst(mPtr, e.realVal);
  if (e.kind == DB_EXPR_INT || e.kind == DB_EXPR_BOOL) return daeExprConst(mPtr, e.data1 as f64);
  if (e.kind == DB_EXPR_VAR) return daeExprVar(mPtr, varMap[e.data1]);
  if (e.kind == DB_EXPR_DER) {
    let inner: DaeExprRec = changetype<DaeExprRec>(dbExprPtr(bp, e.left));
    if (inner.kind == DB_EXPR_VAR) return daeDer(mPtr, varMap[inner.data1]);
    return daeExprConst(mPtr, 0.0);
  }
  if (e.kind == DB_EXPR_NEG) return daeExprNeg(mPtr, lowerExprToModel(bp, e.left, mPtr, varMap));
  if (e.kind == DB_EXPR_BIN) {
    let l: i32 = lowerExprToModel(bp, e.left, mPtr, varMap);
    let r: i32 = lowerExprToModel(bp, e.right, mPtr, varMap);
    if (e.op == DB_OP_ADD) return daeExprAdd(mPtr, l, r);
    if (e.op == DB_OP_SUB) return daeExprSub(mPtr, l, r);
    if (e.op == DB_OP_MUL) return daeExprMul(mPtr, l, r);
    if (e.op == DB_OP_DIV) return daeExprDiv(mPtr, l, r);
    if (e.op == DB_OP_POW) return daeExprPow(mPtr, l, r);
    if (e.op == DB_OP_LT) return daeExprCmp(mPtr, DAE_CMP_LT, l, r);
    if (e.op == DB_OP_LE) return daeExprCmp(mPtr, DAE_CMP_LE, l, r);
    if (e.op == DB_OP_GT) return daeExprCmp(mPtr, DAE_CMP_GT, l, r);
    if (e.op == DB_OP_GE) return daeExprCmp(mPtr, DAE_CMP_GE, l, r);
    if (e.op == DB_OP_EQ) return daeExprCmp(mPtr, DAE_CMP_EQ, l, r);
    if (e.op == DB_OP_NE) return daeExprCmp(mPtr, DAE_CMP_NE, l, r);
  }
  if (e.kind == DB_EXPR_CALL) {
    if (e.data1 == DB_FN_TIME) return daeExprTime(mPtr);
    if (e.data1 == DB_FN_INITIAL) return daeExprInitial(mPtr);
    if (e.data1 == DB_FN_TERMINAL) return daeExprTerminal(mPtr);
    let a0: i32 = e.left >= 0 ? lowerExprToModel(bp, e.left, mPtr, varMap) : daeExprConst(mPtr, 0.0);
    if (e.data1 == DB_FN_PRE || e.data1 == DB_FN_PREVIOUS) {
      if (e.left >= 0) {
        let le: DaeExprRec = changetype<DaeExprRec>(dbExprPtr(bp, e.left));
        if (le.kind == DB_EXPR_VAR && varMap[le.data1] >= 0) return daeExprPre(mPtr, varMap[le.data1]);
      }
      return a0;
    }
    if (e.data1 == DB_FN_CHANGE) {
      if (e.left >= 0) {
        let le: DaeExprRec = changetype<DaeExprRec>(dbExprPtr(bp, e.left));
        if (le.kind == DB_EXPR_VAR && varMap[le.data1] >= 0) return daeExprChange(mPtr, varMap[le.data1]);
      }
      return daeExprCmp(mPtr, DAE_CMP_NE, a0, a0);
    }
    if (e.data1 == DB_FN_EDGE) return daeExprEdge(mPtr, a0);
    if (e.data1 == DB_FN_SAMPLE) {
      if (e.right >= 0 && isClockExpr(bp, e.right)) {
        let clkTick: i32 = lowerExprToModel(bp, e.right, mPtr, varMap);
        let tmpV: i32 = daeTypedVar(mPtr, "_clk_s" as usize, 6, DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, 0.0);
        daeEq(mPtr, daeExprVar(mPtr, tmpV), daeExprIf(mPtr, clkTick, a0, daeExprPre(mPtr, tmpV)));
        return daeExprVar(mPtr, tmpV);
      }
      let a1: i32 = e.right >= 0 ? lowerExprToModel(bp, e.right, mPtr, varMap) : daeExprConst(mPtr, 1.0);
      return daeExprSample(mPtr, a0, a1);
    }
    if (e.data1 == DB_FN_CLOCK) {
      if (e.right >= 0) {
        let resE: i32 = lowerExprToModel(bp, e.right, mPtr, varMap);
        return daeExprSample(mPtr, daeExprConst(mPtr, 0.0), daeExprDiv(mPtr, a0, resE));
      }
      let periodE: i32 = e.left >= 0 ? a0 : daeExprConst(mPtr, 0.1);
      return daeExprSample(mPtr, daeExprConst(mPtr, 0.0), periodE);
    }
    if (e.data1 == DB_FN_SUBSAMPLE || e.data1 == DB_FN_SUPERSAMPLE) {
      let facE: i32 = e.right >= 0 ? lowerExprToModel(bp, e.right, mPtr, varMap) : daeExprConst(mPtr, 2.0);
      let startE: i32 = daeExprConst(mPtr, 0.0);
      let ivE: i32 = daeExprConst(mPtr, 0.1);
      if (e.left >= 0) {
        let ce: DaeExprRec = changetype<DaeExprRec>(dbExprPtr(bp, e.left));
        if (ce.kind == DB_EXPR_CALL && (ce.data1 == DB_FN_CLOCK || ce.data1 == DB_FN_SAMPLE)) {
          if (ce.right >= 0) {
            startE = ce.left >= 0 ? lowerExprToModel(bp, ce.left, mPtr, varMap) : startE;
            ivE = lowerExprToModel(bp, ce.right, mPtr, varMap);
          } else if (ce.left >= 0) {
            ivE = lowerExprToModel(bp, ce.left, mPtr, varMap);
          }
        }
      }
      let scaledIv: i32 = e.data1 == DB_FN_SUBSAMPLE ? daeExprMul(mPtr, ivE, facE) : daeExprDiv(mPtr, ivE, facE);
      return daeExprSample(mPtr, startE, scaledIv);
    }
    if (e.data1 == DB_FN_INTERVAL) {
      if (e.left >= 0) {
        let lp: usize = dbExprPtr(bp, e.left);
        if (lp != 0) {
          let le: DaeExprRec = changetype<DaeExprRec>(lp);
          if (le.kind == DB_EXPR_CALL && (le.data1 == DB_FN_CLOCK || le.data1 == DB_FN_SAMPLE)) {
            if (le.right >= 0) return lowerExprToModel(bp, le.right, mPtr, varMap);
            if (le.left >= 0) return lowerExprToModel(bp, le.left, mPtr, varMap);
          }
          if (le.kind == DB_EXPR_VAR) {
            let vp: usize = dbVarPtr(bp, le.data1);
            if (vp != 0 && changetype<DaeVarRec>(vp).bindExpr >= 0) {
              let be: DaeExprRec = changetype<DaeExprRec>(dbExprPtr(bp, changetype<DaeVarRec>(vp).bindExpr));
              if (be.kind == DB_EXPR_CALL && (be.data1 == DB_FN_CLOCK || be.data1 == DB_FN_SAMPLE)) {
                if (be.right >= 0) return lowerExprToModel(bp, be.right, mPtr, varMap);
                if (be.left >= 0) return lowerExprToModel(bp, be.left, mPtr, varMap);
              }
            }
          }
        }
        return a0;
      }
      return daeExprConst(mPtr, 0.1);
    }
    if (e.data1 == DB_FN_HOLD) return a0;
    if (e.data1 == DB_FN_SIN) return builtinCustomOp1(mPtr, "sin" as usize, 3, CUSTOM_OP_SIN, a0);
    if (e.data1 == DB_FN_COS) return builtinCustomOp1(mPtr, "cos" as usize, 3, CUSTOM_OP_COS, a0);
    if (e.data1 == DB_FN_EXP) return builtinCustomOp1(mPtr, "exp" as usize, 3, CUSTOM_OP_EXP, a0);
    if (e.data1 == DB_FN_LOG) return builtinCustomOp1(mPtr, "log" as usize, 3, CUSTOM_OP_LOG, a0);
    if (e.data1 == DB_FN_SQRT) return daeExprPow(mPtr, a0, daeExprConst(mPtr, 0.5));
    if (e.data1 == DB_FN_ABS) return builtinCustomOp1(mPtr, "abs" as usize, 3, CUSTOM_OP_ABS, a0);
    if (e.data1 == DB_FN_ASIN) return builtinCustomOp1(mPtr, "asin" as usize, 4, CUSTOM_OP_ASIN, a0);
    if (e.data1 == DB_FN_ACOS) return builtinCustomOp1(mPtr, "acos" as usize, 4, CUSTOM_OP_ACOS, a0);
    if (e.data1 == DB_FN_ATAN) return builtinCustomOp1(mPtr, "atan" as usize, 4, CUSTOM_OP_ATAN, a0);
    if (e.data1 == DB_FN_ATAN2) {
      let a1: i32 = e.right >= 0 ? lowerExprToModel(bp, e.right, mPtr, varMap) : daeExprConst(mPtr, 1.0);
      return builtinCustomOp2(mPtr, "atan2" as usize, 5, CUSTOM_OP_ATAN2, a0, a1);
    }
    if (e.data1 == DB_FN_FLOOR) return builtinCustomOp1(mPtr, "floor" as usize, 5, CUSTOM_OP_FLOOR, a0);
    if (e.data1 == DB_FN_CEIL) return builtinCustomOp1(mPtr, "ceil" as usize, 4, CUSTOM_OP_CEIL, a0);
    if (e.data1 == DB_FN_MOD) {
      let a1: i32 = e.right >= 0 ? lowerExprToModel(bp, e.right, mPtr, varMap) : daeExprConst(mPtr, 1.0);
      return builtinCustomOp2(mPtr, "mod" as usize, 3, CUSTOM_OP_MOD, a0, a1);
    }
    if (e.data1 == DB_FN_REM) {
      let a1: i32 = e.right >= 0 ? lowerExprToModel(bp, e.right, mPtr, varMap) : daeExprConst(mPtr, 1.0);
      return builtinCustomOp2(mPtr, "rem" as usize, 3, CUSTOM_OP_REM, a0, a1);
    }
    if (e.data1 == DB_FN_MIN) {
      let a1: i32 = e.right >= 0 ? lowerExprToModel(bp, e.right, mPtr, varMap) : a0;
      return daeExprIf(mPtr, daeExprCmp(mPtr, DAE_CMP_LT, a0, a1), a0, a1);
    }
    if (e.data1 == DB_FN_MAX) {
      let a1: i32 = e.right >= 0 ? lowerExprToModel(bp, e.right, mPtr, varMap) : a0;
      return daeExprIf(mPtr, daeExprCmp(mPtr, DAE_CMP_GT, a0, a1), a0, a1);
    }
    if (e.data1 == DB_FN_TAN) {
      let s0: i32 = builtinCustomOp1(mPtr, "sin" as usize, 3, CUSTOM_OP_SIN, a0);
      let c0: i32 = builtinCustomOp1(mPtr, "cos" as usize, 3, CUSTOM_OP_COS, a0);
      return daeExprDiv(mPtr, s0, c0);
    }
    if (e.data1 == DB_FN_SINH) return builtinCustomOp1(mPtr, "sinh" as usize, 4, CUSTOM_OP_SINH, a0);
    if (e.data1 == DB_FN_COSH) return builtinCustomOp1(mPtr, "cosh" as usize, 4, CUSTOM_OP_COSH, a0);
    if (e.data1 == DB_FN_TANH) return builtinCustomOp1(mPtr, "tanh" as usize, 4, CUSTOM_OP_TANH, a0);
    if (e.data1 == DB_FN_SIGN) {
      let gtZ: i32 = daeExprCmp(mPtr, DAE_CMP_GT, a0, daeExprConst(mPtr, 0.0));
      let ltZ: i32 = daeExprCmp(mPtr, DAE_CMP_LT, a0, daeExprConst(mPtr, 0.0));
      return daeExprIf(mPtr, gtZ, daeExprConst(mPtr, 1.0), daeExprIf(mPtr, ltZ, daeExprConst(mPtr, -1.0), daeExprConst(mPtr, 0.0)));
    }
    return a0;
  }
  if (e.kind == DB_EXPR_IF) {
    let c: i32 = lowerExprToModel(bp, e.data1, mPtr, varMap);
    let t: i32 = lowerExprToModel(bp, e.left, mPtr, varMap);
    let f: i32 = lowerExprToModel(bp, e.right, mPtr, varMap);
    return daeExprIf(mPtr, c, t, f);
  }
  return daeExprConst(mPtr, 0.0);
}

// Bridges DaeBuilder into a DAE_KIND_DYNAMIC DAEModel for BLT/Pantelides/daeSolve.
export fn daeBuilderToModel(bp: usize): usize {
  let b: DaeBuilder = changetype<DaeBuilder>(bp);
  let mPtr: usize = daeDynamicNew();
  let nV: i32 = b.varCount > 0 ? b.varCount : 1;
  let varMap: ptr<i32> = stdAlloc(nV * 4) as ptr<i32>;
  let hasWhenAssign: ptr<i32> = stdAlloc(nV * 4) as ptr<i32>;
  let hasSimpleEq: ptr<i32> = stdAlloc(nV * 4) as ptr<i32>;
  let hasEqRef: ptr<i32> = stdAlloc(nV * 4) as ptr<i32>;
  let evalOkBox: ptr<i32> = stdAlloc(4) as ptr<i32>;

  for (let i: i32 = 0; i < b.eqCount; i += 1) {
    let eq: DaeEqRec = changetype<DaeEqRec>(dbEqPtr(bp, i));
    if (eq.kind == DB_EQ_REMOVED) continue;
    if (eq.lhs >= 0) markExprVarRefsDepth(bp, eq.lhs, hasEqRef, nV, 0);
    if (eq.rhs >= 0) markExprVarRefsDepth(bp, eq.rhs, hasEqRef, nV, 0);
    if (eq.kind == DB_EQ_WHEN) {
      let rp: usize = dbExprPtr(bp, eq.rhs);
      if (rp != 0) {
        let re: DaeExprRec = changetype<DaeExprRec>(rp);
        if (re.kind == DB_EXPR_BIN && re.op == DB_OP_EQ && re.left >= 0) {
          let ve: DaeExprRec = changetype<DaeExprRec>(dbExprPtr(bp, re.left));
          if (ve.kind == DB_EXPR_VAR && ve.data1 >= 0 && ve.data1 < nV) {
            hasWhenAssign[ve.data1] = 1;
          }
        }
      }
    } else if (eq.kind == DB_EQ_SIMPLE && eq.isInitial == 0) {
      let lp: usize = dbExprPtr(bp, eq.lhs);
      if (lp != 0) {
        let le: DaeExprRec = changetype<DaeExprRec>(lp);
        if (le.kind == DB_EXPR_VAR && le.data1 >= 0 && le.data1 < nV) {
          hasSimpleEq[le.data1] = 1;
        }
      }
    }
  }

  for (let i: i32 = 0; i < b.varCount; i += 1) {
    let v: DaeVarRec = changetype<DaeVarRec>(dbVarPtr(bp, i));
    if (v.removed != 0) {
      varMap[i] = -1;
      continue;
    }
    let np: usize = dbStrPtr(bp, v.nameId);
    let nl: i32 = dbStrLen(bp, v.nameId);
    if (v.variability == DAE_VAR_PARAM || v.variability == DAE_VAR_CONST || (v.causality == DAE_CAUS_INPUT && hasWhenAssign[i] == 0 && hasSimpleEq[i] == 0 && hasEqRef[i] == 0)) {
      let val: f64 = v.startVal;
      if (v.bindExpr >= 0) {
        let cv: f64 = evalConstDbExpr(bp, v.bindExpr, evalOkBox);
        if (evalOkBox[0] != 0) val = cv;
      }
      varMap[i] = daeParam(mPtr, np, nl, val);
    } else {
      let effVar: i32 = v.variability;
      if (effVar == DAE_VAR_DISCRETE && hasWhenAssign[i] == 0 && hasSimpleEq[i] != 0) {
        effVar = DAE_VAR_CONTINUOUS;
      }
      varMap[i] = daeTypedVar(mPtr, np, nl, v.varType, effVar, v.startVal);
    }
  }

  for (let i: i32 = 0; i < b.eqCount; i += 1) {
    let eq: DaeEqRec = changetype<DaeEqRec>(dbEqPtr(bp, i));
    if (eq.kind == DB_EQ_REMOVED) continue;
    if (eq.kind == DB_EQ_ASSERT) {
      let lp: usize = dbExprPtr(bp, eq.lhs);
      if (lp != 0) {
        let le: DaeExprRec = changetype<DaeExprRec>(lp);
        if (le.kind == DB_EXPR_CALL && le.data1 == DB_FN_TERMINATE) {
          daeTerminate(mPtr, -1, 0, 0);
          continue;
        }
        if (le.kind == DB_EXPR_CALL && le.data1 == DB_FN_ASSERT && le.left >= 0) {
          let ac: i32 = lowerExprToModel(bp, le.left, mPtr, varMap);
          if (eq.isInitial != 0) daeAssertInitial(mPtr, ac, 0, 0);
          else daeAssert(mPtr, ac, 0, 0);
          continue;
        }
      }
      let condA: i32 = lowerExprToModel(bp, eq.lhs, mPtr, varMap);
      if (eq.isInitial != 0) daeAssertInitial(mPtr, condA, 0, 0);
      else daeAssert(mPtr, condA, 0, 0);
      continue;
    }
    if (eq.kind == DB_EQ_WHEN) {
      let cond: i32 = lowerExprToModel(bp, eq.lhs, mPtr, varMap);
      let rp: usize = dbExprPtr(bp, eq.rhs);
      if (rp != 0) {
        let re: DaeExprRec = changetype<DaeExprRec>(rp);
        if (re.kind == DB_EXPR_CALL && re.data1 == DB_FN_REINIT && re.left >= 0 && re.right >= 0) {
          let ve: DaeExprRec = changetype<DaeExprRec>(dbExprPtr(bp, re.left));
          if (ve.kind == DB_EXPR_VAR && varMap[ve.data1] >= 0) {
            daeWhenReinit(mPtr, cond, varMap[ve.data1], lowerExprToModel(bp, re.right, mPtr, varMap));
          }
        } else if (re.kind == DB_EXPR_CALL && re.data1 == DB_FN_TERMINATE) {
          daeWhenTerminate(mPtr, cond, 0, 0);
        } else if (re.kind == DB_EXPR_CALL && re.data1 == DB_FN_ASSERT && re.left >= 0) {
          daeWhenAssert(mPtr, cond, lowerExprToModel(bp, re.left, mPtr, varMap), 0, 0);
        } else if (re.kind == DB_EXPR_BIN && re.op == DB_OP_EQ && re.left >= 0 && re.right >= 0) {
          let ve: DaeExprRec = changetype<DaeExprRec>(dbExprPtr(bp, re.left));
          if (ve.kind == DB_EXPR_VAR && varMap[ve.data1] >= 0) {
            daeWhenAssign(mPtr, cond, varMap[ve.data1], lowerExprToModel(bp, re.right, mPtr, varMap));
          }
        }
      }
      continue;
    }
    if (eq.kind == DB_EQ_SIMPLE && eq.isInitial == 0 && eq.lhs >= 0 && eq.rhs >= 0) {
      let lpC: usize = dbExprPtr(bp, eq.lhs);
      let rpC: usize = dbExprPtr(bp, eq.rhs);
      if (lpC != 0 && rpC != 0) {
        let leC: DaeExprRec = changetype<DaeExprRec>(lpC);
        let reC: DaeExprRec = changetype<DaeExprRec>(rpC);
        if (leC.kind == DB_EXPR_VAR && varMap[leC.data1] >= 0 && reC.kind == DB_EXPR_CALL && reC.data1 == DB_FN_SAMPLE && reC.right >= 0 && isClockExpr(bp, reC.right)) {
          let lVarM: i32 = varMap[leC.data1];
          let uExprM: i32 = reC.left >= 0 ? lowerExprToModel(bp, reC.left, mPtr, varMap) : daeExprConst(mPtr, 0.0);
          let clkM: i32 = lowerExprToModel(bp, reC.right, mPtr, varMap);
          daeEq(mPtr, daeExprVar(mPtr, lVarM), daeExprIf(mPtr, clkM, uExprM, daeExprPre(mPtr, lVarM)));
          continue;
        }
      }
    }
    let l: i32 = lowerExprToModel(bp, eq.lhs, mPtr, varMap);
    let r: i32 = lowerExprToModel(bp, eq.rhs, mPtr, varMap);
    if (eq.kind == DB_EQ_INITIAL || eq.isInitial != 0) {
      daeInitialEq(mPtr, l, r);
    } else {
      daeEq(mPtr, l, r);
    }
  }
  return mPtr;
}

fn csvPushF64(buf: usize, val: f64): void {
  if (val != val) {
    stdBufStr(buf, "NaN" as ptr<u8>);
    return;
  }
  if (val > 1.0e308) {
    stdBufStr(buf, "Inf" as ptr<u8>);
    return;
  }
  if (val < -1.0e308) {
    stdBufStr(buf, "-Inf" as ptr<u8>);
    return;
  }
  let av: f64 = fabs(val);
  if (av < 0.5e-6) {
    if (av == 0.0 || av < 1.0e-15) {
      stdBufStr(buf, "0.0" as ptr<u8>);
      return;
    }
  }
  if (val < 0.0) {
    stdBufByte(buf, 45);
    val = -val;
    av = val;
  }
  if (av >= 1.0e9 || av < 1.0e-4) {
    let exp: i32 = 0;
    let m: f64 = av;
    while (m >= 10.0 && exp < 320) {
      m *= 0.1;
      exp += 1;
    }
    while (m < 1.0 && exp > -320) {
      m *= 10.0;
      exp -= 1;
    }
    let rounded: f64 = m + 0.5e-6;
    if (rounded >= 10.0) {
      rounded *= 0.1;
      exp += 1;
    }
    let lead: i32 = floorF64(rounded) as i32;
    stdBufI32(buf, lead);
    stdBufByte(buf, 46);
    let fPart: i32 = ((rounded - (lead as f64)) * 1000000.0) as i32;
    if (fPart < 0) fPart = 0;
    if (fPart > 999999) fPart = 999999;
    let div: i32 = 100000;
    while (div >= 1) {
      let d: i32 = (fPart / div) % 10;
      stdBufByte(buf, 48 + d);
      if (fPart % div == 0) break;
      div /= 10;
    }
    stdBufByte(buf, 101); // 'e'
    if (exp < 0) {
      stdBufByte(buf, 45);
      exp = -exp;
    } else {
      stdBufByte(buf, 43);
    }
    stdBufI32(buf, exp);
    return;
  }
  let rVal: f64 = val + 0.5e-6;
  let intPart: i64 = floorF64(rVal) as i64;
  let frac: f64 = rVal - (intPart as f64);
  if (intPart == 0) {
    stdBufByte(buf, 48);
  } else {
    let tmp: ptr<u8> = stdAlloc(24) as ptr<u8>;
    let k: i32 = 0;
    let n: i64 = intPart;
    while (n > 0) {
      store<u8>((tmp as usize) + (k as usize), (48 + ((n % 10) as i32)) as u8);
      k += 1;
      n = n / 10;
    }
    while (k > 0) {
      k -= 1;
      stdBufByte(buf, load<u8>((tmp as usize) + (k as usize)) as i32);
    }
  }
  stdBufByte(buf, 46); // '.'
  let scaled: i32 = (frac * 1000000.0) as i32;
  if (scaled <= 0) {
    stdBufByte(buf, 48);
    return;
  }
  if (scaled > 999999) scaled = 999999;
  let div: i32 = 100000;
  while (div >= 1) {
    let d: i32 = (scaled / div) % 10;
    stdBufByte(buf, 48 + d);
    if (scaled % div == 0) break;
    div /= 10;
  }
}

export fn daeFormatCsv(bp: usize, mPtr: usize, outStates: ptr<f64>, steps: i32, dt: f64): usize {
  let buf: usize = stdBufNew(4096);
  if (mPtr == 0) return buf;
  if (daeActiveVarCount(mPtr) == 0 && bp != 0) {
    // Ensure model has been simplified if caller inspects before solve
    daeStructuralSimplify(mPtr);
  }
  let n: i32 = daeActiveVarCount(mPtr);
  stdBufStr(buf, "time" as ptr<u8>);
  for (let i: i32 = 0; i < n; i += 1) {
    stdBufByte(buf, 44); // ','
    let np: usize = daeActiveVarNamePtr(mPtr, i);
    let nl: i32 = daeActiveVarNameLen(mPtr, i);
    if (np != 0 && nl > 0) {
      stdBufSlice(buf, np, nl);
    } else {
      stdBufByte(buf, 118); // 'v'
      stdBufI32(buf, i);
    }
  }
  stdBufByte(buf, 10); // '\n'

  if ((outStates as usize) == 0 || steps <= 0) return buf;
  let rowCount: i32 = steps;
  if (daeTerminated(mPtr) != 0) {
    let cs: i32 = daeCompletedSteps(mPtr);
    if (cs >= 0 && cs < rowCount) rowCount = cs;
  }
  for (let s: i32 = 0; s < rowCount; s += 1) {
    let t: f64 = ((s + 1) as f64) * dt;
    csvPushF64(buf, t);
    let base: i32 = s * n;
    for (let i: i32 = 0; i < n; i += 1) {
      stdBufByte(buf, 44); // ','
      csvPushF64(buf, outStates[base + i]);
    }
    stdBufByte(buf, 10); // '\n'
  }
  return buf;
}
