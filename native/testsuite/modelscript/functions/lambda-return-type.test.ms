// SPDX-License-Identifier: AGPL-3.0-or-later
// Tests optional explicit return type annotations on lambda expressions:
// `(params): ReturnType => body`, including void, bool, f64, generic Vector.map,
// and nested lambdas calling local closures without outer return annotations.
import { arenaInit } from "@modelscript/std/mem/arena";
import { Vector } from "@modelscript/std/coll/vector";

function applyF64(f: (i32) => f64, x: i32): f64 {
  return f(x);
}

function runVoid(f: () => void): void {
  f();
}

export function test_lambda_explicit_return_types(): i32 {
  arenaInit(16);

  // 1. Expression-bodied lambda with explicit : f64 return type
  let mul25 = (x: i32): f64 => (x as f64) * 2.5;
  let r1 = mul25(4);
  if (r1 < 9.99 || r1 > 10.01) return 1;
  let r2 = applyF64((x: i32): f64 => (x as f64) * 2.5, 3);
  if (r2 < 7.49 || r2 > 7.51) return 2;

  // 2. Block-bodied lambda with explicit : bool return type
  let gt5 = (x: i32): bool => { return x > 5; };
  if (gt5(5)) return 3;
  if (!gt5(6)) return 4;

  // 3. Block-bodied lambda with explicit : void return type mutating captured var
  let count = 0;
  let inc = (): void => { count += 1; };
  inc();
  inc();
  runVoid((): void => { count += 1; });
  if (count != 3) return 5;

  // 4. Generic Vector<i32>.map<f64> with explicit : f64 return type on lambda
  let nums = new Vector<i32>(4);
  nums.push(1);
  nums.push(2);
  nums.push(4);
  let scaled = nums.map<f64>((x: i32): f64 => (x as f64) * 2.5);
  if (scaled.len != (3 as isize)) return 6;
  let s0 = scaled.get(0);
  let s1 = scaled.get(1);
  let s2 = scaled.get(2);
  if (s0 < 2.49 || s0 > 2.51) return 7;
  if (s1 < 4.99 || s1 > 5.01) return 8;
  if (s2 < 9.99 || s2 > 10.01) return 9;

  // 5. Nested lambdas calling local closures without explicit outer return annotations
  let forwardF64 = (x: i32) => mul25(x);
  let f3 = forwardF64(6);
  if (f3 < 14.99 || f3 > 15.01) return 10;

  let blockForwardF64 = (x: i32) => { return mul25(x); };
  let f4 = blockForwardF64(2);
  if (f4 < 4.99 || f4 > 5.01) return 11;

  let forwardBool = (x: i32) => gt5(x);
  if (forwardBool(3)) return 12;
  if (!forwardBool(8)) return 13;

  return 0;
}
