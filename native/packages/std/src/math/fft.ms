// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-allocation in-place iterative Radix-2 Cooley-Tukey FFT / IFFT.
// All functions are `@effects(no_alloc)` and bare-metal safe.
import { TAU, cos, sin, sqrt } from "@modelscript/std/core/math";
import { isPowerOfTwo as coreIsPowerOfTwo } from "@modelscript/std/core/num";

export function isPowerOfTwo(n: isize): bool {
  return n > 0 && coreIsPowerOfTwo(n as usize);
}

function fftCore(re: f64*, im: f64*, n: isize, inverse: bool): bool {
  if (n <= 0 || !isPowerOfTwo(n)) return false;
  if (n == 1) return true;

  // Bit-reversal permutation.
  let j: isize = 0;
  for (let i: isize = 1; i < n; i += 1) {
    let bit = n >> 1;
    while ((j & bit) != 0) {
      j = j ^ bit;
      bit = bit >> 1;
    }
    j = j ^ bit;
    if (i < j) {
      unsafe {
        let tr = re[i];
        re[i] = re[j];
        re[j] = tr;
        let ti = im[i];
        im[i] = im[j];
        im[j] = ti;
      }
    }
  }

  // Iterative butterfly stages.
  let sign: f64 = 1.0 if inverse else -1.0;
  let m: isize = 2;
  while (m <= n) {
    let half = m >> 1;
    let angleStep = sign * TAU / (m as f64);
    let base: isize = 0;
    while (base < n) {
      for (let k: isize = 0; k < half; k += 1) {
        let wr = 1.0;
        let wi = 0.0;
        if (k != 0) {
          let angle = angleStep * (k as f64);
          wr = cos(angle);
          wi = sin(angle);
        }
        let p = base + k;
        let q = p + half;
        unsafe {
          let qr = re[q];
          let qi = im[q];
          let tr = wr * qr - wi * qi;
          let ti = wr * qi + wi * qr;
          let pr = re[p];
          let pi = im[p];
          re[p] = pr + tr;
          im[p] = pi + ti;
          re[q] = pr - tr;
          im[q] = pi - ti;
        }
      }
      base += m;
    }
    m = m << 1;
  }

  if (inverse) {
    let invN = 1.0 / (n as f64);
    unsafe {
      for (let i: isize = 0; i < n; i += 1) {
        re[i] = re[i] * invN;
        im[i] = im[i] * invN;
      }
    }
  }
  return true;
}

// Forward in-place radix-2 FFT with twiddle angle `-TAU * k / m`.
// Returns `false` if `n <= 0` or `n` is not a power of two.
export function fftInPlace(re: f64*, im: f64*, n: isize): bool {
  return fftCore(re, im, n, false);
}

// Inverse in-place radix-2 FFT with twiddle angle `+TAU * k / m` and `1/n` scaling.
// Returns `false` if `n <= 0` or `n` is not a power of two.
export function ifftInPlace(re: f64*, im: f64*, n: isize): bool {
  return fftCore(re, im, n, true);
}

export function magnitudeSpectrum(re: f64*, im: f64*, outMag: f64*, n: isize): void {
  if (n <= 0) return;
  unsafe {
    for (let i: isize = 0; i < n; i += 1) {
      let r = re[i];
      let q = im[i];
      outMag[i] = sqrt(r * r + q * q);
    }
  }
}

function offsetF64Ptr(base: f64*, offset: isize): f64* {
  unsafe {
    return ((base as usize) + ((offset as usize) * sizeof(f64))) as f64*;
  }
}

