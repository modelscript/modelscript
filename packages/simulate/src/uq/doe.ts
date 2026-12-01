// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Design of Experiments (DoE) for the Arena Simulation Pipeline.
 * Backed by the high-performance WASM DoE sampling and simulation runtime engine.
 *
 * Runs sampling plans over parameter spaces using the high-performance
 * `simulateArena` pipeline. Suitable for building ROM training datasets,
 * parameter sweeps, and response surface methodology directly from Modelica models.
 */

import { DAEBuilder, getDefaultWasmExports } from "@modelscript/runtime";
import {
  simulateArena,
  simulateArenaAsync,
  type ArenaSimulateOptions,
  type ArenaSimulationResult,
} from "../core/simulate-arena.js";
import { Xoshiro256pp } from "./monte-carlo.js";

// ─────────────────────────────────────────────────────────────────────
// Public Interfaces
// ─────────────────────────────────────────────────────────────────────

/** Range specification for a single DoE input parameter. */
export interface ArenaDoEInputRange {
  /** Minimum value. */
  min: number;
  /** Maximum value. */
  max: number;
  /** Number of levels for full-factorial (default: 5). */
  levels?: number | undefined;
}

export type DoESamplingStrategy = "full-factorial" | "latin-hypercube" | "sobol" | "central-composite";

/** Configuration for an arena DoE run. */
export interface ArenaDoEConfig {
  /** Input parameter ranges: name → { min, max, levels? }. */
  inputs: Map<string, ArenaDoEInputRange>;
  /** Output variable names to record. */
  outputs: string[];
  /** Sampling strategy. */
  strategy: DoESamplingStrategy;
  /** Number of samples (ignored for full-factorial / central-composite). */
  numSamples?: number | undefined;
  /** Simulation options passed to `simulateArena()`. */
  simulateOptions?: ArenaSimulateOptions | undefined;
  /**
   * Time points at which to snapshot outputs.
   * Default: only `stopTime` (steady-state response).
   */
  snapshotTimes?: number[] | undefined;
  /** PRNG seed for reproducibility (default: Date.now()). */
  seed?: number | undefined;
  /** Progress callback: (completedSamples, totalSamples). */
  onProgress?: ((done: number, total: number) => void) | undefined;
}

/** Result of an arena DoE run. */
export interface ArenaDoEResult {
  /** Input sample matrix: [sampleIdx][inputIdx]. */
  inputs: number[][];
  /**
   * Output response matrix.
   * - Steady-state (no snapshotTimes): [sampleIdx][outputIdx]
   * - Transient (with snapshotTimes): [sampleIdx][timeIdx][outputIdx]
   */
  outputs: number[][] | number[][][];
  /** Input parameter names (ordered). */
  inputNames: string[];
  /** Output variable names (ordered). */
  outputNames: string[];
  /** Snapshot times (if transient mode). */
  snapshotTimes?: number[] | undefined;
  /** Whether this is a transient (multi-time) dataset. */
  isTransient: boolean;
  /** Wall-clock time in ms. */
  wallClockMs: number;
  /** Number of failed samples. */
  failedSamples: number;
  /** Total samples attempted. */
  totalSamples: number;
}

// ─────────────────────────────────────────────────────────────────────
// WASM DoE Sampling Bridge
// ─────────────────────────────────────────────────────────────────────

const STRATEGY_FULL_FACTORIAL = 0;
const STRATEGY_LATIN_HYPERCUBE = 1;
const STRATEGY_SOBOL = 2;
const STRATEGY_CENTRAL_COMPOSITE = 3;
const DOE_INPUT_RANGE_BYTES = 24;
const MASK_64 = 0xffffffffffffffffn;

interface DoeWasmExports {
  memory: WebAssembly.Memory;
  alloc: (size: number) => number;
  free: (ptr: number) => void;
  doe_calculateTotalSamples: (strategy: number, rangesPtr: number, nInputs: number, numSamples: number) => number;
  doe_generateSamples: (
    strategy: number,
    rangesPtr: number,
    nInputs: number,
    numSamples: number,
    seed: bigint,
    outSamplesPtr: number,
  ) => number;
}

