// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Shared PRNG & statistical distribution samplers in WASM linear memory:
 * - SplitMix64 seeder
 * - Xoshiro256++ 4x u64 state (32-byte linear-memory buffer)
 * - Uniform [0, 1), Standard Normal (Box-Muller), and Poisson samplers
 */

@inline
export function splitmix64Next(x: u64): u64 {
  x += 0x9e3779b97f4a7c15;
  x = (x ^ (x >> 30)) * 0xbf58476d1ce4e5b9;
  x = (x ^ (x >> 27)) * 0x94d049bb133111eb;
  return x ^ (x >> 31);
}

@inline
export function rotl64(x: u64, k: i32): u64 {
  return (x << k) | (x >> (64 - k));
}

export function xorshiftSeedBuf(bufPtr: usize, seed: u64, warmupSteps: i32 = 0): void {
  let z: u64 = seed == 0 ? 42 : seed;
  const s0 = splitmix64Next(z);
  z += 0x9e3779b97f4a7c15;
  const s1 = splitmix64Next(z);
  z += 0x9e3779b97f4a7c15;
  const s2 = splitmix64Next(z);
  z += 0x9e3779b97f4a7c15;
  const s3 = splitmix64Next(z);
  store<u64>(bufPtr, s0);
  store<u64>(bufPtr + 8, s1);
  store<u64>(bufPtr + 16, s2);
  store<u64>(bufPtr + 24, s3);
  for (let i: i32 = 0; i < warmupSteps; i++) {
    xorshiftNextU64(bufPtr);
  }
}

@inline
export function xorshiftNextU64(bufPtr: usize): u64 {
  const s0 = load<u64>(bufPtr);
  const s1 = load<u64>(bufPtr + 8);
  const s2 = load<u64>(bufPtr + 16);
  const s3 = load<u64>(bufPtr + 24);
  const result = rotl64(s0 + s3, 23) + s0;
  const t = s1 << 17;
  let n2 = s2 ^ s0;
  let n3 = s3 ^ s1;
  const n1 = s1 ^ n2;
  const n0 = s0 ^ n3;
  n2 ^= t;
  n3 = rotl64(n3, 45);
  store<u64>(bufPtr, n0);
  store<u64>(bufPtr + 8, n1);
  store<u64>(bufPtr + 16, n2);
  store<u64>(bufPtr + 24, n3);
  return result;
}

@inline
export function xorshiftUniform(bufPtr: usize): f64 {
  return <f64>(xorshiftNextU64(bufPtr) >> 11) * (1.0 / 9007199254740992.0);
}

export function xorshiftNormal(bufPtr: usize): f64 {
  let u1 = xorshiftUniform(bufPtr);
  if (u1 < 1e-15) u1 = 1e-15;
  const u2 = xorshiftUniform(bufPtr);
  return Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(6.283185307179586 * u2);
}

export function xorshiftSamplePoisson(bufPtr: usize, lambda: f64): i32 {
  if (lambda <= 0.0) return 0;
  if (lambda < 30.0) {
    const L = Math.exp(-lambda);
    let k: i32 = 0;
    let p: f64 = 1.0;
    do {
      k++;
      p *= xorshiftUniform(bufPtr);
    } while (p > L);
    return k - 1;
  }
  const z = xorshiftNormal(bufPtr);
  const val = Math.floor(lambda + Math.sqrt(lambda) * z + 0.5);
  return val > 0.0 ? <i32>val : 0;
}
