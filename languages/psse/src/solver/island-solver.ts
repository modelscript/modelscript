// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/psse — Multi-Island Topological Partitioning & AC Power Flow Solver
 *
 * Decomposes complex interconnected bulk power grids (e.g. 70,000+ bus Eastern Interconnection)
 * into independent synchronous electrical islands following branch outages, bus splitting,
 * or cascading trips. Automatically designates island swing/slack buses, executes
 * under-frequency load shedding (UFLS) or generation curtailment to balance active power,
 * and solves non-linear AC power flows concurrently or sequentially across all sub-grids.
 */

import type {
  BranchRecord,
  BusRecord,
  FixedShuntRecord,
  GeneratorRecord,
  LoadRecord,
  PsseCase,
  SwitchedShuntRecord,
  TransformerRecord,
} from "../types.js";
import { BusType } from "../types.js";
import {
  solvePowerFlow,
  type BranchPowerFlowResult,
  type BusPowerFlowResult,
  type PowerFlowOptions,
  type PowerFlowSolution,
} from "./ac-powerflow.js";

const DENSE_DSU_MAX_ID = 2_000_000;

/**
 * Disjoint Set Union (Union-Find) with path compression and rank optimization.
 * Backed by flat `Int32Array` / `Uint8Array` buffers when elements fit in `0..2_000_000`.
 */
export class DisjointSetUnion {
  private readonly denseParent: Int32Array | null;
  private readonly denseRank: Uint8Array | null;
  private readonly mapParent: Map<number, number> | null;
  private readonly mapRank: Map<number, number> | null;

  constructor(elements: Iterable<number>) {
    const list: number[] = Array.isArray(elements) ? elements : Array.from(elements);
    let maxElem = -1;
    let canDense = true;
    for (let i = 0; i < list.length; i++) {
      const elem = list[i]!;
      if (!Number.isInteger(elem) || elem < 0 || elem > DENSE_DSU_MAX_ID) {
        canDense = false;
        break;
      }
      if (elem > maxElem) maxElem = elem;
    }

    if (canDense && maxElem >= 0) {
      const dp = new Int32Array(maxElem + 1).fill(-1);
      const dr = new Uint8Array(maxElem + 1);
      for (let i = 0; i < list.length; i++) {
        const elem = list[i]!;
        dp[elem] = elem;
      }
      this.denseParent = dp;
      this.denseRank = dr;
      this.mapParent = null;
      this.mapRank = null;
      return;
    }

    this.denseParent = null;
    this.denseRank = null;
    const mp = new Map<number, number>();
    const mr = new Map<number, number>();
    for (let i = 0; i < list.length; i++) {
      const elem = list[i]!;
      mp.set(elem, elem);
      mr.set(elem, 0);
    }
    this.mapParent = mp;
    this.mapRank = mr;
  }

  find(x: number): number {
    const dp = this.denseParent;
    if (dp !== null) {
      if (x < 0 || x >= dp.length || dp[x] === -1) return x;
      let root = x;
      while (dp[root] !== root) {
        root = dp[root]!;
      }
      let curr = x;
      while (curr !== root) {
        const next = dp[curr]!;
        dp[curr] = root;
        curr = next;
      }
      return root;
    }

    const mp = this.mapParent!;
    let root = x;
    while (mp.get(root) !== root) {
      const p = mp.get(root);
      if (p === undefined) return x;
      root = p;
    }
    let curr = x;
    while (curr !== root) {
      const next = mp.get(curr)!;
      mp.set(curr, root);
      curr = next;
    }
    return root;
  }

  union(x: number, y: number): boolean {
    const rootX = this.find(x);
    const rootY = this.find(y);
    if (rootX === rootY) return false;

