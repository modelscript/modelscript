// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 5 Round 2: Integer-only LIA proofs (SAT over Q, UNSAT over Z via Diophantine GCD / B&B).
function requireNeqOne(z: i32): i32 {
  require z != 1;
  return z;
}

function requireNeqThree(z: i32): i32 {
  require z != 3;
  return z;
}

@verified
function evenNotOne(x: i32): i32 {
  return requireNeqOne(2 * x);
}

@verified
function evenSumNotThree(x: i32, y: i32): i32 {
  return requireNeqThree(2 * x + 2 * y);
}

export function test_prover_lia_integer_cut(): i32 {
  if (evenNotOne(3) != 6) return 1;
  if (evenSumNotThree(1, 2) != 6) return 2;
  return 0;
}
