// SPDX-License-Identifier: AGPL-3.0-or-later

import express, { type Router } from "express";
import path from "node:path";

import type { LibraryDatabase } from "../../database.js";
import { defaultApiLimiter, simulateRateLimiter } from "../../middleware/rate-limiter.js";
import { registerTypedRoute } from "../../middleware/typed-route.js";
import type { DoEStrategy } from "../../services/cae-doe-sampler.js";
import {
  MAX_INLINE_EXECUTION_SAMPLES,
  MAX_SWEEP_SAMPLES,
  type CaeSweepOrchestrator,
  type CaeSweepSpec,
  type PolyglotSweepSpec,
} from "../../services/cae-sweep-orchestrator.js";
import type { CaeSolverType } from "../../services/cae-telemetry-streamer.js";
import {
  assertComputeJobAccess,
  failComputeJob,
  holdComputeEscrow,
  resolveComputeActor,
} from "../../services/compute-job-lifecycle.js";
import { DOMAIN_SWEEP_TEMPLATES, getDomainSweepTemplate } from "../../services/hpc/domain-sweep-templates.js";
import { estimatePolyglotSweepCost } from "../../services/hpc/polyglot-shard-executor.js";
import { checkComputeQuota } from "../../services/hpc/quota-guard.js";
import { renderPolyglotSweepReportHtml } from "../../services/hpc/sweep-report-html.js";
import { WorkspaceBundleStore, type WorkspaceBundleFile } from "../../services/hpc/workspace-bundle-store.js";
import { enforceExportCompliance } from "../../util/compliance.js";
import { checkComputeSandboxing } from "../../util/compute-sandboxing.js";
import { AUTH_SECURITY } from "../openapi/schemas.js";
import { resolveCaeSolverType } from "./cae-helpers.js";

const VALID_DOE_STRATEGIES = new Set<DoEStrategy>(["lhs", "sobol", "grid", "random"]);

/**
 * Automated Parametric DoE Sweep Orchestrator routes (`/cae/sweeps*`).
 */
