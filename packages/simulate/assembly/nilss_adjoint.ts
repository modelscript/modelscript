// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * NILSS (Non-Intrusive Least-Squares Shadowing) Chaotic Adjoint WebAssembly Kernels (`@modelscript/simulate`).
 * Backs `packages/simulate/src/cfd/nilss-adjoint.ts`.
 *
 * Matrix layouts match `nilss-adjoint.ts`:
 *  - `nilss_modifiedGramSchmidtQR`: `qPtr` stores `m` contiguous columns of length `n`
 *    (column-major `n x m`, column `j` at `qPtr + (j * n) * 8`), `rPtr` is row-major `m x m` (`R[i * m + j]`).
 *  - `nilss_solveBlockTridiagonal`: `aPtr` (sub-diagonal `L[i]`), `bPtr` (diagonal `D[i]`),
 *    `cPtr` (super-diagonal `U[i]`) are `numBlocks` row-major `m x m` blocks (`block i` at `i * m * m`),
 *    `dPtr` (`rhs[i]`) and `xPtr` (`x[i]`) are `numBlocks` vectors of length `m` (`block i` at `i * m`).
 */

import { luFactorize, luSolve, matMulF64 } from "../../wasm-core/assembly/linalg/dense";
import { dotF64Simd } from "../../wasm-core/assembly/linalg/simd";
import { ensureScratchSlot } from "../../wasm-core/assembly/memory/buffer";

const _nilssScratchSlot: usize = memory.data(16);

@inline
function axpyNegSimd(dstPtr: usize, srcPtr: usize, alpha: f64, n: i32): void {
  const vAlpha = f64x2.splat(alpha);
  let k: i32 = 0;
  const limit = n & ~1;
  for (; k < limit; k += 2) {
    const off = <usize>k << 3;
    const vd = v128.load(dstPtr + off);
    const vs = v128.load(srcPtr + off);
    v128.store(dstPtr + off, f64x2.sub(vd, f64x2.mul(vAlpha, vs)));
  }
  if (k < n) {
    const off = <usize>k << 3;
    store<f64>(dstPtr + off, load<f64>(dstPtr + off) - alpha * load<f64>(srcPtr + off));
  }
}

@inline
function scaleVecSimd(ptr: usize, scale: f64, n: i32): void {
  const vScale = f64x2.splat(scale);
  let k: i32 = 0;
  const limit = n & ~1;
  for (; k < limit; k += 2) {
    const off = <usize>k << 3;
    v128.store(ptr + off, f64x2.mul(v128.load(ptr + off), vScale));
  }
  if (k < n) {
    const off = <usize>k << 3;
    store<f64>(ptr + off, load<f64>(ptr + off) * scale);
  }
}

/**
 * Two-pass Modified Gram-Schmidt QR (Kahan-Parlett re-orthogonalization) in-place on `qPtr` (`n x m` col-major),
 * writing upper-triangular `R` (`m x m` row-major) into `rPtr`.
 */
export function nilss_modifiedGramSchmidtQR(qPtr: usize, rPtr: usize, n: i32, m: i32): i32 {
  if (n < 0 || m < 0) return 0;
  if (m == 0) return 1;
  if (rPtr == 0 || (n > 0 && qPtr == 0)) return 0;

  memory.fill(rPtr, 0, (<usize>m * <usize>m) << 3);

  const colBytes = <usize>n << 3;
  for (let j: i32 = 0; j < m; j++) {
    const vjPtr = qPtr + <usize>j * colBytes;

    // First orthogonalization pass
    for (let i: i32 = 0; i < j; i++) {
      const qiPtr = qPtr + <usize>i * colBytes;
      const rij = dotF64Simd(qiPtr, vjPtr, n);
      store<f64>(rPtr + ((<usize>i * <usize>m + <usize>j) << 3), rij);
      axpyNegSimd(vjPtr, qiPtr, rij, n);
    }

    // Second re-orthogonalization pass (Kahan-Parlett)
    for (let i: i32 = 0; i < j; i++) {
      const qiPtr = qPtr + <usize>i * colBytes;
      const corr = dotF64Simd(qiPtr, vjPtr, n);
      const rOff = rPtr + ((<usize>i * <usize>m + <usize>j) << 3);
      store<f64>(rOff, load<f64>(rOff) + corr);
      axpyNegSimd(vjPtr, qiPtr, corr, n);
    }

    const rjj = Math.sqrt(dotF64Simd(vjPtr, vjPtr, n));
    store<f64>(rPtr + ((<usize>j * <usize>m + <usize>j) << 3), rjj);

    if (rjj > 1e-15) {
      scaleVecSimd(vjPtr, 1.0 / rjj, n);
    } else {
      memory.fill(vjPtr, 0, colBytes);
      if (j < n) {
        store<f64>(vjPtr + (<usize>j << 3), 1.0);
      }
    }
  }

  return 1;
}

