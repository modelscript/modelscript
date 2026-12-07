// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from "node:fs";
import path from "node:path";
import { getComputeProfile } from "./compute-profiles.js";
import { computeShardPlan, getDomainSweepTemplate } from "./domain-sweep-templates.js";
import type { HpcEngine } from "./hpc-engine.js";
import type { HpcJobSpec } from "./hpc-types.js";

export interface MetricSummary {
  min: number;
  max: number;
  mean: number;
  p95: number;
  violationCount: number;
}

export interface ShardExecutionResult {
  shardIndex: number;
  status: "completed" | "failed" | "cancelled";
  completedSamples: number;
  failedSamples: number;
  durationMs: number;
  metrics: Record<string, MetricSummary>;
  error?: string | undefined;
}

export interface ReducedSweepSummary {
  sweepId: string;
  templateId: string;
  totalShards: number;
  completedShards: number;
  failedShards: number;
  totalSamples: number;
  completedSamples: number;
  passRate: number;
  aggregatedMetrics: Record<string, MetricSummary>;
  generatedAt: string;
}

export interface ShardRunnerContext {
  sweepId: string;
  templateId: string;
  shardIndex: number;
  manifestPath: string;
  manifest: Record<string, unknown>;
  metrics: string[];
  signal: AbortSignal;
  outputDir?: string | undefined;
  shardDir?: string | undefined;
}

export type ShardRunnerFn = (ctx: ShardRunnerContext) => Promise<ShardExecutionResult>;

export interface ExecutePolyglotShardBatchOptions {
  sweepId: string;
  templateId: string;
  totalSamples: number;
  metrics: string[];
  shardManifestPaths: Array<{ shardIndex: number; manifestPath: string }>;
  maxParallel?: number | undefined;
  maxRetries?: number | undefined;
  signal?: AbortSignal | undefined;
  shardRunner?: ShardRunnerFn | undefined;
  onShardStart?: ((shardIndex: number) => void) | undefined;
  onShardUpdate?: ((result: ShardExecutionResult) => void) | undefined;
}

export interface ExecutePolyglotShardBatchOutput {
  results: ShardExecutionResult[];
  summary: ReducedSweepSummary;
  cancelled: boolean;
}

export interface PolyglotSweepEstimate {
  templateId: string;
  totalSamples: number;
  totalShards: number;
  shardSize: number;
  maxParallelShards: number;
  profileId: string;
  perSampleSeconds: number;
  desktopBaselineSeconds: number;
  estimatedWallClockSeconds: number;
  estimatedCpuCoreHours: number;
  estimatedCredits: number;
  estimatedSpeedupFactor: number;
  arrayDirective: string;
}

const DEFAULT_MAX_PARALLEL_SHARDS = 16;

const TEMPLATE_PER_SAMPLE_SECONDS: Readonly<Record<string, number>> = {
  "psse-n1": 0.25,
  "pscad-scr-lvrt": 2.0,
  "opendss-hosting": 0.3,
  "modelica-uq": 0.5,
  "ssp-cosim-uq": 0.8,
  "ampl-scenario-opt": 0.6,
  "rlvr-harness-train": 0.4,
  "spice-pvt": 0.2,
  "kicad-tolerance": 0.15,
  "telecom-rf-siting": 0.4,
  "olga-flow-assurance": 1.5,
  "lps-surge": 0.4,
  "adas-openscenario": 1.2,
  "gensys-homologation": 1.5,
  "cad-cae-parametric": 5.0,
  "nuclear-bepu-wilks": 4.0,
  "pharma-poppk": 0.1,
  "water-climate-ensemble": 1.0,
};

/**
 * Estimates wall-clock runtime, core-hours, credit cost, speedup, and Slurm array directive
 * for a polyglot parameter sweep before cluster dispatch.
 */
