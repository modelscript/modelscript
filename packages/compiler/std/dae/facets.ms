// SPDX-License-Identifier: AGPL-3.0-or-later
// Multi-Facet DAE Descriptors, Evaluators, & Polyglot Cross-Boundary Inliner.
// Ported from packages/runtime/src/dae/facets/{bvp,delays,jumps,stochastic,uncertainty}.ts
// and packages/runtime/src/dae/polyglot_inliner.ts.

import { stdAlloc } from "../alloc/arena";
import { ScratchPool, ScratchScope, scratchPoolNew, scratchScope } from "../alloc/scratch-pool";
import {
  cosF64,
  expF64,
  fabs,
  fmax,
  fmin,
  logF64,
  MATH_TWO_PI,
  powF64,
  sinF64,
  sqrtF64,
  tanF64,
  tanhF64,
} from "../math/elementary";
import { Interval } from "../solve/interval";
import {
  DB_EQ_SIMPLE,
  DB_EXPR_BIN,
  DB_EXPR_BOOL,
  DB_EXPR_CALL,
  DB_EXPR_DER,
  DB_EXPR_IF,
  DB_EXPR_INT,
  DB_EXPR_NEG,
  DB_EXPR_REAL,
  DB_EXPR_VAR,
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
  DaeBinOp,
  DaeBuilder,
  DaeEqKind,
  DaeEqRec,
  DaeExprRec,
  DaeVarRec,
  EqId,
  ExprId,
  VarId,
} from "./dae-builder";

// ============================================================================
// Type-Safe IDs, Enums, & Bitmask Constants
// ============================================================================

export newtype BvpEqId = i32;
export newtype DelayChannelId = i32;
export newtype JumpId = i32;
export newtype DiffusionId = i32;
export newtype StlNodeId = i32;
export newtype StateId = i32;
export newtype OriginSymbolId = i32;
export newtype ExtFnId = i32;

export enum BvpMethod {
  Collocation = 0,
  Shooting = 1
}

export enum JumpRateKind {
  ConstantRate = 0,
  VariableRate = 1,
  MassAction = 2
}

export enum JumpAffectMode {
  Additive = 0,
  Assign = 1
}

export enum SdeNoiseType {
  Diagonal = 0,
  Scalar = 1,
  Matrix = 2
}

export enum SdeCalculus {
  Ito = 0,
  Stratonovich = 1
}

export enum UncertaintyDistKind {
  Interval = 0,
  Uniform = 1,
  Normal = 2,
  LogNormal = 3,
  TruncNormal = 4,
  Discrete = 5
}

export enum StlOp {
  StlAtomic = 0,
  StlNot = 1,
  StlAnd = 2,
  StlOr = 3,
  StlAlways = 4,
  StlEventually = 5,
  StlUntil = 6
}

export enum FacetCallTag {
  CallNone = 0,
  CallSin = 1,
  CallCos = 2,
  CallTan = 3,
  CallExp = 4,
  CallLog = 5,
  CallSqrt = 6,
  CallTanh = 7,
  CallAbs = 8,
  CallSign = 9,
  CallMax = 10,
  CallMin = 11
}

export const FACET_DELAY_CONSTANT: i32 = 1 << 0;
export const FACET_DELAY_TIME_DEP: i32 = 1 << 1;
export const FACET_DELAY_STATE_DEP: i32 = 1 << 2;
export const FACET_DELAY_NEUTRAL: i32 = 1 << 3;

export const FACET_EQ_BOUNDARY: i32 = 1 << 5;

export const FACET_EXPR_AT_BOUNDARY: i32 = 101;
export const FACET_EXPR_DELAY: i32 = 102;

export const FACET_SING_NONE: i32 = 0;
export const FACET_SING_DIV_ZERO_DEF: i32 = 1 << 0;
export const FACET_SING_DIV_ZERO_POS: i32 = 1 << 1;
export const FACET_SING_SQRT_NEG_DEF: i32 = 1 << 2;
export const FACET_SING_SQRT_NEG_POS: i32 = 1 << 3;
export const FACET_SING_LOG_NONPOS_DEF: i32 = 1 << 4;
export const FACET_SING_LOG_NONPOS_POS: i32 = 1 << 5;
export const FACET_SING_TAN_DOMAIN: i32 = 1 << 6;
export const FACET_SING_POW_DOMAIN: i32 = 1 << 7;

// ============================================================================
// DaeBuilder Extended Expression Helpers & Zero-GC Evaluators
// ============================================================================

export fn dbExprCall1(b: ptr<DaeBuilder>, tag: FacetCallTag, namePtr: usize, nameLen: i32, arg0: ExprId): ExprId {
  let id: ExprId = b.exprReal(0.0);
  let rec: ptr<DaeExprRec> = b.exprPtr(id);
  rec.kind = DB_EXPR_CALL;
  rec.op = tag as i32;
  rec.data1 = namePtr != 0 && nameLen > 0 ? b.intern(namePtr, nameLen) : -1;
  rec.left = arg0 as i32;
  rec.right = -1;
  rec.extra = 1;
  return id;
}

export fn dbExprCall2(
  b: ptr<DaeBuilder>,
  tag: FacetCallTag,
  namePtr: usize,
  nameLen: i32,
  arg0: ExprId,
  arg1: ExprId
): ExprId {
  let id: ExprId = b.exprReal(0.0);
  let rec: ptr<DaeExprRec> = b.exprPtr(id);
  rec.kind = DB_EXPR_CALL;
  rec.op = tag as i32;
  rec.data1 = namePtr != 0 && nameLen > 0 ? b.intern(namePtr, nameLen) : -1;
  rec.left = arg0 as i32;
  rec.right = arg1 as i32;
  rec.extra = 2;
  return id;
}

export fn dbExprIf(b: ptr<DaeBuilder>, condExpr: ExprId, thenExpr: ExprId, elseExpr: ExprId): ExprId {
  let id: ExprId = b.exprReal(0.0);
  let rec: ptr<DaeExprRec> = b.exprPtr(id);
  rec.kind = DB_EXPR_IF;
  rec.data1 = condExpr as i32;
  rec.left = thenExpr as i32;
  rec.right = elseExpr as i32;
  return id;
}

@no_gc
fn resolveCallTag(b: ptr<DaeBuilder>, op: i32, nameId: i32): i32 {
  if (op > 0) return op;
  if (nameId < 0) return 0;
  let p: usize = b.strPtr(nameId);
  let n: i32 = b.strLen(nameId);
  if (p == 0 || n <= 0) return 0;
  let c0: u8 = load<u8>(p);
  if (n == 3) {
    let c1: u8 = load<u8>(p + 1);
    let c2: u8 = load<u8>(p + 2);
    if (c0 == 115 && c1 == 105 && c2 == 110) return FacetCallTag.CallSin as i32; // sin
    if (c0 == 99 && c1 == 111 && c2 == 115) return FacetCallTag.CallCos as i32;  // cos
    if (c0 == 116 && c1 == 97 && c2 == 110) return FacetCallTag.CallTan as i32;  // tan
    if (c0 == 101 && c1 == 120 && c2 == 112) return FacetCallTag.CallExp as i32; // exp
    if (c0 == 108 && c1 == 111 && c2 == 103) return FacetCallTag.CallLog as i32; // log
    if (c0 == 97 && c1 == 98 && c2 == 115) return FacetCallTag.CallAbs as i32;   // abs
    if (c0 == 109 && c1 == 97 && c2 == 120) return FacetCallTag.CallMax as i32;  // max
    if (c0 == 109 && c1 == 105 && c2 == 110) return FacetCallTag.CallMin as i32;  // min
  } else if (n == 4) {
    let c1: u8 = load<u8>(p + 1);
    let c2: u8 = load<u8>(p + 2);
    let c3: u8 = load<u8>(p + 3);
    if (c0 == 115 && c1 == 113 && c2 == 114 && c3 == 116) return FacetCallTag.CallSqrt as i32; // sqrt
    if (c0 == 116 && c1 == 97 && c2 == 110 && c3 == 104) return FacetCallTag.CallTanh as i32; // tanh
    if (c0 == 115 && c1 == 105 && c2 == 103 && c3 == 110) return FacetCallTag.CallSign as i32; // sign
  }
  return 0;
}

@no_gc
export fn evalDaeExpr(b: ptr<DaeBuilder>, exprId: ExprId, vals: ptr<f64>): f64 {
  let eid: i32 = exprId as i32;
  if (eid < 0 || eid >= b.exprCount) return 0.0;
  let rec: ptr<DaeExprRec> = b.exprPtr(exprId);
  let kind: i32 = rec.kind;

  if (kind == DB_EXPR_REAL) return rec.realVal;
  if (kind == DB_EXPR_INT || kind == DB_EXPR_BOOL) return rec.data1 as f64;
  if (kind == DB_EXPR_VAR) {
    let vId: i32 = rec.data1;
    if (vId >= 0 && vId < b.varCount) return vals[vId];
    return 0.0;
  }
  if (kind == DB_EXPR_NEG) {
    return -evalDaeExpr(b, rec.left as ExprId, vals);
  }
  if (kind == DB_EXPR_BIN) {
    let l: f64 = evalDaeExpr(b, rec.left as ExprId, vals);
    let r: f64 = evalDaeExpr(b, rec.right as ExprId, vals);
    let op: i32 = rec.op;
    if (op == DB_OP_ADD) return l + r;
    if (op == DB_OP_SUB) return l - r;
    if (op == DB_OP_MUL) return l * r;
    if (op == DB_OP_DIV) return l / r;
    if (op == DB_OP_POW) return powF64(l, r);
    if (op == DB_OP_EQ) return l == r ? 1.0 : 0.0;
    if (op == DB_OP_NE) return l != r ? 1.0 : 0.0;
    if (op == DB_OP_LT) return l < r ? 1.0 : 0.0;
    if (op == DB_OP_LE) return l <= r ? 1.0 : 0.0;
    if (op == DB_OP_GT) return l > r ? 1.0 : 0.0;
    if (op == DB_OP_GE) return l >= r ? 1.0 : 0.0;
    return 0.0;
  }
  if (kind == DB_EXPR_IF) {
    let cond: f64 = evalDaeExpr(b, rec.data1 as ExprId, vals);
    return cond != 0.0
      ? evalDaeExpr(b, rec.left as ExprId, vals)
      : evalDaeExpr(b, rec.right as ExprId, vals);
  }
  if (kind == DB_EXPR_CALL) {
    let tag: i32 = resolveCallTag(b, rec.op, rec.data1);
    let a: f64 = evalDaeExpr(b, rec.left as ExprId, vals);
    if (tag == (FacetCallTag.CallSin as i32)) return sinF64(a);
    if (tag == (FacetCallTag.CallCos as i32)) return cosF64(a);
    if (tag == (FacetCallTag.CallTan as i32)) return tanF64(a);
    if (tag == (FacetCallTag.CallExp as i32)) return expF64(a);
    if (tag == (FacetCallTag.CallLog as i32)) return logF64(a);
    if (tag == (FacetCallTag.CallSqrt as i32)) return sqrtF64(a);
    if (tag == (FacetCallTag.CallTanh as i32)) return tanhF64(a);
    if (tag == (FacetCallTag.CallAbs as i32)) return fabs(a);
    if (tag == (FacetCallTag.CallSign as i32)) return a > 0.0 ? 1.0 : (a < 0.0 ? -1.0 : 0.0);
    if (tag == (FacetCallTag.CallMax as i32)) {
      let bVal: f64 = evalDaeExpr(b, rec.right as ExprId, vals);
      return fmax(a, bVal);
    }
    if (tag == (FacetCallTag.CallMin as i32)) {
      let bVal: f64 = evalDaeExpr(b, rec.right as ExprId, vals);
      return fmin(a, bVal);
    }
    return 0.0;
  }
  return 0.0;
}

export struct DualVal {
  val: f64;
  dot: f64;
}

