// SPDX-License-Identifier: AGPL-3.0-or-later
// Digital Twin State Estimation: Unscented Kalman Filter (UKF) & Moving Horizon Estimation (MHE).
// Wired onto `core/math`, `mem/arena`, `math/dense`, `math/numeric`, and `math/uq-ext`.

import { sqrt } from "../../core/math";
import { alloc, scratchAlloc, scratchMark, scratchReset } from "../../mem/arena";
import { choleskyDecompose } from "../../math/dense";
import { luSolveInPlace } from "../../math/numeric";
import { ukfPredict, ukfUpdate } from "../../math/uq-ext";

export enum TwinFilterMode {
  UnscentedKalman = 0,
  MovingHorizon = 1,
}

export enum TwinStatus {
  Ok = 0,
  InvalidDimension = 1,
  CholeskyFailed = 2,
  LuFailed = 3,
}

export class UkfState {
  n: i32;
  m: i32;
  xPtr: f64*;
  pPtr: f64*;
  qPtr: f64*;
  rPtr: f64*;
  sigmaPtr: f64*;
  wmPtr: f64*;
  wcPtr: f64*;
  lambda: f64;
}

export class DigitalTwin {
  mode: TwinFilterMode;
  lastStatus: TwinStatus;
  ukf: UkfState;

  static create(
    mode: TwinFilterMode,
    n: i32,
    m: i32,
    alpha: f64,
    beta: f64,
    kappa: f64
  ): DigitalTwin {
    let dt: DigitalTwin = 0 as DigitalTwin;
    unsafe {
      dt = alloc(sizeof(DigitalTwin)) as DigitalTwin;
      dt.mode = mode;
      dt.lastStatus = TwinStatus.Ok if (n > 0 && m > 0) else TwinStatus.InvalidDimension;
      let dimN: i32 = n if n > 0 else 1;
      let dimM: i32 = m if m > 0 else 1;
      dt.ukf = ukfNew(dimN, dimM, alpha, beta, kappa) as UkfState;
    }
    return dt;
  }

  reset(): void {
    unsafe {
      let u: UkfState = this.ukf;
      let n: i32 = u.n;
      let m: i32 = u.m;
      for (let i: i32 = 0; i < n; i += 1) u.xPtr[i] = 0.0;
      for (let i: i32 = 0; i < n * n; i += 1) u.pPtr[i] = 0.0;
      for (let i: i32 = 0; i < n; i += 1) u.pPtr[i * n + i] = 1.0;
      for (let i: i32 = 0; i < m * m; i += 1) u.rPtr[i] = 0.0;
      for (let i: i32 = 0; i < m; i += 1) u.rPtr[i * m + i] = 1.0e-2;
    }
    this.lastStatus = TwinStatus.Ok;
  }

  stateDim(): i32 {
    return this.ukf.n;
  }

  measDim(): i32 {
    return this.ukf.m;
  }

  state(): f64* {
    return this.ukf.xPtr;
  }

  covariance(): f64* {
    return this.ukf.pPtr;
  }

  sigmas(): f64* {
    return this.ukf.sigmaPtr;
  }

  setProcessNoise(qDiag: f64): void {
    unsafe {
      let n: i32 = this.ukf.n;
      for (let i: i32 = 0; i < n * n; i += 1) this.ukf.qPtr[i] = 0.0;
      for (let i: i32 = 0; i < n; i += 1) this.ukf.qPtr[i * n + i] = qDiag;
    }
  }

  setMeasNoise(rDiag: f64): void {
    unsafe {
      let m: i32 = this.ukf.m;
      for (let i: i32 = 0; i < m * m; i += 1) this.ukf.rPtr[i] = 0.0;
      for (let i: i32 = 0; i < m; i += 1) this.ukf.rPtr[i * m + i] = rDiag;
    }
  }

  generateSigmas(): TwinStatus {
    let ok: bool = ukfGenerateSigmas(this.ukf as usize);
    this.lastStatus = TwinStatus.Ok if ok else TwinStatus.CholeskyFailed;
    return this.lastStatus;
  }

  measurementUpdate(xSig: f64*, ySig: f64*, yMeas: f64*): TwinStatus {
    let ok: bool = ukfMeasurementUpdate(this.ukf as usize, xSig, ySig, yMeas);
    this.lastStatus = TwinStatus.Ok if ok else TwinStatus.LuFailed;
    return this.lastStatus;
  }

