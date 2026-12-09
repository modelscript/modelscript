// SPDX-License-Identifier: AGPL-3.0-or-later

import type { DataPackageLockJson } from "@modelscript/exchange";
import express, { type Request, type Response, type Router } from "express";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { LibraryDatabase } from "../../database.js";
import type { JobQueue } from "../../jobs.js";
import { defaultApiLimiter, simulateRateLimiter } from "../../middleware/rate-limiter.js";
import { registerTypedRoute } from "../../middleware/typed-route.js";
import { CaeSolverRunner } from "../../services/cae-solver-runner.js";
import {
  assertComputeJobAccess,
  resolveComputeActor,
  runComputePreflight,
} from "../../services/compute-job-lifecycle.js";
import { HpcEngine } from "../../services/hpc/hpc-engine.js";
import type { LibraryStorage } from "../../storage.js";
import { enforceExportCompliance } from "../../util/compliance.js";
import { resolveDataPackageLockfile } from "../../util/datapackage-indexer.js";
import { scanModelicaSource } from "../../util/package-scanner.js";
import { AUTH_SECURITY } from "../openapi/schemas.js";
import {
  activeJobs,
  ALLOWED_CLOUD_DOMAINS,
  allowUnownedCloudJob,
  cancelActiveCloudJob,
  CLOUD_DOMAINS,
  createCloudExecutionEnqueuer,
  createDbJobAndHoldEscrow,
  getRetainablePayload,
  MAX_SSE_SUBSCRIBERS_PER_JOB,
  sanitizeDispositionName,
  type CloudDispatchPayload,
  type CloudDomain,
  type CloudJobRecord,
} from "./cloud-helpers.js";

const CLOUD_LOCKFILE_SCHEMA = {
  type: "object",
  properties: {
    $schema: { type: "string", required: true },
    lockfileVersion: { type: "number", required: true },
    name: { type: "string", required: true },
    version: { type: "string", required: true },
    generatedAt: { type: "string", required: true },
    rootIntegrity: { type: "string", required: true },
    lockfileIntegrity: { type: "string", required: true },
    compiler: {
      type: "object",
      required: true,
      properties: {
        engine: { type: "string", required: true },
        version: { type: "string", required: true },
      },
    },
  },
  additionalProperties: true,
} as const;

const CLOUD_USAGE_SCHEMA = {
  type: "object",
  properties: {
    wallClockSeconds: { type: "number", required: true },
    cpuCoreSeconds: { type: "number", required: true },
    peakMemoryMb: { type: "number", required: true },
    gpuSeconds: { type: "number" },
    costCredits: { type: "number", required: true },
    nativeJobId: { type: "string" },
    exitCode: { type: "number" },
    suspiciousActivity: { type: "string" },
    networkIsolationEnforced: { type: "boolean" },
    sandboxRuntime: { type: "string" },
  },
} as const;

/**
 * Cloud compute job dispatch, inspection, log/SSE streaming, result download, cancel, and retry routes.
 */
