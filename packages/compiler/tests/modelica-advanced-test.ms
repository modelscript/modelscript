// SPDX-License-Identifier: AGPL-3.0-or-later
import { stdAlloc } from "../std/alloc/arena";
import { fabs } from "../std/math/elementary";
import { diagBufCode, diagBufCount, diagBufNew, stdBufDataPtr, stdBufLen } from "../std/text/buf";
import { daeFindVar, daeGetState, daeSolve, DAE_TYPE_REAL, DAE_VAR_CONTINUOUS } from "../std/dae/dae-model";
import {
  DAE_CAUS_LOCAL,
  DAE_VFLAG_NONE,
  DB_EQ_FOR,
  DB_OP_ADD,
  daeBuilderNew,
  daeBuilderToModel,
  dbAddEq,
  dbAddVar,
  dbExprBin,
  dbExprReal,
  dbExprVar,
  dbSetVarShape,
} from "../std/dae/dae-builder";
import { daeEmitC99Hil } from "../std/dae/hil-codegen";
import { shapeNew1 } from "../std/dae/shape";
import { dbSimplify } from "../std/dae/simplify";
import { CstArena } from "../dsl/linear-cst";
import { CstId } from "../languages/modelica/types";
import { moIndexProgram, MoClassTable } from "../languages/modelica/indexer";
import { moParseProgram } from "../languages/modelica/cst-helpers";
import { moLintClass } from "../languages/modelica/queries";
import { moFlattenClass } from "../languages/modelica/flattener/flattener";
import { MO_ARRAY_SCALARIZE } from "../languages/modelica/flattener/state";
import { testCheck, testFinish, testNew, testRun } from "../std/test/assert";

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

// 1. Hybrid event flattening: when h < 0 then reinit(v, -0.8 * pre(v))
export function test_when_reinit_bouncing_ball(): i32 {
  let moPtr: usize = "
    model Ball
      Real h(start = 1.0);
      Real v(start = 0.0);
      parameter Real g = 9.81;
    equation
      der(h) = v;
      der(v) = -g;
      when h < 0.0 then
        reinit(v, -0.8 * pre(v));
      end when;
    end Ball;
  " as usize;
  let bp: usize = moFlattenClass(moPtr, cstrLen(moPtr), "Ball" as usize, 4, MO_ARRAY_SCALARIZE);
  let mPtr: usize = daeBuilderToModel(bp);
  let outS: ptr<f64> = stdAlloc(128 * 8 * 8) as ptr<f64>;
  let rc: i32 = daeSolve(mPtr, 1.0, 100, outS);
  if (rc != 2) return 1;
  let vId: i32 = daeFindVar(mPtr, "v" as usize, 1);
  if (vId < 0) return 2;
  // After bounce around t=0.45s, v at t=1.0s has bounced upward once (> -2.0 instead of -9.81)
  if (daeGetState(mPtr, vId) < -3.0) return 3;
  return 0;
}

// 2. Array literal bindings + sum(x) + if-expr + abs() + time
export function test_arrays_if_math(): i32 {
  let moPtr: usize = "
    model MathTest
      Real x[3] = {2.0, 4.0, 6.0};
      Real s;
      Real m;
    equation
      s = sum(x);
      m = if s > 10.0 then abs(-5.0) else 0.0;
    end MathTest;
  " as usize;
  let bp: usize = moFlattenClass(moPtr, cstrLen(moPtr), "MathTest" as usize, 8, MO_ARRAY_SCALARIZE);
  let mPtr: usize = daeBuilderToModel(bp);
  let outS: ptr<f64> = stdAlloc(32 * 8 * 8) as ptr<f64>;
  if (daeSolve(mPtr, 0.1, 5, outS) < 0) return 1;
  let sId: i32 = daeFindVar(mPtr, "s" as usize, 1);
  let mId: i32 = daeFindVar(mPtr, "m" as usize, 1);
  if (sId < 0 || fabs(daeGetState(mPtr, sId) - 12.0) > 1e-6) return 2;
  if (mId < 0 || fabs(daeGetState(mPtr, mId) - 5.0) > 1e-6) return 3;
  return 0;
}

// 3. Wildcard `import Pkg.*;` + M2001 duplicate component + M4001 circular extends
export function test_wildcard_import_and_lints(): i32 {
  let moWild: usize = "
    package Pkg
      model Sub
        Real y;
      equation
        y = 7.0;
      end Sub;
    end Pkg;
    model Main
      import Pkg.*;
      Sub s;
    end Main;
  " as usize;
  let bp: usize = moFlattenClass(moWild, cstrLen(moWild), "Main" as usize, 4, MO_ARRAY_SCALARIZE);
  let mPtr: usize = daeBuilderToModel(bp);
  let outS: ptr<f64> = stdAlloc(16 * 8 * 8) as ptr<f64>;
  if (daeSolve(mPtr, 0.1, 2, outS) < 0) return 1;
  let yId: i32 = daeFindVar(mPtr, "s.y" as usize, 3);
  if (yId < 0 || fabs(daeGetState(mPtr, yId) - 7.0) > 1e-6) return 2;

  let moBad: usize = "
    model DupAndCycle
      extends DupAndCycle;
      Real x;
      Real x;
    end DupAndCycle;
  " as usize;
  let rootBox: ptr<CstId> = stdAlloc(4) as ptr<CstId>;
  let arena: CstArena = moParseProgram(moBad, cstrLen(moBad), rootBox);
  let tbl: MoClassTable = moIndexProgram(arena, rootBox[0]);
  let dbuf: usize = diagBufNew(0, 8);
  let errs: i32 = moLintClass(tbl, 0, dbuf);
  if (errs < 2 || diagBufCount(dbuf) < 2) return 3;
  if (diagBufCode(dbuf, 0) != 4001 || diagBufCode(dbuf, 1) != 2001) return 4;
  return 0;
}

// 4. Executable C99 HIL loop generation for DB_EQ_FOR over shaped arrays
export function test_exec_array_hil(): i32 {
  let bp: usize = daeBuilderNew("ExecHil" as usize, 7);
  let vId: i32 = dbAddVar(bp, "vec" as usize, 3, DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DAE_CAUS_LOCAL, DAE_VFLAG_NONE, 1.0);
  dbSetVarShape(bp, vId, shapeNew1(4));
  dbAddEq(bp, DB_EQ_FOR, dbExprVar(bp, vId), dbExprBin(bp, DB_OP_ADD, dbExprVar(bp, vId), dbExprReal(bp, 2.0)), 0);
  dbSimplify(bp);
  let hilBuf: usize = daeEmitC99Hil(bp);
  let hp: usize = stdBufDataPtr(hilBuf);
  let hl: i32 = stdBufLen(hilBuf);
  if (!containsSub(hp, hl, "for (int _k = 0; _k < 4; _k++) { s->v0[_k] = (s->v0[_k] + 2.0); }" as usize, 64)) return 1;
  return 0;
}

export function main(): i32 {
  let t: usize = testNew("modelica-advanced" as usize, 17);
  testRun(t, test_when_reinit_bouncing_ball(), "when_reinit_bouncing_ball" as usize, 25);
  testRun(t, test_arrays_if_math(), "arrays_if_math" as usize, 14);
  testRun(t, test_wildcard_import_and_lints(), "wildcard_import_and_lints" as usize, 25);
  testRun(t, test_exec_array_hil(), "exec_array_hil" as usize, 14);
  return testFinish(t);
}
