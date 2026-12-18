// SPDX-License-Identifier: AGPL-3.0-or-later
// Tests contextual lambda parameter inference, bound method references,
// f32 closure param/capture/return round-tripping, and value-struct closures.
import { alloc, arenaInit } from "@modelscript/std/mem/arena";

struct Pair {
  a: i32;
  b: i32;
}

class Calc {
  bias: i32;
  cb: (i32) => i32;

  constructor(bias: i32, cb: (i32) => i32) {
    this.bias = bias;
    this.cb = cb;
  }

  add(x: i32): i32 {
    return x + this.bias;
  }

  mapF64(f: (f64) => f64, x: f64): f64 {
    return f(x);
  }

  static triple(x: i32): i32 {
    return x * 3;
  }
}

function applyI32(f: (i32) => i32, x: i32): i32 {
  return f(x);
}

function applyF64(f: (f64) => f64, x: f64): f64 {
  return f(x);
}

function applyF32(f: (f32) => f32, x: f32): f32 {
  return f(x);
}

function applyI64(f: (i64) => i64, x: i64): i64 {
  return f(x);
}

function applyPair(f: (Pair) => Pair, p: Pair): Pair {
  return f(p);
}

function doubleF32(x: f32): f32 {
  return x * 2.0f32;
}

function swapPair(p: Pair): Pair {
  return Pair { a: p.b, b: p.a };
}

function makeScaleF64(s: f64): (f64) => f64 {
  return x => x * s;
}

function getCalcAdd(c: Calc): (i32) => i32 {
  return c.add;
}

function idI32(x: i32): i32 {
  return x;
}

export function test_contextual_lambda_params(): i32 {
  arenaInit(16);

  // Direct call contextual param inference
  let r1 = applyF64(x => x * 2.0, 1.5);
  if (r1 < 2.99 || r1 > 3.01) return 1;

  let rId = applyF64(x => x, 2.5);
  if (rId < 2.49 || rId > 2.51) return 2;

  let rI64 = applyI64(x => x + (10 as i64), 32 as i64);
  if (rI64 != (42 as i64)) return 3;

  // Let + Assign + Return contextual param inference
  let f: (f64) => f64 = x => x * 2.0;
  let r2 = f(2.25);
  if (r2 < 4.49 || r2 > 4.51) return 4;

  f = x => x + 3.0;
  let r3 = f(1.5);
  if (r3 < 4.49 || r3 > 4.51) return 5;

  let scaler = makeScaleF64(3.0);
  let r4 = scaler(1.5);
  if (r4 < 4.49 || r4 > 4.51) return 6;

  // Method call & indirect closure call contextual param inference
  let calc = new Calc(32, idI32);
  let r5 = calc.mapF64(x => x * 2.0, 1.5);
  if (r5 < 2.99 || r5 > 3.01) return 7;

  let runner: ((f64) => f64, f64) => f64 = applyF64;
  let r6 = runner(x => x * 2.0, 1.5);
  if (r6 < 2.99 || r6 > 3.01) return 8;

  return 0;
}

export function test_bound_method_refs(): i32 {
  arenaInit(16);

  let calc = new Calc(32, x => x + 100);
  let fn = calc.add;
  if (fn(10) != 42) return 1;
  if (applyI32(calc.add, 10) != 42) return 2;

  let fnAnn: (i32) => i32 = calc.add;
  if (fnAnn(8) != 40) return 3;

  let fnRet = getCalcAdd(calc);
  if (fnRet(5) != 37) return 4;

  // Bound static method and Fn-typed field must still work cleanly
  let tri: (i32) => i32 = Calc.triple;
  if (tri(14) != 42) return 5;
  if (calc.cb(7) != 107) return 6;

  return 0;
}

export function test_f32_and_value_struct_closures(): i32 {
  arenaInit(16);

  // f32 named function, contextual lambda, and f32 capture
  let a = applyF32(doubleF32, 1.5f32);
  if (a < 2.99f32 || a > 3.01f32) return 1;

  let b = applyF32(x => x * 2.0f32, 1.75f32);
  if (b < 3.49f32 || b > 3.51f32) return 2;

  let scale: f32 = 2.5f32;
  let mulScale = (x: f32) => x * scale;
  let c = mulScale(2.0f32);
  if (c < 4.99f32 || c > 5.01f32) return 3;

  // Value-struct param & return via named fn, contextual lambda, and value isolation
  let orig = Pair { a: 10, b: 20 };
  let swapped = applyPair(swapPair, orig);
  if (swapped.a != 20 || swapped.b != 10) return 4;

  let shifted = applyPair(p => {
    p.a = p.a + 5;
    p.b = p.b + 7;
    return p;
  }, orig);
  if (shifted.a != 15 || shifted.b != 27) return 5;
  if (orig.a != 10 || orig.b != 20) return 6;

  return 0;
}
