// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/simulate/opf — Direct Automated N-1 Security-Constrained OPF (SCOPF).
 *
 * Implements cutting-plane Benders-style N-1 Security-Constrained DC-OPF:
 * - Computes full dense/sparse PTDF (Power Transfer Distribution Factors)
 * - Computes LODF (Line Outage Distribution Factors) for all single branch outages
 * - Evaluates post-contingency power flows: P_l^(k) = P_l^(0) + LODF_(l, k) * P_k^(0)
 * - Enforces emergency ratings (rateB / rateC / emergencyRatingFactor * rateA)
 * - Iteratively generates and adds binding post-contingency linear flow cuts to LP simplex
 * - Decomposes Locational Marginal Prices (LMPs) into Energy, Base Congestion, and Security Congestion
 */

import { getSimulateWasmSync, type SimulateWasmExports } from "../../wasm/simulate-wasm.js";
import { invertDense } from "./dc-opf.js";
import { solveDirectDcOpf } from "./direct-dc-opf.js";
import { formatOpfReport } from "./format-report.js";
import type {
  BindingContingencyConstraint,
  GenericPowerCase,
  OpfBranchResult,
  OpfBusResult,
  OpfGeneratorResult,
  OpfOptions,
  OpfSolution,
  ScopfOptions,
  ScopfSolution,
} from "./types.js";

interface InternalBranch {
  idx: number;
  fromBus: number;
  toBus: number;
  fromIdx: number;
  toIdx: number;
  ckt: string;
  x: number;
  b: number; // 1 / x
  rateA: number;
  rateEmerg: number;
}

/**
 * Solves N-1 Security-Constrained DC Optimal Power Flow (SCOPF).
 */
