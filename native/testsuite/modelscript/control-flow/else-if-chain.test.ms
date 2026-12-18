// SPDX-License-Identifier: AGPL-3.0-or-later
function grade(n: i32): i32 {
  if (n >= 90) return 4;
  else if (n >= 80) return 3;
  else if (n >= 70) return 2;
  else return 0;
}
export function test_else_if(): i32 {
  if (grade(95) != 4) return 1;
  if (grade(85) != 3) return 2;
  if (grade(75) != 2) return 3;
  if (grade(10) != 0) return 4;
  return 0;
}
