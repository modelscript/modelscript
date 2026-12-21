// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-allocation DSP (windows, FIR convolution, BiquadFilter) and control
// (PidController, Kalman1D). Bare-metal safe (imports only `@modelscript/std/core/math`).
import { PI, TAU, cos, cosh, log, pow, sin, sinh, sqrt, tan } from "@modelscript/std/core/math";
import { alloc } from "@modelscript/std/mem/arena";

// Symmetric Hann window of length `n`.
export function hannWindow(out: f64*, n: isize): void {
  unsafe {
    if (n <= 0) return;
    if (n == 1) {
      out[0] = 1.0;
      return;
    }
    let denom = (n - 1) as f64;
    for (let i: isize = 0; i < n; i += 1) {
      let phase = TAU * (i as f64) / denom;
      out[i] = 0.5 * (1.0 - cos(phase));
    }
  }
}

// Symmetric Hamming window of length `n`.
export function hammingWindow(out: f64*, n: isize): void {
  unsafe {
    if (n <= 0) return;
    if (n == 1) {
      out[0] = 1.0;
      return;
    }
    let denom = (n - 1) as f64;
    for (let i: isize = 0; i < n; i += 1) {
      let phase = TAU * (i as f64) / denom;
      out[i] = 0.54 - 0.46 * cos(phase);
    }
  }
}

// Symmetric Blackman window of length `n`.
export function blackmanWindow(out: f64*, n: isize): void {
  unsafe {
    if (n <= 0) return;
    if (n == 1) {
      out[0] = 1.0;
      return;
    }
    let denom = (n - 1) as f64;
    for (let i: isize = 0; i < n; i += 1) {
      let phase = TAU * (i as f64) / denom;
      out[i] = 0.42 - 0.5 * cos(phase) + 0.08 * cos(2.0 * phase);
    }
  }
}

// Full discrete linear FIR convolution.
// Writes `sigLen + kernelLen - 1` samples to `out`. `out` must not alias `sig` or `kernel`.
export function convolve1D(
  sig: f64*,
  sigLen: isize,
  kernel: f64*,
  kernelLen: isize,
  out: f64*
): void {
  unsafe {
    if (sigLen <= 0 || kernelLen <= 0) return;
    let outLen = sigLen + kernelLen - 1;
    for (let i: isize = 0; i < outLen; i += 1) {
      out[i] = 0.0;
    }
    for (let i: isize = 0; i < sigLen; i += 1) {
      let s = sig[i];
      for (let k: isize = 0; k < kernelLen; k += 1) {
        out[i + k] += s * kernel[k];
      }
    }
  }
}

// Second-order IIR filter in Direct Form II Transposed.
// Transfer function: H(z) = (b0 + b1*z^-1 + b2*z^-2) / (1 + a1*z^-1 + a2*z^-2).
export class BiquadFilter {
  b0: f64;
  b1: f64;
  b2: f64;
  a1: f64;
  a2: f64;
  z1: f64;
  z2: f64;

  constructor(b0: f64, b1: f64, b2: f64, a1: f64, a2: f64) {
    this.b0 = b0;
    this.b1 = b1;
    this.b2 = b2;
    this.a1 = a1;
    this.a2 = a2;
    this.z1 = 0.0;
    this.z2 = 0.0;
  }

  static lowPass(sampleRate: f64, cutoffHz: f64, q: f64): BiquadFilter {
    if (sampleRate <= 0.0 || q <= 0.0) {
      return new BiquadFilter(1.0, 0.0, 0.0, 0.0, 0.0);
    }
    let w0 = TAU * cutoffHz / sampleRate;
    let cosW0 = cos(w0);
    let alpha = sin(w0) / (2.0 * q);
    let invA0 = 1.0 / (1.0 + alpha);
    let oneMinusCos = 1.0 - cosW0;
    let b0 = (0.5 * oneMinusCos) * invA0;
    let b1 = oneMinusCos * invA0;
    let a1 = (-2.0 * cosW0) * invA0;
    let a2 = (1.0 - alpha) * invA0;
    return new BiquadFilter(b0, b1, b0, a1, a2);
  }

