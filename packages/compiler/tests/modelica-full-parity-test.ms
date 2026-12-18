// SPDX-License-Identifier: AGPL-3.0-or-later
import { stdAlloc } from "../std/alloc/arena";
import { fabs } from "../std/math/elementary";
import { diagBufCode, diagBufCount, stdBufByte, stdBufDataPtr, stdBufLen, stdBufNew, stdBufStr } from "../std/text/buf";
import { cgConnect, cgNewPort, cgPortDegree, connectGraphNew } from "../std/dae/connect";
import { daeBuilderNew, daeBuilderToModel, dbEvalAndPropagateParams, DB_FN_CLOCK } from "../std/dae/dae-builder";
import { daeFindVar, daeGetState, daeSolve } from "../std/dae/dae-model";
import { daePrintFlatMo } from "../std/dae/dae-printer";
import { moFlattenClass } from "../languages/modelica/flattener/flattener";
import { MO_ARRAY_SCALARIZE } from "../languages/modelica/flattener/state";
import { moLspDiagnostics, moLspExtractIconJson } from "../languages/modelica/lsp-service";
import { testFinish, testNew, testRun } from "../std/test/assert";

function cstrLen(p: usize): i32 {
  let n: i32 = 0;
  while (load<u8>(p + (n as usize)) != (0u8)) n += 1;
  return n;
}

