// SPDX-License-Identifier: AGPL-3.0-or-later
// Struct-of-Arrays (SoA) Differential-Algebraic Equation (DAE) model arena.
// Stage-0 compatible (no generics, class records, strictly unsafe-audited).
import { alloc, allocUninit } from "../mem/arena";
import { copyBytes, fillBytes } from "../mem/bytes";
import { abs, atan2, cos, exp, log, max, min, pow, sin, sqrt, tan, tanh } from "../core/math";
import { String } from "../text/string";

// -----------------------------------------------------------------------------
// Model, variable, equation, and expression constants
// -----------------------------------------------------------------------------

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

export const DAE_CAUS_LOCAL: i32 = 0;
export const DAE_CAUS_INPUT: i32 = 1;
export const DAE_CAUS_OUTPUT: i32 = 2;

export const DAE_VFLAG_NONE: i32 = 0;
export const DAE_VFLAG_FLOW: i32 = 1;
export const DAE_VFLAG_STREAM: i32 = 2;
export const DAE_VFLAG_STATE: i32 = 4;
export const DAE_VFLAG_DUMMY_DER: i32 = 8;
export const DAE_VFLAG_REMOVED: i32 = 16;
export const DAE_VFLAG_FIXED: i32 = 32;
export const DAE_VFLAG_PROTECTED: i32 = 64;

export const DAE_EQ_SIMPLE: i32 = 0;
export const DAE_EQ_INITIAL: i32 = 1;
export const DAE_EQ_WHEN: i32 = 2;
export const DAE_EQ_CONNECT: i32 = 3;
export const DAE_EQ_FOR: i32 = 4;
export const DAE_EQ_REMOVED: i32 = 5;

export const DAE_EFLAG_NONE: i32 = 0;
export const DAE_EFLAG_DIFFERENTIATED: i32 = 1;
export const DAE_EFLAG_REINIT: i32 = 2;
export const DAE_EFLAG_TERMINATE: i32 = 4;
export const DAE_EFLAG_ASSERT: i32 = 8;

export const DAE_EX_INT: i32 = 1;
export const DAE_EX_REAL: i32 = 2;
export const DAE_EX_BOOL: i32 = 3;
export const DAE_EX_VAR: i32 = 4;
export const DAE_EX_DER: i32 = 5;
export const DAE_EX_PRE: i32 = 6;
export const DAE_EX_NEG: i32 = 7;
export const DAE_EX_BIN: i32 = 8;
export const DAE_EX_IF: i32 = 9;
export const DAE_EX_CALL: i32 = 10;
export const DAE_EX_TIME: i32 = 11;
export const DAE_EX_SUBSCRIPT: i32 = 12;

export const DAE_OP_ADD: i32 = 1;
export const DAE_OP_SUB: i32 = 2;
export const DAE_OP_MUL: i32 = 3;
export const DAE_OP_DIV: i32 = 4;
export const DAE_OP_POW: i32 = 5;
export const DAE_OP_LT: i32 = 6;
export const DAE_OP_LE: i32 = 7;
export const DAE_OP_GT: i32 = 8;
export const DAE_OP_GE: i32 = 9;
export const DAE_OP_EQ: i32 = 10;
export const DAE_OP_NE: i32 = 11;
export const DAE_OP_AND: i32 = 12;
export const DAE_OP_OR: i32 = 13;

export const DAE_FN_SIN: i32 = 1;
export const DAE_FN_COS: i32 = 2;
export const DAE_FN_TAN: i32 = 3;
export const DAE_FN_EXP: i32 = 4;
export const DAE_FN_LOG: i32 = 5;
export const DAE_FN_SQRT: i32 = 6;
export const DAE_FN_ABS: i32 = 7;
export const DAE_FN_TANH: i32 = 8;
export const DAE_FN_MIN: i32 = 9;
export const DAE_FN_MAX: i32 = 10;
export const DAE_FN_TIME: i32 = 11;
export const DAE_FN_NOEVENT: i32 = 12;
export const DAE_FN_HOMOTOPY: i32 = 13;
export const DAE_FN_POW: i32 = 14;
export const DAE_FN_ATAN2: i32 = 15;