  static highPass(sampleRate: f64, cutoffHz: f64, q: f64): BiquadFilter {
    if (sampleRate <= 0.0 || q <= 0.0) {
      return new BiquadFilter(1.0, 0.0, 0.0, 0.0, 0.0);
    }
    let w0 = TAU * cutoffHz / sampleRate;
    let cosW0 = cos(w0);
    let alpha = sin(w0) / (2.0 * q);
    let invA0 = 1.0 / (1.0 + alpha);
    let onePlusCos = 1.0 + cosW0;
    let b0 = (0.5 * onePlusCos) * invA0;
    let b1 = (-onePlusCos) * invA0;
    let a1 = (-2.0 * cosW0) * invA0;
    let a2 = (1.0 - alpha) * invA0;
    return new BiquadFilter(b0, b1, b0, a1, a2);
  }

  // Constant 0 dB peak gain band-pass filter.
  static bandPass(sampleRate: f64, centerHz: f64, q: f64): BiquadFilter {
    if (sampleRate <= 0.0 || q <= 0.0) {
      return new BiquadFilter(1.0, 0.0, 0.0, 0.0, 0.0);
    }
    let w0 = TAU * centerHz / sampleRate;
    let cosW0 = cos(w0);
    let alpha = sin(w0) / (2.0 * q);
    let invA0 = 1.0 / (1.0 + alpha);
    let b0 = alpha * invA0;
    let a1 = (-2.0 * cosW0) * invA0;
    let a2 = (1.0 - alpha) * invA0;
    return new BiquadFilter(b0, 0.0, -b0, a1, a2);
  }

  reset(): void {
    this.z1 = 0.0;
    this.z2 = 0.0;
  }

  process(x: f64): f64 {
    return this.processSample(x);
  }

  processSample(x: f64): f64 {
    let y = this.b0 * x + this.z1;
    this.z1 = this.b1 * x - this.a1 * y + this.z2;
    this.z2 = this.b2 * x - this.a2 * y;
    return y;
  }

  processBlock(input: f64*, output: f64*, n: isize): void {
    unsafe {
      for (let i: isize = 0; i < n; i += 1) {
        output[i] = this.processSample(input[i]);
      }
    }
  }
}

function designButterworthSos(
  order: isize,
  sampleRate: f64,
  cutoffHz: f64,
  sosOut: f64*,
  maxSections: isize,
  highPass: bool
): isize {
  unsafe {
    if (order < 2 || (order & 1) != 0) return 0;
    let nSections = order >> 1;
    if (maxSections < nSections) return 0;
    if (sampleRate <= 0.0 || cutoffHz <= 0.0 || cutoffHz >= 0.5 * sampleRate) return 0;
    if ((sosOut as usize) == 0) return 0;

    let w0 = TAU * cutoffHz / sampleRate;
    let cosW0 = cos(w0);
    let sinW0 = sin(w0);
    let twoOrder = (2 * order) as f64;
    let numEdge = (1.0 + cosW0) if highPass else (1.0 - cosW0);
    let b1Num = (-numEdge) if highPass else numEdge;
    let b0Num = 0.5 * numEdge;

    for (let k: isize = 0; k < nSections; k += 1) {
      let q = 1.0 / (2.0 * cos(PI * ((2 * k + 1) as f64) / twoOrder));
      let alpha = sinW0 / (2.0 * q);
      let invA0 = 1.0 / (1.0 + alpha);
      let b0 = b0Num * invA0;
      let b1 = b1Num * invA0;
      let a1 = (-2.0 * cosW0) * invA0;
      let a2 = (1.0 - alpha) * invA0;
      let off = k * 5;
      sosOut[off] = b0;
      sosOut[off + 1] = b1;
      sosOut[off + 2] = b0;
      sosOut[off + 3] = a1;
      sosOut[off + 4] = a2;
    }

    return nSections;
  }
}

