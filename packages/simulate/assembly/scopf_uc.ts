// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * AssemblyScript Power-Grid SCOPF, AC-OPF, Unit Commitment & RLVR Batch Kernels:
 * - scopf_screen_n1_contingencies: Vectorized LODF N-1 contingency screening
 * - scopf_solve_projected_qp: Augmented-Lagrangian + Barzilai-Borwein SPG SCOPF solver with cutting planes
 * - ac_opf_newton_step: Primal-dual interior-point Newton step for AC-OPF
 * - uc_dp_dispatch: Priority-list dynamic programming multi-period Unit Commitment
 * - rlvr_eval_powergrid_batch: Coarse-grained C-ABI batch N-1 evaluator for modelscript/powergrid-n1-redispatch@1.0.0
 *
 * All exported C-ABI functions avoid default parameter values so `asc` emits flat
 * scalar/pointer WASM signatures without `@varargs` wrappers.
 */

export const POWERGRID_RLVR_STRIDE_F64: i32 = 8;

// ---------------------------------------------------------------------------
// Internal Linear Algebra & Grid Helpers
// ---------------------------------------------------------------------------

function scopf_solveLinearInPlace(aPtr: usize, bPtr: usize, n: i32, outXPtr: usize): bool {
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

function scopf_computePtdfLodfInternal(
  nBus: i32,
  nBranch: i32,
  slackBus: i32,
  fromPtr: usize,
  toPtr: usize,
  xPtr: usize,
  outPtdfPtr: usize,
  outLodfPtr: usize,
): bool {
  const nRed = nBus - 1;
  if (nRed <= 0 || nBranch <= 0) return false;

  const busToRed = heap.alloc(<usize>nBus << 2);
  let cursor: i32 = 0;
  for (let i: i32 = 0; i < nBus; i++) {
    if (i == slackBus) {
      store<i32>(busToRed + (<usize>i << 2), -1);
    } else {
      store<i32>(busToRed + (<usize>i << 2), cursor);
      cursor++;
    }
  }

  const redBytes = (<usize>nRed * <usize>nRed) << 3;
  const bMat = heap.alloc(redBytes);
  memory.fill(bMat, 0, redBytes);

  for (let k: i32 = 0; k < nBranch; k++) {
    const f = load<i32>(fromPtr + (<usize>k << 2));
    const t = load<i32>(toPtr + (<usize>k << 2));
    if (f < 0 || f >= nBus || t < 0 || t >= nBus) continue;
    let x = load<f64>(xPtr + (<usize>k << 3));
    if (Math.abs(x) <= 1e-5) x = 0.01;
    const b = 1.0 / x;
    const rf = load<i32>(busToRed + (<usize>f << 2));
    const rt = load<i32>(busToRed + (<usize>t << 2));
    if (rf >= 0) {
      const off = bMat + ((<usize>rf * <usize>nRed + <usize>rf) << 3);
      store<f64>(off, load<f64>(off) + b);
    }
    if (rt >= 0) {
      const off = bMat + ((<usize>rt * <usize>nRed + <usize>rt) << 3);
      store<f64>(off, load<f64>(off) + b);
    }
    if (rf >= 0 && rt >= 0) {
      const o1 = bMat + ((<usize>rf * <usize>nRed + <usize>rt) << 3);
      const o2 = bMat + ((<usize>rt * <usize>nRed + <usize>rf) << 3);
      store<f64>(o1, load<f64>(o1) - b);
      store<f64>(o2, load<f64>(o2) - b);
    }
  }

  const xRed = heap.alloc(redBytes);
  const workA = heap.alloc(redBytes);
  const rhs = heap.alloc(<usize>nRed << 3);
  const col = heap.alloc(<usize>nRed << 3);

  for (let c: i32 = 0; c < nRed; c++) {
    memory.copy(workA, bMat, redBytes);
    memory.fill(rhs, 0, <usize>nRed << 3);
    store<f64>(rhs + (<usize>c << 3), 1.0);
    if (!scopf_solveLinearInPlace(workA, rhs, nRed, col)) {
      heap.free(busToRed);
      heap.free(bMat);
      heap.free(xRed);
      heap.free(workA);
      heap.free(rhs);
      heap.free(col);
      return false;
    }
    for (let r: i32 = 0; r < nRed; r++) {
      store<f64>(xRed + ((<usize>r * <usize>nRed + <usize>c) << 3), load<f64>(col + (<usize>r << 3)));
    }
  }

  memory.fill(outPtdfPtr, 0, (<usize>nBranch * <usize>nBus) << 3);
  for (let l: i32 = 0; l < nBranch; l++) {
    const f = load<i32>(fromPtr + (<usize>l << 2));
    const t = load<i32>(toPtr + (<usize>l << 2));
    if (f < 0 || f >= nBus || t < 0 || t >= nBus) continue;
    let x = load<f64>(xPtr + (<usize>l << 3));
    if (Math.abs(x) <= 1e-5) x = 0.01;
    const invX = 1.0 / x;
    const rf = load<i32>(busToRed + (<usize>f << 2));
    const rt = load<i32>(busToRed + (<usize>t << 2));
    for (let i: i32 = 0; i < nBus; i++) {
      const ri = load<i32>(busToRed + (<usize>i << 2));
      if (ri < 0) continue;
      const xf = rf >= 0 ? load<f64>(xRed + ((<usize>rf * <usize>nRed + <usize>ri) << 3)) : 0.0;
      const xt = rt >= 0 ? load<f64>(xRed + ((<usize>rt * <usize>nRed + <usize>ri) << 3)) : 0.0;
      store<f64>(outPtdfPtr + ((<usize>l * <usize>nBus + <usize>i) << 3), (xf - xt) * invX);
    }
  }

  if (outLodfPtr != 0) {
    memory.fill(outLodfPtr, 0, (<usize>nBranch * <usize>nBranch) << 3);
    for (let k: i32 = 0; k < nBranch; k++) {
      const fk = load<i32>(fromPtr + (<usize>k << 2));
      const tk = load<i32>(toPtr + (<usize>k << 2));
      if (fk < 0 || fk >= nBus || tk < 0 || tk >= nBus) continue;
      const ptdfKK =
        load<f64>(outPtdfPtr + ((<usize>k * <usize>nBus + <usize>fk) << 3)) -
        load<f64>(outPtdfPtr + ((<usize>k * <usize>nBus + <usize>tk) << 3));
      const denom = 1.0 - ptdfKK;
      for (let l: i32 = 0; l < nBranch; l++) {
        if (l == k) {
          store<f64>(outLodfPtr + ((<usize>l * <usize>nBranch + <usize>k) << 3), -1.0);
        } else if (Math.abs(denom) > 1e-4) {
          const ptdfLK =
            load<f64>(outPtdfPtr + ((<usize>l * <usize>nBus + <usize>fk) << 3)) -
            load<f64>(outPtdfPtr + ((<usize>l * <usize>nBus + <usize>tk) << 3));
          store<f64>(outLodfPtr + ((<usize>l * <usize>nBranch + <usize>k) << 3), ptdfLK / denom);
        }
      }
    }
  }

  heap.free(busToRed);
  heap.free(bMat);
  heap.free(xRed);
  heap.free(workA);
  heap.free(rhs);
  heap.free(col);
  return true;
}

@inline
function clamp01(v: f64): f64 {
  if (v <= 0.0 || isNaN(v)) return 0.0;
  if (v >= 1.0) return 1.0;
  return v;
}

@inline
function scopf_maxI32(a: i32, b: i32): i32 {
  return a > b ? a : b;
}

// ---------------------------------------------------------------------------
// 1. Vectorized LODF N-1 Contingency Screening
// ---------------------------------------------------------------------------

/**
 * Screens single-branch N-1 outages using precomputed LODF sensitivities:
 *   P_l^(k) = P_l^(0) + LODF(l, k) * P_k^(0).
 *
 * Uses `f64x2` SIMD vector arithmetic over pairs of monitored branches and records
 * the top `maxOut` worst violations exceeding `tolMw` (sorted descending by overload).
 *
 * - `contBranchIdxPtr`: `i32[nCont]` outaged branch indices, or `0` to screen all `[0..nBranch-1]`.
 * - `baseFlowsPtr`: `f64[nBranch]` pre-contingency branch flows (MW).
 * - `lodfPtr`: `f64[nBranch * nBranch]` row-major LODF matrix (`LODF[l * nBranch + k]`).
 * - `rateEmergPtr`: `f64[nBranch]` emergency thermal ratings (MW). Branches with `<= 0` or `>= 1e12` are skipped.
 * - `islandingMaskPtr`: optional `u8[nBranch]` (`1` = islanding outage to skip), or `0`.
 * - `outSummaryPtr`: optional `f64[4]`: `[totalViolCount, maxViolMw, worstContIdx, worstMonIdx]`.
 *
 * Returns total number of `(k, l)` pairs with overload `|P_l^(k)| - rateEmerg[l] > tolMw`.
 */
export function scopf_screen_n1_contingencies(
  nBranch: i32,
  nCont: i32,
  contBranchIdxPtr: usize,
  baseFlowsPtr: usize,
  lodfPtr: usize,
  rateEmergPtr: usize,
  islandingMaskPtr: usize,
  tolMw: f64,
  maxOut: i32,
  outContIdxPtr: usize,
  outMonIdxPtr: usize,
  outPostFlowPtr: usize,
  outViolMwPtr: usize,
  outSummaryPtr: usize,
): i32 {
  if (nBranch <= 0 || baseFlowsPtr == 0 || lodfPtr == 0 || rateEmergPtr == 0) {
    if (outSummaryPtr != 0) {
      store<f64>(outSummaryPtr, 0.0);
      store<f64>(outSummaryPtr + 8, 0.0);
      store<f64>(outSummaryPtr + 16, -1.0);
      store<f64>(outSummaryPtr + 24, -1.0);
    }
    return 0;
  }

  const effectiveCont = contBranchIdxPtr != 0 ? nCont : nBranch;
  if (effectiveCont <= 0) {
    if (outSummaryPtr != 0) {
      store<f64>(outSummaryPtr, 0.0);
      store<f64>(outSummaryPtr + 8, 0.0);
      store<f64>(outSummaryPtr + 16, -1.0);
      store<f64>(outSummaryPtr + 24, -1.0);
    }
    return 0;
  }

  let totalViol: i32 = 0;
  let recorded: i32 = 0;
  let maxViolMw: f64 = 0.0;
  let worstContIdx: i32 = -1;
  let worstMonIdx: i32 = -1;

  const canWrite =
    maxOut > 0 && outContIdxPtr != 0 && outMonIdxPtr != 0 && outPostFlowPtr != 0 && outViolMwPtr != 0;

  // Scratch buffer for one contingency's LODF column when vectorizing pairs
  const lodfColPtr = heap.alloc(<usize>nBranch << 3);

  for (let c: i32 = 0; c < effectiveCont; c++) {
    const k = contBranchIdxPtr != 0 ? load<i32>(contBranchIdxPtr + (<usize>c << 2)) : c;
    if (k < 0 || k >= nBranch) continue;
    if (islandingMaskPtr != 0 && load<u8>(islandingMaskPtr + <usize>k) != 0) continue;

    const pFlowK = load<f64>(baseFlowsPtr + (<usize>k << 3));
    if (Math.abs(pFlowK) < 1e-9) continue;

    // Gather column k of LODF into contiguous memory for SIMD loads
    for (let l: i32 = 0; l < nBranch; l++) {
      store<f64>(
        lodfColPtr + (<usize>l << 3),
        load<f64>(lodfPtr + ((<usize>l * <usize>nBranch + <usize>k) << 3)),
      );
    }

    const vPk = f64x2.splat(pFlowK);
    let l: i32 = 0;

    for (; l + 1 < nBranch; l += 2) {
      const off = <usize>l << 3;
      const vBase = v128.load(baseFlowsPtr + off);
      const vLodf = v128.load(lodfColPtr + off);
      const vRate = v128.load(rateEmergPtr + off);
      const vPost = f64x2.add(vBase, f64x2.mul(vLodf, vPk));
      const vViol = f64x2.sub(f64x2.abs(vPost), vRate);

      for (let lane: i32 = 0; lane < 2; lane++) {
        const mon = l + lane;
        if (mon == k) continue;
        const rate = lane == 0 ? f64x2.extract_lane(vRate, 0) : f64x2.extract_lane(vRate, 1);
        if (rate <= 0.0 || rate >= 1e12) continue;
        const viol = lane == 0 ? f64x2.extract_lane(vViol, 0) : f64x2.extract_lane(vViol, 1);
        if (viol > tolMw) {
          const post = lane == 0 ? f64x2.extract_lane(vPost, 0) : f64x2.extract_lane(vPost, 1);
          totalViol++;
          if (viol > maxViolMw) {
            maxViolMw = viol;
            worstContIdx = k;
            worstMonIdx = mon;
          }
          if (canWrite) {
            if (recorded < maxOut) {
              store<i32>(outContIdxPtr + (<usize>recorded << 2), k);
              store<i32>(outMonIdxPtr + (<usize>recorded << 2), mon);
              store<f64>(outPostFlowPtr + (<usize>recorded << 3), post);
              store<f64>(outViolMwPtr + (<usize>recorded << 3), viol);
              recorded++;
            } else {
              // Replace smallest recorded violation if current is larger
              let minIdx: i32 = 0;
              let minVal: f64 = load<f64>(outViolMwPtr);
              for (let r: i32 = 1; r < maxOut; r++) {
                const vr = load<f64>(outViolMwPtr + (<usize>r << 3));
                if (vr < minVal) {
                  minVal = vr;
                  minIdx = r;
                }
              }
              if (viol > minVal) {
                store<i32>(outContIdxPtr + (<usize>minIdx << 2), k);
                store<i32>(outMonIdxPtr + (<usize>minIdx << 2), mon);
                store<f64>(outPostFlowPtr + (<usize>minIdx << 3), post);
                store<f64>(outViolMwPtr + (<usize>minIdx << 3), viol);
              }
            }
          }
        }
      }
    }

    for (; l < nBranch; l++) {
      if (l == k) continue;
      const rate = load<f64>(rateEmergPtr + (<usize>l << 3));
      if (rate <= 0.0 || rate >= 1e12) continue;
      const post = load<f64>(baseFlowsPtr + (<usize>l << 3)) + load<f64>(lodfColPtr + (<usize>l << 3)) * pFlowK;
      const viol = Math.abs(post) - rate;
      if (viol > tolMw) {
        totalViol++;
        if (viol > maxViolMw) {
          maxViolMw = viol;
          worstContIdx = k;
          worstMonIdx = l;
        }
        if (canWrite) {
          if (recorded < maxOut) {
            store<i32>(outContIdxPtr + (<usize>recorded << 2), k);
            store<i32>(outMonIdxPtr + (<usize>recorded << 2), l);
            store<f64>(outPostFlowPtr + (<usize>recorded << 3), post);
            store<f64>(outViolMwPtr + (<usize>recorded << 3), viol);
            recorded++;
          } else {
            let minIdx: i32 = 0;
            let minVal: f64 = load<f64>(outViolMwPtr);
            for (let r: i32 = 1; r < maxOut; r++) {
              const vr = load<f64>(outViolMwPtr + (<usize>r << 3));
              if (vr < minVal) {
                minVal = vr;
                minIdx = r;
              }
            }
            if (viol > minVal) {
              store<i32>(outContIdxPtr + (<usize>minIdx << 2), k);
              store<i32>(outMonIdxPtr + (<usize>minIdx << 2), l);
              store<f64>(outPostFlowPtr + (<usize>minIdx << 3), post);
              store<f64>(outViolMwPtr + (<usize>minIdx << 3), viol);
            }
          }
        }
      }
    }
  }

  heap.free(lodfColPtr);

  // Sort recorded violations descending by violMw
  if (canWrite && recorded > 1) {
    for (let i: i32 = 0; i < recorded - 1; i++) {
      let best = i;
      let bestV = load<f64>(outViolMwPtr + (<usize>i << 3));
      for (let j: i32 = i + 1; j < recorded; j++) {
        const vj = load<f64>(outViolMwPtr + (<usize>j << 3));
        if (vj > bestV) {
          bestV = vj;
          best = j;
        }
      }
      if (best != i) {
        const ti = load<i32>(outContIdxPtr + (<usize>i << 2));
        store<i32>(outContIdxPtr + (<usize>i << 2), load<i32>(outContIdxPtr + (<usize>best << 2)));
        store<i32>(outContIdxPtr + (<usize>best << 2), ti);

        const tm = load<i32>(outMonIdxPtr + (<usize>i << 2));
        store<i32>(outMonIdxPtr + (<usize>i << 2), load<i32>(outMonIdxPtr + (<usize>best << 2)));
        store<i32>(outMonIdxPtr + (<usize>best << 2), tm);

        const tp = load<f64>(outPostFlowPtr + (<usize>i << 3));
        store<f64>(outPostFlowPtr + (<usize>i << 3), load<f64>(outPostFlowPtr + (<usize>best << 3)));
        store<f64>(outPostFlowPtr + (<usize>best << 3), tp);

        store<f64>(outViolMwPtr + (<usize>best << 3), load<f64>(outViolMwPtr + (<usize>i << 3)));
        store<f64>(outViolMwPtr + (<usize>i << 3), bestV);
      }
    }
  }

  if (outSummaryPtr != 0) {
    store<f64>(outSummaryPtr, <f64>totalViol);
    store<f64>(outSummaryPtr + 8, maxViolMw);
    store<f64>(outSummaryPtr + 16, <f64>worstContIdx);
    store<f64>(outSummaryPtr + 24, <f64>worstMonIdx);
  }
  return totalViol;
}

// ---------------------------------------------------------------------------
// 2. Projected-Gradient / Augmented-Lagrangian SCOPF QP Solver
// ---------------------------------------------------------------------------

/**
 * Exact Euclidean projection onto the capped simplex:
 *   S = { p in R^n : pMin <= p <= pMax, sum(p) = targetSum }
 * Returns the Lagrange multiplier `nu` of the equality constraint.
 */
function scopf_projectCappedSimplex(
  yPtr: usize,
  pMinPtr: usize,
  pMaxPtr: usize,
  n: i32,
  targetSum: f64,
  outPtr: usize,
): f64 {
  let lo: f64 = 1e30;
  let hi: f64 = -1e30;
  for (let i: i32 = 0; i < n; i++) {
    const yi = load<f64>(yPtr + (<usize>i << 3));
    const lbi = load<f64>(pMinPtr + (<usize>i << 3));
    const ubi = load<f64>(pMaxPtr + (<usize>i << 3));
    const vLo = yi - ubi;
    const vHi = yi - lbi;
    if (vLo < lo) lo = vLo;
    if (vHi > hi) hi = vHi;
  }
  lo -= 1.0;
  hi += 1.0;

  for (let it: i32 = 0; it < 60; it++) {
    const mid = 0.5 * (lo + hi);
    let sum: f64 = 0.0;
    for (let i: i32 = 0; i < n; i++) {
      const yi = load<f64>(yPtr + (<usize>i << 3));
      const lbi = load<f64>(pMinPtr + (<usize>i << 3));
      const ubi = load<f64>(pMaxPtr + (<usize>i << 3));
      let v = yi - mid;
      if (v < lbi) v = lbi;
      if (v > ubi) v = ubi;
      sum += v;
    }
    if (sum > targetSum) {
      lo = mid;
    } else {
      hi = mid;
    }
    if (hi - lo < 1e-13 * (1.0 + Math.abs(mid))) break;
  }

  const nu = 0.5 * (lo + hi);
  for (let i: i32 = 0; i < n; i++) {
    const yi = load<f64>(yPtr + (<usize>i << 3));
    const lbi = load<f64>(pMinPtr + (<usize>i << 3));
    const ubi = load<f64>(pMaxPtr + (<usize>i << 3));
    let v = yi - nu;
    if (v < lbi) v = lbi;
    if (v > ubi) v = ubi;
    store<f64>(outPtr + (<usize>i << 3), v);
  }
  return nu;
}

/**
 * Evaluates Augmented Lagrangian objective and gradient with proximal regularization:
 *   L_rho(p) = sum(c2*p^2 + c1*p + c0) + 0.5*epsProx*||p - pRef||^2
 *            + (1/(2*rho)) * sum_c ([max(0, lamPlus + rho*(f_c - R_c))]^2 + [max(0, lamMinus + rho*(-f_c - R_c))]^2)
 */
function scopf_evalAugLag(
  pPtr: usize,
  pRefPtr: usize,
  nGen: i32,
  c2Ptr: usize,
  c1Ptr: usize,
  c0Ptr: usize,
  nCon: i32,
  conAPtr: usize,
  conOffsetPtr: usize,
  conLimPtr: usize,
  lamPlusPtr: usize,
  lamMinusPtr: usize,
  rho: f64,
  epsProx: f64,
  outGradPtr: usize,
): f64 {
  let obj: f64 = 0.0;
  for (let g: i32 = 0; g < nGen; g++) {
    const pg = load<f64>(pPtr + (<usize>g << 3));
    const pRef = load<f64>(pRefPtr + (<usize>g << 3));
    const c2 = c2Ptr != 0 ? load<f64>(c2Ptr + (<usize>g << 3)) : 0.0;
    const c1 = c1Ptr != 0 ? load<f64>(c1Ptr + (<usize>g << 3)) : 0.0;
    const c0 = c0Ptr != 0 ? load<f64>(c0Ptr + (<usize>g << 3)) : 0.0;
    const diff = pg - pRef;
    obj += c2 * pg * pg + c1 * pg + c0 + 0.5 * epsProx * diff * diff;
    store<f64>(outGradPtr + (<usize>g << 3), 2.0 * c2 * pg + c1 + epsProx * diff);
  }

  if (nCon <= 0) return obj;

  const inv2Rho = 0.5 / rho;
  for (let c: i32 = 0; c < nCon; c++) {
    const rowOff = <usize>c * <usize>nGen;
    let flow: f64 = load<f64>(conOffsetPtr + (<usize>c << 3));
    for (let g: i32 = 0; g < nGen; g++) {
      flow += load<f64>(conAPtr + ((rowOff + <usize>g) << 3)) * load<f64>(pPtr + (<usize>g << 3));
    }
    const lim = load<f64>(conLimPtr + (<usize>c << 3));
    const lp = load<f64>(lamPlusPtr + (<usize>c << 3));
    const lm = load<f64>(lamMinusPtr + (<usize>c << 3));

    const augP = lp + rho * (flow - lim);
    const augM = lm + rho * (-flow - lim);
    const effP = augP > 0.0 ? augP : 0.0;
    const effM = augM > 0.0 ? augM : 0.0;

    obj += inv2Rho * (effP * effP - lp * lp + effM * effM - lm * lm);

    const netDual = effP - effM;
    if (netDual != 0.0) {
      for (let g: i32 = 0; g < nGen; g++) {
        const goff = outGradPtr + (<usize>g << 3);
        store<f64>(goff, load<f64>(goff) + netDual * load<f64>(conAPtr + ((rowOff + <usize>g) << 3)));
      }
    }
  }
  return obj;
}

/**
 * Solves Security-Constrained DC Economic Dispatch QP:
 *   min sum_g (c2[g]*Pg[g]^2 + c1[g]*Pg[g] + c0[g])
 *   s.t. pMin <= Pg <= pMax, sum(Pg) = totalDemandMw,
 *        |flow_l(Pg)| <= rateA[l], and |postFlow_{l,k}(Pg)| <= rateEmerg[l].
 *
 * Uses Proximal Augmented Lagrangian with Barzilai-Borwein Spectral Projected Gradient
 * onto the exact capped simplex, plus automatic LODF cutting-plane iterations when
 * `lodfPtr != 0 && rateEmergPtr != 0 && maxCuttingIter > 0`.
 *
 * Returns:
 *   0 = optimal & feasible within `tolMw`
 *   1 = solved with residual violation > `tolMw` (or hit max cutting iterations)
 *  -1 = invalid dimensions or infeasible generator capacity bounds vs demand
 */
export function scopf_solve_projected_qp(
  nBus: i32,
  nBranch: i32,
  nGen: i32,
  genBusPtr: usize,
  pMinPtr: usize,
  pMaxPtr: usize,
  c2Ptr: usize,
  c1Ptr: usize,
  c0Ptr: usize,
  busLoadPtr: usize,
  ptdfPtr: usize,
  lodfPtr: usize,
  rateAPtr: usize,
  rateEmergPtr: usize,
  islandingMaskPtr: usize,
  nInitCuts: i32,
  initCutContPtr: usize,
  initCutMonPtr: usize,
  tolMw: f64,
  maxCuttingIter: i32,
  outPgPtr: usize,
  outFlowsPtr: usize,
  outShadowPtr: usize,
  outSummaryPtr: usize,
): i32 {
  if (nGen <= 0 || pMinPtr == 0 || pMaxPtr == 0 || outPgPtr == 0) return -1;

  let totalDemand: f64 = 0.0;
  if (busLoadPtr != 0 && nBus > 0) {
    for (let i: i32 = 0; i < nBus; i++) {
      totalDemand += load<f64>(busLoadPtr + (<usize>i << 3));
    }
  }

  let sumMin: f64 = 0.0;
  let sumMax: f64 = 0.0;
  let avgCostScale: f64 = 1.0;
  for (let g: i32 = 0; g < nGen; g++) {
    const lb = load<f64>(pMinPtr + (<usize>g << 3));
    const ub = load<f64>(pMaxPtr + (<usize>g << 3));
    if (lb > ub + 1e-9) return -1;
    sumMin += lb;
    sumMax += ub;
    if (c1Ptr != 0) {
      const c1 = Math.abs(load<f64>(c1Ptr + (<usize>g << 3)));
      if (c1 > avgCostScale) avgCostScale = c1;
    }
  }
  if (sumMin > totalDemand + 1e-6 || sumMax < totalDemand - 1e-6) return -1;

  const hasNet = nBus > 0 && nBranch > 0 && ptdfPtr != 0 && genBusPtr != 0;

  // Base load flow offset fLoad[l] = -sum_n PTDF[l, n] * busLoad[n]
  const fLoadPtr = hasNet ? heap.alloc(<usize>nBranch << 3) : 0;
  if (hasNet) {
    for (let l: i32 = 0; l < nBranch; l++) {
      let fl: f64 = 0.0;
      if (busLoadPtr != 0) {
        const rowOff = <usize>l * <usize>nBus;
        for (let i: i32 = 0; i < nBus; i++) {
          fl -= load<f64>(ptdfPtr + ((rowOff + <usize>i) << 3)) * load<f64>(busLoadPtr + (<usize>i << 3));
        }
      }
      store<f64>(fLoadPtr + (<usize>l << 3), fl);
    }
  }

  // Max linear constraints: base rated branches + initial cuts + cutting-plane additions
  const extraCutsCap = maxCuttingIter > 0 ? maxCuttingIter * 4 + 8 : 0;
  const maxCuts = (nInitCuts > 0 ? nInitCuts : 0) + extraCutsCap;
  const maxCon = (hasNet ? nBranch : 0) + maxCuts;
  const capCon = maxCon > 0 ? maxCon : 1;

  const conAPtr = heap.alloc((<usize>capCon * <usize>nGen) << 3);
  const conOffsetPtr = heap.alloc(<usize>capCon << 3);
  const conLimPtr = heap.alloc(<usize>capCon << 3);
  const conBranchMapPtr = heap.alloc(<usize>capCon << 2);
  const cutContListPtr = maxCuts > 0 ? heap.alloc(<usize>maxCuts << 2) : 0;
  const cutMonListPtr = maxCuts > 0 ? heap.alloc(<usize>maxCuts << 2) : 0;

  let nBaseCon: i32 = 0;
  if (hasNet && rateAPtr != 0) {
    for (let l: i32 = 0; l < nBranch; l++) {
      const rateA = load<f64>(rateAPtr + (<usize>l << 3));
      if (rateA <= 0.0 || rateA >= 1e12) continue;
      const rowOff = <usize>nBaseCon * <usize>nGen;
      const ptdfRow = <usize>l * <usize>nBus;
      for (let g: i32 = 0; g < nGen; g++) {
        const bg = load<i32>(genBusPtr + (<usize>g << 2));
        const val = bg >= 0 && bg < nBus ? load<f64>(ptdfPtr + ((ptdfRow + <usize>bg) << 3)) : 0.0;
        store<f64>(conAPtr + ((rowOff + <usize>g) << 3), val);
      }
      store<f64>(conOffsetPtr + (<usize>nBaseCon << 3), load<f64>(fLoadPtr + (<usize>l << 3)));
      store<f64>(conLimPtr + (<usize>nBaseCon << 3), rateA);
      store<i32>(conBranchMapPtr + (<usize>nBaseCon << 2), l);
      nBaseCon++;
    }
  }

  let nCon = nBaseCon;
  let nActiveCuts: i32 = 0;

  // Add caller-supplied initial N-1 cuts
  if (hasNet && lodfPtr != 0 && rateEmergPtr != 0 && nInitCuts > 0 && initCutContPtr != 0 && initCutMonPtr != 0) {
    for (let c: i32 = 0; c < nInitCuts; c++) {
      const k = load<i32>(initCutContPtr + (<usize>c << 2));
      const l = load<i32>(initCutMonPtr + (<usize>c << 2));
      if (k < 0 || k >= nBranch || l < 0 || l >= nBranch || k == l) continue;
      const rEmerg = load<f64>(rateEmergPtr + (<usize>l << 3));
      if (rEmerg <= 0.0 || rEmerg >= 1e12) continue;
      const lodfLK = load<f64>(lodfPtr + ((<usize>l * <usize>nBranch + <usize>k) << 3));
      const rowOff = <usize>nCon * <usize>nGen;
      for (let g: i32 = 0; g < nGen; g++) {
        const bg = load<i32>(genBusPtr + (<usize>g << 2));
        const pL = bg >= 0 && bg < nBus ? load<f64>(ptdfPtr + ((<usize>l * <usize>nBus + <usize>bg) << 3)) : 0.0;
        const pK = bg >= 0 && bg < nBus ? load<f64>(ptdfPtr + ((<usize>k * <usize>nBus + <usize>bg) << 3)) : 0.0;
        store<f64>(conAPtr + ((rowOff + <usize>g) << 3), pL + lodfLK * pK);
      }
      store<f64>(
        conOffsetPtr + (<usize>nCon << 3),
        load<f64>(fLoadPtr + (<usize>l << 3)) + lodfLK * load<f64>(fLoadPtr + (<usize>k << 3)),
      );
      store<f64>(conLimPtr + (<usize>nCon << 3), rEmerg);
      store<i32>(conBranchMapPtr + (<usize>nCon << 2), -1);
      store<i32>(cutContListPtr + (<usize>nActiveCuts << 2), k);
      store<i32>(cutMonListPtr + (<usize>nActiveCuts << 2), l);
      nCon++;
      nActiveCuts++;
    }
  }

  // Scratch vectors for SPG + AL
  const genBytes = <usize>nGen << 3;
  const pPtr = heap.alloc(genBytes);
  const pRefPtr = heap.alloc(genBytes);
  const pNewPtr = heap.alloc(genBytes);
  const yPtr = heap.alloc(genBytes);
  const gradPtr = heap.alloc(genBytes);
  const gradNewPtr = heap.alloc(genBytes);
  const dPtr = heap.alloc(genBytes);
  const lamPlusPtr = heap.alloc(<usize>capCon << 3);
  const lamMinusPtr = heap.alloc(<usize>capCon << 3);
  const fHistPtr = heap.alloc(8 << 3);

  // Initialize p at feasible midpoint projection
  for (let g: i32 = 0; g < nGen; g++) {
    const lb = load<f64>(pMinPtr + (<usize>g << 3));
    const ub = load<f64>(pMaxPtr + (<usize>g << 3));
    store<f64>(yPtr + (<usize>g << 3), 0.5 * (lb + ub));
  }
  let sysLmp = scopf_projectCappedSimplex(yPtr, pMinPtr, pMaxPtr, nGen, totalDemand, pPtr);

  const nOuterCutLoops = hasNet && lodfPtr != 0 && rateEmergPtr != 0 && maxCuttingIter > 0 ? maxCuttingIter : 1;
  const autoCutEnabled = hasNet && lodfPtr != 0 && rateEmergPtr != 0 && maxCuttingIter > 0;
  const baseFlowsWorkPtr = hasNet ? heap.alloc(<usize>nBranch << 3) : 0;

  let totalCutIters: i32 = 0;
  let maxViolMw: f64 = 0.0;

  for (let cutIter: i32 = 0; cutIter < nOuterCutLoops; cutIter++) {
    totalCutIters++;
    memory.fill(lamPlusPtr, 0, <usize>capCon << 3);
    memory.fill(lamMinusPtr, 0, <usize>capCon << 3);

    let rho: f64 = Math.max(0.5, avgCostScale * 0.05);
    const epsProx: f64 = 1e-6;

    // Augmented Lagrangian outer loop
    for (let al: i32 = 0; al < 32; al++) {
      memory.copy(pRefPtr, pPtr, genBytes);
      let fCurr = scopf_evalAugLag(
        pPtr, pRefPtr, nGen, c2Ptr, c1Ptr, c0Ptr,
        nCon, conAPtr, conOffsetPtr, conLimPtr, lamPlusPtr, lamMinusPtr, rho, epsProx, gradPtr,
      );

      for (let m: i32 = 0; m < 8; m++) store<f64>(fHistPtr + (<usize>m << 3), fCurr);

      let alphaBB: f64 = 1.0 / Math.max(1.0, rho);
      for (let spg: i32 = 0; spg < 150; spg++) {
        // Compute projected gradient direction d = Proj(p - alphaBB * grad) - p
        for (let g: i32 = 0; g < nGen; g++) {
          store<f64>(
            yPtr + (<usize>g << 3),
            load<f64>(pPtr + (<usize>g << 3)) - load<f64>(gradPtr + (<usize>g << 3)),
          );
        }
        sysLmp = scopf_projectCappedSimplex(yPtr, pMinPtr, pMaxPtr, nGen, totalDemand, dPtr);

        let pgNormInf: f64 = 0.0;
        for (let g: i32 = 0; g < nGen; g++) {
          const diff = Math.abs(load<f64>(dPtr + (<usize>g << 3)) - load<f64>(pPtr + (<usize>g << 3)));
          if (diff > pgNormInf) pgNormInf = diff;
        }
        if (pgNormInf < 1e-9) break;

        for (let g: i32 = 0; g < nGen; g++) {
          store<f64>(
            yPtr + (<usize>g << 3),
            load<f64>(pPtr + (<usize>g << 3)) - alphaBB * load<f64>(gradPtr + (<usize>g << 3)),
          );
        }
        scopf_projectCappedSimplex(yPtr, pMinPtr, pMaxPtr, nGen, totalDemand, dPtr);

        let gDotD: f64 = 0.0;
        for (let g: i32 = 0; g < nGen; g++) {
          const dg = load<f64>(dPtr + (<usize>g << 3)) - load<f64>(pPtr + (<usize>g << 3));
          store<f64>(dPtr + (<usize>g << 3), dg);
          gDotD += load<f64>(gradPtr + (<usize>g << 3)) * dg;
        }
        if (gDotD >= -1e-16) break;

        let fRefMax: f64 = load<f64>(fHistPtr);
        for (let m: i32 = 1; m < 8; m++) {
          const vm = load<f64>(fHistPtr + (<usize>m << 3));
          if (vm > fRefMax) fRefMax = vm;
        }

        // Backtracking Armijo line search along feasible segment p + step * d
        let step: f64 = 1.0;
        let fNext: f64 = fCurr;
        for (let ls: i32 = 0; ls < 16; ls++) {
          for (let g: i32 = 0; g < nGen; g++) {
            store<f64>(
              pNewPtr + (<usize>g << 3),
              load<f64>(pPtr + (<usize>g << 3)) + step * load<f64>(dPtr + (<usize>g << 3)),
            );
          }
          fNext = scopf_evalAugLag(
            pNewPtr, pRefPtr, nGen, c2Ptr, c1Ptr, c0Ptr,
            nCon, conAPtr, conOffsetPtr, conLimPtr, lamPlusPtr, lamMinusPtr, rho, epsProx, gradNewPtr,
          );
          if (fNext <= fRefMax + 1e-4 * step * gDotD) break;
          step *= 0.5;
        }

        // Barzilai-Borwein step update
        let sDotS: f64 = 0.0;
        let sDotY: f64 = 0.0;
        for (let g: i32 = 0; g < nGen; g++) {
          const sg = load<f64>(pNewPtr + (<usize>g << 3)) - load<f64>(pPtr + (<usize>g << 3));
          const yg = load<f64>(gradNewPtr + (<usize>g << 3)) - load<f64>(gradPtr + (<usize>g << 3));
          sDotS += sg * sg;
          sDotY += sg * yg;
        }
        if (sDotY > 1e-16) {
          alphaBB = sDotS / sDotY;
          if (alphaBB < 1e-7) alphaBB = 1e-7;
          if (alphaBB > 1e5) alphaBB = 1e5;
        } else {
          alphaBB = 1.0;
        }

        memory.copy(pPtr, pNewPtr, genBytes);
        memory.copy(gradPtr, gradNewPtr, genBytes);
        fCurr = fNext;
        store<f64>(fHistPtr + (<usize>((spg + 1) & 7) << 3), fCurr);
      }

      // Dual multiplier update & feasibility check
      let maxConViol: f64 = 0.0;
      for (let c: i32 = 0; c < nCon; c++) {
        const rowOff = <usize>c * <usize>nGen;
        let flow: f64 = load<f64>(conOffsetPtr + (<usize>c << 3));
        for (let g: i32 = 0; g < nGen; g++) {
          flow += load<f64>(conAPtr + ((rowOff + <usize>g) << 3)) * load<f64>(pPtr + (<usize>g << 3));
        }
        const lim = load<f64>(conLimPtr + (<usize>c << 3));
        const vp = flow - lim;
        const vm = -flow - lim;
        if (vp > maxConViol) maxConViol = vp;
        if (vm > maxConViol) maxConViol = vm;

        let np = load<f64>(lamPlusPtr + (<usize>c << 3)) + rho * vp;
        let nm = load<f64>(lamMinusPtr + (<usize>c << 3)) + rho * vm;
        store<f64>(lamPlusPtr + (<usize>c << 3), np > 0.0 ? np : 0.0);
        store<f64>(lamMinusPtr + (<usize>c << 3), nm > 0.0 ? nm : 0.0);
      }

      let proxShift: f64 = 0.0;
      for (let g: i32 = 0; g < nGen; g++) {
        const d = Math.abs(load<f64>(pPtr + (<usize>g << 3)) - load<f64>(pRefPtr + (<usize>g << 3)));
        if (d > proxShift) proxShift = d;
      }

      if (maxConViol <= Math.min(1e-4, tolMw * 0.1) && proxShift <= 1e-5) {
        break;
      }
      if (maxConViol > 1e-4 && rho < 1e6) {
        rho = Math.min(1e6, rho * 3.0);
      }
    }

    // Compute current base line flows and check N-1 contingencies
    maxViolMw = 0.0;
    if (hasNet) {
      for (let l: i32 = 0; l < nBranch; l++) {
        let flow = load<f64>(fLoadPtr + (<usize>l << 3));
        const ptdfRow = <usize>l * <usize>nBus;
        for (let g: i32 = 0; g < nGen; g++) {
          const bg = load<i32>(genBusPtr + (<usize>g << 2));
          if (bg >= 0 && bg < nBus) {
            flow += load<f64>(ptdfPtr + ((ptdfRow + <usize>bg) << 3)) * load<f64>(pPtr + (<usize>g << 3));
          }
        }
        store<f64>(baseFlowsWorkPtr + (<usize>l << 3), flow);
        if (rateAPtr != 0) {
          const rateA = load<f64>(rateAPtr + (<usize>l << 3));
          if (rateA > 0.0 && rateA < 1e12) {
            const ov = Math.abs(flow) - rateA;
            if (ov > maxViolMw) maxViolMw = ov;
          }
        }
      }

      if (autoCutEnabled && nCon < capCon) {
        const worstKPtr = heap.alloc(4);
        const worstLPtr = heap.alloc(4);
        const worstPostPtr = heap.alloc(8);
        const worstViolPtr = heap.alloc(8);
        const n1Count = scopf_screen_n1_contingencies(
          nBranch,
          nBranch,
          0,
          baseFlowsWorkPtr,
          lodfPtr,
          rateEmergPtr,
          islandingMaskPtr,
          tolMw,
          1,
          worstKPtr,
          worstLPtr,
          worstPostPtr,
          worstViolPtr,
          0,
        );
        const wk = n1Count > 0 ? load<i32>(worstKPtr) : -1;
        const wl = n1Count > 0 ? load<i32>(worstLPtr) : -1;
        const wv = n1Count > 0 ? load<f64>(worstViolPtr) : 0.0;
        heap.free(worstKPtr);
        heap.free(worstLPtr);
        heap.free(worstPostPtr);
        heap.free(worstViolPtr);

        if (wv > maxViolMw) maxViolMw = wv;
        if (n1Count <= 0 || wk < 0 || wl < 0) {
          break;
        }

        // Check if this (wk, wl) cut is already active
        let alreadyCut = false;
        for (let c: i32 = 0; c < nActiveCuts; c++) {
          if (
            load<i32>(cutContListPtr + (<usize>c << 2)) == wk &&
            load<i32>(cutMonListPtr + (<usize>c << 2)) == wl
          ) {
            alreadyCut = true;
            break;
          }
        }
        if (alreadyCut) break;

        // Add new N-1 cutting plane
        const rEmerg = load<f64>(rateEmergPtr + (<usize>wl << 3));
        const lodfLK = load<f64>(lodfPtr + ((<usize>wl * <usize>nBranch + <usize>wk) << 3));
        const rowOff = <usize>nCon * <usize>nGen;
        for (let g: i32 = 0; g < nGen; g++) {
          const bg = load<i32>(genBusPtr + (<usize>g << 2));
          const pL = bg >= 0 && bg < nBus ? load<f64>(ptdfPtr + ((<usize>wl * <usize>nBus + <usize>bg) << 3)) : 0.0;
          const pK = bg >= 0 && bg < nBus ? load<f64>(ptdfPtr + ((<usize>wk * <usize>nBus + <usize>bg) << 3)) : 0.0;
          store<f64>(conAPtr + ((rowOff + <usize>g) << 3), pL + lodfLK * pK);
        }
        store<f64>(
          conOffsetPtr + (<usize>nCon << 3),
          load<f64>(fLoadPtr + (<usize>wl << 3)) + lodfLK * load<f64>(fLoadPtr + (<usize>wk << 3)),
        );
        store<f64>(conLimPtr + (<usize>nCon << 3), rEmerg);
        store<i32>(conBranchMapPtr + (<usize>nCon << 2), -1);
        store<i32>(cutContListPtr + (<usize>nActiveCuts << 2), wk);
        store<i32>(cutMonListPtr + (<usize>nActiveCuts << 2), wl);
        nCon++;
        nActiveCuts++;
      } else {
        break;
      }
    } else {
      break;
    }
  }

  // Write optimal dispatches
  memory.copy(outPgPtr, pPtr, genBytes);

  // Compute objective cost
  let totalCost: f64 = 0.0;
  for (let g: i32 = 0; g < nGen; g++) {
    const pg = load<f64>(pPtr + (<usize>g << 3));
    const c2 = c2Ptr != 0 ? load<f64>(c2Ptr + (<usize>g << 3)) : 0.0;
    const c1 = c1Ptr != 0 ? load<f64>(c1Ptr + (<usize>g << 3)) : 0.0;
    const c0 = c0Ptr != 0 ? load<f64>(c0Ptr + (<usize>g << 3)) : 0.0;
    totalCost += c2 * pg * pg + c1 * pg + c0;
  }

  if (hasNet && outFlowsPtr != 0) {
    memory.copy(outFlowsPtr, baseFlowsWorkPtr, <usize>nBranch << 3);
  }
  if (hasNet && outShadowPtr != 0) {
    memory.fill(outShadowPtr, 0, <usize>nBranch << 3);
    for (let c: i32 = 0; c < nBaseCon; c++) {
      const br = load<i32>(conBranchMapPtr + (<usize>c << 2));
      if (br >= 0 && br < nBranch) {
        const netDual = load<f64>(lamPlusPtr + (<usize>c << 3)) - load<f64>(lamMinusPtr + (<usize>c << 3));
        store<f64>(outShadowPtr + (<usize>br << 3), netDual);
      }
    }
  }

  if (outSummaryPtr != 0) {
    store<f64>(outSummaryPtr, totalCost);
    store<f64>(outSummaryPtr + 8, -sysLmp);
    store<f64>(outSummaryPtr + 16, maxViolMw);
    store<f64>(outSummaryPtr + 24, <f64>totalCutIters);
  }

  if (fLoadPtr != 0) heap.free(fLoadPtr);
  if (baseFlowsWorkPtr != 0) heap.free(baseFlowsWorkPtr);
  if (cutContListPtr != 0) heap.free(cutContListPtr);
  if (cutMonListPtr != 0) heap.free(cutMonListPtr);
  heap.free(conAPtr);
  heap.free(conOffsetPtr);
  heap.free(conLimPtr);
  heap.free(conBranchMapPtr);
  heap.free(pPtr);
  heap.free(pRefPtr);
  heap.free(pNewPtr);
  heap.free(yPtr);
  heap.free(gradPtr);
  heap.free(gradNewPtr);
  heap.free(dPtr);
  heap.free(lamPlusPtr);
  heap.free(lamMinusPtr);
  heap.free(fHistPtr);

  return maxViolMw <= tolMw ? 0 : 1;
}

// ---------------------------------------------------------------------------
// 3. Primal-Dual Interior-Point Newton Step for AC-OPF
// ---------------------------------------------------------------------------

/**
 * Executes one Primal-Dual Interior-Point (PDIP / MIPS) Newton step for AC-OPF.
 *
 * State layout (`nVars = 2*nBus + 2*nGen`):
 *   `x[0 .. nBus-1]`             = Vm (p.u.)
 *   `x[nBus .. 2*nBus-1]`        = Va (rad)
 *   `x[2*nBus .. 2*nBus+nGen-1]` = Pg (p.u.)
 *   `x[2*nBus+nGen .. nVars-1]`  = Qg (p.u.)
 *
 * Assembles KKT residuals (dual stationarity, AC nodal P/Q balance, branch thermal limits
 * `Pf^2 + Qf^2 <= ratePu^2`, and log-barrier complementarity), solves the condensed
 * `(nVars + 2*nBus) x (nVars + 2*nBus)` KKT linear system via partial-pivoting LU,
 * recovers slack & multiplier steps, applies fraction-to-the-boundary updates in place,
 * and writes `[kktInf, eqInf, ineqInf, compGap, alphaPrimal, alphaDual]` to `outDiagPtr`.
 *
 * Returns `1` if the Newton linear solve succeeded, `0` if singular or invalid inputs.
 */
export function ac_opf_newton_step(
  nBus: i32,
  nGen: i32,
  nRated: i32,
  sbase: f64,
  gBusPtr: usize,
  bBusPtr: usize,
  pLoadPuPtr: usize,
  qLoadPuPtr: usize,
  genBusPtr: usize,
  c2Ptr: usize,
  c1Ptr: usize,
  brFromPtr: usize,
  brToPtr: usize,
  brRPtr: usize,
  brXPtr: usize,
  brBChgPtr: usize,
  brRatePuPtr: usize,
  xLBPtr: usize,
  xUBPtr: usize,
  xPtr: usize,
  sPtr: usize,
  lamPtr: usize,
  nuPtr: usize,
  zLPtr: usize,
  zUPtr: usize,
  mu: f64,
  tau: f64,
  reg: f64,
  outDiagPtr: usize,
): i32 {
  if (nBus <= 0 || nGen <= 0 || gBusPtr == 0 || bBusPtr == 0 || xPtr == 0 || lamPtr == 0) {
    return 0;
  }

  const nVars = 2 * nBus + 2 * nGen;
  const nEq = 2 * nBus;
  const nKkt = nVars + nEq;
  const hasIneq = nRated > 0 && sPtr != 0 && nuPtr != 0 && brFromPtr != 0 && brToPtr != 0;

  const pCalcPtr = heap.alloc(<usize>nBus << 3);
  const qCalcPtr = heap.alloc(<usize>nBus << 3);
  const eqResPtr = heap.alloc(<usize>nEq << 3);
  const gradFPtr = heap.alloc(<usize>nVars << 3);
  const dualResPtr = heap.alloc(<usize>nVars << 3);
  const jgPtr = heap.alloc((<usize>nEq * <usize>nVars) << 3);
  const kktMatPtr = heap.alloc((<usize>nKkt * <usize>nKkt) << 3);
  const kktRhsPtr = heap.alloc(<usize>nKkt << 3);
  const kktSolPtr = heap.alloc(<usize>nKkt << 3);

  memory.fill(gradFPtr, 0, <usize>nVars << 3);
  memory.fill(jgPtr, 0, (<usize>nEq * <usize>nVars) << 3);
  memory.fill(kktMatPtr, 0, (<usize>nKkt * <usize>nKkt) << 3);
  memory.fill(kktRhsPtr, 0, <usize>nKkt << 3);

  // 1. Objective gradient & Hessian diagonal (scaled by 1/sbase as in direct-ac-opf.ts)
  for (let g: i32 = 0; g < nGen; g++) {
    const pgPu = load<f64>(xPtr + (<usize>(2 * nBus + g) << 3));
    const c2 = c2Ptr != 0 ? load<f64>(c2Ptr + (<usize>g << 3)) : 0.0;
    const c1 = c1Ptr != 0 ? load<f64>(c1Ptr + (<usize>g << 3)) : 0.0;
    const idx = 2 * nBus + g;
    store<f64>(gradFPtr + (<usize>idx << 3), 2.0 * c2 * sbase * pgPu + c1);
    const hDiag = 2.0 * c2 * sbase;
    store<f64>(kktMatPtr + ((<usize>idx * <usize>nKkt + <usize>idx) << 3), hDiag);
  }

  // 2. Nodal power injections & equality Jacobian J_g
  for (let i: i32 = 0; i < nBus; i++) {
    const vi = load<f64>(xPtr + (<usize>i << 3));
    const ai = load<f64>(xPtr + (<usize>(nBus + i) << 3));
    let pi: f64 = 0.0;
    let qi: f64 = 0.0;
    for (let j: i32 = 0; j < nBus; j++) {
      const gij = load<f64>(gBusPtr + ((<usize>i * <usize>nBus + <usize>j) << 3));
      const bij = load<f64>(bBusPtr + ((<usize>i * <usize>nBus + <usize>j) << 3));
      if (gij == 0.0 && bij == 0.0) continue;
      const vj = load<f64>(xPtr + (<usize>j << 3));
      const theta = ai - load<f64>(xPtr + (<usize>(nBus + j) << 3));
      const cosT = Math.cos(theta);
      const sinT = Math.sin(theta);
      const vivj = vi * vj;
      pi += vivj * (gij * cosT + bij * sinT);
      qi += vivj * (gij * sinT - bij * cosT);
    }
    store<f64>(pCalcPtr + (<usize>i << 3), pi);
    store<f64>(qCalcPtr + (<usize>i << 3), qi);

    for (let j: i32 = 0; j < nBus; j++) {
      const gij = load<f64>(gBusPtr + ((<usize>i * <usize>nBus + <usize>j) << 3));
      const bij = load<f64>(bBusPtr + ((<usize>i * <usize>nBus + <usize>j) << 3));
      const rowP = <usize>i * <usize>nVars;
      const rowQ = <usize>(nBus + i) * <usize>nVars;
      if (i == j) {
        store<f64>(jgPtr + ((rowP + <usize>j) << 3), vi > 1e-12 ? pi / vi + gij * vi : 0.0);
        store<f64>(jgPtr + ((rowP + <usize>(nBus + j)) << 3), -qi - bij * vi * vi);
        store<f64>(jgPtr + ((rowQ + <usize>j) << 3), vi > 1e-12 ? qi / vi - bij * vi : 0.0);
        store<f64>(jgPtr + ((rowQ + <usize>(nBus + j)) << 3), pi - gij * vi * vi);
      } else if (gij != 0.0 || bij != 0.0) {
        const vj = load<f64>(xPtr + (<usize>j << 3));
        const theta = ai - load<f64>(xPtr + (<usize>(nBus + j) << 3));
        const cosT = Math.cos(theta);
        const sinT = Math.sin(theta);
        store<f64>(jgPtr + ((rowP + <usize>j) << 3), vi * (gij * cosT + bij * sinT));
        store<f64>(jgPtr + ((rowP + <usize>(nBus + j)) << 3), vi * vj * (gij * sinT - bij * cosT));
        store<f64>(jgPtr + ((rowQ + <usize>j) << 3), vi * (gij * sinT - bij * cosT));
        store<f64>(jgPtr + ((rowQ + <usize>(nBus + j)) << 3), -vi * vj * (gij * cosT + bij * sinT));
      }
    }
  }

  // Generator equality Jacobian entries & power balance residuals
  let eqInf: f64 = 0.0;
  for (let i: i32 = 0; i < nBus; i++) {
    let pgSum: f64 = 0.0;
    let qgSum: f64 = 0.0;
    for (let g: i32 = 0; g < nGen; g++) {
      if (load<i32>(genBusPtr + (<usize>g << 2)) == i) {
        pgSum += load<f64>(xPtr + (<usize>(2 * nBus + g) << 3));
        qgSum += load<f64>(xPtr + (<usize>(2 * nBus + nGen + g) << 3));
        store<f64>(jgPtr + ((<usize>i * <usize>nVars + <usize>(2 * nBus + g)) << 3), -1.0);
        store<f64>(jgPtr + ((<usize>(nBus + i) * <usize>nVars + <usize>(2 * nBus + nGen + g)) << 3), -1.0);
      }
    }
    const pLoad = pLoadPuPtr != 0 ? load<f64>(pLoadPuPtr + (<usize>i << 3)) : 0.0;
    const qLoad = qLoadPuPtr != 0 ? load<f64>(qLoadPuPtr + (<usize>i << 3)) : 0.0;
    const rp = load<f64>(pCalcPtr + (<usize>i << 3)) + pLoad - pgSum;
    const rq = load<f64>(qCalcPtr + (<usize>i << 3)) + qLoad - qgSum;
    store<f64>(eqResPtr + (<usize>i << 3), rp);
    store<f64>(eqResPtr + (<usize>(nBus + i) << 3), rq);
    if (Math.abs(rp) > eqInf) eqInf = Math.abs(rp);
    if (Math.abs(rq) > eqInf) eqInf = Math.abs(rq);
  }

  // 3. Branch thermal inequalities h(x) + s = 0 and Gauss-Newton Hessian J_h^T (nu/s) J_h
  const ineqResPtr = hasIneq ? heap.alloc(<usize>nRated << 3) : 0;
  const jhPtr = hasIneq ? heap.alloc((<usize>nRated * <usize>nVars) << 3) : 0;
  if (jhPtr != 0) memory.fill(jhPtr, 0, (<usize>nRated * <usize>nVars) << 3);

  let ineqInf: f64 = 0.0;
  let compGapSum: f64 = 0.0;
  let compCount: i32 = 0;

  if (hasIneq) {
    for (let r: i32 = 0; r < nRated; r++) {
      const f = load<i32>(brFromPtr + (<usize>r << 2));
      const t = load<i32>(brToPtr + (<usize>r << 2));
      if (f < 0 || f >= nBus || t < 0 || t >= nBus) continue;

      const brR = load<f64>(brRPtr + (<usize>r << 3));
      const brX = load<f64>(brXPtr + (<usize>r << 3));
      const bChg = brBChgPtr != 0 ? load<f64>(brBChgPtr + (<usize>r << 3)) : 0.0;
      const ratePu = load<f64>(brRatePuPtr + (<usize>r << 3));
      const z2 = brR * brR + brX * brX;
      if (z2 < 1e-18) continue;

      const gBr = brR / z2;
      const bBr = -brX / z2;
      const vf = load<f64>(xPtr + (<usize>f << 3));
      const vt = load<f64>(xPtr + (<usize>t << 3));
      const dTh = load<f64>(xPtr + (<usize>(nBus + f) << 3)) - load<f64>(xPtr + (<usize>(nBus + t) << 3));
      const cD = Math.cos(dTh);
      const sD = Math.sin(dTh);

      const pf = vf * vf * gBr - vf * vt * (gBr * cD + bBr * sD);
      const qf = -vf * vf * (bBr + 0.5 * bChg) - vf * vt * (gBr * sD - bBr * cD);
      const hVal = pf * pf + qf * qf - ratePu * ratePu;
      const sr = Math.max(1e-12, load<f64>(sPtr + (<usize>r << 3)));
      const nur = Math.max(1e-12, load<f64>(nuPtr + (<usize>r << 3)));
      const rIneq = hVal + sr;
      store<f64>(ineqResPtr + (<usize>r << 3), rIneq);
      if (Math.abs(rIneq) > ineqInf) ineqInf = Math.abs(rIneq);
      compGapSum += sr * nur;
      compCount++;

      // Analytical gradients of Pf and Qf wrt [Vf, Vt, thF, thT]
      const dPf_Vf = 2.0 * vf * gBr - vt * (gBr * cD + bBr * sD);
      const dPf_Vt = -vf * (gBr * cD + bBr * sD);
      const dPf_ThF = vf * vt * (gBr * sD - bBr * cD);
      const dPf_ThT = -dPf_ThF;

      const dQf_Vf = -2.0 * vf * (bBr + 0.5 * bChg) - vt * (gBr * sD - bBr * cD);
      const dQf_Vt = -vf * (gBr * sD - bBr * cD);
      const dQf_ThF = -vf * vt * (gBr * cD + bBr * sD);
      const dQf_ThT = -dQf_ThF;

      const jVf = 2.0 * (pf * dPf_Vf + qf * dQf_Vf);
      const jVt = 2.0 * (pf * dPf_Vt + qf * dQf_Vt);
      const jThF = 2.0 * (pf * dPf_ThF + qf * dQf_ThF);
      const jThT = 2.0 * (pf * dPf_ThT + qf * dQf_ThT);

      const rowH = <usize>r * <usize>nVars;
      store<f64>(jhPtr + ((rowH + <usize>f) << 3), jVf);
      store<f64>(jhPtr + ((rowH + <usize>t) << 3), jVt);
      store<f64>(jhPtr + ((rowH + <usize>(nBus + f)) << 3), jThF);
      store<f64>(jhPtr + ((rowH + <usize>(nBus + t)) << 3), jThT);

      // Condense D_h = nu/s into KKT (1,1) block on the 4 nonzero indices
      const dh = nur / sr;
      const idx0 = f;
      const idx1 = t;
      const idx2 = nBus + f;
      const idx3 = nBus + t;
      const idxs: StaticArray<i32> = [idx0, idx1, idx2, idx3];
      const vals: StaticArray<f64> = [jVf, jVt, jThF, jThT];
      for (let a: i32 = 0; a < 4; a++) {
        const ia = idxs[a];
        const va = vals[a];
        for (let b: i32 = 0; b < 4; b++) {
          const ib = idxs[b];
          const off = kktMatPtr + ((<usize>ia * <usize>nKkt + <usize>ib) << 3);
          store<f64>(off, load<f64>(off) + dh * va * vals[b]);
        }
      }

      // Effective RHS multiplier term: nu + (nu*rIneq - (sr*nur - mu))/sr = (nu*rIneq + mu)/sr
      const effNu = (nur * rIneq + mu) / sr;
      for (let a: i32 = 0; a < 4; a++) {
        const ia = idxs[a];
        const off = kktRhsPtr + (<usize>ia << 3);
        store<f64>(off, load<f64>(off) - effNu * vals[a]);
      }
    }
  }

  // 4. Assemble full KKT matrix & RHS
  // Dual residual = gradF + Jg^T * lam + Jh^T * nu - zL + zU
  memory.copy(dualResPtr, gradFPtr, <usize>nVars << 3);
  for (let e: i32 = 0; e < nEq; e++) {
    const lVal = load<f64>(lamPtr + (<usize>e << 3));
    const rowE = <usize>e * <usize>nVars;
    for (let v: i32 = 0; v < nVars; v++) {
      const jv = load<f64>(jgPtr + ((rowE + <usize>v) << 3));
      if (jv != 0.0) {
        const dOff = dualResPtr + (<usize>v << 3);
        store<f64>(dOff, load<f64>(dOff) + jv * lVal);
        // Copy J_g into lower-left (nVars+e, v) and J_g^T into upper-right (v, nVars+e)
        store<f64>(kktMatPtr + ((<usize>(nVars + e) * <usize>nKkt + <usize>v) << 3), jv);
        store<f64>(kktMatPtr + ((<usize>v * <usize>nKkt + <usize>(nVars + e)) << 3), jv);
      }
    }
  }
  if (hasIneq) {
    for (let r: i32 = 0; r < nRated; r++) {
      const nuVal = load<f64>(nuPtr + (<usize>r << 3));
      const rowH = <usize>r * <usize>nVars;
      for (let v: i32 = 0; v < nVars; v++) {
        const jv = load<f64>(jhPtr + ((rowH + <usize>v) << 3));
        if (jv != 0.0) {
          const dOff = dualResPtr + (<usize>v << 3);
          store<f64>(dOff, load<f64>(dOff) + jv * nuVal);
        }
      }
    }
  }

  // Box-bound barrier terms & fixed variable pinning
  const safeReg = reg > 0.0 ? reg : 1e-8;
  for (let v: i32 = 0; v < nVars; v++) {
    const xv = load<f64>(xPtr + (<usize>v << 3));
    const lb = xLBPtr != 0 ? load<f64>(xLBPtr + (<usize>v << 3)) : -1e20;
    const ub = xUBPtr != 0 ? load<f64>(xUBPtr + (<usize>v << 3)) : 1e20;

    // Accumulate gradF + Jg^T*lam into kktRhs[v] (Jh term already subtracted above)
    let jgLam: f64 = 0.0;
    for (let e: i32 = 0; e < nEq; e++) {
      const jv = load<f64>(jgPtr + ((<usize>e * <usize>nVars + <usize>v) << 3));
      if (jv != 0.0) jgLam += jv * load<f64>(lamPtr + (<usize>e << 3));
    }

    const diagOff = kktMatPtr + ((<usize>v * <usize>nKkt + <usize>v) << 3);
    const rhsOff = kktRhsPtr + (<usize>v << 3);

    if (ub - lb <= 1e-12) {
      // Fixed variable (e.g., slack bus voltage angle Va[slack] = 0)
      store<f64>(diagOff, 1e12);
      store<f64>(rhsOff, 1e12 * (lb - xv));
      if (zLPtr != 0) store<f64>(zLPtr + (<usize>v << 3), 0.0);
      if (zUPtr != 0) store<f64>(zUPtr + (<usize>v << 3), 0.0);
      continue;
    }

    let sigma: f64 = safeReg;
    let barrierGrad: f64 = 0.0;

    if (lb > -1e15 && zLPtr != 0) {
      const dxL = Math.max(1e-12, xv - lb);
      const zl = Math.max(1e-12, load<f64>(zLPtr + (<usize>v << 3)));
      sigma += zl / dxL;
      barrierGrad -= mu / dxL;
      const dOff = dualResPtr + (<usize>v << 3);
      store<f64>(dOff, load<f64>(dOff) - zl);
      compGapSum += dxL * zl;
      compCount++;
    }
    if (ub < 1e15 && zUPtr != 0) {
      const dxU = Math.max(1e-12, ub - xv);
      const zu = Math.max(1e-12, load<f64>(zUPtr + (<usize>v << 3)));
      sigma += zu / dxU;
      barrierGrad += mu / dxU;
      const dOff = dualResPtr + (<usize>v << 3);
      store<f64>(dOff, load<f64>(dOff) + zu);
      compGapSum += dxU * zu;
      compCount++;
    }

    store<f64>(diagOff, load<f64>(diagOff) + sigma);
    store<f64>(rhsOff, load<f64>(rhsOff) - (load<f64>(gradFPtr + (<usize>v << 3)) + jgLam + barrierGrad));
  }

  for (let e: i32 = 0; e < nEq; e++) {
    store<f64>(kktMatPtr + ((<usize>(nVars + e) * <usize>nKkt + <usize>(nVars + e)) << 3), -1e-10);
    store<f64>(kktRhsPtr + (<usize>(nVars + e) << 3), -load<f64>(eqResPtr + (<usize>e << 3)));
  }

  let kktInf: f64 = Math.max(eqInf, ineqInf);
  for (let v: i32 = 0; v < nVars; v++) {
    const lb = xLBPtr != 0 ? load<f64>(xLBPtr + (<usize>v << 3)) : -1e20;
    const ub = xUBPtr != 0 ? load<f64>(xUBPtr + (<usize>v << 3)) : 1e20;
    if (ub - lb <= 1e-12) continue;
    const dv = Math.abs(load<f64>(dualResPtr + (<usize>v << 3)));
    if (dv > kktInf) kktInf = dv;
  }
  const compGap = compCount > 0 ? compGapSum / <f64>compCount : 0.0;

  // 5. Solve KKT linear system
  const solved = scopf_solveLinearInPlace(kktMatPtr, kktRhsPtr, nKkt, kktSolPtr);
  if (!solved) {
    if (ineqResPtr != 0) heap.free(ineqResPtr);
    if (jhPtr != 0) heap.free(jhPtr);
    heap.free(pCalcPtr);
    heap.free(qCalcPtr);
    heap.free(eqResPtr);
    heap.free(gradFPtr);
    heap.free(dualResPtr);
    heap.free(jgPtr);
    heap.free(kktMatPtr);
    heap.free(kktRhsPtr);
    heap.free(kktSolPtr);
    return 0;
  }

  // 6. Recover slack / multiplier steps & compute fraction-to-the-boundary step lengths
  const dsPtr = hasIneq ? heap.alloc(<usize>nRated << 3) : 0;
  const dnuPtr = hasIneq ? heap.alloc(<usize>nRated << 3) : 0;
  const dzLPtr = zLPtr != 0 ? heap.alloc(<usize>nVars << 3) : 0;
  const dzUPtr = zUPtr != 0 ? heap.alloc(<usize>nVars << 3) : 0;

  let alphaP: f64 = 1.0;
  let alphaD: f64 = 1.0;
  const safeTau = tau > 0.0 && tau < 1.0 ? tau : 0.995;

  for (let v: i32 = 0; v < nVars; v++) {
    const xv = load<f64>(xPtr + (<usize>v << 3));
    const dx = load<f64>(kktSolPtr + (<usize>v << 3));
    const lb = xLBPtr != 0 ? load<f64>(xLBPtr + (<usize>v << 3)) : -1e20;
    const ub = xUBPtr != 0 ? load<f64>(xUBPtr + (<usize>v << 3)) : 1e20;
    if (ub - lb <= 1e-12) continue;

    if (lb > -1e15) {
      const gapL = Math.max(1e-12, xv - lb);
      if (dx < 0.0) {
        const cand = (-safeTau * gapL) / dx;
        if (cand < alphaP) alphaP = cand;
      }
      if (zLPtr != 0) {
        const zl = Math.max(1e-12, load<f64>(zLPtr + (<usize>v << 3)));
        const dzl = -zl + (mu - zl * dx) / gapL;
        store<f64>(dzLPtr + (<usize>v << 3), dzl);
        if (dzl < 0.0) {
          const cand = (-safeTau * zl) / dzl;
          if (cand < alphaD) alphaD = cand;
        }
      }
    }

    if (ub < 1e15) {
      const gapU = Math.max(1e-12, ub - xv);
      if (dx > 0.0) {
        const cand = (safeTau * gapU) / dx;
        if (cand < alphaP) alphaP = cand;
      }
      if (zUPtr != 0) {
        const zu = Math.max(1e-12, load<f64>(zUPtr + (<usize>v << 3)));
        const dzu = -zu + (mu + zu * dx) / gapU;
        store<f64>(dzUPtr + (<usize>v << 3), dzu);
        if (dzu < 0.0) {
          const cand = (-safeTau * zu) / dzu;
          if (cand < alphaD) alphaD = cand;
        }
      }
    }
  }

  if (hasIneq) {
    for (let r: i32 = 0; r < nRated; r++) {
      const rowH = <usize>r * <usize>nVars;
      let jhDx: f64 = 0.0;
      for (let v: i32 = 0; v < nVars; v++) {
        jhDx += load<f64>(jhPtr + ((rowH + <usize>v) << 3)) * load<f64>(kktSolPtr + (<usize>v << 3));
      }
      const sr = Math.max(1e-12, load<f64>(sPtr + (<usize>r << 3)));
      const nur = Math.max(1e-12, load<f64>(nuPtr + (<usize>r << 3)));
      const ds = -load<f64>(ineqResPtr + (<usize>r << 3)) - jhDx;
      const dnu = -(sr * nur - mu + nur * ds) / sr;
      store<f64>(dsPtr + (<usize>r << 3), ds);
      store<f64>(dnuPtr + (<usize>r << 3), dnu);
      if (ds < 0.0) {
        const cand = (-safeTau * sr) / ds;
        if (cand < alphaP) alphaP = cand;
      }
      if (dnu < 0.0) {
        const cand = (-safeTau * nur) / dnu;
        if (cand < alphaD) alphaD = cand;
      }
    }
  }

  alphaP = clamp01(alphaP);
  alphaD = clamp01(alphaD);

  // 7. Apply primal & dual updates in place
  for (let v: i32 = 0; v < nVars; v++) {
    const lb = xLBPtr != 0 ? load<f64>(xLBPtr + (<usize>v << 3)) : -1e20;
    const ub = xUBPtr != 0 ? load<f64>(xUBPtr + (<usize>v << 3)) : 1e20;
    if (ub - lb <= 1e-12) {
      store<f64>(xPtr + (<usize>v << 3), lb);
      continue;
    }
    let nx = load<f64>(xPtr + (<usize>v << 3)) + alphaP * load<f64>(kktSolPtr + (<usize>v << 3));
    if (lb > -1e15 && nx <= lb) nx = lb + 1e-10;
    if (ub < 1e15 && nx >= ub) nx = ub - 1e-10;
    store<f64>(xPtr + (<usize>v << 3), nx);

    if (zLPtr != 0 && lb > -1e15) {
      const nzl = Math.max(1e-12, load<f64>(zLPtr + (<usize>v << 3)) + alphaD * load<f64>(dzLPtr + (<usize>v << 3)));
      store<f64>(zLPtr + (<usize>v << 3), nzl);
    }
    if (zUPtr != 0 && ub < 1e15) {
      const nzu = Math.max(1e-12, load<f64>(zUPtr + (<usize>v << 3)) + alphaD * load<f64>(dzUPtr + (<usize>v << 3)));
      store<f64>(zUPtr + (<usize>v << 3), nzu);
    }
  }

  for (let e: i32 = 0; e < nEq; e++) {
    const lOff = lamPtr + (<usize>e << 3);
    store<f64>(lOff, load<f64>(lOff) + alphaD * load<f64>(kktSolPtr + (<usize>(nVars + e) << 3)));
  }

  if (hasIneq) {
    for (let r: i32 = 0; r < nRated; r++) {
      const ns = Math.max(1e-12, load<f64>(sPtr + (<usize>r << 3)) + alphaP * load<f64>(dsPtr + (<usize>r << 3)));
      const nnu = Math.max(1e-12, load<f64>(nuPtr + (<usize>r << 3)) + alphaD * load<f64>(dnuPtr + (<usize>r << 3)));
      store<f64>(sPtr + (<usize>r << 3), ns);
      store<f64>(nuPtr + (<usize>r << 3), nnu);
    }
  }

  if (outDiagPtr != 0) {
    store<f64>(outDiagPtr, kktInf);
    store<f64>(outDiagPtr + 8, eqInf);
    store<f64>(outDiagPtr + 16, ineqInf);
    store<f64>(outDiagPtr + 24, compGap);
    store<f64>(outDiagPtr + 32, alphaP);
    store<f64>(outDiagPtr + 40, alphaD);
  }

  if (dsPtr != 0) heap.free(dsPtr);
  if (dnuPtr != 0) heap.free(dnuPtr);
  if (dzLPtr != 0) heap.free(dzLPtr);
  if (dzUPtr != 0) heap.free(dzUPtr);
  if (ineqResPtr != 0) heap.free(ineqResPtr);
  if (jhPtr != 0) heap.free(jhPtr);
  heap.free(pCalcPtr);
  heap.free(qCalcPtr);
  heap.free(eqResPtr);
  heap.free(gradFPtr);
  heap.free(dualResPtr);
  heap.free(jgPtr);
  heap.free(kktMatPtr);
  heap.free(kktRhsPtr);
  heap.free(kktSolPtr);

  return 1;
}

// ---------------------------------------------------------------------------
// 4. Priority-List / Dynamic Programming Multi-Period Unit Commitment
// ---------------------------------------------------------------------------

/**
 * Evaluates ramp-constrained merit-order economic dispatch for a given commitment `uCurr`.
 * Returns fuel + no-load energy cost for the period (multiplied by `dtHours`), or `-1.0` if infeasible.
 */
function uc_dispatchPeriod(
  nGen: i32,
  dtHours: f64,
  demandMw: f64,
  reserveRatio: f64,
  pMinPtr: usize,
  pMaxPtr: usize,
  c1Ptr: usize,
  c0Ptr: usize,
  rampUpPtr: usize,
  rampDownPtr: usize,
  costOrderPtr: usize,
  uPrevPtr: usize,
  pgPrevPtr: usize,
  uCurrPtr: usize,
  outPgPtr: usize,
): f64 {
  const lbPtr = heap.alloc(<usize>nGen << 3);
  const ubPtr = heap.alloc(<usize>nGen << 3);

  let sumCapMax: f64 = 0.0;
  let sumLb: f64 = 0.0;
  let sumUb: f64 = 0.0;

  for (let g: i32 = 0; g < nGen; g++) {
    const u = load<u8>(uCurrPtr + <usize>g);
    if (u == 0) {
      store<f64>(lbPtr + (<usize>g << 3), 0.0);
      store<f64>(ubPtr + (<usize>g << 3), 0.0);
      store<f64>(outPgPtr + (<usize>g << 3), 0.0);
      continue;
    }

    const pMin = load<f64>(pMinPtr + (<usize>g << 3));
    const pMax = load<f64>(pMaxPtr + (<usize>g << 3));
    const rUp = rampUpPtr != 0 ? load<f64>(rampUpPtr + (<usize>g << 3)) * dtHours : pMax;
    const rDn = rampDownPtr != 0 ? load<f64>(rampDownPtr + (<usize>g << 3)) * dtHours : pMax;
    const uPrev = load<u8>(uPrevPtr + <usize>g);
    const pPrev = load<f64>(pgPrevPtr + (<usize>g << 3));

    let lb = pMin;
    let ub = pMax;
    if (uPrev != 0) {
      const rLo = pPrev - rDn;
      const rHi = pPrev + rUp;
      if (rLo > lb) lb = rLo;
      if (rHi < ub) ub = rHi;
    } else {
      const startCap = pMin > 0.0 ? Math.max(pMin, rUp) : rUp;
      if (startCap < ub) ub = startCap;
    }

    if (lb > ub + 1e-9) {
      heap.free(lbPtr);
      heap.free(ubPtr);
      return -1.0;
    }
    if (ub < lb) ub = lb;

    store<f64>(lbPtr + (<usize>g << 3), lb);
    store<f64>(ubPtr + (<usize>g << 3), ub);
    store<f64>(outPgPtr + (<usize>g << 3), lb);
    sumCapMax += pMax;
    sumLb += lb;
    sumUb += ub;
  }

  const reqReserve = (1.0 + reserveRatio) * demandMw;
  if (sumCapMax + 1e-6 < reqReserve || sumLb > demandMw + 1e-6 || sumUb + 1e-6 < demandMw) {
    heap.free(lbPtr);
    heap.free(ubPtr);
    return -1.0;
  }

  let rem = demandMw - sumLb;
  if (rem < 0.0) rem = 0.0;

  for (let idx: i32 = 0; idx < nGen; idx++) {
    if (rem <= 1e-9) break;
    const g = load<i32>(costOrderPtr + (<usize>idx << 2));
    if (load<u8>(uCurrPtr + <usize>g) == 0) continue;
    const lb = load<f64>(lbPtr + (<usize>g << 3));
    const ub = load<f64>(ubPtr + (<usize>g << 3));
    const room = ub - lb;
    if (room > 0.0) {
      const add = room < rem ? room : rem;
      store<f64>(outPgPtr + (<usize>g << 3), lb + add);
      rem -= add;
    }
  }

  let cost: f64 = 0.0;
  for (let g: i32 = 0; g < nGen; g++) {
    if (load<u8>(uCurrPtr + <usize>g) != 0) {
      const pg = load<f64>(outPgPtr + (<usize>g << 3));
      const c1 = c1Ptr != 0 ? load<f64>(c1Ptr + (<usize>g << 3)) : 0.0;
      const c0 = c0Ptr != 0 ? load<f64>(c0Ptr + (<usize>g << 3)) : 0.0;
      cost += (c1 * pg + c0) * dtHours;
    }
  }

  heap.free(lbPtr);
  heap.free(ubPtr);
  return cost;
}

/**
 * Multi-period Unit Commitment solver using Priority-List Dynamic Programming (beam width B=16)
 * with exact minimum up-time, minimum down-time, spinning reserve, startup/shutdown cost,
 * and ramp-rate constraints.
 *
 * - `initStatePtr`: `i32[nGen]` (> 0 = initially ON for k periods; <= 0 = initially OFF, 0 = ready to start).
 * - `initPgPtr`: optional `f64[nGen]` initial MW at t=-1 (or 0 to use pMin).
 * - `outCommitPtr`: `u8[nPeriods * nGen]` row-major `[t * nGen + g]` commitment `{0, 1}`.
 * - `outPgPtr`: `f64[nPeriods * nGen]` row-major `[t * nGen + g]` dispatch (MW).
 * - `outSummaryPtr`: optional `f64[5]`: `[totalCost, energyCost, startupCost, shutdownCost, infeasiblePeriods]`.
 *
 * Returns `0` if all periods are feasible, `> 0` = infeasible period count, `-1` = invalid arguments.
 */
export function uc_dp_dispatch(
  nGen: i32,
  nPeriods: i32,
  dtHours: f64,
  demandPtr: usize,
  reserveRatio: f64,
  pMinPtr: usize,
  pMaxPtr: usize,
  c1Ptr: usize,
  c0Ptr: usize,
  startupCostPtr: usize,
  shutdownCostPtr: usize,
  minUpPtr: usize,
  minDownPtr: usize,
  rampUpPtr: usize,
  rampDownPtr: usize,
  initStatePtr: usize,
  initPgPtr: usize,
  outCommitPtr: usize,
  outPgPtr: usize,
  outSummaryPtr: usize,
): i32 {
  if (nGen <= 0 || nPeriods <= 0 || demandPtr == 0 || pMinPtr == 0 || pMaxPtr == 0 || outCommitPtr == 0 || outPgPtr == 0) {
    return -1;
  }

  const dt = dtHours > 0.0 ? dtHours : 1.0;

  // Build priority list (FLAPC = c1 + c0 / pMax) and marginal cost order (c1)
  const flapcOrderPtr = heap.alloc(<usize>nGen << 2);
  const costOrderPtr = heap.alloc(<usize>nGen << 2);
  for (let g: i32 = 0; g < nGen; g++) {
    store<i32>(flapcOrderPtr + (<usize>g << 2), g);
    store<i32>(costOrderPtr + (<usize>g << 2), g);
  }
  for (let i: i32 = 0; i < nGen - 1; i++) {
    for (let j: i32 = i + 1; j < nGen; j++) {
      const gi = load<i32>(flapcOrderPtr + (<usize>i << 2));
      const gj = load<i32>(flapcOrderPtr + (<usize>j << 2));
      const pmi = Math.max(1e-6, load<f64>(pMaxPtr + (<usize>gi << 3)));
      const pmj = Math.max(1e-6, load<f64>(pMaxPtr + (<usize>gj << 3)));
      const fi = (c1Ptr != 0 ? load<f64>(c1Ptr + (<usize>gi << 3)) : 0.0) + (c0Ptr != 0 ? load<f64>(c0Ptr + (<usize>gi << 3)) : 0.0) / pmi;
      const fj = (c1Ptr != 0 ? load<f64>(c1Ptr + (<usize>gj << 3)) : 0.0) + (c0Ptr != 0 ? load<f64>(c0Ptr + (<usize>gj << 3)) : 0.0) / pmj;
      if (fj < fi) {
        store<i32>(flapcOrderPtr + (<usize>i << 2), gj);
        store<i32>(flapcOrderPtr + (<usize>j << 2), gi);
      }
      const ci = load<i32>(costOrderPtr + (<usize>i << 2));
      const cj = load<i32>(costOrderPtr + (<usize>j << 2));
      const mci = c1Ptr != 0 ? load<f64>(c1Ptr + (<usize>ci << 3)) : 0.0;
      const mcj = c1Ptr != 0 ? load<f64>(c1Ptr + (<usize>cj << 3)) : 0.0;
      if (mcj < mci) {
        store<i32>(costOrderPtr + (<usize>i << 2), cj);
        store<i32>(costOrderPtr + (<usize>j << 2), ci);
      }
    }
  }

  const BEAM: i32 = 16;
  const totalSlots = nPeriods * BEAM;

  // DP Beam storage:
  // uHist: u8[T * BEAM * nGen]
  // runHist: i32[T * BEAM * nGen]
  // pgHist: f64[T * BEAM * nGen]
  // parentHist: i32[T * BEAM]
  // costHist: f64[T * BEAM]
  const uHistPtr = heap.alloc(<usize>totalSlots * <usize>nGen);
  const runHistPtr = heap.alloc((<usize>totalSlots * <usize>nGen) << 2);
  const pgHistPtr = heap.alloc((<usize>totalSlots * <usize>nGen) << 3);
  const parentHistPtr = heap.alloc(<usize>totalSlots << 2);
  const costHistPtr = heap.alloc(<usize>totalSlots << 3);

  const curCountPtr = heap.alloc(4);
  store<i32>(curCountPtr, 1);

  // Initial state at virtual t = -1 stored in separate buffers
  const prevUPtr = heap.alloc(<usize>BEAM * <usize>nGen);
  const prevRunPtr = heap.alloc((<usize>BEAM * <usize>nGen) << 2);
  const prevPgPtr = heap.alloc((<usize>BEAM * <usize>nGen) << 3);
  const prevCostPtr = heap.alloc(<usize>BEAM << 3);
  store<f64>(prevCostPtr, 0.0);

  for (let g: i32 = 0; g < nGen; g++) {
    const st = initStatePtr != 0 ? load<i32>(initStatePtr + (<usize>g << 2)) : 1;
    const minDn = minDownPtr != 0 ? scopf_maxI32(1, load<i32>(minDownPtr + (<usize>g << 2))) : 1;
    if (st > 0) {
      store<u8>(prevUPtr + <usize>g, 1);
      store<i32>(prevRunPtr + (<usize>g << 2), st);
      const pg0 = initPgPtr != 0 ? load<f64>(initPgPtr + (<usize>g << 3)) : load<f64>(pMinPtr + (<usize>g << 3));
      store<f64>(prevPgPtr + (<usize>g << 3), pg0);
    } else {
      store<u8>(prevUPtr + <usize>g, 0);
      store<i32>(prevRunPtr + (<usize>g << 2), st == 0 ? -minDn : st);
      store<f64>(prevPgPtr + (<usize>g << 3), 0.0);
    }
  }

  const candUPtr = heap.alloc(<usize>nGen);
  const candRunPtr = heap.alloc(<usize>nGen << 2);
  const candPgPtr = heap.alloc(<usize>nGen << 3);
  const lockPtr = heap.alloc(<usize>nGen); // 0=free, 1=lockedON, 2=lockedOFF

  let prevBeamSize: i32 = 1;
  let infeasiblePeriods: i32 = 0;

  for (let t: i32 = 0; t < nPeriods; t++) {
    const demand = load<f64>(demandPtr + (<usize>t << 3));
    let nextBeamSize: i32 = 0;
    const tBase = t * BEAM;

    for (let b: i32 = 0; b < prevBeamSize; b++) {
      const bUPtr = prevUPtr + <usize>b * <usize>nGen;
      const bRunPtr = prevRunPtr + ((<usize>b * <usize>nGen) << 2);
      const bPgPtr = prevPgPtr + ((<usize>b * <usize>nGen) << 3);
      const bCost = load<f64>(prevCostPtr + (<usize>b << 3));

      // Determine mandatory ON/OFF locks from minUp / minDown
      let lockedCapMax: f64 = 0.0;
      let lockedCapMin: f64 = 0.0;
      for (let g: i32 = 0; g < nGen; g++) {
        const uPrev = load<u8>(bUPtr + <usize>g);
        const rLen = load<i32>(bRunPtr + (<usize>g << 2));
        const minUp = minUpPtr != 0 ? scopf_maxI32(1, load<i32>(minUpPtr + (<usize>g << 2))) : 1;
        const minDn = minDownPtr != 0 ? scopf_maxI32(1, load<i32>(minDownPtr + (<usize>g << 2))) : 1;
        if (uPrev != 0 && rLen < minUp) {
          store<u8>(lockPtr + <usize>g, 1);
          lockedCapMax += load<f64>(pMaxPtr + (<usize>g << 3));
          lockedCapMin += load<f64>(pMinPtr + (<usize>g << 3));
        } else if (uPrev == 0 && -rLen < minDn) {
          store<u8>(lockPtr + <usize>g, 2);
        } else {
          store<u8>(lockPtr + <usize>g, 0);
        }
      }

      // Generate candidate commitments:
      // Mode 0..nGen: priority-list prefix + locks
      // Mode nGen+1: keep previous commitment + locks (status quo)
      const nModes = nGen + 2;
      for (let mode: i32 = 0; mode < nModes; mode++) {
        if (mode <= nGen) {
          // Priority prefix of `mode` free units
          for (let g: i32 = 0; g < nGen; g++) {
            const lk = load<u8>(lockPtr + <usize>g);
            store<u8>(candUPtr + <usize>g, lk == 1 ? 1 : 0);
          }
          let added: i32 = 0;
          for (let idx: i32 = 0; idx < nGen && added < mode; idx++) {
            const g = load<i32>(flapcOrderPtr + (<usize>idx << 2));
            if (load<u8>(lockPtr + <usize>g) == 0) {
              store<u8>(candUPtr + <usize>g, 1);
              added++;
            }
          }
          if (added < mode && mode > 0) continue;
        } else {
          // Keep previous commitment where allowed
          for (let g: i32 = 0; g < nGen; g++) {
            const lk = load<u8>(lockPtr + <usize>g);
            if (lk == 1) store<u8>(candUPtr + <usize>g, 1);
            else if (lk == 2) store<u8>(candUPtr + <usize>g, 0);
            else store<u8>(candUPtr + <usize>g, load<u8>(bUPtr + <usize>g));
          }
        }

        const eCost = uc_dispatchPeriod(
          nGen, dt, demand, reserveRatio,
          pMinPtr, pMaxPtr, c1Ptr, c0Ptr, rampUpPtr, rampDownPtr,
          costOrderPtr, bUPtr, bPgPtr, candUPtr, candPgPtr,
        );
        if (eCost < 0.0) continue;

        let transCost: f64 = 0.0;
        for (let g: i32 = 0; g < nGen; g++) {
          const uP = load<u8>(bUPtr + <usize>g);
          const uC = load<u8>(candUPtr + <usize>g);
          const rP = load<i32>(bRunPtr + (<usize>g << 2));
          if (uP == 0 && uC != 0) {
            transCost += startupCostPtr != 0 ? load<f64>(startupCostPtr + (<usize>g << 3)) : 0.0;
          } else if (uP != 0 && uC == 0) {
            transCost += shutdownCostPtr != 0 ? load<f64>(shutdownCostPtr + (<usize>g << 3)) : 0.0;
          }
          const rC = uC != 0 ? (rP > 0 ? rP + 1 : 1) : (rP < 0 ? rP - 1 : -1);
          store<i32>(candRunPtr + (<usize>g << 2), rC);
        }

        const totalCandCost = bCost + eCost + transCost;

        // Deduplicate against existing states in current beam by commitment & clamped run-length
        let dupSlot: i32 = -1;
        for (let s: i32 = 0; s < nextBeamSize; s++) {
          const slot = tBase + s;
          let same = true;
          for (let g: i32 = 0; g < nGen; g++) {
            if (load<u8>(uHistPtr + <usize>slot * <usize>nGen + <usize>g) != load<u8>(candUPtr + <usize>g)) {
              same = false;
              break;
            }
            const minUp = minUpPtr != 0 ? scopf_maxI32(1, load<i32>(minUpPtr + (<usize>g << 2))) : 1;
            const minDn = minDownPtr != 0 ? scopf_maxI32(1, load<i32>(minDownPtr + (<usize>g << 2))) : 1;
            const r1 = load<i32>(runHistPtr + ((<usize>slot * <usize>nGen + <usize>g) << 2));
            const r2 = load<i32>(candRunPtr + (<usize>g << 2));
            const c1 = r1 > 0 ? (r1 >= minUp ? minUp : r1) : (-r1 >= minDn ? -minDn : r1);
            const c2 = r2 > 0 ? (r2 >= minUp ? minUp : r2) : (-r2 >= minDn ? -minDn : r2);
            if (c1 != c2) {
              same = false;
              break;
            }
          }
          if (same) {
            dupSlot = s;
            break;
          }
        }

        let targetSlot: i32 = -1;
        if (dupSlot >= 0) {
          if (totalCandCost < load<f64>(costHistPtr + (<usize>(tBase + dupSlot) << 3))) {
            targetSlot = tBase + dupSlot;
          }
        } else if (nextBeamSize < BEAM) {
          targetSlot = tBase + nextBeamSize;
          nextBeamSize++;
        } else {
          let worstS: i32 = 0;
          let worstC = load<f64>(costHistPtr + (<usize>tBase << 3));
          for (let s: i32 = 1; s < BEAM; s++) {
            const cs = load<f64>(costHistPtr + (<usize>(tBase + s) << 3));
            if (cs > worstC) {
              worstC = cs;
              worstS = s;
            }
          }
          if (totalCandCost < worstC) {
            targetSlot = tBase + worstS;
          }
        }

        if (targetSlot >= 0) {
          memory.copy(uHistPtr + <usize>targetSlot * <usize>nGen, candUPtr, <usize>nGen);
          memory.copy(runHistPtr + ((<usize>targetSlot * <usize>nGen) << 2), candRunPtr, <usize>nGen << 2);
          memory.copy(pgHistPtr + ((<usize>targetSlot * <usize>nGen) << 3), candPgPtr, <usize>nGen << 3);
          store<i32>(parentHistPtr + (<usize>targetSlot << 2), b);
          store<f64>(costHistPtr + (<usize>targetSlot << 3), totalCandCost);
        }
      }
    }

    // Fallback if all strict states failed (e.g. ramp/reserve infeasible): commit all non-locked-OFF units
    if (nextBeamSize == 0) {
      infeasiblePeriods++;
      const bUPtr = prevUPtr;
      const bRunPtr = prevRunPtr;
      const bCost = load<f64>(prevCostPtr);
      let sumMax: f64 = 0.0;
      for (let g: i32 = 0; g < nGen; g++) {
        store<u8>(candUPtr + <usize>g, 1);
        sumMax += load<f64>(pMaxPtr + (<usize>g << 3));
        const rP = load<i32>(bRunPtr + (<usize>g << 2));
        store<i32>(candRunPtr + (<usize>g << 2), rP > 0 ? rP + 1 : 1);
      }
      const scale = sumMax > 0.0 ? Math.min(1.0, demand / sumMax) : 0.0;
      let penaltyCost: f64 = 1e6;
      for (let g: i32 = 0; g < nGen; g++) {
        const pg = load<f64>(pMaxPtr + (<usize>g << 3)) * scale;
        store<f64>(candPgPtr + (<usize>g << 3), pg);
        const c1 = c1Ptr != 0 ? load<f64>(c1Ptr + (<usize>g << 3)) : 0.0;
        const c0 = c0Ptr != 0 ? load<f64>(c0Ptr + (<usize>g << 3)) : 0.0;
        penaltyCost += (c1 * pg + c0) * dt;
        if (load<u8>(bUPtr + <usize>g) == 0 && startupCostPtr != 0) {
          penaltyCost += load<f64>(startupCostPtr + (<usize>g << 3));
        }
      }
      memory.copy(uHistPtr + <usize>tBase * <usize>nGen, candUPtr, <usize>nGen);
      memory.copy(runHistPtr + ((<usize>tBase * <usize>nGen) << 2), candRunPtr, <usize>nGen << 2);
      memory.copy(pgHistPtr + ((<usize>tBase * <usize>nGen) << 3), candPgPtr, <usize>nGen << 3);
      store<i32>(parentHistPtr + (<usize>tBase << 2), 0);
      store<f64>(costHistPtr + (<usize>tBase << 3), bCost + penaltyCost);
      nextBeamSize = 1;
    }

    // Copy current beam to prev buffers for next period
    prevBeamSize = nextBeamSize;
    for (let s: i32 = 0; s < nextBeamSize; s++) {
      const slot = tBase + s;
      memory.copy(prevUPtr + <usize>s * <usize>nGen, uHistPtr + <usize>slot * <usize>nGen, <usize>nGen);
      memory.copy(prevRunPtr + ((<usize>s * <usize>nGen) << 2), runHistPtr + ((<usize>slot * <usize>nGen) << 2), <usize>nGen << 2);
      memory.copy(prevPgPtr + ((<usize>s * <usize>nGen) << 3), pgHistPtr + ((<usize>slot * <usize>nGen) << 3), <usize>nGen << 3);
      store<f64>(prevCostPtr + (<usize>s << 3), load<f64>(costHistPtr + (<usize>slot << 3)));
    }
  }

  // Backtrack lowest-cost terminal state
  let bestSlot: i32 = 0;
  let bestCost = load<f64>(costHistPtr + (<usize>((nPeriods - 1) * BEAM) << 3));
  for (let s: i32 = 1; s < prevBeamSize; s++) {
    const c = load<f64>(costHistPtr + (<usize>((nPeriods - 1) * BEAM + s) << 3));
    if (c < bestCost) {
      bestCost = c;
      bestSlot = s;
    }
  }

  let curBeam = bestSlot;
  for (let t: i32 = nPeriods - 1; t >= 0; t--) {
    const slot = t * BEAM + curBeam;
    memory.copy(outCommitPtr + <usize>t * <usize>nGen, uHistPtr + <usize>slot * <usize>nGen, <usize>nGen);
    memory.copy(outPgPtr + ((<usize>t * <usize>nGen) << 3), pgHistPtr + ((<usize>slot * <usize>nGen) << 3), <usize>nGen << 3);
    curBeam = load<i32>(parentHistPtr + (<usize>slot << 2));
  }

  // Compute exact cost breakdown for summary
  if (outSummaryPtr != 0) {
    let energyCost: f64 = 0.0;
    let startupCost: f64 = 0.0;
    let shutdownCost: f64 = 0.0;
    for (let t: i32 = 0; t < nPeriods; t++) {
      for (let g: i32 = 0; g < nGen; g++) {
        const u = load<u8>(outCommitPtr + <usize>t * <usize>nGen + <usize>g);
        const pg = load<f64>(outPgPtr + ((<usize>t * <usize>nGen + <usize>g) << 3));
        const uPrev: u8 =
          t > 0
            ? load<u8>(outCommitPtr + <usize>(t - 1) * <usize>nGen + <usize>g)
            : initStatePtr != 0
              ? load<i32>(initStatePtr + (<usize>g << 2)) > 0
                ? 1
                : 0
              : 1;
        if (u != 0) {
          const c1 = c1Ptr != 0 ? load<f64>(c1Ptr + (<usize>g << 3)) : 0.0;
          const c0 = c0Ptr != 0 ? load<f64>(c0Ptr + (<usize>g << 3)) : 0.0;
          energyCost += (c1 * pg + c0) * dt;
        }
        if (uPrev == 0 && u != 0 && startupCostPtr != 0) {
          startupCost += load<f64>(startupCostPtr + (<usize>g << 3));
        } else if (uPrev != 0 && u == 0 && shutdownCostPtr != 0) {
          shutdownCost += load<f64>(shutdownCostPtr + (<usize>g << 3));
        }
      }
    }
    store<f64>(outSummaryPtr, energyCost + startupCost + shutdownCost);
    store<f64>(outSummaryPtr + 8, energyCost);
    store<f64>(outSummaryPtr + 16, startupCost);
    store<f64>(outSummaryPtr + 24, shutdownCost);
    store<f64>(outSummaryPtr + 32, <f64>infeasiblePeriods);
  }

  heap.free(flapcOrderPtr);
  heap.free(costOrderPtr);
  heap.free(uHistPtr);
  heap.free(runHistPtr);
  heap.free(pgHistPtr);
  heap.free(parentHistPtr);
  heap.free(costHistPtr);
  heap.free(curCountPtr);
  heap.free(prevUPtr);
  heap.free(prevRunPtr);
  heap.free(prevPgPtr);
  heap.free(prevCostPtr);
  heap.free(candUPtr);
  heap.free(candRunPtr);
  heap.free(candPgPtr);
  heap.free(lockPtr);

  return infeasiblePeriods;
}

// ---------------------------------------------------------------------------
// 5. Coarse-Grained C-ABI Batch N-1 Evaluator for RLVR
// ---------------------------------------------------------------------------

/**
 * Coarse-grained C-ABI batch N-1 evaluator for `modelscript/powergrid-n1-redispatch@1.0.0`.
 *
 * Evaluates `numCandidates` generator dispatch vectors `pgBatchPtr` (`f64[numCandidates * nGen]`)
 * in a single zero-JS WASM call, matching `@modelscript/rlvr-core`'s `evaluatePowergridN1Gate`
 * rubric semantics (generator bounds, bus voltages, power balance, base thermal limits,
 * all non-islanding N-1 LODF contingency limits, and SCOPF cost penalty).
 *
 * Writes `numCandidates * 8` doubles (`POWERGRID_RLVR_STRIDE_F64`) to `outVerdictsPtr`:
 *   `[passed (0/1), score (0..1), totalCost, imbalanceMw, maxBaseOverloadMw, maxN1OverloadMw, worstContIdx, worstMonIdx]`
 *
 * If `ptdfPtr == 0 || lodfPtr == 0`, computes PTDF/LODF internally once for the entire batch.
 *
 * Returns the minimum `score` across all evaluated candidates (or `-1.0` on invalid input).
 */
export function rlvr_eval_powergrid_batch(
  nBus: i32,
  nBranch: i32,
  nGen: i32,
  slackBus: i32,
  fromPtr: usize,
  toPtr: usize,
  xPtr: usize,
  rateAPtr: usize,
  rateEmergPtr: usize,
  busLoadPtr: usize,
  busVmPtr: usize,
  busVMinPtr: usize,
  busVMaxPtr: usize,
  genBusPtr: usize,
  pMinPtr: usize,
  pMaxPtr: usize,
  c2Ptr: usize,
  c1Ptr: usize,
  c0Ptr: usize,
  pgBatchPtr: usize,
  numCandidates: i32,
  tolMw: f64,
  refCost: f64,
  ptdfPtr: usize,
  lodfPtr: usize,
  outVerdictsPtr: usize,
): f64 {
  if (nBus <= 1 || nBranch <= 0 || nGen <= 0 || numCandidates <= 0 || pgBatchPtr == 0 || genBusPtr == 0) {
    return -1.0;
  }

  let ownPtdfLodf = false;
  let workPtdfPtr = ptdfPtr;
  let workLodfPtr = lodfPtr;
  if (workPtdfPtr == 0 || workLodfPtr == 0) {
    if (fromPtr == 0 || toPtr == 0 || xPtr == 0) return -1.0;
    workPtdfPtr = heap.alloc((<usize>nBranch * <usize>nBus) << 3);
    workLodfPtr = heap.alloc((<usize>nBranch * <usize>nBranch) << 3);
    ownPtdfLodf = true;
    if (!scopf_computePtdfLodfInternal(nBus, nBranch, slackBus, fromPtr, toPtr, xPtr, workPtdfPtr, workLodfPtr)) {
      heap.free(workPtdfPtr);
      heap.free(workLodfPtr);
      return -1.0;
    }
  }

  // Check bus voltages once
  let voltageOk = true;
  if (busVmPtr != 0 && busVMinPtr != 0 && busVMaxPtr != 0) {
    for (let i: i32 = 0; i < nBus; i++) {
      const vm = load<f64>(busVmPtr + (<usize>i << 3));
      const vMin = load<f64>(busVMinPtr + (<usize>i << 3));
      const vMax = load<f64>(busVMaxPtr + (<usize>i << 3));
      if (vm < vMin - 1e-4 || vm > vMax + 1e-4 || isNaN(vm)) {
        voltageOk = false;
        break;
      }
    }
  }

  // Compute total load and base load flow offset
  let totalLoadMw: f64 = 0.0;
  if (busLoadPtr != 0) {
    for (let i: i32 = 0; i < nBus; i++) {
      totalLoadMw += load<f64>(busLoadPtr + (<usize>i << 3));
    }
  }

  const fLoadPtr = heap.alloc(<usize>nBranch << 3);
  for (let l: i32 = 0; l < nBranch; l++) {
    let fl: f64 = 0.0;
    if (busLoadPtr != 0) {
      const rowOff = <usize>l * <usize>nBus;
      for (let i: i32 = 0; i < nBus; i++) {
        fl -= load<f64>(workPtdfPtr + ((rowOff + <usize>i) << 3)) * load<f64>(busLoadPtr + (<usize>i << 3));
      }
    }
    store<f64>(fLoadPtr + (<usize>l << 3), fl);
  }

  // Precompute islanding mask from PTDF
  const islandMaskPtr = heap.alloc(<usize>nBranch);
  memory.fill(islandMaskPtr, 0, <usize>nBranch);
  if (fromPtr != 0 && toPtr != 0) {
    for (let k: i32 = 0; k < nBranch; k++) {
      const fk = load<i32>(fromPtr + (<usize>k << 2));
      const tk = load<i32>(toPtr + (<usize>k << 2));
      if (fk < 0 || fk >= nBus || tk < 0 || tk >= nBus) {
        store<u8>(islandMaskPtr + <usize>k, 1);
      } else {
        const dPtdf =
          load<f64>(workPtdfPtr + ((<usize>k * <usize>nBus + <usize>fk) << 3)) -
          load<f64>(workPtdfPtr + ((<usize>k * <usize>nBus + <usize>tk) << 3));
        if (Math.abs(1.0 - dPtdf) <= 1e-4) {
          store<u8>(islandMaskPtr + <usize>k, 1);
        }
      }
    }
  }

  const baseFlowsPtr = heap.alloc(<usize>nBranch << 3);
  const summaryPtr = heap.alloc(32);
  let worstScore: f64 = 1.0;

  for (let c: i32 = 0; c < numCandidates; c++) {
    const pgPtr = pgBatchPtr + ((<usize>c * <usize>nGen) << 3);

    let totalGen: f64 = 0.0;
    let totalCost: f64 = 0.0;
    let boundsOk = true;

    for (let g: i32 = 0; g < nGen; g++) {
      const pg = load<f64>(pgPtr + (<usize>g << 3));
      if (!isFinite(pg)) {
        boundsOk = false;
        continue;
      }
      totalGen += pg;
      const pMin = pMinPtr != 0 ? load<f64>(pMinPtr + (<usize>g << 3)) : 0.0;
      const pMax = pMaxPtr != 0 ? load<f64>(pMaxPtr + (<usize>g << 3)) : 9999.0;
      if (pg < pMin - 1e-4 || pg > pMax + 1e-4) {
        boundsOk = false;
      }
      const c2 = c2Ptr != 0 ? load<f64>(c2Ptr + (<usize>g << 3)) : 0.0;
      const c1 = c1Ptr != 0 ? load<f64>(c1Ptr + (<usize>g << 3)) : 30.0;
      const c0 = c0Ptr != 0 ? load<f64>(c0Ptr + (<usize>g << 3)) : 0.0;
      totalCost += c0 + c1 * pg + c2 * pg * pg;
    }

    const imbalanceMw = Math.abs(totalGen - totalLoadMw);
    const balanceOk = imbalanceMw <= tolMw;

    // Base flows & overload
    let maxBaseOverloadMw: f64 = 0.0;
    for (let l: i32 = 0; l < nBranch; l++) {
      let flow = load<f64>(fLoadPtr + (<usize>l << 3));
      const rowOff = <usize>l * <usize>nBus;
      for (let g: i32 = 0; g < nGen; g++) {
        const bg = load<i32>(genBusPtr + (<usize>g << 2));
        if (bg >= 0 && bg < nBus) {
          flow += load<f64>(workPtdfPtr + ((rowOff + <usize>bg) << 3)) * load<f64>(pgPtr + (<usize>g << 3));
        }
      }
      store<f64>(baseFlowsPtr + (<usize>l << 3), flow);
      if (rateAPtr != 0) {
        const rateA = load<f64>(rateAPtr + (<usize>l << 3));
        if (rateA > 0.0 && rateA < 1e12) {
          const ov = Math.abs(flow) - rateA;
          if (ov > tolMw && ov > maxBaseOverloadMw) {
            maxBaseOverloadMw = ov;
          }
        }
      }
    }

    // N-1 screening via vectorized LODF kernel
    let maxN1OverloadMw: f64 = 0.0;
    let worstContIdx: f64 = -1.0;
    let worstMonIdx: f64 = -1.0;
    if (rateEmergPtr != 0) {
      scopf_screen_n1_contingencies(
        nBranch,
        nBranch,
        0,
        baseFlowsPtr,
        workLodfPtr,
        rateEmergPtr,
        islandMaskPtr,
        tolMw,
        0,
        0,
        0,
        0,
        0,
        summaryPtr,
      );
      maxN1OverloadMw = load<f64>(summaryPtr + 8);
      worstContIdx = load<f64>(summaryPtr + 16);
      worstMonIdx = load<f64>(summaryPtr + 24);
    }

    const baseOk = maxBaseOverloadMw <= tolMw;
    const n1Ok = maxN1OverloadMw <= tolMw;
    const passed = boundsOk && balanceOk && voltageOk && baseOk && n1Ok ? 1.0 : 0.0;

    let costPenalty: f64 = 1.0;
    if (refCost > 0.0) {
      const safeRef = Math.max(1.0, refCost);
      costPenalty = totalCost <= safeRef * 1.15 ? 1.0 : clamp01((safeRef * 1.15) / Math.max(1.0, totalCost));
    }

    const balScore = balanceOk ? 1.0 : Math.exp(-imbalanceMw / Math.max(5.0, totalLoadMw * 0.1));
    const baseScore = baseOk ? 1.0 : Math.exp(-maxBaseOverloadMw / 15.0);
    const n1Score = n1Ok ? 1.0 : Math.exp(-maxN1OverloadMw / 15.0);
    const score =
      boundsOk && voltageOk
        ? clamp01(0.3 * balScore + 0.25 * baseScore + 0.35 * n1Score + 0.1 * costPenalty)
        : 0.0;

    if (score < worstScore) worstScore = score;

    if (outVerdictsPtr != 0) {
      const outRow = outVerdictsPtr + ((<usize>c * <usize>POWERGRID_RLVR_STRIDE_F64) << 3);
      store<f64>(outRow, passed);
      store<f64>(outRow + 8, score);
      store<f64>(outRow + 16, totalCost);
      store<f64>(outRow + 24, imbalanceMw);
      store<f64>(outRow + 32, maxBaseOverloadMw);
      store<f64>(outRow + 40, maxN1OverloadMw);
      store<f64>(outRow + 48, worstContIdx);
      store<f64>(outRow + 56, worstMonIdx);
    }
  }

  if (ownPtdfLodf) {
    heap.free(workPtdfPtr);
    heap.free(workLodfPtr);
  }
  heap.free(fLoadPtr);
  heap.free(islandMaskPtr);
  heap.free(baseFlowsPtr);
  heap.free(summaryPtr);

  return worstScore;
}
