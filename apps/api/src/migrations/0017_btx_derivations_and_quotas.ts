// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Migration, MigrationContext } from "./types.js";

/**
 * Migration 0017: Hierarchical Multi-Quant BTX Derivation Matrix & Platform Quota Tracking.
 *
 * Adds:
 *   - `btx_derivations`: content-addressed `(package@version, baseSeedCid, quantProfile)` build matrix
 *     tracking `btx-expert`, `btx-composite` (pre-trained L1 cluster router), and `btx-model` (runnable).
 *   - `btx_quota_usage`: monthly platform BTX quota accounting per user/org scope.
 */
export const btxDerivationsAndQuotasMigration: Migration = {
  id: "0017_btx_derivations_and_quotas",
  name: "0017_btx_derivations_and_quotas",
  up(ctx: MigrationContext) {
    ctx.execute(`
      CREATE TABLE IF NOT EXISTS btx_derivations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        derivation_key TEXT NOT NULL UNIQUE,
        package_name TEXT NOT NULL,
        package_version TEXT NOT NULL,
        btx_kind TEXT NOT NULL CHECK (btx_kind IN ('btx-expert', 'btx-composite', 'btx-model')),
        is_runnable INTEGER NOT NULL DEFAULT 0,
        base_seed_package TEXT NOT NULL,
        base_seed_cid TEXT NOT NULL,
        quant_profile TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued'
          CHECK (status IN ('queued', 'running', 'ready', 'failed', 'quota_blocked')),
        trigger_mode TEXT NOT NULL DEFAULT 'publish_auto'
          CHECK (trigger_mode IN ('publish_auto', 'lazy_on_demand', 'manual')),
        training_run_uid TEXT DEFAULT NULL,
        immutable_payload_sha256 TEXT DEFAULT NULL,
        overlay_sha256 TEXT DEFAULT NULL,
        storage_key TEXT DEFAULT NULL,
        router_utilization_json TEXT NOT NULL DEFAULT '{}',
        metrics_json TEXT NOT NULL DEFAULT '{}',
        error_message TEXT DEFAULT NULL,
        requested_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE INDEX IF NOT EXISTS idx_btx_derivations_pkg_ver
        ON btx_derivations(package_name, package_version);
      CREATE INDEX IF NOT EXISTS idx_btx_derivations_seed_quant
        ON btx_derivations(base_seed_cid, quant_profile, status);
      CREATE INDEX IF NOT EXISTS idx_btx_derivations_status
        ON btx_derivations(status, created_at);

      CREATE TABLE IF NOT EXISTS btx_quota_usage (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        scope_type TEXT NOT NULL CHECK (scope_type IN ('user', 'org')),
        scope_id INTEGER NOT NULL,
        billing_month TEXT NOT NULL,
        tier TEXT NOT NULL DEFAULT 'free',
        public_expert_builds INTEGER NOT NULL DEFAULT 0,
        public_model_builds INTEGER NOT NULL DEFAULT 0,
        private_credit_builds INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(scope_type, scope_id, billing_month)
      );

      CREATE INDEX IF NOT EXISTS idx_btx_quota_scope_month
        ON btx_quota_usage(scope_type, scope_id, billing_month);
    `);
  },
  down(ctx: MigrationContext) {
    ctx.execute(`
      DROP INDEX IF EXISTS idx_btx_quota_scope_month;
      DROP TABLE IF EXISTS btx_quota_usage;
      DROP INDEX IF EXISTS idx_btx_derivations_status;
      DROP INDEX IF EXISTS idx_btx_derivations_seed_quant;
      DROP INDEX IF EXISTS idx_btx_derivations_pkg_ver;
      DROP TABLE IF EXISTS btx_derivations;
    `);
  },
};
