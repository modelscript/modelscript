// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Hierarchical Multi-Quant BTX Derivation Matrix, Lazy On-Demand Materialization,
 * and Platform Quota Enforcement API.
 *
 * Mounted at `/api/v1/btx`.
 */

import {
  BTX_QUANT_PROFILES,
  computeBtxDerivationKey,
  OFFICIAL_BTX_SEED_TIERS,
  type BtxQuantProfile,
} from "@modelscript/runtime";
import type { Request, Response, Router } from "express";
import { Router as createRouter } from "express";
import crypto from "node:crypto";
import type { LibraryDatabase } from "../database.js";
import type { BillingTier } from "../database/repositories/billing.js";
import { optionalAuth, requireAuth } from "../middleware/auth-middleware.js";

export type BtxKind = "btx-expert" | "btx-composite" | "btx-model";
export type BtxDerivationStatus = "queued" | "running" | "ready" | "failed" | "quota_blocked";
export type BtxTriggerMode = "publish_auto" | "lazy_on_demand" | "manual";

export interface BtxQuotaLimits {
  tier: BillingTier;
  monthlyPublicExpertBuilds: number;
  monthlyPublicModelBuilds: number;
}

export const PLATFORM_BTX_QUOTA_LIMITS: Record<BillingTier, BtxQuotaLimits> = {
  free: { tier: "free", monthlyPublicExpertBuilds: 5, monthlyPublicModelBuilds: 1 },
  pro: { tier: "pro", monthlyPublicExpertBuilds: 25, monthlyPublicModelBuilds: 5 },
  team: { tier: "team", monthlyPublicExpertBuilds: 100, monthlyPublicModelBuilds: 20 },
  enterprise: { tier: "enterprise", monthlyPublicExpertBuilds: 10_000, monthlyPublicModelBuilds: 2_000 },
};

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

export interface BtxQuotaStatus {
  billingMonth: string;
  tier: BillingTier;
  publicExpertBuildsUsed: number;
  publicExpertBuildsLimit: number;
  publicModelBuildsUsed: number;
  publicModelBuildsLimit: number;
  privateCreditBuildsUsed: number;
}

function currentBillingMonth(): string {
  const now = new Date();
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
}

export function getBtxQuotaStatus(
  database: LibraryDatabase,
  scope: { userId?: number | null | undefined; orgId?: number | null | undefined },
): BtxQuotaStatus {
  const month = currentBillingMonth();
  const billingState = database.billing.getSubscriptionState(scope);
  const tier = billingState.activeTier;
  const limits = PLATFORM_BTX_QUOTA_LIMITS[tier];

  const scopeType: "user" | "org" = scope.orgId ? "org" : "user";
  const scopeId = scope.orgId || scope.userId || 0;

  let row: { public_expert_builds: number; public_model_builds: number; private_credit_builds: number } | undefined;
  if (scopeId > 0) {
    try {
      row = database.db
        .prepare(
          `SELECT public_expert_builds, public_model_builds, private_credit_builds
           FROM btx_quota_usage
           WHERE scope_type = ? AND scope_id = ? AND billing_month = ?`,
        )
        .get(scopeType, scopeId, month) as typeof row;
    } catch {
      row = undefined;
    }
  }

  return {
    billingMonth: month,
    tier,
    publicExpertBuildsUsed: row?.public_expert_builds ?? 0,
    publicExpertBuildsLimit: limits.monthlyPublicExpertBuilds,
    publicModelBuildsUsed: row?.public_model_builds ?? 0,
    publicModelBuildsLimit: limits.monthlyPublicModelBuilds,
    privateCreditBuildsUsed: row?.private_credit_builds ?? 0,
  };
}

export interface EnqueueBtxDerivationInput {
  packageName: string;
  packageVersion: string;
  btxKind: BtxKind;
  baseSeedPackage: string;
  baseSeedCid: string;
  quantProfile: BtxQuantProfile;
  datasetShardCids?: string[] | undefined;
  triggerMode?: BtxTriggerMode | undefined;
  requestedByUserId?: number | null | undefined;
  orgId?: number | null | undefined;
  isPublicPackage?: boolean | undefined;
}

