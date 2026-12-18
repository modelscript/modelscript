// SPDX-License-Identifier: AGPL-3.0-or-later
// Consistent Initialization Solver for DaeBuilder (`initial equation` + `fixed=true` starts).

import { stdAlloc } from "../alloc/arena";
import { luFactorF64, luSolveF64 } from "../linalg/linalg";
import { fabs, powF64 } from "../math/elementary";
import { DAE_VAR_CONTINUOUS } from "./dae-model";
import {
  DB_EQ_REMOVED,
  DB_EXPR_BIN,
  DB_EXPR_DER,
  DB_EXPR_INT,
  DB_EXPR_NEG,
  DB_EXPR_REAL,
  DB_EXPR_VAR,
  DB_OP_ADD,
  DB_OP_DIV,
  DB_OP_MUL,
  DB_OP_POW,
  DB_OP_SUB,
  dbEqPtr,
  dbExprPtr,
  dbVarPtr,
  DaeBuilder,
  DaeEqRec,
  DaeExprRec,
  DaeVarRec,
} from "./dae-builder";

function evalWithVec(bp: usize, exprId: i32, xVec: ptr<f64>, varToIdx: ptr<i32>): f64 {
  let ep: usize = dbExprPtr(bp, exprId);
  if (ep == 0) return 0.0;
  let e: DaeExprRec = ep as DaeExprRec;
  if (e.kind == DB_EXPR_REAL || e.kind == DB_EXPR_INT) return e.realVal;
  if (e.kind == DB_EXPR_VAR) {
    let idx: i32 = varToIdx[e.data1];
    if (idx >= 0) return xVec[idx];
    let vp: usize = dbVarPtr(bp, e.data1);
    return (vp as DaeVarRec).startVal if vp != 0 else 0.0;
  }
  if (e.kind == DB_EXPR_DER) return 0.0;
  if (e.kind == DB_EXPR_NEG) return -evalWithVec(bp, e.left, xVec, varToIdx);
  if (e.kind == DB_EXPR_BIN) {
    let l: f64 = evalWithVec(bp, e.left, xVec, varToIdx);
    let r: f64 = evalWithVec(bp, e.right, xVec, varToIdx);
    if (e.op == DB_OP_ADD) return l + r;
    if (e.op == DB_OP_SUB) return l - r;
    if (e.op == DB_OP_MUL) return l * r;
    if (e.op == DB_OP_DIV) return l / r if r != 0.0 else 0.0;
    if (e.op == DB_OP_POW) return powF64(l, r);
  }
  return 0.0;
}