@no_gc
export fn evalDaeExprDual(
  b: ptr<DaeBuilder>,
  exprId: ExprId,
  vals: ptr<f64>,
  dots: ptr<f64>
): DualVal {
  let eid: i32 = exprId as i32;
  if (eid < 0 || eid >= b.exprCount) {
    return DualVal { val: 0.0, dot: 0.0 };
  }
  let rec: ptr<DaeExprRec> = b.exprPtr(exprId);
  let kind: i32 = rec.kind;

  if (kind == DB_EXPR_REAL) {
    return DualVal { val: rec.realVal, dot: 0.0 };
  }
  if (kind == DB_EXPR_INT || kind == DB_EXPR_BOOL) {
    return DualVal { val: rec.data1 as f64, dot: 0.0 };
  }
  if (kind == DB_EXPR_VAR) {
    let vId: i32 = rec.data1;
    if (vId >= 0 && vId < b.varCount) {
      return DualVal { val: vals[vId], dot: dots[vId] };
    }
    return DualVal { val: 0.0, dot: 0.0 };
  }
  if (kind == DB_EXPR_NEG) {
    let d: DualVal = evalDaeExprDual(b, rec.left as ExprId, vals, dots);
    return DualVal { val: -d.val, dot: -d.dot };
  }
  if (kind == DB_EXPR_BIN) {
    let dl: DualVal = evalDaeExprDual(b, rec.left as ExprId, vals, dots);
    let dr: DualVal = evalDaeExprDual(b, rec.right as ExprId, vals, dots);
    let op: i32 = rec.op;
    if (op == DB_OP_ADD) return DualVal { val: dl.val + dr.val, dot: dl.dot + dr.dot };
    if (op == DB_OP_SUB) return DualVal { val: dl.val - dr.val, dot: dl.dot - dr.dot };
    if (op == DB_OP_MUL) return DualVal { val: dl.val * dr.val, dot: dl.dot * dr.val + dl.val * dr.dot };
    if (op == DB_OP_DIV) return DualVal { val: dl.val / dr.val, dot: (dl.dot * dr.val - dl.val * dr.dot) / (dr.val * dr.val) };
    if (op == DB_OP_POW) {
      let pv: f64 = powF64(dl.val, dr.val);
      let termA: f64 = dl.val != 0.0 ? dr.val * powF64(dl.val, dr.val - 1.0) * dl.dot : 0.0;
      let termB: f64 = (dr.dot != 0.0 && dl.val > 0.0) ? pv * logF64(dl.val) * dr.dot : 0.0;
      return DualVal { val: pv, dot: termA + termB };
    }
    return DualVal { val: 0.0, dot: 0.0 };
  }
  if (kind == DB_EXPR_IF) {
    let cond: f64 = evalDaeExpr(b, rec.data1 as ExprId, vals);
    return cond != 0.0
      ? evalDaeExprDual(b, rec.left as ExprId, vals, dots)
      : evalDaeExprDual(b, rec.right as ExprId, vals, dots);
  }
  if (kind == DB_EXPR_CALL) {
    let tag: i32 = resolveCallTag(b, rec.op, rec.data1);
    let da: DualVal = evalDaeExprDual(b, rec.left as ExprId, vals, dots);
    let a: f64 = da.val;
    if (tag == (FacetCallTag.CallSin as i32)) return DualVal { val: sinF64(a), dot: da.dot * cosF64(a) };
    if (tag == (FacetCallTag.CallCos as i32)) return DualVal { val: cosF64(a), dot: -da.dot * sinF64(a) };
    if (tag == (FacetCallTag.CallTan as i32)) {
      let tv: f64 = tanF64(a);
      return DualVal { val: tv, dot: da.dot * (1.0 + tv * tv) };
    }
    if (tag == (FacetCallTag.CallExp as i32)) {
      let ev: f64 = expF64(a);
      return DualVal { val: ev, dot: da.dot * ev };
    }
    if (tag == (FacetCallTag.CallLog as i32)) return DualVal { val: logF64(a), dot: da.dot / a };
    if (tag == (FacetCallTag.CallSqrt as i32)) {
      let sv: f64 = sqrtF64(a);
      return DualVal { val: sv, dot: sv != 0.0 ? da.dot / (2.0 * sv) : 0.0 };
    }
    if (tag == (FacetCallTag.CallTanh as i32)) {
      let th: f64 = tanhF64(a);
      return DualVal { val: th, dot: da.dot * (1.0 - th * th) };
    }
    if (tag == (FacetCallTag.CallAbs as i32)) {
      return DualVal { val: fabs(a), dot: a >= 0.0 ? da.dot : -da.dot };
    }
    if (tag == (FacetCallTag.CallMax as i32)) {
      let db: DualVal = evalDaeExprDual(b, rec.right as ExprId, vals, dots);
      return a >= db.val ? da : db;
    }
    if (tag == (FacetCallTag.CallMin as i32)) {
      let db: DualVal = evalDaeExprDual(b, rec.right as ExprId, vals, dots);
      return a <= db.val ? da : db;
    }
  }
  return DualVal { val: 0.0, dot: 0.0 };
}

// ============================================================================
// 1. Boundary Value Problem (BVP) Facet (SoA)
// ============================================================================

export struct BvpFacet {
  dae: ptr<DaeBuilder>;
  method: BvpMethod;
  intervals: i32;
  boundaryPoints: ptr<f64>;
  bpCount: i32;
  bpCap: i32;
  bcEqIds: ptr<EqId>;
  bcFlags: ptr<i32>;
  bcCount: i32;
  bcCap: i32;

  fn create(dae: ptr<DaeBuilder>): ptr<BvpFacet> {
    let f: ptr<BvpFacet> = stdAlloc(sizeof(BvpFacet) as i32) as ptr<BvpFacet>;
    f.dae = dae;
    f.method = BvpMethod.Collocation;
    f.intervals = 20;
    f.bpCap = 16;
    f.bpCount = 0;
    f.boundaryPoints = stdAlloc(f.bpCap * 8) as ptr<f64>;
    f.bcCap = 32;
    f.bcCount = 0;
    f.bcEqIds = stdAlloc(f.bcCap * 4) as ptr<EqId>;
    f.bcFlags = stdAlloc(f.bcCap * 4) as ptr<i32>;
    return f;
  }

  fn setConfig(self: ptr<BvpFacet>, method: BvpMethod, intervals: i32): void {
    self.method = method;
    if (intervals > 0) self.intervals = intervals;
  }

  fn addBoundaryPoint(self: ptr<BvpFacet>, tVal: f64): i32 {
    if (self.bpCount >= self.bpCap) {
      let nc: i32 = self.bpCap * 2;
      let np: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      for (let i: i32 = 0; i < self.bpCount; i += 1) np[i] = self.boundaryPoints[i];
      self.boundaryPoints = np;
      self.bpCap = nc;
    }
    let idx: i32 = self.bpCount;
    self.boundaryPoints[idx] = tVal;
    self.bpCount = idx + 1;
    return idx;
  }

  fn boundaryPointCount(self: ptr<BvpFacet>): i32 {
    return self.bpCount;
  }

  fn boundaryPoint(self: ptr<BvpFacet>, idx: i32): f64 {
    if (idx < 0 || idx >= self.bpCount) return 0.0;
    return self.boundaryPoints[idx];
  }

  fn atPoint(self: ptr<BvpFacet>, varId: VarId, boundaryPointIdx: i32): ExprId {
    let eid: ExprId = self.dae.exprReal(0.0);
    let rec: ptr<DaeExprRec> = self.dae.exprPtr(eid);
    rec.kind = FACET_EXPR_AT_BOUNDARY;
    rec.data1 = varId as i32;
    rec.left = boundaryPointIdx;
    return eid;
  }

  fn atStart(self: ptr<BvpFacet>, varId: VarId): ExprId {
    return self.atPoint(varId, 0);
  }

  fn atEnd(self: ptr<BvpFacet>, varId: VarId): ExprId {
    return self.atPoint(varId, 1);
  }

  fn addBoundaryEquation(self: ptr<BvpFacet>, lhsExpr: ExprId, rhsExpr: ExprId, flags: i32): BvpEqId {
    let eqId: EqId = self.dae.addEq(DaeEqKind.Simple, lhsExpr, rhsExpr, false);
    if (self.bcCount >= self.bcCap) {
      let nc: i32 = self.bcCap * 2;
      let ne: ptr<EqId> = stdAlloc(nc * 4) as ptr<EqId>;
      let nf: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < self.bcCount; i += 1) {
        ne[i] = self.bcEqIds[i];
        nf[i] = self.bcFlags[i];
      }
      self.bcEqIds = ne;
      self.bcFlags = nf;
      self.bcCap = nc;
    }
    let id: i32 = self.bcCount;
    self.bcEqIds[id] = eqId;
    self.bcFlags[id] = flags | FACET_EQ_BOUNDARY;
    self.bcCount = id + 1;
    return id as BvpEqId;
  }

  fn evalBoundaryResiduals(
    self: ptr<BvpFacet>,
    ya: ptr<f64>,
    yb: ptr<f64>,
    params: ptr<f64>,
    outRes: ptr<f64>
  ): i32 {
    return bvpEvalBoundaryResiduals(self, ya, yb, params, outRes);
  }
}

@no_gc
fn evalBoundaryExprNode(
  b: ptr<DaeBuilder>,
  exprId: ExprId,
  ya: ptr<f64>,
  yb: ptr<f64>,
  params: ptr<f64>
): f64 {
  let eid: i32 = exprId as i32;
  if (eid < 0 || eid >= b.exprCount) return 0.0;
  let rec: ptr<DaeExprRec> = b.exprPtr(exprId);
  let kind: i32 = rec.kind;
  if (kind == FACET_EXPR_AT_BOUNDARY) {
    let varIdx: i32 = rec.data1;
    let bIdx: i32 = rec.left;
    if (varIdx < 0 || varIdx >= b.varCount) return 0.0;
    return bIdx == 0 ? ya[varIdx] : yb[varIdx];
  }
  if (kind == DB_EXPR_REAL) return rec.realVal;
  if (kind == DB_EXPR_INT || kind == DB_EXPR_BOOL) return rec.data1 as f64;
  if (kind == DB_EXPR_VAR) {
    let vId: i32 = rec.data1;
    if (vId >= 0 && vId < b.varCount && (params as usize) != 0) return params[vId];
    return 0.0;
  }
  if (kind == DB_EXPR_NEG) return -evalBoundaryExprNode(b, rec.left as ExprId, ya, yb, params);
  if (kind == DB_EXPR_BIN) {
    let l: f64 = evalBoundaryExprNode(b, rec.left as ExprId, ya, yb, params);
    let r: f64 = evalBoundaryExprNode(b, rec.right as ExprId, ya, yb, params);
    let op: i32 = rec.op;
    if (op == DB_OP_ADD) return l + r;
    if (op == DB_OP_SUB) return l - r;
    if (op == DB_OP_MUL) return l * r;
    if (op == DB_OP_DIV) return l / r;
    if (op == DB_OP_POW) return powF64(l, r);
  }
  return evalDaeExpr(b, exprId, params);
}

@no_gc
export fn bvpEvalBoundaryResiduals(
  facet: ptr<BvpFacet>,
  ya: ptr<f64>,
  yb: ptr<f64>,
  params: ptr<f64>,
  outRes: ptr<f64>
): i32 {
  let b: ptr<DaeBuilder> = facet.dae;
  for (let i: i32 = 0; i < facet.bcCount; i += 1) {
    let eq: ptr<DaeEqRec> = b.eqPtr(facet.bcEqIds[i]);
    let l: f64 = evalBoundaryExprNode(b, eq.lhs as ExprId, ya, yb, params);
    let r: f64 = evalBoundaryExprNode(b, eq.rhs as ExprId, ya, yb, params);
    outRes[i] = l - r;
  }
  return facet.bcCount;
}

// ============================================================================
// 2. Delay & Neutral Delay Differential Equation (DDE / NDDE) Facet (SoA)
// ============================================================================

export struct DelayFacet {
  dae: ptr<DaeBuilder>;
  count: i32;
  cap: i32;
  targetExprs: ptr<ExprId>;
  tauExprs: ptr<ExprId>;
  historyExprs: ptr<ExprId>;
  historyDerivExprs: ptr<ExprId>;
  flagsArr: ptr<i32>;

  // SoA circular history buffer for time-domain interpolation
  histVars: i32;
  histLen: i32;
  histCap: i32;
  histTimes: ptr<f64>;
  histStates: ptr<f64>; // histLen * histVars

  fn create(dae: ptr<DaeBuilder>, maxHistorySteps: i32): ptr<DelayFacet> {
    let f: ptr<DelayFacet> = stdAlloc(sizeof(DelayFacet) as i32) as ptr<DelayFacet>;
    f.dae = dae;
    f.count = 0;
    f.cap = 16;
    f.targetExprs = stdAlloc(f.cap * 4) as ptr<ExprId>;
    f.tauExprs = stdAlloc(f.cap * 4) as ptr<ExprId>;
    f.historyExprs = stdAlloc(f.cap * 4) as ptr<ExprId>;
    f.historyDerivExprs = stdAlloc(f.cap * 4) as ptr<ExprId>;
    f.flagsArr = stdAlloc(f.cap * 4) as ptr<i32>;

    f.histVars = dae.varCount > 0 ? dae.varCount : 16;
    f.histLen = 0;
    f.histCap = maxHistorySteps > 16 ? maxHistorySteps : 256;
    f.histTimes = stdAlloc(f.histCap * 8) as ptr<f64>;
    f.histStates = stdAlloc(f.histCap * f.histVars * 8) as ptr<f64>;
    return f;
  }

