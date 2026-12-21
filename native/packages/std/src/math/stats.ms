// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-allocation SIMD descriptive statistics over contiguous `f64` buffers.
// All functions are `@effects(no_alloc)` and bare-metal safe.
import { max, min, sqrt } from "@modelscript/std/core/math";

export struct MinMax {
  min: f64;
  max: f64;
}

export struct LinRegResult {
  slope: f64;
  intercept: f64;
  r2: f64;
}

// 2-wide `f64x2` SIMD sum over `data[0..n]` with scalar tail.
export function sumF64(data: f64*, n: isize): f64 {
  if (n <= 0) return 0.0;
  let i: isize = 0;
  let vAcc = f64x2Splat(0.0);
  let vecEnd = n & (-2);
  unsafe {
    while (i < vecEnd) {
      vAcc = f64x2Add(vAcc, simdLoad128(&data[i]));
      i += 2;
    }
    let acc = f64x2Extract(vAcc, 0) + f64x2Extract(vAcc, 1);
    while (i < n) {
      acc += data[i];
      i += 1;
    }
    return acc;
  }
}

export function meanF64(data: f64*, n: isize): f64 {
  if (n <= 0) return 0.0;
  return sumF64(data, n) / (n as f64);
}

function sumSqDevF64(data: f64*, n: isize, mean: f64): f64 {
  let i: isize = 0;
  let vMean = f64x2Splat(mean);
  let vAcc = f64x2Splat(0.0);
  let vecEnd = n & (-2);
  unsafe {
    while (i < vecEnd) {
      let diff = f64x2Sub(simdLoad128(&data[i]), vMean);
      vAcc = f64x2Add(vAcc, f64x2Mul(diff, diff));
      i += 2;
    }
    let acc = f64x2Extract(vAcc, 0) + f64x2Extract(vAcc, 1);
    while (i < n) {
      let d = data[i] - mean;
      acc += d * d;
      i += 1;
    }
    return acc;
  }
}

// Population variance (two-pass SIMD `f64x2`). Returns `0.0` if `n <= 0`.
export function varianceF64(data: f64*, n: isize): f64 {
  ensure result >= 0.0;
  if (n <= 0) return 0.0;
  let mean = meanF64(data, n);
  return sumSqDevF64(data, n, mean) / (n as f64);
}

// Sample variance with Bessel correction (`n - 1` denominator). Returns `0.0` if `n < 2`.
export function sampleVarianceF64(data: f64*, n: isize): f64 {
  ensure result >= 0.0;
  if (n < 2) return 0.0;
  let mean = meanF64(data, n);
  return sumSqDevF64(data, n, mean) / ((n - 1) as f64);
}

// Population standard deviation. Returns `0.0` if `n <= 0`.
export function stddevF64(data: f64*, n: isize): f64 {
  ensure result >= 0.0;
  if (n <= 0) return 0.0;
  return sqrt(varianceF64(data, n));
}

// Minimum and maximum of `data[0..n]` using 2-wide `f64x2` SIMD (`f64x2Min`/`f64x2Max`) with scalar tail.
export function minMaxF64(data: f64*, n: isize): MinMax {
  if (n <= 0) return MinMax { min: 0.0, max: 0.0 };
  unsafe {
    if (n == 1) return MinMax { min: data[0], max: data[0] };
    let v0 = simdLoad128(&data[0]);
    let vLo = f64x2Min(v0, v0);
    let vHi = vLo;
    let i: isize = 2;
    let vecEnd = n & (-2);
    while (i < vecEnd) {
      let v = simdLoad128(&data[i]);
      vLo = f64x2Min(vLo, v);
      vHi = f64x2Max(vHi, v);
      i += 2;
    }
    let lo = min(f64x2Extract(vLo, 0), f64x2Extract(vLo, 1));
    let hi = max(f64x2Extract(vHi, 0), f64x2Extract(vHi, 1));
    while (i < n) {
      let v = data[i];
      lo = min(lo, v);
      hi = max(hi, v);
      i += 1;
    }
    return MinMax { min: lo, max: hi };
  }
}

// 2-wide `f64x2` SIMD dot product over `a[0..n]` and `b[0..n]`.
export function dotF64(a: f64*, b: f64*, n: isize): f64 {
  if (n <= 0) return 0.0;
  let i: isize = 0;
  let vAcc = f64x2Splat(0.0);
  let vecEnd = n & (-2);
  unsafe {
    while (i < vecEnd) {
      let va = simdLoad128(&a[i]);
      let vb = simdLoad128(&b[i]);
      vAcc = f64x2Add(vAcc, f64x2Mul(va, vb));
      i += 2;
    }
    let acc = f64x2Extract(vAcc, 0) + f64x2Extract(vAcc, 1);
    while (i < n) {
      acc += a[i] * b[i];
      i += 1;
    }
    return acc;
  }
}