function getDoeWasm(): DoeWasmExports {
  const raw = getDefaultWasmExports() as Partial<DoeWasmExports> | null;
  if (
    !raw ||
    !(raw.memory instanceof WebAssembly.Memory) ||
    typeof raw.alloc !== "function" ||
    typeof raw.free !== "function" ||
    typeof raw.doe_calculateTotalSamples !== "function" ||
    typeof raw.doe_generateSamples !== "function"
  ) {
    throw new Error(
      "DoE WASM kernel is not initialized. Ensure @modelscript/runtime release.wasm is loaded (e.g. await initBltWasm()).",
    );
  }
  return raw as DoeWasmExports;
}

function toWasmSeed(seedOrRng?: number | bigint | Xoshiro256pp): bigint {
  if (seedOrRng instanceof Xoshiro256pp) {
    return seedOrRng.nextInt64() & MASK_64;
  }
  if (typeof seedOrRng === "bigint") {
    return seedOrRng & MASK_64;
  }
  const num = seedOrRng ?? Date.now();
  if (!Number.isFinite(num)) {
    return BigInt(Date.now()) & MASK_64;
  }
  return BigInt(Math.trunc(num)) & MASK_64;
}

function generateDoESamplesWasm(
  strategyCode: number,
  inputNames: string[],
  ranges: Map<string, ArenaDoEInputRange>,
  numSamples: number,
  seed: bigint,
): number[][] {
  const nInputs = inputNames.length;
  if (nInputs <= 0) return [];

  const requestedSamples = Number.isFinite(numSamples) ? Math.trunc(numSamples) : 0;
  if ((strategyCode === STRATEGY_LATIN_HYPERCUBE || strategyCode === STRATEGY_SOBOL) && requestedSamples <= 0) {
    return [];
  }

  const wasm = getDoeWasm();
  const rangesPtr = wasm.alloc(nInputs * DOE_INPUT_RANGE_BYTES);
  if (rangesPtr === 0) {
    throw new Error("Failed to allocate WASM memory for DoE input ranges");
  }

  let outSamplesPtr = 0;
  try {
    const view = new DataView(wasm.memory.buffer, rangesPtr, nInputs * DOE_INPUT_RANGE_BYTES);
    for (let d = 0; d < nInputs; d++) {
      const name = inputNames[d] ?? "";
      const range = ranges.get(name);
      if (strategyCode === STRATEGY_FULL_FACTORIAL && range?.levels !== undefined && range.levels <= 0) {
        return [];
      }
      const min = range ? range.min : strategyCode === STRATEGY_CENTRAL_COMPOSITE ? -1 : 0;
      const max = range ? range.max : strategyCode === STRATEGY_CENTRAL_COMPOSITE ? 1 : 0;
      const levels = range?.levels !== undefined ? Math.max(1, Math.trunc(range.levels)) : 5;
      const byteOffset = d * DOE_INPUT_RANGE_BYTES;
      view.setFloat64(byteOffset, min, true);
      view.setFloat64(byteOffset + 8, max, true);
      view.setUint32(byteOffset + 16, levels >>> 0, true);
      view.setUint32(byteOffset + 20, 0, true);
    }

    const totalSamples = wasm.doe_calculateTotalSamples(
      strategyCode,
      rangesPtr,
      nInputs >>> 0,
      Math.max(0, requestedSamples) >>> 0,
    );
    if (totalSamples <= 0) {
      return [];
    }

    outSamplesPtr = wasm.alloc(totalSamples * nInputs * 8);
    if (outSamplesPtr === 0) {
      throw new Error("Failed to allocate WASM memory for DoE output samples");
    }

    const generated = wasm.doe_generateSamples(
      strategyCode,
      rangesPtr,
      nInputs >>> 0,
      Math.max(0, requestedSamples) >>> 0,
      seed,
      outSamplesPtr,
    );
    if (generated <= 0) {
      return [];
    }

    const outView = new Float64Array(wasm.memory.buffer, outSamplesPtr, generated * nInputs);
    const samples: number[][] = new Array(generated);
    for (let s = 0; s < generated; s++) {
      const row = new Array<number>(nInputs);
      const rowOffset = s * nInputs;
      for (let d = 0; d < nInputs; d++) {
        row[d] = outView[rowOffset + d]!;
      }
      samples[s] = row;
    }
    return samples;
  } finally {
    if (outSamplesPtr !== 0) {
      wasm.free(outSamplesPtr);
    }
    wasm.free(rangesPtr);
  }
}

// ─────────────────────────────────────────────────────────────────────
// Sampling Generators
// ─────────────────────────────────────────────────────────────────────

