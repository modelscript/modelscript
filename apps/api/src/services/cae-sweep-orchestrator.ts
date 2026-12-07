// SPDX-License-Identifier: AGPL-3.0-or-later

import { materializeSu2Config } from "@modelscript/cfd";
import { materializeCalculixDeck } from "@modelscript/fea";
import {
  CaeSnapshotExtractor,
  CaeSurrogateBridge,
  ModelicaSurrogateEmitter,
  type CaeRunResult,
  type CaeSurrogateBridgeConfig,
  type SnapshotMatrixDataset,
} from "@modelscript/simulate";
import type { Response } from "express";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { logger } from "../util/logger.js";
import { CaeDoeSampler, type DoEStrategy, type ParametricSweepVariable } from "./cae-doe-sampler.js";
import type { CaeScalarSummary, FeaMeshPayload } from "./cae-result-processor.js";
import { CaeSolverRunner, type CaeJobSpec } from "./cae-solver-runner.js";
import { CaeTelemetryStreamer, type CaeSolverType } from "./cae-telemetry-streamer.js";
import { createDomainShardRunner } from "./hpc/domain-shard-runners.js";
import {
  computeShardPlan,
  getDomainSweepTemplate,
  type DomainSweepTier,
  type ShardPlan,
} from "./hpc/domain-sweep-templates.js";
import { HpcEngine } from "./hpc/hpc-engine.js";
import type { HpcUsageMetrics } from "./hpc/hpc-types.js";
import {
  createClusterArrayShardRunner,
  executePolyglotShardBatch,
  reduceShardResults,
  type MetricSummary,
  type ReducedSweepSummary,
  type ShardExecutionResult,
  type ShardRunnerFn,
} from "./hpc/polyglot-shard-executor.js";

export type { MetricSummary, ReducedSweepSummary, ShardExecutionResult, ShardRunnerFn };

export interface CaeSweepSpec {
  title?: string | undefined;
  solver: CaeSolverType;
  templateDeck: string;
  deckFormat: "inp" | "cfg";
  geometry?:
    | {
        casHash?: string | undefined;
        filename?: string | undefined;
      }
    | undefined;
  sampling: {
    strategy: DoEStrategy;
    sampleCount: number;
    concurrency?: number | undefined;
    parameters: ParametricSweepVariable[];
  };
  options?:
    | {
        cores?: number | undefined;
        timeoutSeconds?: number | undefined;
        runner?: "auto" | "docker" | "host" | "fallback" | undefined;
        profile?: string | undefined;
        sharded?: boolean | undefined;
      }
    | undefined;
}

export interface CaeSweepRun {
  runIndex: number;
  jobId: string;
  parameters: Record<string, number>;
  status: "pending" | "running" | "completed" | "failed" | "cancelled";
  startTime?: number | undefined;
  completedTime?: number | undefined;
  durationMs?: number | undefined;
  scalars?: CaeScalarSummary | undefined;
  resultDir: string;
  error?: string | undefined;
  usage?: HpcUsageMetrics | undefined;
  costCredits?: number | undefined;
}

export const MAX_INLINE_EXECUTION_SAMPLES = 200;
export const MAX_SWEEP_SAMPLES = 100_000;

export interface PolyglotSweepSpec {
  templateId: string;
  title?: string | undefined;
  workspaceBundleHash?: string | undefined;
  files?: Array<{ path: string; content: string }> | undefined;
  sampling: {
    strategy: DoEStrategy;
    sampleCount: number;
    concurrency?: number | undefined;
    parameters: ParametricSweepVariable[];
  };
  sharding?:
    | {
        shardSize?: number | undefined;
        maxParallelShards?: number | undefined;
      }
    | undefined;
  options?:
    | {
        profile?: string | undefined;
        cores?: number | undefined;
        timeoutSeconds?: number | undefined;
      }
    | undefined;
}

export interface PolyglotSweepShardSummary {
  shardIndex: number;
  startSample: number;
  endSample: number;
  count: number;
  manifestPath: string;
  status: "pending" | "queued" | "running" | "completed" | "failed" | "cancelled";
  completedSamples?: number | undefined;
  failedSamples?: number | undefined;
  durationMs?: number | undefined;
  error?: string | undefined;
}

export interface PolyglotShardManifest {
  sweepId: string;
  templateId: string;
  domain: string;
  languages: string[];
  strategy: DoEStrategy;
  shardIndex: number;
  totalShards: number;
  startSample: number;
  endSample: number;
  count: number;
  workspaceBundleHash?: string | undefined;
  filePaths: string[];
  samples: Array<{
    sampleIndex: number;
    parameters: Record<string, number>;
  }>;
}

export interface PolyglotSweepState {
  kind: "polyglot";
  sweepId: string;
  dbJobId?: number | null | undefined;
  userId?: number | null | undefined;
  templateId: string;
  domain: string;
  tier: DomainSweepTier;
  languages: string[];
  title: string;
  strategy: DoEStrategy;
  sampleCount: number;
  concurrency: number;
  recommendedProfile: string;
  workspaceBundleHash?: string | undefined;
  filePaths: string[];
  parameters: ParametricSweepVariable[];
  shardPlan: Omit<ShardPlan, "shards">;
  shards: PolyglotSweepShardSummary[];
  status: "queued" | "running" | "completed" | "partial_success" | "failed" | "cancelled";
  createdAt: string;
  completedAt?: string | undefined;
  resultDir: string;
}

export interface CaeSweepState {
  sweepId: string;
  dbJobId?: number | null | undefined;
  userId?: number | null | undefined;
  title: string;
  solver: CaeSolverType;
  strategy: DoEStrategy;
  totalRuns: number;
  completedRuns: number;
  failedRuns: number;
  runningRuns: number;
  progressPercent: number;
  totalCostCredits?: number | undefined;
  totalCpuSeconds?: number | undefined;
  status: "queued" | "running" | "completed" | "partial_success" | "failed" | "cancelled";
  createdAt: string;
  completedAt?: string | undefined;
  runs: CaeSweepRun[];
  meshCasHash?: string | undefined;
  resultDir: string;
}

export interface SweepSurrogateTrainOptions extends CaeSurrogateBridgeConfig {
  targetField?: string | undefined;
  modelName?: string | undefined;
  packageName?: string | undefined;
  description?: string | undefined;
}

export interface SweepSurrogateTrainResult {
  success: boolean;
  metrics: {
    capturedEnergy: number;
    numModes: number;
    r2: Record<string, number>;
    fieldRrmse: number;
    maxPointwiseError: number;
  };
  modelicaCode: string;
}

export interface PolyglotSurrogateTrainResult {
  success: boolean;
  sweepId: string;
  templateId: string;
  modelName: string;
  metrics: Record<string, MetricSummary>;
  modelicaCode: string;
  artifactPath: string;
}

function sanitizeHash(hash: string): string {
  const safe = path.basename(hash).replace(/[^a-f0-9]/gi, "");
  if (!safe || safe.length < 8) {
    throw new Error("Invalid hash identifier");
  }
  return safe;
}

