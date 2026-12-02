// SPDX-License-Identifier: AGPL-3.0-or-later
import { scopf_maxI32 } from "./helpers";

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
