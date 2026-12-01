// SPDX-License-Identifier: AGPL-3.0-or-later

import { BaseRepository } from "./base.js";

export type BtxKind = "btx-expert" | "btx-composite" | "btx-model";
export type BtxDerivationStatus = "queued" | "running" | "ready" | "failed" | "quota_blocked";
export type BtxTriggerMode = "publish_auto" | "lazy_on_demand" | "manual";

export interface BtxDerivationRow {
  id: number;
  derivation_key: string;
  package_name: string;
  package_version: string;
  btx_kind: BtxKind;
  is_runnable: number;
  base_seed_package: string;
  base_seed_cid: string;
  quant_profile: string;
  status: BtxDerivationStatus;
  trigger_mode: BtxTriggerMode;
  training_run_uid: string | null;
  immutable_payload_sha256: string | null;
  overlay_sha256: string | null;
  storage_key: string | null;
  router_utilization_json: string;
  metrics_json: string;
  error_message: string | null;
  requested_by: number | null;
  created_at: string;
  updated_at: string;
}

export interface BtxQuotaUsageRow {
  public_expert_builds: number;
  public_model_builds: number;
  private_credit_builds: number;
}

export type BtxQuotaColumn = "private_credit_builds" | "public_model_builds" | "public_expert_builds";

const BTX_QUOTA_COLUMN_ALLOWLIST: Record<BtxQuotaColumn, BtxQuotaColumn> = {
  private_credit_builds: "private_credit_builds",
  public_model_builds: "public_model_builds",
  public_expert_builds: "public_expert_builds",
};

export interface InsertBtxTrainingRunInput {
  runUid: string;
  recipeName: string;
  recipeVersion: string;
  modelName: string;
  backend: string;
  hyperparamsJson: string;
  shardIdsJson: string;
  createdBy: number | null;
}

export interface InsertBtxDerivationInput {
  derivationKey: string;
  packageName: string;
  packageVersion: string;
  btxKind: BtxKind;
  isRunnable: number;
  baseSeedPackage: string;
  baseSeedCid: string;
  quantProfile: string;
  status: BtxDerivationStatus;
  triggerMode: BtxTriggerMode;
  trainingRunUid: string | null;
  errorMessage: string | null;
  requestedBy: number | null;
}

export interface UpdateBtxDerivationStatusInput {
  status: BtxDerivationStatus;
  immutablePayloadSha256?: string | null | undefined;
  overlaySha256?: string | null | undefined;
  routerUtilizationJson?: string | null | undefined;
  metricsJson?: string | null | undefined;
  errorMessage?: string | null | undefined;
}

export class BtxRepository extends BaseRepository {
  getQuotaUsage(scopeType: "user" | "org", scopeId: number, billingMonth: string): BtxQuotaUsageRow | undefined {
    try {
      return this.get<BtxQuotaUsageRow>(
        `SELECT public_expert_builds, public_model_builds, private_credit_builds
         FROM btx_quota_usage
         WHERE scope_type = ? AND scope_id = ? AND billing_month = ?`,
        scopeType,
        scopeId,
        billingMonth,
      );
    } catch {
      return undefined;
    }
  }

  incrementQuotaUsage(
    scopeType: "user" | "org",
    scopeId: number,
    billingMonth: string,
    tier: string,
    column: BtxQuotaColumn,
  ): void {
    if (!Object.prototype.hasOwnProperty.call(BTX_QUOTA_COLUMN_ALLOWLIST, column)) {
      throw new Error(`Invalid BTX quota usage column '${String(column)}'.`);
    }
    const safeColumn = BTX_QUOTA_COLUMN_ALLOWLIST[column];
    this.run(
      `INSERT INTO btx_quota_usage (scope_type, scope_id, billing_month, tier, ${safeColumn})
       VALUES (?, ?, ?, ?, 1)
       ON CONFLICT(scope_type, scope_id, billing_month) DO UPDATE SET
         ${safeColumn} = btx_quota_usage.${safeColumn} + 1,
         tier = excluded.tier,
         updated_at = datetime('now')`,
      scopeType,
      scopeId,
      billingMonth,
      tier,
    );
  }

  getDerivationByKey(derivationKey: string): BtxDerivationRow | undefined {
    return this.get<BtxDerivationRow>(`SELECT * FROM btx_derivations WHERE derivation_key = ?`, derivationKey);
  }

  listDerivationsByPackage(packageName: string, packageVersion?: string): BtxDerivationRow[] {
    if (packageVersion) {
      return this.all<BtxDerivationRow>(
        `SELECT * FROM btx_derivations
         WHERE package_name = ? AND package_version = ?
         ORDER BY created_at DESC`,
        packageName,
        packageVersion,
      );
    }
    return this.all<BtxDerivationRow>(
      `SELECT * FROM btx_derivations
       WHERE package_name = ?
       ORDER BY created_at DESC`,
      packageName,
    );
  }

  insertTrainingRun(input: InsertBtxTrainingRunInput): void {
    this.run(
      `INSERT INTO training_runs (
        run_uid, recipe_name, recipe_version, model_name, backend, status, hyperparams_json, shard_ids_json, created_by
      ) VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?)`,
      input.runUid,
      input.recipeName,
      input.recipeVersion,
      input.modelName,
      input.backend,
      input.hyperparamsJson,
      input.shardIdsJson,
      input.createdBy,
    );
  }

  insertDerivation(input: InsertBtxDerivationInput): void {
    this.run(
      `INSERT INTO btx_derivations (
        derivation_key, package_name, package_version, btx_kind, is_runnable,
        base_seed_package, base_seed_cid, quant_profile, status, trigger_mode,
        training_run_uid, error_message, requested_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      input.derivationKey,
      input.packageName,
      input.packageVersion,
      input.btxKind,
      input.isRunnable,
      input.baseSeedPackage,
      input.baseSeedCid,
      input.quantProfile,
      input.status,
      input.triggerMode,
      input.trainingRunUid,
      input.errorMessage,
      input.requestedBy,
    );
  }

  updateDerivationStatus(derivationKey: string, update: UpdateBtxDerivationStatusInput): void {
    this.run(
      `UPDATE btx_derivations
       SET status = ?,
           immutable_payload_sha256 = COALESCE(?, immutable_payload_sha256),
           overlay_sha256 = COALESCE(?, overlay_sha256),
           router_utilization_json = COALESCE(?, router_utilization_json),
           metrics_json = COALESCE(?, metrics_json),
           error_message = ?,
           updated_at = datetime('now')
       WHERE derivation_key = ?`,
      update.status,
      update.immutablePayloadSha256 ?? null,
      update.overlaySha256 ?? null,
      update.routerUtilizationJson ?? null,
      update.metricsJson ?? null,
      update.errorMessage ?? null,
      derivationKey,
    );
  }
}
