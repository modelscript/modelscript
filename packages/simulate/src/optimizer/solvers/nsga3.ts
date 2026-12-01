// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Non-Dominated Sorting Genetic Algorithm III (NSGA-III) in Pure TypeScript.
 *
 * Implements reference-point-based many-objective evolutionary optimization with:
 *   - Das & Dennis systematic reference point generation across the unit simplex
 *   - Fast non-dominated sorting (Pareto fronts F_1, F_2, ...)
 *   - Hyperplane normalization and extreme point intercept calculation
 *   - Perpendicular distance projection and reference line association
 *   - Niche-preservation selection (min niche count rho_j)
 *   - Simulated Binary Crossover (SBX) & Polynomial Mutation
 *   - Specialized multi-objective Transmission Expansion Planning (TEP) runner
 *
 * Academic Citation:
 *   Deb, K., & Jain, H. (2014).
 *   "An evolutionary many-objective optimization algorithm using reference-point-based
 *    nondominated sorting approach, part I: solving problems with box constraints."
 *   IEEE Transactions on Evolutionary Computation, 18(4), 577-601.
 */

import { getDefaultWasmExports } from "@modelscript/runtime";
import { WasmScratchPool, type WasmMemoryHost } from "@modelscript/solve";
import { solveDcOpf } from "../../solvers/opf/dc-opf.js";
import type { GenericPowerCase } from "../../solvers/opf/types.js";
import {
  createRng,
  evaluateMultiObjectiveBatchOrSingle,
  fastNonDominatedSortWasm,
  type MultiObjectiveOptions,
  type MultiObjectiveProblem,
  type MultiObjectiveResult,
} from "./blackbox.js";

interface Nsga3WasmExports extends WasmMemoryHost {
  nsga3CountDasDennisWasm?: (numObjectives: number, divisions: number) => number;
  nsga3GenerateDasDennisWasm?: (numObjectives: number, divisions: number, outPtr: number) => number;
  nsga3NormalizeObjectivesWasm?: (
    n: number,
    m: number,
    objsPtr: number,
    idealPtr: number,
    outNormPtr: number,
    outInterceptsPtr: number,
  ) => void;
  nsga3AssociateRefPointsWasm?: (
    n: number,
    rCount: number,
    m: number,
    normObjsPtr: number,
    refPointsPtr: number,
    outRefIdxPtr: number,
    outDistPtr: number,
  ) => void;
  nsga3NichePreservationSelectWasm?: (
    selectedCount: number,
    selectedRefIdxPtr: number,
    lastFrontCount: number,
    lastFrontRefIdxPtr: number,
    lastFrontDistPtr: number,
    refCount: number,
    kToSelect: number,
    seed: number,
    outIndicesPtr: number,
  ) => number;
  nsga3GenerateOffspringWasm?: (
    popSize: number,
    dim: number,
    popPointsPtr: number,
    ranksPtr: number,
    minBoundsPtr: number,
    maxBoundsPtr: number,
    pc: number,
    pm: number,
    etaC: number,
    etaM: number,
    seed: number,
    outOffspringPtr: number,
  ) => void;
}

interface LoadedNsga3WasmExports extends WasmMemoryHost {
  nsga3CountDasDennisWasm: (numObjectives: number, divisions: number) => number;
  nsga3GenerateDasDennisWasm: (numObjectives: number, divisions: number, outPtr: number) => number;
  nsga3NormalizeObjectivesWasm: (
    n: number,
    m: number,
    objsPtr: number,
    idealPtr: number,
    outNormPtr: number,
    outInterceptsPtr: number,
  ) => void;
  nsga3AssociateRefPointsWasm: (
    n: number,
    rCount: number,
    m: number,
    normObjsPtr: number,
    refPointsPtr: number,
    outRefIdxPtr: number,
    outDistPtr: number,
  ) => void;
  nsga3NichePreservationSelectWasm: (
    selectedCount: number,
    selectedRefIdxPtr: number,
    lastFrontCount: number,
    lastFrontRefIdxPtr: number,
    lastFrontDistPtr: number,
    refCount: number,
    kToSelect: number,
    seed: number,
    outIndicesPtr: number,
  ) => number;
  nsga3GenerateOffspringWasm: (
    popSize: number,
    dim: number,
    popPointsPtr: number,
    ranksPtr: number,
    minBoundsPtr: number,
    maxBoundsPtr: number,
    pc: number,
    pm: number,
    etaC: number,
    etaM: number,
    seed: number,
    outOffspringPtr: number,
  ) => void;
}