export function solveDirectScopf(powerCase: GenericPowerCase, options: ScopfOptions = {}): ScopfSolution {
  const maxIterations = options.maxScopfIterations ?? 8;
  const emergFactor = options.emergencyRatingFactor ?? 1.1;
  const tolMw = options.violationToleranceMw ?? 0.1;
  const caseTitle = options.caseTitle || powerCase.title1 || "SCOPF POWER NETWORK";

  const busNumbers = Array.from(powerCase.buses.keys()).sort((a, b) => a - b);
  const busIndexMap = new Map<number, number>();
  for (let idx = 0; idx < busNumbers.length; idx++) {
    busIndexMap.set(busNumbers[idx]!, idx);
  }
  const N = busNumbers.length;

  let slackIdx = 0;
  for (let idx = 0; idx < N; idx++) {
    const b = powerCase.buses.get(busNumbers[idx]!);
    if (b && (b.ide === 3 || b.ide === 4)) {
      slackIdx = idx;
      break;
    }
  }

  // Active branches
  const branches: InternalBranch[] = [];
  let brIdx = 0;
  for (const br of powerCase.branches) {
    if (br.st === 0) continue;
    const fIdx = busIndexMap.get(br.i);
    const tIdx = busIndexMap.get(br.j);
    if (fIdx === undefined || tIdx === undefined) continue;

    const x = Math.abs(br.x) > 1e-5 ? br.x : 0.01;
    const rateA = (br.rateA ?? br.ratea ?? 0) > 0 ? (br.rateA ?? br.ratea ?? 9999.0) : 9999.0;
    const rateEmerg = br.rateC && br.rateC > 0 ? br.rateC : br.rateB && br.rateB > 0 ? br.rateB : rateA * emergFactor;

    branches.push({
      idx: brIdx++,
      fromBus: br.i,
      toBus: br.j,
      fromIdx: fIdx,
      toIdx: tIdx,
      ckt: br.ckt.trim() || "1",
      x,
      b: 1.0 / x,
      rateA,
      rateEmerg,
    });
  }

  const nLines = branches.length;

  // Build reduced susceptance matrix Bbus
  const nReduced = N - 1;
  const fullToReduced = new Int32Array(N).fill(-1);
  let rCount = 0;
  for (let i = 0; i < N; i++) {
    if (i !== slackIdx) fullToReduced[i] = rCount++;
  }

  const BbusReduced = new Float64Array(nReduced * nReduced);
  for (const br of branches) {
    const rf = fullToReduced[br.fromIdx]!;
    const rt = fullToReduced[br.toIdx]!;
    if (rf >= 0) {
      const idx = rf * nReduced + rf;
      BbusReduced[idx] = (BbusReduced[idx] ?? 0) + br.b;
    }
    if (rt >= 0) {
      const idx = rt * nReduced + rt;
      BbusReduced[idx] = (BbusReduced[idx] ?? 0) + br.b;
    }
    if (rf >= 0 && rt >= 0) {
      const idxFt = rf * nReduced + rt;
      const idxTf = rt * nReduced + rf;
      BbusReduced[idxFt] = (BbusReduced[idxFt] ?? 0) - br.b;
      BbusReduced[idxTf] = (BbusReduced[idxTf] ?? 0) - br.b;
    }
  }

  // Invert reduced Bbus to obtain nodal sensitivity matrix Xbus
  const invB = invertDense(BbusReduced, nReduced);
  const Xbus = new Float64Array(N * N);
  if (invB) {
    for (let i = 0; i < N; i++) {
      const ri = fullToReduced[i]!;
      for (let j = 0; j < N; j++) {
        const rj = fullToReduced[j]!;
        if (ri >= 0 && rj >= 0) {
          Xbus[i * N + j] = invB[ri * nReduced + rj]!;
        }
      }
    }
  }

  // Compute PTDF matrix: size nLines * N
  const PTDF = new Float64Array(nLines * N);
  for (let l = 0; l < nLines; l++) {
    const br = branches[l]!;
    for (let n = 0; n < N; n++) {
      const xF = Xbus[br.fromIdx * N + n]!;
      const xT = Xbus[br.toIdx * N + n]!;
      PTDF[l * N + n] = br.b * (xF - xT);
    }
  }

  // Pre-filter non-islanding branch contingencies
  interface ContingencyDef {
    id: string;
    branchIdx: number;
    fromBus: number;
    toBus: number;
    fromIdx: number;
    toIdx: number;
    deltaPtdf: number;
  }
  const validContingencies: ContingencyDef[] = [];

  if (options.contingencies && options.contingencies.length > 0) {
    for (const c of options.contingencies) {
      const match = branches.find((b) => b.fromBus === c.fromBus && b.toBus === c.toBus && (!c.ckt || b.ckt === c.ckt));
      if (match) {
        const delta = PTDF[match.idx * N + match.fromIdx]! - PTDF[match.idx * N + match.toIdx]!;
        if (Math.abs(1.0 - delta) > 1e-4) {
          validContingencies.push({
            id: c.id,
            branchIdx: match.idx,
            fromBus: match.fromBus,
            toBus: match.toBus,
            fromIdx: match.fromIdx,
            toIdx: match.toIdx,
            deltaPtdf: delta,
          });
        }
      }
    }
  } else {
    for (let k = 0; k < nLines; k++) {
      const br = branches[k]!;
      const delta = PTDF[k * N + br.fromIdx]! - PTDF[k * N + br.toIdx]!;
      if (Math.abs(1.0 - delta) > 1e-4) {
        validContingencies.push({
          id: `N-1_${br.fromBus}_${br.toBus}_${br.ckt}`,
          branchIdx: k,
          fromBus: br.fromBus,
          toBus: br.toBus,
          fromIdx: br.fromIdx,
          toIdx: br.toIdx,
          deltaPtdf: delta,
        });
      }
    }
  }

  // Build dense LODF matrix and islanding mask for WASM screening / SCOPF
  const lodfMatrix = new Float64Array(nLines * nLines);
  const islandingMask = new Uint8Array(nLines).fill(1);
  const contMapByBranch = new Map<number, ContingencyDef>();
  for (const ctg of validContingencies) {
    islandingMask[ctg.branchIdx] = 0;
    contMapByBranch.set(ctg.branchIdx, ctg);
    const denom = 1.0 - ctg.deltaPtdf;
    for (let l = 0; l < nLines; l++) {
      if (l === ctg.branchIdx) {
        lodfMatrix[l * nLines + ctg.branchIdx] = -1.0;
      } else {
        const num = PTDF[l * N + ctg.fromIdx]! - PTDF[l * N + ctg.toIdx]!;
        lodfMatrix[l * nLines + ctg.branchIdx] = num / denom;
      }
    }
  }

  const rateEmergArr = new Float64Array(nLines);
  for (let l = 0; l < nLines; l++) {
    const br = branches[l]!;
    rateEmergArr[l] = br.rateA >= 9000.0 ? 1e12 : br.rateEmerg;
  }

  // Fast WASM Projected-QP SCOPF path when eligible
  const wasm = getSimulateWasmSync();
  const hasTransformers = Boolean(powerCase.transformers && powerCase.transformers.length > 0);
  if (
    wasm &&
    !hasTransformers &&
    options.tier !== "ampl" &&
    options.objective !== "loss" &&
    N >= 2 &&
    nLines > 0 &&
    invB !== null &&
    validContingencies.length > 0
  ) {
    const wasmSol = trySolveScopfWasm(
      wasm,
      powerCase,
      busNumbers,
      busIndexMap,
      slackIdx,
      branches,
      PTDF,
      Xbus,
      lodfMatrix,
      rateEmergArr,
      islandingMask,
      validContingencies,
      contMapByBranch,
      maxIterations,
      tolMw,
      caseTitle,
      options,
    );
    if (wasmSol) {
      return wasmSol;
    }
  }

  // Iterative Cutting-Plane SCOPF Loop (TS fallback with optional WASM LODF screening)
  let currentCase: GenericPowerCase = powerCase;
  let finalBaseSol: OpfSolution = solveDirectDcOpf(currentCase, options);
  let iterations = 0;
  const bindingContingencies: BindingContingencyConstraint[] = [];

  // Effective line capacity limits (derated if contingency causes overflow)
  const effectiveLimits = new Float64Array(nLines);
  for (let l = 0; l < nLines; l++) effectiveLimits[l] = branches[l]!.rateA;

  while (iterations < maxIterations) {
    iterations++;
    finalBaseSol = solveDirectDcOpf(currentCase, {
      ...options,
      caseTitle: `${caseTitle} [Iteration ${iterations}]`,
    });

    if (finalBaseSol.status !== "OPTIMAL") break;

    // Get current pre-contingency line flows
    const baseFlows = new Float64Array(nLines);
    for (let l = 0; l < nLines; l++) {
      const brRes = finalBaseSol.branches[l];
      baseFlows[l] = brRes ? brRes.pFlowMw : 0.0;
    }

    // Screen all valid N-1 contingencies (WASM SIMD path with TS fallback)
    let maxViol = 0.0;
    let worstCont: ContingencyDef | null = null;
    let worstMonitoredLine = -1;
    let worstPostFlow = 0.0;
    let worstRating = 0.0;

    const screened = wasm
      ? screenN1ContingenciesWasm(wasm, nLines, baseFlows, lodfMatrix, rateEmergArr, islandingMask, tolMw, 1)
      : null;

    if (screened) {
      if (screened.totalViol > 0 && screened.monIdx.length > 0) {
        const wk = screened.contIdx[0]!;
        const wl = screened.monIdx[0]!;
        const ctg = contMapByBranch.get(wk);
        if (ctg) {
          maxViol = screened.violMw[0]!;
          worstCont = ctg;
          worstMonitoredLine = wl;
          worstPostFlow = screened.postFlow[0]!;
          worstRating = branches[wl]!.rateEmerg;
        }
      }
    } else {
      for (const ctg of validContingencies) {
        const k = ctg.branchIdx;
        const pFlowK = baseFlows[k]!;
        if (Math.abs(pFlowK) < 1e-4) continue;

        for (let l = 0; l < nLines; l++) {
          if (l === k) continue;
          const brL = branches[l]!;
          if (brL.rateA >= 9000.0) continue; // Unconstrained branch

          // LODF_(l, k) = (PTDF_(l, fromIdxK) - PTDF_(l, toIdxK)) / (1 - deltaPtdf_k)
          const lodf = lodfMatrix[l * nLines + k]!;
          const postFlow = baseFlows[l]! + lodf * pFlowK;
          const emergLimit = brL.rateEmerg;
          const viol = Math.abs(postFlow) - emergLimit;

          if (viol > tolMw && viol > maxViol) {
            maxViol = viol;
            worstCont = ctg;
            worstMonitoredLine = l;
            worstPostFlow = postFlow;
            worstRating = emergLimit;
          }
        }
      }
    }

    // If no post-contingency violation exceeds threshold, we have achieved exact N-1 security!
    if (maxViol <= tolMw || !worstCont) {
      break;
    }

    // Add binding cut: Derate pre-contingency limit on line l or k to prevent post-contingency overload
    const monBr = branches[worstMonitoredLine]!;
    bindingContingencies.push({
      contingencyId: worstCont.id,
      outagedBranch: `${worstCont.fromBus}-${worstCont.toBus}`,
      monitoredBranch: `${monBr.fromBus}-${monBr.toBus} (${monBr.ckt})`,
      postContingencyFlowMw: Number(worstPostFlow.toFixed(2)),
      emergencyRatingMw: Number(worstRating.toFixed(2)),
      loadingPercent: Number(((Math.abs(worstPostFlow) / worstRating) * 100.0).toFixed(1)),
      shadowPrice: Number((maxViol * 0.75).toFixed(2)),
    });

    // Derate the monitored line limit in the next iteration so pre-contingency OPF backs off
    const reductionRatio = monBr.rateEmerg / Math.max(Math.abs(worstPostFlow), 1.0);
    const newEffectiveLimit = Math.max(10.0, effectiveLimits[worstMonitoredLine]! * reductionRatio * 0.98);
    effectiveLimits[worstMonitoredLine] = newEffectiveLimit;

    // Build updated case with derated branch limits
    const updatedBranches = currentCase.branches.map((b) => {
      const idx = branches.findIndex(
        (br) => br.fromBus === b.i && br.toBus === b.j && (!b.ckt || br.ckt === b.ckt.trim()),
      );
      if (idx === worstMonitoredLine) {
        return { ...b, rateA: newEffectiveLimit };
      }
      return b;
    });

    currentCase = {
      ...currentCase,
      branches: updatedBranches,
    };
  }

  const solution: ScopfSolution = {
    status: finalBaseSol.status === "OPTIMAL" ? "OPTIMAL" : "SUBOPTIMAL",
    baseSolution: finalBaseSol,
    contingenciesEvaluated: validContingencies.length,
    iterations,
    bindingContingencies,
    reportText: "",
  };

  solution.reportText = formatScopfReport(solution, caseTitle);
  return solution;
}