/**
 * Gauss-Jordan fallback with `tol = 1e-30` matching `invertDenseMatrix(..., 1e-30)`
 * when `luFactorize` rejects tiny pivots `< 1e-15`. Zeroes `invPtr` if singular.
 */
function gaussJordanInvertFallback(matPtr: usize, workPtr: usize, invPtr: usize, m: i32): void {
  const mmBytes = (<usize>m * <usize>m) << 3;
  memory.copy(workPtr, matPtr, mmBytes);
  memory.fill(invPtr, 0, mmBytes);
  for (let i: i32 = 0; i < m; i++) {
    store<f64>(invPtr + ((<usize>i * <usize>m + <usize>i) << 3), 1.0);
  }

  for (let col: i32 = 0; col < m; col++) {
    let pivotRow = col;
    let maxAbs = Math.abs(load<f64>(workPtr + ((<usize>col * <usize>m + <usize>col) << 3)));
    for (let row: i32 = col + 1; row < m; row++) {
      const v = Math.abs(load<f64>(workPtr + ((<usize>row * <usize>m + <usize>col) << 3)));
      if (v > maxAbs) {
        maxAbs = v;
        pivotRow = row;
      }
    }
    if (!(maxAbs > 1e-30)) {
      memory.fill(invPtr, 0, mmBytes);
      return;
    }

    if (pivotRow != col) {
      for (let j: i32 = 0; j < m; j++) {
        const cOff = (<usize>col * <usize>m + <usize>j) << 3;
        const pOff = (<usize>pivotRow * <usize>m + <usize>j) << 3;
        const tm = load<f64>(workPtr + cOff);
        store<f64>(workPtr + cOff, load<f64>(workPtr + pOff));
        store<f64>(workPtr + pOff, tm);

        const ti = load<f64>(invPtr + cOff);
        store<f64>(invPtr + cOff, load<f64>(invPtr + pOff));
        store<f64>(invPtr + pOff, ti);
      }
    }

    const invDiag = 1.0 / load<f64>(workPtr + ((<usize>col * <usize>m + <usize>col) << 3));
    for (let j: i32 = 0; j < m; j++) {
      const off = (<usize>col * <usize>m + <usize>j) << 3;
      store<f64>(workPtr + off, load<f64>(workPtr + off) * invDiag);
      store<f64>(invPtr + off, load<f64>(invPtr + off) * invDiag);
    }

    for (let row: i32 = 0; row < m; row++) {
      if (row == col) continue;
      const factor = load<f64>(workPtr + ((<usize>row * <usize>m + <usize>col) << 3));
      if (factor == 0.0) continue;
      for (let j: i32 = 0; j < m; j++) {
        const rOff = (<usize>row * <usize>m + <usize>j) << 3;
        const cOff = (<usize>col * <usize>m + <usize>j) << 3;
        store<f64>(workPtr + rOff, load<f64>(workPtr + rOff) - factor * load<f64>(workPtr + cOff));
        store<f64>(invPtr + rOff, load<f64>(invPtr + rOff) - factor * load<f64>(invPtr + cOff));
      }
    }
  }
}

@inline
function invertBlockMatrix(
  matPtr: usize,
  invPtr: usize,
  luPtr: usize,
  pivPtr: usize,
  basisPtr: usize,
  colOutPtr: usize,
  m: i32,
): void {
  if (luFactorize(matPtr, luPtr, pivPtr, m)) {
    const mBytes = <usize>m << 3;
    for (let col: i32 = 0; col < m; col++) {
      memory.fill(basisPtr, 0, mBytes);
      store<f64>(basisPtr + (<usize>col << 3), 1.0);
      luSolve(luPtr, pivPtr, m, basisPtr, colOutPtr);
      for (let row: i32 = 0; row < m; row++) {
        store<f64>(
          invPtr + ((<usize>row * <usize>m + <usize>col) << 3),
          load<f64>(colOutPtr + (<usize>row << 3)),
        );
      }
    }
  } else {
    gaussJordanInvertFallback(matPtr, luPtr, invPtr, m);
  }
}

/**
 * Solves block-tridiagonal linear system `L[i] x[i-1] + D[i] x[i] + U[i] x[i+1] = rhs[i]`
 * for `i = 0 .. numBlocks - 1` with `m x m` row-major blocks:
 *  - `aPtr`: `numBlocks * m * m` (`L[i]` at block `i`, block `0` unused)
 *  - `bPtr`: `numBlocks * m * m` (`D[i]` at block `i`)
 *  - `cPtr`: `numBlocks * m * m` (`U[i]` at block `i`, block `numBlocks - 1` unused)
 *  - `dPtr`: `numBlocks * m` (`rhs[i]` at block `i`)
 *  - `xPtr`: `numBlocks * m` (`x[i]` output at block `i`)
 */
