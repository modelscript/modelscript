// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 11A: LAPACK-class dense linear algebra kernels (Cholesky, QR, Jacobi eigen, det, inv).
import { alloc, arenaAllocatedBytes, arenaInit } from "@modelscript/std/mem/arena";
import { abs, sqrt } from "@modelscript/std/core/math";
import {
  choleskyDecompose,
  choleskySolve,
  jacobiEigenSym,
  matDet,
  matInv,
  matPinv,
  qrDecompose,
  qrLeastSquares,
  svdDecompose,
} from "@modelscript/std/math/dense";

@effects(no_alloc)
function runCholeskyDecompose(a: f64*, lOut: f64*, n: isize): bool {
  return choleskyDecompose(a, lOut, n);
}

@effects(no_alloc)
function runCholeskySolve(l: f64*, b: f64*, xOut: f64*, scratch: f64*, n: isize): void {
  choleskySolve(l, b, xOut, scratch, n);
}

@effects(no_alloc)
function runQrDecompose(a: f64*, qOut: f64*, rOut: f64*, scratch: f64*, m: isize, n: isize): bool {
  return qrDecompose(a, qOut, rOut, scratch, m, n);
}

@effects(no_alloc)
function runQrLeastSquares(a: f64*, b: f64*, xOut: f64*, scratch: f64*, m: isize, n: isize): bool {
  return qrLeastSquares(a, b, xOut, scratch, m, n);
}

@effects(no_alloc)
function runJacobiEigenSym(
  a: f64*,
  evalsOut: f64*,
  evecsOut: f64*,
  work: f64*,
  n: isize,
  maxSweeps: i32
): bool {
  return jacobiEigenSym(a, evalsOut, evecsOut, work, n, maxSweeps);
}

@effects(no_alloc)
function runMatDet(a: f64*, work: f64*, n: isize): f64 {
  return matDet(a, work, n);
}

@effects(no_alloc)
function runMatInv(a: f64*, invOut: f64*, work: f64*, n: isize): bool {
  return matInv(a, invOut, work, n);
}

@effects(no_alloc)
function runSvdDecompose(
  a: f64*,
  uOut: f64*,
  sOut: f64*,
  vtOut: f64*,
  work: f64*,
  m: isize,
  n: isize,
  maxSweeps: isize
): bool {
  return svdDecompose(a, uOut, sOut, vtOut, work, m, n, maxSweeps);
}

@effects(no_alloc)
function runMatPinv(
  a: f64*,
  pinvOut: f64*,
  uWork: f64*,
  sWork: f64*,
  vtWork: f64*,
  scratch: f64*,
  m: isize,
  n: isize,
  rcond: f64
): bool {
  return matPinv(a, pinvOut, uWork, sWork, vtWork, scratch, m, n, rcond);
}

