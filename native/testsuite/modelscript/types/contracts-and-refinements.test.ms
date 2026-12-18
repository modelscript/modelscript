// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc } from "@modelscript/std/mem/arena";

type Percent = i32 where self >= 0 && self <= 100;

class Counter {
  val: i32;
}

function exactDiv(a: i32, b: i32): i32
  requires(b != 0)
  ensures(result * b == a)
{
  return a / b;
}

function inc(c: Counter): void
  ensures(c.val == old(c.val) + 1)
{
  c.val += 1;
}

function compute(x: i32): i32 {
  return x + 10;
}

function addPercents(a: Percent, b: Percent): i32 {
  return a + b;
}

export function test_contracts_and_refinements(): i32 {
  let q = exactDiv(42, 6);
  if (q != 7) return 1;

  let c = Counter { val: 10 };
  inc(c);
  if (c.val != 11) return 2;

  let p: Percent = 75;
  let d: Percent = compute(40);
  if (p != 75) return 3;
  if (d != 50) return 4;

  let s = addPercents(p, compute(15));
  if (s != 100) return 5;

  let requires = 1;
  let ensures = 2;
  if (requires + ensures != 3) return 6;

  return 0;
}
