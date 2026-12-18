// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: Invalid
// Track S8C: out-of-range SIMD extract lane index must be rejected by type checker.

export function main(): i32 {
  let a = f32x4Splat(1.0);
  let x = f32x4Extract(a, 4);
  return 0;
}
