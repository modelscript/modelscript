// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * AssemblyScript DSP Spectral / Wavelet / Filter Kernels & Water Hydraulic Sensitivity Solver:
 * - `dsp_welch_psd`: Windowed (Rect/Hann/Hamming) overlapping-segment radix-2 FFT Welch PSD
 * - `dsp_dwt_db4_forward` / `dsp_dwt_db4_inverse`: Multi-level periodic Daubechies-4 DWT / IDWT
 * - `dsp_biquad_sos_filter`: Cascaded Direct-Form-II transposed biquad SOS IIR filter (with optional zero-phase filtfilt)
 * - `dsp_savgol_filter`: Savitzky-Golay FIR convolution with clamped edge boundaries
 * - `water_gga_sensitivity_solve`: Row-equilibrated dense LU Jacobian solve `J * dH = I` and pipe flow sensitivities
 */

const TWO_PI: f64 = 6.283185307179586476925286766559;

// Daubechies-4 orthogonal scaling and wavelet filter coefficients:
// h0 = (1 + sqrt(3)) / (4*sqrt(2)), h1 = (3 + sqrt(3)) / (4*sqrt(2)),
// h2 = (3 - sqrt(3)) / (4*sqrt(2)), h3 = (1 - sqrt(3)) / (4*sqrt(2))
const DB4_H0: f64 = 0.48296291314453414337487159986;
const DB4_H1: f64 = 0.83651630373780790557529378092;
const DB4_H2: f64 = 0.22414386804201338102597276224;
const DB4_H3: f64 = -0.12940952255126038117444941881;
const DB4_G0: f64 = DB4_H3;
const DB4_G1: f64 = -DB4_H2;
const DB4_G2: f64 = DB4_H1;
const DB4_G3: f64 = -DB4_H0;

/**
 * In-place radix-2 Cooley-Tukey forward FFT (`nfft` must be a power of 2).
 */
function fftRadix2Forward(rePtr: usize, imPtr: usize, nfft: i32): void {
  if (nfft <= 1) return;

  // Bit-reversal permutation
  let j: i32 = 0;
  for (let i: i32 = 1; i < nfft; i++) {
    let bit: i32 = nfft >> 1;
    while ((j & bit) != 0) {
      j ^= bit;
      bit >>= 1;
    }
    j ^= bit;
    if (i < j) {
      const oi = <usize>i << 3;
      const oj = <usize>j << 3;
      const tr = load<f64>(rePtr + oi);
      store<f64>(rePtr + oi, load<f64>(rePtr + oj));
      store<f64>(rePtr + oj, tr);
      const ti = load<f64>(imPtr + oi);
      store<f64>(imPtr + oi, load<f64>(imPtr + oj));
      store<f64>(imPtr + oj, ti);
    }
  }

  // Butterfly stages
  for (let len: i32 = 2; len <= nfft; len <<= 1) {
    const half: i32 = len >> 1;
    const angle: f64 = -TWO_PI / <f64>len;
    const wLenRe: f64 = Math.cos(angle);
    const wLenIm: f64 = Math.sin(angle);

    for (let i: i32 = 0; i < nfft; i += len) {
      let wRe: f64 = 1.0;
      let wIm: f64 = 0.0;
      for (let k: i32 = 0; k < half; k++) {
        const uOff = <usize>(i + k) << 3;
        const vOff = <usize>(i + k + half) << 3;
        const vr = load<f64>(rePtr + vOff);
        const vi = load<f64>(imPtr + vOff);
        const tRe = vr * wRe - vi * wIm;
        const tIm = vr * wIm + vi * wRe;
        const ur = load<f64>(rePtr + uOff);
        const ui = load<f64>(imPtr + uOff);
        store<f64>(rePtr + uOff, ur + tRe);
        store<f64>(imPtr + uOff, ui + tIm);
        store<f64>(rePtr + vOff, ur - tRe);
        store<f64>(imPtr + vOff, ui - tIm);

        const nextWRe = wRe * wLenRe - wIm * wLenIm;
        wIm = wRe * wLenIm + wIm * wLenRe;
        wRe = nextWRe;
      }
    }
  }
}

