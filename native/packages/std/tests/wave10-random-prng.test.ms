// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 10B: Zero-alloc deterministic PRNG (SplitMix64, Xoshiro256**) & statistical distributions.
import { alloc, arenaAllocatedBytes, arenaInit } from "@modelscript/std/mem/arena";
import { abs, sqrt } from "@modelscript/std/core/math";
import { Rng, SplitMix64 } from "@modelscript/std/math/random";

const N_SAMPLES: i32 = 20000;

@effects(no_alloc)
function runNoAllocSamplingKernel(rng: Rng, bufI64: i64*, bufF64: f64*): i32 {
  let uSum = 0.0;
  let uSumSq = 0.0;
  for (let i: i32 = 0; i < N_SAMPLES; i += 1) {
    let u = rng.nextF64();
    if (u < 0.0 || u >= 1.0) return 1;
    uSum += u;
    uSumSq += u * u;
  }
  let uMean = uSum / (N_SAMPLES as f64);
  let uVar = (uSumSq / (N_SAMPLES as f64)) - (uMean * uMean);
  if (abs(uMean - 0.5) > 0.02) return 2;
  if (abs(uVar - (1.0 / 12.0)) > 0.01) return 3;

  let nSum = 0.0;
  let nSumSq = 0.0;
  for (let i: i32 = 0; i < N_SAMPLES; i += 1) {
    let x = rng.nextNormal(10.0, 2.5);
    nSum += x;
    nSumSq += x * x;
  }
  let nMean = nSum / (N_SAMPLES as f64);
  let nVar = (nSumSq / (N_SAMPLES as f64)) - (nMean * nMean);
  let nStd = sqrt(nVar);
  if (abs(nMean - 10.0) > 0.15) return 4;
  if (abs(nStd - 2.5) > 0.12) return 5;

  let eSum = 0.0;
  for (let i: i32 = 0; i < N_SAMPLES; i += 1) {
    let x = rng.nextExponential(2.0);
    if (x < 0.0) return 6;
    eSum += x;
  }
  let eMean = eSum / (N_SAMPLES as f64);
  if (abs(eMean - 0.5) > 0.04) return 7;

  // nextU32 / nextBool / nextRangeI64 / shuffleI64 / shuffleF64 / jump
  let _u32 = rng.nextU32();
  let _b = rng.nextBool(0.5);
  let _r = rng.nextRangeI64(-5i64, 5i64);
  if (_r < -5i64 || _r >= 5i64) return 8;

  for (let i: isize = 0; i < 16; i += 1) {
    unsafe {
      bufI64[i] = i as i64;
      bufF64[i] = i as f64;
    }
  }
  rng.shuffleI64(bufI64, 16);
  rng.shuffleF64(bufF64, 16);
  rng.jumpStream();
  let _postJump = rng.nextU64();

  return 0;
}

