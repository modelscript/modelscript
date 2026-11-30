// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * AssemblyScript Linear-Memory Optimization Kernels:
 * - `opt_lbfgs_two_loop`: L-BFGS two-loop recursion `d = -H_k * g` over packed history
 *   buffers `S[m * n]`, `Y[m * n]`, `rho[m]` with optional box-bound active-set projection.
 * - `opt_lm_step`: Levenberg-Marquardt damped normal-equation assembly and solve
 *   `(J^T J + lambda * D) dx = -J^T r` via Cholesky with LU/jitter fallback.
 * - `opt_adam_step`: SIMD (`f64x2`) vectorized Adam / AdamW parameter update with bias
 *   correction, decoupled or L2 weight decay, and optional box-constraint clamping.
 * - `opt_sqp_kkt_step`: Dense SQP KKT system assembly, partial-pivot Gaussian elimination,
 *   and box-constraint step projection.
 * - `opt_sqp_bfgs_update`: Damped Powell BFGS rank-2 Hessian update with SIMD (`f64x2`).
 */

// Growable module-level scratch buffer so steady-state kernel calls avoid heap churn.
let _optScratchPtr: usize = 0;
let _optScratchBytes: usize = 0;

@inline
function ensureOptScratch(bytes: usize): usize {
  if (bytes > _optScratchBytes) {
    if (_optScratchPtr != 0) {
      heap.free(_optScratchPtr);
    }
    _optScratchPtr = heap.alloc(bytes);
    _optScratchBytes = bytes;
  }
  return _optScratchPtr;
}

@inline
function dotProductF64(aPtr: usize, bPtr: usize, n: i32): f64 {
  let acc = f64x2(0.0, 0.0);
  let i: i32 = 0;
  const limit = n & ~1;
  for (; i < limit; i += 2) {
    const off = <usize>i << 3;
    acc = f64x2.add(acc, f64x2.mul(v128.load(aPtr + off), v128.load(bPtr + off)));
  }
  let sum = f64x2.extract_lane(acc, 0) + f64x2.extract_lane(acc, 1);
  if (i < n) {
    const off = <usize>i << 3;
    sum += load<f64>(aPtr + off) * load<f64>(bPtr + off);
  }
  return sum;
}

@inline
function axpyF64(dstPtr: usize, xPtr: usize, alpha: f64, n: i32): void {
  const vAlpha = f64x2.splat(alpha);
  let i: i32 = 0;
  const limit = n & ~1;
  for (; i < limit; i += 2) {
    const off = <usize>i << 3;
    const vd = v128.load(dstPtr + off);
    const vx = v128.load(xPtr + off);
    v128.store(dstPtr + off, f64x2.add(vd, f64x2.mul(vAlpha, vx)));
  }
  if (i < n) {
    const off = <usize>i << 3;
    store<f64>(dstPtr + off, load<f64>(dstPtr + off) + alpha * load<f64>(xPtr + off));
  }
}

@inline
function maskedAxpyF64(dstPtr: usize, xPtr: usize, maskPtr: usize, alpha: f64, n: i32): void {
  const vAlpha = f64x2.splat(alpha);
  let i: i32 = 0;
  const limit = n & ~1;
  for (; i < limit; i += 2) {
    const off = <usize>i << 3;
    const vd = v128.load(dstPtr + off);
    const vx = v128.load(xPtr + off);
    const vm = v128.load(maskPtr + off);
    v128.store(dstPtr + off, f64x2.add(vd, f64x2.mul(f64x2.mul(vAlpha, vm), vx)));
  }
  if (i < n) {
    const off = <usize>i << 3;
    const m = load<f64>(maskPtr + off);
    if (m != 0.0) {
      store<f64>(dstPtr + off, load<f64>(dstPtr + off) + alpha * load<f64>(xPtr + off));
    }
  }
}

/**
 * L-BFGS two-loop recursion computing `d = -H_k * g` in flat linear memory.
 *
 * Memory layout (all `f64` arrays unless noted):
 * - `sPtr`: `S[m * n]` row-major history steps `s_i = x_{i+1} - x_i`, oldest (`0`) to newest (`m - 1`)
 * - `yPtr`: `Y[m * n]` row-major gradient differences `y_i = g_{i+1} - g_i`, oldest (`0`) to newest (`m - 1`)
 * - `rhoPtr`: `rho[m]` scalars `1 / (y_i . s_i)`
 * - `gPtr`: `g[n]` current gradient vector
 * - `lbPtr`, `ubPtr`, `xPtr`: optional `f64[n]` lower/upper bounds and current iterate (used when `hasBounds != 0`)
 * - `outDirPtr`: `d[n]` output search direction `-H_k * g` (zeroed at active box bounds)
 *
 * Returns `1` on success, `0` on invalid arguments.
 */