export function test_cholesky_4x4_spd_and_non_spd(): i32 {
  arenaInit(4);
  let n: isize = 4;

  // Symmetric positive definite 4x4 matrix:
  //   [  4   12  -16    2 ]
  //   [ 12   37  -43    7 ]
  //   [-16  -43   98   -5 ]
  //   [  2    7   -5   10 ]
  unsafe {
    let a = alloc(16 * 8) as f64*;
    let l = alloc(16 * 8) as f64*;
    let b = alloc(4 * 8) as f64*;
    let xExact = alloc(4 * 8) as f64*;
    let x = alloc(4 * 8) as f64*;
    let scratch = alloc(4 * 8) as f64*;

    a[0] = 4.0;   a[1] = 12.0;  a[2] = -16.0; a[3] = 2.0;
    a[4] = 12.0;  a[5] = 37.0;  a[6] = -43.0; a[7] = 7.0;
    a[8] = -16.0; a[9] = -43.0; a[10] = 98.0; a[11] = -5.0;
    a[12] = 2.0;  a[13] = 7.0;  a[14] = -5.0; a[15] = 10.0;

    // Fill upper triangle of `l` with garbage to verify zeroing.
    for (let i: isize = 0; i < 16; i += 1) l[i] = 999.0;

    xExact[0] = 1.5;
    xExact[1] = -2.0;
    xExact[2] = 0.75;
    xExact[3] = 3.25;
    for (let i: isize = 0; i < n; i += 1) {
      let sum = 0.0;
      for (let j: isize = 0; j < n; j += 1) {
        sum += a[i * n + j] * xExact[j];
      }
      b[i] = sum;
    }

    let m0 = arenaAllocatedBytes();
    let ok = runCholeskyDecompose(a, l, n);
    let m1 = arenaAllocatedBytes();
    if (m1 != m0) return 91;
    if (!ok) return 1;

    // Verify upper triangle is strictly zero.
    for (let i: isize = 0; i < n; i += 1) {
      for (let j: isize = i + 1; j < n; j += 1) {
        if (l[i * n + j] != 0.0) return 2;
      }
    }

    // Verify L * L^T == A within 1e-12.
    for (let i: isize = 0; i < n; i += 1) {
      for (let j: isize = 0; j < n; j += 1) {
        let sum = 0.0;
        for (let k: isize = 0; k < n; k += 1) {
          sum += l[i * n + k] * l[j * n + k];
        }
        if (abs(sum - a[i * n + j]) >= 1e-12) return 3;
      }
    }

    let m2 = arenaAllocatedBytes();
    runCholeskySolve(l, b, x, scratch, n);
    let m3 = arenaAllocatedBytes();
    if (m3 != m2) return 92;

    for (let i: isize = 0; i < n; i += 1) {
      if (abs(x[i] - xExact[i]) >= 1e-12) return 4;
    }

    // Non-SPD symmetric matrix (indefinite) must return false.
    let bad = alloc(16 * 8) as f64*;
    bad[0] = 1.0; bad[1] = 2.0;  bad[2] = 0.0; bad[3] = 0.0;
    bad[4] = 2.0; bad[5] = 1.0;  bad[6] = 0.0; bad[7] = 0.0;
    bad[8] = 0.0; bad[9] = 0.0;  bad[10] = 3.0; bad[11] = 0.0;
    bad[12] = 0.0; bad[13] = 0.0; bad[14] = 0.0; bad[15] = 4.0;
    if (runCholeskyDecompose(bad, l, n)) return 5;
    if (runCholeskyDecompose(a, l, 0)) return 6;
    if (runCholeskyDecompose(a, l, -2)) return 7;

    // Verify in-place aliasing (`lOut == a`) works.
    let aCopy = alloc(16 * 8) as f64*;
    for (let i: isize = 0; i < 16; i += 1) aCopy[i] = a[i];
    if (!runCholeskyDecompose(aCopy, aCopy, n)) return 8;
    runCholeskySolve(aCopy, b, b, scratch, n);
    for (let i: isize = 0; i < n; i += 1) {
      if (abs(b[i] - xExact[i]) >= 1e-12) return 9;
  }
  }

  return 0;
}

