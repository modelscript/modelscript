// SPDX-License-Identifier: AGPL-3.0-or-later
import { stdAlloc } from "../std/alloc/arena";
import { fabs } from "../std/math/elementary";
import { DAE_TYPE_REAL, DAE_VAR_CONTINUOUS } from "../std/dae/dae-model";
import {
  DAE_CAUS_LOCAL,
  DAE_VFLAG_NONE,
  DB_OP_ADD,
  daeBuilderNew,
  dbAddVar,
  dbExprBin,
  dbExprVar,
} from "../std/dae/dae-builder";
import {
  stmtAppend,
  stmtAssign,
  stmtBlock,
  stmtEngineNew,
  stmtExec,
  stmtFor,
  stmtGetVar,
  stmtReturn,
  stmtSetVar,
} from "../std/dae/eval-fn";
import { hc4RevAdd, hc4RevSqr, Interval, ivSet } from "../std/verify/hc4";
import { stlAlways, stlEventually, stlLt } from "../std/verify/stl";
import { rodas4pLinearStep } from "../std/numeric/ode/radau";
import { galerkinReduceDense, podComputeBasis, podProject, podReconstruct } from "../std/dae/mor";
import { ukfGenerateSigmas, ukfMeasurementUpdate, ukfNew, UkfState } from "../std/domain/twin/twin";
import { uqMeanVar, uqSobolFirstOrder } from "../std/domain/uq/uq";
import { unitLookup } from "../std/units/units";
import { buckinghamPiGroups } from "../std/units/buckingham";

export function test_eval_hc4_stl(): i32 {
  // 1. StmtEngine: sum = 0; for i in 1:1:5 { sum = sum + i; } return sum; -> 15.0
  let bp: usize = daeBuilderNew("AlgTest" as usize, 7);
  let vSum: i32 = dbAddVar(bp, "s" as usize, 1, DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DAE_CAUS_LOCAL, DAE_VFLAG_NONE, 0.0);
  let vI: i32 = dbAddVar(bp, "i" as usize, 1, DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DAE_CAUS_LOCAL, DAE_VFLAG_NONE, 0.0);
  let eng: usize = stmtEngineNew(bp, 16);
  stmtSetVar(eng, vSum, 0.0);
  let loopBody: i32 = stmtAssign(eng, vSum, dbExprBin(bp, DB_OP_ADD, dbExprVar(bp, vSum), dbExprVar(bp, vI)));
  let forSt: i32 = stmtFor(eng, vI, 1, 1, 5, loopBody);
  let retSt: i32 = stmtReturn(eng, dbExprVar(bp, vSum));
  let blk: i32 = stmtBlock(eng);
  stmtAppend(eng, blk, forSt);
  stmtAppend(eng, blk, retSt);
  let res: f64 = stmtExec(eng, blk);
  if (fabs(res - 15.0) > 1e-9 || fabs(stmtGetVar(eng, vSum) - 15.0) > 1e-9) return 1;

  // 2. HC4 contractor: x in [0, 10], x^2 in [4, 9] -> x in [2, 3]
  let ix: Interval = ((stdAlloc(sizeof(Interval))) as Interval);
  let iy: Interval = ((stdAlloc(sizeof(Interval))) as Interval);
  let iz: Interval = ((stdAlloc(sizeof(Interval))) as Interval);
  ivSet(ix, 0.0, 10.0);
  ivSet(iz, 4.0, 9.0);
  if (!hc4RevSqr(ix, iz)) return 2;
  if (fabs(ix.lo - 2.0) > 1e-9 || fabs(ix.hi - 3.0) > 1e-9) return 3;
  ivSet(iy, 1.0, 5.0);
  ivSet(iz, 4.0, 5.0);
  if (!hc4RevAdd(ix, iy, iz)) return 4;

  // 3. STL monitor: G_[0, 2](x < 5.0) and F_[0, 2](x < 2.0)
  let tArr: ptr<f64> = stdAlloc(3 * 8) as ptr<f64>;
  let rArr: ptr<f64> = stdAlloc(3 * 8) as ptr<f64>;
  tArr[0] = 0.0; tArr[1] = 1.0; tArr[2] = 2.0;
  rArr[0] = stlLt(1.0, 5.0); rArr[1] = stlLt(4.0, 5.0); rArr[2] = stlLt(3.0, 5.0);
  if (fabs(stlAlways(tArr, rArr, 3, 0.0, 2.0) - 1.0) > 1e-9) return 5;
  if (fabs(stlEventually(tArr, rArr, 3, 0.0, 2.0) - 4.0) > 1e-9) return 6;
  return 0;
}

