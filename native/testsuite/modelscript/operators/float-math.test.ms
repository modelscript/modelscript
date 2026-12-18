// SPDX-License-Identifier: AGPL-3.0-or-later
export function test_float(): i32 {
  let a: f64 = 1.5;
  let b: f64 = 2.5;
  let c: f64 = a * b + 0.25;
  if (c != 4.0) return 1;
  let d: f32 = 1.5f32;
  if (d * 2.0f32 != 3.0f32) return 2;
  return 0;
}
