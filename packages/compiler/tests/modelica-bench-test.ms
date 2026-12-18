// SPDX-License-Identifier: AGPL-3.0-or-later
import { stdAlloc } from "../std/alloc/arena";
import { fabs } from "../std/math/elementary";
import { daeFindVar, daeGetState, daeSolve } from "../std/dae/dae-model";
import { daeBuilderToModel, DaeBuilder } from "../std/dae/dae-builder";
import { dbSimplify } from "../std/dae/simplify";
import { moFlattenClass } from "../languages/modelica/flattener/flattener";
import { MO_ARRAY_SCALARIZE } from "../languages/modelica/flattener/state";
import { testCheck, testFinish, testNew, testRun } from "../std/test/assert";

function cstrLen(p: usize): i32 {
  let n: i32 = 0;
  while (load<u8>(p + (n as usize)) != (0u8)) n += 1;
  return n;
}

// Track A.1: Extended Modelica features (import, short class type, inner/outer, stream/inStream, algorithm)
export function test_extended_modelica(): i32 {
  let moPtr: usize = "
    package TypesPkg
      type Voltage = Real(start = 5.0);
      model Gain
        input Real u;
        output Real y;
        parameter Real k = 2.0;
      algorithm
        y := k * u;
      end Gain;
    end TypesPkg;

    model FluidBlock
      outer Real T_env;
      stream Real h;
      Real h_obs;
    equation
      h = T_env;
      h_obs = inStream(h);
    end FluidBlock;

    model ExtendedSystem
      import G = TypesPkg.Gain;
      import TypesPkg.Voltage;
      inner Real T_env;
      Voltage v_bus;
      G g;
      FluidBlock fb;
      Real x[3];
      Integer n_x;
    equation
      T_env = 300.0;
      v_bus = 12.0;
      g.u = v_bus;
      n_x = size(x, 1);
      for i in 1:3 loop
        x[i] = i * 1.0;
      end for;
    end ExtendedSystem;
  " as usize;

  let bp: usize = moFlattenClass(moPtr, cstrLen(moPtr), "ExtendedSystem" as usize, 14, MO_ARRAY_SCALARIZE);
  let b: DaeBuilder = (bp as DaeBuilder);
  if (b.varCount < 8 || b.eqCount < 6) return 1;

  let mPtr: usize = daeBuilderToModel(bp);
  let outStates: ptr<f64> = stdAlloc(64 * 16 * 8) as ptr<f64>;
  if (daeSolve(mPtr, 0.1, 5, outStates) < 0) return 2;

  let gyId: i32 = daeFindVar(mPtr, "g.y" as usize, 3);
  if (gyId < 0 || fabs(daeGetState(mPtr, gyId) - 24.0) > 1e-6) return 3;

  let fbObsId: i32 = daeFindVar(mPtr, "fb.h_obs" as usize, 8);
  if (fbObsId < 0 || fabs(daeGetState(mPtr, fbObsId) - 300.0) > 1e-6) return 4;

  let nxId: i32 = daeFindVar(mPtr, "n_x" as usize, 3);
  if (nxId < 0 || fabs(daeGetState(mPtr, nxId) - 3.0) > 1e-6) return 5;
  return 0;
}

// Track A.2: 64-instance pure archetype Cell ladder exercising subDaeCache + dbComposeInto
export function test_archetype_cache_ladder(): i32 {
  let moPtr: usize = "
    model Cell
      Real v;
      Real i;
      parameter Real R = 10.0;
    equation
      v = R * i;
      der(v) = -i;
    end Cell;

    model Ladder64
      Cell c00; Cell c01; Cell c02; Cell c03; Cell c04; Cell c05; Cell c06; Cell c07;
      Cell c08; Cell c09; Cell c10; Cell c11; Cell c12; Cell c13; Cell c14; Cell c15;
      Cell c16; Cell c17; Cell c18; Cell c19; Cell c20; Cell c21; Cell c22; Cell c23;
      Cell c24; Cell c25; Cell c26; Cell c27; Cell c28; Cell c29; Cell c30; Cell c31;
      Cell c32; Cell c33; Cell c34; Cell c35; Cell c36; Cell c37; Cell c38; Cell c39;
      Cell c40; Cell c41; Cell c42; Cell c43; Cell c44; Cell c45; Cell c46; Cell c47;
      Cell c48; Cell c49; Cell c50; Cell c51; Cell c52; Cell c53; Cell c54; Cell c55;
      Cell c56; Cell c57; Cell c58; Cell c59; Cell c60; Cell c61; Cell c62; Cell c63;
    end Ladder64;
  " as usize;

  let bp: usize = moFlattenClass(moPtr, cstrLen(moPtr), "Ladder64" as usize, 8, MO_ARRAY_SCALARIZE);
  let b: DaeBuilder = (bp as DaeBuilder);
  if (b.varCount < 192 || b.eqCount < 128) return 10000 + b.varCount;
  return b.varCount;
}

export function main(): i32 {
  let t: usize = testNew("modelica-bench" as usize, 14);
  testRun(t, test_extended_modelica(), "extended_modelica" as usize, 17);
  let nVars: i32 = test_archetype_cache_ladder();
  testCheck(t, nVars >= 192 && nVars < 10000, "archetype_cache_ladder" as usize, 22);
  return testFinish(t);
}
