// SPDX-License-Identifier: AGPL-3.0-or-later

import type Database from "better-sqlite3";
import crypto from "node:crypto";
import { isBrokerEnabled } from "../broker/client.js";
import { logger } from "./logger.js";

const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const HKDF_SALT = Buffer.from("modelscript-public-db-ed25519-v1", "utf8");
const DEV_FALLBACK_MASTER_SEED = "modelscript-dev-public-db-master-key";

let warnedDevMasterKey = false;
let cachedActorRsaKeypair: { publicKey: string; privateKey: string } | null = null;
let cachedRsaEnvSource: string | undefined;

export interface PublicDbViolation {
  table: string;
  column?: string;
  count: number;
  reason: string;
}

export interface PublicDbAuditReport {
  ok: boolean;
  checkedAt: string;
  violations: PublicDbViolation[];
}

export function isFlagshipEdition(): boolean {
  const editionEnv = (process.env["MSX_EDITION"] || "").toLowerCase().trim();
  return editionEnv === "fe" || editionEnv === "flagship";
}

export function isPublicDbModeEnabled(): boolean {
  return isFlagshipEdition();
}

export function resolvePublicDbRetentionCount(): number {
  const raw = Number(process.env["MSX_PUBLIC_DB_RETENTION_DAYS"]);
  if (!Number.isFinite(raw)) return 7;
  return Math.max(1, Math.min(30, Math.floor(raw)));
}

export function resolvePublicDbIntervalHours(): number {
  const raw = Number(process.env["MSX_PUBLIC_DB_INTERVAL_HOURS"]);
  if (!Number.isFinite(raw)) return 24;
  return Math.max(1, raw);
}

export function resolveGeoRegionMinCount(): number {
  const raw = Number(process.env["MSX_ANALYTICS_GEO_MIN_COUNT"]);
  if (!Number.isFinite(raw) || raw < 1) return 5;
  return Math.floor(raw);
}

export function resolveGeoCountryMinCount(): number {
  const raw = Number(process.env["MSX_ANALYTICS_COUNTRY_MIN_COUNT"]);
  if (!Number.isFinite(raw) || raw < 1) return 3;
  return Math.floor(raw);
}

export function makePublicPlaceholderEmail(provider: string, providerUserId: string): string {
  const sanitize = (value: string, fallback: string) => {
    const cleaned = value
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64);
    return cleaned || fallback;
  };
  const safeProvider = sanitize(provider, "oauth");
  const safeId = sanitize(providerUserId, "user");
  return `public+${safeProvider}+${safeId}@public.modelscript.invalid`;
}

export function isPublicPlaceholderEmail(email: string): boolean {
  const trimmed = email.trim();
  return (
    /^public\+[a-z0-9._-]+\+[a-z0-9._-]+@public\.modelscript\.invalid$/i.test(trimmed) ||
    /^[^@\s]+@modelscript\.invalid$/i.test(trimmed)
  );
}

export function getMasterKeyBytes(): Buffer {
  const envKey = process.env["MSX_MASTER_KEY"]?.trim();
  if (envKey && envKey.length >= 32) {
    return crypto.createHash("sha256").update(envKey, "utf8").digest();
  }
  const nodeEnv = process.env["NODE_ENV"];
  if (nodeEnv !== "development" && nodeEnv !== "test" && isPublicDbModeEnabled() && !isBrokerEnabled()) {
    throw new Error(
      "MSX_MASTER_KEY must be set to at least 32 characters outside development/test when MSX_EDITION=fe.",
    );
  }
  if (!warnedDevMasterKey) {
    warnedDevMasterKey = true;
    logger.warn(
      "[PublicDbMode] MSX_MASTER_KEY is not configured (>= 32 chars); using deterministic development fallback key.",
    );
  }
  return crypto.createHash("sha256").update(DEV_FALLBACK_MASTER_SEED, "utf8").digest();
}

function deriveEd25519KeypairFromInfo(info: string): { publicKey: string; privateKey: string } {
  const masterKey = getMasterKeyBytes();
  const seed = Buffer.from(crypto.hkdfSync("sha256", masterKey, HKDF_SALT, Buffer.from(info, "utf8"), 32));
  const pkcs8Der = Buffer.concat([PKCS8_ED25519_PREFIX, seed]);
  const privKeyObj = crypto.createPrivateKey({ key: pkcs8Der, format: "der", type: "pkcs8" });
  const pubKeyObj = crypto.createPublicKey(privKeyObj);
  return {
    privateKey: privKeyObj.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKey: pubKeyObj.export({ type: "spki", format: "pem" }).toString(),
  };
}

export function deriveActorEd25519Keypair(userId: number): { publicKey: string; privateKey: string } {
  return deriveEd25519KeypairFromInfo(`actor:${userId}`);
}

