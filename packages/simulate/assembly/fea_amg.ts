// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FEA Sparse CSR, SA-AMG Smoothing & Jacobi-PCG WebAssembly Kernels (`@modelscript/simulate`).
 * Backs `packages/simulate/src/fea/amg-preconditioner.ts` and `mixed-precision-amg.ts`.
 */

import { dotF64Simd } from "../../wasm-core/assembly/linalg/simd";

/** Square CSR SpMV `y = A * x` in IEEE-754 float64. */
export function amg_spmvCsrF64(
  n: i32,
  rowPtr: usize,
  colPtr: usize,
  valPtr: usize,
  xPtr: usize,
  yPtr: usize,
): void {
  for (let i: i32 = 0; i < n; i++) {
    const start = load<i32>(rowPtr + (<usize>i << 2));
    const end = load<i32>(rowPtr + (<usize>(i + 1) << 2));
    let sum: f64 = 0.0;
    for (let k: i32 = start; k < end; k++) {
      const col = load<i32>(colPtr + (<usize>k << 2));
      sum += load<f64>(valPtr + (<usize>k << 3)) * load<f64>(xPtr + (<usize>col << 3));
    }
    store<f64>(yPtr + (<usize>i << 3), sum);
  }
}

/** Square CSR SpMV `y = A * x` in IEEE-754 float32. */
export function amg_spmvCsrF32(
  n: i32,
  rowPtr: usize,
  colPtr: usize,
  valPtr: usize,
  xPtr: usize,
  yPtr: usize,
): void {
  for (let i: i32 = 0; i < n; i++) {
    const start = load<i32>(rowPtr + (<usize>i << 2));
    const end = load<i32>(rowPtr + (<usize>(i + 1) << 2));
    let sum: f32 = 0.0;
    for (let k: i32 = start; k < end; k++) {
      const col = load<i32>(colPtr + (<usize>k << 2));
      sum += load<f32>(valPtr + (<usize>k << 2)) * load<f32>(xPtr + (<usize>col << 2));
    }
    store<f32>(yPtr + (<usize>i << 2), sum);
  }
}

/** Damped Jacobi smoother sweeps `x <- x + omega * D^{-1} * (b - A x)` in float64. */
export function amg_jacobiSmoothF64(
  n: i32,
  rowPtr: usize,
  colPtr: usize,
  valPtr: usize,
  diagInvPtr: usize,
  bPtr: usize,
  xPtr: usize,
  resPtr: usize,
  omega: f64,
  sweeps: i32,
): void {
  for (let s: i32 = 0; s < sweeps; s++) {
    amg_spmvCsrF64(n, rowPtr, colPtr, valPtr, xPtr, resPtr);
    for (let i: i32 = 0; i < n; i++) {
      const off = <usize>i << 3;
      const xNew = load<f64>(xPtr + off) + omega * load<f64>(diagInvPtr + off) * (load<f64>(bPtr + off) - load<f64>(resPtr + off));
      store<f64>(xPtr + off, xNew);
    }
  }
}

/** Damped Jacobi smoother sweeps `x <- x + omega * D^{-1} * (b - A x)` in float32. */
export function amg_jacobiSmoothF32(
  n: i32,
  rowPtr: usize,
  colPtr: usize,
  valPtr: usize,
  diagInvPtr: usize,
  bPtr: usize,
  xPtr: usize,
  resPtr: usize,
  omega: f32,
  sweeps: i32,
): void {
  for (let s: i32 = 0; s < sweeps; s++) {
    amg_spmvCsrF32(n, rowPtr, colPtr, valPtr, xPtr, resPtr);
    for (let i: i32 = 0; i < n; i++) {
      const off = <usize>i << 2;
      const xNew = load<f32>(xPtr + off) + omega * load<f32>(diagInvPtr + off) * (load<f32>(bPtr + off) - load<f32>(resPtr + off));
      store<f32>(xPtr + off, xNew);
    }
  }
}

/**
 * Full diagonal Jacobi-PCG linear solve `A * x = b` in WASM linear memory.
 * Updates `xPtr` in place. Writes `[residualNorm, convergedFlag (1.0/0.0)]` to `outMetaPtr` (16 bytes).
 * Returns iteration count performed.
 */