// Designs an even-order cascaded Butterworth low-pass filter as `order / 2` second-order sections.
// Writes `[b0, b1, b2, a1, a2]` per section into `sosOut` (length >= 5 * nSections).
// Returns `nSections`, or `0` on invalid arguments.
export function butterworthLowPassSos(
  order: isize,
  sampleRate: f64,
  cutoffHz: f64,
  sosOut: f64*,
  maxSections: isize
): isize {
  return designButterworthSos(order, sampleRate, cutoffHz, sosOut, maxSections, false);
}

// Designs an even-order cascaded Butterworth high-pass filter as `order / 2` second-order sections.
// Writes `[b0, b1, b2, a1, a2]` per section into `sosOut` (length >= 5 * nSections).
// Returns `nSections`, or `0` on invalid arguments.
export function butterworthHighPassSos(
  order: isize,
  sampleRate: f64,
  cutoffHz: f64,
  sosOut: f64*,
  maxSections: isize
): isize {
  return designButterworthSos(order, sampleRate, cutoffHz, sosOut, maxSections, true);
}

// Zeroes the `2 * nSections` Direct Form II Transposed state buffer `[z1, z2]` per section.
export function sosReset(state: f64*, nSections: isize): void {
  unsafe {
    if (nSections <= 0 || (state as usize) == 0) return;
    let total = nSections * 2;
    for (let i: isize = 0; i < total; i += 1) {
      state[i] = 0.0;
    }
  }
}

// Processes a single sample through `nSections` cascaded second-order sections (Direct Form II Transposed).
export function sosProcessSample(sos: f64*, state: f64*, nSections: isize, x: f64): f64 {
  unsafe {
    let v = x;
    for (let k: isize = 0; k < nSections; k += 1) {
      let cOff = k * 5;
      let sOff = k * 2;
      let b0 = sos[cOff];
      let b1 = sos[cOff + 1];
      let b2 = sos[cOff + 2];
      let a1 = sos[cOff + 3];
      let a2 = sos[cOff + 4];
      let z1 = state[sOff];
      let z2 = state[sOff + 1];
      let y = b0 * v + z1;
      state[sOff] = b1 * v - a1 * y + z2;
      state[sOff + 1] = b2 * v - a2 * y;
      v = y;
    }
    return v;
  }
}

// Processes a block of `n` samples through `nSections` cascaded second-order sections.
// Safe for in-place operation when `output == input`.
export function sosProcessBlock(
  sos: f64*,
  state: f64*,
  nSections: isize,
  input: f64*,
  output: f64*,
  n: isize
): void {
  unsafe {
    if (n <= 0) return;
    for (let i: isize = 0; i < n; i += 1) {
      output[i] = sosProcessSample(sos, state, nSections, input[i]);
    }
  }
}

// Evaluates exact |H(e^{j*w})| magnitude response of `nSections` cascaded second-order sections
// at `freqHz` (in Hz) for sampling rate `sampleRate` (in Hz).
// Returns `NaN` on invalid arguments.
export function sosFreqResponseMag(
  sos: f64*,
  nSections: isize,
  freqHz: f64,
  sampleRate: f64
): f64 {
  unsafe {
    if ((sos as usize) == 0 || nSections <= 0) return 0.0 / 0.0;
    if (!(sampleRate > 0.0 && freqHz >= 0.0 && freqHz <= 0.5 * sampleRate)) return 0.0 / 0.0;

    let w = TAU * freqHz / sampleRate;
    let c1 = cos(w);
    let s1 = -sin(w);
    let c2 = cos(2.0 * w);
    let s2 = -sin(2.0 * w);
    let mag = 1.0;

    for (let k: isize = 0; k < nSections; k += 1) {
      let off = k * 5;
      let b0 = sos[off];
      let b1 = sos[off + 1];
      let b2 = sos[off + 2];
      let a1 = sos[off + 3];
      let a2 = sos[off + 4];
      let numRe = b0 + b1 * c1 + b2 * c2;
      let numIm = b1 * s1 + b2 * s2;
      let denRe = 1.0 + a1 * c1 + a2 * c2;
      let denIm = a1 * s1 + a2 * s2;
      let numMag = sqrt(numRe * numRe + numIm * numIm);
      let denMag = sqrt(denRe * denRe + denIm * denIm);
      mag = mag * (numMag / denMag);
    }

    return mag;
  }
}

