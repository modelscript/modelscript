// SPDX-License-Identifier: AGPL-3.0-or-later
// Dense BLAS-style kernels (f32/f64), LU, Cholesky, QR decompositions, and iterative
// linear solvers (Conjugate Gradient & BiCGSTAB for dense and CSR sparse matrices).
// Zero hidden allocations: all scratch/output buffers are caller-provided.

import { absF32, fabs, sqrtF32, sqrtF64 } from "../math/elementary";
import { CsrMatrix, csrMatVec } from "../math/sparse-matrix";

// ============================================================================
// BLAS Level 1 & 2 & 3 (f64 & f32)
// ============================================================================

export function dotF64(n: i32, x: ptr<f64>, y: ptr<f64>): f64 {
  let acc: f64 = 0.0;
  for (let i: i32 = 0; i < n; i += 1) {
    acc += x[i] * y[i];
  }
  return acc;
}

export function dotF32(n: i32, x: ptr<f32>, y: ptr<f32>): f32 {
  let acc: f32 = 0.0f32;
  for (let i: i32 = 0; i < n; i += 1) {
    acc = acc + x[i] * y[i];
  }
  return acc;
}

export function norm2F64(n: i32, x: ptr<f64>): f64 {
  return sqrtF64(dotF64(n, x, x));
}

export function norm2F32(n: i32, x: ptr<f32>): f32 {
  return sqrtF32(dotF32(n, x, x));
}

// y = alpha * x + y
export function axpyF64(n: i32, alpha: f64, x: ptr<f64>, y: ptr<f64>): void {
  for (let i: i32 = 0; i < n; i += 1) {
    y[i] += alpha * x[i];
  }
}

export function axpyF32(n: i32, alpha: f32, x: ptr<f32>, y: ptr<f32>): void {
  for (let i: i32 = 0; i < n; i += 1) {
    y[i] = y[i] + alpha * x[i];
  }
}

export function scalF64(n: i32, alpha: f64, x: ptr<f64>): void {
  for (let i: i32 = 0; i < n; i += 1) {
    x[i] *= alpha;
  }
}

export function scalF32(n: i32, alpha: f32, x: ptr<f32>): void {
  for (let i: i32 = 0; i < n; i += 1) {
    x[i] = x[i] * alpha;
  }
}

// y = alpha * A * x + beta * y (A is m x n row-major)
export function gemvF64(m: i32, n: i32, alpha: f64, a: ptr<f64>, x: ptr<f64>, beta: f64, y: ptr<f64>): void {
  for (let r: i32 = 0; r < m; r += 1) {
    let rowOff: i32 = r * n;
    let acc: f64 = 0.0;
    for (let c: i32 = 0; c < n; c += 1) {
      acc += a[rowOff + c] * x[c];
    }
    y[r] = alpha * acc + (0.0 if beta == 0.0 else beta * y[r]);
  }
}

export function gemvF32(m: i32, n: i32, alpha: f32, a: ptr<f32>, x: ptr<f32>, beta: f32, y: ptr<f32>): void {
  for (let r: i32 = 0; r < m; r += 1) {
    let rowOff: i32 = r * n;
    let acc: f32 = 0.0f32;
    for (let c: i32 = 0; c < n; c += 1) {
      acc = acc + a[rowOff + c] * x[c];
    }
    y[r] = alpha * acc + ((0.0f32) if beta == (0.0f32) else beta * y[r]);
  }
}

// C = alpha * A * B + beta * C (A: m x k, B: k x n, C: m x n row-major)
export function gemmF64(
  m: i32,
  n: i32,
  k: i32,
  alpha: f64,
  a: ptr<f64>,
  b: ptr<f64>,
  beta: f64,
  c: ptr<f64>
): void {
  for (let i: i32 = 0; i < m; i += 1) {
    let cOff: i32 = i * n;
    let aOff: i32 = i * k;
    for (let j: i32 = 0; j < n; j += 1) {
      c[cOff + j] = 0.0 if beta == 0.0 else beta * c[cOff + j];
    }
    for (let p: i32 = 0; p < k; p += 1) {
      let aik: f64 = alpha * a[aOff + p];
      let bOff: i32 = p * n;
      let j: i32 = 0;
      while (j + 4 <= n) {
        c[cOff + j] += aik * b[bOff + j];
        c[cOff + j + 1] += aik * b[bOff + j + 1];
        c[cOff + j + 2] += aik * b[bOff + j + 2];
        c[cOff + j + 3] += aik * b[bOff + j + 3];
        j += 4;
      }
      while (j < n) {
        c[cOff + j] += aik * b[bOff + j];
        j += 1;
      }
    }
  }
}

