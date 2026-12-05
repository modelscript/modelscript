// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Hierarchical Multi-Quant BTX Derivation Matrix, Lazy On-Demand Materialization,
 * and Platform Quota Enforcement API.
 *
 * Mounted at `/api/v1/btx`.
 */

import type { BtxQuantProfile } from "@modelscript/runtime";
import { BTX_QUANT_PROFILES, computeBtxDerivationKey, OFFICIAL_BTX_SEED_TIERS } from "@modelscript/webgpu-slm";
import type { Request, Response, Router } from "express";
import { Router as createRouter } from "express";
import crypto from "node:crypto";
import type { LibraryDatabase } from "../database.js";
import type { BillingTier } from "../database/repositories/billing.js";
import type {
  BtxDerivationRow,
  BtxDerivationStatus,
  BtxKind,
  BtxQuotaUsageRow,
  BtxTriggerMode,
} from "../database/repositories/btx.js";
import { optionalAuth, requireAuth } from "../middleware/auth-middleware.js";

export type { BtxDerivationRow, BtxDerivationStatus, BtxKind, BtxTriggerMode };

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

  let row: BtxQuotaUsageRow | undefined;
  if (scopeId > 0) {
    row = database.btx.getQuotaUsage(scopeType, scopeId, month);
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
  const existing = database.btx.getDerivationByKey(derivationKey);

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
    database.btx.insertTrainingRun({
      runUid,
      recipeName: input.packageName,
      recipeVersion: input.packageVersion,
      modelName: `${input.packageName}@${input.packageVersion}:${input.quantProfile}`,
      backend: input.quantProfile === "fp8-e4m3" || input.quantProfile === "bf16" ? "slurm" : "pytorch",
      hyperparamsJson: JSON.stringify({
        btxKind: input.btxKind,
        baseSeedPackage: input.baseSeedPackage,
        baseSeedCid: input.baseSeedCid,
        quantProfile: input.quantProfile,
        immutableExpertWeights: true,
      }),
      shardIdsJson: JSON.stringify(input.datasetShardCids ?? []),
      createdBy: input.requestedByUserId ?? null,
    });

    // Increment monthly quota usage
    const scopeType: "user" | "org" = scope.orgId ? "org" : "user";
    const scopeId = scope.orgId || scope.userId || 0;
    if (scopeId > 0) {
      const col = !isPublic ? "private_credit_builds" : isModelBuild ? "public_model_builds" : "public_expert_builds";
      database.btx.incrementQuotaUsage(scopeType, scopeId, quota.billingMonth, quota.tier, col);
    }
  }

  database.btx.insertDerivation({
    derivationKey,
    packageName: input.packageName,
    packageVersion: input.packageVersion,
    btxKind: input.btxKind,
    isRunnable: input.btxKind === "btx-model" ? 1 : 0,
    baseSeedPackage: input.baseSeedPackage,
    baseSeedCid: input.baseSeedCid,
    quantProfile: input.quantProfile,
    status,
    triggerMode: input.triggerMode ?? "publish_auto",
    trainingRunUid: runUid,
    errorMessage: quotaBlocked
      ? `Monthly platform BTX quota exceeded for tier '${quota.tier}' (${isModelBuild ? `${quota.publicModelBuildsUsed}/${quota.publicModelBuildsLimit} models` : `${quota.publicExpertBuildsUsed}/${quota.publicExpertBuildsLimit} experts`}).`
      : null,
    requestedBy: input.requestedByUserId ?? null,
  });

  const inserted = database.btx.getDerivationByKey(derivationKey);
  if (!inserted) {
    throw new Error(`Failed to retrieve inserted BTX derivation '${derivationKey}'.`);
  }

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

    const rows = database.btx.listDerivationsByPackage(packageName, packageVersion || undefined);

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

    const existing = database.btx.getDerivationByKey(key);
    if (!existing) {
      res.status(404).json({ error: `BTX derivation '${key}' not found.` });
      return;
    }

    database.btx.updateDerivationStatus(key, {
      status,
      immutablePayloadSha256:
        typeof body["immutablePayloadSha256"] === "string" ? body["immutablePayloadSha256"] : null,
      overlaySha256: typeof body["overlaySha256"] === "string" ? body["overlaySha256"] : null,
      routerUtilizationJson: body["routerUtilization"] ? JSON.stringify(body["routerUtilization"]) : null,
      metricsJson: body["metrics"] ? JSON.stringify(body["metrics"]) : null,
      errorMessage: typeof body["errorMessage"] === "string" ? body["errorMessage"] : null,
    });

    const updated = database.btx.getDerivationByKey(key);
    res.json({ derivation: updated });
  });

  return router;
}
