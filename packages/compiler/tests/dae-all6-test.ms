// SPDX-License-Identifier: AGPL-3.0-or-later
import { stdAlloc } from "../std/alloc/arena";
import { fabs } from "../std/math/elementary";
import { stdBufDataPtr, stdBufLen } from "../std/text/buf";
import { DAE_TYPE_REAL, DAE_VAR_CONTINUOUS } from "../std/dae/dae-model";
import {
  DAE_CAUS_INPUT,
  DAE_CAUS_OUTPUT,
  DAE_VFLAG_NONE,
  DB_EQ_SIMPLE,
  daeBuilderNew,
  dbAddEq,
  dbAddVar,
  dbExprVar,
} from "../std/dae/dae-builder";
import { sparseColorCpr, sparseJacScatterColor } from "../std/dae/sparse-jac";
import { tearSccGreedy } from "../std/dae/tearing";
import { bdfNew, bdfStep } from "../std/numeric/ode/bdf";
import { daeEmitC99Hil } from "../std/dae/hil-codegen";
import { ctrlCbfSafetyFilter, ctrlFreqRespSiso, ctrlLqrDare } from "../std/control/synthesis";
import { sysidArxFit } from "../std/numeric/sysid";
import { testFinish, testNew, testRun } from "../std/test/assert";

export function test_sparse_jac_tearing_bdf(): i32 {
  // 1. CPR coloring on 4x4 diagonal + first-row dense CSR
  let rowPtr: ptr<i32> = stdAlloc(5 * 4) as ptr<i32>;
  let colIdx: ptr<i32> = stdAlloc(7 * 4) as ptr<i32>;
  let vals: ptr<f64> = stdAlloc(7 * 8) as ptr<f64>;
  let colors: ptr<i32> = stdAlloc(4 * 4) as ptr<i32>;
  rowPtr[0] = 0; rowPtr[1] = 4; rowPtr[2] = 5; rowPtr[3] = 6; rowPtr[4] = 7;
  colIdx[0] = 0; colIdx[1] = 1; colIdx[2] = 2; colIdx[3] = 3;
  colIdx[4] = 1; colIdx[5] = 2; colIdx[6] = 3;
  let nCols: i32 = sparseColorCpr(4, rowPtr, colIdx, colors);
  if (nCols != 4) return 1;
  let fBase: ptr<f64> = stdAlloc(4 * 8) as ptr<f64>;
  let fPert: ptr<f64> = stdAlloc(4 * 8) as ptr<f64>;
  fPert[0] = 0.01;
  sparseJacScatterColor(4, rowPtr, colIdx, vals, colors[0], colors, fBase, fPert, 100.0);
  if (fabs(vals[0] - 1.0) > 1e-9) return 2;

  // 2. Algebraic tearing on a 2x2 coupled cycle [1 1; 1 1] -> 1 tearing variable
  let inc: ptr<i32> = stdAlloc(4 * 4) as ptr<i32>;
  let isTear: ptr<i32> = stdAlloc(2 * 4) as ptr<i32>;
  let eqOrd: ptr<i32> = stdAlloc(2 * 4) as ptr<i32>;
  inc[0] = 1; inc[1] = 1; inc[2] = 1; inc[3] = 1;
  let nTear: i32 = tearSccGreedy(2, inc, isTear, eqOrd);
  if (nTear != 1) return 3;

  // 3. Adaptive BDF(1..3) on y' = -y, y(0) = 1.0, 20 steps of dt = 0.05 -> e^-1 ~= 0.367879
  let y0: ptr<f64> = stdAlloc(8) as ptr<f64>;
  let yOut: ptr<f64> = stdAlloc(8) as ptr<f64>;
  let f0: ptr<f64> = stdAlloc(8) as ptr<f64>;
  let jMat: ptr<f64> = stdAlloc(8) as ptr<f64>;
  y0[0] = 1.0; yOut[0] = 1.0; jMat[0] = -1.0;
  let bp: usize = bdfNew(1, y0);
  for (let s: i32 = 0; s < 20; s += 1) {
    f0[0] = -yOut[0];
    if (!bdfStep(bp, 0.05, 3, f0, jMat, yOut)) return 4;
  }
  if (fabs(yOut[0] - 0.36787944) > 0.03) return 5;
  return 0;
}

