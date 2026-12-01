// SPDX-License-Identifier: AGPL-3.0-or-later

import express from "express";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LibraryDatabase } from "../database.js";
import type { JobQueue } from "../jobs.js";
import { simulateRateLimiter } from "../middleware/rate-limiter.js";
import { registerTypedRoute } from "../middleware/typed-route.js";
import {
  assertComputeJobAccess,
  completeComputeJob,
  failComputeJob,
  formatComputeJobStatus,
  holdComputeEscrow,
  runComputePreflight,
  sendComputeJobResultFile,
} from "../services/compute-job-lifecycle.js";
import { HpcEngine } from "../services/hpc/hpc-engine.js";
import type { HpcJobSpec } from "../services/hpc/hpc-types.js";
import type { NativeSimSpec } from "../services/simulation/native-sim-runner.js";
import {
  runPrepareNativeSimulationInWorker,
  type NativeSimPrepWorkerResult,
} from "../services/simulation/sim-worker-pool.js";
import type { LibraryStorage } from "../storage.js";
import { enforceExportCompliance } from "../util/compliance.js";
import { scanModelicaSource } from "../util/package-scanner.js";

const MAX_SIM_SOURCE_BYTES = Number(process.env["MAX_SIM_SOURCE_BYTES"]) || 2 * 1024 * 1024; // 2 MiB
const MAX_NATIVE_SIM_TOTAL_SOURCE_BYTES = 20 * 1024 * 1024; // 20 MiB
const NATIVE_SIM_PREP_TIMEOUT_MS = Number(process.env["NATIVE_SIM_PREP_TIMEOUT_MS"]) || 30_000;
const DEFAULT_SIM_JOB_TIMEOUT_MS = Number(process.env["SIM_JOB_TIMEOUT_MS"]) || 10 * 60 * 1000;

const SIMULATE_REQUEST_BODY_SCHEMA = {
  type: "object",
  required: ["modelName"],
  properties: {
    libraryName: { type: "string", description: "Published library package name containing the target model." },
    libraryVersion: { type: "string", description: "SemVer version of the target library package." },
    modelName: {
      type: "string",
      minLength: 1,
      description: "Fully qualified Modelica/ModelScript model name to simulate.",
    },
    modelSource: {
      type: "string",
      description: "Inline model source code (required if libraryName/libraryVersion are not supplied).",
    },
    dependencies: {
      type: "array",
      description: "Additional library dependencies to load prior to compilation.",
      items: {
        type: "object",
        properties: {
          name: { type: "string", required: true },
          version: { type: "string", required: true },
        },
      },
    },
    profile: { type: "string", description: "Optional compute resource profile identifier." },
    engine: { type: "string", enum: ["modelscript", "omc"] as const, description: "Simulation engine preference." },
    solver: { type: "string", enum: ["rk4", "cvode"] as const, description: "Numerical integration solver." },
    startTime: { type: "number", description: "Simulation start time in seconds." },
    stopTime: { type: "number", description: "Simulation stop time in seconds." },
    stepSize: { type: "number", description: "Fixed integration step size in seconds." },
    numberOfIntervals: { type: "number", description: "Number of output intervals." },
    tolerance: { type: "number", description: "Relative solver tolerance." },
  },
} as const;

const SIMULATE_JOB_STATUS_SCHEMA = {
  type: "object",
  properties: {
    status: { type: "string", enum: ["pending", "processing", "completed", "failed"] as const, required: true },
    error: { type: "string" },
    resultPath: { type: "string" },
    classesProcessed: { type: "number" },
    logs: { type: "array", items: { type: "string" } },
    profile: { type: "string" },
    retried: { type: "boolean" },
    degraded: { type: "boolean" },
    usage: {
      type: "object",
      properties: {
        wallClockSeconds: { type: "number", required: true },
        cpuCoreSeconds: { type: "number", required: true },
        peakMemoryMb: { type: "number", required: true },
        gpuSeconds: { type: "number" },
        costCredits: { type: "number", required: true },
        nativeJobId: { type: "string" },
        exitCode: { type: "number" },
        suspiciousActivity: {
          type: "string",
          enum: ["potential_cryptomining", "timeout", "credit_exhausted"] as const,
        },
        networkIsolationEnforced: { type: "boolean" },
        sandboxRuntime: { type: "string" },
      },
    },
  },
} as const;