function fft2dCore(
  re: f64*,
  im: f64*,
  rows: isize,
  cols: isize,
  scratch: f64*,
  inverse: bool
): bool {
  if (rows <= 0 || cols <= 0 || !isPowerOfTwo(rows) || !isPowerOfTwo(cols)) return false;
  if ((re as usize) == 0 || (im as usize) == 0) return false;
  if (rows > 1 && (scratch as usize) == 0) return false;

  // Row pass.
  if (cols > 1) {
    for (let r: isize = 0; r < rows; r += 1) {
      let off = r * cols;
      fftCore(offsetF64Ptr(re, off), offsetF64Ptr(im, off), cols, inverse);
    }
  }

  // Column pass via scratch [colRe[rows], colIm[rows]].
  if (rows > 1) {
    let colRe = scratch;
    let colIm = offsetF64Ptr(scratch, rows);
    for (let c: isize = 0; c < cols; c += 1) {
      unsafe {
        for (let r: isize = 0; r < rows; r += 1) {
          let idx = r * cols + c;
          colRe[r] = re[idx];
          colIm[r] = im[idx];
        }
      }
      fftCore(colRe, colIm, rows, inverse);
      unsafe {
        for (let r: isize = 0; r < rows; r += 1) {
          let idx = r * cols + c;
          re[idx] = colRe[r];
          im[idx] = colIm[r];
        }
      }
    }
  }

  return true;
}

// Forward in-place row-major 2D radix-2 FFT (`rows` x `cols`, powers of two).
// `scratch` must hold at least `2 * rows` f64 elements (when `rows > 1`).
// Returns `false` on invalid dimensions or null pointers.
export function fft2dInPlace(
  re: f64*,
  im: f64*,
  rows: isize,
  cols: isize,
  scratch: f64*
): bool {
  return fft2dCore(re, im, rows, cols, scratch, false);
}

// Inverse in-place row-major 2D radix-2 FFT (`rows` x `cols`, powers of two).
// Scales by `1 / (rows * cols)` across the row and column passes.
// `scratch` must hold at least `2 * rows` f64 elements (when `rows > 1`).
export function ifft2dInPlace(
  re: f64*,
  im: f64*,
  rows: isize,
  cols: isize,
  scratch: f64*
): bool {
  return fft2dCore(re, im, rows, cols, scratch, true);
}

// Windowed STFT magnitude spectrogram.
// Computes up to `maxFrames` frames of length `winLen` (power of two) stepped by `hopSize > 0`.
// Writes `bins = winLen / 2 + 1` magnitudes per frame row-major into `outMag`.
// If `windowBuf` is null (`0`), a rectangular window (all `1.0`) is used.
// Returns the number of frames written (`0` on invalid arguments or `n < winLen`).
export function stftMagnitude(
  signal: f64*,
  n: isize,
  winLen: isize,
  hopSize: isize,
  windowBuf: f64*,
  reBuf: f64*,
  imBuf: f64*,
  outMag: f64*,
  maxFrames: isize
): isize {
  if (n <= 0 || winLen <= 0 || !isPowerOfTwo(winLen) || hopSize <= 0 || maxFrames <= 0) return 0;
  if (n < winLen) return 0;
  if ((signal as usize) == 0 || (reBuf as usize) == 0 || (imBuf as usize) == 0 || (outMag as usize) == 0) {
    return 0;
  }

  let totalFrames = 1 + (n - winLen) / hopSize;
  let frames = maxFrames if totalFrames > maxFrames else totalFrames;
  let bins = (winLen >> 1) + 1;
  let useWindow = (windowBuf as usize) != 0;

  for (let f: isize = 0; f < frames; f += 1) {
    let start = f * hopSize;
    if (useWindow) {
      unsafe {
        for (let i: isize = 0; i < winLen; i += 1) {
          reBuf[i] = signal[start + i] * windowBuf[i];
          imBuf[i] = 0.0;
        }
      }
    } else {
      unsafe {
        for (let i: isize = 0; i < winLen; i += 1) {
          reBuf[i] = signal[start + i];
          imBuf[i] = 0.0;
        }
      }
    }
    fftCore(reBuf, imBuf, winLen, false);
    let outBase = f * bins;
    unsafe {
      for (let k: isize = 0; k < bins; k += 1) {
        let r = reBuf[k];
        let q = imBuf[k];
        outMag[outBase + k] = sqrt(r * r + q * q);
      }
    }
  }

  return frames;
}