export function gemmF32(
  m: i32,
  n: i32,
  k: i32,
  alpha: f32,
  a: ptr<f32>,
  b: ptr<f32>,
  beta: f32,
  c: ptr<f32>
): void {
  for (let i: i32 = 0; i < m; i += 1) {
    let cOff: i32 = i * n;
    let aOff: i32 = i * k;
    for (let j: i32 = 0; j < n; j += 1) {
      c[cOff + j] = (0.0f32) if beta == (0.0f32) else beta * c[cOff + j];
    }
    for (let p: i32 = 0; p < k; p += 1) {
      let aik: f32 = alpha * a[aOff + p];
      let bOff: i32 = p * n;
      let j: i32 = 0;
      while (j + 4 <= n) {
        c[cOff + j] = c[cOff + j] + aik * b[bOff + j];
        c[cOff + j + 1] = c[cOff + j + 1] + aik * b[bOff + j + 1];
        c[cOff + j + 2] = c[cOff + j + 2] + aik * b[bOff + j + 2];
        c[cOff + j + 3] = c[cOff + j + 3] + aik * b[bOff + j + 3];
        j += 4;
      }
      while (j < n) {
        c[cOff + j] = c[cOff + j] + aik * b[bOff + j];
        j += 1;
      }
    }
  }
}

// ============================================================================
// Dense Matrix Decompositions (f64)
// ============================================================================

// In-place Cholesky factorization A = L * L^T for symmetric positive-definite n x n matrix.
// Lower triangle of `a` is overwritten with L; upper triangle untouched.
// Returns true on success, false if not positive-definite.
export function choleskyFactorF64(n: i32, a: ptr<f64>): bool {
  if (n <= 0) return false;
  for (let i: i32 = 0; i < n; i += 1) {
    for (let j: i32 = 0; j <= i; j += 1) {
      let sum: f64 = a[i * n + j];
      for (let k: i32 = 0; k < j; k += 1) {
        sum -= a[i * n + k] * a[j * n + k];
      }
      if (i == j) {
        if (sum <= 0.0) return false;
        a[i * n + i] = sqrtF64(sum);
      } else {
        a[i * n + j] = sum / a[j * n + j];
      }
    }
  }
  return true;
}

// Solve (L * L^T) * x = b given lower-triangular Cholesky factor L in `l`.
export function choleskySolveF64(n: i32, l: ptr<f64>, b: ptr<f64>, outX: ptr<f64>): void {
  // Forward substitution: L * y = b
  for (let i: i32 = 0; i < n; i += 1) {
    let sum: f64 = b[i];
    for (let k: i32 = 0; k < i; k += 1) {
      sum -= l[i * n + k] * outX[k];
    }
    outX[i] = sum / l[i * n + i];
  }
  // Backward substitution: L^T * x = y
  let i: i32 = n - 1;
  while (i >= 0) {
    let sum: f64 = outX[i];
    for (let k: i32 = i + 1; k < n; k += 1) {
      sum -= l[k * n + i] * outX[k];
    }
    outX[i] = sum / l[i * n + i];
    i -= 1;
  }
}

// In-place LU factorization with partial pivoting: P * A = L * U.
// `piv` must have length >= n. Returns true if nonsingular.
export function luFactorF64(n: i32, a: ptr<f64>, piv: ptr<i32>): bool {
  if (n <= 0) return false;
  for (let i: i32 = 0; i < n; i += 1) piv[i] = i;

  for (let k: i32 = 0; k < n; k += 1) {
    let pRow: i32 = k;
    let maxV: f64 = fabs(a[k * n + k]);
    for (let i: i32 = k + 1; i < n; i += 1) {
      let cand: f64 = fabs(a[i * n + k]);
      if (cand > maxV) {
        maxV = cand;
        pRow = i;
      }
    }
    if (maxV < 1.0e-14) return false;

    if (pRow != k) {
      let tmpP: i32 = piv[k];
      piv[k] = piv[pRow];
      piv[pRow] = tmpP;
      for (let j: i32 = 0; j < n; j += 1) {
        let tmp: f64 = a[k * n + j];
        a[k * n + j] = a[pRow * n + j];
        a[pRow * n + j] = tmp;
      }
    }

    let diag: f64 = a[k * n + k];
    for (let i: i32 = k + 1; i < n; i += 1) {
      let factor: f64 = a[i * n + k] / diag;
      a[i * n + k] = factor;
      for (let j: i32 = k + 1; j < n; j += 1) {
        a[i * n + j] -= factor * a[k * n + j];
      }
    }
  }
  return true;
}

