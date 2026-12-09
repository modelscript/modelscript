// SPDX-License-Identifier: AGPL-3.0-or-later

import express, { type Router } from "express";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { LibraryDatabase } from "../../database.js";
import { optionalAuth, requireAuth } from "../../middleware/auth-middleware.js";
import { defaultApiLimiter, simulateRateLimiter } from "../../middleware/rate-limiter.js";
import { registerTypedRoute } from "../../middleware/typed-route.js";
import {
  assertComputeJobAccess,
  holdComputeEscrow,
  isComputeJobAuthorized,
  resolveComputeActor,
  runComputePreflight,
} from "../../services/compute-job-lifecycle.js";
import { BUILTIN_STUDY_DEFINITIONS } from "../../services/studies/study-catalog.js";
import {
  computeStudyResultsPayload,
  executeStudyRun,
  resolveStudyTemplate,
} from "../../services/studies/study-execution-service.js";
import {
  inferStudyStandard,
  standardExtension,
  synthesizeStudyInstanceArtifact,
} from "../../services/studies/study-standards.js";
import type {
  StudyDomain,
  StudyExecutionTarget,
  StudyInstanceArtifact,
  StudyParameterBinding,
  StudyRunRequest,
  StudyRunResultsPayload,
  StudyStandardFormat,
} from "../../services/studies/study-types.js";
import { enforceExportCompliance } from "../../util/compliance.js";
import { logger } from "../../util/logger.js";
import { cancelActiveCloudJob, enqueueRetriedCloudJob, getActiveCloudJob, type CloudJobRecord } from "../cloud.js";
import { AUTH_SECURITY } from "../openapi/schemas.js";
import {
  MAX_SSE_SUBSCRIBERS_PER_JOB,
  buildStudyRequestFromBody,
  enforceHpcAccessAndQuota,
  isMissingNumericTemplateId,
  resolveCompatibleModelForStudy,
  sanitizeDispositionName,
  slugifyStudyName,
} from "./script-helpers.js";

interface JobArtifactMetadata {
  jobId?: string | undefined;
  logPath?: string | undefined;
  resultDir?: string | undefined;
  studyResults?: unknown;
}

const STUDY_RUN_BODY_SCHEMA = {
  type: "object",
  properties: {
    templateIdOrSlug: { type: "string" },
    templateSlug: { type: "string" },
    name: { type: "string" },
    modelId: { type: "string" },
    modelName: { type: "string" },
    modelDomain: { type: "string" },
    dialect: { type: "string" },
    modelCode: { type: "string" },
    code: { type: "string" },
    packageName: { type: "string", nullable: true },
    packageVersion: { type: "string", nullable: true },
    targetArtifact: { type: "string" },
    executionTarget: { type: "string" },
    computeProfile: { type: "string" },
    standardFormat: { type: "string" },
    inputs: { type: "object", properties: {}, additionalProperties: true },
    studyInputs: { type: "object", properties: {}, additionalProperties: true },
    parameterOverrides: { type: "object", properties: {}, additionalProperties: { type: "number" } },
    observables: { type: "array", items: { type: "string" } },
    saveInstanceToPackage: { type: ["boolean", "string"] as const },
    studyInstanceSource: { type: "string" },
  },
  additionalProperties: true,
} as const;

const JOB_ROW_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    name: { type: "string", required: true },
    status: { type: "string", required: true },
    type: { type: "string", required: true },
    repository_id: { type: "number", required: true, nullable: true },
    trigger_source: { type: "string", required: true, nullable: true },
    metadata: { type: "string", required: true, nullable: true },
    started_at: { type: "string", required: true },
    completed_at: { type: "string", required: true, nullable: true },
    compute_profile: { type: "string", nullable: true },
    cpu_seconds: { type: "number", nullable: true },
    peak_memory_mb: { type: "number", nullable: true },
    gpu_seconds: { type: "number", nullable: true },
    cost_credits: { type: "number", nullable: true },
    user_id: { type: "number", nullable: true },
  },
} as const;

/**
 * Sub-router for study execution, job listing, cancellation, retry/rerun,
 * saving jobs as templates, study instance download, inspection, logs, SSE streaming, and results.
 */
