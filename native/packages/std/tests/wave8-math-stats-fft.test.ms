// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 8A: Reference-slot sizing for Column/SoA2/SpscRing + zero-alloc SIMD stats & radix-2 FFT.
import { alloc, arenaAllocatedBytes, arenaInit } from "@modelscript/std/mem/arena";
import { Column, SoA2 } from "@modelscript/std/coll/soa";
import { SpscRing } from "@modelscript/std/sync/spsc";
import {
  LinRegResult,
  MinMax,
  TAU,
  cos,
  covarianceF64,
  dotF64,
  fftInPlace,
  ifftInPlace,
  isPowerOfTwo,
  linRegF64,
  magnitudeSpectrum,
  meanF64,
  minMaxF64,
  normL2F64,
  pearsonCorrF64,
  sampleVarianceF64,
  sin,
  stddevF64,
  sumF64,
  varianceF64,
} from "@modelscript/std/math";

function absF64(x: f64): f64 {
  return -x if x < 0.0 else x;
}

class BigClass {
  f0: i64;
  f1: i64;
  f2: i64;
  f3: i64;
  f4: i64;
  f5: i64;
  f6: i64;
  f7: i64;
  f8: i64;
  f9: i64;
  f10: i64;
  f11: i64;
  f12: i64;
  f13: i64;
  f14: i64;
  f15: i64;

  constructor(seed: i64) {
    this.f0 = seed;
    this.f1 = seed + 1;
    this.f2 = seed + 2;
    this.f3 = seed + 3;
    this.f4 = seed + 4;
    this.f5 = seed + 5;
    this.f6 = seed + 6;
    this.f7 = seed + 7;
    this.f8 = seed + 8;
    this.f9 = seed + 9;
    this.f10 = seed + 10;
    this.f11 = seed + 11;
    this.f12 = seed + 12;
    this.f13 = seed + 13;
    this.f14 = seed + 14;
    this.f15 = seed + 15;
  }

  check(seed: i64): bool {
    return this.f0 == seed &&
      this.f1 == seed + 1 &&
      this.f7 == seed + 7 &&
      this.f15 == seed + 15;
  }
}

@effects(no_alloc)
function runStatsEvenKernel(x: f64*, y: f64*): i32 {
  // x = [1, 2, 3, 4, 5, 6] -> sum=21, mean=3.5, pop var=35/12=2.916666..., sample var=3.5
  let s = sumF64(x, 6);
  if (absF64(s - 21.0) > 1e-12) return 1;
  let m = meanF64(x, 6);
  if (absF64(m - 3.5) > 1e-12) return 2;
  let v = varianceF64(x, 6);
  if (absF64(v - (35.0 / 12.0)) > 1e-12) return 3;
  let sv = sampleVarianceF64(x, 6);
  if (absF64(sv - 3.5) > 1e-12) return 4;
  let sd = stddevF64(x, 6);
  if (absF64(sd * sd - v) > 1e-12) return 5;
  let mm: MinMax = minMaxF64(x, 6);
  if (mm.min != 1.0 || mm.max != 6.0) return 6;
  // y = 2*x + 1 = [3, 5, 7, 9, 11, 13]
  // dot(x, y) = 3 + 10 + 21 + 36 + 55 + 78 = 203
  let d = dotF64(x, y, 6);
  if (absF64(d - 203.0) > 1e-12) return 7;
  // normL2(x) = sqrt(1+4+9+16+25+36) = sqrt(91)
  let nl = normL2F64(x, 6);
  if (absF64(nl * nl - 91.0) > 1e-12) return 8;
  // cov(x, 2x+1) = 2 * var(x) = 35/6
  let cov = covarianceF64(x, y, 6);
  if (absF64(cov - (35.0 / 6.0)) > 1e-12) return 9;
  let corr = pearsonCorrF64(x, y, 6);
  if (absF64(corr - 1.0) > 1e-12) return 10;
  let lr: LinRegResult = linRegF64(x, y, 6);
  if (absF64(lr.slope - 2.0) > 1e-12 || absF64(lr.intercept - 1.0) > 1e-12 || absF64(lr.r2 - 1.0) > 1e-12) {
    return 11;
  }
  return 0;
}