function designButterworthBandSos(
  order: isize,
  sampleRate: f64,
  lowHz: f64,
  highHz: f64,
  sosOut: f64*,
  maxSections: isize,
  bandStop: bool
): isize {
  unsafe {
    if (order < 2 || (order & 1) != 0) return 0;
    let nSections = order >> 1;
    if (maxSections < nSections) return 0;
    if (!(sampleRate > 0.0 && lowHz > 0.0 && highHz > lowHz && highHz < 0.5 * sampleRate)) return 0;
    if ((sosOut as usize) == 0) return 0;

    let fc = sqrt(lowHz * highHz);
    let bw = highHz - lowHz;
    let qBase = fc / bw;
    let w0 = TAU * fc / sampleRate;
    let cosW0 = cos(w0);
    let sinW0 = sin(w0);
    let twoOrder = (2 * order) as f64;
    let sqrt2 = sqrt(2.0);

    for (let k: isize = 0; k < nSections; k += 1) {
      let qButter = 1.0 / (2.0 * cos(PI * ((2 * k + 1) as f64) / twoOrder));
      let q = qBase * (qButter * sqrt2);
      let alpha = sinW0 / (2.0 * q);
      let invA0 = 1.0 / (1.0 + alpha);
      let a1 = (-2.0 * cosW0) * invA0;
      let a2 = (1.0 - alpha) * invA0;
      let off = k * 5;
      if (bandStop) {
        sosOut[off] = invA0;
        sosOut[off + 1] = a1;
        sosOut[off + 2] = invA0;
      } else {
        let b0 = alpha * invA0;
        sosOut[off] = b0;
        sosOut[off + 1] = 0.0;
        sosOut[off + 2] = -b0;
      }
      sosOut[off + 3] = a1;
      sosOut[off + 4] = a2;
    }

    return nSections;
  }
}

// Designs an even-order cascaded Butterworth band-pass filter as `order / 2` second-order sections.
// Uses center frequency `fc = sqrt(lowHz * highHz)` and bandwidth `bw = highHz - lowHz` with
// Butterworth Q scaling so passband peaks cleanly at 0 dB (`|H(fc)| = 1.0`).
// Writes `[b0, b1, b2, a1, a2]` per section into `sosOut` (length >= 5 * nSections).
// Returns `nSections`, or `0` on invalid arguments.
export function butterworthBandPassSos(
  order: isize,
  sampleRate: f64,
  lowHz: f64,
  highHz: f64,
  sosOut: f64*,
  maxSections: isize
): isize {
  return designButterworthBandSos(order, sampleRate, lowHz, highHz, sosOut, maxSections, false);
}

// Designs an even-order cascaded Butterworth band-stop (notch) filter as `order / 2` second-order sections.
// Writes `[b0, b1, b2, a1, a2]` per section into `sosOut` (length >= 5 * nSections).
// Returns `nSections`, or `0` on invalid arguments.
export function butterworthBandStopSos(
  order: isize,
  sampleRate: f64,
  lowHz: f64,
  highHz: f64,
  sosOut: f64*,
  maxSections: isize
): isize {
  return designButterworthBandSos(order, sampleRate, lowHz, highHz, sosOut, maxSections, true);
}

