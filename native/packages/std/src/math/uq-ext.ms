// SPDX-License-Identifier: AGPL-3.0-or-later
// Extended Stochastic Filtering & Uncertainty Quantification (`@modelscript/std/math/uq-ext`):
//   - Unscented Kalman Filter (`ukfPredict`, `ukfUpdate`) with Merwe scaled sigma points
//     and positive-definite Cholesky jitter fallback
//   - Particle Filter utilities (`particleFilterNormalizeWeights`, `particleFilterEss`,
//     `particleFilterResampleSystematic`)
import { abs, exp, floor, isNaN, log, sqrt } from "@modelscript/std/core/math";
import { alloc } from "@modelscript/std/mem/arena";

function isFiniteUqExt(x: f64): bool {
  let inf = 1.0 / 0.0;
  return !isNaN(x) && abs(x) < inf;
}

function choleskyLowerExt(a: f64*, n: isize, outL: f64*): bool {
  unsafe {
    for (let i: isize = 0; i < n * n; i += 1) outL[i] = 0.0;
    for (let i: isize = 0; i < n; i += 1) {
      for (let j: isize = 0; j <= i; j += 1) {
        let sum = a[i * n + j];
        for (let k: isize = 0; k < j; k += 1) {
          sum -= outL[i * n + k] * outL[j * n + k];
        }
        if (i == j) {
          if (sum <= 0.0 || !isFiniteUqExt(sum)) return false;
          outL[i * n + i] = sqrt(sum);
        } else {
          outL[i * n + j] = sum / outL[j * n + j];
        }
      }
    }
    return true;
  }
}

// Symmetrizes `cov` into `tmp` and computes lower Cholesky factor `outL`,
// adding escalating diagonal jitter on near-singular / indefinite numerical drift.
function choleskyWithJitter(cov: f64*, n: isize, tmp: f64*, outL: f64*): bool {
  unsafe {
    for (let i: isize = 0; i < n; i += 1) {
      for (let j: isize = 0; j < n; j += 1) {
        tmp[i * n + j] = 0.5 * (cov[i * n + j] + cov[j * n + i]);
      }
    }
    if (choleskyLowerExt(tmp, n, outL)) return true;

    let jitters0 = 1e-12;
    let jitters1 = 1e-9;
    let jitters2 = 1e-6;
    let jitters3 = 1e-3;
    for (let attempt: i32 = 0; attempt < 4; attempt += 1) {
      let jit = jitters0;
      if (attempt == 1) jit = jitters1;
      else if (attempt == 2) jit = jitters2;
      else if (attempt == 3) jit = jitters3;
      for (let i: isize = 0; i < n; i += 1) {
        for (let j: isize = 0; j < n; j += 1) {
          let v = 0.5 * (cov[i * n + j] + cov[j * n + i]);
          tmp[i * n + j] = (v + jit) if i == j else v;
        }
      }
      if (choleskyLowerExt(tmp, n, outL)) return true;
    }
    return false;
  }
}

// Solves `S * X = B` in place for `X` (`S` is `nz x nz`, `B` is `nz x rhsCols`) using Gauss-Jordan / partial pivoting.
function solveLinearMultiRhs(sMat: f64*, bMat: f64*, nz: isize, rhsCols: isize): bool {
  unsafe {
    for (let col: isize = 0; col < nz; col += 1) {
      let pivRow = col;
      let best = abs(sMat[col * nz + col]);
      for (let r: isize = col + 1; r < nz; r += 1) {
        let cand = abs(sMat[r * nz + col]);
        if (cand > best) {
          best = cand;
          pivRow = r;
        }
      }
      if (!isFiniteUqExt(best) || best <= 1e-15) return false;
      if (pivRow != col) {
        for (let c: isize = col; c < nz; c += 1) {
          let t = sMat[col * nz + c];
          sMat[col * nz + c] = sMat[pivRow * nz + c];
          sMat[pivRow * nz + c] = t;
        }
        for (let c: isize = 0; c < rhsCols; c += 1) {
          let t = bMat[col * rhsCols + c];
          bMat[col * rhsCols + c] = bMat[pivRow * rhsCols + c];
          bMat[pivRow * rhsCols + c] = t;
        }
      }
      let diag = sMat[col * nz + col];
      let invDiag = 1.0 / diag;
      for (let c: isize = col; c < nz; c += 1) sMat[col * nz + c] *= invDiag;
      for (let c: isize = 0; c < rhsCols; c += 1) bMat[col * rhsCols + c] *= invDiag;

      for (let r: isize = 0; r < nz; r += 1) {
        if (r == col) continue;
        let factor = sMat[r * nz + col];
        if (factor == 0.0) continue;
        for (let c: isize = col; c < nz; c += 1) {
          sMat[r * nz + c] -= factor * sMat[col * nz + c];
        }
        for (let c: isize = 0; c < rhsCols; c += 1) {
          bMat[r * rhsCols + c] -= factor * bMat[col * rhsCols + c];
        }
      }
    }
    return true;
  }
}

