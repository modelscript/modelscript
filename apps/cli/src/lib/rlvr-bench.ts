// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Throughput & latency benchmark harness for the unified RLVR HTTP daemon
 * (`msx rlvr bench` / `runRlvrThroughputBench`).
 */

import type { RlvrWorkloadTrust } from "@modelscript/rlvr-core";
import { getRlvrEnvSpec, getRlvrReferenceSolution } from "@modelscript/rlvr-core";
import { performance } from "node:perf_hooks";
import { startRlvrHttpServer } from "../commands/rlvr-serve.js";
import { ApiError, fetchWithTimeout } from "../util/api-client.js";
import type { RlvrWorkerPoolStats } from "./rlvr-worker-pool.js";
import type { RlvrBatchVerifyItemResult } from "./rlvr-worker.js";

export interface RlvrThroughputBenchOptions {
  envId?: string | undefined;
  totalRollouts?: number | undefined;
  concurrency?: number | undefined;
  workers?: number | undefined;
  batchSize?: number | undefined;
  isolationTrust?: RlvrWorkloadTrust | undefined;
  failClosed?: boolean | undefined;
}

export interface RlvrThroughputBenchReport {
  schemaVersion: "1.0.0";
  envId: string;
  totalRollouts: number;
  completedRollouts: number;
  requestCount: number;
  concurrency: number;
  workers: number;
  batchSize: number;
  elapsedMs: number;
  rolloutsPerSec: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  meanMs: number;
  minMs: number;
  maxMs: number;
  passedCount: number;
  failedCount: number;
  memoryDeltaMb: number;
  poolStats: RlvrWorkerPoolStats;
}

function clampPositiveInt(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.floor(value);
}

function roundMs(value: number): number {
  return Number(value.toFixed(3));
}

function computePercentile(sortedValues: readonly number[], p: number): number {
  if (sortedValues.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sortedValues.length) - 1;
  const idx = Math.min(sortedValues.length - 1, Math.max(0, rank));
  return sortedValues[idx]!;
}

function buildSubmissionFiles(envId: string, seed: number): Record<string, string> {
  const spec = getRlvrEnvSpec(envId, seed);
  const editable = spec.publicFiles.find((f) => f.editable) ?? spec.publicFiles[0];
  const primaryPath = editable?.path ?? spec.entryFile;
  let content = editable?.content ?? "";
  try {
    content = getRlvrReferenceSolution(envId, seed);
  } catch {
    // Custom environments without a registered reference generator fall back to starter file.
  }
  return { [primaryPath]: content };
}

interface BatchVerifySubmission {
  seed: number;
  files: Record<string, string>;
}

interface BatchVerifyRequestBody {
  env_id: string;
  submissions: BatchVerifySubmission[];
  tenant_id: string;
}

interface BatchVerifyResponseBody {
  results?: RlvrBatchVerifyItemResult[] | undefined;
}

async function postBatchVerify(baseUrl: string, body: BatchVerifyRequestBody): Promise<BatchVerifyResponseBody> {
  const base = baseUrl.replace(/\/+$/, "");
  const res = await fetchWithTimeout(`${base}/v1/batch/verify`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });

  let parsed: unknown = {};
  if (typeof res.text === "function") {
    const text = await res.text();
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { error: text };
      }
    }
  } else if (typeof res.json === "function") {
    parsed = await res.json();
  }

  if (!res.ok) {
    const obj = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    const msg = typeof obj["error"] === "string" ? obj["error"] : res.statusText || `HTTP ${res.status}`;
    const code = typeof obj["code"] === "string" ? obj["code"] : undefined;
    throw new ApiError(msg, res.status, code, parsed);
  }

  return parsed as BatchVerifyResponseBody;
}

