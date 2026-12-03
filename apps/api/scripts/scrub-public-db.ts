// SPDX-License-Identifier: AGPL-3.0-or-later

import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  assertPublicDbSafe,
  isPublicPlaceholderEmail,
  makePublicPlaceholderEmail,
  type PublicDbAuditReport,
} from "../src/util/public-db-mode.js";

const FORBIDDEN_TABLES = [
  "pending_totp_secrets",
  "api_tokens",
  "persistent_signing_keys",
  "staff_notes",
  "dmca_notices",
  "content_reports",
  "account_warnings",
  "ip_blocks",
  "canonical_email_blocks",
  "stripe_processed_events",
  "credit_transactions",
  "credit_escrow_holds",
  "waitlist_submissions",
  "user_account_locations",
  "push_subscriptions",
  "repo_webhooks",
  "webhook_deliveries",
  "user_blocks",
  "user_mutes",
  "bookmarks",
  "notifications",
  "audit_logs",
  "instance_invites",
  "federated_oauth_clients",
  "content_filters",
  "quarantined_resources",
  "user_referrals",
  "space_channel_reads",
  "ai_interaction_traces",
  "ai_retrieval_receipts",
  "user_rss_subscriptions",
  "reference_library_items",
] as const;

export interface ScrubPublicDbResult {
  clearedTables: Record<string, number>;
  droppedTables: string[];
  scrubbedUsers: number;
  scrubbedOAuth: number;
  removedPrivatePosts: number;
  removedPrivateSpaces: number;
  removedPrivateChannels: number;
  removedSecretSettings: number;
  audit: PublicDbAuditReport;
}

