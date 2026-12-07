// SPDX-License-Identifier: AGPL-3.0-or-later

import Database from "better-sqlite3";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";

process.env["NODE_ENV"] = "test";

import { scrubDatabaseForPublicMode } from "../scripts/scrub-public-db.js";
import { LibraryDatabase } from "../src/database.js";
import { makePublicPlaceholderEmail, verifyPublicDbSafety } from "../src/util/public-db-mode.js";

test("scrubDatabaseForPublicMode sanitizes legacy databases and guards new writes", async (t) => {
  const prevEdition = process.env["MSX_EDITION"];
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ms-scrub-db-test-"));

  t.after(() => {
    if (prevEdition === undefined) delete process.env["MSX_EDITION"];
    else process.env["MSX_EDITION"] = prevEdition;
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  await t.test("scrubDatabaseForPublicMode purges all private fields and passes verifyPublicDbSafety", () => {
    process.env["MSX_EDITION"] = "ee";
    const legacyDir = path.join(tmpDir, "legacy-db");
    const db = new LibraryDatabase(legacyDir);

    const tx = db.db.transaction(() => {
      const uRes = db.db
        .prepare(
          `INSERT INTO users (username, email, password_hash, rsa_private_key, ed25519_private_key, totp_secret, backup_codes, registration_ip)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run("legacy_user", "alice@example.com", "bcrypt", "RSA-PRIV", "ED-PRIV", "TOTP", '["code1"]', "1.2.3.4");
      const userId = Number(uRes.lastInsertRowid);

      db.db
        .prepare(
          `INSERT INTO oauth_accounts (user_id, provider, provider_user_id, access_token, refresh_token, expires_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(userId, "github", "999", "gho_secret", "ghr_refresh", "2099-01-01");

      db.db.prepare(`INSERT INTO posts (author_id, content, visibility) VALUES (?, ?, ?)`).run(userId, "dm", "direct");
      db.db.prepare(`INSERT INTO posts (author_id, content, visibility) VALUES (?, ?, ?)`).run(userId, "hi", "public");

      db.db
        .prepare(`INSERT INTO spaces (id, slug, name, owner_type, user_id, visibility) VALUES (?, ?, ?, ?, ?, ?)`)
        .run("spc_pub", "pub-space", "Public Space", "user", userId, "public");
      db.db
        .prepare(`INSERT INTO spaces (id, slug, name, owner_type, user_id, visibility) VALUES (?, ?, ?, ?, ?, ?)`)
        .run("spc_priv", "priv-space", "Private Space", "user", userId, "private");

      db.db
        .prepare(`INSERT INTO space_channels (id, space_id, slug, name, is_private) VALUES (?, ?, ?, ?, ?)`)
        .run("chn_priv", "spc_pub", "secret-room", "Secret Room", 1);

      db.db
        .prepare(`INSERT INTO organizations (slug, name, billing_email, created_by) VALUES (?, ?, ?, ?)`)
        .run("acme", "Acme", "billing@acme.com", userId);

      db.db
        .prepare(`INSERT INTO federation_domains (domain, private_comment) VALUES (?, ?)`)
        .run("bad.example", "internal note");

      db.db
        .prepare(`INSERT INTO staff_notes (target_type, target_id, author_id, content) VALUES (?, ?, ?, ?)`)
        .run("user", String(userId), userId, "secret staff note");

      db.db
        .prepare(`INSERT INTO federated_oauth_clients (domain, client_id, client_secret) VALUES (?, ?, ?)`)
        .run("mastodon.social", "cid", "csec");

      db.db.prepare(`INSERT INTO settings (key, value) VALUES (?, ?)`).run("smtp_password", "secret123");
      db.db
        .prepare(`INSERT INTO instance_settings (key, value) VALUES (?, ?)`)
        .run("githubClientSecretEncrypted", "enc:abc");

      db.db
        .prepare(`INSERT INTO linked_repos (user_id, provider, namespace, project, visibility) VALUES (?, ?, ?, ?, ?)`)
        .run(userId, "github", "alice", "secret-repo", "private");

      db.db
        .prepare(`INSERT INTO solutions (user_id, slug, name, is_public) VALUES (?, ?, ?, ?)`)
        .run(userId, "private-sol", "Private Solution", 0);

      db.db
        .prepare(`INSERT INTO spaces (id, slug, name, owner_type, user_id, visibility) VALUES (?, ?, ?, ?, ?, ?)`)
        .run("spc_unlisted", "unlisted-space", "Unlisted Space", "user", userId, "unlisted");

      db.db
        .prepare(`INSERT INTO reference_collections (user_id, name, slug, is_public) VALUES (?, ?, ?, ?)`)
        .run(userId, "Private Reading", "priv-reading", 0);

      db.db
        .prepare(
          `INSERT INTO memory_chunks (chunk_id, source_kind, source_uri, tenant_scope, content, vector_slot, int8_quant_blob)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run("chk_org_1", "package-doc", "modelica://org/secret", "org", "internal docs", 1, Buffer.from([1, 2]));

      // Legacy space_secrets table populated before migration 0007
      db.db.exec(`
        CREATE TABLE IF NOT EXISTS space_secrets (
          space_id TEXT NOT NULL,
          secret_key TEXT NOT NULL,
          encrypted_value TEXT NOT NULL,
          iv TEXT NOT NULL,
          auth_tag TEXT NOT NULL,
          updated_at TEXT NOT NULL DEFAULT (datetime('now')),
          PRIMARY KEY (space_id, secret_key)
        );
      `);
      db.db
        .prepare(
          `INSERT INTO space_secrets (space_id, secret_key, encrypted_value, iv, auth_tag) VALUES (?, ?, ?, ?, ?)`,
        )
        .run("spc_pub", "jira_api_token", "cipher", "iv", "tag");
    });
    tx();
    db.close();

    const rawDb = new Database(path.join(legacyDir, "modelscript.db"));
    try {
      rawDb.pragma("foreign_keys = ON");
      const dirtyReport = verifyPublicDbSafety(rawDb);
      assert.equal(dirtyReport.ok, false);
      const dirtyTargets = new Set(dirtyReport.violations.map((v) => `${v.table}:${v.column ?? "*"}`));
      assert.ok(dirtyTargets.has("linked_repos:visibility"));
      assert.ok(dirtyTargets.has("solutions:is_public"));
      assert.ok(dirtyTargets.has("spaces:visibility"));
      assert.ok(dirtyTargets.has("reference_collections:is_public"));
      assert.ok(dirtyTargets.has("memory_chunks:tenant_scope"));
      assert.ok(dirtyTargets.has("space_secrets:*"));

      const scrubRes = scrubDatabaseForPublicMode(rawDb);
      assert.equal(scrubRes.audit.ok, true);
      assert.equal(scrubRes.clearedTables["space_secrets"], 1);
      assert.equal(scrubRes.removedPrivatePosts, 1);
      assert.equal(scrubRes.removedPrivateSpaces, 2);
      assert.equal(scrubRes.removedPrivateChannels, 1);
      assert.equal(scrubRes.removedSecretSettings, 2);
      assert.equal(verifyPublicDbSafety(rawDb).ok, true);

      // Public post & public space survive
      const pubPosts = rawDb.prepare(`SELECT COUNT(*) AS cnt FROM posts`).get() as { cnt: number };
      assert.equal(pubPosts.cnt, 1);
      const pubSpaces = rawDb.prepare(`SELECT COUNT(*) AS cnt FROM spaces`).get() as { cnt: number };
      assert.equal(pubSpaces.cnt, 1);

      // Dropping private tables also succeeds cleanly
      const dropRes = scrubDatabaseForPublicMode(rawDb, { dropPrivateTables: true });
      assert.ok(dropRes.droppedTables.includes("staff_notes"));
      assert.ok(dropRes.droppedTables.includes("credit_transactions"));
      assert.equal(dropRes.audit.ok, true);
    } finally {
      rawDb.close();
    }
  });

  await t.test("Public-Database Mode skips audit.db/analytics.db creation and blocks remaining private writes", () => {
    process.env["MSX_EDITION"] = "fe";
    const pubDir = path.join(tmpDir, "pub-only-db");
    const db = new LibraryDatabase(pubDir);

    try {
      assert.equal(db.auditDb, null);
      assert.equal(fs.existsSync(path.join(pubDir, "audit.db")), false);
      assert.equal(fs.existsSync(path.join(pubDir, "analytics.db")), false);

      const user = db.registerFederatedUser("carol", makePublicPlaceholderEmail("github", "777"), "github", "777");
      const space = db.createSpace({
        slug: "open-sim",
        name: "Open Sim",
        ownerType: "user",
        userId: user.id,
        creatorUserId: user.id,
        visibility: "public",
      });
      const channel = db.createSpaceChannel({
        spaceId: space.id,
        slug: "private-attempt",
        name: "Private Attempt",
        isPrivate: true,
      });
      assert.equal(channel.is_private, false);

      db.markSpaceChannelRead(channel.id, user.id, "msg_1");
      db.saveFederatedOAuthClient("fedi.example", "cid", "csec");

      const org = db.createOrganization({ slug: "open-org", name: "Open Org", createdBy: user.id });
      const updatedOrg = db.updateOrganization(org.id, { billing_email: "secret@org.example" });
      assert.equal(updatedOrg?.billing_email ?? null, null);

      assert.equal(verifyPublicDbSafety(db.db).ok, true);

      // Populate new open-commons analytics tables + sub-threshold geo cells (< 5) and verify snapshot k-anonymity rollup
      const today = new Date().toISOString().slice(0, 10);
      const post = db.createPost(user.id, "Open telemetry post");
      for (let i = 0; i < 2; i++) {
        db.recordPageView({
          surface: "web",
          path: "/stats",
          trafficClass: "human",
          isUniqueVisitor: i === 0,
          isSiteUniqueVisitor: i === 0,
          isAllSurfaceUniqueVisitor: i === 0,
          referrerHost: "github.com",
          countryCode: "CA",
          regionCode: "ON",
          date: today,
        });
        db.incrementPostView(post.id, "CA", "ON");
      }
      for (let i = 0; i < 6; i++) {
        db.recordPageView({
          surface: "web",
          path: "/stats",
          trafficClass: "human",
          isUniqueVisitor: false,
          isSiteUniqueVisitor: false,
          isAllSurfaceUniqueVisitor: false,
          countryCode: "DE",
          regionCode: "BY",
          date: today,
        });
      }
      db.recordClientError("ChunkLoadError", "/editor", today);
      db.recordCommonsActivity("wasm_sim_runs", "modelica", 12, today);

      const snap = db.createPublicDbSnapshot("k-anon");
      const snapPath = db.resolvePublicDbSnapshotPath(snap.fileName)!;
      const rawBytes = zlib.gunzipSync(fs.readFileSync(snapPath));
      const unpackedPath = path.join(tmpDir, "pub-k-anon.db");
      fs.writeFileSync(unpackedPath, rawBytes);
      const snapDb = new Database(unpackedPath, { readonly: true });
      try {
        assert.equal(verifyPublicDbSafety(snapDb).ok, true);
        // Sub-threshold CA/ON (2 views < 5) must be folded to country-only (region_code = '')
        const caSub = snapDb
          .prepare(`SELECT views_count FROM page_location_stats_daily WHERE country_code = 'CA' AND region_code = 'ON'`)
          .get();
        assert.equal(caSub, undefined);
        const caCountry = snapDb
          .prepare(`SELECT views_count FROM page_location_stats_daily WHERE country_code = 'CA' AND region_code = ''`)
          .get() as { views_count: number } | undefined;
        assert.equal(caCountry?.views_count, 2);

        // Above-threshold DE/BY (6 views >= 5) must remain intact
        const deRegion = snapDb
          .prepare(`SELECT views_count FROM page_location_stats_daily WHERE country_code = 'DE' AND region_code = 'BY'`)
          .get() as { views_count: number } | undefined;
        assert.equal(deRegion?.views_count, 6);

        // Post sub-threshold CA/ON (2 views < 5) must also be folded to NULL region_code
        const postSub = snapDb
          .prepare(
            `SELECT view_count FROM post_location_stats WHERE post_id = ? AND country_code = 'CA' AND region_code = 'ON'`,
          )
          .get(post.id);
        assert.equal(postSub, undefined);
        const postCountry = snapDb
          .prepare(
            `SELECT view_count FROM post_location_stats WHERE post_id = ? AND country_code = 'CA' AND (region_code IS NULL OR region_code = '')`,
          )
          .get(post.id) as { view_count: number } | undefined;
        assert.equal(postCountry?.view_count, 2);
      } finally {
        snapDb.close();
      }
    } finally {
      db.close();
    }
  });
});