export function opt_lbfgs_two_loop(
  n: i32,
  m: i32,
  sPtr: usize,
  yPtr: usize,
  rhoPtr: usize,
  gPtr: usize,
  hasBounds: i32,
  lbPtr: usize,
  ubPtr: usize,
  xPtr: usize,
  outDirPtr: usize,
): i32 {
  if (n <= 0 || m < 0 || gPtr == 0 || outDirPtr == 0) return 0;
  if (m > 0 && (sPtr == 0 || yPtr == 0 || rhoPtr == 0)) return 0;
  if (hasBounds != 0 && (lbPtr == 0 || ubPtr == 0 || xPtr == 0)) return 0;

  const useBounds = hasBounds != 0;
  const f64Count = <usize>n + <usize>m + (useBounds ? <usize>n : 0);
  const scratch = ensureOptScratch(f64Count << 3);
  const qPtr = scratch;
  const alphasPtr = qPtr + (<usize>n << 3);
  const maskPtr = alphasPtr + (<usize>m << 3);

  if (useBounds) {
    for (let j: i32 = 0; j < n; j++) {
      const off = <usize>j << 3;
      const xj = load<f64>(xPtr + off);
      const gj = load<f64>(gPtr + off);
      const lbj = load<f64>(lbPtr + off);
      const ubj = load<f64>(ubPtr + off);
      const active =
        ubj - lbj <= 1e-12 || (xj <= lbj + 1e-12 && gj > 0.0) || (xj >= ubj - 1e-12 && gj < 0.0);
      if (active) {
        store<f64>(maskPtr + off, 0.0);
        store<f64>(qPtr + off, 0.0);
      } else {
        store<f64>(maskPtr + off, 1.0);
        store<f64>(qPtr + off, gj);
      }
    }
  } else {
    memory.copy(qPtr, gPtr, <usize>n << 3);
  }

  if (m == 0) {
    const negOne = f64x2.splat(-1.0);
    let j: i32 = 0;
    const limit = n & ~1;
    for (; j < limit; j += 2) {
      const off = <usize>j << 3;
      v128.store(outDirPtr + off, f64x2.mul(v128.load(qPtr + off), negOne));
    }
    if (j < n) {
      const off = <usize>j << 3;
      store<f64>(outDirPtr + off, -load<f64>(qPtr + off));
    }
    if (useBounds) {
      for (let k: i32 = 0; k < n; k++) {
        const off = <usize>k << 3;
        if (load<f64>(maskPtr + off) == 0.0) {
          store<f64>(outDirPtr + off, 0.0);
        }
      }
    }
    return 1;
  }

  // Loop 1 (backward from newest m - 1 to oldest 0)
  for (let i: i32 = m - 1; i >= 0; i--) {
    const rowOff = <usize>(i * n) << 3;
    const sRow = sPtr + rowOff;
    const yRow = yPtr + rowOff;
    const dotSq = dotProductF64(sRow, qPtr, n);
    const alpha = load<f64>(rhoPtr + (<usize>i << 3)) * dotSq;
    store<f64>(alphasPtr + (<usize>i << 3), alpha);
    if (useBounds) {
      maskedAxpyF64(qPtr, yRow, maskPtr, -alpha, n);
    } else {
      axpyF64(qPtr, yRow, -alpha, n);
    }
  }

  // Initial Hessian scaling gamma = clamp((s_{m-1} . y_{m-1}) / (y_{m-1} . y_{m-1}), 1e-8, 1e8)
  const lastOff = <usize>((m - 1) * n) << 3;
  const sLast = sPtr + lastOff;
  const yLast = yPtr + lastOff;
  const sy = dotProductF64(sLast, yLast, n);
  const yy = dotProductF64(yLast, yLast, n);
  let gamma: f64 = 1.0;
  if (yy > 1e-14) {
    gamma = sy / yy;
    if (gamma < 1e-8) gamma = 1e-8;
    else if (gamma > 1e8) gamma = 1e8;
  }

  // r = gamma * q (stored directly in outDirPtr)
  const vGamma = f64x2.splat(gamma);
  let j: i32 = 0;
  const limit = n & ~1;
  for (; j < limit; j += 2) {
    const off = <usize>j << 3;
    v128.store(outDirPtr + off, f64x2.mul(vGamma, v128.load(qPtr + off)));
  }
  if (j < n) {
    const off = <usize>j << 3;
    store<f64>(outDirPtr + off, gamma * load<f64>(qPtr + off));
  }

  // Loop 2 (forward from oldest 0 to newest m - 1)
  for (let i: i32 = 0; i < m; i++) {
    const rowOff = <usize>(i * n) << 3;
    const sRow = sPtr + rowOff;
    const yRow = yPtr + rowOff;
    const dotYr = dotProductF64(yRow, outDirPtr, n);
    const beta = load<f64>(rhoPtr + (<usize>i << 3)) * dotYr;
    const coeff = load<f64>(alphasPtr + (<usize>i << 3)) - beta;
    if (useBounds) {
      maskedAxpyF64(outDirPtr, sRow, maskPtr, coeff, n);
    } else {
      axpyF64(outDirPtr, sRow, coeff, n);
    }
  }

  // Finalize d = -r (preserving exact +0.0 on active bounds)
  const negOne = f64x2.splat(-1.0);
  j = 0;
  for (; j < limit; j += 2) {
    const off = <usize>j << 3;
    v128.store(outDirPtr + off, f64x2.mul(v128.load(outDirPtr + off), negOne));
  }
  if (j < n) {
    const off = <usize>j << 3;
    store<f64>(outDirPtr + off, -load<f64>(outDirPtr + off));
  }
  if (useBounds) {
    for (let k: i32 = 0; k < n; k++) {
      const off = <usize>k << 3;
      if (load<f64>(maskPtr + off) == 0.0) {
        store<f64>(outDirPtr + off, 0.0);
      }
    }
  }

  return 1;
}