export function nilss_solveBlockTridiagonal(
  aPtr: usize,
  bPtr: usize,
  cPtr: usize,
  dPtr: usize,
  xPtr: usize,
  numBlocks: i32,
  m: i32,
): i32 {
  if (numBlocks < 0 || m <= 0) return 0;
  if (numBlocks == 0) return 1;
  if (bPtr == 0 || dPtr == 0 || xPtr == 0) return 0;
  if (numBlocks > 1 && (aPtr == 0 || cPtr == 0)) return 0;

  const um = <usize>m;
  const umm = um * um;
  const un = <usize>numBlocks;
  const mBytes = um << 3;
  const mmBytes = umm << 3;

  // Scratch layout:
  // uPrime[numBlocks * m * m] + yPrime[numBlocks * m] + dMod[m*m] + inv[m*m] + lu[m*m] + tmpMat[m*m]
  // + rhsMod[m] + tmpVec[m] + basis[m] + colOut[m] + piv[ceil(m/2) f64]
  const pivF64Words = (<usize>m + 1) >> 1;
  const totalF64Words = un * umm + un * um + 4 * umm + 4 * um + pivF64Words;
  const scratch = ensureScratchSlot(_nilssScratchSlot, totalF64Words << 3);

  const uPrimePtr = scratch;
  const yPrimePtr = uPrimePtr + un * mmBytes;
  const dModPtr = yPrimePtr + un * mBytes;
  const invPtr = dModPtr + mmBytes;
  const luPtr = invPtr + mmBytes;
  const tmpMatPtr = luPtr + mmBytes;
  const rhsModPtr = tmpMatPtr + mmBytes;
  const tmpVecPtr = rhsModPtr + mBytes;
  const basisPtr = tmpVecPtr + mBytes;
  const colOutPtr = basisPtr + mBytes;
  const pivPtr = colOutPtr + mBytes;

  // Forward sweep: block 0
  invertBlockMatrix(bPtr, invPtr, luPtr, pivPtr, basisPtr, colOutPtr, m);
  if (numBlocks > 1) {
    matMulF64(invPtr, cPtr, m, m, m, false, false, uPrimePtr);
  }
  matMulF64(invPtr, dPtr, m, m, 1, false, false, yPrimePtr);

  // Forward sweep: blocks 1 .. numBlocks - 1
  for (let i: i32 = 1; i < numBlocks; i++) {
    const ui = <usize>i;
    const lIPtr = aPtr + ui * mmBytes;
    const dIPtr = bPtr + ui * mmBytes;
    const cIPtr = cPtr + ui * mmBytes;
    const rhsIPtr = dPtr + ui * mBytes;
    const uPrevPtr = uPrimePtr + (ui - 1) * mmBytes;
    const yPrevPtr = yPrimePtr + (ui - 1) * mBytes;
    const uCurrPtr = uPrimePtr + ui * mmBytes;
    const yCurrPtr = yPrimePtr + ui * mBytes;

    // D_mod = D[i] - L[i] * uPrime[i - 1]
    matMulF64(lIPtr, uPrevPtr, m, m, m, false, false, tmpMatPtr);
    for (let k: usize = 0; k < umm; k++) {
      const k8 = k << 3;
      store<f64>(dModPtr + k8, load<f64>(dIPtr + k8) - load<f64>(tmpMatPtr + k8));
    }

    invertBlockMatrix(dModPtr, invPtr, luPtr, pivPtr, basisPtr, colOutPtr, m);
    if (i < numBlocks - 1) {
      matMulF64(invPtr, cIPtr, m, m, m, false, false, uCurrPtr);
    }

    // rhs_mod = rhs[i] - L[i] * yPrime[i - 1]
    matMulF64(lIPtr, yPrevPtr, m, m, 1, false, false, tmpVecPtr);
    for (let k: i32 = 0; k < m; k++) {
      const k8 = <usize>k << 3;
      store<f64>(rhsModPtr + k8, load<f64>(rhsIPtr + k8) - load<f64>(tmpVecPtr + k8));
    }
    matMulF64(invPtr, rhsModPtr, m, m, 1, false, false, yCurrPtr);
  }

  // Backward substitution
  const lastOff = <usize>(numBlocks - 1) * mBytes;
  memory.copy(xPtr + lastOff, yPrimePtr + lastOff, mBytes);
  for (let i: i32 = numBlocks - 2; i >= 0; i--) {
    const ui = <usize>i;
    const uCurrPtr = uPrimePtr + ui * mmBytes;
    const xNextPtr = xPtr + (ui + 1) * mBytes;
    const xCurrPtr = xPtr + ui * mBytes;
    const yCurrPtr = yPrimePtr + ui * mBytes;
    matMulF64(uCurrPtr, xNextPtr, m, m, 1, false, false, tmpVecPtr);
    for (let k: i32 = 0; k < m; k++) {
      const k8 = <usize>k << 3;
      store<f64>(xCurrPtr + k8, load<f64>(yCurrPtr + k8) - load<f64>(tmpVecPtr + k8));
    }
  }

  return 1;
}