export function test_splitmix64_and_xoshiro_vectors(): i32 {
  // Reference SplitMix64 outputs for seed = 42.
  let sm = SplitMix64.fromSeed(42u64);
  if (sm.nextU64() != 0xbdd732262feb6e95u64) return 1;
  if (sm.nextU64() != 0x28efe333b266f103u64) return 2;
  if (sm.nextU64() != 0x47526757130f9f52u64) return 3;
  if (sm.nextU64() != 0x581ce1ff0e4ae394u64) return 4;

  // Reference SplitMix64 outputs for seed = 0.
  let sm0 = SplitMix64.fromSeed(0u64);
  if (sm0.nextU64() != 0xe220a8397b1dcdafu64) return 7;
  if (sm0.nextU64() != 0x6e789e6aa1b965f4u64) return 8;
  if (sm0.nextU64() != 0x06c45d188009454fu64) return 9;
  if (sm0.nextU64() != 0xf88bb8a8724c81ecu64) return 10;

  // Reference Xoshiro256** outputs for seed = 42.
  let a = Rng.fromSeed(42u64);
  let b = Rng.fromSeed(42u64);
  if (a.nextU64() != 0x15780b2e0c2ec716u64) return 11;
  if (a.nextU64() != 0x6104d9866d113a7eu64) return 12;
  if (a.nextU64() != 0xae17533239e499a1u64) return 13;
  if (a.nextU64() != 0xecb8ad4703b360a1u64) return 14;

  // Determinism across two independent instances.
  if (b.nextU64() != 0x15780b2e0c2ec716u64) return 15;
  if (b.nextU64() != 0x6104d9866d113a7eu64) return 16;
  if (b.nextU64() != 0xae17533239e499a1u64) return 17;
  if (b.nextU64() != 0xecb8ad4703b360a1u64) return 18;

  // Seed 0 must produce non-zero state and exact reference outputs.
  let z = Rng.fromSeed(0u64);
  if (z.s0 == 0u64 && z.s1 == 0u64 && z.s2 == 0u64 && z.s3 == 0u64) return 19;
  if (z.nextU64() != 0x99ec5f36cb75f2b4u64) return 20;
  if (z.nextU64() != 0xbf6e1f784956452au64) return 21;

  // nextU32 returns upper 32 bits of nextU64.
  let c = Rng.fromSeed(42u64);
  if (c.nextU32() != 0x15780b2eu32) return 22;
  if (c.nextU32() != 0x6104d986u32) return 23;

  return 0;
}

export function test_uniform_normal_exponential_stats(): i32 {
  let rng = Rng.fromSeed(12345u64);

  // Uniform [0, 1) over 20,000 samples: mean ~ 0.5, variance ~ 1/12.
  let uSum = 0.0;
  let uSumSq = 0.0;
  for (let i: i32 = 0; i < N_SAMPLES; i += 1) {
    let u = rng.nextF64();
    if (u < 0.0 || u >= 1.0) return 1;
    uSum += u;
    uSumSq += u * u;
  }
  let uMean = uSum / (N_SAMPLES as f64);
  let uVar = (uSumSq / (N_SAMPLES as f64)) - (uMean * uMean);
  if (abs(uMean - 0.5) > 0.02) return 2;
  if (abs(uVar - (1.0 / 12.0)) > 0.01) return 3;

  // Normal(10.0, 2.5) over 20,000 samples: mean ~ 10.0, stddev ~ 2.5.
  let nSum = 0.0;
  let nSumSq = 0.0;
  for (let i: i32 = 0; i < N_SAMPLES; i += 1) {
    let x = rng.nextNormal(10.0, 2.5);
    nSum += x;
    nSumSq += x * x;
  }
  let nMean = nSum / (N_SAMPLES as f64);
  let nVar = (nSumSq / (N_SAMPLES as f64)) - (nMean * nMean);
  let nStd = sqrt(nVar);
  if (abs(nMean - 10.0) > 0.12) return 4;
  if (abs(nStd - 2.5) > 0.1) return 5;

  // Exponential(2.0) over 20,000 samples: mean ~ 0.5, all >= 0.0.
  let eSum = 0.0;
  for (let i: i32 = 0; i < N_SAMPLES; i += 1) {
    let x = rng.nextExponential(2.0);
    if (x < 0.0) return 6;
    eSum += x;
  }
  let eMean = eSum / (N_SAMPLES as f64);
  if (abs(eMean - 0.5) > 0.03) return 7;

  // Guard lambda <= 0.
  if (rng.nextExponential(0.0) != 0.0) return 8;
  if (rng.nextExponential(-1.0) != 0.0) return 9;

  return 0;
}

