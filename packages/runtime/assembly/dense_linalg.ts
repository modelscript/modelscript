// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Dense Linear Algebra & FFT WebAssembly Kernels (`@modelscript/runtime`).
 * Backs `packages/runtime/src/math/dense_linalg.ts`.
 */

import { matMulF64, solveDenseLinearInPlace } from "../../wasm-core/assembly/linalg/dense";

/**
 * In-place radix-2 Cooley-Tukey complex FFT (`inverse = 0`) or IFFT (`inverse = 1`).
 * `n` MUST be a power of 2.
 */
export function dense_fftRadix2InPlace(rePtr: usize, imPtr: usize, n: i32, inverse: i32): void {
  if (n <= 1) return;

  for (let i: i32 = 1, j: i32 = 0; i < n; i++) {
    let bit: i32 = n >> 1;
    while ((j & bit) != 0) {
      j ^= bit;
      bit >>= 1;
    }
    j ^= bit;
    if (i < j) {
      const iOff = <usize>i << 3;
      const jOff = <usize>j << 3;
      const tr = load<f64>(rePtr + iOff);
      store<f64>(rePtr + iOff, load<f64>(rePtr + jOff));
      store<f64>(rePtr + jOff, tr);
      const ti = load<f64>(imPtr + iOff);
      store<f64>(imPtr + iOff, load<f64>(imPtr + jOff));
      store<f64>(imPtr + jOff, ti);
    }
  }

  const sign: f64 = inverse != 0 ? 1.0 : -1.0;
  for (let len: i32 = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const angle = (sign * 2.0 * Math.PI) / <f64>len;
    const wLenRe = Math.cos(angle);
    const wLenIm = Math.sin(angle);
    for (let i: i32 = 0; i < n; i += len) {
      let wRe: f64 = 1.0;
      let wIm: f64 = 0.0;
      for (let j: i32 = 0; j < half; j++) {
        const uOff = <usize>(i + j) << 3;
        const vOff = <usize>(i + j + half) << 3;
        const vr = load<f64>(rePtr + vOff);
        const vi = load<f64>(imPtr + vOff);
        const tRe = vr * wRe - vi * wIm;
        const tIm = vr * wIm + vi * wRe;
        const ur = load<f64>(rePtr + uOff);
        const ui = load<f64>(imPtr + uOff);
        store<f64>(rePtr + uOff, ur + tRe);
        store<f64>(imPtr + uOff, ui + tIm);
        store<f64>(rePtr + vOff, ur - tRe);
        store<f64>(imPtr + vOff, ui - tIm);
        const nextWRe = wRe * wLenRe - wIm * wLenIm;
        wIm = wRe * wLenIm + wIm * wLenRe;
        wRe = nextWRe;
      }
    }
  }

  if (inverse != 0) {
    const invN = 1.0 / <f64>n;
    for (let i: i32 = 0; i < n; i++) {
      const off = <usize>i << 3;
      store<f64>(rePtr + off, load<f64>(rePtr + off) * invN);
      store<f64>(imPtr + off, load<f64>(imPtr + off) * invN);
    }
  }
}

/** Row-major matrix multiplication `out = A (m x k) * B (k x n)`. */
export function dense_matMul(aPtr: usize, bPtr: usize, outPtr: usize, m: i32, k: i32, n: i32): void {
  matMulF64(aPtr, bPtr, m, k, n, false, false, outPtr);
}

/**
 * Dense linear solve `A * x = b` via shared partial-pivoting Gaussian elimination.
 * Mutates `aPtr` and `bPtr`. Returns `1` on success, `0` if near-singular (`|pivot| < 1e-14`).
 */
export function dense_solveLinear(aPtr: usize, bPtr: usize, n: i32, outXPtr: usize): i32 {
  if (n <= 0) return 0;
  return solveDenseLinearInPlace(aPtr, bPtr, n, outXPtr) ? 1 : 0;
}

/**
 * Dense matrix inversion `outInv = A^{-1}` via Gauss-Jordan with partial pivoting.
 * Mutates `aPtr` as workspace. Returns `1` on success.
 */
