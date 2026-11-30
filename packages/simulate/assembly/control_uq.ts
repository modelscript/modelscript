// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * AssemblyScript Control Synthesis, NMPC Box-QP, and Uncertainty Quantification Kernels:
 * - Continuous-Time Algebraic Riccati Equation (CARE) Hamiltonian matrix sign-function solver (H_inf / LQR)
 * - Active-set projected Newton / Cauchy box-constrained QP solver (NMPC / iLQR)
 * - Multivariate gPCE orthonormal basis evaluation (Hermite, Legendre, Jacobi) & OLS/Ridge Cholesky fit + Q^2_LOO
 * - FORM Hasofer-Lind Rackwitz-Fiessler (iHLRF) reliability step
 * - FOSM output mean, covariance, standard deviation, and variance/Sobol sensitivity propagation
 * - Quasi-Monte Carlo Sobol' (Gray-code Joe-Kuo) & Halton (prime-base radical inverse) sequence generator
 */

// ─────────────────────────────────────────────────────────────────────────────
// Shared Linear Algebra Helpers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Solves A * X = B in-place via Gauss-Jordan elimination with partial pivoting.
 * A is n x n (read-only, copied internally).
 * If bPtr == 0, B is treated as the n x n identity matrix (computes A^-1 into outXPtr).
 * Otherwise B is n x nCols (row-major).
 */
function solveDenseMulti(aPtr: usize, bPtr: usize, n: i32, nCols: i32, outXPtr: usize): bool {
  if (n <= 0 || nCols <= 0) return false;
  const nn = n * n;
  const workPtr = heap.alloc(<usize>nn << 3);
  memory.copy(workPtr, aPtr, <usize>nn << 3);

  if (bPtr == 0) {
    memory.fill(outXPtr, 0, <usize>nn << 3);
    for (let i: i32 = 0; i < n; i++) {
      store<f64>(outXPtr + (<usize>(i * n + i) << 3), 1.0);
    }
  } else if (bPtr != outXPtr) {
    memory.copy(outXPtr, bPtr, <usize>(n * nCols) << 3);
  }

  for (let k: i32 = 0; k < n; k++) {
    let pivotRow = k;
    let pivotVal = Math.abs(load<f64>(workPtr + (<usize>(k * n + k) << 3)));
    for (let i: i32 = k + 1; i < n; i++) {
      const v = Math.abs(load<f64>(workPtr + (<usize>(i * n + k) << 3)));
      if (v > pivotVal) {
        pivotVal = v;
        pivotRow = i;
      }
    }
    if (pivotVal < 1e-14 || !isFinite(pivotVal)) {
      heap.free(workPtr);
      return false;
    }

    if (pivotRow != k) {
      for (let j: i32 = k; j < n; j++) {
        const o1 = workPtr + (<usize>(k * n + j) << 3);
        const o2 = workPtr + (<usize>(pivotRow * n + j) << 3);
        const tmp = load<f64>(o1);
        store<f64>(o1, load<f64>(o2));
        store<f64>(o2, tmp);
      }
      for (let j: i32 = 0; j < nCols; j++) {
        const o1 = outXPtr + (<usize>(k * nCols + j) << 3);
        const o2 = outXPtr + (<usize>(pivotRow * nCols + j) << 3);
        const tmp = load<f64>(o1);
        store<f64>(o1, load<f64>(o2));
        store<f64>(o2, tmp);
      }
    }

    const invDiag = 1.0 / load<f64>(workPtr + (<usize>(k * n + k) << 3));
    store<f64>(workPtr + (<usize>(k * n + k) << 3), 1.0);
    for (let j: i32 = k + 1; j < n; j++) {
      const off = workPtr + (<usize>(k * n + j) << 3);
      store<f64>(off, load<f64>(off) * invDiag);
    }
    for (let j: i32 = 0; j < nCols; j++) {
      const off = outXPtr + (<usize>(k * nCols + j) << 3);
      store<f64>(off, load<f64>(off) * invDiag);
    }

    for (let i: i32 = 0; i < n; i++) {
      if (i == k) continue;
      const factor = load<f64>(workPtr + (<usize>(i * n + k) << 3));
      if (factor == 0.0) continue;
      store<f64>(workPtr + (<usize>(i * n + k) << 3), 0.0);
      for (let j: i32 = k + 1; j < n; j++) {
        const oij = workPtr + (<usize>(i * n + j) << 3);
        store<f64>(oij, load<f64>(oij) - factor * load<f64>(workPtr + (<usize>(k * n + j) << 3)));
      }
      for (let j: i32 = 0; j < nCols; j++) {
        const oij = outXPtr + (<usize>(i * nCols + j) << 3);
        store<f64>(oij, load<f64>(oij) - factor * load<f64>(outXPtr + (<usize>(k * nCols + j) << 3)));
      }
    }
  }

  heap.free(workPtr);
  return true;
}

/**
 * Computes lower-triangular Cholesky factorization L * L^T = sym(A) (n x n).
 * regDiag mode:
 *   == 0.0 : strict SPD check (fails if pivot <= 1e-15)
 *   >  0.0 : adaptive PSD regularization (clamps slightly negative pivots to sqrt(regDiag))
 *   <  0.0 : PSD verification tolerance (fails if pivot < regDiag, e.g. -1e-9)
 */
function choleskyFactor(aPtr: usize, n: i32, regDiag: f64, lPtr: usize): bool {
  if (n <= 0) return false;
  memory.fill(lPtr, 0, <usize>(n * n) << 3);

  for (let i: i32 = 0; i < n; i++) {
    for (let j: i32 = 0; j <= i; j++) {
      let sum = 0.5 * (load<f64>(aPtr + (<usize>(i * n + j) << 3)) + load<f64>(aPtr + (<usize>(j * n + i) << 3)));
      for (let k: i32 = 0; k < j; k++) {
        sum -= load<f64>(lPtr + (<usize>(i * n + k) << 3)) * load<f64>(lPtr + (<usize>(j * n + k) << 3));
      }
      if (!isFinite(sum)) return false;

      if (i == j) {
        if (regDiag == 0.0) {
          if (sum <= 1e-15) return false;
          store<f64>(lPtr + (<usize>(i * n + i) << 3), Math.sqrt(sum));
        } else if (regDiag > 0.0) {
          if (sum > regDiag) {
            store<f64>(lPtr + (<usize>(i * n + i) << 3), Math.sqrt(sum));
          } else {
            const aii = Math.abs(load<f64>(aPtr + (<usize>(i * n + i) << 3)));
            if (sum < -1e-6 * Math.max(1.0, aii)) return false;
            store<f64>(lPtr + (<usize>(i * n + i) << 3), Math.sqrt(regDiag));
          }
        } else {
          if (sum < regDiag) return false;
          store<f64>(lPtr + (<usize>(i * n + i) << 3), sum > 0.0 ? Math.sqrt(sum) : 0.0);
        }
      } else {
        const ljj = load<f64>(lPtr + (<usize>(j * n + j) << 3));
        store<f64>(lPtr + (<usize>(i * n + j) << 3), ljj > 1e-12 ? sum / ljj : 0.0);
      }
    }
  }

  return true;
}

