// SPDX-License-Identifier: AGPL-3.0-or-later
import { stdAlloc } from "../std/alloc/arena";
import { stdBufDataPtr, stdBufLen } from "../std/text/buf";
import { unitCompatible, unitConvert, unitLookup } from "../std/units/units";
import {
  shapeFlatIndex,
  shapeNew2,
  shapeNumel,
  sliceSpecCount,
  sliceSpecRange,
} from "../std/dae/shape";
import { DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DAE_VAR_PARAM, daeSolve } from "../std/dae/dae-model";
import {
  DAE_CAUS_LOCAL,
  DAE_VFLAG_FLOW,
  DAE_VFLAG_NONE,
  DB_EQ_SIMPLE,
  DB_OP_ADD,
  DB_OP_DIV,
  DB_OP_MUL,
  DB_OP_SUB,
  daeBuilderNew,
  daeBuilderToModel,
  dbAddEq,
  dbAddVar,
  dbExprBin,
  dbExprDer,
  dbExprReal,
  dbExprVar,
} from "../std/dae/dae-builder";
import { cgAddPortVar, cgBranch, cgConnect, cgEmitEquations, cgNewPort, connectGraphNew } from "../std/dae/connect";
import { dbSimplify } from "../std/dae/simplify";
import { daePrintFlatMo } from "../std/dae/dae-printer";
import { daeEmitFmuXml } from "../std/dae/fmu";
import { testFinish, testNew, testRun } from "../std/test/assert";

export function test_units(): i32 {
  let uDegC: usize = unitLookup("degC" as usize, 4);
  let uK: usize = unitLookup("K" as usize, 1);
  let uBar: usize = unitLookup("bar" as usize, 3);
  let uKpa: usize = unitLookup("kPa" as usize, 3);
  if (uDegC == 0 || uK == 0 || uBar == 0 || uKpa == 0) return 1;
  if (!unitCompatible(uDegC, uK)) return 2;
  if (unitCompatible(uDegC, uBar)) return 3;
  let kVal: f64 = unitConvert(uDegC, uK, 100.0);
  if (kVal < 373.14 || kVal > 373.16) return 4;
  let kpaVal: f64 = unitConvert(uBar, uKpa, 2.0);
  if (kpaVal < 199.99 || kpaVal > 200.01) return 5;
  return 0;
}

export function test_shape(): i32 {
  let s: usize = shapeNew2(3, 4);
  if (shapeNumel(s) != 12) return 1;
  if (shapeFlatIndex(s, 1, 2, 0) != 6) return 2;
  let sl: usize = sliceSpecRange(1, 2, 7);
  if (sliceSpecCount(sl, 10) != 4) return 3;
  return 0;
}