// Unscented Kalman Filter prediction step using Merwe scaled sigma points.
// Propagates state `x[0..nx)` and covariance `cov[0..nx*nx)` in place through `f(xIn, xOut, ctx)`
// and adds process noise covariance `q[0..nx*nx)`.
export function ukfPredict(
  f: (f64*, f64*, usize) => void,
  ctx: usize,
  x: f64*,
  cov: f64*,
  q: f64*,
  nx: isize,
  alpha: f64,
  beta: f64,
  kappa: f64
): bool {
  unsafe {
    if (nx <= 0 || (x as usize) == 0 || (cov as usize) == 0) return false;
    let nF = nx as f64;
    let lam = alpha * alpha * (nF + kappa) - nF;
    let scale = nF + lam;
    if (!isFiniteUqExt(scale) || scale <= 0.0) return false;
    let sqrtScale = sqrt(scale);

    let tmp = alloc(((nx * nx) as usize) * 8) as f64*;
    let lMat = alloc(((nx * nx) as usize) * 8) as f64*;
    if (!choleskyWithJitter(cov, nx, tmp, lMat)) return false;

    let nSig = 2 * nx + 1;
    let wm0 = lam / scale;
    let wc0 = wm0 + (1.0 - alpha * alpha + beta);
    let wi = 0.5 / scale;

    let xPt = alloc((nx as usize) * 8) as f64*;
    let yPts = alloc(((nSig * nx) as usize) * 8) as f64*;

    // Sigma point 0
    for (let i: isize = 0; i < nx; i += 1) xPt[i] = x[i];
    f(xPt, yPts, ctx);

    // Sigma points +/- sqrt(n + lambda) * L[:, col]
    for (let col: isize = 0; col < nx; col += 1) {
      for (let i: isize = 0; i < nx; i += 1) {
        xPt[i] = x[i] + sqrtScale * lMat[i * nx + col];
      }
      f(xPt, &yPts[(1 + col) * nx], ctx);
      for (let i: isize = 0; i < nx; i += 1) {
        xPt[i] = x[i] - sqrtScale * lMat[i * nx + col];
      }
      f(xPt, &yPts[(1 + nx + col) * nx], ctx);
    }

    // Predicted mean
    for (let i: isize = 0; i < nx; i += 1) {
      let m = wm0 * yPts[i];
      for (let s: isize = 1; s < nSig; s += 1) {
        m += wi * yPts[s * nx + i];
      }
      if (!isFiniteUqExt(m)) return false;
      x[i] = m;
    }

    // Predicted covariance + Q
    for (let idx: isize = 0; idx < nx * nx; idx += 1) {
      cov[idx] = q[idx] if ((q as usize) != 0) else 0.0;
    }
    for (let s: isize = 0; s < nSig; s += 1) {
      let wc = wc0 if s == 0 else wi;
      let yRow = s * nx;
      for (let i: isize = 0; i < nx; i += 1) {
        let di = yPts[yRow + i] - x[i];
        for (let j: isize = 0; j < nx; j += 1) {
          let dj = yPts[yRow + j] - x[j];
          cov[i * nx + j] += wc * di * dj;
        }
      }
    }
    // Enforce symmetry.
    for (let i: isize = 0; i < nx; i += 1) {
      for (let j: isize = i + 1; j < nx; j += 1) {
        let avg = 0.5 * (cov[i * nx + j] + cov[j * nx + i]);
        cov[i * nx + j] = avg;
        cov[j * nx + i] = avg;
      }
    }
    return true;
  }
}