/** Solves L * L^T * x = b given lower-triangular factor L (n x n). */
function choleskySolveFromFactor(lPtr: usize, bPtr: usize, n: i32, outXPtr: usize): void {
  for (let i: i32 = 0; i < n; i++) {
    let sum = load<f64>(bPtr + (<usize>i << 3));
    for (let k: i32 = 0; k < i; k++) {
      sum -= load<f64>(lPtr + (<usize>(i * n + k) << 3)) * load<f64>(outXPtr + (<usize>k << 3));
    }
    store<f64>(outXPtr + (<usize>i << 3), sum / load<f64>(lPtr + (<usize>(i * n + i) << 3)));
  }

  for (let i: i32 = n - 1; i >= 0; i--) {
    let sum = load<f64>(outXPtr + (<usize>i << 3));
    for (let k: i32 = i + 1; k < n; k++) {
      sum -= load<f64>(lPtr + (<usize>(k * n + i) << 3)) * load<f64>(outXPtr + (<usize>k << 3));
    }
    store<f64>(outXPtr + (<usize>i << 3), sum / load<f64>(lPtr + (<usize>(i * n + i) << 3)));
  }
}

/** Dense row-major matrix multiply: out = op(A) * op(B) of shape (m x kDim) * (kDim x n). */
function matMul(
  aPtr: usize,
  bPtr: usize,
  m: i32,
  kDim: i32,
  n: i32,
  transA: bool,
  transB: bool,
  outPtr: usize,
): void {
  for (let i: i32 = 0; i < m; i++) {
    for (let j: i32 = 0; j < n; j++) {
      let sum: f64 = 0.0;
      for (let k: i32 = 0; k < kDim; k++) {
        const aVal = transA
          ? load<f64>(aPtr + (<usize>(k * m + i) << 3))
          : load<f64>(aPtr + (<usize>(i * kDim + k) << 3));
        const bVal = transB
          ? load<f64>(bPtr + (<usize>(j * kDim + k) << 3))
          : load<f64>(bPtr + (<usize>(k * n + j) << 3));
        sum += aVal * bVal;
      }
      store<f64>(outPtr + (<usize>(i * n + j) << 3), sum);
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. CARE Solver (Hamiltonian Matrix Sign Function for H_inf / LQR)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Solves the Continuous-Time Algebraic Riccati Equation:
 *   A^T X + X A - X S X + Q = 0
 * for symmetric PSD X >= 0 (n x n, row-major) using the Hamiltonian matrix sign function
 * with Byers Frobenius scaling on H = [[A, -S], [-Q, -A^T]].
 *
 * Supports indefinite S = B2 R^-1 B2^T - gamma^-2 B1 B1^T (DGKF H_inf) and standard LQR.
 * Returns 1 if converged with residual <= resTol and X >= 0, or 0 on failure.
 */
export function ctrl_solve_care(
  aPtr: usize,
  sPtr: usize,
  qPtr: usize,
  n: i32,
  maxIter: i32,
  tol: f64,
  resTol: f64,
  outXPtr: usize,
): i32 {
  if (n <= 0) return 0;

  const effMaxIter = maxIter > 0 ? maxIter : 50;
  const effTol = tol > 0.0 ? tol : 1e-11;
  const m = 2 * n;
  const mm = m * m;
  const nn = n * n;

  const hPtr = heap.alloc(<usize>mm << 3);
  const hInvPtr = heap.alloc(<usize>mm << 3);
  const hNextPtr = heap.alloc(<usize>mm << 3);

  // Assemble 2n x 2n Hamiltonian H = [[A, -S], [-Q, -A^T]]
  for (let i: i32 = 0; i < n; i++) {
    for (let j: i32 = 0; j < n; j++) {
      store<f64>(hPtr + (<usize>(i * m + j) << 3), load<f64>(aPtr + (<usize>(i * n + j) << 3)));
      store<f64>(hPtr + (<usize>(i * m + (n + j)) << 3), -load<f64>(sPtr + (<usize>(i * n + j) << 3)));
      store<f64>(hPtr + (<usize>((n + i) * m + j) << 3), -load<f64>(qPtr + (<usize>(i * n + j) << 3)));
      store<f64>(hPtr + (<usize>((n + i) * m + (n + j)) << 3), -load<f64>(aPtr + (<usize>(j * n + i) << 3)));
    }
  }

  let signOk = true;
  for (let iter: i32 = 0; iter < effMaxIter; iter++) {
    if (!solveDenseMulti(hPtr, 0, m, m, hInvPtr)) {
      signOk = false;
      break;
    }

    let normH2: f64 = 0.0;
    let normInv2: f64 = 0.0;
    for (let idx: i32 = 0; idx < mm; idx++) {
      const hv = load<f64>(hPtr + (<usize>idx << 3));
      const iv = load<f64>(hInvPtr + (<usize>idx << 3));
      normH2 += hv * hv;
      normInv2 += iv * iv;
    }

    let mu: f64 = 1.0;
    if (normH2 > 1e-30 && normInv2 > 1e-30) {
      mu = Math.sqrt(Math.sqrt(normInv2 / normH2));
      if (mu < 1e-3) mu = 1e-3;
      if (mu > 1e3) mu = 1e3;
    }
    const invMu = 1.0 / mu;

    let diffNorm: f64 = 0.0;
    for (let idx: i32 = 0; idx < mm; idx++) {
      const hv = load<f64>(hPtr + (<usize>idx << 3));
      const iv = load<f64>(hInvPtr + (<usize>idx << 3));
      const nextVal = 0.5 * (mu * hv + invMu * iv);
      if (!isFinite(nextVal)) {
        signOk = false;
        break;
      }
      diffNorm += Math.abs(nextVal - hv);
      store<f64>(hNextPtr + (<usize>idx << 3), nextVal);
    }
    if (!signOk) break;

    memory.copy(hPtr, hNextPtr, <usize>mm << 3);
    if (diffNorm < effTol * <f64>m) break;
  }

  if (!signOk) {
    heap.free(hPtr);
    heap.free(hInvPtr);
    heap.free(hNextPtr);
    return 0;
  }

  // Extract X from stable invariant subspace (H_inf + I) * [I; X] = 0:
  //   W12 * X = -W11,  W22 * X = -W21
  // Solve normal equations (W12^T W12 + W22^T W22) X = -(W12^T W11 + W22^T W21)
  const lhsPtr = heap.alloc(<usize>nn << 3);
  const rhsPtr = heap.alloc(<usize>nn << 3);
  const xTmpPtr = heap.alloc(<usize>nn << 3);

  for (let i: i32 = 0; i < n; i++) {
    for (let j: i32 = 0; j < n; j++) {
      let lhsSum: f64 = 0.0;
      let rhsSum: f64 = 0.0;
      for (let r: i32 = 0; r < n; r++) {
        const w12ri = load<f64>(hPtr + (<usize>(r * m + (n + i)) << 3));
        const w12rj = load<f64>(hPtr + (<usize>(r * m + (n + j)) << 3));
        const w22ri = load<f64>(hPtr + (<usize>((n + r) * m + (n + i)) << 3)) + (r == i ? 1.0 : 0.0);
        const w22rj = load<f64>(hPtr + (<usize>((n + r) * m + (n + j)) << 3)) + (r == j ? 1.0 : 0.0);

        const w11rj = load<f64>(hPtr + (<usize>(r * m + j) << 3)) + (r == j ? 1.0 : 0.0);
        const w21rj = load<f64>(hPtr + (<usize>((n + r) * m + j) << 3));

        lhsSum += w12ri * w12rj + w22ri * w22rj;
        rhsSum -= w12ri * w11rj + w22ri * w21rj;
      }
      store<f64>(lhsPtr + (<usize>(i * n + j) << 3), lhsSum);
      store<f64>(rhsPtr + (<usize>(i * n + j) << 3), rhsSum);
    }
  }

  const solved = solveDenseMulti(lhsPtr, rhsPtr, n, n, xTmpPtr);
  heap.free(hPtr);
  heap.free(hInvPtr);
  heap.free(hNextPtr);

  if (!solved) {
    heap.free(lhsPtr);
    heap.free(rhsPtr);
    heap.free(xTmpPtr);
    return 0;
  }

  // Symmetrize X = 0.5 * (X + X^T) into outXPtr
  for (let i: i32 = 0; i < n; i++) {
    for (let j: i32 = i; j < n; j++) {
      const sym = 0.5 * (load<f64>(xTmpPtr + (<usize>(i * n + j) << 3)) + load<f64>(xTmpPtr + (<usize>(j * n + i) << 3)));
      store<f64>(outXPtr + (<usize>(i * n + j) << 3), sym);
      store<f64>(outXPtr + (<usize>(j * n + i) << 3), sym);
    }
  }

  // Verify Riccati residual ||A^T X + X A - X S X + Q||_F using lhsPtr/rhsPtr/xTmpPtr scratch
  // lhsPtr <- X * A, rhsPtr <- S * X, xTmpPtr <- X * S * X
  matMul(outXPtr, aPtr, n, n, n, false, false, lhsPtr);
  matMul(sPtr, outXPtr, n, n, n, false, false, rhsPtr);
  matMul(outXPtr, rhsPtr, n, n, n, false, false, xTmpPtr);

  let resSq: f64 = 0.0;
  for (let i: i32 = 0; i < n; i++) {
    for (let j: i32 = 0; j < n; j++) {
      // (A^T X)[i, j] = (X A)[j, i] since X is symmetric
      const atx = load<f64>(lhsPtr + (<usize>(j * n + i) << 3));
      const xa = load<f64>(lhsPtr + (<usize>(i * n + j) << 3));
      const xsx = load<f64>(xTmpPtr + (<usize>(i * n + j) << 3));
      const qij = load<f64>(qPtr + (<usize>(i * n + j) << 3));
      const r = atx + xa - xsx + qij;
      resSq += r * r;
    }
  }

  const resNorm = Math.sqrt(resSq);
  const psdOk = isFinite(resNorm) && (resTol <= 0.0 || resNorm <= resTol) && choleskyFactor(outXPtr, n, -1e-9, lhsPtr);

  heap.free(lhsPtr);
  heap.free(rhsPtr);
  heap.free(xTmpPtr);

  return psdOk ? 1 : 0;
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. Box-Constrained QP Solver (Active-Set Projected Newton + Cauchy)
// ─────────────────────────────────────────────────────────────────────────────

function clampBounds(val: f64, lbPtr: usize, ubPtr: usize, idx: i32): f64 {
  let res = val;
  if (lbPtr != 0) {
    const lo = load<f64>(lbPtr + (<usize>idx << 3));
    if (res < lo) res = lo;
  }
  if (ubPtr != 0) {
    const hi = load<f64>(ubPtr + (<usize>idx << 3));
    if (res > hi) res = hi;
  }
  return res;
}

function evalQpValueAndGrad(hPtr: usize, gPtr: usize, xPtr: usize, n: i32, hxPtr: usize, gradPtr: usize): f64 {
  let obj: f64 = 0.0;
  for (let i: i32 = 0; i < n; i++) {
    let hx: f64 = 0.0;
    const rowOff = hPtr + (<usize>(i * n) << 3);
    for (let j: i32 = 0; j < n; j++) {
      hx += load<f64>(rowOff + (<usize>j << 3)) * load<f64>(xPtr + (<usize>j << 3));
    }
    const gi = load<f64>(gPtr + (<usize>i << 3));
    const xi = load<f64>(xPtr + (<usize>i << 3));
    store<f64>(hxPtr + (<usize>i << 3), hx);
    store<f64>(gradPtr + (<usize>i << 3), hx + gi);
    obj += xi * (0.5 * hx + gi);
  }
  return obj;
}

function evalQpObjective(hPtr: usize, gPtr: usize, xPtr: usize, n: i32): f64 {
  let obj: f64 = 0.0;
  for (let i: i32 = 0; i < n; i++) {
    let hx: f64 = 0.0;
    const rowOff = hPtr + (<usize>(i * n) << 3);
    for (let j: i32 = 0; j < n; j++) {
      hx += load<f64>(rowOff + (<usize>j << 3)) * load<f64>(xPtr + (<usize>j << 3));
    }
    const xi = load<f64>(xPtr + (<usize>i << 3));
    obj += xi * (0.5 * hx + load<f64>(gPtr + (<usize>i << 3)));
  }
  return obj;
}

/**
 * Solves the box-constrained QP:
 *   min_x  0.5 * x^T H x + g^T x   subject to   lb <= x <= ub
 * using an active-set projected Newton solver with Cholesky subspace factorization
 * and projected Armijo / Cauchy backtracking line search.
 *
 * lbPtr, ubPtr, and x0Ptr may be 0 (unbounded / zero warm start).
 * Returns iterations taken (>= 0) on convergence, or -1 if not converged / invalid.
 */
export function ctrl_solve_box_qp(
  hPtr: usize,
  gPtr: usize,
  lbPtr: usize,
  ubPtr: usize,
  x0Ptr: usize,
  n: i32,
  maxIter: i32,
  tol: f64,
  outXPtr: usize,
): i32 {
  if (n <= 0) return -1;

  const effMaxIter = maxIter > 0 ? maxIter : 100;
  const effTol = tol > 0.0 ? tol : 1e-8;

  // Initialize and project x onto [lb, ub]
  for (let i: i32 = 0; i < n; i++) {
    const xInit = x0Ptr != 0 ? load<f64>(x0Ptr + (<usize>i << 3)) : 0.0;
    store<f64>(outXPtr + (<usize>i << 3), clampBounds(xInit, lbPtr, ubPtr, i));
  }

  const gradPtr = heap.alloc(<usize>n << 3);
  const hxPtr = heap.alloc(<usize>n << 3);
  const dPtr = heap.alloc(<usize>n << 3);
  const xCandPtr = heap.alloc(<usize>n << 3);
  const freeIdxPtr = heap.alloc(<usize>n << 2);
  const hFFPtr = heap.alloc(<usize>(n * n) << 3);
  const lFFPtr = heap.alloc(<usize>(n * n) << 3);
  const rhsFFPtr = heap.alloc(<usize>n << 3);
  const solFFPtr = heap.alloc(<usize>n << 3);

  let resultIter: i32 = -1;

  for (let iter: i32 = 0; iter <= effMaxIter; iter++) {
    const fCur = evalQpValueAndGrad(hPtr, gPtr, outXPtr, n, hxPtr, gradPtr);

    // KKT projected gradient infinity-norm + free variable identification
    let pgNorm: f64 = 0.0;
    let nFree: i32 = 0;

    for (let i: i32 = 0; i < n; i++) {
      const xi = load<f64>(outXPtr + (<usize>i << 3));
      const gi = load<f64>(gradPtr + (<usize>i << 3));
      const lo = lbPtr != 0 ? load<f64>(lbPtr + (<usize>i << 3)) : -Infinity;
      const hi = ubPtr != 0 ? load<f64>(ubPtr + (<usize>i << 3)) : Infinity;

      if (lo >= hi) continue;

      const atLo = lbPtr != 0 && xi <= lo + 1e-12;
      const atHi = ubPtr != 0 && xi >= hi - 1e-12;

      let pg: f64 = gi;
      if (atLo && gi > 0.0) pg = 0.0;
      else if (atHi && gi < 0.0) pg = 0.0;

      const absPg = Math.abs(pg);
      if (absPg > pgNorm) pgNorm = absPg;

      if (!(atLo && gi > 0.0) && !(atHi && gi < 0.0)) {
        store<i32>(freeIdxPtr + (<usize>nFree << 2), i);
        nFree++;
      }
    }

    if (pgNorm <= effTol) {
      resultIter = iter;
      break;
    }
    if (iter == effMaxIter || nFree == 0) break;

    // Solve reduced Newton step H_FF * d_F = -grad_F
    memory.fill(dPtr, 0, <usize>n << 3);
    for (let a: i32 = 0; a < nFree; a++) {
      const ia = load<i32>(freeIdxPtr + (<usize>a << 2));
      store<f64>(rhsFFPtr + (<usize>a << 3), -load<f64>(gradPtr + (<usize>ia << 3)));
      for (let b: i32 = 0; b < nFree; b++) {
        const ib = load<i32>(freeIdxPtr + (<usize>b << 2));
        store<f64>(hFFPtr + (<usize>(a * nFree + b) << 3), load<f64>(hPtr + (<usize>(ia * n + ib) << 3)));
      }
    }

    let usedNewton = choleskyFactor(hFFPtr, nFree, 1e-12, lFFPtr);
    if (usedNewton) {
      choleskySolveFromFactor(lFFPtr, rhsFFPtr, nFree, solFFPtr);
      let slope: f64 = 0.0;
      for (let a: i32 = 0; a < nFree; a++) {
        const ia = load<i32>(freeIdxPtr + (<usize>a << 2));
        const da = load<f64>(solFFPtr + (<usize>a << 3));
        slope += load<f64>(gradPtr + (<usize>ia << 3)) * da;
        store<f64>(dPtr + (<usize>ia << 3), da);
      }
      if (!isFinite(slope) || slope >= 0.0) {
        usedNewton = false;
      }
    }

    if (!usedNewton) {
      for (let a: i32 = 0; a < nFree; a++) {
        const ia = load<i32>(freeIdxPtr + (<usize>a << 2));
        store<f64>(dPtr + (<usize>ia << 3), -load<f64>(gradPtr + (<usize>ia << 3)));
      }
    }

    // Projected Armijo backtracking line search
    let accepted = false;
    let alpha: f64 = 1.0;
    for (let ls: i32 = 0; ls < 16; ls++) {
      let linearTerm: f64 = 0.0;
      for (let i: i32 = 0; i < n; i++) {
        const xi = load<f64>(outXPtr + (<usize>i << 3));
        const xc = clampBounds(xi + alpha * load<f64>(dPtr + (<usize>i << 3)), lbPtr, ubPtr, i);
        store<f64>(xCandPtr + (<usize>i << 3), xc);
        linearTerm += load<f64>(gradPtr + (<usize>i << 3)) * (xc - xi);
      }
      const fCand = evalQpObjective(hPtr, gPtr, xCandPtr, n);
      if (fCand <= fCur + 1e-4 * linearTerm + 1e-15 * (1.0 + Math.abs(fCur))) {
        memory.copy(outXPtr, xCandPtr, <usize>n << 3);
        accepted = true;
        break;
      }
      alpha *= 0.5;
    }

    // Fallback: exact Cauchy projected gradient step to escape bound kinks
    if (!accepted) {
      let gFreeNorm2: f64 = 0.0;
      let gHg: f64 = 0.0;
      for (let a: i32 = 0; a < nFree; a++) {
        const ia = load<i32>(freeIdxPtr + (<usize>a << 2));
        const ga = load<f64>(gradPtr + (<usize>ia << 3));
        gFreeNorm2 += ga * ga;
        let hga: f64 = 0.0;
        for (let b: i32 = 0; b < nFree; b++) {
          const ib = load<i32>(freeIdxPtr + (<usize>b << 2));
          hga += load<f64>(hPtr + (<usize>(ia * n + ib) << 3)) * load<f64>(gradPtr + (<usize>ib << 3));
        }
        gHg += ga * hga;
      }
      let alphaCauchy: f64 = gHg > 1e-15 ? gFreeNorm2 / gHg : 1.0;
      for (let ls: i32 = 0; ls < 16; ls++) {
        for (let i: i32 = 0; i < n; i++) {
          const xi = load<f64>(outXPtr + (<usize>i << 3));
          const gi = load<f64>(gradPtr + (<usize>i << 3));
          store<f64>(xCandPtr + (<usize>i << 3), clampBounds(xi - alphaCauchy * gi, lbPtr, ubPtr, i));
        }
        const fCand = evalQpObjective(hPtr, gPtr, xCandPtr, n);
        if (fCand < fCur - 1e-16) {
          memory.copy(outXPtr, xCandPtr, <usize>n << 3);
          accepted = true;
          break;
        }
        alphaCauchy *= 0.5;
      }
      if (!accepted) break;
    }
  }

  heap.free(gradPtr);
  heap.free(hxPtr);
  heap.free(dPtr);
  heap.free(xCandPtr);
  heap.free(freeIdxPtr);
  heap.free(hFFPtr);
  heap.free(lFFPtr);
  heap.free(rhsFFPtr);
  heap.free(solFFPtr);

  return resultIter;
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. Generalized PCE Basis Evaluation & OLS/Ridge Regression Fit
// ─────────────────────────────────────────────────────────────────────────────

function evalOrthonormal1D(family: i32, alpha: f64, beta: f64, maxDegree: i32, xi: f64, outPtr: usize): bool {
  store<f64>(outPtr, 1.0);
  if (maxDegree == 0) return true;

  if (family == 0) {
    // Orthonormal probabilists' Hermite: psi_{k+1} = (xi * psi_k - sqrt(k) * psi_{k-1}) / sqrt(k + 1)
    store<f64>(outPtr + 8, xi);
    for (let k: i32 = 1; k < maxDegree; k++) {
      const pk = load<f64>(outPtr + (<usize>k << 3));
      const pkm1 = load<f64>(outPtr + (<usize>(k - 1) << 3));
      const val = (xi * pk - Math.sqrt(<f64>k) * pkm1) / Math.sqrt(<f64>(k + 1));
      store<f64>(outPtr + (<usize>(k + 1) << 3), val);
    }
    return true;
  }

  if (family == 1) {
    // Orthonormal Legendre on U(-1, 1): psi_k = sqrt(2k + 1) * P_k(xi)
    let pPrev: f64 = 1.0;
    let pCurr: f64 = xi;
    store<f64>(outPtr + 8, Math.sqrt(3.0) * pCurr);
    for (let k: i32 = 1; k < maxDegree; k++) {
      const pNext = (<f64>(2 * k + 1) * xi * pCurr - <f64>k * pPrev) / <f64>(k + 1);
      store<f64>(outPtr + (<usize>(k + 1) << 3), Math.sqrt(<f64>(2 * k + 3)) * pNext);
      pPrev = pCurr;
      pCurr = pNext;
    }
    return true;
  }

  // Orthonormal Jacobi on [-1, 1] with weight proportional to (1 - xi)^alpha (1 + xi)^beta
  if (alpha <= -1.0 || beta <= -1.0) return false;
  const ab = alpha + beta;
  let pPrev: f64 = 1.0;
  let pCurr: f64 = 0.5 * (alpha - beta + (ab + 2.0) * xi);
  let norm2: f64 = ((alpha + 1.0) * (beta + 1.0)) / (ab + 3.0);
  store<f64>(outPtr + 8, pCurr / Math.sqrt(norm2));

  for (let k: i32 = 1; k < maxDegree; k++) {
    const kf = <f64>k;
    const twoK_ab = 2.0 * kf + ab;
    const a1 = 2.0 * (kf + 1.0) * (kf + 1.0 + ab) * twoK_ab;
    const a2 = (twoK_ab + 1.0) * (alpha * alpha - beta * beta);
    const a3 = twoK_ab * (twoK_ab + 1.0) * (twoK_ab + 2.0);
    const a4 = 2.0 * (kf + alpha) * (kf + beta) * (twoK_ab + 2.0);
    const pNext = ((a2 + a3 * xi) * pCurr - a4 * pPrev) / a1;
    norm2 =
      norm2 *
      ((twoK_ab + 1.0) / (twoK_ab + 3.0)) *
      (((kf + alpha + 1.0) * (kf + beta + 1.0)) / ((kf + 1.0) * (kf + ab + 1.0)));
    store<f64>(outPtr + (<usize>(k + 1) << 3), pNext / Math.sqrt(norm2));
    pPrev = pCurr;
    pCurr = pNext;
  }
  return true;
}

/**
 * Evaluates multivariate orthonormal PCE basis design matrix Psi (nSamples x numBasis, row-major f64).
 * familiesPtr: i32[dim] (0 = Hermite, 1 = Legendre, 2 = Jacobi).
 * alphaBetaPtr: f64[2 * dim] ([alpha_j, beta_j] for Jacobi dimensions, may be 0 if none).
 * multiIndicesPtr: i32[numBasis * dim] (row-major multi-indices in [0, maxDegree]).
 * Returns 1 on success, 0 on invalid inputs.
 */
export function uq_pce_eval_basis(
  xiPtr: usize,
  nSamples: i32,
  dim: i32,
  familiesPtr: usize,
  alphaBetaPtr: usize,
  maxDegree: i32,
  multiIndicesPtr: usize,
  numBasis: i32,
  outPsiPtr: usize,
): i32 {
  if (nSamples <= 0 || dim <= 0 || numBasis <= 0 || maxDegree < 0) return 0;

  const stride = maxDegree + 1;
  const poly1DPtr = heap.alloc(<usize>(dim * stride) << 3);

  for (let i: i32 = 0; i < nSamples; i++) {
    const xiRow = xiPtr + (<usize>(i * dim) << 3);
    for (let j: i32 = 0; j < dim; j++) {
      const fam = load<i32>(familiesPtr + (<usize>j << 2));
      const alpha = fam == 2 && alphaBetaPtr != 0 ? load<f64>(alphaBetaPtr + (<usize>(2 * j) << 3)) : 0.0;
      const beta = fam == 2 && alphaBetaPtr != 0 ? load<f64>(alphaBetaPtr + (<usize>(2 * j + 1) << 3)) : 0.0;
      const xi = load<f64>(xiRow + (<usize>j << 3));
      if (!evalOrthonormal1D(fam, alpha, beta, maxDegree, xi, poly1DPtr + (<usize>(j * stride) << 3))) {
        heap.free(poly1DPtr);
        return 0;
      }
    }

    const outRow = outPsiPtr + (<usize>(i * numBasis) << 3);
    for (let k: i32 = 0; k < numBasis; k++) {
      const alphaRow = multiIndicesPtr + (<usize>(k * dim) << 2);
      let prod: f64 = 1.0;
      for (let j: i32 = 0; j < dim; j++) {
        const deg = load<i32>(alphaRow + (<usize>j << 2));
        if (deg < 0 || deg > maxDegree) {
          heap.free(poly1DPtr);
          return 0;
        }
        prod *= load<f64>(poly1DPtr + (<usize>(j * stride + deg) << 3));
      }
      store<f64>(outRow + (<usize>k << 3), prod);
    }
  }

  heap.free(poly1DPtr);
  return 1;
}

/**
 * Fits PCE coefficients via Ridge / OLS normal equations:
 *   (Psi^T Psi + ridgeLambda * I) c = Psi^T y
 * solved via Cholesky factorization L L^T.
 * If outQ2LooPtr != 0, also computes Leave-One-Out Q^2_LOO via exact leverage h_i = ||L^-1 Psi_i||^2.
 * Returns 1 on success, 0 on failure.
 */
export function uq_pce_fit_ols(
  psiPtr: usize,
  yPtr: usize,
  nSamples: i32,
  numBasis: i32,
  ridgeLambda: f64,
  outCoeffsPtr: usize,
  outQ2LooPtr: usize,
): i32 {
  if (nSamples <= 0 || numBasis <= 0) return 0;

  const gramPtr = heap.alloc(<usize>(numBasis * numBasis) << 3);
  const lPtr = heap.alloc(<usize>(numBasis * numBasis) << 3);
  const rhsPtr = heap.alloc(<usize>numBasis << 3);
  memory.fill(gramPtr, 0, <usize>(numBasis * numBasis) << 3);
  memory.fill(rhsPtr, 0, <usize>numBasis << 3);

  for (let i: i32 = 0; i < nSamples; i++) {
    const rowPtr = psiPtr + (<usize>(i * numBasis) << 3);
    const yi = load<f64>(yPtr + (<usize>i << 3));
    for (let a: i32 = 0; a < numBasis; a++) {
      const ra = load<f64>(rowPtr + (<usize>a << 3));
      const rhsOff = rhsPtr + (<usize>a << 3);
      store<f64>(rhsOff, load<f64>(rhsOff) + ra * yi);
      for (let b: i32 = a; b < numBasis; b++) {
        const gOff = gramPtr + (<usize>(a * numBasis + b) << 3);
        store<f64>(gOff, load<f64>(gOff) + ra * load<f64>(rowPtr + (<usize>b << 3)));
      }
    }
  }

  const lambda = ridgeLambda > 0.0 ? ridgeLambda : 0.0;
  for (let a: i32 = 0; a < numBasis; a++) {
    const diagOff = gramPtr + (<usize>(a * numBasis + a) << 3);
    store<f64>(diagOff, load<f64>(diagOff) + lambda);
    for (let b: i32 = a + 1; b < numBasis; b++) {
      store<f64>(gramPtr + (<usize>(b * numBasis + a) << 3), load<f64>(gramPtr + (<usize>(a * numBasis + b) << 3)));
    }
  }

  if (!choleskyFactor(gramPtr, numBasis, 0.0, lPtr)) {
    heap.free(gramPtr);
    heap.free(lPtr);
    heap.free(rhsPtr);
    return 0;
  }

  choleskySolveFromFactor(lPtr, rhsPtr, numBasis, outCoeffsPtr);

  if (outQ2LooPtr != 0) {
    let yMean: f64 = 0.0;
    for (let i: i32 = 0; i < nSamples; i++) {
      yMean += load<f64>(yPtr + (<usize>i << 3));
    }
    yMean /= <f64>nSamples;

    const vPtr = heap.alloc(<usize>numBasis << 3);
    let yVar: f64 = 0.0;
    let looSum: f64 = 0.0;

    for (let i: i32 = 0; i < nSamples; i++) {
      const yi = load<f64>(yPtr + (<usize>i << 3));
      const dy = yi - yMean;
      yVar += dy * dy;

      const rowPtr = psiPtr + (<usize>(i * numBasis) << 3);
      let yHat: f64 = 0.0;
      let hi: f64 = 0.0;
      for (let a: i32 = 0; a < numBasis; a++) {
        const ra = load<f64>(rowPtr + (<usize>a << 3));
        yHat += ra * load<f64>(outCoeffsPtr + (<usize>a << 3));

        // Forward substitution L * v = Psi_i -> h_i = ||v||^2
        let sum = ra;
        for (let k: i32 = 0; k < a; k++) {
          sum -= load<f64>(lPtr + (<usize>(a * numBasis + k) << 3)) * load<f64>(vPtr + (<usize>k << 3));
        }
        const va = sum / load<f64>(lPtr + (<usize>(a * numBasis + a) << 3));
        store<f64>(vPtr + (<usize>a << 3), va);
        hi += va * va;
      }

      const denom = Math.max(1e-6, 1.0 - hi);
      const eLoo = (yi - yHat) / denom;
      looSum += eLoo * eLoo;
    }

    heap.free(vPtr);
    store<f64>(outQ2LooPtr, yVar > 1e-30 ? 1.0 - looSum / yVar : 1.0);
  }

  heap.free(gramPtr);
  heap.free(lPtr);
  heap.free(rhsPtr);
  return 1;
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. FORM (iHLRF Step) & FOSM Moments / Sensitivity Propagation
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Performs one Hasofer-Lind-Rackwitz-Fiessler (iHLRF) iteration step in standard-normal u-space:
 *   alpha = -grad / ||grad||
 *   d     = ((u . grad - gVal) / ||grad||^2) * grad - u
 *   uNext = u + stepSize * d
 *
 * Output pointers (outUNextPtr, outDirPtr, outAlphaPtr, outStatsPtr) may be 0 if unneeded.
 * When non-zero, outStatsPtr receives 4 f64s: [beta, merit0, gradNorm, cMerit].
 * Safe when outUNextPtr == uPtr. Returns 1 on success, 0 if ||grad|| < 1e-14 or n <= 0.
 */
export function uq_form_hlrf_step(
  uPtr: usize,
  gradPtr: usize,
  gVal: f64,
  n: i32,
  stepSize: f64,
  outUNextPtr: usize,
  outDirPtr: usize,
  outAlphaPtr: usize,
  outStatsPtr: usize,
): i32 {
  if (n <= 0) return 0;

  let gradNormSq: f64 = 0.0;
  let uNormSq: f64 = 0.0;
  let uDotGrad: f64 = 0.0;
  for (let i: i32 = 0; i < n; i++) {
    const ui = load<f64>(uPtr + (<usize>i << 3));
    const gi = load<f64>(gradPtr + (<usize>i << 3));
    gradNormSq += gi * gi;
    uNormSq += ui * ui;
    uDotGrad += ui * gi;
  }

  const gradNorm = Math.sqrt(gradNormSq);
  if (!isFinite(gradNorm) || gradNorm < 1e-14) return 0;

  const uNorm = Math.sqrt(uNormSq);
  const coeff = (uDotGrad - gVal) / gradNormSq;
  const beta = -uDotGrad / gradNorm;
  const cMerit = Math.max(uNorm / gradNorm, 1.0) * 2.0 + 10.0;
  const merit0 = 0.5 * uNormSq + cMerit * Math.abs(gVal);

  for (let i: i32 = 0; i < n; i++) {
    const ui = load<f64>(uPtr + (<usize>i << 3));
    const gi = load<f64>(gradPtr + (<usize>i << 3));
    const di = coeff * gi - ui;
    if (outAlphaPtr != 0) store<f64>(outAlphaPtr + (<usize>i << 3), -gi / gradNorm);
    if (outDirPtr != 0) store<f64>(outDirPtr + (<usize>i << 3), di);
    if (outUNextPtr != 0) store<f64>(outUNextPtr + (<usize>i << 3), ui + stepSize * di);
  }

  if (outStatsPtr != 0) {
    store<f64>(outStatsPtr, beta);
    store<f64>(outStatsPtr + 8, merit0);
    store<f64>(outStatsPtr + 16, gradNorm);
    store<f64>(outStatsPtr + 24, cMerit);
  }

  return 1;
}

/**
 * First-Order Second-Moment (FOSM) uncertainty & Sobol sensitivity propagation:
 *   mu_y    = y0
 *   Sigma_y = sym(J * Sigma_x * J^T)       (m x m, row-major)
 *   std_y_i = sqrt(max(0, Sigma_y[i, i]))
 *   contrib[i, j] = J[i, j]^2 * max(0, Sigma_x[j, j]) / Sigma_y[i, i]   (m x n, row-major)
 *
 * y0Ptr, outMeanYPtr, outStdYPtr, and outVarContribPtr may be 0 if unneeded.
 * Returns 1 on success, 0 if m <= 0 or n <= 0.
 */
export function uq_fosm_moments(
  y0Ptr: usize,
  jacPtr: usize,
  covXPtr: usize,
  m: i32,
  n: i32,
  outMeanYPtr: usize,
  outCovYPtr: usize,
  outStdYPtr: usize,
  outVarContribPtr: usize,
): i32 {
  if (m <= 0 || n <= 0) return 0;

  if (y0Ptr != 0 && outMeanYPtr != 0 && y0Ptr != outMeanYPtr) {
    memory.copy(outMeanYPtr, y0Ptr, <usize>m << 3);
  }

  const rowWSigmaPtr = heap.alloc(<usize>n << 3);

  for (let i: i32 = 0; i < m; i++) {
    const jiOff = jacPtr + (<usize>(i * n) << 3);
    // rowWSigma = J[i, :] * Sigma_x
    for (let k: i32 = 0; k < n; k++) {
      let sum: f64 = 0.0;
      for (let l: i32 = 0; l < n; l++) {
        sum += load<f64>(jiOff + (<usize>l << 3)) * load<f64>(covXPtr + (<usize>(l * n + k) << 3));
      }
      store<f64>(rowWSigmaPtr + (<usize>k << 3), sum);
    }

    for (let j: i32 = i; j < m; j++) {
      const jjOff = jacPtr + (<usize>(j * n) << 3);
      let covIJ: f64 = 0.0;
      for (let k: i32 = 0; k < n; k++) {
        covIJ += load<f64>(rowWSigmaPtr + (<usize>k << 3)) * load<f64>(jjOff + (<usize>k << 3));
      }
      store<f64>(outCovYPtr + (<usize>(i * m + j) << 3), covIJ);
      if (i != j) {
        store<f64>(outCovYPtr + (<usize>(j * m + i) << 3), covIJ);
      }
    }

    const varI = Math.max(0.0, load<f64>(outCovYPtr + (<usize>(i * m + i) << 3)));
    if (outStdYPtr != 0) {
      store<f64>(outStdYPtr + (<usize>i << 3), Math.sqrt(varI));
    }

    if (outVarContribPtr != 0) {
      const outRow = outVarContribPtr + (<usize>(i * n) << 3);
      if (varI > 0.0) {
        for (let j: i32 = 0; j < n; j++) {
          const jij = load<f64>(jiOff + (<usize>j << 3));
          const varXj = Math.max(0.0, load<f64>(covXPtr + (<usize>(j * n + j) << 3)));
          store<f64>(outRow + (<usize>j << 3), (jij * jij * varXj) / varI);
        }
      } else {
        memory.fill(outRow, 0, <usize>n << 3);
      }
    }
  }

  heap.free(rowWSigmaPtr);
  return 1;
}

// ─────────────────────────────────────────────────────────────────────────────
// 5. Quasi-Monte Carlo Low-Discrepancy Sequence Generator (Sobol' & Halton)
// ─────────────────────────────────────────────────────────────────────────────

// Flat Joe & Kuo direction numbers table for Sobol dimensions 1..19 (each row: [s, a, m_1..m_s], max stride = 9)
// Matches packages/simulate/src/uq/monte-carlo.ts SobolSequence.DIRECTION_NUMBERS exactly.
const SOBOL_TABLE_ROWS: i32 = 19;
const SOBOL_ROW_STRIDE: i32 = 9;
// prettier-ignore
const SOBOL_DN_TABLE: usize = memory.data<u32>([
  1, 0, 1, 0, 0, 0, 0, 0, 0,
  2, 1, 1, 1, 0, 0, 0, 0, 0,
  3, 1, 1, 1, 1, 0, 0, 0, 0,
  3, 2, 1, 3, 1, 0, 0, 0, 0,
  4, 1, 1, 1, 1, 1, 0, 0, 0,
  4, 4, 1, 3, 5, 13, 0, 0, 0,
  5, 2, 1, 1, 5, 5, 17, 0, 0,
  5, 4, 1, 1, 5, 5, 5, 0, 0,
  5, 7, 1, 1, 7, 11, 19, 0, 0,
  5, 11, 1, 1, 5, 1, 1, 0, 0,
  5, 13, 1, 1, 1, 3, 11, 0, 0,
  5, 14, 1, 3, 5, 5, 31, 0, 0,
  6, 1, 1, 3, 3, 9, 7, 49, 0,
  6, 13, 1, 1, 1, 15, 21, 21, 0,
  6, 16, 1, 3, 1, 13, 27, 49, 0,
  7, 19, 1, 1, 1, 15, 7, 5, 127,
  7, 22, 1, 3, 7, 7, 21, 61, 127,
  7, 25, 1, 1, 5, 11, 27, 53, 69,
  7, 37, 1, 3, 1, 7, 11, 29, 17,
]);

const PRIMES_TABLE_LEN: i32 = 50;
// prettier-ignore
const PRIMES_TABLE: usize = memory.data<u32>([
  2, 3, 5, 7, 11, 13, 17, 19, 23, 29,
  31, 37, 41, 43, 47, 53, 59, 61, 67, 71,
  73, 79, 83, 89, 97, 101, 103, 107, 109, 113,
  127, 131, 137, 139, 149, 151, 157, 163, 167, 173,
  179, 181, 191, 193, 197, 199, 211, 223, 227, 229,
]);

function nthPrime(dimIdx: i32): u32 {
  if (dimIdx < PRIMES_TABLE_LEN) {
    return load<u32>(PRIMES_TABLE + (<usize>dimIdx << 2));
  }
  let count = PRIMES_TABLE_LEN;
  let candidate: u32 = 231;
  while (true) {
    let isPrime = true;
    for (let f: u32 = 3; f * f <= candidate; f += 2) {
      if (candidate % f == 0) {
        isPrime = false;
        break;
      }
    }
    if (isPrime) {
      if (count == dimIdx) return candidate;
      count++;
    }
    candidate += 2;
  }
}

/**
 * Generates nSamples quasi-Monte Carlo points in [0, 1)^dim (row-major f64 into outPtr).
 * sequenceKind:
 *   0 = Sobol' Gray-code sequence (with initial skip)
 *   1 = Halton prime-base Van der Corput sequence (1-based index = skip + 1 + i)
 * Returns nSamples on success, or 0 on invalid arguments.
 */
export function uq_sobol_halton_samples(
  sequenceKind: i32,
  nSamples: i32,
  dim: i32,
  skip: i32,
  outPtr: usize,
): i32 {
  if (nSamples <= 0 || dim <= 0) return 0;
  const effSkip = skip > 0 ? skip : 0;

  if (sequenceKind == 1) {
    const basesPtr = heap.alloc(<usize>dim << 2);
    for (let d: i32 = 0; d < dim; d++) {
      store<u32>(basesPtr + (<usize>d << 2), nthPrime(d));
    }

    for (let i: i32 = 0; i < nSamples; i++) {
      const idx: u64 = <u64>(effSkip + 1 + i);
      const rowOff = outPtr + (<usize>(i * dim) << 3);
      for (let d: i32 = 0; d < dim; d++) {
        const base = load<u32>(basesPtr + (<usize>d << 2));
        const invBase: f64 = 1.0 / <f64>base;
        let invBaseN: f64 = invBase;
        let acc: f64 = 0.0;
        let k: u64 = idx;
        while (k > 0) {
          const digit = <u32>(k % <u64>base);
          acc += <f64>digit * invBaseN;
          k /= <u64>base;
          invBaseN *= invBase;
        }
        store<f64>(rowOff + (<usize>d << 3), acc);
      }
    }

    heap.free(basesPtr);
    return nSamples;
  }

  // Sobol' Gray-code sequence
  const BITS: i32 = 32;
  const vPtr = heap.alloc(<usize>(dim * BITS) << 2);
  const xPtr = heap.alloc(<usize>dim << 2);
  memory.fill(xPtr, 0, <usize>dim << 2);

  // Dimension 0: Van der Corput base 2
  for (let b: i32 = 0; b < BITS; b++) {
    store<u32>(vPtr + (<usize>b << 2), <u32>1 << (BITS - 1 - b));
  }

  // Dimensions 1..dim-1
  for (let d: i32 = 1; d < dim; d++) {
    const vdOff = vPtr + (<usize>(d * BITS) << 2);
    if (d - 1 >= SOBOL_TABLE_ROWS) {
      for (let b: i32 = 0; b < BITS; b++) {
        store<u32>(vdOff + (<usize>b << 2), <u32>1 << (BITS - 1 - b));
      }
      continue;
    }

    const rowOff = SOBOL_DN_TABLE + (<usize>((d - 1) * SOBOL_ROW_STRIDE) << 2);
    const s = <i32>load<u32>(rowOff);
    const a = load<u32>(rowOff + 4);
    for (let b: i32 = 0; b < s && b < BITS; b++) {
      const m = load<u32>(rowOff + (<usize>(b + 2) << 2));
      store<u32>(vdOff + (<usize>b << 2), m << (BITS - 1 - b));
    }
    for (let b: i32 = s; b < BITS; b++) {
      const vPrevS = load<u32>(vdOff + (<usize>(b - s) << 2));
      let val = vPrevS ^ (vPrevS >>> s);
      for (let k: i32 = 1; k < s; k++) {
        if ((a & (<u32>1 << (s - 1 - k))) != 0) {
          val ^= load<u32>(vdOff + (<usize>(b - k) << 2));
        }
      }
      store<u32>(vdOff + (<usize>b << 2), val);
    }
  }

  let seqIndex: u32 = 0;
  for (let sIdx: i32 = 0; sIdx < effSkip; sIdx++) {
    seqIndex++;
    const c = <i32>ctz<u32>(seqIndex);
    for (let d: i32 = 0; d < dim; d++) {
      const xOff = xPtr + (<usize>d << 2);
      store<u32>(xOff, load<u32>(xOff) ^ load<u32>(vPtr + (<usize>(d * BITS + c) << 2)));
    }
  }

  const inv2Pow32: f64 = 1.0 / 4294967296.0;
  for (let i: i32 = 0; i < nSamples; i++) {
    seqIndex++;
    const c = <i32>ctz<u32>(seqIndex);
    const rowOff = outPtr + (<usize>(i * dim) << 3);
    for (let d: i32 = 0; d < dim; d++) {
      const xOff = xPtr + (<usize>d << 2);
      const nextX = load<u32>(xOff) ^ load<u32>(vPtr + (<usize>(d * BITS + c) << 2));
      store<u32>(xOff, nextX);
      store<f64>(rowOff + (<usize>d << 3), <f64>nextX * inv2Pow32);
    }
  }

  heap.free(vPtr);
  heap.free(xPtr);
  return nSamples;
}
