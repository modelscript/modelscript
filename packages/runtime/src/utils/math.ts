// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Zero-dependency dense matrix and Float64 vector utilities shared across runtime solvers and analysis.
 */

/**
 * Inverts a row-major `n x n` dense `Float64Array` matrix using Gauss-Jordan elimination with partial pivoting.
 * Returns `null` if the matrix is singular, malformed, or contains non-finite pivots.
 */
export function invertDenseMatrix(A: Float64Array, n: number, tol = 1e-15): Float64Array | null {
  if (n === 0) return new Float64Array(0);
  if (n < 0 || !Number.isInteger(n) || A.length < n * n) return null;

  const M = new Float64Array(A.subarray(0, n * n));
  const inv = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    inv[i * n + i] = 1.0;
  }

  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let maxAbs = Math.abs(M[col * n + col]!);
    for (let row = col + 1; row < n; row++) {
      const v = Math.abs(M[row * n + col]!);
      if (v > maxAbs) {
        maxAbs = v;
        pivotRow = row;
      }
    }
    if (!(maxAbs > tol)) return null;

    if (pivotRow !== col) {
      for (let j = 0; j < n; j++) {
        const tm = M[col * n + j]!;
        M[col * n + j] = M[pivotRow * n + j]!;
        M[pivotRow * n + j] = tm;

        const ti = inv[col * n + j]!;
        inv[col * n + j] = inv[pivotRow * n + j]!;
        inv[pivotRow * n + j] = ti;
      }
    }

    const invDiag = 1.0 / M[col * n + col]!;
    for (let j = 0; j < n; j++) {
      M[col * n + j] = M[col * n + j]! * invDiag;
      inv[col * n + j] = inv[col * n + j]! * invDiag;
    }

    for (let row = 0; row < n; row++) {
      if (row === col) continue;
      const factor = M[row * n + col]!;
      if (factor === 0) continue;
      for (let j = 0; j < n; j++) {
        M[row * n + j] = M[row * n + j]! - factor * M[col * n + j]!;
        inv[row * n + j] = inv[row * n + j]! - factor * inv[col * n + j]!;
      }
    }
  }

  return inv;
}

/**
 * Inverts a 2D square matrix `number[][]` using Gauss-Jordan elimination with partial pivoting.
 * Returns `null` if `A` is non-square, singular, or contains non-finite pivots.
 */
export function invertSquareMatrix2D(A: number[][], tol = 1e-15): number[][] | null {
  const n = A.length;
  if (n === 0) return [];

  const flat = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    const row = A[i];
    if (!row || row.length !== n) return null;
    for (let j = 0; j < n; j++) {
      flat[i * n + j] = row[j]!;
    }
  }

  const invFlat = invertDenseMatrix(flat, n, tol);
  if (!invFlat) return null;

  const out: number[][] = new Array(n);
  for (let i = 0; i < n; i++) {
    const row = new Array<number>(n);
    for (let j = 0; j < n; j++) {
      row[j] = invFlat[i * n + j]!;
    }
    out[i] = row;
  }
  return out;
}

/**
 * Computes the Euclidean inner (dot) product of two `Float64Array` vectors.
 */
export function dotFloat64(a: Float64Array, b: Float64Array): number {
  const len = Math.min(a.length, b.length);
  let sum = 0.0;
  for (let i = 0; i < len; i++) {
    sum += a[i]! * b[i]!;
  }
  return sum;
}
