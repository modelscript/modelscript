// SPDX-License-Identifier: AGPL-3.0-or-later

import { RTL_BENCHMARKS, getRtlBenchmark, type RtlBenchmarkSpec } from "./benchmarks.js";
import {
  ChipDesignEnv,
  type ChipAction,
  type ChipObservation,
  type ChipOracleHook,
  type ChipPlacerMode,
  type ChipPpaMetrics,
  type ChipRewardBreakdown,
  type ChipTechProfile,
  type ChipTimingSummary,
} from "./env.js";

export type DatasetSplit = "train" | "val" | "test";
export type DatasetPolicy = "random" | "heuristic-greedy" | "mixed";

export interface DatasetGenerationOptions {
  /** Benchmarks (IDs or specs) to sample episodes across (defaults to all 10 built-in RTL benchmarks). */
  benchmarks?: readonly (string | RtlBenchmarkSpec)[] | undefined;
  /** Number of RL episodes to generate (default: 10). */
  episodes?: number | undefined;
  /** Steps per episode (default: 6). */
  stepsPerEpisode?: number | undefined;
  /** Deterministic PRNG seed (default: 42). */
  seed?: number | undefined;
  /** PDK identifiers to cycle/sample across episodes (default: ["cleanroom-180"]). */
  pdkIds?: readonly string[] | undefined;
  /** Spatial congestion/DRC/thermal grid resolution (default: 16). */
  gridResolution?: number | undefined;
  /** Dataset split ratios (default: { train: 0.8, val: 0.1, test: 0.1 }). */
  splitRatios?: { train: number; val: number; test: number } | undefined;
  /** Action sampling policy (default: "mixed"). */
  policy?: DatasetPolicy | undefined;
  /** Verify COI SAT LEC on reset (default: true). */
  verifyLec?: boolean | undefined;
  /** Include initial step-0 reset observation record in addition to transition steps (default: false). */
  includeInitialStep?: boolean | undefined;
  /** Serialize full graph/placement/grid float arrays into each JSONL record (default: true). */
  includeArraysInJsonl?: boolean | undefined;
  /** Optional filesystem path to write generated JSONL (Node.js only). */
  outputPath?: string | undefined;
  /** Optional external Magic/KLayout/Netgen/OpenSTA oracle hook (sync or async via `generateTrainingDatasetAsync`). */
  oracleHook?: ChipOracleHook | undefined;
}

export interface TrainingTrajectoryRecord {
  episodeId: number;
  step: number;
  split: DatasetSplit;
  benchmarkId: string;
  architecture: string;
  pdkId: string;
  trackId: string;
  cornerId: string;
  action: ChipAction;
  reward: number;
  rewardBreakdown: ChipRewardBreakdown;
  done: boolean;
  graph: {
    numNodes: number;
    numEdges: number;
    nodeFeatureShape: [number, number];
    nodeFeatures?: number[] | undefined;
    edgeIndexShape: [2, number];
    edgeIndex?: number[] | undefined;
    cellNames: string[];
  };
  placement: {
    shape: [number, 4];
    matrix?: number[] | undefined;
  };
  grid: {
    resolution: number;
    congestionHeatmap?: number[] | undefined;
    drcHeatmap?: number[] | undefined;
    thermalHeatmap?: number[] | undefined;
  };
  timing: ChipTimingSummary;
  ppa: ChipPpaMetrics;
  drc: {
    errors: number;
    fallbackNets: number;
    shortCount: number;
  };
  lvs: {
    equivalent: boolean;
    lecEquivalent: boolean | null;
  };
  executionMode: string;
}

export interface DatasetSummaryStats {
  seed: number;
  totalEpisodes: number;
  totalSteps: number;
  totalRecords: number;
  splits: Record<DatasetSplit, number>;
  episodeSplits: Record<DatasetSplit, number>;
  benchmarksUsed: string[];
  pdksUsed: string[];
  signoffCleanRate: number;
  meanReward: number;
  minReward: number;
  maxReward: number;
  antiHackingMaskedCount: number;
}

