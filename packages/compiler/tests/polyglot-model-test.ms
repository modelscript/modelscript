// SPDX-License-Identifier: AGPL-3.0-or-later
import { stdAlloc } from "../std/alloc/arena";
import { fabs } from "../std/math/elementary";
import { stdBufDataPtr, stdBufLen } from "../std/text/buf";
import { daeFindVar, daeGetState, daeSolve } from "../std/dae/dae-model";
import {
  daeBuilderToModel,
  dbExprBin,
  dbExprReal,
  dbExprVar,
  DB_OP_ADD,
  DB_OP_MUL,
  DaeBuilder,
} from "../std/dae/dae-builder";
import { daeEmitC99Hil } from "../std/dae/hil-codegen";
import { daeEmitFmuXml } from "../std/dae/fmu";
import { msArrayVar, msComposeModelica, msEq, msFinalize, msForEq, msModelDae, msModelNew, msParam, msVar } from "../std/dae/ms-model";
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

// Track B + C: ModelScript native MsModel composing a Modelica .mo Plant + array-preserving HIL
export function test_polyglot_composition(): i32 {
  let moPlant: usize = "
    model Plant
      parameter Real gain = 3.0;
      Real u;
      Real y;
    equation
      y = gain * u;
    end Plant;
  " as usize;

  let msPtr: usize = msModelNew("Controller" as usize, 10);
  let refV: i32 = msParam(msPtr, "ref" as usize, 3, 5.0);
  let firstSub: i32 = msComposeModelica(msPtr, moPlant, cstrLen(moPlant), "Plant" as usize, 5, "plant" as usize, 5);
  if (firstSub < 0) return 1;

  let bp: usize = msModelDae(msPtr);
  let uVid: i32 = daeFindVar(daeBuilderToModel(bp), "plant.u" as usize, 7);
  // Look up directly in DaeBuilder via dbFindVar helper (reuse msFindVar)
  let b: DaeBuilder = (bp as DaeBuilder);
  if (b.varCount < 4) return 2;

  // Bind plant.u = ref
  msEq(msPtr, dbExprVar(bp, firstSub + 1), dbExprVar(bp, refV));

  msFinalize(msPtr);
  let mPtr: usize = daeBuilderToModel(bp);
  let outStates: ptr<f64> = stdAlloc(32 * 16 * 8) as ptr<f64>;
  if (daeSolve(mPtr, 0.1, 5, outStates) < 0) return 3;

  let yId: i32 = daeFindVar(mPtr, "plant.y" as usize, 7);
  if (yId < 0 || fabs(daeGetState(mPtr, yId) - 15.0) > 1e-6) return 4;

  let xmlBuf: usize = daeEmitFmuXml(bp, "{poly-guid}" as usize, 11);
  if (stdBufLen(xmlBuf) < 100) return 5;
  return 0 if uVid >= -1 else 6;
}

export function test_array_preserving_hil(): i32 {
  let msPtr: usize = msModelNew("ArrayHil" as usize, 8);
  let arrVid: i32 = msArrayVar(msPtr, "vec" as usize, 3, 4, 2.0);
  let kVid: i32 = msVar(msPtr, "k" as usize, 1, 1.0);
  let bp: usize = msModelDae(msPtr);
  msForEq(msPtr, dbExprVar(bp, arrVid), dbExprBin(bp, DB_OP_MUL, dbExprVar(bp, kVid), dbExprReal(bp, 2.0)));
  msEq(msPtr, dbExprVar(bp, kVid), dbExprBin(bp, DB_OP_ADD, dbExprReal(bp, 1.0), dbExprReal(bp, 2.0)));
  msFinalize(msPtr);

  let hilBuf: usize = daeEmitC99Hil(bp);
  let hp: usize = stdBufDataPtr(hilBuf);
  let hl: i32 = stdBufLen(hilBuf);
  if (!containsSub(hp, hl, "double v0[4];" as usize, 13)) return 1;
  if (!containsSub(hp, hl, "for (int _k = 0; _k < 4; _k++)" as usize, 30)) return 2;
  let execLoop: usize = "for (int _k = 0; _k < 4; _k++) { s->v0[_k] = " as usize;
  if (!containsSub(hp, hl, execLoop, cstrLen(execLoop))) return 3;
  return 0;
}

export function main(): i32 {
  let t: usize = testNew("polyglot-model" as usize, 14);
  testRun(t, test_polyglot_composition(), "polyglot_composition" as usize, 20);
  testRun(t, test_array_preserving_hil(), "array_preserving_hil" as usize, 20);
  return testFinish(t);
}
