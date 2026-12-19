// SPDX-License-Identifier: AGPL-3.0-or-later
// Edge-case regression tests for `throws` / `try` / `catch` / `rethrows` / `errdefer`:
// 1. No shadow-stack UAF on value-struct `Error` caught by `try { } catch (e)`
// 2. `break` and `continue` inside `try { } catch` inside enclosing `for`/`while` loops (and nested try/inner loop)
// 3. `errdefer` firing on throw inside `try { } catch`, and NOT firing on normal exit or normal `break`/`continue`
// 4. No false `MissingReturn` when both `try` and `catch` return
// 5. `rethrows` error propagation for `void` (`Vector.forEach`), `f64`, `f32`, `i64`, `usize`, and local closure vars
// 6. Chained throwing calls (`makeReader().readVal()`) and inherited throwing methods (`Sub extends Base`)
import { arenaInit } from "@modelscript/std/mem/arena";
import { Error, ERROR_KIND_INVALID_INPUT, ERROR_KIND_NOT_FOUND } from "@modelscript/std/core/error";
import { StringView } from "@modelscript/std/text/string-view";
import { parseI32 } from "@modelscript/std/text/parse";
import { Vector } from "@modelscript/std/coll/vector";

struct BigPayload {
  a: i64;
  b: i64;
  c: i64;
  d: i64;
}

function makeOtherValueStruct(): BigPayload {
  return BigPayload { a: 0x11111111i64, b: 0x22222222i64, c: 0x33333333i64, d: 0x44444444i64 };
}

function failWithCode(code: i32): i32 throws Error {
  if (code != 0) throw Error.new(ERROR_KIND_INVALID_INPUT, code);
  return 100;
}

function okVal(fail: bool): i32 throws Error {
  if (fail) throw Error.new(ERROR_KIND_NOT_FOUND, 7);
  return 123;
}

// --- 1. Shadow-stack UAF regression on value-struct Error ---

export function test_try_catch_error_no_shadow_stack_uaf(): i32 {
  let caughtCode = 0;
  let caughtKind = 0;
  try {
    let _ = failWithCode(42);
  } catch (e) {
    let dummy = makeOtherValueStruct();
    let dummy2 = makeOtherValueStruct();
    if (dummy.a == 0i64 || dummy2.d == 0i64) return 99;
    if (e.code != 42) return 1;
    if (e.kind != ERROR_KIND_INVALID_INPUT) return 2;
    caughtCode = e.code;
    caughtKind = e.kind;
  }
  if (caughtCode != 42 || caughtKind != ERROR_KIND_INVALID_INPUT) return 3;

  // Also test direct `throw` inside `try` inside a loop across multiple iterations
  let sumCodes = 0;
  for (let i = 1; i <= 4; i += 1) {
    try {
      throw Error.new(ERROR_KIND_NOT_FOUND, i * 10);
    } catch (e) {
      let clobber = makeOtherValueStruct();
      if (clobber.b == 0i64) return 98;
      if (e.kind != ERROR_KIND_NOT_FOUND) return 4;
      sumCodes += e.code;
    }
  }
  if (sumCodes != 100) return 5;
  return 0;
}

// --- 2. `break` and `continue` inside `try { } catch` inside loops ---

export function test_break_and_continue_in_try_inside_loops(): i32 {
  // `for` loop with `continue`, `break`, and thrown error caught in `try`
  let sum = 0;
  let caughtCount = 0;
  for (let i = 0; i < 10; i += 1) {
    try {
      if (i == 2) continue;
      if (i == 4) {
        let _ = failWithCode(50);
      }
      if (i == 6) break;
      sum += i;
    } catch (e) {
      if (e.code != 50) return 1;
      caughtCount += 1;
    }
  }
  // Added: 0 + 1 + 3 + 5 = 9; i=2 skipped via continue; i=4 threw; i=6 broke loop
  if (sum != 9) return 2;
  if (caughtCount != 1) return 3;

  // `while` loop with `continue` and `break` inside nested `try` + inner loop `break`
  let w = 0;
  let wSum = 0;
  while (w < 10) {
    w += 1;
    try {
      // Inner loop break must only exit the inner loop, NOT the outer `while` or `try`.
      let innerTicks = 0;
      for (let j = 0; j < 5; j += 1) {
        if (j == 2) break;
        innerTicks += 1;
      }
      if (innerTicks != 2) return 4;

      try {
        if (w == 2) continue;
        if (w == 5) break;
      } catch (e) {
        return 5;
      }
      wSum += w;
    } catch (e) {
      return 6;
    }
  }
  // Added: w = 1, 3, 4 => 8 (w=2 continued, w=5 broke outer while)
  if (wSum != 8) return 7;
  if (w != 5) return 8;
  return 0;
}

// --- 3. `finally` / `catch` inside `try` ---

