// SPDX-License-Identifier: AGPL-3.0-or-later
import { stdAlloc } from "../std/alloc/arena";
import { fabs } from "../std/math/elementary";
import { diagBufCode, diagBufCount, stdBufDataPtr, stdBufLen } from "../std/text/buf";
import { daeBuilderToModel } from "../std/dae/dae-builder";
import { daeFindVar, daeGetState, daeSolve } from "../std/dae/dae-model";
import { daePrintFlatMo } from "../std/dae/dae-printer";
import { moFlattenClass } from "../languages/modelica/flattener/flattener";
import { MO_ARRAY_SCALARIZE } from "../languages/modelica/flattener/state";
import { moLspDiagnostics } from "../languages/modelica/lsp-service";
import { testFinish, testNew, testRun } from "../std/test/assert";

function cstrLen(p: usize): i32 {
  let n: i32 = 0;
  while (load<u8>(p + (n as usize)) != (0u8)) n += 1;
  return n;
}

function hasDiagCode(diagPtr: usize, code: i32): bool {
  let cnt: i32 = diagBufCount(diagPtr);
  for (let i: i32 = 0; i < cnt; i += 1) {
    if (diagBufCode(diagPtr, i) == code) return true;
  }
  return false;
}

export function test_imports_and_encapsulated(): i32 {
  let moPtr: usize = "
    package ConstantsPkg
      constant Real k = 3.0;
    end ConstantsPkg;

    package PhysicsPkg
      model Gain
        parameter Real g = 2.0;
        Real u;
        Real y;
      equation
        y = g * u;
      end Gain;
    end PhysicsPkg;

    model SysImport
      import PhysicsPkg.Gain;
      import CP = ConstantsPkg;
      import PhysicsPkg.*;
      Gain g1(g = CP.k);
    equation
      g1.u = 4.0;
    end SysImport;
  " as usize;
  let bp: usize = moFlattenClass(moPtr, cstrLen(moPtr), "SysImport" as usize, 9, MO_ARRAY_SCALARIZE);
  let mPtr: usize = daeBuilderToModel(bp);
  let outS: ptr<f64> = stdAlloc(32 * 8 * 8) as ptr<f64>;
  if (daeSolve(mPtr, 0.1, 2, outS) < 0) return 1;
  let vy: i32 = daeFindVar(mPtr, "g1.y" as usize, 4);
  if (vy < 0 || fabs(daeGetState(mPtr, vy) - 12.0) > 1e-6) return 2;

  // encapsulated package blocks unqualified outer scope visibility while import reaches outside
  let encMo: usize = "
    model OuterSecret
      Real a = 1.0;
    end OuterSecret;

    encapsulated package Isolated
      import OuterSecret;
      model OK
        OuterSecret s;
      end OK;
    end Isolated;
  " as usize;
  let ebp: usize = moFlattenClass(encMo, cstrLen(encMo), "Isolated.OK" as usize, 11, MO_ARRAY_SCALARIZE);
  let emPtr: usize = daeBuilderToModel(ebp);
  if (daeSolve(emPtr, 0.1, 2, outS) < 0) return 3;
  let sa: i32 = daeFindVar(emPtr, "s.a" as usize, 3);
  if (sa < 0 || fabs(daeGetState(emPtr, sa) - 1.0) > 1e-6) return 4;
  return 0;
}