// -----------------------------------------------------------------------------
// SoA DAE Model container
// -----------------------------------------------------------------------------

export class DaeModel {
  kind: i32;
  nameOff: i32;
  nameLen: i32;

  // Interned UTF-8 string pool
  strBytes: u8*;
  strLen: i32;
  strCap: i32;

  // Variable SoA tables
  varCount: i32;
  varCap: i32;
  varNameOff: i32*;
  varNameLen: i32*;
  varType: i32*;
  varVariability: i32*;
  varCausality: i32*;
  varFlags: i32*;
  varStart: f64*;
  varNominal: f64*;
  varMin: f64*;
  varMax: f64*;
  varShapeId: i32*;
  varBinding: i32*;
  varDerOf: i32*;

  // Equation SoA tables
  eqCount: i32;
  eqCap: i32;
  eqKind: i32*;
  eqLhs: i32*;
  eqRhs: i32*;
  eqCond: i32*;
  eqFlags: i32*;
  eqIterVar: i32*;
  eqIterLo: i32*;
  eqIterHi: i32*;

  // Expression DAG SoA tables
  exCount: i32;
  exCap: i32;
  exKind: i32*;
  exOp: i32*;
  exData1: i32*;
  exLeft: i32*;
  exRight: i32*;
  exExtra: i32*;
  exReal: f64*;

  // Array shape SoA tables (shape 0 is always scalar)
  shapeCount: i32;
  shapeCap: i32;
  shapeRank: i32*;
  shapeDimOff: i32*;
  shapeDimCount: i32;
  shapeDimCap: i32;
  shapeDims: i32*;

  // Zero-crossing / event indicators
  zcCount: i32;
  zcCap: i32;
  zcExpr: i32*;
  zcEqIdx: i32*;
}

function dmZeroI32(p: i32*, n: i32): void {
  unsafe {
    fillBytes(p as usize, 0u8, (n as usize) * 4usize);
  }
}

function dmZeroF64(p: f64*, n: i32): void {
  unsafe {
    fillBytes(p as usize, 0u8, (n as usize) * 8usize);
  }
}

function dmAllocI32(n: i32): i32* {
  let sz: i32 = n if n > 0 else 1;
  let p: i32* = 0 as i32*;
  unsafe {
    p = allocUninit((sz as usize) * 4usize) as i32*;
  }
  dmZeroI32(p, sz);
  return p;
}

function dmAllocF64(n: i32): f64* {
  let sz: i32 = n if n > 0 else 1;
  let p: f64* = 0 as f64*;
  unsafe {
    p = allocUninit((sz as usize) * 8usize) as f64*;
  }
  dmZeroF64(p, sz);
  return p;
}

function dmGrowI32(oldPtr: i32*, oldCount: i32, newCap: i32): i32* {
  let np: i32* = dmAllocI32(newCap);
  if (oldCount > 0) {
    copyBytes(np as usize, oldPtr as usize, (oldCount as usize) * 4usize);
  }
  return np;
}

function dmGrowF64(oldPtr: f64*, oldCount: i32, newCap: i32): f64* {
  let np: f64* = dmAllocF64(newCap);
  if (oldCount > 0) {
    copyBytes(np as usize, oldPtr as usize, (oldCount as usize) * 8usize);
  }
  return np;
}

export function daeGrowStrPool(m: DaeModel, needBytes: i32): void {
  if (m.strLen + needBytes <= m.strCap) return;
  let newCap: i32 = m.strCap * 2;
  while (newCap < m.strLen + needBytes) newCap = newCap * 2;
  let np: u8* = 0 as u8*;
  unsafe {
    np = allocUninit(newCap as usize) as u8*;
  }
  if (m.strLen > 0) {
    copyBytes(np as usize, m.strBytes as usize, m.strLen as usize);
  }
  m.strBytes = np;
  m.strCap = newCap;
}

