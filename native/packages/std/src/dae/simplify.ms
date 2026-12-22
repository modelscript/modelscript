// SPDX-License-Identifier: AGPL-3.0-or-later
// Algebraic expression simplification, constant folding, and alias elimination for DaeModel.
import { allocUninit } from "../mem/arena";
import { fillBytes } from "../mem/bytes";
import { abs, cos, exp, log, max, min, pow, sin, sqrt, tan, tanh } from "../core/math";
import {
  DAE_CAUS_INPUT,
  DAE_CAUS_OUTPUT,
  DAE_EQ_INITIAL,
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
  DAE_EX_SUBSCRIPT,
  DAE_EX_VAR,
  DAE_FN_ABS,
  DAE_FN_COS,
  DAE_FN_EXP,
  DAE_FN_LOG,
  DAE_FN_MAX,
  DAE_FN_MIN,
  DAE_FN_SIN,
  DAE_FN_SQRT,
  DAE_FN_TAN,
  DAE_FN_TANH,
  DAE_OP_ADD,
  DAE_OP_DIV,
  DAE_OP_MUL,
  DAE_OP_POW,
  DAE_OP_SUB,
  DAE_VAR_CONST,
  DAE_VAR_DISCRETE,
  DAE_VAR_PARAM,
  DAE_VFLAG_REMOVED,
  DAE_VFLAG_STATE,
  DaeModel,
} from "./dae-model";
import { daeExprBin, daeExprCall1, daeExprIf, daeExprNeg, daeExprReal, daeExprVar } from "./dae-builder";

function simpIsNum(m: DaeModel, id: i32): bool {
  if (id < 0 || id >= m.exCount) return false;
  unsafe {
    let k: i32 = m.exKind[id];
    return k == DAE_EX_REAL || k == DAE_EX_INT;
  }
}

function simpNumVal(m: DaeModel, id: i32): f64 {
  unsafe {
    if (m.exKind[id] == DAE_EX_INT) return m.exData1[id] as f64;
    return m.exReal[id];
  }
}

export function daeExprDependsOnVar(m: DaeModel, exprId: i32, varId: i32): bool {
  if (exprId < 0 || exprId >= m.exCount) return false;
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
  if (k == DAE_EX_VAR || k == DAE_EX_PRE) return d1 == varId;
  if (k == DAE_EX_DER || k == DAE_EX_NEG) return daeExprDependsOnVar(m, l, varId);
  if (k == DAE_EX_BIN || k == DAE_EX_CALL) {
    if (daeExprDependsOnVar(m, l, varId)) return true;
    return r >= 0 && daeExprDependsOnVar(m, r, varId);
  }
  if (k == DAE_EX_IF) {
    return daeExprDependsOnVar(m, l, varId)
      || daeExprDependsOnVar(m, r, varId)
      || daeExprDependsOnVar(m, ex, varId);
  }
  if (k == DAE_EX_SUBSCRIPT) return daeExprDependsOnVar(m, l, varId);
  return false;
}

export function daeExprHasDerOf(m: DaeModel, exprId: i32, varId: i32): bool {
  if (exprId < 0 || exprId >= m.exCount) return false;
  let k: i32 = 0;
  let l: i32 = -1;
  let r: i32 = -1;
  let ex: i32 = -1;
  unsafe {
    k = m.exKind[exprId];
    l = m.exLeft[exprId];
    r = m.exRight[exprId];
    ex = m.exExtra[exprId];
  }
  if (k == DAE_EX_DER) {
    if (l >= 0 && l < m.exCount) {
      unsafe {
        if (m.exKind[l] == DAE_EX_VAR && m.exData1[l] == varId) return true;
      }
    }
    return daeExprHasDerOf(m, l, varId);
  }
  if (k == DAE_EX_NEG) return daeExprHasDerOf(m, l, varId);
  if (k == DAE_EX_BIN || k == DAE_EX_CALL) {
    if (daeExprHasDerOf(m, l, varId)) return true;
    return r >= 0 && daeExprHasDerOf(m, r, varId);
  }
  if (k == DAE_EX_IF) {
    return daeExprHasDerOf(m, l, varId)
      || daeExprHasDerOf(m, r, varId)
      || daeExprHasDerOf(m, ex, varId);
  }
  return false;
}

