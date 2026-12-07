// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Standalone RLVR external worker daemon entrypoint.
 *
 * Polls the durable `RlvrHubStore` SQLite/file queue for stale or pending
 * RLVR evaluation jobs, runs deterministic server-side gate verification via
 * `createRlvrRouterContext()`, signs Ed25519/ML-DSA verdict certificates, and
 * persists results back to the store.
 */

import type { RlvrIsolationTier } from "@modelscript/rlvr-core";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { LibraryDatabase } from "./database.js";
import { buildSignedCertificate } from "./routes/rlvr/rlvr-certificates.js";
import {
  createRlvrRouterContext,
  extractStlMargin,
  findEnvById,
  sanitizeDiagnosticsForPublic,
  sanitizePublicValue,
  type DiscoveredRlvrEnv,
  type RlvrRouterContext,
} from "./routes/rlvr/rlvr-verifiers.js";
import type {
  RlvrEvalJob,
  RlvrEvalJobResult,
  RlvrLeaderboardEntry,
  RlvrVerificationCertificate,
} from "./services/rlvr-store.js";
import { RlvrExternalWorkerDaemon, type RlvrWorkerEvalOutcome } from "./services/rlvr-worker-daemon.js";
import { logger } from "./util/logger.js";

const log = logger.child("rlvr-worker-main");

export interface RlvrWorkerConfig {
  dataDir?: string | undefined;
  dbDir?: string | undefined;
  storageDataDir?: string | undefined;
  maxConcurrent: number;
  pollIntervalMs: number;
  staleReclaimMs: number;
}

export interface RlvrWorkerRuntimeOptions {
  dbDir?: string | undefined;
  storageDataDir?: string | undefined;
  maxConcurrent?: number | undefined;
  pollIntervalMs?: number | undefined;
  staleReclaimMs?: number | undefined;
  examplesRoot?: string | undefined;
  extraEnvDirs?: string[] | undefined;
}

export interface RlvrWorkerRuntime {
  config: RlvrWorkerConfig;
  db: LibraryDatabase;
  ctx: RlvrRouterContext;
  daemon: RlvrExternalWorkerDaemon;
  shutdown: () => Promise<void>;
}

type IsolatedEvalFn = (
  env: DiscoveredRlvrEnv,
  seed: number,
  submission: unknown,
  options?: { isolationTier?: RlvrIsolationTier | undefined },
) => Promise<{
  submissionFiles: Record<string, string>;
  verification: Awaited<ReturnType<RlvrRouterContext["evaluateAgainstEnv"]>>["verification"];
  isolationTierRequested?: RlvrIsolationTier | undefined;
  isolationTierExecuted?: RlvrIsolationTier | undefined;
}>;

function parseEnvInt(raw: string | undefined, fallback: number, min: number): number {
  if (!raw || raw.trim().length === 0) {
    return fallback;
  }
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed)) {
    return fallback;
  }
  return Math.max(min, Math.trunc(parsed));
}

/**
 * Parses standalone RLVR worker configuration from environment variables.
 */
export function parseRlvrWorkerConfig(env: NodeJS.ProcessEnv = process.env): RlvrWorkerConfig {
  const dataDir = env["DATA_DIR"]?.trim() || undefined;
  const dbDir = env["DB_DIR"]?.trim() || dataDir || undefined;
  const storageDataDir = env["STORAGE_DIR"]?.trim() || (dataDir ? path.join(dataDir, "libraries") : undefined);

  return {
    dataDir,
    dbDir,
    storageDataDir,
    maxConcurrent: parseEnvInt(env["RLVR_WORKER_MAX_CONCURRENT"], 2, 1),
    pollIntervalMs: parseEnvInt(env["RLVR_WORKER_POLL_MS"], 2000, 1),
    staleReclaimMs: parseEnvInt(env["RLVR_STALE_RECLAIM_MS"], 300_000, 0),
  };
}

/**
 * Builds the `evaluateJob` callback for `RlvrExternalWorkerDaemon` using
 * `ctx.evaluateAgainstEnv(...)` and `ctx.signer.signCertificate(...)`.
 */
