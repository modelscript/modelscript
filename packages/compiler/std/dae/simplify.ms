// SPDX-License-Identifier: AGPL-3.0-or-later
// Structural Simplification Passes for DaeBuilder:
// - Constant folding (algebraic identities + literal folding)
// - Alias elimination (a = b, a = -b)

import { stdAlloc } from "../alloc/arena";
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
  DB_EQ_FOR,
  DB_EQ_IF,
  DB_EQ_REMOVED,
  DB_EQ_SIMPLE,
  DB_EQ_WHEN,
  DB_EXPR_BIN,
  DB_EXPR_CALL,
  DB_EXPR_DER,
  DB_EXPR_IF,
  DB_EXPR_INT,
  DB_EXPR_NEG,
  DB_EXPR_REAL,
  DB_EXPR_VAR,
  DB_FN_ABS,
  DB_FN_ACOS,
  DB_FN_ASIN,
  DB_FN_ATAN,
  DB_FN_ATAN2,
  DB_FN_CEIL,
  DB_FN_CHANGE,
  DB_FN_COS,
  DB_FN_COSH,
  DB_FN_EXP,
  DB_FN_FLOOR,
  DB_FN_LOG,
  DB_FN_MAX,
  DB_FN_MIN,
  DB_FN_MOD,
  DB_FN_PRE,
  DB_FN_PREVIOUS,
  DB_FN_REINIT,
  DB_FN_REM,
  DB_FN_SIGN,
  DB_FN_SIN,
  DB_FN_SINH,
  DB_FN_SQRT,
  DB_FN_TAN,
  DB_FN_TANH,
  DB_OP_ADD,
  DB_OP_DIV,
  DB_OP_EQ,
  DB_OP_MUL,
  DB_OP_POW,
  DB_OP_SUB,
  DAE_VAR_CONTINUOUS,
  dbEqPtr,
  dbExprCall,
  dbExprDer,
  dbExprNeg,
  dbExprPtr,
  dbExprReal,
  dbExprVar,
  dbVarPtr,
  dbVarShape,
  DaeBuilder,
  DaeEqRec,
  DaeExprRec,
  DaeVarRec,
} from "./dae-builder";

function isConstZero(bp: usize, exprId: i32): bool {
  let ep: usize = dbExprPtr(bp, exprId);
  if (ep == 0) return false;
  let e: DaeExprRec = ep as DaeExprRec;
  return (e.kind == DB_EXPR_REAL || e.kind == DB_EXPR_INT) && e.realVal == 0.0;
}

function isConstOne(bp: usize, exprId: i32): bool {
  let ep: usize = dbExprPtr(bp, exprId);
  if (ep == 0) return false;
  let e: DaeExprRec = ep as DaeExprRec;
  return (e.kind == DB_EXPR_REAL || e.kind == DB_EXPR_INT) && e.realVal == 1.0;
}

function isConstNum(bp: usize, exprId: i32): bool {
  let ep: usize = dbExprPtr(bp, exprId);
  if (ep == 0) return false;
  let e: DaeExprRec = ep as DaeExprRec;
  return e.kind == DB_EXPR_REAL || e.kind == DB_EXPR_INT;
}