export function dense_matInv(aPtr: usize, n: i32, outInvPtr: usize): i32 {
  if (n <= 0) return 0;
  memory.fill(outInvPtr, 0, <usize>(n * n) << 3);
  for (let i: i32 = 0; i < n; i++) {
    store<f64>(outInvPtr + (<usize>(i * n + i) << 3), 1.0);
  }

  for (let col: i32 = 0; col < n; col++) {
    let pivotRow = col;
    let maxAbs = Math.abs(load<f64>(aPtr + (<usize>(col * n + col) << 3)));
    for (let row: i32 = col + 1; row < n; row++) {
      const v = Math.abs(load<f64>(aPtr + (<usize>(row * n + col) << 3)));
      if (v > maxAbs) {
        maxAbs = v;
        pivotRow = row;
      }
    }
    if (pivotRow != col) {
      for (let j: i32 = 0; j < n; j++) {
        const cOff = <usize>(col * n + j) << 3;
        const pOff = <usize>(pivotRow * n + j) << 3;
        const tm = load<f64>(aPtr + cOff);
        store<f64>(aPtr + cOff, load<f64>(aPtr + pOff));
        store<f64>(aPtr + pOff, tm);
        const ti = load<f64>(outInvPtr + cOff);
        store<f64>(outInvPtr + cOff, load<f64>(outInvPtr + pOff));
        store<f64>(outInvPtr + pOff, ti);
      }
    }

    const diagRaw = load<f64>(aPtr + (<usize>(col * n + col) << 3));
    const diag = Math.abs(diagRaw) < 1e-15 ? 1e-15 : diagRaw;
    const invDiag = 1.0 / diag;
    for (let j: i32 = 0; j < n; j++) {
      const cOff = <usize>(col * n + j) << 3;
      store<f64>(aPtr + cOff, load<f64>(aPtr + cOff) * invDiag);
      store<f64>(outInvPtr + cOff, load<f64>(outInvPtr + cOff) * invDiag);
    }

    for (let row: i32 = 0; row < n; row++) {
      if (row == col) continue;
      const factor = load<f64>(aPtr + (<usize>(row * n + col) << 3));
      if (factor == 0.0) continue;
      for (let j: i32 = 0; j < n; j++) {
        const rOff = <usize>(row * n + j) << 3;
        const cOff = <usize>(col * n + j) << 3;
        store<f64>(aPtr + rOff, load<f64>(aPtr + rOff) - factor * load<f64>(aPtr + cOff));
        store<f64>(outInvPtr + rOff, load<f64>(outInvPtr + rOff) - factor * load<f64>(outInvPtr + cOff));
      }
    }
  }
  return 1;
}

/**
 * Thin One-Sided Jacobi SVD for tall/square `A (m x n, m >= n)`:
 * writes `U (m x n)`, sorted descending `S (n)`, and `V (n x n)` such that `A ≈ U * diag(S) * V^T`.
 * Returns sweep count performed.
 */
