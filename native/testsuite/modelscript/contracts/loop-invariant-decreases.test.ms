// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc } from "@modelscript/std/mem/arena";

function gcd(a: i32, b: i32): i32 {
  require a >= 0 && b >= 0;
  require a > 0 || b > 0;
  ensure result > 0;

  let x = a;
  let y = b;
  while (y != 0) {
    invariant x > 0 || y > 0;
    decreases y;
    let r = x % y;
    x = y;
    y = r;
  }
  return x;
}

function sumTo(n: i32): i32 {
  require n >= 0;
  ensure result == (n * (n + 1)) / 2;

  let acc = 0;
  for (let i = 0; i <= n; i += 1) {
    invariant {
      i >= 0;
      i <= n;
    }
    decreases n - i;
    acc += i;
  }
  return acc;
}

export function test_loop_invariant_decreases(): i32 {
  if (gcd(48, 18) != 6) return 1;
  if (gcd(17, 13) != 1) return 2;
  if (sumTo(0) != 0) return 3;
  if (sumTo(10) != 55) return 4;
  return 0;
}