function dbFoldExprDepth(bp: usize, exprId: i32, depth: i32): i32 {
  if (depth > 64) return exprId;
  let ep: usize = dbExprPtr(bp, exprId);
  if (ep == 0) return exprId;
  let e: DaeExprRec = ep as DaeExprRec;
  if (e.kind == DB_EXPR_NEG) {
    let innerId: i32 = dbFoldExprDepth(bp, e.left, depth + 1);
    let inner: DaeExprRec = dbExprPtr(bp, innerId) as DaeExprRec;
    if (inner.kind == DB_EXPR_REAL || inner.kind == DB_EXPR_INT) {
      return dbExprReal(bp, -inner.realVal);
    }
    if (inner.kind == DB_EXPR_NEG) return inner.left;
    (dbExprPtr(bp, exprId) as DaeExprRec).left = innerId;
    return exprId;
  }
  if (e.kind == DB_EXPR_IF) {
    let cId: i32 = dbFoldExprDepth(bp, e.data1, depth + 1);
    let tId: i32 = dbFoldExprDepth(bp, (dbExprPtr(bp, exprId) as DaeExprRec).left, depth + 1);
    let fId: i32 = dbFoldExprDepth(bp, (dbExprPtr(bp, exprId) as DaeExprRec).right, depth + 1);
    let er: DaeExprRec = dbExprPtr(bp, exprId) as DaeExprRec;
    er.data1 = cId;
    er.left = tId;
    er.right = fId;
    return exprId;
  }
  if (e.kind == DB_EXPR_BIN) {
    let op: i32 = e.op;
    let lId: i32 = dbFoldExprDepth(bp, e.left, depth + 1);
    let rId: i32 = dbFoldExprDepth(bp, (dbExprPtr(bp, exprId) as DaeExprRec).right, depth + 1);
    let er: DaeExprRec = dbExprPtr(bp, exprId) as DaeExprRec;
    er.left = lId;
    er.right = rId;
    if (isConstNum(bp, lId) && isConstNum(bp, rId)) {
      let lv: f64 = (dbExprPtr(bp, lId) as DaeExprRec).realVal;
      let rv: f64 = (dbExprPtr(bp, rId) as DaeExprRec).realVal;
      if (op == DB_OP_ADD) return dbExprReal(bp, lv + rv);
      if (op == DB_OP_SUB) return dbExprReal(bp, lv - rv);
      if (op == DB_OP_MUL) return dbExprReal(bp, lv * rv);
      if (op == DB_OP_DIV && rv != 0.0) return dbExprReal(bp, lv / rv);
    }
    if (op == DB_OP_ADD) {
      if (isConstZero(bp, lId)) return rId;
      if (isConstZero(bp, rId)) return lId;
    } else if (op == DB_OP_SUB) {
      if (isConstZero(bp, rId)) return lId;
      if (isConstZero(bp, lId)) return dbExprNeg(bp, rId);
    } else if (op == DB_OP_MUL) {
      if (isConstZero(bp, lId) || isConstZero(bp, rId)) return dbExprReal(bp, 0.0);
      if (isConstOne(bp, lId)) return rId;
      if (isConstOne(bp, rId)) return lId;
    } else if (op == DB_OP_DIV) {
      if (isConstZero(bp, lId)) return dbExprReal(bp, 0.0);
      if (isConstOne(bp, rId)) return lId;
    } else if (op == DB_OP_POW) {
      if (isConstOne(bp, rId)) return lId;
      if (isConstZero(bp, rId)) return dbExprReal(bp, 1.0);
    }
  }
  if (e.kind == DB_EXPR_CALL) {
    let fnId: i32 = e.data1;
    let lArg: i32 = dbFoldExprDepth(bp, e.left, depth + 1) if e.left >= 0 else -1;
    let rOrig: i32 = (dbExprPtr(bp, exprId) as DaeExprRec).right;
    let rArg: i32 = dbFoldExprDepth(bp, rOrig, depth + 1) if rOrig >= 0 else -1;
    let er: DaeExprRec = dbExprPtr(bp, exprId) as DaeExprRec;
    er.left = lArg;
    er.right = rArg;
    if (lArg >= 0 && isConstNum(bp, lArg)) {
      let av: f64 = (dbExprPtr(bp, lArg) as DaeExprRec).realVal;
      if (rArg < 0) {
        if (fnId == DB_FN_SIN) return dbExprReal(bp, sinF64(av));
        if (fnId == DB_FN_COS) return dbExprReal(bp, cosF64(av));
        if (fnId == DB_FN_TAN) return dbExprReal(bp, tanF64(av));
        if (fnId == DB_FN_ASIN && av >= -1.0 && av <= 1.0) return dbExprReal(bp, asinF64(av));
        if (fnId == DB_FN_ACOS && av >= -1.0 && av <= 1.0) return dbExprReal(bp, acosF64(av));
        if (fnId == DB_FN_ATAN) return dbExprReal(bp, atanF64(av));
        if (fnId == DB_FN_SINH) return dbExprReal(bp, sinhF64(av));
        if (fnId == DB_FN_COSH) return dbExprReal(bp, coshF64(av));
        if (fnId == DB_FN_TANH) return dbExprReal(bp, tanhF64(av));
        if (fnId == DB_FN_EXP) return dbExprReal(bp, expF64(av));
        if (fnId == DB_FN_LOG && av > 0.0) return dbExprReal(bp, logF64(av));
        if (fnId == DB_FN_SQRT && av >= 0.0) return dbExprReal(bp, sqrtF64(av));
        if (fnId == DB_FN_ABS) return dbExprReal(bp, fabs(av));
        if (fnId == DB_FN_FLOOR) return dbExprReal(bp, -ceilF64(-av));
        if (fnId == DB_FN_CEIL) return dbExprReal(bp, ceilF64(av));
        if (fnId == DB_FN_SIGN) return dbExprReal(bp, 1.0 if av > 0.0 else (-1.0 if av < 0.0 else 0.0));
      } else if (isConstNum(bp, rArg)) {
        let bv: f64 = (dbExprPtr(bp, rArg) as DaeExprRec).realVal;
        if (fnId == DB_FN_MIN) return dbExprReal(bp, fmin(av, bv));
        if (fnId == DB_FN_MAX) return dbExprReal(bp, fmax(av, bv));
        if (fnId == DB_FN_ATAN2) return dbExprReal(bp, atan2F64(av, bv));
        if (fnId == DB_FN_MOD && bv != 0.0) {
          let fl: f64 = -ceilF64(-(av / bv));
          return dbExprReal(bp, av - fl * bv);
        }
        if (fnId == DB_FN_REM && bv != 0.0) {
          return dbExprReal(bp, av - truncF64(av / bv) * bv);
        }
      }
    }
  }
  return exprId;
}