export interface DatasetThroughputMetrics {
  elapsedMs: number;
  stepsPerSec: number;
  episodesPerSec: number;
  recordsPerSec: number;
}

export interface DatasetGenerationResult {
  jsonl: string;
  records: TrainingTrajectoryRecord[];
  outputPath?: string | undefined;
  summary: DatasetSummaryStats;
  throughput: DatasetThroughputMetrics;
}

class SeededPrng {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0 || 0x6d2b79f5;
  }

  /** Mulberry32 deterministic PRNG returning [0, 1). */
  public next(): number {
    let t = (this.state = (this.state + 0x6d2b79f5) >>> 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  public nextInt(minInclusive: number, maxExclusive: number): number {
    if (maxExclusive <= minInclusive) return minInclusive;
    return minInclusive + Math.floor(this.next() * (maxExclusive - minInclusive));
  }

  public pick<T>(items: readonly T[]): T {
    return items[this.nextInt(0, items.length)]!;
  }
}

function nowMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
}

function roundArray(arr: Float32Array, decimals = 4): number[] {
  const scale = 10 ** decimals;
  const out = new Array<number>(arr.length);
  for (let i = 0; i < arr.length; i++) {
    out[i] = Math.round(arr[i]! * scale) / scale;
  }
  return out;
}

function intArrayToNumbers(arr: Int32Array): number[] {
  const out = new Array<number>(arr.length);
  for (let i = 0; i < arr.length; i++) {
    out[i] = arr[i]!;
  }
  return out;
}

function assignEpisodeSplits(
  episodes: number,
  ratios: { train: number; val: number; test: number },
  prng: SeededPrng,
): DatasetSplit[] {
  const sum = Math.max(1e-6, ratios.train + ratios.val + ratios.test);
  const valNorm = Math.max(0, ratios.val) / sum;
  const testNorm = Math.max(0, ratios.test) / sum;

  let valCount = valNorm > 0 && episodes >= 2 ? Math.max(1, Math.round(episodes * valNorm)) : 0;
  let testCount = testNorm > 0 && episodes >= 3 ? Math.max(1, Math.round(episodes * testNorm)) : 0;
  while (valCount + testCount >= episodes && episodes > 1) {
    if (testCount > 1) testCount -= 1;
    else if (valCount > 1) valCount -= 1;
    else break;
  }
  const trainCount = Math.max(0, episodes - valCount - testCount);

  const tags: DatasetSplit[] = [];
  for (let i = 0; i < trainCount; i++) tags.push("train");
  for (let i = 0; i < valCount; i++) tags.push("val");
  for (let i = 0; i < testCount; i++) tags.push("test");
  while (tags.length < episodes) tags.push("train");

  // Fisher-Yates shuffle with seeded PRNG
  for (let i = tags.length - 1; i > 0; i--) {
    const j = prng.nextInt(0, i + 1);
    const tmp = tags[i]!;
    tags[i] = tags[j]!;
    tags[j] = tmp;
  }
  return tags;
}

function resolveBenchmarks(input?: readonly (string | RtlBenchmarkSpec)[]): RtlBenchmarkSpec[] {
  if (!input || input.length === 0) {
    return [...RTL_BENCHMARKS];
  }
  return input.map((item) => (typeof item === "string" ? getRtlBenchmark(item) : item));
}