export function test_qr_5x3_and_least_squares(): i32 {
  arenaInit(4);
  let m: isize = 5;
  let n: isize = 3;

  // 5x3 full-column-rank matrix (quadratic Vandermonde-like with perturbed values).
  unsafe {
    let a = alloc(15 * 8) as f64*;
    let aSave = alloc(15 * 8) as f64*;
    let q = alloc(25 * 8) as f64*;
    let r = alloc(15 * 8) as f64*;
    let scratchQr = alloc(5 * 8) as f64*;

    a[0] = 1.0;  a[1] = -2.0; a[2] = 4.0;
    a[3] = 1.0;  a[4] = -1.0; a[5] = 1.0;
    a[6] = 1.0;  a[7] = 0.0;  a[8] = 0.5;
    a[9] = 1.0;  a[10] = 1.0; a[11] = 1.0;
    a[12] = 1.0; a[13] = 2.0; a[14] = 4.2;
    for (let i: isize = 0; i < 15; i += 1) aSave[i] = a[i];

    let m0 = arenaAllocatedBytes();
    let ok = runQrDecompose(a, q, r, scratchQr, m, n);
    let m1 = arenaAllocatedBytes();
    if (m1 != m0) return 91;
    if (!ok) return 1;

    // Verify `a` was not mutated.
    for (let i: isize = 0; i < 15; i += 1) {
      if (a[i] != aSave[i]) return 2;
    }

    // Verify Q^T * Q == I_5 within 1e-12.
    for (let i: isize = 0; i < m; i += 1) {
      for (let j: isize = 0; j < m; j += 1) {
        let sum = 0.0;
        for (let k: isize = 0; k < m; k += 1) {
          sum += q[k * m + i] * q[k * m + j];
        }
        let expected = 1.0 if i == j else 0.0;
        if (abs(sum - expected) >= 1e-12) return 3;
      }
    }

    // Verify R is upper triangular (exact zeros below diagonal).
    for (let i: isize = 0; i < m; i += 1) {
      for (let j: isize = 0; j < n; j += 1) {
        if (i > j && r[i * n + j] != 0.0) return 4;
      }
    }

    // Verify Q * R == A within 1e-12.
    for (let i: isize = 0; i < m; i += 1) {
      for (let j: isize = 0; j < n; j += 1) {
        let sum = 0.0;
        for (let k: isize = 0; k < m; k += 1) {
          sum += q[i * m + k] * r[k * n + j];
        }
        if (abs(sum - a[i * n + j]) >= 1e-12) return 5;
      }
    }

    // Reject m < n and non-positive dims.
    if (runQrDecompose(a, q, r, scratchQr, 2, 3)) return 6;
    if (runQrDecompose(a, q, r, scratchQr, 0, 0)) return 7;

    // Overdetermined least-squares regression: y = c0 + c1*t + c2*t^2 + noise.
    let b = alloc(5 * 8) as f64*;
    let bSave = alloc(5 * 8) as f64*;
    let x = alloc(3 * 8) as f64*;
    let scratchLs = alloc((m * n + m) * 8) as f64*;
    b[0] = 6.1;
    b[1] = 1.9;
    b[2] = 0.8;
    b[3] = 4.2;
    b[4] = 10.3;
    for (let i: isize = 0; i < m; i += 1) bSave[i] = b[i];

    let m2 = arenaAllocatedBytes();
    let okLs = runQrLeastSquares(a, b, x, scratchLs, m, n);
    let m3 = arenaAllocatedBytes();
    if (m3 != m2) return 92;
    if (!okLs) return 8;

    // Verify `a` and `b` were not mutated.
    for (let i: isize = 0; i < 15; i += 1) {
      if (a[i] != aSave[i]) return 9;
    }
    for (let i: isize = 0; i < m; i += 1) {
      if (b[i] != bSave[i]) return 10;
    }

    // Verify normal equations: A^T * (A * x - b) ~ 0.
    let res = alloc(5 * 8) as f64*;
    for (let i: isize = 0; i < m; i += 1) {
      let ax = 0.0;
      for (let j: isize = 0; j < n; j += 1) {
        ax += a[i * n + j] * x[j];
      }
      res[i] = ax - b[i];
    }
    for (let j: isize = 0; j < n; j += 1) {
      let grad = 0.0;
      for (let i: isize = 0; i < m; i += 1) {
        grad += a[i * n + j] * res[i];
      }
      if (abs(grad) >= 1e-12) return 11;
    }

    // Rank-deficient matrix (col 2 = 2 * col 0) must return false.
    let badA = alloc(15 * 8) as f64*;
    for (let i: isize = 0; i < m; i += 1) {
      badA[i * n + 0] = a[i * n + 0];
      badA[i * n + 1] = a[i * n + 1];
      badA[i * n + 2] = 2.0 * a[i * n + 0];
    }
    if (runQrLeastSquares(badA, b, x, scratchLs, m, n)) return 12;
  }

  return 0;
}

