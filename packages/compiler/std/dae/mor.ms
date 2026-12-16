// SPDX-License-Identifier: AGPL-3.0-or-later
// Model Order Reduction (POD / Galerkin Projection) for Large-Scale DAEs.

import { stdAlloc } from "../alloc/arena";
import { jacobiEigenSymF64 } from "../linalg/linalg";
import { sqrtF64 } from "../math/elementary";

// Computes top-r POD basis modes V (n x r, column-major: col j at V[j*n + i]) from n x m snapshot matrix X.
export fn podComputeBasis(n: i32, m: i32, snapMatColMajor: ptr<f64>, r: i32, outV: ptr<f64>): bool {
  if (n <= 0 || m <= 0 || r <= 0 || r > m) return false;
  // Build Gram matrix G = X^T * X (m x m)
  let gram: ptr<f64> = stdAlloc(m * m * 8) as ptr<f64>;
  let eigVecs: ptr<f64> = stdAlloc(m * m * 8) as ptr<f64>;
  let eigVals: ptr<f64> = stdAlloc(m * 8) as ptr<f64>;

  for (let i: i32 = 0; i < m; i += 1) {
    for (let j: i32 = i; j < m; j += 1) {
      let dot: f64 = 0.0;
      for (let k: i32 = 0; k < n; k += 1) {
        dot += snapMatColMajor[i * n + k] * snapMatColMajor[j * n + k];
      }
      gram[i * m + j] = dot;
      gram[j * m + i] = dot;
    }
  }

  jacobiEigenSymF64(m, gram, eigVals, eigVecs, 64);

  // Sort eigenpairs descending by eigenvalue and project V_j = X * u_j / sqrt(lambda_j)
  let used: ptr<i32> = stdAlloc(m * 4) as ptr<i32>;
  for (let mode: i32 = 0; mode < r; mode += 1) {
    let best: i32 = -1;
    let bestVal: f64 = -1e30;
    for (let j: i32 = 0; j < m; j += 1) {
      if (used[j] == 0 && eigVals[j] > bestVal) {
        bestVal = eigVals[j];
        best = j;
      }
    }
    if (best < 0) break;
    used[best] = 1;
    let normSq: f64 = 0.0;
    for (let k: i32 = 0; k < n; k += 1) {
      let sum: f64 = 0.0;
      for (let j: i32 = 0; j < m; j += 1) {
        sum += snapMatColMajor[j * n + k] * eigVecs[j * m + best];
      }
      outV[mode * n + k] = sum;
      normSq += sum * sum;
    }
    if (normSq > 1e-18) {
      let invNorm: f64 = 1.0 / sqrtF64(normSq);
      for (let k: i32 = 0; k < n; k += 1) outV[mode * n + k] *= invNorm;
    }
  }
  return true;
}

// Projects full state x (n) to reduced coordinates z = V^T * x (r).
@no_gc
export fn podProject(n: i32, r: i32, basisV: ptr<f64>, x: ptr<f64>, zOut: ptr<f64>): void {
  for (let j: i32 = 0; j < r; j += 1) {
    let dot: f64 = 0.0;
    for (let i: i32 = 0; i < n; i += 1) dot += basisV[j * n + i] * x[i];
    zOut[j] = dot;
  }
}

// Reconstructs full state x ~= V * z (n).
@no_gc
export fn podReconstruct(n: i32, r: i32, basisV: ptr<f64>, z: ptr<f64>, xOut: ptr<f64>): void {
  for (let i: i32 = 0; i < n; i += 1) {
    let sum: f64 = 0.0;
    for (let j: i32 = 0; j < r; j += 1) sum += basisV[j * n + i] * z[j];
    xOut[i] = sum;
  }
}

@no_gc
fn galerkinReduceDenseKernel(
  n: i32,
  r: i32,
  basisV: ptr<f64>,
  aMat: ptr<f64>,
  avWork: ptr<f64>,
  arOut: ptr<f64>
): void {
  for (let i: i32 = 0; i < n; i += 1) {
    for (let j: i32 = 0; j < r; j += 1) {
      let s: f64 = 0.0;
      for (let k: i32 = 0; k < n; k += 1) s += aMat[i * n + k] * basisV[j * n + k];
      avWork[i * r + j] = s;
    }
  }
  for (let i: i32 = 0; i < r; i += 1) {
    for (let j: i32 = 0; j < r; j += 1) {
      let s: f64 = 0.0;
      for (let k: i32 = 0; k < n; k += 1) s += basisV[i * n + k] * avWork[k * r + j];
      arOut[i * r + j] = s;
    }
  }
}

