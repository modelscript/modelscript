// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 15B: Zero-alloc SOS frequency response, Butterworth bandpass/bandstop,
// and Chebyshev Type I lowpass/highpass IIR filters.
import { alloc, arenaAllocatedBytes, arenaInit } from "@modelscript/std/mem/arena";
import { TAU, abs, isNaN, pow, sin, sqrt } from "@modelscript/std/core/math";
import {
  butterworthBandPassSos,
  butterworthBandStopSos,
  butterworthHighPassSos,
  butterworthLowPassSos,
  chebyshev1HighPassSos,
  chebyshev1LowPassSos,
  sosFreqResponseMag,
  sosProcessSample,
  sosReset,
} from "@modelscript/std/math/signal";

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
  let sumSq = 0.0;
  let tailStart = nSamples - (nSamples >> 2);
  for (let i: isize = 0; i < nSamples; i += 1) {
    let x = sin(w * (i as f64));
    let y = sosProcessSample(sos, state, nSections, x);
    if (i >= tailStart) {
      sumSq += y * y;
    }
  }
  let count = (nSamples - tailStart) as f64;
  return sqrt(2.0 * sumSq / count);
}

@effects(no_alloc)
function runSosFreqResponseKernel(sos: f64*, state: f64*): i32 {
  let sr = 8000.0;
  let fc = 1000.0;

  let nSec = butterworthLowPassSos(4, sr, fc, sos, 4);
  if (nSec != 2) return 1;

  // Invalid argument rejection must return NaN.
  if (!isNaN(sosFreqResponseMag(0 as f64*, nSec, fc, sr))) return 2;
  if (!isNaN(sosFreqResponseMag(sos, 0, fc, sr))) return 3;
  if (!isNaN(sosFreqResponseMag(sos, -1, fc, sr))) return 4;
  if (!isNaN(sosFreqResponseMag(sos, nSec, -1.0, sr))) return 5;
  if (!isNaN(sosFreqResponseMag(sos, nSec, 4000.1, sr))) return 6;
  if (!isNaN(sosFreqResponseMag(sos, nSec, fc, 0.0))) return 7;
  if (!isNaN(sosFreqResponseMag(sos, nSec, fc, -sr))) return 8;
  if (!isNaN(sosFreqResponseMag(sos, nSec, 0.0 / 0.0, sr))) return 9;

  // Exact DC, cutoff, and Nyquist values.
  if (abs(sosFreqResponseMag(sos, nSec, 0.0, sr) - 1.0) >= 1e-10) return 10;
  if (abs(sosFreqResponseMag(sos, nSec, fc, sr) - 1.0 / sqrt(2.0)) >= 1e-10) return 11;
  if (sosFreqResponseMag(sos, nSec, 0.5 * sr, sr) >= 1e-10) return 12;

  // Matches steady-state sinusoid amplitude across passband, cutoff, and stopband.
  let freqs0 = 400.0;
  let freqs1 = 1000.0;
  let freqs2 = 1600.0;
  let freqs3 = 2500.0;

  if (abs(sosFreqResponseMag(sos, nSec, freqs0, sr) - steadyStateGain(sos, state, nSec, sr, freqs0, 2048)) >= 0.005) return 13;
  if (abs(sosFreqResponseMag(sos, nSec, freqs1, sr) - steadyStateGain(sos, state, nSec, sr, freqs1, 2048)) >= 0.005) return 14;
  if (abs(sosFreqResponseMag(sos, nSec, freqs2, sr) - steadyStateGain(sos, state, nSec, sr, freqs2, 2048)) >= 0.005) return 15;
  if (abs(sosFreqResponseMag(sos, nSec, freqs3, sr) - steadyStateGain(sos, state, nSec, sr, freqs3, 2048)) >= 0.005) return 16;

  return 0;
}

export function test_sos_freq_response_mag_no_alloc(): i32 {
  arenaInit(8);
  unsafe {
    let sos = alloc(4 * 5 * 8) as f64*;
    let state = alloc(4 * 2 * 8) as f64*;

    let m0 = arenaAllocatedBytes();
    let rc = runSosFreqResponseKernel(sos, state);
    let m1 = arenaAllocatedBytes();
    if (rc != 0) return rc;
    if (m1 != m0) return 99;
  }
  return 0;
}

