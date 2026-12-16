// SPDX-License-Identifier: AGPL-3.0-or-later
// SINDy (Sparse Identification of Nonlinear Dynamics):
// Polynomial feature library construction and Sequential Thresholded Least Squares (STLSQ).

import { stdAlloc, stdArenaInit, stdArenaMark, stdArenaReset } from "../alloc/arena";
import { qrFactorF64, qrSolveF64 } from "../linalg/linalg";
import { cosF64, fabs, sinF64 } from "../math/elementary";

export enum SindyLibraryKind {
  PolyDeg2 = 0,
  PolyTrigDeg2 = 1
}

export enum SindyStatus {
  Ok = 0,
  InvalidDimensions = 1,
  InsufficientSamples = 2,
  QrFailed = 3
}

export struct SindyModel {
  libKind: SindyLibraryKind;
  nVars: i32;
  nFeatures: i32;
  nTargets: i32;
  threshold: f64;
  maxIter: i32;
  lastStatus: SindyStatus;
  xi: ptr<f64>;

  fn create(
    libKind: SindyLibraryKind,
    nVars: i32,
    nTargets: i32,
    threshold: f64,
    maxIter: i32
  ): ptr<SindyModel> {
    let nFeat: i32 = 0;
    match (libKind) {
      PolyDeg2 => { nFeat = sindyPolyFeatureCountDeg2(nVars); },
      PolyTrigDeg2 => { nFeat = sindyPolyTrigFeatureCountDeg2(nVars); }
    }
    let featCap: i32 = nFeat > 0 ? nFeat : 1;
    let tgtCap: i32 = nTargets > 0 ? nTargets : 1;
    let m: ptr<SindyModel> = stdAlloc(sizeof(SindyModel) as i32) as ptr<SindyModel>;
    m.libKind = libKind;
    m.nVars = nVars;
    m.nFeatures = nFeat;
    m.nTargets = nTargets;
    m.threshold = threshold;
    m.maxIter = maxIter > 0 ? maxIter : 5;
    m.lastStatus = (nVars > 0 && nTargets > 0) ? SindyStatus.Ok : SindyStatus.InvalidDimensions;
    m.xi = stdAlloc(featCap * tgtCap * 8) as ptr<f64>;
    return m;
  }

  fn featureCount(self: ptr<SindyModel>): i32 {
    return self.nFeatures;
  }

  fn buildLibrary(self: ptr<SindyModel>, X: ptr<f64>, nSamples: i32, outTheta: ptr<f64>): i32 {
    let nFeat: i32 = -1;
    match (self.libKind) {
      PolyDeg2 => { nFeat = sindyBuildPolyLibDeg2(X, nSamples, self.nVars, outTheta); },
      PolyTrigDeg2 => { nFeat = sindyBuildPolyTrigLibDeg2(X, nSamples, self.nVars, outTheta); }
    }
    return nFeat;
  }

  fn fit(self: ptr<SindyModel>, X: ptr<f64>, dXdt: ptr<f64>, nSamples: i32): SindyStatus {
    if (self.nVars <= 0 || self.nTargets <= 0 || self.nFeatures <= 0) {
      self.lastStatus = SindyStatus.InvalidDimensions;
      return self.lastStatus;
    }
    if (nSamples < self.nFeatures) {
      self.lastStatus = SindyStatus.InsufficientSamples;
      return self.lastStatus;
    }
    stdArenaInit(64);
    let mark: usize = stdArenaMark();
    let theta: ptr<f64> = stdAlloc(nSamples * self.nFeatures * 8) as ptr<f64>;
    let built: i32 = self.buildLibrary(X, nSamples, theta);
    if (built != self.nFeatures) {
      stdArenaReset(mark);
      self.lastStatus = SindyStatus.InvalidDimensions;
      return self.lastStatus;
    }
    let ok: bool = sindyFitStlsq(
      theta, dXdt, nSamples, self.nFeatures, self.nTargets, self.threshold, self.maxIter, self.xi
    );
    stdArenaReset(mark);
    self.lastStatus = ok ? SindyStatus.Ok : SindyStatus.QrFailed;
    return self.lastStatus;
  }

  fn predict(self: ptr<SindyModel>, thetaRow: ptr<f64>, outDx: ptr<f64>): void {
    sindyPredictKernel(thetaRow, self.xi, self.nFeatures, self.nTargets, outDx);
  }

  fn coeffs(self: ptr<SindyModel>): ptr<f64> {
    return self.xi;
  }

  fn status(self: ptr<SindyModel>): SindyStatus {
    return self.lastStatus;
  }
}

@no_gc
export fn sindyPredictKernel(
  thetaRow: ptr<f64>,
  xi: ptr<f64>,
  nFeatures: i32,
  nTargets: i32,
  outDx: ptr<f64>
): void {
  for (let t: i32 = 0; t < nTargets; t += 1) {
    let acc: f64 = 0.0;
    for (let f: i32 = 0; f < nFeatures; f += 1) {
      acc += thetaRow[f] * xi[f * nTargets + t];
    }
    outDx[t] = acc;
  }
}

@no_gc
export fn sindyPolyFeatureCountDeg2(nVars: i32): i32 {
  if (nVars <= 0) return 0;
  return 1 + nVars + (nVars * (nVars + 1)) / 2;
}

export fn sindyPolyTrigFeatureCountDeg2(nVars: i32): i32 {
  if (nVars <= 0) return 0;
  return sindyPolyFeatureCountDeg2(nVars) + 2 * nVars;
}

