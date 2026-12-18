// SPDX-License-Identifier: AGPL-3.0-or-later
function isEven(n: i32): bool { if (n == 0) return true; return isOdd(n - 1); }
function isOdd(n: i32): bool { if (n == 0) return false; return isEven(n - 1); }
export function test_mutual(): i32 {
  if (!isEven(10)) return 1;
  if (isOdd(10)) return 2;
  return 0;
}