export function dbFoldExpr(bp: usize, exprId: i32): i32 {
  return dbFoldExprDepth(bp, exprId, 0);
}

export function dbFoldConstants(bp: usize): void {
  let b: DaeBuilder = bp as DaeBuilder;
  for (let i: i32 = 0; i < b.eqCount; i += 1) {
    let eq: DaeEqRec = dbEqPtr(bp, i) as DaeEqRec;
    if (eq.kind == DB_EQ_REMOVED) continue;
    eq.lhs = dbFoldExpr(bp, eq.lhs);
    eq.rhs = dbFoldExpr(bp, eq.rhs);
  }
}

function markProtectedAliasVars(bp: usize, exprId: i32, isDerVar: ptr<i32>, isWhenTarget: ptr<i32>): void {
  let ep: usize = dbExprPtr(bp, exprId);
  if (ep == 0) return;
  let e: DaeExprRec = ep as DaeExprRec;
  if (e.kind == DB_EXPR_DER) {
    if (e.left >= 0) {
      let leP: usize = dbExprPtr(bp, e.left);
      if (leP != 0) {
        let le: DaeExprRec = leP as DaeExprRec;
        if (le.kind == DB_EXPR_VAR && le.data1 >= 0) {
          isDerVar[le.data1] = 1;
        }
      }
      markProtectedAliasVars(bp, e.left, isDerVar, isWhenTarget);
    }
    return;
  }
  if (e.kind == DB_EXPR_NEG) {
    if (e.left >= 0) markProtectedAliasVars(bp, e.left, isDerVar, isWhenTarget);
    return;
  }
  if (e.kind == DB_EXPR_BIN) {
    if (e.left >= 0) markProtectedAliasVars(bp, e.left, isDerVar, isWhenTarget);
    if (e.right >= 0) markProtectedAliasVars(bp, e.right, isDerVar, isWhenTarget);
    return;
  }
  if (e.kind == DB_EXPR_CALL) {
    if (e.data1 == DB_FN_REINIT || e.data1 == DB_FN_CHANGE) {
      if (e.left >= 0) {
        let leP: usize = dbExprPtr(bp, e.left);
        if (leP != 0) {
          let le: DaeExprRec = leP as DaeExprRec;
          if (le.kind == DB_EXPR_VAR && le.data1 >= 0) {
            isWhenTarget[le.data1] = 1;
          }
        }
      }
    }
    if (e.left >= 0) markProtectedAliasVars(bp, e.left, isDerVar, isWhenTarget);
    if (e.right >= 0) markProtectedAliasVars(bp, e.right, isDerVar, isWhenTarget);
    return;
  }
  if (e.kind == DB_EXPR_IF) {
    if (e.data1 >= 0) markProtectedAliasVars(bp, e.data1, isDerVar, isWhenTarget);
    if (e.left >= 0) markProtectedAliasVars(bp, e.left, isDerVar, isWhenTarget);
    if (e.right >= 0) markProtectedAliasVars(bp, e.right, isDerVar, isWhenTarget);
  }
}