@inline
function choleskyFactorAndSolve(
  aPtr: usize,
  rhsPtr: usize,
  lPtr: usize,
  n: i32,
  tol: f64,
  jitter: f64,
  outXPtr: usize,
): bool {
  memory.fill(lPtr, 0, <usize>(n * n) << 3);

  for (let i: i32 = 0; i < n; i++) {
    const lRowI = lPtr + (<usize>(i * n) << 3);
    const aRowI = aPtr + (<usize>(i * n) << 3);
    for (let j: i32 = 0; j <= i; j++) {
      const lRowJ = lPtr + (<usize>(j * n) << 3);
      let sum = load<f64>(aRowI + (<usize>j << 3));
      if (i == j && jitter > 0.0) sum += jitter;
      if (j > 0) {
        sum -= dotProductF64(lRowI, lRowJ, j);
      }
      if (i == j) {
        if (!isFinite(sum) || sum <= tol) {
          return false;
        }
        store<f64>(lRowI + (<usize>j << 3), Math.sqrt(sum));
      } else {
        const ljj = load<f64>(lRowJ + (<usize>j << 3));
        store<f64>(lRowI + (<usize>j << 3), sum / ljj);
      }
    }
  }

  // Forward substitution: L * y = rhs
  for (let i: i32 = 0; i < n; i++) {
    const lRowI = lPtr + (<usize>(i * n) << 3);
    let sum = load<f64>(rhsPtr + (<usize>i << 3));
    if (i > 0) {
      sum -= dotProductF64(lRowI, outXPtr, i);
    }
    store<f64>(outXPtr + (<usize>i << 3), sum / load<f64>(lRowI + (<usize>i << 3)));
  }

  // Back substitution: L^T * x = y
  for (let i: i32 = n - 1; i >= 0; i--) {
    let sum = load<f64>(outXPtr + (<usize>i << 3));
    for (let k: i32 = i + 1; k < n; k++) {
      sum -= load<f64>(lPtr + (<usize>(k * n + i) << 3)) * load<f64>(outXPtr + (<usize>k << 3));
    }
    store<f64>(outXPtr + (<usize>i << 3), sum / load<f64>(lPtr + (<usize>(i * n + i) << 3)));
  }

  return true;
}

