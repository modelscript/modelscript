// SPDX-License-Identifier: AGPL-3.0-or-later
import { stdAlloc } from "../std/alloc/arena";
import { fabs } from "../std/math/elementary";
import { daeFindVar, daeGetState, daeSolve } from "../std/dae/dae-model";
import { daeBuilderToModel, dbFindVar, dbVarShape } from "../std/dae/dae-builder";
import { shapeGetDim, shapeNumel } from "../std/dae/shape";
import { moFlattenClass } from "../languages/modelica/flattener/flattener";
import { MO_ARRAY_PRESERVE, MO_ARRAY_SCALARIZE } from "../languages/modelica/flattener/state";
import { testFinish, testNew, testRun } from "../std/test/assert";

function cstrLen(p: usize): i32 {
  let n: i32 = 0;
  while (load<u8>(p + (n as usize)) != (0u8)) n += 1;
  return n;
}

export function test_nested_inside_outside_connect(): i32 {
  let moPtr: usize = "
    connector Pin
      Real v;
      flow Real i;
    end Pin;

    partial model TwoPin
      Pin p;
      Pin n;
      Real v;
    equation
      v = p.v - n.v;
      p.i + n.i = 0.0;
    end TwoPin;

    model Resistor
      extends TwoPin;
      parameter Real R = 10.0;
    equation
      R * p.i = v;
    end Resistor;

    model VSource
      extends TwoPin;
      parameter Real V = 10.0;
    equation
      v = V;
    end VSource;

    model Ground
      Pin p;
    equation
      p.v = 0.0;
    end Ground;

    model HalfBridge
      Pin p;
      Pin n;
      Resistor r1(R = 10.0);
    equation
      connect(p, r1.p);
      connect(r1.n, n);
    end HalfBridge;

    model Sys
      VSource src(V = 10.0);
      HalfBridge hb;
      Resistor load(R = 10.0);
      Ground gnd;
    equation
      connect(src.p, hb.p);
      connect(hb.n, load.p);
      connect(load.n, gnd.p);
      connect(src.n, gnd.p);
    end Sys;
  " as usize;
  let bp: usize = moFlattenClass(moPtr, cstrLen(moPtr), "Sys" as usize, 3, MO_ARRAY_SCALARIZE);
  let mPtr: usize = daeBuilderToModel(bp);
  let outS: ptr<f64> = stdAlloc(64 * 8 * 8) as ptr<f64>;
  if (daeSolve(mPtr, 0.1, 2, outS) < 0) return 1;
  let midV: i32 = daeFindVar(mPtr, "hb.n.v" as usize, 6);
  let loadI: i32 = daeFindVar(mPtr, "load.p.i" as usize, 8);
  let hbpI: i32 = daeFindVar(mPtr, "hb.p.i" as usize, 6);
  if (midV < 0 || fabs(daeGetState(mPtr, midV) - 5.0) > 1e-6) return 2;
  if (loadI < 0 || fabs(daeGetState(mPtr, loadI) - 0.5) > 1e-6) return 3;
  if (hbpI < 0 || fabs(daeGetState(mPtr, hbpI) - 0.5) > 1e-6) return 4;
  return 0;
}

export function test_array_pins_for_connect(): i32 {
  let moPtr: usize = "
    connector BusPin
      Real v[2];
      flow Real i[2];
    end BusPin;

    model PairBus
      BusPin a[2];
      BusPin b[2];
    equation
      a[1].v[1] = 3.0;
      a[1].v[2] = 4.0;
      a[2].v[1] = 5.0;
      a[2].v[2] = 6.0;
      a[1].i[1] = 1.0;
      a[1].i[2] = 2.0;
      a[2].i[1] = 0.5;
      a[2].i[2] = 1.5;
      for k in 1:2 loop
        connect(a[k], b[k]);
      end for;
    end PairBus;
  " as usize;
  let bp: usize = moFlattenClass(moPtr, cstrLen(moPtr), "PairBus" as usize, 7, MO_ARRAY_SCALARIZE);
  let mPtr: usize = daeBuilderToModel(bp);
  let outS: ptr<f64> = stdAlloc(64 * 8 * 8) as ptr<f64>;
  if (daeSolve(mPtr, 0.1, 2, outS) < 0) return 1;
  let bv: i32 = daeFindVar(mPtr, "b[1].v[2]" as usize, 9);
  let bi: i32 = daeFindVar(mPtr, "b[2].i[2]" as usize, 9);
  if (bv < 0 || fabs(daeGetState(mPtr, bv) - 4.0) > 1e-6) return 2;
  if (bi < 0 || fabs(daeGetState(mPtr, bi) + 1.5) > 1e-6) return 3;
  return 0;
}

