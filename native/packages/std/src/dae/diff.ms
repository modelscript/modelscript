// SPDX-License-Identifier: AGPL-3.0-or-later
// Symbolic Differentiation & Pantelides Structural Index Reduction for SoA DaeModel.
import { allocUninit } from "../mem/arena";
import { fillBytes } from "../mem/bytes";
import { String } from "../text/string";
import { StringBuffer } from "../text/string-buffer";
import {
  DAE_EFLAG_DIFFERENTIATED,
  DAE_EQ_REMOVED,
  DAE_EQ_SIMPLE,
  DAE_EX_BIN,
  DAE_EX_BOOL,
  DAE_EX_CALL,
  DAE_EX_DER,
  DAE_EX_IF,
  DAE_EX_INT,
  DAE_EX_NEG,
  DAE_EX_PRE,
  DAE_EX_REAL,
  DAE_EX_TIME,
  DAE_EX_VAR,
  DAE_FN_ABS,
  DAE_FN_COS,
  DAE_FN_EXP,
  DAE_FN_LOG,
  DAE_FN_POW,
  DAE_FN_SIN,
  DAE_FN_SQRT,
  DAE_FN_TAN,
  DAE_FN_TANH,
  DAE_OP_ADD,
  DAE_OP_DIV,
  DAE_OP_MUL,
  DAE_OP_POW,
  DAE_OP_SUB,
  DAE_TYPE_REAL,
  DAE_VAR_CONTINUOUS,
  DAE_VFLAG_DUMMY_DER,
  DAE_VFLAG_REMOVED,
  DAE_VFLAG_STATE,
  DAE_CAUS_LOCAL,
  DaeModel,
  daeVarName,
} from "./dae-model";
import {
  daeAddEq,
  daeAddVar,
  daeExprBin,
  daeExprCall1,
  daeExprDer,
  daeExprIf,
  daeExprNeg,
  daeExprReal,
  daeExprVar,
} from "./dae-builder";
import { daeFoldExpr } from "./simplify";