@inline
function partialPivotLUSolve(
  aPtr: usize,
  rhsPtr: usize,
  matPtr: usize,
  luRhsPtr: usize,
  n: i32,
  tol: f64,
  outXPtr: usize,
): bool {
  memory.copy(matPtr, aPtr, <usize>(n * n) << 3);
  memory.copy(luRhsPtr, rhsPtr, <usize>n << 3);

  for (let k: i32 = 0; k < n; k++) {
    let pivotRow = k;
    let pivotVal = Math.abs(load<f64>(matPtr + (<usize>(k * n + k) << 3)));
    for (let i: i32 = k + 1; i < n; i++) {
      const v = Math.abs(load<f64>(matPtr + (<usize>(i * n + k) << 3)));
      if (v > pivotVal) {
        pivotVal = v;
        pivotRow = i;
      }
    }
    if (!isFinite(pivotVal) || pivotVal <= tol) {
      return false;
    }
    if (pivotRow != k) {
      for (let j: i32 = k; j < n; j++) {
        const o1 = matPtr + (<usize>(k * n + j) << 3);
        const o2 = matPtr + (<usize>(pivotRow * n + j) << 3);
        const tmp = load<f64>(o1);
        store<f64>(o1, load<f64>(o2));
        store<f64>(o2, tmp);
      }
      const r1 = luRhsPtr + (<usize>k << 3);
      const r2 = luRhsPtr + (<usize>pivotRow << 3);
      const tr = load<f64>(r1);
      store<f64>(r1, load<f64>(r2));
      store<f64>(r2, tr);
    }

    const diag = load<f64>(matPtr + (<usize>(k * n + k) << 3));
    const rowK = matPtr + (<usize>(k * n) << 3);
    const rhsK = load<f64>(luRhsPtr + (<usize>k << 3));
    for (let i: i32 = k + 1; i < n; i++) {
      const rowI = matPtr + (<usize>(i * n) << 3);
      const factor = load<f64>(rowI + (<usize>k << 3)) / diag;
      store<f64>(rowI + (<usize>k << 3), 0.0);
      if (factor != 0.0) {
        const vNegFactor = f64x2.splat(-factor);
        let j: i32 = k + 1;
        const limit = j + ((n - j) & ~1);
        for (; j < limit; j += 2) {
          const off = <usize>j << 3;
          v128.store(rowI + off, f64x2.add(v128.load(rowI + off), f64x2.mul(vNegFactor, v128.load(rowK + off))));
        }
        if (j < n) {
          const off = <usize>j << 3;
          store<f64>(rowI + off, load<f64>(rowI + off) - factor * load<f64>(rowK + off));
        }
        const ri = luRhsPtr + (<usize>i << 3);
        store<f64>(ri, load<f64>(ri) - factor * rhsK);
      }
    }
  }

  for (let i: i32 = n - 1; i >= 0; i--) {
    let sum = load<f64>(luRhsPtr + (<usize>i << 3));
    const rowI = matPtr + (<usize>(i * n) << 3);
    for (let j: i32 = i + 1; j < n; j++) {
      sum -= load<f64>(rowI + (<usize>j << 3)) * load<f64>(outXPtr + (<usize>j << 3));
    }
    store<f64>(outXPtr + (<usize>i << 3), sum / load<f64>(rowI + (<usize>i << 3)));
  }

  return true;
}

/**
 * Levenberg-Marquardt damped normal-equation assembly and solve:
 *   `(J^T J + lambda * D) dx = -J^T r`
 *
 * Memory layout (all `f64` arrays):
 * - `jacPtr`: `J[m * n]` row-major Jacobian (`J[r * n + c] = dr_r / dx_c`)
 * - `resPtr`: `r[m]` residual vector
 * - `outDxPtr`: `dx[n]` solved step vector
 *
 * Diagonal scaling `diagScaleMode`:
 * - `0`: Identity damping `D = I`
 * - `1`: Marquardt diagonal scaling `D_ii = max((J^T J)_ii, 1e-12)`
 * - `2`: Clamped Marquardt scaling `D_ii = max((J^T J)_ii, 1.0)`
 *
 * Solves via Cholesky LL^T first, falling back to partial-pivoting LU (and diagonal
 * jitter Cholesky when `lambda > 0` and roundoff causes near-zero pivots).
 * Returns `1` on success, `0` on singular matrix or invalid arguments.
 */
