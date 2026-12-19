// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: contract precondition violated
// Phase 6: Outward-rounded f64 interval precondition violation (`y = -2.0 - 1.0` violates `y > 0.0`).
function requirePosF64(x: f64): f64 {
  require x > 0.0;
  return 1.0 / x;
}

export function main(): i32 {
  let x = -2.0;
  let y = x - 1.0;
  let r = requirePosF64(y);
  if (r > 0.0) return 1;
  return 0;
}
