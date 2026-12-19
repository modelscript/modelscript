// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: contract precondition violated
// Phase 6: Octagon transitive arithmetic violation (`y = x + 3` with `x = 5` violates `y < 5`).
function requireLessThan(v: i32, limit: i32): i32 {
  require v < limit;
  return limit - v;
}

export function main(): i32 {
  let x = 5;
  let y = x + 3;
  return requireLessThan(y, 5);
}