// Solve A * x = b using precomputed LU factor (`lu`, `piv`).
export function luSolveF64(n: i32, lu: ptr<f64>, piv: ptr<i32>, b: ptr<f64>, outX: ptr<f64>): void {
  for (let i: i32 = 0; i < n; i += 1) {
    outX[i] = b[piv[i]];
  }
  // Forward: L * y = P * b (unit diagonal)
  for (let i: i32 = 0; i < n; i += 1) {
    let sum: f64 = outX[i];
    for (let j: i32 = 0; j < i; j += 1) {
      sum -= lu[i * n + j] * outX[j];
    }
    outX[i] = sum;
  }
  // Backward: U * x = y
  let i: i32 = n - 1;
  while (i >= 0) {
    let sum: f64 = outX[i];
    for (let j: i32 = i + 1; j < n; j += 1) {
      sum -= lu[i * n + j] * outX[j];
    }
    outX[i] = sum / lu[i * n + i];
    i -= 1;
  }
}

// Modified Gram-Schmidt QR factorization of m x n matrix A (m >= n): A = Q * R.
// `q` (m x n) is initialized to a copy of A and overwritten with Q.
// `r` (n x n) is overwritten with upper-triangular R.
export function qrFactorF64(m: i32, n: i32, a: ptr<f64>, q: ptr<f64>, r: ptr<f64>): bool {
  if (m < n || n <= 0) return false;
  for (let i: i32 = 0; i < m * n; i += 1) q[i] = a[i];
  for (let i: i32 = 0; i < n * n; i += 1) r[i] = 0.0;

  for (let k: i32 = 0; k < n; k += 1) {
    let normSq: f64 = 0.0;
    for (let i: i32 = 0; i < m; i += 1) {
      let v: f64 = q[i * n + k];
      normSq += v * v;
    }
    let rkk: f64 = sqrtF64(normSq);
    if (rkk < 1.0e-14) return false;
    r[k * n + k] = rkk;
    let invRkk: f64 = 1.0 / rkk;
    for (let i: i32 = 0; i < m; i += 1) {
      q[i * n + k] *= invRkk;
    }
    for (let j: i32 = k + 1; j < n; j += 1) {
      let dot: f64 = 0.0;
      for (let i: i32 = 0; i < m; i += 1) {
        dot += q[i * n + k] * q[i * n + j];
      }
      r[k * n + j] = dot;
      for (let i: i32 = 0; i < m; i += 1) {
        q[i * n + j] -= dot * q[i * n + k];
      }
    }
  }
  return true;
}

// Solve least-squares min ||A x - b||_2 using QR factors Q (m x n), R (n x n).
export function qrSolveF64(m: i32, n: i32, q: ptr<f64>, r: ptr<f64>, b: ptr<f64>, outX: ptr<f64>): void {
  // Compute y = Q^T * b into outX[0..n-1]
  for (let j: i32 = 0; j < n; j += 1) {
    let acc: f64 = 0.0;
    for (let i: i32 = 0; i < m; i += 1) {
      acc += q[i * n + j] * b[i];
    }
    outX[j] = acc;
  }
  // Back-substitute R * x = y
  let i: i32 = n - 1;
  while (i >= 0) {
    let sum: f64 = outX[i];
    for (let j: i32 = i + 1; j < n; j += 1) {
      sum -= r[i * n + j] * outX[j];
    }
    outX[i] = sum / r[i * n + i];
    i -= 1;
  }
}

// ============================================================================
// Iterative Linear Solvers (CG & BiCGSTAB)
// ============================================================================

