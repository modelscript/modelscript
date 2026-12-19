// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: cannot statically prove precondition
function posDiv(a: i32, b: i32): i32 {
  require b > 0;
  return a / b;
}

@verified
function unprovedCaller(x: i32, y: i32): i32 {
  return posDiv(x, y);
}

export function main(): i32 {
  return unprovedCaller(10, 2);
}
