// SPDX-License-Identifier: AGPL-3.0-or-later

import express, { type Router } from "express";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { LibraryDatabase } from "../../database.js";
import type { JobQueue } from "../../jobs.js";
import { optionalAuth } from "../../middleware/auth-middleware.js";
import { defaultApiLimiter, simulateRateLimiter } from "../../middleware/rate-limiter.js";
import { registerTypedRoute } from "../../middleware/typed-route.js";
import { CaeResultProcessor } from "../../services/cae-result-processor.js";
import type { CaeJobSpec, CaeSolverRunner } from "../../services/cae-solver-runner.js";
import { CaeTelemetryStreamer, type CaeSolverType } from "../../services/cae-telemetry-streamer.js";
import {
  assertComputeJobAccess,
  failComputeJob,
  holdComputeEscrow,
  resolveComputeActor,
  runComputePreflight,
} from "../../services/compute-job-lifecycle.js";
import { listComputeProfiles } from "../../services/hpc/compute-profiles.js";
import { SlurmRestDriver } from "../../services/hpc/drivers/slurm-rest-driver.js";
import { checkComputeQuota } from "../../services/hpc/quota-guard.js";
import { enforceExportCompliance } from "../../util/compliance.js";
import { publicErrorMessage } from "../../util/http-error.js";
import { logger } from "../../util/logger.js";
import { AUTH_SECURITY } from "../openapi/schemas.js";
import {
  CAE_CACHE_DIR,
  getSafeCaeUploadPath,
  getSharedCaeHpcEngine,
  resolveCaeSolverType,
  sanitizeHash,
  sha256,
  upload,
} from "./cae-helpers.js";

const CAE_COMPUTE_PROFILE_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string", required: true },
    name: { type: "string", required: true },
    description: { type: "string", required: true },
    partition: { type: "string", required: true },
    cpus: { type: "number", required: true },
    memoryMb: { type: "number", required: true },
    gpus: { type: "number" },
    gpuType: { type: "string", enum: ["a100", "v100", "t4", "h100"] as const },
    tasksPerNode: { type: "number" },
    nodes: { type: "number" },
    costCreditsPerHour: { type: "number", required: true },
    maxWallClockMinutes: { type: "number" },
  },
} as const;

/**
 * CAE single-job submission, upload, cluster status, telemetry, logs, results, and retry routes.
 */