@effects(no_alloc)
function runButterworthBandKernel(sos: f64*, state: f64*): i32 {
  let sr = 8000.0;
  let lowHz = 800.0;
  let highHz = 1800.0;
  let fc = sqrt(lowHz * highHz);

  // Invalid argument rejection.
  if (butterworthBandPassSos(0, sr, lowHz, highHz, sos, 4) != 0) return 1;
  if (butterworthBandPassSos(3, sr, lowHz, highHz, sos, 4) != 0) return 2;
  if (butterworthBandPassSos(4, sr, lowHz, highHz, sos, 1) != 0) return 3;
  if (butterworthBandPassSos(4, 0.0, lowHz, highHz, sos, 4) != 0) return 4;
  if (butterworthBandPassSos(4, sr, 0.0, highHz, sos, 4) != 0) return 5;
  if (butterworthBandPassSos(4, sr, highHz, lowHz, sos, 4) != 0) return 6;
  if (butterworthBandPassSos(4, sr, lowHz, 4000.0, sos, 4) != 0) return 7;
  if (butterworthBandPassSos(4, sr, lowHz, highHz, 0 as f64*, 4) != 0) return 8;

  if (butterworthBandStopSos(1, sr, lowHz, highHz, sos, 4) != 0) return 9;
  if (butterworthBandStopSos(5, sr, lowHz, highHz, sos, 4) != 0) return 10;
  if (butterworthBandStopSos(4, sr, lowHz, highHz, sos, 1) != 0) return 11;
  if (butterworthBandStopSos(4, sr, highHz, highHz, sos, 4) != 0) return 12;
  if (butterworthBandStopSos(4, sr, lowHz, highHz, 0 as f64*, 4) != 0) return 13;

  let bpLowStop2 = 0.0;
  let bpHighStop2 = 0.0;
  let bpLowStop4 = 0.0;
  let bpHighStop4 = 0.0;

  for (let order: isize = 2; order <= 4; order += 2) {
    let expectedSections = order >> 1;

    // Band-pass
    let nBp = butterworthBandPassSos(order, sr, lowHz, highHz, sos, 4);
    if (nBp != expectedSections) return 20 + (order as i32);

    let bpDc = sosFreqResponseMag(sos, nBp, 0.0, sr);
    let bpCenter = sosFreqResponseMag(sos, nBp, fc, sr);
    let bpNyq = sosFreqResponseMag(sos, nBp, 0.5 * sr, sr);
    if (bpDc >= 1e-10) return 30 + (order as i32);
    if (abs(bpCenter - 1.0) >= 1e-10) return 40 + (order as i32);
    if (bpNyq >= 1e-10) return 50 + (order as i32);

    let lowStop = sosFreqResponseMag(sos, nBp, 200.0, sr);
    let highStop = sosFreqResponseMag(sos, nBp, 3200.0, sr);
    if (order == 2) {
      bpLowStop2 = lowStop;
      bpHighStop2 = highStop;
      if (lowStop >= 0.25) return 60;
      if (highStop >= 0.25) return 61;
    } else {
      bpLowStop4 = lowStop;
      bpHighStop4 = highStop;
      if (lowStop >= 0.08) return 62;
      if (highStop >= 0.08) return 63;
    }

    // Steady-state sinusoid check at center and stopband.
    let simCenter = steadyStateGain(sos, state, nBp, sr, fc, 2048);
    if (abs(simCenter - 1.0) >= 0.01) return 70 + (order as i32);
    let simStop = steadyStateGain(sos, state, nBp, sr, 200.0, 2048);
    if (abs(simStop - lowStop) >= 0.01) return 80 + (order as i32);

    // Band-stop (notch)
    let nBs = butterworthBandStopSos(order, sr, lowHz, highHz, sos, 4);
    if (nBs != expectedSections) return 90 + (order as i32);

    let bsDc = sosFreqResponseMag(sos, nBs, 0.0, sr);
    let bsCenter = sosFreqResponseMag(sos, nBs, fc, sr);
    let bsNyq = sosFreqResponseMag(sos, nBs, 0.5 * sr, sr);
    if (abs(bsDc - 1.0) >= 1e-10) return 100 + (order as i32);
    if (bsCenter >= 1e-10) return 110 + (order as i32);
    if (abs(bsNyq - 1.0) >= 1e-10) return 120 + (order as i32);

    let bsLowPass = sosFreqResponseMag(sos, nBs, 200.0, sr);
    let bsHighPass = sosFreqResponseMag(sos, nBs, 3200.0, sr);
    if (bsLowPass <= 0.90) return 130 + (order as i32);
    if (bsHighPass <= 0.90) return 140 + (order as i32);

    let bsSimCenter = steadyStateGain(sos, state, nBs, sr, fc, 2048);
    if (bsSimCenter >= 0.01) return 150 + (order as i32);
    let bsSimPass = steadyStateGain(sos, state, nBs, sr, 200.0, 2048);
    if (abs(bsSimPass - bsLowPass) >= 0.01) return 160 + (order as i32);
  }

  // Higher order band-pass must attenuate stopbands more strongly.
  if (bpLowStop4 >= bpLowStop2) return 170;
  if (bpHighStop4 >= bpHighStop2) return 171;

  return 0;
}