// Partial derivative d(exprId)/d(wrtVarId).
export function daeDiffExpr(m: DaeModel, exprId: i32, wrtVarId: i32): i32 {
  if (exprId < 0 || exprId >= m.exCount) return daeExprReal(m, 0.0);
  let k: i32 = 0;
  let op: i32 = 0;
  let d1: i32 = 0;
  let l: i32 = -1;
  let r: i32 = -1;
  let ex: i32 = -1;
  unsafe {
    k = m.exKind[exprId];
    op = m.exOp[exprId];
    d1 = m.exData1[exprId];
    l = m.exLeft[exprId];
    r = m.exRight[exprId];
    ex = m.exExtra[exprId];
  }

  if (k == DAE_EX_INT || k == DAE_EX_REAL || k == DAE_EX_BOOL || k == DAE_EX_TIME || k == DAE_EX_PRE) {
    return daeExprReal(m, 0.0);
  }
  if (k == DAE_EX_VAR) {
    return daeExprReal(m, 1.0 if d1 == wrtVarId else 0.0);
  }
  if (k == DAE_EX_DER) {
    return daeExprReal(m, 0.0);
  }
  if (k == DAE_EX_NEG) {
    return daeFoldExpr(m, daeExprNeg(m, daeDiffExpr(m, l, wrtVarId)));
  }
  if (k == DAE_EX_IF) {
    let dt: i32 = daeDiffExpr(m, r, wrtVarId);
    let de: i32 = daeDiffExpr(m, ex, wrtVarId);
    return daeFoldExpr(m, daeExprIf(m, l, dt, de));
  }
  if (k == DAE_EX_BIN) {
    let du: i32 = daeDiffExpr(m, l, wrtVarId);
    let dv: i32 = daeDiffExpr(m, r, wrtVarId);
    if (op == DAE_OP_ADD) return daeFoldExpr(m, daeExprBin(m, DAE_OP_ADD, du, dv));
    if (op == DAE_OP_SUB) return daeFoldExpr(m, daeExprBin(m, DAE_OP_SUB, du, dv));
    if (op == DAE_OP_MUL) {
      let t1: i32 = daeExprBin(m, DAE_OP_MUL, du, r);
      let t2: i32 = daeExprBin(m, DAE_OP_MUL, l, dv);
      return daeFoldExpr(m, daeExprBin(m, DAE_OP_ADD, t1, t2));
    }
    if (op == DAE_OP_DIV) {
      let num: i32 = daeExprBin(
        m,
        DAE_OP_SUB,
        daeExprBin(m, DAE_OP_MUL, du, r),
        daeExprBin(m, DAE_OP_MUL, l, dv)
      );
      let den: i32 = daeExprBin(m, DAE_OP_MUL, r, r);
      return daeFoldExpr(m, daeExprBin(m, DAE_OP_DIV, num, den));
    }
    if (op == DAE_OP_POW) {
      let rKind: i32 = 0;
      let rVal: f64 = 0.0;
      unsafe {
        rKind = m.exKind[r];
        rVal = m.exReal[r] if rKind == DAE_EX_REAL else (m.exData1[r] as f64);
      }
      if (rKind == DAE_EX_REAL || rKind == DAE_EX_INT) {
        let coeff: i32 = daeExprReal(m, rVal);
        let pTerm: i32 = daeExprBin(m, DAE_OP_POW, l, daeExprReal(m, rVal - 1.0));
        return daeFoldExpr(m, daeExprBin(m, DAE_OP_MUL, daeExprBin(m, DAE_OP_MUL, coeff, pTerm), du));
      }
      // General u^v: u^v * (dv * ln(u) + v * du / u)
      let term1: i32 = daeExprBin(m, DAE_OP_MUL, dv, daeExprCall1(m, DAE_FN_LOG, l));
      let term2: i32 = daeExprBin(m, DAE_OP_DIV, daeExprBin(m, DAE_OP_MUL, r, du), l);
      return daeFoldExpr(m, daeExprBin(m, DAE_OP_MUL, exprId, daeExprBin(m, DAE_OP_ADD, term1, term2)));
    }
    return daeExprReal(m, 0.0);
  }
  if (k == DAE_EX_CALL) {
    let du: i32 = daeDiffExpr(m, l, wrtVarId);
    if (d1 == DAE_FN_SIN) {
      return daeFoldExpr(m, daeExprBin(m, DAE_OP_MUL, daeExprCall1(m, DAE_FN_COS, l), du));
    }
    if (d1 == DAE_FN_COS) {
      return daeFoldExpr(m, daeExprBin(m, DAE_OP_MUL, daeExprNeg(m, daeExprCall1(m, DAE_FN_SIN, l)), du));
    }
    if (d1 == DAE_FN_TAN) {
      let c: i32 = daeExprCall1(m, DAE_FN_COS, l);
      return daeFoldExpr(m, daeExprBin(m, DAE_OP_DIV, du, daeExprBin(m, DAE_OP_MUL, c, c)));
    }
    if (d1 == DAE_FN_EXP) {
      return daeFoldExpr(m, daeExprBin(m, DAE_OP_MUL, daeExprCall1(m, DAE_FN_EXP, l), du));
    }
    if (d1 == DAE_FN_LOG) {
      return daeFoldExpr(m, daeExprBin(m, DAE_OP_DIV, du, l));
    }
    if (d1 == DAE_FN_SQRT) {
      let twoSqrt: i32 = daeExprBin(m, DAE_OP_MUL, daeExprReal(m, 2.0), daeExprCall1(m, DAE_FN_SQRT, l));
      return daeFoldExpr(m, daeExprBin(m, DAE_OP_DIV, du, twoSqrt));
    }
    if (d1 == DAE_FN_TANH) {
      let th: i32 = daeExprCall1(m, DAE_FN_TANH, l);
      let sech2: i32 = daeExprBin(m, DAE_OP_SUB, daeExprReal(m, 1.0), daeExprBin(m, DAE_OP_MUL, th, th));
      return daeFoldExpr(m, daeExprBin(m, DAE_OP_MUL, sech2, du));
    }
    if (d1 == DAE_FN_ABS) {
      let cond: i32 = daeExprBin(m, 8 /* GT handled below */, l, daeExprReal(m, 0.0));
      unsafe { m.exOp[cond] = 8; }
      return daeFoldExpr(m, daeExprBin(m, DAE_OP_MUL, daeExprIf(m, cond, daeExprReal(m, 1.0), daeExprReal(m, -1.0)), du));
    }
    if (d1 == DAE_FN_POW && r >= 0) {
      let powNode: i32 = daeExprBin(m, DAE_OP_POW, l, r);
      return daeDiffExpr(m, powNode, wrtVarId);
    }
  }
  return daeExprReal(m, 0.0);
}

