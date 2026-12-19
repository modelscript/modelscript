// SPDX-License-Identifier: AGPL-3.0-or-later
function tailSum(n: i32, acc: i32): i32 {
  if (n <= 0) return acc;
  return tailSum(n - 1, acc + n);
}

function countdown(n: i32): i32 {
  if (n <= 0) return 42;
  return countdown(n - 1);
}

export function test_wasm_tail_call(): i32 {
  if (tailSum(1000, 0) != 500500) return 1;
  if (tailSum(0, 7) != 7) return 2;
  if (countdown(500) != 42) return 3;
  return 0;
}
