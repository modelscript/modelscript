// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Live Training Runs Telemetry Router (`/api/v1/runs`).
 */

import { generatePyTorchSlurmRecipeExport } from "@modelscript/ml";
import { DEFAULT_DYNAMIC_M_CONFIG, validateSlmTrainingRecipe, type SlmTrainingRecipeV1 } from "@modelscript/runtime";
import type { Request, Response, Router } from "express";
import { Router as createRouter } from "express";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LibraryDatabase } from "../../database.js";
import type {
  LivingRecipeTriggerKind,
  ModelRegistryKind,
  ModelRegistryRow,
  TrainingRunBackend,
  TrainingRunRow,
  TrainingRunStatus,
} from "../../database/repositories/models-and-runs.js";
import { JWT_SECRET, optionalAuth, requireAuth } from "../../middleware/auth-middleware.js";
import { registerTypedRoute } from "../../middleware/typed-route.js";
import { checkLivingRecipeTriggers } from "../../services/chat-harvest-pipeline.js";
import { computeShardPlan, getDomainSweepTemplate } from "../../services/hpc/domain-sweep-templates.js";
import { buildK8sIndexedJobManifest } from "../../services/hpc/drivers/k8s-indexed-job-driver.js";
import { generatePbsScript } from "../../services/hpc/drivers/pbs-driver.js";
import type { HpcJobSpec } from "../../services/hpc/hpc-types.js";
import {
  getRlvrTelemetryHistory,
  loadRunCheckpointBundle,
  publishRlvrTelemetry,
  saveRunCheckpointBundle,
  subscribeRlvrTelemetry,
  type RlvrTelemetryEvent,
  type RlvrTelemetryStatus,
} from "../../services/hpc/rlvr-telemetry-store.js";
import { generateSbatchScript } from "../../services/hpc/sbatch-generator.js";
import {
  resolveTrainingOrchestratorFromEnv,
  verifyTrainingCallbackSignature,
  type TrainingRunOrchestrator,
} from "../../services/training-orchestrator.js";
import { publicErrorMessage } from "../../util/http-error.js";
import {
  mapModelRegistryRow,
  mapTrainingRunMetricRow,
  mapTrainingRunRow,
  optionalFiniteNumber,
  optionalNonNegInt,
  parseJsonSafe,
  TRAINING_RUN_METRIC_SCHEMA,
  TRAINING_RUN_SCHEMA,
  VALID_BACKENDS,
  VALID_MODEL_KINDS,
  VALID_RUN_STATUSES,
  VALID_STATUS_TRANSITIONS,
} from "./attestation-helpers.js";

function isAdminUser(req: Request): boolean {
  return Boolean(
    req.user && (req.user.role === "admin" || req.user.accountType === "admin" || req.user.account_type === "admin"),
  );
}

const TRAINING_RUN_WITH_SPACE_SCHEMA = {
  ...TRAINING_RUN_SCHEMA,
  properties: {
    ...TRAINING_RUN_SCHEMA.properties,
    spaceId: { type: "string", required: true, nullable: true },
  },
} as const;

function serializeTrainingRun(row: TrainingRunRow) {
  return {
    ...mapTrainingRunRow(row),
    spaceId: row.space_id ?? null,
  };
}

type RlvrBurstScalingTier = "tier1-verifier-burst" | "tier2-headless-hpc";
type RlvrBurstScheduler = "slurm" | "pbs" | "kuberay" | "k8s-indexed" | "local";

const VALID_BURST_SCALING_TIERS = new Set<RlvrBurstScalingTier>(["tier1-verifier-burst", "tier2-headless-hpc"]);
const VALID_BURST_SCHEDULERS = new Set<RlvrBurstScheduler>(["slurm", "pbs", "kuberay", "k8s-indexed", "local"]);

function validateCandidateSlmRecipe(
  candidateRecipe: unknown,
): { ok: true; recipe: SlmTrainingRecipeV1; bodyObj: Record<string, unknown> } | { ok: false; errors: string[] } {
  if (!candidateRecipe || typeof candidateRecipe !== "object" || Array.isArray(candidateRecipe)) {
    return {
      ok: false,
      errors: ["Request body must be a JSON object matching SlmTrainingRecipeV1."],
    };
  }

  const bodyObj = candidateRecipe as Record<string, unknown>;
  const rawModel = bodyObj["model"];
  if (!rawModel || typeof rawModel !== "object" || Array.isArray(rawModel)) {
    const preErrors: string[] = [];
    if (bodyObj["schema"] !== "modelscript.slm-recipe.v1") {
      preErrors.push(`Unsupported recipe schema '${String(bodyObj["schema"])}'; expected 'modelscript.slm-recipe.v1'.`);
    }
    if (typeof bodyObj["id"] !== "string" || bodyObj["id"].trim().length === 0) {
      preErrors.push("Recipe 'id' must be a non-empty string.");
    }
    if (typeof bodyObj["name"] !== "string" || bodyObj["name"].trim().length === 0) {
      preErrors.push("Recipe 'name' must be a non-empty string.");
    }
    preErrors.push("Recipe 'model' must be an object with mode 'nano-scratch' or 'qlora-base'.");
    return { ok: false, errors: preErrors };
  }

  const modelMode = (rawModel as Record<string, unknown>)["mode"];
  if (modelMode !== "nano-scratch" && modelMode !== "qlora-base") {
    return {
      ok: false,
      errors: [`Unsupported model.mode '${String(modelMode)}'; expected 'nano-scratch' or 'qlora-base'.`],
    };
  }

  const recipe = candidateRecipe as SlmTrainingRecipeV1;
  const validation = validateSlmTrainingRecipe(recipe);
  if (!validation.valid) {
    return { ok: false, errors: validation.errors };
  }

  return { ok: true, recipe, bodyObj };
}

export interface TrainingRunsRouterOptions {
  orchestrator?: TrainingRunOrchestrator | undefined;
}

