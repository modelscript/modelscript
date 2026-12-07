// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Migration, MigrationContext } from "./types.js";

/**
 * Adds encrypted Space secrets storage, persisted ECO discussion comments,
 * RLVR eval job Space/owner/isolation columns, Space Issue source provenance,
 * and optional space_id scoping across dataset, overlay, corpus, training, and RLHF tables.
 */
export const spacesProductionAndAiMigration: Migration = {
  id: "0005_spaces_production_and_ai",
  name: "0005_spaces_production_and_ai",
  up(ctx: MigrationContext) {
    ctx.execute(`
      CREATE TABLE IF NOT EXISTS space_secrets (
        space_id        TEXT NOT NULL,
        secret_key      TEXT NOT NULL,
        encrypted_value TEXT NOT NULL,
        iv              TEXT NOT NULL,
        auth_tag        TEXT NOT NULL,
        updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (space_id, secret_key)
      );

      CREATE TABLE IF NOT EXISTS space_eco_comments (
        id              TEXT PRIMARY KEY,
        eco_id          TEXT NOT NULL,
        space_id        TEXT NOT NULL,
        author_id       INTEGER NOT NULL,
        author_username TEXT,
        body            TEXT NOT NULL,
        created_at      TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_space_eco_comments_eco
        ON space_eco_comments(eco_id, created_at);
    `);

    ctx.addColumnIfNotExists("rlvr_eval_jobs", "space_id", "TEXT");
    ctx.addColumnIfNotExists("rlvr_eval_jobs", "owner_user_id", "INTEGER");
    ctx.addColumnIfNotExists("rlvr_eval_jobs", "isolation_tier", "TEXT NOT NULL DEFAULT 'worker_thread'");
    ctx.addColumnIfNotExists("rlvr_eval_jobs", "certificate_json", "TEXT");

    ctx.addColumnIfNotExists("space_issues", "source_type", "TEXT NOT NULL DEFAULT 'manual'");
    ctx.addColumnIfNotExists("space_issues", "source_ref_id", "TEXT");
    ctx.addColumnIfNotExists("space_issues", "source_url", "TEXT");
    ctx.addColumnIfNotExists("space_issues", "source_excerpt", "TEXT");

    ctx.addColumnIfNotExists("compiled_dataset_shards", "space_id", "TEXT");
    ctx.addColumnIfNotExists("memory_shard_manifests", "space_id", "TEXT");
    ctx.addColumnIfNotExists("dataset_overlay_patches", "space_id", "TEXT");
    ctx.addColumnIfNotExists("corpus_releases", "space_id", "TEXT");
    ctx.addColumnIfNotExists("training_runs", "space_id", "TEXT");
    ctx.addColumnIfNotExists("model_registry_entries", "space_id", "TEXT");
    ctx.addColumnIfNotExists("rlhf_challenges", "space_id", "TEXT");

    ctx.execute(`
      CREATE INDEX IF NOT EXISTS idx_rlvr_eval_jobs_space ON rlvr_eval_jobs(space_id, created_at_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_compiled_shards_space ON compiled_dataset_shards(space_id);
      CREATE INDEX IF NOT EXISTS idx_memory_manifests_space ON memory_shard_manifests(space_id);
      CREATE INDEX IF NOT EXISTS idx_overlay_patches_space ON dataset_overlay_patches(space_id);
      CREATE INDEX IF NOT EXISTS idx_corpus_releases_space ON corpus_releases(space_id);
      CREATE INDEX IF NOT EXISTS idx_training_runs_space ON training_runs(space_id);
      CREATE INDEX IF NOT EXISTS idx_model_registry_space ON model_registry_entries(space_id);
      CREATE INDEX IF NOT EXISTS idx_rlhf_challenges_space ON rlhf_challenges(space_id);
    `);
  },
  down(ctx: MigrationContext) {
    ctx.execute(`
      DROP TABLE IF EXISTS space_eco_comments;
      DROP TABLE IF EXISTS space_secrets;
    `);
  },
};