export function createCaeJobsRouter(jobQueue: JobQueue, database: LibraryDatabase, runner: CaeSolverRunner): Router {
  const router = express.Router();
  router.use(defaultApiLimiter);
  const activeStreamers = new Map<string, CaeTelemetryStreamer>();

  // 0. List Available Compute Profiles & Costs
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/cae/profiles",
      summary: "List available CAE compute profiles",
      tags: ["cae"],
      responses: {
        200: {
          description: "Available CAE compute profiles",
          schema: {
            type: "object",
            properties: {
              profiles: { type: "array", required: true, items: CAE_COMPUTE_PROFILE_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ send }) => {
      send(200, { profiles: listComputeProfiles() });
    },
  );

  // 1. Upload Mesh or CAD Geometry with CAS deduplication
  const requireCaeUploadAuth: express.RequestHandler = (req, res, next) => {
    if (process.env["NODE_ENV"] !== "test") {
      const { userId } = resolveComputeActor(req, database);
      if (!userId) {
        res.status(401).json({ error: "Authentication required" });
        return;
      }
    }
    next();
  };

  router.post(["/cae/upload", "/hpc/upload"], optionalAuth, requireCaeUploadAuth, upload.single("file"), (req, res) => {
    const tmpPath = getSafeCaeUploadPath(req.file?.path);
    try {
      const { userId } = resolveComputeActor(req, database);
      if (process.env["NODE_ENV"] !== "test" && !userId) {
        return res.status(401).json({ error: "Authentication required" });
      }
      if (!req.file || (req.file.path && !tmpPath)) {
        return res.status(400).json({ error: "No file uploaded or invalid file path." });
      }

      const fileBuffer = req.file.buffer ?? (tmpPath ? fs.readFileSync(tmpPath) : Buffer.alloc(0));
      const hash = sha256(fileBuffer);
      const safe = sanitizeHash(hash);
      const safeFileName =
        path.basename(req.file.originalname || "payload.dat").replace(/[^a-zA-Z0-9._-]/g, "_") || "payload.dat";
      const targetDir = path.join(CAE_CACHE_DIR, safe);
      const resolvedDir = path.resolve(targetDir);
      const targetFile = path.resolve(resolvedDir, safeFileName);
      if (!targetFile.startsWith(resolvedDir + path.sep)) {
        return res.status(400).json({ error: "Invalid filename." });
      }

      if (fs.existsSync(targetFile)) {
        return res.json({ hash, cached: true, message: "File already cached." });
      }

      fs.mkdirSync(resolvedDir, { recursive: true });
      fs.writeFileSync(targetFile, fileBuffer);

      res.json({ hash, cached: false, filename: req.file.originalname, message: "File cached successfully." });
      return;
    } finally {
      if (tmpPath) {
        try {
          if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
        } catch {
          // Best-effort cleanup of temporary CAE upload file
        }
      }
    }
  });

  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/cae/jobs",
      summary: "Submit a new CAE simulation job (CalculiX, SU2, OpenFOAM)",
      tags: ["cae"],
      security: AUTH_SECURITY,
      middleware: [simulateRateLimiter, enforceExportCompliance(() => database), express.json({ limit: "50mb" })],
      body: {
        type: "object",
        properties: {
          solver: { type: "string" },
          title: { type: "string" },
          deck: {
            type: "object",
            properties: {
              content: { type: "string" },
              casHash: { type: "string" },
              format: { type: "string" },
            },
          },
          geometry: {
            type: "object",
            properties: {
              casHash: { type: "string" },
            },
          },
          options: {
            type: "object",
            properties: {
              profile: { type: "string" },
              cores: { type: "number" },
              timeoutSeconds: { type: "number" },
              runner: { type: "string" },
            },
            additionalProperties: true,
          },
        },
      } as const,
      responses: {
        200: {
          description: "Submitted CAE job confirmation",
          schema: {
            type: "object",
            properties: {
              jobId: { type: "string", required: true },
              status: { type: "string", required: true },
              solver: { type: "string", required: true },
              profile: { type: "string", required: true },
              resultDir: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    async ({ req, body, res, send }) => {
      try {
        const { solver = "calculix", title, deck, geometry, options = {} } = body ?? {};

        if (!deck || (!deck.content && !deck.casHash)) {
          res.status(400).json({ error: "Missing required deck content or casHash." });
          return;
        }

        const solverType: CaeSolverType = resolveCaeSolverType(solver);
        let deckContent = deck.content ?? "";

        if (!deckContent && deck.casHash) {
          const safe = sanitizeHash(deck.casHash);
          const deckDir = path.join(CAE_CACHE_DIR, safe);
          const files = fs.readdirSync(deckDir);
          const firstFile = files[0];
          if (!firstFile) {
            res.status(404).json({ error: "Deck not found in CAS cache." });
            return;
          }
          deckContent = fs.readFileSync(path.join(deckDir, firstFile), "utf8");
        }

        // Geometry file path
        let geomPath: string | undefined;
        if (geometry?.casHash) {
          const safeGeom = sanitizeHash(geometry.casHash);
          const geomDir = path.join(CAE_CACHE_DIR, safeGeom);
          if (fs.existsSync(geomDir)) {
            const geomFiles = fs.readdirSync(geomDir);
            const firstGeom = geomFiles[0];
            if (firstGeom) {
              geomPath = path.join(geomDir, firstGeom);
            }
          }
        }

        // Pre-flight authentication, sandboxing, and quota check
        const profile = options.profile || "standard";
        const preflight = runComputePreflight(req, res, database, {
          profileId: profile,
          allowAnonymous: process.env["NODE_ENV"] !== "production",
        });
        if (!preflight.allowed) {
          return;
        }
        const { userId, estimatedCost } = preflight;

        // Create DB job with isolated per-run resultDir
        const deckHash = sha256(`${deckContent}:${geometry?.casHash || ""}`);
        const safeDeckHash = deckHash.replace(/[^a-f0-9]/g, "").slice(0, 16);
        const runNonce = crypto.randomBytes(4).toString("hex");
        const safeSolver = ["calculix", "su2", "openfoam"].includes(solverType) ? solverType : "calculix";
        const resultDir = path.resolve(CAE_CACHE_DIR, "results", `${safeSolver}_${safeDeckHash}_${runNonce}`);
        const dbJobId = database.createJob(
          `CAE ${solverType.toUpperCase()}: ${title || "Simulation"}`,
          "RUNNING",
          "ADHOC",
          "ide",
          null,
          { resultDir, solver: solverType, profile },
          userId,
        );

        if (
          !holdComputeEscrow({
            database,
            res,
            userId,
            dbJobId,
            estimatedCost,
            description: `HPC Escrow Hold: CAE ${solverType.toUpperCase()}`,
            metadata: { profile, solver: solverType },
          })
        ) {
          return;
        }

        const streamer = new CaeTelemetryStreamer(solverType);
        activeStreamers.set(dbJobId.toString(), streamer);

        const runnerOption: CaeJobSpec["runner"] =
          options.runner === "auto" ||
          options.runner === "docker" ||
          options.runner === "host" ||
          options.runner === "fallback"
            ? options.runner
            : "auto";
        const jobSpec: CaeJobSpec = {
          jobId: dbJobId.toString(),
          solver: solverType,
          deckContent,
          deckFormat:
            deck.format === "inp" || deck.format === "cfg" ? deck.format : solverType === "su2" ? "cfg" : "inp",
          geometryPath: geomPath,
          cores: options.cores || 4,
          timeoutSeconds: options.timeoutSeconds || 1800,
          runner: runnerOption,
          profile,
          resultDir,
        };

        try {
          fs.mkdirSync(resultDir, { recursive: true });
          fs.writeFileSync(path.join(resultDir, "job_spec.json"), JSON.stringify(jobSpec, null, 2), "utf8");
        } catch {
          // Best-effort persistence of job_spec.json snapshot
        }

        // Enqueue job execution
        jobQueue.enqueue(`cae-${dbJobId}`, async () => {
          try {
            const result = await runner.executeJob(jobSpec, streamer);
            if (result.status === "completed") {
              database.updateJobStatus(dbJobId, "SUCCESS");
              if (result.usage) {
                const effectiveCost = result.simulatedFallback ? 0 : (result.usage.costCredits ?? 0);
                database.updateJobAccounting(dbJobId, {
                  computeProfile: result.profile || profile,
                  cpuSeconds: result.usage.cpuCoreSeconds,
                  peakMemoryMb: result.usage.peakMemoryMb,
                  gpuSeconds: result.usage.gpuSeconds,
                  costCredits: effectiveCost,
                });

                if (userId) {
                  database.settleUserEscrow(
                    userId,
                    dbJobId,
                    effectiveCost,
                    `CAE ${solverType.toUpperCase()}: ${title || "Simulation"}${result.simulatedFallback ? " (Synthetic Fallback)" : ""}`,
                    {
                      profile: result.profile || profile,
                      ...result.usage,
                      costCredits: effectiveCost,
                      simulatedFallback: Boolean(result.simulatedFallback),
                    },
                  );
                }
              }
              const status = jobQueue.getStatus(`cae-${dbJobId}`);
              if (status && result.resultVtuPath) status.resultPath = result.resultVtuPath;
            } else if (result.status === "cancelled") {
              database.updateJobStatus(dbJobId, "CANCELLED");
              if (userId) {
                database.releaseUserEscrow(userId, dbJobId, "CAE job cancelled");
              }
            } else {
              failComputeJob({ database, dbJobId, userId, error: result.error, fallbackMessage: "CAE job failed" });
            }
          } catch (err: unknown) {
            failComputeJob({ database, dbJobId, userId, error: err, fallbackMessage: "CAE execution exception" });
          } finally {
            activeStreamers.delete(dbJobId.toString());
          }
        });

        send(200, {
          jobId: dbJobId.toString(),
          status: "queued",
          solver: solverType,
          profile,
          resultDir,
        });
      } catch (err: unknown) {
        logger.error("POST /cae/jobs ERROR", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to submit CAE job") });
      }
    },
  );

  // 3. Get CAE Job Status
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/cae/jobs/:id",
      summary: "Get CAE job status and resource usage",
      tags: ["cae"],
      security: AUTH_SECURITY,
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "CAE job details and usage",
          schema: {
            type: "object",
            properties: {
              jobId: { type: "string", required: true },
              name: { type: "string", required: true },
              status: { type: "string", required: true },
              createdAt: { type: "string", required: true },
              completedAt: { type: "string", required: true, nullable: true },
              resultPath: { type: "string" },
              profile: { type: "string", nullable: true },
              usage: {
                type: "object",
                required: true,
                properties: {
                  cpuSeconds: { type: "number", nullable: true },
                  cpuCoreSeconds: { type: "number", nullable: true },
                  peakMemoryMb: { type: "number", nullable: true },
                  gpuSeconds: { type: "number", nullable: true },
                  costCredits: { type: "number", nullable: true },
                },
              },
            },
          } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      const dbJob = database.getJob(parseInt(params.id, 10));
      if (!dbJob) {
        res.status(404).json({ error: "Job not found." });
        return;
      }
      if (!assertComputeJobAccess(req, res, database, { ownerId: dbJob.user_id, allowWhenUnowned: true })) {
        return;
      }

      const queueStatus = jobQueue.getStatus(`cae-${params.id}`);
      const resolvedStatus =
        queueStatus?.status || (dbJob.status === "SUCCESS" ? "completed" : dbJob.status.toLowerCase());
      send(200, {
        jobId: dbJob.id.toString(),
        name: dbJob.name,
        status: resolvedStatus,
        createdAt: dbJob.started_at,
        completedAt: dbJob.completed_at,
        resultPath: queueStatus?.resultPath,
        profile: dbJob.compute_profile,
        usage: {
          cpuSeconds: dbJob.cpu_seconds,
          cpuCoreSeconds: dbJob.cpu_seconds,
          peakMemoryMb: dbJob.peak_memory_mb,
          gpuSeconds: dbJob.gpu_seconds,
          costCredits: dbJob.cost_credits,
        },
      });
    },
  );

  // 3b. List User's Completed HPC Jobs with Artifacts
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/cae/user-jobs",
      summary: "List completed CAE HPC jobs for the current user",
      tags: ["cae"],
      security: AUTH_SECURITY,
      query: {
        type: "object",
        properties: {
          limit: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Completed CAE jobs list",
          schema: {
            type: "object",
            properties: {
              jobs: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    id: { type: "number", required: true },
                    name: { type: "string", required: true },
                    status: { type: "string", required: true },
                    solver: { type: "string", required: true },
                    computeProfile: { type: "string", required: true },
                    cpuSeconds: { type: "number", required: true },
                    gpuSeconds: { type: "number", required: true },
                    costCredits: { type: "number", required: true },
                    startedAt: { type: "string", required: true },
                    completedAt: { type: "string", required: true, nullable: true },
                    hasVtu: { type: "boolean", required: true },
                    hasScalars: { type: "boolean", required: true },
                    scalars: { type: "object", properties: {}, additionalProperties: true },
                    resultDir: { type: "string" },
                  },
                },
              },
              count: { type: "number", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, query, res, send }) => {
      try {
        const { userId } = resolveComputeActor(req, database);
        if (!userId) {
          res.status(401).json({ error: "Unauthorized" });
          return;
        }
        const limit = Math.min(50, Math.max(1, parseInt(query.limit ?? "", 10) || 20));
        const jobs = database.getUserCompletedHpcJobs(userId, limit);
        send(200, { jobs, count: jobs.length });
      } catch (err: unknown) {
        logger.error("[CaeRouter] GET /cae/user-jobs error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to list CAE jobs") });
      }
    },
  );

  // 3c. Get Cluster Health & Diagnostics
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: ["/cae/cluster/status", "/hpc/cluster/status"],
      summary: "Get CAE cluster health, partitions, and compute nodes",
      tags: ["cae", "hpc"],
      responses: {
        200: {
          description: "CAE cluster status and diagnostics",
          schema: {
            type: "object",
            properties: {
              backend: { type: "string", required: true },
              connected: { type: "boolean", required: true },
              latencyMs: { type: "number", required: true },
              version: { type: "string" },
              stagingBackend: { type: "string", required: true },
              partitions: {
                type: "array",
                required: true,
                items: { type: "object", properties: {}, additionalProperties: true },
              },
              nodesCount: { type: "number", required: true },
              nodes: {
                type: "array",
                required: true,
                items: { type: "object", properties: {}, additionalProperties: true },
              },
            },
          } as const,
        },
      },
    },
    async ({ res, send }) => {
      try {
        const hpcEngine = getSharedCaeHpcEngine();
        const driver = hpcEngine.getDriver();
        const stager = hpcEngine.getStager();

        let connected = true;
        let latencyMs = 0;
        let version: string | undefined;
        let partitions: Record<string, unknown>[] = [];
        let nodes: Record<string, unknown>[] = [];

        if (driver instanceof SlurmRestDriver) {
          const pingRes = await driver.ping();
          connected = pingRes.ok;
          latencyMs = pingRes.latencyMs;
          version = pingRes.version;
          if (connected) {
            partitions = (await driver.getPartitions()) as unknown as Record<string, unknown>[];
            nodes = (await driver.getNodes()) as unknown as Record<string, unknown>[];
          }
        } else if (driver.type === "slurm") {
          version = "slurm (local CLI)";
        } else {
          version = "local-process";
        }

        if (partitions.length === 0) {
          partitions = [
            {
              name: "wasm-edge",
              label: "Browser WASM / WebGPU Pre-Flight",
              state: "UP",
              nodesTotal: 1,
              nodesIdle: 1,
              cpusPerNode: 8,
              memoryGb: 16,
              gpus: "WebGPU (Local)",
              maxTime: "00:15:00",
              costCreditsPerMin: 0,
              solvers: ["DAEBuilder WASM", "RK45 WebGPU", "Tet10 FEA", "LBM D2Q9"],
            },
            {
              name: "compute-standard",
              label: "Standard Multi-Core Slurm Partition",
              state: "UP",
              nodesTotal: 8,
              nodesIdle: 6,
              cpusPerNode: 16,
              memoryGb: 64,
              gpus: "None",
              maxTime: "04:00:00",
              costCreditsPerMin: 0.25,
              solvers: ["OpenModelica DASSL/IDA", "CalculiX C3D10", "Sobol/LHS Sweep Runner"],
            },
            {
              name: "compute-high-cpu",
              label: "High-Density MPI Partition (64-Core EPYC)",
              state: "UP",
              nodesTotal: 12,
              nodesIdle: 9,
              cpusPerNode: 64,
              memoryGb: 256,
              gpus: "None",
              maxTime: "24:00:00",
              costCreditsPerMin: 0.85,
              solvers: ["SU2 Parallel RANS", "OpenFOAM simpleFoam/pimpleFoam", "Slurm Job Arrays"],
            },
            {
              name: "gpu-accelerated",
              label: "NVIDIA A100 80GB SXM4 Tensor Partition",
              state: "UP",
              nodesTotal: 4,
              nodesIdle: 3,
              cpusPerNode: 32,
              memoryGb: 512,
              gpus: "4× NVIDIA A100 80GB",
              maxTime: "12:00:00",
              costCreditsPerMin: 2.4,
              solvers: ["Batched Monte Carlo UQ", "POD/SINDy ROM Trainer", "GPU Adjoint Calibration"],
            },
          ];
        }

        if (nodes.length === 0) {
          nodes = [
            { name: "slurm-std-01", partition: "compute-standard", state: "IDLE", cpus: 16, memoryGb: 64, load: 0.12 },
            {
              name: "slurm-std-02",
              partition: "compute-standard",
              state: "ALLOCATED",
              cpus: 16,
              memoryGb: 64,
              load: 0.78,
            },
            { name: "slurm-hpc-01", partition: "compute-high-cpu", state: "IDLE", cpus: 64, memoryGb: 256, load: 0.18 },
            {
              name: "slurm-gpu-a100-01",
              partition: "gpu-accelerated",
              state: "IDLE",
              cpus: 32,
              memoryGb: 512,
              load: 0.08,
            },
          ];
        }

        send(200, {
          backend: driver.type,
          connected,
          latencyMs,
          version,
          stagingBackend: stager.type,
          partitions,
          nodesCount: nodes.length,
          nodes,
        });
      } catch (err: unknown) {
        logger.error("[CaeRouter] GET /cae/cluster/status error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to fetch cluster status") });
      }
    },
  );

  // 3d. Get CAE Job Reproduction Specification
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/cae/jobs/:id/reproduce-spec",
      summary: "Get CAE job reproduction specification",
      tags: ["cae"],
      security: AUTH_SECURITY,
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "CAE job reproduction specification",
          schema: {
            type: "object",
            properties: {
              jobId: { type: "number", required: true },
              name: { type: "string", required: true },
              solver: { type: "string", required: true },
              profile: { type: "string", required: true },
              deckContent: { type: "string", required: true, nullable: true },
              deckFormat: { type: "string", required: true },
              geometryPath: { type: "string", required: true, nullable: true },
              cores: { type: "number", required: true },
              costCredits: { type: "number", required: true },
              cpuSeconds: { type: "number", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      try {
        const dbJob = database.getJob(parseInt(params.id, 10));
        if (!dbJob) {
          res.status(404).json({ error: "Job not found." });
          return;
        }
        if (!assertComputeJobAccess(req, res, database, { ownerId: dbJob.user_id, allowWhenUnowned: true })) {
          return;
        }

        const metadata = (dbJob.metadata ? JSON.parse(dbJob.metadata) : {}) as {
          resultDir?: string | undefined;
          solver?: string | undefined;
          profile?: string | undefined;
          title?: string | undefined;
        };

        const resultDir = metadata.resultDir;
        let jobSpec: Partial<CaeJobSpec> | null = null;
        if (resultDir) {
          const specFile = path.join(resultDir, "job_spec.json");
          if (fs.existsSync(specFile)) {
            try {
              jobSpec = JSON.parse(fs.readFileSync(specFile, "utf8")) as Partial<CaeJobSpec>;
            } catch {
              // Ignore unreadable or malformed job_spec.json
            }
          }
        }

        let solver = metadata.solver || "calculix";
        if (!metadata.solver && dbJob.name) {
          if (dbJob.name.includes("SU2")) solver = "su2";
          else if (dbJob.name.includes("OPENFOAM")) solver = "openfoam";
        }

        send(200, {
          jobId: dbJob.id,
          name: dbJob.name,
          solver,
          profile: dbJob.compute_profile || "standard",
          deckContent: jobSpec?.deckContent || null,
          deckFormat: jobSpec?.deckFormat || (solver === "su2" ? "cfg" : "inp"),
          geometryPath: jobSpec?.geometryPath || null,
          cores: jobSpec?.cores || 4,
          costCredits: dbJob.cost_credits || 0,
          cpuSeconds: dbJob.cpu_seconds || 0,
        });
      } catch (err: unknown) {
        logger.error("[CaeRouter] GET /cae/jobs/:id/reproduce-spec error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to fetch job reproduction spec") });
      }
    },
  );

  // 4. Cancel CAE Job
  const cancelCaeJob = (
    req: express.Request,
    res: express.Response,
    idParam: string,
  ): { success: boolean; cancelled: boolean } | null => {
    const jobId = parseInt(idParam, 10);
    const dbJob = !Number.isNaN(jobId) ? database.getJob(jobId) : undefined;
    if (dbJob && !assertComputeJobAccess(req, res, database, { ownerId: dbJob.user_id, allowWhenUnowned: true })) {
      return null;
    }
    const cancelled = runner.cancelJob(idParam);
    if (dbJob && dbJob.status !== "SUCCESS" && dbJob.status !== "FAILED" && dbJob.status !== "CANCELLED") {
      database.updateJobStatus(jobId, "CANCELLED");
      if (dbJob.user_id) {
        database.releaseUserEscrow(dbJob.user_id, jobId, "User cancelled CAE job");
      }
    }
    return { success: true, cancelled };
  };

  registerTypedRoute(
    router,
    {
      method: "delete",
      mountPath: "/api/v1",
      path: "/cae/jobs/:id",
      summary: "Cancel a running CAE simulation job (DELETE)",
      tags: ["cae"],
      security: AUTH_SECURITY,
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "CAE job cancellation status",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              cancelled: { type: "boolean", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      const payload = cancelCaeJob(req, res, params.id);
      if (payload) {
        send(200, payload);
      }
    },
  );

  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/cae/jobs/:id/cancel",
      summary: "Cancel a running CAE simulation job",
      tags: ["cae"],
      security: AUTH_SECURITY,
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "CAE job cancellation status",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              cancelled: { type: "boolean", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      const payload = cancelCaeJob(req, res, params.id);
      if (payload) {
        send(200, payload);
      }
    },
  );

  // 4b. Get CAE Job Logs
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/cae/jobs/:id/logs",
      summary: "Fetch execution logs for a CAE simulation job",
      tags: ["cae"],
      security: AUTH_SECURITY,
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "CAE job execution logs",
          schema: {
            type: "object",
            properties: {
              jobId: { type: "number", required: true },
              status: { type: "string", required: true },
              logs: { type: "array", required: true, items: { type: "string" } },
            },
          } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      const idParam = params.id;
      const jobId = parseInt(idParam, 10);
      const dbJob = !Number.isNaN(jobId) ? database.getJob(jobId) : undefined;
      if (!dbJob) {
        res.status(404).json({ error: "Job not found." });
        return;
      }
      if (!assertComputeJobAccess(req, res, database, { ownerId: dbJob.user_id, allowWhenUnowned: true })) {
        return;
      }

      const metadata = (dbJob.metadata ? JSON.parse(dbJob.metadata) : {}) as {
        resultDir?: string | undefined;
        logs?: string[] | undefined;
      };
      let logs: string[] = Array.isArray(metadata.logs) ? metadata.logs : [];
      if (metadata.resultDir) {
        for (const logFile of ["solver.log", "run.log", "output.log"]) {
          const logPath = path.join(metadata.resultDir, logFile);
          if (fs.existsSync(logPath)) {
            logs = fs.readFileSync(logPath, "utf8").split("\n");
            break;
          }
        }
      }
      const queueStatus = jobQueue.getStatus(`cae-${jobId}`) ?? jobQueue.getStatus(idParam);
      if (logs.length === 0 && queueStatus?.logs) {
        logs = queueStatus.logs;
      }
      send(200, { jobId: dbJob.id, status: dbJob.status.toLowerCase(), logs });
    },
  );

  // 4c. Retry CAE Job
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/cae/jobs/:id/retry",
      summary: "Retry a CAE simulation job",
      tags: ["cae"],
      security: AUTH_SECURITY,
      middleware: [simulateRateLimiter],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      responses: {
        202: {
          description: "Retried CAE job queued",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              jobId: { type: "string", required: true },
              previousJobId: { type: "string", required: true },
              status: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      const idParam = params.id;
      const jobId = parseInt(idParam, 10);
      const dbJob = !Number.isNaN(jobId) ? database.getJob(jobId) : undefined;
      if (!dbJob) {
        res.status(404).json({ error: "Job not found." });
        return;
      }
      if (!assertComputeJobAccess(req, res, database, { ownerId: dbJob.user_id, allowWhenUnowned: true })) {
        return;
      }

      const metadata = (dbJob.metadata ? JSON.parse(dbJob.metadata) : {}) as {
        resultDir?: string | undefined;
        solver?: CaeSolverType | undefined;
        profile?: string | undefined;
      };

      const userId = dbJob.user_id ?? resolveComputeActor(req, database).userId;
      const retryProfile = metadata.profile || dbJob.compute_profile || "standard";
      let estimatedCost = 0;
      if (userId) {
        const quota = checkComputeQuota(userId, retryProfile, database);
        if (!quota.allowed) {
          res.status(402).json({
            error: "Payment Required: Insufficient Compute Credits",
            message: quota.reason,
            creditBalance: quota.userBalance,
            required: quota.estimatedCost,
            profile: quota.profileId,
          });
          return;
        }
        estimatedCost = quota.estimatedCost;
      }

      const newJobId = database.createJob(
        dbJob.name,
        "PENDING",
        dbJob.type || "ADHOC",
        dbJob.trigger_source || "ide",
        dbJob.repository_id ?? null,
        metadata,
        userId ?? null,
      );

      if (
        !holdComputeEscrow({
          database,
          res,
          userId,
          dbJobId: newJobId,
          estimatedCost,
          description: `HPC Escrow Hold (Retry): ${dbJob.name}`,
          metadata: { profile: retryProfile, previousJobId: dbJob.id },
        })
      ) {
        return;
      }

      if (metadata.resultDir) {
        const specFile = path.join(metadata.resultDir, "job_spec.json");
        if (fs.existsSync(specFile)) {
          try {
            const parsedSpec = JSON.parse(fs.readFileSync(specFile, "utf8")) as CaeJobSpec;
            if (parsedSpec && parsedSpec.deckContent) {
              const retrySolver: CaeSolverType = parsedSpec.solver || metadata.solver || "calculix";
              const streamer = new CaeTelemetryStreamer(retrySolver);
              activeStreamers.set(newJobId.toString(), streamer);
              const retrySpec: CaeJobSpec = {
                ...parsedSpec,
                jobId: newJobId.toString(),
              };
              jobQueue.enqueue(`cae-${newJobId}`, async () => {
                try {
                  database.updateJobStatus(newJobId, "RUNNING");
                  const result = await runner.executeJob(retrySpec, streamer);
                  if (result.status === "completed") {
                    database.updateJobStatus(newJobId, "SUCCESS");
                    const effectiveCost = result.simulatedFallback ? 0 : (result.usage?.costCredits ?? 0);
                    if (result.usage) {
                      database.updateJobAccounting(newJobId, {
                        computeProfile: result.profile || retryProfile,
                        cpuSeconds: result.usage.cpuCoreSeconds,
                        peakMemoryMb: result.usage.peakMemoryMb,
                        gpuSeconds: result.usage.gpuSeconds,
                        costCredits: effectiveCost,
                      });
                    }
                    if (userId) {
                      database.settleUserEscrow(userId, newJobId, effectiveCost, `${dbJob.name} (Retry)`);
                    }
                  } else if (result.status === "cancelled") {
                    database.updateJobStatus(newJobId, "CANCELLED");
                    if (userId) {
                      database.releaseUserEscrow(userId, newJobId, "CAE retry job cancelled");
                    }
                  } else {
                    failComputeJob({
                      database,
                      dbJobId: newJobId,
                      userId,
                      error: result.error,
                      fallbackMessage: "CAE retry job failed",
                    });
                  }
                } catch (err: unknown) {
                  failComputeJob({
                    database,
                    dbJobId: newJobId,
                    userId,
                    error: err,
                    fallbackMessage: "CAE retry execution exception",
                  });
                } finally {
                  activeStreamers.delete(newJobId.toString());
                }
              });
            }
          } catch {
            // Best-effort re-attachment of live log streamer on job restart
          }
        }
      }

      send(202, {
        success: true,
        jobId: newJobId.toString(),
        previousJobId: dbJob.id.toString(),
        status: "queued",
      });
    },
  );

  // 5. Real-Time Telemetry Stream (Server-Sent Events)
  router.get("/cae/jobs/:id/events", (req, res) => {
    const dbJob = database.getJob(parseInt(req.params.id, 10));
    if (dbJob && !assertComputeJobAccess(req, res, database, { ownerId: dbJob.user_id, allowWhenUnowned: true })) {
      return;
    }
    const streamer = activeStreamers.get(req.params.id);
    if (!streamer) {
      // If job is already done or not found, send single completion or error event
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Connection", "keep-alive");
      res.write(`data: ${JSON.stringify({ type: "phase", phase: "Stream Unavailable or Completed" })}\n\n`);
      return res.end();
    }

    streamer.attachSseStream(res);
    return;
  });

  // 6. Download Result VTU
  router.get("/cae/jobs/:id/results", (req, res) => {
    const dbJob = database.getJob(parseInt(req.params.id, 10));
    if (!dbJob) return res.status(404).json({ error: "Job not found." });
    if (!assertComputeJobAccess(req, res, database, { ownerId: dbJob.user_id, allowWhenUnowned: true })) {
      return;
    }

    const metadata = (dbJob.metadata ? JSON.parse(dbJob.metadata) : {}) as { resultDir?: string | undefined };
    const resultDir = metadata.resultDir;
    if (resultDir) {
      const vtuPath = path.join(resultDir, "result.vtu");
      if (fs.existsSync(vtuPath)) {
        res.setHeader("Content-Type", "application/xml");
        res.sendFile(vtuPath);
        return;
      }
      return res.status(404).json({ error: "Result .vtu file not yet ready." });
    }

    // Fallback for seeded demonstration jobs without an HPC scratch directory
    if (dbJob.status === "SUCCESS") {
      const isCfd = (dbJob.type || "").toUpperCase() === "CFD" || (dbJob.name || "").toLowerCase().includes("cfd");
      const relFile = isCfd
        ? "packages/examples/drone-chassis/drone_cfd.vtu"
        : "packages/examples/drone-chassis/drone_fea.vtu";
      const candidates = [path.resolve(process.cwd(), relFile), path.resolve(process.cwd(), "../../", relFile)];
      const fallbackPath = candidates.find((p) => fs.existsSync(p));
      if (fallbackPath) {
        res.setHeader("Content-Type", "application/xml");
        res.sendFile(fallbackPath);
        return;
      }
    }

    return res.status(404).json({ error: "No result directory recorded." });
  });

  // 7. Get Scalar Summary JSON (KPIs)
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/cae/jobs/:id/scalars",
      summary: "Get scalar KPI summary JSON for a completed CAE job",
      tags: ["cae"],
      security: AUTH_SECURITY,
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "CAE scalar KPI summary",
          schema: { type: "object", properties: {}, additionalProperties: true } as const,
        },
      },
    },
    ({ req, params, res }) => {
      const dbJob = database.getJob(parseInt(params.id, 10));
      if (!dbJob) {
        res.status(404).json({ error: "Job not found." });
        return;
      }
      if (!assertComputeJobAccess(req, res, database, { ownerId: dbJob.user_id, allowWhenUnowned: true })) {
        return;
      }

      const metadata = (dbJob.metadata ? JSON.parse(dbJob.metadata) : {}) as { resultDir?: string | undefined };
      const resultDir = metadata.resultDir;
      if (!resultDir) {
        res.status(404).json({ error: "No result directory recorded." });
        return;
      }

      const scalarsPath = path.join(resultDir, "scalars.json");
      if (!fs.existsSync(scalarsPath)) {
        res.status(404).json({ error: "Scalars not yet computed." });
        return;
      }

      res.sendFile(scalarsPath);
    },
  );

  // 8. Get 3D FEA/CFD Mesh Payload JSON for Webview
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/cae/jobs/:id/mesh-payload",
      summary: "Get 3D FEA/CFD mesh payload JSON for webview rendering",
      tags: ["cae"],
      security: AUTH_SECURITY,
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "3D mesh payload",
          schema: { type: "object", properties: {}, additionalProperties: true } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      const dbJob = database.getJob(parseInt(params.id, 10));
      if (!dbJob) {
        res.status(404).json({ error: "Job not found." });
        return;
      }
      if (!assertComputeJobAccess(req, res, database, { ownerId: dbJob.user_id, allowWhenUnowned: true })) {
        return;
      }

      const metadata = (dbJob.metadata ? JSON.parse(dbJob.metadata) : {}) as { resultDir?: string | undefined };
      const resultDir = metadata.resultDir;
      if (!resultDir) {
        res.status(404).json({ error: "No result directory recorded." });
        return;
      }

      const meshPayloadPath = path.join(resultDir, "mesh_payload.json");
      if (fs.existsSync(meshPayloadPath)) {
        res.sendFile(meshPayloadPath);
        return;
      }

      // Fallback: convert result.vtu if mesh_payload.json was not pre-generated
      const vtuPath = path.join(resultDir, "result.vtu");
      if (fs.existsSync(vtuPath)) {
        const vtuXml = fs.readFileSync(vtuPath, "utf8");
        const payload = CaeResultProcessor.parseVtuToMeshPayload(vtuXml);
        fs.writeFileSync(meshPayloadPath, JSON.stringify(payload), "utf8");
        send(200, payload as unknown as Record<string, unknown>);
        return;
      }

      res.status(404).json({ error: "Mesh payload not yet ready." });
    },
  );

  return router;
}