export function createExecutionAndStreamingRouter(db: LibraryDatabase): Router {
  const router = express.Router();
  router.use(defaultApiLimiter);

  // ── 6. Execute a Study Run against a Model (via /templates/:id/run or /runs) ──
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/jobs",
      path: ["/templates/:id/run", "/runs"],
      summary: "Execute a study run against a model",
      tags: ["jobs"],
      security: AUTH_SECURITY,
      middleware: [optionalAuth, simulateRateLimiter, enforceExportCompliance(() => db), express.json()],
      params: {
        type: "object",
        properties: {
          id: { type: "string" },
        },
      } as const,
      body: STUDY_RUN_BODY_SCHEMA,
      responses: {
        200: {
          description: "Executed study run output and results",
          schema: {
            type: "object",
            properties: {
              jobId: { type: "number", required: true },
              status: { type: "string", required: true },
              studyDefinition: { type: "object", required: true, properties: {}, additionalProperties: true },
              model: { type: "object", required: true, properties: {}, additionalProperties: true },
              studyInstance: { type: "object", required: true, properties: {}, additionalProperties: true },
              results: { type: "object", required: true, properties: {}, additionalProperties: true },
              studyResults: { type: "object", required: true, properties: {}, additionalProperties: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, body, res, send }) => {
      try {
        const rawBody = (body || {}) as Record<string, unknown>;
        const idOrSlug =
          params.id ||
          (rawBody["templateIdOrSlug"] as string | undefined) ||
          (rawBody["templateSlug"] as string | undefined);
        if (!idOrSlug) {
          res.status(400).json({ error: "Missing study template identifier." });
          return;
        }

        if (isMissingNumericTemplateId(db, idOrSlug)) {
          res.status(404).json({ error: "Template not found" });
          return;
        }

        const studyDef = resolveStudyTemplate(db, idOrSlug);
        if (!studyDef) {
          res.status(404).json({ error: "Template not found" });
          return;
        }

        const { userId } = resolveComputeActor(req);
        if (process.env["NODE_ENV"] === "production" && !userId) {
          res.status(401).json({ error: "Authentication required" });
          return;
        }
        const executionTarget = String(rawBody["executionTarget"] || "local-wasm");
        const computeProfile = String(rawBody["computeProfile"] || "standard");

        if (!enforceHpcAccessAndQuota(db, res, userId, executionTarget, computeProfile, false)) {
          return;
        }

        const studyReq = buildStudyRequestFromBody(studyDef.slug, rawBody, {
          normalizeSlurmTarget: true,
          includeStudyInstanceSource: true,
        });

        const runOutput = executeStudyRun(db, studyReq, userId);
        send(200, {
          ...runOutput,
          studyDefinition: runOutput.studyDefinition as unknown as Record<string, unknown>,
          model: runOutput.model as unknown as Record<string, unknown>,
          studyInstance: runOutput.studyInstance as unknown as Record<string, unknown>,
          results: runOutput.results as unknown as Record<string, unknown>,
          studyResults: runOutput.results as unknown as Record<string, unknown>,
        });
      } catch (error) {
        logger.error("Error executing study run", { error });
        res.status(500).json({ error: "Failed to run study" });
      }
    },
  );

  // ── 7. Job / Study Run Instances ──
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/jobs",
      path: "/",
      summary: "List study and compute jobs for the current user",
      tags: ["jobs"],
      security: AUTH_SECURITY,
      middleware: [optionalAuth],
      query: {
        type: "object",
        properties: {
          limit: { type: "number" },
          offset: { type: "number" },
        },
      } as const,
      responses: {
        200: {
          description: "List of compute/study jobs",
          schema: {
            type: "object",
            properties: {
              jobs: { type: "array", required: true, items: JOB_ROW_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ req, query, res, send }) => {
      try {
        const limit = Math.min(Math.max(1, Math.trunc(query.limit ?? 50) || 50), 200);
        const offset = Math.max(0, Math.trunc(query.offset ?? 0) || 0);
        const { userId: reqUserId, isAdmin } = resolveComputeActor(req);
        if (!isAdmin && !reqUserId) {
          send(200, { jobs: [] });
          return;
        }
        const userId = isAdmin ? null : reqUserId;
        let jobs = db.getJobs(limit, offset, userId);
        // Also include public/seeded example study runs (where user_id IS NULL) if user has few jobs
        if (userId !== null && jobs.length < 5) {
          const allRecent = db.getJobs(limit, offset, null);
          const ownedOrSeeded = allRecent.filter((j) => j.user_id === userId || j.user_id === null);
          const byId = new Map(jobs.map((j) => [j.id, j]));
          for (const j of ownedOrSeeded) {
            if (!byId.has(j.id)) byId.set(j.id, j);
          }
          jobs = Array.from(byId.values()).sort((a, b) => b.id - a.id);
        }
        send(200, { jobs });
      } catch (error) {
        logger.error("Error fetching jobs", { error });
        res.status(500).json({ error: "Failed to fetch jobs" });
      }
    },
  );

  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/jobs",
      path: "/:id/cancel",
      summary: "Cancel a running study or cloud job",
      tags: ["jobs"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Job cancellation confirmation",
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
    async ({ req, params, res, send }) => {
      try {
        const paramId = params.id;
        const job = db.getJob(paramId);

        if (job) {
          if (
            !assertComputeJobAccess(req, res, undefined, {
              allowInTest: false,
              ownerId: job.user_id,
              allowWhenUnowned: true,
            })
          ) {
            return;
          }
          // Cancel underlying cloud / HPC / CAE job FIRST before updating DB status and releasing escrow
          try {
            if (job.metadata) {
              const meta = JSON.parse(job.metadata) as { jobId?: string | undefined };
              if (typeof meta.jobId === "string" && meta.jobId) {
                await cancelActiveCloudJob(meta.jobId, undefined, "User requested cancellation");
              }
            }
          } catch {
            // Best-effort underlying process termination
          }

          db.updateJobStatus(job.id, "CANCELLED");
          if (job.user_id) {
            db.releaseUserEscrow(job.user_id, job.id, "User requested cancellation");
          }

          send(200, { success: true, message: `Job ${job.id} cancelled` });
          return;
        }

        const cloudJob = getActiveCloudJob(paramId);
        if (cloudJob) {
          if (
            !assertComputeJobAccess(req, res, undefined, {
              allowInTest: false,
              ownerId: cloudJob.userId,
              allowWhenUnowned: true,
            })
          ) {
            return;
          }
          await cancelActiveCloudJob(cloudJob.jobId, db, "User requested cancellation");
          send(200, { success: true, message: `Job ${cloudJob.jobId} cancelled` });
          return;
        }

        res.status(404).json({ error: "Job not found" });
      } catch (error) {
        logger.error("Error cancelling job", { error });
        res.status(500).json({ error: "Failed to cancel job" });
      }
    },
  );

  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/jobs",
      path: "/:id/retry",
      summary: "Retry a study or cloud compute job",
      tags: ["jobs"],
      security: AUTH_SECURITY,
      middleware: [optionalAuth, simulateRateLimiter, enforceExportCompliance(() => db)],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      responses: {
        202: {
          description: "Retried job queued",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              jobId: { type: "string", required: true },
              previousJobId: { type: "string", required: true },
              status: { type: "string", required: true },
              streamUrl: { type: "string" },
              studyDefinition: { type: "object", properties: {}, additionalProperties: true },
              model: { type: "object", properties: {}, additionalProperties: true },
              studyInstance: { type: "object", properties: {}, additionalProperties: true },
              results: { type: "object", properties: {}, additionalProperties: true },
              studyResults: { type: "object", properties: {}, additionalProperties: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      try {
        const paramId = params.id;
        const { userId: reqUserId } = resolveComputeActor(req);
        if (process.env["NODE_ENV"] === "production" && !reqUserId) {
          res.status(401).json({ error: "Authentication required" });
          return;
        }

        const retryCloudRecord = (existingCloudJob: CloudJobRecord, previousIdLabel: string) => {
          if (!existingCloudJob.payload) {
            res.status(400).json({
              error:
                "Cannot retry job: original dispatch payload is unavailable. Please submit a new dispatch request.",
            });
            return;
          }

          const preflight = runComputePreflight(req, res, db, {
            profileId: existingCloudJob.profile,
            allowAnonymous: process.env["NODE_ENV"] !== "production",
          });
          if (!preflight.allowed) {
            return;
          }
          const { userId: billingUserId, estimatedCost } = preflight;

          const newCloudJobId = `cloud-${existingCloudJob.domain}-${Date.now()}-${crypto.randomBytes(6).toString("hex")}`;
          const retried: CloudJobRecord = {
            jobId: newCloudJobId,
            domain: existingCloudJob.domain,
            name: existingCloudJob.name,
            profile: existingCloudJob.profile,
            payload: existingCloudJob.payload,
            status: "queued",
            startTime: Date.now(),
            logs: [`[Cloud] Retried from job ${previousIdLabel}`],
            subscribers: [],
            userId: billingUserId,
          };

          let dbJobId: number | null = null;
          const billingActive = Boolean(billingUserId && estimatedCost > 0);
          try {
            dbJobId = db.createJob(
              `Cloud [${existingCloudJob.domain.toUpperCase()}]: ${existingCloudJob.name} (Retry)`,
              "RUNNING",
              "ADHOC",
              existingCloudJob.domain === "modelica" ? "omc" : existingCloudJob.domain,
              null,
              {
                jobId: newCloudJobId,
                previousJobId: previousIdLabel,
                profile: existingCloudJob.profile,
                domain: existingCloudJob.domain,
              },
              billingUserId,
            );
            retried.dbJobId = dbJobId;
          } catch (err) {
            logger.error("[ScriptsRouter] Failed to create DB job record for cloud retry", { error: err });
            if (billingActive) {
              res.status(503).json({
                error: "Compute billing service temporarily unavailable. Please try again later.",
              });
              return;
            }
          }

          try {
            if (
              !holdComputeEscrow({
                database: db,
                res,
                userId: billingUserId,
                dbJobId,
                estimatedCost,
                description: `HPC Escrow Hold (Retry): Cloud [${existingCloudJob.domain.toUpperCase()}] ${existingCloudJob.name}`,
                metadata: {
                  jobId: newCloudJobId,
                  previousJobId: previousIdLabel,
                  profile: existingCloudJob.profile,
                  domain: existingCloudJob.domain,
                },
              })
            ) {
              return;
            }
          } catch (err) {
            logger.error("[ScriptsRouter] Failed to hold compute escrow for cloud retry", { error: err });
            if (billingActive) {
              res.status(503).json({
                error: "Compute billing service temporarily unavailable. Please try again later.",
              });
              return;
            }
          }

          if (!enqueueRetriedCloudJob(existingCloudJob, retried, existingCloudJob.payload)) {
            if (dbJobId) {
              db.updateJobStatus(dbJobId, "FAILED");
              if (billingUserId) {
                db.releaseUserEscrow(billingUserId, dbJobId, "Retry enqueue unavailable");
              }
            }
            res.status(400).json({
              error: "Cannot retry job: cloud execution handler is unavailable.",
            });
            return;
          }

          send(202, {
            success: true,
            jobId: newCloudJobId,
            previousJobId: previousIdLabel,
            status: "queued",
            streamUrl: `/api/v1/cloud/jobs/${newCloudJobId}/events`,
          });
        };

        const job = db.getJob(paramId);

        if (job) {
          if (
            !assertComputeJobAccess(req, res, undefined, {
              allowInTest: false,
              ownerId: job.user_id,
              allowWhenUnowned: true,
            })
          ) {
            return;
          }
          const meta = job.metadata ? (JSON.parse(job.metadata) as Record<string, unknown>) : {};
          const linkedCloudJob = typeof meta["jobId"] === "string" ? getActiveCloudJob(meta["jobId"]) : undefined;
          if (linkedCloudJob) {
            retryCloudRecord(linkedCloudJob, job.id.toString());
            return;
          }

          const storedInstance = meta["studyInstance"] as Record<string, unknown> | undefined;
          const studyResults = meta["studyResults"] as StudyRunResultsPayload | undefined;
          const hasStudyReplayMetadata = Boolean(
            meta["templateSlug"] || storedInstance || studyResults || meta["modelName"] || meta["modelCode"],
          );

          if (!hasStudyReplayMetadata) {
            res.status(400).json({
              error: "Cannot retry job: replay payload is missing for this job.",
            });
            return;
          }

          const templateIdOrSlug = String(
            meta["templateSlug"] ||
              storedInstance?.["templateSlug"] ||
              studyResults?.templateSlug ||
              "modelica-sundials-dae",
          );
          const executionTarget = (meta["executionTarget"] || "local-wasm") as StudyExecutionTarget;
          const computeProfile = job.compute_profile || (meta["computeProfile"] as string) || "standard";
          const billingUserId = reqUserId ?? (process.env["NODE_ENV"] === "test" ? (job.user_id ?? null) : null);

          if (!enforceHpcAccessAndQuota(db, res, billingUserId, executionTarget, computeProfile, true)) {
            return;
          }

          const studyReq: StudyRunRequest = {
            templateIdOrSlug,
            modelId: (meta["modelId"] as string | undefined) || (storedInstance?.["modelId"] as string | undefined),
            modelName:
              (meta["modelName"] as string | undefined) ||
              (storedInstance?.["modelName"] as string | undefined) ||
              job.name,
            modelDomain: (meta["modelDomain"] || storedInstance?.["modelDomain"]) as StudyDomain | undefined,
            modelCode: meta["modelCode"] as string | undefined,
            packageName: (meta["packageName"] || storedInstance?.["packageName"]) as string | undefined,
            packageVersion: (meta["packageVersion"] || storedInstance?.["packageVersion"]) as string | undefined,
            executionTarget,
            computeProfile,
            inputs: (meta["inputs"] || storedInstance?.["inputs"] || {}) as Record<string, string | number | boolean>,
            parameterBindings: (meta["parameterBindings"] ||
              storedInstance?.["parameterBindings"] ||
              []) as StudyParameterBinding[],
            observables: (meta["observables"] || storedInstance?.["observables"] || []) as string[],
            studyInstanceSource: storedInstance?.["sourceContent"] as string | undefined,
          };

          const runOutput = executeStudyRun(db, studyReq, billingUserId);
          send(202, {
            ...runOutput,
            studyDefinition: runOutput.studyDefinition as unknown as Record<string, unknown>,
            model: runOutput.model as unknown as Record<string, unknown>,
            studyInstance: runOutput.studyInstance as unknown as Record<string, unknown>,
            results: runOutput.results as unknown as Record<string, unknown>,
            success: true,
            jobId: String(runOutput.jobId),
            previousJobId: job.id.toString(),
            status: "queued",
            studyResults: runOutput.results as unknown as Record<string, unknown>,
          });
          return;
        }

        const cloudJob = getActiveCloudJob(paramId);
        if (cloudJob) {
          if (
            !assertComputeJobAccess(req, res, undefined, {
              allowInTest: false,
              ownerId: cloudJob.userId,
              allowWhenUnowned: true,
            })
          ) {
            return;
          }
          retryCloudRecord(cloudJob, cloudJob.jobId);
          return;
        }

        res.status(404).json({ error: "Job not found" });
      } catch (error) {
        logger.error("Error retrying job", { error });
        res.status(500).json({ error: "Failed to retry job" });
      }
    },
  );

  // ── 7b. Re-run a Job's Study Instance Artifact (.sedml, .ssv, .dakota) ──
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/jobs",
      path: "/:id/rerun",
      summary: "Re-run a job's study instance artifact with optional overrides",
      tags: ["jobs"],
      security: AUTH_SECURITY,
      middleware: [optionalAuth, simulateRateLimiter, enforceExportCompliance(() => db), express.json()],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      body: STUDY_RUN_BODY_SCHEMA,
      responses: {
        200: {
          description: "Re-run study execution output",
          schema: {
            type: "object",
            properties: {
              jobId: { type: "number", required: true },
              previousJobId: { type: "number", required: true },
              status: { type: "string", required: true },
              studyDefinition: { type: "object", required: true, properties: {}, additionalProperties: true },
              model: { type: "object", required: true, properties: {}, additionalProperties: true },
              studyInstance: { type: "object", required: true, properties: {}, additionalProperties: true },
              results: { type: "object", required: true, properties: {}, additionalProperties: true },
              studyResults: { type: "object", required: true, properties: {}, additionalProperties: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, body, res, send }) => {
      try {
        const paramId = params.id;
        const rawBody = (body || {}) as Record<string, unknown>;
        const { userId: reqUserId } = resolveComputeActor(req);
        if (process.env["NODE_ENV"] === "production" && !reqUserId) {
          res.status(401).json({ error: "Authentication required" });
          return;
        }
        const job = db.getJob(paramId);
        if (!job) {
          res.status(404).json({ error: "Job not found" });
          return;
        }
        if (
          !assertComputeJobAccess(req, res, undefined, {
            allowInTest: false,
            ownerId: job.user_id,
            allowWhenUnowned: true,
          })
        ) {
          return;
        }
        const meta = job.metadata ? (JSON.parse(job.metadata) as Record<string, unknown>) : {};
        const storedInstance = meta["studyInstance"] as Record<string, unknown> | undefined;
        const studyResults = meta["studyResults"] as StudyRunResultsPayload | undefined;

        const templateIdOrSlug = String(
          rawBody["templateIdOrSlug"] ||
            meta["templateSlug"] ||
            storedInstance?.["templateSlug"] ||
            studyResults?.templateSlug ||
            "modelica-sundials-dae",
        );

        const executionTarget = (rawBody["executionTarget"] ||
          meta["executionTarget"] ||
          "local-wasm") as StudyExecutionTarget;
        const computeProfile = String(
          rawBody["computeProfile"] || job.compute_profile || (meta["computeProfile"] as string) || "standard",
        );
        const billingUserId = reqUserId ?? (process.env["NODE_ENV"] === "test" ? (job.user_id ?? null) : null);

        if (!enforceHpcAccessAndQuota(db, res, billingUserId, executionTarget, computeProfile, false)) {
          return;
        }

        const studyReq: StudyRunRequest = {
          templateIdOrSlug,
          modelId:
            (rawBody["modelId"] as string | undefined) ||
            (meta["modelId"] as string) ||
            (storedInstance?.["modelId"] as string),
          modelName:
            (rawBody["modelName"] as string | undefined) ||
            (meta["modelName"] as string) ||
            (storedInstance?.["modelName"] as string) ||
            job.name,
          modelDomain: (rawBody["modelDomain"] || meta["modelDomain"] || storedInstance?.["modelDomain"]) as
            StudyDomain | undefined,
          modelCode: (rawBody["modelCode"] as string | undefined) || (meta["modelCode"] as string | undefined),
          packageName: (rawBody["packageName"] || meta["packageName"] || storedInstance?.["packageName"]) as
            string | undefined,
          packageVersion: (rawBody["packageVersion"] ||
            meta["packageVersion"] ||
            storedInstance?.["packageVersion"]) as string | undefined,
          executionTarget,
          computeProfile,
          inputs: (rawBody["inputs"] || meta["inputs"] || storedInstance?.["inputs"] || {}) as Record<
            string,
            string | number | boolean
          >,
          parameterBindings: (rawBody["parameterBindings"] ||
            meta["parameterBindings"] ||
            storedInstance?.["parameterBindings"] ||
            []) as StudyParameterBinding[],
          observables: (rawBody["observables"] ||
            meta["observables"] ||
            storedInstance?.["observables"] ||
            []) as string[],
          studyInstanceSource:
            (rawBody["studyInstanceSource"] as string | undefined) ||
            (storedInstance?.["sourceContent"] as string | undefined),
        };

        const runOutput = executeStudyRun(db, studyReq, billingUserId);
        send(200, {
          ...runOutput,
          studyDefinition: runOutput.studyDefinition as unknown as Record<string, unknown>,
          model: runOutput.model as unknown as Record<string, unknown>,
          studyInstance: runOutput.studyInstance as unknown as Record<string, unknown>,
          results: runOutput.results as unknown as Record<string, unknown>,
          previousJobId: job.id,
          studyResults: runOutput.results as unknown as Record<string, unknown>,
        });
      } catch (error) {
        logger.error("Error re-running study instance", { error });
        res.status(500).json({ error: "Failed to re-run study instance" });
      }
    },
  );

  // ── 7c. Save a Job's Study Instance as a Reusable Study Template in the Gallery / Package ──
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/jobs",
      path: "/:id/save-as-template",
      summary: "Save a job's study instance as a reusable study template",
      tags: ["jobs"],
      security: AUTH_SECURITY,
      middleware: [optionalAuth, express.json()],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      body: {
        type: "object",
        properties: {
          name: { type: "string" },
          slug: { type: "string" },
          description: { type: "string" },
          packageName: { type: "string" },
          packageVersion: { type: "string" },
          standardFormat: { type: "string" },
          targetModel: { type: "string" },
          targetArtifact: { type: "string" },
        },
        additionalProperties: true,
      } as const,
      responses: {
        201: {
          description: "Saved study template metadata",
          schema: {
            type: "object",
            properties: {
              id: { type: "number", required: true },
              slug: { type: "string", required: true },
              studyDefinition: {
                type: "object",
                required: true,
                nullable: true,
                properties: {},
                additionalProperties: true,
              },
            },
          } as const,
        },
      },
    },
    ({ req, params, body, res, send }) => {
      try {
        const paramId = params.id;
        const rawBody = (body || {}) as Record<string, unknown>;
        const reqUser = req.user;
        if (process.env["NODE_ENV"] === "production" && !reqUser) {
          res.status(401).json({ error: "Authentication required" });
          return;
        }
        const job = db.getJob(paramId);
        if (!job) {
          res.status(404).json({ error: "Job not found" });
          return;
        }
        if (
          !assertComputeJobAccess(req, res, undefined, {
            allowInTest: false,
            ownerId: job.user_id,
            allowWhenUnowned: true,
          })
        ) {
          return;
        }
        const meta = job.metadata ? (JSON.parse(job.metadata) as Record<string, unknown>) : {};
        const storedInstance = meta["studyInstance"] as Record<string, unknown> | undefined;
        const baseSlug = String(meta["templateSlug"] || "modelica-sundials-dae");
        const baseDef = resolveStudyTemplate(db, baseSlug) || BUILTIN_STUDY_DEFINITIONS[0]!;

        const customName = String(rawBody["name"] || `${job.name} Template`).trim();
        const rawSlug = slugifyStudyName(String(rawBody["slug"] || customName));
        const slug = `${rawSlug || "study-template"}-${job.id}`;
        const packageName = rawBody["packageName"]
          ? String(rawBody["packageName"])
          : (meta["packageName"] as string) || null;
        const packageVersion = rawBody["packageVersion"]
          ? String(rawBody["packageVersion"])
          : (meta["packageVersion"] as string) || "1.0.0";
        const stdFormat: StudyStandardFormat =
          (rawBody["standardFormat"] as StudyStandardFormat) ||
          (storedInstance?.["standardFormat"] as StudyStandardFormat) ||
          baseDef.standardFormat ||
          inferStudyStandard(baseDef);
        const ext = standardExtension(stdFormat);

        const savedInputs = (meta["inputs"] as Record<string, number | string | boolean>) || {};
        const updatedInputs = baseDef.inputs.map((inp) => ({
          ...inp,
          defaultValue: savedInputs[inp.key] !== undefined ? savedInputs[inp.key]! : inp.defaultValue,
        }));

        const customConfig: Record<string, unknown> = {
          ...baseDef,
          schemaVersion: "1.0.0",
          standardFormat: stdFormat,
          id: `custom.studies.${slug}`,
          slug,
          name: customName,
          version: packageVersion,
          sourceType: packageName ? "package" : "community",
          bundledInRelease: false,
          packageName,
          packageVersion: packageName ? packageVersion : null,
          targetModel: rawBody["targetModel"] ? String(rawBody["targetModel"]) : (meta["modelName"] as string) || null,
          targetArtifact: rawBody["targetArtifact"]
            ? String(rawBody["targetArtifact"])
            : (meta["targetArtifact"] as string) || (meta["modelName"] as string) || null,
          artifactPath: `studies/${slug}${ext}`,
          authorUsername: reqUser?.username || "community-engineer",
          description: String(
            rawBody["description"] ||
              `Saved study template from Job #${job.id} (${meta["modelName"] || job.name}) in ${stdFormat.toUpperCase()} standard format.`,
          ),
          inputs: updatedInputs,
          presets: [
            {
              id: `job-${job.id}-preset`,
              label: `Job #${job.id} Provenance Preset`,
              description: `Exact inputs & solver bindings from ${job.name}`,
              targetHint: (meta["executionTarget"] as StudyExecutionTarget) || "local-wasm",
              values: savedInputs,
            },
            ...baseDef.presets,
          ],
        };

        const templateId = db.createScriptTemplate(
          customName,
          slug,
          String(customConfig["description"]),
          baseDef.category,
          baseDef.icon,
          customConfig,
        );
        const resolved = resolveStudyTemplate(db, slug);

        send(201, {
          id: templateId,
          slug,
          studyDefinition: (resolved ?? null) as unknown as Record<string, unknown> | null,
        });
      } catch (error) {
        logger.error("Error saving job as study template", { error });
        res.status(500).json({ error: "Failed to save job as study template" });
      }
    },
  );

  // ── 7d. Download / Inspect Job's Concrete Study Instance Artifact (.sedml, .ssv, .dakota) ──
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/jobs",
      path: "/:id/study-instance",
      summary: "Get or download a job's concrete study instance artifact",
      tags: ["jobs"],
      security: AUTH_SECURITY,
      middleware: [optionalAuth],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      query: {
        type: "object",
        properties: {
          download: { type: "string" },
          raw: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Job study instance artifact",
          schema: {
            type: "object",
            properties: {
              studyInstance: { type: "object", required: true, properties: {}, additionalProperties: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, query, res, send }) => {
      try {
        const paramId = params.id;
        const job = db.getJob(paramId);
        if (
          !job ||
          !isComputeJobAuthorized(req, undefined, {
            allowInTest: false,
            ownerId: job.user_id,
            allowWhenUnowned: true,
          })
        ) {
          res.status(404).json({ error: "Job not found" });
          return;
        }
        const meta = job.metadata ? (JSON.parse(job.metadata) as Record<string, unknown>) : {};
        let studyInstance = meta["studyInstance"] as StudyInstanceArtifact | undefined;
        if (!studyInstance) {
          const tplSlug = String(meta["templateSlug"] || "modelica-sundials-dae");
          const studyDef = resolveStudyTemplate(db, tplSlug) || BUILTIN_STUDY_DEFINITIONS[0]!;
          const model = resolveCompatibleModelForStudy(db, studyDef, meta["modelName"]);
          studyInstance = synthesizeStudyInstanceArtifact({
            study: studyDef,
            model,
            req: {
              templateIdOrSlug: studyDef.slug,
              modelName: String(meta["modelName"] || job.name),
              computeProfile: job.compute_profile || "standard",
            },
          });
        }

        if (query.download === "1" || query.raw === "1") {
          res.setHeader("Content-Type", studyInstance.mimeType || "text/plain; charset=utf-8");
          res.setHeader(
            "Content-Disposition",
            `attachment; filename="${sanitizeDispositionName(studyInstance.filename)}"`,
          );
          res.send(studyInstance.sourceContent);
          return;
        }

        send(200, { studyInstance: studyInstance as unknown as Record<string, unknown> });
      } catch (error) {
        logger.error("Error fetching job study instance", { error });
        res.status(500).json({ error: "Failed to fetch job study instance" });
      }
    },
  );

  // ── 8. Single Job / Study Run Inspector Detail ──
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/jobs",
      path: "/:id",
      summary: "Get detailed study or compute job record, steps, and results",
      tags: ["jobs"],
      security: AUTH_SECURITY,
      middleware: [optionalAuth],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Job detail, pipeline steps, and study results",
          schema: {
            type: "object",
            properties: {
              job: { type: "object", required: true, properties: {}, additionalProperties: true },
              steps: {
                type: "array",
                required: true,
                items: { type: "object", properties: {}, additionalProperties: true },
              },
              studyResults: { type: "object", properties: {}, additionalProperties: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      try {
        const paramId = params.id;
        const job = db.getJob(paramId);
        if (job) {
          if (
            !isComputeJobAuthorized(req, undefined, {
              allowInTest: false,
              ownerId: job.user_id,
              allowWhenUnowned: true,
            })
          ) {
            res.status(404).json({ error: "Job not found" });
            return;
          }
          let steps = db.getJobSteps(job.id);
          let studyResults: StudyRunResultsPayload | undefined;

          try {
            if (job.metadata) {
              const meta = JSON.parse(job.metadata) as Record<string, unknown>;
              if (meta["studyResults"] && typeof meta["studyResults"] === "object") {
                studyResults = meta["studyResults"] as StudyRunResultsPayload;
              } else if (typeof meta["resultsJsonPath"] === "string" && fs.existsSync(meta["resultsJsonPath"])) {
                studyResults = JSON.parse(fs.readFileSync(meta["resultsJsonPath"], "utf-8")) as StudyRunResultsPayload;
              } else {
                // Synthesize rich studyResults on-the-fly for any job so the Study Run Inspector always has charts & KPIs
                const tplSlug = String(meta["templateSlug"] || "modelica-sundials-dae");
                const studyDef = resolveStudyTemplate(db, tplSlug) || BUILTIN_STUDY_DEFINITIONS[0]!;
                const model = resolveCompatibleModelForStudy(db, studyDef, meta["modelName"]);
                const fallbackReq: StudyRunRequest = {
                  templateIdOrSlug: studyDef.slug,
                  modelName: String(meta["modelName"] || meta["geometry"] || job.name),
                  modelCode: (meta["modelCode"] as string | undefined) || model.code,
                  computeProfile: job.compute_profile || "standard",
                  inputs: (meta["inputs"] as Record<string, string | number | boolean> | undefined) || undefined,
                  parameterBindings: (meta["parameterBindings"] as StudyParameterBinding[] | undefined) || undefined,
                };
                studyResults = computeStudyResultsPayload(studyDef, fallbackReq, model);
                const synthesizedInst = synthesizeStudyInstanceArtifact({
                  study: studyDef,
                  model,
                  req: fallbackReq,
                });
                studyResults.standardFormat = synthesizedInst.standardFormat;
                studyResults.studyInstance = synthesizedInst;

                if (steps.length === 0) {
                  steps = studyDef.execution.pipelineSteps.map((sName, idx) => ({
                    id: idx + 1,
                    job_id: job.id,
                    name: sName,
                    status:
                      job.status === "FAILED" && idx === studyDef.execution.pipelineSteps.length - 1
                        ? "FAILED"
                        : "SUCCESS",
                    started_at: job.started_at,
                    completed_at: job.completed_at,
                  }));
                }
              }
              if (studyResults && !studyResults.studyInstance) {
                const tplSlug = String(meta["templateSlug"] || studyResults.templateSlug || "modelica-sundials-dae");
                const studyDef = resolveStudyTemplate(db, tplSlug) || BUILTIN_STUDY_DEFINITIONS[0]!;
                const model = resolveCompatibleModelForStudy(db, studyDef, meta["modelName"]);
                const synthesizedInst = synthesizeStudyInstanceArtifact({
                  study: studyDef,
                  model,
                  req: {
                    templateIdOrSlug: studyDef.slug,
                    modelName: studyResults.modelName || job.name,
                    computeProfile: studyResults.computeProfile || "standard",
                  },
                });
                studyResults.standardFormat = synthesizedInst.standardFormat;
                studyResults.studyInstance = synthesizedInst;
              }
            }
          } catch {
            // Synthesis of standardFormat study instance is best-effort
          }

          send(200, {
            job: job as unknown as Record<string, unknown>,
            steps: steps as unknown as Array<Record<string, unknown>>,
            ...(studyResults !== undefined ? { studyResults: studyResults as unknown as Record<string, unknown> } : {}),
          });
          return;
        }

        const cloudJob = getActiveCloudJob(paramId);
        if (cloudJob) {
          if (
            !isComputeJobAuthorized(req, undefined, {
              allowInTest: false,
              ownerId: cloudJob.userId,
              allowWhenUnowned: true,
            })
          ) {
            res.status(404).json({ error: "Job not found" });
            return;
          }
          const studyDef =
            BUILTIN_STUDY_DEFINITIONS.find((b) => b.slug.includes(cloudJob.domain)) || BUILTIN_STUDY_DEFINITIONS[0]!;
          const model = resolveCompatibleModelForStudy(db, studyDef);
          const studyResults = computeStudyResultsPayload(
            studyDef,
            {
              templateIdOrSlug: studyDef.slug,
              modelName: cloudJob.name,
              modelCode: model.code,
              computeProfile: cloudJob.profile,
            },
            model,
          );
          send(200, {
            job: {
              id: cloudJob.dbJobId ?? cloudJob.jobId,
              name: cloudJob.name,
              status: cloudJob.status.toUpperCase(),
              type: cloudJob.domain.toUpperCase(),
              started_at: new Date(cloudJob.startTime).toISOString(),
              completed_at: cloudJob.endTime ? new Date(cloudJob.endTime).toISOString() : null,
              metadata: JSON.stringify({ profile: cloudJob.profile, domain: cloudJob.domain, studyResults }),
            },
            steps: studyDef.execution.pipelineSteps.map((sName, idx) => ({
              id: idx + 1,
              job_id: cloudJob.dbJobId ?? 0,
              name: sName,
              status: cloudJob.status === "completed" ? "SUCCESS" : "RUNNING",
              started_at: new Date(cloudJob.startTime).toISOString(),
              completed_at: cloudJob.endTime ? new Date(cloudJob.endTime).toISOString() : null,
            })),
            studyResults: studyResults as unknown as Record<string, unknown>,
          });
          return;
        }

        res.status(404).json({ error: "Job not found" });
      } catch (error) {
        logger.error("Error fetching job details", { error });
        res.status(500).json({ error: "Failed to fetch job details" });
      }
    },
  );

  router.get("/:id/logs", requireAuth, (req, res) => {
    try {
      const paramId = req.params["id"] as string;
      const job = db.getJob(paramId);

      const cloudJob = getActiveCloudJob(paramId);
      if (cloudJob) {
        if (
          !assertComputeJobAccess(req, res, undefined, {
            allowInTest: false,
            ownerId: cloudJob.userId,
            allowWhenUnowned: true,
          })
        ) {
          return;
        }
        if (cloudJob.logs?.length) {
          return res.send(cloudJob.logs.join("\n"));
        }
      }

      if (!job) return res.status(404).json({ error: "Logs not found" });
      if (
        !assertComputeJobAccess(req, res, undefined, {
          allowInTest: false,
          ownerId: job.user_id,
          allowWhenUnowned: true,
        })
      ) {
        return;
      }

      if (job.metadata) {
        try {
          const metadata = JSON.parse(job.metadata) as JobArtifactMetadata;
          if (metadata.jobId) {
            const cJob = getActiveCloudJob(metadata.jobId);
            if (cJob && cJob.logs?.length) {
              return res.send(cJob.logs.join("\n"));
            }
          }
          if (metadata.logPath && fs.existsSync(metadata.logPath)) {
            return res.sendFile(metadata.logPath);
          }
          if (metadata.resultDir) {
            const candidates = [
              path.join(metadata.resultDir, "study.log"),
              path.join(metadata.resultDir, "output.log"),
              path.join(metadata.resultDir, "simulate.log"),
              path.join(metadata.resultDir, "run.log"),
            ];
            for (const logPath of candidates) {
              if (fs.existsSync(logPath)) {
                return res.sendFile(logPath);
              }
            }
          }
        } catch {
          // Fall back to DB log text if metadata JSON or disk log is unavailable
        }
      }

      return res.send(
        `[Study Run #${job.id}] Status: ${job.status}\nName: ${job.name}\nCategory: ${job.type}\nStarted: ${job.started_at || "N/A"}\nCompleted: ${job.completed_at || "N/A"}`,
      );
    } catch (error) {
      logger.error("Error fetching logs", { error });
      res.status(500).json({ error: "Failed to fetch logs" });
    }
  });

  router.get("/:id/stream", requireAuth, (req, res) => {
    try {
      const paramId = req.params["id"] as string;
      const job = db.getJob(paramId);
      const cloudJob = !job ? getActiveCloudJob(paramId) : undefined;

      if (!job && !cloudJob) {
        return res.status(404).end();
      }
      if (
        job &&
        !isComputeJobAuthorized(req, undefined, {
          allowInTest: false,
          ownerId: job.user_id,
          allowWhenUnowned: true,
        })
      ) {
        return res.status(403).end();
      }
      if (
        cloudJob &&
        !isComputeJobAuthorized(req, undefined, {
          allowInTest: false,
          ownerId: cloudJob.userId,
          allowWhenUnowned: true,
        })
      ) {
        return res.status(403).end();
      }

      if (cloudJob) {
        const isTerminal =
          cloudJob.status === "completed" || cloudJob.status === "failed" || cloudJob.status === "cancelled";
        if (!isTerminal && cloudJob.subscribers.length >= MAX_SSE_SUBSCRIBERS_PER_JOB) {
          return res.status(429).json({ error: "Too many active event stream subscribers for this job" });
        }

        res.setHeader("Content-Type", "text/event-stream");
        res.setHeader("Cache-Control", "no-cache");
        res.setHeader("Connection", "keep-alive");
        res.flushHeaders?.();

        res.write(
          `event: status\ndata: ${JSON.stringify({
            job: {
              id: cloudJob.jobId,
              name: cloudJob.name,
              status: cloudJob.status.toUpperCase(),
              type: cloudJob.domain.toUpperCase(),
            },
            steps: [],
          })}\n\n`,
        );

        for (const line of cloudJob.logs) {
          res.write(`event: log\ndata: ${JSON.stringify(line + "\n")}\n\n`);
        }

        if (isTerminal) {
          res.write(`event: complete\ndata: ${cloudJob.status.toUpperCase()}\n\n`);
          res.end();
          return;
        }

        let cleanedUp = false;
        const cleanup = () => {
          if (cleanedUp) return;
          cleanedUp = true;
          clearInterval(heartbeat);
          const idx = cloudJob.subscribers.indexOf(listener);
          if (idx !== -1) cloudJob.subscribers.splice(idx, 1);
        };

        const listener = (event: { type: string; data: unknown }) => {
          if (res.writableEnded || res.destroyed) {
            cleanup();
            return;
          }
          if (event.type === "log") {
            res.write(`event: log\ndata: ${JSON.stringify(String(event.data) + "\n")}\n\n`);
          } else if (event.type === "status") {
            const st = (event.data as { status?: string | undefined } | null | undefined)?.status || cloudJob.status;
            res.write(
              `event: status\ndata: ${JSON.stringify({
                job: {
                  id: cloudJob.jobId,
                  name: cloudJob.name,
                  status: String(st).toUpperCase(),
                },
                steps: [],
              })}\n\n`,
            );
            if (st === "completed" || st === "failed" || st === "cancelled") {
              res.write(`event: complete\ndata: ${String(st).toUpperCase()}\n\n`);
              cleanup();
              res.end();
            }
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

        cloudJob.subscribers.push(listener);
        req.on("close", cleanup);
        return;
      }

      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Connection", "keep-alive");
      res.flushHeaders?.();

      const jobId = job!.id;
      const sendStatusUpdate = () => {
        const updatedJob = db.getJob(jobId);
        const steps = db.getJobSteps(jobId);
        res.write(`event: status\ndata: ${JSON.stringify({ job: updatedJob, steps })}\n\n`);
      };

      sendStatusUpdate();

      const isJobTerminal = job!.status === "SUCCESS" || job!.status === "FAILED" || job!.status === "CANCELLED";
      if (isJobTerminal) {
        res.write(`event: complete\ndata: ${job!.status}\n\n`);
        res.end();
        return;
      }

      let resultDir: string | undefined;
      try {
        if (job!.metadata) {
          const meta = JSON.parse(job!.metadata) as JobArtifactMetadata;
          resultDir = meta.resultDir;
        }
      } catch {
        // Ignore malformed job metadata JSON
      }

      let logPath = resultDir ? path.join(resultDir, "study.log") : undefined;
      if (resultDir && (!logPath || !fs.existsSync(logPath))) {
        const outLog = path.join(resultDir, "output.log");
        const altSimLog = path.join(resultDir, "simulate.log");
        if (fs.existsSync(outLog)) logPath = outLog;
        else if (fs.existsSync(altSimLog)) logPath = altSimLog;
      }

      let bytesRead = 0;
      let isReadingLog = false;
      const sendNewLogs = () => {
        if (isReadingLog || !logPath || !fs.existsSync(logPath)) return;
        const stats = fs.statSync(logPath);
        if (stats.size > bytesRead) {
          const targetEnd = stats.size;
          isReadingLog = true;
          const stream = fs.createReadStream(logPath, { start: bytesRead, end: targetEnd - 1 });
          stream.on("data", (chunk) => {
            if (!res.writableEnded && !res.destroyed) {
              res.write(`event: log\ndata: ${JSON.stringify(chunk.toString())}\n\n`);
            }
          });
          stream.on("end", () => {
            bytesRead = targetEnd;
            isReadingLog = false;
          });
          stream.on("error", () => {
            isReadingLog = false;
          });
        }
      };

      sendNewLogs();

      const cleanupTimers = () => {
        clearInterval(intervalId);
        clearInterval(heartbeatId);
      };

      const heartbeatId = setInterval(() => {
        if (res.writableEnded || res.destroyed) {
          cleanupTimers();
          return;
        }
        try {
          res.write(": keepalive\n\n");
        } catch {
          cleanupTimers();
        }
      }, 25_000);
      heartbeatId.unref?.();

      const intervalId = setInterval(() => {
        if (res.writableEnded || res.destroyed) {
          cleanupTimers();
          return;
        }
        sendNewLogs();
        sendStatusUpdate();

        const currentJob = db.getJob(jobId);
        if (
          currentJob &&
          (currentJob.status === "SUCCESS" || currentJob.status === "FAILED" || currentJob.status === "CANCELLED")
        ) {
          cleanupTimers();
          if (!res.writableEnded && !res.destroyed) {
            res.write(`event: complete\ndata: ${currentJob.status}\n\n`);
            res.end();
          }
        }
      }, 1000);
      intervalId.unref?.();

      req.on("close", cleanupTimers);
      res.on("close", cleanupTimers);
    } catch (error) {
      logger.error("Error in stream", { error });
      if (!res.headersSent) {
        res.status(500).end();
      } else if (!res.writableEnded) {
        res.end();
      }
    }
    return;
  });

  router.get("/:id/result", optionalAuth, (req, res) => {
    try {
      const paramId = req.params["id"] as string;
      const job = db.getJob(paramId);
      if (
        job &&
        !assertComputeJobAccess(req, res, undefined, {
          allowInTest: true,
          ownerId: job.user_id,
          allowWhenUnowned: true,
        })
      ) {
        return;
      }

      const cloudJob = getActiveCloudJob(paramId);
      if (
        cloudJob &&
        !assertComputeJobAccess(req, res, undefined, {
          allowInTest: true,
          ownerId: cloudJob.userId,
          allowWhenUnowned: true,
        })
      ) {
        return;
      }
      if (cloudJob?.resultPath && fs.existsSync(cloudJob.resultPath)) {
        const safeName = sanitizeDispositionName(cloudJob.name);
        const ext = path.extname(cloudJob.resultPath).toLowerCase();
        if (ext === ".csv") {
          res.setHeader("Content-Type", "text/csv");
          res.setHeader("Content-Disposition", `attachment; filename="${safeName}_res.csv"`);
        } else {
          res.setHeader("Content-Type", "application/octet-stream");
          res.setHeader(
            "Content-Disposition",
            `attachment; filename="${safeName}_result${sanitizeDispositionName(ext)}"`,
          );
        }
        return fs.createReadStream(cloudJob.resultPath).pipe(res);
      }

      if (job?.metadata) {
        try {
          const metadata = JSON.parse(job.metadata) as JobArtifactMetadata;
          if (metadata.jobId) {
            const cJob = getActiveCloudJob(metadata.jobId);
            if (cJob?.resultPath && fs.existsSync(cJob.resultPath)) {
              return fs.createReadStream(cJob.resultPath).pipe(res);
            }
          }
          if (metadata.resultDir) {
            const candidates = [
              path.join(metadata.resultDir, "result.csv"),
              path.join(metadata.resultDir, "results.csv"),
              path.join(metadata.resultDir, "study_results.json"),
              path.join(metadata.resultDir, "results.vtu"),
              path.join(metadata.resultDir, "output.csv"),
            ];
            for (const cand of candidates) {
              if (fs.existsSync(cand)) {
                const ext = path.extname(cand).toLowerCase();
                res.setHeader("Content-Disposition", `attachment; filename="study_run_${job.id}${ext}"`);
                return fs.createReadStream(cand).pipe(res);
              }
            }
          }
          if (metadata.studyResults) {
            res.setHeader("Content-Type", "application/json");
            res.setHeader("Content-Disposition", `attachment; filename="study_run_${job.id}_results.json"`);
            return res.send(JSON.stringify(metadata.studyResults, null, 2));
          }
        } catch {
          // Fall through to 404 when job metadata JSON is malformed
        }
      }

      res.status(404).json({ error: "Results not available for this job" });
    } catch (error) {
      logger.error("Error streaming job result", { error });
      res.status(500).json({ error: "Failed to download result" });
    }
    return;
  });

  return router;
}