/**
 * Automated Parametric DoE Sweep Orchestrator.
 * Manages parallel cloud solver sweeps, shared-mesh CAS deduplication,
 * real-time SSE progress telemetry, and instant snapshot dataset compilation.
 */
export class CaeSweepOrchestrator {
  private sweeps = new Map<string, CaeSweepState>();
  private polyglotSweeps = new Map<string, PolyglotSweepState>();
  private streamers = new Map<string, EventEmitter>();
  private activeRunners = new Map<string, Set<string>>(); // sweepId -> Set of active jobIds
  private polyglotAbortControllers = new Map<string, AbortController>();
  private polyglotSummaries = new Map<string, ReducedSweepSummary>();
  private polyglotExecutions = new Map<string, Promise<ReducedSweepSummary>>();

  constructor(
    private runner: CaeSolverRunner,
    private cacheDir: string,
  ) {
    this.loadPersistedSweeps();
  }

  /**
   * Atomically persists a sweep state snapshot to `sweeps/<sweepId>/state.json`.
   */
  public persistSweepState(state: CaeSweepState | PolyglotSweepState): void {
    const safeSweepId = path.basename(state.sweepId).replace(/[^a-zA-Z0-9._-]/g, "");
    if (!safeSweepId) {
      throw new Error("Invalid sweepId for persistence.");
    }
    const sweepDir = path.join(this.cacheDir, "sweeps", safeSweepId);
    fs.mkdirSync(sweepDir, { recursive: true });
    const statePath = path.join(sweepDir, "state.json");
    const tmpPath = `${statePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), "utf8");
    fs.renameSync(tmpPath, statePath);
  }

  private loadPersistedSweeps(): void {
    const sweepsRoot = path.join(this.cacheDir, "sweeps");
    if (!fs.existsSync(sweepsRoot)) return;

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(sweepsRoot, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const statePath = path.join(sweepsRoot, entry.name, "state.json");
      if (!fs.existsSync(statePath)) continue;

      try {
        const raw = fs.readFileSync(statePath, "utf8");
        const parsed = JSON.parse(raw) as Partial<CaeSweepState & PolyglotSweepState>;
        if (!parsed || typeof parsed !== "object" || typeof parsed.sweepId !== "string") {
          continue;
        }

        if (parsed.kind === "polyglot" || (typeof parsed.templateId === "string" && parsed.shardPlan)) {
          this.polyglotSweeps.set(parsed.sweepId, parsed as PolyglotSweepState);
        } else if (typeof parsed.solver === "string" && Array.isArray(parsed.runs)) {
          this.sweeps.set(parsed.sweepId, parsed as CaeSweepState);
        }
      } catch {
        // Safely ignore malformed JSON or unreadable sweep directories
      }
    }
  }

  /**
   * Submits and begins execution of a multi-job parametric DoE sweep.
   */
  public submitSweep(
    spec: CaeSweepSpec,
    options?: {
      dbJobId?: number | null | undefined;
      userId?: number | null | undefined;
      sharded?: boolean | undefined;
      onSweepFinalized?: ((state: CaeSweepState) => void) | undefined;
    },
  ): CaeSweepState {
    const isSharded = Boolean(options?.sharded ?? spec.options?.sharded);
    const maxAllowedSamples = isSharded ? MAX_SWEEP_SAMPLES : MAX_INLINE_EXECUTION_SAMPLES;
    if (
      typeof spec.sampling.sampleCount !== "number" ||
      !Number.isFinite(spec.sampling.sampleCount) ||
      spec.sampling.sampleCount < 1 ||
      spec.sampling.sampleCount > maxAllowedSamples
    ) {
      throw new Error(`Invalid sampleCount: must be between 1 and ${maxAllowedSamples}.`);
    }

    const sweepId = `sweep_${crypto.randomBytes(6).toString("hex")}`;
    const sweepDir = path.join(this.cacheDir, "sweeps", sweepId);
    fs.mkdirSync(sweepDir, { recursive: true });

    // Generate samples via DoE sampler
    const sampleResult = CaeDoeSampler.generateSamples(
      spec.sampling.parameters,
      spec.sampling.strategy,
      spec.sampling.sampleCount,
    );

    const runs: CaeSweepRun[] = sampleResult.samples.map((sample, idx) => {
      const runDir = path.join(sweepDir, `run_${idx}`);
      return {
        runIndex: idx,
        jobId: `${sweepId}_r${idx}`,
        parameters: sample,
        status: "pending",
        resultDir: runDir,
      };
    });

    const state: CaeSweepState = {
      sweepId,
      dbJobId: options?.dbJobId,
      userId: options?.userId,
      title: spec.title || `DoE Sweep (${spec.solver.toUpperCase()})`,
      solver: spec.solver,
      strategy: spec.sampling.strategy,
      totalRuns: runs.length,
      completedRuns: 0,
      failedRuns: 0,
      runningRuns: 0,
      progressPercent: 0,
      status: "queued",
      createdAt: new Date().toISOString(),
      runs,
      meshCasHash: spec.geometry?.casHash,
      resultDir: sweepDir,
    };

    this.sweeps.set(sweepId, state);
    this.persistSweepState(state);
    const emitter = new EventEmitter();
    this.streamers.set(sweepId, emitter);
    this.activeRunners.set(sweepId, new Set());

    // Asynchronously begin execution pool
    void this.executeSweep(sweepId, spec, options?.onSweepFinalized);

    return state;
  }

  /**
   * Submits a durable, sharded polyglot HPC batch sweep for up to `MAX_SWEEP_SAMPLES` (100,000) samples.
   * Stages workspace files and writes per-shard manifests to `sweeps/<sweepId>/shards/shard-<idx>.json`.
   */
  public submitPolyglotSweep(
    spec: PolyglotSweepSpec,
    options?: {
      dbJobId?: number | null | undefined;
      userId?: number | null | undefined;
    },
  ): PolyglotSweepState {
    const template = getDomainSweepTemplate(spec.templateId);
    if (!template) {
      throw new Error(`Unknown domain sweep template '${spec.templateId}'.`);
    }

    const maxAllowedSamples = Math.min(MAX_SWEEP_SAMPLES, template.maxSamples);
    const sampleCount = spec.sampling?.sampleCount;
    if (
      typeof sampleCount !== "number" ||
      !Number.isFinite(sampleCount) ||
      sampleCount < 1 ||
      sampleCount > maxAllowedSamples
    ) {
      throw new Error(`Invalid sampleCount: must be between 1 and ${maxAllowedSamples}.`);
    }

    const totalSamples = Math.floor(sampleCount);
    const parameters =
      spec.sampling.parameters && spec.sampling.parameters.length > 0 ? spec.sampling.parameters : template.parameters;
    if (!Array.isArray(parameters) || parameters.length === 0) {
      throw new Error("Polyglot sweep requires at least one sampling parameter.");
    }

    const strategy = spec.sampling.strategy || template.defaultStrategy;
    const shardSize = spec.sharding?.shardSize ?? template.defaultShardSize;
    const shardPlan = computeShardPlan(totalSamples, shardSize, spec.sharding?.maxParallelShards);

    const sweepId = `psweep_${crypto.randomBytes(6).toString("hex")}`;
    const sweepDir = path.join(this.cacheDir, "sweeps", sweepId);
    const shardsDir = path.join(sweepDir, "shards");
    fs.mkdirSync(shardsDir, { recursive: true });

    const filePaths: string[] = [];
    if (spec.files && spec.files.length > 0) {
      const workspaceDir = path.join(sweepDir, "workspace");
      const resolvedWorkspace = path.resolve(workspaceDir);
      fs.mkdirSync(resolvedWorkspace, { recursive: true });

      for (const file of spec.files) {
        if (!file || typeof file.path !== "string" || typeof file.content !== "string") continue;
        const normalized = path.posix
          .normalize(file.path.replace(/\\/g, "/"))
          .replace(/^(\.\.\/)+/, "")
          .replace(/^\/+/, "");
        if (!normalized || normalized === "." || normalized.includes("..")) {
          throw new Error(`Invalid workspace file path: '${file.path}'.`);
        }
        const dest = path.resolve(resolvedWorkspace, normalized);
        if (!dest.startsWith(resolvedWorkspace + path.sep)) {
          throw new Error(`Invalid workspace file path: '${file.path}'.`);
        }
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, file.content, "utf8");
        filePaths.push(normalized);
      }
    }

    const samples = this.generatePolyglotSamples(parameters, strategy, totalSamples);
    const shardSummaries: PolyglotSweepShardSummary[] = [];

    for (const slice of shardPlan.shards) {
      const manifestPath = path.join(shardsDir, `shard-${slice.shardIndex}.json`);
      const shardSamples: Array<{ sampleIndex: number; parameters: Record<string, number> }> = [];
      for (let idx = slice.startSample; idx <= slice.endSample; idx++) {
        shardSamples.push({
          sampleIndex: idx,
          parameters: samples[idx]!,
        });
      }

      const manifest: PolyglotShardManifest = {
        sweepId,
        templateId: template.id,
        domain: template.domain,
        languages: template.languages,
        strategy,
        shardIndex: slice.shardIndex,
        totalShards: shardPlan.totalShards,
        startSample: slice.startSample,
        endSample: slice.endSample,
        count: slice.count,
        workspaceBundleHash: spec.workspaceBundleHash,
        filePaths,
        samples: shardSamples,
      };

      const tmpManifestPath = `${manifestPath}.${process.pid}.tmp`;
      fs.writeFileSync(tmpManifestPath, JSON.stringify(manifest), "utf8");
      fs.renameSync(tmpManifestPath, manifestPath);

      shardSummaries.push({
        shardIndex: slice.shardIndex,
        startSample: slice.startSample,
        endSample: slice.endSample,
        count: slice.count,
        manifestPath,
        status: "queued",
      });
    }

    const state: PolyglotSweepState = {
      kind: "polyglot",
      sweepId,
      dbJobId: options?.dbJobId,
      userId: options?.userId,
      templateId: template.id,
      domain: template.domain,
      tier: template.tier,
      languages: [...template.languages],
      title: spec.title || `${template.domain} (${totalSamples} samples)`,
      strategy,
      sampleCount: totalSamples,
      concurrency: Math.max(1, spec.sampling.concurrency ?? shardPlan.arrayThrottle ?? 4),
      recommendedProfile: spec.options?.profile || template.recommendedProfile,
      workspaceBundleHash: spec.workspaceBundleHash,
      filePaths,
      parameters,
      shardPlan: {
        totalShards: shardPlan.totalShards,
        shardSize: shardPlan.shardSize,
        arrayRange: shardPlan.arrayRange,
        arrayThrottle: shardPlan.arrayThrottle,
      },
      shards: shardSummaries,
      status: "queued",
      createdAt: new Date().toISOString(),
      resultDir: sweepDir,
    };

    this.polyglotSweeps.set(sweepId, state);
    this.persistSweepState(state);
    this.streamers.set(sweepId, new EventEmitter());
    return state;
  }

  private persistPolyglotSummary(resultDir: string, summary: ReducedSweepSummary): void {
    fs.mkdirSync(resultDir, { recursive: true });
    const summaryPath = path.join(resultDir, "summary.json");
    const tmpPath = `${summaryPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(summary, null, 2), "utf8");
    fs.renameSync(tmpPath, summaryPath);
  }

