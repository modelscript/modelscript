// SPDX-License-Identifier: AGPL-3.0-or-later
import { POWERGRID_RLVR_STRIDE_F64, scopf_computePtdfLodfInternal, clamp01 } from "./helpers";
import { scopf_screen_n1_contingencies } from "./n1_screening";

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