// Unscented Kalman Filter measurement update step using Merwe scaled sigma points.
// Updates `x[0..nx)` and `cov[0..nx*nx)` in place given measurement `z[0..nz)` and noise `r[0..nz*nz)`.
export function ukfUpdate(
  h: (f64*, f64*, usize) => void,
  ctx: usize,
  x: f64*,
  cov: f64*,
  z: f64*,
  r: f64*,
  nx: isize,
  nz: isize,
  alpha: f64,
  beta: f64,
  kappa: f64
): bool {
  unsafe {
    if (nx <= 0 || nz <= 0 || (x as usize) == 0 || (cov as usize) == 0 || (z as usize) == 0) {
      return false;
    }
    let nF = nx as f64;
    let lam = alpha * alpha * (nF + kappa) - nF;
    let scale = nF + lam;
    if (!isFiniteUqExt(scale) || scale <= 0.0) return false;
    let sqrtScale = sqrt(scale);

    let tmp = alloc(((nx * nx) as usize) * 8) as f64*;
    let lMat = alloc(((nx * nx) as usize) * 8) as f64*;
    if (!choleskyWithJitter(cov, nx, tmp, lMat)) return false;

    let nSig = 2 * nx + 1;
    let wm0 = lam / scale;
    let wc0 = wm0 + (1.0 - alpha * alpha + beta);
    let wi = 0.5 / scale;

    let xPts = alloc(((nSig * nx) as usize) * 8) as f64*;
    let zPts = alloc(((nSig * nz) as usize) * 8) as f64*;

    for (let i: isize = 0; i < nx; i += 1) xPts[i] = x[i];
    h(&xPts[0], &zPts[0], ctx);

    for (let col: isize = 0; col < nx; col += 1) {
      let pOff = (1 + col) * nx;
      let mOff = (1 + nx + col) * nx;
      for (let i: isize = 0; i < nx; i += 1) {
        let d = sqrtScale * lMat[i * nx + col];
        xPts[pOff + i] = x[i] + d;
        xPts[mOff + i] = x[i] - d;
      }
      h(&xPts[pOff], &zPts[(1 + col) * nz], ctx);
      h(&xPts[mOff], &zPts[(1 + nx + col) * nz], ctx);
    }

    // Predicted measurement mean zMean.
    let zMean = alloc((nz as usize) * 8) as f64*;
    for (let j: isize = 0; j < nz; j += 1) {
      let m = wm0 * zPts[j];
      for (let s: isize = 1; s < nSig; s += 1) {
        m += wi * zPts[s * nz + j];
      }
      if (!isFiniteUqExt(m)) return false;
      zMean[j] = m;
    }

    // Innovation covariance S = sum wc_s * dz * dz^T + R, and cross-covariance Pxz = sum wc_s * dx * dz^T.
    let sMat = alloc(((nz * nz) as usize) * 8) as f64*;
    let sSolve = alloc(((nz * nz) as usize) * 8) as f64*;
    let pxz = alloc(((nx * nz) as usize) * 8) as f64*;
    for (let idx: isize = 0; idx < nz * nz; idx += 1) {
      sMat[idx] = r[idx] if ((r as usize) != 0) else 0.0;
    }
    for (let idx: isize = 0; idx < nx * nz; idx += 1) pxz[idx] = 0.0;

    for (let s: isize = 0; s < nSig; s += 1) {
      let wc = wc0 if s == 0 else wi;
      let xRow = s * nx;
      let zRow = s * nz;
      for (let i: isize = 0; i < nz; i += 1) {
        let dzi = zPts[zRow + i] - zMean[i];
        for (let j: isize = 0; j < nz; j += 1) {
          sMat[i * nz + j] += wc * dzi * (zPts[zRow + j] - zMean[j]);
        }
      }
      for (let i: isize = 0; i < nx; i += 1) {
        let dxi = xPts[xRow + i] - x[i];
        for (let j: isize = 0; j < nz; j += 1) {
          pxz[i * nz + j] += wc * dxi * (zPts[zRow + j] - zMean[j]);
        }
      }
    }

    // Solve S * K^T = Pxz^T to obtain Kalman gain K (nx x nz).
    let kt = alloc(((nz * nx) as usize) * 8) as f64*;
    for (let i: isize = 0; i < nz; i += 1) {
      for (let j: isize = 0; j < nz; j += 1) {
        sSolve[i * nz + j] = 0.5 * (sMat[i * nz + j] + sMat[j * nz + i]);
      }
      for (let j: isize = 0; j < nx; j += 1) {
        kt[i * nx + j] = pxz[j * nz + i];
      }
    }
    if (!solveLinearMultiRhs(sSolve, kt, nz, nx)) {
      return false;
    }

    // State update: x = x + K * (z - zMean).
    for (let i: isize = 0; i < nx; i += 1) {
      let upd = 0.0;
      for (let j: isize = 0; j < nz; j += 1) {
        upd += kt[j * nx + i] * (z[j] - zMean[j]);
      }
      x[i] += upd;
    }

    // Covariance update: cov = cov - K * S * K^T = cov - K * Pxz^T (symmetrized).
    for (let i: isize = 0; i < nx; i += 1) {
      for (let j: isize = 0; j < nx; j += 1) {
        let ks = 0.0;
        for (let a: isize = 0; a < nz; a += 1) {
          let rowVal = 0.0;
          for (let b: isize = 0; b < nz; b += 1) {
            rowVal += kt[b * nx + i] * sMat[b * nz + a];
          }
          ks += rowVal * kt[a * nx + j];
        }
        cov[i * nx + j] -= ks;
      }
    }
    for (let i: isize = 0; i < nx; i += 1) {
      for (let j: isize = i + 1; j < nx; j += 1) {
        let avg = 0.5 * (cov[i * nx + j] + cov[j * nx + i]);
        cov[i * nx + j] = avg;
        cov[j * nx + i] = avg;
      }
    }
    return true;
  }
}

