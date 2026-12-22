// SPDX-License-Identifier: AGPL-3.0-or-later
// Array variable and for-equation scalarization for SoA DaeModel.
import { allocUninit } from "../mem/arena";
import { String } from "../text/string";
import { StringBuffer } from "../text/string-buffer";
import {
  DAE_EQ_FOR,
  DAE_EQ_REMOVED,
  DAE_EQ_SIMPLE,
  DAE_EX_BIN,
  DAE_EX_CALL,
  DAE_EX_DER,
  DAE_EX_IF,
  DAE_EX_INT,
  DAE_EX_NEG,
  DAE_EX_SUBSCRIPT,
  DAE_EX_VAR,
  DAE_VFLAG_REMOVED,
  DaeModel,
  daeVarName,
} from "./dae-model";
import {
  daeAddSimpleEq,
  daeAddVar,
  daeExprBin,
  daeExprCall1,
  daeExprCall2,
  daeExprDer,
  daeExprIf,
  daeExprInt,
  daeExprNeg,
  daeExprVar,
} from "./dae-builder";
import { daeShapeDim, daeShapeNumel, daeShapeRank } from "./shape";

function scalMakeName1D(base: String, i: i32): String {
  let sb: StringBuffer = new StringBuffer(base.len + 16);
  let sep: String = "_";
  sb.append(base);
  sb.append(sep);
  sb.appendI32(i);
  return sb.toString();
}

function scalMakeName2D(base: String, i: i32, j: i32): String {
  let sb: StringBuffer = new StringBuffer(base.len + 24);
  let sep: String = "_";
  sb.append(base);
  sb.append(sep);
  sb.appendI32(i);
  sb.append(sep);
  sb.appendI32(j);
  return sb.toString();
}

function scalRewriteExpr(
  m: DaeModel,
  exprId: i32,
  iterVar: i32,
  iterVal: i32,
  scalarBaseVar: i32*
): i32 {
  if (exprId < 0 || exprId >= m.exCount) return exprId;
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
  if (k == DAE_EX_VAR && d1 == iterVar) {
    return daeExprInt(m, iterVal);
  }
  if (k == DAE_EX_SUBSCRIPT) {
    let arrVar: i32 = -1;
    if (l >= 0 && l < m.exCount) {
      unsafe {
        if (m.exKind[l] == DAE_EX_VAR) arrVar = m.exData1[l];
      }
    }
    if (arrVar >= 0) {
      let baseV: i32 = -1;
      unsafe { baseV = scalarBaseVar[arrVar]; }
      if (baseV >= 0) {
        let idx0: i32 = d1;
        if (idx0 == -1 && iterVar >= 0) idx0 = iterVal;
        if (idx0 < 0) idx0 = 0;
        let idx1: i32 = r;
        let sh: i32 = 0;
        unsafe { sh = m.varShapeId[arrVar]; }
        let flat: i32 = idx0;
        if (idx1 >= 0 && daeShapeRank(m, sh) == 2) {
          flat = idx0 * daeShapeDim(m, sh, 1) + idx1;
        }
        return daeExprVar(m, baseV + flat);
      }
    }
    return exprId;
  }
  if (k == DAE_EX_NEG) {
    let nl: i32 = scalRewriteExpr(m, l, iterVar, iterVal, scalarBaseVar);
    return daeExprNeg(m, nl) if nl != l else exprId;
  }
  if (k == DAE_EX_DER) {
    let nl: i32 = scalRewriteExpr(m, l, iterVar, iterVal, scalarBaseVar);
    return daeExprDer(m, nl) if nl != l else exprId;
  }
  if (k == DAE_EX_BIN) {
    let nl: i32 = scalRewriteExpr(m, l, iterVar, iterVal, scalarBaseVar);
    let nr: i32 = scalRewriteExpr(m, r, iterVar, iterVal, scalarBaseVar);
    if (nl != l || nr != r) return daeExprBin(m, op, nl, nr);
    return exprId;
  }
  if (k == DAE_EX_IF) {
    let nc: i32 = scalRewriteExpr(m, l, iterVar, iterVal, scalarBaseVar);
    let nt: i32 = scalRewriteExpr(m, r, iterVar, iterVal, scalarBaseVar);
    let ne: i32 = scalRewriteExpr(m, ex, iterVar, iterVal, scalarBaseVar);
    if (nc != l || nt != r || ne != ex) return daeExprIf(m, nc, nt, ne);
    return exprId;
  }
  if (k == DAE_EX_CALL) {
    let nl: i32 = scalRewriteExpr(m, l, iterVar, iterVal, scalarBaseVar);
    let nr: i32 = scalRewriteExpr(m, r, iterVar, iterVal, scalarBaseVar) if r >= 0 else -1;
    if (nl != l || nr != r) {
      if (nr < 0) return daeExprCall1(m, d1, nl);
      return daeExprCall2(m, d1, nl, nr);
    }
    return exprId;
  }
  return exprId;
}

