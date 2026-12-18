// SPDX-License-Identifier: AGPL-3.0-or-later
import { stdAlloc, stdSliceEq } from "../std/alloc/arena";
import { omcParseHeader, omcRunSingleFile } from "../languages/modelica/omc-runner";
import { testCheck, testEqI32, testFinish, testNew, testRun } from "../std/test/assert";

function cstrLen(p: usize): i32 {
  let n: i32 = 0;
  while (load<u8>(p + (n as usize)) != (0u8)) n += 1;
  return n;
}

export function test_omc_header_parser(): i32 {
  let samplePtr: usize = "
// name:     BouncingBall
// status:   correct
// xfail:    false
// Result:
// class BouncingBall
// endResult
  " as usize;
  let nameBuf: usize = stdAlloc(128);
  let nameLenBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let statusBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let xfailBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let hasRes: i32 = omcParseHeader(samplePtr, cstrLen(samplePtr), nameBuf, nameLenBox, statusBox, xfailBox);
  if (hasRes != 1) return 1;
  if (nameLenBox[0] != 12 || !stdSliceEq(nameBuf, 12, "BouncingBall" as usize, 12)) return 2;
  if (statusBox[0] != 1 || xfailBox[0] != 0) return 3;
  return 0;
}

export function main(): i32 {
  let t: usize = testNew("omc-harness" as usize, 11);
  testRun(t, test_omc_header_parser(), "omc_header_parser" as usize, 17);

  let p1: usize = "languages/modelica/testsuite/OpenModelica/flattening/modelica/equations/Circle.mo" as usize;
  testEqI32(t, omcRunSingleFile(p1, cstrLen(p1), false), 0, "omc_Circle_mo" as usize, 13);

  let p2: usize = "languages/modelica/testsuite/OpenModelica/flattening/modelica/equations/BouncingBall.mo" as usize;
  testEqI32(t, omcRunSingleFile(p2, cstrLen(p2), false), 0, "omc_BouncingBall_mo" as usize, 19);
  return testFinish(t);
}