// Conjugate Gradient for SPD dense system A * x = b.
// `work` must have length >= 3 * n (stores r, p, Ap).
// Returns iteration count (> 0) if converged, or -1 if maxIter reached.
export function cgSolveDenseF64(
  n: i32,
  a: ptr<f64>,
  b: ptr<f64>,
  x: ptr<f64>,
  work: ptr<f64>,
  maxIter: i32,
  tol: f64
): i32 {
  let r: ptr<f64> = work;
  let p: ptr<f64> = ((work as usize) + ((n * 8) as usize)) as ptr<f64>;
  let ap: ptr<f64> = ((work as usize) + ((2 * n * 8) as usize)) as ptr<f64>;

  // r = b - A*x
  gemvF64(n, n, 1.0, a, x, 0.0, ap);
  for (let i: i32 = 0; i < n; i += 1) {
    r[i] = b[i] - ap[i];
    p[i] = r[i];
  }
  let rsOld: f64 = dotF64(n, r, r);
  let tolSq: f64 = tol * tol;
  if (rsOld <= tolSq) return 0;

  for (let iter: i32 = 1; iter <= maxIter; iter += 1) {
    gemvF64(n, n, 1.0, a, p, 0.0, ap);
    let pAp: f64 = dotF64(n, p, ap);
    if (fabs(pAp) < 1.0e-30) return -1;
    let alpha: f64 = rsOld / pAp;
    axpyF64(n, alpha, p, x);
    axpyF64(n, -alpha, ap, r);
    let rsNew: f64 = dotF64(n, r, r);
    if (rsNew <= tolSq) return iter;
    let beta: f64 = rsNew / rsOld;
    for (let i: i32 = 0; i < n; i += 1) {
      p[i] = r[i] + beta * p[i];
    }
    rsOld = rsNew;
  }
  return -1;
}

// Conjugate Gradient for SPD CSR sparse system A * x = b.
// `work` must have length >= 3 * n.
export function cgSolveCsrF64(
  csrPtr: usize,
  b: ptr<f64>,
  x: ptr<f64>,
  work: ptr<f64>,
  maxIter: i32,
  tol: f64
): i32 {
  if (csrPtr == 0) return -1;
  let n: i32 = (csrPtr as CsrMatrix).rows;
  let r: ptr<f64> = work;
  let p: ptr<f64> = ((work as usize) + ((n * 8) as usize)) as ptr<f64>;
  let ap: ptr<f64> = ((work as usize) + ((2 * n * 8) as usize)) as ptr<f64>;

  csrMatVec(csrPtr, x, ap);
  for (let i: i32 = 0; i < n; i += 1) {
    r[i] = b[i] - ap[i];
    p[i] = r[i];
  }
  let rsOld: f64 = dotF64(n, r, r);
  let tolSq: f64 = tol * tol;
  if (rsOld <= tolSq) return 0;

  for (let iter: i32 = 1; iter <= maxIter; iter += 1) {
    csrMatVec(csrPtr, p, ap);
    let pAp: f64 = dotF64(n, p, ap);
    if (fabs(pAp) < 1.0e-30) return -1;
    let alpha: f64 = rsOld / pAp;
    axpyF64(n, alpha, p, x);
    axpyF64(n, -alpha, ap, r);
    let rsNew: f64 = dotF64(n, r, r);
    if (rsNew <= tolSq) return iter;
    let beta: f64 = rsNew / rsOld;
    for (let i: i32 = 0; i < n; i += 1) {
      p[i] = r[i] + beta * p[i];
    }
    rsOld = rsNew;
  }
  return -1;
}