export function test_dae_pipeline(): i32 {
  let bp: usize = daeBuilderNew("RCCircuit" as usize, 9);
  let vSrc: i32 = dbAddVar(bp, "V_s" as usize, 3, DAE_TYPE_REAL, DAE_VAR_PARAM, DAE_CAUS_LOCAL, DAE_VFLAG_NONE, 5.0);
  let rVal: i32 = dbAddVar(bp, "R" as usize, 1, DAE_TYPE_REAL, DAE_VAR_PARAM, DAE_CAUS_LOCAL, DAE_VFLAG_NONE, 1000.0);
  let cVal: i32 = dbAddVar(bp, "C" as usize, 1, DAE_TYPE_REAL, DAE_VAR_PARAM, DAE_CAUS_LOCAL, DAE_VFLAG_NONE, 0.001);

  // Two-port RC circuit using connect(): Vsrc.p -- R.p, R.n -- C.p, C.n -- Vsrc.n (ground)
  let v1: i32 = dbAddVar(bp, "v1" as usize, 2, DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DAE_CAUS_LOCAL, DAE_VFLAG_NONE, 5.0);
  let i1: i32 = dbAddVar(bp, "i1" as usize, 2, DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DAE_CAUS_LOCAL, DAE_VFLAG_FLOW, 0.005);
  let v2: i32 = dbAddVar(bp, "v2" as usize, 2, DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DAE_CAUS_LOCAL, DAE_VFLAG_NONE, 5.0);
  let i2: i32 = dbAddVar(bp, "i2" as usize, 2, DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DAE_CAUS_LOCAL, DAE_VFLAG_FLOW, -0.005);

  let vC: i32 = dbAddVar(bp, "vC" as usize, 2, DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DAE_CAUS_LOCAL, DAE_VFLAG_NONE, 0.0);
  let iC: i32 = dbAddVar(bp, "iC" as usize, 2, DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DAE_CAUS_LOCAL, DAE_VFLAG_FLOW, 0.005);

  let cg: usize = connectGraphNew(bp);
  let p1: i32 = cgNewPort(cg);
  let p2: i32 = cgNewPort(cg);
  let p3: i32 = cgNewPort(cg);
  cgAddPortVar(cg, p1, 0, v1);
  cgAddPortVar(cg, p1, 1, i1);
  cgAddPortVar(cg, p2, 0, v2);
  cgAddPortVar(cg, p2, 1, i2);
  cgConnect(cg, p1, p2);
  if (p1 != 0) return 101;
  if (p2 != 1) return 102;
  if (p3 != 2) return 103;
  if (!cgBranch(cg, p1, p2)) return 104;
  if (cgBranch(cg, p1, p2)) return 2; // cycle should return false
  let eqAdded: i32 = cgEmitEquations(cg);
  if (eqAdded != 2) return 3;

  // Source: v1 = V_s
  dbAddEq(bp, DB_EQ_SIMPLE, dbExprVar(bp, v1), dbExprVar(bp, vSrc), 0);
  // Resistor: i2 = (v2 - vC) / R  (with redundant 1.0 * ... + 0.0 to exercise simplify)
  let rExpr: i32 = dbExprBin(
    bp,
    DB_OP_ADD,
    dbExprBin(bp, DB_OP_MUL, dbExprReal(bp, 1.0), dbExprBin(bp, DB_OP_DIV, dbExprBin(bp, DB_OP_SUB, dbExprVar(bp, v2), dbExprVar(bp, vC)), dbExprVar(bp, rVal))),
    dbExprReal(bp, 0.0)
  );
  dbAddEq(bp, DB_EQ_SIMPLE, dbExprVar(bp, i2), rExpr, 0);
  // Capacitor: C * der(vC) = iC, and iC = i1
  dbAddEq(bp, DB_EQ_SIMPLE, dbExprVar(bp, iC), dbExprVar(bp, i1), 0);
  dbAddEq(bp, DB_EQ_SIMPLE, dbExprBin(bp, DB_OP_MUL, dbExprVar(bp, cVal), dbExprDer(bp, dbExprVar(bp, vC))), dbExprVar(bp, iC), 0);

  dbSimplify(bp);

  // Print flat .mo and FMI 2.0 XML
  let moBuf: usize = daePrintFlatMo(bp);
  if (stdBufLen(moBuf) < 50 || stdBufDataPtr(moBuf) == 0) return 4;
  let xmlBuf: usize = daeEmitFmuXml(bp, "{rc-guid}" as usize, 9);
  if (stdBufLen(xmlBuf) < 100 || stdBufDataPtr(xmlBuf) == 0) return 5;

  // Bridge to DAEModel and solve RC circuit at t = 1.0s (tau = 1.0s, vC(1.0) ~= 5*(1-e^-1) ~= 3.1606V)
  let mPtr: usize = daeBuilderToModel(bp);
  let outStates: ptr<f64> = stdAlloc(201 * 16 * 8) as ptr<f64>;
  let rc: i32 = daeSolve(mPtr, 1.0, 200, outStates);
  if (rc <= 0) return 6;
  return 0;
}

export function main(): i32 {
  let t: usize = testNew("dae-stdlib" as usize, 10);
  testRun(t, test_units(), "units" as usize, 5);
  testRun(t, test_shape(), "shape" as usize, 5);
  testRun(t, test_dae_pipeline(), "dae_pipeline" as usize, 12);
  return testFinish(t);
}