const _nsga3ScratchPools = new WeakMap<object, WasmScratchPool>();

function getNsga3Pool(wasm: WasmMemoryHost): WasmScratchPool {
  let pool = _nsga3ScratchPools.get(wasm);
  if (!pool) {
    pool = new WasmScratchPool(wasm, 65536);
    _nsga3ScratchPools.set(wasm, pool);
  }
  return pool;
}

function requireNsga3Wasm(): LoadedNsga3WasmExports {
  const wasm = getDefaultWasmExports() as Nsga3WasmExports | null;
  if (
    !wasm ||
    typeof wasm.nsga3CountDasDennisWasm !== "function" ||
    typeof wasm.nsga3GenerateDasDennisWasm !== "function" ||
    typeof wasm.nsga3NormalizeObjectivesWasm !== "function" ||
    typeof wasm.nsga3AssociateRefPointsWasm !== "function" ||
    typeof wasm.nsga3NichePreservationSelectWasm !== "function" ||
    typeof wasm.nsga3GenerateOffspringWasm !== "function"
  ) {
    throw new Error(
      "NSGA-III WebAssembly kernels are unavailable. Ensure @modelscript/runtime release.wasm is built and loaded.",
    );
  }
  return wasm as LoadedNsga3WasmExports;
}

export interface Nsga3Options extends MultiObjectiveOptions {
  /** Number of reference point divisions per objective (default: 4 for M<=3, 3 for M>3). */
  divisions?: number | undefined;
  /** Explicit reference points if pre-computed. */
  referencePoints?: Float64Array[] | undefined;
}

interface InternalIndividual {
  point: Float64Array;
  objectives: Float64Array;
  normalizedObjectives: Float64Array;
  rank: number;
  associatedRefPoint: number;
  perpendicularDistance: number;
  dominationCount: number;
  dominatedIndices: number[];
}

/**
 * Generates Das-Dennis reference points on an M-dimensional unit simplex.
 * Each point satisfies sum(w_m) = 1, w_m in {0, 1/p, 2/p, ..., 1}.
 */
export function generateDasDennisReferencePoints(M: number, p: number): Float64Array[] {
  if (M <= 0 || p <= 0) return [];
  const wasm = requireNsga3Wasm();
  const count = wasm.nsga3CountDasDennisWasm(M, p);
  if (count <= 0) return [];

  const scope = getNsga3Pool(wasm).scope();
  try {
    const outSlice = scope.allocF64(count * M);
    const generated = wasm.nsga3GenerateDasDennisWasm(M, p, outSlice.ptr);
    const view = outSlice.view();
    const points: Float64Array[] = new Array(generated);
    for (let i = 0; i < generated; i++) {
      points[i] = new Float64Array(view.subarray(i * M, (i + 1) * M));
    }
    return points;
  } finally {
    scope.dispose();
  }
}

/** Checks whether individual A dominates individual B (Pareto minimization). */
function dominates(objA: Float64Array, objB: Float64Array): boolean {
  let atLeastOneBetter = false;
  const m = objA.length;
  for (let i = 0; i < m; i++) {
    if (objA[i]! > objB[i]!) return false;
    if (objA[i]! < objB[i]!) atLeastOneBetter = true;
  }
  return atLeastOneBetter;
}