export function runsRouter(database: LibraryDatabase, options: TrainingRunsRouterOptions = {}): Router {
  const router = createRouter();

  /**
   * POST /api/v1/runs
   * Creates a new training run record (`run_uid`).
   */
  router.post("/", requireAuth, (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const recipeName =
        typeof body["recipeName"] === "string"
          ? body["recipeName"].trim()
          : typeof body["recipe_name"] === "string"
            ? body["recipe_name"].trim()
            : "";
      if (!recipeName) {
        return res.status(400).json({ error: "recipeName is required." });
      }

      const recipeVersionRaw = body["recipeVersion"] ?? body["recipe_version"];
      const recipeVersion =
        typeof recipeVersionRaw === "string" && recipeVersionRaw.trim() ? recipeVersionRaw.trim() : "0.1.0";

      const backendRaw = typeof body["backend"] === "string" ? body["backend"].trim().toLowerCase() : "";
      if (!VALID_BACKENDS.has(backendRaw as TrainingRunBackend)) {
        return res.status(400).json({ error: "backend must be one of: webgpu, pytorch, slurm." });
      }
      const backend = backendRaw as TrainingRunBackend;

      const statusRaw = typeof body["status"] === "string" ? body["status"].trim().toLowerCase() : "queued";
      if (!VALID_RUN_STATUSES.has(statusRaw as TrainingRunStatus)) {
        return res.status(400).json({
          error: "status must be one of: queued, running, paused, completed, failed, cancelled.",
        });
      }
      const status = statusRaw as TrainingRunStatus;

      const runUidRaw = body["runUid"] ?? body["run_uid"];
      const runUid =
        typeof runUidRaw === "string" && runUidRaw.trim()
          ? runUidRaw.trim()
          : `run_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;

      const modelNameRaw = body["modelName"] ?? body["model_name"];
      const modelName = typeof modelNameRaw === "string" && modelNameRaw.trim() ? modelNameRaw.trim() : null;

      const spaceIdRaw = body["spaceId"] ?? body["space_id"];
      const spaceId = typeof spaceIdRaw === "string" && spaceIdRaw.trim() ? spaceIdRaw.trim() : null;

      const hyperparams =
        body["hyperparams"] && typeof body["hyperparams"] === "object" && !Array.isArray(body["hyperparams"])
          ? (body["hyperparams"] as Record<string, unknown>)
          : {};

      const shardIdsRaw = body["shardIds"] ?? body["shard_ids"];
      const shardIds = Array.isArray(shardIdsRaw) ? shardIdsRaw.map((s) => String(s)) : [];

      const slurmJobIdRaw = body["slurmJobId"] ?? body["slurm_job_id"];
      const slurmJobId = typeof slurmJobIdRaw === "string" && slurmJobIdRaw.trim() ? slurmJobIdRaw.trim() : null;

      const latestCheckpointKeyRaw = body["latestCheckpointKey"] ?? body["latest_checkpoint_key"];
      const latestCheckpointKey =
        typeof latestCheckpointKeyRaw === "string" && latestCheckpointKeyRaw.trim()
          ? latestCheckpointKeyRaw.trim()
          : null;

      const evalReportRaw = body["evalReport"] ?? body["eval_report"];
      const evalReportJson = evalReportRaw && typeof evalReportRaw === "object" ? JSON.stringify(evalReportRaw) : null;

      const nowIso = new Date().toISOString();
      const startedAt = status === "running" ? nowIso : null;
      const finishedAt = status === "completed" || status === "failed" || status === "cancelled" ? nowIso : null;

      const existing = database.modelsAndRuns.getTrainingRunByUid(runUid);
      if (existing) {
        return res.status(409).json({ error: `Training run '${runUid}' already exists.` });
      }

      const inserted = database.modelsAndRuns.createTrainingRun({
        runUid,
        spaceId,
        recipeName,
        recipeVersion,
        modelName,
        backend,
        status,
        hyperparamsJson: JSON.stringify(hyperparams),
        shardIdsJson: JSON.stringify(shardIds),
        slurmJobId,
        latestCheckpointKey,
        evalReportJson,
        startedAt,
        finishedAt,
        createdBy: req.user?.id ?? null,
      });

      return res.status(201).json({ run: serializeTrainingRun(inserted) });
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to create training run") });
    }
  });

  /**
   * GET /api/v1/runs
   * Lists training runs filtered by optional `status`, `recipeName`, `backend`.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/runs",
      path: "/",
      summary: "List Dynamic-m training runs",
      tags: ["runs"],
      middleware: [optionalAuth],
      query: {
        type: "object",
        properties: {
          spaceId: { type: "string", description: "Filter by Space ID." },
          space_id: { type: "string", description: "Snake-case alias for spaceId." },
          status: {
            type: "string",
            description: "Filter by run status (queued, running, paused, completed, failed, cancelled).",
          },
          recipeName: { type: "string", description: "Filter by training recipe name." },
          recipe_name: { type: "string", description: "Snake-case alias for recipeName." },
          backend: { type: "string", description: "Filter by execution backend (webgpu, pytorch, slurm)." },
          limit: { type: "number", description: "Maximum number of runs to return (1-500)." },
          offset: { type: "number", description: "Pagination offset." },
        },
      } as const,
      responses: {
        200: {
          description: "List of training runs",
          schema: {
            type: "object",
            properties: {
              runs: { type: "array", required: true, items: TRAINING_RUN_WITH_SPACE_SCHEMA },
              total: { type: "number", required: true },
            },
          } as const,
        },
      },
    },
    ({ query, res, send }) => {
      try {
        const spaceId =
          typeof query.spaceId === "string"
            ? query.spaceId.trim()
            : typeof query.space_id === "string"
              ? query.space_id.trim()
              : undefined;
        const status = typeof query.status === "string" ? query.status.trim().toLowerCase() : undefined;
        const recipeName =
          typeof query.recipeName === "string"
            ? query.recipeName.trim()
            : typeof query.recipe_name === "string"
              ? query.recipe_name.trim()
              : undefined;
        const backend = typeof query.backend === "string" ? query.backend.trim().toLowerCase() : undefined;

        const limitRaw = query.limit ?? 100;
        const offsetRaw = query.offset ?? 0;
        const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(500, Math.floor(limitRaw))) : 100;
        const offset = Number.isFinite(offsetRaw) ? Math.max(0, Math.floor(offsetRaw)) : 0;

        if (status && !VALID_RUN_STATUSES.has(status as TrainingRunStatus)) {
          res.status(400).json({ error: `Invalid status filter '${status}'.` });
          return;
        }
        if (backend && !VALID_BACKENDS.has(backend as TrainingRunBackend)) {
          res.status(400).json({ error: `Invalid backend filter '${backend}'.` });
          return;
        }

        const { rows, total } = database.modelsAndRuns.listTrainingRuns({
          spaceId: spaceId || undefined,
          status: status ? (status as TrainingRunStatus) : undefined,
          recipeName: recipeName || undefined,
          backend: backend ? (backend as TrainingRunBackend) : undefined,
          limit,
          offset,
        });

        send(200, {
          runs: rows.map(serializeTrainingRun),
          total,
        });
      } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to list training runs") });
      }
    },
  );

  /**
   * GET /api/v1/runs/living-triggers
   * Lists configured continuous "Living Recipe" triggers.
   */
  router.get("/living-triggers", optionalAuth, (req: Request, res: Response) => {
    try {
      const dialect = typeof req.query["dialect"] === "string" ? req.query["dialect"].trim().toLowerCase() : undefined;
      const rows = database.modelsAndRuns.listLivingRecipeTriggers(dialect || undefined);
      return res.json({ triggers: rows, total: rows.length });
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to list living recipe triggers") });
    }
  });

  /**
   * POST /api/v1/runs/living-triggers
   * Creates or updates a continuous "Living Recipe" trigger that spawns post-train runs when
   * verified chat fixes or RLHF consensus counts cross threshold.
   */
  router.post("/living-triggers", requireAuth, (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const recipeName = typeof body["recipeName"] === "string" ? body["recipeName"].trim() : "";
      const dialect =
        typeof body["dialect"] === "string" && body["dialect"].trim()
          ? body["dialect"].trim().toLowerCase()
          : "polyglot";
      const triggerKind: LivingRecipeTriggerKind =
        body["triggerKind"] === "campaign_complete" || body["triggerKind"] === "manual"
          ? body["triggerKind"]
          : "verified_pair_threshold";
      const thresholdCount = Math.max(1, Number(body["thresholdCount"] ?? 25) || 25);
      const targetBaseModel =
        typeof body["targetBaseModel"] === "string" && body["targetBaseModel"].trim()
          ? body["targetBaseModel"].trim()
          : "Qwen/Qwen2.5-Coder-1.5B";
      const targetBackend: TrainingRunBackend =
        body["targetBackend"] === "webgpu" || body["targetBackend"] === "slurm" ? body["targetBackend"] : "pytorch";
      const autoPromoteStaging = body["autoPromoteStaging"] !== false ? 1 : 0;

      if (!recipeName) {
        return res.status(400).json({ error: "recipeName is required." });
      }

      const trigger = database.modelsAndRuns.upsertLivingRecipeTrigger({
        recipeName,
        dialect,
        triggerKind,
        thresholdCount,
        targetBaseModel,
        targetBackend,
        autoPromoteStaging,
        createdBy: req.user!.id,
      });
      return res.status(201).json({ success: true, trigger });
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to save living recipe trigger") });
    }
  });

  /**
   * POST /api/v1/runs/living-triggers/evaluate
   * Evaluates enabled living triggers for a dialect and auto-spawns queued training runs for ready recipes.
   */
  router.post("/living-triggers/evaluate", requireAuth, (req: Request, res: Response) => {
    try {
      const dialect =
        typeof (req.body as { dialect?: unknown })?.dialect === "string"
          ? String((req.body as { dialect: string }).dialect)
              .trim()
              .toLowerCase()
          : "polyglot";
      const ready = checkLivingRecipeTriggers(database, dialect);
      const spawnedRuns: Array<{
        triggerId: number;
        runUid: string;
        recipeName: string;
        pendingVerifiedCount: number;
      }> = [];

      for (const item of ready) {
        const trig = database.modelsAndRuns.getLivingRecipeTriggerById(item.triggerId);
        if (!trig) continue;
        const runUid = `run_live_${crypto.randomBytes(8).toString("hex")}`;
        database.modelsAndRuns.spawnLivingTriggerRun({
          triggerId: trig.id,
          runUid,
          recipeName: trig.recipe_name,
          modelName: trig.target_base_model,
          backend: trig.target_backend,
          hyperparamsJson: JSON.stringify({
            triggeredByLivingRecipeId: trig.id,
            dialect: trig.dialect,
            pendingVerifiedCount: item.pendingVerifiedCount,
          }),
          createdBy: req.user!.id,
        });
        spawnedRuns.push({
          triggerId: trig.id,
          runUid,
          recipeName: trig.recipe_name,
          pendingVerifiedCount: item.pendingVerifiedCount,
        });
      }

      return res.json({ evaluatedDialect: dialect, readyCount: ready.length, spawnedRuns });
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to evaluate living recipe triggers") });
    }
  });

  /**
   * POST /api/v1/runs/slm-recipe/dispatch
   * Validates a `SlmTrainingRecipeV1` payload (raw or `{ recipe, submitSlurm? }` envelope),
   * builds a portable `torchrun` / Slurm dispatch script, records a `training_runs` row,
   * and optionally submits via `sbatch` when `submitSlurm === true` and
   * `MODELSCRIPT_SLURM_SUBMIT_ENABLED === "1"`.
   */
  router.post("/slm-recipe/dispatch", requireAuth, (req: Request, res: Response) => {
    try {
      const rawBody: unknown = req.body;
      if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
        return res.status(400).json({
          error: "Invalid SlmTrainingRecipeV1",
          errors: ["Request body must be a JSON object matching SlmTrainingRecipeV1."],
        });
      }

      const envelope = rawBody as Record<string, unknown>;
      const isWrapped = Object.prototype.hasOwnProperty.call(envelope, "recipe");
      const submitSlurm = isWrapped && envelope["submitSlurm"] === true;
      if (submitSlurm) {
        const isAdmin =
          (req.user?.role === "admin" || req.user?.accountType === "admin") &&
          (!req.tokenScopes || req.tokenScopes.includes("*") || req.tokenScopes.includes("admin"));
        if (!isAdmin) {
          return res.status(403).json({
            error: "Forbidden: Administrator privileges are required to submit Slurm jobs.",
          });
        }
      }
      const candidateRecipe: unknown = isWrapped ? envelope["recipe"] : rawBody;
      const recipeCheck = validateCandidateSlmRecipe(candidateRecipe);
      if (!recipeCheck.ok) {
        return res.status(400).json({
          error: "Invalid SlmTrainingRecipeV1",
          errors: recipeCheck.errors,
        });
      }
      const { recipe, bodyObj } = recipeCheck;

      const sanitizedId =
        recipe.id
          .trim()
          .replace(/[^a-zA-Z0-9_-]/g, "_")
          .replace(/^_+|_+$/g, "") || "slm-recipe";
      const command = `torchrun --nproc_per_node=1 -m modelscript_trainer.train_dynamic_m --slm-recipe slm-recipe.json --output-dir checkpoints/${sanitizedId}`;
      const slurmScript = [
        "#!/usr/bin/env bash",
        `#SBATCH --job-name=msx_${sanitizedId.slice(0, 48)}`,
        "#SBATCH --partition=gpu",
        "#SBATCH --gres=gpu:1",
        "#SBATCH --cpus-per-task=4",
        "#SBATCH --mem=32G",
        "#SBATCH --time=12:00:00",
        "#SBATCH --output=logs/%x-%j.out",
        "",
        "set -euo pipefail",
        `mkdir -p logs "checkpoints/${sanitizedId}"`,
        "",
        "cat <<'EOF' > slm-recipe.json",
        JSON.stringify(recipe, null, 2),
        "EOF",
        "",
        command,
        "",
      ].join("\n");

      let submissionMode: "script-only" | "sbatch-submitted" = "script-only";
      let slurmJobId: string | undefined;

      if (submitSlurm && process.env["MODELSCRIPT_SLURM_SUBMIT_ENABLED"] === "1") {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-slm-sbatch-"));
        try {
          const sbatchPath = path.join(tmpDir, "run.sbatch");
          fs.writeFileSync(sbatchPath, slurmScript, "utf8");
          const sbatchRes = spawnSync("sbatch", [sbatchPath], {
            cwd: tmpDir,
            encoding: "utf8",
            timeout: 15_000,
          });
          if (sbatchRes.error) {
            throw sbatchRes.error;
          }
          if (sbatchRes.status !== 0) {
            const detail = `${sbatchRes.stderr ?? ""}\n${sbatchRes.stdout ?? ""}`.trim();
            throw new Error(`sbatch exited with status ${String(sbatchRes.status)}${detail ? `: ${detail}` : ""}`);
          }
          const fullOut = `${sbatchRes.stdout ?? ""}\n${sbatchRes.stderr ?? ""}`;
          const jobMatch = fullOut.match(/Submitted batch job\s+(\d+)/i) ?? fullOut.match(/^\s*(\d+)(?:;[^\s]+)?\s*$/m);
          if (jobMatch?.[1]) {
            slurmJobId = jobMatch[1];
          }
          submissionMode = "sbatch-submitted";
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      }

      const runUid = `slm_${sanitizedId.slice(0, 32)}_${crypto.randomBytes(4).toString("hex")}`;
      const modelName = recipe.model.mode === "qlora-base" ? recipe.model.baseModelUri : recipe.id;
      const slmSpaceIdRaw = envelope["spaceId"] ?? envelope["space_id"] ?? bodyObj["spaceId"] ?? bodyObj["space_id"];
      const slmSpaceId = typeof slmSpaceIdRaw === "string" && slmSpaceIdRaw.trim() ? slmSpaceIdRaw.trim() : null;
      const dispatched = submissionMode === "sbatch-submitted";
      const slmRunStatus: TrainingRunStatus = dispatched ? "running" : "queued";
      database.modelsAndRuns.createSlmDispatchRun({
        runUid,
        spaceId: slmSpaceId,
        recipeName: recipe.name,
        modelName,
        status: slmRunStatus,
        slurmJobId: slurmJobId ?? null,
        hyperparamsJson: JSON.stringify({
          recipeId: recipe.id,
          slmRecipe: recipe,
          submissionMode,
          ...(slurmJobId !== undefined ? { slurmJobId } : {}),
        }),
        createdBy: req.user?.id ?? null,
      });

      return res.status(201).json({
        runUid,
        ...(slmSpaceId ? { spaceId: slmSpaceId } : {}),
        recipeId: recipe.id,
        status: slmRunStatus,
        backend: "slurm",
        submissionMode,
        dryRun: !dispatched,
        dispatched,
        ...(slurmJobId !== undefined ? { slurmJobId } : {}),
        command,
        slurmScript,
        recipe,
      });
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to dispatch SLM training recipe") });
    }
  });

  /**
   * POST /api/v1/runs/slm-recipe/burst-hpc
   * Dispatches a zero-Python harness-native RLVR training/verifier burst targeting
   * `rlvr-harness-train` across Slurm, PBS, KubeRay, K8s Indexed Jobs, or local burst runners.
   */
  router.post("/slm-recipe/burst-hpc", requireAuth, async (req: Request, res: Response) => {
    try {
      const rawBody: unknown = req.body;
      if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
        return res.status(400).json({ error: "Request body must be a JSON object." });
      }

      const body = rawBody as Record<string, unknown>;
      const scalingTierRaw = typeof body["scalingTier"] === "string" ? body["scalingTier"].trim() : "";
      if (!VALID_BURST_SCALING_TIERS.has(scalingTierRaw as RlvrBurstScalingTier)) {
        return res.status(400).json({
          error: "scalingTier must be one of: tier1-verifier-burst, tier2-headless-hpc.",
        });
      }
      const scalingTier = scalingTierRaw as RlvrBurstScalingTier;

      const schedulerRaw = typeof body["scheduler"] === "string" ? body["scheduler"].trim() : "";
      if (!VALID_BURST_SCHEDULERS.has(schedulerRaw as RlvrBurstScheduler)) {
        return res.status(400).json({
          error: "scheduler must be one of: slurm, pbs, kuberay, k8s-indexed, local.",
        });
      }
      const scheduler = schedulerRaw as RlvrBurstScheduler;

      const recipeCheck = validateCandidateSlmRecipe(body["recipe"]);
      if (!recipeCheck.ok) {
        return res.status(400).json({
          error: "Invalid SlmTrainingRecipeV1",
          errors: recipeCheck.errors,
        });
      }
      const { recipe, bodyObj } = recipeCheck;

      const defaultShards = scalingTier === "tier2-headless-hpc" ? 16 : 4;
      let numShards = defaultShards;
      if (body["numShards"] !== undefined) {
        const parsedShards = Number(body["numShards"]);
        if (!Number.isInteger(parsedShards) || parsedShards < 1 || parsedShards > 1024) {
          return res.status(400).json({ error: "numShards must be an integer between 1 and 1024." });
        }
        numShards = parsedShards;
      }

      const defaultGroupSize = recipe.rlvr?.groupSize ?? 8;
      let groupSize = defaultGroupSize;
      if (body["groupSize"] !== undefined) {
        const parsedGroup = Number(body["groupSize"]);
        if (!Number.isInteger(parsedGroup) || parsedGroup < 1 || parsedGroup > 64) {
          return res.status(400).json({ error: "groupSize must be an integer between 1 and 64." });
        }
        groupSize = parsedGroup;
      }

      const defaultGpusPerNode = scalingTier === "tier2-headless-hpc" ? 1 : 0;
      let gpusPerNode = defaultGpusPerNode;
      if (body["gpusPerNode"] !== undefined) {
        const parsedGpus = Number(body["gpusPerNode"]);
        if (!Number.isInteger(parsedGpus) || parsedGpus < 0 || parsedGpus > 16) {
          return res.status(400).json({ error: "gpusPerNode must be an integer between 0 and 16." });
        }
        gpusPerNode = parsedGpus;
      }

      const partition =
        typeof body["partition"] === "string" && body["partition"].trim().length > 0
          ? body["partition"].trim()
          : scalingTier === "tier2-headless-hpc"
            ? "gpu"
            : "highmem";

      const harnessConfig =
        body["harnessConfig"] && typeof body["harnessConfig"] === "object" && !Array.isArray(body["harnessConfig"])
          ? (body["harnessConfig"] as Record<string, unknown>)
          : {};

      const rawBundle = body["checkpointBundle"];
      let uploadedBundleObj: Record<string, unknown> | null = null;
      let checkpointRef: {
        present: boolean;
        sha256: string | null;
        adapterCount: number;
        bundleId: string | null;
      } = {
        present: false,
        sha256: null,
        adapterCount: 0,
        bundleId: null,
      };

      if (rawBundle !== undefined && rawBundle !== null) {
        if (typeof rawBundle !== "object" || Array.isArray(rawBundle)) {
          return res.status(400).json({ error: "checkpointBundle must be an object when provided." });
        }
        const bundleObj = rawBundle as Record<string, unknown>;
        uploadedBundleObj = bundleObj;
        const computedSha = crypto.createHash("sha256").update(JSON.stringify(bundleObj), "utf8").digest("hex");
        const sha256 =
          typeof bundleObj["sha256"] === "string" && bundleObj["sha256"].trim().length > 0
            ? bundleObj["sha256"].trim()
            : computedSha;
        let adapterCount = 0;
        if (typeof bundleObj["adapterCount"] === "number" && Number.isFinite(bundleObj["adapterCount"])) {
          adapterCount = Math.max(0, Math.floor(bundleObj["adapterCount"]));
        } else if (Array.isArray(bundleObj["adapters"])) {
          adapterCount = bundleObj["adapters"].length;
        } else if (
          bundleObj["adapters"] &&
          typeof bundleObj["adapters"] === "object" &&
          !Array.isArray(bundleObj["adapters"])
        ) {
          adapterCount = Object.keys(bundleObj["adapters"] as Record<string, unknown>).length;
        } else if (
          bundleObj["loraWeights"] &&
          typeof bundleObj["loraWeights"] === "object" &&
          !Array.isArray(bundleObj["loraWeights"])
        ) {
          adapterCount = Object.keys(bundleObj["loraWeights"] as Record<string, unknown>).length;
        }
        const bundleId =
          typeof bundleObj["bundleId"] === "string" && bundleObj["bundleId"].trim().length > 0
            ? bundleObj["bundleId"].trim()
            : typeof bundleObj["baseModelId"] === "string" && bundleObj["baseModelId"].trim().length > 0
              ? bundleObj["baseModelId"].trim()
              : typeof bundleObj["id"] === "string" && bundleObj["id"].trim().length > 0
                ? bundleObj["id"].trim()
                : null;
        checkpointRef = {
          present: true,
          sha256,
          adapterCount,
          bundleId,
        };
      }

      const sanitizedId =
        recipe.id
          .trim()
          .replace(/[^a-zA-Z0-9_-]/g, "_")
          .replace(/^_+|_+$/g, "") || "slm-recipe";
      const runSuffix = crypto.randomBytes(4).toString("hex");
      const runUid = `rlvr_${sanitizedId.slice(0, 28)}_${runSuffix}`;
      const initialJobId = `burst_${sanitizedId.slice(0, 24)}_${runSuffix}`;
      const templateId = "rlvr-harness-train";
      const template = getDomainSweepTemplate(templateId);
      const telemetryChannel = `/api/v1/runs/${encodeURIComponent(runUid)}/telemetry`;
      const checkpointDownloadUrl = `/api/v1/runs/${encodeURIComponent(runUid)}/checkpoint`;
      const shardPlan = computeShardPlan(numShards * groupSize, groupSize, numShards);
      const shardIds = shardPlan.shards.map((s) => `shard_${s.shardIndex}`);

      if (uploadedBundleObj) {
        const storedBundle = saveRunCheckpointBundle(runUid, uploadedBundleObj);
        if (!checkpointRef.sha256) {
          checkpointRef.sha256 = storedBundle.sha256;
        }
      }

      const hpcJobSpec: HpcJobSpec = {
        jobId: initialJobId,
        name: `msx_rlvr_${sanitizedId.slice(0, 32)}`,
        command: "msx-hpc-worker",
        args: [
          "rlvr-burst",
          "--template",
          templateId,
          "--run-uid",
          runUid,
          "--scaling-tier",
          scalingTier,
          "--group-size",
          String(groupSize),
          "--shard-index",
          "$SLURM_ARRAY_TASK_ID",
        ],
        workingDir: `work/${runUid}`,
        profileId: template?.recommendedProfile ?? "high-memory",
        resources: {
          nodes: scalingTier === "tier2-headless-hpc" ? Math.min(numShards, 8) : 1,
          tasksPerNode: 1,
          cpusPerTask: scalingTier === "tier2-headless-hpc" ? 16 : 8,
          memoryMb: scalingTier === "tier2-headless-hpc" ? 131072 : 32768,
          ...(gpusPerNode > 0 ? { gpus: gpusPerNode } : {}),
          partition,
          arrayRange: shardPlan.arrayRange,
          arrayThrottle: shardPlan.arrayThrottle,
          shardSize: shardPlan.shardSize,
          timeLimitMinutes: scalingTier === "tier2-headless-hpc" ? 480 : 60,
        },
        env: {
          MSX_RUN_UID: runUid,
          MSX_TEMPLATE_ID: templateId,
          MSX_SCALING_TIER: scalingTier,
          MSX_SCHEDULER: scheduler,
          MSX_ZERO_PYTHON: "1",
          MSX_TELEMETRY_CHANNEL: telemetryChannel,
          MSX_CHECKPOINT_DOWNLOAD_URL: checkpointDownloadUrl,
          ...(checkpointRef.sha256 ? { MSX_CHECKPOINT_SHA256: checkpointRef.sha256 } : {}),
        },
      };

      const dispatchPlan: Record<string, unknown> = {
        zeroPython: true,
        runtime: "wasm-webgpu-harness",
        templateId,
        runUid,
        jobId: initialJobId,
        scalingTier,
        scheduler,
        numShards,
        groupSize,
        partition,
        gpusPerNode,
        telemetryChannel,
        checkpointDownloadUrl,
        checkpointRef,
        harnessConfig,
        shardPlan: {
          totalShards: shardPlan.totalShards,
          shardSize: shardPlan.shardSize,
          arrayRange: shardPlan.arrayRange,
          arrayThrottle: shardPlan.arrayThrottle,
        },
        metrics: template?.metrics ?? [
          "meanReward",
          "passRate",
          "gate4PassRate",
          "meanTurns",
          "tokensPerSec",
          "klDivergence",
        ],
      };

      if (scheduler === "slurm") {
        dispatchPlan["sbatchPreview"] = generateSbatchScript(hpcJobSpec);
      } else if (scheduler === "pbs") {
        dispatchPlan["pbsPreview"] = generatePbsScript(hpcJobSpec);
      } else if (scheduler === "k8s-indexed") {
        const k8sManifest = buildK8sIndexedJobManifest(hpcJobSpec);
        dispatchPlan["k8sManifestSummary"] = {
          apiVersion: k8sManifest.apiVersion,
          kind: k8sManifest.kind,
          name: k8sManifest.metadata.name,
          namespace: k8sManifest.metadata.namespace,
          completionMode: k8sManifest.spec.completionMode,
          completions: k8sManifest.spec.completions,
          parallelism: k8sManifest.spec.parallelism,
          activeDeadlineSeconds: k8sManifest.spec.activeDeadlineSeconds,
          command: k8sManifest.spec.template.spec.containers[0]?.command ?? [],
        };
        dispatchPlan["k8sManifest"] = k8sManifest;
      } else if (scheduler === "kuberay") {
        dispatchPlan["rayJobSummary"] = {
          submissionId: initialJobId,
          entrypoint: [hpcJobSpec.command, ...hpcJobSpec.args].join(" "),
          numCpus: hpcJobSpec.resources.cpusPerTask ?? 8,
          numGpus: gpusPerNode,
        };
      } else {
        dispatchPlan["localCommand"] = [hpcJobSpec.command, ...hpcJobSpec.args].join(" ");
      }

      const modelName = recipe.model.mode === "qlora-base" ? recipe.model.baseModelUri : recipe.id;
      const slmSpaceIdRaw = body["spaceId"] ?? body["space_id"] ?? bodyObj["spaceId"] ?? bodyObj["space_id"];
      const slmSpaceId = typeof slmSpaceIdRaw === "string" && slmSpaceIdRaw.trim() ? slmSpaceIdRaw.trim() : null;

      const initialHyperparams: Record<string, unknown> = {
        recipeId: recipe.id,
        slmRecipe: recipe,
        templateId,
        scalingTier,
        scheduler,
        numShards,
        groupSize,
        partition,
        gpusPerNode,
        zeroPython: true,
        telemetryChannel,
        checkpointRef,
        harnessConfig,
      };

      const createdRun = database.modelsAndRuns.createTrainingRun({
        runUid,
        spaceId: slmSpaceId,
        recipeName: recipe.name,
        recipeVersion: "1.0.0",
        modelName,
        backend: "slurm",
        status: "queued",
        hyperparamsJson: JSON.stringify(initialHyperparams),
        shardIdsJson: JSON.stringify(shardIds),
        slurmJobId: initialJobId,
        latestCheckpointKey: checkpointRef.sha256,
        evalReportJson: null,
        startedAt: null,
        finishedAt: null,
        createdBy: req.user?.id ?? null,
      });

      const orchestrator = options.orchestrator ?? resolveTrainingOrchestratorFromEnv();
      const orchResult = await orchestrator.submit(createdRun, dispatchPlan);
      const effectiveJobId = orchResult.externalJobId || initialJobId;
      const effectiveStatus: TrainingRunStatus = orchResult.status;

      if (orchResult.externalJobId) {
        dispatchPlan["externalJobId"] = orchResult.externalJobId;
      }
      dispatchPlan["jobId"] = effectiveJobId;
      dispatchPlan["orchestrator"] = orchResult.orchestratorName;

      const updatedHyperparams: Record<string, unknown> = {
        ...initialHyperparams,
        ...(orchResult.externalJobId ? { externalJobId: orchResult.externalJobId } : {}),
        orchestrator: orchResult.orchestratorName,
      };
      database.db
        .prepare(`UPDATE training_runs SET hyperparams_json = ?, updated_at = datetime('now') WHERE id = ?`)
        .run(JSON.stringify(updatedHyperparams), createdRun.id);

      if (effectiveStatus !== "queued") {
        const nowIso = new Date().toISOString();
        database.modelsAndRuns.updateTrainingRunStatus({
          runId: createdRun.id,
          status: effectiveStatus,
          latestCheckpointKey: createdRun.latest_checkpoint_key,
          slurmJobId: effectiveJobId,
          evalReportJson: createdRun.eval_report_json,
          startedAt: nowIso,
          finishedAt: null,
        });
      }

      publishRlvrTelemetry({
        runUid,
        shardIndex: 0,
        step: 0,
        scalingTier,
        meanReward: 0,
        passRate: 0,
        gate4PassRate: 0,
        klDivergence: 0,
        tokensPerSec: 0,
        status: "queued",
      });

      return res.status(201).json({
        runUid,
        ...(slmSpaceId ? { spaceId: slmSpaceId } : {}),
        jobId: effectiveJobId,
        status: effectiveStatus,
        scalingTier,
        scheduler,
        templateId,
        telemetryChannel,
        checkpointDownloadUrl,
        checkpointRef,
        dispatchPlan,
        dryRun: orchResult.dryRun,
        dispatched: orchResult.dispatched,
        orchestrator: orchResult.orchestratorName,
      });
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to dispatch RLVR burst HPC job") });
    }
  });

  const VALID_TELEMETRY_STATUSES = new Set<RlvrTelemetryStatus>([
    "queued",
    "running",
    "completed",
    "failed",
    "cancelled",
  ]);

  /**
   * GET /api/v1/runs/:runUid/telemetry
   * Returns a JSON telemetry snapshot (`?format=json` or `Accept: application/json`)
   * or streams Server-Sent Events (`text/event-stream`), replaying buffered history first.
   */
  router.get("/:runUid/telemetry", optionalAuth, (req: Request, res: Response) => {
    try {
      const runUid = String(req.params["runUid"] ?? "").trim();
      if (!runUid) {
        return res.status(400).json({ error: "runUid is required." });
      }

      const formatParam = typeof req.query["format"] === "string" ? req.query["format"].trim().toLowerCase() : "";
      const acceptHeader = typeof req.headers["accept"] === "string" ? req.headers["accept"].toLowerCase() : "";
      const wantsJson =
        formatParam === "json" ||
        (acceptHeader.includes("application/json") && !acceptHeader.includes("text/event-stream"));

      const history = getRlvrTelemetryHistory(runUid);
      if (wantsJson) {
        const latest = history.length > 0 ? history[history.length - 1]! : null;
        return res.status(200).json({
          runUid,
          events: history,
          latest,
        });
      }

      res.status(200);
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Connection", "keep-alive");
      res.setHeader("X-Accel-Buffering", "no");
      res.flushHeaders?.();

      let closed = false;
      let lastSeq = 0;
      let unsubscribe: (() => void) | null = null;
      let heartbeat: NodeJS.Timeout | null = null;

      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (heartbeat) {
          clearInterval(heartbeat);
          heartbeat = null;
        }
        if (unsubscribe) {
          unsubscribe();
          unsubscribe = null;
        }
      };

      const endStream = () => {
        cleanup();
        if (!res.writableEnded && !res.destroyed) {
          try {
            res.end();
          } catch {
            // Ignore stream close errors
          }
        }
      };

      const writeEvent = (ev: RlvrTelemetryEvent): boolean => {
        if (closed || res.writableEnded || res.destroyed) return false;
        if (ev.seq <= lastSeq) return true;
        lastSeq = ev.seq;
        try {
          res.write(`data: ${JSON.stringify(ev)}\n\n`);
        } catch {
          cleanup();
          return false;
        }
        if (ev.status === "completed" || ev.status === "failed") {
          endStream();
        }
        return true;
      };

      unsubscribe = subscribeRlvrTelemetry(runUid, (ev) => {
        writeEvent(ev);
      });

      req.on("close", cleanup);
      res.on("close", cleanup);

      for (const ev of history) {
        if (!writeEvent(ev) || closed) {
          return;
        }
      }

      if (!closed) {
        heartbeat = setInterval(() => {
          if (closed || res.writableEnded || res.destroyed) {
            cleanup();
            return;
          }
          try {
            res.write(": keepalive\n\n");
          } catch {
            cleanup();
          }
        }, 15_000);
        heartbeat.unref?.();
      }
      return;
    } catch (err) {
      if (!res.headersSent) {
        return res.status(500).json({ error: publicErrorMessage(err, "Failed to stream run telemetry") });
      }
      return;
    }
  });

  /**
   * POST /api/v1/runs/:runUid/telemetry
   * Ingests live RLVR telemetry events and optional converged checkpoint bundles from HPC shards.
   */
  router.post("/:runUid/telemetry", requireAuth, (req: Request, res: Response) => {
    try {
      const runUid = String(req.params["runUid"] ?? "").trim();
      if (!runUid) {
        return res.status(400).json({ error: "runUid is required." });
      }

      const run = database.modelsAndRuns.getTrainingRunByUid(runUid);
      if (run && run.created_by !== null && run.created_by !== req.user!.id && !isAdminUser(req)) {
        return res.status(403).json({
          error: "Forbidden: only the run owner or an administrator can publish run telemetry.",
        });
      }

      const rawBody: unknown = req.body ?? {};
      if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
        return res.status(400).json({ error: "Telemetry payload must be a JSON object." });
      }
      const body = rawBody as Record<string, unknown>;

      const rawCheckpoint = body["convergedCheckpointBundle"] ?? body["checkpointBundle"];
      let savedCheckpoint: { sha256: string } | null = null;
      if (rawCheckpoint !== undefined && rawCheckpoint !== null) {
        if (typeof rawCheckpoint !== "object" || Array.isArray(rawCheckpoint)) {
          return res.status(400).json({ error: "convergedCheckpointBundle must be an object when provided." });
        }
        const stored = saveRunCheckpointBundle(runUid, rawCheckpoint as Record<string, unknown>);
        savedCheckpoint = { sha256: stored.sha256 };
      }

      const rawEventList = Array.isArray(body["events"])
        ? (body["events"] as unknown[])
        : body["event"] && typeof body["event"] === "object" && !Array.isArray(body["event"])
          ? [body["event"]]
          : [body];

      const published: RlvrTelemetryEvent[] = [];
      for (const item of rawEventList) {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          return res.status(400).json({ error: "Each telemetry event must be a JSON object." });
        }
        const ev = item as Record<string, unknown>;
        const statusRaw = typeof ev["status"] === "string" ? ev["status"].trim().toLowerCase() : "running";
        if (!VALID_TELEMETRY_STATUSES.has(statusRaw as RlvrTelemetryStatus)) {
          return res.status(400).json({
            error: "status must be one of: queued, running, completed, failed, cancelled.",
          });
        }

        const shardIndex = optionalNonNegInt(ev["shardIndex"], 0);
        const step = optionalNonNegInt(ev["step"], 0);
        const scalingTier =
          typeof ev["scalingTier"] === "string" && ev["scalingTier"].trim().length > 0
            ? ev["scalingTier"].trim()
            : "tier1-verifier-burst";
        const meanReward = optionalFiniteNumber(ev["meanReward"]) ?? 0;
        const passRate = optionalFiniteNumber(ev["passRate"]) ?? 0;
        const gate4PassRate = optionalFiniteNumber(ev["gate4PassRate"]) ?? 0;
        const klDivergence = optionalFiniteNumber(ev["klDivergence"]) ?? 0;
        const tokensPerSec = optionalFiniteNumber(ev["tokensPerSec"]) ?? 0;
        const timestamp = typeof ev["timestamp"] === "string" ? ev["timestamp"] : undefined;
        const seqVal = optionalFiniteNumber(ev["seq"]);

        const emitted = publishRlvrTelemetry({
          ...(seqVal !== null && Number.isInteger(seqVal) ? { seq: seqVal } : {}),
          ...(timestamp !== undefined ? { timestamp } : {}),
          runUid,
          shardIndex,
          step,
          scalingTier,
          meanReward,
          passRate,
          gate4PassRate,
          klDivergence,
          tokensPerSec,
          status: statusRaw as RlvrTelemetryStatus,
          ...(ev["sampleTrace"] !== undefined ? { sampleTrace: ev["sampleTrace"] } : {}),
        });
        published.push(emitted);
      }

      if (run && published.length > 0) {
        const lastEv = published[published.length - 1]!;
        const nextDbStatus: TrainingRunStatus | null =
          lastEv.status === "completed" || lastEv.status === "failed" || lastEv.status === "cancelled"
            ? lastEv.status
            : lastEv.status === "running" && run.status === "queued"
              ? "running"
              : null;
        if (nextDbStatus !== null || savedCheckpoint !== null) {
          const nowIso = new Date().toISOString();
          const effectiveStatus = nextDbStatus ?? (run.status === "queued" ? "running" : run.status);
          database.modelsAndRuns.updateTrainingRunStatus({
            runId: run.id,
            status: effectiveStatus,
            latestCheckpointKey: savedCheckpoint?.sha256 ?? run.latest_checkpoint_key,
            slurmJobId: run.slurm_job_id,
            evalReportJson: run.eval_report_json,
            startedAt: run.started_at ?? nowIso,
            finishedAt:
              effectiveStatus === "completed" || effectiveStatus === "failed" || effectiveStatus === "cancelled"
                ? nowIso
                : run.finished_at,
          });
        }
      }

      return res.status(201).json({
        success: true,
        runUid,
        event: published[published.length - 1] ?? null,
        events: published,
        ...(savedCheckpoint ? { checkpointRef: { present: true, sha256: savedCheckpoint.sha256 } } : {}),
      });
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to ingest run telemetry") });
    }
  });

  /**
   * GET /api/v1/runs/:runUid/checkpoint
   * Pulls the staged or converged `RlvrCheckpointBundle` for a run.
   */
  router.get("/:runUid/checkpoint", requireAuth, (req: Request, res: Response) => {
    try {
      const runUid = String(req.params["runUid"] ?? "").trim();
      if (!runUid) {
        return res.status(400).json({ error: "runUid is required." });
      }

      const run = database.modelsAndRuns.getTrainingRunByUid(runUid);
      if (run && run.created_by !== null && run.created_by !== req.user!.id && !isAdminUser(req)) {
        return res.status(403).json({
          error: "Forbidden: only the run owner or an administrator can download this checkpoint.",
        });
      }

      const loaded = loadRunCheckpointBundle(runUid);
      if (!loaded) {
        return res.status(404).json({ error: `Checkpoint bundle for run '${runUid}' not found.` });
      }

      return res.status(200).json({
        runUid: loaded.runUid,
        sha256: loaded.sha256,
        checkpointBundle: loaded.checkpointBundle,
      });
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to load run checkpoint") });
    }
  });

  /**
   * GET /api/v1/runs/:runUid
   * Returns full training run metadata plus ordered `metrics[]` time-series.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/runs",
      path: "/:runUid",
      summary: "Inspect a training run and its telemetry metrics",
      tags: ["runs"],
      middleware: [optionalAuth],
      params: {
        type: "object",
        properties: {
          runUid: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Training run metadata and ordered telemetry metrics",
          schema: {
            type: "object",
            properties: {
              run: { ...TRAINING_RUN_WITH_SPACE_SCHEMA, required: true },
              metrics: { type: "array", required: true, items: TRAINING_RUN_METRIC_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ params, res, send }) => {
      try {
        const runUid = String(params.runUid ?? "").trim();
        if (!runUid) {
          res.status(400).json({ error: "runUid is required." });
          return;
        }

        const row = database.modelsAndRuns.getTrainingRunByUid(runUid);
        if (!row) {
          res.status(404).json({ error: `Training run '${runUid}' not found.` });
          return;
        }

        const metricRows = database.modelsAndRuns.listTrainingRunMetrics(row.id);

        send(200, {
          run: serializeTrainingRun(row),
          metrics: metricRows.map(mapTrainingRunMetricRow),
        });
      } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to inspect training run") });
      }
    },
  );

  /**
   * POST /api/v1/runs/:runUid/metrics
   * Appends step-level Dynamic-m generator lifecycle and formal gate telemetry.
   */
  router.post("/:runUid/metrics", requireAuth, (req: Request, res: Response) => {
    try {
      const runUid = String(req.params["runUid"] ?? "").trim();
      if (!runUid) {
        return res.status(400).json({ error: "runUid is required." });
      }

      const run = database.modelsAndRuns.getTrainingRunByUid(runUid);
      if (!run) {
        return res.status(404).json({ error: `Training run '${runUid}' not found.` });
      }
      if (run.created_by !== req.user!.id && !isAdminUser(req)) {
        return res.status(403).json({
          error: "Forbidden: only the run owner or an administrator can record run metrics.",
        });
      }

      const body = (req.body ?? {}) as Record<string, unknown>;
      const stepVal = optionalFiniteNumber(body["step"]);
      if (stepVal === null || !Number.isInteger(stepVal) || stepVal < 0) {
        return res.status(400).json({ error: "step must be a non-negative integer." });
      }

      const epoch = optionalFiniteNumber(body["epoch"]);
      const centerLoss = optionalFiniteNumber(body["centerLoss"] ?? body["center_loss"]);
      const worstCaseLoss = optionalFiniteNumber(body["worstCaseLoss"] ?? body["worst_case_loss"]);
      const mActiveNum = optionalFiniteNumber(body["mActive"] ?? body["m_active"]);
      const mActive = mActiveNum !== null ? Math.floor(mActiveNum) : null;
      const maxSpreadDeltaT = optionalFiniteNumber(body["maxSpreadDeltaT"] ?? body["max_spread_delta_t"]);
      const prunedCount = optionalNonNegInt(body["prunedCount"] ?? body["pruned_count"], 0);
      const mergedCount = optionalNonNegInt(body["mergedCount"] ?? body["merged_count"], 0);
      const expandedCount = optionalNonNegInt(body["expandedCount"] ?? body["expanded_count"], 0);
      const girardCapCount = optionalNonNegInt(body["girardCapCount"] ?? body["girard_cap_count"], 0);
      const gate1To4PassRate = optionalFiniteNumber(body["gate1To4PassRate"] ?? body["gate1_to_4_pass_rate"]);
      const ece = optionalFiniteNumber(body["ece"]);
      const wqRecallAtK = optionalFiniteNumber(body["wqRecallAtK"] ?? body["wq_recall_at_k"]);
      const extraRaw = body["extra"] ?? body["extra_json"];
      const extraJson =
        extraRaw && typeof extraRaw === "object" && !Array.isArray(extraRaw) ? JSON.stringify(extraRaw) : "{}";

      const inserted = database.modelsAndRuns.recordTrainingRunMetric({
        runId: run.id,
        step: stepVal,
        epoch,
        centerLoss,
        worstCaseLoss,
        mActive,
        maxSpreadDeltaT,
        prunedCount,
        mergedCount,
        expandedCount,
        girardCapCount,
        gate1To4PassRate,
        ece,
        wqRecallAtK,
        extraJson,
      });

      return res.status(201).json({ metric: mapTrainingRunMetricRow(inserted) });
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to record training run metric") });
    }
  });

  /**
   * POST /api/v1/runs/:runUid/status
   * Transitions training run status (`running|paused|completed|failed|cancelled`) with optional
   * `evalReport`, `latestCheckpointKey`, and `slurmJobId`.
   */
  router.post("/:runUid/status", requireAuth, (req: Request, res: Response) => {
    try {
      const runUid = String(req.params["runUid"] ?? "").trim();
      if (!runUid) {
        return res.status(400).json({ error: "runUid is required." });
      }

      const run = database.modelsAndRuns.getTrainingRunByUid(runUid);
      if (!run) {
        return res.status(404).json({ error: `Training run '${runUid}' not found.` });
      }
      if (run.created_by !== req.user!.id && !isAdminUser(req)) {
        return res.status(403).json({
          error: "Forbidden: only the run owner or an administrator can update run status.",
        });
      }

      const body = (req.body ?? {}) as Record<string, unknown>;
      const nextStatusRaw = typeof body["status"] === "string" ? body["status"].trim().toLowerCase() : "";
      if (!VALID_STATUS_TRANSITIONS.has(nextStatusRaw as Exclude<TrainingRunStatus, "queued">)) {
        return res.status(400).json({
          error: "status must be one of: running, paused, completed, failed, cancelled.",
        });
      }
      const nextStatus = nextStatusRaw as Exclude<TrainingRunStatus, "queued">;

      const nowIso = new Date().toISOString();
      const startedAt = run.started_at ?? (nextStatus === "running" ? nowIso : null);
      const finishedAt =
        nextStatus === "completed" || nextStatus === "failed" || nextStatus === "cancelled" ? nowIso : run.finished_at;

      const latestCheckpointKeyRaw = body["latestCheckpointKey"] ?? body["latest_checkpoint_key"];
      const latestCheckpointKey =
        typeof latestCheckpointKeyRaw === "string" ? latestCheckpointKeyRaw.trim() || null : run.latest_checkpoint_key;

      const slurmJobIdRaw = body["slurmJobId"] ?? body["slurm_job_id"];
      const slurmJobId = typeof slurmJobIdRaw === "string" ? slurmJobIdRaw.trim() || null : run.slurm_job_id;

      const evalReportRaw = body["evalReport"] ?? body["eval_report"];
      const evalReportJson =
        evalReportRaw && typeof evalReportRaw === "object" ? JSON.stringify(evalReportRaw) : run.eval_report_json;

      const updated = database.modelsAndRuns.updateTrainingRunStatus({
        runId: run.id,
        status: nextStatus,
        latestCheckpointKey,
        slurmJobId,
        evalReportJson,
        startedAt,
        finishedAt,
      });

      return res.json({ run: serializeTrainingRun(updated) });
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to update training run status") });
    }
  });

  /**
   * POST /api/v1/runs/:runUid/dispatch
   * Compiles an executable dispatch plan (Slurm sbatch script, PyTorch CLI command, or Browser WebGPU OPFS bundle).
   * Submits to a configured live orchestrator (`WebhookTrainingOrchestrator` or custom `TrainingRunOrchestrator`)
   * or Slurm `sbatch` when active and `dryRun !== true`; otherwise keeps status `queued` (`dryRun: true, dispatched: false`).
   */
  router.post("/:runUid/dispatch", requireAuth, async (req: Request, res: Response) => {
    try {
      const runUid = String(req.params["runUid"] ?? "").trim();
      if (!runUid) return res.status(400).json({ error: "runUid is required." });

      const run = database.modelsAndRuns.getTrainingRunByUid(runUid);
      if (!run) {
        return res.status(404).json({ error: "Training run not found." });
      }
      if (run.created_by !== req.user!.id && !isAdminUser(req)) {
        return res.status(403).json({
          error: "Forbidden: only the run owner or an administrator can dispatch this run.",
        });
      }

      const reqBody = (req.body ?? {}) as Record<string, unknown>;
      const wantsSubmit = (reqBody["submit"] === true || reqBody["submitSlurm"] === true) && reqBody["dryRun"] !== true;
      if (wantsSubmit && run.backend === "slurm") {
        const isAdmin =
          isAdminUser(req) && (!req.tokenScopes || req.tokenScopes.includes("*") || req.tokenScopes.includes("admin"));
        if (!isAdmin) {
          return res.status(403).json({
            error: "Forbidden: Administrator privileges are required to submit Slurm jobs.",
          });
        }
      }

      const hyperparams = parseJsonSafe<Record<string, unknown>>(run.hyperparams_json, {});
      const shardIds = parseJsonSafe<string[]>(run.shard_ids_json, []);
      const baseModel =
        typeof hyperparams["baseModel"] === "string" && hyperparams["baseModel"].trim()
          ? hyperparams["baseModel"].trim()
          : run.model_name || "Qwen/Qwen2.5-Coder-1.5B";
      const loraRank = Math.max(2, Number(hyperparams["loraRank"] ?? 16) || 16);
      const apiBaseUrl =
        typeof reqBody["apiBaseUrl"] === "string"
          ? String(reqBody["apiBaseUrl"]).trim()
          : `${req.protocol}://${req.get("host") || "localhost:3001"}`;

      const slurmExport = generatePyTorchSlurmRecipeExport({
        recipeName: run.recipe_name,
        recipeVersion: run.recipe_version,
        targetModel: {
          baseModel,
          parameterScale: typeof hyperparams["parameterScale"] === "string" ? hyperparams["parameterScale"] : "1.5B",
          mode:
            hyperparams["mode"] === "projection-head-align" || hyperparams["mode"] === "posttrain-qlora"
              ? hyperparams["mode"]
              : "posttrain-lora",
          loraRank,
        },
        dynamicM: DEFAULT_DYNAMIC_M_CONFIG,
        memoryApiUrl: `${apiBaseUrl}/api/v1/memory/query`,
        shardIds,
      });

      const dispatchPlan: Record<string, unknown> =
        run.backend === "webgpu"
          ? {
              backend: "webgpu" as const,
              mode: "browser-opfs-micro-lora",
              shardUrls: shardIds.map((id) => `/api/v1/memory/datasets/shards/${id}`),
              metricsIngestUrl: `/api/v1/runs/${encodeURIComponent(runUid)}/metrics`,
              statusUrl: `/api/v1/runs/${encodeURIComponent(runUid)}/status`,
              editorLaunchUrl: `/editor?mode=training-studio&run=webgpu&runUid=${encodeURIComponent(runUid)}`,
            }
          : {
              backend: run.backend,
              mode: run.backend === "slurm" ? "slurm-sbatch" : "pytorch-cli",
              cliCommand: `python3 -m modelscript_trainer.train_dynamic_m --base-model ${JSON.stringify(baseModel)} --lora-rank ${loraRank} --run-api-url ${JSON.stringify(apiBaseUrl)} --run-uid ${JSON.stringify(runUid)} --export-targets mlc-webgpu,gguf,onnx,peft --output-dir ./checkpoints/${runUid}`,
              slurmScript: slurmExport.slurmScript,
              manifestJson: slurmExport.manifestJson,
              metricsIngestUrl: `${apiBaseUrl}/api/v1/runs/${encodeURIComponent(runUid)}/metrics`,
            };

      if (wantsSubmit && run.backend === "slurm" && process.env["MODELSCRIPT_SLURM_SUBMIT_ENABLED"] === "1") {
        let slurmJobId: string | undefined;
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-run-sbatch-"));
        try {
          const sbatchPath = path.join(tmpDir, "run.sbatch");
          fs.writeFileSync(sbatchPath, slurmExport.slurmScript, "utf8");
          const sbatchRes = spawnSync("sbatch", [sbatchPath], {
            cwd: tmpDir,
            encoding: "utf8",
            timeout: 15_000,
          });
          if (sbatchRes.error) {
            throw sbatchRes.error;
          }
          if (sbatchRes.status !== 0) {
            const detail = `${sbatchRes.stderr ?? ""}\n${sbatchRes.stdout ?? ""}`.trim();
            throw new Error(`sbatch exited with status ${String(sbatchRes.status)}${detail ? `: ${detail}` : ""}`);
          }
          const fullOut = `${sbatchRes.stdout ?? ""}\n${sbatchRes.stderr ?? ""}`;
          const jobMatch = fullOut.match(/Submitted batch job\s+(\d+)/i) ?? fullOut.match(/^\s*(\d+)(?:;[^\s]+)?\s*$/m);
          if (jobMatch?.[1]) {
            slurmJobId = jobMatch[1];
          }
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }

        const nowIso = new Date().toISOString();
        const updated = database.modelsAndRuns.updateTrainingRunStatus({
          runId: run.id,
          status: "running",
          latestCheckpointKey: run.latest_checkpoint_key,
          slurmJobId: slurmJobId ?? run.slurm_job_id,
          evalReportJson: run.eval_report_json,
          startedAt: run.started_at ?? nowIso,
          finishedAt: run.finished_at,
        });

        return res.json({
          success: true,
          dryRun: false,
          dispatched: true,
          ...(slurmJobId !== undefined ? { slurmJobId } : {}),
          run: serializeTrainingRun(updated),
          dispatchPlan,
        });
      }

      const orchestrator = options.orchestrator ?? resolveTrainingOrchestratorFromEnv();
      if (reqBody["dryRun"] !== true && orchestrator.name !== "dry-run") {
        const result = await orchestrator.submit(run, dispatchPlan);
        if (result.externalJobId) {
          dispatchPlan["externalJobId"] = result.externalJobId;
        }
        dispatchPlan["orchestrator"] = result.orchestratorName;

        const nowIso = new Date().toISOString();
        const updatedHyperparams = {
          ...hyperparams,
          ...(result.externalJobId ? { externalJobId: result.externalJobId } : {}),
          orchestrator: result.orchestratorName,
        };
        database.db
          .prepare(`UPDATE training_runs SET hyperparams_json = ?, updated_at = datetime('now') WHERE id = ?`)
          .run(JSON.stringify(updatedHyperparams), run.id);

        const updatedRunRow =
          result.status === "queued"
            ? database.modelsAndRuns.getTrainingRunByUid(runUid)!
            : database.modelsAndRuns.updateTrainingRunStatus({
                runId: run.id,
                status: result.status,
                latestCheckpointKey: run.latest_checkpoint_key,
                slurmJobId: run.backend === "slurm" && result.externalJobId ? result.externalJobId : run.slurm_job_id,
                evalReportJson: run.eval_report_json,
                startedAt: run.started_at ?? (result.status === "running" ? nowIso : null),
                finishedAt: run.finished_at,
              });

        return res.status(200).json({
          success: true,
          dryRun: result.dryRun,
          dispatched: result.dispatched,
          externalJobId: result.externalJobId,
          orchestrator: result.orchestratorName,
          run: serializeTrainingRun(updatedRunRow),
          dispatchPlan,
        });
      }

      return res.json({
        success: true,
        dryRun: true,
        dispatched: false,
        orchestrator: orchestrator.name,
        run: serializeTrainingRun(run),
        dispatchPlan,
      });
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to dispatch training run") });
    }
  });

  /**
   * POST /api/v1/runs/:runUid/worker-callback
   * Receives signed worker heartbeats, step metrics, completion/failure transitions,
   * and optional final checkpoint auto-registration into `model_registry_entries`.
   */
  router.post("/:runUid/worker-callback", optionalAuth, (req: Request, res: Response) => {
    try {
      const runUid = String(req.params["runUid"] ?? "").trim();
      if (!runUid) {
        return res.status(400).json({ error: "runUid is required." });
      }

      const sigHeader =
        typeof req.headers["x-training-signature"] === "string" ? req.headers["x-training-signature"] : undefined;
      const callbackSecret =
        process.env["TRAINING_CALLBACK_SECRET"]?.trim() || process.env["JWT_SECRET"]?.trim() || JWT_SECRET;
      const rawPayload = Buffer.isBuffer(req.rawBody)
        ? req.rawBody.toString("utf8")
        : typeof req.rawBody === "string"
          ? req.rawBody
          : JSON.stringify(req.body ?? {});
      const hasValidSignature = verifyTrainingCallbackSignature(rawPayload, sigHeader, callbackSecret);

      if (!hasValidSignature && !req.user) {
        return res.status(401).json({
          error: "Unauthorized: valid X-Training-Signature or authenticated user required.",
        });
      }

      const run = database.modelsAndRuns.getTrainingRunByUid(runUid);
      if (!run) {
        return res.status(404).json({ error: `Training run '${runUid}' not found.` });
      }

      if (!hasValidSignature && req.user && run.created_by !== req.user.id && !isAdminUser(req)) {
        return res.status(403).json({
          error: "Forbidden: only the run owner, an administrator, or a signed worker may post callbacks.",
        });
      }

      const body = (req.body ?? {}) as Record<string, unknown>;

      // Validate status if provided
      const statusRaw = body["status"];
      let nextStatus: "running" | "completed" | "failed" | null = null;
      if (statusRaw !== undefined && statusRaw !== null) {
        const normalized = typeof statusRaw === "string" ? statusRaw.trim().toLowerCase() : "";
        if (normalized !== "running" && normalized !== "completed" && normalized !== "failed") {
          return res.status(400).json({ error: "status must be one of: running, completed, failed." });
        }
        nextStatus = normalized;
      }

      const metricsRaw = body["metrics"];
      const metricsObj =
        metricsRaw && typeof metricsRaw === "object" && !Array.isArray(metricsRaw)
          ? (metricsRaw as Record<string, unknown>)
          : {};

      const stepRaw = body["step"] ?? metricsObj["step"];
      const lossVal = optionalFiniteNumber(metricsObj["centerLoss"] ?? metricsObj["center_loss"] ?? body["loss"]);
      const evalPassRateVal = optionalFiniteNumber(
        metricsObj["gate1To4PassRate"] ??
          metricsObj["gate1_to_4_pass_rate"] ??
          body["evalPassRate"] ??
          body["eval_pass_rate"],
      );

      const hasAnyMetricPayload =
        stepRaw !== undefined || lossVal !== null || evalPassRateVal !== null || Object.keys(metricsObj).length > 0;

      let stepVal = 0;
      if (hasAnyMetricPayload && stepRaw !== undefined && stepRaw !== null) {
        const parsedStep = optionalFiniteNumber(stepRaw);
        if (parsedStep === null || !Number.isInteger(parsedStep) || parsedStep < 0) {
          return res.status(400).json({ error: "step must be a non-negative integer." });
        }
        stepVal = parsedStep;
      }

      // Validate checkpoint before mutating database state
      const checkpointRaw = body["checkpoint"];
      const checkpointObj =
        checkpointRaw && typeof checkpointRaw === "object" && !Array.isArray(checkpointRaw)
          ? (checkpointRaw as Record<string, unknown>)
          : null;

      const hyperparams = parseJsonSafe<Record<string, unknown>>(run.hyperparams_json, {});
      let validatedCheckpoint: {
        name: string;
        version: string;
        kind: ModelRegistryKind;
        artifactUri: string | null;
        sha256: string | null;
        parameterScale: string | null;
        loraRank: number | null;
      } | null = null;

      if (nextStatus === "completed" && checkpointObj) {
        const cpName = typeof checkpointObj["name"] === "string" ? checkpointObj["name"].trim() : "";
        const cpVersion = typeof checkpointObj["version"] === "string" ? checkpointObj["version"].trim() : "";
        if (!cpName || !cpVersion) {
          return res.status(400).json({ error: "checkpoint.name and checkpoint.version are required." });
        }

        const rawKind =
          typeof checkpointObj["kind"] === "string" && checkpointObj["kind"].trim()
            ? checkpointObj["kind"].trim().toLowerCase()
            : hyperparams["mode"] === "projection-head-align"
              ? "projection-head"
              : hyperparams["mode"] === "nano-scratch" || hyperparams["kind"] === "model-core"
                ? "model-core"
                : "lora-adapter";
        if (!VALID_MODEL_KINDS.has(rawKind as ModelRegistryKind)) {
          return res.status(400).json({
            error: "checkpoint.kind must be one of: model-core, lora-adapter, projection-head.",
          });
        }
        const kind = rawKind as ModelRegistryKind;

        const artifactUri =
          typeof checkpointObj["artifactUri"] === "string" && checkpointObj["artifactUri"].trim()
            ? checkpointObj["artifactUri"].trim()
            : null;
        const sha256 =
          typeof checkpointObj["sha256"] === "string" && checkpointObj["sha256"].trim()
            ? checkpointObj["sha256"].trim()
            : null;
        const parameterScale =
          typeof checkpointObj["parameterCount"] === "string" && checkpointObj["parameterCount"].trim()
            ? checkpointObj["parameterCount"].trim()
            : typeof hyperparams["parameterScale"] === "string" && hyperparams["parameterScale"].trim()
              ? hyperparams["parameterScale"].trim()
              : null;
        const loraRankVal =
          kind === "lora-adapter" &&
          typeof hyperparams["loraRank"] === "number" &&
          Number.isInteger(hyperparams["loraRank"])
            ? (hyperparams["loraRank"] as number)
            : null;

        validatedCheckpoint = {
          name: cpName,
          version: cpVersion,
          kind,
          artifactUri,
          sha256,
          parameterScale,
          loraRank: loraRankVal,
        };
      }

      // Persist streamed step metric
      let recordedMetricRow = null;
      if (hasAnyMetricPayload) {
        const mActiveNum = optionalFiniteNumber(metricsObj["mActive"] ?? metricsObj["m_active"]);
        recordedMetricRow = database.modelsAndRuns.recordTrainingRunMetric({
          runId: run.id,
          step: stepVal,
          epoch: optionalFiniteNumber(metricsObj["epoch"] ?? body["epoch"]),
          centerLoss: lossVal,
          worstCaseLoss: optionalFiniteNumber(metricsObj["worstCaseLoss"] ?? metricsObj["worst_case_loss"]),
          mActive: mActiveNum !== null ? Math.floor(mActiveNum) : null,
          maxSpreadDeltaT: optionalFiniteNumber(metricsObj["maxSpreadDeltaT"] ?? metricsObj["max_spread_delta_t"]),
          prunedCount: optionalNonNegInt(metricsObj["prunedCount"] ?? metricsObj["pruned_count"], 0),
          mergedCount: optionalNonNegInt(metricsObj["mergedCount"] ?? metricsObj["merged_count"], 0),
          expandedCount: optionalNonNegInt(metricsObj["expandedCount"] ?? metricsObj["expanded_count"], 0),
          girardCapCount: optionalNonNegInt(metricsObj["girardCapCount"] ?? metricsObj["girard_cap_count"], 0),
          gate1To4PassRate: evalPassRateVal,
          ece: optionalFiniteNumber(metricsObj["ece"]),
          wqRecallAtK: optionalFiniteNumber(metricsObj["wqRecallAtK"] ?? metricsObj["wq_recall_at_k"]),
          extraJson: JSON.stringify(metricsObj),
        });
      }

      // Update run status & latest checkpoint key
      let latestCheckpointKey = run.latest_checkpoint_key;
      if (checkpointObj && typeof checkpointObj["artifactUri"] === "string" && checkpointObj["artifactUri"].trim()) {
        latestCheckpointKey = checkpointObj["artifactUri"].trim();
      }

      let currentRun = run;
      if (nextStatus !== null || latestCheckpointKey !== run.latest_checkpoint_key) {
        const effectiveStatus: Exclude<TrainingRunStatus, "queued"> =
          nextStatus ?? (run.status === "queued" ? "running" : run.status);
        const nowIso = new Date().toISOString();
        const startedAt = run.started_at ?? nowIso;
        const finishedAt = effectiveStatus === "completed" || effectiveStatus === "failed" ? nowIso : run.finished_at;
        currentRun = database.modelsAndRuns.updateTrainingRunStatus({
          runId: run.id,
          status: effectiveStatus,
          latestCheckpointKey,
          slurmJobId: run.slurm_job_id,
          evalReportJson: run.eval_report_json,
          startedAt,
          finishedAt,
        });
      }

      // Auto-register checkpoint on completion
      let registeredModel: ModelRegistryRow | null = null;
      if (validatedCheckpoint) {
        let modelEntry = database.modelsAndRuns.getModelByNameAndVersion(
          validatedCheckpoint.name,
          validatedCheckpoint.version,
        );
        if (!modelEntry) {
          modelEntry = database.modelsAndRuns.createModelEntry({
            name: validatedCheckpoint.name,
            version: validatedCheckpoint.version,
            kind: validatedCheckpoint.kind,
            spaceId: currentRun.space_id ?? null,
            baseModelRef: currentRun.model_name ?? null,
            recipeName: currentRun.recipe_name,
            recipeVersion: currentRun.recipe_version,
            parameterScale: validatedCheckpoint.parameterScale,
            loraRank: validatedCheckpoint.loraRank,
            projectionLayerIndex: null,
            retrieverEmbeddingDim: null,
            memoryContractJson: null,
            evalReportJson: currentRun.eval_report_json,
            zonotopeCertJson: null,
            createdBy: currentRun.created_by ?? req.user?.id ?? null,
          });
        }

        if (validatedCheckpoint.sha256 || validatedCheckpoint.artifactUri) {
          modelEntry = database.modelsAndRuns.updateModelWeights({
            modelId: modelEntry.id,
            weightSha256: validatedCheckpoint.sha256 ?? modelEntry.weight_sha256 ?? "",
            weightBytes: modelEntry.weight_bytes ?? 0,
            storageKey: validatedCheckpoint.artifactUri ?? modelEntry.storage_key ?? "",
          });
        }
        registeredModel = modelEntry;
      }

      return res.status(200).json({
        success: true,
        run: serializeTrainingRun(currentRun),
        ...(recordedMetricRow ? { metric: mapTrainingRunMetricRow(recordedMetricRow) } : {}),
        ...(registeredModel
          ? {
              registeredModel: {
                ...mapModelRegistryRow(registeredModel),
                spaceId: registeredModel.space_id ?? null,
              },
            }
          : {}),
      });
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to process training worker callback") });
    }
  });

  return router;
}
