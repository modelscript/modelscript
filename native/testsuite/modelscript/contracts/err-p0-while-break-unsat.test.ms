// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: precondition
function requireNonPos(x: i32): i32 {
  require x <= 0;
  return x;
}

@verified
function whileBreakUnsat(n: i32): i32 {
  let x = n;
  require x > 0;
  while (x > 0) {
    break;
  }
  return requireNonPos(x);
}

export function main(): i32 {
  return whileBreakUnsat(5);
}