export function daeInternStr(m: DaeModel, s: String): i32 {
  let n: i32 = s.len as i32;
  if (n <= 0) return 0;
  daeGrowStrPool(m, n + 1);
  let off: i32 = m.strLen;
  unsafe {
    copyBytes(((m.strBytes as usize) + (off as usize)), s.data as usize, n as usize);
    m.strBytes[off + n] = 0u8;
  }
  m.strLen = off + n + 1;
  return off;
}

export function daeInternBytes(m: DaeModel, ptrBytes: u8*, len: i32): i32 {
  if (len <= 0 || (ptrBytes as usize) == 0) return 0;
  daeGrowStrPool(m, len + 1);
  let off: i32 = m.strLen;
  unsafe {
    copyBytes(((m.strBytes as usize) + (off as usize)), ptrBytes as usize, len as usize);
    m.strBytes[off + len] = 0u8;
  }
  m.strLen = off + len + 1;
  return off;
}

export function daeStrAt(m: DaeModel, off: i32, len: i32): String {
  if (len <= 0 || off < 0 || off + len > m.strLen) return String.new(0, 0);
  return String.new((m.strBytes as usize) + (off as usize), len as isize);
}

export function daeModelName(m: DaeModel): String {
  return daeStrAt(m, m.nameOff, m.nameLen);
}

export function daeVarName(m: DaeModel, varId: i32): String {
  if (varId < 0 || varId >= m.varCount) return String.new(0, 0);
  unsafe {
    return daeStrAt(m, m.varNameOff[varId], m.varNameLen[varId]);
  }
}

export function daeGrowVars(m: DaeModel): void {
  if (m.varCount < m.varCap) return;
  let nc: i32 = m.varCap * 2;
  if (nc < 64) nc = 64;
  let c: i32 = m.varCount;
  m.varNameOff = dmGrowI32(m.varNameOff, c, nc);
  m.varNameLen = dmGrowI32(m.varNameLen, c, nc);
  m.varType = dmGrowI32(m.varType, c, nc);
  m.varVariability = dmGrowI32(m.varVariability, c, nc);
  m.varCausality = dmGrowI32(m.varCausality, c, nc);
  m.varFlags = dmGrowI32(m.varFlags, c, nc);
  m.varStart = dmGrowF64(m.varStart, c, nc);
  m.varNominal = dmGrowF64(m.varNominal, c, nc);
  m.varMin = dmGrowF64(m.varMin, c, nc);
  m.varMax = dmGrowF64(m.varMax, c, nc);
  m.varShapeId = dmGrowI32(m.varShapeId, c, nc);
  m.varBinding = dmGrowI32(m.varBinding, c, nc);
  m.varDerOf = dmGrowI32(m.varDerOf, c, nc);
  m.varCap = nc;
}

export function daeGrowEqs(m: DaeModel): void {
  if (m.eqCount < m.eqCap) return;
  let nc: i32 = m.eqCap * 2;
  if (nc < 64) nc = 64;
  let c: i32 = m.eqCount;
  m.eqKind = dmGrowI32(m.eqKind, c, nc);
  m.eqLhs = dmGrowI32(m.eqLhs, c, nc);
  m.eqRhs = dmGrowI32(m.eqRhs, c, nc);
  m.eqCond = dmGrowI32(m.eqCond, c, nc);
  m.eqFlags = dmGrowI32(m.eqFlags, c, nc);
  m.eqIterVar = dmGrowI32(m.eqIterVar, c, nc);
  m.eqIterLo = dmGrowI32(m.eqIterLo, c, nc);
  m.eqIterHi = dmGrowI32(m.eqIterHi, c, nc);
  m.eqCap = nc;
}

export function daeGrowExprs(m: DaeModel): void {
  if (m.exCount < m.exCap) return;
  let nc: i32 = m.exCap * 2;
  if (nc < 256) nc = 256;
  let c: i32 = m.exCount;
  m.exKind = dmGrowI32(m.exKind, c, nc);
  m.exOp = dmGrowI32(m.exOp, c, nc);
  m.exData1 = dmGrowI32(m.exData1, c, nc);
  m.exLeft = dmGrowI32(m.exLeft, c, nc);
  m.exRight = dmGrowI32(m.exRight, c, nc);
  m.exExtra = dmGrowI32(m.exExtra, c, nc);
  m.exReal = dmGrowF64(m.exReal, c, nc);
  m.exCap = nc;
}