export function dense_svdJacobi(
  aPtr: usize,
  m: i32,
  n: i32,
  uPtr: usize,
  sPtr: usize,
  vPtr: usize,
  maxSweeps: i32,
  tol: f64,
): i32 {
  if (m <= 0 || n <= 0 || m < n) return 0;

  const mnBytes = <usize>(m * n) << 3;
  const nnBytes = <usize>(n * n) << 3;
  const wPtr = heap.alloc(mnBytes);
  const vWorkPtr = heap.alloc(nnBytes);
  const sRawPtr = heap.alloc(<usize>n << 3);
  const orderPtr = heap.alloc(<usize>n << 2);

  memory.copy(wPtr, aPtr, mnBytes);
  memory.fill(vWorkPtr, 0, nnBytes);
  for (let i: i32 = 0; i < n; i++) {
    store<f64>(vWorkPtr + (<usize>(i * n + i) << 3), 1.0);
  }

  let sweep: i32 = 0;
  for (; sweep < maxSweeps; sweep++) {
    let maxOff: f64 = 0.0;
    for (let p: i32 = 0; p < n - 1; p++) {
      for (let q: i32 = p + 1; q < n; q++) {
        let app: f64 = 0.0;
        let aqq: f64 = 0.0;
        let apq: f64 = 0.0;
        for (let i: i32 = 0; i < m; i++) {
          const rowOff = wPtr + (<usize>(i * n) << 3);
          const wp = load<f64>(rowOff + (<usize>p << 3));
          const wq = load<f64>(rowOff + (<usize>q << 3));
          app += wp * wp;
          aqq += wq * wq;
          apq += wp * wq;
        }
        const denom = Math.sqrt(app * aqq);
        if (denom == 0.0) continue;
        const rel = Math.abs(apq) / denom;
        if (rel > maxOff) maxOff = rel;
        if (rel <= tol) continue;

        const tau = (aqq - app) / (2.0 * apq);
        const t = (tau >= 0.0 ? 1.0 : -1.0) / (Math.abs(tau) + Math.sqrt(1.0 + tau * tau));
        const c = 1.0 / Math.sqrt(1.0 + t * t);
        const s = t * c;

        for (let i: i32 = 0; i < m; i++) {
          const rowOff = wPtr + (<usize>(i * n) << 3);
          const wp = load<f64>(rowOff + (<usize>p << 3));
          const wq = load<f64>(rowOff + (<usize>q << 3));
          store<f64>(rowOff + (<usize>p << 3), c * wp - s * wq);
          store<f64>(rowOff + (<usize>q << 3), s * wp + c * wq);
        }
        for (let i: i32 = 0; i < n; i++) {
          const rowOff = vWorkPtr + (<usize>(i * n) << 3);
          const vp = load<f64>(rowOff + (<usize>p << 3));
          const vq = load<f64>(rowOff + (<usize>q << 3));
          store<f64>(rowOff + (<usize>p << 3), c * vp - s * vq);
          store<f64>(rowOff + (<usize>q << 3), s * vp + c * vq);
        }
      }
    }
    if (maxOff <= tol) {
      sweep++;
      break;
    }
  }

  for (let j: i32 = 0; j < n; j++) {
    let norm2: f64 = 0.0;
    for (let i: i32 = 0; i < m; i++) {
      const v = load<f64>(wPtr + (<usize>(i * n + j) << 3));
      norm2 += v * v;
    }
    store<f64>(sRawPtr + (<usize>j << 3), Math.sqrt(norm2));
    store<i32>(orderPtr + (<usize>j << 2), j);
  }

  // Sort column indices descending by singular value
  for (let i: i32 = 0; i < n - 1; i++) {
    let best = i;
    let bestVal = load<f64>(sRawPtr + (<usize>load<i32>(orderPtr + (<usize>i << 2)) << 3));
    for (let j: i32 = i + 1; j < n; j++) {
      const idx = load<i32>(orderPtr + (<usize>j << 2));
      const val = load<f64>(sRawPtr + (<usize>idx << 3));
      if (val > bestVal) {
        bestVal = val;
        best = j;
      }
    }
    if (best != i) {
      const tmpIdx = load<i32>(orderPtr + (<usize>i << 2));
      store<i32>(orderPtr + (<usize>i << 2), load<i32>(orderPtr + (<usize>best << 2)));
      store<i32>(orderPtr + (<usize>best << 2), tmpIdx);
    }
  }

  for (let col: i32 = 0; col < n; col++) {
    const src = load<i32>(orderPtr + (<usize>col << 2));
    const sigma = load<f64>(sRawPtr + (<usize>src << 3));
    store<f64>(sPtr + (<usize>col << 3), sigma);
    const invSigma = sigma > 1e-15 ? 1.0 / sigma : 0.0;
    for (let i: i32 = 0; i < m; i++) {
      const wVal = load<f64>(wPtr + (<usize>(i * n + src) << 3));
      store<f64>(uPtr + (<usize>(i * n + col) << 3), sigma > 1e-15 ? wVal * invSigma : 0.0);
    }
    for (let i: i32 = 0; i < n; i++) {
      const vVal = load<f64>(vWorkPtr + (<usize>(i * n + src) << 3));
      store<f64>(vPtr + (<usize>(i * n + col) << 3), vVal);
    }
  }

  heap.free(wPtr);
  heap.free(vWorkPtr);
  heap.free(sRawPtr);
  heap.free(orderPtr);
  return sweep;
}

/**
 * Column-pivoted Modified Gram-Schmidt QR decomposition for `A (m x n)`.
 * Writes `Q (m x k)`, `R (k x n)`, `perm (n x i32)`, where `k = min(m, n)`.
 * Returns numerical rank.
 */
