// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc, host_read_file } from "../stage0/arena";
import { CstArena } from "../dsl/linear-cst";
import {
  aotGlrCountErrors,
  aotGlrLastArena,
  aotGlrNumProds,
  aotGlrNumStates,
  parseWithAotGlr,
} from "../languages/modelica/glr-tables";
import { testFinish, testNew, testRun } from "../std/test/assert";

function cstrLen(p: usize): i32 {
  let n: i32 = 0;
  while (load<u8>(p + (n as usize)) != (0u8)) n += 1;
  return n;
}

function checkGlrParse(srcPtr: usize, srcLen: i32): i32 {
  let root: i32 = parseWithAotGlr(srcPtr, srcLen);
  if (root < 0) return 1;
  let arena: usize = aotGlrLastArena();
  if (arena == 0) return 2;
  let ca: CstArena = (arena as CstArena);
  if (ca.nodeCount <= 0) return 3;
  if (aotGlrCountErrors(root, 0) != 0) return 4;
  return 0;
}

function checkGlrFile(pathPtr: usize, pathLen: i32): i32 {
  let cap: i32 = 131072;
  let buf: usize = alloc(cap);
  let n: i32 = host_read_file(pathPtr, pathLen, buf, cap);
  if (n <= 0) return 10;
  return checkGlrParse(buf, n);
}

export function test_glr_table_stats(): i32 {
  if (aotGlrNumStates() <= 100 || aotGlrNumProds() <= 100) return 1;
  return 0;
}

export function test_glr_omc_files(): i32 {
  let p1: usize = "languages/modelica/testsuite/OpenModelica/flattening/modelica/equations/BouncingBall.mo" as usize;
  if (checkGlrFile(p1, cstrLen(p1)) != 0) return 1;
  let p2: usize = "languages/modelica/testsuite/OpenModelica/flattening/modelica/equations/Circle.mo" as usize;
  if (checkGlrFile(p2, cstrLen(p2)) != 0) return 2;
  return 0;
}

export function test_glr_rc_and_enum_record(): i32 {
  let rcMo: usize = "
    within ;
    package Elec
      connector Pin
        Real v;
        flow Real i;
      end Pin;
      model Resistor
        parameter Real R = 100.0;
        Pin p, n;
      equation
        p.v - n.v = R * p.i;
        p.i + n.i = 0.0;
      end Resistor;
    end Elec;
  " as usize;
  if (checkGlrParse(rcMo, cstrLen(rcMo)) != 0) return 1;

  let enumRecMo: usize = "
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
    model Test
      import Elec.Resistor;
      Mode m = Mode.High;
      Real arr[4] = {i * 2.0 for i in 1:4};
      Real M[2, 2] = [1, 2; 3, 4];
      Real Mt[2, 2] = M';
    equation
      when m == Mode.High then
        reinit(Mt[1, 1], 0.0);
      end when;
    end Test;
  " as usize;
  if (checkGlrParse(enumRecMo, cstrLen(enumRecMo)) != 0) return 2;
  return 0;
}

export function main(): i32 {
  let t: usize = testNew("modelica-glr" as usize, 12);
  testRun(t, test_glr_table_stats(), "glr_table_stats" as usize, 15);
  testRun(t, test_glr_omc_files(), "glr_omc_files" as usize, 13);
  testRun(t, test_glr_rc_and_enum_record(), "glr_rc_enum_record" as usize, 18);
  return testFinish(t);
}