export function daeGrowShapes(m: DaeModel): void {
  if (m.shapeCount < m.shapeCap) return;
  let nc: i32 = m.shapeCap * 2;
  if (nc < 16) nc = 16;
  let c: i32 = m.shapeCount;
  m.shapeRank = dmGrowI32(m.shapeRank, c, nc);
  m.shapeDimOff = dmGrowI32(m.shapeDimOff, c, nc);
  m.shapeCap = nc;
}

export function daeGrowShapeDims(m: DaeModel, need: i32): void {
  if (m.shapeDimCount + need <= m.shapeDimCap) return;
  let nc: i32 = m.shapeDimCap * 2;
  while (nc < m.shapeDimCount + need) nc = nc * 2;
  m.shapeDims = dmGrowI32(m.shapeDims, m.shapeDimCount, nc);
  m.shapeDimCap = nc;
}

export function daeGrowZeroCrossings(m: DaeModel): void {
  if (m.zcCount < m.zcCap) return;
  let nc: i32 = m.zcCap * 2;
  if (nc < 16) nc = 16;
  let c: i32 = m.zcCount;
  m.zcExpr = dmGrowI32(m.zcExpr, c, nc);
  m.zcEqIdx = dmGrowI32(m.zcEqIdx, c, nc);
  m.zcCap = nc;
}

export function daeNew(name: String, kind: i32): DaeModel {
  let m: DaeModel = new DaeModel();
  m.kind = kind;
  let initStrCap: i32 = 1024;
  unsafe {
    m.strBytes = allocUninit(initStrCap as usize) as u8*;
    m.strBytes[0] = 0u8;
  }
  m.strLen = 1;
  m.strCap = initStrCap;
  m.nameOff = daeInternStr(m, name);
  m.nameLen = name.len as i32;

  let vCap: i32 = 64;
  m.varCount = 0;
  m.varCap = vCap;
  m.varNameOff = dmAllocI32(vCap);
  m.varNameLen = dmAllocI32(vCap);
  m.varType = dmAllocI32(vCap);
  m.varVariability = dmAllocI32(vCap);
  m.varCausality = dmAllocI32(vCap);
  m.varFlags = dmAllocI32(vCap);
  m.varStart = dmAllocF64(vCap);
  m.varNominal = dmAllocF64(vCap);
  m.varMin = dmAllocF64(vCap);
  m.varMax = dmAllocF64(vCap);
  m.varShapeId = dmAllocI32(vCap);
  m.varBinding = dmAllocI32(vCap);
  m.varDerOf = dmAllocI32(vCap);

  let eCap: i32 = 64;
  m.eqCount = 0;
  m.eqCap = eCap;
  m.eqKind = dmAllocI32(eCap);
  m.eqLhs = dmAllocI32(eCap);
  m.eqRhs = dmAllocI32(eCap);
  m.eqCond = dmAllocI32(eCap);
  m.eqFlags = dmAllocI32(eCap);
  m.eqIterVar = dmAllocI32(eCap);
  m.eqIterLo = dmAllocI32(eCap);
  m.eqIterHi = dmAllocI32(eCap);

  let xCap: i32 = 256;
  m.exCount = 0;
  m.exCap = xCap;
  m.exKind = dmAllocI32(xCap);
  m.exOp = dmAllocI32(xCap);
  m.exData1 = dmAllocI32(xCap);
  m.exLeft = dmAllocI32(xCap);
  m.exRight = dmAllocI32(xCap);
  m.exExtra = dmAllocI32(xCap);
  m.exReal = dmAllocF64(xCap);

  // Shape 0 is reserved for scalar (rank 0).
  let sCap: i32 = 16;
  m.shapeCount = 1;
  m.shapeCap = sCap;
  m.shapeRank = dmAllocI32(sCap);
  m.shapeDimOff = dmAllocI32(sCap);
  m.shapeDimCount = 0;
  m.shapeDimCap = 32;
  m.shapeDims = dmAllocI32(32);

  let zCap: i32 = 16;
  m.zcCount = 0;
  m.zcCap = zCap;
  m.zcExpr = dmAllocI32(zCap);
  m.zcEqIdx = dmAllocI32(zCap);

  return m;
}