export function estimatePolyglotSweepCost(options: {
  templateId: string;
  sampleCount: number;
  shardSize?: number | undefined;
  maxParallelShards?: number | undefined;
  profileId?: string | undefined;
}): PolyglotSweepEstimate {
  const template = getDomainSweepTemplate(options.templateId);
  if (!template) {
    throw new Error(`Unknown domain sweep template '${options.templateId}'.`);
  }

  if (
    options.maxParallelShards !== undefined &&
    (typeof options.maxParallelShards !== "number" ||
      !Number.isFinite(options.maxParallelShards) ||
      options.maxParallelShards < 1)
  ) {
    throw new Error("Invalid maxParallelShards: must be a finite number >= 1.");
  }

  const profile = getComputeProfile(options.profileId ?? template.recommendedProfile);
  const requestedShardSize = options.shardSize ?? template.defaultShardSize;
  const initialPlan = computeShardPlan(options.sampleCount, requestedShardSize, options.maxParallelShards);
  const effectiveMaxParallel =
    initialPlan.arrayThrottle ?? Math.min(initialPlan.totalShards, DEFAULT_MAX_PARALLEL_SHARDS);
  const plan =
    initialPlan.arrayThrottle !== undefined
      ? initialPlan
      : computeShardPlan(options.sampleCount, requestedShardSize, effectiveMaxParallel);

  const totalSamples = Math.floor(options.sampleCount);
  const perSampleSeconds = TEMPLATE_PER_SAMPLE_SECONDS[template.id] ?? 0.5;
  const desktopBaselineSeconds = Number((totalSamples * perSampleSeconds).toFixed(2));

  const coresPerTask = Math.max(1, (profile.nodes ?? 1) * (profile.tasksPerNode ?? 1) * (profile.cpus ?? 1));
  const gpuMultiplier = profile.gpus && profile.gpus > 0 ? 1 + 0.5 * profile.gpus : 1;
  const effectiveWorkersPerShard = Math.min(plan.shardSize, coresPerTask);
  const intraShardSpeedup = (1 + 0.75 * (effectiveWorkersPerShard - 1)) * gpuMultiplier;
  const shardStartupSeconds = 0.5;

  let maxShardSamples = 0;
  for (const slice of plan.shards) {
    if (slice.count > maxShardSamples) {
      maxShardSamples = slice.count;
    }
  }

  const perShardSeconds = shardStartupSeconds + (maxShardSamples * perSampleSeconds) / intraShardSpeedup;
  const activeParallelShards = Math.min(plan.totalShards, effectiveMaxParallel);
  const waves = Math.ceil(plan.totalShards / Math.max(1, activeParallelShards));
  const estimatedWallClockSeconds = Number((waves * perShardSeconds).toFixed(2));

  const totalNodeSeconds =
    (totalSamples * perSampleSeconds) / intraShardSpeedup + plan.totalShards * shardStartupSeconds;
  const totalNodeHours = totalNodeSeconds / 3600;
  const estimatedCpuCoreHours = Number((totalNodeHours * coresPerTask).toFixed(4));
  const estimatedCredits = Number(Math.max(0.01, totalNodeHours * profile.costCreditsPerHour).toFixed(2));
  const estimatedSpeedupFactor = Number(
    (desktopBaselineSeconds / Math.max(0.01, estimatedWallClockSeconds)).toFixed(2),
  );
  const arrayDirective = `#SBATCH --array=${plan.arrayRange}%${plan.arrayThrottle}`;

  return {
    templateId: template.id,
    totalSamples,
    totalShards: plan.totalShards,
    shardSize: plan.shardSize,
    maxParallelShards: effectiveMaxParallel,
    profileId: profile.id,
    perSampleSeconds,
    desktopBaselineSeconds,
    estimatedWallClockSeconds,
    estimatedCpuCoreHours,
    estimatedCredits,
    estimatedSpeedupFactor,
    arrayDirective,
  };
}

function normalizeClusterShardMetrics(rawMetrics: unknown): Record<string, MetricSummary> {
  const normalized: Record<string, MetricSummary> = {};
  if (!rawMetrics || typeof rawMetrics !== "object") return normalized;

  for (const [key, val] of Object.entries(rawMetrics as Record<string, unknown>)) {
    if (!val || typeof val !== "object") continue;
    const m = val as Record<string, unknown>;
    const min = typeof m["min"] === "number" && Number.isFinite(m["min"]) ? m["min"] : 0;
    const max = typeof m["max"] === "number" && Number.isFinite(m["max"]) ? m["max"] : 0;
    const mean = typeof m["mean"] === "number" && Number.isFinite(m["mean"]) ? m["mean"] : 0;
    const p95 = typeof m["p95"] === "number" && Number.isFinite(m["p95"]) ? m["p95"] : mean;
    const violationCount =
      typeof m["violationCount"] === "number" && Number.isFinite(m["violationCount"])
        ? Math.max(0, Math.round(m["violationCount"]))
        : 0;
    normalized[key] = { min, max, mean, p95, violationCount };
  }

  return normalized;
}