export function deriveInstanceEd25519Keypair(): { publicKey: string; privateKey: string } {
  return deriveEd25519KeypairFromInfo("instance:ed25519");
}

export function getPublicDbActorRsaKeypair(): { publicKey: string; privateKey: string } {
  const envPem = process.env["MSX_FEDERATION_RSA_PRIVATE_KEY"]?.trim();
  if (cachedActorRsaKeypair && cachedRsaEnvSource === envPem) {
    return cachedActorRsaKeypair;
  }
  if (envPem) {
    const normalizedPem = envPem.replace(/\\n/g, "\n");
    const privKeyObj = crypto.createPrivateKey(normalizedPem);
    const pubKeyObj = crypto.createPublicKey(privKeyObj);
    cachedActorRsaKeypair = {
      privateKey: privKeyObj.export({ type: "pkcs8", format: "pem" }).toString(),
      publicKey: pubKeyObj.export({ type: "spki", format: "pem" }).toString(),
    };
    cachedRsaEnvSource = envPem;
    return cachedActorRsaKeypair;
  }
  const nodeEnv = process.env["NODE_ENV"];
  if (nodeEnv !== "development" && nodeEnv !== "test") {
    throw new Error(
      "MSX_FEDERATION_RSA_PRIVATE_KEY must be configured outside development/test in Public-Database Mode.",
    );
  }
  const generated = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  cachedActorRsaKeypair = {
    publicKey: generated.publicKey,
    privateKey: generated.privateKey,
  };
  cachedRsaEnvSource = envPem;
  return cachedActorRsaKeypair;
}

export const FORBIDDEN_NON_EMPTY_TABLES = [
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
  "space_secrets",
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

const FORBIDDEN_USER_NON_NULL_COLUMNS = [
  "password_hash",
  "rsa_private_key",
  "ed25519_private_key",
  "totp_secret",
  "verification_token",
  "registration_ip",
  "bot_token_hash",
  "bot_api_key",
  "bot_endpoint_url",
] as const;

const FORBIDDEN_OAUTH_NON_NULL_COLUMNS = ["access_token", "refresh_token", "expires_at"] as const;

const SECRET_SETTING_KEY_REGEX = /(secret|token|password|private_key|vapid|smtp|oauth|api_key|ed25519_keys)/i;
const SPACE_SETTINGS_SECRET_KEY_REGEX =
  /(?:api[_-]?token|access[_-]?token|refresh[_-]?token|bot[_-]?token|auth[_-]?token|webhook[_-]?secret|client[_-]?secret|private[_-]?key|signing[_-]?key|api[_-]?key|password|secret)/i;

function findSecretKeysInJson(value: unknown, pathPrefix = ""): string[] {
  const hits: string[] = [];
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      hits.push(...findSecretKeysInJson(value[i], `${pathPrefix}[${i}]`));
    }
    return hits;
  }
  if (value && typeof value === "object") {
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      const fullKey = pathPrefix ? `${pathPrefix}.${key}` : key;
      const isNonEmpty =
        typeof val === "string"
          ? val.trim().length > 0
          : val !== null && val !== undefined && typeof val !== "boolean" && typeof val !== "object";
      if (SPACE_SETTINGS_SECRET_KEY_REGEX.test(key) && isNonEmpty) {
        hits.push(fullKey);
      }
      if (val && typeof val === "object") {
        hits.push(...findSecretKeysInJson(val, fullKey));
      }
    }
  }
  return hits;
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

const NON_PUBLIC_COLUMN_CHECKS: ReadonlyArray<{
  table: string;
  column: string;
  whereClause: string;
  describe: (count: number) => string;
}> = [
  {
    table: "posts",
    column: "visibility",
    whereClause: `visibility IS NOT NULL AND visibility != 'public'`,
    describe: (count) => `Table 'posts' contains ${count} non-public post(s).`,
  },
  {
    table: "spaces",
    column: "visibility",
    whereClause: `visibility IS NOT NULL AND visibility != 'public'`,
    describe: (count) => `Table 'spaces' contains ${count} non-public (unlisted, internal, or private) space(s).`,
  },
  {
    table: "space_channels",
    column: "is_private",
    whereClause: `is_private = 1`,
    describe: (count) => `Table 'space_channels' contains ${count} private channel(s).`,
  },
  {
    table: "linked_repos",
    column: "visibility",
    whereClause: `visibility IS NOT NULL AND visibility != 'public'`,
    describe: (count) => `Table 'linked_repos' contains ${count} non-public linked repository record(s).`,
  },
  {
    table: "solutions",
    column: "is_public",
    whereClause: `is_public = 0`,
    describe: (count) => `Table 'solutions' contains ${count} non-public solution(s).`,
  },
  {
    table: "reference_collections",
    column: "is_public",
    whereClause: `is_public = 0`,
    describe: (count) => `Table 'reference_collections' contains ${count} non-public reference collection(s).`,
  },
  {
    table: "memory_chunks",
    column: "tenant_scope",
    whereClause: `tenant_scope IS NOT NULL AND tenant_scope != 'public'`,
    describe: (count) => `Table 'memory_chunks' contains ${count} non-public tenant-scoped memory chunk(s).`,
  },
  {
    table: "compiled_dataset_shards",
    column: "tenant_scope",
    whereClause: `tenant_scope IS NOT NULL AND tenant_scope != 'public'`,
    describe: (count) => `Table 'compiled_dataset_shards' contains ${count} non-public tenant-scoped dataset shard(s).`,
  },
  {
    table: "organizations",
    column: "billing_email",
    whereClause: `billing_email IS NOT NULL AND TRIM(billing_email) != ''`,
    describe: (count) => `Table 'organizations' contains ${count} populated billing_email value(s).`,
  },
  {
    table: "federation_domains",
    column: "private_comment",
    whereClause: `private_comment IS NOT NULL AND TRIM(private_comment) != ''`,
    describe: (count) => `Table 'federation_domains' contains ${count} private moderation comment(s).`,
  },
];

