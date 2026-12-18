// SPDX-License-Identifier: AGPL-3.0-or-later
function fact(n: i32): i32 {
  if (n <= 1) return 1;
  return n * fact(n - 1);
}
export function test_recursion(): i32 {
  if (fact(5) != 120) return 1;
  if (fact(1) != 1) return 2;
  return 0;
}
