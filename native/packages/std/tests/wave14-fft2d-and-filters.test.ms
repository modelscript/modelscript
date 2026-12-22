// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 14B: Zero-alloc 2D FFT/IFFT, windowed STFT magnitude spectrogram,
// and cascaded Butterworth SOS IIR filters.
import { alloc, arenaAllocatedBytes, arenaInit } from "@modelscript/std/mem/arena";
import { PI, TAU, abs, cos, sin, sqrt } from "@modelscript/std/core/math";
import {
  fft2dInPlace,
  ifft2dInPlace,
  stftMagnitude,
} from "@modelscript/std/math/fft";
import {
  butterworthHighPassSos,
  butterworthLowPassSos,
  hannWindow,
  sosProcessBlock,
  sosProcessSample,
  sosReset,
} from "@modelscript/std/math/signal";

// Analytic magnitude response |H(e^{j*w})| of cascaded second-order sections.
@effects(no_alloc)
function sosMagnitudeAt(sos: f64*, nSections: isize, w: f64): f64 {
  let c1 = cos(w);
  let s1 = -sin(w);
  let c2 = cos(2.0 * w);
  let s2 = -sin(2.0 * w);
  let mag = 1.0;
  for (let k: isize = 0; k < nSections; k += 1) {
    let off = k * 5;
    unsafe {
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
  }
  return mag;
}

@effects(no_alloc)
function runFft2dKernel(
  re: f64*,
  im: f64*,
  origRe: f64*,
  origIm: f64*,
  scratch: f64*
): i32 {
  let rows: isize = 8;
  let cols: isize = 16;
  let total: isize = rows * cols;
  let rowsF = rows as f64;
  let colsF = cols as f64;
  let totalF = total as f64;

  // 1) Invalid dimensions & null scratch rejection.
  if (fft2dInPlace(re, im, 0, 16, scratch)) return 1;
  if (fft2dInPlace(re, im, 8, 0, scratch)) return 2;
  if (fft2dInPlace(re, im, -4, 8, scratch)) return 3;
  if (fft2dInPlace(re, im, 6, 16, scratch)) return 4;
  if (fft2dInPlace(re, im, 8, 12, scratch)) return 5;
  if (ifft2dInPlace(re, im, 3, 8, scratch)) return 6;
  if (ifft2dInPlace(re, im, 8, 10, scratch)) return 7;
  if (fft2dInPlace(re, im, 8, 16, 0 as f64*)) return 8;
  if (fft2dInPlace(0 as f64*, im, 8, 16, scratch)) return 9;
  if (fft2dInPlace(re, 0 as f64*, 8, 16, scratch)) return 10;

  // 2) 1x1 edge case (and null scratch allowed when rows == 1).
  unsafe {
    re[0] = 4.25;
    im[0] = -1.75;
  }
  if (!fft2dInPlace(re, im, 1, 1, 0 as f64*)) return 11;
  unsafe { if (re[0] != 4.25 || im[0] != -1.75) return 12; }
  if (!ifft2dInPlace(re, im, 1, 1, 0 as f64*)) return 13;
  unsafe { if (re[0] != 4.25 || im[0] != -1.75) return 14; }

  // 3) 8x16 complex round-trip (< 1e-12) and 2D Parseval energy conservation.
  let timeEnergy = 0.0;
  for (let r: isize = 0; r < rows; r += 1) {
    let rf = (r as f64) / rowsF;
    for (let c: isize = 0; c < cols; c += 1) {
      let cf = (c as f64) / colsF;
      let idx = r * cols + c;
      let rv = 0.8 * cos(TAU * (rf + 2.0 * cf)) - 0.35 * sin(TAU * (3.0 * rf - cf)) + 0.15;
      let iv = -0.45 * cos(TAU * (2.0 * rf + 3.0 * cf)) + 0.6 * sin(TAU * (rf - 4.0 * cf));
      unsafe {
        origRe[idx] = rv;
        origIm[idx] = iv;
        re[idx] = rv;
        im[idx] = iv;
      }
      timeEnergy = timeEnergy + rv * rv + iv * iv;
    }
  }

  if (!fft2dInPlace(re, im, rows, cols, scratch)) return 15;

  let freqEnergy = 0.0;
  for (let i: isize = 0; i < total; i += 1) {
    unsafe { freqEnergy = freqEnergy + re[i] * re[i] + im[i] * im[i]; }
  }
  let parsevalErr = abs(freqEnergy - totalF * timeEnergy);
  if (parsevalErr >= 1e-10 * totalF * timeEnergy) return 16;

  if (!ifft2dInPlace(re, im, rows, cols, scratch)) return 17;
  for (let i: isize = 0; i < total; i += 1) {
    unsafe {
      if (abs(re[i] - origRe[i]) >= 1e-12) return 18;
      if (abs(im[i] - origIm[i]) >= 1e-12) return 19;
    }
  }

  // 4) 2D pure cosine wave peak at exact (ky, kx) and conjugate (rows-ky, cols-kx).
  let ky: isize = 2;
  let kx: isize = 5;
  let kyConj: isize = rows - ky;
  let kxConj: isize = cols - kx;
  for (let r: isize = 0; r < rows; r += 1) {
    for (let c: isize = 0; c < cols; c += 1) {
      let idx = r * cols + c;
      let phase = TAU * ((ky as f64) * (r as f64) / rowsF + (kx as f64) * (c as f64) / colsF);
      unsafe {
        re[idx] = cos(phase);
        im[idx] = 0.0;
      }
    }
  }
  if (!fft2dInPlace(re, im, rows, cols, scratch)) return 20;

  let expectedPeak = 0.5 * totalF;
  for (let r: isize = 0; r < rows; r += 1) {
    for (let c: isize = 0; c < cols; c += 1) {
      let idx = r * cols + c;
      unsafe {
        let mag = sqrt(re[idx] * re[idx] + im[idx] * im[idx]);
        let isPeak = (r == ky && c == kx) || (r == kyConj && c == kxConj);
        let expected = expectedPeak if isPeak else 0.0;
        if (abs(mag - expected) >= 1e-9) return 21;
      }
    }
  }

  // 5) 1x16 row-only FFT (null scratch allowed) and 8x1 column-only FFT.
  for (let c: isize = 0; c < cols; c += 1) {
    unsafe {
      re[c] = cos(TAU * 3.0 * (c as f64) / colsF);
      im[c] = 0.0;
    }
  }
  if (!fft2dInPlace(re, im, 1, cols, 0 as f64*)) return 22;
  unsafe {
    let m3 = sqrt(re[3] * re[3] + im[3] * im[3]);
    if (abs(m3 - 0.5 * colsF) >= 1e-9) return 23;
  }

  for (let r: isize = 0; r < rows; r += 1) {
    unsafe {
      re[r] = cos(TAU * 2.0 * (r as f64) / rowsF);
      im[r] = 0.0;
    }
  }
  if (!fft2dInPlace(re, im, rows, 1, scratch)) return 24;
  unsafe {
    let m2 = sqrt(re[2] * re[2] + im[2] * im[2]);
    if (abs(m2 - 0.5 * rowsF) >= 1e-9) return 25;
  }

  return 0;
}

export function test_fft2d_no_alloc(): i32 {
  arenaInit(8);
  let total: usize = 8 * 16;
  unsafe {
    let re = alloc(total * 8) as f64*;
    let im = alloc(total * 8) as f64*;
    let origRe = alloc(total * 8) as f64*;
    let origIm = alloc(total * 8) as f64*;
    let scratch = alloc(2 * 8 * 8) as f64*;

    let m0 = arenaAllocatedBytes();
    let rc = runFft2dKernel(re, im, origRe, origIm, scratch);
    let m1 = arenaAllocatedBytes();
    if (rc != 0) return rc;
    if (m1 != m0) return 99;
  }
  return 0;
}

@effects(no_alloc)
function dominantBin(frame: f64*, bins: isize): isize {
  let bestIdx: isize = 0;
  unsafe {
    let bestVal = frame[0];
    for (let k: isize = 1; k < bins; k += 1) {
      if (frame[k] > bestVal) {
        bestVal = frame[k];
        bestIdx = k;
      }
  }
  }
  return bestIdx;
}

@effects(no_alloc)
function offsetPtr(base: f64*, offset: isize): f64* {
  unsafe { return ((base as usize) + ((offset as usize) * sizeof(f64))) as f64*; }
}

@effects(no_alloc)
function runStftKernel(
  sig: f64*,
  win: f64*,
  reBuf: f64*,
  imBuf: f64*,
  outMag: f64*
): i32 {
  let n: isize = 256;
  let winLen: isize = 64;
  let hopSize: isize = 32;
  let bins: isize = (winLen >> 1) + 1;
  let maxFrames: isize = 8;

  // 1) Invalid arguments return 0.
  if (stftMagnitude(sig, 0, winLen, hopSize, win, reBuf, imBuf, outMag, maxFrames) != 0) return 1;
  if (stftMagnitude(sig, 32, winLen, hopSize, win, reBuf, imBuf, outMag, maxFrames) != 0) return 2;
  if (stftMagnitude(sig, n, 48, hopSize, win, reBuf, imBuf, outMag, maxFrames) != 0) return 3;
  if (stftMagnitude(sig, n, winLen, 0, win, reBuf, imBuf, outMag, maxFrames) != 0) return 4;
  if (stftMagnitude(sig, n, winLen, hopSize, win, reBuf, imBuf, outMag, 0) != 0) return 5;
  if (stftMagnitude(0 as f64*, n, winLen, hopSize, win, reBuf, imBuf, outMag, maxFrames) != 0) return 6;

  // 2) Two-segment signal: bin 4 in first half [0, 128), bin 16 in second half [128, 256).
  let lowBin: isize = 4;
  let highBin: isize = 16;
  let winLenF = winLen as f64;
  for (let i: isize = 0; i < n; i += 1) {
    let targetBin = (lowBin as f64) if i < 128 else (highBin as f64);
    unsafe { sig[i] = sin(TAU * targetBin * (i as f64) / winLenF); }
  }

  hannWindow(win, winLen);
  let frames = stftMagnitude(sig, n, winLen, hopSize, win, reBuf, imBuf, outMag, maxFrames);
  // (256 - 64) / 32 + 1 = 7 frames:
  //   frame 0: [0, 64)    -> pure low
  //   frame 1: [32, 96)   -> pure low
  //   frame 2: [64, 128)  -> pure low
  //   frame 3: [96, 160)  -> transition
  //   frame 4: [128, 192) -> pure high
  //   frame 5: [160, 224) -> pure high
  //   frame 6: [192, 256) -> pure high
  if (frames != 7) return 7;

  for (let f: isize = 0; f < 3; f += 1) {
    let peak = dominantBin(offsetPtr(outMag, f * bins), bins);
    if (peak != lowBin) return 10 + (f as i32);
  }
  for (let f: isize = 4; f < 7; f += 1) {
    let peak = dominantBin(offsetPtr(outMag, f * bins), bins);
    if (peak != highBin) return 20 + (f as i32);
  }

  // 3) maxFrames clamping.
  let clamped = stftMagnitude(sig, n, winLen, hopSize, win, reBuf, imBuf, outMag, 3);
  if (clamped != 3) return 30;

  // 4) Rectangular window (null windowBuf): exact magnitude winLen / 2 at tone bin.
  let rectFrames = stftMagnitude(sig, n, winLen, hopSize, 0 as f64*, reBuf, imBuf, outMag, maxFrames);
  if (rectFrames != 7) return 31;
  unsafe {
    let f0Low = outMag[lowBin];
    if (abs(f0Low - 0.5 * winLenF) >= 1e-9) return 32;
    let f6High = outMag[6 * bins + highBin];
    if (abs(f6High - 0.5 * winLenF) >= 1e-9) return 33;
  }

  return 0;
}

export function test_stft_magnitude_no_alloc(): i32 {
  arenaInit(8);
  unsafe {
    let sig = alloc(256 * 8) as f64*;
    let win = alloc(64 * 8) as f64*;
    let reBuf = alloc(64 * 8) as f64*;
    let imBuf = alloc(64 * 8) as f64*;
    let outMag = alloc(8 * 33 * 8) as f64*;

    let m0 = arenaAllocatedBytes();
    let rc = runStftKernel(sig, win, reBuf, imBuf, outMag);
    let m1 = arenaAllocatedBytes();
    if (rc != 0) return rc;
    if (m1 != m0) return 99;
  }
  return 0;
}

@effects(no_alloc)
function steadyStateGain(
  sos: f64*,
  state: f64*,
  nSections: isize,
  sampleRate: f64,
  freqHz: f64,
  nSamples: isize
): f64 {
  sosReset(state, nSections);
  let w = TAU * freqHz / sampleRate;
  let peak = 0.0;
  let tailStart = nSamples - (nSamples >> 2);
  for (let i: isize = 0; i < nSamples; i += 1) {
    let x = sin(w * (i as f64));
    let y = sosProcessSample(sos, state, nSections, x);
    if (i >= tailStart && abs(y) > peak) {
      peak = abs(y);
    }
  }
  return peak;
}

@effects(no_alloc)
function runButterworthKernel(
  sos: f64*,
  state: f64*,
  inBuf: f64*,
  outBuf: f64*
): i32 {
  let sr = 8000.0;
  let fc = 1000.0;
  let wc = TAU * fc / sr;
  let invSqrt2 = 1.0 / sqrt(2.0);

  // 1) Invalid parameter rejection.
  if (butterworthLowPassSos(0, sr, fc, sos, 4) != 0) return 1;
  if (butterworthLowPassSos(1, sr, fc, sos, 4) != 0) return 2;
  if (butterworthLowPassSos(3, sr, fc, sos, 4) != 0) return 3;
  if (butterworthLowPassSos(6, sr, fc, sos, 2) != 0) return 4;
  if (butterworthLowPassSos(4, 0.0, fc, sos, 4) != 0) return 5;
  if (butterworthLowPassSos(4, sr, 0.0, sos, 4) != 0) return 6;
  if (butterworthLowPassSos(4, sr, 4000.0, sos, 4) != 0) return 7;
  if (butterworthLowPassSos(4, sr, fc, 0 as f64*, 4) != 0) return 8;
  if (butterworthHighPassSos(5, sr, fc, sos, 4) != 0) return 9;
  if (butterworthHighPassSos(4, sr, 5000.0, sos, 4) != 0) return 10;

  // 2) Orders 2, 4, 6 — LP and HP: DC gain, -3.01 dB at cutoff, Nyquist gain.
  for (let order: isize = 2; order <= 6; order += 2) {
    let expectedSections = order >> 1;

    // Low-pass
    let nLp = butterworthLowPassSos(order, sr, fc, sos, 4);
    if (nLp != expectedSections) return 20 + (order as i32);

    let lpDc = sosMagnitudeAt(sos, nLp, 0.0);
    if (abs(lpDc - 1.0) >= 1e-10) return 30 + (order as i32);

    let lpFc = sosMagnitudeAt(sos, nLp, wc);
    if (abs(lpFc - invSqrt2) >= 1e-10) return 40 + (order as i32);

    let lpNyq = sosMagnitudeAt(sos, nLp, PI);
    if (lpNyq >= 1e-10) return 50 + (order as i32);

    // Steady-state sinusoid at fc matches -3.01 dB.
    let lpFcSim = steadyStateGain(sos, state, nLp, sr, fc, 1024);
    if (abs(lpFcSim - invSqrt2) >= 0.005) return 60 + (order as i32);

    // 6th-order LP stopband attenuation at 2.5 * fc must exceed 40 dB (< 0.01).
    if (order == 6) {
      let lpStopAnalytic = sosMagnitudeAt(sos, nLp, TAU * (2.5 * fc) / sr);
      if (lpStopAnalytic >= 0.01) return 70;
      let lpStopSim = steadyStateGain(sos, state, nLp, sr, 2.5 * fc, 1024);
      if (lpStopSim >= 0.01) return 71;
    }

    // High-pass
    let nHp = butterworthHighPassSos(order, sr, fc, sos, 4);
    if (nHp != expectedSections) return 80 + (order as i32);

    let hpDc = sosMagnitudeAt(sos, nHp, 0.0);
    if (hpDc >= 1e-10) return 90 + (order as i32);

    let hpFc = sosMagnitudeAt(sos, nHp, wc);
    if (abs(hpFc - invSqrt2) >= 1e-10) return 100 + (order as i32);

    let hpNyq = sosMagnitudeAt(sos, nHp, PI);
    if (abs(hpNyq - 1.0) >= 1e-10) return 110 + (order as i32);

    // Steady-state sinusoid at fc matches -3.01 dB.
    let hpFcSim = steadyStateGain(sos, state, nHp, sr, fc, 1024);
    if (abs(hpFcSim - invSqrt2) >= 0.005) return 120 + (order as i32);

    // 6th-order HP stopband attenuation at 0.4 * fc must exceed 40 dB (< 0.01).
    if (order == 6) {
      let hpStopAnalytic = sosMagnitudeAt(sos, nHp, TAU * (0.4 * fc) / sr);
      if (hpStopAnalytic >= 0.01) return 130;
      let hpStopSim = steadyStateGain(sos, state, nHp, sr, 0.4 * fc, 1024);
      if (hpStopSim >= 0.01) return 131;
    }
  }

  // 3) In-place sosProcessBlock matches out-of-place bit-for-bit after sosReset.
  let nSec = butterworthLowPassSos(6, sr, fc, sos, 4);
  if (nSec != 3) return 140;
  let blockLen: isize = 64;
  for (let i: isize = 0; i < blockLen; i += 1) {
    unsafe { inBuf[i] = sin(TAU * 400.0 * (i as f64) / sr) + 0.5 * cos(TAU * 2500.0 * (i as f64) / sr); }
  }
  sosReset(state, nSec);
  sosProcessBlock(sos, state, nSec, inBuf, outBuf, blockLen);

  sosReset(state, nSec);
  sosProcessBlock(sos, state, nSec, inBuf, inBuf, blockLen);
  for (let i: isize = 0; i < blockLen; i += 1) {
    unsafe { if (abs(inBuf[i] - outBuf[i]) >= 1e-15) return 141; }
  }

  return 0;
}

export function test_butterworth_sos_no_alloc(): i32 {
  arenaInit(8);
  unsafe {
    let sos = alloc(4 * 5 * 8) as f64*;
    let state = alloc(4 * 2 * 8) as f64*;
    let inBuf = alloc(64 * 8) as f64*;
    let outBuf = alloc(64 * 8) as f64*;

    let m0 = arenaAllocatedBytes();
    let rc = runButterworthKernel(sos, state, inBuf, outBuf);
    let m1 = arenaAllocatedBytes();
    if (rc != 0) return rc;
    if (m1 != m0) return 99;
  }
  return 0;
}
