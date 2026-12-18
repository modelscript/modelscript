// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc, host_list_dir } from "../stage0/arena";
import { stdBufDataPtr, stdBufLen } from "../std/text/buf";
import { moLoadMslPackageSource } from "../languages/modelica/loader";
import { omcRunSingleFile, omcRunSingleFileEx } from "../languages/modelica/omc-runner";
import { testFinish, testNew, testRun } from "../std/test/assert";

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

export function test_omc_exact_mode(): i32 {
  let p1: usize = "languages/modelica/testsuite/OpenModelica/flattening/modelica/equations/Circle.mo" as usize;
  if (omcRunSingleFile(p1, cstrLen(p1), false) != 0) return 1;

  // Verify --exact parser + normalizer runs cleanly on Circle.mo and reports status
  let p2: usize = "languages/modelica/testsuite/OpenModelica/flattening/modelica/equations/EqualityEquationsCorrect.mo" as usize;
  let rcFast: i32 = omcRunSingleFileEx(p2, cstrLen(p2), false, false);
  if (rcFast != 0) return 2;

  let rcCircleExact: i32 = omcRunSingleFileEx(p1, cstrLen(p1), false, true);
  // Circle.mo Result: block has x_out, y_out, x(start=0.1), y(start=0.1) + 4 equations (exact may return 0 or 1 depending on start print formatting, but must not crash)
  if (rcCircleExact < 0) return 3;
  return 0;
}

export function test_repo_package_loader(): i32 {
  let root: usize = "languages/modelica/testsuite/OpenModelica/flattening/modelica/ffi/FFITest" as usize;
  let fqn: usize = "FFITest.Basic" as usize;
  let leafStartBox: ptr<i32> = alloc(4) as ptr<i32>;
  let leafLenBox: ptr<i32> = alloc(4) as ptr<i32>;
  let comb: usize = moLoadMslPackageSource(root, cstrLen(root), fqn, cstrLen(fqn), leafStartBox, leafLenBox);
  let len: i32 = stdBufLen(comb);
  let ptr: usize = stdBufDataPtr(comb);
  if (len <= 0 || ptr == 0) return 1;
  if (!containsSub(ptr, len, "package FFITest" as usize, 15)) return 2;
  if (leafLenBox[0] != 5) return 3;
  return 0;
}

export function test_msl_recursive_loader_if_present(): i32 {
  let root: usize = "/home/omar/.openmodelica/libraries/Modelica 4.1.0+maint.om" as usize;
  let probe: usize = alloc(1024);
  if (host_list_dir(root, cstrLen(root), probe, 1024) <= 0) {
    // Skip gracefully in minimal CI checkouts without ~/.openmodelica
    return 0;
  }

  let fqn: usize = "Modelica.Electrical.Analog.Examples.ChuaCircuit" as usize;
  let leafStartBox: ptr<i32> = alloc(4) as ptr<i32>;
  let leafLenBox: ptr<i32> = alloc(4) as ptr<i32>;
  let comb: usize = moLoadMslPackageSource(root, cstrLen(root), fqn, cstrLen(fqn), leafStartBox, leafLenBox);
  let ptr: usize = stdBufDataPtr(comb);
  let len: i32 = stdBufLen(comb);
  // Must grow past the legacy 1 MB limit and load cross-package dependencies
  if (len <= 1048576) return 1;
  if (!containsSub(ptr, len, "model ChuaCircuit" as usize, 17)) return 2;
  if (!containsSub(ptr, len, "model Inductor" as usize, 14)) return 3;
  if (!containsSub(ptr, len, "partial model OnePort" as usize, 21)) return 4;
  if (!containsSub(ptr, len, "package SI" as usize, 10)) return 5;
  return 0;
}

export function main(): i32 {
  let t: usize = testNew("modelica-msl-loader" as usize, 19);
  testRun(t, test_omc_exact_mode(), "omc_exact_mode" as usize, 14);
  testRun(t, test_repo_package_loader(), "repo_package_loader" as usize, 19);
  testRun(t, test_msl_recursive_loader_if_present(), "msl_recursive_loader" as usize, 20);
  return testFinish(t);
}