export function dense_qrPivoted(
  aPtr: usize,
  m: i32,
  n: i32,
  rankTol: f64,
  qPtr: usize,
  rPtr: usize,
  permPtr: usize,
): i32 {
  if (m <= 0 || n <= 0) return 0;
  const k = m < n ? m : n;
  const mnBytes = <usize>(m * n) << 3;
  const wPtr = heap.alloc(mnBytes);
  const colNorm2Ptr = heap.alloc(<usize>n << 3);

  memory.copy(wPtr, aPtr, mnBytes);
  memory.fill(qPtr, 0, <usize>(m * k) << 3);
  memory.fill(rPtr, 0, <usize>(k * n) << 3);

  for (let j: i32 = 0; j < n; j++) {
    store<i32>(permPtr + (<usize>j << 2), j);
    let s: f64 = 0.0;
    for (let i: i32 = 0; i < m; i++) {
      const v = load<f64>(wPtr + (<usize>(i * n + j) << 3));
      s += v * v;
    }
    store<f64>(colNorm2Ptr + (<usize>j << 3), s);
  }

  let maxR: f64 = 0.0;
  let rank: i32 = 0;

  for (let step: i32 = 0; step < k; step++) {
    let piv = step;
    let best = load<f64>(colNorm2Ptr + (<usize>step << 3));
    for (let j: i32 = step + 1; j < n; j++) {
      const cand = load<f64>(colNorm2Ptr + (<usize>j << 3));
      if (cand > best) {
        best = cand;
        piv = j;
      }
    }
    if (piv != step) {
      const tp = load<i32>(permPtr + (<usize>step << 2));
      store<i32>(permPtr + (<usize>step << 2), load<i32>(permPtr + (<usize>piv << 2)));
      store<i32>(permPtr + (<usize>piv << 2), tp);

      const tn = load<f64>(colNorm2Ptr + (<usize>step << 3));
      store<f64>(colNorm2Ptr + (<usize>step << 3), load<f64>(colNorm2Ptr + (<usize>piv << 3)));
      store<f64>(colNorm2Ptr + (<usize>piv << 3), tn);

      for (let i: i32 = 0; i < m; i++) {
        const sOff = <usize>(i * n + step) << 3;
        const pOff = <usize>(i * n + piv) << 3;
        const tv = load<f64>(wPtr + sOff);
        store<f64>(wPtr + sOff, load<f64>(wPtr + pOff));
        store<f64>(wPtr + pOff, tv);
      }
      for (let i: i32 = 0; i < step; i++) {
        const sOff = <usize>(i * n + step) << 3;
        const pOff = <usize>(i * n + piv) << 3;
        const tr = load<f64>(rPtr + sOff);
        store<f64>(rPtr + sOff, load<f64>(rPtr + pOff));
        store<f64>(rPtr + pOff, tr);
      }
    }

    let norm2: f64 = 0.0;
    for (let i: i32 = 0; i < m; i++) {
      const v = load<f64>(wPtr + (<usize>(i * n + step) << 3));
      norm2 += v * v;
    }
    const norm = Math.sqrt(norm2);
    store<f64>(rPtr + (<usize>(step * n + step) << 3), norm);
    if (step == 0) maxR = norm;
    if (norm > maxR * rankTol && norm > 1e-14) {
      rank = step + 1;
      const invNorm = 1.0 / norm;
      for (let i: i32 = 0; i < m; i++) {
        store<f64>(qPtr + (<usize>(i * k + step) << 3), load<f64>(wPtr + (<usize>(i * n + step) << 3)) * invNorm);
      }
      for (let j: i32 = step + 1; j < n; j++) {
        let dot: f64 = 0.0;
        for (let i: i32 = 0; i < m; i++) {
          dot += load<f64>(qPtr + (<usize>(i * k + step) << 3)) * load<f64>(wPtr + (<usize>(i * n + j) << 3));
        }
        store<f64>(rPtr + (<usize>(step * n + j) << 3), dot);
        let newNorm2: f64 = 0.0;
        for (let i: i32 = 0; i < m; i++) {
          const wOff = <usize>(i * n + j) << 3;
          const qVal = load<f64>(qPtr + (<usize>(i * k + step) << 3));
          const updated = load<f64>(wPtr + wOff) - dot * qVal;
          store<f64>(wPtr + wOff, updated);
          newNorm2 += updated * updated;
        }
        store<f64>(colNorm2Ptr + (<usize>j << 3), newNorm2);
      }
    }
  }

  heap.free(wPtr);
  heap.free(colNorm2Ptr);
  return rank;
}

/**
 * In-place 2D radix-2 Cooley-Tukey complex FFT (`inverse = 0`) or IFFT (`inverse = 1`)
 * over row-major `width x height` buffers. `width` and `height` MUST be powers of 2.
 */