export function daeFoldExpr(m: DaeModel, exprId: i32): i32 {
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

  if (k == DAE_EX_NEG) {
    let fl: i32 = daeFoldExpr(m, l);
    if (simpIsNum(m, fl)) {
      return daeExprReal(m, -simpNumVal(m, fl));
    }
    unsafe {
      if (m.exKind[fl] == DAE_EX_NEG) return m.exLeft[fl];
    }
    if (fl != l) return daeExprNeg(m, fl);
    return exprId;
  }

  if (k == DAE_EX_IF) {
    let fc: i32 = daeFoldExpr(m, l);
    let ft: i32 = daeFoldExpr(m, r);
    let fe: i32 = daeFoldExpr(m, ex);
    unsafe {
      if (m.exKind[fc] == DAE_EX_BOOL) {
        return ft if m.exData1[fc] != 0 else fe;
      }
    }
    if (simpIsNum(m, fc)) {
      return ft if simpNumVal(m, fc) != 0.0 else fe;
    }
    if (fc != l || ft != r || fe != ex) return daeExprIf(m, fc, ft, fe);
    return exprId;
  }

  if (k == DAE_EX_CALL) {
    let fl: i32 = daeFoldExpr(m, l);
    let fr: i32 = daeFoldExpr(m, r) if r >= 0 else -1;
    if (simpIsNum(m, fl) && fr < 0) {
      let a: f64 = simpNumVal(m, fl);
      if (d1 == DAE_FN_SIN) return daeExprReal(m, sin(a));
      if (d1 == DAE_FN_COS) return daeExprReal(m, cos(a));
      if (d1 == DAE_FN_TAN) return daeExprReal(m, tan(a));
      if (d1 == DAE_FN_EXP) return daeExprReal(m, exp(a));
      if (d1 == DAE_FN_LOG) return daeExprReal(m, log(a));
      if (d1 == DAE_FN_SQRT) return daeExprReal(m, sqrt(a));
      if (d1 == DAE_FN_ABS) return daeExprReal(m, abs(a));
      if (d1 == DAE_FN_TANH) return daeExprReal(m, tanh(a));
    }
    if (simpIsNum(m, fl) && fr >= 0 && simpIsNum(m, fr)) {
      let a: f64 = simpNumVal(m, fl);
      let b: f64 = simpNumVal(m, fr);
      if (d1 == DAE_FN_MIN) return daeExprReal(m, min(a, b));
      if (d1 == DAE_FN_MAX) return daeExprReal(m, max(a, b));
    }
    if (fl != l && fr < 0) return daeExprCall1(m, d1, fl);
    return exprId;
  }

  if (k == DAE_EX_BIN) {
    let fl: i32 = daeFoldExpr(m, l);
    let fr: i32 = daeFoldExpr(m, r);
    let lNum: bool = simpIsNum(m, fl);
    let rNum: bool = simpIsNum(m, fr);
    let lv: f64 = simpNumVal(m, fl) if lNum else 0.0;
    let rv: f64 = simpNumVal(m, fr) if rNum else 0.0;

    if (lNum && rNum) {
      if (op == DAE_OP_ADD) return daeExprReal(m, lv + rv);
      if (op == DAE_OP_SUB) return daeExprReal(m, lv - rv);
      if (op == DAE_OP_MUL) return daeExprReal(m, lv * rv);
      if (op == DAE_OP_DIV && rv != 0.0) return daeExprReal(m, lv / rv);
      if (op == DAE_OP_POW) return daeExprReal(m, pow(lv, rv));
    }

    if (op == DAE_OP_ADD) {
      if (lNum && lv == 0.0) return fr;
      if (rNum && rv == 0.0) return fl;
    } else if (op == DAE_OP_SUB) {
      if (rNum && rv == 0.0) return fl;
      if (lNum && lv == 0.0) return daeFoldExpr(m, daeExprNeg(m, fr));
    } else if (op == DAE_OP_MUL) {
      if ((lNum && lv == 0.0) || (rNum && rv == 0.0)) return daeExprReal(m, 0.0);
      if (lNum && lv == 1.0) return fr;
      if (rNum && rv == 1.0) return fl;
      if (lNum && lv == -1.0) return daeFoldExpr(m, daeExprNeg(m, fr));
      if (rNum && rv == -1.0) return daeFoldExpr(m, daeExprNeg(m, fl));
    } else if (op == DAE_OP_DIV) {
      if (lNum && lv == 0.0) return daeExprReal(m, 0.0);
      if (rNum && rv == 1.0) return fl;
      if (rNum && rv == -1.0) return daeFoldExpr(m, daeExprNeg(m, fl));
    } else if (op == DAE_OP_POW) {
      if (rNum && rv == 0.0) return daeExprReal(m, 1.0);
      if (rNum && rv == 1.0) return fl;
      if (lNum && lv == 0.0) return daeExprReal(m, 0.0);
      if (lNum && lv == 1.0) return daeExprReal(m, 1.0);
    }

    if (fl != l || fr != r) return daeExprBin(m, op, fl, fr);
  }
  return exprId;
}