/**
 * One-sided Welch Power Spectral Density (PSD) using overlapping windowed radix-2 FFT segments.
 *
 * - `signalPtr`: `f64[n]` input signal
 * - `n`: signal length (`> 0`)
 * - `sampleRate`: sampling frequency in Hz (`> 0`)
 * - `segLen`: segment length (`1 <= segLen <= n`); zero-padded to next power of 2 `nfft` if not a power of 2
 * - `overlap`: overlap samples between consecutive segments (clamped to `[0, segLen - 1]`)
 * - `windowKind`: `0` = Rectangular, `1` = Hann, `2` = Hamming
 * - `detrendMean`: if non-zero, subtracts each segment's mean before windowing
 * - `outFreqPtr`: `f64[nfft / 2 + 1]` output frequency bins in Hz
 * - `outPsdPtr`: `f64[nfft / 2 + 1]` output one-sided PSD (`unit^2 / Hz`)
 *
 * Returns number of frequency bins `nfft / 2 + 1`, or `0` on invalid input.
 */
export function dsp_welch_psd(
  signalPtr: usize,
  n: i32,
  sampleRate: f64,
  segLen: i32,
  overlap: i32,
  windowKind: i32,
  detrendMean: i32,
  outFreqPtr: usize,
  outPsdPtr: usize,
): i32 {
  if (
    n <= 0 ||
    segLen <= 0 ||
    segLen > n ||
    sampleRate <= 0.0 ||
    !isFinite(sampleRate) ||
    windowKind < 0 ||
    windowKind > 2 ||
    signalPtr == 0 ||
    outFreqPtr == 0 ||
    outPsdPtr == 0
  ) {
    return 0;
  }

  let effOverlap = overlap;
  if (effOverlap < 0) effOverlap = 0;
  if (effOverlap >= segLen) effOverlap = segLen - 1;
  const hop = segLen - effOverlap;

  let nfft: i32 = 1;
  while (nfft < segLen) {
    nfft <<= 1;
  }
  const half: i32 = (nfft >> 1) + 1;

  const winPtr = heap.alloc(<usize>segLen << 3);
  const rePtr = heap.alloc(<usize>nfft << 3);
  const imPtr = heap.alloc(<usize>nfft << 3);

  let winPower: f64 = 0.0;
  if (segLen <= 1 || windowKind == 0) {
    for (let i: i32 = 0; i < segLen; i++) {
      store<f64>(winPtr + (<usize>i << 3), 1.0);
    }
    winPower = <f64>segLen;
  } else {
    const invDenom: f64 = 1.0 / <f64>(segLen - 1);
    for (let i: i32 = 0; i < segLen; i++) {
      const c = Math.cos(TWO_PI * <f64>i * invDenom);
      const w = windowKind == 1 ? 0.5 * (1.0 - c) : 0.54 - 0.46 * c;
      store<f64>(winPtr + (<usize>i << 3), w);
      winPower += w * w;
    }
  }

  if (winPower <= 0.0) {
    heap.free(winPtr);
    heap.free(rePtr);
    heap.free(imPtr);
    return 0;
  }

  memory.fill(outPsdPtr, 0, <usize>half << 3);

  let numSegments: i32 = 0;
  for (let start: i32 = 0; start + segLen <= n; start += hop) {
    let mean: f64 = 0.0;
    if (detrendMean != 0) {
      for (let i: i32 = 0; i < segLen; i++) {
        mean += load<f64>(signalPtr + (<usize>(start + i) << 3));
      }
      mean /= <f64>segLen;
    }

    for (let i: i32 = 0; i < segLen; i++) {
      const x = load<f64>(signalPtr + (<usize>(start + i) << 3)) - mean;
      const w = load<f64>(winPtr + (<usize>i << 3));
      store<f64>(rePtr + (<usize>i << 3), x * w);
    }
    if (nfft > segLen) {
      memory.fill(rePtr + (<usize>segLen << 3), 0, <usize>(nfft - segLen) << 3);
    }
    memory.fill(imPtr, 0, <usize>nfft << 3);

    fftRadix2Forward(rePtr, imPtr, nfft);

    for (let k: i32 = 0; k < half; k++) {
      const off = <usize>k << 3;
      const rk = load<f64>(rePtr + off);
      const ik = load<f64>(imPtr + off);
      const mag2 = rk * rk + ik * ik;
      const scale: f64 = k == 0 || (nfft > 1 && k == half - 1) ? 1.0 : 2.0;
      store<f64>(outPsdPtr + off, load<f64>(outPsdPtr + off) + scale * mag2);
    }
    numSegments++;
  }

  if (numSegments == 0) {
    heap.free(winPtr);
    heap.free(rePtr);
    heap.free(imPtr);
    return 0;
  }

  const normFactor: f64 = 1.0 / (sampleRate * winPower * <f64>numSegments);
  const freqStep: f64 = sampleRate / <f64>nfft;
  for (let k: i32 = 0; k < half; k++) {
    const off = <usize>k << 3;
    store<f64>(outPsdPtr + off, load<f64>(outPsdPtr + off) * normFactor);
    store<f64>(outFreqPtr + off, <f64>k * freqStep);
  }

  heap.free(winPtr);
  heap.free(rePtr);
  heap.free(imPtr);
  return half;
}

