// SPDX-License-Identifier: AGPL-3.0-or-later
// Regression test for numeric literal underscores (floats, exponents, binary, octal, hex).

export function test_float_underscores(): i32 {
  let a: f64 = 1_000.5;
  if (a != 1000.5) return 1;

  let b: f64 = 1_234.5_6;
  if (b < 1234.559 || b > 1234.561) return 2;

  let c: f64 = 1_5e+2;
  if (c != 1500.0) return 3;

  let d: f64 = 2.5_0e1_0;
  if (d < 2.499e10 || d > 2.501e10) return 4;

  let e: f64 = .5_0e2;
  if (e != 50.0) return 5;

  if (0b1010_0101 != 165) return 6;
  if (0o7_5_5 != 493) return 7;
  if (0xFF_00 != 65280) return 8;

  return 0;
}
