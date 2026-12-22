// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 10D: Zero-alloc Complex, DSP (windows, FIR convolution, BiquadFilter),
// and control (PidController, Kalman1D).
import { alloc, arenaAllocatedBytes, arenaInit } from "@modelscript/std/mem/arena";
import { PI, TAU, abs, cos, sin } from "@modelscript/std/core/math";
import { Complex } from "@modelscript/std/math/complex";
import {
  BiquadFilter,
  Kalman1D,
  PidController,
  blackmanWindow,
  convolve1D,
  hammingWindow,
  hannWindow,
} from "@modelscript/std/math/signal";

@effects(no_alloc)
function runComplexKernel(): i32 {
  let z0 = Complex.zero();
  if (z0.re != 0.0 || z0.im != 0.0) return 1;

  // Euler's identity: e^(i*pi) + 1 == 0 (within core/math trig Taylor precision ~6e-12)
  let iPi = Complex { re: 0.0, im: PI };
  let euler = iPi.exp().add(Complex { re: 1.0, im: 0.0 });
  if (euler.abs() >= 1e-10) return 2;

  // |3 + 4i| == 5 and normSq == 25
  let a = Complex { re: 3.0, im: 4.0 };
  if (abs(a.abs() - 5.0) >= 1e-12) return 3;
  if (abs(a.normSq() - 25.0) >= 1e-12) return 4;

  // Conjugate, sub, scale
  let c = a.conj();
  if (c.re != 3.0 || c.im != -4.0) return 5;
  let diff = a.sub(c);
  if (abs(diff.re) >= 1e-12 || abs(diff.im - 8.0) >= 1e-12) return 6;
  let sc = a.scale(2.0);
  if (sc.re != 6.0 || sc.im != 8.0) return 7;

  // mul / div inverse
  let b = Complex { re: -2.0, im: 5.0 };
  let prod = a.mul(b);
  let back = prod.div(b);
  if (back.sub(a).abs() >= 1e-12) return 8;

  // Overflow-safe Smith's formula division with huge magnitudes (1e200)
  let huge1 = Complex { re: 2e200, im: 4e200 };
  let huge2 = Complex { re: 1e200, im: 2e200 };
  let hugeQ = huge1.div(huge2);
  if (abs(hugeQ.re - 2.0) >= 1e-12 || abs(hugeQ.im) >= 1e-12) return 9;
  let hugeQ2 = Complex { re: 4e200, im: -2e200 }.div(Complex { re: 1e200, im: 2e200 });
  // (4-2i)/(1+2i) = (4-8i-2i-4)/5 = -2i
  if (abs(hugeQ2.re) >= 1e-12 || abs(hugeQ2.im + 2.0) >= 1e-12) return 10;

  // sqrt(-1) == i, sqrt(3 + 4i) == 2 + i
  let sqrtNeg1 = Complex { re: -1.0, im: 0.0 }.sqrt();
  if (abs(sqrtNeg1.re) >= 1e-12 || abs(sqrtNeg1.im - 1.0) >= 1e-12) return 11;
  let sqrtA = a.sqrt();
  if (abs(sqrtA.re - 2.0) >= 1e-12 || abs(sqrtA.im - 1.0) >= 1e-12) return 12;
  if (sqrtA.mul(sqrtA).sub(a).abs() >= 1e-12) return 13;

  // powInt: i^0=1, i^1=i, i^2=-1, i^3=-i, i^4=1, i^-1=-i, (1+i)^4=-4
  let unitI = Complex { re: 0.0, im: 1.0 };
  if (unitI.powInt(0).sub(Complex { re: 1.0, im: 0.0 }).abs() >= 1e-12) return 14;
  if (unitI.powInt(2).sub(Complex { re: -1.0, im: 0.0 }).abs() >= 1e-12) return 15;
  if (unitI.powInt(3).sub(Complex { re: 0.0, im: -1.0 }).abs() >= 1e-12) return 16;
  if (unitI.powInt(4).sub(Complex { re: 1.0, im: 0.0 }).abs() >= 1e-12) return 17;
  if (unitI.powInt(-1).sub(Complex { re: 0.0, im: -1.0 }).abs() >= 1e-12) return 18;
  let onePlusI = Complex { re: 1.0, im: 1.0 };
  if (onePlusI.powInt(4).sub(Complex { re: -4.0, im: 0.0 }).abs() >= 1e-12) return 19;

  // fromPolar & arg
  let pol = Complex.fromPolar(2.0, PI / 3.0);
  if (abs(pol.abs() - 2.0) >= 1e-12) return 20;
  if (abs(pol.arg() - PI / 3.0) >= 1e-12) return 21;
  if (abs(pol.re - 1.0) >= 1e-12) return 22;

  return 0;
}