/**
 * Multi-level periodic Daubechies-4 Discrete Wavelet Transform (forward).
 *
 * Output coefficient layout in `outCoeffsPtr` (`f64[n]`):
 *   `[cA_L, cD_L, cD_{L-1}, ..., cD_1]`
 * Output subband lengths in `outLengthsPtr` (`i32[actualLevels + 1]`):
 *   `[len(cA_L), len(cD_L), len(cD_{L-1}), ..., len(cD_1)]`
 *
 * Decomposition stops early if the current approximation length becomes odd or `< 2`.
 * Returns `actualLevels` performed (`> 0`), or `0` on invalid input.
 */
export function dsp_dwt_db4_forward(
  signalPtr: usize,
  n: i32,
  levels: i32,
  outCoeffsPtr: usize,
  outLengthsPtr: usize,
): i32 {
  if (
    n < 2 ||
    (n & 1) != 0 ||
    levels <= 0 ||
    signalPtr == 0 ||
    outCoeffsPtr == 0 ||
    outLengthsPtr == 0
  ) {
    return 0;
  }

  let actualLevels: i32 = 0;
  let tmpLen: i32 = n;
  while (actualLevels < levels && tmpLen >= 2 && (tmpLen & 1) == 0) {
    tmpLen >>= 1;
    actualLevels++;
  }
  if (actualLevels == 0) return 0;

  const bufBytes = <usize>n << 3;
  const workOrigPtr = heap.alloc(bufBytes);
  const nextOrigPtr = heap.alloc(bufBytes >> 1);
  let workPtr = workOrigPtr;
  let nextPtr = nextOrigPtr;

  memory.copy(workPtr, signalPtr, bufBytes);

  let curLen: i32 = n;
  let writeEnd: i32 = n;

  for (let lvl: i32 = 0; lvl < actualLevels; lvl++) {
    const half: i32 = curLen >> 1;
    const detailOutPtr = outCoeffsPtr + (<usize>(writeEnd - half) << 3);
    store<i32>(outLengthsPtr + (<usize>(actualLevels - lvl) << 2), half);

    for (let i: i32 = 0; i < half; i++) {
      const i0: i32 = (2 * i) % curLen;
      const i1: i32 = (2 * i + 1) % curLen;
      const i2: i32 = (2 * i + 2) % curLen;
      const i3: i32 = (2 * i + 3) % curLen;
      const x0 = load<f64>(workPtr + (<usize>i0 << 3));
      const x1 = load<f64>(workPtr + (<usize>i1 << 3));
      const x2 = load<f64>(workPtr + (<usize>i2 << 3));
      const x3 = load<f64>(workPtr + (<usize>i3 << 3));

      const off = <usize>i << 3;
      store<f64>(nextPtr + off, DB4_H0 * x0 + DB4_H1 * x1 + DB4_H2 * x2 + DB4_H3 * x3);
      store<f64>(detailOutPtr + off, DB4_G0 * x0 + DB4_G1 * x1 + DB4_G2 * x2 + DB4_G3 * x3);
    }

    const swap = workPtr;
    workPtr = nextPtr;
    nextPtr = swap;
    writeEnd -= half;
    curLen = half;
  }

  memory.copy(outCoeffsPtr, workPtr, <usize>curLen << 3);
  store<i32>(outLengthsPtr, curLen);

  heap.free(workOrigPtr);
  heap.free(nextOrigPtr);
  return actualLevels;
}