/**
 * Creates a `ShardRunnerFn` that dispatches each shard to a multi-node cluster backend
 * via `HpcEngine` (Slurm, Slurm REST, PBS, K8s Indexed Job, etc.) using job array directives
 * and reads the shard summary JSON emitted by `msx-hpc-worker`.
 */
export function createClusterArrayShardRunner(
  hpcEngine: HpcEngine,
  options?: { workerCommand?: string | undefined; profileId?: string | undefined; pollIntervalMs?: number | undefined },
): ShardRunnerFn {
  const workerCommand = options?.workerCommand ?? "msx-hpc-worker";
  const pollIntervalMs = options?.pollIntervalMs ?? 50;

  return async (ctx) => {
    const startedAt = Date.now();
    const rawSamples = Array.isArray(ctx.manifest["samples"]) ? ctx.manifest["samples"] : [];
    const manifestCount =
      typeof ctx.manifest["count"] === "number" && Number.isFinite(ctx.manifest["count"])
        ? Math.max(0, Math.floor(ctx.manifest["count"]))
        : rawSamples.length;

    if (ctx.signal.aborted) {
      return makeCancelledResult(ctx.shardIndex, 0);
    }

    const rawArrayRange = ctx.manifest["arrayRange"];
    const arrayRange =
      typeof rawArrayRange === "string" && /^\d+(-\d+)?(:\d+)?$/.test(rawArrayRange.trim())
        ? rawArrayRange.trim()
        : String(ctx.shardIndex);

    const rawThrottle = ctx.manifest["arrayThrottle"] ?? ctx.manifest["maxParallelShards"];
    const arrayThrottle =
      typeof rawThrottle === "number" && Number.isFinite(rawThrottle)
        ? Math.max(1, Math.min(10000, Math.floor(rawThrottle)))
        : 1;

    const workingDir = path.join(path.dirname(ctx.manifestPath), `shard-${ctx.shardIndex}-job`);
    fs.mkdirSync(workingDir, { recursive: true });
    const outSummaryPath = path.join(workingDir, `shard-${ctx.shardIndex}-summary.json`);

    const safeSweepId = ctx.sweepId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 32) || "sweep";
    const jobId = `pshard-${safeSweepId}-${ctx.shardIndex}`;

    const spec: HpcJobSpec = {
      jobId,
      name: jobId,
      command: workerCommand,
      args: ["--manifest", ctx.manifestPath, "--shard-index", String(ctx.shardIndex), "--out-summary", outSummaryPath],
      workingDir,
      profileId: options?.profileId,
      resources: {
        arrayRange,
        arrayThrottle,
        ...(manifestCount > 0 ? { shardSize: manifestCount } : {}),
      },
      env: {
        MSX_SWEEP_ID: ctx.sweepId,
        MSX_TEMPLATE_ID: ctx.templateId,
        MSX_SHARD_INDEX: String(ctx.shardIndex),
      },
    };

    let nativeJobId: string | undefined;
    try {
      const { submission, profile } = await hpcEngine.submitJob(spec, options?.profileId);
      nativeJobId = submission.nativeJobId;

      const usage = await hpcEngine.waitForCompletion(nativeJobId, workingDir, profile, undefined, pollIntervalMs, {
        signal: ctx.signal,
      });

      if (ctx.signal.aborted) {
        return makeCancelledResult(ctx.shardIndex, Math.max(0, Date.now() - startedAt));
      }

      if (usage.exitCode !== undefined && usage.exitCode !== 0) {
        return {
          shardIndex: ctx.shardIndex,
          status: "failed",
          completedSamples: 0,
          failedSamples: manifestCount,
          durationMs: Math.max(
            1,
            usage.wallClockSeconds > 0 ? Math.round(usage.wallClockSeconds * 1000) : Date.now() - startedAt,
          ),
          metrics: {},
          error: `Cluster worker exited with code ${usage.exitCode}`,
        };
      }

      if (!fs.existsSync(outSummaryPath)) {
        return {
          shardIndex: ctx.shardIndex,
          status: "failed",
          completedSamples: 0,
          failedSamples: manifestCount,
          durationMs: Math.max(1, Date.now() - startedAt),
          metrics: {},
          error: `Missing shard summary output at '${outSummaryPath}'`,
        };
      }

      const rawSummary = await fs.promises.readFile(outSummaryPath, "utf8");
      const parsed = JSON.parse(rawSummary) as Record<string, unknown>;
      const rawStatus = parsed["status"];
      const status: ShardExecutionResult["status"] =
        rawStatus === "completed" || rawStatus === "failed" || rawStatus === "cancelled" ? rawStatus : "completed";

      const completedSamples =
        typeof parsed["completedSamples"] === "number" && Number.isFinite(parsed["completedSamples"])
          ? Math.max(0, Math.floor(parsed["completedSamples"]))
          : status === "completed"
            ? manifestCount
            : 0;
      const failedSamples =
        typeof parsed["failedSamples"] === "number" && Number.isFinite(parsed["failedSamples"])
          ? Math.max(0, Math.floor(parsed["failedSamples"]))
          : status === "failed"
            ? manifestCount
            : 0;

      return {
        shardIndex: typeof parsed["shardIndex"] === "number" ? parsed["shardIndex"] : ctx.shardIndex,
        status,
        completedSamples,
        failedSamples,
        durationMs:
          typeof parsed["durationMs"] === "number" && Number.isFinite(parsed["durationMs"])
            ? Math.max(1, Math.round(parsed["durationMs"]))
            : Math.max(1, Date.now() - startedAt),
        metrics: normalizeClusterShardMetrics(parsed["metrics"]),
        ...(typeof parsed["error"] === "string" ? { error: parsed["error"] } : {}),
      };
    } catch (err: unknown) {
      if (ctx.signal.aborted || (err instanceof Error && err.name === "AbortError")) {
        if (nativeJobId) {
          await hpcEngine.cancel(nativeJobId).catch(() => false);
        }
        return makeCancelledResult(ctx.shardIndex, Math.max(0, Date.now() - startedAt));
      }
      return {
        shardIndex: ctx.shardIndex,
        status: "failed",
        completedSamples: 0,
        failedSamples: manifestCount,
        durationMs: Math.max(1, Date.now() - startedAt),
        metrics: {},
        error: err instanceof Error ? err.message : String(err),
      };
    }
  };
}