export function test_complex_no_alloc(): i32 {
  arenaInit(4);
  let m0 = arenaAllocatedBytes();
  let rc = runComplexKernel();
  let m1 = arenaAllocatedBytes();
  if (rc != 0) return rc;
  if (m1 != m0) return 99;
  return 0;
}

@effects(no_alloc)
function runWindowsAndConvolveKernel(
  win: f64*,
  sig: f64*,
  kernel: f64*,
  out: f64*
): i32 {
  let n: isize = 5;

  // Hann: [0, 0.5, 1.0, 0.5, 0] (within core/math trig Taylor precision ~6e-12)
  hannWindow(win, n);
  unsafe {
    if (abs(win[0]) >= 1e-10 || abs(win[4]) >= 1e-10) return 1;
    if (abs(win[1] - 0.5) >= 1e-10 || abs(win[3] - 0.5) >= 1e-10) return 2;
    if (abs(win[2] - 1.0) >= 1e-10) return 3;
  }

  // Hamming: endpoints 0.08, midpoint 1.0, symmetric
  hammingWindow(win, n);
  unsafe {
    if (abs(win[0] - 0.08) >= 1e-10 || abs(win[4] - 0.08) >= 1e-10) return 4;
    if (abs(win[2] - 1.0) >= 1e-10) return 5;
    if (abs(win[1] - win[3]) >= 1e-10) return 6;
  }

  // Blackman: endpoints ~0, midpoint 1.0, symmetric
  blackmanWindow(win, n);
  unsafe {
    if (abs(win[0]) >= 1e-10 || abs(win[4]) >= 1e-10) return 7;
    if (abs(win[2] - 1.0) >= 1e-10) return 8;
    if (abs(win[1] - win[3]) >= 1e-10) return 9;
  }

  // Edge case n == 1
  hannWindow(win, 1);
  unsafe { if (win[0] != 1.0) return 10; }
  hammingWindow(win, 1);
  unsafe { if (win[0] != 1.0) return 11; }
  blackmanWindow(win, 1);
  unsafe { if (win[0] != 1.0) return 12; }

  // convolve1D([1, 2, 3], [0.5, 1.0, -0.5]) -> [0.5, 2.0, 3.0, 2.0, -1.5]
  unsafe {
    sig[0] = 1.0;
    sig[1] = 2.0;
    sig[2] = 3.0;
    kernel[0] = 0.5;
    kernel[1] = 1.0;
    kernel[2] = -0.5;
  }
  convolve1D(sig, 3, kernel, 3, out);
  unsafe {
    if (abs(out[0] - 0.5) >= 1e-12) return 13;
    if (abs(out[1] - 2.0) >= 1e-12) return 14;
    if (abs(out[2] - 3.0) >= 1e-12) return 15;
    if (abs(out[3] - 2.0) >= 1e-12) return 16;
    if (abs(out[4] + 1.5) >= 1e-12) return 17;
  }

  return 0;
}