// Galerkin projection: A_r = V^T * A * V (r x r, row-major).
export fn galerkinReduceDense(n: i32, r: i32, basisV: ptr<f64>, aMat: ptr<f64>, arOut: ptr<f64>): void {
  let av: ptr<f64> = stdAlloc(n * r * 8) as ptr<f64>;
  galerkinReduceDenseKernel(n, r, basisV, aMat, av, arOut);
}

export newtype ModeIdx = i32;

export enum MorMethod {
  PodGalerkin = 0,
}

export enum MorStatus {
  Uninitialized = 0,
  Ready = 1,
  InvalidDim = -1,
}

export struct MorReducer {
  fullDim: i32;
  reducedDim: i32;
  basisV: ptr<f64>;
  avWork: ptr<f64>;
  status: i32;
  method: i32;

  fn create(fullDim: i32, reducedDim: i32): ptr<MorReducer> {
    let n: i32 = fullDim > 0 ? fullDim : 1;
    let r: i32 = reducedDim > 0 ? reducedDim : 1;
    let p: usize = stdAlloc(sizeof(MorReducer));
    let m: ptr<MorReducer> = p as ptr<MorReducer>;
    m.fullDim = fullDim > 0 ? fullDim : 0;
    m.reducedDim = reducedDim > 0 ? reducedDim : 0;
    m.basisV = stdAlloc(n * r * 8) as ptr<f64>;
    m.avWork = stdAlloc(n * r * 8) as ptr<f64>;
    m.status = MorStatus.Uninitialized as i32;
    m.method = MorMethod.PodGalerkin as i32;
    return m;
  }

  fn fitSnapshots(self: ptr<MorReducer>, numSnaps: i32, snapMatColMajor: ptr<f64>): MorStatus {
    if ((self as usize) == 0 || self.fullDim <= 0 || self.reducedDim <= 0 || numSnaps < self.reducedDim) {
      if ((self as usize) != 0) self.status = MorStatus.InvalidDim as i32;
      return MorStatus.InvalidDim;
    }
    let ok: bool = podComputeBasis(self.fullDim, numSnaps, snapMatColMajor, self.reducedDim, self.basisV);
    if (!ok) {
      self.status = MorStatus.InvalidDim as i32;
      return MorStatus.InvalidDim;
    }
    self.status = MorStatus.Ready as i32;
    return MorStatus.Ready;
  }

  fn project(self: ptr<MorReducer>, x: ptr<f64>, zOut: ptr<f64>): void {
    if ((self as usize) == 0 || self.status != (MorStatus.Ready as i32)) return;
    podProject(self.fullDim, self.reducedDim, self.basisV, x, zOut);
  }

  fn reconstruct(self: ptr<MorReducer>, z: ptr<f64>, xOut: ptr<f64>): void {
    if ((self as usize) == 0 || self.status != (MorStatus.Ready as i32)) return;
    podReconstruct(self.fullDim, self.reducedDim, self.basisV, z, xOut);
  }

  fn reduceDense(self: ptr<MorReducer>, aMat: ptr<f64>, arOut: ptr<f64>): void {
    if ((self as usize) == 0 || self.status != (MorStatus.Ready as i32)) return;
    galerkinReduceDenseKernel(self.fullDim, self.reducedDim, self.basisV, aMat, self.avWork, arOut);
  }

  fn basisEntry(self: ptr<MorReducer>, stateIdx: i32, mode: ModeIdx): f64 {
    let m: i32 = mode as i32;
    if ((self as usize) == 0 || stateIdx < 0 || stateIdx >= self.fullDim || m < 0 || m >= self.reducedDim) {
      return 0.0;
    }
    return self.basisV[m * self.fullDim + stateIdx];
  }

  fn currentStatus(self: ptr<MorReducer>): MorStatus {
    if ((self as usize) == 0) return MorStatus.InvalidDim;
    if (self.status == (MorStatus.Ready as i32)) return MorStatus.Ready;
    if (self.status == (MorStatus.InvalidDim as i32)) return MorStatus.InvalidDim;
    return MorStatus.Uninitialized;
  }
}
