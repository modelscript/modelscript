// SPDX-License-Identifier: AGPL-3.0-or-later
// Sparse Shift-Invert Modal Analysis Verification & 2500-DOF Scalability Suite.

import { host_print } from "../stage0/arena";
import { stdArenaInit } from "../std/alloc/arena";
import { ScratchPool, scratchPoolNew } from "../std/alloc/scratch-pool";
import { fabs, isFiniteF64, sqrtF64 } from "../std/math/elementary";
import { CsrMatrix } from "../std/math/sparse-matrix";
import { stdBufByte, stdBufDataPtr, stdBufI32, stdBufLen, stdBufNew, stdBufStr } from "../std/text/buf";
import {
  ModalAnalysisResult,
  ModalMode,
  modalAnalyzeMatrix,
  modalReduceStateMatrix,
} from "../std/domain/power/power-modal";
import {
  modalBuildSparseSchurMat,
  modalDenseToCsr,
  modalSparseShiftInvert,
  SparseModalResult,
} from "../std/domain/power/power-modal-sparse";

function getDenseMode(res: ptr<ModalAnalysisResult>, idx: i32): ptr<ModalMode> {
  return ((res.modes as usize) + ((idx as usize) * (sizeof(ModalMode) as usize))) as ptr<ModalMode>;
}

function printMetric(label: ptr<u8>, val: i32): void {
  let buf: usize = stdBufNew(128);
  stdBufStr(buf, label);
  stdBufI32(buf, val);
  stdBufByte(buf, 10);
  host_print(stdBufDataPtr(buf), stdBufLen(buf));
}