/** Generate full-factorial sample points: all combinations of N levels per factor. */
export function generateFullFactorial(inputNames: string[], ranges: Map<string, ArenaDoEInputRange>): number[][] {
  return generateDoESamplesWasm(STRATEGY_FULL_FACTORIAL, inputNames, ranges, 0, 0n);
}

/** Generate Latin Hypercube sample points with stratified intervals. */
export function generateLatinHypercube(
  inputNames: string[],
  ranges: Map<string, ArenaDoEInputRange>,
  numSamples: number,
  seedOrRng: number | bigint | Xoshiro256pp = Date.now(),
): number[][] {
  return generateDoESamplesWasm(STRATEGY_LATIN_HYPERCUBE, inputNames, ranges, numSamples, toWasmSeed(seedOrRng));
}

/**
 * Generate Sobol quasi-random sequence sample points using
 * Joe & Kuo direction numbers for low-discrepancy exploration.
 */
export function generateSobolPoints(
  inputNames: string[],
  ranges: Map<string, ArenaDoEInputRange>,
  numSamples: number,
): number[][] {
  return generateDoESamplesWasm(STRATEGY_SOBOL, inputNames, ranges, numSamples, 0n);
}

/**
 * Generate Central Composite Design (CCD) sample points.
 * Combines: 2^k factorial corners + 2k axial (star) points (±alpha) + 1 center point.
 */
export function generateCentralComposite(inputNames: string[], ranges: Map<string, ArenaDoEInputRange>): number[][] {
  return generateDoESamplesWasm(STRATEGY_CENTRAL_COMPOSITE, inputNames, ranges, 0, 0n);
}

/**
 * Generate sampling points for any supported strategy.
 */
export function generateDoESamplePoints(
  strategy: DoESamplingStrategy,
  inputNames: string[],
  ranges: Map<string, ArenaDoEInputRange>,
  numSamples: number = 50,
  seed: number | bigint | Xoshiro256pp = Date.now(),
): number[][] {
  switch (strategy) {
    case "full-factorial":
      return generateFullFactorial(inputNames, ranges);
    case "latin-hypercube":
      return generateLatinHypercube(inputNames, ranges, numSamples, seed);
    case "sobol":
      return generateSobolPoints(inputNames, ranges, numSamples);
    case "central-composite":
      return generateCentralComposite(inputNames, ranges);
  }
}

// ─────────────────────────────────────────────────────────────────────
// Arena DoE Orchestrators
// ─────────────────────────────────────────────────────────────────────

/**
 * Run a Design of Experiments directly on an `DAEBuilder` model
 * using the high-performance `simulateArena` pipeline.
 *
 * Each sample point sets parameter overrides, runs a full simulation,
 * and extracts output variables at the requested snapshot times.
 *
 * @param arena  The compiled arena DAE.
 * @param config DoE configuration.
 * @returns      The collected input-output dataset.
 */
export function runArenaDoE(arena: DAEBuilder, config: ArenaDoEConfig): ArenaDoEResult {
  const wallStart = performance.now();
  const inputNames = Array.from(config.inputs.keys());
  const outputNames = config.outputs;
  const stopTime = config.simulateOptions?.stopTime ?? arena.experiment.stopTime ?? 10;
  const isTransient = (config.snapshotTimes?.length ?? 0) > 0;
  const snapshotTimes = config.snapshotTimes ?? [stopTime];

  const samplePoints = generateDoESamplePoints(
    config.strategy,
    inputNames,
    config.inputs,
    config.numSamples ?? 50,
    config.seed ?? Date.now(),
  );

  const totalSamples = samplePoints.length;
  let failedSamples = 0;

  const inputMatrix: number[][] = [];
  const outputMatrix: number[][] | number[][][] = [];

  for (let s = 0; s < totalSamples; s++) {
    const point = samplePoints[s];
    if (!point) continue;

    try {
      const parameterOverrides = new Map<string, number>();
      for (let d = 0; d < inputNames.length; d++) {
        parameterOverrides.set(inputNames[d] ?? "", point[d] ?? 0);
      }

      const simResult: ArenaSimulationResult = simulateArena(arena, {
        ...config.simulateOptions,
        parameterOverrides,
      });

      const timeOutputs = extractOutputsAtTimes(simResult, outputNames, snapshotTimes);

      inputMatrix.push(point);
      if (isTransient) {
        (outputMatrix as number[][][]).push(timeOutputs);
      } else {
        (outputMatrix as number[][]).push(timeOutputs[timeOutputs.length - 1] ?? []);
      }
    } catch {
      failedSamples++;
    }

    config.onProgress?.(s + 1, totalSamples);
  }

  const wallClockMs = performance.now() - wallStart;

  const result: ArenaDoEResult = {
    inputs: inputMatrix,
    outputs: outputMatrix,
    inputNames,
    outputNames,
    isTransient,
    wallClockMs,
    failedSamples,
    totalSamples,
  };
  if (isTransient) {
    result.snapshotTimes = snapshotTimes;
  }
  return result;
}

