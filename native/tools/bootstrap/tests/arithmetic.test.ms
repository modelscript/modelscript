// SPDX-License-Identifier: AGPL-3.0-or-later
import { assertNearF64, assertTrue } from "@modelscript/std/test/assert";

function fib(n: i32): i32 {
  if (n <= 1) return n;
  let a: i32 = 0;
  let b: i32 = 1;
  let i: i32 = 2;
  while (i <= n) {
    let t: i32 = a + b;
    a = b;
    b = t;
    i += 1;
  }
  return b;
}

export function test_arithmetic(): i32 {
  if (assertTrue(2 + 3 * 4 == 14) != 0) return 1;
  if (assertTrue((2 + 3) * 4 == 20) != 0) return 2;
  if (assertTrue(fib(10) == 55) != 0) return 3;
  return 0;
}

export function test_i64_and_f64(): i32 {
  let big: i64 = 10000000000;
  if (assertTrue(big + 42 == 10000000042) != 0) return 1;
  let x: f64 = 1.5 + 2.25;
  if (assertNearF64(x, 3.75, 0.0001) != 0) return 2;
  if (assertTrue(x > 3.0) != 0) return 3;
  return 0;
}