function testSmallCoupledParity(pool: ptr<ScratchPool>): i32 {
  let nX: i32 = 4;
  let nY: i32 = 4;

  let fx: ptr<f64> = pool.allocF64(nX * nX);
  let fy: ptr<f64> = pool.allocF64(nX * nY);
  let gx: ptr<f64> = pool.allocF64(nY * nX);
  let gy: ptr<f64> = pool.allocF64(nY * nY);
  for (let i: i32 = 0; i < 16; i += 1) {
    fx[i] = 0.0; fy[i] = 0.0; gx[i] = 0.0; gy[i] = 0.0;
  }

  // Coupled 2-area 4-state electromechanical dynamics
  fx[0 * 4 + 1] = 1.0;
  fx[1 * 4 + 0] = -18.0; fx[1 * 4 + 1] = -2.0; fx[1 * 4 + 2] = 14.0; fx[1 * 4 + 3] = 1.6;
  fx[2 * 4 + 3] = 1.0;
  fx[3 * 4 + 0] = 14.0;  fx[3 * 4 + 1] = 1.6;  fx[3 * 4 + 2] = -18.0; fx[3 * 4 + 3] = -2.0;

  // Algebraic coupling f_y, g_x, and coupled 4x4 network g_y
  fy[1 * 4 + 0] = 2.0;  fy[1 * 4 + 2] = -1.5;
  fy[3 * 4 + 1] = -1.5; fy[3 * 4 + 3] = 2.0;

  gx[0 * 4 + 0] = 1.0;  gx[1 * 4 + 0] = 0.5;
  gx[2 * 4 + 2] = 1.0;  gx[3 * 4 + 2] = -0.5;

  gy[0 * 4 + 0] = 4.0;  gy[0 * 4 + 1] = -1.0; gy[0 * 4 + 2] = -1.0;
  gy[1 * 4 + 0] = -1.0; gy[1 * 4 + 1] = 4.0;  gy[1 * 4 + 3] = -1.0;
  gy[2 * 4 + 0] = -1.0; gy[2 * 4 + 2] = 4.0;  gy[2 * 4 + 3] = -1.0;
  gy[3 * 4 + 1] = -1.0; gy[3 * 4 + 2] = -1.0; gy[3 * 4 + 3] = 4.0;

  // 1. Dense Schur reduction + dense QR reference
  let aRed: ptr<f64> = pool.allocF64(nX * nX);
  if (!modalReduceStateMatrix(pool, nX, nY, fx, fy, gx, gy, aRed)) return 10;
  let denseRes: ptr<ModalAnalysisResult> = modalAnalyzeMatrix(pool, aRed, nX);
  if ((denseRes as usize) == 0 || denseRes.nModes != 2) return 11;

  // 2. Sparse Shift-Invert Arnoldi around sigmaRe = -0.2
  let fxCsr: ptr<CsrMatrix> = modalDenseToCsr(pool, nX, nX, fx, 1.0e-14);
  let fyCsr: ptr<CsrMatrix> = modalDenseToCsr(pool, nX, nY, fy, 1.0e-14);
  let gxCsr: ptr<CsrMatrix> = modalDenseToCsr(pool, nY, nX, gx, 1.0e-14);
  let gyCsr: ptr<CsrMatrix> = modalDenseToCsr(pool, nY, nY, gy, 1.0e-14);

  let jAug: ptr<CsrMatrix> = modalBuildSparseSchurMat(pool, nX, nY, fxCsr, fyCsr, gxCsr, gyCsr, -0.2);
  if ((jAug as usize) == 0 || jAug.rows != 8 || jAug.cols != 8) return 19;

  // Also test nY == 0 (pure ODE CSR path) on aRed
  let aRedCsr: ptr<CsrMatrix> = modalDenseToCsr(pool, nX, nX, aRed, 1.0e-14);
  let odeRes: ptr<SparseModalResult> = modalSparseShiftInvert(
    pool, nX, 0, aRedCsr, 0 as ptr<CsrMatrix>, 0 as ptr<CsrMatrix>, 0 as ptr<CsrMatrix>, -0.2, 2, 4
  );
  if ((odeRes as usize) == 0 || odeRes.nStates != 4 || odeRes.nConverged != 2) return 20;
  if (fabs(odeRes.minDampingRatio - denseRes.minDampingRatio) >= 1.0e-5) return 21;

  let spRes: ptr<SparseModalResult> = modalSparseShiftInvert(
    pool, nX, nY, fxCsr, fyCsr, gxCsr, gyCsr, -0.2, 4, 4
  );
  if ((spRes as usize) == 0) return 12;
  if (spRes.nStates != 4 || spRes.nConverged != 2) return 13;

  // Verify every sparse mode matches a dense mode within < 1e-5
  for (let i: i32 = 0; i < spRes.nConverged; i += 1) {
    let sr: f64 = spRes.re[i];
    let si: f64 = spRes.im[i];
    let sf: f64 = spRes.freqHz[i];
    let sz: f64 = spRes.dampingRatio[i];
    let matched: bool = false;
    for (let j: i32 = 0; j < denseRes.nModes; j += 1) {
      let dm: ptr<ModalMode> = getDenseMode(denseRes, j);
      if (fabs(sr - dm.re) < 1.0e-5 &&
          fabs(si - dm.im) < 1.0e-5 &&
          fabs(sf - dm.freqHz) < 1.0e-5 &&
          fabs(sz - dm.dampingRatio) < 1.0e-5) {
        matched = true;
        break;
      }
    }
    if (!matched) return 14 + i;
  }

  if (fabs(spRes.minDampingRatio - denseRes.minDampingRatio) >= 1.0e-5) return 18;
  printMetric("small_nConverged=" as ptr<u8>, spRes.nConverged);
  printMetric("small_minDamp_1e5=" as ptr<u8>, (spRes.minDampingRatio * 1.0e5) as i32);
  return 0;
}

function makeCsr(
  pool: ptr<ScratchPool>,
  rows: i32,
  cols: i32,
  maxNnz: i32
): ptr<CsrMatrix> {
  let mp: usize = pool.allocBytes(sizeof(CsrMatrix) as i32);
  let m: CsrMatrix = (mp as CsrMatrix);
  m.rows = rows;
  m.cols = cols;
  m.nnz = 0;
  m.rowPtr = pool.allocI32(rows + 1) as usize;
  m.colIdx = pool.allocI32(maxNnz) as usize;
  m.valsPtr = pool.allocF64(maxNnz) as usize;
  return mp as ptr<CsrMatrix>;
}

