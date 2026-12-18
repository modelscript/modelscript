// SPDX-License-Identifier: AGPL-3.0-or-later
enum Op { Add = 1, Sub = 2, Mul = 3 }
function apply(op: i32, a: i32, b: i32): i32 {
  switch (op) {
    case 1: return a + b;
    case 2: return a - b;
    case 3: return a * b;
    default: return 0;
  }
}
export function test_enum(): i32 {
  if (apply(Op.Add, 3, 4) != 7) return 1;
  if (apply(Op.Sub, 3, 4) != -1) return 2;
  if (apply(Op.Mul, 3, 4) != 12) return 3;
  return 0;
}
