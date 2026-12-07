// SPDX-License-Identifier: AGPL-3.0-or-later

import { BaseRepository } from "./base.js";

export type ModelRegistryKind = "model-core" | "lora-adapter" | "projection-head";
export type ModelPromotionStage = "draft" | "staging" | "production" | "deprecated";
export type TrainingRunBackend = "webgpu" | "pytorch" | "slurm";
export type TrainingRunStatus = "queued" | "running" | "paused" | "completed" | "failed" | "cancelled";
export type LivingRecipeTriggerKind = "campaign_complete" | "verified_pair_threshold" | "manual";

export interface ModelRegistryRow {
  id: number;
  name: string;
  version: string;
  kind: ModelRegistryKind;
  space_id: string | null;
  base_model_ref: string | null;
  recipe_name: string | null;
  recipe_version: string | null;
  promotion_stage: ModelPromotionStage;
  parameter_scale: string | null;
  lora_rank: number | null;
  projection_layer_index: number | null;
  retriever_embedding_dim: number | null;
  memory_contract_json: string | null;
  eval_report_json: string | null;
  zonotope_cert_json: string | null;
  ed25519_proof_json: string | null;
  weight_sha256: string | null;
  weight_bytes: number;
  storage_key: string | null;
  created_by: number | null;
  created_at: string;
  updated_at: string;
}

export interface TrainingRunRow {
  id: number;
  run_uid: string;
  space_id: string | null;
  recipe_name: string;
  recipe_version: string;
  model_name: string | null;
  backend: TrainingRunBackend;
  status: TrainingRunStatus;
  hyperparams_json: string;
  shard_ids_json: string;
  slurm_job_id: string | null;
  latest_checkpoint_key: string | null;
  eval_report_json: string | null;
  started_at: string | null;
  finished_at: string | null;
  created_by: number | null;
  created_at: string;
  updated_at: string;
}

export interface TrainingRunMetricRow {
  id: number;
  run_id: number;
  step: number;
  epoch: number | null;
  center_loss: number | null;
  worst_case_loss: number | null;
  m_active: number | null;
  max_spread_delta_t: number | null;
  pruned_count: number;
  merged_count: number;
  expanded_count: number;
  girard_cap_count: number;
  gate1_to_4_pass_rate: number | null;
  ece: number | null;
  wq_recall_at_k: number | null;
  extra_json: string;
  recorded_at: string;
}

export interface LivingRecipeTriggerRow {
  id: number;
  recipe_name: string;
  dialect: string;
  trigger_kind: LivingRecipeTriggerKind;
  threshold_count: number;
  target_base_model: string;
  target_backend: TrainingRunBackend;
  auto_promote_staging: number;
  last_run_uid: string | null;
  last_triggered_at: string | null;
  enabled: number;
  created_by: number | null;
  created_at: string;
  updated_at: string;
}

export interface CreateTrainingRunInput {
  runUid: string;
  spaceId?: string | null | undefined;
  recipeName: string;
  recipeVersion: string;
  modelName: string | null;
  backend: TrainingRunBackend;
  status: TrainingRunStatus;
  hyperparamsJson: string;
  shardIdsJson: string;
  slurmJobId: string | null;
  latestCheckpointKey: string | null;
  evalReportJson: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  createdBy: number | null;
}

export interface ListTrainingRunsFilter {
  spaceId?: string | null | undefined;
  status?: TrainingRunStatus | undefined;
  recipeName?: string | undefined;
  backend?: TrainingRunBackend | undefined;
  limit: number;
  offset: number;
}

export interface UpsertLivingRecipeTriggerInput {
  recipeName: string;
  dialect: string;
  triggerKind: LivingRecipeTriggerKind;
  thresholdCount: number;
  targetBaseModel: string;
  targetBackend: TrainingRunBackend;
  autoPromoteStaging: number;
  createdBy: number;
}

export interface SpawnLivingTriggerRunInput {
  triggerId: number;
  runUid: string;
  recipeName: string;
  modelName: string;
  backend: TrainingRunBackend;
  hyperparamsJson: string;
  createdBy: number;
}

export interface CreateSlmDispatchRunInput {
  runUid: string;
  spaceId?: string | null | undefined;
  recipeName: string;
  modelName: string;
  status?: TrainingRunStatus | undefined;
  slurmJobId: string | null;
  hyperparamsJson: string;
  createdBy: number | null;
}

export interface RecordTrainingRunMetricInput {
  runId: number;
  step: number;
  epoch: number | null;
  centerLoss: number | null;
  worstCaseLoss: number | null;
  mActive: number | null;
  maxSpreadDeltaT: number | null;
  prunedCount: number;
  mergedCount: number;
  expandedCount: number;
  girardCapCount: number;
  gate1To4PassRate: number | null;
  ece: number | null;
  wqRecallAtK: number | null;
  extraJson: string;
}

