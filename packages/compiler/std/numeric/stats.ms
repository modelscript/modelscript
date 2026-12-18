// SPDX-License-Identifier: AGPL-3.0-or-later
// Descriptive statistics & reductions over contiguous f64/f32 arrays.
// Zero allocations; single-pass / Welford-style numerical stability.

import { stdAlloc } from "../alloc/arena";
import { sqrtF32, sqrtF64 } from "../math/elementary";

export enum StatsVarianceMode {
  Population = 0,
  Sample = 1
}

export struct StatsAccumulator {
  mode: StatsVarianceMode;
  count: i32;
  meanVal: f64;
  m2: f64;
  minVal: f64;
  maxVal: f64;

  create(mode: StatsVarianceMode): ptr<StatsAccumulator> {
    let s: ptr<StatsAccumulator> = stdAlloc(sizeof(StatsAccumulator) as i32) as ptr<StatsAccumulator>;
    s.mode = mode;
    s.count = 0;
    s.meanVal = 0.0;
    s.m2 = 0.0;
    s.minVal = 0.0;
    s.maxVal = 0.0;
    return s;
  }

  reset(): void {
    this.count = 0;
    this.meanVal = 0.0;
    this.m2 = 0.0;
    this.minVal = 0.0;
    this.maxVal = 0.0;
  }

  push(x: f64): void {
    statsPushKernel(this, x);
  }

  pushSlice(x: ptr<f64>, len: i32): void {
    statsPushSliceKernel(this, x, len);
  }

  samples(): i32 {
    return this.count;
  }

  mean(): f64 {
    return this.meanVal;
  }

  variance(): f64 {
    let ddof: i32 = 0;
    switch (this.mode) {
      Population => { ddof = 0; },
      Sample => { ddof = 1; }
    }
    let denom: i32 = this.count - ddof;
    if (denom <= 0) return 0.0;
    return this.m2 / (denom as f64);
  }

  stdDev(): f64 {
    return sqrtF64(this.variance());
  }

  min(): f64 {
    return this.minVal;
  }

  max(): f64 {
    return this.maxVal;
  }

  cov(x: ptr<f64>, y: ptr<f64>, len: i32): f64 {
    let ddof: i32 = 0;
    switch (this.mode) {
      Population => { ddof = 0; },
      Sample => { ddof = 1; }
    }
    return covF64(x, y, len, ddof);
  }

  corr(x: ptr<f64>, y: ptr<f64>, len: i32): f64 {
    return corrF64(x, y, len);
  }

  argmax(x: ptr<f64>, len: i32): i32 {
    return argmaxF64(x, len);
  }

  argmin(x: ptr<f64>, len: i32): i32 {
    return argminF64(x, len);
  }

  zscore(src: ptr<f64>, dst: ptr<f64>, len: i32): void {
    zscoreF64(src, dst, len);
  }
}

@no_gc
export function statsPushKernel(s: ptr<StatsAccumulator>, x: f64): void {
  if (s.count == 0) {
    s.minVal = x;
    s.maxVal = x;
  } else {
    if (x < s.minVal) s.minVal = x;
    if (x > s.maxVal) s.maxVal = x;
  }
  s.count += 1;
  let d1: f64 = x - s.meanVal;
  s.meanVal += d1 / (s.count as f64);
  let d2: f64 = x - s.meanVal;
  s.m2 += d1 * d2;
}

@no_gc
export function statsPushSliceKernel(s: ptr<StatsAccumulator>, x: ptr<f64>, len: i32): void {
  for (let i: i32 = 0; i < len; i += 1) {
    statsPushKernel(s, x[i]);
  }
}

@no_gc
export function meanF64(x: ptr<f64>, len: i32): f64 {
  if (len <= 0) return 0.0;
  let sum: f64 = 0.0;
  for (let i: i32 = 0; i < len; i += 1) {
    sum += x[i];
  }
  return sum / (len as f64);
}

@no_gc
export function meanF32(x: ptr<f32>, len: i32): f32 {
  if (len <= 0) return 0.0f32;
  let sum: f64 = 0.0;
  for (let i: i32 = 0; i < len; i += 1) {
    sum += x[i] as f64;
  }
  return (sum / (len as f64)) as f32;
}