export function test_errdefer_inside_try_catch(): i32 {
  let errCount = 0;
  let deferCount = 0;

  // Normal completion: `finally` runs, `catch` does NOT run
  try {
    let v = failWithCode(0);
    if (v != 100) return 1;
  } catch (e) {
    errCount += 10;
    return 2;
  } finally {
    deferCount += 1;
  }
  if (deferCount != 1 || errCount != 0) return 3;

  // Throw inside `try`: BOTH `catch` and `finally` run
  let caught = 0;
  try {
    let _ = failWithCode(77);
  } catch (e) {
    errCount += 10;
    caught = e.code;
  } finally {
    deferCount += 1;
  }
  if (caught != 77) return 4;
  if (deferCount != 2 || errCount != 10) return 5;

  // Normal `break` and `continue` inside `try` in a loop: `finally` runs, `catch` does NOT run!
  for (let i = 0; i < 3; i += 1) {
    try {
      if (i == 0) continue;
      if (i == 1) break;
    } catch (e) {
      errCount += 100;
      return 6;
    } finally {
      deferCount += 1;
    }
  }
  // i=0 (continue) + i=1 (break) => +2 finallys, +0 catches
  if (deferCount != 4 || errCount != 10) return 7;

  // Throw inside an inner loop inside `try`: both inner and outer `catch` run!
  let innerErr = 0;
  let outerErr = 0;
  try {
    for (let k = 0; k < 3; k += 1) {
      try {
        if (k == 1) {
          let _ = failWithCode(88);
        }
      } catch (ie) {
        innerErr += 1;
        throw Error.new(ie.kind, ie.code);
      }
    }
  } catch (e) {
    outerErr += 1;
    if (e.code != 88) return 8;
  }
  if (innerErr != 1 || outerErr != 1) return 9;
  return 0;
}

// --- 4. No false `MissingReturn` when both `try` and `catch` return ---

function bothReturn(fail: bool): i32 {
  try {
    return okVal(fail);
  } catch (e) {
    return -e.code;
  }
}

function branchThrowOrReturn(mode: i32): i32 {
  try {
    if (mode == 0) {
      throw Error.new(ERROR_KIND_INVALID_INPUT, 15);
    } else {
      return okVal(mode < 0);
    }
  } catch (e) {
    return -e.code;
  }
}

export function test_both_return_no_missing_return(): i32 {
  if (bothReturn(false) != 123) return 1;
  if (bothReturn(true) != -7) return 2;
  if (branchThrowOrReturn(1) != 123) return 3;
  if (branchThrowOrReturn(0) != -15) return 4;
  if (branchThrowOrReturn(-1) != -7) return 5;
  return 0;
}

// --- 5. `rethrows` with `void` (`Vector.forEach`), `f64`, `f32`, `i64`, `usize`, and local closure vars ---

let gVisitedSum: i32 = 0;

function checkPositiveVoid(x: i32): void throws Error {
  if (x < 0) throw Error.new(ERROR_KIND_INVALID_INPUT, -x);
  gVisitedSum += x;
}

function toF64Throwing(x: i32): f64 throws Error {
  if (x < 0) throw Error.new(ERROR_KIND_INVALID_INPUT, 64);
  return (x as f64) * 1.5;
}

function toF32Throwing(x: i32): f32 throws Error {
  if (x < 0) throw Error.new(ERROR_KIND_INVALID_INPUT, 32);
  return (x as f32) * (0.5 as f32);
}

function toI64Throwing(x: i32): i64 throws Error {
  if (x < 0) throw Error.new(ERROR_KIND_INVALID_INPUT, 640);
  return (x as i64) * 10000000000i64;
}

function toUsizeThrowing(x: i32): usize throws Error {
  if (x < 0) throw Error.new(ERROR_KIND_INVALID_INPUT, 99);
  return (x as usize) + (1000 as usize);
}

function runForEach(v: Vector<i32>): void throws Error {
  v.forEach((x: i32) => { checkPositiveVoid(x); });
}

function runMapF64(v: Vector<i32>): Vector<f64> throws Error {
  return v.map<f64>((x: i32) => toF64Throwing(x));
}

function runMapF32(v: Vector<i32>): Vector<f32> throws Error {
  return v.map<f32>((x: i32) => toF32Throwing(x));
}

function runMapI64(v: Vector<i32>): Vector<i64> throws Error {
  return v.map<i64>((x: i32) => toI64Throwing(x));
}

function runMapUsize(v: Vector<i32>): Vector<usize> throws Error {
  return v.map<usize>((x: i32) => toUsizeThrowing(x));
}

function runMapLocalClosureVar(words: Vector<StringView>): Vector<i32> throws Error {
  let cb = (s: StringView) => parseI32(s);
  return words.map<i32>(cb);
}

