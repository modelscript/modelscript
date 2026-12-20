// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: cannot statically prove precondition
function requireEq(a: i32, b: i32): i32 {
  require a == b;
  return a;
}

@verified
function staleEufAfterReassign(a: i32, b: i32): i32 {
  let x = a;
  let y = b;
  require x == y;
  x = 999;
  return requireEq(x, y);
}

export function main(): i32 {
  return staleEufAfterReassign(1, 1);
}