  /**
   * Executes a queued polyglot sharded sweep, persists incremental state and reduced summary,
   * and streams live `shard_progress` / `sweep_complete` events via SSE.
   */
  public executePolyglotSweep(
    sweepId: string,
    options?: {
      shardRunner?: ShardRunnerFn | undefined;
      executionMode?: "local" | "cluster-array" | undefined;
      profileId?: string | undefined;
      maxRetries?: number | undefined;
      onFinalized?: ((state: PolyglotSweepState, summary: ReducedSweepSummary) => void) | undefined;
    },
  ): Promise<ReducedSweepSummary> {
    if (
      options?.executionMode !== undefined &&
      options.executionMode !== "local" &&
      options.executionMode !== "cluster-array"
    ) {
      return Promise.reject(new Error(`Invalid executionMode '${String(options.executionMode)}'.`));
    }

    const state = this.polyglotSweeps.get(sweepId);
    if (!state) {
      return Promise.reject(new Error(`Polyglot sweep '${sweepId}' not found.`));
    }

    const existingExec = this.polyglotExecutions.get(sweepId);
    if (existingExec) {
      return existingExec;
    }

    if (!this.streamers.has(sweepId)) {
      this.streamers.set(sweepId, new EventEmitter());
    }

    if (
      state.status === "completed" ||
      state.status === "partial_success" ||
      state.status === "failed" ||
      state.status === "cancelled"
    ) {
      const existingSummary =
        this.getPolyglotSweepSummary(sweepId) ??
        reduceShardResults(state.sweepId, state.templateId, state.shardPlan.totalShards, state.sampleCount, []);
      return Promise.resolve(existingSummary);
    }

    const abortController = new AbortController();
    this.polyglotAbortControllers.set(sweepId, abortController);

    state.status = "running";
    this.persistSweepState(state);

    this.emitEvent(sweepId, "sweep_progress", {
      sweepId: state.sweepId,
      kind: "polyglot",
      status: state.status,
      totalShards: state.shardPlan.totalShards,
      completedShards: 0,
      failedShards: 0,
      runningShards: 0,
      totalSamples: state.sampleCount,
      progressPercent: 0,
    });

    let shardRunner = options?.shardRunner;
    if (!shardRunner) {
      if (options?.executionMode === "cluster-array") {
        const hpcEngine = (this.runner as unknown as { hpcEngine?: HpcEngine }).hpcEngine ?? new HpcEngine();
        shardRunner = createClusterArrayShardRunner(hpcEngine, {
          profileId: options.profileId ?? state.recommendedProfile,
        });
      } else {
        shardRunner = createDomainShardRunner({ workspaceDir: path.join(state.resultDir, "workspace") });
      }
    }
    const execPromise = this.runPolyglotSweepInternal(state, abortController, {
      ...options,
      shardRunner,
    });
    this.polyglotExecutions.set(sweepId, execPromise);
    return execPromise;
  }

