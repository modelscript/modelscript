// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Dense linear-memory matrix/vector solvers and matrix multiplication primitives (non-SIMD).
 * Compatible with all AssemblyScript targets (with or without SIMD enabled).
 */

/**
 * Solves `A * x = b` (`n x n` row-major) in place using Gaussian elimination with partial pivoting.
 * Mutates `aPtr` and `bPtr`; writes solution to `outXPtr`. Returns `false` if singular (`|pivot| < 1e-14` or NaN).
 */
export function solveDenseLinearInPlace(aPtr: usize, bPtr: usize, n: i32, outXPtr: usize): bool {
  for (let k: i32 = 0; k < n; k++) {
    let pivotRow: i32 = k;
    let pivotVal: f64 = Math.abs(load<f64>(aPtr + ((<usize>k * <usize>n + <usize>k) << 3)));
    for (let i: i32 = k + 1; i < n; i++) {
      const v = Math.abs(load<f64>(aPtr + ((<usize>i * <usize>n + <usize>k) << 3)));
      if (v > pivotVal) {
        pivotVal = v;
        pivotRow = i;
      }
    }
    if (pivotVal < 1e-14 || isNaN(pivotVal)) return false;

    if (pivotRow != k) {
      for (let j: i32 = k; j < n; j++) {
        const o1 = aPtr + ((<usize>k * <usize>n + <usize>j) << 3);
        const o2 = aPtr + ((<usize>pivotRow * <usize>n + <usize>j) << 3);
        const tmp = load<f64>(o1);
        store<f64>(o1, load<f64>(o2));
        store<f64>(o2, tmp);
      }
      const r1 = bPtr + (<usize>k << 3);
      const r2 = bPtr + (<usize>pivotRow << 3);
      const tr = load<f64>(r1);
      store<f64>(r1, load<f64>(r2));
      store<f64>(r2, tr);
    }

    const diag = load<f64>(aPtr + ((<usize>k * <usize>n + <usize>k) << 3));
    const kRowOff = <usize>k * <usize>n;
    const bk = load<f64>(bPtr + (<usize>k << 3));
    for (let i: i32 = k + 1; i < n; i++) {
      const iRowOff = <usize>i * <usize>n;
      const factor = load<f64>(aPtr + ((iRowOff + <usize>k) << 3)) / diag;
      store<f64>(aPtr + ((iRowOff + <usize>k) << 3), 0.0);
      if (factor != 0.0) {
        for (let j: i32 = k + 1; j < n; j++) {
          const oij = aPtr + ((iRowOff + <usize>j) << 3);
          store<f64>(oij, load<f64>(oij) - factor * load<f64>(aPtr + ((kRowOff + <usize>j) << 3)));
        }
        const ri = bPtr + (<usize>i << 3);
        store<f64>(ri, load<f64>(ri) - factor * bk);
      }
    }
  }

  for (let i: i32 = n - 1; i >= 0; i--) {
    let sum = load<f64>(bPtr + (<usize>i << 3));
    const iRowOff = <usize>i * <usize>n;
    for (let j: i32 = i + 1; j < n; j++) {
      sum -= load<f64>(aPtr + ((iRowOff + <usize>j) << 3)) * load<f64>(outXPtr + (<usize>j << 3));
    }
    store<f64>(outXPtr + (<usize>i << 3), sum / load<f64>(aPtr + ((iRowOff + <usize>i) << 3)));
  }
  return true;
}

/**
 * Dense LU factorization with partial pivoting (`luPtr` stores compact `L` below diagonal + `U` on/above).
 * Preserves `matPtr` (copies into `luPtr`); records row permutation in `pivPtr` (`i32[n]`).
 */