  fn addChannel(
    self: ptr<DelayFacet>,
    targetExpr: ExprId,
    tauExpr: ExprId,
    historyExpr: ExprId,
    historyDerivExpr: ExprId,
    flags: i32
  ): DelayChannelId {
    if (self.count >= self.cap) {
      let nc: i32 = self.cap * 2;
      let nt: ptr<ExprId> = stdAlloc(nc * 4) as ptr<ExprId>;
      let ntau: ptr<ExprId> = stdAlloc(nc * 4) as ptr<ExprId>;
      let nh: ptr<ExprId> = stdAlloc(nc * 4) as ptr<ExprId>;
      let nhd: ptr<ExprId> = stdAlloc(nc * 4) as ptr<ExprId>;
      let nf: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < self.count; i += 1) {
        nt[i] = self.targetExprs[i];
        ntau[i] = self.tauExprs[i];
        nh[i] = self.historyExprs[i];
        nhd[i] = self.historyDerivExprs[i];
        nf[i] = self.flagsArr[i];
      }
      self.targetExprs = nt;
      self.tauExprs = ntau;
      self.historyExprs = nh;
      self.historyDerivExprs = nhd;
      self.flagsArr = nf;
      self.cap = nc;
    }
    let idx: i32 = self.count;
    self.targetExprs[idx] = targetExpr;
    self.tauExprs[idx] = tauExpr;
    self.historyExprs[idx] = historyExpr;
    self.historyDerivExprs[idx] = historyDerivExpr;
    self.flagsArr[idx] = flags;
    self.count = idx + 1;
    return idx as DelayChannelId;
  }

  fn addDelayExpr(
    self: ptr<DelayFacet>,
    targetExpr: ExprId,
    tauExpr: ExprId,
    historyExpr: ExprId,
    historyDerivExpr: ExprId,
    flags: i32
  ): ExprId {
    let ch: DelayChannelId = self.addChannel(targetExpr, tauExpr, historyExpr, historyDerivExpr, flags);
    let eid: ExprId = self.dae.exprReal(0.0);
    let rec: ptr<DaeExprRec> = self.dae.exprPtr(eid);
    rec.kind = FACET_EXPR_DELAY;
    rec.data1 = ch as i32;
    rec.left = targetExpr as i32;
    rec.right = tauExpr as i32;
    return eid;
  }

  fn channelCount(self: ptr<DelayFacet>): i32 {
    return self.count;
  }

  fn evalTau(self: ptr<DelayFacet>, ch: DelayChannelId, vals: ptr<f64>): f64 {
    let idx: i32 = ch as i32;
    if (idx < 0 || idx >= self.count) return 0.0;
    let tauExpr: ExprId = self.tauExprs[idx];
    return (tauExpr as i32) >= 0 ? evalDaeExpr(self.dae, tauExpr, vals) : 0.0;
  }

  fn evalHistory(self: ptr<DelayFacet>, ch: DelayChannelId, vals: ptr<f64>): f64 {
    let idx: i32 = ch as i32;
    if (idx < 0 || idx >= self.count) return 0.0;
    let hExpr: ExprId = self.historyExprs[idx];
    if ((hExpr as i32) >= 0) return evalDaeExpr(self.dae, hExpr, vals);
    let tExpr: ExprId = self.targetExprs[idx];
    return (tExpr as i32) >= 0 ? evalDaeExpr(self.dae, tExpr, vals) : 0.0;
  }

  fn recordHistory(self: ptr<DelayFacet>, t: f64, vals: ptr<f64>, nVars: i32): void {
    let nv: i32 = nVars < self.histVars ? nVars : self.histVars;
    if (self.histLen >= self.histCap) {
      let nc: i32 = self.histCap * 2;
      let nt: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      let ns: ptr<f64> = stdAlloc(nc * self.histVars * 8) as ptr<f64>;
      for (let i: i32 = 0; i < self.histLen; i += 1) {
        nt[i] = self.histTimes[i];
        let base: i32 = i * self.histVars;
        for (let v: i32 = 0; v < self.histVars; v += 1) ns[base + v] = self.histStates[base + v];
      }
      self.histTimes = nt;
      self.histStates = ns;
      self.histCap = nc;
    }
    let row: i32 = self.histLen;
    self.histTimes[row] = t;
    let base: i32 = row * self.histVars;
    for (let v: i32 = 0; v < nv; v += 1) self.histStates[base + v] = vals[v];
    self.histLen = row + 1;
  }

  // Evaluates delayed target expression at t - tau via linear history interpolation (or historyExpr if t - tau <= t0).
  fn evalDelayed(self: ptr<DelayFacet>, ch: DelayChannelId, t: f64, vals: ptr<f64>, scratch: ptr<f64>): f64 {
    let idx: i32 = ch as i32;
    if (idx < 0 || idx >= self.count) return 0.0;
    let tau: f64 = self.evalTau(ch, vals);
    let tQuery: f64 = t - tau;
    if (self.histLen == 0 || tQuery <= self.histTimes[0]) {
      return self.evalHistory(ch, vals);
    }
    let last: i32 = self.histLen - 1;
    if (tQuery >= self.histTimes[last]) {
      let base: i32 = last * self.histVars;
      for (let v: i32 = 0; v < self.histVars; v += 1) scratch[v] = self.histStates[base + v];
      return evalDaeExpr(self.dae, self.targetExprs[idx], scratch);
    }
    // Binary search for bracketing interval [lo, hi]
    let lo: i32 = 0;
    let hi: i32 = last;
    while (lo + 1 < hi) {
      let mid: i32 = (lo + hi) >> 1;
      if (self.histTimes[mid] <= tQuery) lo = mid;
      else hi = mid;
    }
    let t0: f64 = self.histTimes[lo];
    let t1: f64 = self.histTimes[hi];
    let alpha: f64 = t1 > t0 ? (tQuery - t0) / (t1 - t0) : 0.0;
    let b0: i32 = lo * self.histVars;
    let b1: i32 = hi * self.histVars;
    for (let v: i32 = 0; v < self.histVars; v += 1) {
      scratch[v] = self.histStates[b0 + v] * (1.0 - alpha) + self.histStates[b1 + v] * alpha;
    }
    return evalDaeExpr(self.dae, self.targetExprs[idx], scratch);
  }
}

// ============================================================================
// 3. Jump Process / SSA / Hybrid ODE-SSA Facet (SoA)
// ============================================================================

export struct FacetRng {
  state: i64;
  inc: i64;

  fn init(self: ptr<FacetRng>, seed: i64, seq: i64): void {
    self.state = 0 as i64;
    self.inc = (seq << (1 as i64)) | (1 as i64);
    self.nextU32();
    self.state = self.state + seed;
    self.nextU32();
  }

  fn nextU32(self: ptr<FacetRng>): u32 {
    let oldstate: i64 = self.state;
    self.state = oldstate * (6364136223846793005 as i64) + self.inc;
    let xorshifted: u32 = ((((oldstate >> (18 as i64)) ^ oldstate) >> (27 as i64)) & (0xFFFFFFFF as i64)) as u32;
    let rot: u32 = ((oldstate >> (59 as i64)) & (31 as i64)) as u32;
    return (xorshifted >> rot) | (xorshifted << (((0 as u32) - rot) & (31 as u32)));
  }

  fn uniformF64(self: ptr<FacetRng>): f64 {
    let a: u32 = self.nextU32() >> (5 as u32);
    let b: u32 = self.nextU32() >> (6 as u32);
    return ((a as f64) * 67108864.0 + (b as f64)) * (1.0 / 9007199254740992.0);
  }

  fn normalF64(self: ptr<FacetRng>): f64 {
    let u1: f64 = self.uniformF64();
    if (u1 < 1.0e-15) u1 = 1.0e-15;
    let u2: f64 = self.uniformF64();
    return sqrtF64(-2.0 * logF64(u1)) * cosF64(MATH_TWO_PI * u2);
  }
}

@no_gc
fn samplePoissonKnuth(rng: ptr<FacetRng>, lambda: f64): i32 {
  if (lambda <= 0.0) return 0;
  if (lambda < 30.0) {
    let l: f64 = expF64(-lambda);
    let k: i32 = 0;
    let p: f64 = 1.0;
    while (true) {
      k += 1;
      p *= rng.uniformF64();
      if (p <= l) break;
    }
    return k - 1;
  }
  let s: f64 = lambda + sqrtF64(lambda) * rng.normalF64();
  let r: i32 = (s + 0.5) as i32;
  return r > 0 ? r : 0;
}

export struct JumpResetFacet {
  dae: ptr<DaeBuilder>;
  jumpCount: i32;
  jumpCap: i32;
  propensityExprs: ptr<ExprId>;
  jumpFlags: ptr<i32>;
  affectStarts: ptr<i32>;
  affectCounts: ptr<i32>;

  affectCount: i32;
  affectCap: i32;
  affectVars: ptr<VarId>;
  affectExprs: ptr<ExprId>;
  affectModes: ptr<i32>;

  pool: ptr<ScratchPool>;

  fn create(dae: ptr<DaeBuilder>, pool: ptr<ScratchPool>): ptr<JumpResetFacet> {
    let f: ptr<JumpResetFacet> = stdAlloc(sizeof(JumpResetFacet) as i32) as ptr<JumpResetFacet>;
    f.dae = dae;
    f.jumpCount = 0;
    f.jumpCap = 32;
    f.propensityExprs = stdAlloc(f.jumpCap * 4) as ptr<ExprId>;
    f.jumpFlags = stdAlloc(f.jumpCap * 4) as ptr<i32>;
    f.affectStarts = stdAlloc(f.jumpCap * 4) as ptr<i32>;
    f.affectCounts = stdAlloc(f.jumpCap * 4) as ptr<i32>;

    f.affectCount = 0;
    f.affectCap = 64;
    f.affectVars = stdAlloc(f.affectCap * 4) as ptr<VarId>;
    f.affectExprs = stdAlloc(f.affectCap * 4) as ptr<ExprId>;
    f.affectModes = stdAlloc(f.affectCap * 4) as ptr<i32>;
    f.pool = (pool as usize) != 0 ? pool : scratchPoolNew(8192);
    return f;
  }