function getExistingTables(db: Database.Database): Set<string> {
  const rows = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
    .all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

function getTableColumns(db: Database.Database, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

/**
 * Scrubs an existing SQLite database in place so it contains zero secrets, zero PII,
 * and zero non-public workspaces/posts, then runs VACUUM and verifies with `assertPublicDbSafe`.
 */
export function scrubDatabaseForPublicMode(
  db: Database.Database,
  options?: { dropPrivateTables?: boolean | undefined },
): ScrubPublicDbResult {
  const existingTables = getExistingTables(db);
  const clearedTables: Record<string, number> = {};
  const droppedTables: string[] = [];
  let scrubbedUsers = 0;
  let scrubbedOAuth = 0;
  let removedPrivatePosts = 0;
  let removedPrivateSpaces = 0;
  let removedPrivateChannels = 0;
  let removedSecretSettings = 0;

  const tx = db.transaction(() => {
    for (const table of FORBIDDEN_TABLES) {
      if (!existingTables.has(table)) continue;
      const res = db.prepare(`DELETE FROM "${table}"`).run();
      if (res.changes > 0) {
        clearedTables[table] = res.changes;
      }
    }

    if (existingTables.has("users")) {
      const cols = getTableColumns(db, "users");
      const nullSets = [
        "password_hash",
        "rsa_private_key",
        "ed25519_private_key",
        "totp_secret",
        "verification_token",
        "registration_ip",
        "bot_token_hash",
        "bot_api_key",
        "bot_endpoint_url",
      ]
        .filter((c) => cols.has(c))
        .map((c) => `"${c}" = NULL`);
      if (cols.has("backup_codes")) {
        nullSets.push(`"backup_codes" = '[]'`);
      }
      if (nullSets.length > 0) {
        const res = db.prepare(`UPDATE users SET ${nullSets.join(", ")}`).run();
        scrubbedUsers += res.changes;
      }
      if (cols.has("email")) {
        const users = db.prepare(`SELECT id, email FROM users`).all() as Array<{ id: number; email: string | null }>;
        const updateEmailStmt = db.prepare(`UPDATE users SET email = ? WHERE id = ?`);
        for (const u of users) {
          if (!u.email || !isPublicPlaceholderEmail(u.email)) {
            updateEmailStmt.run(makePublicPlaceholderEmail("migrated", String(u.id)), u.id);
          }
        }
      }
    }

    if (existingTables.has("oauth_accounts")) {
      const cols = getTableColumns(db, "oauth_accounts");
      const nullSets = ["access_token", "refresh_token", "expires_at"]
        .filter((c) => cols.has(c))
        .map((c) => `"${c}" = NULL`);
      if (nullSets.length > 0) {
        const res = db.prepare(`UPDATE oauth_accounts SET ${nullSets.join(", ")}`).run();
        scrubbedOAuth += res.changes;
      }
    }

    if (existingTables.has("posts")) {
      const cols = getTableColumns(db, "posts");
      if (cols.has("visibility")) {
        const res = db.prepare(`DELETE FROM posts WHERE visibility IS NOT NULL AND visibility != 'public'`).run();
        removedPrivatePosts = res.changes;
      }
    }

    if (existingTables.has("space_channels")) {
      const cols = getTableColumns(db, "space_channels");
      if (cols.has("is_private")) {
        if (existingTables.has("space_messages")) {
          db.prepare(
            `DELETE FROM space_messages WHERE channel_id IN (SELECT id FROM space_channels WHERE is_private = 1)`,
          ).run();
        }
        const res = db.prepare(`DELETE FROM space_channels WHERE is_private = 1`).run();
        removedPrivateChannels = res.changes;
      }
    }

    if (existingTables.has("spaces")) {
      const cols = getTableColumns(db, "spaces");
      if (cols.has("visibility")) {
        const res = db.prepare(`DELETE FROM spaces WHERE visibility IS NOT NULL AND visibility != 'public'`).run();
        removedPrivateSpaces = res.changes;
      }
    }

    const nonPublicDeletions: Array<{ table: string; column: string; whereClause: string }> = [
      { table: "linked_repos", column: "visibility", whereClause: `visibility IS NOT NULL AND visibility != 'public'` },
      { table: "solutions", column: "is_public", whereClause: `is_public = 0` },
      { table: "reference_collections", column: "is_public", whereClause: `is_public = 0` },
      {
        table: "memory_chunks",
        column: "tenant_scope",
        whereClause: `tenant_scope IS NOT NULL AND tenant_scope != 'public'`,
      },
      {
        table: "compiled_dataset_shards",
        column: "tenant_scope",
        whereClause: `tenant_scope IS NOT NULL AND tenant_scope != 'public'`,
      },
    ];
    for (const del of nonPublicDeletions) {
      if (!existingTables.has(del.table)) continue;
      const cols = getTableColumns(db, del.table);
      if (!cols.has(del.column)) continue;
      const res = db.prepare(`DELETE FROM "${del.table}" WHERE ${del.whereClause}`).run();
      if (res.changes > 0) {
        clearedTables[del.table] = (clearedTables[del.table] ?? 0) + res.changes;
      }
    }

    if (existingTables.has("organizations")) {
      const cols = getTableColumns(db, "organizations");
      if (cols.has("billing_email")) {
        db.prepare(`UPDATE organizations SET billing_email = NULL WHERE billing_email IS NOT NULL`).run();
      }
    }

    if (existingTables.has("federation_domains")) {
      const cols = getTableColumns(db, "federation_domains");
      if (cols.has("private_comment")) {
        db.prepare(`UPDATE federation_domains SET private_comment = NULL WHERE private_comment IS NOT NULL`).run();
      }
    }

    if (existingTables.has("settings")) {
      const rows = db.prepare(`SELECT key FROM settings`).all() as Array<{ key: string }>;
      const delStmt = db.prepare(`DELETE FROM settings WHERE key = ?`);
      for (const r of rows) {
        if (/(secret|token|password|private_key|vapid|smtp|oauth|api_key|ed25519_keys)/i.test(r.key)) {
          delStmt.run(r.key);
          removedSecretSettings += 1;
        }
      }
    }

    if (existingTables.has("instance_settings")) {
      const rows = db.prepare(`SELECT key FROM instance_settings`).all() as Array<{ key: string }>;
      const delStmt = db.prepare(`DELETE FROM instance_settings WHERE key = ?`);
      for (const r of rows) {
        if (/(secret|token|password|private_key|encrypted)/i.test(r.key)) {
          delStmt.run(r.key);
          removedSecretSettings += 1;
        }
      }
    }
  });

  tx();
  if (options?.dropPrivateTables) {
    const prevFk = db.pragma("foreign_keys", { simple: true }) as number;
    db.pragma("foreign_keys = OFF");
    try {
      for (const table of FORBIDDEN_TABLES) {
        if (!existingTables.has(table)) continue;
        db.exec(`DROP TABLE IF EXISTS main."${table}";`);
        droppedTables.push(table);
      }
    } finally {
      db.pragma(`foreign_keys = ${prevFk ? "ON" : "OFF"}`);
    }
  }
  db.exec(`VACUUM;`);
  const audit = assertPublicDbSafe(db);

  return {
    clearedTables,
    droppedTables,
    scrubbedUsers,
    scrubbedOAuth,
    removedPrivatePosts,
    removedPrivateSpaces,
    removedPrivateChannels,
    removedSecretSettings,
    audit,
  };
}

function main(): void {
  const args = process.argv.slice(2);
  const dbPathArg = args.find((a) => !a.startsWith("--"));
  const dropPrivateTables = args.includes("--drop-private-tables");
  const skipBackup = args.includes("--no-backup");

  const resolvedDbPath = path.resolve(dbPathArg || process.env["DB_PATH"] || "apps/api/data/modelscript.db");
  if (!fs.existsSync(resolvedDbPath)) {
    console.error(`Database file not found: ${resolvedDbPath}`);
    process.exit(1);
  }

  if (!skipBackup) {
    const backupPath = `${resolvedDbPath}.pre-scrub-${Date.now()}.bak`;
    fs.copyFileSync(resolvedDbPath, backupPath);
    console.log(`Created pre-scrub backup: ${backupPath}`);
  }

  const db = new Database(resolvedDbPath);
  try {
    db.pragma("foreign_keys = ON");
    const result = scrubDatabaseForPublicMode(db, { dropPrivateTables });
    console.log(JSON.stringify({ ok: true, dbPath: resolvedDbPath, ...result }, null, 2));
  } finally {
    db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
