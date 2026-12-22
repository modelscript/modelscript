// SPDX-License-Identifier: AGPL-3.0-or-later
// Model-Order Reduction (POD / Galerkin & Arnoldi Krylov projection) for Large-Scale DAEs.
import { allocUninit } from "../mem/arena";
import { fillBytes } from "../mem/bytes";
import { jacobiEigenSym } from "../math/dense";
import { sqrt } from "../core/math";

export class PodModel {
  fullDim: i32;
  redDim: i32;
  basisV: f64*;
  aRed: f64*;
  bRed: f64*;
  eigVals: f64*;
  converged: bool;
}

// Computes top-r POD basis modes V (n x r, column-major: col j at V[j*n + i])
// from n x m snapshot matrix X (column-major). Uses Gram matrix X^T X and Jacobi eigensolver.
export function daePodComputeBasis(
  n: i32,
  m: i32,
  snapColMajor: f64*,
  r: i32,
  outV: f64*,
  outEigVals: f64*
): bool {
  if (n <= 0 || m <= 0 || r <= 0 || r > m) return false;
  let gram: f64* = 0 as f64*;
  let eigVals: f64* = 0 as f64*;
  let eigVecs: f64* = 0 as f64*;
  let work: f64* = 0 as f64*;
  unsafe {
    gram = allocUninit(((m * m) as usize) * 8usize) as f64*;
    eigVals = allocUninit((m as usize) * 8usize) as f64*;
    eigVecs = allocUninit(((m * m) as usize) * 8usize) as f64*;
    work = allocUninit(((m * m) as usize) * 8usize) as f64*;
    for (let i: i32 = 0; i < m; i += 1) {
      for (let j: i32 = i; j < m; j += 1) {
        let dot: f64 = 0.0;
        for (let k: i32 = 0; k < n; k += 1) {
          dot += snapColMajor[i * n + k] * snapColMajor[j * n + k];
        }
        gram[i * m + j] = dot;
        gram[j * m + i] = dot;
      }
    }
  }

  let ok: bool = jacobiEigenSym(gram, eigVals, eigVecs, work, m as isize, 64);

  // `jacobiEigenSym` returns eigenvalues sorted descending and orthonormal column eigenvectors.
  unsafe {
    for (let mode: i32 = 0; mode < r; mode += 1) {
      if ((outEigVals as usize) != 0) {
        outEigVals[mode] = eigVals[mode];
      }
      let normSq: f64 = 0.0;
      for (let k: i32 = 0; k < n; k += 1) {
        let s: f64 = 0.0;
        for (let j: i32 = 0; j < m; j += 1) {
          s += snapColMajor[j * n + k] * eigVecs[j * m + mode];
        }
        outV[mode * n + k] = s;
        normSq += s * s;
      }
      if (normSq > 1.0e-20) {
        let invNorm: f64 = 1.0 / sqrt(normSq);
        for (let k: i32 = 0; k < n; k += 1) {
          outV[mode * n + k] = outV[mode * n + k] * invNorm;
        }
      }
    }
  }
  return ok;
}

// Projects full state x (n) onto reduced coordinates z = V^T * x (r).
export function daePodProject(n: i32, r: i32, basisV: f64*, x: f64*, zOut: f64*): void {
  unsafe {
    for (let j: i32 = 0; j < r; j += 1) {
      let s: f64 = 0.0;
      for (let i: i32 = 0; i < n; i += 1) {
        s += basisV[j * n + i] * x[i];
      }
      zOut[j] = s;
    }
  }
}

// Reconstructs full state x ~= V * z (n).
export function daePodReconstruct(n: i32, r: i32, basisV: f64*, z: f64*, xOut: f64*): void {
  unsafe {
    for (let i: i32 = 0; i < n; i += 1) {
      let s: f64 = 0.0;
      for (let j: i32 = 0; j < r; j += 1) {
        s += basisV[j * n + i] * z[j];
      }
      xOut[i] = s;
    }
  }
}

