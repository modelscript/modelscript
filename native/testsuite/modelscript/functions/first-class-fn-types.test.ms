// SPDX-License-Identifier: AGPL-3.0-or-later
// Tests first-class function types, named functions as closures, nested closures,
// lossless f64/i64 returns, and nullable function types with narrowing.
import { alloc, arenaInit } from "@modelscript/std/mem/arena";

function doubleVal(x: i32): i32 {
  return x * 2;
}

function applyI32(f: (i32) => i32, x: i32): i32 {
  return f(x);
}

function applyF64(f: (f64) => f64, x: f64): f64 {
  return f(x);
}

function applyI64(f: (i64) => i64, x: i64): i64 {
  return f(x);
}

function makeAdder(k: i32): (i32) => i32 {
  return (x: i32) => x + k;
}

function getNamedOp(): (i32) => i32 {
  return doubleVal;
}

function callIfPresent(f: ((i32) => i32)?, x: i32): i32 {
  if (f != null) {
    return f(x);
  }
  return -1;
}

export function test_first_class_fn_types(): i32 {
  arenaInit(16);

  // 1. Named function passed directly and stored in Fn-typed variable / returned
  if (applyI32(doubleVal, 21) != 42) return 1;
  let namedVar: (i32) => i32 = doubleVal;
  if (namedVar(15) != 30) return 2;
  let retOp = getNamedOp();
  if (retOp(11) != 22) return 3;

  // 2. Closure returned from a function and invoked directly or via variable
  let add10 = makeAdder(10);
  if (add10(32) != 42) return 4;
  if (makeAdder(100)(23) != 123) return 5;

  // 3. Lossless f64 closure calls and returns
  let scale = 2.5;
  let mulScale = (v: f64) => v * scale;
  let fres = applyF64(mulScale, 1.5);
  if (fres < 3.74 || fres > 3.76) return 6;

  // 4. Lossless i64 closure calls and returns (values beyond 32-bit range)
  let base64: i64 = 5000000000 as i64;
  let addBase64 = (v: i64) => v + base64;
  let ires = applyI64(addBase64, 123456789 as i64);
  if (ires != (5123456789 as i64)) return 7;

  // 5. Nullable function type with flow-sensitive narrowing
  let optNone: ((i32) => i32)? = null;
  if (callIfPresent(optNone, 5) != -1) return 8;
  let optSome: ((i32) => i32)? = add10;
  if (callIfPresent(optSome, 5) != 15) return 9;

  return 0;
}