function designChebyshev1Sos(
  order: isize,
  rippleDb: f64,
  sampleRate: f64,
  cutoffHz: f64,
  sosOut: f64*,
  maxSections: isize,
  highPass: bool
): isize {
  unsafe {
    if (order < 2 || (order & 1) != 0) return 0;
    let nSections = order >> 1;
    if (maxSections < nSections) return 0;
    if (!(rippleDb > 0.0 && sampleRate > 0.0 && cutoffHz > 0.0 && cutoffHz < 0.5 * sampleRate)) {
      return 0;
    }
    if ((sosOut as usize) == 0) return 0;

    let eps = sqrt(pow(10.0, rippleDb / 10.0) - 1.0);
    let invEps = 1.0 / eps;
    let mu = log(invEps + sqrt(invEps * invEps + 1.0)) / (order as f64);
    let sinhMu = sinh(mu);
    let coshMu = cosh(mu);
    let warpw = tan(PI * cutoffHz / sampleRate);
    let warpw2 = warpw * warpw;
    let twoOrder = (2 * order) as f64;
    let passEdgeGain = 1.0 / sqrt(1.0 + eps * eps);

    for (let k: isize = 0; k < nSections; k += 1) {
      let theta = PI * ((2 * k + 1) as f64) / twoOrder;
      let sigma = -sinhMu * sin(theta);
      let omega = coshMu * cos(theta);
      let pMag2 = sigma * sigma + omega * omega;
      let twoSigW = 2.0 * sigma * warpw;
      let gainScale = passEdgeGain if k == 0 else 1.0;

      let off = k * 5;
      if (highPass) {
        let a0 = pMag2 - twoSigW + warpw2;
        let invA0 = 1.0 / a0;
        let b0 = gainScale * pMag2 * invA0;
        sosOut[off] = b0;
        sosOut[off + 1] = -2.0 * b0;
        sosOut[off + 2] = b0;
        sosOut[off + 3] = 2.0 * (warpw2 - pMag2) * invA0;
        sosOut[off + 4] = (pMag2 + twoSigW + warpw2) * invA0;
      } else {
        let pMag2W2 = pMag2 * warpw2;
        let a0 = 1.0 - twoSigW + pMag2W2;
        let invA0 = 1.0 / a0;
        let b0 = gainScale * pMag2W2 * invA0;
        sosOut[off] = b0;
        sosOut[off + 1] = 2.0 * b0;
        sosOut[off + 2] = b0;
        sosOut[off + 3] = 2.0 * (pMag2W2 - 1.0) * invA0;
        sosOut[off + 4] = (1.0 + twoSigW + pMag2W2) * invA0;
      }
    }

    return nSections;
  }
}

// Designs an even-order Chebyshev Type I low-pass filter as `order / 2` second-order sections.
// Normalized so even-order DC gain equals `10^(-rippleDb / 20)` and passband oscillates within
// `[10^(-rippleDb / 20), 1.0]`. Writes `[b0, b1, b2, a1, a2]` per section into `sosOut`.
// Returns `nSections`, or `0` on invalid arguments.
export function chebyshev1LowPassSos(
  order: isize,
  rippleDb: f64,
  sampleRate: f64,
  cutoffHz: f64,
  sosOut: f64*,
  maxSections: isize
): isize {
  return designChebyshev1Sos(order, rippleDb, sampleRate, cutoffHz, sosOut, maxSections, false);
}

// Designs an even-order Chebyshev Type I high-pass filter as `order / 2` second-order sections.
// Normalized so even-order Nyquist gain equals `10^(-rippleDb / 20)` and passband oscillates within
// `[10^(-rippleDb / 20), 1.0]`. Writes `[b0, b1, b2, a1, a2]` per section into `sosOut`.
// Returns `nSections`, or `0` on invalid arguments.
export function chebyshev1HighPassSos(
  order: isize,
  rippleDb: f64,
  sampleRate: f64,
  cutoffHz: f64,
  sosOut: f64*,
  maxSections: isize
): isize {
  return designChebyshev1Sos(order, rippleDb, sampleRate, cutoffHz, sosOut, maxSections, true);
}

// High-level object wrapper around cascaded second-order sections (`[b0, b1, b2, a1, a2]` per section).
// Factory methods allocate coefficients and filter state from the implicit arena; existing free functions
// remain zero-allocation.
export class SosFilter {
  sos: f64*;
  state: f64*;
  nSections: isize;

  constructor(sos: f64*, state: f64*, nSections: isize) {
    this.sos = sos;
    this.state = state;
    this.nSections = nSections;
  }

  static empty(): SosFilter {
    return new SosFilter(0 as f64*, 0 as f64*, 0);
  }