export function opt_lm_step(
  m: i32,
  n: i32,
  jacPtr: usize,
  resPtr: usize,
  lambda: f64,
  diagScaleMode: i32,
  outDxPtr: usize,
): i32 {
  if (m <= 0 || n <= 0 || jacPtr == 0 || resPtr == 0 || outDxPtr == 0) return 0;
  if (!isFinite(lambda) || lambda < 0.0) return 0;
  if (diagScaleMode < 0 || diagScaleMode > 2) return 0;

  const nn = <usize>(n * n);
  const scratch = ensureOptScratch((2 * nn + 2 * <usize>n) << 3);
  const aPtr = scratch;
  const workPtr = aPtr + (nn << 3);
  const rhsPtr = workPtr + (nn << 3);
  const luRhsPtr = rhsPtr + (<usize>n << 3);

  memory.fill(aPtr, 0, nn << 3);
  memory.fill(rhsPtr, 0, <usize>n << 3);

  // Assemble upper triangle of A = J^T J and rhs = -J^T r row-by-row over residuals
  for (let r: i32 = 0; r < m; r++) {
    const jRow = jacPtr + (<usize>(r * n) << 3);
    const resVal = load<f64>(resPtr + (<usize>r << 3));
    if (!isFinite(resVal)) return 0;

    for (let i: i32 = 0; i < n; i++) {
      const jri = load<f64>(jRow + (<usize>i << 3));
      if (!isFinite(jri)) return 0;
      if (jri == 0.0) continue;

      const rhsOff = rhsPtr + (<usize>i << 3);
      store<f64>(rhsOff, load<f64>(rhsOff) - jri * resVal);

      const aRow = aPtr + (<usize>(i * n) << 3);
      const vJri = f64x2.splat(jri);
      let j: i32 = i;
      const limit = i + ((n - i) & ~1);
      for (; j < limit; j += 2) {
        const off = <usize>j << 3;
        const cur = v128.load(aRow + off);
        const jv = v128.load(jRow + off);
        v128.store(aRow + off, f64x2.add(cur, f64x2.mul(vJri, jv)));
      }
      if (j < n) {
        const off = <usize>j << 3;
        store<f64>(aRow + off, load<f64>(aRow + off) + jri * load<f64>(jRow + off));
      }
    }
  }

  // Symmetrize A and apply Levenberg-Marquardt damping lambda * D
  let maxDiag: f64 = 0.0;
  let minDamping: f64 = Infinity;
  for (let i: i32 = 0; i < n; i++) {
    for (let j: i32 = i + 1; j < n; j++) {
      const val = load<f64>(aPtr + (<usize>(i * n + j) << 3));
      store<f64>(aPtr + (<usize>(j * n + i) << 3), val);
    }

    const diagOff = aPtr + (<usize>(i * n + i) << 3);
    const rawDiag = load<f64>(diagOff);
    let dScale: f64 = 1.0;
    if (diagScaleMode == 1) {
      dScale = rawDiag > 1e-12 ? rawDiag : 1e-12;
    } else if (diagScaleMode == 2) {
      dScale = rawDiag > 1.0 ? rawDiag : 1.0;
    }
    const damp = lambda * dScale;
    if (damp < minDamping) minDamping = damp;
    const dampedDiag = rawDiag + damp;
    store<f64>(diagOff, dampedDiag);
    if (dampedDiag > maxDiag) maxDiag = dampedDiag;
  }

  if (!isFinite(maxDiag) || maxDiag <= 0.0) return 0;

  let tol = 1e-14 * maxDiag;
  if (lambda > 0.0 && minDamping > 0.0 && 0.5 * minDamping < tol) {
    tol = 0.5 * minDamping;
  }

  // Primary path: Cholesky LL^T
  if (choleskyFactorAndSolve(aPtr, rhsPtr, workPtr, n, tol, 0.0, outDxPtr)) {
    return 1;
  }

  // Fallback 1: Partial-pivoting LU
  if (partialPivotLUSolve(aPtr, rhsPtr, workPtr, luRhsPtr, n, tol, outDxPtr)) {
    return 1;
  }

  // Fallback 2: Diagonal jitter Cholesky when damping lambda > 0
  if (lambda > 0.0) {
    const jitter = maxDiag * 1e-12 > 1e-15 ? maxDiag * 1e-12 : 1e-15;
    if (choleskyFactorAndSolve(aPtr, rhsPtr, workPtr, n, 1e-30, jitter, outDxPtr)) {
      return 1;
    }
  }

  return 0;
}

/**
 * Vectorized Adam / AdamW parameter update step with bias correction and optional box clamping.
 *
 * Memory layout (all `f64[n]` arrays):
 * - `paramsPtr`: parameter vector `theta` (updated in-place)
 * - `gradsPtr`: gradient vector `g`
 * - `mPtr`: first-moment EMA buffer `m` (updated in-place)
 * - `vPtr`: second-moment EMA buffer `v` (updated in-place)
 * - `lbPtr`, `ubPtr`: optional lower/upper box bounds (clamped in-place when `hasBounds != 0`)
 *
 * When `isAdamW != 0`, applies decoupled weight decay (`theta *= 1 - lr * weightDecay`);
 * otherwise adds L2 gradient regularization (`g_eff = g + weightDecay * theta`).
 *
 * Returns `1` on success, `0` on invalid arguments.
 */
