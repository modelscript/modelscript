// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Migration, MigrationContext } from "./types.js";

/**
 * Migration 0018: RLVR Hub Persistent SQLite Tables.
 *
 * Adds:
 *   - `rlvr_leaderboard_entries`: durable certified leaderboard verdicts keyed by `entry_key`.
 *   - `rlvr_certificates`: Ed25519 signed verification certificates and canonical payload snapshots.
 *   - `rlvr_eval_jobs`: async sealed evaluation job queue state and sanitized results.
 */
export const rlvrHubTablesMigration: Migration = {
  id: "0018_rlvr_hub_tables",
  name: "0018_rlvr_hub_tables",
  up(ctx: MigrationContext) {
    ctx.execute(`
      CREATE TABLE IF NOT EXISTS rlvr_leaderboard_entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        entry_key TEXT UNIQUE,
        env_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        seed INTEGER NOT NULL,
        turns INTEGER NOT NULL DEFAULT 1,
        reward REAL NOT NULL,
        hard_pass INTEGER NOT NULL,
        certified INTEGER NOT NULL DEFAULT 1,
        certificate_id TEXT NOT NULL,
        certificate_json TEXT NOT NULL DEFAULT '{}',
        timestamp_ms INTEGER NOT NULL DEFAULT 0,
        stl_margin REAL DEFAULT NULL,
        verdict_sha256 TEXT NOT NULL DEFAULT '',
        manifest_sha256 TEXT NOT NULL DEFAULT '',
        signature_ed25519 TEXT NOT NULL DEFAULT '',
        public_key_pem TEXT NOT NULL DEFAULT '',
        created_at_ms INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_rlvr_lb_env_reward
        ON rlvr_leaderboard_entries(env_id, reward DESC, timestamp_ms DESC);

      CREATE TABLE IF NOT EXISTS rlvr_certificates (
        certificate_id TEXT PRIMARY KEY,
        env_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        seed INTEGER NOT NULL,
        reward REAL NOT NULL,
        hard_pass INTEGER NOT NULL,
        certificate_json TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        timestamp_ms INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_rlvr_certs_env
        ON rlvr_certificates(env_id, timestamp_ms DESC);

      CREATE TABLE IF NOT EXISTS rlvr_eval_jobs (
        job_id TEXT PRIMARY KEY,
        env_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        seed INTEGER NOT NULL,
        status TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        result_json TEXT,
        error_message TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_rlvr_jobs_status
        ON rlvr_eval_jobs(status, created_at_ms DESC);
    `);
  },
  down(ctx: MigrationContext) {
    ctx.execute(`
      DROP INDEX IF EXISTS idx_rlvr_jobs_status;
      DROP TABLE IF EXISTS rlvr_eval_jobs;
      DROP INDEX IF EXISTS idx_rlvr_certs_env;
      DROP TABLE IF EXISTS rlvr_certificates;
      DROP INDEX IF EXISTS idx_rlvr_lb_env_reward;
      DROP TABLE IF EXISTS rlvr_leaderboard_entries;
    `);
  },
};