/**
 * Multi-level periodic Daubechies-4 Inverse Discrete Wavelet Transform (exact reconstruction).
 *
 * - `coeffsPtr`: packed `f64[]` subbands `[cA_L, cD_L, cD_{L-1}, ..., cD_1]`
 * - `lengthsPtr`: `i32[levels + 1]` subband lengths `[len(cA_L), len(cD_L), ..., len(cD_1)]`
 * - `levels`: number of decomposition levels (`>= 1`)
 * - `outSignalPtr`: `f64[outLen]` reconstructed signal buffer
 *
 * Returns reconstructed signal length `outLen`, or `0` on invalid input.
 */
export function dsp_dwt_db4_inverse(
  coeffsPtr: usize,
  lengthsPtr: usize,
  levels: i32,
  outSignalPtr: usize,
): i32 {
  if (levels <= 0 || coeffsPtr == 0 || lengthsPtr == 0 || outSignalPtr == 0) {
    return 0;
  }

  const cALen = load<i32>(lengthsPtr);
  if (cALen <= 0) return 0;

  let expectedLen: i32 = cALen;
  for (let k: i32 = 1; k <= levels; k++) {
    const dLen = load<i32>(lengthsPtr + (<usize>k << 2));
    if (dLen != expectedLen) return 0;
    if (expectedLen > 0x3fffffff) return 0;
    expectedLen <<= 1;
  }
  const totalOutLen: i32 = expectedLen;

  const bufBytes = <usize>totalOutLen << 3;
  const bufAOrig = heap.alloc(bufBytes);
  const bufBOrig = heap.alloc(bufBytes);
  let bufA = bufAOrig;
  let bufB = bufBOrig;

  memory.copy(bufA, coeffsPtr, <usize>cALen << 3);

  let readOffset: i32 = cALen;
  let half: i32 = cALen;

  for (let k: i32 = 1; k <= levels; k++) {
    const nextLen: i32 = half << 1;
    const dPtr = coeffsPtr + (<usize>readOffset << 3);
    memory.fill(bufB, 0, <usize>nextLen << 3);

    for (let i: i32 = 0; i < half; i++) {
      const off = <usize>i << 3;
      const a = load<f64>(bufA + off);
      const d = load<f64>(dPtr + off);

      const o0 = <usize>((2 * i) % nextLen) << 3;
      const o1 = <usize>((2 * i + 1) % nextLen) << 3;
      const o2 = <usize>((2 * i + 2) % nextLen) << 3;
      const o3 = <usize>((2 * i + 3) % nextLen) << 3;

      store<f64>(bufB + o0, load<f64>(bufB + o0) + DB4_H0 * a + DB4_G0 * d);
      store<f64>(bufB + o1, load<f64>(bufB + o1) + DB4_H1 * a + DB4_G1 * d);
      store<f64>(bufB + o2, load<f64>(bufB + o2) + DB4_H2 * a + DB4_G2 * d);
      store<f64>(bufB + o3, load<f64>(bufB + o3) + DB4_H3 * a + DB4_G3 * d);
    }

    const swap = bufA;
    bufA = bufB;
    bufB = swap;
    readOffset += half;
    half = nextLen;
  }

  memory.copy(outSignalPtr, bufA, bufBytes);

  heap.free(bufAOrig);
  heap.free(bufBOrig);
  return totalOutLen;
}

/**
 * Runs a cascade of `numSections` Direct-Form-II transposed biquads in-place on `bufPtr[0..n-1]`.
 */
function runSosCascadeInPlace(bufPtr: usize, n: i32, sosPtr: usize, numSections: i32): void {
  for (let s: i32 = 0; s < numSections; s++) {
    const sOff = sosPtr + (<usize>(s * 6) << 3);
    let b0 = load<f64>(sOff);
    let b1 = load<f64>(sOff + 8);
    let b2 = load<f64>(sOff + 16);
    const a0 = load<f64>(sOff + 24);
    let a1 = load<f64>(sOff + 32);
    let a2 = load<f64>(sOff + 40);

    if (a0 != 1.0) {
      const invA0 = 1.0 / a0;
      b0 *= invA0;
      b1 *= invA0;
      b2 *= invA0;
      a1 *= invA0;
      a2 *= invA0;
    }

    let z1: f64 = 0.0;
    let z2: f64 = 0.0;
    for (let i: i32 = 0; i < n; i++) {
      const off = <usize>i << 3;
      const xi = load<f64>(bufPtr + off);
      const yi = b0 * xi + z1;
      z1 = b1 * xi - a1 * yi + z2;
      z2 = b2 * xi - a2 * yi;
      store<f64>(bufPtr + off, yi);
    }
  }
}

