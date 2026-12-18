// SPDX-License-Identifier: AGPL-3.0-or-later
// Core DAE types, enums, constants, and DaeModel struct (re-exported by std/dae/dae-model.ms).

export newtype ModelVarId = i32;
export newtype ModelExprId = i32;
export newtype ModelEqId = i32;
export newtype CustomOpId = i32;
export newtype RecordId = i32;
export newtype UserFnId = i32;

export enum DaeModelKind {
  Static = 1,
  Dynamic = 2,
  Composed = 3,
}

export enum DaeDataType {
  Real = 0,
  Int = 1,
  Bool = 2,
  String = 3,
  Enum = 4,
}

export enum DaeVariability {
  Continuous = 0,
  Discrete = 1,
  Param = 2,
  Const = 3,
}

export enum DaeCmpOp {
  Lt = 14,
  Le = 15,
  Gt = 16,
  Ge = 17,
  Eq = 18,
  Ne = 19,
}

export enum DaeSolverMethod {
  BackwardEuler = 0,
  Bdf2 = 1,
}

export enum DaeCustomOpKind {
  LinearHook = 0,
  Affine = 1,
  Poly = 2,
  Lut1D = 3,
  Mlp = 4,
  Sin = 5,
  Cos = 6,
  Exp = 7,
  Tanh = 8,
  Sigmoid = 9,
  Relu = 10,
  Softplus = 11,
  Square = 12,
  Abs = 13,
  Pow = 14,
  HookValGrad = 15,
}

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

export const DAE_ACT_REINIT: i32 = 1;
export const DAE_ACT_ASSIGN: i32 = 2;
export const DAE_ACT_TERMINATE: i32 = 3;
export const DAE_ACT_ASSERT: i32 = 4;

export const EXPR_CONST: i32 = 1;
export const EXPR_VAR: i32 = 2;
export const EXPR_DER: i32 = 3;
export const EXPR_ADD: i32 = 4;
export const EXPR_SUB: i32 = 5;
export const EXPR_MUL: i32 = 6;
export const EXPR_DIV: i32 = 7;
export const EXPR_NEG: i32 = 8;
export const EXPR_CUSTOM: i32 = 9;
export const EXPR_POW: i32 = 10;
export const EXPR_TIME: i32 = 11;
export const EXPR_PRE: i32 = 12;
export const EXPR_IF: i32 = 13;
export const EXPR_CMP_LT: i32 = 14;
export const EXPR_CMP_LE: i32 = 15;
export const EXPR_CMP_GT: i32 = 16;
export const EXPR_CMP_GE: i32 = 17;
export const EXPR_CMP_EQ: i32 = 18;
export const EXPR_CMP_NE: i32 = 19;
export const EXPR_EDGE: i32 = 20;
export const EXPR_SAMPLE: i32 = 21;
export const EXPR_CHANGE: i32 = 22;
export const EXPR_INITIAL: i32 = 23;
export const EXPR_TERMINAL: i32 = 24;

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
export const CUSTOM_OP_ASIN: i32 = 16;
export const CUSTOM_OP_ACOS: i32 = 17;
export const CUSTOM_OP_ATAN: i32 = 18;
export const CUSTOM_OP_ATAN2: i32 = 19;
export const CUSTOM_OP_LOG: i32 = 20;
export const CUSTOM_OP_LOG10: i32 = 21;
export const CUSTOM_OP_SINH: i32 = 22;
export const CUSTOM_OP_COSH: i32 = 23;
export const CUSTOM_OP_FLOOR: i32 = 24;
export const CUSTOM_OP_CEIL: i32 = 25;
export const CUSTOM_OP_MOD: i32 = 26;
export const CUSTOM_OP_REM: i32 = 27;
export const CUSTOM_OP_TABLE1D: i32 = 28;
export const CUSTOM_OP_TABLE2D: i32 = 29;

export const ALIAS_ACTIVE: i32 = -1;
export const ALIAS_CONST: i32 = -2;

export struct DaeCustomOp {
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

export let gCustomOpsPtr: usize = 0;
export let gCustomOpCount: i32 = 0;

export struct DaeVar {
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

export struct DaeWhenClause {
  condExprId: i32;
  actionKind: i32;
  targetVarId: i32;
  rhsExprId: i32;
  prevCond: i32;
  isAlgorithm: i32;
}

export struct DaeAssertRec {
  condExprId: i32;
  msgPtr: usize;
  msgLen: i32;
  isInitial: i32;
  isTerminate: i32;
}

export struct DaeRecField {
  recId: i32;
  namePtr: usize;
  nameLen: i32;
  varId: i32;
}

export struct DaeUserFn {
  arity: i32;
  p0VarId: i32;
  p1VarId: i32;
  bodyExprId: i32;
}

export struct DaeExpr {
  val: f64;
  kind: i32;
  varId: i32;
  left: i32;
  right: i32;
}

export struct DaeEq {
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

export struct SymVarSlot {
  nodeAddr: usize;
  varId: i32;
}

export struct StaticPropEntry {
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
  tearCount: i32;
  isInitialPhase: i32;
  isTerminalPhase: i32;
  terminated: i32;
  assertFailed: i32;
  completedSteps: i32;
  assertsPtr: usize;
  assertCount: i32;
  assertCap: i32;
  eqOfActiveVarPtr: usize;
  indexReduced: i32;
  inWhenRhs: i32;
  initDerPtr: usize;
  initStateMapPtr: usize;
  bdfC0: f64;
  bdfC1: f64;
  bdfC2: f64;

