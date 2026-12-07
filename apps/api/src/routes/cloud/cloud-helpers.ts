// SPDX-License-Identifier: AGPL-3.0-or-later

import type { DataPackageLockJson } from "@modelscript/exchange";
import type { Response } from "express";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { LibraryDatabase } from "../../database.js";
import type { JobQueue } from "../../jobs.js";
import { CaeSolverRunner, getValidatedGeometryPath, type CaeJobSpec } from "../../services/cae-solver-runner.js";
import {
  CaeTelemetryStreamer,
  type CaeSolverType,
  type CaeTelemetryEvent,
} from "../../services/cae-telemetry-streamer.js";
import { failComputeJob, holdComputeEscrow } from "../../services/compute-job-lifecycle.js";
import { getComputeProfile } from "../../services/hpc/compute-profiles.js";
import type { HpcEngine } from "../../services/hpc/hpc-engine.js";
import type { HpcJobSpec, HpcUsageMetrics } from "../../services/hpc/hpc-types.js";
import type { NativeSimSpec } from "../../services/simulation/native-sim-runner.js";
import {
  runPrepareNativeSimulationInWorker,
  type NativeSimPrepWorkerResult,
} from "../../services/simulation/sim-worker-pool.js";
import { logger } from "../../util/logger.js";

export const CLOUD_DOMAINS = [
  "modelica",
  "cfd",
  "fea",
  "monte-carlo",
  "physics",
  "polyglot",
  "pscad",
  "ifc",
  "biochem",
] as const;

export type CloudDomain = (typeof CLOUD_DOMAINS)[number];

export const ALLOWED_CLOUD_DOMAINS = new Set<string>(CLOUD_DOMAINS);
export const MAX_RETAINED_CLOUD_JOBS = 500;
export const MAX_CLOUD_JOB_LOGS = 2000;
export const MAX_RETAINED_PAYLOAD_BYTES = 256 * 1024; // 256 KB cap for in-memory replay payload
export const MAX_SSE_SUBSCRIBERS_PER_JOB = 20;
const NATIVE_SIM_PREP_TIMEOUT_MS = Number(process.env["NATIVE_SIM_PREP_TIMEOUT_MS"]) || 30_000;

export interface CloudDispatchPayload {
  domain: CloudDomain;
  name: string;
  modelName?: string | undefined;
  engine?: "modelscript" | "omc" | undefined;
  profile?: string | undefined;
  sourceContent?: string | undefined;
  libraryName?: string | undefined;
  libraryVersion?: string | undefined;
  dependencies?: { name: string; version: string }[] | undefined;
  deck?:
    | {
        content: string;
        format: "cfg" | "inp";
      }
    | undefined;
  geometryPath?: string | undefined;
  geometryHash?: string | undefined;
  config?: Record<string, unknown> | undefined;
  experiment?:
    | {
        startTime?: number | undefined;
        stopTime?: number | undefined;
        interval?: number | undefined;
        numberOfIntervals?: number | undefined;
        tolerance?: number | undefined;
      }
    | undefined;
  parameters?: Record<string, unknown> | undefined;
  monteCarlo?:
    | {
        samples: number;
        seed?: number | undefined;
      }
    | undefined;
}

export interface CloudJobRecord {
  jobId: string;
  nativeJobId?: string | undefined;
  dbJobId?: number | null | undefined;
  userId?: number | null | undefined;
  domain: string;
  name: string;
  profile: string;
  payload?: CloudDispatchPayload | undefined;
  lockfile?: DataPackageLockJson | undefined;
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  logs: string[];
  resultPath?: string | undefined;
  tmpDir?: string | undefined;
  error?: string | undefined;
  startTime: number;
  endTime?: number | undefined;
  usage?: HpcUsageMetrics | undefined;
  subscribers: ((event: { type: string; data: unknown }) => void)[];
}

export const activeJobs = new Map<string, CloudJobRecord>();
const jobCancelHandlers = new WeakMap<CloudJobRecord, () => Promise<void>>();
const jobEnqueueHandlers = new WeakMap<
  CloudJobRecord,
  (jobRecord: CloudJobRecord, payload: CloudDispatchPayload) => void
>();

export function allowUnownedCloudJob(): boolean {
  return process.env["NODE_ENV"] !== "production";
}

export function sanitizeDispositionName(value: string): string {
  return String(value || "job").replace(/[^a-zA-Z0-9_.-]/g, "_") || "job";
}