function sampleAction(
  prng: SeededPrng,
  obs: ChipObservation,
  benchmark: RtlBenchmarkSpec,
  policy: DatasetPolicy,
  stepIdx: number,
): ChipAction {
  const numCells = obs.hypergraph.numNodes;
  const singleRowCellIndices: number[] = [];
  for (let i = 0; i < numCells; i++) {
    const t = obs.hypergraph.cellTypes[i];
    if (t !== "SRAM_1RW" && t !== "PLA_ROM") {
      singleRowCellIndices.push(i);
    }
  }

  const placerModes: readonly ChipPlacerMode[] = ["auto", "force", "electrostatic"];
  const techProfiles: readonly ChipTechProfile[] = ["modern", "classic", "vintage-nmos"];
  const utilChoices = [0.4, 0.5, 0.55, 0.65, 0.72, 0.8, 0.85] as const;
  const aspectChoices = [0.65, 0.85, 1.0, 1.25, 1.6] as const;
  const clkScales = [0.8, 0.9, 1.0, 1.15, 1.35] as const;

  // Heuristic preference when greedy/mixed: optimize utilization, aspect, or move critical-path cells
  if (policy === "heuristic-greedy" || (policy === "mixed" && stepIdx % 2 === 1)) {
    const roll = prng.next();
    if (roll < 0.25 && obs.timing.wnsNs < 0) {
      // Tighten placement / try electrostatic or higher utilization to shorten wires
      return { type: "set_utilization", value: Math.min(0.85, Number((obs.config.utilization + 0.08).toFixed(2))) };
    }
    if (roll < 0.5 && singleRowCellIndices.length >= 2) {
      // Prefer moving a cell on critical path if present
      const featStride = obs.hypergraph.nodeFeatureShape[1];
      const critIdx = singleRowCellIndices.find((idx) => obs.hypergraph.nodeFeatures[idx * featStride + 7]! > 0.5);
      const cellA = critIdx ?? prng.pick(singleRowCellIndices);
      const cellB = prng.pick(singleRowCellIndices);
      if (cellA !== cellB && prng.next() < 0.5) {
        return { type: "swap_cells", cellA, cellB };
      }
      return {
        type: "move_cell",
        cellIndex: cellA,
        dxSites: prng.nextInt(-3, 4) || 1,
        dyRows: prng.nextInt(-1, 2),
      };
    }
    if (roll < 0.72) {
      return { type: "set_aspect_ratio", value: prng.pick(aspectChoices) };
    }
    if (roll < 0.88) {
      return {
        type: "set_clock_period",
        ns: Number((benchmark.defaultClockPeriodNs * prng.pick(clkScales)).toFixed(2)),
      };
    }
    return { type: "set_placer_mode", mode: prng.pick(placerModes) };
  }

  // Uniform random action family selection
  const bucket = prng.nextInt(0, 8);
  switch (bucket) {
    case 0:
      return { type: "set_utilization", value: prng.pick(utilChoices) };
    case 1:
      return { type: "set_aspect_ratio", value: prng.pick(aspectChoices) };
    case 2:
      return { type: "set_placer_mode", mode: prng.pick(placerModes) };
    case 3:
      return {
        type: "set_clock_period",
        ns: Number((benchmark.defaultClockPeriodNs * prng.pick(clkScales)).toFixed(2)),
      };
    case 4:
      return { type: "set_tech_profile", profile: prng.pick(techProfiles) };
    case 5:
      if (singleRowCellIndices.length >= 1) {
        return {
          type: "move_cell",
          cellIndex: prng.pick(singleRowCellIndices),
          dxSites: prng.nextInt(-3, 4) || 1,
          dyRows: prng.nextInt(-1, 2),
        };
      }
      return { type: "noop" };
    case 6:
      if (singleRowCellIndices.length >= 2) {
        const a = prng.pick(singleRowCellIndices);
        let b = prng.pick(singleRowCellIndices);
        if (b === a) {
          b = singleRowCellIndices[(singleRowCellIndices.indexOf(a) + 1) % singleRowCellIndices.length]!;
        }
        return { type: "swap_cells", cellA: a, cellB: b };
      }
      return { type: "noop" };
    default:
      return { type: "noop" };
  }
}

