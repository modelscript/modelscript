// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: contract precondition violated
function exactDiv(a: i32, b: i32): i32 {
  require b != 0;
  return a / b;
}

export function main(): i32 {
  return exactDiv(42, 0);
}