// Galerkin projection: A_r = V^T * A * V (r x r, row-major).
export function daeGalerkinReduce(n: i32, r: i32, basisV: f64*, aMat: f64*, arOut: f64*): void {
  let av: f64* = 0 as f64*;
  unsafe {
    av = allocUninit(((n * r) as usize) * 8usize) as f64*;
    for (let i: i32 = 0; i < n; i += 1) {
      for (let j: i32 = 0; j < r; j += 1) {
        let s: f64 = 0.0;
        for (let k: i32 = 0; k < n; k += 1) {
          s += aMat[i * n + k] * basisV[j * n + k];
        }
        av[i * r + j] = s;
      }
    }
    for (let i: i32 = 0; i < r; i += 1) {
      for (let j: i32 = 0; j < r; j += 1) {
        let s: f64 = 0.0;
        for (let k: i32 = 0; k < n; k += 1) {
          s += basisV[i * n + k] * av[k * r + j];
        }
        arOut[i * r + j] = s;
      }
    }
  }
}

// Arnoldi Krylov subspace orthogonalization for linear system (A, b).
// Generates up to `r` orthonormal basis columns in `outV` (n x r, column-major).
// Returns actual subspace dimension constructed (<= r).
export function daeKrylovArnoldi(n: i32, r: i32, aMat: f64*, bVec: f64*, outV: f64*): i32 {
  if (n <= 0 || r <= 0) return 0;
  let kMax: i32 = r if r <= n else n;
  let w: f64* = 0 as f64*;
  unsafe {
    w = allocUninit((n as usize) * 8usize) as f64*;
    let bNormSq: f64 = 0.0;
    for (let i: i32 = 0; i < n; i += 1) bNormSq += bVec[i] * bVec[i];
    if (bNormSq <= 1.0e-28) return 0;
    let invB: f64 = 1.0 / sqrt(bNormSq);
    for (let i: i32 = 0; i < n; i += 1) outV[i] = bVec[i] * invB;

    let built: i32 = 1;
    for (let j: i32 = 0; j < kMax - 1; j += 1) {
      // w = A * v_j
      for (let row: i32 = 0; row < n; row += 1) {
        let s: f64 = 0.0;
        for (let col: i32 = 0; col < n; col += 1) {
          s += aMat[row * n + col] * outV[j * n + col];
        }
        w[row] = s;
      }
      // Modified Gram-Schmidt against v_0..v_j (twice for numerical orthogonality)
      for (let pass: i32 = 0; pass < 2; pass += 1) {
        for (let i: i32 = 0; i <= j; i += 1) {
          let h: f64 = 0.0;
          for (let row: i32 = 0; row < n; row += 1) {
            h += outV[i * n + row] * w[row];
          }
          for (let row: i32 = 0; row < n; row += 1) {
            w[row] = w[row] - h * outV[i * n + row];
          }
        }
      }
      let wNormSq: f64 = 0.0;
      for (let row: i32 = 0; row < n; row += 1) wNormSq += w[row] * w[row];
      if (wNormSq <= 1.0e-24) break;
      let invW: f64 = 1.0 / sqrt(wNormSq);
      for (let row: i32 = 0; row < n; row += 1) {
        outV[(j + 1) * n + row] = w[row] * invW;
      }
      built += 1;
    }
    return built;
  }
}

export function daePodBuildReduced(
  n: i32,
  m: i32,
  snapColMajor: f64*,
  r: i32,
  aMat: f64*,
  bVec: f64*
): PodModel {
  let pm: PodModel = new PodModel();
  pm.fullDim = n;
  pm.redDim = r;
  let nSz: i32 = n if n > 0 else 1;
  let rSz: i32 = r if r > 0 else 1;
  unsafe {
    pm.basisV = allocUninit(((nSz * rSz) as usize) * 8usize) as f64*;
    pm.aRed = allocUninit(((rSz * rSz) as usize) * 8usize) as f64*;
    pm.bRed = allocUninit((rSz as usize) * 8usize) as f64*;
    pm.eigVals = allocUninit((rSz as usize) * 8usize) as f64*;
    fillBytes(pm.basisV as usize, 0u8, ((nSz * rSz) as usize) * 8usize);
    fillBytes(pm.aRed as usize, 0u8, ((rSz * rSz) as usize) * 8usize);
    fillBytes(pm.bRed as usize, 0u8, (rSz as usize) * 8usize);
  }
  pm.converged = daePodComputeBasis(n, m, snapColMajor, r, pm.basisV, pm.eigVals);
  if ((aMat as usize) != 0) {
    daeGalerkinReduce(n, r, pm.basisV, aMat, pm.aRed);
  }
  if ((bVec as usize) != 0) {
    daePodProject(n, r, pm.basisV, bVec, pm.bRed);
  }
  return pm;
}