function buildRecord(
  episodeId: number,
  split: DatasetSplit,
  benchmark: RtlBenchmarkSpec,
  obs: ChipObservation,
  action: ChipAction,
  reward: number,
  rewardBreakdown: ChipRewardBreakdown,
  done: boolean,
  executionMode: string,
  lecEquivalent: boolean | null,
  includeArrays: boolean,
): TrainingTrajectoryRecord {
  return {
    episodeId,
    step: obs.step,
    split,
    benchmarkId: benchmark.id,
    architecture: benchmark.architecture,
    pdkId: obs.config.pdkId,
    trackId: obs.config.trackId,
    cornerId: obs.config.cornerId,
    action,
    reward,
    rewardBreakdown,
    done,
    graph: {
      numNodes: obs.hypergraph.numNodes,
      numEdges: obs.hypergraph.numEdges,
      nodeFeatureShape: obs.hypergraph.nodeFeatureShape,
      ...(includeArrays ? { nodeFeatures: roundArray(obs.hypergraph.nodeFeatures) } : {}),
      edgeIndexShape: obs.hypergraph.edgeIndexShape,
      ...(includeArrays ? { edgeIndex: intArrayToNumbers(obs.hypergraph.edgeIndex) } : {}),
      cellNames: obs.hypergraph.cellNames,
    },
    placement: {
      shape: obs.placementShape,
      ...(includeArrays ? { matrix: roundArray(obs.placementMatrix) } : {}),
    },
    grid: {
      resolution: obs.gridResolution,
      ...(includeArrays
        ? {
            congestionHeatmap: roundArray(obs.congestionHeatmap),
            drcHeatmap: roundArray(obs.drcHeatmap),
            thermalHeatmap: roundArray(obs.thermalHeatmap, 2),
          }
        : {}),
    },
    timing: obs.timing,
    ppa: obs.ppa,
    drc: {
      errors: obs.ppa.drcErrors,
      fallbackNets: obs.ppa.fallbackNets,
      shortCount: obs.ppa.shortCount,
    },
    lvs: {
      equivalent: obs.ppa.lvsEquivalent,
      lecEquivalent,
    },
    executionMode,
  };
}

function writeJsonlIfRequested(outputPath: string | undefined, jsonl: string): void {
  if (!outputPath) return;
  const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
  const fs = proc?.getBuiltinModule?.("node:fs") as
    | {
        mkdirSync(p: string, o?: { recursive?: boolean }): void;
        writeFileSync(p: string, data: string, enc: string): void;
      }
    | undefined;
  const pathMod = proc?.getBuiltinModule?.("node:path") as
    { dirname(p: string): string; resolve(p: string): string } | undefined;
  if (!fs || !pathMod) {
    throw new Error("Writing training dataset to disk requires a Node.js host environment.");
  }
  const abs = pathMod.resolve(outputPath);
  fs.mkdirSync(pathMod.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, jsonl, "utf8");
}

function summarizeDataset(
  seed: number,
  episodes: number,
  totalSteps: number,
  records: readonly TrainingTrajectoryRecord[],
  episodeSplits: readonly DatasetSplit[],
  elapsedMs: number,
  outputPath: string | undefined,
): DatasetGenerationResult {
  const splits: Record<DatasetSplit, number> = { train: 0, val: 0, test: 0 };
  const epSplitCounts: Record<DatasetSplit, number> = { train: 0, val: 0, test: 0 };
  for (const s of episodeSplits) epSplitCounts[s] += 1;

  const benchmarksSet = new Set<string>();
  const pdksSet = new Set<string>();
  let cleanCount = 0;
  let rewardSum = 0;
  let minReward = Infinity;
  let maxReward = -Infinity;
  let maskedCount = 0;

  for (const rec of records) {
    splits[rec.split] += 1;
    benchmarksSet.add(rec.benchmarkId);
    pdksSet.add(rec.pdkId);
    if (rec.rewardBreakdown.signoffClean) cleanCount += 1;
    if (rec.rewardBreakdown.antiHackingMasked) maskedCount += 1;
    rewardSum += rec.reward;
    if (rec.reward < minReward) minReward = rec.reward;
    if (rec.reward > maxReward) maxReward = rec.reward;
  }

  const n = records.length;
  const sec = Math.max(1e-6, elapsedMs / 1000);
  const jsonl = records.map((r) => JSON.stringify(r)).join("\n") + (n > 0 ? "\n" : "");
  writeJsonlIfRequested(outputPath, jsonl);

  return {
    jsonl,
    records: [...records],
    outputPath,
    summary: {
      seed,
      totalEpisodes: episodes,
      totalSteps,
      totalRecords: n,
      splits,
      episodeSplits: epSplitCounts,
      benchmarksUsed: [...benchmarksSet],
      pdksUsed: [...pdksSet],
      signoffCleanRate: n > 0 ? Number((cleanCount / n).toFixed(4)) : 0,
      meanReward: n > 0 ? Number((rewardSum / n).toFixed(6)) : 0,
      minReward: n > 0 ? Number(minReward.toFixed(6)) : 0,
      maxReward: n > 0 ? Number(maxReward.toFixed(6)) : 0,
      antiHackingMaskedCount: maskedCount,
    },
    throughput: {
      elapsedMs: Number(elapsedMs.toFixed(3)),
      stepsPerSec: Number((totalSteps / sec).toFixed(2)),
      episodesPerSec: Number((episodes / sec).toFixed(2)),
      recordsPerSec: Number((n / sec).toFixed(2)),
    },
  };
}