// Solves square initial equation system via finite-difference Newton-Raphson and updates startVal.
export function dbSolveInitial(bp: usize, maxIter: i32, tol: f64): i32 {
  let b: DaeBuilder = bp as DaeBuilder;
  if (b.varCount <= 0) return 0;

  let varToIdx: ptr<i32> = stdAlloc(b.varCount * 4) as ptr<i32>;
  let idxToVar: ptr<i32> = stdAlloc(b.varCount * 4) as ptr<i32>;
  let n: i32 = 0;
  for (let i: i32 = 0; i < b.varCount; i += 1) {
    let v: DaeVarRec = dbVarPtr(bp, i) as DaeVarRec;
    if (v.removed == 0 && v.variability == DAE_VAR_CONTINUOUS) {
      varToIdx[i] = n;
      idxToVar[n] = i;
      n += 1;
    } else {
      varToIdx[i] = -1;
    }
  }

  let initEqIds: ptr<i32> = stdAlloc((b.eqCount if b.eqCount > 0 else 1) * 4) as ptr<i32>;
  let m: i32 = 0;
  for (let i: i32 = 0; i < b.eqCount; i += 1) {
    let eq: DaeEqRec = dbEqPtr(bp, i) as DaeEqRec;
    if (eq.kind != DB_EQ_REMOVED && eq.isInitial != 0) {
      initEqIds[m] = i;
      m += 1;
    }
  }
  if (m == 0 || m != n) return 0 if m == 0 else -1;

  let x: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;
  let f: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;
  let dx: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;
  let jMat: ptr<f64> = stdAlloc(n * n * 8) as ptr<f64>;
  let piv: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  for (let i: i32 = 0; i < n; i += 1) {
    x[i] = (dbVarPtr(bp, idxToVar[i]) as DaeVarRec).startVal;
  }

  for (let it: i32 = 0; it < maxIter; it += 1) {
    let maxRes: f64 = 0.0;
    for (let r: i32 = 0; r < n; r += 1) {
      let eq: DaeEqRec = dbEqPtr(bp, initEqIds[r]) as DaeEqRec;
      let res: f64 = evalWithVec(bp, eq.lhs, x, varToIdx) - evalWithVec(bp, eq.rhs, x, varToIdx);
      f[r] = -res;
      let ar: f64 = fabs(res);
      if (ar > maxRes) maxRes = ar;
    }
    if (maxRes <= tol) break;

    for (let c: i32 = 0; c < n; c += 1) {
      let orig: f64 = x[c];
      let h: f64 = 1e-7 * (1.0 + fabs(orig));
      x[c] = orig + h;
      for (let r: i32 = 0; r < n; r += 1) {
        let eq: DaeEqRec = dbEqPtr(bp, initEqIds[r]) as DaeEqRec;
        let resP: f64 = evalWithVec(bp, eq.lhs, x, varToIdx) - evalWithVec(bp, eq.rhs, x, varToIdx);
        jMat[r * n + c] = (resP + f[r]) / h;
      }
      x[c] = orig;
    }

    if (!luFactorF64(n, jMat, piv)) return -2;
    luSolveF64(n, jMat, piv, f, dx);
    for (let i: i32 = 0; i < n; i += 1) x[i] += dx[i];
  }

  for (let i: i32 = 0; i < n; i += 1) {
    (dbVarPtr(bp, idxToVar[i]) as DaeVarRec).startVal = x[i];
  }
  return n;
}

export enum InitStatus {
  Empty = 0,
  Converged = 1,
  NonSquare = -1,
  SingularJacobian = -2,
}

export struct InitSolver {
  daePtr: usize;
  maxIter: i32;
  tol: f64;
  lastSolvedVars: i32;
  lastStatus: i32;

  create(daePtr: usize, maxIter: i32, tol: f64): ptr<InitSolver> {
    let p: usize = stdAlloc(sizeof(InitSolver));
    let s: ptr<InitSolver> = p as ptr<InitSolver>;
    s.daePtr = daePtr;
    s.maxIter = maxIter if maxIter > 0 else 50;
    s.tol = tol if tol > 0.0 else 1e-9;
    s.lastSolvedVars = 0;
    s.lastStatus = 0;
    return s;
  }

  fromBuilder(b: ptr<DaeBuilder>, maxIter: i32, tol: f64): ptr<InitSolver> {
    return InitSolver.create(b as usize, maxIter, tol);
  }

  solve(): InitStatus {
    let rc: i32 = dbSolveInitial(this.daePtr, this.maxIter, this.tol);
    if (rc == 0) {
      this.lastSolvedVars = 0;
      this.lastStatus = 0;
      return InitStatus.Empty;
    }
    if (rc == -1) {
      this.lastSolvedVars = 0;
      this.lastStatus = -1;
      return InitStatus.NonSquare;
    }
    if (rc == -2) {
      this.lastSolvedVars = 0;
      this.lastStatus = -2;
      return InitStatus.SingularJacobian;
    }
    this.lastSolvedVars = rc;
    this.lastStatus = 1;
    return InitStatus.Converged;
  }

  solvedCount(): i32 {
    if ((this as usize) == 0) return 0;
    return this.lastSolvedVars;
  }
}