export function opt_adam_step(
  n: i32,
  stepIdx: i32,
  lr: f64,
  beta1: f64,
  beta2: f64,
  eps: f64,
  weightDecay: f64,
  isAdamW: i32,
  paramsPtr: usize,
  gradsPtr: usize,
  mPtr: usize,
  vPtr: usize,
  hasBounds: i32,
  lbPtr: usize,
  ubPtr: usize,
): i32 {
  if (n <= 0 || stepIdx <= 0) return 0;
  if (paramsPtr == 0 || gradsPtr == 0 || mPtr == 0 || vPtr == 0) return 0;
  if (hasBounds != 0 && (lbPtr == 0 || ubPtr == 0)) return 0;
  if (!isFinite(lr) || lr < 0.0) return 0;
  if (!isFinite(beta1) || beta1 < 0.0 || beta1 >= 1.0) return 0;
  if (!isFinite(beta2) || beta2 < 0.0 || beta2 >= 1.0) return 0;
  if (!isFinite(eps) || eps <= 0.0) return 0;
  if (!isFinite(weightDecay) || weightDecay < 0.0) return 0;

  const oneMinusBeta1: f64 = 1.0 - beta1;
  const oneMinusBeta2: f64 = 1.0 - beta2;
  const b1Corr: f64 = 1.0 / (1.0 - Math.pow(beta1, <f64>stepIdx));
  const b2Corr: f64 = 1.0 / (1.0 - Math.pow(beta2, <f64>stepIdx));
  const decayFactor: f64 = 1.0 - lr * weightDecay;
  const applyDecay: bool = weightDecay != 0.0;
  const decoupled: bool = isAdamW != 0;
  const useBounds: bool = hasBounds != 0;

  const vb1 = f64x2.splat(beta1);
  const v1mb1 = f64x2.splat(oneMinusBeta1);
  const vb2 = f64x2.splat(beta2);
  const v1mb2 = f64x2.splat(oneMinusBeta2);
  const vb1c = f64x2.splat(b1Corr);
  const vb2c = f64x2.splat(b2Corr);
  const vlr = f64x2.splat(lr);
  const veps = f64x2.splat(eps);
  const vwd = f64x2.splat(weightDecay);
  const vDecayFactor = f64x2.splat(decayFactor);

  let i: i32 = 0;
  const limit = n & ~1;
  for (; i < limit; i += 2) {
    const off = <usize>i << 3;
    let vp = v128.load(paramsPtr + off);
    let vg = v128.load(gradsPtr + off);

    if (applyDecay) {
      if (decoupled) {
        vp = f64x2.mul(vp, vDecayFactor);
      } else {
        vg = f64x2.add(vg, f64x2.mul(vwd, vp));
      }
    }

    const vm = f64x2.add(f64x2.mul(vb1, v128.load(mPtr + off)), f64x2.mul(v1mb1, vg));
    const vv = f64x2.add(f64x2.mul(vb2, v128.load(vPtr + off)), f64x2.mul(v1mb2, f64x2.mul(vg, vg)));
    v128.store(mPtr + off, vm);
    v128.store(vPtr + off, vv);

    const vmHat = f64x2.mul(vm, vb1c);
    const vvHat = f64x2.mul(vv, vb2c);
    const denom = f64x2.add(f64x2.sqrt(vvHat), veps);
    vp = f64x2.sub(vp, f64x2.div(f64x2.mul(vlr, vmHat), denom));

    if (useBounds) {
      vp = f64x2.min(v128.load(ubPtr + off), f64x2.max(v128.load(lbPtr + off), vp));
    }
    v128.store(paramsPtr + off, vp);
  }

  if (i < n) {
    const off = <usize>i << 3;
    let p = load<f64>(paramsPtr + off);
    let g = load<f64>(gradsPtr + off);

    if (applyDecay) {
      if (decoupled) {
        p *= decayFactor;
      } else {
        g += weightDecay * p;
      }
    }

    const mVal = beta1 * load<f64>(mPtr + off) + oneMinusBeta1 * g;
    const vVal = beta2 * load<f64>(vPtr + off) + oneMinusBeta2 * g * g;
    store<f64>(mPtr + off, mVal);
    store<f64>(vPtr + off, vVal);

    const mHat = mVal * b1Corr;
    const vHat = vVal * b2Corr;
    p -= (lr * mHat) / (Math.sqrt(vHat) + eps);

    if (useBounds) {
      const lb = load<f64>(lbPtr + off);
      const ub = load<f64>(ubPtr + off);
      if (p < lb) p = lb;
      if (p > ub) p = ub;
    }
    store<f64>(paramsPtr + off, p);
  }

  return 1;
}

/**
 * Dense SQP KKT system assembly, partial-pivot Gaussian elimination, and box-constraint projection:
 *   [H   J^T] [d     ]   [-grad]
 *   [J   0  ] [lambda] = [-c   ]
 *
 * Memory layout (all `f64` arrays):
 * - `hPtr`: `H[n * n]` row-major Hessian approximation
 * - `jPtr`: `J[nEq * n]` row-major constraint Jacobian (unused when `nEq == 0`)
 * - `gradPtr`: `grad[n]` objective gradient
 * - `cPtr`: `c[nEq]` constraint residual vector (unused when `nEq == 0`)
 * - `zPtr`, `lbPtr`, `ubPtr`: `f64[n]` current iterate and lower/upper box bounds
 * - `outDPtr`: `d[n]` output projected primal step
 * - `outLambdaPtr`: `lambda[nEq]` output Lagrange multipliers (unused when `nEq == 0`)
 *
 * Returns `1` on success, `0` on near-singular pivot (`|pivot| < 1e-15`) or invalid arguments.
 */
