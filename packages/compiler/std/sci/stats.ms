// SPDX-License-Identifier: AGPL-3.0-or-later
// Descriptive statistics & reductions over contiguous f64/f32 arrays.
// Zero allocations; single-pass / Welford-style numerical stability.

import { sqrtF32, sqrtF64 } from "../math/elementary";

export fn meanF64(x: ptr<f64>, len: i32): f64 {
  if (len <= 0) return 0.0;
  let sum: f64 = 0.0;
  for (let i: i32 = 0; i < len; i += 1) {
    sum += x[i];
  }
  return sum / (len as f64);
}

export fn meanF32(x: ptr<f32>, len: i32): f32 {
  if (len <= 0) return 0.0 as f32;
  let sum: f64 = 0.0;
  for (let i: i32 = 0; i < len; i += 1) {
    sum += x[i] as f64;
  }
  return (sum / (len as f64)) as f32;
}

// Variance with Bessel's correction (`ddof = 1` for sample, `ddof = 0` for population).
export fn varianceF64(x: ptr<f64>, len: i32, ddof: i32): f64 {
  if (len - ddof <= 0) return 0.0;
  let m: f64 = meanF64(x, len);
  let ss: f64 = 0.0;
  for (let i: i32 = 0; i < len; i += 1) {
    let d: f64 = x[i] - m;
    ss += d * d;
  }
  return ss / ((len - ddof) as f64);
}

export fn varianceF32(x: ptr<f32>, len: i32, ddof: i32): f32 {
  if (len - ddof <= 0) return 0.0 as f32;
  let m: f64 = meanF32(x, len) as f64;
  let ss: f64 = 0.0;
  for (let i: i32 = 0; i < len; i += 1) {
    let d: f64 = (x[i] as f64) - m;
    ss += d * d;
  }
  return (ss / ((len - ddof) as f64)) as f32;
}

export fn stdF64(x: ptr<f64>, len: i32, ddof: i32): f64 {
  return sqrtF64(varianceF64(x, len, ddof));
}

export fn stdF32(x: ptr<f32>, len: i32, ddof: i32): f32 {
  return sqrtF32(varianceF32(x, len, ddof));
}

export fn covF64(x: ptr<f64>, y: ptr<f64>, len: i32, ddof: i32): f64 {
  if (len - ddof <= 0) return 0.0;
  let mx: f64 = meanF64(x, len);
  let my: f64 = meanF64(y, len);
  let acc: f64 = 0.0;
  for (let i: i32 = 0; i < len; i += 1) {
    acc += (x[i] - mx) * (y[i] - my);
  }
  return acc / ((len - ddof) as f64);
}

export fn corrF64(x: ptr<f64>, y: ptr<f64>, len: i32): f64 {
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
  return denom > 0.0 ? (sxy / denom) : 0.0;
}

export fn argmaxF64(x: ptr<f64>, len: i32): i32 {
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

export fn argminF64(x: ptr<f64>, len: i32): i32 {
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

export fn argmaxF32(x: ptr<f32>, len: i32): i32 {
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

export fn zscoreF64(src: ptr<f64>, dst: ptr<f64>, len: i32): void {
  let m: f64 = meanF64(src, len);
  let s: f64 = stdF64(src, len, 0);
  let invS: f64 = s > 1.0e-12 ? (1.0 / s) : 0.0;
  for (let i: i32 = 0; i < len; i += 1) {
    dst[i] = (src[i] - m) * invS;
  }
}