function hashString(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function resolveMetricBounds(metricKey: string): {
  min: number;
  max: number;
  threshold: number;
  upperViolation: boolean;
} {
  const lower = metricKey.toLowerCase();
  if (lower.includes("voltagepu")) {
    return { min: 0.88, max: 1.08, threshold: 0.92, upperViolation: false };
  }
  if (lower.includes("loadingpct") || lower.includes("overshoot") || lower.includes("fracpct")) {
    return { min: 10, max: 110, threshold: 95, upperViolation: true };
  }
  if (lower.includes("tempk")) {
    return { min: 310, max: 1480, threshold: 1350, upperViolation: true };
  }
  if (lower.includes("tempc")) {
    return { min: 25, max: 135, threshold: 120, upperViolation: true };
  }
  if (lower.includes("stresspa")) {
    return { min: 1e6, max: 2.6e8, threshold: 2.2e8, upperViolation: true };
  }
  if (lower.includes("pass") || lower.includes("rate")) {
    return { min: 0.72, max: 1.0, threshold: 0.78, upperViolation: false };
  }
  if (lower.includes("count") || lower.includes("occurred")) {
    return { min: 0, max: 5, threshold: 3, upperViolation: true };
  }
  return { min: 1, max: 100, threshold: 92, upperViolation: true };
}

function evaluateSampleMetric(
  templateId: string,
  metricKey: string,
  sampleIndex: number,
  parameters: Record<string, number>,
): { value: number; violated: boolean } {
  const paramEntries = Object.entries(parameters);
  let paramMix = 0;
  let validParams = 0;
  for (const [key, val] of paramEntries) {
    if (typeof val === "number" && Number.isFinite(val)) {
      const keyHash = (hashString(key) % 997) / 997;
      paramMix += 0.5 + 0.5 * Math.sin(val * 0.137 + keyHash * Math.PI * 2);
      validParams++;
    }
  }
  const normalizedParam = validParams > 0 ? paramMix / validParams : 0.5;
  const jitter = (hashString(`${templateId}:${metricKey}:${sampleIndex}`) % 10_000) / 10_000;
  const u = Math.min(1, Math.max(0, 0.55 * normalizedParam + 0.45 * jitter));

  const bounds = resolveMetricBounds(metricKey);
  let value = bounds.min + u * (bounds.max - bounds.min);
  if (metricKey.toLowerCase().includes("count") || metricKey.toLowerCase().includes("occurred")) {
    value = Math.round(value);
  } else {
    value = Number(value.toFixed(6));
  }

  const violated = bounds.upperViolation ? value > bounds.threshold : value < bounds.threshold;
  return { value, violated };
}

function computePercentile95(sortedValues: number[]): number {
  if (sortedValues.length === 0) return 0;
  if (sortedValues.length === 1) return sortedValues[0]!;
  const pos = 0.95 * (sortedValues.length - 1);
  const lowerIdx = Math.floor(pos);
  const upperIdx = Math.ceil(pos);
  if (lowerIdx === upperIdx) return sortedValues[lowerIdx]!;
  const frac = pos - lowerIdx;
  return sortedValues[lowerIdx]! + frac * (sortedValues[upperIdx]! - sortedValues[lowerIdx]!);
}

/**
 * Deterministic in-process shard runner that evaluates sample metrics from `shard-<idx>.json`
 * without requiring external solver binaries.
 */
export const defaultPolyglotShardRunner: ShardRunnerFn = async (ctx) => {
  const startedAt = Date.now();
  if (ctx.signal.aborted) {
    return {
      shardIndex: ctx.shardIndex,
      status: "cancelled",
      completedSamples: 0,
      failedSamples: 0,
      durationMs: 0,
      metrics: {},
      error: "Shard execution cancelled",
    };
  }

  const rawSamples = Array.isArray(ctx.manifest["samples"])
    ? (ctx.manifest["samples"] as Array<{ sampleIndex?: unknown; parameters?: unknown }>)
    : [];

  const metricKeys =
    ctx.metrics.length > 0 ? ctx.metrics : (getDomainSweepTemplate(ctx.templateId)?.metrics ?? ["objectiveValue"]);

  const valuesByMetric = new Map<string, number[]>();
  const violationsByMetric = new Map<string, number>();
  for (const key of metricKeys) {
    valuesByMetric.set(key, []);
    violationsByMetric.set(key, 0);
  }

  let completedSamples = 0;
  for (let i = 0; i < rawSamples.length; i++) {
    if (ctx.signal.aborted) {
      return {
        shardIndex: ctx.shardIndex,
        status: "cancelled",
        completedSamples: 0,
        failedSamples: 0,
        durationMs: Math.max(0, Date.now() - startedAt),
        metrics: {},
        error: "Shard execution cancelled",
      };
    }

    const entry = rawSamples[i];
    const sampleIndex = typeof entry?.sampleIndex === "number" ? entry.sampleIndex : i;
    const rawParams =
      entry && typeof entry.parameters === "object" && entry.parameters !== null
        ? (entry.parameters as Record<string, number>)
        : {};

    for (const metricKey of metricKeys) {
      const { value, violated } = evaluateSampleMetric(ctx.templateId, metricKey, sampleIndex, rawParams);
      valuesByMetric.get(metricKey)!.push(value);
      if (violated) {
        violationsByMetric.set(metricKey, (violationsByMetric.get(metricKey) ?? 0) + 1);
      }
    }
    completedSamples++;
  }

  const metrics: Record<string, MetricSummary> = {};
  for (const metricKey of metricKeys) {
    const vals = valuesByMetric.get(metricKey)!;
    if (vals.length === 0) {
      metrics[metricKey] = { min: 0, max: 0, mean: 0, p95: 0, violationCount: 0 };
      continue;
    }
    const sorted = [...vals].sort((a, b) => a - b);
    let sum = 0;
    for (const v of sorted) {
      sum += v;
    }
    metrics[metricKey] = {
      min: sorted[0]!,
      max: sorted[sorted.length - 1]!,
      mean: Number((sum / sorted.length).toFixed(6)),
      p95: Number(computePercentile95(sorted).toFixed(6)),
      violationCount: violationsByMetric.get(metricKey) ?? 0,
    };
  }

  return {
    shardIndex: ctx.shardIndex,
    status: "completed",
    completedSamples,
    failedSamples: 0,
    durationMs: Math.max(1, Date.now() - startedAt),
    metrics,
  };
};

/**
 * Reduces per-shard execution results into global sweep summary statistics.
 */
export function reduceShardResults(
  sweepId: string,
  templateId: string,
  totalShards: number,
  totalSamples: number,
  results: ShardExecutionResult[],
): ReducedSweepSummary {
  let completedShards = 0;
  let failedShards = 0;
  let completedSamples = 0;

  const metricBuckets = new Map<string, Array<{ summary: MetricSummary; weight: number }>>();

  for (const res of results) {
    if (res.status === "completed") {
      completedShards++;
    } else if (res.status === "failed") {
      failedShards++;
    }

    if (Number.isFinite(res.completedSamples) && res.completedSamples > 0) {
      completedSamples += res.completedSamples;
    }

    if (res.status !== "completed" || !res.metrics) {
      continue;
    }

    const weight = Number.isFinite(res.completedSamples) && res.completedSamples > 0 ? res.completedSamples : 1;

    for (const [metricKey, summary] of Object.entries(res.metrics)) {
      if (
        !summary ||
        !Number.isFinite(summary.min) ||
        !Number.isFinite(summary.max) ||
        !Number.isFinite(summary.mean) ||
        !Number.isFinite(summary.p95)
      ) {
        continue;
      }
      let bucket = metricBuckets.get(metricKey);
      if (!bucket) {
        bucket = [];
        metricBuckets.set(metricKey, bucket);
      }
      bucket.push({ summary, weight });
    }
  }

  const aggregatedMetrics: Record<string, MetricSummary> = {};
  for (const [metricKey, entries] of metricBuckets.entries()) {
    let min = Infinity;
    let max = -Infinity;
    let weightedSum = 0;
    let totalWeight = 0;
    let maxP95 = -Infinity;
    let violationCount = 0;

    for (const { summary, weight } of entries) {
      if (summary.min < min) min = summary.min;
      if (summary.max > max) max = summary.max;
      if (summary.p95 > maxP95) maxP95 = summary.p95;
      weightedSum += summary.mean * weight;
      totalWeight += weight;
      if (Number.isFinite(summary.violationCount) && summary.violationCount > 0) {
        violationCount += Math.round(summary.violationCount);
      }
    }

    aggregatedMetrics[metricKey] = {
      min,
      max,
      mean: Number((weightedSum / Math.max(1, totalWeight)).toFixed(6)),
      p95: maxP95,
      violationCount,
    };
  }

  const passRate = Math.min(1, Math.max(0, completedSamples / Math.max(1, totalSamples)));

  return {
    sweepId,
    templateId,
    totalShards,
    completedShards,
    failedShards,
    totalSamples,
    completedSamples,
    passRate,
    aggregatedMetrics,
    generatedAt: new Date().toISOString(),
  };
}

function makeCancelledResult(shardIndex: number, durationMs = 0): ShardExecutionResult {
  return {
    shardIndex,
    status: "cancelled",
    completedSamples: 0,
    failedSamples: 0,
    durationMs,
    metrics: {},
    error: "Sweep cancelled",
  };
}

/**
 * Executes a batch of polyglot sweep shards with bounded concurrency, retries, and cancellation.
 */
export async function executePolyglotShardBatch(
  options: ExecutePolyglotShardBatchOptions,
): Promise<ExecutePolyglotShardBatchOutput> {
  const maxParallel = Math.max(1, Math.floor(options.maxParallel ?? 4));
  const maxRetries = Math.max(0, Math.floor(options.maxRetries ?? 1));
  const runner = options.shardRunner ?? defaultPolyglotShardRunner;
  const controller = new AbortController();
  const signal = options.signal ?? controller.signal;

  const totalShards = options.shardManifestPaths.length;
  const results: Array<ShardExecutionResult | undefined> = new Array(totalShards);

  if (signal.aborted) {
    for (let i = 0; i < totalShards; i++) {
      const item = options.shardManifestPaths[i]!;
      const cancelledRes = makeCancelledResult(item.shardIndex);
      results[i] = cancelledRes;
      options.onShardUpdate?.(cancelledRes);
    }
    const finalResults = results as ShardExecutionResult[];
    return {
      results: finalResults,
      summary: reduceShardResults(options.sweepId, options.templateId, totalShards, options.totalSamples, finalResults),
      cancelled: true,
    };
  }

  const executeSingleShard = async (item: {
    shardIndex: number;
    manifestPath: string;
  }): Promise<ShardExecutionResult> => {
    const startedAt = Date.now();
    let sampleCount = 0;
    let lastError = "Shard execution failed";

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (signal.aborted) {
        return makeCancelledResult(item.shardIndex, Math.max(0, Date.now() - startedAt));
      }

      try {
        const rawManifest = await fs.promises.readFile(item.manifestPath, "utf8");
        const manifest = JSON.parse(rawManifest) as Record<string, unknown>;
        if (Array.isArray(manifest["samples"])) {
          sampleCount = manifest["samples"].length;
        } else if (typeof manifest["count"] === "number" && Number.isFinite(manifest["count"])) {
          sampleCount = manifest["count"];
        }

        const res = await runner({
          sweepId: options.sweepId,
          templateId: options.templateId,
          shardIndex: item.shardIndex,
          manifestPath: item.manifestPath,
          manifest,
          metrics: options.metrics,
          signal,
        });

        if (signal.aborted && res.status !== "completed") {
          return makeCancelledResult(item.shardIndex, Math.max(0, Date.now() - startedAt));
        }

        if (res.status === "completed") {
          return { ...res, shardIndex: item.shardIndex };
        }

        if (res.status === "cancelled") {
          return { ...res, shardIndex: item.shardIndex };
        }

        lastError = res.error ?? "Shard execution failed";
        if (attempt < maxRetries && !signal.aborted) {
          continue;
        }
        return {
          ...res,
          shardIndex: item.shardIndex,
          error: lastError,
        };
      } catch (err: unknown) {
        if (signal.aborted || (err instanceof Error && err.name === "AbortError")) {
          return makeCancelledResult(item.shardIndex, Math.max(0, Date.now() - startedAt));
        }
        lastError = err instanceof Error ? err.message : String(err);
        if (attempt < maxRetries) {
          continue;
        }
        return {
          shardIndex: item.shardIndex,
          status: "failed",
          completedSamples: 0,
          failedSamples: sampleCount,
          durationMs: Math.max(1, Date.now() - startedAt),
          metrics: {},
          error: lastError,
        };
      }
    }

    return {
      shardIndex: item.shardIndex,
      status: "failed",
      completedSamples: 0,
      failedSamples: sampleCount,
      durationMs: Math.max(1, Date.now() - startedAt),
      metrics: {},
      error: lastError,
    };
  };

  let nextIndex = 0;
  const runWorker = async (): Promise<void> => {
    while (nextIndex < totalShards) {
      if (signal.aborted) break;
      const idx = nextIndex++;
      const item = options.shardManifestPaths[idx]!;
      options.onShardStart?.(item.shardIndex);
      const res = await executeSingleShard(item);
      results[idx] = res;
      options.onShardUpdate?.(res);
    }
  };

  const poolSize = Math.min(maxParallel, Math.max(1, totalShards));
  const workers: Promise<void>[] = [];
  for (let i = 0; i < poolSize; i++) {
    workers.push(runWorker());
  }
  await Promise.all(workers);

  // Cleanly mark any unstarted shards as cancelled if aborted mid-flight
  for (let i = 0; i < totalShards; i++) {
    if (!results[i]) {
      const item = options.shardManifestPaths[i]!;
      const cancelledRes = makeCancelledResult(item.shardIndex);
      results[i] = cancelledRes;
      options.onShardUpdate?.(cancelledRes);
    }
  }

  const finalResults = results as ShardExecutionResult[];
  const summary = reduceShardResults(
    options.sweepId,
    options.templateId,
    totalShards,
    options.totalSamples,
    finalResults,
  );

  return {
    results: finalResults,
    summary,
    cancelled: signal.aborted,
  };
}