// Variance with Bessel's correction (`ddof = 1` for sample, `ddof = 0` for population).
@no_gc
export function varianceF64(x: ptr<f64>, len: i32, ddof: i32): f64 {
  if (len - ddof <= 0) return 0.0;
  let m: f64 = meanF64(x, len);
  let ss: f64 = 0.0;
  for (let i: i32 = 0; i < len; i += 1) {
    let d: f64 = x[i] - m;
    ss += d * d;
  }
  return ss / ((len - ddof) as f64);
}

@no_gc
export function varianceF32(x: ptr<f32>, len: i32, ddof: i32): f32 {
  if (len - ddof <= 0) return 0.0f32;
  let m: f64 = meanF32(x, len) as f64;
  let ss: f64 = 0.0;
  for (let i: i32 = 0; i < len; i += 1) {
    let d: f64 = (x[i] as f64) - m;
    ss += d * d;
  }
  return (ss / ((len - ddof) as f64)) as f32;
}

export function stdF64(x: ptr<f64>, len: i32, ddof: i32): f64 {
  return sqrtF64(varianceF64(x, len, ddof));
}

export function stdF32(x: ptr<f32>, len: i32, ddof: i32): f32 {
  return sqrtF32(varianceF32(x, len, ddof));
}

@no_gc
export function covF64(x: ptr<f64>, y: ptr<f64>, len: i32, ddof: i32): f64 {
  if (len - ddof <= 0) return 0.0;
  let mx: f64 = meanF64(x, len);
  let my: f64 = meanF64(y, len);
  let acc: f64 = 0.0;
  for (let i: i32 = 0; i < len; i += 1) {
    acc += (x[i] - mx) * (y[i] - my);
  }
  return acc / ((len - ddof) as f64);
}

@no_gc
export function corrF64(x: ptr<f64>, y: ptr<f64>, len: i32): f64 {
  if (len <= 1) return 0.0;
  let mx: f64 = meanF64(x, len);
  let my: f64 = meanF64(y, len);
  let sxy: f64 = 0.0;
  let sxx: f64 = 0.0;
  let syy: f64 = 0.0;
  for (let i: i32 = 0; i < len; i += 1) {
    let dx: f64 = x[i] - mx;
    let dy: f64 = y[i] - my;
    sxy += dx * dy;
    sxx += dx * dx;
    syy += dy * dy;
  }
  let denom: f64 = sqrtF64(sxx * syy);
  return (sxy / denom) if denom > 0.0 else 0.0;
}

@no_gc
export function argmaxF64(x: ptr<f64>, len: i32): i32 {
  if (len <= 0) return -1;
  let bestIdx: i32 = 0;
  let bestVal: f64 = x[0];
  for (let i: i32 = 1; i < len; i += 1) {
    if (x[i] > bestVal) {
      bestVal = x[i];
      bestIdx = i;
    }
  }
  return bestIdx;
}

@no_gc
export function argminF64(x: ptr<f64>, len: i32): i32 {
  if (len <= 0) return -1;
  let bestIdx: i32 = 0;
  let bestVal: f64 = x[0];
  for (let i: i32 = 1; i < len; i += 1) {
    if (x[i] < bestVal) {
      bestVal = x[i];
      bestIdx = i;
    }
  }
  return bestIdx;
}

@no_gc
export function argmaxF32(x: ptr<f32>, len: i32): i32 {
  if (len <= 0) return -1;
  let bestIdx: i32 = 0;
  let bestVal: f32 = x[0];
  for (let i: i32 = 1; i < len; i += 1) {
    if (x[i] > bestVal) {
      bestVal = x[i];
      bestIdx = i;
    }
  }
  return bestIdx;
}

@no_gc
export function zscoreF64(src: ptr<f64>, dst: ptr<f64>, len: i32): void {
  let m: f64 = meanF64(src, len);
  let s: f64 = stdF64(src, len, 0);
  let invS: f64 = (1.0 / s) if s > 1.0e-12 else 0.0;
  for (let i: i32 = 0; i < len; i += 1) {
    dst[i] = (src[i] - m) * invS;
  }
}
