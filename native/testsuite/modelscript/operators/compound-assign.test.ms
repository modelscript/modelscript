// SPDX-License-Identifier: AGPL-3.0-or-later
export function test_compound(): i32 {
  let a: i32 = 10;
  a += 5; if (a != 15) return 1;
  a -= 3; if (a != 12) return 2;
  a *= 2; if (a != 24) return 3;
  a /= 4; if (a != 6) return 4;
  a %= 4; if (a != 2) return 5;
  return 0;
}