export function appendJobLog(jobRecord: CloudJobRecord, line: string): void {
  if (jobRecord.logs.length >= MAX_CLOUD_JOB_LOGS) {
    jobRecord.logs.splice(0, jobRecord.logs.length - MAX_CLOUD_JOB_LOGS + 1);
  }
  jobRecord.logs.push(line);
}

export function getRetainablePayload(payload: CloudDispatchPayload): CloudDispatchPayload | undefined {
  const sourceBytes = typeof payload.sourceContent === "string" ? Buffer.byteLength(payload.sourceContent, "utf8") : 0;
  const deckBytes = typeof payload.deck?.content === "string" ? Buffer.byteLength(payload.deck.content, "utf8") : 0;
  const configBytes = payload.config ? Buffer.byteLength(JSON.stringify(payload.config), "utf8") : 0;
  if (sourceBytes + deckBytes + configBytes > MAX_RETAINED_PAYLOAD_BYTES) {
    return undefined;
  }
  return payload;
}

export function pruneCloudJobs(): void {
  if (activeJobs.size <= MAX_RETAINED_CLOUD_JOBS) return;
  for (const [id, rec] of activeJobs.entries()) {
    if (activeJobs.size <= MAX_RETAINED_CLOUD_JOBS) break;
    if (rec.status === "completed" || rec.status === "failed" || rec.status === "cancelled") {
      if (rec.tmpDir) {
        try {
          fs.rmSync(rec.tmpDir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup of evicted cloud job temp directory
        }
      }
      activeJobs.delete(id);
    }
  }
}

async function prepareNativeSimulationGuarded(
  workingDir: string,
  spec: NativeSimSpec,
): Promise<NativeSimPrepWorkerResult | null> {
  const workerResult = await runPrepareNativeSimulationInWorker(workingDir, spec, {
    timeoutMs: NATIVE_SIM_PREP_TIMEOUT_MS,
  });

  if (workerResult.status === "timed-out") {
    logger.warn(
      `[CloudRouter] prepareNativeSimulation timed out after ${NATIVE_SIM_PREP_TIMEOUT_MS}ms (worker ${workerResult.workerId} terminated); falling back.`,
    );
    return null;
  }
  if (workerResult.status === "oom") {
    logger.warn(
      `[CloudRouter] prepareNativeSimulation exceeded worker memory limit (worker ${workerResult.workerId}); falling back.`,
    );
    return null;
  }
  if (workerResult.status === "error") {
    logger.warn(
      `[CloudRouter] prepareNativeSimulation failed in worker: ${workerResult.error ?? "unknown error"}; falling back.`,
    );
    return null;
  }

  return workerResult.result ?? null;
}

export function getActiveCloudJob(jobId: string): CloudJobRecord | undefined {
  return activeJobs.get(jobId);
}

/**
 * Cancels an active cloud job: terminates the underlying HPC / CAE process FIRST,
 * then marks the job cancelled, notifies SSE subscribers, and releases any held DB escrow.
 */
export async function cancelActiveCloudJob(
  jobId: string,
  database?: LibraryDatabase,
  reason = "User requested cancellation",
): Promise<{ found: boolean; alreadyTerminal: boolean; job?: CloudJobRecord | undefined }> {
  const job = activeJobs.get(jobId);
  if (!job) {
    return { found: false, alreadyTerminal: false };
  }
  if (job.status === "cancelled" || job.status === "completed" || job.status === "failed") {
    return { found: true, alreadyTerminal: true, job };
  }

  // Terminate the underlying CAE solver or HPC cluster job before updating status/escrow
  const cancelUnderlying = jobCancelHandlers.get(job);
  if (cancelUnderlying) {
    try {
      await cancelUnderlying();
    } catch {
      // Best-effort termination of underlying cluster process
    }
  }

  job.status = "cancelled";
  job.endTime = Date.now();
  appendJobLog(job, `[Cloud] Job was cancelled (${reason}).`);

  for (const sub of [...job.subscribers]) {
    try {
      sub({ type: "status", data: { status: "cancelled" } });
    } catch {
      // Ignore disconnected SSE subscriber errors
    }
  }

  if (database && job.dbJobId) {
    database.updateJobStatus(job.dbJobId, "CANCELLED");
    if (job.userId) {
      database.releaseUserEscrow(job.userId, job.dbJobId, reason);
    }
  }

  return { found: true, alreadyTerminal: false, job };
}

/**
 * Registers and enqueues a retried cloud job using the original job's execution handler.
 * Returns `false` if no execution handler or replay payload is available.
 */
export function enqueueRetriedCloudJob(
  existingJob: CloudJobRecord,
  retriedJob: CloudJobRecord,
  payload: CloudDispatchPayload,
): boolean {
  const enqueueFn = jobEnqueueHandlers.get(existingJob);
  if (!enqueueFn) {
    return false;
  }
  activeJobs.set(retriedJob.jobId, retriedJob);
  enqueueFn(retriedJob, payload);
  return true;
}

export interface CreateDbJobEscrowParams {
  database?: LibraryDatabase | undefined;
  res: Response;
  userId: number | null;
  estimatedCost: number;
  jobName: string;
  triggerSource: string;
  jobMetadata: Record<string, unknown>;
  escrowDescription: string;
  escrowMetadata: Record<string, unknown>;
  contextLabel: string;
}

/**
 * Creates a DB job record and holds compute escrow, sending a 503 if billing is active and fails.
 * Returns `{ ok: true, dbJobId }` on success, or `{ ok: false }` if the response was already sent.
 */
export function createDbJobAndHoldEscrow(
  params: CreateDbJobEscrowParams,
): { ok: true; dbJobId: number | null } | { ok: false } {
  const {
    database,
    res,
    userId,
    estimatedCost,
    jobName,
    triggerSource,
    jobMetadata,
    escrowDescription,
    escrowMetadata,
    contextLabel,
  } = params;

  let dbJobId: number | null = null;
  const billingActive = Boolean(database && userId && estimatedCost > 0);
  if (database) {
    try {
      dbJobId = database.createJob(jobName, "RUNNING", "ADHOC", triggerSource, null, jobMetadata, userId);
    } catch (err) {
      logger.error(`[CloudRouter] Failed to create DB job record${contextLabel}`, { error: err });
      if (billingActive) {
        res.status(503).json({
          error: "Compute billing service temporarily unavailable. Please try again later.",
        });
        return { ok: false };
      }
    }
  }

  if (database) {
    try {
      if (
        !holdComputeEscrow({
          database,
          res,
          userId,
          dbJobId,
          estimatedCost,
          description: escrowDescription,
          metadata: escrowMetadata,
        })
      ) {
        return { ok: false };
      }
    } catch (err) {
      logger.error(`[CloudRouter] Failed to hold compute escrow${contextLabel}`, { error: err });
      if (billingActive) {
        res.status(503).json({
          error: "Compute billing service temporarily unavailable. Please try again later.",
        });
        return { ok: false };
      }
    }
  }

  return { ok: true, dbJobId };
}

export interface CloudExecutionDeps {
  jobQueue: JobQueue;
  database?: LibraryDatabase | undefined;
  hpcEngine: HpcEngine;
  caeRunner: CaeSolverRunner;
  caeCacheDir: string;
}

async function executeCaeCloudJob(
  deps: CloudExecutionDeps,
  jobRecord: CloudJobRecord,
  payload: CloudDispatchPayload,
  broadcast: (event: { type: string; data: unknown }) => void,
): Promise<void> {
  const { database, caeRunner, caeCacheDir } = deps;
  const { domain = "modelica", name } = payload;
  const profile = getComputeProfile(jobRecord.profile);
  const jobId = jobRecord.jobId;
  const dbJobId = jobRecord.dbJobId ?? null;
  const userId = jobRecord.userId ?? null;

  const isPhysicsCfd =
    domain === "physics" &&
    (String(payload.config?.["workflowClass"] ?? "")
      .toLowerCase()
      .includes("cfd") ||
      String(payload.config?.["type"] ?? "")
        .toLowerCase()
        .includes("cfd"));
  const format = payload.deck?.format || (domain === "cfd" || isPhysicsCfd ? "cfg" : "inp");
  const solver: CaeSolverType = domain === "cfd" || isPhysicsCfd ? "su2" : "calculix";
  const resultDir = path.join(caeCacheDir, jobId);

  const streamer = new CaeTelemetryStreamer(solver);
  streamer.on("telemetry", (event: CaeTelemetryEvent) => {
    if (event.type === "iteration") {
      broadcast({ type: "iteration", data: event });
      if (event.rawLog) {
        appendJobLog(jobRecord, event.rawLog);
        broadcast({ type: "log", data: event.rawLog });
      }
    } else if (event.type === "phase") {
      if (event.message) {
        appendJobLog(jobRecord, `[${event.phase}] ${event.message}`);
        broadcast({ type: "log", data: `[${event.phase}] ${event.message}` });
      }
    } else if (event.type === "error") {
      appendJobLog(jobRecord, `[Error] ${event.message}`);
      broadcast({ type: "log", data: `[Error] ${event.message}` });
    }
  });

  let safeGeometryPath: string | undefined;
  if (payload.geometryPath && typeof payload.geometryPath === "string") {
    try {
      safeGeometryPath = getValidatedGeometryPath(payload.geometryPath);
    } catch {
      safeGeometryPath = undefined;
    }
  } else if (payload.geometryHash && typeof payload.geometryHash === "string") {
    const safeHash = path.basename(payload.geometryHash).replace(/[^a-f0-9]/gi, "");
    if (safeHash.length >= 8) {
      const resolvedCacheRoot = path.resolve(caeCacheDir);
      const hashDir = path.resolve(resolvedCacheRoot, safeHash);
      if (hashDir.startsWith(resolvedCacheRoot + path.sep) && fs.existsSync(hashDir)) {
        const files = fs.readdirSync(hashDir).filter((f) => !f.startsWith("."));
        if (files[0]) {
          try {
            safeGeometryPath = getValidatedGeometryPath(path.join(hashDir, files[0]));
          } catch {
            safeGeometryPath = undefined;
          }
        }
      }
    }
  }

  const caeSpec: CaeJobSpec = {
    jobId,
    solver,
    deckContent:
      payload.deck?.content || payload.sourceContent || (payload.config ? JSON.stringify(payload.config) : ""),
    deckFormat: format,
    geometryPath: safeGeometryPath,
    cores: profile.cpus,
    profile: profile.id,
    resultDir,
  };

  try {
    const result = await caeRunner.executeJob(caeSpec, streamer);
    jobRecord.endTime = Date.now();
    jobRecord.usage = result.usage;

    if ((jobRecord.status as string) === "cancelled" || result.status === "cancelled") {
      jobRecord.status = "cancelled";
      return;
    }

    if (result.status === "completed") {
      jobRecord.status = "completed";
      jobRecord.resultPath = result.resultVtuPath || path.join(resultDir, "result.vtu");
      appendJobLog(jobRecord, `[Cloud] CAE computation completed successfully.`);
      broadcast({ type: "status", data: { status: "completed", resultPath: jobRecord.resultPath } });

      if (database && dbJobId) {
        database.updateJobStatus(dbJobId, "SUCCESS");
        if (result.usage) {
          const effectiveCost = result.simulatedFallback ? 0 : (result.usage.costCredits ?? 0);
          database.updateJobAccounting(dbJobId, {
            ...result.usage,
            costCredits: effectiveCost,
          });
          if (userId) {
            database.settleUserEscrow(userId, dbJobId, effectiveCost, `Cloud CAE: ${name}`, {
              profile: profile.id,
              ...result.usage,
              costCredits: effectiveCost,
              simulatedFallback: Boolean(result.simulatedFallback),
            });
          }
        }
        if (userId) {
          database.createNotification(userId, userId, "simulation_completed", null, {
            jobId: jobRecord.jobId,
            dbJobId,
            name: name || caeSpec.solver,
            domain: "cae",
            solver: caeSpec.solver,
            duration: ((jobRecord.endTime - jobRecord.startTime) / 1000).toFixed(2),
            profile: profile.id,
            status: "completed",
          });
        }
      }
    } else {
      jobRecord.status = "failed";
      jobRecord.error = result.error || "CAE solver failed";
      broadcast({ type: "status", data: { status: "failed", error: jobRecord.error } });
      if (database && dbJobId) {
        failComputeJob({
          database,
          dbJobId,
          userId,
          error: jobRecord.error,
          fallbackMessage: "CAE solver failed",
        });
        if (userId) {
          database.createNotification(userId, userId, "simulation_failed", null, {
            jobId: jobRecord.jobId,
            dbJobId,
            name: name || caeSpec.solver,
            domain: "cae",
            solver: caeSpec.solver,
            error: jobRecord.error,
            profile: profile.id,
            status: "failed",
          });
        }
      }
    }
  } catch (err: unknown) {
    if ((jobRecord.status as string) === "cancelled") return;
    jobRecord.status = "failed";
    jobRecord.error = err instanceof Error ? err.message : String(err);
    broadcast({ type: "status", data: { status: "failed", error: jobRecord.error } });
    if (database && dbJobId) {
      failComputeJob({
        database,
        dbJobId,
        userId,
        error: jobRecord.error,
        fallbackMessage: "CAE execution error",
      });
      if (userId) {
        database.createNotification(userId, userId, "simulation_failed", null, {
          jobId: jobRecord.jobId,
          dbJobId,
          name: name || caeSpec.solver,
          domain: "cae",
          solver: caeSpec.solver,
          error: jobRecord.error,
          profile: profile.id,
          status: "failed",
        });
      }
    }
  }
}

async function executeModelicaCloudJob(
  deps: CloudExecutionDeps,
  jobRecord: CloudJobRecord,
  payload: CloudDispatchPayload,
  broadcast: (event: { type: string; data: unknown }) => void,
): Promise<void> {
  const { database, hpcEngine } = deps;
  const { name } = payload;
  const profile = getComputeProfile(jobRecord.profile);
  const jobId = jobRecord.jobId;
  const dbJobId = jobRecord.dbJobId ?? null;
  const userId = jobRecord.userId ?? null;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `modelscript-cloud-${jobId}-`));
  jobRecord.tmpDir = tmpDir;
  try {
    const mosScriptPath = path.join(tmpDir, "simulate.mos");
    const fileNamePrefix = path.basename(name).replace(/[^a-zA-Z0-9_]/g, "_") || "model";
    const adhocMoPath = path.resolve(tmpDir, `${fileNamePrefix}.mo`);
    if (!adhocMoPath.startsWith(tmpDir + path.sep)) {
      throw new Error("Invalid model file path");
    }

    const source = payload.sourceContent || "";
    fs.writeFileSync(adhocMoPath, source, "utf8");

    // Enforce simulation parameter bounds matching simulate.ts
    const rawStartTime = Number(payload.experiment?.startTime);
    const startTime = Number.isFinite(rawStartTime) ? rawStartTime : 0.0;
    const rawStopTime = Number(payload.experiment?.stopTime);
    const unboundedStopTime = Number.isFinite(rawStopTime) ? rawStopTime : startTime + 10.0;
    const stopTime = Math.min(Math.max(unboundedStopTime, startTime + 1e-6), startTime + 86_400);
    const rawIntervals = Number(payload.experiment?.numberOfIntervals);
    const numberOfIntervals = Number.isFinite(rawIntervals)
      ? Math.min(Math.max(1, Math.floor(rawIntervals)), 50_000)
      : 500;
    const rawTolerance = Number(payload.experiment?.tolerance);
    const tolerance = Number.isFinite(rawTolerance) ? Math.min(Math.max(rawTolerance, 1e-12), 1.0) : 1e-6;

    const safeModelName = String(name).replace(/[^a-zA-Z0-9_.]/g, "") || "Model";
    const simArgs = [
      safeModelName,
      `startTime=${startTime}`,
      `stopTime=${stopTime}`,
      `numberOfIntervals=${numberOfIntervals}`,
      `tolerance=${tolerance}`,
      `outputFormat="csv"`,
    ];
    if (payload.parameters && Object.keys(payload.parameters).length > 0) {
      const overrides = Object.entries(payload.parameters)
        .map(([k, v]) => {
          const safeKey = String(k).replace(/[^a-zA-Z0-9_.[\]]/g, "");
          const safeVal = String(v).replace(/["\r\n;\\]/g, "");
          return safeKey ? `${safeKey}=${safeVal}` : "";
        })
        .filter(Boolean)
        .join(",");
      if (overrides) {
        simArgs.push(`simflags="-override=${overrides}"`);
      }
    }

    const mosContents = `
loadFile("${adhocMoPath.replace(/\\/g, "/").replace(/"/g, "")}");
simulate(${simArgs.join(", ")});
getErrorString();
`;
    fs.writeFileSync(mosScriptPath, mosContents, "utf8");

    // Native ModelScript simulation engine vs OMC
    const enginePreference = payload.engine ?? "modelscript";
    let prep: NativeSimPrepWorkerResult | null = null;
    if (enginePreference !== "omc") {
      prep = await prepareNativeSimulationGuarded(tmpDir, {
        modelName: safeModelName,
        sourceFiles: [adhocMoPath],
        startTime,
        stopTime,
        numberOfIntervals,
        tolerance,
      });
    }

    const isNative = prep !== null;

    const isSandboxEnabled =
      process.env["HPC_SANDBOX_ENABLED"] === "true" ||
      (process.env["NODE_ENV"] === "production" && process.env["HPC_SANDBOX_ENABLED"] !== "false");

    const defaultSandbox = isSandboxEnabled
      ? {
          enabled: true,
          networkIsolation: true,
          readOnlyRoot: true,
          dropCapabilities: true,
          tmpfsSizeMb: 512,
        }
      : undefined;

    const hpcSpec: HpcJobSpec =
      isNative && prep
        ? {
            jobId,
            name: `Cloud-${fileNamePrefix}`,
            command: "bash",
            args: [prep.runScript],
            workingDir: tmpDir,
            env: {
              OMP_NUM_THREADS: String(profile.cpus),
            },
            profileId: profile.id,
            ...(userId ? { userId } : {}),
            sandbox: defaultSandbox,
            resources: {
              cpusPerTask: profile.cpus,
              memoryMb: profile.memoryMb,
              partition: profile.partition,
              gpus: profile.gpus,
              networkIsolation: isSandboxEnabled,
            },
          }
        : {
            jobId,
            name: `Cloud-${fileNamePrefix}`,
            command: "omc",
            args: [mosScriptPath],
            workingDir: tmpDir,
            env: {
              OMP_NUM_THREADS: String(profile.cpus),
            },
            profileId: profile.id,
            ...(userId ? { userId } : {}),
            sandbox: defaultSandbox,
            resources: {
              cpusPerTask: profile.cpus,
              memoryMb: profile.memoryMb,
              partition: profile.partition,
              gpus: profile.gpus,
              networkIsolation: isSandboxEnabled,
            },
          };

    const { submission } = await hpcEngine.submitJob(hpcSpec, profile.id);
    jobRecord.nativeJobId = submission.nativeJobId;

    if ((jobRecord.status as string) === "cancelled") {
      await hpcEngine.cancel(submission.nativeJobId);
      return;
    }

    const usage = await hpcEngine.waitForCompletion(submission.nativeJobId, tmpDir, profile);

    if ((jobRecord.status as string) === "cancelled") {
      return;
    }

    const csvFilePath = path.resolve(tmpDir, `${fileNamePrefix}_res.csv`);
    if (csvFilePath.startsWith(tmpDir + path.sep) && fs.existsSync(csvFilePath)) {
      // Persist CSV result outside tmpDir so tmpDir is always cleaned up in finally
      const resultDir = path.resolve(os.tmpdir(), "modelscript-cloud-results");
      fs.mkdirSync(resultDir, { recursive: true });
      try {
        const existingFiles = fs.readdirSync(resultDir).filter((f) => f.endsWith("_res.csv"));
        if (existingFiles.length > 200) {
          const cutoffMs = Date.now() - 60 * 60 * 1000;
          for (const file of existingFiles) {
            const fp = path.join(resultDir, file);
            try {
              const st = fs.statSync(fp);
              if (st.mtimeMs < cutoffMs) {
                fs.rmSync(fp, { force: true });
              }
            } catch {
              // Ignore individual stat/rm errors during stale cache sweep
            }
          }
        }
      } catch {
        // Best-effort stale cache sweep
      }
      const safeJobFileName = `${sanitizeDispositionName(path.basename(jobId))}_res.csv`;
      const persistedCsvPath = path.resolve(resultDir, safeJobFileName);
      const relPersisted = path.relative(resultDir, persistedCsvPath);
      if (!relPersisted || relPersisted.startsWith("..") || path.isAbsolute(relPersisted)) {
        throw new Error("Invalid CSV destination path");
      }
      fs.copyFileSync(csvFilePath, persistedCsvPath);

      jobRecord.status = "completed";
      jobRecord.resultPath = persistedCsvPath;
      jobRecord.usage = usage;
      jobRecord.endTime = Date.now();
      appendJobLog(
        jobRecord,
        `[Cloud] Modelica simulation completed in ${((jobRecord.endTime - jobRecord.startTime) / 1000).toFixed(1)}s.`,
      );
      broadcast({ type: "status", data: { status: "completed", resultPath: persistedCsvPath, usage } });

      if (database && dbJobId) {
        database.updateJobStatus(dbJobId, "SUCCESS");
        database.updateJobAccounting(dbJobId, usage);
        if (userId) {
          database.settleUserEscrow(userId, dbJobId, usage.costCredits ?? 0, `Cloud Sim: ${name}`, {
            profile: profile.id,
            ...usage,
          });
          database.createNotification(userId, userId, "simulation_completed", null, {
            jobId: jobRecord.jobId,
            dbJobId,
            name,
            domain: "modelica",
            engine: isNative ? "modelscript" : "omc",
            duration: ((jobRecord.endTime - jobRecord.startTime) / 1000).toFixed(2),
            profile: profile.id,
            status: "completed",
          });
        }
      }
    } else {
      jobRecord.status = "failed";
      const logPath = path.join(tmpDir, "simulate.log");
      let details = "";
      if (fs.existsSync(logPath)) {
        details = fs.readFileSync(logPath, "utf8");
      }
      jobRecord.error = details || "Simulation failed to produce CSV results";
      broadcast({ type: "status", data: { status: "failed", error: jobRecord.error } });
      if (database && dbJobId) {
        failComputeJob({
          database,
          dbJobId,
          userId,
          error: jobRecord.error,
          fallbackMessage: "Simulation failed",
        });
        if (userId) {
          database.createNotification(userId, userId, "simulation_failed", null, {
            jobId: jobRecord.jobId,
            dbJobId,
            name,
            domain: "modelica",
            engine: isNative ? "modelscript" : "omc",
            error: jobRecord.error,
            profile: profile.id,
            status: "failed",
          });
        }
      }
    }
  } catch (err: unknown) {
    if ((jobRecord.status as string) === "cancelled") return;
    jobRecord.status = "failed";
    jobRecord.error = err instanceof Error ? err.message : String(err);
    broadcast({ type: "status", data: { status: "failed", error: jobRecord.error } });
    if (database && dbJobId) {
      failComputeJob({
        database,
        dbJobId,
        userId,
        error: jobRecord.error,
        fallbackMessage: "Simulation error",
      });
      if (userId) {
        database.createNotification(userId, userId, "simulation_failed", null, {
          jobId: jobRecord.jobId,
          dbJobId,
          name,
          domain: "modelica",
          engine: payload.engine ?? "modelscript",
          error: jobRecord.error,
          profile: profile.id,
          status: "failed",
        });
      }
    }
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of cloud job temp directory
    }
    jobRecord.tmpDir = undefined;
  }
}