export function normL2F64(data: f64*, n: isize): f64 {
  ensure result >= 0.0;
  if (n <= 0) return 0.0;
  return sqrt(dotF64(data, data, n));
}

// Population covariance (two-pass SIMD `f64x2`). Returns `0.0` if `n <= 0`.
export function covarianceF64(x: f64*, y: f64*, n: isize): f64 {
  if (n <= 0) return 0.0;
  let mx = meanF64(x, n);
  let my = meanF64(y, n);
  let vMx = f64x2Splat(mx);
  let vMy = f64x2Splat(my);
  let vAcc = f64x2Splat(0.0);
  let i: isize = 0;
  let vecEnd = n & (-2);
  unsafe {
    while (i < vecEnd) {
      let dx = f64x2Sub(simdLoad128(&x[i]), vMx);
      let dy = f64x2Sub(simdLoad128(&y[i]), vMy);
      vAcc = f64x2Add(vAcc, f64x2Mul(dx, dy));
      i += 2;
    }
    let acc = f64x2Extract(vAcc, 0) + f64x2Extract(vAcc, 1);
    while (i < n) {
      acc += (x[i] - mx) * (y[i] - my);
      i += 1;
    }
    return acc / (n as f64);
  }
}

// Pearson correlation coefficient. Returns `0.0` if `n <= 0` or either series is constant.
export function pearsonCorrF64(x: f64*, y: f64*, n: isize): f64 {
  if (n <= 0) return 0.0;
  let mx = meanF64(x, n);
  let my = meanF64(y, n);
  let vMx = f64x2Splat(mx);
  let vMy = f64x2Splat(my);
  let vSxx = f64x2Splat(0.0);
  let vSyy = f64x2Splat(0.0);
  let vSxy = f64x2Splat(0.0);
  let i: isize = 0;
  let vecEnd = n & (-2);
  unsafe {
    while (i < vecEnd) {
      let dx = f64x2Sub(simdLoad128(&x[i]), vMx);
      let dy = f64x2Sub(simdLoad128(&y[i]), vMy);
      vSxx = f64x2Add(vSxx, f64x2Mul(dx, dx));
      vSyy = f64x2Add(vSyy, f64x2Mul(dy, dy));
      vSxy = f64x2Add(vSxy, f64x2Mul(dx, dy));
      i += 2;
    }
    let sxx = f64x2Extract(vSxx, 0) + f64x2Extract(vSxx, 1);
    let syy = f64x2Extract(vSyy, 0) + f64x2Extract(vSyy, 1);
    let sxy = f64x2Extract(vSxy, 0) + f64x2Extract(vSxy, 1);
    while (i < n) {
      let dx = x[i] - mx;
      let dy = y[i] - my;
      sxx += dx * dx;
      syy += dy * dy;
      sxy += dx * dy;
      i += 1;
    }
    let denom = sqrt(sxx * syy);
    if (denom == 0.0) return 0.0;
    return sxy / denom;
  }
}

// Ordinary least squares linear regression (`y = slope * x + intercept`).
export function linRegF64(x: f64*, y: f64*, n: isize): LinRegResult {
  if (n <= 0) return LinRegResult { slope: 0.0, intercept: 0.0, r2: 0.0 };
  let mx = meanF64(x, n);
  let my = meanF64(y, n);
  let vMx = f64x2Splat(mx);
  let vMy = f64x2Splat(my);
  let vSxx = f64x2Splat(0.0);
  let vSyy = f64x2Splat(0.0);
  let vSxy = f64x2Splat(0.0);
  let i: isize = 0;
  let vecEnd = n & (-2);
  unsafe {
    while (i < vecEnd) {
      let dx = f64x2Sub(simdLoad128(&x[i]), vMx);
      let dy = f64x2Sub(simdLoad128(&y[i]), vMy);
      vSxx = f64x2Add(vSxx, f64x2Mul(dx, dx));
      vSyy = f64x2Add(vSyy, f64x2Mul(dy, dy));
      vSxy = f64x2Add(vSxy, f64x2Mul(dx, dy));
      i += 2;
    }
    let sxx = f64x2Extract(vSxx, 0) + f64x2Extract(vSxx, 1);
    let syy = f64x2Extract(vSyy, 0) + f64x2Extract(vSyy, 1);
    let sxy = f64x2Extract(vSxy, 0) + f64x2Extract(vSxy, 1);
    while (i < n) {
      let dx = x[i] - mx;
      let dy = y[i] - my;
      sxx += dx * dx;
      syy += dy * dy;
      sxy += dx * dy;
      i += 1;
    }
    if (sxx == 0.0) return LinRegResult { slope: 0.0, intercept: my, r2: 0.0 };
    let slope = sxy / sxx;
    let intercept = my - slope * mx;
    let r2 = 1.0 if syy == 0.0 else (sxy * sxy) / (sxx * syy);
    return LinRegResult { slope: slope, intercept: intercept, r2: r2 };
  }
}