// Log-sum-exp weight normalization for Particle Filters.
// Writes normalized weights into `outWeights[0..n)` (summing to 1.0) and returns `log(sum(exp(lw)))`.
// Falls back to uniform weights if all log-weights are non-finite / `-Infinity`.
export function particleFilterNormalizeWeights(logWeights: f64*, n: isize, outWeights: f64*): f64 {
  unsafe {
    if (n <= 0 || (logWeights as usize) == 0 || (outWeights as usize) == 0) return 0.0;
    let negInf = -1.0 / 0.0;
    let maxLw = negInf;
    for (let i: isize = 0; i < n; i += 1) {
      let lw = logWeights[i];
      if (isFiniteUqExt(lw) && lw > maxLw) maxLw = lw;
    }
    if (!isFiniteUqExt(maxLw)) {
      let invN = 1.0 / (n as f64);
      for (let i: isize = 0; i < n; i += 1) outWeights[i] = invN;
      return negInf;
    }
    let sumExp = 0.0;
    for (let i: isize = 0; i < n; i += 1) {
      let lw = logWeights[i];
      let w = exp(lw - maxLw) if isFiniteUqExt(lw) else 0.0;
      outWeights[i] = w;
      sumExp += w;
    }
    if (sumExp <= 0.0 || !isFiniteUqExt(sumExp)) {
      let invN = 1.0 / (n as f64);
      for (let i: isize = 0; i < n; i += 1) outWeights[i] = invN;
      return negInf;
    }
    let invSum = 1.0 / sumExp;
    for (let i: isize = 0; i < n; i += 1) {
      outWeights[i] *= invSum;
    }
    return maxLw + log(sumExp);
  }
}

// Effective Sample Size (ESS): `1 / sum(w_i^2)` for normalized particle weights.
export function particleFilterEss(weights: f64*, n: isize): f64 {
  unsafe {
    if (n <= 0 || (weights as usize) == 0) return 0.0;
    let sumSq = 0.0;
    for (let i: isize = 0; i < n; i += 1) {
      let w = weights[i];
      sumSq += w * w;
    }
    if (sumSq <= 0.0 || !isFiniteUqExt(sumSq)) return 0.0;
    return 1.0 / sumSq;
  }
}

// Low-variance O(N) systematic resampling for Particle Filters.
// `u0` is a uniform sample in `[0, 1)`; writes resampled parent indices in `[0, n)` into `outIndices`.
export function particleFilterResampleSystematic(
  weights: f64*,
  n: isize,
  u0: f64,
  outIndices: isize*
): void {
  unsafe {
    if (n <= 0 || (weights as usize) == 0 || (outIndices as usize) == 0) return;
    let u = u0 - floor(u0);
    if (!isFiniteUqExt(u) || u < 0.0) u = 0.0;
    let step = 1.0 / (n as f64);
    let pos = u * step;
    let j: isize = 0;
    let cdf = weights[0];
    for (let i: isize = 0; i < n; i += 1) {
      while (cdf < pos && j < n - 1) {
        j += 1;
        cdf += weights[j];
      }
      outIndices[i] = j;
      pos += step;
    }
  }
}
