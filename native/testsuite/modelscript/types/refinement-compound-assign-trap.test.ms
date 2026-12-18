// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-trap
// Verifies runtime refinement enforcement on compound assignments (`+=`, `++`, `-=`)
// and arithmetic (`a + b`, `-a`) on refined newtypes.

type Percent = i32 where self >= 0 && self <= 100;

export function test_compound_add_traps(): i32 {
  let p: Percent = 80;
  p += 50;
  return p;
}

export function test_post_inc_traps(): i32 {
  let p: Percent = 100;
  p++;
  return p;
}

export function test_compound_sub_traps(): i32 {
  let p: Percent = 10;
  p -= 20;
  return p;
}

export function test_refined_add_traps(): i32 {
  let a: Percent = 80;
  let b: Percent = 80;
  let c: Percent = a + b;
  return c;
}

export function test_refined_neg_traps(): i32 {
  let a: Percent = 50;
  let q: Percent = -a;
  return q;
}
