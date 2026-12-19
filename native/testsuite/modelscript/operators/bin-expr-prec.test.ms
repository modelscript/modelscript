// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave S13: Verify flat `bin_expr` + Pratt precedence-climbing preserves full operator precedence.
import { arenaInit } from "@modelscript/std/mem/arena";
import { Vector } from "@modelscript/std/coll/vector";

function inc(x: i32): i32 {
  return x + 1;
}

function addPair(a: i32, b: i32): i32 {
  return a + b * 10;
}

struct TagA {
  v: i32;
}

struct TagB {
  v: i32;
}

function readTag(u: TagA | TagB): i32 {
  if (u is TagA) return u.v;
  if (u is TagB) return u.v + 100;
  return -1;
}

function idVal<T>(x: T): T {
  return x;
}

export function test_arith_and_shift_prec(): i32 {
  // `*`, `/`, `%` tighter than `+`, `-`
  if (2 + 3 * 4 != 14) return 1;
  if (20 - 12 / 3 != 16) return 2;
  if (10 + 17 % 5 != 12) return 3;
  // Left-associativity of `-` and `/`
  if (10 - 3 - 2 != 5) return 4;
  if (24 / 6 / 2 != 2) return 5;
  // `+`, `-` tighter than `<<`, `>>`
  if (1 << 1 + 2 != 8) return 6;
  if (64 >> 1 + 2 != 8) return 7;
  // `<<`, `>>` tighter than relational & equality
  if (!(1 << 3 == 8)) return 8;
  if (!(16 >> 2 < 5)) return 9;
  // Nested generics alongside `>>`
  arenaInit(4);
  let vv = new Vector<Vector<i32>>(2);
  let inner = new Vector<i32>(2);
  inner.push(32);
  vv.push(inner);
  if ((vv.get(0).get(0) >> 2) != 8) return 10;
  return 0;
}

export function test_bitwise_logic_rel_prec(): i32 {
  // `&` tighter than `^` tighter than `|`
  if ((0b1100 | 0b0110 & 0b0011) != 0b1110) return 1;
  if ((0b1111 ^ 0b0110 & 0b0011) != 0b1101) return 2;
  if ((0b0001 | 0b0010 ^ 0b0110) != 0b0101) return 3;
  // `==` (10) tighter than `&` (9)
  if (((3 & 1) == 1) != true) return 4;
  if ((0b0111 == 7 && 0b0011 == 3) != true) return 40;
  // `&&` tighter than `||`
  if (!(true || false && false)) return 5;
  // Chained relational comparisons: `a < b < c` -> `(a < b) && (b < c)`
  let x = 5;
  if (!(1 < x < 10)) return 6;
  if (1 < x < 3) return 7;
  if (10 < x < 20) return 8;
  // `in` with ranges (`..`, `..=`) and arithmetic tighter than `..`
  if (!(5 in 1 + 2..2 * 4)) return 9;
  if (8 in 1..8) return 10;
  if (!(8 in 1..=8)) return 11;
  // `is` narrowing
  let t: TagA | TagB = TagA { v: 42 };
  if (readTag(t) != 42) return 12;
  return 0;
}

export function test_pipe_coalesce_and_generic_call(): i32 {
  // `??` tighter than `|>`: `maybe ?? 4 |> inc` -> `(maybe ?? 4) |> inc` == 5
  let noneVal: i32? = null;
  let someVal: i32? = 10;
  let r1 = noneVal ?? 4 |> inc;
  if (r1 != 5) return 1;
  let r2 = someVal ?? 4 |> inc;
  if (r2 != 11) return 2;
  // Pipe chain with multi-arg call
  let r3 = 2 |> inc |> addPair(5);
  if (r3 != 53) return 3;
  // Generic call recovery alongside comparisons
  if (idVal<i32>(7) != 7) return 4;
  if (!(idVal<i32>(3) < idVal<i32>(9))) return 5;
  return 0;
}