export function opt_sqp_kkt_step(
  n: i32,
  nEq: i32,
  hPtr: usize,
  jPtr: usize,
  gradPtr: usize,
  cPtr: usize,
  zPtr: usize,
  lbPtr: usize,
  ubPtr: usize,
  outDPtr: usize,
  outLambdaPtr: usize,
): i32 {
  if (n <= 0 || nEq < 0 || hPtr == 0 || gradPtr == 0 || zPtr == 0 || lbPtr == 0 || ubPtr == 0 || outDPtr == 0) {
    return 0;
  }
  if (nEq > 0 && (jPtr == 0 || cPtr == 0 || outLambdaPtr == 0)) {
    return 0;
  }

  const kktSize: i32 = n + nEq;
  const kktElems: usize = <usize>kktSize * <usize>kktSize;
  const scratch = ensureOptScratch((kktElems + <usize>kktSize) * 8 + <usize>kktSize * 4);
  const kktPtr = scratch;
  const rhsPtr = kktPtr + (kktElems << 3);

  // Zero KKT matrix and assemble [H, J^T; J, 0]
  memory.fill(kktPtr, 0, kktElems << 3);
  for (let i: i32 = 0; i < n; i++) {
    memory.copy(kktPtr + (<usize>(i * kktSize) << 3), hPtr + (<usize>(i * n) << 3), <usize>n << 3);
  }
  for (let i: i32 = 0; i < nEq; i++) {
    const jRow = jPtr + (<usize>(i * n) << 3);
    const kktRow = kktPtr + (<usize>((n + i) * kktSize) << 3);
    memory.copy(kktRow, jRow, <usize>n << 3);
    const colIdx = n + i;
    for (let j: i32 = 0; j < n; j++) {
      store<f64>(kktPtr + (<usize>(j * kktSize + colIdx) << 3), load<f64>(jRow + (<usize>j << 3)));
    }
  }

  // Assemble rhs = [-grad; -c]
  const vNeg = f64x2.splat(-1.0);
  let idx: i32 = 0;
  const nLim = n & ~1;
  for (; idx < nLim; idx += 2) {
    const off = <usize>idx << 3;
    v128.store(rhsPtr + off, f64x2.mul(v128.load(gradPtr + off), vNeg));
  }
  if (idx < n) {
    const off = <usize>idx << 3;
    store<f64>(rhsPtr + off, -load<f64>(gradPtr + off));
  }
  if (nEq > 0) {
    const rhsEqPtr = rhsPtr + (<usize>n << 3);
    let eIdx: i32 = 0;
    const eqLim = nEq & ~1;
    for (; eIdx < eqLim; eIdx += 2) {
      const off = <usize>eIdx << 3;
      v128.store(rhsEqPtr + off, f64x2.mul(v128.load(cPtr + off), vNeg));
    }
    if (eIdx < nEq) {
      const off = <usize>eIdx << 3;
      store<f64>(rhsEqPtr + off, -load<f64>(cPtr + off));
    }
  }

  // Dense Gaussian elimination with partial pivoting
  for (let k: i32 = 0; k < kktSize; k++) {
    let pivotRow = k;
    let maxPivot = Math.abs(load<f64>(kktPtr + (<usize>(k * kktSize + k) << 3)));
    for (let i: i32 = k + 1; i < kktSize; i++) {
      const v = Math.abs(load<f64>(kktPtr + (<usize>(i * kktSize + k) << 3)));
      if (v > maxPivot) {
        maxPivot = v;
        pivotRow = i;
      }
    }
    if (!isFinite(maxPivot) || maxPivot < 1e-15) {
      return 0;
    }
    if (pivotRow != k) {
      for (let j: i32 = k; j < kktSize; j++) {
        const o1 = kktPtr + (<usize>(k * kktSize + j) << 3);
        const o2 = kktPtr + (<usize>(pivotRow * kktSize + j) << 3);
        const tmp = load<f64>(o1);
        store<f64>(o1, load<f64>(o2));
        store<f64>(o2, tmp);
      }
      const r1 = rhsPtr + (<usize>k << 3);
      const r2 = rhsPtr + (<usize>pivotRow << 3);
      const tr = load<f64>(r1);
      store<f64>(r1, load<f64>(r2));
      store<f64>(r2, tr);
    }

    const rowK = kktPtr + (<usize>(k * kktSize) << 3);
    const diag = load<f64>(rowK + (<usize>k << 3));
    const rhsK = load<f64>(rhsPtr + (<usize>k << 3));
    for (let i: i32 = k + 1; i < kktSize; i++) {
      const rowI = kktPtr + (<usize>(i * kktSize) << 3);
      const factor = load<f64>(rowI + (<usize>k << 3)) / diag;
      store<f64>(rowI + (<usize>k << 3), 0.0);
      if (factor != 0.0) {
        const vNegFactor = f64x2.splat(-factor);
        let j: i32 = k + 1;
        const limit = j + ((kktSize - j) & ~1);
        for (; j < limit; j += 2) {
          const off = <usize>j << 3;
          v128.store(rowI + off, f64x2.add(v128.load(rowI + off), f64x2.mul(vNegFactor, v128.load(rowK + off))));
        }
        if (j < kktSize) {
          const off = <usize>j << 3;
          store<f64>(rowI + off, load<f64>(rowI + off) - factor * load<f64>(rowK + off));
        }
        const ri = rhsPtr + (<usize>i << 3);
        store<f64>(ri, load<f64>(ri) - factor * rhsK);
      }
    }
  }

  // Back substitution in-place into rhsPtr
  for (let i: i32 = kktSize - 1; i >= 0; i--) {
    let sum = load<f64>(rhsPtr + (<usize>i << 3));
    const rowI = kktPtr + (<usize>(i * kktSize) << 3);
    for (let j: i32 = i + 1; j < kktSize; j++) {
      sum -= load<f64>(rowI + (<usize>j << 3)) * load<f64>(rhsPtr + (<usize>j << 3));
    }
    store<f64>(rhsPtr + (<usize>i << 3), sum / load<f64>(rowI + (<usize>i << 3)));
  }

  // Project primal step onto box constraints lb - z <= d <= ub - z
  for (let i: i32 = 0; i < n; i++) {
    const off = <usize>i << 3;
    let d = load<f64>(rhsPtr + off);
    const zi = load<f64>(zPtr + off);
    const lbi = load<f64>(lbPtr + off);
    const ubi = load<f64>(ubPtr + off);
    const newZ = zi + d;
    if (newZ < lbi) d = lbi - zi;
    if (newZ > ubi) d = ubi - zi;
    store<f64>(outDPtr + off, d);
  }

  // Copy Lagrange multiplier estimates
  if (nEq > 0) {
    memory.copy(outLambdaPtr, rhsPtr + (<usize>n << 3), <usize>nEq << 3);
  }

  return 1;
}