/**
 * Reverses `bufPtr[0..n-1]` (`f64[n]`) in-place.
 */
function reverseF64InPlace(bufPtr: usize, n: i32): void {
  let lo: i32 = 0;
  let hi: i32 = n - 1;
  while (lo < hi) {
    const oLo = <usize>lo << 3;
    const oHi = <usize>hi << 3;
    const tmp = load<f64>(bufPtr + oLo);
    store<f64>(bufPtr + oLo, load<f64>(bufPtr + oHi));
    store<f64>(bufPtr + oHi, tmp);
    lo++;
    hi--;
  }
}

/**
 * Cascaded Direct-Form-II transposed biquad Second-Order-Section (SOS) IIR filter.
 *
 * - `signalPtr`: `f64[n]` input signal
 * - `n`: signal length (`> 0`)
 * - `sosPtr`: `f64[numSections * 6]` packed `[b0, b1, b2, a0, a1, a2]` per section
 * - `numSections`: number of biquad sections (`>= 0`)
 * - `zeroPhase`: if non-zero, performs forward-backward `filtfilt` zero-phase filtering
 * - `outPtr`: `f64[n]` output buffer (aliasing `signalPtr == outPtr` is safe)
 *
 * Returns `1` on success, `0` on invalid input (or zero `a0`).
 */
export function dsp_biquad_sos_filter(
  signalPtr: usize,
  n: i32,
  sosPtr: usize,
  numSections: i32,
  zeroPhase: i32,
  outPtr: usize,
): i32 {
  if (
    n <= 0 ||
    numSections < 0 ||
    signalPtr == 0 ||
    outPtr == 0 ||
    (numSections > 0 && sosPtr == 0)
  ) {
    return 0;
  }

  for (let s: i32 = 0; s < numSections; s++) {
    const a0 = load<f64>(sosPtr + (<usize>(s * 6) << 3) + 24);
    if (a0 == 0.0 || !isFinite(a0)) return 0;
  }

  if (signalPtr != outPtr) {
    memory.copy(outPtr, signalPtr, <usize>n << 3);
  }
  if (numSections == 0) return 1;

  runSosCascadeInPlace(outPtr, n, sosPtr, numSections);
  if (zeroPhase != 0) {
    reverseF64InPlace(outPtr, n);
    runSosCascadeInPlace(outPtr, n, sosPtr, numSections);
    reverseF64InPlace(outPtr, n);
  }

  return 1;
}

/**
 * Savitzky-Golay FIR polynomial smoothing convolution with clamped edge boundaries.
 *
 * - `signalPtr`: `f64[n]` input signal
 * - `n`: signal length (`> 0`)
 * - `coeffsPtr`: `f64[windowSize]` precomputed Savitzky-Golay FIR weights
 * - `windowSize`: odd positive window size (`2 * m + 1`)
 * - `outPtr`: `f64[n]` output buffer (safe even if `outPtr == signalPtr`)
 *
 * Returns `1` on success, `0` on invalid input.
 */