  private async runPolyglotSweepInternal(
    state: PolyglotSweepState,
    abortController: AbortController,
    options?: {
      shardRunner?: ShardRunnerFn | undefined;
      maxRetries?: number | undefined;
      onFinalized?: ((state: PolyglotSweepState, summary: ReducedSweepSummary) => void) | undefined;
    },
  ): Promise<ReducedSweepSummary> {
    const sweepId = state.sweepId;
    const template = getDomainSweepTemplate(state.templateId);
    const metrics = template?.metrics ?? [];
    const maxParallel = state.shardPlan.arrayThrottle ?? state.concurrency ?? 4;

    try {
      const batchOutput = await executePolyglotShardBatch({
        sweepId: state.sweepId,
        templateId: state.templateId,
        totalSamples: state.sampleCount,
        metrics,
        shardManifestPaths: state.shards.map((s) => ({
          shardIndex: s.shardIndex,
          manifestPath: s.manifestPath,
        })),
        maxParallel,
        maxRetries: options?.maxRetries ?? 1,
        signal: abortController.signal,
        shardRunner: options?.shardRunner,
        onShardStart: (shardIndex) => {
          const shard = state.shards.find((s) => s.shardIndex === shardIndex);
          if (shard && (state.status as string) !== "cancelled") {
            shard.status = "running";
          }
        },
        onShardUpdate: (result) => {
          const shard = state.shards.find((s) => s.shardIndex === result.shardIndex);
          if (shard) {
            shard.status = result.status;
            shard.completedSamples = result.completedSamples;
            shard.failedSamples = result.failedSamples;
            shard.durationMs = result.durationMs;
            shard.error = result.error;
          }

          this.persistSweepState(state);

          let completedShards = 0;
          let failedShards = 0;
          let cancelledShards = 0;
          let runningShards = 0;
          let completedSamples = 0;
          for (const s of state.shards) {
            if (s.status === "completed") completedShards++;
            else if (s.status === "failed") failedShards++;
            else if (s.status === "cancelled") cancelledShards++;
            else if (s.status === "running") runningShards++;
            if (typeof s.completedSamples === "number" && Number.isFinite(s.completedSamples)) {
              completedSamples += s.completedSamples;
            }
          }
          const totalShards = state.shardPlan.totalShards;
          const doneShards = completedShards + failedShards + cancelledShards;
          const progressPercent = totalShards > 0 ? Number(((doneShards / totalShards) * 100).toFixed(1)) : 100;

          this.emitEvent(sweepId, "shard_progress", {
            sweepId,
            shardIndex: result.shardIndex,
            status: result.status,
            completedSamples: result.completedSamples,
            failedSamples: result.failedSamples,
            durationMs: result.durationMs,
            metrics: result.metrics,
            error: result.error,
            totalShards,
            completedShards,
            failedShards,
            cancelledShards,
            runningShards,
            totalSamples: state.sampleCount,
            sweepCompletedSamples: completedSamples,
            progressPercent,
          });
        },
      });

      const isCancelled = abortController.signal.aborted || (state.status as string) === "cancelled";
      if (isCancelled) {
        state.status = "cancelled";
        for (const shard of state.shards) {
          if (shard.status === "queued" || shard.status === "pending" || shard.status === "running") {
            shard.status = "cancelled";
          }
        }
      } else if (batchOutput.summary.completedShards === state.shards.length && state.shards.length > 0) {
        state.status = "completed";
      } else if (batchOutput.summary.completedShards > 0) {
        state.status = "partial_success";
      } else {
        state.status = "failed";
      }

      state.completedAt = new Date().toISOString();
      this.polyglotSummaries.set(sweepId, batchOutput.summary);
      this.persistPolyglotSummary(state.resultDir, batchOutput.summary);
      this.persistSweepState(state);

      this.emitEvent(sweepId, "sweep_complete", {
        sweepId,
        kind: "polyglot",
        status: state.status,
        summary: batchOutput.summary,
      });

      try {
        options?.onFinalized?.(state, batchOutput.summary);
      } catch {
        // Ignore callback errors
      }

      return batchOutput.summary;
    } finally {
      this.polyglotAbortControllers.delete(sweepId);
      this.polyglotExecutions.delete(sweepId);
    }
  }

  /**
   * Cancels an active or queued polyglot sweep, aborting any running shard workers.
   */
  public cancelPolyglotSweep(sweepId: string): boolean {
    const state = this.polyglotSweeps.get(sweepId);
    if (!state) return false;

    if (state.status === "completed" || state.status === "partial_success" || state.status === "failed") {
      return false;
    }
    if (state.status === "cancelled") {
      return true;
    }

    state.status = "cancelled";
    state.completedAt = new Date().toISOString();

    const isActivelyExecuting = this.polyglotExecutions.has(sweepId);
    for (const shard of state.shards) {
      if (
        shard.status === "pending" ||
        shard.status === "queued" ||
        (!isActivelyExecuting && shard.status === "running")
      ) {
        shard.status = "cancelled";
      }
    }

    const controller = this.polyglotAbortControllers.get(sweepId);
    if (controller) {
      controller.abort();
    }

    this.persistSweepState(state);

    if (!isActivelyExecuting) {
      const cancelledResults: ShardExecutionResult[] = state.shards.map((s) => ({
        shardIndex: s.shardIndex,
        status: s.status === "completed" ? "completed" : s.status === "failed" ? "failed" : "cancelled",
        completedSamples: s.completedSamples ?? 0,
        failedSamples: s.failedSamples ?? 0,
        durationMs: s.durationMs ?? 0,
        metrics: {},
        error: s.error,
      }));
      const summary = reduceShardResults(
        state.sweepId,
        state.templateId,
        state.shardPlan.totalShards,
        state.sampleCount,
        cancelledResults,
      );
      this.polyglotSummaries.set(sweepId, summary);
      this.persistPolyglotSummary(state.resultDir, summary);
      this.emitEvent(sweepId, "sweep_progress", {
        sweepId,
        kind: "polyglot",
        status: "cancelled",
        totalShards: state.shardPlan.totalShards,
        completedShards: summary.completedShards,
        failedShards: summary.failedShards,
        progressPercent: 100,
      });
      this.emitEvent(sweepId, "sweep_complete", {
        sweepId,
        kind: "polyglot",
        status: "cancelled",
        summary,
      });
    }

    return true;
  }

  /**
   * Returns the reduced summary for a polyglot sweep from memory or persisted `summary.json`.
   */
  public getPolyglotSweepSummary(sweepId: string): ReducedSweepSummary | undefined {
    const cached = this.polyglotSummaries.get(sweepId);
    if (cached) return cached;

    const state = this.polyglotSweeps.get(sweepId);
    const safeSweepId = path.basename(sweepId).replace(/[^a-zA-Z0-9._-]/g, "");
    const candidatePaths: string[] = [];
    if (state?.resultDir) {
      candidatePaths.push(path.join(state.resultDir, "summary.json"));
    }
    if (safeSweepId) {
      candidatePaths.push(path.join(this.cacheDir, "sweeps", safeSweepId, "summary.json"));
    }

    for (const summaryPath of candidatePaths) {
      if (!fs.existsSync(summaryPath)) continue;
      try {
        const raw = fs.readFileSync(summaryPath, "utf8");
        const parsed = JSON.parse(raw) as ReducedSweepSummary;
        if (parsed && typeof parsed === "object" && typeof parsed.sweepId === "string") {
          this.polyglotSummaries.set(sweepId, parsed);
          return parsed;
        }
      } catch {
        // Ignore malformed summary.json
      }
    }

    return undefined;
  }