export function test_rethrows_void_float_i64_usize_and_local_var(): i32 {
  arenaInit(16);

  // 5a. `Vector.forEach` (void callback) — happy path & throwing path
  let nums = new Vector<i32>(4);
  nums.push(2);
  nums.push(4);
  nums.push(6);
  gVisitedSum = 0;
  let feErr = 0;
  try {
    runForEach(nums);
  } catch (e) {
    feErr = e.code;
  }
  if (feErr != 0 || gVisitedSum != 12) return 1;

  let badNums = new Vector<i32>(4);
  badNums.push(3);
  badNums.push(-19);
  badNums.push(5);
  gVisitedSum = 0;
  try {
    runForEach(badNums);
  } catch (e) {
    feErr = e.code;
  }
  // Must stop at -19 (never visit 5) and propagate error code 19!
  if (feErr != 19 || gVisitedSum != 3) return 2;

  // 5b. `Vector.map<f64>` — happy path & throwing path
  let f64Ok = runMapF64(nums) catch (e) { return 3; };
  if (f64Ok.get(0) != 3.0 || f64Ok.get(2) != 9.0) return 4;
  let f64Err = 0;
  try {
    let _ = runMapF64(badNums);
  } catch (e) {
    f64Err = e.code;
  }
  if (f64Err != 64) return 5;

  // 5c. `Vector.map<f32>` — happy path & throwing path
  let f32Ok = runMapF32(nums) catch (e) { return 6; };
  if (f32Ok.get(0) != (1.0 as f32) || f32Ok.get(2) != (3.0 as f32)) return 7;
  let f32Err = 0;
  try {
    let _ = runMapF32(badNums);
  } catch (e) {
    f32Err = e.code;
  }
  if (f32Err != 32) return 8;

  // 5d. `Vector.map<i64>` — happy path & throwing path
  let i64Ok = runMapI64(nums) catch (e) { return 9; };
  if (i64Ok.get(0) != 20000000000i64 || i64Ok.get(1) != 40000000000i64) return 10;
  let i64Err = 0;
  try {
    let _ = runMapI64(badNums);
  } catch (e) {
    i64Err = e.code;
  }
  if (i64Err != 640) return 11;

  // 5e. `Vector.map<usize>` — happy path & throwing path
  let usOk = runMapUsize(nums) catch (e) { return 12; };
  if (usOk.get(1) != (1004 as usize)) return 13;
  let usErr = 0;
  try {
    let _ = runMapUsize(badNums);
  } catch (e) {
    usErr = e.code;
  }
  if (usErr != 99) return 14;

  // 5f. Local closure variable passed to `vec.map<i32>(cb)`
  let words = new Vector<StringView>(4);
  words.push("11");
  words.push("22");
  let parsed = runMapLocalClosureVar(words) catch (e) { return 15; };
  if (parsed.get(0) + parsed.get(1) != 33) return 16;

  words.push("not-a-num");
  let varErrKind = 0;
  try {
    let _ = runMapLocalClosureVar(words);
  } catch (e) {
    varErrKind = e.kind;
  }
  if (varErrKind != ERROR_KIND_INVALID_INPUT) return 17;

  return 0;
}

// --- 6. Chained throwing calls `makeReader().readVal()` and inherited throwing methods ---

class BaseReader {
  val: i32;

  readVal(): i32 throws Error {
    if (this.val < 0) throw Error.new(ERROR_KIND_INVALID_INPUT, 301);
    return this.val * 2;
  }
}

class SubReader extends BaseReader {
  tag: i32;
}

function makeReader(val: i32, failMake: bool): BaseReader throws Error {
  if (failMake) throw Error.new(ERROR_KIND_NOT_FOUND, 300);
  let r = new BaseReader();
  r.val = val;
  return r;
}

function makeSubReader(val: i32, failMake: bool): SubReader throws Error {
  if (failMake) throw Error.new(ERROR_KIND_NOT_FOUND, 302);
  let r = new SubReader();
  r.val = val;
  r.tag = 7;
  return r;
}

function chainedRead(val: i32, failMake: bool): i32 throws Error {
  return makeReader(val, failMake).readVal();
}

function chainedSubRead(val: i32, failMake: bool): i32 throws Error {
  return makeSubReader(val, failMake).readVal();
}

export function test_chained_and_inherited_throwing_calls(): i32 {
  arenaInit(16);

  // Chained happy path
  let ok = chainedRead(21, false) catch -1;
  if (ok != 42) return 1;

  // Chained failure in outer/first call `makeReader`
  let err1 = 0;
  let _ = chainedRead(21, true) catch (e) { err1 = e.code; };
  if (err1 != 300) return 2;

  // Chained failure in second call `.readVal()`
  let err2 = 0;
  let _ = chainedRead(-5, false) catch (e) { err2 = e.code; };
  if (err2 != 301) return 3;

  // Inherited throwing method called directly AND chained (`SubReader` inherits `BaseReader.readVal`)
  let subOk = chainedSubRead(15, false) catch -1;
  if (subOk != 30) return 4;

  let err3 = 0;
  let _ = chainedSubRead(-1, false) catch (e) { err3 = e.code; };
  if (err3 != 301) return 5;

  let err4 = 0;
  let _ = chainedSubRead(10, true) catch (e) { err4 = e.code; };
  if (err4 != 302) return 6;

  // Direct call on `SubReader` inside `try { } catch`
  let subDirect = new SubReader();
  subDirect.val = -9;
  let err5 = 0;
  try {
    let _ = subDirect.readVal();
  } catch (e) {
    err5 = e.code;
  }
  if (err5 != 301) return 7;

  return 0;
}