export function test_butterworth_band_filters_no_alloc(): i32 {
  arenaInit(8);
  unsafe {
    let sos = alloc(4 * 5 * 8) as f64*;
    let state = alloc(4 * 2 * 8) as f64*;

    let m0 = arenaAllocatedBytes();
    let rc = runButterworthBandKernel(sos, state);
    let m1 = arenaAllocatedBytes();
    if (rc != 0) return rc;
    if (m1 != m0) return 99;
  }
  return 0;
}

@effects(no_alloc)
function runChebyshev1Kernel(sosCheb: f64*, sosBut: f64*, state: f64*): i32 {
  let sr = 8000.0;
  let fc = 1000.0;
  let rippleDb = 1.0;
  let edgeGain = pow(10.0, -rippleDb / 20.0);

  // Invalid argument rejection.
  if (chebyshev1LowPassSos(0, rippleDb, sr, fc, sosCheb, 4) != 0) return 1;
  if (chebyshev1LowPassSos(3, rippleDb, sr, fc, sosCheb, 4) != 0) return 2;
  if (chebyshev1LowPassSos(6, rippleDb, sr, fc, sosCheb, 2) != 0) return 3;
  if (chebyshev1LowPassSos(4, 0.0, sr, fc, sosCheb, 4) != 0) return 4;
  if (chebyshev1LowPassSos(4, -1.0, sr, fc, sosCheb, 4) != 0) return 5;
  if (chebyshev1LowPassSos(4, rippleDb, 0.0, fc, sosCheb, 4) != 0) return 6;
  if (chebyshev1LowPassSos(4, rippleDb, sr, 0.0, sosCheb, 4) != 0) return 7;
  if (chebyshev1LowPassSos(4, rippleDb, sr, 4000.0, sosCheb, 4) != 0) return 8;
  if (chebyshev1LowPassSos(4, rippleDb, sr, fc, 0 as f64*, 4) != 0) return 9;

  if (chebyshev1HighPassSos(5, rippleDb, sr, fc, sosCheb, 4) != 0) return 10;
  if (chebyshev1HighPassSos(4, 0.0, sr, fc, sosCheb, 4) != 0) return 11;
  if (chebyshev1HighPassSos(4, rippleDb, sr, 4500.0, sosCheb, 4) != 0) return 12;
  if (chebyshev1HighPassSos(4, rippleDb, sr, fc, 0 as f64*, 4) != 0) return 13;

  let sweepSteps: isize = 400;

  for (let order: isize = 2; order <= 6; order += 2) {
    let expectedSections = order >> 1;

    // --- Chebyshev Type I Low-Pass ---
    let nLp = chebyshev1LowPassSos(order, rippleDb, sr, fc, sosCheb, 4);
    if (nLp != expectedSections) return 20 + (order as i32);

    let lpDc = sosFreqResponseMag(sosCheb, nLp, 0.0, sr);
    let lpFc = sosFreqResponseMag(sosCheb, nLp, fc, sr);
    let lpNyq = sosFreqResponseMag(sosCheb, nLp, 0.5 * sr, sr);
    if (abs(lpDc - edgeGain) >= 1e-10) return 30 + (order as i32);
    if (abs(lpFc - edgeGain) >= 1e-10) return 40 + (order as i32);
    if (lpNyq >= 1e-10) return 50 + (order as i32);

    // Dense passband ripple sweep: strictly bounded by [edgeGain, 1.0].
    let lpMin = 10.0;
    let lpMax = 0.0;
    for (let i: isize = 0; i <= sweepSteps; i += 1) {
      let f = fc * (i as f64) / (sweepSteps as f64);
      let m = sosFreqResponseMag(sosCheb, nLp, f, sr);
      if (m < edgeGain - 1e-9 || m > 1.0 + 1e-9) return 60 + (order as i32);
      if (m < lpMin) lpMin = m;
      if (m > lpMax) lpMax = m;
    }
    if (abs(lpMin - edgeGain) >= 1e-4) return 70 + (order as i32);
    if (abs(lpMax - 1.0) >= 1e-3) return 80 + (order as i32);

    // Steeper rolloff than same-order Butterworth beyond cutoff (orders >= 4 at 1.0 dB ripple).
    let nButLp = butterworthLowPassSos(order, sr, fc, sosBut, 4);
    if (nButLp != expectedSections) return 90 + (order as i32);
    if (order >= 4) {
      let chebLpStop = sosFreqResponseMag(sosCheb, nLp, 1.5 * fc, sr);
      let butLpStop = sosFreqResponseMag(sosBut, nButLp, 1.5 * fc, sr);
      if (chebLpStop >= butLpStop) return 100 + (order as i32);
    }

    // Steady-state sinusoid check at cutoff.
    let lpSimFc = steadyStateGain(sosCheb, state, nLp, sr, fc, 2048);
    if (abs(lpSimFc - edgeGain) >= 0.015) return 110 + (order as i32);

    // --- Chebyshev Type I High-Pass ---
    let nHp = chebyshev1HighPassSos(order, rippleDb, sr, fc, sosCheb, 4);
    if (nHp != expectedSections) return 120 + (order as i32);

    let hpDc = sosFreqResponseMag(sosCheb, nHp, 0.0, sr);
    let hpFc = sosFreqResponseMag(sosCheb, nHp, fc, sr);
    let hpNyq = sosFreqResponseMag(sosCheb, nHp, 0.5 * sr, sr);
    if (hpDc >= 1e-10) return 130 + (order as i32);
    if (abs(hpFc - edgeGain) >= 1e-10) return 140 + (order as i32);
    if (abs(hpNyq - edgeGain) >= 1e-10) return 150 + (order as i32);

    // Dense passband ripple sweep across [fc, fs/2]: strictly bounded by [edgeGain, 1.0].
    let hpMin = 10.0;
    let hpMax = 0.0;
    let span = 0.5 * sr - fc;
    for (let i: isize = 0; i <= sweepSteps; i += 1) {
      let f = fc + span * (i as f64) / (sweepSteps as f64);
      let m = sosFreqResponseMag(sosCheb, nHp, f, sr);
      if (m < edgeGain - 1e-9 || m > 1.0 + 1e-9) return 160 + (order as i32);
      if (m < hpMin) hpMin = m;
      if (m > hpMax) hpMax = m;
    }
    if (abs(hpMin - edgeGain) >= 1e-4) return 170 + (order as i32);
    if (abs(hpMax - 1.0) >= 1e-3) return 180 + (order as i32);

    // Steeper rolloff than same-order Butterworth below cutoff (orders >= 4 at 1.0 dB ripple).
    let nButHp = butterworthHighPassSos(order, sr, fc, sosBut, 4);
    if (nButHp != expectedSections) return 190 + (order as i32);
    if (order >= 4) {
      let chebHpStop = sosFreqResponseMag(sosCheb, nHp, 0.65 * fc, sr);
      let butHpStop = sosFreqResponseMag(sosBut, nButHp, 0.65 * fc, sr);
      if (chebHpStop >= butHpStop) return 200 + (order as i32);
    }

    // Steady-state sinusoid check at cutoff.
    let hpSimFc = steadyStateGain(sosCheb, state, nHp, sr, fc, 2048);
    if (abs(hpSimFc - edgeGain) >= 0.015) return 210 + (order as i32);
  }

  return 0;
}

export function test_chebyshev1_filters_no_alloc(): i32 {
  arenaInit(8);
  unsafe {
    let sosCheb = alloc(4 * 5 * 8) as f64*;
    let sosBut = alloc(4 * 5 * 8) as f64*;
    let state = alloc(4 * 2 * 8) as f64*;

    let m0 = arenaAllocatedBytes();
    let rc = runChebyshev1Kernel(sosCheb, sosBut, state);
    let m1 = arenaAllocatedBytes();
    if (rc != 0) return rc;
    if (m1 != m0) return 99;
  }
  return 0;
}
