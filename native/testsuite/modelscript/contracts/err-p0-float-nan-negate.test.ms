// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: cannot statically prove precondition
function invPos(x: f64): f64 {
  require x > 0.0;
  return 1.0 / x;
}

@verified
function nanBreaksTrichotomy(x: f64): f64 {
  if (x <= 0.0) return 0.0;
  return invPos(x);
}

export function main(): i32 {
  let r = nanBreaksTrichotomy(1.0);
  return 0 if r > 0.0 else 1;
}