export function amg_pcgJacobiSolve(
  n: i32,
  rowPtr: usize,
  colPtr: usize,
  valPtr: usize,
  diagInvPtr: usize,
  bPtr: usize,
  xPtr: usize,
  tol: f64,
  maxIter: i32,
  outMetaPtr: usize,
): i32 {
  if (n <= 0) {
    store<f64>(outMetaPtr, 0.0);
    store<f64>(outMetaPtr + 8, 1.0);
    return 0;
  }

  const bNorm = Math.sqrt(dotF64Simd(bPtr, bPtr, n));
  if (bNorm == 0.0) {
    store<f64>(outMetaPtr, 0.0);
    store<f64>(outMetaPtr + 8, 1.0);
    return 0;
  }

  const vecBytes = <usize>n << 3;
  const rPtr = heap.alloc(vecBytes);
  const zPtr = heap.alloc(vecBytes);
  const pPtr = heap.alloc(vecBytes);
  const apPtr = heap.alloc(vecBytes);

  // r = b - A * x
  amg_spmvCsrF64(n, rowPtr, colPtr, valPtr, xPtr, apPtr);
  for (let i: i32 = 0; i < n; i++) {
    const off = <usize>i << 3;
    store<f64>(rPtr + off, load<f64>(bPtr + off) - load<f64>(apPtr + off));
  }

  let relRes = Math.sqrt(dotF64Simd(rPtr, rPtr, n)) / bNorm;
  if (relRes <= tol) {
    store<f64>(outMetaPtr, relRes);
    store<f64>(outMetaPtr + 8, 1.0);
    heap.free(rPtr);
    heap.free(zPtr);
    heap.free(pPtr);
    heap.free(apPtr);
    return 0;
  }

  let rz: f64 = 0.0;
  for (let i: i32 = 0; i < n; i++) {
    const off = <usize>i << 3;
    const ri = load<f64>(rPtr + off);
    const zi = load<f64>(diagInvPtr + off) * ri;
    store<f64>(zPtr + off, zi);
    store<f64>(pPtr + off, zi);
    rz += ri * zi;
  }

  let iter: i32 = 1;
  let converged: f64 = 0.0;
  for (; iter <= maxIter; iter++) {
    amg_spmvCsrF64(n, rowPtr, colPtr, valPtr, pPtr, apPtr);
    const pAp = dotF64Simd(pPtr, apPtr, n);
    if (pAp <= 1e-30) break;

    const alpha = rz / pAp;
    for (let i: i32 = 0; i < n; i++) {
      const off = <usize>i << 3;
      store<f64>(xPtr + off, load<f64>(xPtr + off) + alpha * load<f64>(pPtr + off));
      store<f64>(rPtr + off, load<f64>(rPtr + off) - alpha * load<f64>(apPtr + off));
    }

    relRes = Math.sqrt(dotF64Simd(rPtr, rPtr, n)) / bNorm;
    if (relRes <= tol) {
      converged = 1.0;
      break;
    }

    let rzNew: f64 = 0.0;
    for (let i: i32 = 0; i < n; i++) {
      const off = <usize>i << 3;
      const ri = load<f64>(rPtr + off);
      const zi = load<f64>(diagInvPtr + off) * ri;
      store<f64>(zPtr + off, zi);
      rzNew += ri * zi;
    }
    if (Math.abs(rz) <= 1e-30) break;

    const beta = rzNew / rz;
    for (let i: i32 = 0; i < n; i++) {
      const off = <usize>i << 3;
      store<f64>(pPtr + off, load<f64>(zPtr + off) + beta * load<f64>(pPtr + off));
    }
    rz = rzNew;
  }

  if (relRes <= tol) converged = 1.0;
  store<f64>(outMetaPtr, relRes);
  store<f64>(outMetaPtr + 8, converged);

  heap.free(rPtr);
  heap.free(zPtr);
  heap.free(pPtr);
  heap.free(apPtr);
  return iter;
}