  fn addJump(self: ptr<JumpResetFacet>, propensityExpr: ExprId, rateKind: JumpRateKind): JumpId {
    if (self.jumpCount >= self.jumpCap) {
      let nc: i32 = self.jumpCap * 2;
      let np: ptr<ExprId> = stdAlloc(nc * 4) as ptr<ExprId>;
      let nf: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let ns: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let ncnt: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < self.jumpCount; i += 1) {
        np[i] = self.propensityExprs[i];
        nf[i] = self.jumpFlags[i];
        ns[i] = self.affectStarts[i];
        ncnt[i] = self.affectCounts[i];
      }
      self.propensityExprs = np;
      self.jumpFlags = nf;
      self.affectStarts = ns;
      self.affectCounts = ncnt;
      self.jumpCap = nc;
    }
    let id: i32 = self.jumpCount;
    self.propensityExprs[id] = propensityExpr;
    self.jumpFlags[id] = rateKind as i32;
    self.affectStarts[id] = self.affectCount;
    self.affectCounts[id] = 0;
    self.jumpCount = id + 1;
    return id as JumpId;
  }

  fn addAffect(
    self: ptr<JumpResetFacet>,
    jumpId: JumpId,
    targetVar: VarId,
    deltaExpr: ExprId,
    mode: JumpAffectMode
  ): void {
    let jid: i32 = jumpId as i32;
    if (jid < 0 || jid >= self.jumpCount) return;
    if (self.affectCount >= self.affectCap) {
      let nc: i32 = self.affectCap * 2;
      let nv: ptr<VarId> = stdAlloc(nc * 4) as ptr<VarId>;
      let ne: ptr<ExprId> = stdAlloc(nc * 4) as ptr<ExprId>;
      let nm: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < self.affectCount; i += 1) {
        nv[i] = self.affectVars[i];
        ne[i] = self.affectExprs[i];
        nm[i] = self.affectModes[i];
      }
      self.affectVars = nv;
      self.affectExprs = ne;
      self.affectModes = nm;
      self.affectCap = nc;
    }
    let idx: i32 = self.affectCount;
    self.affectVars[idx] = targetVar;
    self.affectExprs[idx] = deltaExpr;
    self.affectModes[idx] = mode as i32;
    self.affectCount = idx + 1;
    self.affectCounts[jid] = self.affectCounts[jid] + 1;
  }

  fn count(self: ptr<JumpResetFacet>): i32 {
    return self.jumpCount;
  }

  fn evalPropensities(self: ptr<JumpResetFacet>, vals: ptr<f64>, outProps: ptr<f64>): f64 {
    return jumpEvalPropensities(self, vals, outProps);
  }

  fn applyJump(self: ptr<JumpResetFacet>, jIdx: i32, vals: ptr<f64>, mult: f64, clampNonNeg: bool): void {
    let start: i32 = self.affectStarts[jIdx];
    let cnt: i32 = self.affectCounts[jIdx];
    for (let a: i32 = 0; a < cnt; a += 1) {
      let idx: i32 = start + a;
      let vIdx: i32 = self.affectVars[idx] as i32;
      let dExpr: ExprId = self.affectExprs[idx];
      let dVal: f64 = (dExpr as i32) >= 0 ? evalDaeExpr(self.dae, dExpr, vals) : 0.0;
      if (self.affectModes[idx] == (JumpAffectMode.Assign as i32)) {
        vals[vIdx] = dVal;
      } else {
        let nextV: f64 = vals[vIdx] + dVal * mult;
        vals[vIdx] = (clampNonNeg && nextV < 0.0) ? 0.0 : nextV;
      }
    }
  }

  fn runGillespie(
    self: ptr<JumpResetFacet>,
    trackedVars: ptr<VarId>,
    nTracked: i32,
    t0: f64,
    tEnd: f64,
    maxEvents: i32,
    seed: i64,
    vals: ptr<f64>,
    outTimes: ptr<f64>,
    outStates: ptr<f64>,
    outJumpIds: ptr<i32>
  ): i32 {
    if (self.jumpCount == 0 || nTracked <= 0 || maxEvents <= 0) return 0;
    let nJ: i32 = self.jumpCount;
    let propBuf: ptr<f64> = 0 as ptr<f64>;
    with (scratchScope(self.pool)) {
      let rng: ptr<FacetRng> = self.pool.allocBytes(sizeof(FacetRng) as i32) as ptr<FacetRng>;
      rng.init(seed != (0 as i64) ? seed : (42 as i64), 1 as i64);
      propBuf = self.pool.allocF64(nJ);
      let t: f64 = t0;
      let recIdx: i32 = 0;

      outTimes[0] = t;
      outJumpIds[0] = -1;
      for (let k: i32 = 0; k < nTracked; k += 1) {
        outStates[k] = vals[trackedVars[k] as i32];
      }
      recIdx = 1;

      while (t < tEnd && recIdx < maxEvents) {
        let a0: f64 = jumpEvalPropensities(self, vals, propBuf);
        if (a0 <= 1.0e-15) break;
        let r1: f64 = rng.uniformF64();
        if (r1 < 1.0e-15) r1 = 1.0e-15;
        let tau: f64 = -logF64(r1) / a0;
        if (t + tau > tEnd) break;
        t += tau;

        let thr: f64 = rng.uniformF64() * a0;
        let cum: f64 = 0.0;
        let chosen: i32 = nJ - 1;
        for (let j: i32 = 0; j < nJ; j += 1) {
          cum += propBuf[j];
          if (cum >= thr) {
            chosen = j;
            break;
          }
        }
        self.applyJump(chosen, vals, 1.0, false);

        outTimes[recIdx] = t;
        outJumpIds[recIdx] = chosen;
        let rowOff: i32 = recIdx * nTracked;
        for (let k: i32 = 0; k < nTracked; k += 1) {
          outStates[rowOff + k] = vals[trackedVars[k] as i32];
        }
        recIdx += 1;
      }
      return recIdx;
    }
    return 0;
  }

  fn runTauLeaping(
    self: ptr<JumpResetFacet>,
    trackedVars: ptr<VarId>,
    nTracked: i32,
    t0: f64,
    tEnd: f64,
    steps: i32,
    seed: i64,
    vals: ptr<f64>,
    outTimes: ptr<f64>,
    outStates: ptr<f64>
  ): i32 {
    if (self.jumpCount == 0 || nTracked <= 0 || steps <= 0) return 0;
    let nJ: i32 = self.jumpCount;
    let dt: f64 = (tEnd - t0) / (steps as f64);
    with (scratchScope(self.pool)) {
      let rng: ptr<FacetRng> = self.pool.allocBytes(sizeof(FacetRng) as i32) as ptr<FacetRng>;
      rng.init(seed != (0 as i64) ? seed : (42 as i64), 1 as i64);
      let propBuf: ptr<f64> = self.pool.allocF64(nJ);
      outTimes[0] = t0;
      for (let k: i32 = 0; k < nTracked; k += 1) {
        outStates[k] = vals[trackedVars[k] as i32];
      }
      for (let s: i32 = 1; s <= steps; s += 1) {
        jumpEvalPropensities(self, vals, propBuf);
        for (let j: i32 = 0; j < nJ; j += 1) {
          let kFires: i32 = samplePoissonKnuth(rng, propBuf[j] * dt);
          if (kFires > 0) self.applyJump(j, vals, kFires as f64, true);
        }
        outTimes[s] = t0 + (s as f64) * dt;
        let rowOff: i32 = s * nTracked;
        for (let k: i32 = 0; k < nTracked; k += 1) {
          outStates[rowOff + k] = vals[trackedVars[k] as i32];
        }
      }
      return steps + 1;
    }
    return 0;
  }

  fn runHybridOdeSsa(
    self: ptr<JumpResetFacet>,
    odeVars: ptr<VarId>,
    odeDrifts: ptr<ExprId>,
    nOde: i32,
    trackedVars: ptr<VarId>,
    nTracked: i32,
    t0: f64,
    tEnd: f64,
    steps: i32,
    seed: i64,
    vals: ptr<f64>,
    outTimes: ptr<f64>,
    outStates: ptr<f64>
  ): i32 {
    if (steps <= 0 || nTracked <= 0) return 0;
    let nJ: i32 = self.jumpCount;
    let dt: f64 = (tEnd - t0) / (steps as f64);
    with (scratchScope(self.pool)) {
      let rng: ptr<FacetRng> = self.pool.allocBytes(sizeof(FacetRng) as i32) as ptr<FacetRng>;
      rng.init(seed != (0 as i64) ? seed : (42 as i64), 1 as i64);
      let propBuf: ptr<f64> = self.pool.allocF64(nJ > 0 ? nJ : 1);
      let k1Buf: ptr<f64> = self.pool.allocF64(nOde > 0 ? nOde : 1);

      let u0: f64 = rng.uniformF64();
      if (u0 < 1.0e-15) u0 = 1.0e-15;
      let nextJumpHazard: f64 = -logF64(u0);
      let accumHazard: f64 = 0.0;

      outTimes[0] = t0;
      for (let k: i32 = 0; k < nTracked; k += 1) {
        outStates[k] = vals[trackedVars[k] as i32];
      }

      for (let s: i32 = 1; s <= steps; s += 1) {
        for (let i: i32 = 0; i < nOde; i += 1) {
          let fId: ExprId = odeDrifts[i];
          k1Buf[i] = (fId as i32) >= 0 ? evalDaeExpr(self.dae, fId, vals) : 0.0;
        }
        for (let i: i32 = 0; i < nOde; i += 1) {
          let vIdx: i32 = odeVars[i] as i32;
          vals[vIdx] = vals[vIdx] + dt * k1Buf[i];
        }
        if (nJ > 0) {
          let a0: f64 = jumpEvalPropensities(self, vals, propBuf);
          accumHazard += a0 * dt;
          let guard: i32 = 0;
          while (accumHazard >= nextJumpHazard && a0 > 1.0e-15 && guard < 16) {
            accumHazard -= nextJumpHazard;
            let ur: f64 = rng.uniformF64();
            if (ur < 1.0e-15) ur = 1.0e-15;
            nextJumpHazard = -logF64(ur);
            guard += 1;

            let thr: f64 = rng.uniformF64() * a0;
            let cum: f64 = 0.0;
            let chosen: i32 = nJ - 1;
            for (let j: i32 = 0; j < nJ; j += 1) {
              cum += propBuf[j];
              if (cum >= thr) { chosen = j; break; }
            }
            self.applyJump(chosen, vals, 1.0, false);
            a0 = jumpEvalPropensities(self, vals, propBuf);
          }
        }
        outTimes[s] = t0 + (s as f64) * dt;
        let rowOff: i32 = s * nTracked;
        for (let k: i32 = 0; k < nTracked; k += 1) {
          outStates[rowOff + k] = vals[trackedVars[k] as i32];
        }
      }
      return steps + 1;
    }
    return 0;
  }
}

@no_gc
export fn jumpEvalPropensities(facet: ptr<JumpResetFacet>, vals: ptr<f64>, outProps: ptr<f64>): f64 {
  let total: f64 = 0.0;
  for (let i: i32 = 0; i < facet.jumpCount; i += 1) {
    let pExpr: ExprId = facet.propensityExprs[i];
    let r: f64 = (pExpr as i32) >= 0 ? evalDaeExpr(facet.dae, pExpr, vals) : 0.0;
    if (r < 0.0) r = 0.0;
    outProps[i] = r;
    total += r;
  }
  return total;
}

// ============================================================================
// 4. Stochastic Differential Equation (SDE) Facet (SoA)
// ============================================================================

export struct StochasticFacet {
  dae: ptr<DaeBuilder>;
  noiseType: SdeNoiseType;
  calculus: SdeCalculus;
  brownianDim: i32;
  seed: i64;
  ensemblePaths: i32;

  diffCount: i32;
  diffCap: i32;
  stateVars: ptr<VarId>;
  noiseChannels: ptr<i32>;
  diffExprs: ptr<ExprId>;
  diffFlags: ptr<i32>;

  pool: ptr<ScratchPool>;

  fn create(dae: ptr<DaeBuilder>, pool: ptr<ScratchPool>): ptr<StochasticFacet> {
    let f: ptr<StochasticFacet> = stdAlloc(sizeof(StochasticFacet) as i32) as ptr<StochasticFacet>;
    f.dae = dae;
    f.noiseType = SdeNoiseType.Diagonal;
    f.calculus = SdeCalculus.Ito;
    f.brownianDim = 0;
    f.seed = 1337 as i64;
    f.ensemblePaths = 64;
    f.diffCount = 0;
    f.diffCap = 32;
    f.stateVars = stdAlloc(f.diffCap * 4) as ptr<VarId>;
    f.noiseChannels = stdAlloc(f.diffCap * 4) as ptr<i32>;
    f.diffExprs = stdAlloc(f.diffCap * 4) as ptr<ExprId>;
    f.diffFlags = stdAlloc(f.diffCap * 4) as ptr<i32>;
    f.pool = (pool as usize) != 0 ? pool : scratchPoolNew(16384);
    return f;
  }

  fn setConfig(
    self: ptr<StochasticFacet>,
    noiseType: SdeNoiseType,
    calculus: SdeCalculus,
    brownianDim: i32,
    seed: i64,
    ensemblePaths: i32
  ): void {
    self.noiseType = noiseType;
    self.calculus = calculus;
    if (brownianDim >= 0) self.brownianDim = brownianDim;
    if (seed != (0 as i64)) self.seed = seed;
    if (ensemblePaths > 0) self.ensemblePaths = ensemblePaths;
  }