// Partial derivative d(exprId)/d(der(wrtVarId)).
export function daeDiffExprDer(m: DaeModel, exprId: i32, wrtVarId: i32): i32 {
  if (exprId < 0 || exprId >= m.exCount) return daeExprReal(m, 0.0);
  let k: i32 = 0;
  let op: i32 = 0;
  let l: i32 = -1;
  let r: i32 = -1;
  unsafe {
    k = m.exKind[exprId];
    op = m.exOp[exprId];
    l = m.exLeft[exprId];
    r = m.exRight[exprId];
  }
  if (k == DAE_EX_DER) {
    let vid: i32 = -1;
    if (l >= 0 && l < m.exCount) {
      unsafe { if (m.exKind[l] == DAE_EX_VAR) vid = m.exData1[l]; }
    }
    return daeExprReal(m, 1.0 if vid == wrtVarId else 0.0);
  }
  if (k == DAE_EX_NEG) return daeFoldExpr(m, daeExprNeg(m, daeDiffExprDer(m, l, wrtVarId)));
  if (k == DAE_EX_BIN) {
    let du: i32 = daeDiffExprDer(m, l, wrtVarId);
    let dv: i32 = daeDiffExprDer(m, r, wrtVarId);
    if (op == DAE_OP_ADD) return daeFoldExpr(m, daeExprBin(m, DAE_OP_ADD, du, dv));
    if (op == DAE_OP_SUB) return daeFoldExpr(m, daeExprBin(m, DAE_OP_SUB, du, dv));
    if (op == DAE_OP_MUL) {
      return daeFoldExpr(
        m,
        daeExprBin(m, DAE_OP_ADD, daeExprBin(m, DAE_OP_MUL, du, r), daeExprBin(m, DAE_OP_MUL, l, dv))
      );
    }
    if (op == DAE_OP_DIV) {
      let num: i32 = daeExprBin(
        m,
        DAE_OP_SUB,
        daeExprBin(m, DAE_OP_MUL, du, r),
        daeExprBin(m, DAE_OP_MUL, l, dv)
      );
      return daeFoldExpr(m, daeExprBin(m, DAE_OP_DIV, num, daeExprBin(m, DAE_OP_MUL, r, r)));
    }
  }
  return daeExprReal(m, 0.0);
}