export function test_enum_record_and_operator_record(): i32 {
  let moPtr: usize = "
    type Mode = enumeration(Off, Low, High);

    operator record Complex
      Real re;
      Real im;
      encapsulated operator function '+'
        input Complex c1;
        input Complex c2;
        output Complex res;
      algorithm
        res.re := c1.re + c2.re;
        res.im := c1.im + c2.im;
      end '+';
    end Complex;

    model EnumRecTest
      Mode m = Mode.High;
      Integer mIdx;
      Complex a = Complex(1.5, 2.5);
      Complex b(re = 3.5, im = -0.5);
      Complex c;
    equation
      mIdx = Integer(m);
      c = a + b;
    end EnumRecTest;
  " as usize;
  let bp: usize = moFlattenClass(moPtr, cstrLen(moPtr), "EnumRecTest" as usize, 11, MO_ARRAY_SCALARIZE);
  let mPtr: usize = daeBuilderToModel(bp);
  let outS: ptr<f64> = stdAlloc(64 * 8 * 8) as ptr<f64>;
  if (daeSolve(mPtr, 0.1, 2, outS) < 0) return 1;
  let vm: i32 = daeFindVar(mPtr, "mIdx" as usize, 4);
  let vre: i32 = daeFindVar(mPtr, "c.re" as usize, 4);
  let vim: i32 = daeFindVar(mPtr, "c.im" as usize, 4);
  if (vm < 0 || fabs(daeGetState(mPtr, vm) - 3.0) > 1e-6) return 2;
  if (vre < 0 || fabs(daeGetState(mPtr, vre) - 5.0) > 1e-6) return 3;
  if (vim < 0 || fabs(daeGetState(mPtr, vim) - 2.0) > 1e-6) return 4;
  return 0;
}

export function test_redeclare_final_each_inner_outer(): i32 {
  let moPtr: usize = "
    partial model BaseLaw
      Real u;
      Real y;
    end BaseLaw;

    model LinearLaw
      extends BaseLaw;
      parameter Real k = 2.0;
    equation
      y = k * u;
    end LinearLaw;

    model QuadLaw
      extends BaseLaw;
      final parameter Real k = 3.0;
    equation
      y = k * u * u;
    end QuadLaw;

    model ChildOuter
      outer parameter Real g = 1.0;
      Real x;
    equation
      x = g * 2.0;
    end ChildOuter;

    model Plant
      inner parameter Real g = 9.5;
      replaceable LinearLaw law constrainedby BaseLaw;
      ChildOuter children[2](each g = g);
      Real vec[2](each start = 0.0);
    equation
      law.u = 2.0;
      vec = {1.0, 2.0};
    end Plant;

    model PlantQuad
      extends Plant(redeclare QuadLaw law);
    end PlantQuad;
  " as usize;
  let bp: usize = moFlattenClass(moPtr, cstrLen(moPtr), "PlantQuad" as usize, 9, MO_ARRAY_SCALARIZE);
  let mPtr: usize = daeBuilderToModel(bp);
  let outS: ptr<f64> = stdAlloc(64 * 8 * 8) as ptr<f64>;
  if (daeSolve(mPtr, 0.1, 2, outS) < 0) return 1;
  let ly: i32 = daeFindVar(mPtr, "law.y" as usize, 5);
  let cx: i32 = daeFindVar(mPtr, "children[1].x" as usize, 13);
  if (ly < 0 || fabs(daeGetState(mPtr, ly) - 12.0) > 1e-6) return 2;
  if (cx < 0 || fabs(daeGetState(mPtr, cx) - 19.0) > 1e-6) return 3;
  return 0;
}

