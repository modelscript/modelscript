// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 7: Tier 2 bounded DPLL(T) disjunctive reasoning over linear arithmetic.
function requireSumPos(x: i32, y: i32): i32 {
  require x + y > 0;
  return x + y;
}

function requirePos(y: i32): i32 {
  require y > 0;
  return y;
}

@verified
function disjunctiveSum(x: i32, y: i32): i32 {
  require (x > 0 && y > 0) || (x >= 2 && y >= 1);
  return requireSumPos(x, y);
}

@verified
function disjunctiveElim(x: i32, y: i32): i32 {
  require x > 0 || y > 0;
  if (x <= 0) {
    return requirePos(y);
  }
  return x;
}

export function test_prover_dpllt_disjunction(): i32 {
  if (disjunctiveSum(1, 2) != 3) return 1;
  if (disjunctiveSum(2, 1) != 3) return 2;
  if (disjunctiveElim(0, 5) != 5) return 3;
  if (disjunctiveElim(4, 0) != 4) return 4;
  return 0;
}
