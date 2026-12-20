// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: precondition
function safeDiv(a: i32, b: i32): i32 {
  require b > 0;
  return a / b;
}

@verified
function blockMutationLost(): i32 {
  let x = 10;
  {
    x = 0;
  }
  return safeDiv(100, x);
}

export function main(): i32 {
  return blockMutationLost();
}