export function createJobsAndDispatchRouter(
  storage: LibraryStorage,
  jobQueue: JobQueue,
  database?: LibraryDatabase,
): Router {
  const router = express.Router();
  router.use(defaultApiLimiter);
  const hpcEngine = new HpcEngine();
  const caeRunner = new CaeSolverRunner(hpcEngine);

  const CAE_CACHE_DIR = path.join(process.cwd(), "data", "physics-cache");
  if (!fs.existsSync(CAE_CACHE_DIR)) {
    fs.mkdirSync(CAE_CACHE_DIR, { recursive: true });
  }

  const enqueueCloudExecution = createCloudExecutionEnqueuer({
    jobQueue,
    database,
    hpcEngine,
    caeRunner,
    caeCacheDir: CAE_CACHE_DIR,
  });

  // ── 3. POST /api/v1/hpc/jobs (and /cloud/dispatch, /cloud/jobs) ──
  // Unified entry point for dispatching simulation, physics, CAE, and polyglot HPC jobs
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: ["/hpc/jobs", "/cloud/dispatch", "/cloud/jobs"],
      summary: "Dispatch an HPC / cloud compute simulation job",
      tags: ["cloud", "hpc"],
      security: AUTH_SECURITY,
      middleware: [simulateRateLimiter, enforceExportCompliance(() => database)],
      validateRequestBody: false, // Preserves custom handler error messages for missing name and invalid domain
      body: {
        type: "object",
        properties: {
          domain: { type: "string", enum: CLOUD_DOMAINS },
          name: { type: "string" },
          modelName: { type: "string" },
          engine: { type: "string", enum: ["modelscript", "omc"] as const },
          profile: { type: "string" },
          sourceContent: { type: "string" },
          libraryName: { type: "string" },
          libraryVersion: { type: "string" },
          dependencies: {
            type: "array",
            items: {
              type: "object",
              properties: {
                name: { type: "string", required: true },
                version: { type: "string", required: true },
              },
            },
          },
          deck: {
            type: "object",
            properties: {
              content: { type: "string", required: true },
              format: { type: "string", enum: ["cfg", "inp"] as const, required: true },
            },
          },
          geometryPath: { type: "string" },
          geometryHash: { type: "string" },
          config: { type: "object", properties: {}, additionalProperties: true },
          experiment: {
            type: "object",
            properties: {
              startTime: { type: "number" },
              stopTime: { type: "number" },
              interval: { type: "number" },
              numberOfIntervals: { type: "number" },
              tolerance: { type: "number" },
            },
          },
          parameters: { type: "object", properties: {}, additionalProperties: true },
          monteCarlo: {
            type: "object",
            properties: {
              samples: { type: "number", required: true },
              seed: { type: "number" },
            },
          },
        },
        additionalProperties: true,
      } as const,
      responses: {
        202: {
          description: "Cloud job queued for execution",
          schema: {
            type: "object",
            properties: {
              jobId: { type: "string", required: true },
              dbJobId: { type: "number", required: true, nullable: true },
              status: { type: "string", required: true },
              profile: { type: "string", required: true },
              lockfile: CLOUD_LOCKFILE_SCHEMA,
              streamUrl: { type: "string", required: true },
              message: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    async ({ req, res, body, send }): Promise<void> => {
      const rawPayload = (body ?? {}) as Partial<CloudDispatchPayload>;
      const domain = rawPayload.domain ?? "modelica";
      const requestedProfile = rawPayload.profile;

      if (typeof domain !== "string" || !ALLOWED_CLOUD_DOMAINS.has(domain)) {
        res.status(400).json({
          error: `Invalid domain '${String(domain)}'. Allowed domains: ${CLOUD_DOMAINS.join(", ")}.`,
        });
        return;
      }

      const resolvedName =
        (typeof rawPayload.name === "string" && rawPayload.name.trim()) ||
        (typeof rawPayload.modelName === "string" && rawPayload.modelName.trim()) ||
        (domain === "physics" && typeof rawPayload.geometryHash === "string" && rawPayload.geometryHash.trim()
          ? `physics_${rawPayload.geometryHash.trim().slice(0, 12)}`
          : "") ||
        (domain === "physics" && rawPayload.config && typeof rawPayload.config["workflowClass"] === "string"
          ? String(rawPayload.config["workflowClass"]).trim()
          : "");

      if (!resolvedName) {
        res.status(400).json({ error: "Missing required parameter: 'name'" });
        return;
      }

      const name = resolvedName;
      const payload: CloudDispatchPayload = {
        ...rawPayload,
        domain: domain as CloudDomain,
        name,
      };

      if ((domain === "modelica" || domain === "monte-carlo") && typeof payload.sourceContent === "string") {
        const sourceViolations = scanModelicaSource(payload.sourceContent);
        if (sourceViolations.length > 0) {
          res.status(400).json({
            error: `Security violation in sourceContent: ${sourceViolations.join(", ")}`,
            violations: sourceViolations,
          });
          return;
        }
      }

      const preflight = runComputePreflight(req, res, database, {
        profileId: requestedProfile,
        allowAnonymous: process.env["NODE_ENV"] !== "production",
      });
      if (!preflight.allowed) {
        return;
      }
      const { userId, profile, estimatedCost } = preflight;

      const jobId = `cloud_${Date.now()}_${crypto.randomBytes(6).toString("hex")}`;
      let lockfile: DataPackageLockJson | undefined;
      if (database) {
        try {
          const extraDeps: Record<string, string> = {};
          for (const dep of payload.dependencies ?? []) {
            if (dep?.name && dep?.version) {
              extraDeps[dep.name] = dep.version;
            }
          }
          const rootName = payload.libraryName || name;
          const rootVersion = payload.libraryVersion || "0.0.0";
          const solverName =
            domain === "cfd"
              ? "su2"
              : domain === "fea" || domain === "physics"
                ? "calculix"
                : (payload.engine ?? "omc");
          lockfile = resolveDataPackageLockfile(storage, database, rootName, rootVersion, {
            extraDependencies: extraDeps,
            sourceContent:
              payload.sourceContent ||
              payload.deck?.content ||
              (payload.config ? JSON.stringify(payload.config) : undefined),
            engine: payload.engine ?? (domain === "modelica" ? "omc" : domain),
            experiment: payload.experiment
              ? {
                  solver: solverName,
                  startTime: payload.experiment.startTime,
                  stopTime: payload.experiment.stopTime,
                  interval: payload.experiment.interval,
                  numberOfIntervals: payload.experiment.numberOfIntervals,
                  tolerance: payload.experiment.tolerance,
                }
              : { solver: solverName },
          });
        } catch {
          // Non-fatal if lockfile generation fails
        }
      }

      const jobRecord: CloudJobRecord = {
        jobId,
        userId,
        domain,
        name,
        profile: profile.id,
        payload: getRetainablePayload(payload),
        lockfile,
        status: "queued",
        logs: [
          `[Cloud] Job ${jobId} queued with profile '${profile.name}' (${profile.cpus} CPUs, ${profile.memoryMb}MB RAM)`,
          ...(lockfile
            ? [`[Lockfile] Locked ${Object.keys(lockfile.packages).length} package(s) — environment reproducible`]
            : []),
        ],
        startTime: Date.now(),
        subscribers: [],
      };

      const billingResult = createDbJobAndHoldEscrow({
        database,
        res,
        userId,
        estimatedCost,
        jobName: `Cloud [${domain.toUpperCase()}]: ${name}`,
        triggerSource: domain === "modelica" ? "omc" : domain,
        jobMetadata: {
          jobId,
          profile: profile.id,
          domain,
          lockfilePackages: lockfile ? Object.keys(lockfile.packages) : [],
        },
        escrowDescription: `HPC Escrow Hold: Cloud [${domain.toUpperCase()}] ${name}`,
        escrowMetadata: { jobId, profile: profile.id, domain },
        contextLabel: "",
      });
      if (!billingResult.ok) {
        return;
      }
      const dbJobId = billingResult.dbJobId;
      if (dbJobId !== null) {
        jobRecord.dbJobId = dbJobId;
      }

      // Only insert into activeJobs AFTER DB job creation and escrow succeed
      activeJobs.set(jobId, jobRecord);

      // Dispatch asynchronously to job queue
      enqueueCloudExecution(jobRecord, payload);

      const streamPrefix = req.path.startsWith("/hpc") ? "/api/v1/hpc/jobs" : "/api/v1/cloud/jobs";
      send(202, {
        jobId,
        dbJobId,
        status: "queued",
        profile: profile.id,
        lockfile,
        streamUrl: `${streamPrefix}/${jobId}/events`,
        message: `Job ${jobId} successfully dispatched to ModelScript Cloud with profile '${profile.name}'.`,
      });
    },
  );

  // ── 4. GET /api/v1/hpc/jobs (and /cloud/jobs) ──
  // List active and historical jobs (paginated)
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: ["/hpc/jobs", "/cloud/jobs"],
      summary: "List active and historical cloud jobs",
      tags: ["cloud", "hpc"],
      security: AUTH_SECURITY,
      query: {
        type: "object",
        properties: {
          limit: { type: "string" },
          offset: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Paginated cloud job list",
          schema: {
            type: "object",
            properties: {
              jobs: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    jobId: { type: "string", required: true },
                    dbJobId: { type: "number", nullable: true },
                    domain: { type: "string", required: true },
                    name: { type: "string", required: true },
                    profile: { type: "string", required: true },
                    status: { type: "string", required: true },
                    startTime: { type: "number", required: true },
                    endTime: { type: "number" },
                    costCredits: { type: "number" },
                    error: { type: "string" },
                  },
                },
              },
              total: { type: "number", required: true },
              limit: { type: "number", required: true },
              offset: { type: "number", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, query, res, send }): void => {
      const reqAny = req as { userId?: number | undefined };
      const actor = resolveComputeActor(req, database);
      const authUserId = actor.userId ?? reqAny.userId ?? undefined;
      if (process.env["NODE_ENV"] === "production" && !authUserId) {
        res.status(401).json({ error: "Authentication required" });
        return;
      }

      const rawLimit = parseInt(String(query.limit ?? ""), 10);
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 200) : 50;
      const rawOffset = parseInt(String(query.offset ?? ""), 10);
      const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? rawOffset : 0;

      const list: {
        jobId: string;
        dbJobId?: number | null | undefined;
        domain: string;
        name: string;
        profile: string;
        status: string;
        startTime: number;
        endTime?: number | undefined;
        costCredits?: number | undefined;
        error?: string | undefined;
      }[] = [];

      for (const [id, job] of activeJobs.entries()) {
        if (process.env["NODE_ENV"] === "production" && !actor.isAdmin) {
          if (job.userId === undefined || job.userId === null || job.userId !== authUserId) {
            continue;
          }
        } else if (
          authUserId !== undefined &&
          job.userId !== undefined &&
          job.userId !== null &&
          job.userId !== authUserId
        ) {
          continue;
        }
        list.push({
          jobId: id,
          dbJobId: job.dbJobId ?? null,
          domain: job.domain,
          name: job.name,
          profile: job.profile,
          status: job.status,
          startTime: job.startTime,
          endTime: job.endTime,
          costCredits: job.usage?.costCredits,
          error: job.error,
        });
      }

      const reversed = list.reverse();
      const total = reversed.length;
      const paginated = reversed.slice(offset, offset + limit);

      send(200, { jobs: paginated, total, limit, offset });
    },
  );

  // ── 5. GET /api/v1/hpc/jobs/:id (and /cloud/jobs/:id) ──
  // Inspect single job details and status
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: ["/hpc/jobs/:id", "/cloud/jobs/:id"],
      summary: "Inspect single cloud job details and status",
      tags: ["cloud", "hpc"],
      security: AUTH_SECURITY,
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Cloud job status and usage",
          schema: {
            type: "object",
            properties: {
              jobId: { type: "string", required: true },
              domain: { type: "string", required: true },
              name: { type: "string", required: true },
              profile: { type: "string", required: true },
              status: { type: "string", required: true },
              elapsedSeconds: { type: "number", required: true },
              startTime: { type: "number", required: true },
              endTime: { type: "number" },
              usage: CLOUD_USAGE_SCHEMA,
              lockfile: CLOUD_LOCKFILE_SCHEMA,
              error: { type: "string" },
              hasResult: { type: "boolean", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, res, send }): void => {
      const job = activeJobs.get(params.id);
      if (!job) {
        res.status(404).json({ error: `Job '${params.id}' not found` });
        return;
      }
      if (
        !assertComputeJobAccess(req, res, database, { ownerId: job.userId, allowWhenUnowned: allowUnownedCloudJob() })
      ) {
        return;
      }

      const elapsed = (((job.endTime || Date.now()) - job.startTime) / 1000).toFixed(1);
      send(200, {
        jobId: job.jobId,
        domain: job.domain,
        name: job.name,
        profile: job.profile,
        status: job.status,
        elapsedSeconds: parseFloat(elapsed),
        startTime: job.startTime,
        endTime: job.endTime,
        usage: job.usage,
        lockfile: job.lockfile,
        error: job.error,
        hasResult: Boolean(job.resultPath && fs.existsSync(job.resultPath)),
      });
    },
  );

  // ── 5b. GET /api/v1/hpc/jobs/:id/lockfile (and /cloud/jobs/:id/lockfile) ──
  // Export the reproducible datapackage.lock.json associated with this cloud job
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: ["/hpc/jobs/:id/lockfile", "/cloud/jobs/:id/lockfile"],
      summary: "Export the reproducible datapackage.lock.json for a cloud job",
      tags: ["cloud", "hpc"],
      security: AUTH_SECURITY,
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Reproducible DataPackage lockfile",
          schema: CLOUD_LOCKFILE_SCHEMA,
        },
      },
    },
    ({ req, params, res, send }): void => {
      const job = activeJobs.get(params.id);
      if (!job) {
        res.status(404).json({ error: `Job '${params.id}' not found` });
        return;
      }
      if (
        !assertComputeJobAccess(req, res, database, { ownerId: job.userId, allowWhenUnowned: allowUnownedCloudJob() })
      ) {
        return;
      }
      if (!job.lockfile) {
        res.status(404).json({ error: `No lockfile recorded for job '${params.id}'` });
        return;
      }
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="${sanitizeDispositionName(job.jobId)}.datapackage.lock.json"`,
      );
      send(200, job.lockfile);
    },
  );

  // ── 6. GET /api/v1/hpc/jobs/:id/logs (and /cloud/jobs/:id/logs) ──
  // Tail execution logs
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: ["/hpc/jobs/:id/logs", "/cloud/jobs/:id/logs"],
      summary: "Fetch execution logs for a cloud job",
      tags: ["cloud", "hpc"],
      security: AUTH_SECURITY,
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Cloud job execution logs",
          schema: {
            type: "object",
            properties: {
              jobId: { type: "string", required: true },
              status: { type: "string", required: true },
              logs: { type: "array", required: true, items: { type: "string" } },
            },
          } as const,
        },
      },
    },
    ({ req, params, res, send }): void => {
      const job = activeJobs.get(params.id);
      if (!job) {
        res.status(404).json({ error: `Job '${params.id}' not found` });
        return;
      }
      if (
        !assertComputeJobAccess(req, res, database, { ownerId: job.userId, allowWhenUnowned: allowUnownedCloudJob() })
      ) {
        return;
      }

      send(200, {
        jobId: job.jobId,
        status: job.status,
        logs: job.logs,
      });
    },
  );

  // ── 7. GET /api/v1/hpc/jobs/:id/events (and /cloud/jobs/:id/events) ──
  // Real-time Server-Sent Events (SSE) stream for terminal, webview, and modelscript
  router.get(["/hpc/jobs/:id/events", "/cloud/jobs/:id/events"], (req: Request, res: Response): void => {
    const job = activeJobs.get(req.params["id"] as string);
    if (!job) {
      res.status(404).json({ error: `Job '${req.params["id"]}' not found` });
      return;
    }
    if (
      !assertComputeJobAccess(req, res, database, { ownerId: job.userId, allowWhenUnowned: allowUnownedCloudJob() })
    ) {
      return;
    }

    const isTerminal = job.status === "completed" || job.status === "failed" || job.status === "cancelled";
    if (!isTerminal && job.subscribers.length >= MAX_SSE_SUBSCRIBERS_PER_JOB) {
      res.status(429).json({ error: "Too many active event stream subscribers for this job" });
      return;
    }

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();

    // Send initial status
    res.write(`data: ${JSON.stringify({ type: "init", status: job.status, logs: job.logs })}\n\n`);

    // Immediately close stream if job is already in a terminal state
    if (isTerminal) {
      res.end();
      return;
    }

    let cleanedUp = false;
    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      clearInterval(heartbeat);
      const idx = job.subscribers.indexOf(listener);
      if (idx !== -1) {
        job.subscribers.splice(idx, 1);
      }
    };

    const listener = (event: { type: string; data: unknown }) => {
      if (res.writableEnded || res.destroyed) {
        cleanup();
        return;
      }
      res.write(`data: ${JSON.stringify(event)}\n\n`);
      const eventData = event.data as { status?: string | undefined } | null | undefined;
      if (
        event.type === "status" &&
        (eventData?.status === "completed" || eventData?.status === "failed" || eventData?.status === "cancelled")
      ) {
        cleanup();
        res.end();
      }
    };

    const heartbeat = setInterval(() => {
      if (res.writableEnded || res.destroyed) {
        cleanup();
        return;
      }
      try {
        res.write(": keepalive\n\n");
      } catch {
        cleanup();
      }
    }, 25_000);
    heartbeat.unref?.();

    job.subscribers.push(listener);

    req.on("close", cleanup);
  });

  // ── 8. GET /api/v1/hpc/jobs/:id/result (and /cloud/jobs/:id/result) ──
  // Stream or download result file (CSV or VTU)
  router.get(["/hpc/jobs/:id/result", "/cloud/jobs/:id/result"], (req: Request, res: Response): void => {
    const job = activeJobs.get(req.params["id"] as string);
    if (!job) {
      res.status(404).json({ error: `Results for job '${req.params["id"]}' not available or job still in progress` });
      return;
    }
    if (
      !assertComputeJobAccess(req, res, database, { ownerId: job.userId, allowWhenUnowned: allowUnownedCloudJob() })
    ) {
      return;
    }
    if (!job.resultPath || !fs.existsSync(job.resultPath)) {
      res.status(404).json({ error: `Results for job '${req.params["id"]}' not available or job still in progress` });
      return;
    }

    const safeName = sanitizeDispositionName(job.name);
    const ext = path.extname(job.resultPath).toLowerCase();
    if (ext === ".csv") {
      res.setHeader("Content-Type", "text/csv");
      res.setHeader("Content-Disposition", `attachment; filename="${safeName}_res.csv"`);
    } else if (ext === ".vtu") {
      res.setHeader("Content-Type", "application/octet-stream");
      res.setHeader("Content-Disposition", `attachment; filename="${safeName}_mesh.vtu"`);
    } else {
      res.setHeader("Content-Type", "application/octet-stream");
    }

    fs.createReadStream(job.resultPath).pipe(res);
  });

  // ── 9. POST /api/v1/hpc/jobs/:id/cancel (and /cloud/jobs/:id/cancel) ──
  // Cancel active job
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: ["/hpc/jobs/:id/cancel", "/cloud/jobs/:id/cancel"],
      summary: "Cancel an active cloud compute job",
      tags: ["cloud", "hpc"],
      security: AUTH_SECURITY,
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Job cancellation status",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              message: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    async ({ req, params, res, send }): Promise<void> => {
      const job = activeJobs.get(params.id);
      if (!job) {
        res.status(404).json({ error: `Job '${params.id}' not found` });
        return;
      }
      if (
        !assertComputeJobAccess(req, res, database, { ownerId: job.userId, allowWhenUnowned: allowUnownedCloudJob() })
      ) {
        return;
      }

      const result = await cancelActiveCloudJob(job.jobId, database, "User requested cancellation");
      if (result.alreadyTerminal) {
        send(200, { success: true, message: `Job ${job.jobId} is already ${job.status}.` });
        return;
      }

      send(200, { success: true, message: `Job ${job.jobId} cancelled.` });
    },
  );

  // ── 10. POST /api/v1/hpc/jobs/:id/retry (and /cloud/jobs/:id/retry) ──
  // Re-dispatch a failed or cancelled cloud job
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: ["/hpc/jobs/:id/retry", "/cloud/jobs/:id/retry"],
      summary: "Re-dispatch a failed or cancelled cloud job",
      tags: ["cloud", "hpc"],
      security: AUTH_SECURITY,
      middleware: [simulateRateLimiter, enforceExportCompliance(() => database)],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      responses: {
        202: {
          description: "Retried cloud job queued",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              jobId: { type: "string", required: true },
              previousJobId: { type: "string", required: true },
              status: { type: "string", required: true },
              streamUrl: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, res, send }): void => {
      const existing = activeJobs.get(params.id);
      if (!existing) {
        res.status(404).json({ error: `Job '${params.id}' not found` });
        return;
      }
      if (
        !assertComputeJobAccess(req, res, database, {
          ownerId: existing.userId,
          allowWhenUnowned: allowUnownedCloudJob(),
        })
      ) {
        return;
      }

      if (!existing.payload) {
        res.status(400).json({
          error: "Cannot retry job: original dispatch payload is unavailable. Please submit a new dispatch request.",
        });
        return;
      }

      // Bill and preflight the calling actor (reqUserId), not the original job owner
      const preflight = runComputePreflight(req, res, database, {
        profileId: existing.profile,
        allowAnonymous: process.env["NODE_ENV"] !== "production",
      });
      if (!preflight.allowed) {
        return;
      }
      const { userId, estimatedCost } = preflight;

      const newJobId = `cloud-${existing.domain}-${Date.now()}-${crypto.randomBytes(6).toString("hex")}`;
      const retryPayload = existing.payload;
      const retried: CloudJobRecord = {
        jobId: newJobId,
        domain: existing.domain,
        name: existing.name,
        profile: existing.profile,
        payload: getRetainablePayload(retryPayload),
        status: "queued",
        startTime: Date.now(),
        logs: [`[Cloud] Retried from job ${existing.jobId}`],
        subscribers: [],
        userId,
      };

      const billingResult = createDbJobAndHoldEscrow({
        database,
        res,
        userId,
        estimatedCost,
        jobName: `Cloud [${existing.domain.toUpperCase()}]: ${existing.name} (Retry)`,
        triggerSource: existing.domain === "modelica" ? "omc" : existing.domain,
        jobMetadata: {
          jobId: newJobId,
          previousJobId: existing.jobId,
          profile: existing.profile,
          domain: existing.domain,
        },
        escrowDescription: `HPC Escrow Hold (Retry): Cloud [${existing.domain.toUpperCase()}] ${existing.name}`,
        escrowMetadata: {
          jobId: newJobId,
          previousJobId: existing.jobId,
          profile: existing.profile,
          domain: existing.domain,
        },
        contextLabel: " for retry",
      });
      if (!billingResult.ok) {
        return;
      }
      if (billingResult.dbJobId !== null) {
        retried.dbJobId = billingResult.dbJobId;
      }

      activeJobs.set(newJobId, retried);
      enqueueCloudExecution(retried, retryPayload);

      const streamPrefix = req.path.startsWith("/hpc") ? "/api/v1/hpc/jobs" : "/api/v1/cloud/jobs";
      send(202, {
        success: true,
        jobId: newJobId,
        previousJobId: existing.jobId,
        status: "queued",
        streamUrl: `${streamPrefix}/${newJobId}/events`,
      });
    },
  );

  return router;
}
