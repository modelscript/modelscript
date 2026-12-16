// SPDX-License-Identifier: AGPL-3.0-or-later
// System Identification: Least-Squares ARX Identification & Rational Transfer Fitting.

import { stdAlloc } from "../alloc/arena";
import { luFactorF64, luSolveF64 } from "../linalg/linalg";

export enum SysIdStatus {
  Ok = 0,
  InsufficientData = 1,
  SingularSystem = 2,
  InvalidOrder = 3
}

export struct ArxEstimator {
  na: i32;
  nb: i32;
  lastStatus: SysIdStatus;
  theta: ptr<f64>;
  ata: ptr<f64>;
  aty: ptr<f64>;
  phi: ptr<f64>;
  piv: ptr<i32>;

  fn create(na: i32, nb: i32): ptr<ArxEstimator> {
    let pRaw: i32 = na + nb;
    let p: i32 = pRaw > 0 ? pRaw : 1;
    let e: ptr<ArxEstimator> = stdAlloc(sizeof(ArxEstimator) as i32) as ptr<ArxEstimator>;
    e.na = na;
    e.nb = nb;
    e.lastStatus = SysIdStatus.Ok;
    e.theta = stdAlloc(p * 8) as ptr<f64>;
    e.ata = stdAlloc(p * p * 8) as ptr<f64>;
    e.aty = stdAlloc(p * 8) as ptr<f64>;
    e.phi = stdAlloc(p * 8) as ptr<f64>;
    e.piv = stdAlloc(p * 4) as ptr<i32>;
    e.reset();
    return e;
  }

  fn reset(self: ptr<ArxEstimator>): void {
    let p: i32 = self.na + self.nb;
    self.lastStatus = SysIdStatus.Ok;
    for (let i: i32 = 0; i < p; i += 1) {
      self.theta[i] = 0.0;
      self.aty[i] = 0.0;
      self.phi[i] = 0.0;
    }
    for (let i: i32 = 0; i < p * p; i += 1) {
      self.ata[i] = 0.0;
    }
  }

  fn fit(
    self: ptr<ArxEstimator>,
    uPtr: ptr<f64>,
    yPtr: ptr<f64>,
    nSamples: i32,
    outTheta: ptr<f64>
  ): SysIdStatus {
    let st: SysIdStatus = arxFitKernel(self, uPtr, yPtr, nSamples, outTheta);
    self.lastStatus = st;
    return st;
  }

  fn predictOneStep(self: ptr<ArxEstimator>, uPtr: ptr<f64>, yPtr: ptr<f64>, k: i32): f64 {
    let na: i32 = self.na;
    let nb: i32 = self.nb;
    let yHat: f64 = 0.0;
    for (let i: i32 = 0; i < na; i += 1) {
      if (k - 1 - i >= 0) yHat -= self.theta[i] * yPtr[k - 1 - i];
    }
    for (let j: i32 = 0; j < nb; j += 1) {
      if (k - 1 - j >= 0) yHat += self.theta[na + j] * uPtr[k - 1 - j];
    }
    return yHat;
  }

  fn status(self: ptr<ArxEstimator>): SysIdStatus {
    return self.lastStatus;
  }
}

@no_gc
export fn arxFitKernel(
  e: ptr<ArxEstimator>,
  uPtr: ptr<f64>,
  yPtr: ptr<f64>,
  nSamples: i32,
  outTheta: ptr<f64>
): SysIdStatus {
  let na: i32 = e.na;
  let nb: i32 = e.nb;
  let p: i32 = na + nb;
  if (na < 0 || nb < 0 || p <= 0) return SysIdStatus.InvalidOrder;
  let k0: i32 = na > nb ? na : nb;
  if (nSamples <= k0) return SysIdStatus.InsufficientData;

  for (let i: i32 = 0; i < p; i += 1) e.aty[i] = 0.0;
  for (let i: i32 = 0; i < p * p; i += 1) e.ata[i] = 0.0;

  for (let k: i32 = k0; k < nSamples; k += 1) {
    for (let i: i32 = 0; i < na; i += 1) e.phi[i] = -yPtr[k - 1 - i];
    for (let j: i32 = 0; j < nb; j += 1) e.phi[na + j] = uPtr[k - 1 - j];
    let yk: f64 = yPtr[k];
    for (let r: i32 = 0; r < p; r += 1) {
      e.aty[r] += e.phi[r] * yk;
      for (let c: i32 = 0; c < p; c += 1) {
        e.ata[r * p + c] += e.phi[r] * e.phi[c];
      }
    }
  }
  for (let i: i32 = 0; i < p; i += 1) e.ata[i * p + i] += 1e-12;
  if (!luFactorF64(p, e.ata, e.piv)) return SysIdStatus.SingularSystem;
  luSolveF64(p, e.ata, e.piv, e.aty, e.theta);
  if ((outTheta as usize) != 0) {
    for (let i: i32 = 0; i < p; i += 1) outTheta[i] = e.theta[i];
  }
  return SysIdStatus.Ok;
}

// Identifies ARX(na, nb) model:
//   y[k] = -a1*y[k-1] - ... - ana*y[k-na] + b1*u[k-1] + ... + bnb*u[k-nb]
// from time-series (uPtr, yPtr, nSamples). outTheta has (na + nb) f64s.
export fn sysidArxFit(
  uPtr: ptr<f64>,
  yPtr: ptr<f64>,
  nSamples: i32,
  na: i32,
  nb: i32,
  outTheta: ptr<f64>
): bool {
  let p: i32 = na + nb;
  let k0: i32 = na > nb ? na : nb;
  if (p <= 0 || nSamples <= k0) return false;

  // Normal equations: (Phi^T * Phi) * theta = Phi^T * Y
  let ata: ptr<f64> = stdAlloc(p * p * 8) as ptr<f64>;
  let aty: ptr<f64> = stdAlloc(p * 8) as ptr<f64>;
  let phi: ptr<f64> = stdAlloc(p * 8) as ptr<f64>;
  let piv: ptr<i32> = stdAlloc(p * 4) as ptr<i32>;

  for (let i: i32 = 0; i < p; i += 1) aty[i] = 0.0;
  for (let i: i32 = 0; i < p * p; i += 1) ata[i] = 0.0;

  for (let k: i32 = k0; k < nSamples; k += 1) {
    for (let i: i32 = 0; i < na; i += 1) phi[i] = -yPtr[k - 1 - i];
    for (let j: i32 = 0; j < nb; j += 1) phi[na + j] = uPtr[k - 1 - j];
    let yk: f64 = yPtr[k];
    for (let r: i32 = 0; r < p; r += 1) {
      aty[r] += phi[r] * yk;
      for (let c: i32 = 0; c < p; c += 1) {
        ata[r * p + c] += phi[r] * phi[c];
      }
    }
  }
  for (let i: i32 = 0; i < p; i += 1) ata[i * p + i] += 1e-12;
  if (!luFactorF64(p, ata, piv)) return false;
  luSolveF64(p, ata, piv, aty, outTheta);
  return true;
}