export function dense_fft2dInPlace(
  rePtr: usize,
  imPtr: usize,
  width: i32,
  height: i32,
  inverse: i32,
): void {
  if (width <= 0 || height <= 0) return;
  if ((width & (width - 1)) != 0 || (height & (height - 1)) != 0) return;

  // Transform rows in-place
  for (let y: i32 = 0; y < height; y++) {
    const rowByteOff = (<usize>y * <usize>width) << 3;
    dense_fftRadix2InPlace(rePtr + rowByteOff, imPtr + rowByteOff, width, inverse);
  }

  // Transform columns via thread-local heap scratch buffers
  const colBytes = <usize>height << 3;
  const colRePtr = heap.alloc(colBytes);
  const colImPtr = heap.alloc(colBytes);
  for (let x: i32 = 0; x < width; x++) {
    for (let y: i32 = 0; y < height; y++) {
      const idxOff = (<usize>y * <usize>width + <usize>x) << 3;
      const colOff = <usize>y << 3;
      store<f64>(colRePtr + colOff, load<f64>(rePtr + idxOff));
      store<f64>(colImPtr + colOff, load<f64>(imPtr + idxOff));
    }
    dense_fftRadix2InPlace(colRePtr, colImPtr, height, inverse);
    for (let y: i32 = 0; y < height; y++) {
      const idxOff = (<usize>y * <usize>width + <usize>x) << 3;
      const colOff = <usize>y << 3;
      store<f64>(rePtr + idxOff, load<f64>(colRePtr + colOff));
      store<f64>(imPtr + idxOff, load<f64>(colImPtr + colOff));
    }
  }
  heap.free(colRePtr);
  heap.free(colImPtr);
}

/**
 * Solves overdetermined least-squares `min ||A * x - b||_2` (`A` is `rows x cols`, row-major)
 * via Tikhonov-regularized normal equations `(A^T A + reg * I) x = A^T b` solved by `dense_solveLinear`.
 * When `reg < 0.0`, automatically selects `max(1.0, max_i |AtA_ii|) * 1e-12` (matching `fdne-fitter.ts`).
 * Returns `1` on success, `0` if singular or invalid dimensions.
 */
export function dense_solveLeastSquares(
  aPtr: usize,
  bPtr: usize,
  rows: i32,
  cols: i32,
  xPtr: usize,
  reg: f64,
): i32 {
  if (rows <= 0 || cols <= 0) return 0;

  const ataBytes = (<usize>cols * <usize>cols) << 3;
  const atbBytes = <usize>cols << 3;
  const ataPtr = heap.alloc(ataBytes);
  const atbPtr = heap.alloc(atbBytes);
  memory.fill(ataPtr, 0, ataBytes);
  memory.fill(atbPtr, 0, atbBytes);

  for (let r: i32 = 0; r < rows; r++) {
    const rOff = <usize>r * <usize>cols;
    const br = load<f64>(bPtr + (<usize>r << 3));
    for (let i: i32 = 0; i < cols; i++) {
      const aRi = load<f64>(aPtr + ((rOff + <usize>i) << 3));
      const atbOff = <usize>i << 3;
      store<f64>(atbPtr + atbOff, load<f64>(atbPtr + atbOff) + aRi * br);
      const ataRowOff = <usize>i * <usize>cols;
      for (let j: i32 = i; j < cols; j++) {
        const ataOff = (ataRowOff + <usize>j) << 3;
        store<f64>(ataPtr + ataOff, load<f64>(ataPtr + ataOff) + aRi * load<f64>(aPtr + ((rOff + <usize>j) << 3)));
      }
    }
  }

  let maxDiag: f64 = 1.0;
  for (let i: i32 = 0; i < cols; i++) {
    const diagVal = Math.abs(load<f64>(ataPtr + ((<usize>i * <usize>cols + <usize>i) << 3)));
    if (diagVal > maxDiag) maxDiag = diagVal;
    for (let j: i32 = 0; j < i; j++) {
      const symVal = load<f64>(ataPtr + ((<usize>j * <usize>cols + <usize>i) << 3));
      store<f64>(ataPtr + ((<usize>i * <usize>cols + <usize>j) << 3), symVal);
    }
  }

  const effReg: f64 = reg < 0.0 ? maxDiag * 1e-12 : reg;
  if (effReg != 0.0) {
    for (let i: i32 = 0; i < cols; i++) {
      const dOff = (<usize>i * <usize>cols + <usize>i) << 3;
      store<f64>(ataPtr + dOff, load<f64>(ataPtr + dOff) + effReg);
    }
  }

  const ok = dense_solveLinear(ataPtr, atbPtr, cols, xPtr);
  heap.free(ataPtr);
  heap.free(atbPtr);
  return ok;
}

/**
 * Computes all eigenvalues of an `n x n` real nonsymmetric row-major matrix `A`
 * via Householder reduction to upper Hessenberg form followed by Francis implicit
 * double-shift QR iteration with 3x3 Householder bulge chasing.
 * Writes real and imaginary parts into `outRePtr` and `outImPtr` (sorted by `re` desc, `|im|` asc).
 * Returns number of converged eigenvalues (`n` on full convergence).
 */
