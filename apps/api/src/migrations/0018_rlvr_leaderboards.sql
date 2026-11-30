-- SPDX-License-Identifier: AGPL-3.0-or-later
-- Migration 0018: Persistent RLVR Certified Leaderboards & Ed25519 Verification Certificates

CREATE TABLE IF NOT EXISTS rlvr_leaderboard_entries (
  certificate_id TEXT PRIMARY KEY,
  env_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  seed INTEGER NOT NULL,
  reward REAL NOT NULL,
  hard_pass INTEGER NOT NULL CHECK (hard_pass IN (0, 1)),
  turns INTEGER NOT NULL DEFAULT 1,
  stl_margin REAL DEFAULT NULL,
  verdict_sha256 TEXT NOT NULL,
  manifest_sha256 TEXT NOT NULL,
  signature_ed25519 TEXT NOT NULL,
  public_key_pem TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rlvr_leaderboard_env_rank
  ON rlvr_leaderboard_entries(env_id, hard_pass DESC, reward DESC);

CREATE INDEX IF NOT EXISTS idx_rlvr_leaderboard_verdict_sha256
  ON rlvr_leaderboard_entries(verdict_sha256);
