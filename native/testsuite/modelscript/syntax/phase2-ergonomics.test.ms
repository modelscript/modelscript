// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 2 ergonomics: do..while, compound assignments (<<=, >>=, &&=, ||=, ??=),
// shorthand records { x, y }, and named parameters in function types.
import { arenaInit } from "@modelscript/std/mem/arena";

struct Point {
  x: i32;
  y: i32;
}

function applyNamed(a: i32, b: i32, op: (lhs: i32, rhs: i32) => i32): i32 {
  return op(a, b);
}

export function test_do_while(): i32 {
  let i = 0;
  let sum = 0;
  do {
    i += 1;
    if (i == 2) continue;
    sum += i;
  } while (i < 4);
  // 1 + 3 + 4 = 8
  if (sum != 8 || i != 4) return 1;

  // Executes at least once even when condition is initially false
  let ran = 0;
  do {
    ran += 1;
  } while (false);
  if (ran != 1) return 2;

  // Break inside do..while
  let k = 0;
  do {
    k += 1;
    if (k == 3) break;
  } while (k < 10);
  if (k != 3) return 3;

  return 0;
}

let gSideEffects: i32 = 0;
function bumpBool(ret: bool): bool {
  gSideEffects += 1;
  return ret;
}
function bumpInt(ret: i32): i32 {
  gSideEffects += 1;
  return ret;
}

export function test_compound_assigns(): i32 {
  let s = 3;
  s <<= 2;
  if (s != 12) return 1;
  s >>= 1;
  if (s != 6) return 2;

  // Short-circuit &&=
  gSideEffects = 0;
  let b = false;
  b &&= bumpBool(true);
  if (b || gSideEffects != 0) return 3;
  b = true;
  b &&= bumpBool(false);
  if (b || gSideEffects != 1) return 4;

  // Short-circuit ||=
  gSideEffects = 0;
  let c = true;
  c ||= bumpBool(false);
  if (!c || gSideEffects != 0) return 5;
  c = false;
  c ||= bumpBool(true);
  if (!c || gSideEffects != 1) return 6;

  // Short-circuit ??=
  gSideEffects = 0;
  let opt: i32? = 7;
  opt ??= bumpInt(99);
  if (opt! != 7 || gSideEffects != 0) return 7;
  let opt2: i32? = null;
  opt2 ??= bumpInt(42);
  if (opt2! != 42 || gSideEffects != 1) return 8;

  return 0;
}

export function test_shorthand_record_and_named_fn_type(): i32 {
  arenaInit(4);
  let x = 11;
  let y = 31;
  let p = Point { x, y };
  if (p.x != 11 || p.y != 31) return 1;

  let res = applyNamed(x, y, (a, b) => a + b);
  if (res != 42) return 2;
  return 0;
}