export function test_user_fn_and_record(): i32 {
  let moPtr: usize = "
    record Point
      Real x;
      Real y;
    end Point;

    function scaleAdd
      input Point p;
      input Real k;
      output Real out;
    algorithm
      out := p.x * k + p.y;
    end scaleAdd;

    function clampAbs
      input Real x;
      output Real y;
    algorithm
      if x >= 0.0 then
        y := x;
      else
        y := -x;
      end if;
    end clampAbs;

    model FnRecTest
      Point p1 = Point(3.0, 4.0);
      Point p2;
      Real s1;
      Real s2;
      Real t_sym;
    equation
      p2 = Point(y = 5.0, x = 2.0);
      s1 = scaleAdd(p1, 10.0);
      s2 = scaleAdd(Point(1.0, 2.0), 5.0);
      t_sym = clampAbs(-time - 1.0);
    end FnRecTest;
  " as usize;
  let bp: usize = moFlattenClass(moPtr, cstrLen(moPtr), "FnRecTest" as usize, 9, MO_ARRAY_SCALARIZE);
  let mPtr: usize = daeBuilderToModel(bp);
  let outS: ptr<f64> = stdAlloc(64 * 8 * 8) as ptr<f64>;
  if (daeSolve(mPtr, 0.5, 2, outS) < 0) return 1;
  let p2x: i32 = daeFindVar(mPtr, "p2.x" as usize, 4);
  let s1: i32 = daeFindVar(mPtr, "s1" as usize, 2);
  let s2: i32 = daeFindVar(mPtr, "s2" as usize, 2);
  let ts: i32 = daeFindVar(mPtr, "t_sym" as usize, 5);
  if (p2x < 0 || fabs(daeGetState(mPtr, p2x) - 2.0) > 1e-6) return 2;
  if (s1 < 0 || fabs(daeGetState(mPtr, s1) - 34.0) > 1e-6) return 3;
  if (s2 < 0 || fabs(daeGetState(mPtr, s2) - 7.0) > 1e-6) return 4;
  if (ts < 0 || fabs(daeGetState(mPtr, ts) - 1.5) > 1e-6) return 5;
  return 0;
}

export function test_nd_arrays_slices_ctors(): i32 {
  let moPtr: usize = "
    model NdTest
      Real A[2, 3] = {{1.0, 2.0, 3.0}, {4.0, 5.0, 6.0}};
      Real f[3] = fill(7.0, 3);
      Real l[3] = linspace(0.0, 10.0, 3);
      Real csum;
      Real rsum;
      Real sslice[2];
      Real zsum;
      Real fsum;
      Real lsum;
    equation
      csum = sum(A[:, 2]);
      rsum = sum(A[2, 2:3]);
      sslice = A[:, 3];
      zsum = sum(zeros(3)) + sum(ones(2, 2));
      fsum = sum(f);
      lsum = sum(l);
    end NdTest;
  " as usize;
  let bpPres: usize = moFlattenClass(moPtr, cstrLen(moPtr), "NdTest" as usize, 6, MO_ARRAY_PRESERVE);
  let vidA: i32 = dbFindVar(bpPres, "A" as usize, 1);
  let shA: usize = dbVarShape(bpPres, vidA) if vidA >= 0 else 0;
  if (shA == 0 || shapeGetDim(shA, 0) != 2 || shapeGetDim(shA, 1) != 3 || shapeNumel(shA) != 6) return 1;

  let bp: usize = moFlattenClass(moPtr, cstrLen(moPtr), "NdTest" as usize, 6, MO_ARRAY_SCALARIZE);
  let mPtr: usize = daeBuilderToModel(bp);
  let outS: ptr<f64> = stdAlloc(64 * 8 * 8) as ptr<f64>;
  if (daeSolve(mPtr, 0.1, 2, outS) < 0) return 2;
  let csum: i32 = daeFindVar(mPtr, "csum" as usize, 4);
  let rsum: i32 = daeFindVar(mPtr, "rsum" as usize, 4);
  let s1: i32 = daeFindVar(mPtr, "sslice[1]" as usize, 9);
  let s2: i32 = daeFindVar(mPtr, "sslice[2]" as usize, 9);
  let zsum: i32 = daeFindVar(mPtr, "zsum" as usize, 4);
  let fsum: i32 = daeFindVar(mPtr, "fsum" as usize, 4);
  let lsum: i32 = daeFindVar(mPtr, "lsum" as usize, 4);
  if (csum < 0 || fabs(daeGetState(mPtr, csum) - 7.0) > 1e-6) return 3;
  if (rsum < 0 || fabs(daeGetState(mPtr, rsum) - 11.0) > 1e-6) return 4;
  if (s1 < 0 || fabs(daeGetState(mPtr, s1) - 3.0) > 1e-6) return 5;
  if (s2 < 0 || fabs(daeGetState(mPtr, s2) - 6.0) > 1e-6) return 6;
  if (zsum < 0 || fabs(daeGetState(mPtr, zsum) - 4.0) > 1e-6) return 7;
  if (fsum < 0 || fabs(daeGetState(mPtr, fsum) - 21.0) > 1e-6) return 8;
  if (lsum < 0 || fabs(daeGetState(mPtr, lsum) - 15.0) > 1e-6) return 9;
  return 0;
}

export function main(): i32 {
  let t: usize = testNew("modelica-arrays-fn" as usize, 18);
  testRun(t, test_nested_inside_outside_connect(), "nested_inside_outside_connect" as usize, 29);
  testRun(t, test_array_pins_for_connect(), "array_pins_for_connect" as usize, 22);
  testRun(t, test_user_fn_and_record(), "user_fn_and_record" as usize, 18);
  testRun(t, test_nd_arrays_slices_ctors(), "nd_arrays_slices_ctors" as usize, 22);
  return testFinish(t);
}