export function daeActiveVarCount(m: DaeModel): i32 {
  let cnt: i32 = 0;
  unsafe {
    for (let i: i32 = 0; i < m.varCount; i += 1) {
      if ((m.varFlags[i] & DAE_VFLAG_REMOVED) == 0) cnt += 1;
    }
  }
  return cnt;
}

export function daeActiveEqCount(m: DaeModel): i32 {
  let cnt: i32 = 0;
  unsafe {
    for (let i: i32 = 0; i < m.eqCount; i += 1) {
      if (m.eqKind[i] != DAE_EQ_REMOVED) cnt += 1;
    }
  }
  return cnt;
}

export function daeStateVarCount(m: DaeModel): i32 {
  let cnt: i32 = 0;
  unsafe {
    for (let i: i32 = 0; i < m.varCount; i += 1) {
      if ((m.varFlags[i] & DAE_VFLAG_REMOVED) == 0 && (m.varFlags[i] & DAE_VFLAG_STATE) != 0) {
        cnt += 1;
      }
    }
  }
  return cnt;
}

// Evaluates an expression DAG node under state vector `x`, derivative vector `dx`,
// time `t`, previous discrete/state vector `prevX`, and homotopy parameter `lambda`.
export function daeEvalExprWithLambda(
  m: DaeModel,
  exprId: i32,
  x: f64*,
  dx: f64*,
  t: f64,
  prevX: f64*,
  lambda: f64
): f64 {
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
  if (kind == DAE_EX_TIME) return t;
  if (kind == DAE_EX_VAR) {
    if (d1 >= 0 && d1 < m.varCount && (x as usize) != 0) {
      unsafe { return x[d1]; }
    }
    if (d1 >= 0 && d1 < m.varCount) {
      unsafe { return m.varStart[d1]; }
    }
    return 0.0;
  }
  if (kind == DAE_EX_PRE) {
    if (d1 >= 0 && d1 < m.varCount && (prevX as usize) != 0) {
      unsafe { return prevX[d1]; }
    }
    if (d1 >= 0 && d1 < m.varCount && (x as usize) != 0) {
      unsafe { return x[d1]; }
    }
    return 0.0;
  }
  if (kind == DAE_EX_DER) {
    let vid: i32 = -1;
    if (left >= 0 && left < m.exCount) {
      unsafe {
        if (m.exKind[left] == DAE_EX_VAR) vid = m.exData1[left];
      }
    }
    if (vid >= 0 && vid < m.varCount && (dx as usize) != 0) {
      unsafe { return dx[vid]; }
    }
    return 0.0;
  }
  if (kind == DAE_EX_NEG) {
    return -daeEvalExprWithLambda(m, left, x, dx, t, prevX, lambda);
  }
  if (kind == DAE_EX_IF) {
    let cv: f64 = daeEvalExprWithLambda(m, left, x, dx, t, prevX, lambda);
    if (cv != 0.0) return daeEvalExprWithLambda(m, right, x, dx, t, prevX, lambda);
    return daeEvalExprWithLambda(m, extra, x, dx, t, prevX, lambda);
  }
  if (kind == DAE_EX_BIN) {
    let a: f64 = daeEvalExprWithLambda(m, left, x, dx, t, prevX, lambda);
    let b: f64 = daeEvalExprWithLambda(m, right, x, dx, t, prevX, lambda);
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
    return 0.0;
  }
  if (kind == DAE_EX_CALL) {
    if (d1 == DAE_FN_TIME) return t;
    if (d1 == DAE_FN_HOMOTOPY) {
      let actual: f64 = daeEvalExprWithLambda(m, left, x, dx, t, prevX, lambda);
      let simp: f64 = daeEvalExprWithLambda(m, right, x, dx, t, prevX, lambda);
      return lambda * actual + (1.0 - lambda) * simp;
    }
    let a: f64 = daeEvalExprWithLambda(m, left, x, dx, t, prevX, lambda);
    if (d1 == DAE_FN_SIN) return sin(a);
    if (d1 == DAE_FN_COS) return cos(a);
    if (d1 == DAE_FN_TAN) return tan(a);
    if (d1 == DAE_FN_EXP) return exp(a);
    if (d1 == DAE_FN_LOG) return log(a);
    if (d1 == DAE_FN_SQRT) return sqrt(a);
    if (d1 == DAE_FN_ABS) return abs(a);
    if (d1 == DAE_FN_TANH) return tanh(a);
    if (d1 == DAE_FN_NOEVENT) return a;
    let b: f64 = daeEvalExprWithLambda(m, right, x, dx, t, prevX, lambda);
    if (d1 == DAE_FN_MIN) return min(a, b);
    if (d1 == DAE_FN_MAX) return max(a, b);
    if (d1 == DAE_FN_POW) return pow(a, b);
    if (d1 == DAE_FN_ATAN2) return atan2(a, b);
    return a;
  }
  return 0.0;
}