  // Delegates nonlinear state propagation directly to `math/uq-ext::ukfPredict`.
  predictWithModel(
    f: (f64*, f64*, usize) => void,
    ctx: usize,
    alpha: f64,
    beta: f64,
    kappa: f64
  ): TwinStatus {
    let u: UkfState = this.ukf;
    let ok: bool = ukfPredict(f, ctx, u.xPtr, u.pPtr, u.qPtr, u.n as isize, alpha, beta, kappa);
    this.lastStatus = TwinStatus.Ok if ok else TwinStatus.CholeskyFailed;
    return this.lastStatus;
  }

  // Delegates nonlinear measurement update directly to `math/uq-ext::ukfUpdate`.
  updateWithModel(
    h: (f64*, f64*, usize) => void,
    ctx: usize,
    z: f64*,
    alpha: f64,
    beta: f64,
    kappa: f64
  ): TwinStatus {
    let u: UkfState = this.ukf;
    let ok: bool = ukfUpdate(h, ctx, u.xPtr, u.pPtr, z, u.rPtr, u.n as isize, u.m as isize, alpha, beta, kappa);
    this.lastStatus = TwinStatus.Ok if ok else TwinStatus.LuFailed;
    return this.lastStatus;
  }

  status(): TwinStatus {
    return this.lastStatus;
  }
}

export function ukfNew(n: i32, m: i32, alpha: f64, beta: f64, kappa: f64): usize {
  let dimN: i32 = n if n > 0 else 1;
  let dimM: i32 = m if m > 0 else 1;
  let nSig: i32 = 2 * dimN + 1;
  unsafe {
    let up: usize = alloc(sizeof(UkfState));
    let u: UkfState = up as UkfState;
    u.n = dimN;
    u.m = dimM;
    u.xPtr = alloc((dimN as usize) * 8usize) as f64*;
    u.pPtr = alloc(((dimN * dimN) as usize) * 8usize) as f64*;
    u.qPtr = alloc(((dimN * dimN) as usize) * 8usize) as f64*;
    u.rPtr = alloc(((dimM * dimM) as usize) * 8usize) as f64*;
    u.sigmaPtr = alloc(((nSig * dimN) as usize) * 8usize) as f64*;
    u.wmPtr = alloc((nSig as usize) * 8usize) as f64*;
    u.wcPtr = alloc((nSig as usize) * 8usize) as f64*;

    let nf: f64 = dimN as f64;
    u.lambda = alpha * alpha * (nf + kappa) - nf;
    let denom: f64 = nf + u.lambda;
    u.wmPtr[0] = u.lambda / denom;
    u.wcPtr[0] = u.wmPtr[0] + (1.0 - alpha * alpha + beta);
    let w: f64 = 0.5 / denom;
    for (let i: i32 = 1; i < nSig; i += 1) {
      u.wmPtr[i] = w;
      u.wcPtr[i] = w;
    }
    for (let i: i32 = 0; i < dimN; i += 1) {
      u.pPtr[i * dimN + i] = 1.0;
      u.qPtr[i * dimN + i] = 1.0e-4;
    }
    for (let i: i32 = 0; i < dimM; i += 1) {
      u.rPtr[i * dimM + i] = 1.0e-2;
    }
    return up;
  }
}

@alloc(ManualScratch)
export function ukfGenerateSigmas(up: usize): bool {
  if (up == 0) return false;
  let savedPos: usize = scratchMark();
  let ok: bool = false;
  unsafe {
    let u: UkfState = up as UkfState;
    let n: i32 = u.n;
    let scaleVal: f64 = (n as f64) + u.lambda;
    if (scaleVal > 0.0) {
      let scale: f64 = sqrt(scaleVal);
      let lMat: f64* = scratchAlloc(((n * n) as usize) * 8usize) as f64*;
      if (choleskyDecompose(u.pPtr, lMat, n as isize)) {
        for (let i: i32 = 0; i < n; i += 1) u.sigmaPtr[i] = u.xPtr[i];
        for (let c: i32 = 0; c < n; c += 1) {
          let pOff: i32 = (1 + c) * n;
          let mOff: i32 = (1 + n + c) * n;
          for (let r: i32 = 0; r < n; r += 1) {
            let d: f64 = scale * lMat[r * n + c];
            u.sigmaPtr[pOff + r] = u.xPtr[r] + d;
            u.sigmaPtr[mOff + r] = u.xPtr[r] - d;
          }
        }
        ok = true;
      }
    }
  }
  scratchReset(savedPos);
  return ok;
}

