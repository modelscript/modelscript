// SPDX-License-Identifier: AGPL-3.0-or-later
// Tests `@inline` function expansion: value-returning, void pointer/class mutation,
// single-evaluation of side-effecting arguments, nested `@inline` calls, and local variable hygiene.
import { alloc, arenaInit } from "@modelscript/std/mem/arena";

class Counter {
  val: i32;
}

@inline function addMul(a: i32, b: i32): i32 {
  let s = a + b;
  return s * (a - b);
}

@inline function bumpPtr(p: i32*): void {
  unsafe { p[0] = p[0] + 1; }
}

@inline function addCounter(c: Counter, delta: i32): void {
  if (delta != 0) {
    c.val = c.val + delta;
  }
}

function bump(p: i32*): i32 {
  let out: i32 = 0;
  unsafe {
    p[0] = p[0] + 1;
    out = p[0];
  }
  return out;
}

@inline function dbl(x: i32): i32 {
  return x + x;
}

@inline function innerScale(v: i32): i32 {
  let x = v * 3;
  return x + 1;
}

@inline function outerAdd(a: i32, b: i32): i32 {
  let x = innerScale(a);
  return x + innerScale(b);
}

@inline function hygieneFn(a: i32): i32 {
  let x = a * 10;
  {
    let x = a + 1;
    a = x;
  }
  return x + a;
}

@inline function maxI32(a: i32, b: i32): i32 {
  if (a > b) return a;
  return b;
}

@inline function classify(x: i32): i32 {
  if (x < 0) return -1;
  else if (x == 0) return 0;
  return 1;
}

@inline function clampRange(x: i32, lo: i32, hi: i32): i32 {
  if (x < lo) {
    return lo;
  } else if (x > hi) {
    return hi;
  } else {
    return x;
  }
}

@inline function earlyLet(a: i32, b: i32): i32 {
  let sum = a + b;
  if (sum > 10) {
    let excess = sum - 10;
    return excess;
  }
  return sum;
}

@inline function loopReturnFallback(n: i32): i32 {
  for (let i = 0; i < n; i += 1) {
    if (i == 3) return 30;
  }
  return -1;
}

export function test_inline_value_and_void(): i32 {
  arenaInit(4);

  // Value-returning @inline function
  if (addMul(7, 3) != 40) return 1;
  if (addMul(5, 5) != 0) return 2;

  // Void @inline function mutating pointer state
  unsafe {
    let ptr = alloc(4) as i32*;
    ptr[0] = 10;
    bumpPtr(ptr);
    bumpPtr(ptr);
    if (ptr[0] != 12) return 3;
  }

  // Void @inline function mutating class state + field pointer
  let c = Counter { val: 5 };
  addCounter(c, 4);
  addCounter(c, 0);
  bumpPtr(&c.val);
  if (c.val != 10) return 4;

  return 0;
}

export function test_inline_single_eval_nested_and_hygiene(): i32 {
  arenaInit(4);

  // Side-effecting argument evaluated exactly once
  unsafe {
    let counterPtr = alloc(4) as i32*;
    counterPtr[0] = 0;
    let res = dbl(bump(counterPtr));
    if (res != 2 || counterPtr[0] != 1) return 1;
  }

  // Nested @inline calls (outerAdd -> innerScale, plus @inline in argument position)
  // innerScale(2) = 7, innerScale(4) = 13 -> outerAdd(2, 4) = 20
  if (outerAdd(2, 4) != 20) return 2;
  // innerScale(1) = 4, outerAdd(4, 2) = innerScale(4) + innerScale(2) = 13 + 7 = 20
  if (outerAdd(innerScale(1), 2) != 20) return 3;

  // Local variable hygiene: caller `x` must not be clobbered by inlined `x`
  let x = 99;
  let h = hygieneFn(3); // 3*10 + (3+1) = 34
  if (h != 34 || x != 99) return 4;

  return 0;
}

export function test_inline_early_return(): i32 {
  arenaInit(4);

  if (maxI32(10, 4) != 10) return 1;
  if (maxI32(4, 10) != 10) return 2;

  if (classify(-5) != -1) return 3;
  if (classify(0) != 0) return 4;
  if (classify(7) != 1) return 5;

  if (clampRange(-3, 0, 10) != 0) return 6;
  if (clampRange(15, 0, 10) != 10) return 7;
  if (clampRange(6, 0, 10) != 6) return 8;

  if (earlyLet(8, 5) != 3) return 9;
  if (earlyLet(3, 4) != 7) return 10;

  // Argument evaluated once even when used in multiple branches of lowered ternary
  unsafe {
    let ptr = alloc(4) as i32*;
    ptr[0] = 0;
    let m = maxI32(bump(ptr), 0); // bump returns 1; 1 > 0 -> returns 1
    if (m != 1 || ptr[0] != 1) return 11;
  }

  // Loop-containing @inline function falls back to normal call cleanly
  if (loopReturnFallback(5) != 30) return 12;
  if (loopReturnFallback(2) != -1) return 13;

  return 0;
}
