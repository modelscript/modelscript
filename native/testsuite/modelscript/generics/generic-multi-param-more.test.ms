// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc } from "@modelscript/std/mem/arena";

struct Pair<A, B> {
  first: A;
  second: B;
}

function makePair<A, B>(a: A, b: B): Pair<A, B> {
  return Pair<A, B> { first: a, second: b };
}

function pick<A, B>(a: A, b: B): B {
  return b;
}

export function test_multi_param_calls(): i32 {
  let p: Pair<i32, f64> = makePair<i32, f64>(3, 2.5);
  if (p.first != 3) return 1;
  if (p.second != 2.5) return 2;
  if (pick<i32, i32>(1, 9) != 9) return 3;
  let nested: Pair<i32, Pair<i32, f64>> = makePair<i32, Pair<i32, f64>>(1, p);
  if (nested.second.first != 3) return 4;
  // Comparisons that look like generic lists must still parse as comparisons.
  let a = 1;
  let b = 2;
  let c = 3;
  if (!(a < b && b > a)) return 5;
  if (!(a < c)) return 6;
  return 0;
}

export function test_multi_param_inference(): i32 {
  let x: i32 = 4;
  let y: f64 = 1.5;
  if (pick(x, y) != 1.5) return 1;
  let p: Pair<i32, f64> = makePair(x, y);
  if (p.first != 4) return 2;
  return 0;
}
