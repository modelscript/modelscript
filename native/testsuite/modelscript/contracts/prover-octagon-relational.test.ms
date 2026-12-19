// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 6: Octagon relational reasoning, early-return guard narrowing, and inter-procedural ensure propagation.
function requireLess(x: i32, limit: i32): i32 {
  require x < limit;
  return limit - x;
}

function safeDiv(a: i32, b: i32): i32 {
  require b > 0;
  return a / b;
}

function absVal(v: i32): i32 {
  ensure result >= 0;
  if (v < 0) return -v;
  return v;
}

function requireNonNeg(x: i32): i32 {
  require x >= 0;
  return x + 1;
}

@verified
function transitive(a: i32, b: i32, n: i32): i32 {
  require {
    a < b;
    b < n;
  }
  return requireLess(a, n);
}

@verified
function guardClause(a: i32, d: i32): i32 {
  if (d <= 0) return 0;
  return safeDiv(a, d);
}

@verified
function interprocEnsure(v: i32): i32 {
  let m = absVal(v);
  return requireNonNeg(m);
}

export function test_prover_octagon_relational(): i32 {
  if (transitive(1, 3, 10) != 9) return 1;
  if (guardClause(20, 4) != 5) return 2;
  if (guardClause(20, 0) != 0) return 3;
  if (interprocEnsure(-7) != 8) return 4;
  return 0;
}