function testLargeScale2500Dof(pool: ptr<ScratchPool>): i32 {
  // 250 machines (nX = 500 states) + 1000 buses (nY = 2000 algebraic vars) => dim = 2500
  let nMach: i32 = 250;
  let nBus: i32 = 1000;
  let nX: i32 = nMach * 2;
  let nY: i32 = nBus * 2;

  // Build fx (500 x 500, <= 4 nnz/row)
  let fx: ptr<CsrMatrix> = makeCsr(pool, nX, nX, nX * 5);
  let fxRp: ptr<i32> = fx.rowPtr as ptr<i32>;
  let fxCi: ptr<i32> = fx.colIdx as ptr<i32>;
  let fxVp: ptr<f64> = fx.valsPtr as ptr<f64>;
  let kFx: i32 = 0;
  for (let m: i32 = 0; m < nMach; m += 1) {
    let r0: i32 = 2 * m;
    fxRp[r0] = kFx;
    fxCi[kFx] = r0 + 1; fxVp[kFx] = 1.0; kFx += 1;

    let r1: i32 = 2 * m + 1;
    fxRp[r1] = kFx;
    let kLocal: f64 = 4.0 + 0.2 * ((m % 25) as f64);
    let dLocal: f64 = 0.4 + 0.04 * ((m % 10) as f64);
    let kCoup: f64 = 0.25;
    let diagDelta: f64 = -kLocal;
    if (m > 0) {
      diagDelta -= kCoup;
      fxCi[kFx] = 2 * (m - 1); fxVp[kFx] = kCoup; kFx += 1;
    }
    if (m + 1 < nMach) {
      diagDelta -= kCoup;
    }
    fxCi[kFx] = 2 * m;     fxVp[kFx] = diagDelta; kFx += 1;
    fxCi[kFx] = 2 * m + 1; fxVp[kFx] = -dLocal;   kFx += 1;
    if (m + 1 < nMach) {
      fxCi[kFx] = 2 * (m + 1); fxVp[kFx] = kCoup; kFx += 1;
    }
  }
  fxRp[nX] = kFx;
  fx.nnz = kFx;

  // Build fy (500 x 2000, 2 nnz on odd rows)
  let fy: ptr<CsrMatrix> = makeCsr(pool, nX, nY, nMach * 2 + 4);
  let fyRp: ptr<i32> = fy.rowPtr as ptr<i32>;
  let fyCi: ptr<i32> = fy.colIdx as ptr<i32>;
  let fyVp: ptr<f64> = fy.valsPtr as ptr<f64>;
  let kFy: i32 = 0;
  for (let m: i32 = 0; m < nMach; m += 1) {
    let r0: i32 = 2 * m;
    fyRp[r0] = kFy;
    let r1: i32 = 2 * m + 1;
    fyRp[r1] = kFy;
    let b: i32 = m * 4;
    fyCi[kFy] = 2 * b;     fyVp[kFy] = 0.35; kFy += 1;
    fyCi[kFy] = 2 * b + 1; fyVp[kFy] = 0.15; kFy += 1;
  }
  fyRp[nX] = kFy;
  fy.nnz = kFy;

  // Build gx (2000 x 500, 1 nnz on bus rows attached to machine m)
  let gx: ptr<CsrMatrix> = makeCsr(pool, nY, nX, nMach * 2 + 4);
  let gxRp: ptr<i32> = gx.rowPtr as ptr<i32>;
  let gxCi: ptr<i32> = gx.colIdx as ptr<i32>;
  let gxVp: ptr<f64> = gx.valsPtr as ptr<f64>;
  let kGx: i32 = 0;
  for (let b: i32 = 0; b < nBus; b += 1) {
    gxRp[2 * b] = kGx;
    if ((b % 4) == 0 && (b / 4) < nMach) {
      let m: i32 = b / 4;
      gxCi[kGx] = 2 * m; gxVp[kGx] = 0.45; kGx += 1;
    }
    gxRp[2 * b + 1] = kGx;
    if ((b % 4) == 0 && (b / 4) < nMach) {
      let m: i32 = b / 4;
      gxCi[kGx] = 2 * m; gxVp[kGx] = -0.25; kGx += 1;
    }
  }
  gxRp[nY] = kGx;
  gx.nnz = kGx;

  // Build gy (2000 x 2000 sparse tri-diagonal 2x2-block network)
  let gy: ptr<CsrMatrix> = makeCsr(pool, nY, nY, nBus * 12);
  let gyRp: ptr<i32> = gy.rowPtr as ptr<i32>;
  let gyCi: ptr<i32> = gy.colIdx as ptr<i32>;
  let gyVp: ptr<f64> = gy.valsPtr as ptr<f64>;
  let kGy: i32 = 0;
  for (let b: i32 = 0; b < nBus; b += 1) {
    // Row 2*b
    gyRp[2 * b] = kGy;
    if (b > 0) {
      gyCi[kGy] = 2 * (b - 1);     gyVp[kGy] = -0.8; kGy += 1;
      gyCi[kGy] = 2 * (b - 1) + 1; gyVp[kGy] = 0.1;  kGy += 1;
    }
    gyCi[kGy] = 2 * b;     gyVp[kGy] = 4.0;  kGy += 1;
    gyCi[kGy] = 2 * b + 1; gyVp[kGy] = -0.5; kGy += 1;
    if (b + 1 < nBus) {
      gyCi[kGy] = 2 * (b + 1);     gyVp[kGy] = -0.8; kGy += 1;
      gyCi[kGy] = 2 * (b + 1) + 1; gyVp[kGy] = 0.1;  kGy += 1;
    }

    // Row 2*b + 1
    gyRp[2 * b + 1] = kGy;
    if (b > 0) {
      gyCi[kGy] = 2 * (b - 1);     gyVp[kGy] = -0.1; kGy += 1;
      gyCi[kGy] = 2 * (b - 1) + 1; gyVp[kGy] = -0.8; kGy += 1;
    }
    gyCi[kGy] = 2 * b;     gyVp[kGy] = 0.5; kGy += 1;
    gyCi[kGy] = 2 * b + 1; gyVp[kGy] = 4.0; kGy += 1;
    if (b + 1 < nBus) {
      gyCi[kGy] = 2 * (b + 1);     gyVp[kGy] = -0.1; kGy += 1;
      gyCi[kGy] = 2 * (b + 1) + 1; gyVp[kGy] = -0.8; kGy += 1;
    }
  }
  gyRp[nY] = kGy;
  gy.nnz = kGy;

  let resBig: ptr<SparseModalResult> = modalSparseShiftInvert(
    pool, nX, nY, fx, fy, gx, gy, -0.2, 6, 24
  );
  if ((resBig as usize) == 0) return 30;
  if (resBig.nStates != 500 || resBig.nConverged < 1) return 31;
  if (!isFiniteF64(resBig.minDampingRatio) || resBig.minDampingRatio <= 0.0 || resBig.minDampingRatio >= 1.0) {
    return 32;
  }

  for (let i: i32 = 0; i < resBig.nConverged; i += 1) {
    let re: f64 = resBig.re[i];
    let im: f64 = resBig.im[i];
    let fq: f64 = resBig.freqHz[i];
    let dz: f64 = resBig.dampingRatio[i];
    if (!isFiniteF64(re) || !isFiniteF64(im) || !isFiniteF64(fq) || !isFiniteF64(dz)) return 33;
    if (re >= 0.0 || fq <= 0.1 || dz <= 0.0 || dz >= 1.0) return 34;
  }

  printMetric("large2500_nConverged=" as ptr<u8>, resBig.nConverged);
  printMetric("large2500_mode0_re_1e4=" as ptr<u8>, (resBig.re[0] * 1.0e4) as i32);
  printMetric("large2500_mode0_freq_mHz=" as ptr<u8>, (resBig.freqHz[0] * 1000.0) as i32);
  printMetric("large2500_minDamp_1e5=" as ptr<u8>, (resBig.minDampingRatio * 1.0e5) as i32);
  return 0;
}

export function main(): i32 {
  stdArenaInit(64);
  let pool: ptr<ScratchPool> = scratchPoolNew(16 * 1024 * 1024);

  let rc1: i32 = testSmallCoupledParity(pool);
  if (rc1 != 0) return rc1;

  let rc2: i32 = testLargeScale2500Dof(pool);
  if (rc2 != 0) return rc2;

  return 0;
}
