// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: Wrong argument count for
function sub(a: i32, b: i32): i32 {
  return a - b;
}

export function main(): i32 {
  return sub(nope: 1, a: 2);
}