// Total time derivative d/dt(exprId) for Pantelides equation differentiation.
export function daeDiffTime(m: DaeModel, exprId: i32): i32 {
  if (exprId < 0 || exprId >= m.exCount) return daeExprReal(m, 0.0);
  let k: i32 = 0;
  let op: i32 = 0;
  let d1: i32 = 0;
  let l: i32 = -1;
  let r: i32 = -1;
  unsafe {
    k = m.exKind[exprId];
    op = m.exOp[exprId];
    d1 = m.exData1[exprId];
    l = m.exLeft[exprId];
    r = m.exRight[exprId];
  }
  if (k == DAE_EX_INT || k == DAE_EX_REAL || k == DAE_EX_BOOL) return daeExprReal(m, 0.0);
  if (k == DAE_EX_TIME) return daeExprReal(m, 1.0);
  if (k == DAE_EX_VAR) {
    let vb: i32 = 0;
    unsafe { vb = m.varVariability[d1]; }
    if (vb == 2 || vb == 3) return daeExprReal(m, 0.0); // param / const
    return daeExprDer(m, daeExprVar(m, d1));
  }
  if (k == DAE_EX_DER) {
    return daeExprDer(m, exprId);
  }
  if (k == DAE_EX_NEG) {
    return daeFoldExpr(m, daeExprNeg(m, daeDiffTime(m, l)));
  }
  if (k == DAE_EX_BIN) {
    let du: i32 = daeDiffTime(m, l);
    let dv: i32 = daeDiffTime(m, r);
    if (op == DAE_OP_ADD) return daeFoldExpr(m, daeExprBin(m, DAE_OP_ADD, du, dv));
    if (op == DAE_OP_SUB) return daeFoldExpr(m, daeExprBin(m, DAE_OP_SUB, du, dv));
    if (op == DAE_OP_MUL) {
      return daeFoldExpr(
        m,
        daeExprBin(m, DAE_OP_ADD, daeExprBin(m, DAE_OP_MUL, du, r), daeExprBin(m, DAE_OP_MUL, l, dv))
      );
    }
    if (op == DAE_OP_DIV) {
      let num: i32 = daeExprBin(
        m,
        DAE_OP_SUB,
        daeExprBin(m, DAE_OP_MUL, du, r),
        daeExprBin(m, DAE_OP_MUL, l, dv)
      );
      return daeFoldExpr(m, daeExprBin(m, DAE_OP_DIV, num, daeExprBin(m, DAE_OP_MUL, r, r)));
    }
  }
  if (k == DAE_EX_CALL) {
    let du: i32 = daeDiffTime(m, l);
    if (d1 == DAE_FN_SIN) return daeFoldExpr(m, daeExprBin(m, DAE_OP_MUL, daeExprCall1(m, DAE_FN_COS, l), du));
    if (d1 == DAE_FN_COS) return daeFoldExpr(m, daeExprBin(m, DAE_OP_MUL, daeExprNeg(m, daeExprCall1(m, DAE_FN_SIN, l)), du));
    if (d1 == DAE_FN_EXP) return daeFoldExpr(m, daeExprBin(m, DAE_OP_MUL, daeExprCall1(m, DAE_FN_EXP, l), du));
  }
  return daeExprReal(m, 0.0);
}

// -----------------------------------------------------------------------------
// Pantelides Structural Index Reduction
// -----------------------------------------------------------------------------

export class PantelidesResult {
  structuralIndex: i32;
  diffEqCount: i32;
  dummyVarCount: i32;
  singular: bool;
  origEqCount: i32;
  origVarCount: i32;
  eqDiffOrder: i32*;
  varDiffOrder: i32*;
  assignVarToEq: i32*;
}