@no_gc
export fn sindyBuildPolyTrigLibDeg2(
  X: ptr<f64>,
  nSamples: i32,
  nVars: i32,
  outTheta: ptr<f64>
): i32 {
  if (nSamples <= 0 || nVars <= 0) return -1;
  let polyFeat: i32 = sindyPolyFeatureCountDeg2(nVars);
  let totalFeat: i32 = polyFeat + 2 * nVars;
  for (let s: i32 = 0; s < nSamples; s += 1) {
    let rowX: i32 = s * nVars;
    let rowT: i32 = s * totalFeat;
    outTheta[rowT] = 1.0;
    let col: i32 = 1;
    for (let i: i32 = 0; i < nVars; i += 1) {
      outTheta[rowT + col] = X[rowX + i];
      col += 1;
    }
    for (let i: i32 = 0; i < nVars; i += 1) {
      let xi: f64 = X[rowX + i];
      for (let j: i32 = i; j < nVars; j += 1) {
        outTheta[rowT + col] = xi * X[rowX + j];
        col += 1;
      }
    }
    for (let i: i32 = 0; i < nVars; i += 1) {
      let xi: f64 = X[rowX + i];
      outTheta[rowT + col] = sinF64(xi);
      outTheta[rowT + col + 1] = cosF64(xi);
      col += 2;
    }
  }
  return totalFeat;
}

// Builds degree-2 polynomial library Theta (nSamples x nFeatures) row-major:
// [1, x_0, ..., x_{d-1}, x_0^2, x_0*x_1, ..., x_{d-1}^2]
@no_gc
export fn sindyBuildPolyLibDeg2(
  X: ptr<f64>,
  nSamples: i32,
  nVars: i32,
  outTheta: ptr<f64>
): i32 {
  if (nSamples <= 0 || nVars <= 0) return -1;
  let nFeat: i32 = sindyPolyFeatureCountDeg2(nVars);
  for (let s: i32 = 0; s < nSamples; s += 1) {
    let rowX: i32 = s * nVars;
    let rowT: i32 = s * nFeat;
    outTheta[rowT] = 1.0;
    let col: i32 = 1;
    for (let i: i32 = 0; i < nVars; i += 1) {
      outTheta[rowT + col] = X[rowX + i];
      col += 1;
    }
    for (let i: i32 = 0; i < nVars; i += 1) {
      let xi: f64 = X[rowX + i];
      for (let j: i32 = i; j < nVars; j += 1) {
        outTheta[rowT + col] = xi * X[rowX + j];
        col += 1;
      }
    }
  }
  return nFeat;
}

// Sequential Thresholded Least Squares (STLSQ):
// Solves Theta * Xi ~= dXdt (nSamples x nTargets), returning Xi (nFeatures x nTargets) row-major.
export fn sindyFitStlsq(
  Theta: ptr<f64>,
  dXdt: ptr<f64>,
  nSamples: i32,
  nFeatures: i32,
  nTargets: i32,
  threshold: f64,
  maxIter: i32,
  outXi: ptr<f64>
): bool {
  if (nSamples < nFeatures || nFeatures <= 0 || nTargets <= 0) return false;
  stdArenaInit(64);
  let mark: usize = stdArenaMark();

  let activeIdx: ptr<i32> = stdAlloc(nFeatures * 4) as ptr<i32>;
  let subA: ptr<f64> = stdAlloc(nSamples * nFeatures * 8) as ptr<f64>;
  let Q: ptr<f64> = stdAlloc(nSamples * nFeatures * 8) as ptr<f64>;
  let R: ptr<f64> = stdAlloc(nFeatures * nFeatures * 8) as ptr<f64>;
  let bVec: ptr<f64> = stdAlloc(nSamples * 8) as ptr<f64>;
  let solVec: ptr<f64> = stdAlloc(nFeatures * 8) as ptr<f64>;

  // Initial full QR solve for each target
  if (!qrFactorF64(nSamples, nFeatures, Theta, Q, R)) {
    stdArenaReset(mark);
    return false;
  }
  for (let t: i32 = 0; t < nTargets; t += 1) {
    for (let s: i32 = 0; s < nSamples; s += 1) {
      bVec[s] = dXdt[s * nTargets + t];
    }
    qrSolveF64(nSamples, nFeatures, Q, R, bVec, solVec);
    for (let f: i32 = 0; f < nFeatures; f += 1) {
      outXi[f * nTargets + t] = solVec[f];
    }
  }

  // Iterative thresholding & refit on active columns per target
  for (let iter: i32 = 0; iter < maxIter; iter += 1) {
    let anyChanged: bool = false;
    for (let t: i32 = 0; t < nTargets; t += 1) {
      let nAct: i32 = 0;
      for (let f: i32 = 0; f < nFeatures; f += 1) {
        let val: f64 = outXi[f * nTargets + t];
        if (fabs(val) < threshold) {
          if (val != 0.0) {
            outXi[f * nTargets + t] = 0.0;
            anyChanged = true;
          }
        } else {
          activeIdx[nAct] = f;
          nAct += 1;
        }
      }
      if (nAct > 0 && nAct < nFeatures) {
        for (let s: i32 = 0; s < nSamples; s += 1) {
          bVec[s] = dXdt[s * nTargets + t];
          for (let a: i32 = 0; a < nAct; a += 1) {
            subA[s * nAct + a] = Theta[s * nFeatures + activeIdx[a]];
          }
        }
        if (qrFactorF64(nSamples, nAct, subA, Q, R)) {
          qrSolveF64(nSamples, nAct, Q, R, bVec, solVec);
          for (let a: i32 = 0; a < nAct; a += 1) {
            outXi[activeIdx[a] * nTargets + t] = solVec[a];
          }
        }
      }
    }
    if (!anyChanged) break;
  }

  stdArenaReset(mark);
  return true;
}
