// SPDX-License-Identifier: AGPL-3.0-or-later
import { stdAlloc } from "../std/alloc/arena";
import { fabs } from "../std/math/elementary";
import { DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DAE_VAR_PARAM, DAE_VFLAG_EVALUATE } from "../std/dae/dae-model";
import {
  DAE_CAUS_LOCAL,
  DAE_VFLAG_NONE,
  DB_EQ_SIMPLE,
  DB_OP_ADD,
  DB_OP_MUL,
  DB_OP_POW,
  daeBuilderNew,
  dbAddEq,
  dbAddVar,
  dbExprBin,
  dbExprInt,
  dbExprReal,
  dbExprVar,
  dbSetVarBind,
  dbVarPtr,
  DaeVarRec,
} from "../std/dae/dae-builder";
import { dbEvalAndPropagateParams, dbEvalExpr } from "../std/dae/const-eval";
import { dbDiffExpr, dbDiffTime } from "../std/dae/diff";
import { dbAddArrayVar, dbExpandForEq } from "../std/dae/scalarize";
import { dbSolveInitial } from "../std/dae/init";
import { daeTable1DEval, daeTable1DNew, daeTable2DEval, daeTable2DNew } from "../std/dae/tables";
import {
  ddeHistoryDelay,
  ddeHistoryNew,
  ddeHistoryPush,
  trbdf2StepSimple,
  tsit5BeginStep,
  tsit5NextEval,
  Tsit5Stepper,
} from "../std/numeric/ode/solvers-extra";
import { testFinish, testNew, testRun } from "../std/test/assert";
import { gmresSolveCsr } from "../std/linalg/krylov";

export function test_const_eval_diff_scalarize(): i32 {
  let bp: usize = daeBuilderNew("ExtraTest" as usize, 9);
  let pA: i32 = dbAddVar(bp, "a" as usize, 1, DAE_TYPE_REAL, DAE_VAR_PARAM, DAE_CAUS_LOCAL, DAE_VFLAG_EVALUATE, 3.0);
  let pB: i32 = dbAddVar(bp, "b" as usize, 1, DAE_TYPE_REAL, DAE_VAR_PARAM, DAE_CAUS_LOCAL, DAE_VFLAG_NONE, 4.0);
  dbSetVarBind(bp, pB, dbExprBin(bp, DB_OP_ADD, dbExprVar(bp, pA), dbExprReal(bp, 2.0)));

  let okBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let val: f64 = dbEvalExpr(bp, dbExprVar(bp, pB), okBox);
  if (okBox[0] == 0 || fabs(val - 5.0) > 1e-9) return 1;

  let x: i32 = dbAddVar(bp, "x" as usize, 1, DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DAE_CAUS_LOCAL, DAE_VFLAG_NONE, 2.0);
  // expr = x^3, d/dx = 3 * x^2
  let x3: i32 = dbExprBin(bp, DB_OP_POW, dbExprVar(bp, x), dbExprReal(bp, 3.0));
  let dx3: i32 = dbDiffExpr(bp, x3, x);
  let dtX3: i32 = dbDiffTime(bp, dbExprBin(bp, DB_OP_MUL, dbExprVar(bp, x), dbExprVar(bp, x)));
  if (dx3 < 0 || dtX3 < 0) return 2;

  // Array & for-equation scalarization
  let baseArr: i32 = dbAddArrayVar(bp, "u" as usize, 1, 3, DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DAE_CAUS_LOCAL, DAE_VFLAG_NONE, 0.0);
  if (baseArr < 0) return 3;
  let loopIdx: i32 = dbAddVar(bp, "i" as usize, 1, DAE_TYPE_REAL, DAE_VAR_PARAM, DAE_CAUS_LOCAL, DAE_VFLAG_NONE, 1.0);
  let added: i32 = dbExpandForEq(bp, loopIdx, 1, 1, 3, dbExprVar(bp, baseArr), dbExprVar(bp, loopIdx), 0);
  if (added != 3) return 4;

  let propCnt: i32 = dbEvalAndPropagateParams(bp);
  if (propCnt < 1) return 5;
  return 0;
}

export function test_init_and_tables(): i32 {
  let bp: usize = daeBuilderNew("InitTest" as usize, 8);
  let x: i32 = dbAddVar(bp, "x" as usize, 1, DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DAE_CAUS_LOCAL, DAE_VFLAG_NONE, 2.0);
  let y: i32 = dbAddVar(bp, "y" as usize, 1, DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DAE_CAUS_LOCAL, DAE_VFLAG_NONE, 1.0);
  // x^2 = 9.0, x + y = 7.0 -> x = 3.0, y = 4.0
  dbAddEq(bp, DB_EQ_SIMPLE, dbExprBin(bp, DB_OP_MUL, dbExprVar(bp, x), dbExprVar(bp, x)), dbExprReal(bp, 9.0), 1);
  dbAddEq(bp, DB_EQ_SIMPLE, dbExprBin(bp, DB_OP_ADD, dbExprVar(bp, x), dbExprVar(bp, y)), dbExprReal(bp, 7.0), 1);
  let solved: i32 = dbSolveInitial(bp, 20, 1e-10);
  if (solved != 2) return 1;
  let xv: f64 = ((dbVarPtr(bp, x)) as DaeVarRec).startVal;
  let yv: f64 = ((dbVarPtr(bp, y)) as DaeVarRec).startVal;
  if (fabs(xv - 3.0) > 1e-6 || fabs(yv - 4.0) > 1e-6) return 2;

  // CombiTable1D: (0, 0), (1, 10), (2, 20)
  let t1Data: ptr<f64> = stdAlloc(6 * 8) as ptr<f64>;
  t1Data[0] = 0.0; t1Data[1] = 0.0;
  t1Data[2] = 1.0; t1Data[3] = 10.0;
  t1Data[4] = 2.0; t1Data[5] = 20.0;
  let t1: usize = daeTable1DNew(3, 2, t1Data);
  if (fabs(daeTable1DEval(t1, 1, 1.5) - 15.0) > 1e-9) return 3;

  // CombiTable2D: 2x2 grid z = x + 10*y
  let xs: ptr<f64> = stdAlloc(16) as ptr<f64>;
  let ys: ptr<f64> = stdAlloc(16) as ptr<f64>;
  let zs: ptr<f64> = stdAlloc(32) as ptr<f64>;
  xs[0] = 0.0; xs[1] = 1.0;
  ys[0] = 0.0; ys[1] = 1.0;
  zs[0] = 0.0; zs[1] = 10.0; zs[2] = 1.0; zs[3] = 11.0;
  let t2: usize = daeTable2DNew(2, 2, xs, ys, zs);
  if (fabs(daeTable2DEval(t2, 0.5, 0.5) - 5.5) > 1e-9) return 4;
  return 0;
}