function panCollectExprVars(m: DaeModel, exprId: i32, flagsOut: i32*, derFlagsOut: i32*, nVar: i32): void {
  if (exprId < 0 || exprId >= m.exCount) return;
  let k: i32 = 0;
  let d1: i32 = 0;
  let l: i32 = -1;
  let r: i32 = -1;
  let ex: i32 = -1;
  unsafe {
    k = m.exKind[exprId];
    d1 = m.exData1[exprId];
    l = m.exLeft[exprId];
    r = m.exRight[exprId];
    ex = m.exExtra[exprId];
  }
  if (k == DAE_EX_VAR) {
    if (d1 >= 0 && d1 < nVar) {
      unsafe { flagsOut[d1] = 1; }
    }
    return;
  }
  if (k == DAE_EX_DER) {
    if (l >= 0 && l < m.exCount) {
      unsafe {
        if (m.exKind[l] == DAE_EX_VAR) {
          let vid: i32 = m.exData1[l];
          if (vid >= 0 && vid < nVar) derFlagsOut[vid] = 1;
          return;
        }
      }
    }
    panCollectExprVars(m, l, derFlagsOut, derFlagsOut, nVar);
    return;
  }
  if (k == DAE_EX_NEG) {
    panCollectExprVars(m, l, flagsOut, derFlagsOut, nVar);
    return;
  }
  if (k == DAE_EX_BIN || k == DAE_EX_CALL) {
    panCollectExprVars(m, l, flagsOut, derFlagsOut, nVar);
    if (r >= 0) panCollectExprVars(m, r, flagsOut, derFlagsOut, nVar);
    return;
  }
  if (k == DAE_EX_IF) {
    panCollectExprVars(m, l, flagsOut, derFlagsOut, nVar);
    panCollectExprVars(m, r, flagsOut, derFlagsOut, nVar);
    panCollectExprVars(m, ex, flagsOut, derFlagsOut, nVar);
  }
}

function panAugment(
  eq: i32,
  nVar: i32,
  rowStride: i32,
  inc: i32*,
  assign: i32*,
  varVisited: i32*,
  eqVisited: i32*,
  varDeleted: i32*
): bool {
  unsafe { eqVisited[eq] = 1; }
  for (let v: i32 = 0; v < nVar; v += 1) {
    let hasEdge: i32 = 0;
    let del: i32 = 0;
    let asg: i32 = -1;
    unsafe {
      hasEdge = inc[eq * rowStride + v];
      del = varDeleted[v];
      asg = assign[v];
    }
    if (hasEdge != 0 && del == 0 && asg == -1) {
      unsafe { assign[v] = eq; }
      return true;
    }
  }
  for (let v: i32 = 0; v < nVar; v += 1) {
    let hasEdge: i32 = 0;
    let del: i32 = 0;
    let seen: i32 = 0;
    let asg: i32 = -1;
    unsafe {
      hasEdge = inc[eq * rowStride + v];
      del = varDeleted[v];
      seen = varVisited[v];
      asg = assign[v];
    }
    if (hasEdge != 0 && del == 0 && seen == 0) {
      unsafe { varVisited[v] = 1; }
      if (asg >= 0 && panAugment(asg, nVar, rowStride, inc, assign, varVisited, eqVisited, varDeleted)) {
        unsafe { assign[v] = eq; }
        return true;
      }
    }
  }
  return false;
}

function panDummyName(base: String): String {
  let sb: StringBuffer = new StringBuffer(base.len + 8);
  let pfx: String = "der_";
  sb.append(pfx);
  sb.append(base);
  return sb.toString();
}