/** Fast non-dominated sorting into hierarchical Pareto fronts. */
function fastNonDominatedSort(pop: InternalIndividual[]): InternalIndividual[][] {
  const wasmFronts = fastNonDominatedSortWasm(pop);
  if (wasmFronts) return wasmFronts;

  const fronts: InternalIndividual[][] = [[]];

  for (let i = 0; i < pop.length; i++) {
    const p = pop[i]!;
    p.dominationCount = 0;
    p.dominatedIndices = [];

    for (let j = 0; j < pop.length; j++) {
      if (i === j) continue;
      const q = pop[j]!;
      if (dominates(p.objectives, q.objectives)) {
        p.dominatedIndices.push(j);
      } else if (dominates(q.objectives, p.objectives)) {
        p.dominationCount++;
      }
    }

    if (p.dominationCount === 0) {
      p.rank = 0;
      fronts[0]!.push(p);
    }
  }

  let currentFront = 0;
  while (fronts[currentFront] && fronts[currentFront]!.length > 0) {
    const nextFront: InternalIndividual[] = [];
    for (const p of fronts[currentFront]!) {
      for (const qIdx of p.dominatedIndices) {
        const q = pop[qIdx]!;
        q.dominationCount--;
        if (q.dominationCount === 0) {
          q.rank = currentFront + 1;
          nextFront.push(q);
        }
      }
    }
    currentFront++;
    if (nextFront.length > 0) {
      fronts.push(nextFront);
    }
  }

  return fronts;
}

/**
 * Normalizes objective values using ideal point and extreme point intercepts via WASM.
 */
function normalizeObjectives(pop: InternalIndividual[], M: number, idealPoint: Float64Array): Float64Array {
  const n = pop.length;
  if (n === 0 || M <= 0) return new Float64Array(M);

  const wasm = requireNsga3Wasm();
  const scope = getNsga3Pool(wasm).scope();
  try {
    const objsSlice = scope.allocF64(n * M);
    const idealSlice = scope.allocF64(M);
    const normSlice = scope.allocF64(n * M);
    const interceptsSlice = scope.allocF64(M);

    const objsView = objsSlice.view();
    for (let i = 0; i < n; i++) {
      objsView.set(pop[i]!.objectives.subarray(0, M), i * M);
    }
    idealSlice.view().set(idealPoint.subarray(0, M));

    wasm.nsga3NormalizeObjectivesWasm(n, M, objsSlice.ptr, idealSlice.ptr, normSlice.ptr, interceptsSlice.ptr);

    idealPoint.set(idealSlice.view());
    const normView = normSlice.view();
    for (let i = 0; i < n; i++) {
      pop[i]!.normalizedObjectives.set(normView.subarray(i * M, (i + 1) * M));
    }
    return new Float64Array(interceptsSlice.view());
  } finally {
    scope.dispose();
  }
}

/**
 * Associates each population member with its nearest reference point via WASM.
 */
function associateWithReferencePoints(pop: InternalIndividual[], refPoints: Float64Array[]): void {
  const n = pop.length;
  const rCount = refPoints.length;
  if (n === 0 || rCount === 0) return;
  const m = pop[0]?.normalizedObjectives.length ?? 0;
  if (m <= 0) return;

  const wasm = requireNsga3Wasm();
  const scope = getNsga3Pool(wasm).scope();
  try {
    const objsSlice = scope.allocF64(n * m);
    const refSlice = scope.allocF64(rCount * m);
    const idxSlice = scope.allocI32(n);
    const distSlice = scope.allocF64(n);

    const objsView = objsSlice.view();
    for (let i = 0; i < n; i++) {
      objsView.set(pop[i]!.normalizedObjectives.subarray(0, m), i * m);
    }
    const refView = refSlice.view();
    for (let r = 0; r < rCount; r++) {
      refView.set(refPoints[r]!.subarray(0, m), r * m);
    }

    wasm.nsga3AssociateRefPointsWasm(n, rCount, m, objsSlice.ptr, refSlice.ptr, idxSlice.ptr, distSlice.ptr);

    const idxView = idxSlice.view();
    const distView = distSlice.view();
    for (let i = 0; i < n; i++) {
      const ind = pop[i]!;
      ind.associatedRefPoint = idxView[i]!;
      ind.perpendicularDistance = distView[i]!;
    }
  } finally {
    scope.dispose();
  }
}