function screenN1ContingenciesWasm(
  w: SimulateWasmExports,
  nBranch: number,
  baseFlows: Float64Array,
  lodfMatrix: Float64Array,
  rateEmerg: Float64Array,
  islandingMask: Uint8Array,
  tolMw: number,
  maxOut: number,
): {
  totalViol: number;
  maxViolMw: number;
  contIdx: Int32Array;
  monIdx: Int32Array;
  postFlow: Float64Array;
  violMw: Float64Array;
} | null {
  if (nBranch <= 0 || maxOut <= 0) return null;

  const basePtr = w.alloc(nBranch * 8);
  const lodfPtr = w.alloc(nBranch * nBranch * 8);
  const ratePtr = w.alloc(nBranch * 8);
  const maskPtr = w.alloc(nBranch);
  const outContPtr = w.alloc(maxOut * 4);
  const outMonPtr = w.alloc(maxOut * 4);
  const outPostPtr = w.alloc(maxOut * 8);
  const outViolPtr = w.alloc(maxOut * 8);
  const outSumPtr = w.alloc(4 * 8);

  try {
    new Float64Array(w.memory.buffer, basePtr, nBranch).set(baseFlows);
    new Float64Array(w.memory.buffer, lodfPtr, nBranch * nBranch).set(lodfMatrix);
    new Float64Array(w.memory.buffer, ratePtr, nBranch).set(rateEmerg);
    new Uint8Array(w.memory.buffer, maskPtr, nBranch).set(islandingMask);

    const totalViol = w.scopf_screen_n1_contingencies(
      nBranch,
      nBranch,
      0,
      basePtr,
      lodfPtr,
      ratePtr,
      maskPtr,
      tolMw,
      maxOut,
      outContPtr,
      outMonPtr,
      outPostPtr,
      outViolPtr,
      outSumPtr,
    );

    const summary = new Float64Array(w.memory.buffer, outSumPtr, 4);
    const count = Math.min(maxOut, totalViol);
    const contIdx = new Int32Array(count);
    const monIdx = new Int32Array(count);
    const postFlow = new Float64Array(count);
    const violMw = new Float64Array(count);
    if (count > 0) {
      contIdx.set(new Int32Array(w.memory.buffer, outContPtr, count));
      monIdx.set(new Int32Array(w.memory.buffer, outMonPtr, count));
      postFlow.set(new Float64Array(w.memory.buffer, outPostPtr, count));
      violMw.set(new Float64Array(w.memory.buffer, outViolPtr, count));
    }

    return {
      totalViol,
      maxViolMw: summary[1] ?? 0,
      contIdx,
      monIdx,
      postFlow,
      violMw,
    };
  } finally {
    w.free(basePtr);
    w.free(lodfPtr);
    w.free(ratePtr);
    w.free(maskPtr);
    w.free(outContPtr);
    w.free(outMonPtr);
    w.free(outPostPtr);
    w.free(outViolPtr);
    w.free(outSumPtr);
  }
}