export function createRlvrWorkerJobEvaluator(
  ctx: RlvrRouterContext,
): (job: RlvrEvalJob) => Promise<RlvrWorkerEvalOutcome> {
  return async (job: RlvrEvalJob): Promise<RlvrWorkerEvalOutcome> => {
    const submission = (job as RlvrEvalJob & { submission?: unknown }).submission;
    if (submission === undefined || submission === null) {
      throw new Error(`RLVR evaluation job '${job.jobId}' is missing a submission payload.`);
    }

    const envs = await ctx.getEnvironments();
    const env = findEnvById(envs, job.envId);
    if (!env || !env.normalizedManifest || !env.workspaceFiles) {
      throw new Error(`RLVR environment not found: ${job.envId}`);
    }

    const requestedIsolationTier: RlvrIsolationTier =
      job.isolationTierRequested ?? job.isolationTier ?? "worker_thread";
    const evaluateIsolated = ctx.evaluateAgainstEnv as IsolatedEvalFn;
    const evalOutcome = await evaluateIsolated(env, job.seed, submission, {
      isolationTier: requestedIsolationTier,
    });

    const { submissionFiles, verification } = evalOutcome;
    const isolationTierRequested = evalOutcome.isolationTierRequested ?? requestedIsolationTier;
    const isolationTierExecuted = evalOutcome.isolationTierExecuted ?? "worker_thread";

    const certRecord = buildSignedCertificate(ctx.signer, {
      envId: env.envId,
      modelId: job.modelId,
      seed: job.seed,
      manifestSha256: env.report.manifestSha256,
      submissionFiles,
      hardPass: verification.hardPass,
      reward: verification.reward,
      gateResults: verification.gateResults,
    });

    const certWithIsolation: RlvrVerificationCertificate = {
      ...certRecord.certificate,
      isolationTierRequested,
      isolationTierExecuted,
    };

    const entry: RlvrLeaderboardEntry = {
      envId: env.envId,
      modelId: job.modelId,
      seed: job.seed,
      turns: job.turns,
      reward: verification.reward,
      hardPass: verification.hardPass,
      certified: true,
      certificate: certRecord.certificate,
      timestampMs: certRecord.certificate.timestampMs,
    };
    ctx.recordCertifiedLeaderboardEntry(entry, certRecord);

    const failedGate = verification.fastFailedAtGate ?? verification.gateResults.find((g) => !g.passed)?.gateId ?? null;
    const stlMargin = extractStlMargin(verification.gateResults);
    const sanitizedGates = verification.gateResults.map((g) => ({
      gateId: g.gateId,
      gate: g.gate,
      kind: g.kind,
      passed: g.passed,
      score: g.score,
      weight: g.weight,
      elapsedMs: g.elapsedMs,
      diagnostics: sanitizeDiagnosticsForPublic(g.diagnostics),
    }));

    const evaluation: RlvrEvalJobResult = sanitizePublicValue({
      passed: verification.hardPass,
      hardPass: verification.hardPass,
      reward: verification.reward,
      failedGate,
      stlMargin,
      gates: sanitizedGates,
      certificate: certWithIsolation,
      isolationTierRequested,
      isolationTierExecuted,
    });

    return {
      evaluation: evaluation as unknown as Record<string, unknown>,
      certificate: certWithIsolation,
    };
  };
}

/**
 * Initializes `LibraryDatabase`, `createRlvrRouterContext`, and `RlvrExternalWorkerDaemon`
 * without starting the polling loop automatically.
 */
export function createRlvrWorkerRuntime(options: RlvrWorkerRuntimeOptions = {}): RlvrWorkerRuntime {
  const envConfig = parseRlvrWorkerConfig();
  const config: RlvrWorkerConfig = {
    dataDir: envConfig.dataDir,
    dbDir: options.dbDir ?? envConfig.dbDir,
    storageDataDir: options.storageDataDir ?? envConfig.storageDataDir,
    maxConcurrent: options.maxConcurrent ?? envConfig.maxConcurrent,
    pollIntervalMs: options.pollIntervalMs ?? envConfig.pollIntervalMs,
    staleReclaimMs: options.staleReclaimMs ?? envConfig.staleReclaimMs,
  };

  const db = new LibraryDatabase(config.dbDir);
  const ctx = createRlvrRouterContext({
    database: db.db,
    storageDataDir: config.storageDataDir,
    examplesRoot: options.examplesRoot,
    extraEnvDirs: options.extraEnvDirs,
  });

  const daemon = new RlvrExternalWorkerDaemon({
    hubStore: ctx.hubStore,
    evaluateJob: createRlvrWorkerJobEvaluator(ctx),
    maxConcurrent: config.maxConcurrent,
    pollIntervalMs: config.pollIntervalMs,
    staleReclaimMs: config.staleReclaimMs,
  });

  let closed = false;
  const shutdown = async (): Promise<void> => {
    if (closed) {
      return;
    }
    closed = true;
    await daemon.stop();
    db.db.close();
  };

  return { config, db, ctx, daemon, shutdown };
}

/**
 * Starts the standalone RLVR external worker daemon and handles `SIGINT`/`SIGTERM`
 * graceful shutdown.
 */
export async function main(): Promise<void> {
  const runtime = createRlvrWorkerRuntime();
  const { config, daemon, shutdown } = runtime;

  let isShuttingDown = false;
  const keepAlive = setInterval(() => {
    // Keep event loop active while RlvrExternalWorkerDaemon uses .unref()'d timers
  }, 60_000);

  const handleSignal = async (signal: string): Promise<void> => {
    if (isShuttingDown) {
      return;
    }
    isShuttingDown = true;
    log.info("Shutdown signal received; stopping RLVR worker daemon", { signal });
    clearInterval(keepAlive);
    try {
      await shutdown();
      log.info("RLVR worker daemon stopped cleanly");
      process.exit(0);
    } catch (err: unknown) {
      log.error("Error during RLVR worker daemon shutdown", { error: err });
      process.exit(1);
    }
  };

  process.on("SIGINT", () => {
    void handleSignal("SIGINT");
  });
  process.on("SIGTERM", () => {
    void handleSignal("SIGTERM");
  });

  daemon.start();
  log.info("RLVR external worker daemon started", {
    dbDir: config.dbDir ?? "(default)",
    storageDataDir: config.storageDataDir ?? "(none)",
    maxConcurrent: config.maxConcurrent,
    pollIntervalMs: config.pollIntervalMs,
    staleReclaimMs: config.staleReclaimMs,
  });
}

function isMainModule(): boolean {
  const entryPath = process.argv[1];
  if (!entryPath) {
    return false;
  }
  try {
    return fs.realpathSync(path.resolve(entryPath)) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(entryPath)).href;
  }
}

if (isMainModule()) {
  void main().catch((err: unknown) => {
    log.error("Fatal error in RLVR worker entrypoint", { error: err });
    process.exit(1);
  });
}
