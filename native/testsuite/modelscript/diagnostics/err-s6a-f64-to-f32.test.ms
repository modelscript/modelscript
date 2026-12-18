// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: Type mismatch
export function main(): i32 {
  let d: f64 = 3.14;
  let f: f32 = d;
  return f as i32;
}
