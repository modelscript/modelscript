// SPDX-License-Identifier: AGPL-3.0-or-later
// Automatic CHC inductive loop-invariant synthesis (zero hand-written `invariant`!).
function requireNonNeg(x: i32): i32 {
  require x >= 0;
  return x;
}

@verified
function countUpNoInv(n: i32): i32 {
  require n >= 0;
  let i: i32 = 0;
  while (i < n) {
    i += 1;
  }
  return requireNonNeg(i);
}

export function test_prover_chc_loop_synth(): i32 {
  if (countUpNoInv(5) != 5) return 1;
  if (countUpNoInv(0) != 0) return 2;
  return 0;
}
