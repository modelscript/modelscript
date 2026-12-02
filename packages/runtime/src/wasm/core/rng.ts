// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Shared zero-GC PRNG (SplitMix64 & Xoshiro256++) and Normal/Poisson sampling helpers.
 */

const INV_2_53: f64 = 1.1102230246251565e-16; // 2^-53
const TWO_PI: f64 = 6.283185307179586;

@inline
export function splitmix64Next(z: u64): u64 {
  let t: u64 = z;
  t = (t ^ (t >> 30)) * (0xbf58476d1ce4e5b9 as u64);
  t = (t ^ (t >> 27)) * (0x94d049bb133111eb as u64);
  return t ^ (t >> 31);
}

// ── SplitMix64 Slot-Backed RNG (8-byte state slot) ───────────────────────────

@inline
export function smSeed(slotPtr: usize, seed: u32): void {
  let s: u64 = (seed as u64) ^ 0x9e3779b97f4a7c15;
  if (s == 0) s = 0x9e3779b97f4a7c15;
  store<u64>(slotPtr, s);
}

@inline
export function smNextU64(slotPtr: usize): u64 {
  const z = load<u64>(slotPtr) + (0x9e3779b97f4a7c15 as u64);
  store<u64>(slotPtr, z);
  return splitmix64Next(z);
}

@inline
export function smUniform(slotPtr: usize): f64 {
  const u = ((smNextU64(slotPtr) >> 11) as f64) * INV_2_53;
  return u > 1e-15 ? (u < 1.0 - 1e-15 ? u : 1.0 - 1e-15) : 1e-15;
}

@inline
export function smNormal(slotPtr: usize): f64 {
  const u1 = smUniform(slotPtr);
  const u2 = smUniform(slotPtr);
  return Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(TWO_PI * u2);
}

@inline
export function smSamplePoisson(slotPtr: usize, lambda: f64): i32 {
  if (lambda <= 0.0) return 0;
  if (lambda < 30.0) {
    const L = Math.exp(-lambda);
    let k: i32 = 0;
    let p: f64 = 1.0;
    do {
      k++;
      p *= smUniform(slotPtr);
    } while (p > L && k < 10000);
    return k - 1;
  }
  const z = Math.round(lambda + Math.sqrt(lambda) * smNormal(slotPtr));
  return z > 0.0 ? (z as i32) : 0;
}

// ── Xoshiro256++ Buffer-Backed RNG (32-byte state buffer) ─────────────────────

export function xorshiftSeedBuf(rngStatePtr: usize, seedLo: u32, seedHi: u32): void {
  const seed: u64 = ((seedHi as u64) << 32) | (seedLo as u64);
  let z: u64 = seed == 0 ? (0x853c49e6748fea9b as u64) : seed;

  z = z + (0x9e3779b97f4a7c15 as u64);
  store<u64>(rngStatePtr, splitmix64Next(z));

  z = z + (0x9e3779b97f4a7c15 as u64);
  store<u64>(rngStatePtr + 8, splitmix64Next(z));

  z = z + (0x9e3779b97f4a7c15 as u64);
  store<u64>(rngStatePtr + 16, splitmix64Next(z));

  z = z + (0x9e3779b97f4a7c15 as u64);
  store<u64>(rngStatePtr + 24, splitmix64Next(z));
}

@inline
export function xorshiftNextU64(rngStatePtr: usize): u64 {
  const s0: u64 = load<u64>(rngStatePtr);
  const s1: u64 = load<u64>(rngStatePtr + 8);
  const s2: u64 = load<u64>(rngStatePtr + 16);
  const s3: u64 = load<u64>(rngStatePtr + 24);

  const sum: u64 = s0 + s3;
  const res: u64 = ((sum << 23) | (sum >> 41)) + s0;
  const t: u64 = s1 << 17;

  let n2: u64 = s2 ^ s0;
  const n3: u64 = s3 ^ s1;
  const n1: u64 = s1 ^ n2;
  const n0: u64 = s0 ^ n3;

  n2 = n2 ^ t;
  const r3: u64 = (n3 << 45) | (n3 >> 19);

  store<u64>(rngStatePtr, n0);
  store<u64>(rngStatePtr + 8, n1);
  store<u64>(rngStatePtr + 16, n2);
  store<u64>(rngStatePtr + 24, r3);

  return res;
}

@inline
export function xorshiftUniform(rngStatePtr: usize): f64 {
  return ((xorshiftNextU64(rngStatePtr) >> 11) as f64) * INV_2_53;
}

@inline
export function xorshiftNormal(rngStatePtr: usize): f64 {
  let u1: f64 = xorshiftUniform(rngStatePtr);
  while (u1 <= 0.0) {
    u1 = xorshiftUniform(rngStatePtr);
  }
  const u2: f64 = xorshiftUniform(rngStatePtr);
  return Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(TWO_PI * u2);
}

@inline
export function xorshiftSamplePoisson(rngStatePtr: usize, lambda: f64): i32 {
  if (lambda <= 0.0) return 0;
  if (lambda < 30.0) {
    const L: f64 = Math.exp(-lambda);
    let k: i32 = 0;
    let p: f64 = 1.0;
    do {
      k += 1;
      const u: f64 = xorshiftUniform(rngStatePtr);
      p *= u > 1e-16 ? u : 1e-16;
    } while (p > L);
    return k - 1;
  }
  const z: f64 = xorshiftNormal(rngStatePtr);
  const val: f64 = Math.floor(lambda + Math.sqrt(lambda) * z + 0.5);
  return val > 0.0 ? (val as i32) : 0;
}