  fn addDiffusion(
    self: ptr<StochasticFacet>,
    stateVar: VarId,
    exprId: ExprId,
    noiseChannel: i32,
    flags: i32
  ): DiffusionId {
    if (self.diffCount >= self.diffCap) {
      let nc: i32 = self.diffCap * 2;
      let nsv: ptr<VarId> = stdAlloc(nc * 4) as ptr<VarId>;
      let nch: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nex: ptr<ExprId> = stdAlloc(nc * 4) as ptr<ExprId>;
      let nfl: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < self.diffCount; i += 1) {
        nsv[i] = self.stateVars[i];
        nch[i] = self.noiseChannels[i];
        nex[i] = self.diffExprs[i];
        nfl[i] = self.diffFlags[i];
      }
      self.stateVars = nsv;
      self.noiseChannels = nch;
      self.diffExprs = nex;
      self.diffFlags = nfl;
      self.diffCap = nc;
    }
    let idx: i32 = self.diffCount;
    self.stateVars[idx] = stateVar;
    self.noiseChannels[idx] = noiseChannel >= 0 ? noiseChannel : idx;
    self.diffExprs[idx] = exprId;
    self.diffFlags[idx] = flags;
    self.diffCount = idx + 1;
    return idx as DiffusionId;
  }

  fn evalDiffusions(self: ptr<StochasticFacet>, vals: ptr<f64>, outVals: ptr<f64>): i32 {
    return sdeEvalDiffusions(self, vals, outVals);
  }

  fn runEulerMaruyama(
    self: ptr<StochasticFacet>,
    stateVars: ptr<VarId>,
    driftExprs: ptr<ExprId>,
    nStates: i32,
    t0: f64,
    tEnd: f64,
    steps: i32,
    seed: i64,
    vals: ptr<f64>,
    outTimes: ptr<f64>,
    outStates: ptr<f64>
  ): i32 {
    if (steps <= 0 || nStates <= 0) return 0;
    let mBrown: i32 = self.brownianDim > 0 ? self.brownianDim : nStates;
    let dt: f64 = (tEnd - t0) / (steps as f64);
    let sqrtDt: f64 = sqrtF64(dt);
    with (scratchScope(self.pool)) {
      let rng: ptr<FacetRng> = self.pool.allocBytes(sizeof(FacetRng) as i32) as ptr<FacetRng>;
      rng.init(seed != (0 as i64) ? seed : self.seed, 1 as i64);
      let dWBuf: ptr<f64> = self.pool.allocF64(mBrown);
      let nextBuf: ptr<f64> = self.pool.allocF64(nStates);

      outTimes[0] = t0;
      for (let i: i32 = 0; i < nStates; i += 1) {
        outStates[i] = vals[stateVars[i] as i32];
      }

      for (let s: i32 = 1; s <= steps; s += 1) {
        for (let j: i32 = 0; j < mBrown; j += 1) dWBuf[j] = rng.normalF64() * sqrtDt;

        for (let i: i32 = 0; i < nStates; i += 1) {
          let vIdx: i32 = stateVars[i] as i32;
          let fExpr: ExprId = driftExprs[i];
          let fVal: f64 = (fExpr as i32) >= 0 ? evalDaeExpr(self.dae, fExpr, vals) : 0.0;
          nextBuf[i] = vals[vIdx] + fVal * dt;
        }

        for (let d: i32 = 0; d < self.diffCount; d += 1) {
          let stVar: i32 = self.stateVars[d] as i32;
          let ch: i32 = self.noiseChannels[d];
          let gExpr: ExprId = self.diffExprs[d];
          if ((gExpr as i32) < 0 || ch < 0 || ch >= mBrown) continue;
          let gVal: f64 = evalDaeExpr(self.dae, gExpr, vals);
          let dW: f64 = dWBuf[ch];
          for (let i: i32 = 0; i < nStates; i += 1) {
            if ((stateVars[i] as i32) == stVar) {
              nextBuf[i] = nextBuf[i] + gVal * dW;
              break;
            }
          }
        }

        outTimes[s] = t0 + (s as f64) * dt;
        let rowOff: i32 = s * nStates;
        for (let i: i32 = 0; i < nStates; i += 1) {
          let vIdx: i32 = stateVars[i] as i32;
          vals[vIdx] = nextBuf[i];
          outStates[rowOff + i] = nextBuf[i];
        }
      }
      return steps + 1;
    }
    return 0;
  }

  fn runMilstein(
    self: ptr<StochasticFacet>,
    stateVars: ptr<VarId>,
    driftExprs: ptr<ExprId>,
    nStates: i32,
    t0: f64,
    tEnd: f64,
    steps: i32,
    seed: i64,
    vals: ptr<f64>,
    outTimes: ptr<f64>,
    outStates: ptr<f64>
  ): i32 {
    if (steps <= 0 || nStates <= 0) return 0;
    let vc: i32 = self.dae.varCount > nStates ? self.dae.varCount : nStates;
    let mBrown: i32 = self.brownianDim > 0 ? self.brownianDim : nStates;
    let dt: f64 = (tEnd - t0) / (steps as f64);
    let sqrtDt: f64 = sqrtF64(dt);
    with (scratchScope(self.pool)) {
      let rng: ptr<FacetRng> = self.pool.allocBytes(sizeof(FacetRng) as i32) as ptr<FacetRng>;
      rng.init(seed != (0 as i64) ? seed : self.seed, 1 as i64);
      let dWBuf: ptr<f64> = self.pool.allocF64(mBrown);
      let nextBuf: ptr<f64> = self.pool.allocF64(nStates);
      let dots: ptr<f64> = self.pool.allocF64(vc);
      for (let v: i32 = 0; v < vc; v += 1) dots[v] = 0.0;

      outTimes[0] = t0;
      for (let i: i32 = 0; i < nStates; i += 1) {
        outStates[i] = vals[stateVars[i] as i32];
      }

      for (let s: i32 = 1; s <= steps; s += 1) {
        for (let j: i32 = 0; j < mBrown; j += 1) dWBuf[j] = rng.normalF64() * sqrtDt;

        for (let i: i32 = 0; i < nStates; i += 1) {
          let vIdx: i32 = stateVars[i] as i32;
          let fExpr: ExprId = driftExprs[i];
          let fVal: f64 = (fExpr as i32) >= 0 ? evalDaeExpr(self.dae, fExpr, vals) : 0.0;
          nextBuf[i] = vals[vIdx] + fVal * dt;
        }

        for (let d: i32 = 0; d < self.diffCount; d += 1) {
          let stVar: i32 = self.stateVars[d] as i32;
          let ch: i32 = self.noiseChannels[d];
          let gExpr: ExprId = self.diffExprs[d];
          if ((gExpr as i32) < 0 || ch < 0 || ch >= mBrown || stVar < 0 || stVar >= vc) continue;

          dots[stVar] = 1.0;
          let gDual: DualVal = evalDaeExprDual(self.dae, gExpr, vals, dots);
          dots[stVar] = 0.0;

          let gVal: f64 = gDual.val;
          let gPrime: f64 = gDual.dot;

          let dW: f64 = dWBuf[ch];
          let corr: f64 = 0.5 * gVal * gPrime * (dW * dW - dt);
          for (let i: i32 = 0; i < nStates; i += 1) {
            if ((stateVars[i] as i32) == stVar) {
              nextBuf[i] = nextBuf[i] + gVal * dW + corr;
              break;
            }
          }
        }

        outTimes[s] = t0 + (s as f64) * dt;
        let rowOff: i32 = s * nStates;
        for (let i: i32 = 0; i < nStates; i += 1) {
          let vIdx: i32 = stateVars[i] as i32;
          vals[vIdx] = nextBuf[i];
          outStates[rowOff + i] = nextBuf[i];
        }
      }
      return steps + 1;
    }
    return 0;
  }

  fn runSRIW1(
    self: ptr<StochasticFacet>,
    stateVars: ptr<VarId>,
    driftExprs: ptr<ExprId>,
    nStates: i32,
    t0: f64,
    tEnd: f64,
    steps: i32,
    seed: i64,
    vals: ptr<f64>,
    outTimes: ptr<f64>,
    outStates: ptr<f64>
  ): i32 {
    if (steps <= 0 || nStates <= 0) return 0;
    let h: f64 = (tEnd - t0) / (steps as f64);
    let sqrtH: f64 = sqrtF64(h);
    let h32: f64 = h * sqrtH;
    let invSqrt3: f64 = 0.5773502691896257;
    with (scratchScope(self.pool)) {
      let rng: ptr<FacetRng> = self.pool.allocBytes(sizeof(FacetRng) as i32) as ptr<FacetRng>;
      rng.init(seed != (0 as i64) ? seed : self.seed, 1 as i64);
      let gExprByState: ptr<i32> = self.pool.allocI32(nStates);
      for (let i: i32 = 0; i < nStates; i += 1) {
        gExprByState[i] = -1;
        let stVar: i32 = stateVars[i] as i32;
        for (let d: i32 = 0; d < self.diffCount; d += 1) {
          if ((self.stateVars[d] as i32) == stVar) {
            gExprByState[i] = self.diffExprs[d] as i32;
            break;
          }
        }
      }
      let y0Buf: ptr<f64> = self.pool.allocF64(nStates);
      let f1Buf: ptr<f64> = self.pool.allocF64(nStates);
      let f2Buf: ptr<f64> = self.pool.allocF64(nStates);
      let g1Buf: ptr<f64> = self.pool.allocF64(nStates);
      let g2Buf: ptr<f64> = self.pool.allocF64(nStates);
      let g3Buf: ptr<f64> = self.pool.allocF64(nStates);
      let i1Buf: ptr<f64> = self.pool.allocF64(nStates);
      let i10Buf: ptr<f64> = self.pool.allocF64(nStates);

      outTimes[0] = t0;
      for (let i: i32 = 0; i < nStates; i += 1) outStates[i] = vals[stateVars[i] as i32];

      for (let s: i32 = 1; s <= steps; s += 1) {
        for (let i: i32 = 0; i < nStates; i += 1) {
          y0Buf[i] = vals[stateVars[i] as i32];
          let z1: f64 = rng.normalF64();
          let z2: f64 = rng.normalF64();
          i1Buf[i] = sqrtH * z1;
          i10Buf[i] = 0.5 * h32 * (z1 + invSqrt3 * z2);
        }
        for (let i: i32 = 0; i < nStates; i += 1) {
          let fId: i32 = driftExprs[i] as i32;
          let gId: i32 = gExprByState[i];
          f1Buf[i] = fId >= 0 ? evalDaeExpr(self.dae, fId as ExprId, vals) : 0.0;
          g1Buf[i] = gId >= 0 ? evalDaeExpr(self.dae, gId as ExprId, vals) : 0.0;
        }
        for (let i: i32 = 0; i < nStates; i += 1) {
          vals[stateVars[i] as i32] = y0Buf[i] + h * f1Buf[i] + sqrtH * g1Buf[i];
        }
        for (let i: i32 = 0; i < nStates; i += 1) {
          let fId: i32 = driftExprs[i] as i32;
          let gId: i32 = gExprByState[i];
          f2Buf[i] = fId >= 0 ? evalDaeExpr(self.dae, fId as ExprId, vals) : 0.0;
          g2Buf[i] = gId >= 0 ? evalDaeExpr(self.dae, gId as ExprId, vals) : 0.0;
        }
        for (let i: i32 = 0; i < nStates; i += 1) {
          vals[stateVars[i] as i32] = y0Buf[i] + h * f1Buf[i] - sqrtH * g1Buf[i];
        }
        for (let i: i32 = 0; i < nStates; i += 1) {
          let gId: i32 = gExprByState[i];
          g3Buf[i] = gId >= 0 ? evalDaeExpr(self.dae, gId as ExprId, vals) : 0.0;
        }
        outTimes[s] = t0 + (s as f64) * h;
        let rowOff: i32 = s * nStates;
        for (let i: i32 = 0; i < nStates; i += 1) {
          let i1: f64 = i1Buf[i];
          let driftStep: f64 = 0.5 * h * (f1Buf[i] + f2Buf[i]);
          let diffStep: f64 = g1Buf[i] * i1
            + (0.25 / sqrtH) * (g2Buf[i] - g3Buf[i]) * (i1 * i1 - h)
            + ((f2Buf[i] - f1Buf[i]) / h) * (i10Buf[i] - 0.5 * h * i1);
          let yNext: f64 = y0Buf[i] + driftStep + diffStep;
          vals[stateVars[i] as i32] = yNext;
          outStates[rowOff + i] = yNext;
        }
      }
      return steps + 1;
    }
    return 0;
  }

  // Runs `numPaths` trajectories and computes Welford online mean & sample variance.
  fn runEnsemble(
    self: ptr<StochasticFacet>,
    stateVars: ptr<VarId>,
    driftExprs: ptr<ExprId>,
    nStates: i32,
    t0: f64,
    tEnd: f64,
    steps: i32,
    numPaths: i32,
    baseSeed: i64,
    useMilstein: bool,
    initVals: ptr<f64>,
    outTimes: ptr<f64>,
    outMean: ptr<f64>,
    outVar: ptr<f64>
  ): i32 {
    if (numPaths <= 0 || steps <= 0 || nStates <= 0) return 0;
    let vc: i32 = self.dae.varCount > nStates ? self.dae.varCount : nStates;
    let totalElems: i32 = (steps + 1) * nStates;
    for (let i: i32 = 0; i < totalElems; i += 1) {
      outMean[i] = 0.0;
      outVar[i] = 0.0;
    }

    with (scratchScope(self.pool)) {
      let scratchVals: ptr<f64> = self.pool.allocF64(vc);
      let pathStates: ptr<f64> = self.pool.allocF64(totalElems);

      for (let p: i32 = 0; p < numPaths; p += 1) {
        for (let v: i32 = 0; v < vc; v += 1) scratchVals[v] = initVals[v];
        let pSeed: i64 = baseSeed + ((p as i64) * (7919 as i64)) + (1 as i64);
        if (useMilstein) {
          self.runMilstein(stateVars, driftExprs, nStates, t0, tEnd, steps, pSeed, scratchVals, outTimes, pathStates);
        } else {
          self.runEulerMaruyama(stateVars, driftExprs, nStates, t0, tEnd, steps, pSeed, scratchVals, outTimes, pathStates);
        }

        let invN: f64 = 1.0 / ((p + 1) as f64);
        for (let i: i32 = 0; i < totalElems; i += 1) {
          let x: f64 = pathStates[i];
          let mean: f64 = outMean[i];
          let delta: f64 = x - mean;
          let newMean: f64 = mean + delta * invN;
          let delta2: f64 = x - newMean;
          outMean[i] = newMean;
          outVar[i] = outVar[i] + delta * delta2;
        }
      }

      if (numPaths > 1) {
        let invNm1: f64 = 1.0 / ((numPaths - 1) as f64);
        for (let i: i32 = 0; i < totalElems; i += 1) {
          outVar[i] = outVar[i] * invNm1;
        }
      }
      return steps + 1;
    }
    return 0;
  }
}