  static butterworthLowPass(order: isize, sampleRate: f64, cutoffHz: f64): SosFilter {
    unsafe {
      if (order < 2 || (order & 1) != 0) return SosFilter.empty();
      let maxSections = order >> 1;
      let sos = alloc((maxSections * 5 * 8) as usize) as f64*;
      let nSec = butterworthLowPassSos(order, sampleRate, cutoffHz, sos, maxSections);
      if (nSec <= 0) return SosFilter.empty();
      let state = alloc((nSec * 2 * 8) as usize) as f64*;
      sosReset(state, nSec);
      return new SosFilter(sos, state, nSec);
    }
  }

  static butterworthHighPass(order: isize, sampleRate: f64, cutoffHz: f64): SosFilter {
    unsafe {
      if (order < 2 || (order & 1) != 0) return SosFilter.empty();
      let maxSections = order >> 1;
      let sos = alloc((maxSections * 5 * 8) as usize) as f64*;
      let nSec = butterworthHighPassSos(order, sampleRate, cutoffHz, sos, maxSections);
      if (nSec <= 0) return SosFilter.empty();
      let state = alloc((nSec * 2 * 8) as usize) as f64*;
      sosReset(state, nSec);
      return new SosFilter(sos, state, nSec);
    }
  }

  static butterworthBandPass(order: isize, sampleRate: f64, lowHz: f64, highHz: f64): SosFilter {
    unsafe {
      if (order < 2 || (order & 1) != 0) return SosFilter.empty();
      let maxSections = order >> 1;
      let sos = alloc((maxSections * 5 * 8) as usize) as f64*;
      let nSec = butterworthBandPassSos(order, sampleRate, lowHz, highHz, sos, maxSections);
      if (nSec <= 0) return SosFilter.empty();
      let state = alloc((nSec * 2 * 8) as usize) as f64*;
      sosReset(state, nSec);
      return new SosFilter(sos, state, nSec);
    }
  }

  static butterworthBandStop(order: isize, sampleRate: f64, lowHz: f64, highHz: f64): SosFilter {
    unsafe {
      if (order < 2 || (order & 1) != 0) return SosFilter.empty();
      let maxSections = order >> 1;
      let sos = alloc((maxSections * 5 * 8) as usize) as f64*;
      let nSec = butterworthBandStopSos(order, sampleRate, lowHz, highHz, sos, maxSections);
      if (nSec <= 0) return SosFilter.empty();
      let state = alloc((nSec * 2 * 8) as usize) as f64*;
      sosReset(state, nSec);
      return new SosFilter(sos, state, nSec);
    }
  }

  static chebyshev1LowPass(order: isize, rippleDb: f64, sampleRate: f64, cutoffHz: f64): SosFilter {
    unsafe {
      if (order < 2 || (order & 1) != 0) return SosFilter.empty();
      let maxSections = order >> 1;
      let sos = alloc((maxSections * 5 * 8) as usize) as f64*;
      let nSec = chebyshev1LowPassSos(order, rippleDb, sampleRate, cutoffHz, sos, maxSections);
      if (nSec <= 0) return SosFilter.empty();
      let state = alloc((nSec * 2 * 8) as usize) as f64*;
      sosReset(state, nSec);
      return new SosFilter(sos, state, nSec);
    }
  }

  static chebyshev1HighPass(order: isize, rippleDb: f64, sampleRate: f64, cutoffHz: f64): SosFilter {
    unsafe {
      if (order < 2 || (order & 1) != 0) return SosFilter.empty();
      let maxSections = order >> 1;
      let sos = alloc((maxSections * 5 * 8) as usize) as f64*;
      let nSec = chebyshev1HighPassSos(order, rippleDb, sampleRate, cutoffHz, sos, maxSections);
      if (nSec <= 0) return SosFilter.empty();
      let state = alloc((nSec * 2 * 8) as usize) as f64*;
      sosReset(state, nSec);
      return new SosFilter(sos, state, nSec);
    }
  }