function rewriteExprAliases(bp: usize, exprId: i32, repVar: ptr<i32>, repSign: ptr<i32>): i32 {
  let ep: usize = dbExprPtr(bp, exprId);
  if (ep == 0) return exprId;
  let e: DaeExprRec = ep as DaeExprRec;
  if (e.kind == DB_EXPR_VAR) {
    let vid: i32 = e.data1;
    let rv: i32 = repVar[vid];
    let rs: i32 = repSign[vid];
    if (rv != vid || rs < 0) {
      let ve: i32 = dbExprVar(bp, rv);
      return dbExprNeg(bp, ve) if rs < 0 else ve;
    }
    return exprId;
  }
  if (e.kind == DB_EXPR_DER) {
    let inner: i32 = rewriteExprAliases(bp, e.left, repVar, repSign);
    let innerPtr: usize = dbExprPtr(bp, inner);
    if (innerPtr != 0) {
      let innerRec: DaeExprRec = innerPtr as DaeExprRec;
      if (innerRec.kind == DB_EXPR_NEG) {
        return dbExprNeg(bp, dbExprDer(bp, innerRec.left));
      }
    }
    (dbExprPtr(bp, exprId) as DaeExprRec).left = inner;
    return exprId;
  }
  if (e.kind == DB_EXPR_NEG) {
    let nl: i32 = rewriteExprAliases(bp, e.left, repVar, repSign);
    (dbExprPtr(bp, exprId) as DaeExprRec).left = nl;
    return exprId;
  }
  if (e.kind == DB_EXPR_BIN) {
    let nl: i32 = rewriteExprAliases(bp, e.left, repVar, repSign);
    let nr: i32 = rewriteExprAliases(bp, (dbExprPtr(bp, exprId) as DaeExprRec).right, repVar, repSign);
    let er: DaeExprRec = dbExprPtr(bp, exprId) as DaeExprRec;
    er.left = nl;
    er.right = nr;
    return exprId;
  }
  if (e.kind == DB_EXPR_CALL) {
    let fnId: i32 = e.data1;
    if ((fnId == DB_FN_PRE || fnId == DB_FN_PREVIOUS) && e.left >= 0) {
      let a0: i32 = rewriteExprAliases(bp, e.left, repVar, repSign);
      let a0Ptr: usize = dbExprPtr(bp, a0);
      if (a0Ptr != 0) {
        let a0Rec: DaeExprRec = a0Ptr as DaeExprRec;
        if (a0Rec.kind == DB_EXPR_NEG) {
          return dbExprNeg(bp, dbExprCall(bp, fnId, a0Rec.left, -1));
        }
      }
      (dbExprPtr(bp, exprId) as DaeExprRec).left = a0;
      return exprId;
    }
    let nl: i32 = rewriteExprAliases(bp, e.left, repVar, repSign) if e.left >= 0 else -1;
    let rOrig: i32 = (dbExprPtr(bp, exprId) as DaeExprRec).right;
    let nr: i32 = rewriteExprAliases(bp, rOrig, repVar, repSign) if rOrig >= 0 else -1;
    let er: DaeExprRec = dbExprPtr(bp, exprId) as DaeExprRec;
    er.left = nl;
    er.right = nr;
    return exprId;
  }
  if (e.kind == DB_EXPR_IF) {
    let nd: i32 = rewriteExprAliases(bp, e.data1, repVar, repSign) if e.data1 >= 0 else -1;
    let lOrig: i32 = (dbExprPtr(bp, exprId) as DaeExprRec).left;
    let nl: i32 = rewriteExprAliases(bp, lOrig, repVar, repSign) if lOrig >= 0 else -1;
    let rOrig: i32 = (dbExprPtr(bp, exprId) as DaeExprRec).right;
    let nr: i32 = rewriteExprAliases(bp, rOrig, repVar, repSign) if rOrig >= 0 else -1;
    let er: DaeExprRec = dbExprPtr(bp, exprId) as DaeExprRec;
    er.data1 = nd;
    er.left = nl;
    er.right = nr;
    return exprId;
  }
  return exprId;
}

