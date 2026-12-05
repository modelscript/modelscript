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
  TrainingRunBackend,
  TrainingRunStatus,
} from "../../database/repositories/models-and-runs.js";
import { optionalAuth, requireAuth } from "../../middleware/auth-middleware.js";
import { registerTypedRoute } from "../../middleware/typed-route.js";
import { checkLivingRecipeTriggers } from "../../services/chat-harvest-pipeline.js";
import { publicErrorMessage } from "../../util/http-error.js";
import {
  mapTrainingRunMetricRow,
  mapTrainingRunRow,
  optionalFiniteNumber,
  optionalNonNegInt,
  parseJsonSafe,
  TRAINING_RUN_METRIC_SCHEMA,
  TRAINING_RUN_SCHEMA,
  VALID_BACKENDS,
  VALID_RUN_STATUSES,
  VALID_STATUS_TRANSITIONS,
} from "./attestation-helpers.js";

function isAdminUser(req: Request): boolean {
  return Boolean(
    req.user && (req.user.role === "admin" || req.user.accountType === "admin" || req.user.account_type === "admin"),
  );
}

export function runsRouter(database: LibraryDatabase): Router {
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

      return res.status(201).json({ run: mapTrainingRunRow(inserted) });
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
              runs: { type: "array", required: true, items: TRAINING_RUN_SCHEMA },
              total: { type: "number", required: true },
            },
          } as const,
        },
      },
    },
    ({ query, res, send }) => {
      try {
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
          status: status ? (status as TrainingRunStatus) : undefined,
          recipeName: recipeName || undefined,
          backend: backend ? (backend as TrainingRunBackend) : undefined,
          limit,
          offset,
        });

        send(200, {
          runs: rows.map(mapTrainingRunRow),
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

      if (!candidateRecipe || typeof candidateRecipe !== "object" || Array.isArray(candidateRecipe)) {
        return res.status(400).json({
          error: "Invalid SlmTrainingRecipeV1",
          errors: ["Request body must be a JSON object matching SlmTrainingRecipeV1."],
        });
      }

      const bodyObj = candidateRecipe as Record<string, unknown>;
      const rawModel = bodyObj["model"];
      if (!rawModel || typeof rawModel !== "object" || Array.isArray(rawModel)) {
        const preErrors: string[] = [];
        if (bodyObj["schema"] !== "modelscript.slm-recipe.v1") {
          preErrors.push(
            `Unsupported recipe schema '${String(bodyObj["schema"])}'; expected 'modelscript.slm-recipe.v1'.`,
          );
        }
        if (typeof bodyObj["id"] !== "string" || bodyObj["id"].trim().length === 0) {
          preErrors.push("Recipe 'id' must be a non-empty string.");
        }
        if (typeof bodyObj["name"] !== "string" || bodyObj["name"].trim().length === 0) {
          preErrors.push("Recipe 'name' must be a non-empty string.");
        }
        preErrors.push("Recipe 'model' must be an object with mode 'nano-scratch' or 'qlora-base'.");
        return res.status(400).json({
          error: "Invalid SlmTrainingRecipeV1",
          errors: preErrors,
        });
      }

      const modelMode = (rawModel as Record<string, unknown>)["mode"];
      if (modelMode !== "nano-scratch" && modelMode !== "qlora-base") {
        return res.status(400).json({
          error: "Invalid SlmTrainingRecipeV1",
          errors: [`Unsupported model.mode '${String(modelMode)}'; expected 'nano-scratch' or 'qlora-base'.`],
        });
      }

      const recipe = candidateRecipe as SlmTrainingRecipeV1;
      const validation = validateSlmTrainingRecipe(recipe);
      if (!validation.valid) {
        return res.status(400).json({
          error: "Invalid SlmTrainingRecipeV1",
          errors: validation.errors,
        });
      }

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
      database.modelsAndRuns.createSlmDispatchRun({
        runUid,
        recipeName: recipe.name,
        modelName,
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
        recipeId: recipe.id,
        status: "queued",
        backend: "slurm",
        submissionMode,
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
              run: { ...TRAINING_RUN_SCHEMA, required: true },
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
          run: mapTrainingRunRow(row),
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

      return res.json({ run: mapTrainingRunRow(updated) });
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to update training run status") });
    }
  });

  /**
   * POST /api/v1/runs/:runUid/dispatch
   * Compiles an executable dispatch plan (Slurm sbatch script, PyTorch CLI command, or Browser WebGPU OPFS bundle)
   * and transitions the run to `running`.
   */
  router.post("/:runUid/dispatch", requireAuth, (req: Request, res: Response) => {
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

      const hyperparams = parseJsonSafe<Record<string, unknown>>(run.hyperparams_json, {});
      const shardIds = parseJsonSafe<string[]>(run.shard_ids_json, []);
      const baseModel =
        typeof hyperparams["baseModel"] === "string" && hyperparams["baseModel"].trim()
          ? hyperparams["baseModel"].trim()
          : run.model_name || "Qwen/Qwen2.5-Coder-1.5B";
      const loraRank = Math.max(2, Number(hyperparams["loraRank"] ?? 16) || 16);
      const apiBaseUrl =
        typeof (req.body as { apiBaseUrl?: unknown })?.apiBaseUrl === "string"
          ? String((req.body as { apiBaseUrl: string }).apiBaseUrl).trim()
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

      const dispatchPlan =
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

      const nowIso = new Date().toISOString();
      const updated = database.modelsAndRuns.markTrainingRunRunning(run.id, nowIso);

      return res.json({
        success: true,
        run: mapTrainingRunRow(updated),
        dispatchPlan,
      });
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to dispatch training run") });
    }
  });

  return router;
}
