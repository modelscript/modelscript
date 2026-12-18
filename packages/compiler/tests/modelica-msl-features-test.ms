// SPDX-License-Identifier: AGPL-3.0-or-later
import { stdAlloc } from "../std/alloc/arena";
import { fabs } from "../std/math/elementary";
import { daeFindVar, daeGetState, daeSolve } from "../std/dae/dae-model";
import { daeBuilderToModel, dbFindVar } from "../std/dae/dae-builder";
import { moFlattenClass } from "../languages/modelica/flattener/flattener";
import { MO_ARRAY_SCALARIZE } from "../languages/modelica/flattener/state";
import { testFinish, testNew, testRun } from "../std/test/assert";

function cstrLen(p: usize): i32 {
  let n: i32 = 0;
  while (load<u8>(p + (n as usize)) != (0u8)) n += 1;
  return n;
}

export function test_package_alias(): i32 {
  let moPtr: usize = "
    package Units
      package SI
        type Voltage = Real(start = 1.0);
        type Resistance = Real(start = 100.0);
      end SI;
    end Units;

    model Circuit
      package SI = Units.SI;
      SI.Voltage v;
      SI.Resistance R = 50.0;
    equation
      v = R * 2.0;
    end Circuit;
  " as usize;
  let bp: usize = moFlattenClass(moPtr, cstrLen(moPtr), "Circuit" as usize, 7, MO_ARRAY_SCALARIZE);
  let mPtr: usize = daeBuilderToModel(bp);
  let outS: ptr<f64> = stdAlloc(16 * 8 * 8) as ptr<f64>;
  if (daeSolve(mPtr, 0.1, 2, outS) < 0) return 1;
  let vId: i32 = daeFindVar(mPtr, "v" as usize, 1);
  if (vId < 0 || fabs(daeGetState(mPtr, vId) - 100.0) > 1e-6) return 2;
  return 0;
}

export function test_conditional_component(): i32 {
  let moPtr: usize = "
    model CondTest
      parameter Boolean useOpt = false;
      parameter Boolean useKeep = true;
      Real opt if useOpt;
      Real keep if useKeep;
    equation
      keep = 9.0;
    end CondTest;
  " as usize;
  let bp: usize = moFlattenClass(moPtr, cstrLen(moPtr), "CondTest" as usize, 8, MO_ARRAY_SCALARIZE);
  if (dbFindVar(bp, "opt" as usize, 3) >= 0) return 1;
  if (dbFindVar(bp, "keep" as usize, 4) < 0) return 2;
  let mPtr: usize = daeBuilderToModel(bp);
  let outS: ptr<f64> = stdAlloc(16 * 8 * 8) as ptr<f64>;
  if (daeSolve(mPtr, 0.1, 2, outS) < 0) return 3;
  let kId: i32 = daeFindVar(mPtr, "keep" as usize, 4);
  if (kId < 0 || fabs(daeGetState(mPtr, kId) - 9.0) > 1e-6) return 4;
  return 0;
}

export function test_enumeration(): i32 {
  let moPtr: usize = "
    model EnumTest
      type Mode = enumeration(Off, On, Fault);
      Mode m;
      Real gain;
    equation
      m = Mode.On;
      gain = m * 10.0;
    end EnumTest;
  " as usize;
  let bp: usize = moFlattenClass(moPtr, cstrLen(moPtr), "EnumTest" as usize, 8, MO_ARRAY_SCALARIZE);
  let mPtr: usize = daeBuilderToModel(bp);
  let outS: ptr<f64> = stdAlloc(16 * 8 * 8) as ptr<f64>;
  if (daeSolve(mPtr, 0.1, 2, outS) < 0) return 1;
  let gId: i32 = daeFindVar(mPtr, "gain" as usize, 4);
  if (gId < 0 || fabs(daeGetState(mPtr, gId) - 20.0) > 1e-6) return 2;
  return 0;
}

export function test_expandable_bus(): i32 {
  let moPtr: usize = "
    expandable connector Bus
    end Bus;

    model Sys
      Bus b;
      Real w;
    equation
      w = 15.0;
      connect(b.speed, w);
    end Sys;
  " as usize;
  let bp: usize = moFlattenClass(moPtr, cstrLen(moPtr), "Sys" as usize, 3, MO_ARRAY_SCALARIZE);
  if (dbFindVar(bp, "b.speed" as usize, 7) < 0) return 1;
  let mPtr: usize = daeBuilderToModel(bp);
  let outS: ptr<f64> = stdAlloc(16 * 8 * 8) as ptr<f64>;
  if (daeSolve(mPtr, 0.1, 2, outS) < 0) return 2;
  let bId: i32 = daeFindVar(mPtr, "b.speed" as usize, 7);
  if (bId < 0 || fabs(daeGetState(mPtr, bId) - 15.0) > 1e-6) return 3;
  return 0;
}

export function main(): i32 {
  let t: usize = testNew("modelica-msl-features" as usize, 21);
  testRun(t, test_package_alias(), "package_alias" as usize, 13);
  testRun(t, test_conditional_component(), "conditional_component" as usize, 21);
  testRun(t, test_enumeration(), "enumeration" as usize, 11);
  testRun(t, test_expandable_bus(), "expandable_bus" as usize, 14);
  return testFinish(t);
}