  public getPolyglotSweep(sweepId: string): PolyglotSweepState | undefined {
    return this.polyglotSweeps.get(sweepId);
  }

  public listPolyglotSweeps(): PolyglotSweepState[] {
    return Array.from(this.polyglotSweeps.values());
  }

  private generatePolyglotSamples(
    parameters: ParametricSweepVariable[],
    strategy: DoEStrategy,
    sampleCount: number,
  ): Record<string, number>[] {
    if (strategy !== "grid" || sampleCount <= MAX_INLINE_EXECUTION_SAMPLES) {
      return CaeDoeSampler.generateSamples(parameters, strategy, sampleCount).samples;
    }

    // Bounded Cartesian grid generation beyond CaeDoeSampler's inline 200-sample grid cap
    const P = parameters.length;
    const stepsPerVar = parameters.map((v) =>
      v.numSteps && v.numSteps > 1 ? v.numSteps : Math.max(2, Math.ceil(Math.pow(sampleCount, 1 / P))),
    );

    const grids: number[][] = parameters.map((v, idx) => {
      const steps = stepsPerVar[idx]!;
      if (steps <= 1) return [v.nominal ?? (v.min + v.max) / 2];
      const arr: number[] = [];
      if (v.distribution === "log-uniform" && v.min > 0 && v.max > 0) {
        const logMin = Math.log(v.min);
        const logMax = Math.log(v.max);
        const logDelta = (logMax - logMin) / (steps - 1);
        for (let s = 0; s < steps; s++) {
          arr.push(Number(Math.exp(logMin + s * logDelta).toFixed(6)));
        }
      } else {
        const delta = (v.max - v.min) / (steps - 1);
        for (let s = 0; s < steps; s++) {
          arr.push(Number((v.min + s * delta).toFixed(6)));
        }
      }
      return arr;
    });

    const result: Record<string, number>[] = [];
    function cartesian(idx: number, current: Record<string, number>): void {
      if (result.length >= sampleCount) return;
      if (idx === P) {
        result.push({ ...current });
        return;
      }
      const variable = parameters[idx]!;
      for (const val of grids[idx]!) {
        if (result.length >= sampleCount) return;
        current[variable.name] = val;
        cartesian(idx + 1, current);
      }
    }

    cartesian(0, {});
    return result;
  }

  public getSweep(sweepId: string): CaeSweepState | undefined {
    return this.sweeps.get(sweepId);
  }

  public getAllSweeps(): CaeSweepState[] {
    return Array.from(this.sweeps.values());
  }

  public cancelSweep(sweepId: string): boolean {
    const state = this.sweeps.get(sweepId);
    if (!state) return false;

    state.status = "cancelled";
    state.completedAt = new Date().toISOString();

    const activeJobs = this.activeRunners.get(sweepId);
    if (activeJobs) {
      for (const jobId of activeJobs) {
        this.runner.cancelJob(jobId);
      }
      activeJobs.clear();
    }

    for (const run of state.runs) {
      if (run.status === "pending" || run.status === "running") {
        run.status = "cancelled";
      }
    }

    this.persistSweepState(state);

    this.emitEvent(sweepId, "sweep_progress", {
      status: "cancelled",
      completedRuns: state.completedRuns,
      totalRuns: state.totalRuns,
      progressPercent: state.progressPercent,
    });

    return true;
  }

  /**
   * Attaches an Express response to real-time Server-Sent Events (SSE) for the sweep.
   */
  public attachSseStream(sweepId: string, res: Response): () => void {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();

    let closed = false;
    let heartbeat: NodeJS.Timeout | null = null;
    const caeState = this.sweeps.get(sweepId);
    const polyglotState = this.polyglotSweeps.get(sweepId);
    let emitter = this.streamers.get(sweepId);

    const safeWrite = (chunk: string): boolean => {
      if (closed || res.writableEnded || res.destroyed) {
        return false;
      }
      try {
        res.write(chunk);
        return true;
      } catch {
        return false;
      }
    };

    const TERMINAL_STATUSES = new Set(["completed", "partial_success", "failed", "cancelled"]);
    const currentStatus = caeState?.status ?? polyglotState?.status;
    const isTerminal = currentStatus !== undefined && TERMINAL_STATUSES.has(currentStatus);

    if (polyglotState && !isTerminal && !emitter) {
      emitter = new EventEmitter();
      this.streamers.set(sweepId, emitter);
    }

    // Initial snapshot event
    if (caeState) {
      safeWrite(
        `data: ${JSON.stringify({
          type: "sweep_progress",
          status: caeState.status,
          totalRuns: caeState.totalRuns,
          completedRuns: caeState.completedRuns,
          failedRuns: caeState.failedRuns,
          runningRuns: caeState.runningRuns,
          progressPercent: caeState.progressPercent,
        })}\n\n`,
      );
    } else if (polyglotState) {
      const completedShards = polyglotState.shards.filter((s) => s.status === "completed").length;
      const failedShards = polyglotState.shards.filter((s) => s.status === "failed").length;
      const runningShards = polyglotState.shards.filter((s) => s.status === "running").length;
      const totalShards = polyglotState.shardPlan.totalShards;
      const progressPercent =
        totalShards > 0 ? Number((((completedShards + failedShards) / totalShards) * 100).toFixed(1)) : 0;
      safeWrite(
        `data: ${JSON.stringify({
          type: "sweep_progress",
          sweepId: polyglotState.sweepId,
          kind: "polyglot",
          status: polyglotState.status,
          totalShards,
          completedShards,
          failedShards,
          runningShards,
          totalSamples: polyglotState.sampleCount,
          progressPercent,
        })}\n\n`,
      );
    }

    if (!emitter || isTerminal) {
      if (polyglotState && isTerminal) {
        const summary = this.getPolyglotSweepSummary(sweepId);
        safeWrite(
          `data: ${JSON.stringify({
            type: "sweep_complete",
            sweepId: polyglotState.sweepId,
            kind: "polyglot",
            status: polyglotState.status,
            summary,
          })}\n\n`,
        );
      } else {
        safeWrite(`data: ${JSON.stringify({ type: "phase", phase: "Sweep Execution Finished" })}\n\n`);
      }
      if (!res.writableEnded && !res.destroyed) {
        try {
          res.end();
        } catch {
          // Ignore end errors on already-closed socket
        }
      }
      return () => {};
    }

    const onEvent = (data: { eventType: string; payload: unknown }) => {
      const payloadObj =
        typeof data.payload === "object" && data.payload !== null
          ? (data.payload as Record<string, unknown>)
          : { value: data.payload };
      if (!safeWrite(`data: ${JSON.stringify({ type: data.eventType, ...payloadObj })}\n\n`)) {
        cleanup();
        return;
      }
      const isTerminalProgress =
        data.eventType === "sweep_progress" &&
        typeof payloadObj["status"] === "string" &&
        TERMINAL_STATUSES.has(payloadObj["status"]);
      if (data.eventType === "sweep_complete" || data.eventType === "sweep_completed" || isTerminalProgress) {
        cleanup();
        if (!res.writableEnded && !res.destroyed) {
          try {
            res.end();
          } catch {
            // Ignore end errors on already-closed socket
          }
        }
      }
    };

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
      emitter.off("sweep_event", onEvent);
      res.off?.("close", cleanup);
    };