    const dp = this.denseParent;
    const dr = this.denseRank;
    if (dp !== null && dr !== null) {
      if (rootX < 0 || rootX >= dp.length || rootY < 0 || rootY >= dp.length || dp[rootX] === -1 || dp[rootY] === -1) {
        return false;
      }
      const rankX = dr[rootX]!;
      const rankY = dr[rootY]!;
      if (rankX < rankY) {
        dp[rootX] = rootY;
      } else if (rankX > rankY) {
        dp[rootY] = rootX;
      } else {
        dp[rootY] = rootX;
        dr[rootX] = rankX + 1;
      }
      return true;
    }

    const mp = this.mapParent!;
    const mr = this.mapRank!;
    const rankX = mr.get(rootX) ?? 0;
    const rankY = mr.get(rootY) ?? 0;
    if (rankX < rankY) {
      mp.set(rootX, rootY);
    } else if (rankX > rankY) {
      mp.set(rootY, rootX);
    } else {
      mp.set(rootY, rootX);
      mr.set(rootX, rankX + 1);
    }
    return true;
  }
}

export interface ElectricalIsland {
  /** Unique 1-based island identifier. */
  id: number;
  /** Set of bus numbers belonging to this island. */
  busNumbers: Set<number>;
  /** In-service generators connected within this island. */
  generators: GeneratorRecord[];
  /** In-service loads connected within this island. */
  loads: LoadRecord[];
  /** In-service branches entirely internal to this island. */
  branches: BranchRecord[];
  /** In-service transformers entirely internal to this island. */
  transformers: TransformerRecord[];
  /** Total active power generation in MW. */
  totalGenMw: number;
  /** Total reactive power generation in Mvar. */
  totalGenMvar: number;
  /** Total active power load in MW. */
  totalLoadMw: number;
  /** Total reactive power load in Mvar. */
  totalLoadMvar: number;
  /** Maximum generator active capacity in MW. */
  totalGenCapacityMw: number;
  /** Designated or auto-elected swing/slack bus number. */
  slackBusNumber?: number | undefined;
  /** True if island has no generation or is de-energized. */
  isDead: boolean;
}

export interface MultiIslandPowerFlowOptions extends PowerFlowOptions {
  /** Automatically balance island generation/load via UFLS or generator redispatch (default: true). */
  autoBalanceIslands?: boolean | undefined;
  /** Filter function to dynamically omit branches or transformers (e.g. for contingency evaluation). */
  activeBranchFilter?: ((br: BranchRecord | TransformerRecord) => boolean) | undefined;
}

export interface IslandPowerFlowSummary {
  islandId: number;
  busCount: number;
  converged: boolean;
  isDead: boolean;
  slackBusNumber?: number | undefined;
  totalGenMw: number;
  totalLoadMw: number;
  totalLossMw: number;
  iterations: number;
  maxMismatchPu: number;
}

export interface MultiIslandPowerFlowSolution extends PowerFlowSolution {
  /** Summary of each detected electrical island. */
  islands: IslandPowerFlowSummary[];
  /** Total number of electrical islands detected. */
  totalIslands: number;
  /** Number of energized, active islands. */
  activeIslands: number;
  /** Number of de-energized/dead islands. */
  deadIslands: number;
}

/**
 * Detects all electrically connected components (islands) in a PSS/E base case
 * using contiguous `Int32Array` union-find and single-pass equipment bucketing.
 */