export function verifyPublicDbSafety(db: Database.Database): PublicDbAuditReport {
  const violations: PublicDbViolation[] = [];
  const existingTables = getExistingTables(db);

  for (const table of FORBIDDEN_NON_EMPTY_TABLES) {
    if (!existingTables.has(table)) continue;
    const row = db.prepare(`SELECT COUNT(*) AS cnt FROM "${table}"`).get() as { cnt: number } | undefined;
    const count = row?.cnt ?? 0;
    if (count > 0) {
      violations.push({
        table,
        count,
        reason: `Forbidden private/sensitive table '${table}' contains ${count} row(s).`,
      });
    }
  }

  if (existingTables.has("users")) {
    const userCols = getTableColumns(db, "users");
    for (const col of FORBIDDEN_USER_NON_NULL_COLUMNS) {
      if (!userCols.has(col)) continue;
      const row = db
        .prepare(`SELECT COUNT(*) AS cnt FROM users WHERE "${col}" IS NOT NULL AND TRIM(CAST("${col}" AS TEXT)) != ''`)
        .get() as { cnt: number } | undefined;
      const count = row?.cnt ?? 0;
      if (count > 0) {
        violations.push({
          table: "users",
          column: col,
          count,
          reason: `Column 'users.${col}' must be NULL/empty in Public-Database Mode (${count} row(s) populated).`,
        });
      }
    }

    if (userCols.has("backup_codes")) {
      const row = db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM users WHERE backup_codes IS NOT NULL AND TRIM(backup_codes) NOT IN ('', '[]')`,
        )
        .get() as { cnt: number } | undefined;
      const count = row?.cnt ?? 0;
      if (count > 0) {
        violations.push({
          table: "users",
          column: "backup_codes",
          count,
          reason: `Column 'users.backup_codes' contains non-empty backup codes for ${count} user(s).`,
        });
      }
    }

    if (userCols.has("email")) {
      const emails = db
        .prepare(`SELECT email FROM users WHERE email IS NOT NULL AND TRIM(email) != ''`)
        .all() as Array<{
        email: string;
      }>;
      let nonPlaceholderCount = 0;
      for (const row of emails) {
        if (!isPublicPlaceholderEmail(row.email)) {
          nonPlaceholderCount += 1;
        }
      }
      if (nonPlaceholderCount > 0) {
        violations.push({
          table: "users",
          column: "email",
          count: nonPlaceholderCount,
          reason: `Column 'users.email' contains ${nonPlaceholderCount} non-placeholder email address(es).`,
        });
      }
    }
  }

  if (existingTables.has("oauth_accounts")) {
    const oauthCols = getTableColumns(db, "oauth_accounts");
    for (const col of FORBIDDEN_OAUTH_NON_NULL_COLUMNS) {
      if (!oauthCols.has(col)) continue;
      const row = db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM oauth_accounts WHERE "${col}" IS NOT NULL AND TRIM(CAST("${col}" AS TEXT)) != ''`,
        )
        .get() as { cnt: number } | undefined;
      const count = row?.cnt ?? 0;
      if (count > 0) {
        violations.push({
          table: "oauth_accounts",
          column: col,
          count,
          reason: `Column 'oauth_accounts.${col}' must be NULL in Public-Database Mode (${count} row(s) populated).`,
        });
      }
    }
  }

  for (const check of NON_PUBLIC_COLUMN_CHECKS) {
    if (!existingTables.has(check.table)) continue;
    const cols = getTableColumns(db, check.table);
    if (!cols.has(check.column)) continue;
    const row = db.prepare(`SELECT COUNT(*) AS cnt FROM "${check.table}" WHERE ${check.whereClause}`).get() as
      { cnt: number } | undefined;
    const count = row?.cnt ?? 0;
    if (count > 0) {
      violations.push({
        table: check.table,
        column: check.column,
        count,
        reason: check.describe(count),
      });
    }
  }

  if (existingTables.has("settings")) {
    const settingRows = db.prepare(`SELECT key FROM settings`).all() as Array<{ key: string }>;
    const secretKeys = settingRows.filter((r) => SECRET_SETTING_KEY_REGEX.test(r.key));
    if (secretKeys.length > 0) {
      violations.push({
        table: "settings",
        column: "key",
        count: secretKeys.length,
        reason: `Table 'settings' contains ${secretKeys.length} secret setting key(s): ${secretKeys.map((k) => k.key).join(", ")}.`,
      });
    }
  }

  if (existingTables.has("instance_settings")) {
    const instanceSettingRows = db
      .prepare(`SELECT key, value FROM instance_settings WHERE value IS NOT NULL AND TRIM(value) != ''`)
      .all() as Array<{ key: string; value: string }>;
    const secretInstanceKeys = instanceSettingRows.filter((r) =>
      /(secret|token|password|private_key|encrypted)/i.test(r.key),
    );
    if (secretInstanceKeys.length > 0) {
      violations.push({
        table: "instance_settings",
        column: "key",
        count: secretInstanceKeys.length,
        reason: `Table 'instance_settings' contains ${secretInstanceKeys.length} secret setting key(s): ${secretInstanceKeys.map((k) => k.key).join(", ")}.`,
      });
    }
  }

  if (existingTables.has("spaces")) {
    const spaceCols = getTableColumns(db, "spaces");
    for (const col of ["settings_json", "settings"] as const) {
      if (!spaceCols.has(col)) continue;
      const spaceSettingRows = db
        .prepare(
          `SELECT "${col}" AS raw_settings FROM spaces WHERE "${col}" IS NOT NULL AND TRIM("${col}") NOT IN ('', '{}')`,
        )
        .all() as Array<{ raw_settings: string }>;
      let secretSpacesCount = 0;
      const foundKeys = new Set<string>();
      for (const row of spaceSettingRows) {
        try {
          const parsed = JSON.parse(row.raw_settings) as unknown;
          const hits = findSecretKeysInJson(parsed);
          if (hits.length > 0) {
            secretSpacesCount += 1;
            for (const h of hits) foundKeys.add(h);
          }
        } catch {
          if (SPACE_SETTINGS_SECRET_KEY_REGEX.test(row.raw_settings)) {
            secretSpacesCount += 1;
            foundKeys.add("<malformed_json>");
          }
        }
      }
      if (secretSpacesCount > 0) {
        violations.push({
          table: "spaces",
          column: col,
          count: secretSpacesCount,
          reason: `Table 'spaces.${col}' contains ${secretSpacesCount} row(s) with secret key(s): ${Array.from(foundKeys).join(", ")}.`,
        });
      }
    }
  }

  if (existingTables.has("artifact_views")) {
    const artCols = getTableColumns(db, "artifact_views");
    if (artCols.has("view_config")) {
      const artRows = db
        .prepare(`SELECT view_config FROM artifact_views WHERE view_config IS NOT NULL AND TRIM(view_config) != ''`)
        .all() as Array<{ view_config: string }>;
      let privateArtifactCount = 0;
      for (const row of artRows) {
        try {
          const cfg = JSON.parse(row.view_config) as Record<string, unknown> | null;
          if (cfg && typeof cfg === "object") {
            const vis = typeof cfg["visibility"] === "string" ? cfg["visibility"].trim().toLowerCase() : "";
            if (cfg["private"] === true || vis === "private" || vis === "direct") {
              privateArtifactCount += 1;
            }
          }
        } catch {
          // Ignore malformed JSON
        }
      }
      if (privateArtifactCount > 0) {
        violations.push({
          table: "artifact_views",
          column: "view_config",
          count: privateArtifactCount,
          reason: `Table 'artifact_views' contains ${privateArtifactCount} private/direct artifact view(s).`,
        });
      }
    }
  }

  return {
    ok: violations.length === 0,
    checkedAt: new Date().toISOString(),
    violations,
  };
}

export function assertPublicDbSafe(db: Database.Database): PublicDbAuditReport {
  const report = verifyPublicDbSafety(db);
  if (!report.ok) {
    const summary = report.violations.map((v) => `- ${v.reason}`).join("\n");
    throw new Error(
      `Public-Database Mode schema/data audit failed with ${report.violations.length} violation(s):\n${summary}`,
    );
  }
  return report;
}