// BiCGSTAB for general nonsymmetric CSR sparse system A * x = b.
// `work` must have length >= 6 * n (r, rHat, p, v, s, t).
export function bicgstabSolveCsrF64(
  csrPtr: usize,
  b: ptr<f64>,
  x: ptr<f64>,
  work: ptr<f64>,
  maxIter: i32,
  tol: f64
): i32 {
  if (csrPtr == 0) return -1;
  let n: i32 = (csrPtr as CsrMatrix).rows;
  let r: ptr<f64> = work;
  let rHat: ptr<f64> = ((work as usize) + ((n * 8) as usize)) as ptr<f64>;
  let p: ptr<f64> = ((work as usize) + ((2 * n * 8) as usize)) as ptr<f64>;
  let v: ptr<f64> = ((work as usize) + ((3 * n * 8) as usize)) as ptr<f64>;
  let s: ptr<f64> = ((work as usize) + ((4 * n * 8) as usize)) as ptr<f64>;
  let t: ptr<f64> = ((work as usize) + ((5 * n * 8) as usize)) as ptr<f64>;

  csrMatVec(csrPtr, x, v);
  for (let i: i32 = 0; i < n; i += 1) {
    r[i] = b[i] - v[i];
    rHat[i] = r[i];
    p[i] = 0.0;
    v[i] = 0.0;
  }

  let tolSq: f64 = tol * tol;
  if (dotF64(n, r, r) <= tolSq) return 0;

  let rhoOld: f64 = 1.0;
  let alpha: f64 = 1.0;
  let omega: f64 = 1.0;

  for (let iter: i32 = 1; iter <= maxIter; iter += 1) {
    let rhoNew: f64 = dotF64(n, rHat, r);
    if (fabs(rhoNew) < 1.0e-30) return -1;
    let beta: f64 = (rhoNew / rhoOld) * (alpha / omega);
    for (let i: i32 = 0; i < n; i += 1) {
      p[i] = r[i] + beta * (p[i] - omega * v[i]);
    }
    csrMatVec(csrPtr, p, v);
    let rHatV: f64 = dotF64(n, rHat, v);
    if (fabs(rHatV) < 1.0e-30) return -1;
    alpha = rhoNew / rHatV;

    for (let i: i32 = 0; i < n; i += 1) {
      s[i] = r[i] - alpha * v[i];
    }
    if (dotF64(n, s, s) <= tolSq) {
      axpyF64(n, alpha, p, x);
      return iter;
    }

    csrMatVec(csrPtr, s, t);
    let tt: f64 = dotF64(n, t, t);
    if (fabs(tt) < 1.0e-30) return -1;
    omega = dotF64(n, t, s) / tt;

    for (let i: i32 = 0; i < n; i += 1) {
      x[i] = x[i] + alpha * p[i] + omega * s[i];
      r[i] = s[i] - omega * t[i];
    }
    if (dotF64(n, r, r) <= tolSq) return iter;
    if (fabs(omega) < 1.0e-30) return -1;
    rhoOld = rhoNew;
  }
  return -1;
}

// ============================================================================
// f32 Cholesky & LU Factorizations
// ============================================================================

export function choleskyFactorF32(n: i32, a: ptr<f32>): bool {
  if (n <= 0) return false;
  for (let i: i32 = 0; i < n; i += 1) {
    for (let j: i32 = 0; j <= i; j += 1) {
      let sum: f32 = a[i * n + j];
      for (let k: i32 = 0; k < j; k += 1) {
        sum = sum - a[i * n + k] * a[j * n + k];
      }
      if (i == j) {
        if (sum <= (0.0f32)) return false;
        a[i * n + i] = sqrtF32(sum);
      } else {
        a[i * n + j] = sum / a[j * n + j];
      }
    }
  }
  return true;
}

export function choleskySolveF32(n: i32, l: ptr<f32>, b: ptr<f32>, outX: ptr<f32>): void {
  for (let i: i32 = 0; i < n; i += 1) {
    let sum: f32 = b[i];
    for (let k: i32 = 0; k < i; k += 1) {
      sum = sum - l[i * n + k] * outX[k];
    }
    outX[i] = sum / l[i * n + i];
  }
  let i: i32 = n - 1;
  while (i >= 0) {
    let sum: f32 = outX[i];
    for (let k: i32 = i + 1; k < n; k += 1) {
      sum = sum - l[k * n + i] * outX[k];
    }
    outX[i] = sum / l[i * n + i];
    i -= 1;
  }
}

export function luFactorF32(n: i32, a: ptr<f32>, piv: ptr<i32>): bool {
  if (n <= 0) return false;
  for (let i: i32 = 0; i < n; i += 1) piv[i] = i;
  for (let k: i32 = 0; k < n; k += 1) {
    let pRow: i32 = k;
    let maxV: f32 = absF32(a[k * n + k]);
    for (let i: i32 = k + 1; i < n; i += 1) {
      let cand: f32 = absF32(a[i * n + k]);
      if (cand > maxV) {
        maxV = cand;
        pRow = i;
      }
    }
    if (maxV < (1.0e-7 as f32)) return false;
    if (pRow != k) {
      let tmpP: i32 = piv[k];
      piv[k] = piv[pRow];
      piv[pRow] = tmpP;
      for (let j: i32 = 0; j < n; j += 1) {
        let tmp: f32 = a[k * n + j];
        a[k * n + j] = a[pRow * n + j];
        a[pRow * n + j] = tmp;
      }
    }
    let diag: f32 = a[k * n + k];
    for (let i: i32 = k + 1; i < n; i += 1) {
      let factor: f32 = a[i * n + k] / diag;
      a[i * n + k] = factor;
      for (let j: i32 = k + 1; j < n; j += 1) {
        a[i * n + j] = a[i * n + j] - factor * a[k * n + j];
      }
    }
  }
  return true;
}