export function test_jacobi_eigen_sym_4x4(): i32 {
  arenaInit(4);
  let n: isize = 4;

  // Classic symmetric 4x4 test matrix (non-trivial off-diagonals and distinct eigenvalues).
  unsafe {
    let a = alloc(16 * 8) as f64*;
    let aSave = alloc(16 * 8) as f64*;
    let evals = alloc(4 * 8) as f64*;
    let evecs = alloc(16 * 8) as f64*;
    let work = alloc(16 * 8) as f64*;

    a[0] = 4.0;  a[1] = 1.0;  a[2] = -2.0; a[3] = 2.0;
    a[4] = 1.0;  a[5] = 2.0;  a[6] = 0.0;  a[7] = 1.0;
    a[8] = -2.0; a[9] = 0.0;  a[10] = 3.0; a[11] = -2.0;
    a[12] = 2.0; a[13] = 1.0; a[14] = -2.0; a[15] = -1.0;
    for (let i: isize = 0; i < 16; i += 1) aSave[i] = a[i];

    let m0 = arenaAllocatedBytes();
    let ok = runJacobiEigenSym(a, evals, evecs, work, n, 50);
    let m1 = arenaAllocatedBytes();
    if (m1 != m0) return 91;
    if (!ok) return 1;

    // Verify `a` was not mutated.
    for (let i: isize = 0; i < 16; i += 1) {
      if (a[i] != aSave[i]) return 2;
    }

    // Verify eigenvalues sorted descending.
    for (let i: isize = 0; i < n - 1; i += 1) {
      if (evals[i] < evals[i + 1]) return 3;
    }

    // Verify trace(A) == sum(evals).
    let trace = 0.0;
    let eigSum = 0.0;
    for (let i: isize = 0; i < n; i += 1) {
      trace += a[i * n + i];
      eigSum += evals[i];
    }
    if (abs(trace - eigSum) >= 1e-11) return 4;

    // Verify V^T * V == I_4 within 1e-11.
    for (let i: isize = 0; i < n; i += 1) {
      for (let j: isize = 0; j < n; j += 1) {
        let sum = 0.0;
        for (let k: isize = 0; k < n; k += 1) {
          sum += evecs[k * n + i] * evecs[k * n + j];
        }
        let expected = 1.0 if i == j else 0.0;
        if (abs(sum - expected) >= 1e-11) return 5;
      }
    }

    // Verify A * V == V * Lambda within 1e-11.
    for (let i: isize = 0; i < n; i += 1) {
      for (let j: isize = 0; j < n; j += 1) {
        let av = 0.0;
        for (let k: isize = 0; k < n; k += 1) {
          av += a[i * n + k] * evecs[k * n + j];
        }
        let vl = evecs[i * n + j] * evals[j];
        if (abs(av - vl) >= 1e-11) return 6;
      }
    }

    // Verify off-diagonal norm of converged `work` is < 1e-13.
    let offSq = 0.0;
    for (let i: isize = 0; i < n; i += 1) {
      for (let j: isize = 0; j < n; j += 1) {
        if (i != j) {
          let v = work[i * n + j];
          offSq += v * v;
        }
      }
    }
    if (sqrt(offSq) >= 1e-13) return 7;

    // Already-diagonal matrix with unordered eigenvalues sorts descending immediately.
    let diag = alloc(16 * 8) as f64*;
    for (let i: isize = 0; i < 16; i += 1) diag[i] = 0.0;
    diag[0] = -3.0; diag[5] = 7.0; diag[10] = 2.0; diag[15] = 11.0;
    if (!runJacobiEigenSym(diag, evals, evecs, work, n, 10)) return 8;
    if (evals[0] != 11.0 || evals[1] != 7.0 || evals[2] != 2.0 || evals[3] != -3.0) return 9;
    if (evecs[3 * n + 0] != 1.0 || evecs[1 * n + 1] != 1.0 || evecs[2 * n + 2] != 1.0 || evecs[0 * n + 3] != 1.0) return 10;

    // Edge cases: n == 1 and invalid args.
    let one = alloc(8) as f64*;
    one[0] = 42.0;
    if (!runJacobiEigenSym(one, evals, evecs, work, 1, 5)) return 11;
    if (evals[0] != 42.0 || evecs[0] != 1.0) return 12;
    if (runJacobiEigenSym(a, evals, evecs, work, 0, 5)) return 13;
    if (runJacobiEigenSym(a, evals, evecs, work, n, 0)) return 14;
  }

  return 0;
}

