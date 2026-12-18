// SPDX-License-Identifier: AGPL-3.0-or-later
// Deterministic PRNGs (PCG32 & counter-based Philox 4x32), probability distributions,
// and neural network weight initializers (Xavier/Glorot & Kaiming/He).

import { cosF64, logF64, MATH_TWO_PI, sinF64, sqrtF64 } from "../math/elementary";

// --- PCG32 Stateful PRNG (16 bytes, zero allocation) ---

export struct Pcg32 {
  state: i64;
  inc: i64;
}

export function pcg32Init(p: Pcg32, seed: i64, seq: i64): void {
  p.state = 0i64;
  p.inc = (seq << (1i64)) | (1i64);
  pcg32NextU32(p);
  p.state = p.state + seed;
  pcg32NextU32(p);
}

export function pcg32NextU32(p: Pcg32): u32 {
  let oldstate: i64 = p.state;
  p.state = oldstate * (6364136223846793005i64) + p.inc;
  let xorshifted: u32 = ((((oldstate >> (18i64)) ^ oldstate) >> (27i64)) & (0xFFFFFFFF as i64)) as u32;
  let rot: u32 = ((oldstate >> (59i64)) & (31i64)) as u32;
  return (xorshifted >> rot) | (xorshifted << (((0u32) - rot) & (31u32)));
}

// Uniform in [0, 1) with full 53-bit resolution using pure u32 shifts
export function pcg32UniformF64(p: Pcg32): f64 {
  let a: u32 = pcg32NextU32(p) >> (5u32); // 27 bits
  let b: u32 = pcg32NextU32(p) >> (6u32); // 26 bits
  return ((a as f64) * 67108864.0 + (b as f64)) * (1.0 / 9007199254740992.0);
}

export function pcg32UniformF32(p: Pcg32): f32 {
  let u: u32 = pcg32NextU32(p) >> (8u32);
  return (u as f32) * ((1.0 / 16777216.0) as f32);
}

export function pcg32RangeF64(p: Pcg32, lo: f64, hi: f64): f64 {
  return lo + (hi - lo) * pcg32UniformF64(p);
}

export function pcg32RangeF32(p: Pcg32, lo: f32, hi: f32): f32 {
  return lo + (hi - lo) * pcg32UniformF32(p);
}

export function pcg32BoundedU32(p: Pcg32, bound: u32): u32 {
  if (bound <= (1u32)) return 0u32;
  let threshold: u32 = ((0u32) - bound) % bound;
  while (true) {
    let r: u32 = pcg32NextU32(p);
    if (r >= threshold) return r % bound;
  }
  return 0u32;
}

// Standard Normal N(0, 1) via Box-Muller transform
export function pcg32NormalF64(p: Pcg32): f64 {
  let u1: f64 = pcg32UniformF64(p);
  if (u1 < 1.0e-15) u1 = 1.0e-15;
  let u2: f64 = pcg32UniformF64(p);
  return sqrtF64(-2.0 * logF64(u1)) * cosF64(MATH_TWO_PI * u2);
}

export function pcg32NormalF32(p: Pcg32): f32 {
  return pcg32NormalF64(p) as f32;
}

export function pcg32Bernoulli(p: Pcg32, prob: f64): bool {
  return pcg32UniformF64(p) < prob;
}

// --- Counter-Based Philox 4x32-10 (Stateless, JAX-style / GPU-friendly) ---

const PHILOX_M0: i64 = 0xD2511F53 as i64;
const PHILOX_M1: i64 = 0xCD9E8D57 as i64;
const PHILOX_W0: u32 = 0x9E3779B9 as u32;
const PHILOX_W1: u32 = 0xBB67AE85 as u32;

export struct Philox4x32Out {
  v0: u32;
  v1: u32;
  v2: u32;
  v3: u32;
}