export function test_algorithms_and_external(): i32 {
  let moPtr: usize = "
    function cAdd
      input Real a;
      input Real b;
      output Real y;
      external;
    end cAdd;

    function sumWhile
      input Integer n;
      output Integer acc;
    protected
      Integer i;
    algorithm
      acc := 0;
      i := 1;
      while i <= n loop
        acc := acc + i;
        i := i + 1;
        if i > 4 then
          break;
        end if;
      end while;
    end sumWhile;

    model AlgSys
      Real q(start = 0.0);
      Real s;
      Real extFlag;
      discrete Integer trig(start = 0);
    algorithm
      when time > 0.25 then
        trig := 1;
      elsewhen time > 0.10 then
        trig := 2;
      end when;
    equation
      der(q) = 1.0;
      s = Real(sumWhile(10));
      extFlag = 1.0;
    end AlgSys;
  " as usize;
  let bp: usize = moFlattenClass(moPtr, cstrLen(moPtr), "AlgSys" as usize, 6, MO_ARRAY_SCALARIZE);
  let flatB: usize = daePrintFlatMo(bp);
  if (stdBufLen(flatB) < 20) return 1;
  let mPtr: usize = daeBuilderToModel(bp);
  let outS: ptr<f64> = stdAlloc(64 * 16 * 8) as ptr<f64>;
  if (daeSolve(mPtr, 0.5, 10, outS) <= 0) return 2;
  let vs: i32 = daeFindVar(mPtr, "s" as usize, 1);
  let vt: i32 = daeFindVar(mPtr, "trig" as usize, 4);
  // 1 + 2 + 3 + 4 = 10
  if (vs < 0 || fabs(daeGetState(mPtr, vs) - 10.0) > 1e-6) return 3;
  if (vt < 0 || fabs(daeGetState(mPtr, vt) - 1.0) > 1e-6) return 4;
  return 0;
}

export function test_semantic_lints_m2002_to_m5001(): i32 {
  // M2002: variable not found
  let m2002Mo: usize = "model E1 Real x; equation x = unknownVar; end E1;" as usize;
  if (!hasDiagCode(moLspDiagnostics(m2002Mo, cstrLen(m2002Mo)), 2002)) return 1;

  // M2004: modifier not found
  let m2004Mo: usize = "model Sub Real p; end Sub; model E2 Sub s(noSuchField = 1.0); end E2;" as usize;
  if (!hasDiagCode(moLspDiagnostics(m2004Mo, cstrLen(m2004Mo)), 2004)) return 2;

  // M3001 / M3002: type mismatch in binding / modifier
  let m3001Mo: usize = "model E3 Real x = true; end E3;" as usize;
  if (!hasDiagCode(moLspDiagnostics(m3001Mo, cstrLen(m3001Mo)), 3001)) return 3;
  let m3002Mo: usize = "model Sub Real a; end Sub; model E4 Sub s(a = true); end E4;" as usize;
  if (!hasDiagCode(moLspDiagnostics(m3002Mo, cstrLen(m3002Mo)), 3002)) return 4;

  // M3003: connector not plug-compatible
  let m3003Mo: usize = "
    connector C1 Real v; end C1;
    connector C2 Real v; Real extra; end C2;
    model E5 C1 a; C2 b; equation connect(a, b); end E5;
  " as usize;
  if (!hasDiagCode(moLspDiagnostics(m3003Mo, cstrLen(m3003Mo)), 3003)) return 5;

  // M3006: function arg type mismatch
  let m3006Mo: usize = "
    function fnReal input Real x; output Real y; algorithm y := x; end fnReal;
    model E6 Real y; equation y = fnReal(true); end E6;
  " as usize;
  if (!hasDiagCode(moLspDiagnostics(m3006Mo, cstrLen(m3006Mo)), 3006)) return 6;

  // M5001: equation type mismatch
  let m5001Mo: usize = "model E7 Real x; equation x = true; end E7;" as usize;
  if (!hasDiagCode(moLspDiagnostics(m5001Mo, cstrLen(m5001Mo)), 5001)) return 7;

  return 0;
}

export function main(): i32 {
  let t: usize = testNew("modelica-omc-parity" as usize, 19);
  testRun(t, test_imports_and_encapsulated(), "imports_encapsulated" as usize, 20);
  testRun(t, test_enum_record_and_operator_record(), "enum_record_op" as usize, 14);
  testRun(t, test_redeclare_final_each_inner_outer(), "redeclare_final_each_inner_outer" as usize, 32);
  testRun(t, test_algorithms_and_external(), "algorithms_external" as usize, 19);
  testRun(t, test_semantic_lints_m2002_to_m5001(), "semantic_lints_m2002_to_m5001" as usize, 28);
  return testFinish(t);
}