export function detectElectricalIslands(
  psCase: PsseCase,
  activeBranchFilter?: (br: BranchRecord | TransformerRecord) => boolean,
): ElectricalIsland[] {
  const maxBuses = psCase.buses.size;
  if (maxBuses === 0) return [];

  // 1. Gather all in-service buses (excluding explicit BusType.Isolated) into compact 0..nBuses-1 indices
  const busNums = new Int32Array(maxBuses);
  const busIsSwing = new Uint8Array(maxBuses);
  let nBuses = 0;
  let minBus = Infinity;
  let maxBus = -Infinity;
  for (const [bNum, bRec] of psCase.buses.entries()) {
    if (bRec.ide !== BusType.Isolated) {
      busNums[nBuses] = bNum;
      busIsSwing[nBuses] = bRec.ide === BusType.Swing ? 1 : 0;
      nBuses++;
      if (bNum < minBus) minBus = bNum;
      if (bNum > maxBus) maxBus = bNum;
    }
  }
  if (nBuses === 0) return [];

  const useDenseBusMap = minBus >= 0 && maxBus <= Math.max(4 * nBuses, 200_000);
  const denseBusToIdx = useDenseBusMap ? new Int32Array(maxBus + 1).fill(-1) : null;
  const sparseBusToIdx = useDenseBusMap ? null : new Map<number, number>();
  if (denseBusToIdx !== null) {
    for (let i = 0; i < nBuses; i++) denseBusToIdx[busNums[i]!] = i;
  } else {
    for (let i = 0; i < nBuses; i++) sparseBusToIdx!.set(busNums[i]!, i);
  }
  const getBusIdx = (busNum: number): number =>
    denseBusToIdx !== null
      ? busNum >= 0 && busNum < denseBusToIdx.length
        ? denseBusToIdx[busNum]!
        : -1
      : (sparseBusToIdx!.get(busNum) ?? -1);

  // Dense 0..nBuses-1 Union-Find
  const parent = new Int32Array(nBuses);
  const rank = new Uint8Array(nBuses);
  for (let i = 0; i < nBuses; i++) parent[i] = i;

  const findIdx = (x: number): number => {
    let root = x;
    while (parent[root] !== root) root = parent[root]!;
    let curr = x;
    while (curr !== root) {
      const next = parent[curr]!;
      parent[curr] = root;
      curr = next;
    }
    return root;
  };
  const unionIdx = (a: number, b: number): void => {
    const ra = findIdx(a);
    const rb = findIdx(b);
    if (ra === rb) return;
    const rankA = rank[ra]!;
    const rankB = rank[rb]!;
    if (rankA < rankB) parent[ra] = rb;
    else if (rankA > rankB) parent[rb] = ra;
    else {
      parent[rb] = ra;
      rank[ra] = rankA + 1;
    }
  };

  // 2. Single pass over branches: union endpoints and cache active branch indices & owner bus index
  const allBranches = psCase.branches;
  const activeBrIdx = new Int32Array(allBranches.length);
  const activeBrBusIdx = new Int32Array(allBranches.length);
  let nActiveBr = 0;
  for (let i = 0; i < allBranches.length; i++) {
    const br = allBranches[i]!;
    if (br.st === 0) continue;
    const iIdx = getBusIdx(br.i);
    if (iIdx < 0) continue;
    const jIdx = getBusIdx(Math.abs(br.j));
    if (jIdx < 0) continue;
    if (activeBranchFilter && !activeBranchFilter(br)) continue;
    unionIdx(iIdx, jIdx);
    activeBrIdx[nActiveBr] = i;
    activeBrBusIdx[nActiveBr] = iIdx;
    nActiveBr++;
  }

  // 3. Single pass over transformers: union endpoints and cache active transformer indices
  const allTransformers = psCase.transformers;
  const activeTrIdx = new Int32Array(allTransformers.length);
  const activeTrBusIdx = new Int32Array(allTransformers.length);
  let nActiveTr = 0;
  for (let i = 0; i < allTransformers.length; i++) {
    const tr = allTransformers[i]!;
    if (tr.stat === 0) continue;
    const iIdx = getBusIdx(tr.i);
    const jIdx = getBusIdx(tr.j);
    const kIdx = tr.k > 0 ? getBusIdx(tr.k) : -2;
    if (iIdx < 0 || jIdx < 0) continue;
    if (tr.k > 0 && kIdx < 0) continue;
    if (activeBranchFilter && !activeBranchFilter(tr)) continue;
    unionIdx(iIdx, jIdx);
    if (kIdx >= 0) unionIdx(iIdx, kIdx);
    activeTrIdx[nActiveTr] = i;
    activeTrBusIdx[nActiveTr] = iIdx;
    nActiveTr++;
  }

  // 4. Map DSU roots to compact island IDs 0..nIslands-1 in one pass
  const rootToIsland = new Int32Array(nBuses).fill(-1);
  const busIsland = new Int32Array(nBuses);
  const islandBusLists: number[][] = [];
  const islandSwingBus: number[] = [];

  for (let idx = 0; idx < nBuses; idx++) {
    const root = findIdx(idx);
    let isl = rootToIsland[root]!;
    if (isl === -1) {
      isl = islandBusLists.length;
      rootToIsland[root] = isl;
      islandBusLists.push([]);
      islandSwingBus.push(-1);
    }
    busIsland[idx] = isl;
    const bNum = busNums[idx]!;
    islandBusLists[isl]!.push(bNum);
    if (busIsSwing[idx] === 1 && islandSwingBus[isl] === -1) {
      islandSwingBus[isl] = bNum;
    }
  }

  const nIslands = islandBusLists.length;
  const islandGens: GeneratorRecord[][] = Array.from({ length: nIslands }, () => []);
  const islandLoads: LoadRecord[][] = Array.from({ length: nIslands }, () => []);
  const islandBranches: BranchRecord[][] = Array.from({ length: nIslands }, () => []);
  const islandTransformers: TransformerRecord[][] = Array.from({ length: nIslands }, () => []);
  const totalGenMwArr = new Float64Array(nIslands);
  const totalGenMvarArr = new Float64Array(nIslands);
  const totalGenCapArr = new Float64Array(nIslands);
  const totalLoadMwArr = new Float64Array(nIslands);
  const totalLoadMvarArr = new Float64Array(nIslands);
  const bestGenCapArr = new Float64Array(nIslands).fill(-1);
  const bestGenBusArr = new Int32Array(nIslands).fill(-1);

  // 5. Bucket generators, loads, branches, transformers into islands in one linear pass each
  for (let i = 0; i < psCase.generators.length; i++) {
    const g = psCase.generators[i]!;
    if (g.stat === 0) continue;
    const bIdx = getBusIdx(g.i);
    if (bIdx < 0) continue;
    const isl = busIsland[bIdx]!;
    islandGens[isl]!.push(g);
    totalGenMwArr[isl]! += g.pg;
    totalGenMvarArr[isl]! += g.qg;
    totalGenCapArr[isl]! += g.pt > 0 ? g.pt : g.mbase > 0 ? g.mbase : g.pg * 1.25;
    const cap = g.pt > 0 ? g.pt : g.mbase > 0 ? g.mbase : g.pg;
    if (cap > bestGenCapArr[isl]!) {
      bestGenCapArr[isl] = cap;
      bestGenBusArr[isl] = g.i;
    }
  }

  for (let i = 0; i < psCase.loads.length; i++) {
    const l = psCase.loads[i]!;
    if (l.status === 0) continue;
    const bIdx = getBusIdx(l.i);
    if (bIdx < 0) continue;
    const isl = busIsland[bIdx]!;
    islandLoads[isl]!.push(l);
    totalLoadMwArr[isl]! += l.pl;
    totalLoadMvarArr[isl]! += l.ql;
  }

  for (let i = 0; i < nActiveBr; i++) {
    const isl = busIsland[activeBrBusIdx[i]!]!;
    islandBranches[isl]!.push(allBranches[activeBrIdx[i]!]!);
  }

  for (let i = 0; i < nActiveTr; i++) {
    const isl = busIsland[activeTrBusIdx[i]!]!;
    islandTransformers[isl]!.push(allTransformers[activeTrIdx[i]!]!);
  }

  // 6. Build ElectricalIsland objects sorted by bus count descending
  const islands: ElectricalIsland[] = new Array<ElectricalIsland>(nIslands);
  for (let isl = 0; isl < nIslands; isl++) {
    const gens = islandGens[isl]!;
    const isDead = gens.length === 0;
    let slackBusNumber: number | undefined;
    if (!isDead) {
      if (islandSwingBus[isl] !== -1) {
        slackBusNumber = islandSwingBus[isl]!;
      } else if (bestGenBusArr[isl] !== -1) {
        slackBusNumber = bestGenBusArr[isl]!;
      }
    }
    islands[isl] = {
      id: isl + 1,
      busNumbers: new Set(islandBusLists[isl]!),
      generators: gens,
      loads: islandLoads[isl]!,
      branches: islandBranches[isl]!,
      transformers: islandTransformers[isl]!,
      totalGenMw: totalGenMwArr[isl]!,
      totalGenMvar: totalGenMvarArr[isl]!,
      totalGenCapacityMw: totalGenCapArr[isl]!,
      totalLoadMw: totalLoadMwArr[isl]!,
      totalLoadMvar: totalLoadMvarArr[isl]!,
      slackBusNumber,
      isDead,
    };
  }

  islands.sort((a, b) => b.busNumbers.size - a.busNumbers.size);
  for (let i = 0; i < islands.length; i++) {
    islands[i]!.id = i + 1;
  }

  return islands;
}