export function dense_hessenbergQrEigenvalues(
  aPtr: usize,
  n: i32,
  outRePtr: usize,
  outImPtr: usize,
  maxIter: i32,
): i32 {
  if (n <= 0) return 0;
  if (n == 1) {
    store<f64>(outRePtr, load<f64>(aPtr));
    store<f64>(outImPtr, 0.0);
    return 1;
  }

  const nnBytes = (<usize>n * <usize>n) << 3;
  const hPtr = heap.alloc(nnBytes);
  const vPtr = heap.alloc(<usize>n << 3);
  memory.copy(hPtr, aPtr, nnBytes);

  // Householder reduction to upper Hessenberg form
  for (let k: i32 = 0; k < n - 2; k++) {
    let scale: f64 = 0.0;
    for (let i: i32 = k + 1; i < n; i++) {
      scale += Math.abs(load<f64>(hPtr + ((<usize>i * <usize>n + <usize>k) << 3)));
    }
    if (scale == 0.0) continue;

    let normSq: f64 = 0.0;
    for (let i: i32 = k + 1; i < n; i++) {
      const vi = load<f64>(hPtr + ((<usize>i * <usize>n + <usize>k) << 3)) / scale;
      store<f64>(vPtr + (<usize>i << 3), vi);
      normSq += vi * vi;
    }

    let g = Math.sqrt(normSq);
    const vk1 = load<f64>(vPtr + (<usize>(k + 1) << 3));
    if (vk1 >= 0.0) g = -g;
    const beta = normSq - vk1 * g;
    if (beta <= 0.0) continue;
    store<f64>(vPtr + (<usize>(k + 1) << 3), vk1 - g);

    for (let j: i32 = k; j < n; j++) {
      let dot: f64 = 0.0;
      for (let i: i32 = k + 1; i < n; i++) {
        dot += load<f64>(vPtr + (<usize>i << 3)) * load<f64>(hPtr + ((<usize>i * <usize>n + <usize>j) << 3));
      }
      dot /= beta;
      for (let i: i32 = k + 1; i < n; i++) {
        const hijOff = (<usize>i * <usize>n + <usize>j) << 3;
        store<f64>(hPtr + hijOff, load<f64>(hPtr + hijOff) - dot * load<f64>(vPtr + (<usize>i << 3)));
      }
    }

    for (let i: i32 = 0; i < n; i++) {
      let dot: f64 = 0.0;
      const iRow = <usize>i * <usize>n;
      for (let j: i32 = k + 1; j < n; j++) {
        dot += load<f64>(hPtr + ((iRow + <usize>j) << 3)) * load<f64>(vPtr + (<usize>j << 3));
      }
      dot /= beta;
      for (let j: i32 = k + 1; j < n; j++) {
        const hijOff = (iRow + <usize>j) << 3;
        store<f64>(hPtr + hijOff, load<f64>(hPtr + hijOff) - dot * load<f64>(vPtr + (<usize>j << 3)));
      }
    }
  }

  // Francis double-shift QR iteration with 3x3 Householder bulge chasing
  const effMaxIter: i32 = maxIter > 0 ? maxIter : 120 * n;
  const f64Eps: f64 = 2.220446049250313e-16;
  let outCount: i32 = 0;
  let m: i32 = n - 1;
  let iter: i32 = 0;
  let stallIter: i32 = 0;

  while (m >= 0 && iter < effMaxIter) {
    if (m == 0) {
      const off = <usize>outCount << 3;
      store<f64>(outRePtr + off, load<f64>(hPtr));
      store<f64>(outImPtr + off, 0.0);
      outCount++;
      break;
    }

    let l: i32 = m;
    while (l > 0) {
      const hDiag =
        Math.abs(load<f64>(hPtr + ((<usize>(l - 1) * <usize>n + <usize>(l - 1)) << 3))) +
        Math.abs(load<f64>(hPtr + ((<usize>l * <usize>n + <usize>l) << 3)));
      const subOff = (<usize>l * <usize>n + <usize>(l - 1)) << 3;
      if (Math.abs(load<f64>(hPtr + subOff)) <= 1e-12 * (hDiag == 0.0 ? 1.0 : hDiag)) {
        store<f64>(hPtr + subOff, 0.0);
        break;
      }
      l--;
    }

    if (l == m) {
      const off = <usize>outCount << 3;
      store<f64>(outRePtr + off, load<f64>(hPtr + ((<usize>m * <usize>n + <usize>m) << 3)));
      store<f64>(outImPtr + off, 0.0);
      outCount++;
      m--;
      stallIter = 0;
      continue;
    }

    if (l == m - 1) {
      const a = load<f64>(hPtr + ((<usize>(m - 1) * <usize>n + <usize>(m - 1)) << 3));
      const b = load<f64>(hPtr + ((<usize>(m - 1) * <usize>n + <usize>m) << 3));
      const c = load<f64>(hPtr + ((<usize>m * <usize>n + <usize>(m - 1)) << 3));
      const d = load<f64>(hPtr + ((<usize>m * <usize>n + <usize>m) << 3));
      const tr = a + d;
      const det = a * d - b * c;
      const disc = tr * tr - 4.0 * det;
      const off1 = <usize>outCount << 3;
      const off2 = <usize>(outCount + 1) << 3;
      if (disc < 0.0) {
        const im = 0.5 * Math.sqrt(-disc);
        store<f64>(outRePtr + off1, 0.5 * tr);
        store<f64>(outImPtr + off1, im);
        store<f64>(outRePtr + off2, 0.5 * tr);
        store<f64>(outImPtr + off2, -im);
      } else {
        const sqrtDisc = Math.sqrt(disc);
        store<f64>(outRePtr + off1, 0.5 * (tr + sqrtDisc));
        store<f64>(outImPtr + off1, 0.0);
        store<f64>(outRePtr + off2, 0.5 * (tr - sqrtDisc));
        store<f64>(outImPtr + off2, 0.0);
      }
      outCount += 2;
      m -= 2;
      stallIter = 0;
      continue;
    }

    iter++;
    stallIter++;

    const a = load<f64>(hPtr + ((<usize>(m - 1) * <usize>n + <usize>(m - 1)) << 3));
    const b = load<f64>(hPtr + ((<usize>(m - 1) * <usize>n + <usize>m) << 3));
    const c = load<f64>(hPtr + ((<usize>m * <usize>n + <usize>(m - 1)) << 3));
    const d = load<f64>(hPtr + ((<usize>m * <usize>n + <usize>m) << 3));
    let s = a + d;
    let t = a * d - b * c;

    if (stallIter % 10 == 0) {
      const wScale =
        Math.abs(c) + (m >= 2 ? Math.abs(load<f64>(hPtr + ((<usize>(m - 1) * <usize>n + <usize>(m - 2)) << 3))) : 0.0);
      const sd = d + 0.75 * wScale;
      s = 2.0 * sd;
      t = sd * sd + 0.4375 * wScale * wScale;
    }

    let k0: i32 = m - 2;
    let x: f64 = 0.0;
    let y: f64 = 0.0;
    let z: f64 = 0.0;
    while (k0 >= l) {
      const hkk = load<f64>(hPtr + ((<usize>k0 * <usize>n + <usize>k0) << 3));
      const hk1k1 = load<f64>(hPtr + ((<usize>(k0 + 1) * <usize>n + <usize>(k0 + 1)) << 3));
      const hk1k = load<f64>(hPtr + ((<usize>(k0 + 1) * <usize>n + <usize>k0) << 3));
      const hkk1 = load<f64>(hPtr + ((<usize>k0 * <usize>n + <usize>(k0 + 1)) << 3));
      const hk2k1 = load<f64>(hPtr + ((<usize>(k0 + 2) * <usize>n + <usize>(k0 + 1)) << 3));
      x = hkk * (hkk - s) + t + hkk1 * hk1k;
      y = hk1k * (hkk + hk1k1 - s);
      z = hk1k * hk2k1;
      if (k0 == l) break;
      const hk_1 = load<f64>(hPtr + ((<usize>k0 * <usize>n + <usize>(k0 - 1)) << 3));
      const hPrevDiag = load<f64>(hPtr + ((<usize>(k0 - 1) * <usize>n + <usize>(k0 - 1)) << 3));
      const rhsSmall = Math.abs(x) * (Math.abs(hPrevDiag) + Math.abs(hkk) + Math.abs(hk1k1));
      const lhsSmall = Math.abs(hk_1) * (Math.abs(y) + Math.abs(z));
      if (rhsSmall > 0.0 && lhsSmall <= f64Eps * rhsSmall) break;
      k0--;
    }

    for (let k: i32 = k0; k < m; k++) {
      const len3 = k < m - 1;
      const scale = Math.abs(x) + Math.abs(y) + (len3 ? Math.abs(z) : 0.0);
      if (scale > 0.0) {
        const xs = x / scale;
        const ys = y / scale;
        const zs = len3 ? z / scale : 0.0;
        let norm = Math.sqrt(xs * xs + ys * ys + zs * zs);
        if (xs < 0.0) norm = -norm;
        const v0 = xs + norm;
        const u1 = ys / v0;
        const u2 = len3 ? zs / v0 : 0.0;
        const tau = v0 / norm;

        if (k > k0) {
          store<f64>(hPtr + ((<usize>k * <usize>n + <usize>(k - 1)) << 3), -scale * norm);
          store<f64>(hPtr + ((<usize>(k + 1) * <usize>n + <usize>(k - 1)) << 3), 0.0);
          if (len3) store<f64>(hPtr + ((<usize>(k + 2) * <usize>n + <usize>(k - 1)) << 3), 0.0);
        } else if (k0 > l) {
          const off = (<usize>k * <usize>n + <usize>(k - 1)) << 3;
          store<f64>(hPtr + off, load<f64>(hPtr + off) * (1.0 - tau));
        }

        for (let j: i32 = k; j < n; j++) {
          const r0Off = (<usize>k * <usize>n + <usize>j) << 3;
          const r1Off = (<usize>(k + 1) * <usize>n + <usize>j) << 3;
          const r0 = load<f64>(hPtr + r0Off);
          const r1 = load<f64>(hPtr + r1Off);
          if (len3) {
            const r2Off = (<usize>(k + 2) * <usize>n + <usize>j) << 3;
            const r2 = load<f64>(hPtr + r2Off);
            const td = tau * (r0 + u1 * r1 + u2 * r2);
            store<f64>(hPtr + r0Off, r0 - td);
            store<f64>(hPtr + r1Off, r1 - td * u1);
            store<f64>(hPtr + r2Off, r2 - td * u2);
          } else {
            const td = tau * (r0 + u1 * r1);
            store<f64>(hPtr + r0Off, r0 - td);
            store<f64>(hPtr + r1Off, r1 - td * u1);
          }
        }

        const rowEnd = m < k + 3 ? m : k + 3;
        for (let i: i32 = 0; i <= rowEnd; i++) {
          const c0Off = (<usize>i * <usize>n + <usize>k) << 3;
          const c1Off = (<usize>i * <usize>n + <usize>(k + 1)) << 3;
          const c0 = load<f64>(hPtr + c0Off);
          const c1 = load<f64>(hPtr + c1Off);
          if (len3) {
            const c2Off = (<usize>i * <usize>n + <usize>(k + 2)) << 3;
            const c2 = load<f64>(hPtr + c2Off);
            const td = tau * (c0 + u1 * c1 + u2 * c2);
            store<f64>(hPtr + c0Off, c0 - td);
            store<f64>(hPtr + c1Off, c1 - td * u1);
            store<f64>(hPtr + c2Off, c2 - td * u2);
          } else {
            const td = tau * (c0 + u1 * c1);
            store<f64>(hPtr + c0Off, c0 - td);
            store<f64>(hPtr + c1Off, c1 - td * u1);
          }
        }
      } else if (k > k0) {
        store<f64>(hPtr + ((<usize>k * <usize>n + <usize>(k - 1)) << 3), 0.0);
        store<f64>(hPtr + ((<usize>(k + 1) * <usize>n + <usize>(k - 1)) << 3), 0.0);
        if (len3) store<f64>(hPtr + ((<usize>(k + 2) * <usize>n + <usize>(k - 1)) << 3), 0.0);
      }

      if (k + 1 < m) {
        x = load<f64>(hPtr + ((<usize>(k + 1) * <usize>n + <usize>k) << 3));
        y = load<f64>(hPtr + ((<usize>(k + 2) * <usize>n + <usize>k) << 3));
        z = k + 3 <= m ? load<f64>(hPtr + ((<usize>(k + 3) * <usize>n + <usize>k) << 3)) : 0.0;
      }
    }
  }

  // Sort eigenvalues descending by real part, ascending by |imag|
  for (let i: i32 = 1; i < outCount; i++) {
    const curRe = load<f64>(outRePtr + (<usize>i << 3));
    const curIm = load<f64>(outImPtr + (<usize>i << 3));
    const curAbsIm = Math.abs(curIm);
    let j: i32 = i - 1;
    while (j >= 0) {
      const jOff = <usize>j << 3;
      const prevRe = load<f64>(outRePtr + jOff);
      const prevIm = load<f64>(outImPtr + jOff);
      if (!(prevRe < curRe || (prevRe == curRe && Math.abs(prevIm) > curAbsIm))) break;
      const nextOff = <usize>(j + 1) << 3;
      store<f64>(outRePtr + nextOff, prevRe);
      store<f64>(outImPtr + nextOff, prevIm);
      j--;
    }
    const insOff = <usize>(j + 1) << 3;
    store<f64>(outRePtr + insOff, curRe);
    store<f64>(outImPtr + insOff, curIm);
  }

  heap.free(hPtr);
  heap.free(vPtr);
  return outCount;
}