// Runs Pantelides structural index reduction on `m` (continuous variables & simple equations).
// Differentiates singular constraint subsets via `daeDiffTime` and appends dummy derivatives.
export function daePantelides(m: DaeModel, maxIndex: i32): PantelidesResult {
  let res: PantelidesResult = new PantelidesResult();
  let nOrigV: i32 = m.varCount;
  let nOrigE: i32 = m.eqCount;
  res.origVarCount = nOrigV;
  res.origEqCount = nOrigE;
  res.structuralIndex = 1;
  res.diffEqCount = 0;
  res.dummyVarCount = 0;
  res.singular = false;

  // Map active continuous variables to dense columns 0..nV-1
  let colToVar: i32* = 0 as i32*;
  let varToCol: i32* = 0 as i32*;
  let rowToEq: i32* = 0 as i32*;
  unsafe {
    colToVar = allocUninit((nOrigV as usize) * 4usize) as i32*;
    varToCol = allocUninit((nOrigV as usize) * 4usize) as i32*;
    rowToEq = allocUninit((nOrigE as usize) * 4usize) as i32*;
    for (let i: i32 = 0; i < nOrigV; i += 1) varToCol[i] = -1;
  }

  let nV: i32 = 0;
  for (let v: i32 = 0; v < nOrigV; v += 1) {
    let fl: i32 = 0;
    let vb: i32 = 0;
    unsafe { fl = m.varFlags[v]; vb = m.varVariability[v]; }
    if ((fl & DAE_VFLAG_REMOVED) != 0) continue;
    if (vb != DAE_VAR_CONTINUOUS) continue;
    unsafe {
      colToVar[nV] = v;
      varToCol[v] = nV;
    }
    nV += 1;
  }

  let nE: i32 = 0;
  for (let e: i32 = 0; e < nOrigE; e += 1) {
    let ek: i32 = 0;
    unsafe { ek = m.eqKind[e]; }
    if (ek != DAE_EQ_SIMPLE) continue;
    unsafe { rowToEq[nE] = e; }
    nE += 1;
  }

  let maxE: i32 = nE + 32;
  let maxV: i32 = nV + 32;
  let inc: i32* = 0 as i32*;
  let assign: i32* = 0 as i32*;
  let eqDiffOrd: i32* = 0 as i32*;
  let varDiffOrd: i32* = 0 as i32*;
  let varDeleted: i32* = 0 as i32*;
  let varVisited: i32* = 0 as i32*;
  let eqVisited: i32* = 0 as i32*;
  let tmpVar: i32* = 0 as i32*;
  let tmpDer: i32* = 0 as i32*;
  let eqHasDer: i32* = 0 as i32*;
  let origVarForDer: i32* = 0 as i32*;
  unsafe {
    inc = allocUninit(((maxE * maxV) as usize) * 4usize) as i32*;
    fillBytes(inc as usize, 0u8, ((maxE * maxV) as usize) * 4usize);
    assign = allocUninit((maxV as usize) * 4usize) as i32*;
    eqDiffOrd = allocUninit((maxE as usize) * 4usize) as i32*;
    varDiffOrd = allocUninit((maxV as usize) * 4usize) as i32*;
    varDeleted = allocUninit((maxV as usize) * 4usize) as i32*;
    varVisited = allocUninit((maxV as usize) * 4usize) as i32*;
    eqVisited = allocUninit((maxE as usize) * 4usize) as i32*;
    tmpVar = allocUninit((nOrigV as usize) * 4usize) as i32*;
    tmpDer = allocUninit((nOrigV as usize) * 4usize) as i32*;
    eqHasDer = allocUninit((maxE as usize) * 4usize) as i32*;
    origVarForDer = allocUninit((maxV as usize) * 4usize) as i32*;
    for (let i: i32 = 0; i < maxV; i += 1) {
      assign[i] = -1;
      varDiffOrd[i] = 0;
      varDeleted[i] = 0;
      origVarForDer[i] = -1;
    }
    for (let i: i32 = 0; i < maxE; i += 1) {
      eqDiffOrd[i] = 0;
      eqHasDer[i] = 0;
    }
  }

  // Build highest-order incidence: if der(v) appears in eq, v is a state variable (deleted from algebraic unknowns)
  let totalV: i32 = nV;
  for (let ei: i32 = 0; ei < nE; ei += 1) {
    let eId: i32 = 0;
    let lhs: i32 = -1;
    let rhs: i32 = -1;
    unsafe {
      eId = rowToEq[ei];
      lhs = m.eqLhs[eId];
      rhs = m.eqRhs[eId];
      fillBytes(tmpVar as usize, 0u8, (nOrigV as usize) * 4usize);
      fillBytes(tmpDer as usize, 0u8, (nOrigV as usize) * 4usize);
    }
    panCollectExprVars(m, lhs, tmpVar, tmpDer, nOrigV);
    panCollectExprVars(m, rhs, tmpVar, tmpDer, nOrigV);
    for (let c: i32 = 0; c < nV; c += 1) {
      let vid: i32 = 0;
      let hasV: i32 = 0;
      let hasD: i32 = 0;
      unsafe {
        vid = colToVar[c];
        hasV = tmpVar[vid];
        hasD = tmpDer[vid];
      }
      if (hasD != 0) {
        unsafe {
          inc[ei * maxV + c] = 1;
          eqHasDer[ei] = 1;
        }
      } else if (hasV != 0) {
        unsafe {
          inc[ei * maxV + c] = 1;
        }
      }
    }
  }

  let limit: i32 = maxIndex if maxIndex > 0 else 5;
  let totalE: i32 = nE;
  for (let k: i32 = 0; k < nE; k += 1) {
    let matched: bool = false;
    let iters: i32 = 0;
    while (!matched && iters < limit) {
      iters += 1;
      unsafe {
        fillBytes(varVisited as usize, 0u8, (maxV as usize) * 4usize);
        fillBytes(eqVisited as usize, 0u8, (maxE as usize) * 4usize);
      }
      if (panAugment(k, totalV, maxV, inc, assign, varVisited, eqVisited, varDeleted)) {
        matched = true;
      } else {
        // Need to differentiate every visited equation without a newly introduced variable
        if (totalE >= maxE || totalV >= maxV) {
          res.singular = true;
          break;
        }
        let maxOrdSeen: i32 = 0;
        let diffAny: bool = false;
        for (let ei: i32 = 0; ei < totalE; ei += 1) {
          let vis: i32 = 0;
          unsafe { vis = eqVisited[ei]; }
          if (vis == 0) continue;
          let srcEq: i32 = 0;
          let lhs: i32 = -1;
          let rhs: i32 = -1;
          unsafe {
            srcEq = rowToEq[ei];
            lhs = m.eqLhs[srcEq];
            rhs = m.eqRhs[srcEq];
            eqDiffOrd[ei] += 1;
            if (eqDiffOrd[ei] > maxOrdSeen) maxOrdSeen = eqDiffOrd[ei];
          }
          // Differentiate the equation symbolically and append to DaeModel
          let dl: i32 = daeDiffTime(m, lhs);
          let dr: i32 = daeDiffTime(m, rhs);
          let newEqId: i32 = daeAddEq(m, DAE_EQ_SIMPLE, dl, dr, DAE_EFLAG_DIFFERENTIATED);
          if (totalE < maxE) {
            unsafe {
              rowToEq[totalE] = newEqId;
              // Connect differentiated equation to all variables touched by visited eq
              for (let c: i32 = 0; c < totalV; c += 1) {
                if (inc[ei * maxV + c] != 0) inc[totalE * maxV + c] = 1;
              }
            }
            totalE += 1;
            res.diffEqCount += 1;
            diffAny = true;
          }
        }
        // Introduce dummy derivative variables for visited columns
        for (let c: i32 = 0; c < nV; c += 1) {
          let vis: i32 = 0;
          unsafe { vis = varVisited[c]; }
          if (vis == 0) continue;
          let baseVid: i32 = 0;
          unsafe { baseVid = colToVar[c]; varDiffOrd[c] += 1; }
          if (totalV < maxV) {
            let dName: String = panDummyName(daeVarName(m, baseVid));
            let dVid: i32 = daeAddVar(
              m,
              dName,
              DAE_TYPE_REAL,
              DAE_VAR_CONTINUOUS,
              DAE_CAUS_LOCAL,
              DAE_VFLAG_DUMMY_DER,
              0.0
            );
            unsafe {
              m.varDerOf[dVid] = baseVid;
              origVarForDer[totalV] = baseVid;
              inc[(totalE - 1) * maxV + totalV] = 1;
              assign[totalV] = -1;
            }
            totalV += 1;
            res.dummyVarCount += 1;
          }
        }
        if (maxOrdSeen + 1 > res.structuralIndex) res.structuralIndex = maxOrdSeen + 1;
        if (!diffAny) {
          res.singular = true;
          break;
        }
      }
    }
  }

  res.eqDiffOrder = eqDiffOrd;
  res.varDiffOrder = varDiffOrd;
  res.assignVarToEq = assign;
  return res;
}
