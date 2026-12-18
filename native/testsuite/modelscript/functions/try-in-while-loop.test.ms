// SPDX-License-Identifier: AGPL-3.0-or-later
// Regression test: `try` inside `while` loop condition and short-circuit `&&` / `||` / ternary
// must evaluate per iteration / only on taken branch, not hoisted once before the loop.
import { Error, ERROR_KIND_INVALID_INPUT } from "@modelscript/std/core/error";

let gCalls: i32 = 0;

function nextCond(limit: i32, failAt: i32): bool throws Error {
  gCalls += 1;
  if (gCalls == failAt) throw Error.new(ERROR_KIND_INVALID_INPUT, gCalls);
  return gCalls <= limit;
}

function runWhileLoop(limit: i32, failAt: i32): i32 throws Error {
  gCalls = 0;
  let sum = 0;
  while (try nextCond(limit, failAt)) {
    sum += gCalls;
  }
  return sum;
}

function maybeThrow(shouldThrow: bool): bool throws Error {
  gCalls += 1;
  if (shouldThrow) throw Error.new(ERROR_KIND_INVALID_INPUT, 99);
  return true;
}

function runShortCircuit(runRhs: bool): bool throws Error {
  gCalls = 0;
  return runRhs && (try maybeThrow(true));
}

export function test_try_in_while_condition(): i32 {
  // Should iterate 3 times (calls 1, 2, 3 true; call 4 false): sum = 1 + 2 + 3 = 6
  let s = try runWhileLoop(3, 99) catch -1;
  if (s != 6) return 1;
  if (gCalls != 4) return 2;

  // Should throw on the 3rd iteration, NOT before the loop
  let caughtCode = 0;
  let s2 = try runWhileLoop(5, 3) catch (e) {
    caughtCode = e.code;
  };
  if (caughtCode != 3) return 3 + s2;
  return 0;
}

export function test_try_in_short_circuit_and(): i32 {
  let r = try runShortCircuit(false) catch false;
  if (r) return 1;
  if (gCalls != 0) return 2;

  let caught = false;
  try runShortCircuit(true) catch (e) {
    if (e.code == 99) caught = true;
  };
  if (!caught) return 3;
  return 0;
}
