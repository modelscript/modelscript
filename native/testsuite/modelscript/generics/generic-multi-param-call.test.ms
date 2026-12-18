// SPDX-License-Identifier: AGPL-3.0-or-later
// Explicit type-argument lists with more than one argument do not parse in call position
// ("unexpected '('" after `first<i32, f64>`).
function first<A, B>(a: A, b: B): A { return a; }
export function test_generic_multi_param(): i32 {
  if (first<i32, f64>(7, 1.5) != 7) return 1;
  return 0;
}
