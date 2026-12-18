// SPDX-License-Identifier: AGPL-3.0-or-later
// Standalone ModelScript Unit & Integration Test Harness (`msx test`).

import { stdAlloc, stdArenaInit as arenaInit, stdHostEprint as host_eprint, stdHostPrint as host_print } from "../alloc/arena";
import { fabs } from "../math/elementary";
import { StdBuf, stdBufDataPtr, stdBufI32, stdBufLen, stdBufNew, stdBufSlice, stdBufStr } from "../text/buf";

export struct TestRunner {
  suitePtr: usize;
  suiteLen: i32;
  passed: i32;
  failed: i32;
}

export function testNew(suitePtr: usize, suiteLen: i32): usize {
  arenaInit(32);
  let tp: usize = stdAlloc(sizeof(TestRunner));
  let t: TestRunner = (tp as TestRunner);
  t.suitePtr = suitePtr;
  t.suiteLen = suiteLen;
  t.passed = 0;
  t.failed = 0;
  return tp;
}

export function testCheck(tPtr: usize, ok: bool, labelPtr: usize, labelLen: i32): void {
  let t: TestRunner = (tPtr as TestRunner);
  if (ok) {
    t.passed += 1;
    return;
  }
  t.failed += 1;
  let b: StdBuf = stdBufNew(128);
  stdBufStr(b, "  FAIL: " as ptr<u8>);
  stdBufSlice(b, labelPtr, labelLen);
  stdBufByte(b, 10);
  host_eprint(stdBufDataPtr(b), stdBufLen(b));
}

export function testEqI32(tPtr: usize, actual: i32, expected: i32, labelPtr: usize, labelLen: i32): void {
  let t: TestRunner = (tPtr as TestRunner);
  if (actual == expected) {
    t.passed += 1;
    return;
  }
  t.failed += 1;
  let b: StdBuf = stdBufNew(160);
  stdBufStr(b, "  FAIL: " as ptr<u8>);
  stdBufSlice(b, labelPtr, labelLen);
  stdBufStr(b, " (got " as ptr<u8>);
  stdBufI32(b, actual);
  stdBufStr(b, ", expected " as ptr<u8>);
  stdBufI32(b, expected);
  stdBufStr(b, ")" as ptr<u8>);
  stdBufByte(b, 10);
  host_eprint(stdBufDataPtr(b), stdBufLen(b));
}

export function testNearF64(tPtr: usize, actual: f64, expected: f64, tol: f64, labelPtr: usize, labelLen: i32): void {
  testCheck(tPtr, fabs(actual - expected) <= tol, labelPtr, labelLen);
}

export function testRun(tPtr: usize, rc: i32, labelPtr: usize, labelLen: i32): void {
  testEqI32(tPtr, rc, 0, labelPtr, labelLen);
}

export function testFinish(tPtr: usize): i32 {
  let t: TestRunner = (tPtr as TestRunner);
  let total: i32 = t.passed + t.failed;
  let b: StdBuf = stdBufNew(160);
  if (t.failed == 0) {
    stdBufStr(b, "PASS: " as ptr<u8>);
    stdBufSlice(b, t.suitePtr, t.suiteLen);
    stdBufStr(b, " (" as ptr<u8>);
    stdBufI32(b, t.passed);
    stdBufStr(b, "/" as ptr<u8>);
    stdBufI32(b, total);
    stdBufStr(b, ")" as ptr<u8>);
    stdBufByte(b, 10);
    host_print(stdBufDataPtr(b), stdBufLen(b));
    return 0;
  }
  stdBufStr(b, "FAIL: " as ptr<u8>);
  stdBufSlice(b, t.suitePtr, t.suiteLen);
  stdBufStr(b, " (" as ptr<u8>);
  stdBufI32(b, t.failed);
  stdBufStr(b, "/" as ptr<u8>);
  stdBufI32(b, total);
  stdBufStr(b, " failed)" as ptr<u8>);
  stdBufByte(b, 10);
  host_eprint(stdBufDataPtr(b), stdBufLen(b));
  return 1;
}