export interface EnqueueBtxDerivationResult {
  derivation: BtxDerivationRow;
  created: boolean;
  quotaBlocked: boolean;
  quota: BtxQuotaStatus;
}

/**
 * Idempotently enqueues a content-addressed BTX derivation (`publish_auto` or `lazy_on_demand`),
 * enforcing monthly platform quota limits and creating a linked `training_runs` entry when allowed.
 */
export function enqueueBtxDerivation(
  database: LibraryDatabase,
  input: EnqueueBtxDerivationInput,
): EnqueueBtxDerivationResult {
  const derivationKey = computeBtxDerivationKey({
    packageName: input.packageName,
    packageVersion: input.packageVersion,
    datasetShardCids: input.datasetShardCids ?? [],
    baseSeedCid: input.baseSeedCid,
    quantProfile: input.quantProfile,
  });

  const scope = { userId: input.requestedByUserId ?? null, orgId: input.orgId ?? null };
  const existing = database.db.prepare(`SELECT * FROM btx_derivations WHERE derivation_key = ?`).get(derivationKey) as
    BtxDerivationRow | undefined;

  if (existing) {
    return {
      derivation: existing,
      created: false,
      quotaBlocked: existing.status === "quota_blocked",
      quota: getBtxQuotaStatus(database, scope),
    };
  }

  const quota = getBtxQuotaStatus(database, scope);
  const isModelBuild = input.btxKind === "btx-model";
  const isPublic = input.isPublicPackage !== false;

  let quotaBlocked = false;
  if (isPublic && (scope.userId || scope.orgId)) {
    if (isModelBuild && quota.publicModelBuildsUsed >= quota.publicModelBuildsLimit) {
      quotaBlocked = true;
    } else if (!isModelBuild && quota.publicExpertBuildsUsed >= quota.publicExpertBuildsLimit) {
      quotaBlocked = true;
    }
  }

  const status: BtxDerivationStatus = quotaBlocked ? "quota_blocked" : "queued";
  const runUid = quotaBlocked ? null : `btx_${crypto.randomBytes(6).toString("hex")}`;

  if (!quotaBlocked && runUid) {
    database.db
      .prepare(
        `INSERT INTO training_runs (
          run_uid, recipe_name, recipe_version, model_name, backend, status, hyperparams_json, shard_ids_json, created_by
        ) VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?)`,
      )
      .run(
        runUid,
        input.packageName,
        input.packageVersion,
        `${input.packageName}@${input.packageVersion}:${input.quantProfile}`,
        input.quantProfile === "fp8-e4m3" || input.quantProfile === "bf16" ? "slurm" : "pytorch",
        JSON.stringify({
          btxKind: input.btxKind,
          baseSeedPackage: input.baseSeedPackage,
          baseSeedCid: input.baseSeedCid,
          quantProfile: input.quantProfile,
          immutableExpertWeights: true,
        }),
        JSON.stringify(input.datasetShardCids ?? []),
        input.requestedByUserId ?? null,
      );

    // Increment monthly quota usage
    const scopeType: "user" | "org" = scope.orgId ? "org" : "user";
    const scopeId = scope.orgId || scope.userId || 0;
    if (scopeId > 0) {
      const col = !isPublic ? "private_credit_builds" : isModelBuild ? "public_model_builds" : "public_expert_builds";
      database.db
        .prepare(
          `INSERT INTO btx_quota_usage (scope_type, scope_id, billing_month, tier, ${col})
           VALUES (?, ?, ?, ?, 1)
           ON CONFLICT(scope_type, scope_id, billing_month) DO UPDATE SET
             ${col} = btx_quota_usage.${col} + 1,
             tier = excluded.tier,
             updated_at = datetime('now')`,
        )
        .run(scopeType, scopeId, quota.billingMonth, quota.tier);
    }
  }

  database.db
    .prepare(
      `INSERT INTO btx_derivations (
        derivation_key, package_name, package_version, btx_kind, is_runnable,
        base_seed_package, base_seed_cid, quant_profile, status, trigger_mode,
        training_run_uid, error_message, requested_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      derivationKey,
      input.packageName,
      input.packageVersion,
      input.btxKind,
      input.btxKind === "btx-model" ? 1 : 0,
      input.baseSeedPackage,
      input.baseSeedCid,
      input.quantProfile,
      status,
      input.triggerMode ?? "publish_auto",
      runUid,
      quotaBlocked
        ? `Monthly platform BTX quota exceeded for tier '${quota.tier}' (${isModelBuild ? `${quota.publicModelBuildsUsed}/${quota.publicModelBuildsLimit} models` : `${quota.publicExpertBuildsUsed}/${quota.publicExpertBuildsLimit} experts`}).`
        : null,
      input.requestedByUserId ?? null,
    );

  const inserted = database.db
    .prepare(`SELECT * FROM btx_derivations WHERE derivation_key = ?`)
    .get(derivationKey) as BtxDerivationRow;

  return {
    derivation: inserted,
    created: true,
    quotaBlocked,
    quota: getBtxQuotaStatus(database, scope),
  };
}

export function btxRouter(database: LibraryDatabase): Router {
  const router = createRouter();

  /**
   * GET /api/v1/btx/quota — Caller's current monthly platform BTX quota status.
   */
  router.get("/quota", optionalAuth, (req: Request, res: Response) => {
    const userId = req.user?.id ?? null;
    res.json({
      quota: getBtxQuotaStatus(database, { userId }),
      officialSeeds: OFFICIAL_BTX_SEED_TIERS,
      quantProfiles: Object.keys(BTX_QUANT_PROFILES),
    });
  });

  /**
   * GET /api/v1/btx/status?packageName=@scope/pkg&version=1.0.0
   * Returns BTX role, runnability, Seed × Quant derivation matrix rows, and quota status for PackageDetailPage.
   */
  router.get("/status", optionalAuth, (req: Request, res: Response) => {
    const packageName = typeof req.query["packageName"] === "string" ? req.query["packageName"].trim() : "";
    const packageVersion = typeof req.query["version"] === "string" ? req.query["version"].trim() : "";
    if (!packageName) {
      res.status(400).json({ error: "Missing required query parameter 'packageName'." });
      return;
    }

    const rows = (
      packageVersion
        ? database.db
            .prepare(
              `SELECT * FROM btx_derivations
               WHERE package_name = ? AND package_version = ?
               ORDER BY created_at DESC`,
            )
            .all(packageName, packageVersion)
        : database.db
            .prepare(
              `SELECT * FROM btx_derivations
               WHERE package_name = ?
               ORDER BY created_at DESC`,
            )
            .all(packageName)
    ) as BtxDerivationRow[];

    const primary = rows[0] ?? null;
    res.json({
      packageName,
      packageVersion: packageVersion || primary?.package_version || null,
      btxKind: primary?.btx_kind ?? null,
      runnable: primary ? primary.is_runnable === 1 && primary.status === "ready" : false,
      derivations: rows.map((r) => ({
        derivationKey: r.derivation_key,
        packageName: r.package_name,
        packageVersion: r.package_version,
        btxKind: r.btx_kind,
        runnable: r.is_runnable === 1,
        baseSeedPackage: r.base_seed_package,
        baseSeedCid: r.base_seed_cid,
        quantProfile: r.quant_profile,
        status: r.status,
        triggerMode: r.trigger_mode,
        trainingRunUid: r.training_run_uid,
        immutablePayloadSha256: r.immutable_payload_sha256,
        overlaySha256: r.overlay_sha256,
        routerUtilization: JSON.parse(r.router_utilization_json || "{}"),
        metrics: JSON.parse(r.metrics_json || "{}"),
        errorMessage: r.error_message,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      })),
      officialSeeds: OFFICIAL_BTX_SEED_TIERS,
      quantProfiles: Object.values(BTX_QUANT_PROFILES),
      quota: getBtxQuotaStatus(database, { userId: req.user?.id ?? null }),
    });
  });

  /**
   * POST /api/v1/btx/derivations — Trigger an on-demand lazy derivation (or manual rebuild).
   */
  router.post("/derivations", requireAuth, (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const packageName = typeof body["packageName"] === "string" ? body["packageName"].trim() : "";
    const packageVersion = typeof body["packageVersion"] === "string" ? body["packageVersion"].trim() : "0.1.0";
    const btxKind = body["btxKind"] as BtxKind;
    const baseSeedPackage =
      typeof body["baseSeedPackage"] === "string" && body["baseSeedPackage"].trim()
        ? body["baseSeedPackage"].trim()
        : "@modelscript/seed-0.6b@^1.0.0";
    const baseSeedCid =
      typeof body["baseSeedCid"] === "string" && body["baseSeedCid"].trim()
        ? body["baseSeedCid"].trim()
        : `sha256:${crypto.createHash("sha256").update(baseSeedPackage).digest("hex")}`;
    const quantProfile = (
      typeof body["quantProfile"] === "string" ? body["quantProfile"] : "bipolar-1bit"
    ) as BtxQuantProfile;

    if (!packageName) {
      res.status(400).json({ error: "packageName is required." });
      return;
    }
    if (!["btx-expert", "btx-composite", "btx-model"].includes(btxKind)) {
      res.status(400).json({ error: "btxKind must be 'btx-expert', 'btx-composite', or 'btx-model'." });
      return;
    }
    if (!(quantProfile in BTX_QUANT_PROFILES)) {
      res.status(400).json({ error: `Unsupported quantProfile '${quantProfile}'.` });
      return;
    }

    const result = enqueueBtxDerivation(database, {
      packageName,
      packageVersion,
      btxKind,
      baseSeedPackage,
      baseSeedCid,
      quantProfile,
      datasetShardCids: Array.isArray(body["datasetShardCids"])
        ? body["datasetShardCids"].filter((s): s is string => typeof s === "string")
        : [],
      triggerMode: body["triggerMode"] === "manual" ? "manual" : "lazy_on_demand",
      requestedByUserId: req.user?.id ?? null,
      isPublicPackage: body["isPublicPackage"] !== false,
    });

    res.status(result.quotaBlocked ? 429 : result.created ? 201 : 200).json(result);
  });

  /**
   * PATCH /api/v1/btx/derivations/:derivationKey/status — Worker status/artifact callback.
   */
  router.patch("/derivations/:derivationKey/status", requireAuth, (req: Request, res: Response) => {
    const key = String(req.params["derivationKey"] || "").trim();
    const body = (req.body ?? {}) as Record<string, unknown>;
    const status = body["status"] as BtxDerivationStatus;
    if (!["queued", "running", "ready", "failed", "quota_blocked"].includes(status)) {
      res.status(400).json({ error: "Invalid BTX derivation status." });
      return;
    }

    const existing = database.db.prepare(`SELECT * FROM btx_derivations WHERE derivation_key = ?`).get(key) as
      BtxDerivationRow | undefined;
    if (!existing) {
      res.status(404).json({ error: `BTX derivation '${key}' not found.` });
      return;
    }

    database.db
      .prepare(
        `UPDATE btx_derivations
         SET status = ?,
             immutable_payload_sha256 = COALESCE(?, immutable_payload_sha256),
             overlay_sha256 = COALESCE(?, overlay_sha256),
             router_utilization_json = COALESCE(?, router_utilization_json),
             metrics_json = COALESCE(?, metrics_json),
             error_message = ?,
             updated_at = datetime('now')
         WHERE derivation_key = ?`,
      )
      .run(
        status,
        typeof body["immutablePayloadSha256"] === "string" ? body["immutablePayloadSha256"] : null,
        typeof body["overlaySha256"] === "string" ? body["overlaySha256"] : null,
        body["routerUtilization"] ? JSON.stringify(body["routerUtilization"]) : null,
        body["metrics"] ? JSON.stringify(body["metrics"]) : null,
        typeof body["errorMessage"] === "string" ? body["errorMessage"] : null,
        key,
      );

    const updated = database.db
      .prepare(`SELECT * FROM btx_derivations WHERE derivation_key = ?`)
      .get(key) as BtxDerivationRow;
    res.json({ derivation: updated });
  });

  return router;
}
