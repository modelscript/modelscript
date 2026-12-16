// SPDX-License-Identifier: AGPL-3.0-or-later
// Digital Twin State Estimation: Unscented Kalman Filter (UKF) & Moving Horizon Estimation (MHE).

import { stdAlloc } from "../alloc/arena";
import { choleskyFactorF64, luFactorF64, luSolveF64 } from "../linalg/linalg";
import { sqrtF64 } from "../math/elementary";

export enum TwinFilterMode {
  UnscentedKalman = 0,
  MovingHorizon = 1
}

export enum TwinStatus {
  Ok = 0,
  InvalidDimension = 1,
  CholeskyFailed = 2,
  LuFailed = 3
}

export struct DigitalTwin {
  mode: TwinFilterMode;
  lastStatus: TwinStatus;
  ukf: ptr<UkfState>;

  fn create(
    mode: TwinFilterMode,
    n: i32,
    m: i32,
    alpha: f64,
    beta: f64,
    kappa: f64
  ): ptr<DigitalTwin> {
    let dt: ptr<DigitalTwin> = stdAlloc(sizeof(DigitalTwin) as i32) as ptr<DigitalTwin>;
    dt.mode = mode;
    dt.lastStatus = (n > 0 && m > 0) ? TwinStatus.Ok : TwinStatus.InvalidDimension;
    let dimN: i32 = n > 0 ? n : 1;
    let dimM: i32 = m > 0 ? m : 1;
    dt.ukf = ukfNew(dimN, dimM, alpha, beta, kappa) as ptr<UkfState>;
    return dt;
  }

  fn reset(self: ptr<DigitalTwin>): void {
    let u: ptr<UkfState> = self.ukf;
    let n: i32 = u.n;
    let m: i32 = u.m;
    for (let i: i32 = 0; i < n; i += 1) u.xPtr[i] = 0.0;
    for (let i: i32 = 0; i < n * n; i += 1) u.pPtr[i] = 0.0;
    for (let i: i32 = 0; i < n; i += 1) u.pPtr[i * n + i] = 1.0;
    for (let i: i32 = 0; i < m * m; i += 1) u.rPtr[i] = 0.0;
    for (let i: i32 = 0; i < m; i += 1) u.rPtr[i * m + i] = 1e-2;
    self.lastStatus = TwinStatus.Ok;
  }

  fn stateDim(self: ptr<DigitalTwin>): i32 {
    return self.ukf.n;
  }

  fn measDim(self: ptr<DigitalTwin>): i32 {
    return self.ukf.m;
  }

  fn state(self: ptr<DigitalTwin>): ptr<f64> {
    return self.ukf.xPtr;
  }

  fn covariance(self: ptr<DigitalTwin>): ptr<f64> {
    return self.ukf.pPtr;
  }

  fn sigmas(self: ptr<DigitalTwin>): ptr<f64> {
    return self.ukf.sigmaPtr;
  }

  fn setProcessNoise(self: ptr<DigitalTwin>, qDiag: f64): void {
    let n: i32 = self.ukf.n;
    for (let i: i32 = 0; i < n * n; i += 1) self.ukf.qPtr[i] = 0.0;
    for (let i: i32 = 0; i < n; i += 1) self.ukf.qPtr[i * n + i] = qDiag;
  }

  fn setMeasNoise(self: ptr<DigitalTwin>, rDiag: f64): void {
    let m: i32 = self.ukf.m;
    for (let i: i32 = 0; i < m * m; i += 1) self.ukf.rPtr[i] = 0.0;
    for (let i: i32 = 0; i < m; i += 1) self.ukf.rPtr[i * m + i] = rDiag;
  }

  fn generateSigmas(self: ptr<DigitalTwin>): TwinStatus {
    let ok: bool = ukfGenerateSigmas(self.ukf as usize);
    self.lastStatus = ok ? TwinStatus.Ok : TwinStatus.CholeskyFailed;
    return self.lastStatus;
  }

  fn measurementUpdate(
    self: ptr<DigitalTwin>,
    xSig: ptr<f64>,
    ySig: ptr<f64>,
    yMeas: ptr<f64>
  ): TwinStatus {
    let ok: bool = ukfMeasurementUpdate(self.ukf as usize, xSig, ySig, yMeas);
    self.lastStatus = ok ? TwinStatus.Ok : TwinStatus.LuFailed;
    return self.lastStatus;
  }

  fn status(self: ptr<DigitalTwin>): TwinStatus {
    return self.lastStatus;
  }
}

