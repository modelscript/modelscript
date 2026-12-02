// SPDX-License-Identifier: AGPL-3.0-or-later
import { scopf_screen_n1_contingencies } from "./n1_screening";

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