@effects(no_alloc)
function runStatsOddKernel(x: f64*, y: f64*, negY: f64*): i32 {
  // x = [2, 4, 4, 4, 5, 5, 7] -> n=7 (odd tail), sum=31
  // With [-1, 3, -5, 7, 2] (n=5): sum=6, mean=1.2, var=((4.84+3.24+38.44+33.64+0.64)/5)=16.16
  let s = sumF64(x, 5);
  if (absF64(s - 6.0) > 1e-12) return 20;
  let m = meanF64(x, 5);
  if (absF64(m - 1.2) > 1e-12) return 21;
  let v = varianceF64(x, 5);
  if (absF64(v - 16.16) > 1e-12) return 22;
  let sv = sampleVarianceF64(x, 5);
  if (absF64(sv - 20.2) > 1e-12) return 23;
  let mm: MinMax = minMaxF64(x, 5);
  if (mm.min != -5.0 || mm.max != 7.0) return 24;
  // Exact negative linear relation negY = -3*x + 4
  let rNeg = pearsonCorrF64(x, negY, 5);
  if (absF64(rNeg - (-1.0)) > 1e-12) return 25;
  let lrNeg: LinRegResult = linRegF64(x, negY, 5);
  if (absF64(lrNeg.slope - (-3.0)) > 1e-12 || absF64(lrNeg.intercept - 4.0) > 1e-12 || absF64(lrNeg.r2 - 1.0) > 1e-12) {
    return 26;
  }
  // y = [1, 2, 1, 2, 1] -> imperfect fit check & dot product
  let dot = dotF64(x, y, 5);
  // (-1)*1 + 3*2 + (-5)*1 + 7*2 + 2*1 = -1 + 6 - 5 + 14 + 2 = 16
  if (absF64(dot - 16.0) > 1e-12) return 27;
  // Edge cases: n = 0, n = 1
  if (sumF64(x, 0) != 0.0 || meanF64(x, 0) != 0.0 || varianceF64(x, 0) != 0.0) return 28;
  if (sampleVarianceF64(x, 1) != 0.0 || sampleVarianceF64(x, 0) != 0.0) return 29;
  let mm1 = minMaxF64(x, 1);
  if (mm1.min != -1.0 || mm1.max != -1.0) return 30;
  let mm0 = minMaxF64(x, 0);
  if (mm0.min != 0.0 || mm0.max != 0.0) return 31;
  return 0;
}

export function test_stats_simd_no_alloc(): i32 {
  arenaInit(4);
  unsafe {
    let xEven = alloc(6 * 8) as f64*;
    let yEven = alloc(6 * 8) as f64*;
    for (let i: isize = 0; i < 6; i += 1) {
      let v = (i + 1) as f64;
      xEven[i] = v;
      yEven[i] = 2.0 * v + 1.0;
    }

    let xOdd = alloc(5 * 8) as f64*;
    let yOdd = alloc(5 * 8) as f64*;
    let negY = alloc(5 * 8) as f64*;
    xOdd[0] = -1.0; xOdd[1] = 3.0; xOdd[2] = -5.0; xOdd[3] = 7.0; xOdd[4] = 2.0;
    yOdd[0] = 1.0; yOdd[1] = 2.0; yOdd[2] = 1.0; yOdd[3] = 2.0; yOdd[4] = 1.0;
    for (let i: isize = 0; i < 5; i += 1) {
      negY[i] = -3.0 * xOdd[i] + 4.0;
    }

    let m0 = arenaAllocatedBytes();
    let rc1 = runStatsEvenKernel(xEven, yEven);
    let rc2 = runStatsOddKernel(xOdd, yOdd, negY);
    let m1 = arenaAllocatedBytes();
    if (rc1 != 0) return rc1;
    if (rc2 != 0) return rc2;
    if (m1 != m0) return 99;
  }
  return 0;
}

@effects(no_alloc)
function runFftKernels(
  re: f64*,
  im: f64*,
  mag: f64*,
  origRe: f64*,
  origIm: f64*,
  n: isize
): i32 {
  if (!isPowerOfTwo(1) || !isPowerOfTwo(2) || !isPowerOfTwo(16) || !isPowerOfTwo(64)) return 1;
  if (isPowerOfTwo(0) || isPowerOfTwo(-4) || isPowerOfTwo(3) || isPowerOfTwo(6) || isPowerOfTwo(10)) return 2;

  // Reject non-power-of-two lengths.
  if (fftInPlace(re, im, 0)) return 3;
  if (fftInPlace(re, im, 6)) return 4;
  if (ifftInPlace(re, im, 10)) return 5;

  // 1) Impulse [1, 0, 0, ...] -> flat spectrum mag = 1.0 everywhere.
  for (let i: isize = 0; i < n; i += 1) {
    unsafe {
      re[i] = 1.0 if i == 0 else 0.0;
      im[i] = 0.0;
    }
  }
  if (!fftInPlace(re, im, n)) return 6;
  magnitudeSpectrum(re, im, mag, n);
  for (let i: isize = 0; i < n; i += 1) {
    unsafe { if (absF64(mag[i] - 1.0) > 1e-10) return 7; }
  }

  // 2) DC constant signal [3.5, 3.5, ...] -> bin 0 = 3.5 * n, others = 0.
  for (let i: isize = 0; i < n; i += 1) {
    unsafe {
      re[i] = 3.5;
      im[i] = 0.0;
    }
  }
  if (!fftInPlace(re, im, n)) return 8;
  magnitudeSpectrum(re, im, mag, n);
  unsafe { if (absF64(mag[0] - 3.5 * (n as f64)) > 1e-10) return 9; }
  for (let i: isize = 1; i < n; i += 1) {
    unsafe { if (mag[i] > 1e-10) return 10; }
  }

  // 3) Pure cosine tone at bin k = 3: exact peak at bins 3 and n - 3 with magnitude n / 2.
  let toneBin: isize = 3;
  let nf = n as f64;
  for (let i: isize = 0; i < n; i += 1) {
    unsafe {
      re[i] = cos(TAU * (toneBin as f64) * (i as f64) / nf);
      im[i] = 0.0;
    }
  }
  if (!fftInPlace(re, im, n)) return 11;
  magnitudeSpectrum(re, im, mag, n);
  let halfN = 0.5 * nf;
  for (let i: isize = 0; i < n; i += 1) {
    let expected = halfN if (i == toneBin || i == (n - toneBin)) else 0.0;
    unsafe { if (absF64(mag[i] - expected) > 1e-9) return 12; }
  }

  // 4) Pure sine tone at bin k = 2: exact peak at bins 2 and n - 2 with magnitude n / 2.
  let sinBin: isize = 2;
  for (let i: isize = 0; i < n; i += 1) {
    unsafe {
      re[i] = sin(TAU * (sinBin as f64) * (i as f64) / nf);
      im[i] = 0.0;
    }
  }
  if (!fftInPlace(re, im, n)) return 13;
  magnitudeSpectrum(re, im, mag, n);
  for (let i: isize = 0; i < n; i += 1) {
    let expected = halfN if (i == sinBin || i == (n - sinBin)) else 0.0;
    unsafe { if (absF64(mag[i] - expected) > 1e-9) return 14; }
  }

  // 5) Complex round-trip: fftInPlace -> ifftInPlace recovers input within 1e-10.
  for (let i: isize = 0; i < n; i += 1) {
    let t = (i as f64) / nf;
    let rv = cos(TAU * t) + 0.5 * sin(TAU * 4.0 * t) - 0.25;
    let iv = 0.75 * sin(TAU * 2.0 * t) - 0.3 * cos(TAU * 5.0 * t);
    unsafe {
      origRe[i] = rv;
      origIm[i] = iv;
      re[i] = rv;
      im[i] = iv;
    }
  }
  if (!fftInPlace(re, im, n)) return 15;
  if (!ifftInPlace(re, im, n)) return 16;
  for (let i: isize = 0; i < n; i += 1) {
    unsafe {
      if (absF64(re[i] - origRe[i]) > 1e-10) return 17;
      if (absF64(im[i] - origIm[i]) > 1e-10) return 18;
    }
  }
  return 0;
}

