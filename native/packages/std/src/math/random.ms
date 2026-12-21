// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-allocation deterministic PRNGs (SplitMix64, Xoshiro256**) and statistical distributions.
// Bare-metal safe: depends only on `@modelscript/std/core/math` with zero OS/WASI imports.
import { log, sqrt } from "@modelscript/std/core/math";

const SM_GAMMA: u64 = 0x9e3779b97f4a7c15u64;
const SM_MUL1: u64 = 0xbf58476d1ce4e5b9u64;
const SM_MUL2: u64 = 0x94d049bb133111ebu64;

const JUMP_0: u64 = 0x180ec6d33cfd0abau64;
const JUMP_1: u64 = 0xd5a61266f0c9392cu64;
const JUMP_2: u64 = 0xa9582618e03fc9aau64;
const JUMP_3: u64 = 0x39abdc4529b1661cu64;

// Exact IEEE-754 power of two: 2^-53 = 1.0 / 9007199254740992.0.
const INV_2_53: f64 = 1.0 / 9007199254740992.0;

function rotl64(x: u64, k: u64): u64 {
  return (x << k) | (x >> (64u64 - k));
}

function splitMix64Mix(z0: u64): u64 {
  let z = (z0 ^ (z0 >> 30u64)) * SM_MUL1;
  z = (z ^ (z >> 27u64)) * SM_MUL2;
  return z ^ (z >> 31u64);
}

// Common interface for 64-bit pseudorandom number generators.
export interface RngSource {
  nextU64(): u64;
}

// Steele/Lea/Flood SplitMix64 64-bit mixer and PRNG (used to seed Xoshiro256**).
export struct SplitMix64 implements RngSource {
  state: u64;

  static fromSeed(seed: u64): SplitMix64 {
    return SplitMix64 { state: seed };
  }

  nextU64(): u64 {
    this.state = this.state + SM_GAMMA;
    return splitMix64Mix(this.state);
  }
}

// Xoshiro256** deterministic PRNG with Marsaglia polar normal cache.
// All sampling, shuffling, and jump methods are `@effects(no_alloc)`.
export class Rng implements RngSource {
  s0: u64;
  s1: u64;
  s2: u64;
  s3: u64;
  hasSpare: bool;
  spare: f64;

  constructor(s0: u64, s1: u64, s2: u64, s3: u64) {
    this.s0 = s0;
    this.s1 = s1;
    this.s2 = s2;
    this.s3 = s3;
    this.hasSpare = false;
    this.spare = 0.0;
  }

  // Seeds Xoshiro256** using 4 steps of SplitMix64 (never produces all-zero state, even for seed = 0).
  static fromSeed(seed: u64): Rng {
    let sm = SplitMix64.fromSeed(seed);
    let s0 = sm.nextU64();
    let s1 = sm.nextU64();
    let s2 = sm.nextU64();
    let s3 = sm.nextU64();
    return new Rng(s0, s1, s2, s3);
  }

  nextU64(): u64 {
    let result = rotl64(this.s1 * 5u64, 7u64) * 9u64;
    let t = this.s1 << 17u64;

    this.s2 = this.s2 ^ this.s0;
    this.s3 = this.s3 ^ this.s1;
    this.s1 = this.s1 ^ this.s2;
    this.s0 = this.s0 ^ this.s3;

    this.s2 = this.s2 ^ t;
    this.s3 = rotl64(this.s3, 45u64);

    return result;
  }

  nextU32(): u32 {
    return (this.nextU64() >> 32u64) as u32;
  }

  // Uniform 53-bit double in `[0.0, 1.0)`.
  nextF64(): f64 {
    ensure result >= 0.0 && result < 1.0;
    return ((this.nextU64() >> 11u64) as f64) * INV_2_53;
  }

  // Unbiased rejection-sampled integer in `[lo, hi)`. Returns `lo` if `hi <= lo`.
  nextRangeI64(lo: i64, hi: i64): i64 {
    if (hi <= lo) return lo;
    let range: u64 = (hi as u64) - (lo as u64);
    if (range == 1u64) return lo;
    let threshold: u64 = (0u64 - range) % range;
    while (true) {
      let r: u64 = this.nextU64();
      if (r >= threshold) {
        let offset: u64 = r % range;
        return ((lo as u64) + offset) as i64;
      }
    }
    return lo;
  }

  nextBool(prob: f64): bool {
    if (prob <= 0.0) return false;
    if (prob >= 1.0) return true;
    return this.nextF64() < prob;
  }

  // Gaussian sample via Marsaglia polar method with cached spare value.
  nextNormal(mean: f64, stddev: f64): f64 {
    if (this.hasSpare) {
      this.hasSpare = false;
      return mean + stddev * this.spare;
    }
    while (true) {
      let u = 2.0 * this.nextF64() - 1.0;
      let v = 2.0 * this.nextF64() - 1.0;
      let s = u * u + v * v;
      if (s > 0.0 && s < 1.0) {
        let mul = sqrt(-2.0 * log(s) / s);
        this.spare = v * mul;
        this.hasSpare = true;
        return mean + stddev * (u * mul);
      }
    }
    return mean;
  }

  // Exponential sample with rate `lambda > 0`: `-log(1.0 - u) / lambda`.
  nextExponential(lambda: f64): f64 {
    if (lambda <= 0.0) return 0.0;
    let u = this.nextF64();
    while (u >= 1.0) {
      u = this.nextF64();
    }
    return -log(1.0 - u) / lambda;
  }

  // In-place Fisher-Yates shuffle over `data[0..n]`.
  shuffleF64(data: f64*, n: isize): void {
    if (n <= 1) return;
    let i = n - 1;
    while (i > 0) {
      let j = this.nextRangeI64(0i64, (i + 1) as i64) as isize;
      unsafe {
        let tmp = data[i];
        data[i] = data[j];
        data[j] = tmp;
      }
      i -= 1;
    }
  }

  // In-place Fisher-Yates shuffle over `data[0..n]`.
  shuffleI64(data: i64*, n: isize): void {
    if (n <= 1) return;
    let i = n - 1;
    while (i > 0) {
      let j = this.nextRangeI64(0i64, (i + 1) as i64) as isize;
      unsafe {
        let tmp = data[i];
        data[i] = data[j];
        data[j] = tmp;
      }
      i -= 1;
    }
  }

  // Standard Xoshiro256** 2^128-step jump (produces non-overlapping substreams).
  jump(): void {
    this.jumpStream();
  }

  // Backwards-compatible alias for `jump()`.
  jumpStream(): void {
    let t0 = 0u64;
    let t1 = 0u64;
    let t2 = 0u64;
    let t3 = 0u64;

    for (let i: i32 = 0; i < 4; i += 1) {
      let word = JUMP_0;
      if (i == 1) word = JUMP_1;
      else if (i == 2) word = JUMP_2;
      else if (i == 3) word = JUMP_3;

      for (let b: u64 = 0u64; b < 64u64; b += 1u64) {
        if ((word & (1u64 << b)) != 0u64) {
          t0 = t0 ^ this.s0;
          t1 = t1 ^ this.s1;
          t2 = t2 ^ this.s2;
          t3 = t3 ^ this.s3;
        }
        let _discard = this.nextU64();
      }
    }

    this.s0 = t0;
    this.s1 = t1;
    this.s2 = t2;
    this.s3 = t3;
    this.hasSpare = false;
    this.spare = 0.0;
  }
}