function containsLit(bufPtr: usize, bufLen: i32, subPtr: usize, subLen: i32): bool {
  if (subLen <= 0 || subLen > bufLen) return false;
  for (let i: i32 = 0; i <= bufLen - subLen; i += 1) {
    let ok: bool = true;
    for (let j: i32 = 0; j < subLen; j += 1) {
      if (load<u8>(bufPtr + ((i + j) as usize)) != load<u8>(subPtr + (j as usize))) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

export function test_dynamic_connect_graph_and_stream(): i32 {
  // 1. Dynamic growth > 1024 ports in ConnectGraph
  let dummyDb: usize = daeBuilderNew("Dyn" as usize, 3);
  let cg: usize = connectGraphNew(dummyDb);
  let firstP: i32 = -1;
  let lastP: i32 = -1;
  for (let i: i32 = 0; i < 1200; i += 1) {
    let p: i32 = cgNewPort(cg);
    if (p < 0) return 1;
    if (i == 0) firstP = p;
    lastP = p;
  }
  cgConnect(cg, firstP, lastP);
  if (cgPortDegree(cg, firstP) != 1 || cgPortDegree(cg, lastP) != 1) return 2;

  // 2. Stream connectors (inStream / actualStream) + cardinality + Connections.root/branch/isRoot
  let moPtr: usize = "
    connector FluidPort
      Real p;
      flow Real m_flow;
      stream Real h_outflow;
    end FluidPort;

    model Source
      FluidPort port;
    equation
      port.p = 100.0;
      port.m_flow = -2.0;
      port.h_outflow = 500.0;
    end Source;

    model Sink
      FluidPort port;
      Real h_in;
      Real h_act;
      Integer deg;
      Boolean is_r;
    equation
      port.h_outflow = 300.0;
      h_in = inStream(port.h_outflow);
      h_act = actualStream(port.h_outflow);
      deg = cardinality(port);
      is_r = Connections.isRoot(port);
    end Sink;

    model PipeNet
      Source src;
      Sink snk;
    equation
      Connections.root(src.port);
      Connections.branch(src.port, snk.port);
      connect(src.port, snk.port);
    end PipeNet;
  " as usize;
  let bp: usize = moFlattenClass(moPtr, cstrLen(moPtr), "PipeNet" as usize, 7, MO_ARRAY_SCALARIZE);
  let mPtr: usize = daeBuilderToModel(bp);
  let outS: ptr<f64> = stdAlloc(64 * 8 * 8) as ptr<f64>;
  if (daeSolve(mPtr, 0.1, 2, outS) < 0) return 3;
  let hIn: i32 = daeFindVar(mPtr, "snk.h_in" as usize, 8);
  let hAct: i32 = daeFindVar(mPtr, "snk.h_act" as usize, 9);
  let degV: i32 = daeFindVar(mPtr, "snk.deg" as usize, 7);
  let isRV: i32 = daeFindVar(mPtr, "snk.is_r" as usize, 8);
  if (hIn < 0 || fabs(daeGetState(mPtr, hIn) - 500.0) > 1e-6) return 4;
  // Flow into Sink is +2.0 >= 0 so actualStream(snk.port.h_outflow) selects outflow 300.0
  if (hAct < 0 || fabs(daeGetState(mPtr, hAct) - 300.0) > 1e-6) return 5;
  if (degV < 0 || fabs(daeGetState(mPtr, degV) - 1.0) > 1e-6) return 6;
  if (isRV < 0 || fabs(daeGetState(mPtr, isRV)) > 1e-6) return 7;
  return 0;
}

export function test_array_comp_and_matrix_algebra(): i32 {
  let moPtr: usize = "
    model MatTest
      Real cvec[4] = {i * 2.0 for i in 1:4};
      Real A[2, 2] = {{1.0, 2.0}, {3.0, 4.0}};
      Real At[2, 2];
      Real D[2, 2] = diagonal({2.0, 3.0});
      Real I2[2, 2] = identity(2);
      Real x[2] = {10.0, 20.0};
      Real y[2];
      Real cr[3];
      Real ccat[4];
      Real dprod;
      Real prodv;
      Real vmin;
      Real vmax;
      Real sc;
      Integer nd;
    equation
      At = transpose(A);
      y = A * x;
      dprod = x * {1.0, 2.0};
      cr = cross({1.0, 0.0, 0.0}, {0.0, 1.0, 0.0});
      ccat = cat(1, x, {30.0, 40.0});
      prodv = product(cvec);
      vmin = min(cvec);
      vmax = max(cvec);
      sc = scalar({42.0});
      nd = ndims(A);
    end MatTest;
  " as usize;
  let bp: usize = moFlattenClass(moPtr, cstrLen(moPtr), "MatTest" as usize, 7, MO_ARRAY_SCALARIZE);
  let mPtr: usize = daeBuilderToModel(bp);
  let outS: ptr<f64> = stdAlloc(64 * 8 * 8) as ptr<f64>;
  if (daeSolve(mPtr, 0.1, 2, outS) < 0) return 1;
  let y1: i32 = daeFindVar(mPtr, "y[1]" as usize, 4);
  let y2: i32 = daeFindVar(mPtr, "y[2]" as usize, 4);
  let at12: i32 = daeFindVar(mPtr, "At[1,2]" as usize, 7);
  let d22: i32 = daeFindVar(mPtr, "D[2,2]" as usize, 6);
  let i11: i32 = daeFindVar(mPtr, "I2[1,1]" as usize, 7);
  let dp: i32 = daeFindVar(mPtr, "dprod" as usize, 5);
  let cr3: i32 = daeFindVar(mPtr, "cr[3]" as usize, 5);
  let cc3: i32 = daeFindVar(mPtr, "ccat[3]" as usize, 7);
  let pv: i32 = daeFindVar(mPtr, "prodv" as usize, 5);
  let mn: i32 = daeFindVar(mPtr, "vmin" as usize, 4);
  let mx: i32 = daeFindVar(mPtr, "vmax" as usize, 4);
  let sc: i32 = daeFindVar(mPtr, "sc" as usize, 2);
  let nd: i32 = daeFindVar(mPtr, "nd" as usize, 2);
  if (y1 < 0 || fabs(daeGetState(mPtr, y1) - 50.0) > 1e-6) return 2;
  if (y2 < 0 || fabs(daeGetState(mPtr, y2) - 110.0) > 1e-6) return 3;
  if (at12 < 0 || fabs(daeGetState(mPtr, at12) - 3.0) > 1e-6) return 4;
  if (d22 < 0 || fabs(daeGetState(mPtr, d22) - 3.0) > 1e-6) return 5;
  if (i11 < 0 || fabs(daeGetState(mPtr, i11) - 1.0) > 1e-6) return 6;
  if (dp < 0 || fabs(daeGetState(mPtr, dp) - 50.0) > 1e-6) return 7;
  if (cr3 < 0 || fabs(daeGetState(mPtr, cr3) - 1.0) > 1e-6) return 8;
  if (cc3 < 0 || fabs(daeGetState(mPtr, cc3) - 30.0) > 1e-6) return 9;
  // cvec = {2, 4, 6, 8} -> product = 384
  if (pv < 0 || fabs(daeGetState(mPtr, pv) - 384.0) > 1e-6) return 10;
  if (mn < 0 || fabs(daeGetState(mPtr, mn) - 2.0) > 1e-6) return 11;
  if (mx < 0 || fabs(daeGetState(mPtr, mx) - 8.0) > 1e-6) return 12;
  if (sc < 0 || fabs(daeGetState(mPtr, sc) - 42.0) > 1e-6) return 13;
  if (nd < 0 || fabs(daeGetState(mPtr, nd) - 2.0) > 1e-6) return 14;
  return 0;
}

export function test_multi_output_and_redeclare_pkg(): i32 {
  let moPtr: usize = "
    function sumProd
      input Real a;
      input Real b;
      output Real s;
      output Real p;
    algorithm
      s := a + b;
      p := a * b;
    end sumProd;

    package BaseMed
      constant Real k = 2.0;
      type Temp = Real(start = 300.0);
      function scale
        input Real x;
        output Real y;
      algorithm
        y := x * 2.0;
      end scale;
    end BaseMed;

    package CustomMed
      constant Real k = 5.0;
      type Temp = Real(start = 450.0);
      function scale
        input Real x;
        output Real y;
      algorithm
        y := x * 5.0;
      end scale;
    end CustomMed;

    model Vessel
      replaceable package Medium = BaseMed;
      parameter Medium.Temp T;
      Real res;
    equation
      res = Medium.scale(4.0);
    end Vessel;

    model MultiPkgTest
      Real s;
      Real p;
      Vessel v(redeclare package Medium = CustomMed);
    equation
      (s, p) = sumProd(3.0, 4.0);
    end MultiPkgTest;
  " as usize;
  let bp: usize = moFlattenClass(moPtr, cstrLen(moPtr), "MultiPkgTest" as usize, 12, MO_ARRAY_SCALARIZE);
  let mPtr: usize = daeBuilderToModel(bp);
  let outS: ptr<f64> = stdAlloc(64 * 8 * 8) as ptr<f64>;
  if (daeSolve(mPtr, 0.1, 2, outS) < 0) return 1;
  let sv: i32 = daeFindVar(mPtr, "s" as usize, 1);
  let pv: i32 = daeFindVar(mPtr, "p" as usize, 1);
  let vr: i32 = daeFindVar(mPtr, "v.res" as usize, 5);
  let vt: i32 = daeFindVar(mPtr, "v.T" as usize, 3);
  if (sv < 0 || fabs(daeGetState(mPtr, sv) - 7.0) > 1e-6) return 2;
  if (pv < 0 || fabs(daeGetState(mPtr, pv) - 12.0) > 1e-6) return 3;
  if (vr < 0 || fabs(daeGetState(mPtr, vr) - 20.0) > 1e-6) return 4;
  if (vt < 0 || fabs(daeGetState(mPtr, vt) - 450.0) > 1e-6) return 5;
  return 0;
}

export function test_builtins_clocks_lints_lsp(): i32 {
  let moBuf: usize = stdBufNew(1024);
  stdBufStr(moBuf, "
    model BuiltinClk
      parameter Real t0 = tan(0.0);
      parameter Real sg = sign(-3.0);
      parameter Real md = mod(7.0, 4.0);
      parameter Real fl = floor(3.7);
      parameter Real cl = ceil(3.2);
      parameter Real at2 = atan2(0.0, 1.0);
      Real sl;
      Real hm;
      Real cval(start = 1.0);
    equation
      sl = semiLinear(-2.0, 10.0, 3.0);
      hm = homotopy(5.0, 1.0);
      cval = hold(previous(cval)) * 0.0 + 9.0;
      assert(true, " as ptr<u8>);
  stdBufByte(moBuf, 34);
  stdBufStr(moBuf, "ok" as ptr<u8>);
  stdBufByte(moBuf, 34);
  stdBufStr(moBuf, ");
    end BuiltinClk;
  " as ptr<u8>);
  let bp: usize = moFlattenClass(stdBufDataPtr(moBuf), stdBufLen(moBuf), "BuiltinClk" as usize, 10, MO_ARRAY_SCALARIZE);
  let flatB: usize = daePrintFlatMo(bp);
  if (!containsLit(stdBufDataPtr(flatB), stdBufLen(flatB), "assert(" as usize, 7)) return 1;
  if (!containsLit(stdBufDataPtr(flatB), stdBufLen(flatB), "hold(" as usize, 5)) return 2;
  let mPtr: usize = daeBuilderToModel(bp);
  let outS: ptr<f64> = stdAlloc(64 * 8 * 8) as ptr<f64>;
  if (daeSolve(mPtr, 0.1, 2, outS) < 0) return 3;
  let sg: i32 = daeFindVar(mPtr, "sg" as usize, 2);
  let md: i32 = daeFindVar(mPtr, "md" as usize, 2);
  let fl: i32 = daeFindVar(mPtr, "fl" as usize, 2);
  let cl: i32 = daeFindVar(mPtr, "cl" as usize, 2);
  let sl: i32 = daeFindVar(mPtr, "sl" as usize, 2);
  let hm: i32 = daeFindVar(mPtr, "hm" as usize, 2);
  if (sg < 0 || fabs(daeGetState(mPtr, sg) + 1.0) > 1e-6) return 4;
  if (md < 0 || fabs(daeGetState(mPtr, md) - 3.0) > 1e-6) return 5;
  if (fl < 0 || fabs(daeGetState(mPtr, fl) - 3.0) > 1e-6) return 6;
  if (cl < 0 || fabs(daeGetState(mPtr, cl) - 4.0) > 1e-6) return 7;
  if (sl < 0 || fabs(daeGetState(mPtr, sl) + 6.0) > 1e-6) return 8;
  if (hm < 0 || fabs(daeGetState(mPtr, hm) - 5.0) > 1e-6) return 9;

  // Semantic lint checks: M1003, M2003, M3004, M4002, M4005
  let badPtr: usize = "
    model Sub
      parameter Real a = 1.0;
    protected
      parameter Real priv = 2.0;
    end Sub;

    model Bad
      UnknownType u;
      Sub s(a = 1.0, a = 2.0, priv = 3.0);
      Real r1;
      Real r2;
      Real arr[1] = {};
    equation
      connect(r1, r2);
    end Bad;
  " as usize;
  let dbuf: usize = moLspDiagnostics(badPtr, cstrLen(badPtr));
  let dc: i32 = diagBufCount(dbuf);
  let has1003: bool = false;
  let has2003: bool = false;
  let has3004: bool = false;
  let has4002: bool = false;
  let has4005: bool = false;
  for (let i: i32 = 0; i < dc; i += 1) {
    let code: i32 = diagBufCode(dbuf, i);
    if (code == 1003) has1003 = true;
    if (code == 2003) has2003 = true;
    if (code == 3004) has3004 = true;
    if (code == 4002) has4002 = true;
    if (code == 4005) has4005 = true;
  }
  if (!has1003 || !has2003 || !has3004 || !has4002 || !has4005) return 10;

  // LSP Icon/Diagram annotation extraction
  let iconSrc: usize = "
    model MyBlock
      Real x;
      annotation(Icon(coordinateSystem(extent={{-100,-100},{100,100}})));
    end MyBlock;
  " as usize;
  let jBuf: usize = moLspExtractIconJson(iconSrc, cstrLen(iconSrc), "MyBlock" as usize, 7);
  if (!containsLit(stdBufDataPtr(jBuf), stdBufLen(jBuf), "MyBlock" as usize, 7)) return 11;
  if (!containsLit(stdBufDataPtr(jBuf), stdBufLen(jBuf), "Icon" as usize, 4)) return 12;
  return 0;
}

export function main(): i32 {
  let t: usize = testNew("modelica-full-parity" as usize, 20);
  testRun(t, test_dynamic_connect_graph_and_stream(), "dynamic_connect_stream" as usize, 22);
  testRun(t, test_array_comp_and_matrix_algebra(), "array_comp_matrix" as usize, 17);
  testRun(t, test_multi_output_and_redeclare_pkg(), "multi_out_redecl_pkg" as usize, 20);
  testRun(t, test_builtins_clocks_lints_lsp(), "builtins_clocks_lints_lsp" as usize, 25);
  return testFinish(t);
}
