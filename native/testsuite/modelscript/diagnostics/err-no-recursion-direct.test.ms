// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: may recurse
@effects(no_recursion)
function fact(n: i32): i32 {
  if (n <= 1) {
    return 1;
  }
  return n * fact(n - 1);
}

export function main(): i32 {
  return fact(5) - 120;
}
