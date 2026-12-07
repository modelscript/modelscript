// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Migration, MigrationContext } from "./types.js";

/**
 * Creates tables for the federated encyclopedia wiki, cross-space transclusion graph,
 * branched Stack Overflow Q&A, chatbox trace clustering refinery, and unified corpus releases.
 */
export const encyclopediaQaClusteringMigration: Migration = {
  id: "0004_encyclopedia_qa_clustering",
  name: "0004_encyclopedia_qa_clustering",
  up(ctx: MigrationContext) {
    ctx.execute(`
      CREATE TABLE IF NOT EXISTS wiki_articles (
        slug             TEXT PRIMARY KEY,
        space_id         TEXT,
        space_namespace  TEXT,
        space_slug       TEXT,
        file_path        TEXT NOT NULL,
        commit_sha       TEXT NOT NULL,
        title            TEXT NOT NULL,
        summary          TEXT,
        domain           TEXT NOT NULL,
        body_md          TEXT NOT NULL,
        split            TEXT NOT NULL DEFAULT 'pretrain'
          CHECK (split IN ('pretrain', 'sft', 'rlvr-train', 'rlvr-eval-heldout')),
        tier             TEXT NOT NULL DEFAULT 'draft'
          CHECK (tier IN ('virtual', 'draft', 'compiled', 'peer_reviewed', 'gold')),
        license          TEXT NOT NULL DEFAULT 'CC-BY-SA-4.0',
        token_count      INTEGER NOT NULL DEFAULT 0,
        density_score    REAL NOT NULL DEFAULT 0,
        content_sha256   TEXT NOT NULL,
        citations_json   TEXT NOT NULL DEFAULT '[]',
        is_ai_assisted   INTEGER NOT NULL DEFAULT 0,
        updated_at       TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_wiki_articles_domain ON wiki_articles(domain, tier);
      CREATE INDEX IF NOT EXISTS idx_wiki_articles_split ON wiki_articles(split, tier);
      CREATE INDEX IF NOT EXISTS idx_wiki_articles_space ON wiki_articles(space_id);

      CREATE TABLE IF NOT EXISTS wiki_transclusions (
        id               INTEGER PRIMARY KEY AUTOINCREMENT,
        host_slug        TEXT NOT NULL,
        directive_raw    TEXT NOT NULL,
        target_kind      TEXT NOT NULL
          CHECK (target_kind IN ('wiki', 'pkg', 'sft', 'rlvr', 'cite', 'query')),
        target_ref       TEXT NOT NULL,
        target_anchor    TEXT,
        pinned_version   TEXT,
        resolved_sha256  TEXT,
        resolved_split   TEXT,
        resolved_license TEXT,
        status           TEXT NOT NULL DEFAULT 'ok'
          CHECK (status IN ('ok', 'broken_anchor', 'missing_target', 'cycle_error', 'split_violation')),
        updated_at       TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_wiki_trans_host ON wiki_transclusions(host_slug);
      CREATE INDEX IF NOT EXISTS idx_wiki_trans_target ON wiki_transclusions(target_kind, target_ref);

      CREATE TABLE IF NOT EXISTS qa_threads (
        id                   TEXT PRIMARY KEY,
        wiki_slug            TEXT,
        domain               TEXT NOT NULL,
        space_id             TEXT,
        title                TEXT NOT NULL,
        body_md              TEXT NOT NULL,
        mre_code             TEXT,
        dialect              TEXT NOT NULL DEFAULT 'modelica',
        tags_json            TEXT NOT NULL DEFAULT '[]',
        status               TEXT NOT NULL DEFAULT 'open'
          CHECK (status IN ('open', 'answered', 'verified', 'graduated')),
        accepted_answer_id   TEXT,
        graduated_commit_sha TEXT,
        graduated_eco_id     TEXT,
        author_id            INTEGER,
        upvotes              INTEGER NOT NULL DEFAULT 0,
        variant_count        INTEGER NOT NULL DEFAULT 0,
        split                TEXT NOT NULL DEFAULT 'sft'
          CHECK (split IN ('pretrain', 'sft', 'rlvr-train', 'rlvr-eval-heldout')),
        source_models_json   TEXT NOT NULL DEFAULT '[]',
        created_at           TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at           TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_qa_threads_wiki ON qa_threads(wiki_slug, status);
      CREATE INDEX IF NOT EXISTS idx_qa_threads_domain ON qa_threads(domain, upvotes DESC);

      CREATE TABLE IF NOT EXISTS qa_branches (
        id                     TEXT PRIMARY KEY,
        thread_id              TEXT NOT NULL,
        parent_branch_id       TEXT,
        branch_title           TEXT NOT NULL,
        question_delta_md      TEXT NOT NULL,
        answer_md              TEXT NOT NULL,
        code_patch             TEXT,
        verification_gate_json TEXT,
        outcome                TEXT NOT NULL DEFAULT 'open'
          CHECK (outcome IN ('verified_solution', 'pitfall_negative', 'open')),
        author_id              INTEGER,
        upvotes                INTEGER NOT NULL DEFAULT 0,
        created_at             TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_qa_branches_thread ON qa_branches(thread_id, parent_branch_id);

      CREATE TABLE IF NOT EXISTS qa_answers (
        id                    TEXT PRIMARY KEY,
        thread_id             TEXT NOT NULL,
        branch_id             TEXT,
        body_md               TEXT NOT NULL,
        code_patch            TEXT,
        author_id             INTEGER,
        is_accepted           INTEGER NOT NULL DEFAULT 0,
        is_compiler_verified  INTEGER NOT NULL DEFAULT 0,
        gate_certificate_json TEXT,
        upvotes               INTEGER NOT NULL DEFAULT 0,
        downvotes             INTEGER NOT NULL DEFAULT 0,
        dpo_role              TEXT NOT NULL DEFAULT 'neutral'
          CHECK (dpo_role IN ('chosen', 'rejected', 'neutral')),
        created_at            TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_qa_answers_thread ON qa_answers(thread_id, is_accepted DESC, upvotes DESC);

      CREATE TABLE IF NOT EXISTS qa_votes (
        target_kind TEXT NOT NULL CHECK (target_kind IN ('thread', 'answer', 'branch')),
        target_id   TEXT NOT NULL,
        user_id     INTEGER NOT NULL,
        delta       INTEGER NOT NULL CHECK (delta IN (-1, 1)),
        created_at  TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (target_kind, target_id, user_id)
      );

      CREATE TABLE IF NOT EXISTS chat_episode_clusters (
        id                  TEXT PRIMARY KEY,
        dialect             TEXT,
        primary_error_code  TEXT,
        primary_symbol      TEXT,
        wiki_slug           TEXT,
        centroid_terms_json TEXT NOT NULL DEFAULT '[]',
        episode_count       INTEGER NOT NULL DEFAULT 1,
        pass_rate           REAL NOT NULL DEFAULT 0,
        abandon_rate        REAL NOT NULL DEFAULT 0,
        draft_qa_json       TEXT,
        curation_status     TEXT NOT NULL DEFAULT 'pending'
          CHECK (curation_status IN ('pending', 'in_review', 'published', 'merged', 'dismissed')),
        canonical_qa_id     TEXT,
        created_at          TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at          TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_clusters_status_count ON chat_episode_clusters(curation_status, episode_count DESC);
      CREATE INDEX IF NOT EXISTS idx_clusters_canonical ON chat_episode_clusters(canonical_qa_id);

      CREATE TABLE IF NOT EXISTS chat_cluster_variants (
        id                      INTEGER PRIMARY KEY AUTOINCREMENT,
        cluster_id              TEXT NOT NULL,
        canonical_qa_id         TEXT,
        branch_id               TEXT,
        trace_id                TEXT NOT NULL UNIQUE,
        redacted_prompt         TEXT NOT NULL,
        redacted_response       TEXT,
        error_context           TEXT,
        outcome                 TEXT NOT NULL,
        source_model            TEXT,
        tenant_scope            TEXT NOT NULL,
        allow_training_opt_in   INTEGER NOT NULL,
        similarity_score        REAL NOT NULL DEFAULT 1.0,
        created_at              TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_cluster_variants_cluster ON chat_cluster_variants(cluster_id);
      CREATE INDEX IF NOT EXISTS idx_cluster_variants_qa ON chat_cluster_variants(canonical_qa_id);

      CREATE TABLE IF NOT EXISTS corpus_releases (
        id                   TEXT PRIMARY KEY,
        package_name         TEXT NOT NULL,
        version              TEXT NOT NULL,
        phase                TEXT NOT NULL
          CHECK (phase IN ('pretrain', 'sft', 'dpo', 'rlvr-train', 'rlvr-eval')),
        lockfile_json        TEXT NOT NULL,
        license_summary_json TEXT NOT NULL,
        artifact_manifest_json TEXT NOT NULL,
        decontam_report_json TEXT NOT NULL,
        row_count            INTEGER NOT NULL DEFAULT 0,
        token_count          INTEGER NOT NULL DEFAULT 0,
        created_at           TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE (package_name, version)
      );
      CREATE INDEX IF NOT EXISTS idx_corpus_releases_phase ON corpus_releases(phase, created_at DESC);
    `);
  },
  down(ctx: MigrationContext) {
    ctx.execute(`
      DROP TABLE IF EXISTS corpus_releases;
      DROP TABLE IF EXISTS chat_cluster_variants;
      DROP TABLE IF EXISTS chat_episode_clusters;
      DROP TABLE IF EXISTS qa_votes;
      DROP TABLE IF EXISTS qa_answers;
      DROP TABLE IF EXISTS qa_branches;
      DROP TABLE IF EXISTS qa_threads;
      DROP TABLE IF EXISTS wiki_transclusions;
      DROP TABLE IF EXISTS wiki_articles;
    `);
  },
};