/**
 * Async variant with cooperative yielding and abort support.
 */
export async function runArenaDoEAsync(
  arena: DAEBuilder,
  config: ArenaDoEConfig & { signal?: AbortSignal | undefined },
): Promise<ArenaDoEResult> {
  const wallStart = performance.now();
  const inputNames = Array.from(config.inputs.keys());
  const outputNames = config.outputs;
  const stopTime = config.simulateOptions?.stopTime ?? arena.experiment.stopTime ?? 10;
  const isTransient = (config.snapshotTimes?.length ?? 0) > 0;
  const snapshotTimes = config.snapshotTimes ?? [stopTime];

  const samplePoints = generateDoESamplePoints(
    config.strategy,
    inputNames,
    config.inputs,
    config.numSamples ?? 50,
    config.seed ?? Date.now(),
  );

  const totalSamples = samplePoints.length;
  let failedSamples = 0;

  const inputMatrix: number[][] = [];
  const outputMatrix: number[][] | number[][][] = [];

  for (let s = 0; s < totalSamples; s++) {
    if (config.signal?.aborted) {
      break;
    }

    const point = samplePoints[s];
    if (!point) continue;

    try {
      const parameterOverrides = new Map<string, number>();
      for (let d = 0; d < inputNames.length; d++) {
        parameterOverrides.set(inputNames[d] ?? "", point[d] ?? 0);
      }

      const simResult: ArenaSimulationResult = await simulateArenaAsync(arena, {
        ...config.simulateOptions,
        parameterOverrides,
      });

      const timeOutputs = extractOutputsAtTimes(simResult, outputNames, snapshotTimes);

      inputMatrix.push(point);
      if (isTransient) {
        (outputMatrix as number[][][]).push(timeOutputs);
      } else {
        (outputMatrix as number[][]).push(timeOutputs[timeOutputs.length - 1] ?? []);
      }
    } catch {
      failedSamples++;
    }

    config.onProgress?.(s + 1, totalSamples);

    // Yield every 5 samples for responsiveness
    if (s % 5 === 4) {
      await new Promise<void>((r) => setTimeout(r, 0));
    }
  }

  const wallClockMs = performance.now() - wallStart;

  const result: ArenaDoEResult = {
    inputs: inputMatrix,
    outputs: outputMatrix,
    inputNames,
    outputNames,
    isTransient,
    wallClockMs,
    failedSamples,
    totalSamples,
  };
  if (isTransient) {
    result.snapshotTimes = snapshotTimes;
  }
  return result;
}

// ─────────────────────────────────────────────────────────────────────
// Output Extraction
// ─────────────────────────────────────────────────────────────────────

/**
 * Extract output variable values from a simulation result at specific times.
 * Uses nearest-neighbor lookup on the simulation time grid.
 */
export function extractOutputsAtTimes(
  result: ArenaSimulationResult,
  outputNames: string[],
  snapshotTimes: number[],
): number[][] {
  const timeOutputs: number[][] = [];

  const stateIdx = new Map<string, number>();
  for (let i = 0; i < result.states.length; i++) {
    stateIdx.set(result.states[i] ?? "", i);
  }

  for (const snapTime of snapshotTimes) {
    let bestIdx = 0;
    let bestDist = Math.abs((result.t[0] ?? 0) - snapTime);
    for (let i = 1; i < result.t.length; i++) {
      const dist = Math.abs((result.t[i] ?? 0) - snapTime);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }

    const row: number[] = [];
    const yRow = result.y[bestIdx];
    for (const name of outputNames) {
      const idx = stateIdx.get(name);
      row.push(idx !== undefined && yRow ? (yRow[idx] ?? 0) : 0);
    }
    timeOutputs.push(row);
  }

  return timeOutputs;
}