export function daeEvalExpr(m: DaeModel, exprId: i32, x: f64*, dx: f64*, t: f64, prevX: f64*): f64 {
  return daeEvalExprWithLambda(m, exprId, x, dx, t, prevX, 1.0);
}

// Evaluates residuals r[k] = lhs(eq[k]) - rhs(eq[k]) for equation index list `eqIdx[0..nEq)`.
export function daeEvalResiduals(
  m: DaeModel,
  eqIdx: i32*,
  nEq: i32,
  x: f64*,
  dx: f64*,
  t: f64,
  prevX: f64*,
  resOut: f64*
): void {
  for (let i: i32 = 0; i < nEq; i += 1) {
    let ei: i32 = 0;
    let lhs: i32 = -1;
    let rhs: i32 = -1;
    unsafe {
      ei = eqIdx[i];
      lhs = m.eqLhs[ei];
      rhs = m.eqRhs[ei];
    }
    let lv: f64 = daeEvalExpr(m, lhs, x, dx, t, prevX);
    let rv: f64 = daeEvalExpr(m, rhs, x, dx, t, prevX);
    unsafe {
      resOut[i] = lv - rv;
    }
  }
}

// Evaluates RHS expressions directly: out[i] = rhs(eqIdx[i]).
export function daeEvalEqRhs(
  m: DaeModel,
  eqIdx: i32*,
  nEq: i32,
  x: f64*,
  dx: f64*,
  t: f64,
  prevX: f64*,
  outVals: f64*
): void {
  for (let i: i32 = 0; i < nEq; i += 1) {
    let rhs: i32 = -1;
    unsafe {
      let ei: i32 = eqIdx[i];
      rhs = m.eqRhs[ei];
    }
    let rv: f64 = daeEvalExpr(m, rhs, x, dx, t, prevX);
    unsafe {
      outVals[i] = rv;
    }
  }
}

// Helper to load variable start values into a flat f64 vector.
export function daeLoadStartVector(m: DaeModel, xOut: f64*): void {
  unsafe {
    for (let i: i32 = 0; i < m.varCount; i += 1) {
      xOut[i] = m.varStart[i];
    }
  }
}

// Helper to check if a float vector has any NaN or Inf values.
export function daeVecAllFinite(v: f64*, n: i32): bool {
  let inf: f64 = 1.0 / 0.0;
  unsafe {
    for (let i: i32 = 0; i < n; i += 1) {
      let val: f64 = v[i];
      if (val != val || abs(val) >= inf) return false;
    }
  }
  return true;
}

export function daeVecNormL2(v: f64*, n: i32): f64 {
  let s: f64 = 0.0;
  unsafe {
    for (let i: i32 = 0; i < n; i += 1) {
      let val: f64 = v[i];
      s += val * val;
    }
  }
  return sqrt(s);
}
