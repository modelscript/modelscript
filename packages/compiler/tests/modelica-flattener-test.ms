// SPDX-License-Identifier: AGPL-3.0-or-later
import { stdAlloc } from "../std/alloc/arena";
import { fabs } from "../std/math/elementary";
import { stdBufDataPtr, stdBufLen } from "../std/text/buf";
import { daeActiveVarCount, daeFindVar, daeGetState, daeSolve } from "../std/dae/dae-model";
import {
  daeBuilderToModel,
  dbComposeInto,
  dbFindVar,
  dbVarShape,
  DaeBuilder,
} from "../std/dae/dae-builder";
import { dbSimplify } from "../std/dae/simplify";
import { daePrintFlatMo } from "../std/dae/dae-printer";
import { daeEmitFmuXml } from "../std/dae/fmu";
import { daeEmitC99Hil } from "../std/dae/hil-codegen";
import { shapeNumel } from "../std/dae/shape";
import { moFlattenClass } from "../languages/modelica/flattener/flattener";
import { MO_ARRAY_PRESERVE, MO_ARRAY_SCALARIZE } from "../languages/modelica/flattener/state";
import { CstArena } from "../dsl/linear-cst";
import { CstId } from "../languages/modelica/types";
import { moIndexProgram, MoClassTable } from "../languages/modelica/indexer";
import { moParseProgram } from "../languages/modelica/cst-helpers";
import { moClassBodyHash, moClassInterfaceHash, moQueryDbNew, MoQueryDb } from "../languages/modelica/queries";
import { testFinish, testNew, testRun } from "../std/test/assert";

function cstrLen(p: usize): i32 {
  let n: i32 = 0;
  while (load<u8>(p + (n as usize)) != (0u8)) n += 1;
  return n;
}

// Test 1: Hierarchical Modelica RC Circuit (connector Pin, partial OnePort, extends, connect, simulate)
export function test_modelica_rc_circuit(): i32 {
  let moPtr: usize = "
    connector Pin
      Real v;
      flow Real i;
    end Pin;

    partial model TwoPin
      Pin p;
      Pin n;
      Real v;
      Real i;
    equation
      v = p.v - n.v;
      0 = p.i + n.i;
      i = p.i;
    end TwoPin;

    model Ground
      Pin p;
    equation
      p.v = 0.0;
    end Ground;

    model ConstantVoltage
      extends TwoPin;
      parameter Real V = 5.0;
    equation
      v = V;
    end ConstantVoltage;

    model Resistor
      extends TwoPin;
      parameter Real R = 1000.0;
    equation
      R * i = v;
    end Resistor;

    model Capacitor
      extends TwoPin;
      parameter Real C = 0.001;
    equation
      C * der(v) = i;
    end Capacitor;

    model RCCircuit
      ConstantVoltage src(V = 5.0);
      Resistor res(R = 1000.0);
      Capacitor cap(C = 0.001);
      Ground gnd;
    equation
      connect(src.p, res.p);
      connect(res.n, cap.p);
      connect(cap.n, gnd.p);
      connect(src.n, gnd.p);
    end RCCircuit;
  " as usize;

  let bp: usize = moFlattenClass(moPtr, cstrLen(moPtr), "RCCircuit" as usize, 9, MO_ARRAY_SCALARIZE);
  let b: DaeBuilder = (bp as DaeBuilder);
  if (b.varCount < 10 || b.eqCount < 8) return 1;

  dbSimplify(bp);
  let moBuf: usize = daePrintFlatMo(bp);
  if (stdBufLen(moBuf) < 50) return 2;

  let mPtr: usize = daeBuilderToModel(bp);
  let outStates: ptr<f64> = stdAlloc(201 * 32 * 8) as ptr<f64>;
  let solvedN: i32 = daeSolve(mPtr, 1.0, 200, outStates);
  if (solvedN <= 0) return 4;
  if (daeActiveVarCount(mPtr) <= 0) return 3;

  let capVId: i32 = daeFindVar(mPtr, "cap.v" as usize, 5);
  if (capVId < 0) return 5;
  let vcVal: f64 = daeGetState(mPtr, capVId);
  // Analytical: 5.0 * (1 - e^-1) ~= 3.16060
  if (fabs(vcVal - 3.16060) > 0.05) return 6;
  return 0;
}