export function luSolveF32(n: i32, lu: ptr<f32>, piv: ptr<i32>, b: ptr<f32>, outX: ptr<f32>): void {
  for (let i: i32 = 0; i < n; i += 1) outX[i] = b[piv[i]];
  for (let i: i32 = 0; i < n; i += 1) {
    let sum: f32 = outX[i];
    for (let j: i32 = 0; j < i; j += 1) sum = sum - lu[i * n + j] * outX[j];
    outX[i] = sum;
  }
  let i: i32 = n - 1;
  while (i >= 0) {
    let sum: f32 = outX[i];
    for (let j: i32 = i + 1; j < n; j += 1) sum = sum - lu[i * n + j] * outX[j];
    outX[i] = sum / lu[i * n + i];
    i -= 1;
  }
}

// ============================================================================
// Symmetric Eigendecomposition (Jacobi) & Thin SVD (One-Sided Jacobi) (f64)
// ============================================================================

// Computes all eigenvalues `evals[0..n-1]` (sorted descending) and eigenvectors
// (columns of `evecs`, n x n) of symmetric n x n matrix `a` (overwritten in-place).
export function jacobiEigenSymF64(
  n: i32,
  a: ptr<f64>,
  evals: ptr<f64>,
  evecs: ptr<f64>,
  maxSweeps: i32
): i32 {
  if (n <= 0) return -1;
  for (let i: i32 = 0; i < n * n; i += 1) evecs[i] = 0.0;
  for (let i: i32 = 0; i < n; i += 1) evecs[i * n + i] = 1.0;

  let sweeps: i32 = 0;
  for (let sw: i32 = 0; sw < maxSweeps; sw += 1) {
    sweeps = sw + 1;
    let maxOff: f64 = 0.0;
    for (let p: i32 = 0; p < n; p += 1) {
      for (let q: i32 = p + 1; q < n; q += 1) {
        let apq: f64 = a[p * n + q];
        let aAbs: f64 = fabs(apq);
        if (aAbs > maxOff) maxOff = aAbs;
        if (aAbs < 1.0e-14) continue;

        let app: f64 = a[p * n + p];
        let aqq: f64 = a[q * n + q];
        let tau: f64 = (aqq - app) / (2.0 * apq);
        let t: f64 = (1.0 / (tau + sqrtF64(1.0 + tau * tau))) if tau >= 0.0 else (-1.0 / (-tau + sqrtF64(1.0 + tau * tau)));
        let c: f64 = 1.0 / sqrtF64(1.0 + t * t);
        let s: f64 = t * c;

        a[p * n + p] = app - t * apq;
        a[q * n + q] = aqq + t * apq;
        a[p * n + q] = 0.0;
        a[q * n + p] = 0.0;

        for (let k: i32 = 0; k < n; k += 1) {
          if (k != p && k != q) {
            let akp: f64 = a[k * n + p];
            let akq: f64 = a[k * n + q];
            let np: f64 = c * akp - s * akq;
            let nq: f64 = s * akp + c * akq;
            a[k * n + p] = np;
            a[p * n + k] = np;
            a[k * n + q] = nq;
            a[q * n + k] = nq;
          }
          let vkp: f64 = evecs[k * n + p];
          let vkq: f64 = evecs[k * n + q];
          evecs[k * n + p] = c * vkp - s * vkq;
          evecs[k * n + q] = s * vkp + c * vkq;
        }
      }
    }
    if (maxOff < 1.0e-12) break;
  }

  for (let i: i32 = 0; i < n; i += 1) evals[i] = a[i * n + i];

  // Sort eigenvalues descending and permute columns of `evecs`
  for (let i: i32 = 0; i < n - 1; i += 1) {
    let best: i32 = i;
    for (let j: i32 = i + 1; j < n; j += 1) {
      if (evals[j] > evals[best]) best = j;
    }
    if (best != i) {
      let tmpE: f64 = evals[i];
      evals[i] = evals[best];
      evals[best] = tmpE;
      for (let k: i32 = 0; k < n; k += 1) {
        let tmpV: f64 = evecs[k * n + i];
        evecs[k * n + i] = evecs[k * n + best];
        evecs[k * n + best] = tmpV;
      }
    }
  }
  return sweeps;
}

