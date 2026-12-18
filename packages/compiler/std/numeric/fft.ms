// SPDX-License-Identifier: AGPL-3.0-or-later
// In-place Radix-2 Cooley-Tukey 1D FFT/IFFT, power spectrum, & signal windows.
// Zero allocations; operates on caller-provided re[0..n-1] and im[0..n-1] buffers (n = power of 2).

import { cosF64, MATH_TWO_PI, sinF64, sqrtF64 } from "../math/elementary";

export function isPowerOfTwo(n: i32): bool {
  return n > 0 && (n & (n - 1)) == 0;
}

// In-place complex FFT (`inverse = false`) or IFFT (`inverse = true`).
// Returns true on success, false if `n` is not a power of 2.
export function fftRadix2F64(n: i32, re: ptr<f64>, im: ptr<f64>, inverse: bool): bool {
  if (!isPowerOfTwo(n)) return false;

  // Bit-reversal permutation
  let j: i32 = 0;
  for (let i: i32 = 0; i < n; i += 1) {
    if (i < j) {
      let tr: f64 = re[i];
      let ti: f64 = im[i];
      re[i] = re[j];
      im[i] = im[j];
      re[j] = tr;
      im[j] = ti;
    }
    let m: i32 = n >> 1;
    while (m >= 1 && j >= m) {
      j -= m;
      m = m >> 1;
    }
    j += m;
  }

  // Cooley-Tukey butterfly stages
  let sign: f64 = 1.0 if inverse else -1.0;
  let len: i32 = 2;
  while (len <= n) {
    let half: i32 = len >> 1;
    let theta: f64 = sign * MATH_TWO_PI / (len as f64);
    let wStepRe: f64 = cosF64(theta);
    let wStepIm: f64 = sinF64(theta);

    let i: i32 = 0;
    while (i < n) {
      let wRe: f64 = 1.0;
      let wIm: f64 = 0.0;
      for (let k: i32 = 0; k < half; k += 1) {
        let uIdx: i32 = i + k;
        let vIdx: i32 = uIdx + half;
        let vr: f64 = re[vIdx] * wRe - im[vIdx] * wIm;
        let vi: f64 = re[vIdx] * wIm + im[vIdx] * wRe;
        re[vIdx] = re[uIdx] - vr;
        im[vIdx] = im[uIdx] - vi;
        re[uIdx] = re[uIdx] + vr;
        im[uIdx] = im[uIdx] + vi;
        let nextWRe: f64 = wRe * wStepRe - wIm * wStepIm;
        wIm = wRe * wStepIm + wIm * wStepRe;
        wRe = nextWRe;
      }
      i += len;
    }
    len = len << 1;
  }

  if (inverse) {
    let invN: f64 = 1.0 / (n as f64);
    for (let i: i32 = 0; i < n; i += 1) {
      re[i] *= invN;
      im[i] *= invN;
    }
  }
  return true;
}

export function fftMagnitudeF64(n: i32, re: ptr<f64>, im: ptr<f64>, outMag: ptr<f64>): void {
  for (let i: i32 = 0; i < n; i += 1) {
    outMag[i] = sqrtF64(re[i] * re[i] + im[i] * im[i]);
  }
}

export function hannWindowF64(n: i32, dst: ptr<f64>): void {
  if (n <= 1) {
    if (n == 1) dst[0] = 1.0;
    return;
  }
  let denom: f64 = (n - 1) as f64;
  for (let i: i32 = 0; i < n; i += 1) {
    dst[i] = 0.5 * (1.0 - cosF64(MATH_TWO_PI * (i as f64) / denom));
  }
}

// 2D Radix-2 FFT over row-major `rows x cols` complex buffers (both dims powers of 2).
// `work` must have size >= 2 * max(rows, cols) f64s.
export function fft2dRadix2F64(
  rows: i32,
  cols: i32,
  re: ptr<f64>,
  im: ptr<f64>,
  work: ptr<f64>,
  inverse: bool
): bool {
  if (!isPowerOfTwo(rows) || !isPowerOfTwo(cols)) return false;
  // Transform rows
  for (let r: i32 = 0; r < rows; r += 1) {
    let rRe: ptr<f64> = ((re as usize) + ((r * cols * 8) as usize)) as ptr<f64>;
    let rIm: ptr<f64> = ((im as usize) + ((r * cols * 8) as usize)) as ptr<f64>;
    if (!fftRadix2F64(cols, rRe, rIm, inverse)) return false;
  }
  // Transform columns via scratch
  let colRe: ptr<f64> = work;
  let colIm: ptr<f64> = ((work as usize) + ((rows * 8) as usize)) as ptr<f64>;
  for (let c: i32 = 0; c < cols; c += 1) {
    for (let r: i32 = 0; r < rows; r += 1) {
      colRe[r] = re[r * cols + c];
      colIm[r] = im[r * cols + c];
    }
    if (!fftRadix2F64(rows, colRe, colIm, inverse)) return false;
    for (let r: i32 = 0; r < rows; r += 1) {
      re[r * cols + c] = colRe[r];
      im[r * cols + c] = colIm[r];
    }
  }
  return true;
}

// Real-input 1D FFT: takes real input `x[0..n-1]` (n = power of 2) and writes
// complex spectrum into `outRe[0..n-1]`, `outIm[0..n-1]`.
export function rfftRadix2F64(n: i32, x: ptr<f64>, outRe: ptr<f64>, outIm: ptr<f64>): bool {
  if (!isPowerOfTwo(n)) return false;
  for (let i: i32 = 0; i < n; i += 1) {
    outRe[i] = x[i];
    outIm[i] = 0.0;
  }
  return fftRadix2F64(n, outRe, outIm, false);
}