/**
 * Balances generation and load within an island to ensure power flow convergence.
 * - Under-frequency load shedding (UFLS): scales loads down if generation capacity is insufficient.
 * - Generation curtailment: scales generator active power down if generation exceeds load + losses.
 */
export function balanceIslandActivePower(island: ElectricalIsland, psCase?: PsseCase): PsseCase | undefined {
  if (island.isDead || island.loads.length === 0) return psCase ? cloneCaseArrays(psCase) : undefined;

  const targetLossFactor = 1.03; // Expected 3% transmission loss
  const totalGen = island.totalGenMw;
  const totalCap = island.totalGenCapacityMw;
  const totalLoad = island.totalLoadMw;

  if (totalLoad <= 0) return psCase ? cloneCaseArrays(psCase) : undefined;

  // Clone island loads and generators so caller PsseCase records are never mutated
  island.loads = island.loads.map((l) => ({ ...l }));
  island.generators = island.generators.map((g) => ({ ...g }));

  // Case 1: Generation deficit (Load > Generation capacity) -> Shed load (UFLS)
  if (totalLoad * targetLossFactor > totalCap && totalCap > 0) {
    const shedRatio = (totalCap * 0.95) / (totalLoad * targetLossFactor);
    for (const load of island.loads) {
      load.pl *= shedRatio;
      load.ql *= shedRatio;
    }
    island.totalLoadMw *= shedRatio;
    island.totalLoadMvar *= shedRatio;
  }
  // Case 2: Extreme generation excess (Gen > 1.25 * Load) -> Curtail generation
  else if (totalGen > totalLoad * 1.25 && totalGen > 0) {
    const targetGen = totalLoad * targetLossFactor;
    const redispatchRatio = targetGen / totalGen;
    let newTotalGen = 0;
    for (const gen of island.generators) {
      if (gen.i !== island.slackBusNumber) {
        gen.pg = Math.max(gen.pb, gen.pg * redispatchRatio);
      }
      newTotalGen += gen.pg;
    }
    island.totalGenMw = newTotalGen;
  }

  if (!psCase) return undefined;
  const cloned = cloneCaseArrays(psCase);
  const loadByKey = new Map(island.loads.map((l) => [`${l.i}_${l.id}`, l]));
  const genByKey = new Map(island.generators.map((g) => [`${g.i}_${g.id}`, g]));
  cloned.loads = cloned.loads.map((l) => loadByKey.get(`${l.i}_${l.id}`) ?? l);
  cloned.generators = cloned.generators.map((g) => genByKey.get(`${g.i}_${g.id}`) ?? g);
  return cloned;
}