@no_gc
export fn sdeEvalDiffusions(facet: ptr<StochasticFacet>, vals: ptr<f64>, outVals: ptr<f64>): i32 {
  for (let i: i32 = 0; i < facet.diffCount; i += 1) {
    let e: ExprId = facet.diffExprs[i];
    outVals[i] = (e as i32) >= 0 ? evalDaeExpr(facet.dae, e, vals) : 0.0;
  }
  return facet.diffCount;
}

// ============================================================================
// 5. Uncertainty, STL Robustness, & State Invariant Facet (SoA)
// ============================================================================

export struct UncertaintyFacet {
  dae: ptr<DaeBuilder>;

  uncCount: i32;
  uncCap: i32;
  uncVars: ptr<VarId>;
  uncDists: ptr<i32>;
  uncP1: ptr<f64>;
  uncP2: ptr<f64>;

  stlCount: i32;
  stlCap: i32;
  stlOps: ptr<i32>;
  stlLefts: ptr<i32>;
  stlRights: ptr<i32>;
  stlTLo: ptr<f64>;
  stlTHi: ptr<f64>;
  stlFlags: ptr<i32>;

  invCount: i32;
  invCap: i32;
  invStates: ptr<StateId>;
  invVars: ptr<VarId>;
  invLo: ptr<f64>;
  invHi: ptr<f64>;

  pool: ptr<ScratchPool>;

  fn create(dae: ptr<DaeBuilder>, pool: ptr<ScratchPool>): ptr<UncertaintyFacet> {
    let f: ptr<UncertaintyFacet> = stdAlloc(sizeof(UncertaintyFacet) as i32) as ptr<UncertaintyFacet>;
    f.dae = dae;
    f.uncCount = 0;
    f.uncCap = 32;
    f.uncVars = stdAlloc(f.uncCap * 4) as ptr<VarId>;
    f.uncDists = stdAlloc(f.uncCap * 4) as ptr<i32>;
    f.uncP1 = stdAlloc(f.uncCap * 8) as ptr<f64>;
    f.uncP2 = stdAlloc(f.uncCap * 8) as ptr<f64>;

    f.stlCount = 0;
    f.stlCap = 64;
    f.stlOps = stdAlloc(f.stlCap * 4) as ptr<i32>;
    f.stlLefts = stdAlloc(f.stlCap * 4) as ptr<i32>;
    f.stlRights = stdAlloc(f.stlCap * 4) as ptr<i32>;
    f.stlTLo = stdAlloc(f.stlCap * 8) as ptr<f64>;
    f.stlTHi = stdAlloc(f.stlCap * 8) as ptr<f64>;
    f.stlFlags = stdAlloc(f.stlCap * 4) as ptr<i32>;

    f.invCount = 0;
    f.invCap = 32;
    f.invStates = stdAlloc(f.invCap * 4) as ptr<StateId>;
    f.invVars = stdAlloc(f.invCap * 4) as ptr<VarId>;
    f.invLo = stdAlloc(f.invCap * 8) as ptr<f64>;
    f.invHi = stdAlloc(f.invCap * 8) as ptr<f64>;

    f.pool = (pool as usize) != 0 ? pool : scratchPoolNew(8192);
    return f;
  }

  fn setDistribution(
    self: ptr<UncertaintyFacet>,
    varId: VarId,
    distKind: UncertaintyDistKind,
    p1: f64,
    p2: f64
  ): i32 {
    if (self.uncCount >= self.uncCap) {
      let nc: i32 = self.uncCap * 2;
      let nv: ptr<VarId> = stdAlloc(nc * 4) as ptr<VarId>;
      let nd: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let np1: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      let np2: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      for (let i: i32 = 0; i < self.uncCount; i += 1) {
        nv[i] = self.uncVars[i];
        nd[i] = self.uncDists[i];
        np1[i] = self.uncP1[i];
        np2[i] = self.uncP2[i];
      }
      self.uncVars = nv;
      self.uncDists = nd;
      self.uncP1 = np1;
      self.uncP2 = np2;
      self.uncCap = nc;
    }
    let idx: i32 = self.uncCount;
    self.uncVars[idx] = varId;
    self.uncDists[idx] = distKind as i32;
    self.uncP1[idx] = p1;
    self.uncP2[idx] = p2;
    self.uncCount = idx + 1;
    return idx;
  }

  fn setInterval(self: ptr<UncertaintyFacet>, varId: VarId, lo: f64, hi: f64): i32 {
    return self.setDistribution(varId, UncertaintyDistKind.Interval, lo, hi);
  }

  fn addStlNode(
    self: ptr<UncertaintyFacet>,
    op: StlOp,
    leftId: i32,
    rightId: i32,
    tLo: f64,
    tHi: f64,
    flags: i32
  ): StlNodeId {
    if (self.stlCount >= self.stlCap) {
      let nc: i32 = self.stlCap * 2;
      let no: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nl: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nr: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nlo: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      let nhi: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      let nf: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < self.stlCount; i += 1) {
        no[i] = self.stlOps[i];
        nl[i] = self.stlLefts[i];
        nr[i] = self.stlRights[i];
        nlo[i] = self.stlTLo[i];
        nhi[i] = self.stlTHi[i];
        nf[i] = self.stlFlags[i];
      }
      self.stlOps = no;
      self.stlLefts = nl;
      self.stlRights = nr;
      self.stlTLo = nlo;
      self.stlTHi = nhi;
      self.stlFlags = nf;
      self.stlCap = nc;
    }
    let idx: i32 = self.stlCount;
    self.stlOps[idx] = op as i32;
    self.stlLefts[idx] = leftId;
    self.stlRights[idx] = rightId;
    self.stlTLo[idx] = tLo;
    self.stlTHi[idx] = tHi;
    self.stlFlags[idx] = flags;
    self.stlCount = idx + 1;
    return idx as StlNodeId;
  }

  fn addStlAtomic(self: ptr<UncertaintyFacet>, exprId: ExprId, flags: i32): StlNodeId {
    return self.addStlNode(StlOp.StlAtomic, exprId as i32, -1, 0.0, 0.0, flags);
  }

  fn addStlNot(self: ptr<UncertaintyFacet>, child: StlNodeId): StlNodeId {
    return self.addStlNode(StlOp.StlNot, child as i32, -1, 0.0, 0.0, 0);
  }

  fn addStlAnd(self: ptr<UncertaintyFacet>, left: StlNodeId, right: StlNodeId): StlNodeId {
    return self.addStlNode(StlOp.StlAnd, left as i32, right as i32, 0.0, 0.0, 0);
  }

  fn addStlOr(self: ptr<UncertaintyFacet>, left: StlNodeId, right: StlNodeId): StlNodeId {
    return self.addStlNode(StlOp.StlOr, left as i32, right as i32, 0.0, 0.0, 0);
  }

  fn addStlAlways(self: ptr<UncertaintyFacet>, child: StlNodeId, tLo: f64, tHi: f64): StlNodeId {
    return self.addStlNode(StlOp.StlAlways, child as i32, -1, tLo, tHi, 0);
  }

  fn addStlEventually(self: ptr<UncertaintyFacet>, child: StlNodeId, tLo: f64, tHi: f64): StlNodeId {
    return self.addStlNode(StlOp.StlEventually, child as i32, -1, tLo, tHi, 0);
  }

  fn addStlUntil(self: ptr<UncertaintyFacet>, left: StlNodeId, right: StlNodeId, tLo: f64, tHi: f64): StlNodeId {
    return self.addStlNode(StlOp.StlUntil, left as i32, right as i32, tLo, tHi, 0);
  }

  fn addStateInvariant(self: ptr<UncertaintyFacet>, stateId: StateId, varId: VarId, lo: f64, hi: f64): i32 {
    if (self.invCount >= self.invCap) {
      let nc: i32 = self.invCap * 2;
      let ns: ptr<StateId> = stdAlloc(nc * 4) as ptr<StateId>;
      let nv: ptr<VarId> = stdAlloc(nc * 4) as ptr<VarId>;
      let nlo: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      let nhi: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      for (let i: i32 = 0; i < self.invCount; i += 1) {
        ns[i] = self.invStates[i];
        nv[i] = self.invVars[i];
        nlo[i] = self.invLo[i];
        nhi[i] = self.invHi[i];
      }
      self.invStates = ns;
      self.invVars = nv;
      self.invLo = nlo;
      self.invHi = nhi;
      self.invCap = nc;
    }
    let idx: i32 = self.invCount;
    self.invStates[idx] = stateId;
    self.invVars[idx] = varId;
    self.invLo[idx] = lo;
    self.invHi[idx] = hi;
    self.invCount = idx + 1;
    return idx;
  }

  fn evalTrajectoryRobustness(
    self: ptr<UncertaintyFacet>,
    rootStl: StlNodeId,
    times: ptr<f64>,
    traj: ptr<f64>,
    numTimes: i32,
    nVars: i32
  ): f64 {
    return uncEvalStlTrajectoryRobustness(self, rootStl, 0, times, traj, numTimes, nVars);
  }

  fn checkStateInvariantMargin(self: ptr<UncertaintyFacet>, stateId: StateId, vals: ptr<f64>): f64 {
    return uncCheckStateMargin(self, stateId, vals);
  }

  fn evalExprInterval(
    self: ptr<UncertaintyFacet>,
    exprId: ExprId,
    nominalVals: ptr<f64>,
    outLo: ptr<f64>,
    outHi: ptr<f64>
  ): i32 {
    let vc: i32 = self.dae.varCount > 0 ? self.dae.varCount : 1;
    with (scratchScope(self.pool)) {
      let loBuf: ptr<f64> = self.pool.allocF64(vc);
      let hiBuf: ptr<f64> = self.pool.allocF64(vc);
      for (let v: i32 = 0; v < vc; v += 1) {
        let nom: f64 = (nominalVals as usize) != 0 ? nominalVals[v] : 0.0;
        loBuf[v] = nom;
        hiBuf[v] = nom;
      }
      for (let i: i32 = 0; i < self.uncCount; i += 1) {
        let vIdx: i32 = self.uncVars[i] as i32;
        if (vIdx < 0 || vIdx >= vc) continue;
        let p1: f64 = self.uncP1[i];
        let p2: f64 = self.uncP2[i];
        let lo: f64 = p1;
        let hi: f64 = p2;
        if (self.uncDists[i] == (UncertaintyDistKind.Normal as i32)) {
          lo = p1 - 3.0 * p2;
          hi = p1 + 3.0 * p2;
        }
        loBuf[vIdx] = lo;
        hiBuf[vIdx] = hi;
      }
      let maskPtr: ptr<i32> = self.pool.allocI32(1);
      maskPtr[0] = 0;
      let iv: Interval = evalDaeExprInterval(self.dae, exprId, loBuf, hiBuf, maskPtr);
      outLo[0] = iv.lo;
      outHi[0] = iv.hi;
      return maskPtr[0];
    }
    return 0;
  }
}

