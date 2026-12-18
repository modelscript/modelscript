// SPDX-License-Identifier: AGPL-3.0-or-later
function f(x: i32): i32 {
  switch (x) {
    case 1: return 11;
    case 2: return 22;
    default: return 99;
  }
}
export function test_switch(): i32 {
  if (f(1) != 11) return 1;
  if (f(2) != 22) return 2;
  if (f(7) != 99) return 3;
  return 0;
}