export function daeSubstVarExpr(m: DaeModel, exprId: i32, fromVar: i32, toVar: i32, negate: bool): i32 {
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
  if (k == DAE_EX_VAR && d1 == fromVar) {
    let nv: i32 = daeExprVar(m, toVar);
    return daeExprNeg(m, nv) if negate else nv;
  }
  if (k == DAE_EX_NEG) {
    let nl: i32 = daeSubstVarExpr(m, l, fromVar, toVar, negate);
    if (nl != l) return daeFoldExpr(m, daeExprNeg(m, nl));
    return exprId;
  }
  if (k == DAE_EX_DER) {
    let nl: i32 = daeSubstVarExpr(m, l, fromVar, toVar, negate);
    if (nl != l) {
      unsafe {
        let nid: i32 = m.exCount;
        // Allocate via builder-free path
        if (nid >= m.exCap) return exprId;
        m.exKind[nid] = DAE_EX_DER;
        m.exOp[nid] = 0;
        m.exData1[nid] = 0;
        m.exLeft[nid] = nl;
        m.exRight[nid] = -1;
        m.exExtra[nid] = -1;
        m.exReal[nid] = 0.0;
        m.exCount = nid + 1;
        return nid;
      }
    }
    return exprId;
  }
  if (k == DAE_EX_BIN) {
    let nl: i32 = daeSubstVarExpr(m, l, fromVar, toVar, negate);
    let nr: i32 = daeSubstVarExpr(m, r, fromVar, toVar, negate);
    if (nl != l || nr != r) return daeFoldExpr(m, daeExprBin(m, op, nl, nr));
    return exprId;
  }
  if (k == DAE_EX_IF) {
    let nc: i32 = daeSubstVarExpr(m, l, fromVar, toVar, negate);
    let nt: i32 = daeSubstVarExpr(m, r, fromVar, toVar, negate);
    let ne: i32 = daeSubstVarExpr(m, ex, fromVar, toVar, negate);
    if (nc != l || nt != r || ne != ex) return daeFoldExpr(m, daeExprIf(m, nc, nt, ne));
    return exprId;
  }
  if (k == DAE_EX_CALL) {
    let nl: i32 = daeSubstVarExpr(m, l, fromVar, toVar, negate);
    let nr: i32 = daeSubstVarExpr(m, r, fromVar, toVar, negate) if r >= 0 else -1;
    if (nl != l || nr != r) {
      if (nr < 0) return daeFoldExpr(m, daeExprCall1(m, d1, nl));
      unsafe {
        let nid: i32 = m.exCount;
        if (nid >= m.exCap) return exprId;
        m.exKind[nid] = DAE_EX_CALL;
        m.exOp[nid] = 0;
        m.exData1[nid] = d1;
        m.exLeft[nid] = nl;
        m.exRight[nid] = nr;
        m.exExtra[nid] = -1;
        m.exReal[nid] = 0.0;
        m.exCount = nid + 1;
        return nid;
      }
    }
    return exprId;
  }
  return exprId;
}

export function daeSimplifyModel(m: DaeModel): i32 {
  let changed: i32 = 0;
  for (let i: i32 = 0; i < m.eqCount; i += 1) {
    let ek: i32 = 0;
    let l: i32 = -1;
    let r: i32 = -1;
    unsafe {
      ek = m.eqKind[i];
      l = m.eqLhs[i];
      r = m.eqRhs[i];
    }
    if (ek == DAE_EQ_REMOVED) continue;
    let fl: i32 = daeFoldExpr(m, l);
    let fr: i32 = daeFoldExpr(m, r);
    if (fl != l || fr != r) {
      unsafe {
        m.eqLhs[i] = fl;
        m.eqRhs[i] = fr;
      }
      changed += 1;
    }
  }
  return changed;
}

function simpCanEliminateVar(m: DaeModel, v: i32): bool {
  if (v < 0 || v >= m.varCount) return false;
  unsafe {
    let fl: i32 = m.varFlags[v];
    if ((fl & DAE_VFLAG_REMOVED) != 0) return false;
    if ((fl & DAE_VFLAG_STATE) != 0) return false;
    let vb: i32 = m.varVariability[v];
    if (vb == DAE_VAR_PARAM || vb == DAE_VAR_CONST || vb == DAE_VAR_DISCRETE) return false;
    let cs: i32 = m.varCausality[v];
    if (cs == DAE_CAUS_INPUT || cs == DAE_CAUS_OUTPUT) return false;
  }
  return true;
}