async function prepareNativeSimulationGuarded(
  workingDir: string,
  spec: NativeSimSpec,
): Promise<NativeSimPrepWorkerResult | null> {
  let totalBytes = 0;
  for (const srcFile of spec.sourceFiles) {
    try {
      const st = fs.statSync(srcFile);
      totalBytes += st.size;
      if (totalBytes > MAX_NATIVE_SIM_TOTAL_SOURCE_BYTES) {
        console.warn(
          `[SimulateRouter] Native simulation source size exceeds ${MAX_NATIVE_SIM_TOTAL_SOURCE_BYTES} bytes; falling back.`,
        );
        return null;
      }
    } catch {
      // Ignore missing files; prepareNativeSimulation checks existsSync
    }
  }

  const workerResult = await runPrepareNativeSimulationInWorker(workingDir, spec, {
    timeoutMs: NATIVE_SIM_PREP_TIMEOUT_MS,
  });

  if (workerResult.status === "timed-out") {
    console.warn(
      `[SimulateRouter] prepareNativeSimulation timed out after ${NATIVE_SIM_PREP_TIMEOUT_MS}ms (worker ${workerResult.workerId} terminated); falling back.`,
    );
    return null;
  }
  if (workerResult.status === "oom") {
    console.warn(
      `[SimulateRouter] prepareNativeSimulation exceeded worker memory limit (worker ${workerResult.workerId}); falling back.`,
    );
    return null;
  }
  if (workerResult.status === "error") {
    console.warn(
      `[SimulateRouter] prepareNativeSimulation failed in worker: ${workerResult.error ?? "unknown error"}; falling back.`,
    );
    return null;
  }

  return workerResult.result ?? null;
}

/**
 * Creates the Express router handling `/api/v1/simulate` job submission, status polling
 * (`/api/v1/simulate/:jobId`), and CSV trajectory retrieval (`/api/v1/simulate/:jobId/result`),
 * enforcing export-compliance checks and compute credit quotas.
 */