/**
 * Generates deterministic JSONL RL training trajectories across RTL architectures and PDKs
 * with graph, placement, spatial congestion/DRC/thermal grids, timing, PPA, DRC, and LVS records.
 */
export function generateTrainingDataset(options?: DatasetGenerationOptions): DatasetGenerationResult {
  const t0 = nowMs();
  const seed = options?.seed ?? 42;
  const prng = new SeededPrng(seed);
  const benchmarks = resolveBenchmarks(options?.benchmarks);
  const episodes = Math.max(1, Math.floor(options?.episodes ?? 10));
  const stepsPerEpisode = Math.max(1, Math.floor(options?.stepsPerEpisode ?? 6));
  const pdkIds = options?.pdkIds && options.pdkIds.length > 0 ? options.pdkIds : ["cleanroom-180"];
  const gridResolution = options?.gridResolution ?? 16;
  const policy: DatasetPolicy = options?.policy ?? "mixed";
  const verifyLec = options?.verifyLec ?? true;
  const includeInitialStep = options?.includeInitialStep ?? false;
  const includeArrays = options?.includeArraysInJsonl ?? true;
  const splitRatios = options?.splitRatios ?? { train: 0.8, val: 0.1, test: 0.1 };

  const episodeSplits = assignEpisodeSplits(episodes, splitRatios, prng);
  const env = new ChipDesignEnv({
    gridResolution,
    maxSteps: stepsPerEpisode,
    oracleHook: options?.oracleHook,
  });

  const records: TrainingTrajectoryRecord[] = [];
  let totalSteps = 0;

  try {
    for (let ep = 0; ep < episodes; ep++) {
      const benchmark = benchmarks[ep % benchmarks.length]!;
      const pdkId = pdkIds[(ep + prng.nextInt(0, pdkIds.length)) % pdkIds.length]!;
      const split = episodeSplits[ep]!;
      const initUtil = [0.55, 0.65, 0.72][prng.nextInt(0, 3)]!;
      const initAspect = [0.85, 1.0, 1.25][prng.nextInt(0, 3)]!;

      let obs = env.reset({
        rtlSource: benchmark.rtlSource,
        extraSources: benchmark.extraSources,
        topModule: benchmark.topModule,
        clockPeriodNs: benchmark.defaultClockPeriodNs,
        utilization: initUtil,
        aspectRatio: initAspect,
        pdkId,
        verifyLec,
        gridResolution,
        maxSteps: stepsPerEpisode,
      });

      if (includeInitialStep) {
        const zeroBreakdown = env.computeReward(obs, obs, null);
        const tapeout = env.getLastTapeout();
        records.push(
          buildRecord(
            ep,
            split,
            benchmark,
            obs,
            { type: "noop" },
            0,
            zeroBreakdown,
            false,
            "cold-pnr",
            tapeout?.lec ? tapeout.lec.equivalent : null,
            includeArrays,
          ),
        );
      }

      for (let s = 0; s < stepsPerEpisode; s++) {
        const action = sampleAction(prng, obs, benchmark, policy, s);
        const stepRes = env.step(action);
        totalSteps += 1;
        records.push(
          buildRecord(
            ep,
            split,
            benchmark,
            stepRes.observation,
            action,
            stepRes.reward,
            stepRes.rewardBreakdown,
            stepRes.done,
            stepRes.info.executionMode,
            stepRes.info.lecEquivalent,
            includeArrays,
          ),
        );
        obs = stepRes.observation;
      }
    }
  } finally {
    env.dispose();
  }

  const elapsedMs = nowMs() - t0;
  return summarizeDataset(seed, episodes, totalSteps, records, episodeSplits, elapsedMs, options?.outputPath);
}