export function createCaeSweepsRouter(database: LibraryDatabase, sweepOrchestrator: CaeSweepOrchestrator): Router {
  const router = express.Router();
  router.use(defaultApiLimiter);
  const bundleCacheDir =
    (sweepOrchestrator as unknown as { getCacheDir?: () => string; cacheDir?: string }).getCacheDir?.() ??
    (sweepOrchestrator as unknown as { cacheDir?: string }).cacheDir ??
    path.join(process.cwd(), "data", "physics-cache");
  const bundleStore = new WorkspaceBundleStore(bundleCacheDir);

  // 8. List registered polyglot domain sweep templates (registered before /:id)
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/cae/sweeps/templates",
      summary: "List registered polyglot domain sweep templates",
      tags: ["cae"],
      responses: {
        200: {
          description: "Registered polyglot domain sweep templates",
          schema: {
            type: "object",
            properties: {
              templates: {
                type: "array",
                required: true,
                items: { type: "object", properties: {}, additionalProperties: true },
              },
            },
          } as const,
        },
      },
    },
    ({ send }) => {
      send(200, { templates: DOMAIN_SWEEP_TEMPLATES as unknown as Array<Record<string, unknown>> });
    },
  );

  // 8b. Stage a Content-Addressed Compressed Workspace Bundle (registered before /:id)
  router.post(
    "/cae/sweeps/bundles",
    simulateRateLimiter,
    enforceExportCompliance(() => database),
    express.raw({ type: ["application/gzip", "application/octet-stream"], limit: "50mb" }),
    express.json({ limit: "50mb" }),
    (req, res) => {
      const { userId } = resolveComputeActor(req, database);
      if (process.env["NODE_ENV"] === "production" && !userId) {
        return res.status(401).json({ error: "Authentication required" });
      }
      const user = userId ? database.getUserById(userId) : null;
      if (user) {
        const sandbox = checkComputeSandboxing(user);
        if (sandbox.sandboxed) {
          return res.status(403).json({
            error: sandbox.error,
            code: sandbox.code,
            fallbackAvailable: sandbox.fallbackAvailable,
          });
        }
      }

      try {
        const payload = Buffer.isBuffer(req.body) ? req.body : (req.body as { files: WorkspaceBundleFile[] });
        const meta = bundleStore.putBundle(payload);
        return res.status(201).json(meta);
      } catch (err: unknown) {
        return res.status(400).json({ error: err instanceof Error ? err.message : "Invalid workspace bundle." });
      }
    },
  );

  // 8c. Get Workspace Bundle Metadata (registered before /:id)
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/cae/sweeps/bundles/:hash",
      summary: "Get workspace bundle metadata by content hash",
      tags: ["cae"],
      security: AUTH_SECURITY,
      params: {
        type: "object",
        properties: {
          hash: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Workspace bundle metadata",
          schema: { type: "object", properties: {}, additionalProperties: true } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      const { userId } = resolveComputeActor(req, database);
      if (process.env["NODE_ENV"] === "production" && !userId) {
        res.status(401).json({ error: "Authentication required" });
        return;
      }
      const meta = bundleStore.getBundleMeta(params.hash);
      if (!meta) {
        res.status(404).json({ error: "Workspace bundle not found" });
        return;
      }
      send(200, meta as unknown as Record<string, unknown>);
    },
  );

  // 9. Submit a new Parametric DoE Sweep
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/cae/sweeps",
      summary: "Submit a new parametric DoE sweep",
      tags: ["cae"],
      security: AUTH_SECURITY,
      middleware: [simulateRateLimiter, enforceExportCompliance(() => database), express.json({ limit: "50mb" })],
      body: {
        type: "object",
        properties: {
          title: { type: "string" },
          solver: { type: "string" },
          templateDeck: { type: "string" },
          deckFormat: { type: "string", enum: ["inp", "cfg"] as const },
          geometry: {
            type: "object",
            properties: {
              casHash: { type: "string" },
              filename: { type: "string" },
            },
          },
          sampling: {
            type: "object",
            properties: {
              strategy: { type: "string", enum: ["lhs", "sobol", "grid", "random"] as const },
              sampleCount: { type: "number" },
              concurrency: { type: "number" },
              parameters: {
                type: "array",
                items: { type: "object", properties: {}, additionalProperties: true },
              },
            },
          },
          options: {
            type: "object",
            properties: {
              cores: { type: "number" },
              timeoutSeconds: { type: "number" },
              runner: { type: "string", enum: ["auto", "docker", "host", "fallback"] as const },
              profile: { type: "string" },
              sharded: { type: "boolean" },
            },
            additionalProperties: true,
          },
        },
      } as const,
      responses: {
        200: {
          description: "Submitted parametric DoE sweep status",
          schema: {
            type: "object",
            properties: {
              sweepId: { type: "string", required: true },
              title: { type: "string", required: true },
              status: { type: "string", required: true },
              totalRuns: { type: "number", required: true },
              strategy: { type: "string", required: true },
              concurrency: { type: "number" },
            },
          } as const,
        },
      },
    },
    ({ req, body, res, send }) => {
      const { title, solver = "calculix", templateDeck, deckFormat, geometry, sampling, options } = body ?? {};

      if (!templateDeck) {
        res.status(400).json({ error: "Missing required 'templateDeck' string." });
        return;
      }
      if (
        !sampling ||
        !sampling.parameters ||
        !Array.isArray(sampling.parameters) ||
        sampling.parameters.length === 0
      ) {
        res.status(400).json({ error: "Missing required 'sampling.parameters' array." });
        return;
      }

      const isSharded = Boolean(options?.sharded);
      const maxSampleCount = isSharded ? MAX_SWEEP_SAMPLES : MAX_INLINE_EXECUTION_SAMPLES;
      const sampleCount = sampling.sampleCount ?? 10;
      if (
        typeof sampleCount !== "number" ||
        !Number.isFinite(sampleCount) ||
        sampleCount < 1 ||
        sampleCount > maxSampleCount
      ) {
        res.status(400).json({ error: `Invalid 'sampling.sampleCount': must be between 1 and ${maxSampleCount}.` });
        return;
      }

      const solverType: CaeSolverType = resolveCaeSolverType(solver);
      const profile = options?.profile || "standard";
      const { userId } = resolveComputeActor(req, database);
      if (process.env["NODE_ENV"] === "production" && !userId) {
        res.status(401).json({ error: "Authentication required" });
        return;
      }
      const user = userId ? database.getUserById(userId) : null;
      if (user) {
        const sandbox = checkComputeSandboxing(user);
        if (sandbox.sandboxed) {
          res.status(403).json({
            error: sandbox.error,
            code: sandbox.code,
            fallbackAvailable: sandbox.fallbackAvailable,
          });
          return;
        }
      }
      const userExists = Boolean(user);

      let estimatedCost = 0;
      if (userId && userExists) {
        const quota = checkComputeQuota(userId, profile, database, 0.05 * sampleCount);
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

      let dbJobId: number | null = null;
      if (userId && userExists) {
        dbJobId = database.createJob(
          `CAE Sweep [${solverType.toUpperCase()}]: ${title || "DoE Study"} (${sampleCount} runs)`,
          "RUNNING",
          "ADHOC",
          "ide",
          null,
          { profile, solver: solverType, sampleCount },
          userId,
        );

        if (
          !holdComputeEscrow({
            database,
            res,
            userId,
            dbJobId,
            estimatedCost,
            description: `HPC Escrow Hold: CAE DoE Sweep (${sampleCount} runs)`,
            metadata: { profile, solver: solverType, sampleCount },
          })
        ) {
          return;
        }
      }

      const sweepSpec: CaeSweepSpec = {
        title,
        solver: solverType,
        templateDeck,
        deckFormat: deckFormat || (solver === "su2" ? "cfg" : "inp"),
        geometry,
        sampling: {
          strategy: sampling.strategy || "lhs",
          sampleCount,
          concurrency: sampling.concurrency || 4,
          parameters: sampling.parameters as unknown as CaeSweepSpec["sampling"]["parameters"],
        },
        options: (options || {}) as CaeSweepSpec["options"],
      };

      const state = sweepOrchestrator.submitSweep(sweepSpec, {
        dbJobId,
        userId: userExists ? userId : null,
        onSweepFinalized: (finalState) => {
          if (!dbJobId) return;
          if (finalState.status === "completed" || finalState.status === "partial_success") {
            database.updateJobStatus(dbJobId, "SUCCESS");
            const totalCredits = finalState.totalCostCredits ?? 0;
            const totalCpuSec = finalState.totalCpuSeconds ?? 0;
            database.updateJobAccounting(dbJobId, {
              computeProfile: profile,
              cpuSeconds: totalCpuSec,
              costCredits: totalCredits,
            });
            if (userId && userExists) {
              database.settleUserEscrow(userId, dbJobId, totalCredits, `CAE DoE Sweep: ${state.title}`, {
                profile,
                sweepId: finalState.sweepId,
                completedRuns: finalState.completedRuns,
                totalRuns: finalState.totalRuns,
              });
            }
          } else if (finalState.status === "failed") {
            failComputeJob({
              database,
              dbJobId,
              userId: userExists ? userId : null,
              error: undefined,
              fallbackMessage: "CAE DoE Sweep failed",
            });
          }
        },
      });

      send(200, {
        sweepId: state.sweepId,
        title: state.title,
        status: state.status,
        totalRuns: state.totalRuns,
        strategy: state.strategy,
        concurrency: sweepSpec.sampling.concurrency,
      });
    },
  );

  // 10. List All Sweeps
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/cae/sweeps",
      summary: "List all parametric CAE DoE sweeps",
      tags: ["cae"],
      security: AUTH_SECURITY,
      responses: {
        200: {
          description: "List of CAE parametric sweeps",
          schema: {
            type: "array",
            items: {
              type: "object",
              properties: {
                sweepId: { type: "string", required: true },
                title: { type: "string", required: true },
                solver: { type: "string", required: true },
                strategy: { type: "string", required: true },
                status: { type: "string", required: true },
                totalRuns: { type: "number", required: true },
                completedRuns: { type: "number", required: true },
                failedRuns: { type: "number", required: true },
                progressPercent: { type: "number", required: true },
                createdAt: { type: "string", required: true },
                completedAt: { type: "string" },
              },
            },
          } as const,
        },
      },
    },
    ({ req, res, send }) => {
      const authUserId = resolveComputeActor(req, database).userId ?? undefined;
      if (process.env["NODE_ENV"] === "production" && !authUserId) {
        res.status(401).json({ error: "Authentication required" });
        return;
      }

      const allSweeps = sweepOrchestrator
        .getAllSweeps()
        .filter(
          (s) => authUserId === undefined || s.userId === undefined || s.userId === null || s.userId === authUserId,
        )
        .map((s) => ({
          sweepId: s.sweepId,
          title: s.title,
          solver: s.solver,
          strategy: s.strategy,
          status: s.status,
          totalRuns: s.totalRuns,
          completedRuns: s.completedRuns,
          failedRuns: s.failedRuns,
          progressPercent: s.progressPercent,
          createdAt: s.createdAt,
          completedAt: s.completedAt,
        }));
      send(200, allSweeps);
    },
  );

  // 10b. Submit a Polyglot Sharded HPC Batch Sweep (registered before /:id)
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/cae/sweeps/polyglot",
      summary: "Submit a polyglot sharded HPC batch sweep",
      tags: ["cae"],
      security: AUTH_SECURITY,
      middleware: [simulateRateLimiter, enforceExportCompliance(() => database), express.json({ limit: "50mb" })],
      body: {
        type: "object",
        properties: {
          templateId: { type: "string" },
          title: { type: "string" },
          workspaceBundleHash: { type: "string" },
          files: {
            type: "array",
            items: {
              type: "object",
              properties: {
                path: { type: "string", required: true },
                content: { type: "string", required: true },
              },
            },
          },
          sampling: {
            type: "object",
            properties: {
              strategy: { type: "string", enum: ["lhs", "sobol", "grid", "random"] as const },
              sampleCount: { type: "number" },
              concurrency: { type: "number" },
              parameters: {
                type: "array",
                items: { type: "object", properties: {}, additionalProperties: true },
              },
            },
            additionalProperties: true,
          },
          sharding: {
            type: "object",
            properties: {
              shardSize: { type: "number" },
              maxParallelShards: { type: "number" },
            },
            additionalProperties: true,
          },
          options: {
            type: "object",
            properties: {
              profile: { type: "string" },
            },
            additionalProperties: true,
          },
        },
        additionalProperties: true,
      } as const,
      responses: {
        200: {
          description: "Submitted polyglot sharded sweep state",
          schema: {
            type: "object",
            properties: {
              sweepId: { type: "string", required: true },
              templateId: { type: "string", required: true },
              domain: { type: "string", required: true },
              tier: { type: "string", required: true },
              languages: { type: "array", required: true, items: { type: "string" } },
              title: { type: "string", required: true },
              status: { type: "string", required: true },
              sampleCount: { type: "number", required: true },
              strategy: { type: "string", required: true },
              concurrency: { type: "number", required: true },
              recommendedProfile: { type: "string", required: true },
              shardPlan: { type: "object", required: true, properties: {}, additionalProperties: true },
              shards: {
                type: "array",
                required: true,
                items: { type: "object", properties: {}, additionalProperties: true },
              },
              createdAt: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, body, res, send }) => {
      const { templateId, title, workspaceBundleHash, files, sampling, sharding, options } = body ?? {};

      if (!templateId || typeof templateId !== "string") {
        res.status(400).json({ error: "Missing required 'templateId' string." });
        return;
      }
      const template = getDomainSweepTemplate(templateId);
      if (!template) {
        res.status(400).json({ error: `Unknown domain sweep template '${templateId}'.` });
        return;
      }

      if (!sampling || typeof sampling !== "object") {
        res.status(400).json({ error: "Missing required 'sampling' object." });
        return;
      }

      const strategy: DoEStrategy = (sampling.strategy ?? template.defaultStrategy) as DoEStrategy;
      if (!VALID_DOE_STRATEGIES.has(strategy)) {
        res.status(400).json({ error: `Invalid 'sampling.strategy': must be one of lhs, sobol, grid, random.` });
        return;
      }

      const maxAllowedSamples = Math.min(MAX_SWEEP_SAMPLES, template.maxSamples);
      const sampleCount = sampling.sampleCount ?? 10;
      if (
        typeof sampleCount !== "number" ||
        !Number.isFinite(sampleCount) ||
        sampleCount < 1 ||
        sampleCount > maxAllowedSamples
      ) {
        res.status(400).json({ error: `Invalid 'sampling.sampleCount': must be between 1 and ${maxAllowedSamples}.` });
        return;
      }

      const parameters = sampling.parameters !== undefined ? sampling.parameters : template.parameters;
      if (!Array.isArray(parameters) || parameters.length === 0) {
        res.status(400).json({ error: "Invalid 'sampling.parameters': must be a non-empty array." });
        return;
      }

      if (workspaceBundleHash !== undefined && typeof workspaceBundleHash !== "string") {
        res.status(400).json({ error: "Invalid 'workspaceBundleHash': must be a string." });
        return;
      }

      if (files !== undefined) {
        if (!Array.isArray(files)) {
          res.status(400).json({ error: "Invalid 'files': must be an array of { path, content }." });
          return;
        }
        for (const f of files) {
          if (!f || typeof f.path !== "string" || typeof f.content !== "string") {
            res.status(400).json({ error: "Each entry in 'files' must have string 'path' and 'content'." });
            return;
          }
        }
      }

      if (sharding !== undefined && (typeof sharding !== "object" || sharding === null)) {
        res.status(400).json({ error: "Invalid 'sharding' object." });
        return;
      }
      if (
        sharding?.shardSize !== undefined &&
        (typeof sharding.shardSize !== "number" || !Number.isFinite(sharding.shardSize) || sharding.shardSize < 1)
      ) {
        res.status(400).json({ error: "Invalid 'sharding.shardSize': must be >= 1." });
        return;
      }
      if (
        sharding?.maxParallelShards !== undefined &&
        (typeof sharding.maxParallelShards !== "number" ||
          !Number.isFinite(sharding.maxParallelShards) ||
          sharding.maxParallelShards < 1)
      ) {
        res.status(400).json({ error: "Invalid 'sharding.maxParallelShards': must be >= 1." });
        return;
      }

      const profile = options?.profile || template.recommendedProfile || "standard";
      const { userId } = resolveComputeActor(req, database);
      if (process.env["NODE_ENV"] === "production" && !userId) {
        res.status(401).json({ error: "Authentication required" });
        return;
      }
      const user = userId ? database.getUserById(userId) : null;
      if (user) {
        const sandbox = checkComputeSandboxing(user);
        if (sandbox.sandboxed) {
          res.status(403).json({
            error: sandbox.error,
            code: sandbox.code,
            fallbackAvailable: sandbox.fallbackAvailable,
          });
          return;
        }
      }
      const userExists = Boolean(user);

      let resolvedFiles: WorkspaceBundleFile[] | undefined = files;
      if (typeof workspaceBundleHash === "string" && (!resolvedFiles || resolvedFiles.length === 0)) {
        const bundleFiles = bundleStore.readBundleFiles(workspaceBundleHash);
        if (!bundleFiles) {
          res.status(404).json({ error: "Workspace bundle not found" });
          return;
        }
        resolvedFiles = bundleFiles;
      }

      let estimatedCost = 0;
      if (userId && userExists) {
        const estimatedHours = Math.max(0.05, 0.0005 * sampleCount);
        const quota = checkComputeQuota(userId, profile, database, estimatedHours);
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

      let dbJobId: number | null = null;
      if (userId && userExists) {
        dbJobId = database.createJob(
          `Polyglot Sweep [${template.id}]: ${title || template.domain} (${sampleCount} samples)`,
          "RUNNING",
          "ADHOC",
          "ide",
          null,
          { profile, templateId: template.id, sampleCount },
          userId,
        );

        if (
          !holdComputeEscrow({
            database,
            res,
            userId,
            dbJobId,
            estimatedCost,
            description: `HPC Escrow Hold: Polyglot Sweep [${template.id}] (${sampleCount} samples)`,
            metadata: { profile, templateId: template.id, sampleCount },
          })
        ) {
          return;
        }
      }

      const polyglotSpec: PolyglotSweepSpec = {
        templateId: template.id,
        title,
        workspaceBundleHash,
        files: resolvedFiles,
        sampling: {
          strategy,
          sampleCount,
          concurrency: sampling.concurrency,
          parameters: parameters as unknown as PolyglotSweepSpec["sampling"]["parameters"],
        },
        sharding: sharding as PolyglotSweepSpec["sharding"],
        options: options as PolyglotSweepSpec["options"],
      };

      try {
        const state = sweepOrchestrator.submitPolyglotSweep(polyglotSpec, {
          dbJobId,
          userId: userExists ? userId : null,
        });

        send(200, {
          sweepId: state.sweepId,
          templateId: state.templateId,
          domain: state.domain,
          tier: state.tier,
          languages: state.languages,
          title: state.title,
          status: state.status,
          sampleCount: state.sampleCount,
          strategy: state.strategy,
          concurrency: state.concurrency,
          recommendedProfile: state.recommendedProfile,
          shardPlan: state.shardPlan as unknown as Record<string, unknown>,
          shards: state.shards as unknown as Array<Record<string, unknown>>,
          createdAt: state.createdAt,
        });
      } catch (err: unknown) {
        if (dbJobId) {
          failComputeJob({
            database,
            dbJobId,
            userId: userExists ? userId : null,
            error: err,
            fallbackMessage: "Polyglot sweep submission failed",
          });
        }
        res.status(400).json({ error: err instanceof Error ? err.message : "Failed to submit polyglot sweep." });
      }
    },
  );

  // 10c. List Polyglot Sweeps (registered before /:id)
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/cae/sweeps/polyglot",
      summary: "List polyglot sharded sweeps",
      tags: ["cae"],
      security: AUTH_SECURITY,
      responses: {
        200: {
          description: "List of polyglot sweeps",
          schema: {
            type: "array",
            items: { type: "object", properties: {}, additionalProperties: true },
          } as const,
        },
      },
    },
    ({ req, res, send }) => {
      const authUserId = resolveComputeActor(req, database).userId ?? undefined;
      if (process.env["NODE_ENV"] === "production" && !authUserId) {
        res.status(401).json({ error: "Authentication required" });
        return;
      }
      const list = sweepOrchestrator
        .listPolyglotSweeps()
        .filter(
          (s) => authUserId === undefined || s.userId === undefined || s.userId === null || s.userId === authUserId,
        );
      send(200, list as unknown as Array<Record<string, unknown>>);
    },
  );

  // 10c-2. Pre-flight Cost/Time Estimator for Polyglot Sweeps (registered before /:sweepId and /:id)
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/cae/sweeps/polyglot/estimate",
      summary: "Pre-flight cost, runtime, and cluster array directive estimate for a polyglot sweep",
      tags: ["cae"],
      security: AUTH_SECURITY,
      middleware: [simulateRateLimiter, express.json()],
      body: {
        type: "object",
        properties: {
          templateId: { type: "string" },
          sampleCount: { type: "number" },
          shardSize: { type: "number" },
          maxParallelShards: { type: "number" },
          profile: { type: "string" },
          profileId: { type: "string" },
          sampling: {
            type: "object",
            properties: {
              sampleCount: { type: "number" },
            },
            additionalProperties: true,
          },
          sharding: {
            type: "object",
            properties: {
              shardSize: { type: "number" },
              maxParallelShards: { type: "number" },
            },
            additionalProperties: true,
          },
          options: {
            type: "object",
            properties: {
              profile: { type: "string" },
            },
            additionalProperties: true,
          },
        },
        additionalProperties: true,
      } as const,
      responses: {
        200: {
          description: "Pre-flight polyglot sweep estimate",
          schema: {
            type: "object",
            properties: {
              templateId: { type: "string", required: true },
              totalSamples: { type: "number", required: true },
              totalShards: { type: "number", required: true },
              shardSize: { type: "number", required: true },
              maxParallelShards: { type: "number", required: true },
              profileId: { type: "string", required: true },
              perSampleSeconds: { type: "number", required: true },
              desktopBaselineSeconds: { type: "number", required: true },
              estimatedWallClockSeconds: { type: "number", required: true },
              estimatedCpuCoreHours: { type: "number", required: true },
              estimatedCredits: { type: "number", required: true },
              estimatedSpeedupFactor: { type: "number", required: true },
              arrayDirective: { type: "string", required: true },
            },
            additionalProperties: true,
          } as const,
        },
      },
    },
    ({ req, body, res, send }) => {
      const { userId } = resolveComputeActor(req, database);
      if (process.env["NODE_ENV"] === "production" && !userId) {
        res.status(401).json({ error: "Authentication required" });
        return;
      }

      const payload = body ?? {};
      const templateId = payload.templateId;
      if (!templateId || typeof templateId !== "string") {
        res.status(400).json({ error: "Missing required 'templateId' string." });
        return;
      }
      const template = getDomainSweepTemplate(templateId);
      if (!template) {
        res.status(400).json({ error: `Unknown domain sweep template '${templateId}'.` });
        return;
      }

      const sampleCount = payload.sampling?.sampleCount ?? payload.sampleCount;
      const maxAllowedSamples = Math.min(MAX_SWEEP_SAMPLES, template.maxSamples);
      if (
        typeof sampleCount !== "number" ||
        !Number.isFinite(sampleCount) ||
        sampleCount < 1 ||
        sampleCount > maxAllowedSamples
      ) {
        res.status(400).json({ error: `Invalid 'sampleCount': must be between 1 and ${maxAllowedSamples}.` });
        return;
      }

      const shardSize = payload.sharding?.shardSize ?? payload.shardSize;
      if (shardSize !== undefined && (typeof shardSize !== "number" || !Number.isFinite(shardSize) || shardSize < 1)) {
        res.status(400).json({ error: "Invalid 'shardSize': must be a finite number >= 1." });
        return;
      }

      const maxParallelShards = payload.sharding?.maxParallelShards ?? payload.maxParallelShards;
      if (
        maxParallelShards !== undefined &&
        (typeof maxParallelShards !== "number" || !Number.isFinite(maxParallelShards) || maxParallelShards < 1)
      ) {
        res.status(400).json({ error: "Invalid 'maxParallelShards': must be a finite number >= 1." });
        return;
      }

      const profileId = payload.options?.profile ?? payload.profile ?? payload.profileId;
      if (profileId !== undefined && typeof profileId !== "string") {
        res.status(400).json({ error: "Invalid 'profile': must be a string." });
        return;
      }

      try {
        const estimate = estimatePolyglotSweepCost({
          templateId: template.id,
          sampleCount,
          shardSize,
          maxParallelShards,
          profileId,
        });
        send(200, estimate);
      } catch (err: unknown) {
        res.status(400).json({ error: err instanceof Error ? err.message : "Failed to estimate polyglot sweep." });
      }
    },
  );

  // 10d. Get Polyglot Sweep Details (registered before /:id)
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/cae/sweeps/polyglot/:sweepId",
      summary: "Get polyglot sweep details",
      tags: ["cae"],
      security: AUTH_SECURITY,
      params: {
        type: "object",
        properties: {
          sweepId: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Polyglot sweep details",
          schema: { type: "object", properties: {}, additionalProperties: true } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      const sweep = sweepOrchestrator.getPolyglotSweep(params.sweepId);
      if (!sweep) {
        res.status(404).json({ error: `Polyglot sweep '${params.sweepId}' not found.` });
        return;
      }
      if (!assertComputeJobAccess(req, res, database, { ownerId: sweep.userId, allowWhenUnowned: true })) {
        return;
      }
      send(200, sweep as unknown as Record<string, unknown>);
    },
  );

  // 10e. Execute a Polyglot Sharded Sweep asynchronously (registered before /:id)
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/cae/sweeps/polyglot/:sweepId/execute",
      summary: "Execute a polyglot sharded sweep asynchronously",
      tags: ["cae"],
      security: AUTH_SECURITY,
      middleware: [simulateRateLimiter, express.json()],
      params: {
        type: "object",
        properties: {
          sweepId: { type: "string", required: true },
        },
      } as const,
      responses: {
        202: {
          description: "Polyglot sweep execution started",
          schema: { type: "object", properties: {}, additionalProperties: true } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      const sweepId = params.sweepId;
      const sweep = sweepOrchestrator.getPolyglotSweep(sweepId);
      if (!sweep) {
        res.status(404).json({ error: `Polyglot sweep '${sweepId}' not found.` });
        return;
      }
      if (!assertComputeJobAccess(req, res, database, { ownerId: sweep.userId, allowWhenUnowned: true })) {
        return;
      }

      const rawBody = (req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {}) as Record<
        string,
        unknown
      >;
      const rawExecutionMode = rawBody["executionMode"];
      if (rawExecutionMode !== undefined && rawExecutionMode !== "local" && rawExecutionMode !== "cluster-array") {
        res.status(400).json({ error: "Invalid 'executionMode': must be 'local' or 'cluster-array'." });
        return;
      }
      const rawProfileId = rawBody["profileId"];
      if (rawProfileId !== undefined && (typeof rawProfileId !== "string" || rawProfileId.trim().length === 0)) {
        res.status(400).json({ error: "Invalid 'profileId': must be a non-empty string." });
        return;
      }

      const executionMode = rawExecutionMode as "local" | "cluster-array" | undefined;
      const profileId = typeof rawProfileId === "string" ? rawProfileId.trim() : undefined;

      void sweepOrchestrator
        .executePolyglotSweep(sweepId, {
          executionMode,
          profileId,
          onFinalized: (finalState, summary) => {
            if (!sweep.dbJobId) return;
            if (finalState.status === "completed" || finalState.status === "partial_success") {
              database.updateJobStatus(sweep.dbJobId, "SUCCESS");
              if (sweep.userId) {
                database.settleUserEscrow(sweep.userId, sweep.dbJobId, 0, `Polyglot Sweep: ${finalState.title}`, {
                  sweepId: finalState.sweepId,
                  completedShards: summary.completedShards,
                  totalShards: summary.totalShards,
                  completedSamples: summary.completedSamples,
                });
              }
            } else if (finalState.status === "failed") {
              failComputeJob({
                database,
                dbJobId: sweep.dbJobId,
                userId: sweep.userId ?? null,
                error: undefined,
                fallbackMessage: "Polyglot HPC sweep failed",
              });
            }
          },
        })
        .catch(() => {
          // Execution errors are recorded on the sweep state
        });

      send(202, sweep as unknown as Record<string, unknown>);
    },
  );

  // 10f. Real-Time SSE Stream for Polyglot Sweep (registered before /:id)
  router.get("/cae/sweeps/polyglot/:sweepId/stream", (req, res) => {
    const sweepId = String(req.params["sweepId"] ?? "");
    const sweep = sweepOrchestrator.getPolyglotSweep(sweepId);
    if (!sweep) {
      return res.status(404).json({ error: `Polyglot sweep '${sweepId}' not found.` });
    }
    if (!assertComputeJobAccess(req, res, database, { ownerId: sweep.userId, allowWhenUnowned: true })) {
      return;
    }
    sweepOrchestrator.attachSseStream(sweepId, res);
    return;
  });

  // 10g. Get Reduced Summary for Polyglot Sweep (registered before /:id)
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/cae/sweeps/polyglot/:sweepId/summary",
      summary: "Get reduced summary for a polyglot sweep",
      tags: ["cae"],
      security: AUTH_SECURITY,
      params: {
        type: "object",
        properties: {
          sweepId: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Reduced polyglot sweep summary",
          schema: { type: "object", properties: {}, additionalProperties: true } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      const sweepId = params.sweepId;
      const sweep = sweepOrchestrator.getPolyglotSweep(sweepId);
      if (!sweep) {
        res.status(404).json({ error: `Polyglot sweep '${sweepId}' not found.` });
        return;
      }
      if (!assertComputeJobAccess(req, res, database, { ownerId: sweep.userId, allowWhenUnowned: true })) {
        return;
      }
      const summary = sweepOrchestrator.getPolyglotSweepSummary(sweepId);
      if (!summary) {
        res.status(404).json({ error: `Summary for polyglot sweep '${sweepId}' is not ready yet.` });
        return;
      }
      send(200, summary as unknown as Record<string, unknown>);
    },
  );

  // 10g-2. Get Zero-External-CDN Interactive HTML Report for Polyglot Sweep (registered before /:id)
  router.get("/cae/sweeps/polyglot/:sweepId/report.html", (req, res) => {
    const sweepId = String(req.params["sweepId"] ?? "");
    const sweep = sweepOrchestrator.getPolyglotSweep(sweepId);
    if (!sweep) {
      return res.status(404).json({ error: `Polyglot sweep '${sweepId}' not found.` });
    }
    if (!assertComputeJobAccess(req, res, database, { ownerId: sweep.userId, allowWhenUnowned: true })) {
      return;
    }
    const summary = sweepOrchestrator.getPolyglotSweepSummary(sweepId);
    const html = renderPolyglotSweepReportHtml(sweep, summary);
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src 'none';",
    );
    return res.send(html);
  });

  // 10g-3. Train a Modelica Reduced-Order Surrogate Model from a completed Polyglot Sweep (registered before /:id)
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/cae/sweeps/polyglot/:sweepId/train-surrogate",
      summary: "Generate and persist a Modelica reduced-order surrogate from a completed polyglot sweep",
      tags: ["cae"],
      security: AUTH_SECURITY,
      middleware: [simulateRateLimiter, express.json()],
      params: {
        type: "object",
        properties: {
          sweepId: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Generated Modelica reduced-order surrogate model",
          schema: { type: "object", properties: {}, additionalProperties: true } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      const sweepId = params.sweepId;
      const sweep = sweepOrchestrator.getPolyglotSweep(sweepId);
      if (!sweep) {
        res.status(404).json({ error: `Polyglot sweep '${sweepId}' not found.` });
        return;
      }
      if (!assertComputeJobAccess(req, res, database, { ownerId: sweep.userId, allowWhenUnowned: true })) {
        return;
      }

      const rawBody = (req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {}) as Record<
        string,
        unknown
      >;
      const rawModelName = rawBody["modelName"];
      const rawPackageName = rawBody["packageName"];
      if (rawModelName !== undefined && typeof rawModelName !== "string") {
        res.status(400).json({ error: "Invalid 'modelName': must be a string." });
        return;
      }
      if (rawPackageName !== undefined && typeof rawPackageName !== "string") {
        res.status(400).json({ error: "Invalid 'packageName': must be a string." });
        return;
      }

      try {
        const result = sweepOrchestrator.trainPolyglotSurrogate(sweepId, {
          modelName: rawModelName,
          packageName: rawPackageName,
        });
        send(200, result as unknown as Record<string, unknown>);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : "Failed to train polyglot surrogate.";
        const status = /not found/i.test(msg) ? 404 : 400;
        res.status(status).json({ error: msg });
      }
    },
  );

  // 10h. Cancel Polyglot Sweep (registered before /:id)
  registerTypedRoute(
    router,
    {
      method: "delete",
      mountPath: "/api/v1",
      path: "/cae/sweeps/polyglot/:sweepId",
      summary: "Cancel a polyglot sweep",
      tags: ["cae"],
      security: AUTH_SECURITY,
      params: {
        type: "object",
        properties: {
          sweepId: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Polyglot sweep cancellation status",
          schema: {
            type: "object",
            properties: {
              cancelled: { type: "boolean", required: true },
              sweepId: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      const sweepId = params.sweepId;
      const sweep = sweepOrchestrator.getPolyglotSweep(sweepId);
      if (!sweep) {
        res.status(404).json({ error: `Polyglot sweep '${sweepId}' not found.` });
        return;
      }
      if (!assertComputeJobAccess(req, res, database, { ownerId: sweep.userId, allowWhenUnowned: true })) {
        return;
      }

      const wasAlreadyTerminal =
        sweep.status === "cancelled" ||
        sweep.status === "completed" ||
        sweep.status === "partial_success" ||
        sweep.status === "failed";

      const cancelled = sweepOrchestrator.cancelPolyglotSweep(sweepId);

      if (!wasAlreadyTerminal && cancelled && sweep.dbJobId) {
        database.updateJobStatus(sweep.dbJobId, "CANCELLED");
        if (sweep.userId) {
          database.releaseUserEscrow(sweep.userId, sweep.dbJobId, "User cancelled Polyglot HPC Sweep");
        }
      }

      send(200, { cancelled, sweepId });
    },
  );

  // 11. Get Sweep Details & Run Table
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/cae/sweeps/:id",
      summary: "Get parametric DoE sweep details and run table",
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
          description: "CAE sweep state",
          schema: { type: "object", properties: {}, additionalProperties: true } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      const sweep = sweepOrchestrator.getSweep(params.id);
      if (!sweep) {
        res.status(404).json({ error: `Sweep '${params.id}' not found.` });
        return;
      }
      if (!assertComputeJobAccess(req, res, database, { ownerId: sweep.userId, allowWhenUnowned: true })) {
        return;
      }
      send(200, sweep as unknown as Record<string, unknown>);
    },
  );

  // 12. Cancel Sweep
  registerTypedRoute(
    router,
    {
      method: "delete",
      mountPath: "/api/v1",
      path: "/cae/sweeps/:id",
      summary: "Cancel a parametric DoE sweep",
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
          description: "Sweep cancellation confirmation",
          schema: {
            type: "object",
            properties: {
              cancelled: { type: "boolean", required: true },
              sweepId: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      const sweep = sweepOrchestrator.getSweep(params.id);
      if (!sweep) {
        res.status(404).json({ error: `Sweep '${params.id}' not found.` });
        return;
      }
      if (!assertComputeJobAccess(req, res, database, { ownerId: sweep.userId, allowWhenUnowned: true })) {
        return;
      }
      const wasAlreadyTerminal =
        sweep.status === "cancelled" ||
        sweep.status === "completed" ||
        sweep.status === "partial_success" ||
        sweep.status === "failed";

      sweepOrchestrator.cancelSweep(params.id);

      if (!wasAlreadyTerminal && sweep.dbJobId) {
        database.updateJobStatus(sweep.dbJobId, "CANCELLED");
        if (sweep.userId) {
          database.releaseUserEscrow(sweep.userId, sweep.dbJobId, "User cancelled CAE DoE Sweep");
        }
      }

      send(200, { cancelled: true, sweepId: params.id });
    },
  );

  // 13. Real-Time Telemetry Stream for Multi-Job Sweep (SSE)
  router.get("/cae/sweeps/:id/events", (req, res) => {
    const sweep = sweepOrchestrator.getSweep(req.params.id);
    if (!sweep) {
      return res.status(404).json({ error: `Sweep '${req.params.id}' not found.` });
    }
    if (!assertComputeJobAccess(req, res, database, { ownerId: sweep.userId, allowWhenUnowned: true })) {
      return;
    }
    sweepOrchestrator.attachSseStream(req.params.id, res);
    return;
  });

  // 14. Compile and Extract SnapshotMatrixDataset from Completed Sweep
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/cae/sweeps/:id/dataset",
      summary: "Extract SnapshotMatrixDataset from a completed sweep",
      tags: ["cae"],
      security: AUTH_SECURITY,
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      query: {
        type: "object",
        properties: {
          targetField: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Compiled SnapshotMatrixDataset",
          schema: {
            type: "object",
            properties: {
              M: { type: "number", required: true },
              N: { type: "number", required: true },
              numSnapshots: { type: "number", required: true },
              numFeatures: { type: "number", required: true },
              p: { type: "number", required: true },
              q: { type: "number", required: true },
              parameterNames: { type: "array", required: true, items: { type: "string" } },
              scalarNames: { type: "array", required: true, items: { type: "string" } },
              snapshotMatrix: { type: "array", required: true, items: { type: "number" } },
              parameters: { type: "array", required: true, items: { type: "number" } },
              scalarOutputs: { type: "array", required: true, items: { type: "number" } },
            },
          } as const,
        },
      },
    },
    ({ req, params, query, res, send }) => {
      try {
        const sweep = sweepOrchestrator.getSweep(params.id);
        if (!sweep) {
          res.status(404).json({ error: `Sweep '${params.id}' not found.` });
          return;
        }
        if (!assertComputeJobAccess(req, res, database, { ownerId: sweep.userId, allowWhenUnowned: true })) {
          return;
        }
        const targetField = query.targetField || "vonMisesStress";
        const dataset = sweepOrchestrator.extractDataset(params.id, targetField);
        send(200, {
          M: dataset.numSnapshots,
          N: dataset.numFeatures,
          numSnapshots: dataset.numSnapshots,
          numFeatures: dataset.numFeatures,
          p: dataset.parameterNames.length,
          q: dataset.scalarOutputNames.length,
          parameterNames: dataset.parameterNames,
          scalarNames: dataset.scalarOutputNames,
          snapshotMatrix: Array.from(dataset.snapshots),
          parameters: Array.from(dataset.parameters),
          scalarOutputs: Array.from(dataset.scalarOutputs),
        });
      } catch (err: unknown) {
        res.status(400).json({ error: err instanceof Error ? err.message : "Failed to extract dataset from sweep." });
      }
    },
  );

  // 15. 1-Click Surrogate Training from Sweep
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/cae/sweeps/:id/train-surrogate",
      summary: "Train a surrogate model from a completed sweep",
      tags: ["cae"],
      security: AUTH_SECURITY,
      middleware: [simulateRateLimiter, express.json()],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      body: {
        type: "object",
        properties: {},
        additionalProperties: true,
      } as const,
      responses: {
        200: {
          description: "Surrogate training result",
          schema: { type: "object", properties: {}, additionalProperties: true } as const,
        },
      },
    },
    async ({ req, params, body, res, send }) => {
      try {
        const sweepId = params.id;
        const sweep = sweepOrchestrator.getSweep(sweepId);
        if (!sweep) {
          res.status(404).json({ error: `Sweep '${sweepId}' not found.` });
          return;
        }
        if (!assertComputeJobAccess(req, res, database, { ownerId: sweep.userId, allowWhenUnowned: true })) {
          return;
        }
        const options = body || {};
        const trainResult = await sweepOrchestrator.trainSurrogate(sweepId, options);
        send(200, trainResult as unknown as Record<string, unknown>);
      } catch (err: unknown) {
        res.status(400).json({ error: err instanceof Error ? err.message : "Failed to train surrogate from sweep." });
      }
    },
  );

  return router;
}