export function test_windows_and_convolve_no_alloc(): i32 {
  arenaInit(4);
  unsafe {
    let win = alloc(8 * 8) as f64*;
    let sig = alloc(8 * 8) as f64*;
    let kernel = alloc(8 * 8) as f64*;
    let out = alloc(16 * 8) as f64*;

    let m0 = arenaAllocatedBytes();
    let rc = runWindowsAndConvolveKernel(win, sig, kernel, out);
    let m1 = arenaAllocatedBytes();
    if (rc != 0) return rc;
    if (m1 != m0) return 99;
  }
  return 0;
}

@effects(no_alloc)
function runBiquadKernel(
  lp: BiquadFilter,
  hp: BiquadFilter,
  bp: BiquadFilter,
  inBuf: f64*,
  outBuf: f64*,
  n: isize,
  sampleRate: f64
): i32 {
  // 1) Low-pass passes DC (gain ~ 1.0) and strongly attenuates Nyquist.
  lp.reset();
  let dcOut = 0.0;
  for (let i: isize = 0; i < 400; i += 1) {
    dcOut = lp.processSample(1.0);
  }
  if (abs(dcOut - 1.0) >= 1e-4) return 1;

  lp.reset();
  let lpNyqPeak = 0.0;
  for (let i: isize = 0; i < n; i += 1) {
    unsafe { inBuf[i] = 1.0 if ((i & 1) == 0) else -1.0; }
  }
  lp.processBlock(inBuf, outBuf, n);
  for (let i: isize = n - 64; i < n; i += 1) {
    unsafe {
      let v = abs(outBuf[i]);
      if (v > lpNyqPeak) lpNyqPeak = v;
    }
  }
  if (lpNyqPeak >= 1e-3) return 2;

  // 2) High-pass blocks DC and passes Nyquist (gain ~ 1.0).
  hp.reset();
  let hpDc = 0.0;
  for (let i: isize = 0; i < 400; i += 1) {
    hpDc = hp.processSample(1.0);
  }
  if (abs(hpDc) >= 1e-4) return 3;

  hp.reset();
  hp.processBlock(inBuf, outBuf, n);
  let hpNyqPeak = 0.0;
  for (let i: isize = n - 64; i < n; i += 1) {
    unsafe {
      let v = abs(outBuf[i]);
      if (v > hpNyqPeak) hpNyqPeak = v;
    }
  }
  if (abs(hpNyqPeak - 1.0) >= 0.05) return 4;

  // 3) Band-pass peaks at center frequency (1000 Hz) and attenuates far-off frequencies.
  bp.reset();
  let bpDc = 0.0;
  for (let i: isize = 0; i < 400; i += 1) {
    bpDc = bp.processSample(1.0);
  }
  if (abs(bpDc) >= 1e-3) return 5;

  bp.reset();
  let bpLowPeak = 0.0;
  for (let i: isize = 0; i < n; i += 1) {
    let x = sin(TAU * 100.0 * (i as f64) / sampleRate);
    let y = bp.processSample(x);
    if (i >= n - 128 && abs(y) > bpLowPeak) bpLowPeak = abs(y);
  }

  bp.reset();
  let bpCenterPeak = 0.0;
  for (let i: isize = 0; i < n; i += 1) {
    let x = sin(TAU * 1000.0 * (i as f64) / sampleRate);
    let y = bp.processSample(x);
    if (i >= n - 128 && abs(y) > bpCenterPeak) bpCenterPeak = abs(y);
  }

  bp.reset();
  let bpHighPeak = 0.0;
  for (let i: isize = 0; i < n; i += 1) {
    let x = sin(TAU * 3500.0 * (i as f64) / sampleRate);
    let y = bp.processSample(x);
    if (i >= n - 128 && abs(y) > bpHighPeak) bpHighPeak = abs(y);
  }

  if (abs(bpCenterPeak - 1.0) >= 0.05) return 6;
  if (bpLowPeak >= 0.15) return 7;
  if (bpHighPeak >= 0.15) return 8;
  if (!(bpCenterPeak > bpLowPeak * 5.0 && bpCenterPeak > bpHighPeak * 5.0)) return 9;

  return 0;
}