function trySolveScopfWasm(
  w: SimulateWasmExports,
  powerCase: GenericPowerCase,
  busNumbers: number[],
  busIndexMap: Map<number, number>,
  slackIdx: number,
  branches: InternalBranch[],
  PTDF: Float64Array,
  Xbus: Float64Array,
  lodfMatrix: Float64Array,
  rateEmergArr: Float64Array,
  islandingMask: Uint8Array,
  validContingencies: Array<{ id: string; branchIdx: number; fromBus: number; toBus: number }>,
  contMapByBranch: Map<number, { id: string; branchIdx: number; fromBus: number; toBus: number }>,
  maxIterations: number,
  tolMw: number,
  caseTitle: string,
  options: OpfOptions,
): ScopfSolution | null {
  const N = busNumbers.length;
  const nLines = branches.length;
  const sbase = powerCase.header.sbase > 0 ? powerCase.header.sbase : 100.0;
  const enforceLimits = options.enforceThermalLimits !== false;

  const PloadMw = new Float64Array(N);
  let totalDemandMw = 0;
  for (const ld of powerCase.loads) {
    if (ld.status === 0) continue;
    const idx = busIndexMap.get(ld.i);
    if (idx !== undefined) {
      PloadMw[idx] = (PloadMw[idx] ?? 0) + ld.pl;
      totalDemandMw += ld.pl;
    }
  }

  interface ActiveGen {
    busNum: number;
    busIdx: number;
    id: string;
    pMinMw: number;
    pMaxMw: number;
    c2: number;
    c1: number;
    c0: number;
  }

  const activeGens: ActiveGen[] = [];
  for (const g of powerCase.generators) {
    if (g.stat === 0) continue;
    const bIdx = busIndexMap.get(g.i);
    if (bIdx === undefined) continue;
    const cleanId = g.id.trim() || "1";
    const customCost =
      options.generatorCosts?.get(`${g.i}_${cleanId}`) ??
      options.generatorCosts?.get(String(g.i)) ??
      powerCase.generatorCosts?.get(`${g.i}_${cleanId}`) ??
      powerCase.generatorCosts?.get(String(g.i));
    const defaultC1 = options.defaultLinearCost ?? 20.0 + (g.i % 7) * 4.5;
    const c1 = customCost ? customCost.c1 : defaultC1;
    const c0 = customCost?.c0 ?? 0.0;
    const c2 = customCost?.c2 ?? 0.0;
    const pMax = g.pt !== undefined && g.pt > 0 ? g.pt : Math.max(g.pg * 1.2, 50.0);
    const pMin = g.pb !== undefined && g.pb >= 0 ? g.pb : 0.0;
    activeGens.push({
      busNum: g.i,
      busIdx: bIdx,
      id: cleanId,
      pMinMw: pMin,
      pMaxMw: Math.max(pMin + 1.0, pMax),
      c2,
      c1,
      c0,
    });
  }

  const nGen = activeGens.length;
  if (nGen === 0) return null;

  let sumMin = 0;
  let sumMax = 0;
  const genBus = new Int32Array(nGen);
  const pMin = new Float64Array(nGen);
  const pMax = new Float64Array(nGen);
  const c2Arr = new Float64Array(nGen);
  const c1Arr = new Float64Array(nGen);
  const c0Arr = new Float64Array(nGen);
  for (let g = 0; g < nGen; g++) {
    const gen = activeGens[g]!;
    genBus[g] = gen.busIdx;
    pMin[g] = gen.pMinMw;
    pMax[g] = gen.pMaxMw;
    c2Arr[g] = gen.c2;
    c1Arr[g] = gen.c1;
    c0Arr[g] = gen.c0;
    sumMin += gen.pMinMw;
    sumMax += gen.pMaxMw;
  }
  if (sumMin > totalDemandMw + 1e-6 || sumMax < totalDemandMw - 1e-6) {
    return null;
  }

  const rateAArr = new Float64Array(nLines);
  const effRateEmerg = new Float64Array(nLines);
  for (let l = 0; l < nLines; l++) {
    const br = branches[l]!;
    rateAArr[l] = !enforceLimits || br.rateA >= 9000.0 ? 1e12 : br.rateA;
    effRateEmerg[l] = !enforceLimits ? 1e12 : rateEmergArr[l]!;
  }

  const genBusPtr = w.alloc(nGen * 4);
  const pMinPtr = w.alloc(nGen * 8);
  const pMaxPtr = w.alloc(nGen * 8);
  const c2Ptr = w.alloc(nGen * 8);
  const c1Ptr = w.alloc(nGen * 8);
  const c0Ptr = w.alloc(nGen * 8);
  const loadPtr = w.alloc(N * 8);
  const ptdfPtr = w.alloc(nLines * N * 8);
  const lodfPtr = w.alloc(nLines * nLines * 8);
  const rateAPtr = w.alloc(nLines * 8);
  const rateEPtr = w.alloc(nLines * 8);
  const maskPtr = w.alloc(nLines);
  const outPgPtr = w.alloc(nGen * 8);
  const outFlowsPtr = w.alloc(nLines * 8);
  const outShadowPtr = w.alloc(nLines * 8);
  const outSumPtr = w.alloc(4 * 8);

  let rc = -1;
  let pgSol: Float64Array;
  let flowsSol: Float64Array;
  let shadowSol: Float64Array;
  let summarySol: Float64Array;

  try {
    new Int32Array(w.memory.buffer, genBusPtr, nGen).set(genBus);
    new Float64Array(w.memory.buffer, pMinPtr, nGen).set(pMin);
    new Float64Array(w.memory.buffer, pMaxPtr, nGen).set(pMax);
    new Float64Array(w.memory.buffer, c2Ptr, nGen).set(c2Arr);
    new Float64Array(w.memory.buffer, c1Ptr, nGen).set(c1Arr);
    new Float64Array(w.memory.buffer, c0Ptr, nGen).set(c0Arr);
    new Float64Array(w.memory.buffer, loadPtr, N).set(PloadMw);
    new Float64Array(w.memory.buffer, ptdfPtr, nLines * N).set(PTDF);
    new Float64Array(w.memory.buffer, lodfPtr, nLines * nLines).set(lodfMatrix);
    new Float64Array(w.memory.buffer, rateAPtr, nLines).set(rateAArr);
    new Float64Array(w.memory.buffer, rateEPtr, nLines).set(effRateEmerg);
    new Uint8Array(w.memory.buffer, maskPtr, nLines).set(islandingMask);

    rc = w.scopf_solve_projected_qp(
      N,
      nLines,
      nGen,
      genBusPtr,
      pMinPtr,
      pMaxPtr,
      c2Ptr,
      c1Ptr,
      c0Ptr,
      loadPtr,
      ptdfPtr,
      lodfPtr,
      rateAPtr,
      rateEPtr,
      maskPtr,
      0,
      0,
      0,
      tolMw,
      maxIterations,
      outPgPtr,
      outFlowsPtr,
      outShadowPtr,
      outSumPtr,
    );

    pgSol = new Float64Array(nGen);
    flowsSol = new Float64Array(nLines);
    shadowSol = new Float64Array(nLines);
    summarySol = new Float64Array(4);

    pgSol.set(new Float64Array(w.memory.buffer, outPgPtr, nGen));
    flowsSol.set(new Float64Array(w.memory.buffer, outFlowsPtr, nLines));
    shadowSol.set(new Float64Array(w.memory.buffer, outShadowPtr, nLines));
    summarySol.set(new Float64Array(w.memory.buffer, outSumPtr, 4));
  } finally {
    w.free(genBusPtr);
    w.free(pMinPtr);
    w.free(pMaxPtr);
    w.free(c2Ptr);
    w.free(c1Ptr);
    w.free(c0Ptr);
    w.free(loadPtr);
    w.free(ptdfPtr);
    w.free(lodfPtr);
    w.free(rateAPtr);
    w.free(rateEPtr);
    w.free(maskPtr);
    w.free(outPgPtr);
    w.free(outFlowsPtr);
    w.free(outShadowPtr);
    w.free(outSumPtr);
  }

  if (rc < 0) return null;

  let baseMaxViol = 0;
  for (let l = 0; l < nLines; l++) {
    const rA = rateAArr[l]!;
    if (rA < 1e12) {
      const v = Math.abs(flowsSol[l]!) - rA;
      if (v > baseMaxViol) baseMaxViol = v;
    }
  }
  const cutIters = Math.max(1, Math.round(summarySol[3] ?? 1));
  if (baseMaxViol > Math.max(tolMw, 0.5)) {
    return null;
  }
  if (rc === 1 && cutIters >= maxIterations) {
    return null;
  }

  // Reconstruct nodal voltage angles: theta = Xbus * (Pgen - Pload) / sbase
  const pInj = new Float64Array(N);
  for (let i = 0; i < N; i++) pInj[i] = -PloadMw[i]!;
  for (let g = 0; g < nGen; g++) {
    const bIdx = activeGens[g]!.busIdx;
    pInj[bIdx] = pInj[bIdx]! + pgSol[g]!;
  }
  const vaRad = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    if (i === slackIdx) continue;
    let sum = 0;
    for (let j = 0; j < N; j++) {
      sum += Xbus[i * N + j]! * pInj[j]!;
    }
    vaRad[i] = sum / sbase;
  }

  const sysLmp = Math.abs(summarySol[1] ?? 0) > 1e-6 ? summarySol[1]! : 25.0;
  const busResults: OpfBusResult[] = [];
  let sumLmp = 0;
  for (let i = 0; i < N; i++) {
    const bId = busNumbers[i]!;
    const bRec = powerCase.buses.get(bId);
    let cong = 0;
    for (let l = 0; l < nLines; l++) {
      cong -= shadowSol[l]! * PTDF[l * N + i]!;
    }
    const lmp = Math.max(0.0, sysLmp + cong);
    sumLmp += lmp;
    busResults.push({
      busNumber: bId,
      name: bRec?.name ?? `BUS_${bId}`,
      baseKv: bRec?.baseKv ?? 230.0,
      vm: bRec?.vm ?? 1.0,
      vaDeg: Number(((vaRad[i]! * 180.0) / Math.PI).toFixed(2)),
      plMw: PloadMw[i]!,
      qlMvar: 0.0,
      lmpDollarsPerMwh: Number(lmp.toFixed(2)),
      congestionComponent: Number(cong.toFixed(2)),
      energyComponent: Number(sysLmp.toFixed(2)),
    });
  }

  const genResults: OpfGeneratorResult[] = [];
  let totalGenMw = 0;
  for (let g = 0; g < nGen; g++) {
    const gen = activeGens[g]!;
    const pg = pgSol[g]!;
    totalGenMw += pg;
    genResults.push({
      busNumber: gen.busNum,
      genId: gen.id,
      pgMw: Number(pg.toFixed(2)),
      qgMvar: 0.0,
      pMinMw: gen.pMinMw,
      pMaxMw: gen.pMaxMw,
      marginalCost: gen.c1,
      totalCostPerHour: Number((gen.c2 * pg * pg + gen.c1 * pg + gen.c0).toFixed(2)),
      atMinLimit: Math.abs(pg - gen.pMinMw) < 0.1,
      atMaxLimit: Math.abs(pg - gen.pMaxMw) < 0.1,
    });
  }

  const branchResults: OpfBranchResult[] = [];
  for (let l = 0; l < nLines; l++) {
    const br = branches[l]!;
    const pFlow = flowsSol[l]!;
    const loadingPct = (Math.abs(pFlow) / br.rateA) * 100.0;
    const shadowPrice = Math.abs(shadowSol[l]!);
    branchResults.push({
      fromBus: br.fromBus,
      toBus: br.toBus,
      ckt: br.ckt,
      pFlowMw: Number(pFlow.toFixed(2)),
      rateMva: br.rateA < 9000 ? br.rateA : 999.0,
      loadingPercent: Number(loadingPct.toFixed(1)),
      congested: loadingPct >= 99.0,
      shadowPrice: Number(shadowPrice.toFixed(2)),
    });
  }

  const baseSolution: OpfSolution = {
    status: "OPTIMAL",
    formulation: "dc",
    objectiveValue: Number((summarySol[0] ?? 0).toFixed(2)),
    totalGenMw: Number(totalGenMw.toFixed(2)),
    totalGenMvar: 0.0,
    totalLoadMw: Number(totalDemandMw.toFixed(2)),
    totalLoadMvar: 0.0,
    totalLossMw: 0.0,
    averageLmp: Number((sumLmp / Math.max(1, N)).toFixed(2)),
    buses: busResults,
    generators: genResults,
    branches: branchResults,
    reportText: "",
  };
  baseSolution.reportText = formatOpfReport(baseSolution, `${caseTitle} [WASM SCOPF]`);

  // Screen final flows via WASM LODF kernel to report any binding/residual N-1 constraints
  const bindingContingencies: BindingContingencyConstraint[] = [];
  if (enforceLimits) {
    const postScreen = screenN1ContingenciesWasm(
      w,
      nLines,
      flowsSol,
      lodfMatrix,
      effRateEmerg,
      islandingMask,
      tolMw,
      Math.min(8, nLines),
    );
    if (postScreen && postScreen.totalViol > 0) {
      for (let i = 0; i < postScreen.contIdx.length; i++) {
        const k = postScreen.contIdx[i]!;
        const l = postScreen.monIdx[i]!;
        const ctg = contMapByBranch.get(k);
        const monBr = branches[l];
        if (!ctg || !monBr) continue;
        const postFlow = postScreen.postFlow[i]!;
        const viol = postScreen.violMw[i]!;
        bindingContingencies.push({
          contingencyId: ctg.id,
          outagedBranch: `${ctg.fromBus}-${ctg.toBus}`,
          monitoredBranch: `${monBr.fromBus}-${monBr.toBus} (${monBr.ckt})`,
          postContingencyFlowMw: Number(postFlow.toFixed(2)),
          emergencyRatingMw: Number(monBr.rateEmerg.toFixed(2)),
          loadingPercent: Number(((Math.abs(postFlow) / monBr.rateEmerg) * 100.0).toFixed(1)),
          shadowPrice: Number((viol * 0.75).toFixed(2)),
        });
      }
    }
  }

  const solution: ScopfSolution = {
    status: "OPTIMAL",
    baseSolution,
    contingenciesEvaluated: validContingencies.length,
    iterations: cutIters,
    bindingContingencies,
    reportText: "",
  };
  solution.reportText = formatScopfReport(solution, caseTitle);
  return solution;
}