export function createCloudExecutionEnqueuer(
  deps: CloudExecutionDeps,
): (jobRecord: CloudJobRecord, payload: CloudDispatchPayload) => void {
  const { jobQueue, hpcEngine, caeRunner } = deps;

  const enqueueCloudExecution = (jobRecord: CloudJobRecord, payload: CloudDispatchPayload): void => {
    const { domain = "modelica" } = payload;
    const jobId = jobRecord.jobId;

    jobEnqueueHandlers.set(jobRecord, enqueueCloudExecution);
    jobCancelHandlers.set(jobRecord, async () => {
      if (jobRecord.domain === "cfd" || jobRecord.domain === "fea" || jobRecord.domain === "physics") {
        caeRunner.cancelJob(jobRecord.jobId);
      } else {
        await hpcEngine.cancel(jobRecord.nativeJobId || jobRecord.jobId);
      }
    });

    const broadcast = (event: { type: string; data: unknown }) => {
      for (const sub of [...jobRecord.subscribers]) {
        try {
          sub(event);
        } catch {
          // Ignore disconnected SSE subscriber errors
        }
      }
    };

    jobQueue.enqueue(jobId, async () => {
      if ((jobRecord.status as string) === "cancelled") {
        return;
      }
      jobRecord.status = "running";
      appendJobLog(jobRecord, `[Cloud] Job started running on compute cluster.`);
      broadcast({ type: "status", data: { status: "running" } });

      if (domain === "cfd" || domain === "fea" || domain === "physics") {
        await executeCaeCloudJob(deps, jobRecord, payload, broadcast);
      } else {
        await executeModelicaCloudJob(deps, jobRecord, payload, broadcast);
      }
      pruneCloudJobs();
    });
  };

  return enqueueCloudExecution;
}