// Eliminates simple `x = y` and `x = -y` alias equations among continuous variables.
export function dbEliminateAliases(bp: usize): i32 {
  let b: DaeBuilder = bp as DaeBuilder;
  let n: i32 = b.varCount;
  if (n <= 0) return 0;

  let repVar: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  let repSign: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  let isDerVar: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  let isWhenTarget: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  for (let i: i32 = 0; i < n; i += 1) {
    repVar[i] = i;
    repSign[i] = 1;
    isDerVar[i] = 0;
    isWhenTarget[i] = 0;
  }

  for (let i: i32 = 0; i < b.eqCount; i += 1) {
    let eq: DaeEqRec = dbEqPtr(bp, i) as DaeEqRec;
    if (eq.kind == DB_EQ_REMOVED) continue;
    markProtectedAliasVars(bp, eq.lhs, isDerVar, isWhenTarget);
    markProtectedAliasVars(bp, eq.rhs, isDerVar, isWhenTarget);
    if (eq.kind == DB_EQ_WHEN && eq.rhs >= 0) {
      let rp: usize = dbExprPtr(bp, eq.rhs);
      if (rp != 0) {
        let re: DaeExprRec = rp as DaeExprRec;
        if (re.kind == DB_EXPR_BIN && re.op == DB_OP_EQ && re.left >= 0) {
          let veP: usize = dbExprPtr(bp, re.left);
          if (veP != 0) {
            let ve: DaeExprRec = veP as DaeExprRec;
            if (ve.kind == DB_EXPR_VAR && ve.data1 >= 0) {
              isWhenTarget[ve.data1] = 1;
            }
          }
        }
      }
    }
  }

  let eliminated: i32 = 0;
  for (let i: i32 = 0; i < b.eqCount; i += 1) {
    let eq: DaeEqRec = dbEqPtr(bp, i) as DaeEqRec;
    if (eq.kind != DB_EQ_SIMPLE || eq.isInitial != 0) continue;
    let le: DaeExprRec = dbExprPtr(bp, eq.lhs) as DaeExprRec;
    let re: DaeExprRec = dbExprPtr(bp, eq.rhs) as DaeExprRec;

    let vA: i32 = -1;
    let sA: i32 = 1;
    if (le.kind == DB_EXPR_VAR) vA = le.data1;
    else if (le.kind == DB_EXPR_NEG && (dbExprPtr(bp, le.left) as DaeExprRec).kind == DB_EXPR_VAR) {
      vA = (dbExprPtr(bp, le.left) as DaeExprRec).data1;
      sA = -1;
    }

    let vB: i32 = -1;
    let sB: i32 = 1;
    if (re.kind == DB_EXPR_VAR) vB = re.data1;
    else if (re.kind == DB_EXPR_NEG && (dbExprPtr(bp, re.left) as DaeExprRec).kind == DB_EXPR_VAR) {
      vB = (dbExprPtr(bp, re.left) as DaeExprRec).data1;
      sB = -1;
    }

    if (vA < 0 || vB < 0) continue;
    if (dbVarShape(bp, vA) != 0 || dbVarShape(bp, vB) != 0) continue;
    let vaRec: DaeVarRec = dbVarPtr(bp, vA) as DaeVarRec;
    let vbRec: DaeVarRec = dbVarPtr(bp, vB) as DaeVarRec;
    if (vaRec.variability != DAE_VAR_CONTINUOUS || vbRec.variability != DAE_VAR_CONTINUOUS) continue;

    // Resolve current representatives
    let rA: i32 = vA;
    let signA: i32 = sA;
    while (repVar[rA] != rA) {
      signA *= repSign[rA];
      rA = repVar[rA];
    }
    let rB: i32 = vB;
    let signB: i32 = sB;
    while (repVar[rB] != rB) {
      signB *= repSign[rB];
      rB = repVar[rB];
    }

    if (rA == rB) {
      if (signA == signB) {
        eq.kind = DB_EQ_REMOVED;
      }
      continue;
    }

    let relSign: i32 = signA * signB;
    let raRec: DaeVarRec = dbVarPtr(bp, rA) as DaeVarRec;
    let rbRec: DaeVarRec = dbVarPtr(bp, rB) as DaeVarRec;

    // Choose canonical representative:
    // 1) reinit/when target, 2) state variable (appears in der()), 3) non-zero startVal, 4) lower index.
    let keepA: bool = rA < rB;
    if (isWhenTarget[rA] != isWhenTarget[rB]) {
      keepA = isWhenTarget[rA] != 0;
    } else if (isDerVar[rA] != isDerVar[rB]) {
      keepA = isDerVar[rA] != 0;
    } else if ((raRec.startVal != 0.0) != (rbRec.startVal != 0.0)) {
      keepA = raRec.startVal != 0.0;
    }

    let keep: i32 = rA if keepA else rB;
    let drop: i32 = rB if keepA else rA;
    if (relSign < 0 && isWhenTarget[drop] != 0) continue;

    let keepRec: DaeVarRec = dbVarPtr(bp, keep) as DaeVarRec;
    let dropRec: DaeVarRec = dbVarPtr(bp, drop) as DaeVarRec;
    if (keepRec.startVal == 0.0 && dropRec.startVal != 0.0) {
      keepRec.startVal = -dropRec.startVal if relSign < 0 else dropRec.startVal;
    }

    repVar[drop] = keep;
    repSign[drop] = relSign;
    dropRec.removed = 1;
    eq.kind = DB_EQ_REMOVED;
    eliminated += 1;
  }

  if (eliminated > 0) {
    // Path-compress representatives
    for (let i: i32 = 0; i < n; i += 1) {
      let r: i32 = i;
      let s: i32 = 1;
      while (repVar[r] != r) {
        s *= repSign[r];
        r = repVar[r];
      }
      repVar[i] = r;
      repSign[i] = s;
    }
    for (let i: i32 = 0; i < n; i += 1) {
      let v: DaeVarRec = dbVarPtr(bp, i) as DaeVarRec;
      if (v.removed == 0 && v.bindExpr >= 0) {
        v.bindExpr = rewriteExprAliases(bp, v.bindExpr, repVar, repSign);
      }
    }
    for (let i: i32 = 0; i < b.eqCount; i += 1) {
      let eq: DaeEqRec = dbEqPtr(bp, i) as DaeEqRec;
      if (eq.kind == DB_EQ_REMOVED) continue;
      eq.lhs = rewriteExprAliases(bp, eq.lhs, repVar, repSign);
      eq.rhs = rewriteExprAliases(bp, eq.rhs, repVar, repSign);
    }
  }
  return eliminated;
}

