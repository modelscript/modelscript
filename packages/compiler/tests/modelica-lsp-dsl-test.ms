// SPDX-License-Identifier: AGPL-3.0-or-later
import { stdAlloc } from "../std/alloc/arena";
import { fabs } from "../std/math/elementary";
import { diagBufCount, stdBufDataPtr, stdBufLen } from "../std/text/buf";
import { daeFindVar, daeGetState, daeSolve } from "../std/dae/dae-model";
import { daeBuilderToModel } from "../std/dae/dae-builder";
import { dbSimplify } from "../std/dae/simplify";
import { msDslCheckUnits, msDslCompile } from "../std/dae/ms-dsl";
import { moLspDefinitionOffset, moLspDiagnostics, moLspHover } from "../languages/modelica/lsp-service";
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

export function test_ms_dsl_and_units(): i32 {
  if (!msDslCheckUnits("m" as usize, 1, "cm" as usize, 2)) return 1;
  if (msDslCheckUnits("m" as usize, 1, "s" as usize, 1)) return 2;

  let moPlant: usize = "
    model GainBlock
      parameter Real k = 4.0;
      Real u;
      Real y;
    equation
      y = k * u;
    end GainBlock;
  " as usize;

  let msSrc: usize = "
    model Drive
      use modelica GainBlock as g;
      parameter Real amp = 3.0;
      Real pos [m] = 0.0;
    equation
      g.u = amp;
      der(pos) = g.y - pos;
    end Drive;
  " as usize;

  let bp: usize = msDslCompile(
    msSrc, cstrLen(msSrc),
    "Drive" as usize, 5,
    moPlant, cstrLen(moPlant)
  );
  dbSimplify(bp);
  let mPtr: usize = daeBuilderToModel(bp);
  let outS: ptr<f64> = stdAlloc(64 * 8 * 8) as ptr<f64>;
  if (daeSolve(mPtr, 1.0, 50, outS) <= 0) return 3;
  let posId: i32 = daeFindVar(mPtr, "pos" as usize, 3);
  // der(pos) = 12 - pos, pos(0) = 0 => pos(1) ~= 12 * (1 - e^-1) ~= 7.5854
  if (posId < 0 || fabs(daeGetState(mPtr, posId) - 7.5854) > 0.25) return 4;
  return 0;
}

export function test_mo_lsp_service(): i32 {
  let cleanMo: usize = "
    connector Pin
      Real v;
    end Pin;
    model Foo
      Pin p;
    end Foo;
  " as usize;
  let cleanLen: i32 = cstrLen(cleanMo);
  let cleanDiags: usize = moLspDiagnostics(cleanMo, cleanLen);
  if (diagBufCount(cleanDiags) != 0) return 1;

  let off: i32 = moLspDefinitionOffset(cleanMo, cleanLen, "Foo" as usize, 3);
  if (off <= 0) return 2;

  let hov: usize = moLspHover(cleanMo, cleanLen, "Pin" as usize, 3);
  if (!containsSub(stdBufDataPtr(hov), stdBufLen(hov), "connector Pin" as usize, 13)) return 3;

  let badMo: usize = "model Bad Real a; Real a; end Bad;" as usize;
  let badDiags: usize = moLspDiagnostics(badMo, cstrLen(badMo));
  if (diagBufCount(badDiags) != 1) return 4;
  return 0;
}

export function main(): i32 {
  let t: usize = testNew("modelica-lsp-dsl" as usize, 16);
  testRun(t, test_ms_dsl_and_units(), "ms_dsl_and_units" as usize, 16);
  testRun(t, test_mo_lsp_service(), "mo_lsp_service" as usize, 14);
  return testFinish(t);
}