export function test_mat_det_and_inv_4x4(): i32 {
  arenaInit(4);
  let n: isize = 4;

  // Well-conditioned 4x4 matrix requiring row swaps during pivoting (`a[0,0] = 0`).
  // Exact determinant = 164.0.
  unsafe {
    let a = alloc(16 * 8) as f64*;
    let aSave = alloc(16 * 8) as f64*;
    let inv = alloc(16 * 8) as f64*;
    let work = alloc(16 * 8) as f64*;

    a[0] = 0.0;  a[1] = 2.0;  a[2] = 1.0;  a[3] = -1.0;
    a[4] = 3.0;  a[5] = -1.0; a[6] = 2.0;  a[7] = 0.0;
    a[8] = 1.0;  a[9] = 4.0;  a[10] = -2.0; a[11] = 3.0;
    a[12] = -2.0; a[13] = 0.0; a[14] = 3.0; a[15] = 1.0;
    for (let i: isize = 0; i < 16; i += 1) aSave[i] = a[i];

    let m0 = arenaAllocatedBytes();
    let det = runMatDet(a, work, n);
    let m1 = arenaAllocatedBytes();
    if (m1 != m0) return 91;

    // Verify `a` was not mutated.
    for (let i: isize = 0; i < 16; i += 1) {
      if (a[i] != aSave[i]) return 1;
    }

    let m2 = arenaAllocatedBytes();
    let ok = runMatInv(a, inv, work, n);
    let m3 = arenaAllocatedBytes();
    if (m3 != m2) return 92;
    if (!ok) return 2;

    // Verify `a` was not mutated.
    for (let i: isize = 0; i < 16; i += 1) {
      if (a[i] != aSave[i]) return 3;
    }

    // Verify A * A^-1 == I_4 and A^-1 * A == I_4 within 1e-11.
    for (let i: isize = 0; i < n; i += 1) {
      for (let j: isize = 0; j < n; j += 1) {
        let sumR = 0.0;
        let sumL = 0.0;
        for (let k: isize = 0; k < n; k += 1) {
          sumR += a[i * n + k] * inv[k * n + j];
          sumL += inv[i * n + k] * a[k * n + j];
        }
        let expected = 1.0 if i == j else 0.0;
        if (abs(sumR - expected) >= 1e-11) return 4;
        if (abs(sumL - expected) >= 1e-11) return 5;
      }
    }

    // Verify exact det(A) == 164.0 and det(A) * det(A^-1) == 1.0 within 1e-11.
    let detInv = runMatDet(inv, work, n);
    if (abs(det * detInv - 1.0) >= 1e-11) return 6;
    if (abs(det - 164.0) >= 1e-11) return 7;

    // Known 2x2 determinant check: det([[3, 8], [4, 6]]) = 18 - 32 = -14.
    let m2x2 = alloc(4 * 8) as f64*;
    m2x2[0] = 3.0; m2x2[1] = 8.0; m2x2[2] = 4.0; m2x2[3] = 6.0;
    if (abs(runMatDet(m2x2, work, 2) - (-14.0)) >= 1e-12) return 8;

    // Singular matrix (row 3 = row 0 + row 1) must have det ~ 0 and matInv == false.
    let sing = alloc(16 * 8) as f64*;
    for (let i: isize = 0; i < 12; i += 1) sing[i] = a[i];
    for (let j: isize = 0; j < 4; j += 1) sing[12 + j] = a[j] + a[4 + j];
    if (abs(runMatDet(sing, work, n)) >= 1e-11) return 9;
    if (runMatInv(sing, inv, work, n)) return 10;

    // Edge cases.
    if (runMatInv(a, inv, work, 0)) return 11;
    if (runMatDet(a, work, 0) != 0.0) return 12;
  }

  return 0;
}

export function test_zero_arena_alloc_all_kernels(): i32 {
  arenaInit(4);
  let n: isize = 4;
  let m: isize = 5;

  unsafe {
    let a4 = alloc(16 * 8) as f64*;
    let a53 = alloc(15 * 8) as f64*;
    let b4 = alloc(4 * 8) as f64*;
    let b5 = alloc(5 * 8) as f64*;
    let out1 = alloc(25 * 8) as f64*;
    let out2 = alloc(16 * 8) as f64*;
    let vec = alloc(4 * 8) as f64*;
    let work = alloc(25 * 8) as f64*;

    for (let i: isize = 0; i < 16; i += 1) a4[i] = 0.0;
    a4[0] = 5.0; a4[5] = 6.0; a4[10] = 7.0; a4[15] = 8.0;
    a4[1] = 1.0; a4[4] = 1.0;
    a4[6] = -1.0; a4[9] = -1.0;

    a53[0] = 1.0; a53[1] = 0.0; a53[2] = 0.0;
    a53[3] = 0.0; a53[4] = 1.0; a53[5] = 0.0;
    a53[6] = 0.0; a53[7] = 0.0; a53[8] = 1.0;
    a53[9] = 1.0; a53[10] = 1.0; a53[11] = 0.0;
    a53[12] = 0.0; a53[13] = 1.0; a53[14] = 1.0;

    b4[0] = 1.0; b4[1] = 2.0; b4[2] = 3.0; b4[3] = 4.0;
    b5[0] = 1.0; b5[1] = 2.0; b5[2] = 3.0; b5[3] = 4.0; b5[4] = 5.0;

    let before = arenaAllocatedBytes();
    if (!runCholeskyDecompose(a4, out1, n)) return 1;
    runCholeskySolve(out1, b4, vec, work, n);
    if (!runQrDecompose(a53, out1, out2, work, m, 3)) return 2;
    if (!runQrLeastSquares(a53, b5, vec, work, m, 3)) return 3;
    if (!runJacobiEigenSym(a4, vec, out1, work, n, 50)) return 4;
    let d = runMatDet(a4, work, n);
    if (d <= 0.0) return 5;
    if (!runMatInv(a4, out1, work, n)) return 6;
    let after = arenaAllocatedBytes();

    if (after != before) return 99;
  }
  return 0;
}