// Thin SVD of m x n matrix A (m >= n): A = U * diag(sigma) * V^T
// `u` (m x n) starts as a copy of A and becomes U; `sigma` (n); `v` (n x n) becomes V.
export function svdF64(
  m: i32,
  n: i32,
  a: ptr<f64>,
  u: ptr<f64>,
  sigma: ptr<f64>,
  v: ptr<f64>,
  maxSweeps: i32
): i32 {
  if (m < n || n <= 0) return -1;
  for (let i: i32 = 0; i < m * n; i += 1) u[i] = a[i];
  for (let i: i32 = 0; i < n * n; i += 1) v[i] = 0.0;
  for (let i: i32 = 0; i < n; i += 1) v[i * n + i] = 1.0;

  let sweeps: i32 = 0;
  for (let sw: i32 = 0; sw < maxSweeps; sw += 1) {
    sweeps = sw + 1;
    let converged: bool = true;
    for (let p: i32 = 0; p < n; p += 1) {
      for (let q: i32 = p + 1; q < n; q += 1) {
        let app: f64 = 0.0;
        let aqq: f64 = 0.0;
        let apq: f64 = 0.0;
        for (let i: i32 = 0; i < m; i += 1) {
          let up: f64 = u[i * n + p];
          let uq: f64 = u[i * n + q];
          app += up * up;
          aqq += uq * uq;
          apq += up * uq;
        }
        if (fabs(apq) <= 1.0e-14 * sqrtF64(app * aqq)) continue;
        converged = false;
        let tau: f64 = (aqq - app) / (2.0 * apq);
        let t: f64 = (1.0 / (tau + sqrtF64(1.0 + tau * tau))) if tau >= 0.0 else (-1.0 / (-tau + sqrtF64(1.0 + tau * tau)));
        let c: f64 = 1.0 / sqrtF64(1.0 + t * t);
        let s: f64 = t * c;

        for (let i: i32 = 0; i < m; i += 1) {
          let up: f64 = u[i * n + p];
          let uq: f64 = u[i * n + q];
          u[i * n + p] = c * up - s * uq;
          u[i * n + q] = s * up + c * uq;
        }
        for (let i: i32 = 0; i < n; i += 1) {
          let vp: f64 = v[i * n + p];
          let vq: f64 = v[i * n + q];
          v[i * n + p] = c * vp - s * vq;
          v[i * n + q] = s * vp + c * vq;
        }
      }
    }
    if (converged) break;
  }

  for (let j: i32 = 0; j < n; j += 1) {
    let normSq: f64 = 0.0;
    for (let i: i32 = 0; i < m; i += 1) {
      let val: f64 = u[i * n + j];
      normSq += val * val;
    }
    let sVal: f64 = sqrtF64(normSq);
    sigma[j] = sVal;
    if (sVal > 1.0e-14) {
      let invS: f64 = 1.0 / sVal;
      for (let i: i32 = 0; i < m; i += 1) u[i * n + j] *= invS;
    }
  }
  return sweeps;
}

// Moore-Penrose pseudoinverse A^+ (n x m) of m x n matrix A (m >= n) via SVD.
// `work` must have size >= (m*n + n + n*n) f64s.
export function pinvF64(m: i32, n: i32, a: ptr<f64>, outPinv: ptr<f64>, work: ptr<f64>, rcond: f64): bool {
  if (m < n || n <= 0) return false;
  let u: ptr<f64> = work;
  let sigma: ptr<f64> = ((work as usize) + ((m * n * 8) as usize)) as ptr<f64>;
  let v: ptr<f64> = ((work as usize) + (((m * n + n) * 8) as usize)) as ptr<f64>;
  if (svdF64(m, n, a, u, sigma, v, 32) < 0) return false;

  let maxS: f64 = 0.0;
  for (let k: i32 = 0; k < n; k += 1) {
    if (sigma[k] > maxS) maxS = sigma[k];
  }
  let thresh: f64 = rcond * maxS;

  // outPinv = V * Sigma^+ * U^T (n x m)
  for (let i: i32 = 0; i < n; i += 1) {
    for (let j: i32 = 0; j < m; j += 1) {
      let acc: f64 = 0.0;
      for (let k: i32 = 0; k < n; k += 1) {
        if (sigma[k] > thresh) {
          acc += v[i * n + k] * (1.0 / sigma[k]) * u[j * n + k];
        }
      }
      outPinv[i * m + j] = acc;
    }
  }
  return true;
}
