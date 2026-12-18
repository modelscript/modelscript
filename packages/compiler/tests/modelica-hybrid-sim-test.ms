// SPDX-License-Identifier: AGPL-3.0-or-later
import { stdAlloc } from "../std/alloc/arena";
import { fabs } from "../std/math/elementary";
import { stdBufByte, stdBufDataPtr, stdBufLen, stdBufNew, stdBufStr } from "../std/text/buf";
import { dbExprBin, dbExprDer, dbExprReal, dbExprVar, DB_OP_SUB, daeBuilderToModel, daeFormatCsv } from "../std/dae/dae-builder";
import {
  daeActiveEqCount,
  daeActiveVarCount,
  daeCompletedSteps,
  daeFindVar,
  daeGetState,
  daeSolve,
  daeStructuralSimplify,
  daeStructuralSingularCount,
  daeTerminated,
} from "../std/dae/dae-model";
import { msDslSolveCsv } from "../std/dae/ms-dsl";
import {
  msConnect,
  msDiscreteVar,
  msEmitFmu,
  msEmitHil,
  msEq,
  msFlowVar,
  msModelDae,
  msModelNew,
  msParam,
  msPort,
  msPortPin,
  msPre,
  msSample,
  msSolveCsv,
  msStreamVar,
  msVar,
  msWhen,
} from "../std/dae/ms-model";
import { moFlattenClass } from "../languages/modelica/flattener/flattener";
import { MO_ARRAY_SCALARIZE } from "../languages/modelica/flattener/state";
import { testFinish, testNew, testRun } from "../std/test/assert";

function cstrLen(p: usize): i32 {
  let n: i32 = 0;
  while (load<u8>(p + (n as usize)) != (0u8)) n += 1;
  return n;
}