export interface UpdateTrainingRunStatusInput {
  runId: number;
  status: Exclude<TrainingRunStatus, "queued">;
  latestCheckpointKey: string | null;
  slurmJobId: string | null;
  evalReportJson: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface ListModelsFilter {
  spaceId?: string | null | undefined;
  kind?: ModelRegistryKind | undefined;
  promotionStage?: ModelPromotionStage | undefined;
  name?: string | undefined;
  limit: number;
  offset: number;
}

export type ListModelEntriesFilter = ListModelsFilter;

export interface CreateModelEntryInput {
  name: string;
  version: string;
  kind: ModelRegistryKind;
  spaceId?: string | null | undefined;
  baseModelRef: string | null;
  recipeName: string | null;
  recipeVersion: string | null;
  parameterScale: string | null;
  loraRank: number | null;
  projectionLayerIndex: number | null;
  retrieverEmbeddingDim: number | null;
  memoryContractJson: string | null;
  evalReportJson: string | null;
  zonotopeCertJson: string | null;
  createdBy: number | null;
}

export interface PromoteModelEntryInput {
  modelId: number;
  targetStage: Exclude<ModelPromotionStage, "draft">;
  evalReportJson: string | null;
  zonotopeCertJson: string | null;
  ed25519ProofJson: string;
}

export interface UpdateModelWeightsInput {
  modelId: number;
  weightSha256: string;
  weightBytes: number;
  storageKey: string;
}

export class ModelsAndRunsRepository extends BaseRepository {
  getTrainingRunByUid(runUid: string): TrainingRunRow | undefined {
    return this.get<TrainingRunRow>(`SELECT * FROM training_runs WHERE run_uid = ?`, runUid);
  }

