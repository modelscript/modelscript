// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: Unit dimension exponent overflow
// Verifies dimensional multiplication/division exceeding [-7, +7] reports overflow instead of clamping.

export function main(): i32 {
  let a: f64<m^4> = 2.0 m * 2.0 m * 2.0 m * 2.0 m;
  let b: f64<m^4> = a;
  let c = a * b;
  return (c as f64) as i32;
}