// Updates state & covariance from propagated state sigmas X_sig ((2n+1)*n) and measurement sigmas Y_sig ((2n+1)*m).
@alloc(ManualScratch)
export function ukfMeasurementUpdate(up: usize, xSig: f64*, ySig: f64*, yMeas: f64*): bool {
  if (up == 0) return false;
  let savedPos: usize = scratchMark();
  let ok: bool = false;
  unsafe {
    let u: UkfState = up as UkfState;
    let n: i32 = u.n;
    let m: i32 = u.m;
    let nSig: i32 = 2 * n + 1;

    let xMean: f64* = scratchAlloc((n as usize) * 8usize) as f64*;
    let yMean: f64* = scratchAlloc((m as usize) * 8usize) as f64*;
    let pXx: f64* = scratchAlloc(((n * n) as usize) * 8usize) as f64*;
    let pYy: f64* = scratchAlloc(((m * m) as usize) * 8usize) as f64*;
    let pXy: f64* = scratchAlloc(((n * m) as usize) * 8usize) as f64*;

    for (let i: i32 = 0; i < n; i += 1) xMean[i] = 0.0;
    for (let j: i32 = 0; j < m; j += 1) yMean[j] = 0.0;
    for (let i: i32 = 0; i < n * m; i += 1) pXy[i] = 0.0;

    for (let k: i32 = 0; k < nSig; k += 1) {
      let w: f64 = u.wmPtr[k];
      for (let i: i32 = 0; i < n; i += 1) xMean[i] += w * xSig[k * n + i];
      for (let j: i32 = 0; j < m; j += 1) yMean[j] += w * ySig[k * m + j];
    }

    for (let i: i32 = 0; i < n * n; i += 1) pXx[i] = u.qPtr[i];
    for (let i: i32 = 0; i < m * m; i += 1) pYy[i] = u.rPtr[i];

    for (let k: i32 = 0; k < nSig; k += 1) {
      let w: f64 = u.wcPtr[k];
      for (let i: i32 = 0; i < n; i += 1) {
        let dxi: f64 = xSig[k * n + i] - xMean[i];
        for (let i2: i32 = 0; i2 < n; i2 += 1) {
          pXx[i * n + i2] += w * dxi * (xSig[k * n + i2] - xMean[i2]);
        }
        for (let j: i32 = 0; j < m; j += 1) {
          pXy[i * m + j] += w * dxi * (ySig[k * m + j] - yMean[j]);
        }
      }
      for (let j: i32 = 0; j < m; j += 1) {
        let dyj: f64 = ySig[k * m + j] - yMean[j];
        for (let j2: i32 = 0; j2 < m; j2 += 1) {
          pYy[j * m + j2] += w * dyj * (ySig[k * m + j2] - yMean[j2]);
        }
      }
    }

    // Solve Pyy * K^T = Pxy^T -> K (n x m) via `math/numeric::luSolveInPlace`
    let rhs: f64* = scratchAlloc((m as usize) * 8usize) as f64*;
    let sol: f64* = scratchAlloc((m as usize) * 8usize) as f64*;
    let kGain: f64* = scratchAlloc(((n * m) as usize) * 8usize) as f64*;
    let pYyCopy: f64* = scratchAlloc(((m * m) as usize) * 8usize) as f64*;

    let solvedAll: bool = true;
    for (let i: i32 = 0; i < n; i += 1) {
      for (let idx: i32 = 0; idx < m * m; idx += 1) pYyCopy[idx] = pYy[idx];
      for (let j: i32 = 0; j < m; j += 1) rhs[j] = pXy[i * m + j];
      if (!luSolveInPlace(pYyCopy, rhs, sol, m as isize)) {
        solvedAll = false;
        break;
      }
      for (let j: i32 = 0; j < m; j += 1) kGain[i * m + j] = sol[j];
    }

    if (solvedAll) {
      for (let i: i32 = 0; i < n; i += 1) {
        let corr: f64 = 0.0;
        for (let j: i32 = 0; j < m; j += 1) {
          corr += kGain[i * m + j] * (yMeas[j] - yMean[j]);
        }
        u.xPtr[i] = xMean[i] + corr;
      }
      for (let i: i32 = 0; i < n; i += 1) {
        for (let i2: i32 = 0; i2 < n; i2 += 1) {
          let sub: f64 = 0.0;
          for (let j: i32 = 0; j < m; j += 1) {
            for (let j2: i32 = 0; j2 < m; j2 += 1) {
              sub += kGain[i * m + j] * pYy[j * m + j2] * kGain[i2 * m + j2];
            }
          }
          u.pPtr[i * n + i2] = pXx[i * n + i2] - sub;
        }
      }
      ok = true;
    }
  }
  scratchReset(savedPos);
  return ok;
}