function checkSvdInvariants(
  a: f64*,
  u: f64*,
  s: f64*,
  vt: f64*,
  m: isize,
  n: isize,
  tol: f64
): i32 {
  // Singular values non-negative and descending.
  for (let i: isize = 0; i < n; i += 1) {
    unsafe {
      if (s[i] < 0.0) return 10;
      if (i < n - 1 && s[i] < s[i + 1]) return 11;
    }
  }

  // U^T * U == I_n.
  for (let i: isize = 0; i < n; i += 1) {
    for (let j: isize = 0; j < n; j += 1) {
      let sum = 0.0;
      for (let r: isize = 0; r < m; r += 1) {
        unsafe { sum += u[r * n + i] * u[r * n + j]; }
      }
      let expected = 1.0 if i == j else 0.0;
      if (abs(sum - expected) >= tol) return 12;
    }
  }

  // V^T * V == I_n (rows of V^T are orthonormal).
  for (let i: isize = 0; i < n; i += 1) {
    for (let j: isize = 0; j < n; j += 1) {
      let sum = 0.0;
      for (let k: isize = 0; k < n; k += 1) {
        unsafe { sum += vt[i * n + k] * vt[j * n + k]; }
      }
      let expected = 1.0 if i == j else 0.0;
      if (abs(sum - expected) >= tol) return 13;
    }
  }

  // ||U * Sigma * V^T - A||_inf < tol.
  for (let i: isize = 0; i < m; i += 1) {
    for (let j: isize = 0; j < n; j += 1) {
      let recon = 0.0;
      for (let k: isize = 0; k < n; k += 1) {
        unsafe { recon += u[i * n + k] * s[k] * vt[k * n + j]; }
      }
      unsafe { if (abs(recon - a[i * n + j]) >= tol) return 14; }
    }
  }

  return 0;
}

function checkPinvInvariants(
  a: f64*,
  ap: f64*,
  tmpMM: f64*,
  tmpNN: f64*,
  m: isize,
  n: isize,
  tol: f64
): i32 {
  // tmpMM = A * A^+ (m x m)
  for (let i: isize = 0; i < m; i += 1) {
    for (let j: isize = 0; j < m; j += 1) {
      let sum = 0.0;
      for (let k: isize = 0; k < n; k += 1) {
        unsafe { sum += a[i * n + k] * ap[k * m + j]; }
      }
      unsafe { tmpMM[i * m + j] = sum; }
    }
  }
  // tmpNN = A^+ * A (n x n)
  for (let i: isize = 0; i < n; i += 1) {
    for (let j: isize = 0; j < n; j += 1) {
      let sum = 0.0;
      for (let k: isize = 0; k < m; k += 1) {
        unsafe { sum += ap[i * m + k] * a[k * n + j]; }
      }
      unsafe { tmpNN[i * n + j] = sum; }
    }
  }
  // Check A * A^+ * A == A
  for (let i: isize = 0; i < m; i += 1) {
    for (let j: isize = 0; j < n; j += 1) {
      let sum = 0.0;
      for (let k: isize = 0; k < m; k += 1) {
        unsafe { sum += tmpMM[i * m + k] * a[k * n + j]; }
      }
      unsafe { if (abs(sum - a[i * n + j]) >= tol) return 20; }
    }
  }
  // Check A^+ * A * A^+ == A^+
  for (let i: isize = 0; i < n; i += 1) {
    for (let j: isize = 0; j < m; j += 1) {
      let sum = 0.0;
      for (let k: isize = 0; k < n; k += 1) {
        unsafe { sum += tmpNN[i * n + k] * ap[k * m + j]; }
      }
      unsafe { if (abs(sum - ap[i * m + j]) >= tol) return 21; }
    }
  }
  // Check symmetry of (A * A^+) and (A^+ * A)
  for (let i: isize = 0; i < m; i += 1) {
    for (let j: isize = i + 1; j < m; j += 1) {
      unsafe { if (abs(tmpMM[i * m + j] - tmpMM[j * m + i]) >= tol) return 22; }
    }
  }
  for (let i: isize = 0; i < n; i += 1) {
    for (let j: isize = i + 1; j < n; j += 1) {
      unsafe { if (abs(tmpNN[i * n + j] - tmpNN[j * n + i]) >= tol) return 23; }
    }
  }
  return 0;
}