/**
 * Async variant of `generateTrainingDataset` supporting async external `oracleHook` callbacks
 * (e.g., Magic/KLayout DRC, Netgen LVS, OpenSTA).
 */
export async function generateTrainingDatasetAsync(
  options?: DatasetGenerationOptions,
): Promise<DatasetGenerationResult> {
  const t0 = nowMs();
  const seed = options?.seed ?? 42;
  const prng = new SeededPrng(seed);
  const benchmarks = resolveBenchmarks(options?.benchmarks);
  const episodes = Math.max(1, Math.floor(options?.episodes ?? 10));
  const stepsPerEpisode = Math.max(1, Math.floor(options?.stepsPerEpisode ?? 6));
  const pdkIds = options?.pdkIds && options.pdkIds.length > 0 ? options.pdkIds : ["cleanroom-180"];
  const gridResolution = options?.gridResolution ?? 16;
  const policy: DatasetPolicy = options?.policy ?? "mixed";
  const verifyLec = options?.verifyLec ?? true;
  const includeInitialStep = options?.includeInitialStep ?? false;
  const includeArrays = options?.includeArraysInJsonl ?? true;
  const splitRatios = options?.splitRatios ?? { train: 0.8, val: 0.1, test: 0.1 };

  const episodeSplits = assignEpisodeSplits(episodes, splitRatios, prng);
  const env = new ChipDesignEnv({
    gridResolution,
    maxSteps: stepsPerEpisode,
    oracleHook: options?.oracleHook,
  });

  const records: TrainingTrajectoryRecord[] = [];
  let totalSteps = 0;

  try {
    for (let ep = 0; ep < episodes; ep++) {
      const benchmark = benchmarks[ep % benchmarks.length]!;
      const pdkId = pdkIds[(ep + prng.nextInt(0, pdkIds.length)) % pdkIds.length]!;
      const split = episodeSplits[ep]!;
      const initUtil = [0.55, 0.65, 0.72][prng.nextInt(0, 3)]!;
      const initAspect = [0.85, 1.0, 1.25][prng.nextInt(0, 3)]!;

      let obs = await env.resetAsync({
        rtlSource: benchmark.rtlSource,
        extraSources: benchmark.extraSources,
        topModule: benchmark.topModule,
        clockPeriodNs: benchmark.defaultClockPeriodNs,
        utilization: initUtil,
        aspectRatio: initAspect,
        pdkId,
        verifyLec,
        gridResolution,
        maxSteps: stepsPerEpisode,
      });

      if (includeInitialStep) {
        const zeroBreakdown = env.computeReward(obs, obs, null);
        const tapeout = env.getLastTapeout();
        records.push(
          buildRecord(
            ep,
            split,
            benchmark,
            obs,
            { type: "noop" },
            0,
            zeroBreakdown,
            false,
            "cold-pnr",
            tapeout?.lec ? tapeout.lec.equivalent : null,
            includeArrays,
          ),
        );
      }

      for (let s = 0; s < stepsPerEpisode; s++) {
        const action = sampleAction(prng, obs, benchmark, policy, s);
        const stepRes = await env.stepAsync(action);
        totalSteps += 1;
        records.push(
          buildRecord(
            ep,
            split,
            benchmark,
            stepRes.observation,
            action,
            stepRes.reward,
            stepRes.rewardBreakdown,
            stepRes.done,
            stepRes.info.executionMode,
            stepRes.info.lecEquivalent,
            includeArrays,
          ),
        );
        obs = stepRes.observation;
      }
    }
  } finally {
    env.dispose();
  }

  const elapsedMs = nowMs() - t0;
  return summarizeDataset(seed, episodes, totalSteps, records, episodeSplits, elapsedMs, options?.outputPath);
}