export function test_solvers_and_krylov(): i32 {
  // Tsit5 on y' = -y, y(0) = 1.0, 10 steps to t = 1.0 -> e^-1 ~= 0.36787944
  let stPtr: usize = stdAlloc(sizeof(Tsit5Stepper));
  let st: Tsit5Stepper = (stPtr as Tsit5Stepper);
  let y: ptr<f64> = stdAlloc(8) as ptr<f64>;
  let work: ptr<f64> = stdAlloc(10 * 8) as ptr<f64>;
  y[0] = 1.0;
  let t: f64 = 0.0;
  let dt: f64 = 0.1;
  for (let step: i32 = 0; step < 10; step += 1) {
    tsit5BeginStep(st, 1, t, dt, y, work);
    while (tsit5NextEval(st, 1e-8, 1e-8)) {
      st.evalK[0] = -st.evalY[0];
    }
    t += dt;
  }
  if (fabs(y[0] - 0.36787944117) > 1e-5) return 1;

  // TR-BDF2 single step on y' = -1000*y, y(0) = 1.0, dt = 0.1
  let yNext: ptr<f64> = stdAlloc(8) as ptr<f64>;
  let fEval: ptr<f64> = stdAlloc(8) as ptr<f64>;
  let jMat: ptr<f64> = stdAlloc(8) as ptr<f64>;
  let piv: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let rhs: ptr<f64> = stdAlloc(8) as ptr<f64>;
  y[0] = 1.0;
  fEval[0] = -1000.0;
  jMat[0] = -1000.0;
  trbdf2StepSimple(1, 0.0, 0.1, y, yNext, fEval, jMat, piv, rhs);
  if (fabs(yNext[0]) > 2.5) return 2;

  // DDE history ring buffer
  let dde: usize = ddeHistoryNew(16, 1);
  y[0] = 0.0; ddeHistoryPush(dde, 0.0, y);
  y[0] = 10.0; ddeHistoryPush(dde, 1.0, y);
  if (fabs(ddeHistoryDelay(dde, 0, 0.25, -1.0) - 2.5) > 1e-9) return 3;

  // GMRES(3) on 3x3 CSR: diag(4, 5, 6), off-diag 1 -> [4 1 0; 0 5 1; 0 0 6] * [1, 2, 3]^T = [6, 13, 18]^T
  let rowPtr: ptr<i32> = stdAlloc(4 * 4) as ptr<i32>;
  let colIdx: ptr<i32> = stdAlloc(5 * 4) as ptr<i32>;
  let vals: ptr<f64> = stdAlloc(5 * 8) as ptr<f64>;
  let b: ptr<f64> = stdAlloc(3 * 8) as ptr<f64>;
  let x: ptr<f64> = stdAlloc(3 * 8) as ptr<f64>;
  rowPtr[0] = 0; rowPtr[1] = 2; rowPtr[2] = 4; rowPtr[3] = 5;
  colIdx[0] = 0; colIdx[1] = 1; colIdx[2] = 1; colIdx[3] = 2; colIdx[4] = 2;
  vals[0] = 4.0; vals[1] = 1.0; vals[2] = 5.0; vals[3] = 1.0; vals[4] = 6.0;
  b[0] = 6.0; b[1] = 13.0; b[2] = 18.0;
  x[0] = 0.0; x[1] = 0.0; x[2] = 0.0;
  let iters: i32 = gmresSolveCsr(3, rowPtr, colIdx, vals, b, x, 3, 20, 1e-10);
  if (iters <= 0 || fabs(x[0] - 1.0) > 1e-7 || fabs(x[1] - 2.0) > 1e-7 || fabs(x[2] - 3.0) > 1e-7) return 4;
  return 0;
}

export function main(): i32 {
  let t: usize = testNew("dae-extra" as usize, 9);
  testRun(t, test_const_eval_diff_scalarize(), "const_eval_diff_scalarize" as usize, 25);
  testRun(t, test_init_and_tables(), "init_and_tables" as usize, 15);
  testRun(t, test_solvers_and_krylov(), "solvers_and_krylov" as usize, 18);
  return testFinish(t);
}
