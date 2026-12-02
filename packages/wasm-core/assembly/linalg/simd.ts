// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * SIMD (`f64x2`) vectorized dense vector primitives.
 * Import only from AssemblyScript targets with `"enable": ["simd"]`.
 */

@inline
export function dotF64Simd(aPtr: usize, bPtr: usize, n: i32): f64 {
  let acc = f64x2(0.0, 0.0);
  let i: i32 = 0;
  const limit = n & ~1;
  for (; i < limit; i += 2) {
    const off = <usize>i << 3;
    acc = f64x2.add(acc, f64x2.mul(v128.load(aPtr + off), v128.load(bPtr + off)));
  }
  let sum = f64x2.extract_lane(acc, 0) + f64x2.extract_lane(acc, 1);
  if (i < n) {
    const off = <usize>i << 3;
    sum += load<f64>(aPtr + off) * load<f64>(bPtr + off);
  }
  return sum;
}
