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

  create(
    libKind: SindyLibraryKind,
    nVars: i32,
    nTargets: i32,
    threshold: f64,
    maxIter: i32
  ): ptr<SindyModel> {
    let nFeat: i32 = 0;
    switch (libKind) {
      PolyDeg2 => { nFeat = sindyPolyFeatureCountDeg2(nVars); },
      PolyTrigDeg2 => { nFeat = sindyPolyTrigFeatureCountDeg2(nVars); }
    }
    let featCap: i32 = nFeat if nFeat > 0 else 1;
    let tgtCap: i32 = nTargets if nTargets > 0 else 1;
    let m: ptr<SindyModel> = stdAlloc(sizeof(SindyModel) as i32) as ptr<SindyModel>;
    m.libKind = libKind;
    m.nVars = nVars;
    m.nFeatures = nFeat;
    m.nTargets = nTargets;
    m.threshold = threshold;
    m.maxIter = maxIter if maxIter > 0 else 5;
    m.lastStatus = SindyStatus.Ok if (nVars > 0 && nTargets > 0) else SindyStatus.InvalidDimensions;
    m.xi = stdAlloc(featCap * tgtCap * 8) as ptr<f64>;
    return m;
  }

  featureCount(): i32 {
    return this.nFeatures;
  }

  buildLibrary(X: ptr<f64>, nSamples: i32, outTheta: ptr<f64>): i32 {
    let nFeat: i32 = -1;
    switch (this.libKind) {
      PolyDeg2 => { nFeat = sindyBuildPolyLibDeg2(X, nSamples, this.nVars, outTheta); },
      PolyTrigDeg2 => { nFeat = sindyBuildPolyTrigLibDeg2(X, nSamples, this.nVars, outTheta); }
    }
    return nFeat;
  }

  fit(X: ptr<f64>, dXdt: ptr<f64>, nSamples: i32): SindyStatus {
    if (this.nVars <= 0 || this.nTargets <= 0 || this.nFeatures <= 0) {
      this.lastStatus = SindyStatus.InvalidDimensions;
      return this.lastStatus;
    }
    if (nSamples < this.nFeatures) {
      this.lastStatus = SindyStatus.InsufficientSamples;
      return this.lastStatus;
    }
    stdArenaInit(64);
    let mark: usize = stdArenaMark();
    let theta: ptr<f64> = stdAlloc(nSamples * this.nFeatures * 8) as ptr<f64>;
    let built: i32 = this.buildLibrary(X, nSamples, theta);
    if (built != this.nFeatures) {
      stdArenaReset(mark);
      this.lastStatus = SindyStatus.InvalidDimensions;
      return this.lastStatus;
    }
    let ok: bool = sindyFitStlsq(
      theta, dXdt, nSamples, this.nFeatures, this.nTargets, this.threshold, this.maxIter, this.xi
    );
    stdArenaReset(mark);
    this.lastStatus = SindyStatus.Ok if ok else SindyStatus.QrFailed;
    return this.lastStatus;
  }

  predict(thetaRow: ptr<f64>, outDx: ptr<f64>): void {
    sindyPredictKernel(thetaRow, this.xi, this.nFeatures, this.nTargets, outDx);
  }

  coeffs(): ptr<f64> {
    return this.xi;
  }

  status(): SindyStatus {
    return this.lastStatus;
  }
}

@no_gc
export function sindyPredictKernel(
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
export function sindyPolyFeatureCountDeg2(nVars: i32): i32 {
  if (nVars <= 0) return 0;
  return 1 + nVars + (nVars * (nVars + 1)) / 2;
}

export function sindyPolyTrigFeatureCountDeg2(nVars: i32): i32 {
  if (nVars <= 0) return 0;
  return sindyPolyFeatureCountDeg2(nVars) + 2 * nVars;
}

@no_gc
export function sindyBuildPolyTrigLibDeg2(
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
export function sindyBuildPolyLibDeg2(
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
export function sindyFitStlsq(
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