/**
 * In-place damped Powell BFGS rank-2 Hessian update using SIMD (`f64x2`):
 *   H <- H + (y_damped * y_damped^T) / (s^T y_damped) - (Hs * Hs^T) / (s^T H s)
 *
 * Memory layout (all `f64` arrays):
 * - `hPtr`: `H[n * n]` row-major Hessian matrix (updated in-place)
 * - `sPtr`: `s[n]` step displacement vector `z_{k+1} - z_k`
 * - `yPtr`: `y[n]` Lagrangian gradient difference vector
 *
 * Returns `1` on update applied, `0` when skipped (`s^T H s <= 1e-12` or `s^T y_damped <= 1e-12`) or invalid arguments.
 */
export function opt_sqp_bfgs_update(n: i32, hPtr: usize, sPtr: usize, yPtr: usize): i32 {
  if (n <= 0 || hPtr == 0 || sPtr == 0 || yPtr == 0) return 0;

  const scratch = ensureOptScratch(<usize>(2 * n) << 3);
  const hsPtr = scratch;
  const yDampedPtr = hsPtr + (<usize>n << 3);

  memory.copy(yDampedPtr, yPtr, <usize>n << 3);

  for (let i: i32 = 0; i < n; i++) {
    const hRow = hPtr + (<usize>(i * n) << 3);
    store<f64>(hsPtr + (<usize>i << 3), dotProductF64(hRow, sPtr, n));
  }

  const sHs = dotProductF64(sPtr, hsPtr, n);
  let sy = dotProductF64(sPtr, yDampedPtr, n);
  if (!isFinite(sHs) || sHs <= 1e-12) return 0;

  // Powell's damped BFGS modification to maintain positive definiteness
  if (sy < 0.2 * sHs) {
    const theta = (0.8 * sHs) / (sHs - sy);
    const oneMinusTheta = 1.0 - theta;
    sy = 0.0;
    for (let i: i32 = 0; i < n; i++) {
      const off = <usize>i << 3;
      const yi = theta * load<f64>(yDampedPtr + off) + oneMinusTheta * load<f64>(hsPtr + off);
      store<f64>(yDampedPtr + off, yi);
      sy += load<f64>(sPtr + off) * yi;
    }
  }

  if (!isFinite(sy) || sy <= 1e-12) return 0;

  const invSy: f64 = 1.0 / sy;
  const invSHs: f64 = 1.0 / sHs;
  const limit = n & ~1;
  for (let i: i32 = 0; i < n; i++) {
    const iOff = <usize>i << 3;
    const alphaY = load<f64>(yDampedPtr + iOff) * invSy;
    const alphaH = load<f64>(hsPtr + iOff) * invSHs;
    const vAlphaY = f64x2.splat(alphaY);
    const vAlphaH = f64x2.splat(alphaH);
    const hRow = hPtr + (<usize>(i * n) << 3);
    let j: i32 = 0;
    for (; j < limit; j += 2) {
      const jOff = <usize>j << 3;
      const vh = v128.load(hRow + jOff);
      const vy = v128.load(yDampedPtr + jOff);
      const vhs = v128.load(hsPtr + jOff);
      const updated = f64x2.sub(f64x2.add(vh, f64x2.mul(vAlphaY, vy)), f64x2.mul(vAlphaH, vhs));
      v128.store(hRow + jOff, updated);
    }
    if (j < n) {
      const jOff = <usize>j << 3;
      const hVal = load<f64>(hRow + jOff);
      store<f64>(hRow + jOff, hVal + alphaY * load<f64>(yDampedPtr + jOff) - alphaH * load<f64>(hsPtr + jOff));
    }
  }

  return 1;
}
