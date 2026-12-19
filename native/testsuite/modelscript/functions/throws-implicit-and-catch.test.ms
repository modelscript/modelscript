// SPDX-License-Identifier: AGPL-3.0-or-later
// Implicit-propagation `throws`, inline `expr catch`, block `try { } catch`, and contextual `rethrows`.
import { Error, ERROR_KIND_INVALID_INPUT, ERROR_KIND_NOT_FOUND } from "@modelscript/std/core/error";

let gDeferLog: i32 = 0;

function openHandle(id: i32): i32 throws Error {
  if (id <= 0) throw Error.new(ERROR_KIND_NOT_FOUND, 10);
  return id * 10;
}

function readAll(handle: i32): i32 throws Error {
  if (handle == 20) throw Error.new(ERROR_KIND_NOT_FOUND, 20);
  return handle + 5;
}

function parseI32(raw: i32): i32 throws Error {
  if (raw == 35) throw Error.new(ERROR_KIND_INVALID_INPUT, 30);
  return raw * 2;
}

// Chained implicit propagation without any prefix `try` keyword!
function loadValue(id: i32): i32 throws Error {
  return parseI32(readAll(openHandle(id)));
}

function mayFail(x: i32): i32 throws Error {
  if (x < 0) throw Error.new(ERROR_KIND_INVALID_INPUT, 99);
  return x * 3;
}

function divergingCatchHelper(x: i32): i32 {
  let v = mayFail(x) catch (e) {
    if (e.code == 99) return -77;
    return -1;
  };
  return v + 1;
}

// Generic `rethrows` HOF
function apply<T, U>(x: T, f: (T) => U): U rethrows {
  return f(x);
}

// Method `rethrows`
class Box {
  val: i32;

  transform(f: (i32) => i32): i32 rethrows {
    return f(this.val);
  }
}

function doubleVal(x: i32): i32 {
  return x * 2;
}

function checkedDouble(x: i32): i32 throws Error {
  if (x < 0) throw Error.new(ERROR_KIND_INVALID_INPUT, 42);
  return x * 2;
}

function callRethrowsThrowing(x: i32): i32 throws Error {
  return apply<i32, i32>(x, checkedDouble);
}

function callRethrowsLambda(x: i32): i32 throws Error {
  return apply<i32, i32>(x, (v: i32) => checkedDouble(v));
}

function callBoxRethrows(b: Box): i32 throws Error {
  return b.transform(checkedDouble);
}

export function test_chained_implicit_propagation(): i32 {
  // Happy path: openHandle(1)=10 -> readAll(10)=15 -> parseI32(15)=30
  let ok = loadValue(1) catch -1;
  if (ok != 30) return 1;

  // Fails in openHandle (code 10)
  let c1 = 0;
  let r1 = loadValue(0) catch (e) { c1 = e.code; };
  if (c1 != 10) return 2 + r1;

  // Fails in readAll (code 20)
  let c2 = 0;
  let r2 = loadValue(2) catch (e) { c2 = e.code; };
  if (c2 != 20) return 3 + r2;

  // Fails in parseI32 (code 30)
  let c3 = 0;
  let r3 = loadValue(3) catch (e) { c3 = e.code; };
  if (c3 != 30) return 4 + r3;

  return 0;
}

export function test_inline_catch_and_precedence(): i32 {
  // Precedence: `1 + mayFail(-1) catch 0` parses as `1 + (mayFail(-1) catch 0) == 1`
  let a = 1 + mayFail(-1) catch 0;
  if (a != 1) return 1;

  let b = 1 + mayFail(4) catch 0;
  if (b != 13) return 2;

  // Diverging `catch (e) { return ...; }`
  if (divergingCatchHelper(5) != 16) return 3;
  if (divergingCatchHelper(-5) != -77) return 4;

  return 0;
}

export function test_try_catch_blocks(): i32 {
  // 1. Happy path skips catch block
  let hitCatch = false;
  let res = 0;
  try {
    let h = openHandle(4);
    let r = readAll(h);
    res = parseI32(r);
  } catch (e) {
    hitCatch = true;
    res = e.code;
  }
  if (hitCatch || res != 90) return 1;

  // 2. Caught call skips subsequent statements in try block and runs finally
  gDeferLog = 0;
  let afterThrowRan = false;
  let caughtCode = 0;
  try {
    let x = mayFail(-1);
    afterThrowRan = true;
    caughtCode = x;
  } catch (e) {
    caughtCode = e.code;
  } finally {
    gDeferLog += 1;
  }
  if (afterThrowRan) return 2;
  if (caughtCode != 99) return 3;
  if (gDeferLog != 1) return 4;

  // 3. Direct `throw` inside try block + `catch` without error binding
  let directCaught = false;
  try {
    throw Error.new(ERROR_KIND_NOT_FOUND, 55);
  } catch {
    directCaught = true;
  }
  if (!directCaught) return 5;

  // 4. Nested try/catch blocks
  let innerCode = 0;
  let outerCode = 0;
  try {
    try {
      let v = mayFail(-2);
      innerCode = v;
    } catch (e1) {
      innerCode = e1.code;
      throw Error.new(ERROR_KIND_NOT_FOUND, 88);
    }
  } catch (e2) {
    outerCode = e2.code;
  }
  if (innerCode != 99 || outerCode != 88) return 6;

  return 0;
}

export function test_contextual_rethrows_and_hof(): i32 {
  // `rethrows` is a contextual keyword and must remain usable as a variable name!
  let rethrows = 42;
  if (rethrows != 42) return 1;

  // Non-throwing callback: no `catch` or `throws` needed!
  let pureRes = apply<i32, i32>(21, doubleVal);
  if (pureRes != 42) return 2;

  // Non-throwing method callback: no `catch` needed!
  let bOk = Box { val: 10 };
  if (bOk.transform(doubleVal) != 20) return 3;

  // Throwing named callback via `rethrows` function
  let okVal = callRethrowsThrowing(7) catch -1;
  if (okVal != 14) return 4;
  let errCode = 0;
  let errVal = callRethrowsThrowing(-3) catch (e) { errCode = e.code; };
  if (errCode != 42) return 5 + errVal;

  // Throwing lambda callback via `rethrows` function
  let lamOk = callRethrowsLambda(6) catch -1;
  if (lamOk != 12) return 6;
  let lamErr = 0;
  let lamVal = callRethrowsLambda(-1) catch (e) { lamErr = e.code; };
  if (lamErr != 42) return 7 + lamVal;

  // Throwing callback via `rethrows` method
  let bBad = Box { val: -5 };
  let mErr = 0;
  let mVal = callBoxRethrows(bBad) catch (e) { mErr = e.code; };
  if (mErr != 42) return 8 + mVal;

  return 0;
}
