// SPDX-License-Identifier: AGPL-3.0-or-later
// Track S8D tests: `try { ... } finally { ... }` and `try { ... } catch (e) { ... } finally { ... }`.
// Requires `pnpm run regen:grammar` (Gate 4a) to update grammar tables with contextual `finally`.
import { Error, ErrorKind } from "@modelscript/std/core/error";

let gLog: i32 = 0;

function mayThrow(fail: bool, code: i32): i32 throws Error {
  if (fail) throw Error.new(ErrorKind.InvalidInput, code);
  return 10;
}

function tryFinallyNormal(): i32 {
  gLog = 0;
  try {
    gLog = gLog * 10 + 1;
  } finally {
    gLog = gLog * 10 + 2;
  }
  gLog = gLog * 10 + 3;
  return gLog; // 123
}

function tryFinallyReturn(): i32 {
  let x = 10;
  gLog = 0;
  try {
    gLog += 1;
    return x;
  } finally {
    x = 99;
    gLog += 10;
  }
}

function tryFinallyPropagate(fail: bool): i32 throws Error {
  gLog = 0;
  try {
    gLog += 1;
    let v = mayThrow(fail, 7);
    gLog += 2;
    return v;
  } finally {
    gLog += 100;
  }
}

function tryCatchFinally(fail: bool): i32 {
  gLog = 0;
  try {
    gLog = gLog * 10 + 1;
    let _v = mayThrow(fail, 5);
    gLog = gLog * 10 + 2;
  } catch (e) {
    gLog = gLog * 10 + e.code;
  } finally {
    gLog = gLog * 10 + 9;
  }
  return gLog;
}

function tryCatchFinallyLoop(): i32 {
  let finCount = 0;
  let sum = 0;
  for (let i = 0; i < 6; i += 1) {
    try {
      if (i == 2) continue;
      if (i == 4) break;
      if (i == 99) mayThrow(true, 1);
      sum += i;
    } catch (e) {
      sum += 1000 + e.code;
    } finally {
      finCount += 1;
    }
  }
  // iterations 0,1,2(continue),3,4(break) => finCount=5, sum=0+1+3=4
  return finCount * 100 + sum;
}

export function test_try_finally_all_paths(): i32 {
  if (tryFinallyNormal() != 123) return 1;

  // Return value must be captured (10) BEFORE finally mutates x to 99.
  if (tryFinallyReturn() != 10) return 2;
  if (gLog != 11) return 3;

  // Uncaught error must still run finally before propagating.
  let ok = tryFinallyPropagate(false) catch -1;
  if (ok != 10) return 4;
  if (gLog != 103) return 5;

  let err = tryFinallyPropagate(true) catch -1;
  if (err != -1) return 6;
  if (gLog != 101) return 7;

  // try / catch / finally ordering
  if (tryCatchFinally(false) != 129) return 8;
  if (tryCatchFinally(true) != 159) return 9;

  // break / continue inside try inside loop
  if (tryCatchFinallyLoop() != 504) return 10;
  return 0;
}

export function test_nested_try_finally_lifo(): i32 {
  gLog = 0;
  try {
    gLog = gLog * 10 + 1;
    try {
      gLog = gLog * 10 + 2;
    } finally {
      gLog = gLog * 10 + 3;
    }
  } finally {
    gLog = gLog * 10 + 4;
  }
  if (gLog != 1234) return 1;
  return 0;
}