export function dsp_savgol_filter(
  signalPtr: usize,
  n: i32,
  coeffsPtr: usize,
  windowSize: i32,
  outPtr: usize,
): i32 {
  if (
    n <= 0 ||
    windowSize <= 0 ||
    (windowSize & 1) == 0 ||
    signalPtr == 0 ||
    coeffsPtr == 0 ||
    outPtr == 0
  ) {
    return 0;
  }

  let srcPtr = signalPtr;
  let tmpPtr: usize = 0;
  if (signalPtr == outPtr) {
    const bytes = <usize>n << 3;
    tmpPtr = heap.alloc(bytes);
    memory.copy(tmpPtr, signalPtr, bytes);
    srcPtr = tmpPtr;
  }

  const m: i32 = windowSize >> 1;
  const leftEnd: i32 = m < n ? m : n;
  const rightStart: i32 = n - m > leftEnd ? n - m : leftEnd;

  // Left boundary (clamped at 0 and n - 1)
  for (let i: i32 = 0; i < leftEnd; i++) {
    let acc: f64 = 0.0;
    for (let j: i32 = -m; j <= m; j++) {
      let idx: i32 = i + j;
      if (idx < 0) idx = 0;
      if (idx >= n) idx = n - 1;
      acc += load<f64>(coeffsPtr + (<usize>(j + m) << 3)) * load<f64>(srcPtr + (<usize>idx << 3));
    }
    store<f64>(outPtr + (<usize>i << 3), acc);
  }

  // Interior (no boundary clamping)
  for (let i: i32 = leftEnd; i < rightStart; i++) {
    let acc: f64 = 0.0;
    const baseIdx: i32 = i - m;
    for (let k: i32 = 0; k < windowSize; k++) {
      acc +=
        load<f64>(coeffsPtr + (<usize>k << 3)) *
        load<f64>(srcPtr + (<usize>(baseIdx + k) << 3));
    }
    store<f64>(outPtr + (<usize>i << 3), acc);
  }

  // Right boundary (clamped at 0 and n - 1)
  for (let i: i32 = rightStart; i < n; i++) {
    let acc: f64 = 0.0;
    for (let j: i32 = -m; j <= m; j++) {
      let idx: i32 = i + j;
      if (idx < 0) idx = 0;
      if (idx >= n) idx = n - 1;
      acc += load<f64>(coeffsPtr + (<usize>(j + m) << 3)) * load<f64>(srcPtr + (<usize>idx << 3));
    }
    store<f64>(outPtr + (<usize>i << 3), acc);
  }

  if (tmpPtr != 0) {
    heap.free(tmpPtr);
  }
  return 1;
}

/**
 * Dense LU hydraulic Jacobian sensitivity solver (`J * dH = I`) and pipe flow sensitivities.
 *
 * - `nJunc`: number of free junctions (`> 0`), dimension of square Jacobian `J`
 * - `nPipes`: number of pipes (`>= 0`)
 * - `jacPtr`: `f64[nJunc * nJunc]` row-major hydraulic Jacobian (read-only)
 * - `pipeFromPtr`: `i32[nPipes]` from-junction indices (`0..nJunc-1`, or `< 0` for fixed-head nodes)
 * - `pipeToPtr`: `i32[nPipes]` to-junction indices (`0..nJunc-1`, or `< 0` for fixed-head nodes)
 * - `pipeCondPtr`: `f64[nPipes]` pipe hydraulic conductances `y_p`
 * - `outDhDqPtr`: `f64[nJunc * nJunc]` row-major output `dH_i / dQ_k = (J^-1)_{i,k}`
 * - `outDqPipeDqPtr`: `f64[nPipes * nJunc]` row-major output `dq_p / dQ_k = y_p * (dH_from/dQ_k - dH_to/dQ_k)`
 *   (may be `0` if `nPipes == 0` or only nodal head sensitivities are needed)
 *
 * Returns `1` on success, `0` on invalid input or singular Jacobian.
 */