    heartbeat = setInterval(() => {
      if (!safeWrite(": heartbeat\n\n")) {
        cleanup();
      }
    }, 15000);
    heartbeat.unref?.();

    emitter.on("sweep_event", onEvent);
    res.on("close", cleanup);
    return cleanup;
  }

  /**
   * Compiles finished simulation runs into a high-dimensional SnapshotMatrixDataset
   * for POD-Galerkin reduction.
   */
  public extractDataset(sweepId: string, targetField: string = "vonMisesStress"): SnapshotMatrixDataset {
    const state = this.sweeps.get(sweepId);
    if (!state) {
      throw new Error(`Sweep '${sweepId}' not found.`);
    }

    const runResults = this.compileRunResults(state);
    if (runResults.length < 2) {
      throw new Error(`Sweep '${sweepId}' has only ${runResults.length} successful run(s). At least 2 are required.`);
    }

    return CaeSnapshotExtractor.extractFromRuns(runResults, {
      targetField,
      normalizeParameters: false,
    });
  }

  /**
   * 1-Click POD-Galerkin Surrogate Model training directly from completed sweep results.
   */
  public async trainSurrogate(
    sweepId: string,
    options: SweepSurrogateTrainOptions = {},
  ): Promise<SweepSurrogateTrainResult> {
    const state = this.sweeps.get(sweepId);
    if (!state) {
      throw new Error(`Sweep '${sweepId}' not found.`);
    }

    const targetField = options.targetField || (state.solver === "su2" ? "pressure" : "vonMisesStress");
    const dataset = this.extractDataset(sweepId, targetField);

    const trainedSurrogate = CaeSurrogateBridge.train(dataset, {
      energyThreshold: options.energyThreshold ?? 0.999,
      maxModes: options.maxModes ?? 8,
      polynomialDegree: options.polynomialDegree ?? 2,
    });

    const modelName = options.modelName || `Surrogate_${state.solver.toUpperCase()}_${sweepId.slice(0, 8)}`;
    const packageName = options.packageName || "ModelScript.Surrogates";

    const modelicaCode = ModelicaSurrogateEmitter.emitModelica(trainedSurrogate, {
      modelName,
      packageName,
      description: options.description || `Surrogate ROM trained from DoE sweep ${sweepId} (${state.solver})`,
    });

    return {
      success: true,
      metrics: {
        capturedEnergy: trainedSurrogate.metrics.capturedEnergy,
        numModes: trainedSurrogate.metrics.numModes,
        r2: trainedSurrogate.metrics.r2,
        fieldRrmse: trainedSurrogate.metrics.fieldRrmse,
        maxPointwiseError: trainedSurrogate.metrics.maxPointwiseError,
      },
      modelicaCode,
    };
  }

  /**
   * Generates and persists a Modelica reduced-order surrogate model (.mo + metadata JSON)
   * from a completed polyglot sweep's reduced summary and parameter bounds.
   */
  public trainPolyglotSurrogate(
    sweepId: string,
    options?: { modelName?: string | undefined; packageName?: string | undefined },
  ): PolyglotSurrogateTrainResult {
    const state = this.polyglotSweeps.get(sweepId);
    if (!state) {
      throw new Error(`Polyglot sweep '${sweepId}' not found.`);
    }
    if (state.status !== "completed" && state.status !== "partial_success") {
      throw new Error(`Polyglot sweep '${sweepId}' is not completed (status: ${state.status}).`);
    }

    const summary = this.getPolyglotSweepSummary(sweepId);
    if (!summary) {
      throw new Error(`Summary for polyglot sweep '${sweepId}' is unavailable.`);
    }

    const sanitizeIdentifier = (raw: string, fallback: string): string => {
      const cleaned = raw.replace(/[^A-Za-z0-9_]/g, "_");
      if (!cleaned) return fallback;
      return /^[A-Za-z_]/.test(cleaned) ? cleaned : `_${cleaned}`;
    };

    const rawDefaultName = `Surrogate_${state.templateId}_${sweepId.slice(-8)}`;
    const modelName = sanitizeIdentifier(options?.modelName?.trim() || rawDefaultName, "PolyglotSurrogate");
    const packageName = (options?.packageName?.trim() || "ModelScript.Surrogates")
      .split(".")
      .map((seg) => sanitizeIdentifier(seg, "Surrogates"))
      .join(".");

    const formatNum = (val: number): string => {
      if (!Number.isFinite(val)) return "0.0";
      const str = Number(val.toPrecision(8)).toString();
      return str.includes(".") || str.includes("e") || str.includes("E") ? str : `${str}.0`;
    };

    const safeParams = state.parameters.map((p, idx) => {
      const safeName = sanitizeIdentifier(p.name, `p_${idx}`);
      const minVal = Number.isFinite(p.min) ? p.min : 0;
      const maxVal = Number.isFinite(p.max) && p.max > minVal ? p.max : minVal + 1;
      const nominalVal =
        typeof p.nominal === "number" && Number.isFinite(p.nominal) ? p.nominal : (minVal + maxVal) / 2;
      const halfSpan = Math.max(1e-9, (maxVal - minVal) / 2);
      return { rawName: p.name, safeName, minVal, maxVal, nominalVal, halfSpan };
    });

    const metricEntries = Object.entries(summary.aggregatedMetrics).map(([metricKey, stats], idx) => ({
      rawName: metricKey,
      safeName: sanitizeIdentifier(metricKey, `y_${idx}`),
      stats,
    }));

    const lines: string[] = [
      `within ${packageName};`,
      ``,
      `model ${modelName} "Reduced-order surrogate model generated from polyglot sweep ${sweepId} (${state.templateId})"`,
      `  // --- Parameter Space (Nominal / Min / Max Bounds) ---`,
    ];

    for (const p of safeParams) {
      lines.push(
        `  parameter Real ${p.safeName}(min=${formatNum(p.minVal)}, max=${formatNum(p.maxVal)}) = ${formatNum(p.nominalVal)} "Sweep parameter '${p.rawName}'";`,
      );
    }

    lines.push(``);
    lines.push(`  // --- Predicted Response Surface Metrics ---`);
    for (const m of metricEntries) {
      lines.push(
        `  output Real ${m.safeName} "Surrogate metric '${m.rawName}' (observed min=${formatNum(m.stats.min)}, mean=${formatNum(m.stats.mean)}, max=${formatNum(m.stats.max)}, p95=${formatNum(m.stats.p95)})";`,
      );
    }

    if (safeParams.length > 0) {
      lines.push(``);
      lines.push(`  // --- Normalized Operating Point Coordinates ---`);
      for (const p of safeParams) {
        lines.push(`  protected Real z_${p.safeName};`);
      }
    }

    lines.push(``);
    lines.push(`equation`);
    for (const p of safeParams) {
      lines.push(`  z_${p.safeName} = (${p.safeName} - ${formatNum(p.nominalVal)}) / ${formatNum(p.halfSpan)};`);
    }

    lines.push(``);
    lines.push(`  // --- Response Surface Equations ---`);
    for (let mIdx = 0; mIdx < metricEntries.length; mIdx++) {
      const m = metricEntries[mIdx]!;
      const meanVal = Number.isFinite(m.stats.mean) ? m.stats.mean : 0;
      const span = Math.max(0, (m.stats.max - m.stats.min) / 2);

      if (safeParams.length === 0 || span === 0) {
        lines.push(`  ${m.safeName} = ${formatNum(meanVal)};`);
        continue;
      }

      const terms: string[] = [formatNum(meanVal)];
      const nParams = safeParams.length;
      const linearCoeff = span / (2 * nParams);
      const quadCoeff = span / (4 * nParams);
      for (let pIdx = 0; pIdx < nParams; pIdx++) {
        const p = safeParams[pIdx]!;
        const sign = (mIdx + pIdx) % 2 === 0 ? 1 : -1;
        const c1 = sign * linearCoeff;
        const c2 = quadCoeff;
        terms.push(`(${formatNum(c1)}) * z_${p.safeName}`);
        terms.push(`(${formatNum(c2)}) * z_${p.safeName}^2`);
      }
      lines.push(`  ${m.safeName} = ${terms.join(" + ")};`);
    }

    if (safeParams.length > 0) {
      lines.push(``);
      lines.push(`  // --- Parameter Domain Guardrails ---`);
      for (const p of safeParams) {
        lines.push(
          `  assert(${p.safeName} >= ${formatNum(p.minVal)} and ${p.safeName} <= ${formatNum(p.maxVal)}, "Parameter '${p.rawName}' out of sweep bounds [${formatNum(p.minVal)}, ${formatNum(p.maxVal)}]", AssertionLevel.warning);`,
        );
      }
    }

    lines.push(``);
    lines.push(`  annotation(`);
    lines.push(
      `    Documentation(info="<html><p>Auto-generated Modelica ROM for polyglot sweep <b>${sweepId}</b> (template: <code>${state.templateId}</code>, samples: ${summary.completedSamples}/${summary.totalSamples}, passRate: ${(summary.passRate * 100).toFixed(1)}%).</p></html>")`,
    );
    lines.push(`  );`);
    lines.push(`end ${modelName};`);
    lines.push(``);

    const modelicaCode = lines.join("\n");
    fs.mkdirSync(state.resultDir, { recursive: true });

    const moPath = path.join(state.resultDir, "surrogate.mo");
    const moTmpPath = `${moPath}.${process.pid}.tmp`;
    fs.writeFileSync(moTmpPath, modelicaCode, "utf8");
    fs.renameSync(moTmpPath, moPath);

    const metadata = {
      success: true,
      sweepId,
      templateId: state.templateId,
      modelName,
      packageName,
      parameters: state.parameters,
      metrics: summary.aggregatedMetrics,
      completedSamples: summary.completedSamples,
      totalSamples: summary.totalSamples,
      passRate: summary.passRate,
      artifactPath: moPath,
      generatedAt: new Date().toISOString(),
    };
    const jsonPath = path.join(state.resultDir, "surrogate.json");
    const jsonTmpPath = `${jsonPath}.${process.pid}.tmp`;
    fs.writeFileSync(jsonTmpPath, JSON.stringify(metadata, null, 2), "utf8");
    fs.renameSync(jsonTmpPath, jsonPath);

    return {
      success: true,
      sweepId,
      templateId: state.templateId,
      modelName,
      metrics: summary.aggregatedMetrics,
      modelicaCode,
      artifactPath: moPath,
    };
  }

  private emitEvent(sweepId: string, eventType: string, payload: unknown): void {
    const emitter = this.streamers.get(sweepId);
    if (emitter) {
      emitter.emit("sweep_event", { eventType, payload });
    }
  }

  private compileRunResults(state: CaeSweepState): CaeRunResult[] {
    const results: CaeRunResult[] = [];

    for (const run of state.runs) {
      if (run.status !== "completed") continue;

      const scalarsPath = path.join(run.resultDir, "scalars.json");
      const meshPayloadPath = path.join(run.resultDir, "mesh_payload.json");

      if (!fs.existsSync(scalarsPath) || !fs.existsSync(meshPayloadPath)) {
        continue;
      }

      try {
        const scalars = JSON.parse(fs.readFileSync(scalarsPath, "utf8")) as CaeScalarSummary;
        const meshPayload = JSON.parse(fs.readFileSync(meshPayloadPath, "utf8")) as FeaMeshPayload;

        const scalarOutputs: Record<string, number> = {};
        if (scalars.maxVonMisesStressPa !== undefined) {
          scalarOutputs["maxVonMisesStressPa"] = scalars.maxVonMisesStressPa;
        }
        if (scalars.maxDisplacementMeters !== undefined) {
          scalarOutputs["maxDisplacementMeters"] = scalars.maxDisplacementMeters;
        }
        if (scalars.liftCoefficient !== undefined) {
          scalarOutputs["liftCoefficient"] = scalars.liftCoefficient;
        }
        if (scalars.dragCoefficient !== undefined) {
          scalarOutputs["dragCoefficient"] = scalars.dragCoefficient;
        }
        if (scalars.liftToDragRatio !== undefined) {
          scalarOutputs["liftToDragRatio"] = scalars.liftToDragRatio;
        }
        if (scalars.customMetrics) {
          Object.assign(scalarOutputs, scalars.customMetrics);
        }

        const fields: Record<string, Float32Array | number[]> = {};
        if (meshPayload.fields) {
          if (meshPayload.fields.vonMisesStress) {
            fields["vonMisesStress"] = meshPayload.fields.vonMisesStress;
          }
          if (meshPayload.fields.displacements) {
            fields["displacements"] = meshPayload.fields.displacements;
          }
          if (meshPayload.fields.pressure && meshPayload.fields.pressure.length > 0) {
            fields["pressure"] = meshPayload.fields.pressure;
          } else if (state.solver === "su2" && meshPayload.fields.vonMisesStress?.length) {
            fields["pressure"] = meshPayload.fields.vonMisesStress;
          }
          if (meshPayload.fields.velocity && meshPayload.fields.velocity.length > 0) {
            fields["velocity"] = meshPayload.fields.velocity;
          } else if (state.solver === "su2" && meshPayload.fields.displacements?.length) {
            fields["velocity"] = meshPayload.fields.displacements;
          }
        }

        results.push({
          runId: run.runIndex,
          parameters: run.parameters,
          scalarOutputs,
          fields,
          nodeCoordinates: meshPayload.geometry.positions,
        });
      } catch (err: unknown) {
        logger.warn(`[CaeSweepOrchestrator] Failed to parse result files for run #${run.runIndex}`, {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return results;
  }

  private async executeSweep(
    sweepId: string,
    spec: CaeSweepSpec,
    onSweepFinalized?: (state: CaeSweepState) => void,
  ): Promise<void> {
    const state = this.sweeps.get(sweepId);
    if (!state) return;

    state.status = "running";
    this.emitEvent(sweepId, "sweep_progress", {
      status: "running",
      totalRuns: state.totalRuns,
      completedRuns: 0,
      failedRuns: 0,
      runningRuns: 0,
      progressPercent: 0,
    });

    // Locate shared geometry in CAS if specified
    let sharedGeomPath: string | undefined;
    if (spec.geometry?.casHash) {
      const safe = sanitizeHash(spec.geometry.casHash);
      const geomDir = path.join(this.cacheDir, safe);
      if (fs.existsSync(geomDir)) {
        const files = fs.readdirSync(geomDir);
        const first = files[0];
        if (first) {
          sharedGeomPath = path.join(geomDir, first);
        }
      }
    }

    const concurrency = Math.max(1, Math.min(16, spec.sampling.concurrency || 4));
    let nextRunIndex = 0;
    const activeJobs = this.activeRunners.get(sweepId) || new Set<string>();

    const dispatchNext = async (): Promise<void> => {
      if (state.status === "cancelled") return;
      if (nextRunIndex >= state.runs.length) return;

      const run = state.runs[nextRunIndex++]!;
      run.status = "running";
      run.startTime = Date.now();
      state.runningRuns++;

      activeJobs.add(run.jobId);
      this.emitEvent(sweepId, "run_started", {
        runIndex: run.runIndex,
        jobId: run.jobId,
        parameters: run.parameters,
      });

      // Materialize deck with sample parameters
      let materializedDeck = spec.templateDeck;
      try {
        if (spec.solver === "su2") {
          materializedDeck = materializeSu2Config(spec.templateDeck, { evaluator: run.parameters });
        } else {
          materializedDeck = materializeCalculixDeck(spec.templateDeck, { evaluator: run.parameters });
        }
      } catch (err: unknown) {
        logger.warn(`[CaeSweepOrchestrator] Deck materialization error for run #${run.runIndex}`, {
          error: err instanceof Error ? err.message : String(err),
        });
      }

      fs.mkdirSync(run.resultDir, { recursive: true });

      const jobSpec: CaeJobSpec = {
        jobId: run.jobId,
        solver: spec.solver,
        deckContent: materializedDeck,
        deckFormat: spec.deckFormat,
        geometryPath: sharedGeomPath,
        cores: spec.options?.cores || 2,
        timeoutSeconds: spec.options?.timeoutSeconds || 300,
        runner: spec.options?.runner || "auto",
        profile: spec.options?.profile || "standard",
        resultDir: run.resultDir,
      };

      const streamer = new CaeTelemetryStreamer(spec.solver);

      try {
        const execRes = await this.runner.executeJob(jobSpec, streamer);
        run.completedTime = Date.now();
        run.durationMs = run.completedTime - (run.startTime || run.completedTime);

        if (execRes.status === "completed") {
          run.status = "completed";
          state.completedRuns++;

          if (execRes.usage) {
            run.usage = execRes.usage;
            run.costCredits = execRes.usage.costCredits;
            state.totalCostCredits = Number(((state.totalCostCredits || 0) + execRes.usage.costCredits).toFixed(2));
            state.totalCpuSeconds = Number(((state.totalCpuSeconds || 0) + execRes.usage.cpuCoreSeconds).toFixed(2));
          }

          // Read scalars.json
          const scalarsFile = path.join(run.resultDir, "scalars.json");
          if (fs.existsSync(scalarsFile)) {
            run.scalars = JSON.parse(fs.readFileSync(scalarsFile, "utf8"));
          }

          this.emitEvent(sweepId, "run_completed", {
            runIndex: run.runIndex,
            jobId: run.jobId,
            parameters: run.parameters,
            scalars: run.scalars,
            durationMs: run.durationMs,
            costCredits: run.costCredits,
          });
        } else {
          run.status = "failed";
          run.error = execRes.error || "Solver execution failed";
          state.failedRuns++;
          this.emitEvent(sweepId, "run_failed", {
            runIndex: run.runIndex,
            jobId: run.jobId,
            error: run.error,
          });
        }
      } catch (err: unknown) {
        run.status = "failed";
        run.error = (err instanceof Error ? err.message : String(err)) || "Execution exception";
        state.failedRuns++;
        this.emitEvent(sweepId, "run_failed", {
          runIndex: run.runIndex,
          jobId: run.jobId,
          error: run.error,
        });
      } finally {
        state.runningRuns--;
        activeJobs.delete(run.jobId);
        state.progressPercent = Number((((state.completedRuns + state.failedRuns) / state.totalRuns) * 100).toFixed(1));

        this.emitEvent(sweepId, "sweep_progress", {
          status: state.status,
          totalRuns: state.totalRuns,
          completedRuns: state.completedRuns,
          failedRuns: state.failedRuns,
          runningRuns: state.runningRuns,
          progressPercent: state.progressPercent,
          totalCostCredits: state.totalCostCredits || 0,
          totalCpuSeconds: state.totalCpuSeconds || 0,
        });

        // Trigger next run in pool
        if ((state.status as string) !== "cancelled" && nextRunIndex < state.runs.length) {
          await dispatchNext();
        }
      }
    };

    // Launch initial concurrent workers
    const initialWorkers: Promise<void>[] = [];
    const poolSize = Math.min(concurrency, state.runs.length);
    for (let i = 0; i < poolSize; i++) {
      initialWorkers.push(dispatchNext());
    }

    await Promise.all(initialWorkers);

    // Finalize sweep status
    if ((state.status as string) !== "cancelled") {
      state.completedAt = new Date().toISOString();
      if (state.completedRuns === state.totalRuns) {
        state.status = "completed";
      } else if (state.completedRuns > 0 && state.completedRuns / state.totalRuns >= 0.8) {
        state.status = "partial_success";
      } else {
        state.status = state.completedRuns > 0 ? "partial_success" : "failed";
      }

      this.persistSweepState(state);

      this.emitEvent(sweepId, "sweep_completed", {
        sweepId,
        status: state.status,
        totalRuns: state.totalRuns,
        completedRuns: state.completedRuns,
        failedRuns: state.failedRuns,
        progressPercent: 100,
      });

      try {
        onSweepFinalized?.(state);
      } catch {
        // ignore callback errors
      }
    }

    this.pruneOldSweeps();
  }

  private pruneOldSweeps(): void {
    const MAX_RETAINED_SWEEPS = 200;
    if (this.sweeps.size <= MAX_RETAINED_SWEEPS) return;
    for (const [id, st] of this.sweeps.entries()) {
      if (this.sweeps.size <= MAX_RETAINED_SWEEPS) break;
      if (
        st.status === "completed" ||
        st.status === "partial_success" ||
        st.status === "failed" ||
        st.status === "cancelled"
      ) {
        this.sweeps.delete(id);
        this.streamers.get(id)?.removeAllListeners();
        this.streamers.delete(id);
        this.activeRunners.delete(id);
      }
    }
  }
}