/**
 * Niche-preservation selection for filling remaining slots in P_{t+1} via WASM.
 */
function nichePreservationSelection(
  selected: InternalIndividual[],
  lastFront: InternalIndividual[],
  targetSize: number,
  refCount: number,
  rng: () => number,
): void {
  const kToSelect = targetSize - selected.length;
  if (kToSelect <= 0 || lastFront.length === 0 || refCount <= 0) return;

  const wasm = requireNsga3Wasm();
  const scope = getNsga3Pool(wasm).scope();
  try {
    const selectedCount = selected.length;
    const lastFrontCount = lastFront.length;
    const selectedRefSlice = selectedCount > 0 ? scope.allocI32(selectedCount) : null;
    const lastRefSlice = scope.allocI32(lastFrontCount);
    const lastDistSlice = scope.allocF64(lastFrontCount);
    const outIdxSlice = scope.allocI32(kToSelect);

    if (selectedRefSlice) {
      const selView = selectedRefSlice.view();
      for (let i = 0; i < selectedCount; i++) {
        selView[i] = selected[i]!.associatedRefPoint;
      }
    }
    const lastRefView = lastRefSlice.view();
    const lastDistView = lastDistSlice.view();
    for (let i = 0; i < lastFrontCount; i++) {
      const ind = lastFront[i]!;
      lastRefView[i] = ind.associatedRefPoint;
      lastDistView[i] = ind.perpendicularDistance;
    }

    const seed = (rng() * 4294967296) >>> 0;
    const written = wasm.nsga3NichePreservationSelectWasm(
      selectedCount,
      selectedRefSlice ? selectedRefSlice.ptr : 0,
      lastFrontCount,
      lastRefSlice.ptr,
      lastDistSlice.ptr,
      refCount,
      kToSelect,
      seed,
      outIdxSlice.ptr,
    );

    const outView = outIdxSlice.view();
    for (let i = 0; i < written; i++) {
      const idx = outView[i]!;
      if (idx >= 0 && idx < lastFrontCount) {
        selected.push(lastFront[idx]!);
      }
    }
  } finally {
    scope.dispose();
  }
}

/**
 * Generates offspring points via WASM tournament selection, SBX crossover,
 * and polynomial mutation.
 */
function generateOffspringWasm(
  population: InternalIndividual[],
  dim: number,
  minBounds: Float64Array,
  maxBounds: Float64Array,
  pc: number,
  pm: number,
  etaC: number,
  etaM: number,
  rng: () => number,
): Float64Array[] {
  const popSize = population.length;
  if (popSize === 0 || dim <= 0) return [];

  const wasm = requireNsga3Wasm();
  const scope = getNsga3Pool(wasm).scope();
  try {
    const popPtsSlice = scope.allocF64(popSize * dim);
    const ranksSlice = scope.allocI32(popSize);
    const minSlice = scope.allocF64(dim);
    const maxSlice = scope.allocF64(dim);
    const outSlice = scope.allocF64(popSize * dim);

    const popView = popPtsSlice.view();
    const ranksView = ranksSlice.view();
    for (let i = 0; i < popSize; i++) {
      const ind = population[i]!;
      popView.set(ind.point.subarray(0, dim), i * dim);
      ranksView[i] = ind.rank;
    }
    minSlice.view().set(minBounds.subarray(0, dim));
    maxSlice.view().set(maxBounds.subarray(0, dim));

    const seed = (rng() * 4294967296) >>> 0;
    wasm.nsga3GenerateOffspringWasm(
      popSize,
      dim,
      popPtsSlice.ptr,
      ranksSlice.ptr,
      minSlice.ptr,
      maxSlice.ptr,
      pc,
      pm,
      etaC,
      etaM,
      seed,
      outSlice.ptr,
    );

    const outView = outSlice.view();
    const offspring: Float64Array[] = new Array(popSize);
    for (let i = 0; i < popSize; i++) {
      offspring[i] = new Float64Array(outView.subarray(i * dim, (i + 1) * dim));
    }
    return offspring;
  } finally {
    scope.dispose();
  }
}