export function test_svd_square_tall_and_rank_deficient(): i32 {
  arenaInit(8);
  unsafe {
    let u = alloc(25 * 8) as f64*;
    let s = alloc(5 * 8) as f64*;
    let vt = alloc(9 * 8) as f64*;
    let work = alloc(5 * 8) as f64*;

    // (a) 3x3 general non-symmetric matrix.
    let a3 = alloc(9 * 8) as f64*;
    let a3Save = alloc(9 * 8) as f64*;
    a3[0] = 3.0;  a3[1] = 2.0;  a3[2] = 2.0;
    a3[3] = 2.0;  a3[4] = 3.0;  a3[5] = -2.0;
    a3[6] = 1.0;  a3[7] = -1.0; a3[8] = 4.0;
    for (let i: isize = 0; i < 9; i += 1) a3Save[i] = a3[i];

    let m0 = arenaAllocatedBytes();
    let ok3 = runSvdDecompose(a3, u, s, vt, work, 3, 3, 64);
    let m1 = arenaAllocatedBytes();
    if (m1 != m0) return 91;
    if (!ok3) return 1;
    for (let i: isize = 0; i < 9; i += 1) {
      if (a3[i] != a3Save[i]) return 2;
    }
    let rc3 = checkSvdInvariants(a3, u, s, vt, 3, 3, 1e-11);
    if (rc3 != 0) return rc3;

    // (b) 5x3 tall overdetermined matrix.
    let a53 = alloc(15 * 8) as f64*;
    let a53Save = alloc(15 * 8) as f64*;
    a53[0] = 1.0;  a53[1] = -2.0; a53[2] = 4.0;
    a53[3] = 1.0;  a53[4] = -1.0; a53[5] = 1.0;
    a53[6] = 1.0;  a53[7] = 0.0;  a53[8] = 0.5;
    a53[9] = 1.0;  a53[10] = 1.0; a53[11] = 1.0;
    a53[12] = 1.0; a53[13] = 2.0; a53[14] = 4.2;
    for (let i: isize = 0; i < 15; i += 1) a53Save[i] = a53[i];

    let m2 = arenaAllocatedBytes();
    let ok53 = runSvdDecompose(a53, u, s, vt, work, 5, 3, 64);
    let m3 = arenaAllocatedBytes();
    if (m3 != m2) return 92;
    if (!ok53) return 3;
    for (let i: isize = 0; i < 15; i += 1) {
      if (a53[i] != a53Save[i]) return 4;
    }
    let rc53 = checkSvdInvariants(a53, u, s, vt, 5, 3, 1e-11);
    if (rc53 != 0) return 20 + rc53;

    // (c) 4x3 rank-2 rank-deficient matrix (col 2 = col 0 + 2 * col 1).
    let a43 = alloc(12 * 8) as f64*;
    a43[0] = 1.0; a43[1] = 2.0;  a43[2] = 5.0;
    a43[3] = 3.0; a43[4] = -1.0; a43[5] = 1.0;
    a43[6] = 2.0; a43[7] = 4.0;  a43[8] = 10.0;
    a43[9] = -1.0; a43[10] = 3.0; a43[11] = 5.0;

    let m4 = arenaAllocatedBytes();
    let ok43 = runSvdDecompose(a43, u, s, vt, work, 4, 3, 64);
    let m5 = arenaAllocatedBytes();
    if (m5 != m4) return 93;
    if (!ok43) return 5;
    if (s[2] >= 1e-12) return 6;
    let rc43 = checkSvdInvariants(a43, u, s, vt, 4, 3, 1e-11);
    if (rc43 != 0) return 40 + rc43;

    // Edge cases: zero matrix, n == 1, invalid dimensions.
    let z43 = alloc(12 * 8) as f64*;
    for (let i: isize = 0; i < 12; i += 1) z43[i] = 0.0;
    if (!runSvdDecompose(z43, u, s, vt, work, 4, 3, 16)) return 7;
    if (s[0] != 0.0 || s[1] != 0.0 || s[2] != 0.0) return 8;
    let rcZ = checkSvdInvariants(z43, u, s, vt, 4, 3, 1e-12);
    if (rcZ != 0) return 60 + rcZ;

    let col1 = alloc(3 * 8) as f64*;
    col1[0] = 3.0; col1[1] = 4.0; col1[2] = 0.0;
    if (!runSvdDecompose(col1, u, s, vt, work, 3, 1, 8)) return 9;
    if (abs(s[0] - 5.0) >= 1e-12) return 70;
    if (runSvdDecompose(a53, u, s, vt, work, 2, 3, 16)) return 71;
    if (runSvdDecompose(a53, u, s, vt, work, 0, 0, 16)) return 72;
    if (runSvdDecompose(a53, u, s, vt, work, 5, 3, 0)) return 73;
  }

  return 0;
}

