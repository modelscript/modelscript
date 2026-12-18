// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: Type mismatch
// Track S8C: cross-lane SIMD vector mismatch must be rejected by type checker.

export function main(): i32 {
  let a = f32x4Splat(1.0);
  let b = i32x4Splat(2);
  let c = f32x4Add(a, b);
  return 0;
}