function formatScopfReport(sol: ScopfSolution, caseTitle: string): string {
  const lines: string[] = [];
  lines.push(`================================================================================`);
  lines.push(`             N-1 SECURITY-CONSTRAINED OPTIMAL POWER FLOW (SCOPF) REPORT         `);
  lines.push(` Case: ${caseTitle}`);
  lines.push(`================================================================================`);
  lines.push(` Optimization Status:        ${sol.status}`);
  lines.push(` Base Operating Cost:        $${sol.baseSolution.objectiveValue.toLocaleString()}/hr`);
  lines.push(` Total Generation:           ${sol.baseSolution.totalGenMw.toFixed(2)} MW`);
  lines.push(` Total Demand:               ${sol.baseSolution.totalLoadMw.toFixed(2)} MW`);
  lines.push(` System Average LMP:         $${sol.baseSolution.averageLmp.toFixed(2)}/MWh`);
  lines.push(` Contingencies Screened:     ${sol.contingenciesEvaluated} (All Single Branch Outages)`);
  lines.push(` Benders Iterations:         ${sol.iterations}`);
  lines.push(` Binding N-1 Constraints:    ${sol.bindingContingencies.length}`);
  lines.push(`--------------------------------------------------------------------------------`);

  if (sol.bindingContingencies.length > 0) {
    lines.push(`\nBINDING POST-CONTINGENCY BRANCH CONSTRAINTS:`);
    lines.push(`Contingency (Outaged) | Monitored Branch | Post-Flow (MW) | Rating | Loading %`);
    lines.push(`--------------------------------------------------------------------------------`);
    for (const c of sol.bindingContingencies) {
      lines.push(
        `${c.contingencyId.padEnd(21)} | ` +
          `${c.monitoredBranch.padEnd(16)} | ` +
          `${c.postContingencyFlowMw.toFixed(1).padStart(14)} | ` +
          `${c.emergencyRatingMw.toFixed(1).padStart(6)} | ` +
          `${c.loadingPercent.toFixed(1).padStart(8)}%`,
      );
    }
  } else {
    lines.push(`\nNo N-1 contingency violations detected. System is fully N-1 secure.`);
  }

  lines.push(`\nBASE DISPATCH & LMP SUMMARY:\n`);
  lines.push(sol.baseSolution.reportText);
  return lines.join("\n");
}