export function simulateRouter(
  storage: LibraryStorage,
  jobQueue: JobQueue,
  database?: LibraryDatabase,
): express.Router {
  const router = express.Router();
  const hpcEngine = new HpcEngine();
  const jobOwners = new Map<string, number>();

  const checkSimJobAccess = (req: express.Request, res: express.Response, jobId: string): boolean => {
    const allowInTest = !process.env["STRICT_SIM_AUTH"];
    if (allowInTest && process.env["NODE_ENV"] === "test") return true;

    let ownerId = jobOwners.get(jobId);
    if (ownerId === undefined && database) {
      const dbJob = database.getJobByMetadataKey("jobId", jobId);
      if (dbJob && dbJob.user_id !== null) {
        ownerId = dbJob.user_id;
        jobOwners.set(jobId, ownerId);
      }
    }
    return assertComputeJobAccess(req, res, database, {
      allowInTest,
      ownerId,
      allowWhenUnowned: process.env["ALLOW_ANONYMOUS_SIMULATION"] === "true",
    });
  };

  // POST /api/v1/simulate
  // Request body: { libraryName?: string, libraryVersion?: string, modelName: string, modelSource?: string, dependencies?: { name: string; version: string }[], profile?: string }
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/simulate",
      summary: "Enqueue a Modelica / ModelScript simulation job",
      tags: ["simulate"],
      middleware: [simulateRateLimiter, enforceExportCompliance(() => database)],
      body: SIMULATE_REQUEST_BODY_SCHEMA,
      bodyDescription: "Simulation job specification.",
      responses: {
        200: {
          description: "Simulation job accepted and queued",
          schema: {
            type: "object",
            properties: {
              jobId: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    async ({ req, res, body, send }) => {
      const { libraryName, libraryVersion, modelName, modelSource, dependencies = [] } = body;

      if (!modelName) {
        res.status(400).json({ error: "Missing required field: modelName" });
        return;
      }

      if (!modelSource && (!libraryName || !libraryVersion)) {
        res.status(400).json({ error: "Either modelSource or (libraryName and libraryVersion) must be provided" });
        return;
      }

      if (typeof modelSource === "string") {
        if (Buffer.byteLength(modelSource, "utf8") > MAX_SIM_SOURCE_BYTES) {
          res.status(413).json({
            error: `modelSource exceeds maximum allowed size of ${MAX_SIM_SOURCE_BYTES} bytes`,
          });
          return;
        }
        const sourceViolations = scanModelicaSource(modelSource);
        if (sourceViolations.length > 0) {
          res.status(400).json({
            error: `Security violation in modelSource: ${sourceViolations.join(", ")}`,
            violations: sourceViolations,
          });
          return;
        }
      }

      // Pre-flight auth, sandboxing & quota check
      const preflight = runComputePreflight(req, res, database, {
        profileId: body.profile,
        allowAnonymous:
          process.env["ALLOW_ANONYMOUS_SIMULATION"] === "true" ||
          (process.env["NODE_ENV"] === "test" && !process.env["STRICT_SIM_AUTH"]),
      });
      if (!preflight.allowed) return;
      const { userId, profile, estimatedCost } = preflight;

      const allLibraries = dependencies.slice();
      if (libraryName && libraryVersion) {
        allLibraries.unshift({ name: libraryName, version: libraryVersion });
      }

      // Check if all libraries (including dependencies) are available and pre-extracted
      const libraryPaths: string[] = [];
      const loadModels: string[] = [];
      const loadFiles: string[] = [];
      const standardLibraries = ["Modelica", "ModelicaReference", "ModelicaServices", "Complex"];

      for (const lib of allLibraries) {
        if (standardLibraries.includes(lib.name)) {
          const safeVer = lib.version ? String(lib.version).replace(/[^a-zA-Z0-9_.-]/g, "") : "";
          loadModels.push(safeVer ? `loadModel(${lib.name}, {"${safeVer}"});` : `loadModel(${lib.name});`);
          continue;
        }

        if (!storage.exists(lib.name, lib.version)) {
          res.status(404).json({ error: `Library ${lib.name}@${lib.version} not found` });
          return;
        }

        const extPath = storage.getExtractedPath(lib.name, lib.version);
        if (!fs.existsSync(extPath)) {
          res.status(400).json({
            error: `Library ${lib.name}@${lib.version} is not yet processed or extraction failed.`,
          });
          return;
        }
        libraryPaths.push(path.dirname(extPath)); // MODELICAPATH expects the parent of the library folder
        loadFiles.push(path.join(extPath, "package.mo"));
      }

      // Deduplicate and join paths for MODELICAPATH
      const modelicaPath = Array.from(new Set(libraryPaths)).join(path.delimiter);

      const safeLibNamePart = String(libraryName || "adhoc").replace(/[^a-zA-Z0-9_.-]/g, "_");
      const safeLibVerPart = String(libraryVersion || "0.0").replace(/[^a-zA-Z0-9_.-]/g, "_");
      const safeModelJobPart = String(modelName).replace(/[^a-zA-Z0-9_.-]/g, "_");
      const jobId = `simulate-${safeLibNamePart}-${safeLibVerPart}-${safeModelJobPart}-${crypto.randomUUID()}`;

      let dbJobId: number | null = null;
      const billingActive = Boolean(database && userId && estimatedCost > 0);
      if (database) {
        try {
          dbJobId = database.createJob(
            `Simulation: ${modelName}`,
            "RUNNING",
            "ADHOC",
            body.engine === "omc" ? "omc" : "modelscript",
            null,
            {
              jobId,
              profile: profile.id,
            },
            userId,
          );
          if (
            !holdComputeEscrow({
              database,
              res,
              userId,
              dbJobId,
              estimatedCost,
              description: `HPC Escrow Hold: Simulation ${modelName}`,
              metadata: { jobId, profile: profile.id },
              errorTitle: "Payment Required:Insufficient Compute Credits",
              profileId: profile.id,
            })
          ) {
            return;
          }
        } catch (err) {
          console.error("[SimulateRouter] Failed to create DB job or hold escrow:", err);
          if (billingActive) {
            res.status(503).json({
              error: "Compute billing service temporarily unavailable. Please try again later.",
            });
            return;
          }
        }
      }

      if (userId) {
        if (jobOwners.size >= 5000) {
          const oldest = jobOwners.keys().next().value;
          if (oldest !== undefined) jobOwners.delete(oldest);
        }
        jobOwners.set(jobId, userId);
      }

      const simTimeoutMs = Math.min(
        30 * 60 * 1000,
        Math.max(10_000, (profile.maxWallClockMinutes ?? 10) * 60 * 1000, DEFAULT_SIM_JOB_TIMEOUT_MS),
      );

      try {
        jobQueue.enqueue(
          jobId,
          async () => {
            const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "modelscript-simulate-"));
            try {
              const mosScriptPath = path.join(tmpDir, "simulate.mos");

              // If we have ad-hoc source, write it to a file and load it
              let adhocMoPath: string | null = null;
              if (modelSource) {
                adhocMoPath = path.join(tmpDir, "adhoc.mo");
                fs.writeFileSync(adhocMoPath, modelSource, "utf8");
              }

              // Build fully qualified model name by extracting the `within` clause
              // from the model source. When the source has `within A.B.C;`, OMC loads
              // the class into that package, so simulate() needs `A.B.C.ClassName`.
              const safeModelName = String(modelName).replace(/[^a-zA-Z0-9_.]/g, "") || "Model";
              let qualifiedModelName = safeModelName;
              if (modelSource) {
                const withinMatch = modelSource.match(/^\s*within\s+([\w.]+)\s*;/m);
                if (withinMatch?.[1]) {
                  qualifiedModelName = `${withinMatch[1]}.${safeModelName}`;
                }
              }

              // Use a simple fileNamePrefix so the CSV output path is predictable and safe from path traversal
              const fileNamePrefix = safeModelName.replace(/[^a-zA-Z0-9_]/g, "_") || "model";
              const simArgs = [qualifiedModelName, `outputFormat="csv"`, `fileNamePrefix="${fileNamePrefix}"`];
              const boundedIntervals = body.numberOfIntervals
                ? Math.min(Math.max(1, Math.floor(Number(body.numberOfIntervals) || 500)), 50_000)
                : undefined;
              if (boundedIntervals) {
                simArgs.push(`numberOfIntervals=${boundedIntervals}`);
              }

              const mosContents = `
${loadModels.join("\n")}
${loadFiles.map((f) => `loadFile("${f}");`).join("\n")}
${adhocMoPath ? `loadFile("${adhocMoPath}");` : ""}
simulate(${simArgs.join(", ")});
getErrorString();
`;

              fs.writeFileSync(mosScriptPath, mosContents, "utf8");

              // Native ModelScript simulation engine vs OMC
              const enginePreference = body.engine ?? "modelscript";
              let prep: NativeSimPrepWorkerResult | null = null;
              if (enginePreference !== "omc") {
                const safeStartTime = Number.isFinite(Number(body.startTime)) ? Number(body.startTime) : undefined;
                const safeStopTime = Number.isFinite(Number(body.stopTime))
                  ? Math.min(Math.max(Number(body.stopTime), (safeStartTime ?? 0) + 1e-6), 86_400)
                  : undefined;

                const duration = (safeStopTime ?? 1) - (safeStartTime ?? 0);
                let safeStepSize: number | undefined = undefined;
                if (body.stepSize !== undefined && Number.isFinite(Number(body.stepSize))) {
                  const rawStep = Math.abs(Number(body.stepSize));
                  const minStep = duration > 0 ? duration / 500_000 : 1e-6;
                  safeStepSize = Math.max(rawStep, minStep);
                }
                let safeTolerance: number | undefined = undefined;
                if (body.tolerance !== undefined && Number.isFinite(Number(body.tolerance))) {
                  safeTolerance = Math.min(Math.max(Number(body.tolerance), 1e-12), 1.0);
                }

                prep = await prepareNativeSimulationGuarded(tmpDir, {
                  modelName: qualifiedModelName,
                  sourceFiles: [...loadFiles, ...(adhocMoPath ? [adhocMoPath] : [])],
                  libraryPaths,
                  startTime: safeStartTime,
                  stopTime: safeStopTime,
                  stepSize: safeStepSize,
                  numberOfIntervals: boundedIntervals,
                  solver: body.solver === "cvode" ? "cvode" : "rk4",
                  tolerance: safeTolerance,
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

              let hpcSpec: HpcJobSpec;
              if (isNative && prep) {
                hpcSpec = {
                  jobId,
                  name: `MSX-${fileNamePrefix}`,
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
                };
              } else {
                hpcSpec = {
                  jobId,
                  name: `OMC-${fileNamePrefix}`,
                  command: "omc",
                  args: [mosScriptPath],
                  workingDir: tmpDir,
                  env: {
                    MODELICAPATH: modelicaPath,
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
              }

              const { submission } = await hpcEngine.submitJob(hpcSpec, profile.id);
              const usage = await hpcEngine.waitForCompletion(submission.nativeJobId, tmpDir, profile);

              let csvFilePath = path.join(tmpDir, `${fileNamePrefix}_res.csv`);
              if (!fs.existsSync(csvFilePath)) {
                const qualifiedPrefix = qualifiedModelName.replace(/[^a-zA-Z0-9_]/g, "_");
                const qualifiedCsvPath = path.join(tmpDir, `${qualifiedPrefix}_res.csv`);
                if (fs.existsSync(qualifiedCsvPath)) {
                  csvFilePath = qualifiedCsvPath;
                }
              }

              if (!fs.existsSync(csvFilePath)) {
                const logPath = path.join(tmpDir, "simulate.log");
                let details = "";
                if (fs.existsSync(logPath)) {
                  details = fs.readFileSync(logPath, "utf8");
                }
                const slurmLog = path.join(tmpDir, `slurm-${submission.nativeJobId}.out`);
                let slurmDetails = "";
                if (fs.existsSync(slurmLog)) {
                  slurmDetails = fs.readFileSync(slurmLog, "utf8");
                }
                const files = fs.readdirSync(tmpDir);
                throw new Error(
                  `Simulation failed to produce a .csv result file (exitCode: ${usage.exitCode}).\nExpected path: ${csvFilePath}\nFiles in tmpDir: ${files.join(
                    ", ",
                  )}\nLOG: ${details}\nSLURM: ${slurmDetails}`,
                );
              }

              // Persist the CSV result outside tmpDir so tmpDir can be cleaned up in finally
              const resultDir = path.resolve(os.tmpdir(), "modelscript-simulate-results");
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
                      // Ignore individual file stat/rm errors during stale cache sweep
                    }
                  }
                }
              } catch {
                // Best-effort cleanup of expired simulation CSV files
              }
              const safeJobFileName = `${path.basename(jobId).replace(/[^a-zA-Z0-9_.-]/g, "_")}_res.csv`;
              const persistedCsvPath = path.resolve(resultDir, safeJobFileName);
              const relPersisted = path.relative(resultDir, persistedCsvPath);
              if (!relPersisted || relPersisted.startsWith("..") || path.isAbsolute(relPersisted)) {
                throw new Error("Invalid CSV destination path");
              }
              fs.copyFileSync(csvFilePath, persistedCsvPath);

              // Store the result path on the job so the GET route can stream it back
              const status = jobQueue.getStatus(jobId);
              if (status) {
                status.resultPath = persistedCsvPath;
                status.profile = profile.id;
                status.usage = usage;
              }

              completeComputeJob({
                database,
                dbJobId,
                userId,
                costCredits: usage.costCredits ?? 0,
                description: `Simulation: ${modelName}`,
                metadata: { profile: profile.id, ...usage },
                accounting: usage,
                notificationType: "simulation_completed",
                grantReferralReward: true,
              });
            } catch (err) {
              failComputeJob({
                database,
                dbJobId,
                userId,
                error: err,
                fallbackMessage: "Simulation execution failed",
              });
              console.error("Simulation Job %s failed:", jobId, err);
              throw err;
            } finally {
              fs.rmSync(tmpDir, { recursive: true, force: true });
            }
          },
          { timeoutMs: simTimeoutMs },
        );
      } catch (err) {
        jobOwners.delete(jobId);
        failComputeJob({
          database,
          dbJobId,
          userId,
          error: err,
          fallbackMessage: "Simulation queue is currently full",
          failureReason: "platform_fault",
        });
        res.setHeader("Retry-After", "5");
        res.status(503).json({
          error: "Simulation queue is currently full. Please retry shortly.",
        });
        return;
      }

      send(200, { jobId });
    },
  );

  // GET /api/v1/simulate/:jobId
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/simulate/:jobId",
      summary: "Get the current status of a simulation job",
      tags: ["simulate"],
      params: {
        type: "object",
        properties: {
          jobId: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Simulation job status",
          schema: SIMULATE_JOB_STATUS_SCHEMA,
        },
      },
    },
    ({ req, res, params, send }) => {
      const { jobId } = params;
      const status = jobQueue.getStatus(jobId);

      if (!status) {
        res.status(404).json({ error: "Job not found" });
        return;
      }
      if (!checkSimJobAccess(req, res, jobId)) {
        return;
      }

      send(200, formatComputeJobStatus(status));
    },
  );

  // GET /api/v1/simulate/:jobId/result
  router.get("/simulate/:jobId/result", async (req, res) => {
    const { jobId } = req.params;
    const status = jobQueue.getStatus(jobId);

    if (!status) {
      return res.status(404).json({ error: "Job not found" });
    }
    if (!checkSimJobAccess(req, res, jobId)) {
      return;
    }

    sendComputeJobResultFile(res, status, {
      notCompleted: "Simulation not completed yet",
      missingFile: "Result file missing but job completed.",
    });
    return;
  });

  return router;
}