export struct UkfState {
  n: i32;
  m: i32;
  xPtr: ptr<f64>;
  pPtr: ptr<f64>;
  qPtr: ptr<f64>;
  rPtr: ptr<f64>;
  sigmaPtr: ptr<f64>;
  wmPtr: ptr<f64>;
  wcPtr: ptr<f64>;
  lambda: f64;
}

export fn ukfNew(n: i32, m: i32, alpha: f64, beta: f64, kappa: f64): usize {
  let up: usize = stdAlloc(sizeof(UkfState));
  let u: UkfState = changetype<UkfState>(up);
  u.n = n;
  u.m = m;
  u.xPtr = stdAlloc(n * 8) as ptr<f64>;
  u.pPtr = stdAlloc(n * n * 8) as ptr<f64>;
  u.qPtr = stdAlloc(n * n * 8) as ptr<f64>;
  u.rPtr = stdAlloc(m * m * 8) as ptr<f64>;
  let nSig: i32 = 2 * n + 1;
  u.sigmaPtr = stdAlloc(nSig * n * 8) as ptr<f64>;
  u.wmPtr = stdAlloc(nSig * 8) as ptr<f64>;
  u.wcPtr = stdAlloc(nSig * 8) as ptr<f64>;

  let nf: f64 = n as f64;
  u.lambda = alpha * alpha * (nf + kappa) - nf;
  let denom: f64 = nf + u.lambda;
  u.wmPtr[0] = u.lambda / denom;
  u.wcPtr[0] = u.wmPtr[0] + (1.0 - alpha * alpha + beta);
  let w: f64 = 0.5 / denom;
  for (let i: i32 = 1; i < nSig; i += 1) {
    u.wmPtr[i] = w;
    u.wcPtr[i] = w;
  }
  for (let i: i32 = 0; i < n; i += 1) {
    u.pPtr[i * n + i] = 1.0;
    u.qPtr[i * n + i] = 1e-4;
  }
  for (let i: i32 = 0; i < m; i += 1) u.rPtr[i * m + i] = 1e-2;
  return up;
}

export fn ukfGenerateSigmas(up: usize): bool {
  let u: UkfState = changetype<UkfState>(up);
  let n: i32 = u.n;
  let scale: f64 = sqrtF64((n as f64) + u.lambda);
  let lMat: ptr<f64> = stdAlloc(n * n * 8) as ptr<f64>;
  for (let i: i32 = 0; i < n * n; i += 1) lMat[i] = u.pPtr[i];
  if (!choleskyFactorF64(n, lMat)) return false;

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
  return true;
}

// Updates state & covariance from propagated state sigmas X_sig ((2n+1)*n) and measurement sigmas Y_sig ((2n+1)*m).
export fn ukfMeasurementUpdate(up: usize, xSig: ptr<f64>, ySig: ptr<f64>, yMeas: ptr<f64>): bool {
  let u: UkfState = changetype<UkfState>(up);
  let n: i32 = u.n;
  let m: i32 = u.m;
  let nSig: i32 = 2 * n + 1;

  let xMean: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;
  let yMean: ptr<f64> = stdAlloc(m * 8) as ptr<f64>;
  let pXx: ptr<f64> = stdAlloc(n * n * 8) as ptr<f64>;
  let pYy: ptr<f64> = stdAlloc(m * m * 8) as ptr<f64>;
  let pXy: ptr<f64> = stdAlloc(n * m * 8) as ptr<f64>;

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

  // Solve Pyy * K^T = Pxy^T -> K (n x m)
  let piv: ptr<i32> = stdAlloc(m * 4) as ptr<i32>;
  let rhs: ptr<f64> = stdAlloc(m * 8) as ptr<f64>;
  let sol: ptr<f64> = stdAlloc(m * 8) as ptr<f64>;
  let kGain: ptr<f64> = stdAlloc(n * m * 8) as ptr<f64>;
  let pYyCopy: ptr<f64> = stdAlloc(m * m * 8) as ptr<f64>;
  for (let i: i32 = 0; i < m * m; i += 1) pYyCopy[i] = pYy[i];
  if (!luFactorF64(m, pYyCopy, piv)) return false;

  for (let i: i32 = 0; i < n; i += 1) {
    for (let j: i32 = 0; j < m; j += 1) rhs[j] = pXy[i * m + j];
    luSolveF64(m, pYyCopy, piv, rhs, sol);
    for (let j: i32 = 0; j < m; j += 1) kGain[i * m + j] = sol[j];
  }

  for (let i: i32 = 0; i < n; i += 1) {
    let corr: f64 = 0.0;
    for (let j: i32 = 0; j < m; j += 1) corr += kGain[i * m + j] * (yMeas[j] - yMean[j]);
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
  return true;
}