// Eliminates trivial alias equations `a = b` or `a = -b` (keeping states, inputs, outputs, params).
export function daeEliminateAliases(m: DaeModel): i32 {
  let eliminated: i32 = 0;
  let vc: i32 = m.varCount;
  if (vc <= 0) return 0;
  let rep: i32* = 0 as i32*;
  let neg: i32* = 0 as i32*;
  unsafe {
    rep = allocUninit((vc as usize) * 4usize) as i32*;
    neg = allocUninit((vc as usize) * 4usize) as i32*;
    fillBytes(neg as usize, 0u8, (vc as usize) * 4usize);
    for (let i: i32 = 0; i < vc; i += 1) rep[i] = i;
  }

  for (let i: i32 = 0; i < m.eqCount; i += 1) {
    let ek: i32 = 0;
    let l: i32 = -1;
    let r: i32 = -1;
    unsafe {
      ek = m.eqKind[i];
      l = m.eqLhs[i];
      r = m.eqRhs[i];
    }
    if (ek != DAE_EQ_SIMPLE || l < 0 || r < 0) continue;

    let va: i32 = -1;
    let vb: i32 = -1;
    let isNeg: bool = false;
    unsafe {
      if (m.exKind[l] == DAE_EX_VAR && m.exKind[r] == DAE_EX_VAR) {
        va = m.exData1[l];
        vb = m.exData1[r];
      } else if (m.exKind[l] == DAE_EX_VAR && m.exKind[r] == DAE_EX_NEG && m.exLeft[r] >= 0) {
        let ri: i32 = m.exLeft[r];
        if (m.exKind[ri] == DAE_EX_VAR) {
          va = m.exData1[l];
          vb = m.exData1[ri];
          isNeg = true;
        }
      } else if (m.exKind[r] == DAE_EX_VAR && m.exKind[l] == DAE_EX_NEG && m.exLeft[l] >= 0) {
        let li: i32 = m.exLeft[l];
        if (m.exKind[li] == DAE_EX_VAR) {
          va = m.exData1[r];
          vb = m.exData1[li];
          isNeg = true;
        }
      }
    }
    if (va < 0 || vb < 0) continue;

    // Resolve representatives
    let ra: i32 = va;
    let na: i32 = 0;
    unsafe {
      while (rep[ra] != ra) {
        na = na ^ neg[ra];
        ra = rep[ra];
      }
    }
    let rb: i32 = vb;
    let nb: i32 = 0;
    unsafe {
      while (rep[rb] != rb) {
        nb = nb ^ neg[rb];
        rb = rep[rb];
      }
    }
    if (ra == rb) continue;
    let relNeg: i32 = na ^ nb ^ (1 if isNeg else 0);

    let canElimA: bool = simpCanEliminateVar(m, ra);
    let canElimB: bool = simpCanEliminateVar(m, rb);
    if (!canElimA && !canElimB) continue;

    let drop: i32 = ra if canElimA else rb;
    let keep: i32 = rb if canElimA else ra;
    unsafe {
      rep[drop] = keep;
      neg[drop] = relNeg;
      m.eqKind[i] = DAE_EQ_REMOVED;
      m.varFlags[drop] = m.varFlags[drop] | DAE_VFLAG_REMOVED;
    }
    eliminated += 1;
  }

  if (eliminated > 0) {
    for (let i: i32 = 0; i < m.eqCount; i += 1) {
      let ek: i32 = 0;
      let l: i32 = -1;
      let r: i32 = -1;
      unsafe { ek = m.eqKind[i]; l = m.eqLhs[i]; r = m.eqRhs[i]; }
      if (ek == DAE_EQ_REMOVED) continue;
      for (let v: i32 = 0; v < vc; v += 1) {
        let rv: i32 = v;
        let nv: i32 = 0;
        unsafe {
          if (rep[v] == v) continue;
          while (rep[rv] != rv) {
            nv = nv ^ neg[rv];
            rv = rep[rv];
          }
        }
        l = daeSubstVarExpr(m, l, v, rv, nv != 0);
        r = daeSubstVarExpr(m, r, v, rv, nv != 0);
      }
      unsafe {
        m.eqLhs[i] = l;
        m.eqRhs[i] = r;
      }
    }
  }
  return eliminated;
}