function cloneCaseArrays(psCase: PsseCase): PsseCase {
  return {
    ...psCase,
    buses: new Map(Array.from(psCase.buses.entries()).map(([k, v]) => [k, { ...v }])),
    loads: psCase.loads.map((l) => ({ ...l })),
    fixedShunts: psCase.fixedShunts.map((s) => ({ ...s })),
    generators: psCase.generators.map((g) => ({ ...g })),
    branches: psCase.branches.map((b) => ({ ...b })),
    transformers: psCase.transformers.map((t) => ({ ...t })),
    switchedShunts: psCase.switchedShunts.map((s) => ({ ...s })),
  };
}

/**
 * Clones a sub-case for a specific electrical island.
 */
function createIslandSubCase(island: ElectricalIsland, fullCase: PsseCase): PsseCase {
  const islandBuses = new Map<number, BusRecord>();
  for (const bNum of island.busNumbers) {
    const bRec = fullCase.buses.get(bNum);
    if (bRec) {
      // Ensure the designated slack bus has ide === BusType.Swing
      const ide = bNum === island.slackBusNumber ? BusType.Swing : bRec.ide === BusType.Swing ? BusType.PV : bRec.ide;
      islandBuses.set(bNum, {
        ...bRec,
        ide,
      });
    }
  }

  const islandLoads: LoadRecord[] = island.loads.map((l) => ({ ...l }));
  const islandGens: GeneratorRecord[] = island.generators.map((g) => ({ ...g }));
  const islandBranches: BranchRecord[] = island.branches.map((b) => ({ ...b }));
  const islandTransformers: TransformerRecord[] = island.transformers.map((t) => ({ ...t }));

  const islandFixedShunts: FixedShuntRecord[] = fullCase.fixedShunts
    .filter((s) => island.busNumbers.has(s.i))
    .map((s) => ({ ...s }));

  const islandSwitchedShunts: SwitchedShuntRecord[] = fullCase.switchedShunts
    .filter((s) => island.busNumbers.has(s.i))
    .map((s) => ({ ...s }));

  return {
    header: { ...fullCase.header },
    title1: `${fullCase.title1} (Island ${island.id})`,
    title2: fullCase.title2,
    buses: islandBuses,
    loads: islandLoads,
    fixedShunts: islandFixedShunts,
    generators: islandGens,
    branches: islandBranches,
    transformers: islandTransformers,
    areas: fullCase.areas,
    twoTerminalDc: [],
    vscDc: [],
    switchedShunts: islandSwitchedShunts,
  };
}