// Test 2: redeclare / replaceable + annotation(Evaluate=true) via generic KvMap
export function test_redeclare_and_evaluate(): i32 {
  let moPtr: usize = "
    model LawA
      Real y;
    equation
      y = 10.0;
    end LawA;

    model LawB
      Real y;
    equation
      y = 42.0;
    end LawB;

    model Container
      replaceable LawA sub;
    end Container;

    model System
      parameter Real k = 3.0 annotation(Evaluate = true);
      Container c(redeclare LawB sub);
      Real out;
    equation
      out = c.sub.y + k;
    end System;
  " as usize;

  let bp: usize = moFlattenClass(moPtr, cstrLen(moPtr), "System" as usize, 6, MO_ARRAY_SCALARIZE);
  let mPtr: usize = daeBuilderToModel(bp);
  let outStates: ptr<f64> = stdAlloc(50 * 16 * 8) as ptr<f64>;
  if (daeSolve(mPtr, 0.1, 10, outStates) < 0) return 1;
  let outId: i32 = daeFindVar(mPtr, "out" as usize, 3);
  if (outId < 0) return 2;
  if (fabs(daeGetState(mPtr, outId) - 45.0) > 1e-6) return 3;
  return 0;
}

// Test 3: Array-Preserving vs Scalarizing Modes + for-equation
export function test_array_modes(): i32 {
  let moPtr: usize = "
    model ArrayTest
      Real x[4];
    equation
      for i in 1:4 loop
        x[i] = i * 2.0;
      end for;
    end ArrayTest;
  " as usize;

  let bpPres: usize = moFlattenClass(moPtr, cstrLen(moPtr), "ArrayTest" as usize, 9, MO_ARRAY_PRESERVE);
  let xPresId: i32 = dbFindVar(bpPres, "x" as usize, 1);
  if (xPresId < 0) return 1;
  let shPtr: usize = dbVarShape(bpPres, xPresId);
  if (shPtr == 0 || shapeNumel(shPtr) != 4) return 2;

  let bpScal: usize = moFlattenClass(moPtr, cstrLen(moPtr), "ArrayTest" as usize, 9, MO_ARRAY_SCALARIZE);
  if (dbFindVar(bpScal, "x[4]" as usize, 4) < 0) return 3;
  let mPtr: usize = daeBuilderToModel(bpScal);
  let outStates: ptr<f64> = stdAlloc(20 * 16 * 8) as ptr<f64>;
  if (daeSolve(mPtr, 0.1, 5, outStates) < 0) return 4;
  let x3Id: i32 = daeFindVar(mPtr, "x[3]" as usize, 4);
  if (x3Id < 0 || fabs(daeGetState(mPtr, x3Id) - 6.0) > 1e-6) return 5;
  return 0;
}

// Test 4: Incremental Salsa Interface/Body hashes, dbComposeInto, FMI 2.0 XML, C99 HIL
export function test_incremental_fmu_hil(): i32 {
  let moPtr: usize = "model Sub input Real u; output Real y; equation y = 2.0 * u; end Sub;" as usize;

  let len: i32 = cstrLen(moPtr);
  let rootBox: ptr<CstId> = stdAlloc(4) as ptr<CstId>;
  let arena: CstArena = moParseProgram(moPtr, len, rootBox);
  let tbl: MoClassTable = moIndexProgram(arena, rootBox[0]);
  let mq: MoQueryDb = moQueryDbNew(tbl);
  let hIf: i32 = moClassInterfaceHash(mq, 0);
  let hBody: i32 = moClassBodyHash(mq, 0);
  if (hIf == 0 || hBody == 0) return 1;

  let subDae: usize = moFlattenClass(moPtr, len, "Sub" as usize, 3, MO_ARRAY_SCALARIZE);
  let parentDae: usize = moFlattenClass(moPtr, len, "Sub" as usize, 3, MO_ARRAY_SCALARIZE);
  if (dbComposeInto(parentDae, subDae, "inst1" as usize, 5) < 0) return 2;
  if (dbFindVar(parentDae, "inst1.y" as usize, 7) < 0) return 3;

  let xmlBuf: usize = daeEmitFmuXml(parentDae, "{mo-guid}" as usize, 9);
  let hilBuf: usize = daeEmitC99Hil(parentDae);
  if (stdBufLen(xmlBuf) < 120 || stdBufLen(hilBuf) < 100) return 4;
  return 0;
}

export function main(): i32 {
  let t: usize = testNew("modelica-flattener" as usize, 18);
  testRun(t, test_modelica_rc_circuit(), "rc_circuit" as usize, 10);
  testRun(t, test_redeclare_and_evaluate(), "redeclare_and_evaluate" as usize, 22);
  testRun(t, test_array_modes(), "array_modes" as usize, 11);
  testRun(t, test_incremental_fmu_hil(), "incremental_fmu_hil" as usize, 19);
  return testFinish(t);
}