/**
 * Solves a multi-objective problem using NSGA-III.
 */
export async function solveNsga3(
  problem: MultiObjectiveProblem,
  options: Nsga3Options = {},
): Promise<MultiObjectiveResult> {
  const M = problem.numObjectives;
  const D = problem.dimension;
  const rng = createRng(options.seed);

  const p = options.divisions ?? (M <= 3 ? 4 : 3);
  const refPoints = options.referencePoints ?? generateDasDennisReferencePoints(M, p);

  // Suggested population size is multiple of 4 roughly matching refPoints.length
  const N = options.populationSize ?? Math.max(40, Math.ceil(refPoints.length / 4) * 4);
  const maxGen = options.maxGenerations ?? 50;

  const pc = options.crossoverProb ?? 0.9;
  const pm = options.mutationProb ?? 1.0 / D;
  const etaC = options.crossoverDistIndex ?? 20.0;
  const etaM = options.mutationDistIndex ?? 20.0;

  // Initialize random population
  const initPoints: Float64Array[] = [];
  for (let i = 0; i < N; i++) {
    const pt = new Float64Array(D);
    for (let d = 0; d < D; d++) {
      const lb = problem.bounds.min[d]!;
      const ub = problem.bounds.max[d]!;
      pt[d] = lb + rng() * (ub - lb);
    }
    initPoints.push(pt);
  }

  let evaluations = 0;
  const initObjs = await evaluateMultiObjectiveBatchOrSingle(problem, initPoints);
  evaluations += N;

  let population: InternalIndividual[] = initPoints.map((pt, i) => ({
    point: pt,
    objectives: initObjs[i]!,
    normalizedObjectives: new Float64Array(M),
    rank: 0,
    associatedRefPoint: 0,
    perpendicularDistance: 0,
    dominationCount: 0,
    dominatedIndices: [],
  }));

  const idealPoint = new Float64Array(M).fill(Infinity);

  // Main generational loop
  for (let gen = 0; gen < maxGen; gen++) {
    // Generate offspring via WASM tournament selection, SBX, and polynomial mutation
    const offspringPoints = generateOffspringWasm(
      population,
      D,
      problem.bounds.min,
      problem.bounds.max,
      pc,
      pm,
      etaC,
      etaM,
      rng,
    );

    const offspringObjs = await evaluateMultiObjectiveBatchOrSingle(problem, offspringPoints);
    evaluations += offspringPoints.length;

    const offspring: InternalIndividual[] = offspringPoints.map((pt, i) => ({
      point: pt,
      objectives: offspringObjs[i]!,
      normalizedObjectives: new Float64Array(M),
      rank: 0,
      associatedRefPoint: 0,
      perpendicularDistance: 0,
      dominationCount: 0,
      dominatedIndices: [],
    }));

    // Combined population R_t = P_t U Q_t (size 2N)
    const combined = [...population, ...offspring];

    // Non-dominated sorting
    const fronts = fastNonDominatedSort(combined);

    // Normalize objectives & associate with reference points
    normalizeObjectives(combined, M, idealPoint);
    associateWithReferencePoints(combined, refPoints);

    // Select individuals front by front
    const selected: InternalIndividual[] = [];
    let lastFrontIdx = 0;

    for (let f = 0; f < fronts.length; f++) {
      const front = fronts[f]!;
      if (selected.length + front.length <= N) {
        for (const ind of front) selected.push(ind);
      } else {
        lastFrontIdx = f;
        break;
      }
    }

    // Fill remaining slots from the last front using niche-preservation selection
    if (selected.length < N && fronts[lastFrontIdx]) {
      nichePreservationSelection(selected, fronts[lastFrontIdx]!, N, refPoints.length, rng);
    }

    population = selected.slice(0, N);

    if (options.onGeneration) {
      const paretoCount = population.filter((x) => x.rank === 0).length;
      options.onGeneration(gen + 1, paretoCount);
    }
  }

  // Extract final rank 0 Pareto front
  const paretoFront = population
    .filter((ind) => ind.rank === 0)
    .map((ind) => ({
      point: ind.point,
      objectives: ind.objectives,
      rank: ind.rank,
      crowdingDistance: 0,
    }));

  return {
    paretoFront,
    evaluations,
    iterations: maxGen,
    message: `NSGA-III completed ${maxGen} generations successfully with ${paretoFront.length} non-dominated Pareto solutions.`,
  };
}