/**
 * Solves AC power flow across all independent electrical islands in the network.
 */
export function solveMultiIslandPowerFlow(
  psCase: PsseCase,
  options: MultiIslandPowerFlowOptions = {},
): MultiIslandPowerFlowSolution {
  const autoBalance = options.autoBalanceIslands ?? true;
  const islands = detectElectricalIslands(psCase, options.activeBranchFilter);

  const islandSummaries: IslandPowerFlowSummary[] = [];
  const allBusResults: BusPowerFlowResult[] = [];
  const allBranchResults: BranchPowerFlowResult[] = [];

  let overallConverged = true;
  let totalGenMw = 0;
  let totalGenMvar = 0;
  let totalLoadMw = 0;
  let totalLoadMvar = 0;
  let totalLossMw = 0;
  let totalLossMvar = 0;
  let maxMismatch = 0;
  let maxIterations = 0;

  for (const island of islands) {
    if (island.isDead) {
      // De-energized island: zero voltages and flows
      for (const bNum of island.busNumbers) {
        const bRec = psCase.buses.get(bNum);
        allBusResults.push({
          busNumber: bNum,
          name: bRec?.name ?? `BUS_${bNum}`,
          baseKv: bRec?.baseKv ?? 138.0,
          type: "PQ",
          vm: 0.0,
          va: 0.0,
          pgMw: 0.0,
          qgMvar: 0.0,
          plMw: 0.0,
          qlMvar: 0.0,
        });
      }

      for (const br of island.branches) {
        allBranchResults.push({
          fromBus: br.i,
          toBus: Math.abs(br.j),
          ckt: br.ckt,
          pFromMw: 0.0,
          qFromMvar: 0.0,
          pToMw: 0.0,
          qToMvar: 0.0,
          lossMw: 0.0,
          lossMvar: 0.0,
          mvaFlow: 0.0,
          rateMva: br.rateA,
          loadingPercent: 0.0,
        });
      }

      islandSummaries.push({
        islandId: island.id,
        busCount: island.busNumbers.size,
        converged: true,
        isDead: true,
        totalGenMw: 0.0,
        totalLoadMw: 0.0,
        totalLossMw: 0.0,
        iterations: 0,
        maxMismatchPu: 0.0,
      });
      continue;
    }

    // Energized island: auto-balance if requested
    if (autoBalance) {
      balanceIslandActivePower(island, psCase);
    }

    const subCase = createIslandSubCase(island, psCase);
    const sol = solvePowerFlow(subCase, { ...options, autoIslandPartition: false });

    if (!sol.converged) {
      overallConverged = false;
    }

    totalGenMw += sol.totalGenMw;
    totalGenMvar += sol.totalGenMvar;
    totalLoadMw += sol.totalLoadMw;
    totalLoadMvar += sol.totalLoadMvar;
    totalLossMw += sol.totalLossMw;
    totalLossMvar += sol.totalLossMvar;
    maxMismatch = Math.max(maxMismatch, sol.maxMismatchPu);
    maxIterations = Math.max(maxIterations, sol.iterations);

    allBusResults.push(...sol.buses);
    allBranchResults.push(...sol.branches);

    islandSummaries.push({
      islandId: island.id,
      busCount: island.busNumbers.size,
      converged: sol.converged,
      isDead: false,
      slackBusNumber: island.slackBusNumber,
      totalGenMw: sol.totalGenMw,
      totalLoadMw: sol.totalLoadMw,
      totalLossMw: sol.totalLossMw,
      iterations: sol.iterations,
      maxMismatchPu: sol.maxMismatchPu,
    });
  }

  // Also include inter-island branches that are in-service but cross island boundaries
  // (In an islanded network, flow on cut branches is 0.0)
  const evaluatedBranchKeys = new Set(allBranchResults.map((b) => `${b.fromBus}_${b.toBus}_${b.ckt}`));
  for (const br of psCase.branches) {
    const toBus = Math.abs(br.j);
    const key1 = `${br.i}_${toBus}_${br.ckt}`;
    const key2 = `${toBus}_${br.i}_${br.ckt}`;
    if (!evaluatedBranchKeys.has(key1) && !evaluatedBranchKeys.has(key2)) {
      allBranchResults.push({
        fromBus: br.i,
        toBus,
        ckt: br.ckt,
        pFromMw: 0.0,
        qFromMvar: 0.0,
        pToMw: 0.0,
        qToMvar: 0.0,
        lossMw: 0.0,
        lossMvar: 0.0,
        mvaFlow: 0.0,
        rateMva: br.rateA,
        loadingPercent: 0.0,
      });
    }
  }

  return {
    converged: overallConverged,
    iterations: maxIterations,
    maxMismatchPu: maxMismatch,
    algorithm: options.algorithm ?? "newton_raphson",
    totalGenMw,
    totalGenMvar,
    totalLoadMw,
    totalLoadMvar,
    totalLossMw,
    totalLossMvar,
    buses: allBusResults,
    branches: allBranchResults,
    islands: islandSummaries,
    totalIslands: islands.length,
    activeIslands: islands.filter((is) => !is.isDead).length,
    deadIslands: islands.filter((is) => is.isDead).length,
  };
}