export function test_fft_no_alloc(): i32 {
  arenaInit(4);
  unsafe {
    let re64 = alloc(64 * 8) as f64*;
    let im64 = alloc(64 * 8) as f64*;
    let mag64 = alloc(64 * 8) as f64*;
    let origRe64 = alloc(64 * 8) as f64*;
    let origIm64 = alloc(64 * 8) as f64*;

    let m0 = arenaAllocatedBytes();
    let rc16 = runFftKernels(re64, im64, mag64, origRe64, origIm64, 16);
    let rc64 = runFftKernels(re64, im64, mag64, origRe64, origIm64, 64);
    let m1 = arenaAllocatedBytes();
    if (rc16 != 0) return rc16;
    if (rc64 != 0) return 100 + rc64;
    if (m1 != m0) return 99;
  }
  return 0;
}

export function test_ref_slot_sizing_column_soa_spsc(): i32 {
  arenaInit(8);
  if (sizeof(BigClass) != 128) return 1;

  // Column<BigClass>(100): 100 * 4 = 400 bytes + small header (NOT 100 * 128 = 12,800 bytes).
  let b0 = arenaAllocatedBytes();
  let col = new Column<BigClass>(100);
  let colDelta = arenaAllocatedBytes() - b0;
  if (colDelta >= 600 || colDelta < 400) return 2;
  let r0 = new BigClass(10);
  let r1 = new BigClass(20);
  col.push(r0);
  col.push(r1);
  if (!col.get(0).check(10) || !col.get(1).check(20)) return 3;

  // SoA2<i64, BigClass>(100): 100 * 8 + 100 * 4 = 1,200 bytes + small header (NOT 13,600 bytes).
  let b1 = arenaAllocatedBytes();
  let soa = new SoA2<i64, BigClass>(100);
  let soaDelta = arenaAllocatedBytes() - b1;
  if (soaDelta >= 1500 || soaDelta < 1200) return 4;
  soa.push(100, r0);
  soa.push(200, r1);
  let keys = soa.col0Slice();
  let vals = soa.col1Slice();
  if (keys[0] != 100 || keys[1] != 200) return 5;
  if (!vals[0].check(10) || !vals[1].check(20)) return 6;

  // SpscRing<BigClass>(128): 128 * 4 = 512 bytes + padded ring object (~256 bytes) < 1,200 (NOT > 16,000!).
  let b2 = arenaAllocatedBytes();
  let ring = new SpscRing<BigClass>(128);
  let ringDelta = arenaAllocatedBytes() - b2;
  if (ringDelta >= 1200 || ringDelta < 512) return 7;
  if (!ring.tryPush(r0)) return 8;
  if (!ring.tryPush(r1)) return 9;
  let p0 = ring.tryPop();
  let p1 = ring.tryPop();
  if (p0 == null || !p0.check(10)) return 10;
  if (p1 == null || !p1.check(20)) return 11;
  if (ring.tryPop() != null) return 12;

  return 0;
}