  create(): ptr<DaeModel> {
    return daeNew() as ptr<DaeModel>;
  }

  createDynamic(): ptr<DaeModel> {
    return daeDynamicNew() as ptr<DaeModel>;
  }

  compose(a: ptr<DaeModel>, b: ptr<DaeModel>): ptr<DaeModel> {
    return daeCompose(a as usize, b as usize) as ptr<DaeModel>;
  }

  modelKind(): DaeModelKind {
    if ((this as usize) == 0) return DaeModelKind.Dynamic;
    if (this.kind == DAE_KIND_STATIC) return DaeModelKind.Static;
    if (this.kind == DAE_KIND_COMPOSED) return DaeModelKind.Composed;
    return DaeModelKind.Dynamic;
  }

  addVar(namePtr: usize, nameLen: i32, startVal: f64): ModelVarId {
    return daeVar(this as usize, namePtr, nameLen, startVal) as ModelVarId;
  }

  addTypedVar(
    namePtr: usize,
    nameLen: i32,
    varType: DaeDataType,
    variability: DaeVariability,
    startVal: f64
  ): ModelVarId {
    return daeTypedVar(this as usize, namePtr, nameLen, varType as i32, variability as i32, startVal) as ModelVarId;
  }

  addParam(namePtr: usize, nameLen: i32, val: f64): ModelVarId {
    return daeParam(this as usize, namePtr, nameLen, val) as ModelVarId;
  }

  addArrayVar(namePtr: usize, nameLen: i32, len: i32, startVal: f64): ModelVarId {
    return daeArrayVar(this as usize, namePtr, nameLen, len, startVal) as ModelVarId;
  }

  findVar(namePtr: usize, nameLen: i32): ModelVarId {
    return daeFindVar(this as usize, namePtr, nameLen) as ModelVarId;
  }

  setVarStart(varId: ModelVarId, val: f64): void {
    daeSetVarStart(this as usize, varId as i32, val);
  }

  setParam(namePtr: usize, nameLen: i32, val: f64): i32 {
    return daeSetParam(this as usize, namePtr, nameLen, val);
  }

  stateVal(varId: ModelVarId): f64 {
    return daeGetState(this as usize, varId as i32);
  }

  varDataType(varId: ModelVarId): DaeDataType {
    let t: i32 = daeGetVarType(this as usize, varId as i32);
    if (t == DAE_TYPE_INT) return DaeDataType.Int;
    if (t == DAE_TYPE_BOOL) return DaeDataType.Bool;
    if (t == DAE_TYPE_STRING) return DaeDataType.String;
    if (t == DAE_TYPE_ENUM) return DaeDataType.Enum;
    return DaeDataType.Real;
  }

  exprConst(val: f64): ModelExprId {
    return daeExprConst(this as usize, val) as ModelExprId;
  }

  exprVar(varId: ModelVarId): ModelExprId {
    return daeExprVar(this as usize, varId as i32) as ModelExprId;
  }

  exprDer(varId: ModelVarId): ModelExprId {
    return daeDer(this as usize, varId as i32) as ModelExprId;
  }

  exprAdd(lhs: ModelExprId, rhs: ModelExprId): ModelExprId {
    return daeExprAdd(this as usize, lhs as i32, rhs as i32) as ModelExprId;
  }

  exprSub(lhs: ModelExprId, rhs: ModelExprId): ModelExprId {
    return daeExprSub(this as usize, lhs as i32, rhs as i32) as ModelExprId;
  }

  exprMul(lhs: ModelExprId, rhs: ModelExprId): ModelExprId {
    return daeExprMul(this as usize, lhs as i32, rhs as i32) as ModelExprId;
  }

  exprDiv(lhs: ModelExprId, rhs: ModelExprId): ModelExprId {
    return daeExprDiv(this as usize, lhs as i32, rhs as i32) as ModelExprId;
  }

  exprNeg(inner: ModelExprId): ModelExprId {
    return daeExprNeg(this as usize, inner as i32) as ModelExprId;
  }

  exprPow(base: ModelExprId, exp: ModelExprId): ModelExprId {
    return daeExprPow(this as usize, base as i32, exp as i32) as ModelExprId;
  }

  exprTime(): ModelExprId {
    return daeExprTime(this as usize) as ModelExprId;
  }