export function test_range_bool_shuffle_jump(): i32 {
  arenaInit(4);
  let rng = Rng.fromSeed(42u64);

  // Edge cases for nextRangeI64: hi <= lo returns lo.
  if (rng.nextRangeI64(7i64, 7i64) != 7i64) return 1;
  if (rng.nextRangeI64(9i64, 3i64) != 9i64) return 2;
  if (rng.nextRangeI64(-4i64, -3i64) != -4i64) return 3;

  // Bounds & full coverage for nextRangeI64(-5, 5).
  unsafe {
    let counts = alloc(10 * 4) as i32*;
    for (let k: isize = 0; k < 10; k += 1) counts[k] = 0;
    for (let i: i32 = 0; i < 10000; i += 1) {
      let v = rng.nextRangeI64(-5i64, 5i64);
      if (v < -5i64 || v >= 5i64) return 4;
      let idx = (v + 5i64) as isize;
      counts[idx] = counts[idx] + 1;
    }
    for (let k: isize = 0; k < 10; k += 1) {
      if (counts[k] == 0) return 5;
  }
  }

  // nextBool edge cases and probability sanity.
  for (let i: i32 = 0; i < 100; i += 1) {
    if (rng.nextBool(0.0)) return 6;
    if (!rng.nextBool(1.0)) return 7;
  }
  let trues: i32 = 0;
  for (let i: i32 = 0; i < 4000; i += 1) {
    if (rng.nextBool(0.25)) trues += 1;
  }
  if (trues < 850 || trues > 1150) return 8;

  // shuffleI64 preserves permutation of 0..31 and actually permutes.
  let n: isize = 32;
  let movedI: i32 = 0;
  unsafe {
    let arrI = alloc(32 * 8) as i64*;
    let seen = alloc(32 * 4) as i32*;
    for (let i: isize = 0; i < n; i += 1) {
      arrI[i] = i as i64;
      seen[i] = 0;
    }
    rng.shuffleI64(arrI, n);
    for (let i: isize = 0; i < n; i += 1) {
      let val = arrI[i];
      if (val < 0i64 || val >= (n as i64)) return 9;
      let idx = val as isize;
      seen[idx] = seen[idx] + 1;
      if (val != (i as i64)) movedI += 1;
    }
    for (let i: isize = 0; i < n; i += 1) {
      if (seen[i] != 1) return 10;
    }
  }
  if (movedI == 0) return 11;

  // shuffleF64 preserves sum and actually permutes.
  let origSum = 0.0;
  let shufSum = 0.0;
  let movedF: i32 = 0;
  unsafe {
    let arrF = alloc(32 * 8) as f64*;
    for (let i: isize = 0; i < n; i += 1) {
      let v = (i + 1) as f64;
      arrF[i] = v;
      origSum += v;
    }
    rng.shuffleF64(arrF, n);
    for (let i: isize = 0; i < n; i += 1) {
      shufSum += arrF[i];
      if (arrF[i] != ((i + 1) as f64)) movedF += 1;
    }
  }
  if (abs(shufSum - origSum) > 1e-12) return 12;
  if (movedF == 0) return 13;

  // jumpStream() matches exact reference vector and produces independent stream.
  let j0 = Rng.fromSeed(42u64);
  let j1 = Rng.fromSeed(42u64);
  j1.jumpStream();
  if (j1.nextU64() != 0x50086ef83cbf4f4au64) return 14;
  if (j1.nextU64() != 0xba285ec21347d703u64) return 15;
  let first0 = j0.nextU64();
  if (first0 == 0x50086ef83cbf4f4au64) return 16;

  // Jumping twice matches two distinct non-overlapping substreams.
  let j2 = Rng.fromSeed(42u64);
  j2.jumpStream();
  j2.jumpStream();
  let v2 = j2.nextU64();
  if (v2 == 0x50086ef83cbf4f4au64 || v2 == first0) return 17;

  // jumpStream() clears cached normal spare.
  let js = Rng.fromSeed(42u64);
  let _n = js.nextNormal(0.0, 1.0);
  if (!js.hasSpare) return 18;
  js.jumpStream();
  if (js.hasSpare) return 19;

  return 0;
}

export function test_no_alloc_sampling_loops(): i32 {
  arenaInit(4);
  let rng = Rng.fromSeed(999u64);
  unsafe {
    let bufI64 = alloc(16 * 8) as i64*;
    let bufF64 = alloc(16 * 8) as f64*;

    let before = arenaAllocatedBytes();
    let rc = runNoAllocSamplingKernel(rng, bufI64, bufF64);
    let after = arenaAllocatedBytes();
    if (rc != 0) return rc;
    if (after != before) return 99;
  }
  return 0;
}