export function water_gga_sensitivity_solve(
  nJunc: i32,
  nPipes: i32,
  jacPtr: usize,
  pipeFromPtr: usize,
  pipeToPtr: usize,
  pipeCondPtr: usize,
  outDhDqPtr: usize,
  outDqPipeDqPtr: usize,
): i32 {
  if (nJunc <= 0 || nPipes < 0 || jacPtr == 0 || outDhDqPtr == 0) {
    return 0;
  }
  if (
    nPipes > 0 &&
    outDqPipeDqPtr != 0 &&
    (pipeFromPtr == 0 || pipeToPtr == 0 || pipeCondPtr == 0)
  ) {
    return 0;
  }

  const nn: i32 = nJunc * nJunc;
  const luPtr = heap.alloc(<usize>nn << 3);
  const pivPtr = heap.alloc(<usize>nJunc << 2);
  const scalePtr = heap.alloc(<usize>nJunc << 3);
  const rhsPtr = heap.alloc(<usize>nJunc << 3);

  memory.copy(luPtr, jacPtr, <usize>nn << 3);

  // Initialize pivot indices and equilibrate rows
  for (let i: i32 = 0; i < nJunc; i++) {
    store<i32>(pivPtr + (<usize>i << 2), i);
    const rowOff = luPtr + (<usize>(i * nJunc) << 3);
    let maxVal: f64 = 0.0;
    for (let j: i32 = 0; j < nJunc; j++) {
      const av = Math.abs(load<f64>(rowOff + (<usize>j << 3)));
      if (av > maxVal) maxVal = av;
    }
    if (maxVal <= 1e-30 || !isFinite(maxVal)) {
      heap.free(luPtr);
      heap.free(pivPtr);
      heap.free(scalePtr);
      heap.free(rhsPtr);
      return 0;
    }
    const s: f64 = 1.0 / maxVal;
    store<f64>(scalePtr + (<usize>i << 3), s);
    for (let j: i32 = 0; j < nJunc; j++) {
      const off = rowOff + (<usize>j << 3);
      store<f64>(off, load<f64>(off) * s);
    }
  }

  // Partial-pivoted LU factorization in place
  for (let k: i32 = 0; k < nJunc; k++) {
    let maxVal: f64 = Math.abs(load<f64>(luPtr + (<usize>(k * nJunc + k) << 3)));
    let maxIdx: i32 = k;
    for (let i: i32 = k + 1; i < nJunc; i++) {
      const av = Math.abs(load<f64>(luPtr + (<usize>(i * nJunc + k) << 3)));
      if (av > maxVal) {
        maxVal = av;
        maxIdx = i;
      }
    }

    if (maxVal < 1e-15 || !isFinite(maxVal)) {
      heap.free(luPtr);
      heap.free(pivPtr);
      heap.free(scalePtr);
      heap.free(rhsPtr);
      return 0;
    }

    if (maxIdx != k) {
      const rowK = luPtr + (<usize>(k * nJunc) << 3);
      const rowM = luPtr + (<usize>(maxIdx * nJunc) << 3);
      for (let j: i32 = 0; j < nJunc; j++) {
        const off = <usize>j << 3;
        const tmp = load<f64>(rowK + off);
        store<f64>(rowK + off, load<f64>(rowM + off));
        store<f64>(rowM + off, tmp);
      }
      const pOffK = pivPtr + (<usize>k << 2);
      const pOffM = pivPtr + (<usize>maxIdx << 2);
      const tmpPiv = load<i32>(pOffK);
      store<i32>(pOffK, load<i32>(pOffM));
      store<i32>(pOffM, tmpPiv);

      const sOffK = scalePtr + (<usize>k << 3);
      const sOffM = scalePtr + (<usize>maxIdx << 3);
      const tmpScale = load<f64>(sOffK);
      store<f64>(sOffK, load<f64>(sOffM));
      store<f64>(sOffM, tmpScale);
    }

    const rowK = luPtr + (<usize>(k * nJunc) << 3);
    const diag = load<f64>(rowK + (<usize>k << 3));
    const simdLimit: i32 = k + 1 + ((nJunc - (k + 1)) & ~1);

    for (let i: i32 = k + 1; i < nJunc; i++) {
      const rowI = luPtr + (<usize>(i * nJunc) << 3);
      const factor = load<f64>(rowI + (<usize>k << 3)) / diag;
      store<f64>(rowI + (<usize>k << 3), factor);
      const factorVec = f64x2.splat(factor);

      let j: i32 = k + 1;
      for (; j < simdLimit; j += 2) {
        const off = <usize>j << 3;
        const vi = v128.load(rowI + off);
        const vk = v128.load(rowK + off);
        v128.store(rowI + off, f64x2.sub(vi, f64x2.mul(factorVec, vk)));
      }
      if (j < nJunc) {
        const off = <usize>j << 3;
        store<f64>(rowI + off, load<f64>(rowI + off) - factor * load<f64>(rowK + off));
      }
    }
  }

  // Solve J * col_k = e_k for each k = 0..nJunc-1 -> store into outDhDqPtr[:, k]
  for (let k: i32 = 0; k < nJunc; k++) {
    for (let i: i32 = 0; i < nJunc; i++) {
      const pi = load<i32>(pivPtr + (<usize>i << 2));
      store<f64>(rhsPtr + (<usize>i << 3), pi == k ? load<f64>(scalePtr + (<usize>i << 3)) : 0.0);
    }

    // Forward substitution L * y = P * D * e_k
    for (let i: i32 = 1; i < nJunc; i++) {
      const rowI = luPtr + (<usize>(i * nJunc) << 3);
      let sum = load<f64>(rhsPtr + (<usize>i << 3));
      for (let j: i32 = 0; j < i; j++) {
        sum -= load<f64>(rowI + (<usize>j << 3)) * load<f64>(rhsPtr + (<usize>j << 3));
      }
      store<f64>(rhsPtr + (<usize>i << 3), sum);
    }

    // Backward substitution U * x = y
    for (let i: i32 = nJunc - 1; i >= 0; i--) {
      const rowI = luPtr + (<usize>(i * nJunc) << 3);
      let sum = load<f64>(rhsPtr + (<usize>i << 3));
      for (let j: i32 = i + 1; j < nJunc; j++) {
        sum -= load<f64>(rowI + (<usize>j << 3)) * load<f64>(rhsPtr + (<usize>j << 3));
      }
      const x_i = sum / load<f64>(rowI + (<usize>i << 3));
      store<f64>(rhsPtr + (<usize>i << 3), x_i);
      store<f64>(outDhDqPtr + (<usize>(i * nJunc + k) << 3), x_i);
    }
  }

  // Pipe flow sensitivity: dq_p / dQ_k = pipeCond_p * (dH_from / dQ_k - dH_to / dQ_k)
  if (nPipes > 0 && outDqPipeDqPtr != 0) {
    const simdLimit: i32 = nJunc & ~1;
    for (let p: i32 = 0; p < nPipes; p++) {
      const u = load<i32>(pipeFromPtr + (<usize>p << 2));
      const v = load<i32>(pipeToPtr + (<usize>p << 2));
      const cond = load<f64>(pipeCondPtr + (<usize>p << 3));
      const condVec = f64x2.splat(cond);
      const outRow = outDqPipeDqPtr + (<usize>(p * nJunc) << 3);

      const uValid = u >= 0 && u < nJunc;
      const vValid = v >= 0 && v < nJunc;

      if (uValid && vValid) {
        const uRow = outDhDqPtr + (<usize>(u * nJunc) << 3);
        const vRow = outDhDqPtr + (<usize>(v * nJunc) << 3);
        let k: i32 = 0;
        for (; k < simdLimit; k += 2) {
          const off = <usize>k << 3;
          const diff = f64x2.sub(v128.load(uRow + off), v128.load(vRow + off));
          v128.store(outRow + off, f64x2.mul(condVec, diff));
        }
        if (k < nJunc) {
          const off = <usize>k << 3;
          store<f64>(outRow + off, cond * (load<f64>(uRow + off) - load<f64>(vRow + off)));
        }
      } else if (uValid) {
        const uRow = outDhDqPtr + (<usize>(u * nJunc) << 3);
        let k: i32 = 0;
        for (; k < simdLimit; k += 2) {
          const off = <usize>k << 3;
          v128.store(outRow + off, f64x2.mul(condVec, v128.load(uRow + off)));
        }
        if (k < nJunc) {
          const off = <usize>k << 3;
          store<f64>(outRow + off, cond * load<f64>(uRow + off));
        }
      } else if (vValid) {
        const vRow = outDhDqPtr + (<usize>(v * nJunc) << 3);
        const negCond = -cond;
        const negCondVec = f64x2.splat(negCond);
        let k: i32 = 0;
        for (; k < simdLimit; k += 2) {
          const off = <usize>k << 3;
          v128.store(outRow + off, f64x2.mul(negCondVec, v128.load(vRow + off)));
        }
        if (k < nJunc) {
          const off = <usize>k << 3;
          store<f64>(outRow + off, negCond * load<f64>(vRow + off));
        }
      } else {
        memory.fill(outRow, 0, <usize>nJunc << 3);
      }
    }
  }

  heap.free(luPtr);
  heap.free(pivPtr);
  heap.free(scalePtr);
  heap.free(rhsPtr);
  return 1;
}