function containsSub(hayPtr: usize, hayLen: i32, needlePtr: usize, needleLen: i32): bool {
  if (needleLen <= 0 || hayLen < needleLen) return false;
  for (let i: i32 = 0; i <= hayLen - needleLen; i += 1) {
    let ok: bool = true;
    for (let j: i32 = 0; j < needleLen; j += 1) {
      if (load<u8>(hayPtr + ((i + j) as usize)) != load<u8>(needlePtr + (j as usize))) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

export function test_bouncing_ball_reinit_and_csv(): i32 {
  let moPtr: usize = "
    model BouncingBall
      parameter Real e = 0.7;
      parameter Real g = 9.81;
      Real h(start = 1.0);
      Real v(start = 0.0);
      discrete Integer bounces(start = 0);
    equation
      der(h) = v;
      der(v) = -g;
      when h < 0.0 then
        reinit(v, -e * pre(v));
        bounces = pre(bounces) + 1;
      end when;
    end BouncingBall;
  " as usize;
  let bp: usize = moFlattenClass(moPtr, cstrLen(moPtr), "BouncingBall" as usize, 12, MO_ARRAY_SCALARIZE);
  let mPtr: usize = daeBuilderToModel(bp);
  daeStructuralSimplify(mPtr);
  let outS: ptr<f64> = stdAlloc(120 * 16 * 8) as ptr<f64>;
  let rc: i32 = daeSolve(mPtr, 0.8, 80, outS);
  if (rc <= 0) return 1;

  let vh: i32 = daeFindVar(mPtr, "h" as usize, 1);
  let vb: i32 = daeFindVar(mPtr, "bounces" as usize, 7);
  if (vh < 0 || vb < 0) return 2;
  // Impact occurs around t = sqrt(2/9.81) ~= 0.4515 s -> by t = 0.8 s, at least 1 bounce happened and ball rebounded (h > 0)
  if (fabs(daeGetState(mPtr, vb) - 1.0) > 1e-6) return 3;
  if (daeGetState(mPtr, vh) <= 0.0) return 4;

  let csvB: usize = daeFormatCsv(bp, mPtr, outS, 80, 0.01);
  let csvP: usize = stdBufDataPtr(csvB);
  let csvL: i32 = stdBufLen(csvB);
  if (csvL < 50 || !containsSub(csvP, csvL, "time," as usize, 5)) return 5;
  return 0;
}

export function test_index3_pendulum_pantelides(): i32 {
  let moPtr: usize = "
    model Pendulum
      parameter Real m = 1.0;
      parameter Real g = 9.81;
      parameter Real L = 1.0;
      Real x(start = 0.6);
      Real y(start = -0.8);
      Real vx(start = 0.0);
      Real vy(start = 0.0);
      Real lam(start = 0.0);
    equation
      der(x) = vx;
      der(y) = vy;
      m * der(vx) = lam * x;
      m * der(vy) = lam * y - m * g;
      x * x + y * y = L * L;
    end Pendulum;
  " as usize;
  let bp: usize = moFlattenClass(moPtr, cstrLen(moPtr), "Pendulum" as usize, 8, MO_ARRAY_SCALARIZE);
  let mPtr: usize = daeBuilderToModel(bp);
  daeStructuralSimplify(mPtr);
  if (daeStructuralSingularCount(mPtr) != 0) return 1;
  if (daeActiveVarCount(mPtr) != daeActiveEqCount(mPtr) || daeActiveVarCount(mPtr) <= 0) return 2;

  let outS: ptr<f64> = stdAlloc(64 * 16 * 8) as ptr<f64>;
  let rc: i32 = daeSolve(mPtr, 0.25, 25, outS);
  if (rc <= 0) return 3;
  let ix: i32 = daeFindVar(mPtr, "x" as usize, 1);
  let iy: i32 = daeFindVar(mPtr, "y" as usize, 1);
  let xv: f64 = daeGetState(mPtr, ix);
  let yv: f64 = daeGetState(mPtr, iy);
  if (fabs(xv * xv + yv * yv - 1.0) > 5e-3) return 4;
  return 0;
}

export function test_hybrid_sample_clock_and_terminate(): i32 {
  let moBuf: usize = stdBufNew(512);
  stdBufStr(moBuf, "
    model HybridTerminate
      Real x(start = 0.0);
      discrete Integer ticks(start = 0);
    equation
      der(x) = 1.0;
      when sample(0.0, 0.2) then
        ticks = pre(ticks) + 1;
      end when;
      when x > 0.55 then
        terminate(" as ptr<u8>);
  stdBufByte(moBuf, 34);
  stdBufStr(moBuf, "reached target" as ptr<u8>);
  stdBufByte(moBuf, 34);
  stdBufStr(moBuf, ");
      end when;
    end HybridTerminate;
  " as ptr<u8>);
  let bp: usize = moFlattenClass(stdBufDataPtr(moBuf), stdBufLen(moBuf), "HybridTerminate" as usize, 15, MO_ARRAY_SCALARIZE);
  let mPtr: usize = daeBuilderToModel(bp);
  daeStructuralSimplify(mPtr);
  let outS: ptr<f64> = stdAlloc(120 * 8 * 8) as ptr<f64>;
  let rc: i32 = daeSolve(mPtr, 1.0, 50, outS);
  if (rc <= 0) return 1;
  if (daeTerminated(mPtr) != 1) return 2;
  if (daeCompletedSteps(mPtr) >= 50) return 3;
  let vt: i32 = daeFindVar(mPtr, "ticks" as usize, 5);
  if (vt < 0 || daeGetState(mPtr, vt) < 2.0) return 4;
  return 0;
}

export function test_native_ms_model_and_ms_dsl_parity(): i32 {
  // 1. Native MsModel API (stream ports + when/reinit + CSV + FMU + HIL)
  let mm: usize = msModelNew("NativeHybrid" as usize, 12);
  let bp: usize = msModelDae(mm);
  let vx: i32 = msVar(mm, "x" as usize, 1, 0.0);
  let vcnt: i32 = msDiscreteVar(mm, "cnt" as usize, 3, 0.0);
  let _vp: i32 = msParam(mm, "c0" as usize, 2, 1.0);
  let vs: i32 = msStreamVar(mm, "h_out" as usize, 5, 100.0);
  let _vf: i32 = msFlowVar(mm, "m_flow" as usize, 6, 0.5);

  // Build simple square network with flow+potential connect + msSample
  let p1: i32 = msPort(mm);
  let p2: i32 = msPort(mm);
  let v1p: i32 = msVar(mm, "p1v" as usize, 3, 1.0);
  let v2p: i32 = msVar(mm, "p2v" as usize, 3, 1.0);
  let i1f: i32 = msFlowVar(mm, "i1f" as usize, 3, 0.5);
  let i2f: i32 = msFlowVar(mm, "i2f" as usize, 3, -0.5);
  msPortPin(mm, p1, 0, v1p);
  msPortPin(mm, p1, 1, i1f);
  msPortPin(mm, p2, 0, v2p);
  msPortPin(mm, p2, 1, i2f);
  msConnect(mm, p1, p2);

  msEq(mm, dbExprVar(bp, vs), dbExprReal(bp, 250.0));
  msEq(mm, dbExprVar(bp, v1p), dbExprReal(bp, 5.0));
  msEq(mm, dbExprVar(bp, i1f), dbExprVar(bp, _vf));
  msEq(mm, dbExprVar(bp, _vf), dbExprReal(bp, 0.5));

  let condSamp: i32 = msSample(mm, dbExprReal(bp, 0.1), dbExprReal(bp, 0.2));
  msWhen(mm, condSamp, vcnt, dbExprBin(bp, 1, msPre(mm, vcnt), dbExprReal(bp, 1.0))); // DB_OP_ADD = 1
  msEq(mm, dbExprDer(bp, dbExprVar(bp, vx)), dbExprReal(bp, 2.0));

  let csvB: usize = msSolveCsv(mm, 0.5, 10);
  if (csvB == 0 || !containsSub(stdBufDataPtr(csvB), stdBufLen(csvB), "time,x" as usize, 6)) return 1;
  let fmuB: usize = msEmitFmu(mm, "" as usize, 0);
  let hilB: usize = msEmitHil(mm);
  if (!containsSub(stdBufDataPtr(fmuB), stdBufLen(fmuB), "fmiModelDescription" as usize, 19)) return 2;
  if (!containsSub(stdBufDataPtr(hilB), stdBufLen(hilB), "hil_step" as usize, 8)) return 3;

  // 2. Native msDslSolveCsv with hybrid `when` equation
  let msSrc: usize = "
    model RampStop
      Real x = 0.0;
      discrete Integer hits = 0;
    equation
      der(x) = 2.0;
      when x > 0.5 then
        hits = pre(hits) + 1;
      end when;
    end RampStop;
  " as usize;
  let dslCsv: usize = msDslSolveCsv(msSrc, cstrLen(msSrc), "RampStop" as usize, 8, 0, 0, 0.5, 20);
  if (dslCsv == 0 || !containsSub(stdBufDataPtr(dslCsv), stdBufLen(dslCsv), "time,x" as usize, 6)) return 4;
  return 0;
}

export function main(): i32 {
  let t: usize = testNew("modelica-hybrid-sim" as usize, 19);
  testRun(t, test_bouncing_ball_reinit_and_csv(), "bouncing_ball_reinit_csv" as usize, 24);
  testRun(t, test_index3_pendulum_pantelides(), "index3_pendulum_pantelides" as usize, 26);
  testRun(t, test_hybrid_sample_clock_and_terminate(), "hybrid_sample_terminate" as usize, 23);
  testRun(t, test_native_ms_model_and_ms_dsl_parity(), "native_ms_model_parity" as usize, 22);
  return testFinish(t);
}