export function dbSimplify(bp: usize): void {
  dbFoldConstants(bp);
  dbEliminateAliases(bp);
  dbFoldConstants(bp);
}

export enum SimplifyPass {
  FoldConstants = 1,
  EliminateAliases = 2,
  Full = 3,
}

export struct DaeSimplifier {
  daePtr: usize;
  lastEliminated: i32;

  create(daePtr: usize): ptr<DaeSimplifier> {
    let sp: usize = stdAlloc(sizeof(DaeSimplifier));
    let s: ptr<DaeSimplifier> = sp as ptr<DaeSimplifier>;
    s.daePtr = daePtr;
    s.lastEliminated = 0;
    return s;
  }

  fromBuilder(b: ptr<DaeBuilder>): ptr<DaeSimplifier> {
    return DaeSimplifier.create(b as usize);
  }

  foldExpr(exprId: i32): i32 {
    return dbFoldExpr(this.daePtr, exprId);
  }

  foldConstants(): void {
    dbFoldConstants(this.daePtr);
  }

  eliminateAliases(): i32 {
    let n: i32 = dbEliminateAliases(this.daePtr);
    this.lastEliminated = n;
    return n;
  }

  simplify(): i32 {
    dbFoldConstants(this.daePtr);
    let n: i32 = dbEliminateAliases(this.daePtr);
    this.lastEliminated = n;
    dbFoldConstants(this.daePtr);
    return n;
  }

  runPass(pass: SimplifyPass): i32 {
    switch (pass) {
      FoldConstants => {
        this.foldConstants();
        return 0;
      },
      EliminateAliases => {
        return this.eliminateAliases();
      },
      Full => {
        return this.simplify();
      },
      _ => {
        return 0;
      },
    }
  }
}
