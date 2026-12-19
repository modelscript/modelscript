// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: contract precondition violated
// Phase 7: Tier 2 LRA Simplex detects multi-variable linear precondition violation.
function requireSumLt(a: i32, b: i32, limit: i32): i32 {
  require a + b < limit;
  return limit - (a + b);
}

function badCall(a: i32, b: i32): i32 {
  require a >= 3 && b >= 4;
  return requireSumLt(a, b, 5);
}

export function main(): i32 {
  return badCall(3, 4);
}