export function test_hil_control_sysid(): i32 {
  // 4. C99 HIL codegen
  let db: usize = daeBuilderNew("Plant" as usize, 5);
  let uV: i32 = dbAddVar(db, "u" as usize, 1, DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DAE_CAUS_INPUT, DAE_VFLAG_NONE, 0.0);
  let yV: i32 = dbAddVar(db, "y" as usize, 1, DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DAE_CAUS_OUTPUT, DAE_VFLAG_NONE, 0.0);
  dbAddEq(db, DB_EQ_SIMPLE, dbExprVar(db, yV), dbExprVar(db, uV), 0);
  let cBuf: usize = daeEmitC99Hil(db);
  if (stdBufLen(cBuf) < 100 || stdBufDataPtr(cBuf) == 0) return 1;

  // 5. Frequency response: G(s) = 1 / (s + 1) at omega = 1.0 -> |G| = 1/sqrt(2) ~= 0.7071
  let aMat: ptr<f64> = stdAlloc(8) as ptr<f64>;
  let bVec: ptr<f64> = stdAlloc(8) as ptr<f64>;
  let cVec: ptr<f64> = stdAlloc(8) as ptr<f64>;
  let magP: ptr<f64> = stdAlloc(8) as ptr<f64>;
  let phP: ptr<f64> = stdAlloc(8) as ptr<f64>;
  aMat[0] = -1.0; bVec[0] = 1.0; cVec[0] = 1.0;
  if (!ctrlFreqRespSiso(1, aMat, bVec, cVec, 0.0, 1.0, magP, phP)) return 2;
  if (fabs(magP[0] - 0.70710678) > 1e-6) return 3;

  // LQR DARE: A=1, B=1, Q=1, R=1 -> K ~= 0.618034
  let qMat: ptr<f64> = stdAlloc(8) as ptr<f64>;
  let rMat: ptr<f64> = stdAlloc(8) as ptr<f64>;
  let kOut: ptr<f64> = stdAlloc(8) as ptr<f64>;
  aMat[0] = 1.0; bVec[0] = 1.0; qMat[0] = 1.0; rMat[0] = 1.0;
  if (!ctrlLqrDare(1, 1, aMat, bVec, qMat, rMat, kOut, 40)) return 4;
  if (fabs(kOut[0] - 0.618033988) > 1e-5) return 5;

  // CBF safety filter: uNom = [2.0], lgH = [1.0], lfH = -3.0, alphaH = 0.0 -> uSafe = 3.0
  let uNom: ptr<f64> = stdAlloc(8) as ptr<f64>;
  let lgH: ptr<f64> = stdAlloc(8) as ptr<f64>;
  let uSafe: ptr<f64> = stdAlloc(8) as ptr<f64>;
  uNom[0] = 2.0; lgH[0] = 1.0;
  ctrlCbfSafetyFilter(1, uNom, -3.0, lgH, 0.0, uSafe);
  if (fabs(uSafe[0] - 3.0) > 1e-9) return 6;

  // 6. SysID ARX(1, 1): y[k] = 0.5*y[k-1] + 2.0*u[k-1] -> theta = [-0.5, 2.0]
  let uSig: ptr<f64> = stdAlloc(6 * 8) as ptr<f64>;
  let ySig: ptr<f64> = stdAlloc(6 * 8) as ptr<f64>;
  let theta: ptr<f64> = stdAlloc(2 * 8) as ptr<f64>;
  uSig[0] = 1.0; uSig[1] = 0.0; uSig[2] = 2.0; uSig[3] = 1.0; uSig[4] = 3.0; uSig[5] = 0.0;
  ySig[0] = 0.0;
  for (let k: i32 = 1; k < 6; k += 1) ySig[k] = 0.5 * ySig[k - 1] + 2.0 * uSig[k - 1];
  if (!sysidArxFit(uSig, ySig, 6, 1, 1, theta)) return 7;
  if (fabs(theta[0] + 0.5) > 1e-6 || fabs(theta[1] - 2.0) > 1e-6) return 8;
  return 0;
}

export function main(): i32 {
  let t: usize = testNew("dae-all6" as usize, 8);
  testRun(t, test_sparse_jac_tearing_bdf(), "sparse_jac_tearing_bdf" as usize, 22);
  testRun(t, test_hil_control_sysid(), "hil_control_sysid" as usize, 17);
  return testFinish(t);
}