export async function runRlvrThroughputBench(
  options: RlvrThroughputBenchOptions = {},
): Promise<RlvrThroughputBenchReport> {
  const envId = options.envId?.trim() || "modelscript/cad-bracket-clearance@1.0.0";
  const totalRollouts = clampPositiveInt(options.totalRollouts, 40);
  const concurrency = clampPositiveInt(options.concurrency, 8);
  const workers = clampPositiveInt(options.workers, 2);
  const batchSize = clampPositiveInt(options.batchSize, 4);

  const memBeforeBytes = process.memoryUsage().rss;
  const started = await startRlvrHttpServer({
    host: "127.0.0.1",
    port: 0,
    workers,
    isolationTrust: options.isolationTrust,
    failClosed: options.failClosed,
  });

  try {
    // Pre-build deterministic submissions before timing the HTTP verification loop.
    const allSubmissions: Array<{ seed: number; files: Record<string, string> }> = [];
    for (let i = 0; i < totalRollouts; i++) {
      const seed = i + 1;
      allSubmissions.push({
        seed,
        files: buildSubmissionFiles(envId, seed),
      });
    }

    const chunks: Array<Array<{ seed: number; files: Record<string, string> }>> = [];
    for (let i = 0; i < allSubmissions.length; i += batchSize) {
      chunks.push(allSubmissions.slice(i, i + batchSize));
    }

    const latenciesMs: number[] = new Array(chunks.length).fill(0);
    let passedCount = 0;
    let failedCount = 0;
    let nextChunkIdx = 0;

    const workerCount = Math.min(concurrency, Math.max(1, chunks.length));
    const benchStart = performance.now();

    const runWorker = async () => {
      while (true) {
        const idx = nextChunkIdx;
        if (idx >= chunks.length) break;
        nextChunkIdx += 1;

        const batch = chunks[idx]!;
        const reqStart = performance.now();
        let payload: BatchVerifyResponseBody;
        try {
          payload = await postBatchVerify(started.url, {
            env_id: envId,
            submissions: batch,
            tenant_id: "rlvr-bench",
          });
        } catch (err: unknown) {
          if (err instanceof ApiError) {
            throw new Error(`POST /v1/batch/verify failed with ${err.status}: ${err.message}`, { cause: err });
          }
          throw err;
        }
        latenciesMs[idx] = performance.now() - reqStart;

        const results = Array.isArray(payload.results) ? payload.results : [];
        for (const item of results) {
          if (item.passed) {
            passedCount += 1;
          } else {
            failedCount += 1;
          }
        }
        if (results.length < batch.length) {
          failedCount += batch.length - results.length;
        }
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

    const elapsedMs = roundMs(Math.max(0.001, performance.now() - benchStart));
    const completedRollouts = passedCount + failedCount;
    const sortedLatencies = [...latenciesMs].sort((a, b) => a - b);
    const sumLatencies = sortedLatencies.reduce((acc, v) => acc + v, 0);
    const meanMs = sortedLatencies.length > 0 ? roundMs(sumLatencies / sortedLatencies.length) : 0;
    const minMs = sortedLatencies.length > 0 ? roundMs(sortedLatencies[0]!) : 0;
    const maxMs = sortedLatencies.length > 0 ? roundMs(sortedLatencies[sortedLatencies.length - 1]!) : 0;
    const p50Ms = roundMs(computePercentile(sortedLatencies, 50));
    const p95Ms = roundMs(computePercentile(sortedLatencies, 95));
    const p99Ms = roundMs(computePercentile(sortedLatencies, 99));
    const rolloutsPerSec = Number((completedRollouts / (elapsedMs / 1000)).toFixed(2));
    const memAfterBytes = process.memoryUsage().rss;
    const memoryDeltaMb = Number(((memAfterBytes - memBeforeBytes) / (1024 * 1024)).toFixed(2));
    const poolStats = started.pool.getStats();

    return {
      schemaVersion: "1.0.0",
      envId,
      totalRollouts,
      completedRollouts,
      requestCount: chunks.length,
      concurrency,
      workers,
      batchSize,
      elapsedMs,
      rolloutsPerSec,
      p50Ms,
      p95Ms,
      p99Ms,
      meanMs,
      minMs,
      maxMs,
      passedCount,
      failedCount,
      memoryDeltaMb,
      poolStats,
    };
  } finally {
    await started.shutdown();
  }
}

export function formatThroughputBenchReport(report: RlvrThroughputBenchReport): string {
  return [
    `RLVR Throughput Benchmark: ${report.envId}`,
    `  Rollouts     : ${report.completedRollouts}/${report.totalRollouts} (${report.passedCount} passed, ${report.failedCount} failed)`,
    `  Requests     : ${report.requestCount} batches (batchSize=${report.batchSize}, concurrency=${report.concurrency}, workers=${report.workers})`,
    `  Throughput   : ${report.rolloutsPerSec.toFixed(2)} rollouts/sec (${report.elapsedMs.toFixed(1)} ms total)`,
    `  Latency (ms) : mean=${report.meanMs.toFixed(2)}, p50=${report.p50Ms.toFixed(2)}, p95=${report.p95Ms.toFixed(2)}, p99=${report.p99Ms.toFixed(2)} (min=${report.minMs.toFixed(2)}, max=${report.maxMs.toFixed(2)})`,
    `  Memory Delta : ${report.memoryDeltaMb >= 0 ? "+" : ""}${report.memoryDeltaMb.toFixed(2)} MiB`,
    `  Worker Pool  : completed=${report.poolStats.totalCompleted}, recycled=${report.poolStats.recycledCount}, timeouts=${report.poolStats.terminatedTimeouts}`,
  ].join("\n");
}