  reset(): void {
    sosReset(this.state, this.nSections);
  }

  processSample(x: f64): f64 {
    if (this.nSections <= 0 || (this.sos as usize) == 0 || (this.state as usize) == 0) {
      return x;
    }
    return sosProcessSample(this.sos, this.state, this.nSections, x);
  }

  processBlock(input: f64*, output: f64*, n: isize): void {
    unsafe {
      if (n <= 0) return;
      if (this.nSections <= 0 || (this.sos as usize) == 0 || (this.state as usize) == 0) {
        for (let i: isize = 0; i < n; i += 1) {
          output[i] = input[i];
        }
        return;
      }
      sosProcessBlock(this.sos, this.state, this.nSections, input, output, n);
    }
  }

  freqResponseMag(freqHz: f64, sampleRate: f64): f64 {
    return sosFreqResponseMag(this.sos, this.nSections, freqHz, sampleRate);
  }
}

// Discrete-time PID controller with output clamping, conditional-integration anti-windup,
// and first-order low-pass filtered derivative (time constant `derivTau`).
export class PidController {
  kp: f64;
  ki: f64;
  kd: f64;
  outMin: f64;
  outMax: f64;
  derivTau: f64;
  integral: f64;
  prevError: f64;
  derivState: f64;
  hasPrev: bool;

  constructor(kp: f64, ki: f64, kd: f64, outMin: f64, outMax: f64, derivTau: f64) {
    this.kp = kp;
    this.ki = ki;
    this.kd = kd;
    this.outMin = outMin;
    this.outMax = outMax;
    this.derivTau = derivTau;
    this.integral = 0.0;
    this.prevError = 0.0;
    this.derivState = 0.0;
    this.hasPrev = false;
  }

  reset(): void {
    this.integral = 0.0;
    this.prevError = 0.0;
    this.derivState = 0.0;
    this.hasPrev = false;
  }

  step(setpoint: f64, measurement: f64, dt: f64): f64 {
    let error = setpoint - measurement;
    let p = this.kp * error;
    if (dt <= 0.0) {
      let out = p + this.ki * this.integral + this.kd * this.derivState;
      if (out > this.outMax) return this.outMax;
      if (out < this.outMin) return this.outMin;
      return out;
    }

    let dRaw = ((error - this.prevError) / dt) if this.hasPrev else 0.0;
    if (this.derivTau > 0.0) {
      let alpha = dt / (this.derivTau + dt);
      this.derivState = this.derivState + alpha * (dRaw - this.derivState);
    } else {
      this.derivState = dRaw;
    }
    let d = this.kd * this.derivState;

    let candidateIntegral = this.integral + error * dt;
    let rawOut = p + this.ki * candidateIntegral + d;
    let saturatedHigh = rawOut > this.outMax;
    let saturatedLow = rawOut < this.outMin;

    // Conditional-integration anti-windup: freeze integrator while pushing deeper into saturation.
    let clamped = rawOut;
    if ((saturatedHigh && error > 0.0) || (saturatedLow && error < 0.0)) {
      clamped = p + this.ki * this.integral + d;
    } else {
      this.integral = candidateIntegral;
    }

    if (clamped > this.outMax) clamped = this.outMax;
    else if (clamped < this.outMin) clamped = this.outMin;

    this.prevError = error;
    this.hasPrev = true;
    return clamped;
  }
}

// Scalar 1D Kalman filter.
export class Kalman1D {
  x: f64;
  p: f64;
  q: f64;
  r: f64;

  constructor(x0: f64, p0: f64, q: f64, r: f64) {
    this.x = x0;
    this.p = p0;
    this.q = q;
    this.r = r;
  }

  predict(u: f64): f64 {
    this.x = this.x + u;
    this.p = this.p + this.q;
    return this.x;
  }

  update(z: f64): f64 {
    let denom = this.p + this.r;
    if (denom <= 0.0) {
      return this.x;
    }
    let k = this.p / denom;
    this.x = this.x + k * (z - this.x);
    this.p = (1.0 - k) * this.p;
    return this.x;
  }
}