  createTrainingRun(input: CreateTrainingRunInput): TrainingRunRow {
    return this.transaction(() => {
      const info = this.run(
        `INSERT INTO training_runs (
           run_uid, space_id, recipe_name, recipe_version, model_name, backend, status,
           hyperparams_json, shard_ids_json, slurm_job_id, latest_checkpoint_key,
           eval_report_json, started_at, finished_at, created_by
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        input.runUid,
        input.spaceId ?? null,
        input.recipeName,
        input.recipeVersion,
        input.modelName,
        input.backend,
        input.status,
        input.hyperparamsJson,
        input.shardIdsJson,
        input.slurmJobId,
        input.latestCheckpointKey,
        input.evalReportJson,
        input.startedAt,
        input.finishedAt,
        input.createdBy,
      );
      return this.get<TrainingRunRow>(`SELECT * FROM training_runs WHERE id = ?`, Number(info.lastInsertRowid))!;
    });
  }

  listTrainingRuns(filter: ListTrainingRunsFilter): { rows: TrainingRunRow[]; total: number } {
    const where: string[] = [];
    const params: unknown[] = [];

    if (filter.spaceId) {
      where.push("space_id = ?");
      params.push(filter.spaceId);
    }
    if (filter.status) {
      where.push("status = ?");
      params.push(filter.status);
    }
    if (filter.recipeName) {
      where.push("recipe_name = ?");
      params.push(filter.recipeName);
    }
    if (filter.backend) {
      where.push("backend = ?");
      params.push(filter.backend);
    }

    const whereClause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const rows = this.all<TrainingRunRow>(
      `SELECT * FROM training_runs ${whereClause} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
      ...params,
      filter.limit,
      filter.offset,
    );
    const countRow = this.get<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM training_runs ${whereClause}`, ...params);
    return { rows, total: countRow?.cnt ?? 0 };
  }

  listLivingRecipeTriggers(dialect?: string): LivingRecipeTriggerRow[] {
    if (dialect) {
      return this.all<LivingRecipeTriggerRow>(
        `SELECT * FROM living_recipe_triggers WHERE dialect IN ('polyglot', ?) ORDER BY id DESC`,
        dialect,
      );
    }
    return this.all<LivingRecipeTriggerRow>(`SELECT * FROM living_recipe_triggers ORDER BY id DESC`);
  }

  upsertLivingRecipeTrigger(input: UpsertLivingRecipeTriggerInput): LivingRecipeTriggerRow {
    return this.transaction(() => {
      this.run(
        `INSERT INTO living_recipe_triggers (
           recipe_name, dialect, trigger_kind, threshold_count, target_base_model,
           target_backend, auto_promote_staging, created_by
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(recipe_name, dialect, trigger_kind) DO UPDATE SET
           threshold_count = excluded.threshold_count,
           target_base_model = excluded.target_base_model,
           target_backend = excluded.target_backend,
           auto_promote_staging = excluded.auto_promote_staging,
           enabled = 1,
           updated_at = datetime('now')`,
        input.recipeName,
        input.dialect,
        input.triggerKind,
        input.thresholdCount,
        input.targetBaseModel,
        input.targetBackend,
        input.autoPromoteStaging,
        input.createdBy,
      );
      return this.get<LivingRecipeTriggerRow>(
        `SELECT * FROM living_recipe_triggers WHERE recipe_name = ? AND dialect = ? AND trigger_kind = ?`,
        input.recipeName,
        input.dialect,
        input.triggerKind,
      )!;
    });
  }

  getLivingRecipeTriggerById(id: number): LivingRecipeTriggerRow | undefined {
    return this.get<LivingRecipeTriggerRow>(`SELECT * FROM living_recipe_triggers WHERE id = ?`, id);
  }

  spawnLivingTriggerRun(input: SpawnLivingTriggerRunInput): void {
    this.transaction(() => {
      this.run(
        `INSERT INTO training_runs (
           run_uid, recipe_name, recipe_version, model_name, backend, status, hyperparams_json, created_by
         ) VALUES (?, ?, 'auto', ?, ?, 'queued', ?, ?)`,
        input.runUid,
        input.recipeName,
        input.modelName,
        input.backend,
        input.hyperparamsJson,
        input.createdBy,
      );
      this.run(
        `UPDATE living_recipe_triggers
         SET last_run_uid = ?, last_triggered_at = datetime('now'), updated_at = datetime('now')
         WHERE id = ?`,
        input.runUid,
        input.triggerId,
      );
    });
  }

  createSlmDispatchRun(input: CreateSlmDispatchRunInput): void {
    const status = input.status ?? "queued";
    this.run(
      `INSERT INTO training_runs (
         run_uid, space_id, recipe_name, recipe_version, model_name, backend, status, slurm_job_id, hyperparams_json, created_by
       ) VALUES (?, ?, ?, '1.0.0', ?, 'slurm', ?, ?, ?, ?)`,
      input.runUid,
      input.spaceId ?? null,
      input.recipeName,
      input.modelName,
      status,
      input.slurmJobId,
      input.hyperparamsJson,
      input.createdBy,
    );
  }

  listTrainingRunMetrics(runId: number): TrainingRunMetricRow[] {
    return this.all<TrainingRunMetricRow>(
      `SELECT * FROM training_run_metrics WHERE run_id = ? ORDER BY step ASC, id ASC`,
      runId,
    );
  }

  recordTrainingRunMetric(input: RecordTrainingRunMetricInput): TrainingRunMetricRow {
    return this.transaction(() => {
      const info = this.run(
        `INSERT INTO training_run_metrics (
           run_id, step, epoch, center_loss, worst_case_loss, m_active, max_spread_delta_t,
           pruned_count, merged_count, expanded_count, girard_cap_count,
           gate1_to_4_pass_rate, ece, wq_recall_at_k, extra_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        input.runId,
        input.step,
        input.epoch,
        input.centerLoss,
        input.worstCaseLoss,
        input.mActive,
        input.maxSpreadDeltaT,
        input.prunedCount,
        input.mergedCount,
        input.expandedCount,
        input.girardCapCount,
        input.gate1To4PassRate,
        input.ece,
        input.wqRecallAtK,
        input.extraJson,
      );
      this.run(`UPDATE training_runs SET updated_at = datetime('now') WHERE id = ?`, input.runId);
      return this.get<TrainingRunMetricRow>(
        `SELECT * FROM training_run_metrics WHERE id = ?`,
        Number(info.lastInsertRowid),
      )!;
    });
  }

  updateTrainingRunStatus(input: UpdateTrainingRunStatusInput): TrainingRunRow {
    return this.transaction(() => {
      this.run(
        `UPDATE training_runs
         SET status = ?,
             latest_checkpoint_key = ?,
             slurm_job_id = ?,
             eval_report_json = ?,
             started_at = ?,
             finished_at = ?,
             updated_at = datetime('now')
         WHERE id = ?`,
        input.status,
        input.latestCheckpointKey,
        input.slurmJobId,
        input.evalReportJson,
        input.startedAt,
        input.finishedAt,
        input.runId,
      );
      return this.get<TrainingRunRow>(`SELECT * FROM training_runs WHERE id = ?`, input.runId)!;
    });
  }

  markTrainingRunRunning(runId: number, startedAtIso: string): TrainingRunRow {
    return this.transaction(() => {
      this.run(
        `UPDATE training_runs
         SET status = 'running',
             started_at = COALESCE(started_at, ?),
             updated_at = datetime('now')
         WHERE id = ?`,
        startedAtIso,
        runId,
      );
      return this.get<TrainingRunRow>(`SELECT * FROM training_runs WHERE id = ?`, runId)!;
    });
  }

  listModels(filter: ListModelsFilter): { rows: ModelRegistryRow[]; total: number } {
    const where: string[] = [];
    const params: unknown[] = [];

    if (filter.spaceId) {
      where.push("space_id = ?");
      params.push(filter.spaceId);
    }
    if (filter.kind) {
      where.push("kind = ?");
      params.push(filter.kind);
    }
    if (filter.promotionStage) {
      where.push("promotion_stage = ?");
      params.push(filter.promotionStage);
    }
    if (filter.name) {
      where.push("name = ?");
      params.push(filter.name);
    }

    const whereClause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const rows = this.all<ModelRegistryRow>(
      `SELECT * FROM model_registry_entries ${whereClause} ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`,
      ...params,
      filter.limit,
      filter.offset,
    );
    const countRow = this.get<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM model_registry_entries ${whereClause}`,
      ...params,
    );
    return { rows, total: countRow?.cnt ?? 0 };
  }

  getModelByNameAndVersion(name: string, version: string): ModelRegistryRow | undefined {
    return this.get<ModelRegistryRow>(
      `SELECT * FROM model_registry_entries WHERE name = ? AND version = ?`,
      name,
      version,
    );
  }

  getLatestModelByName(name: string): ModelRegistryRow | undefined {
    return this.get<ModelRegistryRow>(
      `SELECT * FROM model_registry_entries WHERE name = ? ORDER BY id DESC LIMIT 1`,
      name,
    );
  }

  /**
   * Resolves a `baseModelRef` string such as `my-core@1.0.0`, `@org/my-core@1.0.0`,
   * or bare `my-core` against `model_registry_entries`.
   */
  lookupBaseModelRef(baseModelRef: string): ModelRegistryRow | undefined {
    const trimmed = baseModelRef.trim();
    if (!trimmed) return undefined;

    const lastAt = trimmed.lastIndexOf("@");
    if (lastAt > 0) {
      const refName = trimmed.slice(0, lastAt).trim();
      const refVersion = trimmed.slice(lastAt + 1).trim();
      if (refName && refVersion) {
        return this.getModelByNameAndVersion(refName, refVersion);
      }
    }

    return this.getLatestModelByName(trimmed);
  }

  createModelEntry(input: CreateModelEntryInput): ModelRegistryRow {
    return this.transaction(() => {
      const info = this.run(
        `INSERT INTO model_registry_entries (
           name, version, kind, space_id, base_model_ref, recipe_name, recipe_version,
           promotion_stage, parameter_scale, lora_rank, projection_layer_index,
           retriever_embedding_dim, memory_contract_json, eval_report_json,
           zonotope_cert_json, created_by
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?)`,
        input.name,
        input.version,
        input.kind,
        input.spaceId ?? null,
        input.baseModelRef,
        input.recipeName,
        input.recipeVersion,
        input.parameterScale,
        input.loraRank,
        input.projectionLayerIndex,
        input.retrieverEmbeddingDim,
        input.memoryContractJson,
        input.evalReportJson,
        input.zonotopeCertJson,
        input.createdBy,
      );
      return this.get<ModelRegistryRow>(
        `SELECT * FROM model_registry_entries WHERE id = ?`,
        Number(info.lastInsertRowid),
      )!;
    });
  }

  getLatestProductionModelOtherThanVersion(name: string, excludeVersion: string): ModelRegistryRow | undefined {
    return this.get<ModelRegistryRow>(
      `SELECT * FROM model_registry_entries
       WHERE name = ? AND promotion_stage = 'production' AND version != ?
       ORDER BY updated_at DESC, id DESC
       LIMIT 1`,
      name,
      excludeVersion,
    );
  }

  promoteModelEntry(input: PromoteModelEntryInput): ModelRegistryRow {
    return this.transaction(() => {
      this.run(
        `UPDATE model_registry_entries
         SET promotion_stage = ?,
             eval_report_json = ?,
             zonotope_cert_json = ?,
             ed25519_proof_json = ?,
             updated_at = datetime('now')
         WHERE id = ?`,
        input.targetStage,
        input.evalReportJson,
        input.zonotopeCertJson,
        input.ed25519ProofJson,
        input.modelId,
      );
      return this.get<ModelRegistryRow>(`SELECT * FROM model_registry_entries WHERE id = ?`, input.modelId)!;
    });
  }

  updateModelWeights(input: UpdateModelWeightsInput): ModelRegistryRow {
    return this.transaction(() => {
      this.run(
        `UPDATE model_registry_entries
         SET weight_sha256 = ?,
             weight_bytes = ?,
             storage_key = ?,
             updated_at = datetime('now')
         WHERE id = ?`,
        input.weightSha256,
        input.weightBytes,
        input.storageKey,
        input.modelId,
      );
      return this.get<ModelRegistryRow>(`SELECT * FROM model_registry_entries WHERE id = ?`, input.modelId)!;
    });
  }
}