export function test_biquad_filter_no_alloc(): i32 {
  arenaInit(4);
  let sr = 8000.0;
  let lp = BiquadFilter.lowPass(sr, 400.0, 0.7071067811865476);
  let hp = BiquadFilter.highPass(sr, 400.0, 0.7071067811865476);
  let bp = BiquadFilter.bandPass(sr, 1000.0, 4.0);
  let n: isize = 512;
  unsafe {
    let inBuf = alloc((n as usize) * 8) as f64*;
    let outBuf = alloc((n as usize) * 8) as f64*;

    let m0 = arenaAllocatedBytes();
    let rc = runBiquadKernel(lp, hp, bp, inBuf, outBuf, n, sr);
    let m1 = arenaAllocatedBytes();
    if (rc != 0) return rc;
    if (m1 != m0) return 99;
  }
  return 0;
}

@effects(no_alloc)
function runPidKernel(pid: PidController, pidClamp: PidController): i32 {
  // 1) Closed-loop first-order plant: dy/dt = (-y + u) / tauPlant, tauPlant = 1.0
  pid.reset();
  let y = 0.0;
  let setpoint = 10.0;
  let dt = 0.01;
  for (let i: i32 = 0; i < 2500; i += 1) {
    let u = pid.step(setpoint, y, dt);
    if (u < -50.0 || u > 50.0) return 1;
    y = y + dt * (-y + u);
  }
  if (abs(y - setpoint) >= 1e-3) return 2;

  // 2) Anti-windup saturation check: output stays strictly in [-10, 10] and recovers quickly.
  pidClamp.reset();
  let integralBefore = 0.0;
  for (let i: i32 = 0; i < 50; i += 1) {
    let u = pidClamp.step(100.0, 0.0, 0.05);
    if (u < -10.0 || u > 10.0) return 3;
    if (i == 5) integralBefore = pidClamp.integral;
  }
  // Integral must not have wound up while saturated high with positive error.
  if (pidClamp.integral > integralBefore + 1e-12) return 4;

  // Opposite-direction step should immediately pull output negative/downward without long lag.
  let uNeg = pidClamp.step(-100.0, 0.0, 0.05);
  if (uNeg < -10.0 || uNeg > 10.0) return 5;
  if (uNeg >= 0.0) return 6;

  return 0;
}

export function test_pid_controller_no_alloc(): i32 {
  arenaInit(4);
  let pid = new PidController(4.0, 2.0, 0.2, -50.0, 50.0, 0.05);
  let pidClamp = new PidController(2.0, 5.0, 0.1, -10.0, 10.0, 0.05);

  let m0 = arenaAllocatedBytes();
  let rc = runPidKernel(pid, pidClamp);
  let m1 = arenaAllocatedBytes();
  if (rc != 0) return rc;
  if (m1 != m0) return 99;
  return 0;
}

@effects(no_alloc)
function runKalmanKernel(kf: Kalman1D): i32 {
  let truth = 25.0;
  let prevP = kf.p;
  for (let i: i32 = 0; i < 80; i += 1) {
    // Deterministic zero-mean alternating noise around 25.0.
    let noise = 1.5 if ((i & 1) == 0) else -1.5;
    let z = truth + noise;
    kf.predict(0.0);
    kf.update(z);
    if (!(kf.p < prevP)) return 1;
    prevP = kf.p;
  }
  if (abs(kf.x - truth) >= 0.2) return 2;
  return 0;
}

export function test_kalman_1d_no_alloc(): i32 {
  arenaInit(4);
  let kf = new Kalman1D(0.0, 100.0, 0.0, 4.0);

  let m0 = arenaAllocatedBytes();
  let rc = runKalmanKernel(kf);
  let m1 = arenaAllocatedBytes();
  if (rc != 0) return rc;
  if (m1 != m0) return 99;
  return 0;
}