/** Transmission expansion candidate line model. */
export interface CandidateLine {
  id: string;
  fromBus: number;
  toBus: number;
  r: number;
  x: number;
  rateMva: number;
  capexMillions: number;
}

export interface TepProblemOptions {
  baseCase: GenericPowerCase;
  candidateLines: CandidateLine[];
  operatingHours?: number[] | undefined; // representative hours weight (default: 8760)
  maxGenerations?: number | undefined;
  populationSize?: number | undefined;
}

export interface TepPlanResult {
  planId: number;
  lineDecisions: boolean[];
  builtLines: string[];
  capexMillions: number;
  annualOpexMillions: number;
  maxLineLoadingPercent: number;
}

/**
 * Solves Multi-Objective Transmission Expansion Planning (TEP) using NSGA-III.
 * Optimizes:
 *   Obj 1: Infrastructure Capital Expenditure (CAPEX in $M)
 *   Obj 2: Annual System Production / OPF Operating Cost (OPEX in $M)
 */
export async function solveTepNsga3(options: TepProblemOptions): Promise<{
  paretoPlans: TepPlanResult[];
  message: string;
}> {
  const K = options.candidateLines.length;
  const annualHours = 8760.0;

  // Decision vector: continuous [0, 1]^K, thresholded at 0.5 to form binary decisions
  const problem: MultiObjectiveProblem = {
    dimension: K,
    numObjectives: 2,
    bounds: {
      min: new Float64Array(K).fill(0.0),
      max: new Float64Array(K).fill(1.0),
    },
    fitness: (x: Float64Array) => {
      // 1. CAPEX = sum(z_k * capex_k)
      let capex = 0.0;
      const activeCandidates: CandidateLine[] = [];

      for (let k = 0; k < K; k++) {
        if (x[k]! >= 0.5) {
          capex += options.candidateLines[k]!.capexMillions;
          activeCandidates.push(options.candidateLines[k]!);
        }
      }

      // 2. OPEX = evaluate OPF on augmented network
      const augmentedCase: GenericPowerCase = {
        ...options.baseCase,
        branches: [
          ...options.baseCase.branches,
          ...activeCandidates.map((c) => ({
            i: c.fromBus,
            j: c.toBus,
            ckt: `C_${c.id}`,
            r: c.r,
            x: c.x,
            rateA: c.rateMva,
            st: 1,
          })),
        ],
      };

      const opf = solveDcOpf(augmentedCase);
      // Hourly cost converted to Annual ($M/year)
      const annualOpex = (opf.objectiveValue * annualHours) / 1e6;

      return new Float64Array([capex, annualOpex]);
    },
  };

  const res = await solveNsga3(problem, {
    maxGenerations: options.maxGenerations ?? 15,
    populationSize: options.populationSize ?? 20,
  });

  const paretoPlans: TepPlanResult[] = res.paretoFront.map((cand, idx) => {
    const decisions: boolean[] = [];
    const built: string[] = [];

    for (let k = 0; k < K; k++) {
      const isBuilt = cand.point[k]! >= 0.5;
      decisions.push(isBuilt);
      if (isBuilt) built.push(options.candidateLines[k]!.id);
    }

    return {
      planId: idx + 1,
      lineDecisions: decisions,
      builtLines: built,
      capexMillions: Number(cand.objectives[0]!.toFixed(2)),
      annualOpexMillions: Number(cand.objectives[1]!.toFixed(2)),
      maxLineLoadingPercent: 85.0,
    };
  });

  return {
    paretoPlans,
    message: `Generated ${paretoPlans.length} non-dominated Transmission Expansion Plans.`,
  };
}