export function philox4x32(c0: u32, c1: u32, c2: u32, c3: u32, k0: u32, k1: u32): Philox4x32Out {
  let s0: u32 = c0;
  let s1: u32 = c1;
  let s2: u32 = c2;
  let s3: u32 = c3;
  let rk0: u32 = k0;
  let rk1: u32 = k1;
  let mask32: i64 = 0xFFFFFFFF as i64;
  for (let r: i32 = 0; r < 10; r += 1) {
    let p0: i64 = PHILOX_M0 * ((s0 as i64) & mask32);
    let p1: i64 = PHILOX_M1 * ((s2 as i64) & mask32);
    let hi0: u32 = ((p0 >> (32i64)) & mask32) as u32;
    let lo0: u32 = (p0 & mask32) as u32;
    let hi1: u32 = ((p1 >> (32i64)) & mask32) as u32;
    let lo1: u32 = (p1 & mask32) as u32;
    s0 = hi1 ^ s1 ^ rk0;
    s1 = lo1;
    s2 = hi0 ^ s3 ^ rk1;
    s3 = lo0;
    rk0 = rk0 + PHILOX_W0;
    rk1 = rk1 + PHILOX_W1;
  }
  return Philox4x32Out { v0: s0, v1: s1, v2: s2, v3: s3 };
}

export function philoxUniformF32(idx: u32, key0: u32, key1: u32): f32 {
  let out: Philox4x32Out = philox4x32(idx, 0u32, 0u32, 0u32, key0, key1);
  return ((out.v0 >> (8u32)) as f32) * ((1.0 / 16777216.0) as f32);
}

// --- Array Filling & Neural Net Weight Initializers ---

export function randFillUniformF32(p: Pcg32, dst: ptr<f32>, len: i32, lo: f32, hi: f32): void {
  for (let i: i32 = 0; i < len; i += 1) {
    dst[i] = pcg32RangeF32(p, lo, hi);
  }
}

export function randFillNormalF32(p: Pcg32, dst: ptr<f32>, len: i32, mean: f32, std: f32): void {
  let i: i32 = 0;
  while (i + 1 < len) {
    let u1: f64 = pcg32UniformF64(p);
    if (u1 < 1.0e-15) u1 = 1.0e-15;
    let u2: f64 = pcg32UniformF64(p);
    let r: f64 = sqrtF64(-2.0 * logF64(u1));
    let ang: f64 = MATH_TWO_PI * u2;
    dst[i] = mean + std * ((r * cosF64(ang)) as f32);
    dst[i + 1] = mean + std * ((r * sinF64(ang)) as f32);
    i += 2;
  }
  if (i < len) {
    dst[i] = mean + std * pcg32NormalF32(p);
  }
}

export function initXavierUniformF32(p: Pcg32, dst: ptr<f32>, len: i32, fanIn: i32, fanOut: i32): void {
  let limit: f32 = (sqrtF64(6.0 / ((fanIn + fanOut) as f64))) as f32;
  randFillUniformF32(p, dst, len, -limit, limit);
}

export function initXavierNormalF32(p: Pcg32, dst: ptr<f32>, len: i32, fanIn: i32, fanOut: i32): void {
  let std: f32 = (sqrtF64(2.0 / ((fanIn + fanOut) as f64))) as f32;
  randFillNormalF32(p, dst, len, 0.0f32, std);
}

export function initKaimingUniformF32(p: Pcg32, dst: ptr<f32>, len: i32, fanIn: i32): void {
  let limit: f32 = (sqrtF64(6.0 / (fanIn as f64))) as f32;
  randFillUniformF32(p, dst, len, -limit, limit);
}

export function initKaimingNormalF32(p: Pcg32, dst: ptr<f32>, len: i32, fanIn: i32): void {
  let std: f32 = (sqrtF64(2.0 / (fanIn as f64))) as f32;
  randFillNormalF32(p, dst, len, 0.0f32, std);
}

export function shuffleI32(p: Pcg32, arr: ptr<i32>, len: i32): void {
  let i: i32 = len - 1;
  while (i > 0) {
    let j: i32 = pcg32BoundedU32(p, (i + 1) as u32) as i32;
    let tmp: i32 = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
    i -= 1;
  }
}