@no_gc
export fn uncEvalStlTrajectoryRobustness(
  facet: ptr<UncertaintyFacet>,
  nodeId: StlNodeId,
  timeIdx: i32,
  times: ptr<f64>,
  traj: ptr<f64>,
  numTimes: i32,
  nVars: i32
): f64 {
  let nid: i32 = nodeId as i32;
  if (nid < 0 || nid >= facet.stlCount || timeIdx < 0 || timeIdx >= numTimes) return 0.0;
  let op: StlOp = facet.stlOps[nid] as StlOp;
  let leftId: i32 = facet.stlLefts[nid];
  let rightId: i32 = facet.stlRights[nid];

  match (op) {
    StlAtomic => {
      let rowPtr: ptr<f64> = ((traj as usize) + ((timeIdx * nVars * 8) as usize)) as ptr<f64>;
      return evalDaeExpr(facet.dae, leftId as ExprId, rowPtr);
    },
    StlNot => {
      return -uncEvalStlTrajectoryRobustness(facet, leftId as StlNodeId, timeIdx, times, traj, numTimes, nVars);
    },
    StlAnd => {
      let a: f64 = uncEvalStlTrajectoryRobustness(facet, leftId as StlNodeId, timeIdx, times, traj, numTimes, nVars);
      let b: f64 = uncEvalStlTrajectoryRobustness(facet, rightId as StlNodeId, timeIdx, times, traj, numTimes, nVars);
      return fmin(a, b);
    },
    StlOr => {
      let a: f64 = uncEvalStlTrajectoryRobustness(facet, leftId as StlNodeId, timeIdx, times, traj, numTimes, nVars);
      let b: f64 = uncEvalStlTrajectoryRobustness(facet, rightId as StlNodeId, timeIdx, times, traj, numTimes, nVars);
      return fmax(a, b);
    },
    StlAlways => {
      let tNow: f64 = times[timeIdx];
      let tLo: f64 = tNow + facet.stlTLo[nid];
      let tHi: f64 = tNow + facet.stlTHi[nid];
      let minVal: f64 = 1.0e300;
      let found: bool = false;
      for (let k: i32 = timeIdx; k < numTimes; k += 1) {
        let tk: f64 = times[k];
        if (tk < tLo - 1.0e-12) continue;
        if (tk > tHi + 1.0e-12) break;
        let v: f64 = uncEvalStlTrajectoryRobustness(facet, leftId as StlNodeId, k, times, traj, numTimes, nVars);
        if (v < minVal) minVal = v;
        found = true;
      }
      return found ? minVal : 0.0;
    },
    StlEventually => {
      let tNow: f64 = times[timeIdx];
      let tLo: f64 = tNow + facet.stlTLo[nid];
      let tHi: f64 = tNow + facet.stlTHi[nid];
      let maxVal: f64 = -1.0e300;
      let found: bool = false;
      for (let k: i32 = timeIdx; k < numTimes; k += 1) {
        let tk: f64 = times[k];
        if (tk < tLo - 1.0e-12) continue;
        if (tk > tHi + 1.0e-12) break;
        let v: f64 = uncEvalStlTrajectoryRobustness(facet, leftId as StlNodeId, k, times, traj, numTimes, nVars);
        if (v > maxVal) maxVal = v;
        found = true;
      }
      return found ? maxVal : 0.0;
    },
    StlUntil => {
      let tNow: f64 = times[timeIdx];
      let tLo: f64 = tNow + facet.stlTLo[nid];
      let tHi: f64 = tNow + facet.stlTHi[nid];
      let best: f64 = -1.0e300;
      let prefixMin: f64 = 1.0e300;
      let found: bool = false;
      for (let k: i32 = timeIdx; k < numTimes; k += 1) {
        let tk: f64 = times[k];
        let vLeft: f64 = uncEvalStlTrajectoryRobustness(facet, leftId as StlNodeId, k, times, traj, numTimes, nVars);
        if (vLeft < prefixMin) prefixMin = vLeft;
        if (tk < tLo - 1.0e-12) continue;
        if (tk > tHi + 1.0e-12) break;
        let vRight: f64 = uncEvalStlTrajectoryRobustness(facet, rightId as StlNodeId, k, times, traj, numTimes, nVars);
        let cand: f64 = fmin(vRight, prefixMin);
        if (cand > best) best = cand;
        found = true;
      }
      return found ? best : 0.0;
    },
    _ => { return 0.0; }
  }
}

@no_gc
export fn uncCheckStateMargin(facet: ptr<UncertaintyFacet>, stateId: StateId, vals: ptr<f64>): f64 {
  if (facet.invCount == 0) return 1.0e300;
  let minMargin: f64 = 1.0e300;
  let sid: i32 = stateId as i32;
  for (let i: i32 = 0; i < facet.invCount; i += 1) {
    if ((facet.invStates[i] as i32) != sid) continue;
    let vIdx: i32 = facet.invVars[i] as i32;
    let val: f64 = vals[vIdx];
    let mLo: f64 = val - facet.invLo[i];
    let mHi: f64 = facet.invHi[i] - val;
    if (mLo < minMargin) minMargin = mLo;
    if (mHi < minMargin) minMargin = mHi;
  }
  return minMargin;
}

@no_gc
export fn evalDaeExprInterval(
  b: ptr<DaeBuilder>,
  exprId: ExprId,
  loVals: ptr<f64>,
  hiVals: ptr<f64>,
  outMask: ptr<i32>
): Interval {
  let eid: i32 = exprId as i32;
  if (eid < 0 || eid >= b.exprCount) return Interval.fromPoint(0.0);
  let rec: ptr<DaeExprRec> = b.exprPtr(exprId);
  let kind: i32 = rec.kind;

  if (kind == DB_EXPR_REAL) return Interval.fromPoint(rec.realVal);
  if (kind == DB_EXPR_INT || kind == DB_EXPR_BOOL) return Interval.fromPoint(rec.data1 as f64);
  if (kind == DB_EXPR_VAR) {
    let vId: i32 = rec.data1;
    if (vId >= 0 && vId < b.varCount) {
      return Interval.fromBounds(loVals[vId], hiVals[vId]);
    }
    return Interval.fromPoint(0.0);
  }
  if (kind == DB_EXPR_NEG) {
    return evalDaeExprInterval(b, rec.left as ExprId, loVals, hiVals, outMask).neg();
  }
  if (kind == DB_EXPR_BIN) {
    let l: Interval = evalDaeExprInterval(b, rec.left as ExprId, loVals, hiVals, outMask);
    let r: Interval = evalDaeExprInterval(b, rec.right as ExprId, loVals, hiVals, outMask);
    let op: i32 = rec.op;
    if (op == DB_OP_ADD) return l.add(r);
    if (op == DB_OP_SUB) return l.sub(r);
    if (op == DB_OP_MUL) return l.mul(r);
    if (op == DB_OP_DIV) {
      if (r.lo == 0.0 && r.hi == 0.0) {
        outMask[0] = outMask[0] | FACET_SING_DIV_ZERO_DEF;
      } else if (r.containsZero()) {
        outMask[0] = outMask[0] | FACET_SING_DIV_ZERO_POS;
      }
      return l.div(r);
    }
    if (op == DB_OP_POW) {
      if (l.hi < 0.0) outMask[0] = outMask[0] | FACET_SING_POW_DOMAIN;
      let expI: i32 = r.lo as i32;
      if (r.lo == r.hi && (expI as f64) == r.lo && expI >= 0) {
        return l.powInt(expI);
      }
      return Interval.entire();
    }
  }
  if (kind == DB_EXPR_CALL) {
    let tag: i32 = resolveCallTag(b, rec.op, rec.data1);
    let a: Interval = evalDaeExprInterval(b, rec.left as ExprId, loVals, hiVals, outMask);
    if (tag == (FacetCallTag.CallSin as i32)) return a.sin();
    if (tag == (FacetCallTag.CallCos as i32)) return a.cos();
    if (tag == (FacetCallTag.CallExp as i32)) return a.exp();
    if (tag == (FacetCallTag.CallAbs as i32)) return a.abs();
    if (tag == (FacetCallTag.CallSqrt as i32)) {
      if (a.hi < 0.0) outMask[0] = outMask[0] | FACET_SING_SQRT_NEG_DEF;
      else if (a.lo < 0.0) outMask[0] = outMask[0] | FACET_SING_SQRT_NEG_POS;
      return a.sqrt();
    }
    if (tag == (FacetCallTag.CallLog as i32)) {
      if (a.hi <= 0.0) outMask[0] = outMask[0] | FACET_SING_LOG_NONPOS_DEF;
      else if (a.lo <= 0.0) outMask[0] = outMask[0] | FACET_SING_LOG_NONPOS_POS;
      return a.log();
    }
  }
  return Interval.fromPoint(0.0);
}

// ============================================================================
// 6. Cross-Language DAE Inlining & Unboxed External Function Registry
// ============================================================================

export struct DaeOriginMap {
  varCap: i32;
  varOrigins: ptr<OriginSymbolId>;
  eqCap: i32;
  eqOrigins: ptr<OriginSymbolId>;

  fn create(initCap: i32): ptr<DaeOriginMap> {
    let c: i32 = initCap > 16 ? initCap : 64;
    let m: ptr<DaeOriginMap> = stdAlloc(sizeof(DaeOriginMap) as i32) as ptr<DaeOriginMap>;
    m.varCap = c;
    m.varOrigins = stdAlloc(c * 4) as ptr<OriginSymbolId>;
    m.eqCap = c;
    m.eqOrigins = stdAlloc(c * 4) as ptr<OriginSymbolId>;
    for (let i: i32 = 0; i < c; i += 1) {
      m.varOrigins[i] = -1 as OriginSymbolId;
      m.eqOrigins[i] = -1 as OriginSymbolId;
    }
    return m;
  }

  fn ensureVarCap(self: ptr<DaeOriginMap>, need: i32): void {
    if (need <= self.varCap) return;
    let nc: i32 = self.varCap * 2;
    while (nc < need) nc = nc * 2;
    let nv: ptr<OriginSymbolId> = stdAlloc(nc * 4) as ptr<OriginSymbolId>;
    for (let i: i32 = 0; i < self.varCap; i += 1) nv[i] = self.varOrigins[i];
    for (let i: i32 = self.varCap; i < nc; i += 1) nv[i] = -1 as OriginSymbolId;
    self.varOrigins = nv;
    self.varCap = nc;
  }

  fn ensureEqCap(self: ptr<DaeOriginMap>, need: i32): void {
    if (need <= self.eqCap) return;
    let nc: i32 = self.eqCap * 2;
    while (nc < need) nc = nc * 2;
    let ne: ptr<OriginSymbolId> = stdAlloc(nc * 4) as ptr<OriginSymbolId>;
    for (let i: i32 = 0; i < self.eqCap; i += 1) ne[i] = self.eqOrigins[i];
    for (let i: i32 = self.eqCap; i < nc; i += 1) ne[i] = -1 as OriginSymbolId;
    self.eqOrigins = ne;
    self.eqCap = nc;
  }

  fn setVarOrigin(self: ptr<DaeOriginMap>, varId: VarId, sym: OriginSymbolId): void {
    let idx: i32 = varId as i32;
    if (idx < 0) return;
    self.ensureVarCap(idx + 1);
    self.varOrigins[idx] = sym;
  }

  fn setEqOrigin(self: ptr<DaeOriginMap>, eqId: EqId, sym: OriginSymbolId): void {
    let idx: i32 = eqId as i32;
    if (idx < 0) return;
    self.ensureEqCap(idx + 1);
    self.eqOrigins[idx] = sym;
  }

  fn recordVarRange(self: ptr<DaeOriginMap>, startVar: i32, endVar: i32, sym: OriginSymbolId): void {
    if (endVar <= startVar) return;
    self.ensureVarCap(endVar);
    for (let v: i32 = startVar; v < endVar; v += 1) self.varOrigins[v] = sym;
  }

  fn recordEqRange(self: ptr<DaeOriginMap>, startEq: i32, endEq: i32, sym: OriginSymbolId): void {
    if (endEq <= startEq) return;
    self.ensureEqCap(endEq);
    for (let e: i32 = startEq; e < endEq; e += 1) self.eqOrigins[e] = sym;
  }

  fn getVarOrigin(self: ptr<DaeOriginMap>, varId: VarId): OriginSymbolId {
    let idx: i32 = varId as i32;
    if (idx < 0 || idx >= self.varCap) return -1 as OriginSymbolId;
    return self.varOrigins[idx];
  }

  fn getEqOrigin(self: ptr<DaeOriginMap>, eqId: EqId): OriginSymbolId {
    let idx: i32 = eqId as i32;
    if (idx < 0 || idx >= self.eqCap) return -1 as OriginSymbolId;
    return self.eqOrigins[idx];
  }
}

export struct LoweredPortBinding {
  portNameId: i32;
  potentialVarId: VarId;
  flowVarId: VarId;
  signalVarId: VarId;
}

export struct PolyglotInliner {
  dae: ptr<DaeBuilder>;
  originMap: ptr<DaeOriginMap>;

  fn create(dae: ptr<DaeBuilder>, originMap: ptr<DaeOriginMap>): ptr<PolyglotInliner> {
    let p: ptr<PolyglotInliner> = stdAlloc(sizeof(PolyglotInliner) as i32) as ptr<PolyglotInliner>;
    p.dae = dae;
    p.originMap = (originMap as usize) != 0 ? originMap : DaeOriginMap.create(64);
    return p;
  }

