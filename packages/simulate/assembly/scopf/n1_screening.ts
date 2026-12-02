// SPDX-License-Identifier: AGPL-3.0-or-later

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