export function test_mat_pinv_square_tall_and_rank_deficient(): i32 {
  arenaInit(8);
  unsafe {
    let pinv = alloc(25 * 8) as f64*;
    let uWork = alloc(25 * 8) as f64*;
    let sWork = alloc(5 * 8) as f64*;
    let vtWork = alloc(9 * 8) as f64*;
    let scratch = alloc(5 * 8) as f64*;
    let tmpMM = alloc(25 * 8) as f64*;
    let tmpNN = alloc(9 * 8) as f64*;

    // (a) Invertible 3x3 matrix.
    let a3 = alloc(9 * 8) as f64*;
    let a3Save = alloc(9 * 8) as f64*;
    a3[0] = 3.0;  a3[1] = 2.0;  a3[2] = 2.0;
    a3[3] = 2.0;  a3[4] = 3.0;  a3[5] = -2.0;
    a3[6] = 1.0;  a3[7] = -1.0; a3[8] = 4.0;
    for (let i: isize = 0; i < 9; i += 1) a3Save[i] = a3[i];

    let m0 = arenaAllocatedBytes();
    let ok3 = runMatPinv(a3, pinv, uWork, sWork, vtWork, scratch, 3, 3, -1.0);
    let m1 = arenaAllocatedBytes();
    if (m1 != m0) return 91;
    if (!ok3) return 1;
    for (let i: isize = 0; i < 9; i += 1) {
      if (a3[i] != a3Save[i]) return 2;
    }
    let rc3 = checkPinvInvariants(a3, pinv, tmpMM, tmpNN, 3, 3, 1e-11);
    if (rc3 != 0) return rc3;

    // (b) Tall 5x3 full-column-rank matrix.
    let a53 = alloc(15 * 8) as f64*;
    a53[0] = 1.0;  a53[1] = -2.0; a53[2] = 4.0;
    a53[3] = 1.0;  a53[4] = -1.0; a53[5] = 1.0;
    a53[6] = 1.0;  a53[7] = 0.0;  a53[8] = 0.5;
    a53[9] = 1.0;  a53[10] = 1.0; a53[11] = 1.0;
    a53[12] = 1.0; a53[13] = 2.0; a53[14] = 4.2;

    let m2 = arenaAllocatedBytes();
    let ok53 = runMatPinv(a53, pinv, uWork, sWork, vtWork, scratch, 5, 3, 1e-12);
    let m3 = arenaAllocatedBytes();
    if (m3 != m2) return 92;
    if (!ok53) return 3;
    let rc53 = checkPinvInvariants(a53, pinv, tmpMM, tmpNN, 5, 3, 1e-11);
    if (rc53 != 0) return 30 + rc53;

    // (c) Rank-deficient 4x3 rank-2 matrix (col 2 = col 0 + 2 * col 1).
    let a43 = alloc(12 * 8) as f64*;
    a43[0] = 1.0;  a43[1] = 2.0;  a43[2] = 5.0;
    a43[3] = 3.0;  a43[4] = -1.0; a43[5] = 1.0;
    a43[6] = 2.0;  a43[7] = 4.0;  a43[8] = 10.0;
    a43[9] = -1.0; a43[10] = 3.0; a43[11] = 5.0;

    let m4 = arenaAllocatedBytes();
    let ok43 = runMatPinv(a43, pinv, uWork, sWork, vtWork, scratch, 4, 3, 1e-12);
    let m5 = arenaAllocatedBytes();
    if (m5 != m4) return 93;
    if (!ok43) return 4;
    let rc43 = checkPinvInvariants(a43, pinv, tmpMM, tmpNN, 4, 3, 1e-11);
    if (rc43 != 0) return 60 + rc43;

    // Zero matrix pseudoinverse is identically zero.
    let z43 = alloc(12 * 8) as f64*;
    for (let i: isize = 0; i < 12; i += 1) z43[i] = 0.0;
    if (!runMatPinv(z43, pinv, uWork, sWork, vtWork, scratch, 4, 3, -1.0)) return 5;
    for (let i: isize = 0; i < 12; i += 1) {
      if (pinv[i] != 0.0) return 6;
    }

    // Reject invalid dimensions.
    if (runMatPinv(a53, pinv, uWork, sWork, vtWork, scratch, 2, 3, -1.0)) return 7;
    if (runMatPinv(a53, pinv, uWork, sWork, vtWork, scratch, 0, 0, -1.0)) return 8;
  }

  return 0;
}