export function luFactorize(matPtr: usize, luPtr: usize, pivPtr: usize, n: i32): bool {
  if (n <= 0) return true;
  memory.copy(luPtr, matPtr, (<usize>n * <usize>n) << 3);

  for (let i: i32 = 0; i < n; i++) {
    store<i32>(pivPtr + (<usize>i << 2), i);
  }

  for (let i: i32 = 0; i < n; i++) {
    let maxRow: i32 = i;
    let maxVal: f64 = Math.abs(load<f64>(luPtr + ((<usize>i * <usize>n + <usize>i) << 3)));

    for (let k: i32 = i + 1; k < n; k++) {
      const val = Math.abs(load<f64>(luPtr + ((<usize>k * <usize>n + <usize>i) << 3)));
      if (val > maxVal) {
        maxVal = val;
        maxRow = k;
      }
    }

    if (maxVal < 1e-15 || isNaN(maxVal)) {
      return false;
    }

    if (maxRow != i) {
      const rowI = luPtr + ((<usize>i * <usize>n) << 3);
      const rowM = luPtr + ((<usize>maxRow * <usize>n) << 3);
      for (let c: i32 = 0; c < n; c++) {
        const off = <usize>c << 3;
        const tmp = load<f64>(rowI + off);
        store<f64>(rowI + off, load<f64>(rowM + off));
        store<f64>(rowM + off, tmp);
      }
      const pI = load<i32>(pivPtr + (<usize>i << 2));
      const pM = load<i32>(pivPtr + (<usize>maxRow << 2));
      store<i32>(pivPtr + (<usize>i << 2), pM);
      store<i32>(pivPtr + (<usize>maxRow << 2), pI);
    }

    const rowI = luPtr + ((<usize>i * <usize>n) << 3);
    const pivot = load<f64>(rowI + (<usize>i << 3));
    for (let r: i32 = i + 1; r < n; r++) {
      const rowR = luPtr + ((<usize>r * <usize>n) << 3);
      const factor = load<f64>(rowR + (<usize>i << 3)) / pivot;
      store<f64>(rowR + (<usize>i << 3), factor);
      for (let c: i32 = i + 1; c < n; c++) {
        const off = <usize>c << 3;
        store<f64>(rowR + off, load<f64>(rowR + off) - factor * load<f64>(rowI + off));
      }
    }
  }

  return true;
}

/**
 * Forward/backward triangular substitution using factors produced by `luFactorize`.
 */
export function luSolve(luPtr: usize, pivPtr: usize, n: i32, bPtr: usize, outXPtr: usize): void {
  if (n <= 0) return;

  for (let i: i32 = 0; i < n; i++) {
    const p = load<i32>(pivPtr + (<usize>i << 2));
    store<f64>(outXPtr + (<usize>i << 3), load<f64>(bPtr + (<usize>p << 3)));
  }

  for (let i: i32 = 0; i < n; i++) {
    let sum = load<f64>(outXPtr + (<usize>i << 3));
    const rowI = luPtr + ((<usize>i * <usize>n) << 3);
    for (let j: i32 = 0; j < i; j++) {
      sum -= load<f64>(rowI + (<usize>j << 3)) * load<f64>(outXPtr + (<usize>j << 3));
    }
    store<f64>(outXPtr + (<usize>i << 3), sum);
  }

  for (let i: i32 = n - 1; i >= 0; i--) {
    let sum = load<f64>(outXPtr + (<usize>i << 3));
    const rowI = luPtr + ((<usize>i * <usize>n) << 3);
    for (let j: i32 = i + 1; j < n; j++) {
      sum -= load<f64>(rowI + (<usize>j << 3)) * load<f64>(outXPtr + (<usize>j << 3));
    }
    const diag = load<f64>(rowI + (<usize>i << 3));
    if (Math.abs(diag) < 1e-15 || isNaN(diag)) {
      store<f64>(outXPtr + (<usize>i << 3), NaN);
      continue;
    }
    store<f64>(outXPtr + (<usize>i << 3), sum / diag);
  }
}

/**
 * Dense row-major matrix multiplication: `out = op(A) * op(B)` of shape `(m x kDim) * (kDim x n)`.
 */
export function matMulF64(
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