// Expands array variables (1D/2D) into scalar elements and unrolls `DAE_EQ_FOR` equations.
// Returns total number of scalarized variables + unrolled equations created.
export function daeScalarize(m: DaeModel): i32 {
  let origVarCount: i32 = m.varCount;
  if (origVarCount <= 0) return 0;

  let scalarBase: i32* = 0 as i32*;
  unsafe {
    scalarBase = allocUninit((origVarCount as usize) * 4usize) as i32*;
    for (let i: i32 = 0; i < origVarCount; i += 1) scalarBase[i] = -1;
  }

  let created: i32 = 0;
  for (let v: i32 = 0; v < origVarCount; v += 1) {
    let flags: i32 = 0;
    let sh: i32 = 0;
    let vt: i32 = 0;
    let vb: i32 = 0;
    let cs: i32 = 0;
    let sv: f64 = 0.0;
    unsafe {
      flags = m.varFlags[v];
      sh = m.varShapeId[v];
      vt = m.varType[v];
      vb = m.varVariability[v];
      cs = m.varCausality[v];
      sv = m.varStart[v];
    }
    if ((flags & DAE_VFLAG_REMOVED) != 0 || sh <= 0) continue;

    let rank: i32 = daeShapeRank(m, sh);
    let baseName: String = daeVarName(m, v);
    let firstId: i32 = -1;
    if (rank == 1) {
      let n0: i32 = daeShapeDim(m, sh, 0);
      for (let i: i32 = 0; i < n0; i += 1) {
        let nm: String = scalMakeName1D(baseName, i);
        let vid: i32 = daeAddVar(m, nm, vt, vb, cs, flags, sv);
        if (i == 0) firstId = vid;
        created += 1;
      }
    } else if (rank == 2) {
      let d0: i32 = daeShapeDim(m, sh, 0);
      let d1: i32 = daeShapeDim(m, sh, 1);
      for (let i: i32 = 0; i < d0; i += 1) {
        for (let j: i32 = 0; j < d1; j += 1) {
          let nm: String = scalMakeName2D(baseName, i, j);
          let vid: i32 = daeAddVar(m, nm, vt, vb, cs, flags, sv);
          if (i == 0 && j == 0) firstId = vid;
          created += 1;
        }
      }
    } else {
      let total: i32 = daeShapeNumel(m, sh);
      for (let i: i32 = 0; i < total; i += 1) {
        let nm: String = scalMakeName1D(baseName, i);
        let vid: i32 = daeAddVar(m, nm, vt, vb, cs, flags, sv);
        if (i == 0) firstId = vid;
        created += 1;
      }
    }
    unsafe {
      scalarBase[v] = firstId;
      m.varFlags[v] = m.varFlags[v] | DAE_VFLAG_REMOVED;
    }
  }

  let origEqCount: i32 = m.eqCount;
  for (let e: i32 = 0; e < origEqCount; e += 1) {
    let ek: i32 = 0;
    let lhs: i32 = -1;
    let rhs: i32 = -1;
    let iv: i32 = -1;
    let lo: i32 = 0;
    let hi: i32 = 0;
    unsafe {
      ek = m.eqKind[e];
      lhs = m.eqLhs[e];
      rhs = m.eqRhs[e];
      iv = m.eqIterVar[e];
      lo = m.eqIterLo[e];
      hi = m.eqIterHi[e];
    }
    if (ek == DAE_EQ_REMOVED) continue;
    if (ek == DAE_EQ_FOR) {
      for (let k: i32 = lo; k <= hi; k += 1) {
        let nl: i32 = scalRewriteExpr(m, lhs, iv, k, scalarBase);
        let nr: i32 = scalRewriteExpr(m, rhs, iv, k, scalarBase);
        daeAddSimpleEq(m, nl, nr);
        created += 1;
      }
      unsafe { m.eqKind[e] = DAE_EQ_REMOVED; }
    } else if (ek == DAE_EQ_SIMPLE) {
      let nl: i32 = scalRewriteExpr(m, lhs, -1, 0, scalarBase);
      let nr: i32 = scalRewriteExpr(m, rhs, -1, 0, scalarBase);
      unsafe {
        m.eqLhs[e] = nl;
        m.eqRhs[e] = nr;
      }
    }
  }
  return created;
}