  fn recordComponentRange(
    self: ptr<PolyglotInliner>,
    startVar: i32,
    endVar: i32,
    startEq: i32,
    endEq: i32,
    originSym: OriginSymbolId
  ): void {
    self.originMap.recordVarRange(startVar, endVar, originSym);
    self.originMap.recordEqRange(startEq, endEq, originSym);
  }

  // Emits v_a = v_b, i_a + i_b = 0.0, and sig_a = sig_b into DaeBuilder. Returns count of equations added.
  fn bindPorts(
    self: ptr<PolyglotInliner>,
    portA: LoweredPortBinding,
    portB: LoweredPortBinding,
    originSym: OriginSymbolId,
    outEqIds: ptr<EqId>
  ): i32 {
    let b: ptr<DaeBuilder> = self.dae;
    let added: i32 = 0;

    if ((portA.potentialVarId as i32) >= 0 && (portB.potentialVarId as i32) >= 0) {
      let lhs: ExprId = b.exprVar(portA.potentialVarId);
      let rhs: ExprId = b.exprVar(portB.potentialVarId);
      let eqId: EqId = b.addEq(DaeEqKind.Simple, lhs, rhs, false);
      self.originMap.setEqOrigin(eqId, originSym);
      if ((outEqIds as usize) != 0) outEqIds[added] = eqId;
      added += 1;
    }

    if ((portA.flowVarId as i32) >= 0 && (portB.flowVarId as i32) >= 0) {
      let sumExpr: ExprId = b.exprBin(DaeBinOp.Add, b.exprVar(portA.flowVarId), b.exprVar(portB.flowVarId));
      let zero: ExprId = b.exprReal(0.0);
      let eqId: EqId = b.addEq(DaeEqKind.Simple, sumExpr, zero, false);
      self.originMap.setEqOrigin(eqId, originSym);
      if ((outEqIds as usize) != 0) outEqIds[added] = eqId;
      added += 1;
    }

    if ((portA.signalVarId as i32) >= 0 && (portB.signalVarId as i32) >= 0) {
      let lhs: ExprId = b.exprVar(portA.signalVarId);
      let rhs: ExprId = b.exprVar(portB.signalVarId);
      let eqId: EqId = b.addEq(DaeEqKind.Simple, lhs, rhs, false);
      self.originMap.setEqOrigin(eqId, originSym);
      if ((outEqIds as usize) != 0) outEqIds[added] = eqId;
      added += 1;
    }

    return added;
  }

  // Emits N-way acausal junction conservation: (N-1) across equalities + 1 KCL flow sum + (N-1) signal fan-outs.
  fn bindPortJunction(
    self: ptr<PolyglotInliner>,
    ports: ptr<LoweredPortBinding>,
    nPorts: i32,
    originSym: OriginSymbolId,
    outEqIds: ptr<EqId>
  ): i32 {
    if (nPorts < 2) return 0;
    if (nPorts == 2) return self.bindPorts(ports[0], ports[1], originSym, outEqIds);

    let b: ptr<DaeBuilder> = self.dae;
    let added: i32 = 0;

    // 1. Potential equalities
    let anchorPot: i32 = -1;
    for (let k: i32 = 0; k < nPorts; k += 1) {
      let pv: i32 = ports[k].potentialVarId as i32;
      if (pv >= 0) {
        if (anchorPot < 0) {
          anchorPot = pv;
        } else {
          let eqId: EqId = b.addEq(DaeEqKind.Simple, b.exprVar(anchorPot as VarId), b.exprVar(pv as VarId), false);
          self.originMap.setEqOrigin(eqId, originSym);
          if ((outEqIds as usize) != 0) outEqIds[added] = eqId;
          added += 1;
        }
      }
    }

    // 2. Single N-way KCL flow conservation equation
    let flowSum: i32 = -1;
    let flowCnt: i32 = 0;
    for (let k: i32 = 0; k < nPorts; k += 1) {
      let fv: i32 = ports[k].flowVarId as i32;
      if (fv >= 0) {
        let term: ExprId = b.exprVar(fv as VarId);
        if (flowSum < 0) {
          flowSum = term as i32;
        } else {
          flowSum = b.exprBin(DaeBinOp.Add, flowSum as ExprId, term) as i32;
        }
        flowCnt += 1;
      }
    }
    if (flowCnt >= 2) {
      let eqId: EqId = b.addEq(DaeEqKind.Simple, flowSum as ExprId, b.exprReal(0.0), false);
      self.originMap.setEqOrigin(eqId, originSym);
      if ((outEqIds as usize) != 0) outEqIds[added] = eqId;
      added += 1;
    }

    // 3. Causal signal fan-out equalities
    let anchorSig: i32 = -1;
    for (let k: i32 = 0; k < nPorts; k += 1) {
      let sv: i32 = ports[k].signalVarId as i32;
      if (sv >= 0) {
        if (anchorSig < 0) {
          anchorSig = sv;
        } else {
          let eqId: EqId = b.addEq(DaeEqKind.Simple, b.exprVar(anchorSig as VarId), b.exprVar(sv as VarId), false);
          self.originMap.setEqOrigin(eqId, originSym);
          if ((outEqIds as usize) != 0) outEqIds[added] = eqId;
          added += 1;
        }
      }
    }

    return added;
  }
}

export enum ExtFnKind {
  Affine = 0,
  Poly = 1,
  Lut1D = 2,
  SinHarmonic = 3
}

export struct UnboxedExternalFnRegistry {
  count: i32;
  cap: i32;
  nameIds: ptr<i32>;
  kinds: ptr<i32>;
  paramOffs: ptr<i32>;
  paramLens: ptr<i32>;
  paramBuf: ptr<f64>;
  paramBufLen: i32;
  paramBufCap: i32;
  scratch: ptr<f64>;
  scratchCap: i32;

  fn create(scratchDoubles: i32): ptr<UnboxedExternalFnRegistry> {
    let sc: i32 = scratchDoubles > 16 ? scratchDoubles : 1024;
    let r: ptr<UnboxedExternalFnRegistry> = stdAlloc(sizeof(UnboxedExternalFnRegistry) as i32) as ptr<UnboxedExternalFnRegistry>;
    r.count = 0;
    r.cap = 32;
    r.nameIds = stdAlloc(r.cap * 4) as ptr<i32>;
    r.kinds = stdAlloc(r.cap * 4) as ptr<i32>;
    r.paramOffs = stdAlloc(r.cap * 4) as ptr<i32>;
    r.paramLens = stdAlloc(r.cap * 4) as ptr<i32>;
    r.paramBufLen = 0;
    r.paramBufCap = 256;
    r.paramBuf = stdAlloc(r.paramBufCap * 8) as ptr<f64>;
    r.scratchCap = sc;
    r.scratch = stdAlloc(sc * 8) as ptr<f64>;
    return r;
  }

  fn register(
    self: ptr<UnboxedExternalFnRegistry>,
    nameId: i32,
    kind: ExtFnKind,
    coeffs: ptr<f64>,
    coeffLen: i32
  ): ExtFnId {
    if (self.count >= self.cap) {
      let nc: i32 = self.cap * 2;
      let nn: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nk: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let no: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nl: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < self.count; i += 1) {
        nn[i] = self.nameIds[i];
        nk[i] = self.kinds[i];
        no[i] = self.paramOffs[i];
        nl[i] = self.paramLens[i];
      }
      self.nameIds = nn;
      self.kinds = nk;
      self.paramOffs = no;
      self.paramLens = nl;
      self.cap = nc;
    }
    let plen: i32 = coeffLen > 0 ? coeffLen : 0;
    if (self.paramBufLen + plen > self.paramBufCap) {
      let nc: i32 = self.paramBufCap * 2 + plen;
      let np: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      for (let i: i32 = 0; i < self.paramBufLen; i += 1) np[i] = self.paramBuf[i];
      self.paramBuf = np;
      self.paramBufCap = nc;
    }
    let off: i32 = self.paramBufLen;
    for (let i: i32 = 0; i < plen; i += 1) self.paramBuf[off + i] = coeffs[i];
    self.paramBufLen = off + plen;

    let id: i32 = self.count;
    self.nameIds[id] = nameId;
    self.kinds[id] = kind as i32;
    self.paramOffs[id] = off;
    self.paramLens[id] = plen;
    self.count = id + 1;
    return id as ExtFnId;
  }

  fn invokeInPlace(
    self: ptr<UnboxedExternalFnRegistry>,
    fnId: ExtFnId,
    mem: ptr<f64>,
    argsOff: i32,
    argCount: i32,
    outOff: i32,
    outCount: i32
  ): i32 {
    return unboxedExtInvokeInPlace(self, fnId, mem, argsOff, argCount, outOff, outCount);
  }

  fn invokeScalar1(self: ptr<UnboxedExternalFnRegistry>, fnId: ExtFnId, arg0: f64): f64 {
    self.scratch[0] = arg0;
    let status: i32 = unboxedExtInvokeInPlace(self, fnId, self.scratch, 0, 1, 1, 1);
    return status == 0 ? self.scratch[1] : 0.0;
  }

  fn invokeScalar2(self: ptr<UnboxedExternalFnRegistry>, fnId: ExtFnId, arg0: f64, arg1: f64): f64 {
    self.scratch[0] = arg0;
    self.scratch[1] = arg1;
    let status: i32 = unboxedExtInvokeInPlace(self, fnId, self.scratch, 0, 2, 2, 1);
    return status == 0 ? self.scratch[2] : 0.0;
  }
}

@no_gc
export fn unboxedExtInvokeInPlace(
  reg: ptr<UnboxedExternalFnRegistry>,
  fnId: ExtFnId,
  mem: ptr<f64>,
  argsOff: i32,
  argCount: i32,
  outOff: i32,
  outCount: i32
): i32 {
  let id: i32 = fnId as i32;
  if (id < 0 || id >= reg.count || outCount <= 0) return -1;
  let kind: ExtFnKind = reg.kinds[id] as ExtFnKind;
  let off: i32 = reg.paramOffs[id];
  let plen: i32 = reg.paramLens[id];

  match (kind) {
    Affine => {
      // y = bias + sum_i w_i * x_i where coeffs = [bias, w_0, w_1, ...]
      let acc: f64 = plen > 0 ? reg.paramBuf[off] : 0.0;
      for (let i: i32 = 0; i < argCount && (i + 1) < plen; i += 1) {
        acc += reg.paramBuf[off + 1 + i] * mem[argsOff + i];
      }
      mem[outOff] = acc;
      return 0;
    },
    Poly => {
      // Horner evaluation over x = mem[argsOff]
      let x: f64 = argCount > 0 ? mem[argsOff] : 0.0;
      let acc: f64 = 0.0;
      let k: i32 = plen - 1;
      while (k >= 0) {
        acc = acc * x + reg.paramBuf[off + k];
        k -= 1;
      }
      mem[outOff] = acc;
      return 0;
    },
    Lut1D => {
      // coeffs = [x0, y0, x1, y1, ...] sorted in x
      let nPts: i32 = plen / 2;
      if (nPts <= 0) return -1;
      let x: f64 = argCount > 0 ? mem[argsOff] : 0.0;
      if (x <= reg.paramBuf[off]) { mem[outOff] = reg.paramBuf[off + 1]; return 0; }
      let lastX: f64 = reg.paramBuf[off + (nPts - 1) * 2];
      if (x >= lastX) { mem[outOff] = reg.paramBuf[off + (nPts - 1) * 2 + 1]; return 0; }
      for (let i: i32 = 0; i + 1 < nPts; i += 1) {
        let x0: f64 = reg.paramBuf[off + i * 2];
        let x1: f64 = reg.paramBuf[off + (i + 1) * 2];
        if (x >= x0 && x <= x1) {
          let y0: f64 = reg.paramBuf[off + i * 2 + 1];
          let y1: f64 = reg.paramBuf[off + (i + 1) * 2 + 1];
          let alpha: f64 = x1 > x0 ? (x - x0) / (x1 - x0) : 0.0;
          mem[outOff] = y0 + alpha * (y1 - y0);
          return 0;
        }
      }
      return 0;
    },
    SinHarmonic => {
      // y = amp * sin(freq * x + phase)
      let x: f64 = argCount > 0 ? mem[argsOff] : 0.0;
      let amp: f64 = plen > 0 ? reg.paramBuf[off] : 1.0;
      let freq: f64 = plen > 1 ? reg.paramBuf[off + 1] : 1.0;
      let phase: f64 = plen > 2 ? reg.paramBuf[off + 2] : 0.0;
      mem[outOff] = amp * sinF64(freq * x + phase);
      return 0;
    },
    _ => { return -1; }
  }
}