export function test_radau_mor_twin_uq_pi(): i32 {
  // 4. Rodas4P stiff step on y' = -1000*y, y(0) = 1.0, dt = 0.1
  let y: ptr<f64> = stdAlloc(8) as ptr<f64>;
  let yOut: ptr<f64> = stdAlloc(8) as ptr<f64>;
  let f0: ptr<f64> = stdAlloc(8) as ptr<f64>;
  let jMat: ptr<f64> = stdAlloc(8) as ptr<f64>;
  let luMat: ptr<f64> = stdAlloc(8) as ptr<f64>;
  let piv: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let work: ptr<f64> = stdAlloc(6 * 8) as ptr<f64>;
  y[0] = 1.0; f0[0] = -1000.0; jMat[0] = -1000.0;
  if (!rodas4pLinearStep(1, 0.1, y, yOut, f0, jMat, luMat, piv, work)) return 1;
  if (fabs(yOut[0]) > 2.0) return 2;

  // 5. POD / Galerkin MOR: rank-1 snapshots [1, 2; 2, 4] (n=2, m=2) -> r=1
  let snaps: ptr<f64> = stdAlloc(4 * 8) as ptr<f64>;
  let basis: ptr<f64> = stdAlloc(2 * 8) as ptr<f64>;
  let z: ptr<f64> = stdAlloc(8) as ptr<f64>;
  let xRec: ptr<f64> = stdAlloc(16) as ptr<f64>;
  snaps[0] = 1.0; snaps[1] = 2.0; snaps[2] = 2.0; snaps[3] = 4.0;
  if (!podComputeBasis(2, 2, snaps, 1, basis)) return 3;
  let xIn: ptr<f64> = stdAlloc(16) as ptr<f64>;
  xIn[0] = 3.0; xIn[1] = 6.0;
  podProject(2, 1, basis, xIn, z);
  podReconstruct(2, 1, basis, z, xRec);
  if (fabs(xRec[0] - 3.0) > 1e-6 || fabs(xRec[1] - 6.0) > 1e-6) return 4;
  let aFull: ptr<f64> = stdAlloc(4 * 8) as ptr<f64>;
  let aRed: ptr<f64> = stdAlloc(8) as ptr<f64>;
  aFull[0] = -1.0; aFull[1] = 0.0; aFull[2] = 0.0; aFull[3] = -1.0;
  galerkinReduceDense(2, 1, basis, aFull, aRed);
  if (fabs(aRed[0] + 1.0) > 1e-6) return 5;

  // 6. UKF Digital Twin (1D identity observation)
  let up: usize = ukfNew(1, 1, 0.5, 2.0, 0.0);
  let u: UkfState = (up as UkfState);
  u.xPtr[0] = 0.0;
  if (!ukfGenerateSigmas(up)) return 6;
  let ySig: ptr<f64> = stdAlloc(3 * 8) as ptr<f64>;
  ySig[0] = u.sigmaPtr[0]; ySig[1] = u.sigmaPtr[1]; ySig[2] = u.sigmaPtr[2];
  let yMeas: ptr<f64> = stdAlloc(8) as ptr<f64>;
  yMeas[0] = 2.0;
  if (!ukfMeasurementUpdate(up, u.sigmaPtr, ySig, yMeas)) return 7;
  if (u.xPtr[0] <= 1.5) return 8;

  // 7. UQ & Sobol Sensitivity
  let yA: ptr<f64> = stdAlloc(4 * 8) as ptr<f64>;
  let yB: ptr<f64> = stdAlloc(4 * 8) as ptr<f64>;
  let yAB: ptr<f64> = stdAlloc(4 * 8) as ptr<f64>;
  yA[0] = 1.0; yA[1] = 2.0; yA[2] = 3.0; yA[3] = 4.0;
  yB[0] = 4.0; yB[1] = 3.0; yB[2] = 2.0; yB[3] = 1.0;
  yAB[0] = 4.0; yAB[1] = 3.0; yAB[2] = 2.0; yAB[3] = 1.0;
  let meanP: ptr<f64> = stdAlloc(8) as ptr<f64>;
  let varP: ptr<f64> = stdAlloc(8) as ptr<f64>;
  uqMeanVar(yA, 4, meanP, varP);
  if (fabs(meanP[0] - 2.5) > 1e-9) return 9;
  let s1: f64 = uqSobolFirstOrder(yA, yB, yAB, 4);
  if (s1 < 0.99) return 10;

  // 8. Buckingham-Pi: (V [m/s], L [m], t [s]) -> 1 dimensionless Pi group: V*t/L
  let uPtrs: ptr<usize> = stdAlloc(3 * 8) as ptr<usize>;
  let piMat: ptr<f64> = stdAlloc(9 * 8) as ptr<f64>;
  uPtrs[0] = unitLookup("m/s" as usize, 3);
  uPtrs[1] = unitLookup("m" as usize, 1);
  uPtrs[2] = unitLookup("s" as usize, 1);
  let nPi: i32 = buckinghamPiGroups(uPtrs, 3, piMat);
  if (nPi != 1) return 11;
  return 0;
}
