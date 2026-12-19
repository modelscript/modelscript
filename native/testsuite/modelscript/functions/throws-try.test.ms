// SPDX-License-Identifier: AGPL-3.0-or-later
// Error-return semantics for `throws` / `throw` / `try` / `catch` + `errdefer` + throwing interfaces.
import { Error, ERROR_KIND_INVALID_INPUT, ERROR_KIND_NOT_FOUND } from "@modelscript/std/core/error";

let gLog: i32 = 0;

function divide(a: i32, b: i32): i32 throws Error {
  if (b == 0) throw Error.new(ERROR_KIND_INVALID_INPUT, 1);
  return a / b;
}

function addDiv(a: i32, b: i32, c: i32): i32 throws Error {
  let q = divide(a, b);
  return q + c;
}

function checkPositive(n: i32): void throws Error {
  if (n <= 0) throw Error.new(ERROR_KIND_NOT_FOUND, 2);
}

function withErrDefer(fail: bool): i32 throws Error {
  gLog = 0;
  try {
    if (fail) throw Error.new(ERROR_KIND_INVALID_INPUT, 3);
    return 42;
  } catch (e) {
    gLog += 10;
    throw e;
  } finally {
    gLog += 1;
  }
}

interface Reader {
  next(): i32 throws Error;
}

class FailingReader implements Reader {
  shouldFail: bool;
  val: i32;

  next(): i32 throws Error {
    if (this.shouldFail) throw Error.new(ERROR_KIND_NOT_FOUND, 9);
    return this.val;
  }
}

function readTwice(r: Reader): i32 throws Error {
  let a = r.next();
  let b = r.next();
  return a + b;
}

export function test_try_and_propagate(): i32 {
  let okVal = addDiv(20, 4, 3) catch -1;
  if (okVal != 8) return 1;
  let errVal = addDiv(20, 0, 3) catch -1;
  if (errVal != -1) return 2;
  return 0;
}

export function test_catch_block_inspects_error(): i32 {
  let caughtKind = 0;
  let v = divide(10, 0) catch (e) {
    caughtKind = e.kind;
  };
  if (caughtKind != ERROR_KIND_INVALID_INPUT) return 1;
  let early = divide(10, 0) catch (e) {
    if (e.code == 1) return 0;
    return 2;
  };
  return 3 + early + v;
}

export function test_void_throws(): i32 {
  let failed = false;
  checkPositive(5) catch (e) {
    failed = true;
  };
  if (failed) return 1;
  checkPositive(-1) catch (e) {
    if (e.kind == ERROR_KIND_NOT_FOUND) failed = true;
  };
  if (!failed) return 2;
  return 0;
}

export function test_errdefer(): i32 {
  let a = withErrDefer(false) catch -1;
  if (a != 42) return 1;
  if (gLog != 1) return 2; // only defer ran, not errdefer
  let b = withErrDefer(true) catch -1;
  if (b != -1) return 3;
  if (gLog != 11) return 4; // both errdefer (+10) and defer (+1) ran
  return 0;
}

export function test_throwing_interface(): i32 {
  let good: Reader = FailingReader { shouldFail: false, val: 7 };
  let bad: Reader = FailingReader { shouldFail: true, val: 7 };
  let sum = readTwice(good) catch -1;
  if (sum != 14) return 1;
  let errCode = 0;
  readTwice(bad) catch (e) {
    errCode = e.code;
  };
  if (errCode != 9) return 2;
  return 0;
}