  exprPre(varId: ModelVarId): ModelExprId {
    return daeExprPre(this as usize, varId as i32) as ModelExprId;
  }

  exprCmp(op: DaeCmpOp, lhs: ModelExprId, rhs: ModelExprId): ModelExprId {
    return daeExprCmp(this as usize, op as i32, lhs as i32, rhs as i32) as ModelExprId;
  }

  exprIf(cond: ModelExprId, thenExpr: ModelExprId, elseExpr: ModelExprId): ModelExprId {
    return daeExprIf(this as usize, cond as i32, thenExpr as i32, elseExpr as i32) as ModelExprId;
  }

  exprCustom1(opId: CustomOpId, arg0: ModelExprId): ModelExprId {
    return daeExprCustom1(this as usize, opId as i32, arg0 as i32) as ModelExprId;
  }

  exprCustom2(opId: CustomOpId, arg0: ModelExprId, arg1: ModelExprId): ModelExprId {
    return daeExprCustom2(this as usize, opId as i32, arg0 as i32, arg1 as i32) as ModelExprId;
  }

  addEq(lhs: ModelExprId, rhs: ModelExprId): ModelEqId {
    return daeEq(this as usize, lhs as i32, rhs as i32) as ModelEqId;
  }

  addInitialEq(lhs: ModelExprId, rhs: ModelExprId): ModelEqId {
    return daeInitialEq(this as usize, lhs as i32, rhs as i32) as ModelEqId;
  }

  addWhenAssign(cond: ModelExprId, target: ModelVarId, rhs: ModelExprId): i32 {
    return daeWhenAssign(this as usize, cond as i32, target as i32, rhs as i32);
  }

  addWhenReinit(cond: ModelExprId, target: ModelVarId, newExpr: ModelExprId): i32 {
    return daeWhenReinit(this as usize, cond as i32, target as i32, newExpr as i32);
  }

  setSolverMethod(method: DaeSolverMethod): void {
    daeSetSolverMethod(this as usize, method as i32);
  }

  structuralSimplify(): i32 {
    return daeStructuralSimplify(this as usize);
  }

  linearize(x0Ptr: ptr<f64>, outJPtr: ptr<f64>): i32 {
    return daeLinearize(this as usize, x0Ptr, outJPtr);
  }

  solve(tEnd: f64, steps: i32, outStates: ptr<f64>): i32 {
    return daeSolve(this as usize, tEnd, steps, outStates);
  }

  evalResidual(eqIdx: i32, xVals: ptr<f64>, xPrev: ptr<f64>, dt: f64): f64 {
    return daeEvalResidual(this as usize, eqIdx, xVals, xPrev, dt);
  }

  evalAllResiduals(xVals: ptr<f64>, xPrev: ptr<f64>, dt: f64, outRes: ptr<f64>): i32 {
    return daeEvalAllResiduals(this as usize, xVals, xPrev, dt, outRes);
  }

  evalJacobianEntry(eqIdx: i32, varCol: i32, xVals: ptr<f64>, xPrev: ptr<f64>, dt: f64): f64 {
    return daeEvalJacobianEntry(this as usize, eqIdx, varCol, xVals, xPrev, dt);
  }

  numVars(): i32 {
    return daeVarCount(this as usize);
  }

  numEqs(): i32 {
    return daeEqCount(this as usize);
  }

  numActiveVars(): i32 {
    return daeActiveVarCount(this as usize);
  }

  numActiveEqs(): i32 {
    return daeActiveEqCount(this as usize);
  }

  numSccs(): i32 {
    return daeSccCount(this as usize);
  }
}

export function getVar(m: DaeModel, idx: i32): DaeVar {
  return (m.varsPtr + ((idx * sizeof(DaeVar)) as usize)) as DaeVar;
}

export function getExpr(m: DaeModel, idx: i32): DaeExpr {
  return (m.exprsPtr + ((idx * sizeof(DaeExpr)) as usize)) as DaeExpr;
}

export function getEq(m: DaeModel, idx: i32): DaeEq {
  return (m.eqsPtr + ((idx * sizeof(DaeEq)) as usize)) as DaeEq;
}

export function getCustomOp(opId: i32): DaeCustomOp {
  return (gCustomOpsPtr + ((opId * sizeof(DaeCustomOp)) as usize)) as DaeCustomOp;
}

export function resolveRootVar(m: DaeModel, varId: i32): i32 {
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

export function resolveEvalEqId(m: DaeModel, eqIdx: i32): i32 {
  if (m.simplified != 0) {
    if (eqIdx < 0 || eqIdx >= m.activeEqCount || m.activeEqsPtr == 0) return -1;
    let activeEqs: ptr<i32> = m.activeEqsPtr as ptr<i32>;
    return activeEqs[eqIdx];
  }
  if (eqIdx < 0 || eqIdx >= m.eqCount) return -1;
  return eqIdx;
}
