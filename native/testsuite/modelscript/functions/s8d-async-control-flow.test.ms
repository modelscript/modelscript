// SPDX-License-Identifier: AGPL-3.0-or-later
// Track S8D tests: `await` inside `for`, `for-in`, `try`/`catch`, `match`/`switch` arms, and `defer`.
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { Vector } from "@modelscript/std/coll/vector";

struct DelayI32 {
  remaining: i32;
  __result: i32;

  poll(): bool {
    if (this.remaining > 0) {
      this.remaining -= 1;
      return false;
    }
    return true;
  }
}

enum Op {
  Add(a: i32, b: i32),
  Mul(a: i32, b: i32),
  Zero,
}

let gCleanupLog: i32 = 0;

async function delayed(v: i32): i32 {
  let r = await DelayI32 { remaining: 1, __result: v };
  return r;
}

function maybeFail(x: i32): i32 throws Error {
  if (x < 0) throw Error.new(ErrorKind.InvalidInput, -x);
  return x * 2;
}

async function awaitInFor(n: i32): i32 {
  let sum = 0;
  for (let i = 0; i < n; i += 1) {
    if (i == 2) continue;
    if (i == 5) break;
    let v = await delayed(i * 10);
    sum += v;
  }
  return sum; // 0 + 10 + 30 + 40 = 80
}

async function awaitInForInRange(lo: i32, hi: i32): i32 {
  let sum = 0;
  for (let i in lo..hi) {
    let v = await delayed(i + 1);
    sum += v;
  }
  return sum;
}

async function awaitInForInVector(nums: Vector<i32>): i32 {
  let sum = 0;
  for (let x in nums) {
    let v = await delayed(x * 2);
    sum += v;
  }
  return sum;
}

async function awaitInMatch(op: Op): i32 {
  let out = 0;
  switch (op) {
    Op.Add(a, b) => {
      let x = await delayed(a);
      let y = await delayed(b);
      out = x + y;
    }
    Op.Mul(a, b) => {
      let x = await delayed(a);
      let y = await delayed(b);
      out = x * y;
    }
    Op.Zero => {
      out = await delayed(0);
    }
  }
  return out;
}

async function awaitInTryCatch(input: i32): i32 {
  let out = 0;
  try {
    let a = maybeFail(input);
    let b = await delayed(a + 1);
    out = b;
  } catch (e) {
    let fb = await delayed(e.code + 100);
    out = fb;
  }
  return out;
}

async function awaitInTryExplicitThrow(shouldThrow: bool): i32 {
  let out = 0;
  try {
    let x = await delayed(10);
    if (shouldThrow) throw Error.new(ErrorKind.NotFound, 7);
    out = x + 5;
  } catch (e) {
    let y = await delayed(e.code * 10);
    out = y;
  }
  return out;
}

async function awaitWithDefer(early: bool): i32 {
  gCleanupLog = 0;
  try {
    let v = await delayed(42);
    if (early) return v;
    gCleanupLog += 1;
    return v + 1;
  } finally {
    gCleanupLog += 10;
  }
}

export function test_await_in_for_and_for_in(): i32 {
  let fut = awaitInFor(10);
  let polls = 0;
  while (!fut.poll()) {
    polls += 1;
  }
  if (polls != 4) return 1;
  if (fut.__result != 80) return 2;

  // 1..5 -> values 1,2,3,4 -> delayed(+1) -> 2+3+4+5 = 14
  if (awaitInForInRange(1, 5).blockOn() != 14) return 3;

  let vec = new Vector<i32>(4);
  vec.push(3);
  vec.push(5);
  vec.push(7);
  // (3+5+7)*2 = 30
  if (awaitInForInVector(vec).blockOn() != 30) return 4;
  return 0;
}

export function test_await_in_match(): i32 {
  if (awaitInMatch(Op.Add(4, 9)).blockOn() != 13) return 1;
  if (awaitInMatch(Op.Mul(6, 7)).blockOn() != 42) return 2;
  if (awaitInMatch(Op.Zero).blockOn() != 0) return 3;
  return 0;
}

export function test_await_in_try_catch_and_defer(): i32 {
  // maybeFail(5)=10 -> delayed(11)=11
  if (awaitInTryCatch(5).blockOn() != 11) return 1;
  // maybeFail(-9) throws code=9 -> delayed(109)=109
  if (awaitInTryCatch(-9).blockOn() != 109) return 2;

  if (awaitInTryExplicitThrow(false).blockOn() != 15) return 3;
  if (awaitInTryExplicitThrow(true).blockOn() != 70) return 4;

  // Defer must NOT run during await yield — only on block exit!
  let fut = awaitWithDefer(true);
  if (!fut.poll()) {
    if (gCleanupLog != 0) return 5;
  }
  while (!fut.poll()) {}
  if (fut.__result != 42) return 6;
  if (gCleanupLog != 10) return 7;

  if (awaitWithDefer(false).blockOn() != 43) return 8;
  if (gCleanupLog != 11) return 9;
  return 0;
}
