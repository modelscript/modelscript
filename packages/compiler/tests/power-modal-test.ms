// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 3 Small-Signal Modal & Eigenvalue Stability Verification Suite

import { stdArenaInit } from "../std/alloc/arena";
import { ScratchPool, scratchPoolNew } from "../std/alloc/scratch-pool";
import { fabs, MATH_TWO_PI, sqrtF64 } from "../std/math/elementary";
import {
  ModalAnalysisResult,
  ModalMode,
  modalAnalyzeMatrix,
  modalComputeEigenvalues,
  modalReduceStateMatrix,
} from "../std/domain/power/power-modal";

function getMode(res: ptr<ModalAnalysisResult>, idx: i32): ptr<ModalMode> {
  return ((res.modes as usize) + ((idx as usize) * (sizeof(ModalMode) as usize))) as ptr<ModalMode>;
}

export function main(): i32 {
  stdArenaInit(32);
  let pool: ptr<ScratchPool> = scratchPoolNew(256 * 1024);

  // --------------------------------------------------------------------------
  // 1. 2x2 Damped Oscillator: [-0.5, 3.0; -3.0, -0.5] -> re = -0.5, im = +/-3.0
  // --------------------------------------------------------------------------
  let a2: ptr<f64> = pool.allocF64(4);
  a2[0] = -0.5; a2[1] = 3.0;
  a2[2] = -3.0; a2[3] = -0.5;

  let re2: ptr<f64> = pool.allocF64(2);
  let im2: ptr<f64> = pool.allocF64(2);
  let c2: i32 = modalComputeEigenvalues(pool, a2, 2, re2, im2);
  if (c2 != 2) return 1;
  if (fabs(re2[0] + 0.5) > 1.0e-10 || fabs(re2[1] + 0.5) > 1.0e-10) return 2;
  if (fabs(fabs(im2[0]) - 3.0) > 1.0e-10 || fabs(fabs(im2[1]) - 3.0) > 1.0e-10) return 3;
  if (fabs(im2[0] + im2[1]) > 1.0e-10) return 4;

  let res2: ptr<ModalAnalysisResult> = modalAnalyzeMatrix(pool, a2, 2);
  if ((res2 as usize) == 0) return 5;
  if (res2.nStates != 2 || res2.nModes != 1 || res2.unstableCount != 0) return 6;

  let m2: ptr<ModalMode> = getMode(res2, 0);
  let expFreq2: f64 = 3.0 / MATH_TWO_PI;
  let expZeta2: f64 = 0.5 / sqrtF64(0.25 + 9.0);
  if (fabs(m2.re + 0.5) > 1.0e-10 || fabs(m2.im - 3.0) > 1.0e-10) return 7;
  if (fabs(m2.freqHz - expFreq2) > 1.0e-10) return 8;
  if (fabs(m2.dampingRatio - expZeta2) > 1.0e-10) return 9;
  if (fabs(res2.minDampingRatio - expZeta2) > 1.0e-10) return 10;

  let colSum2: f64 = res2.participation[0] + res2.participation[1];
  if (fabs(colSum2 - 1.0) > 1.0e-6) return 11;
  if (fabs(res2.participation[0] - 0.5) > 1.0e-6 || fabs(res2.participation[1] - 0.5) > 1.0e-6) return 12;

  // --------------------------------------------------------------------------
  // 2. 4x4 Coupled 2-Area System (Inter-Area + Local Oscillatory Modes)
  //    k0 = 4, d0 = 0.4 => Mode 0: -0.2 +/- j*sqrt(3.96), zeta = 0.10
  //    kc = 16, dc = 1.6 => Mode 1: -1.8 +/- j*sqrt(32.76), zeta = 0.30
  // --------------------------------------------------------------------------
  let a4: ptr<f64> = pool.allocF64(16);
  // Row 0: d(delta1)/dt = omega1
  a4[0] = 0.0;   a4[1] = 1.0;   a4[2] = 0.0;   a4[3] = 0.0;
  // Row 1: d(omega1)/dt = -20*delta1 - 2*omega1 + 16*delta2 + 1.6*omega2
  a4[4] = -20.0; a4[5] = -2.0;  a4[6] = 16.0;  a4[7] = 1.6;
  // Row 2: d(delta2)/dt = omega2
  a4[8] = 0.0;   a4[9] = 0.0;   a4[10] = 0.0;  a4[11] = 1.0;
  // Row 3: d(omega2)/dt = 16*delta1 + 1.6*omega1 - 20*delta2 - 2*omega2
  a4[12] = 16.0; a4[13] = 1.6;  a4[14] = -20.0; a4[15] = -2.0;

  let res4: ptr<ModalAnalysisResult> = modalAnalyzeMatrix(pool, a4, 4);
  if ((res4 as usize) == 0) return 20;
  if (res4.nStates != 4 || res4.nModes != 2 || res4.unstableCount != 0) return 21;

  let m4a: ptr<ModalMode> = getMode(res4, 0);
  let m4b: ptr<ModalMode> = getMode(res4, 1);

  let expImA: f64 = sqrtF64(3.96);
  let expImB: f64 = sqrtF64(32.76);
  if (fabs(m4a.re + 0.2) > 1.0e-8 || fabs(m4a.im - expImA) > 1.0e-8) return 22;
  if (fabs(m4a.dampingRatio - 0.10) > 1.0e-8) return 23;
  if (fabs(m4a.freqHz - (expImA / MATH_TWO_PI)) > 1.0e-8) return 24;

  if (fabs(m4b.re + 1.8) > 1.0e-8 || fabs(m4b.im - expImB) > 1.0e-8) return 25;
  if (fabs(m4b.dampingRatio - 0.30) > 1.0e-8) return 26;
  if (fabs(m4b.freqHz - (expImB / MATH_TWO_PI)) > 1.0e-8) return 27;

  if (fabs(m4a.dampingRatio - m4b.dampingRatio) < 0.15) return 28;
  if (fabs(res4.minDampingRatio - 0.10) > 1.0e-8) return 29;

  for (let i: i32 = 0; i < res4.nModes; i += 1) {
    let colSum: f64 = 0.0;
    for (let k: i32 = 0; k < res4.nStates; k += 1) {
      let p: f64 = res4.participation[k * res4.nModes + i];
      if (p < 0.0 || p > 1.0) return 30;
      colSum += p;
    }
    if (fabs(colSum - 1.0) > 1.0e-6) return 31;
  }

  // --------------------------------------------------------------------------
  // 3. Schur-Complement Reduction: A = f_x - f_y * g_y^-1 * g_x (nX=3, nY=2)
  // --------------------------------------------------------------------------
  let fx: ptr<f64> = pool.allocF64(9);
  fx[0] = -1.0; fx[1] = 2.0;  fx[2] = 0.0;
  fx[3] = -2.0; fx[4] = -1.0; fx[5] = 1.0;
  fx[6] = 0.0;  fx[7] = 0.0;  fx[8] = -4.0;

  let fy: ptr<f64> = pool.allocF64(6);
  fy[0] = 1.0; fy[1] = 0.0;
  fy[2] = 0.5; fy[3] = 1.0;
  fy[4] = 0.0; fy[5] = 2.0;

  let gx: ptr<f64> = pool.allocF64(6);
  gx[0] = 1.0; gx[1] = 0.0; gx[2] = 0.5;
  gx[3] = 0.0; gx[4] = 2.0; gx[5] = 1.0;

  let gy: ptr<f64> = pool.allocF64(4);
  gy[0] = 2.0; gy[1] = 1.0;
  gy[2] = 1.0; gy[3] = 3.0;

  let aRed: ptr<f64> = pool.allocF64(9);
  if (!modalReduceStateMatrix(pool, 3, 2, fx, fy, gx, gy, aRed)) return 40;

  // Expected exact A_red = [-1.6, 2.4, -0.1; -2.1, -1.6, 0.65; 0.4, -1.6, -4.6]
  if (fabs(aRed[0] + 1.6) > 1.0e-12 || fabs(aRed[1] - 2.4) > 1.0e-12 || fabs(aRed[2] + 0.1) > 1.0e-12) return 41;
  if (fabs(aRed[3] + 2.1) > 1.0e-12 || fabs(aRed[4] + 1.6) > 1.0e-12 || fabs(aRed[5] - 0.65) > 1.0e-12) return 42;
  if (fabs(aRed[6] - 0.4) > 1.0e-12 || fabs(aRed[7] + 1.6) > 1.0e-12 || fabs(aRed[8] + 4.6) > 1.0e-12) return 43;

  let resRed: ptr<ModalAnalysisResult> = modalAnalyzeMatrix(pool, aRed, 3);
  if ((resRed as usize) == 0) return 44;
  if (resRed.nStates != 3 || resRed.nModes != 2 || resRed.unstableCount != 0) return 45;

  // Verify trace invariant: sum of eigenvalues (2*re for complex pairs, re for real) == -7.8
  let eigSumRe: f64 = 0.0;
  for (let i: i32 = 0; i < resRed.nModes; i += 1) {
    let mp: ptr<ModalMode> = getMode(resRed, i);
    eigSumRe += (2.0 * mp.re) if (mp.im > 1.0e-8) else mp.re;

    if (mp.dominantState < 0 || mp.dominantState >= 3) return 46;
    let colSum: f64 = 0.0;
    for (let k: i32 = 0; k < resRed.nStates; k += 1) {
      let p: f64 = resRed.participation[k * resRed.nModes + i];
      if (p < 0.0 || p > 1.0) return 47;
      colSum += p;
    }
    if (fabs(colSum - 1.0) > 1.0e-6) return 48;
    let domP: f64 = resRed.participation[mp.dominantState * resRed.nModes + i];
    if (fabs(domP - mp.maxParticipation) > 1.0e-12) return 49;
  }
  if (fabs(eigSumRe + 7.8) > 1.0e-8) return 50;

  // --------------------------------------------------------------------------
  // 4. Edge Cases: Unstable Mode, nY == 0 Reduction, and n == 1 Eigenvalue
  // --------------------------------------------------------------------------
  let aUnst: ptr<f64> = pool.allocF64(4);
  aUnst[0] = 0.2;  aUnst[1] = 2.0;
  aUnst[2] = -2.0; aUnst[3] = 0.2;
  let resUnst: ptr<ModalAnalysisResult> = modalAnalyzeMatrix(pool, aUnst, 2);
  if ((resUnst as usize) == 0) return 60;
  if (resUnst.unstableCount != 1 || resUnst.minDampingRatio >= 0.0) return 61;

  let aNoAlg: ptr<f64> = pool.allocF64(4);
  if (!modalReduceStateMatrix(pool, 2, 0, aUnst, 0 as ptr<f64>, 0 as ptr<f64>, 0 as ptr<f64>, aNoAlg)) return 62;
  if (fabs(aNoAlg[0] - 0.2) > 1.0e-12 || fabs(aNoAlg[1] - 2.0) > 1.0e-12) return 63;

  let re1: ptr<f64> = pool.allocF64(1);
  let im1: ptr<f64> = pool.allocF64(1);
  let a1: ptr<f64> = pool.allocF64(1);
  a1[0] = -3.25;
  if (modalComputeEigenvalues(pool, a1, 1, re1, im1) != 1) return 64;
  if (fabs(re1[0] + 3.25) > 1.0e-12 || im1[0] != 0.0) return 65;

  // --------------------------------------------------------------------------
  // 5. Dense 6x6 Similarity-Transformed System (Mixed Oscillatory + Real)
  //    B has blocks [-0.3,4;-4,-0.3], [-1.2,8;-8,-1.2], [-2.5,0;1,-5.0]
  //    T = I + v * w^T with w^T v = 0 => T^-1 = I - v * w^T; A = T * B * T^-1
  // --------------------------------------------------------------------------
  let b6: ptr<f64> = pool.allocF64(36);
  for (let i: i32 = 0; i < 36; i += 1) b6[i] = 0.0;
  b6[0 * 6 + 0] = -0.3; b6[0 * 6 + 1] = 4.0;
  b6[1 * 6 + 0] = -4.0; b6[1 * 6 + 1] = -0.3;
  b6[2 * 6 + 2] = -1.2; b6[2 * 6 + 3] = 8.0;
  b6[3 * 6 + 2] = -8.0; b6[3 * 6 + 3] = -1.2;
  b6[4 * 6 + 4] = -2.5;
  b6[5 * 6 + 4] = 1.0;  b6[5 * 6 + 5] = -5.0;

  let vVec: ptr<f64> = pool.allocF64(6);
  let wVec: ptr<f64> = pool.allocF64(6);
  vVec[0] = 1.0; vVec[1] = 0.0; vVec[2] = -1.0; vVec[3] = 0.5; vVec[4] = 0.0; vVec[5] = -0.5;
  wVec[0] = 0.0; wVec[1] = 1.0; wVec[2] = 0.0;  wVec[3] = 1.0; wVec[4] = 0.0; wVec[5] = 1.0;

  let tMat: ptr<f64> = pool.allocF64(36);
  let tInv: ptr<f64> = pool.allocF64(36);
  let tb6: ptr<f64> = pool.allocF64(36);
  let a6: ptr<f64> = pool.allocF64(36);
  for (let i: i32 = 0; i < 6; i += 1) {
    for (let j: i32 = 0; j < 6; j += 1) {
      let idVal: f64 = 1.0 if i == j else 0.0;
      tMat[i * 6 + j] = idVal + vVec[i] * wVec[j];
      tInv[i * 6 + j] = idVal - vVec[i] * wVec[j];
    }
  }
  for (let i: i32 = 0; i < 6; i += 1) {
    for (let j: i32 = 0; j < 6; j += 1) {
      let acc: f64 = 0.0;
      for (let k: i32 = 0; k < 6; k += 1) acc += tMat[i * 6 + k] * b6[k * 6 + j];
      tb6[i * 6 + j] = acc;
    }
  }
  for (let i: i32 = 0; i < 6; i += 1) {
    for (let j: i32 = 0; j < 6; j += 1) {
      let acc: f64 = 0.0;
      for (let k: i32 = 0; k < 6; k += 1) acc += tb6[i * 6 + k] * tInv[k * 6 + j];
      a6[i * 6 + j] = acc;
    }
  }

  let res6: ptr<ModalAnalysisResult> = modalAnalyzeMatrix(pool, a6, 6);
  if ((res6 as usize) == 0) return 70;
  if (res6.nStates != 6 || res6.nModes != 4 || res6.unstableCount != 0) return 71;

  // Sorted descending by re: -0.3 +/- 4j, -1.2 +/- 8j, -2.5, -5.0
  let m60: ptr<ModalMode> = getMode(res6, 0);
  let m61: ptr<ModalMode> = getMode(res6, 1);
  let m62: ptr<ModalMode> = getMode(res6, 2);
  let m63: ptr<ModalMode> = getMode(res6, 3);
  if (fabs(m60.re + 0.3) > 1.0e-8 || fabs(m60.im - 4.0) > 1.0e-8) return 72;
  if (fabs(m61.re + 1.2) > 1.0e-8 || fabs(m61.im - 8.0) > 1.0e-8) return 73;
  if (fabs(m62.re + 2.5) > 1.0e-8 || fabs(m62.im) > 1.0e-8) return 74;
  if (fabs(m63.re + 5.0) > 1.0e-8 || fabs(m63.im) > 1.0e-8) return 75;

  for (let i: i32 = 0; i < res6.nModes; i += 1) {
    let colSum: f64 = 0.0;
    for (let k: i32 = 0; k < res6.nStates; k += 1) {
      colSum += res6.participation[k * res6.nModes + i];
    }
    if (fabs(colSum - 1.0) > 1.0e-6) return 76;
  }

  return 0;
}
