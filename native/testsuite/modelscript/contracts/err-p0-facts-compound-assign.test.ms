// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: cannot statically prove precondition
function safeDiv(a: i32, b: i32): i32 {
  require b > 0;
  return a / b;
}

@verified
function staleFactsAfterSubEq(x: i32): i32 {
  require x > 0;
  let y = x;
  y -= 10;
  return safeDiv(100, y);
}

export function main(): i32 {
  return staleFactsAfterSubEq(5);
}
