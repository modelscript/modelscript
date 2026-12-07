// SPDX-License-Identifier: AGPL-3.0-or-later

import Database from "better-sqlite3";
import jwt from "jsonwebtoken";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import request from "supertest";

process.env["NODE_ENV"] = "test";

import { createApp } from "../src/app.js";
import { LibraryDatabase } from "../src/database.js";
import { JWT_SECRET } from "../src/middleware/auth-middleware.js";
import { LibraryStorage } from "../src/storage.js";
import {
  deriveActorEd25519Keypair,
  makePublicPlaceholderEmail,
  verifyPublicDbSafety,
} from "../src/util/public-db-mode.js";

function parseBinaryResponse(res: NodeJS.ReadableStream, callback: (err: Error | null, body: Buffer) => void): void {
  const chunks: Buffer[] = [];
  res.on("data", (chunk: Buffer | string) => {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  });
  res.on("end", () => {
    callback(null, Buffer.concat(chunks));
  });
  res.on("error", (err: Error) => {
    callback(err, Buffer.alloc(0));
  });
}

test("Flagship Public-Database Mode", async (t) => {
  const prevEdition = process.env["MSX_EDITION"];
  const prevMasterKey = process.env["MSX_MASTER_KEY"];

  process.env["MSX_EDITION"] = "fe";
  process.env["MSX_MASTER_KEY"] = "test-master-key-at-least-32-characters-long-1234";

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ms-public-db-test-"));
  const dbDir = path.join(tmpDir, "db");
  const db = new LibraryDatabase(dbDir);
  const storage = new LibraryStorage(path.join(tmpDir, "storage"));
  const app = createApp({ database: db, storage });

  t.after(() => {
    if (prevEdition === undefined) {
      delete process.env["MSX_EDITION"];
    } else {
      process.env["MSX_EDITION"] = prevEdition;
    }
    if (prevMasterKey === undefined) {
      delete process.env["MSX_MASTER_KEY"];
    } else {
      process.env["MSX_MASTER_KEY"] = prevMasterKey;
    }
    try {
      db.close();
    } catch {
      try {
        db.db.close();
      } catch {
        // ignore
      }
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  await t.test("HKDF derives deterministic, distinct Ed25519 keypairs that sign and verify", () => {
    const k1a = deriveActorEd25519Keypair(101);
    const k1b = deriveActorEd25519Keypair(101);
    const k2 = deriveActorEd25519Keypair(202);

    assert.equal(k1a.publicKey, k1b.publicKey);
    assert.equal(k1a.privateKey, k1b.privateKey);
    assert.notEqual(k1a.publicKey, k2.publicKey);

    const payload = Buffer.from("modelscript-public-db-attestation", "utf8");
    const sig = crypto.sign(null, payload, k1a.privateKey);
    assert.equal(crypto.verify(null, payload, k1a.publicKey, sig), true);
    assert.equal(crypto.verify(null, payload, k2.publicKey, sig), false);
  });

  await t.test("verifyPublicDbSafety passes on a clean database and detects every sensitive violation", () => {
    const cleanReport = verifyPublicDbSafety(db.db);
    assert.equal(cleanReport.ok, true);
    assert.equal(cleanReport.violations.length, 0);

    const placeholderEmail = makePublicPlaceholderEmail("github", "42");
    const tx = db.db.transaction(() => {
      const userRes = db.db
        .prepare(`INSERT INTO users (username, email, password_hash, rsa_private_key) VALUES (?, ?, ?, ?)`)
        .run("leaky_user", "real.person@example.com", "bcrypt-hash", "PRIVATE-KEY-PEM");
      const userId = Number(userRes.lastInsertRowid);

      db.db
        .prepare(`INSERT INTO oauth_accounts (user_id, provider, provider_user_id, access_token) VALUES (?, ?, ?, ?)`)
        .run(userId, "github", "42", "gho_secret_token");

      db.db
        .prepare(`INSERT INTO posts (author_id, content, visibility) VALUES (?, ?, ?)`)
        .run(userId, "secret direct message", "direct");

      db.db
        .prepare(`INSERT INTO spaces (slug, name, owner_type, user_id, visibility) VALUES (?, ?, ?, ?, ?)`)
        .run("secret-space", "Secret Space", "user", userId, "private");

      db.db
        .prepare(`INSERT INTO staff_notes (target_type, target_id, author_id, content) VALUES (?, ?, ?, ?)`)
        .run("user", String(userId), userId, "internal mod note");

      db.db.prepare(`INSERT INTO settings (key, value) VALUES (?, ?)`).run("smtp_password", "hunter2");

      // Simulate legacy space_secrets table with a row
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
        .run("spc_legacy", "jira_api_token", "cipher", "iv", "tag");
    });

    tx();

    const dirtyReport = verifyPublicDbSafety(db.db);
    assert.equal(dirtyReport.ok, false);
    const reasons = dirtyReport.violations.map((v) => `${v.table}:${v.column ?? "*"}`);
    assert.ok(reasons.includes("users:password_hash"));
    assert.ok(reasons.includes("users:email"));
    assert.ok(reasons.includes("users:rsa_private_key"));
    assert.ok(reasons.includes("oauth_accounts:access_token"));
    assert.ok(reasons.includes("posts:visibility"));
    assert.ok(reasons.includes("spaces:visibility"));
    assert.ok(reasons.includes("staff_notes:*"));
    assert.ok(reasons.includes("space_secrets:*"));
    assert.ok(reasons.includes("settings:key"));

    // Clean up injected rows so subsequent tests operate on a clean database
    db.db.exec(`
      DROP TABLE IF EXISTS space_secrets;
      DELETE FROM staff_notes;
      DELETE FROM spaces;
      DELETE FROM posts;
      DELETE FROM oauth_accounts;
      DELETE FROM users;
      DELETE FROM settings WHERE key = 'smtp_password';
    `);
    assert.ok(placeholderEmail.endsWith("@public.modelscript.invalid"));
    assert.equal(verifyPublicDbSafety(db.db).ok, true);
  });

  await t.test("createPublicDbSnapshot fails closed when sensitive rows exist", () => {
    db.db
      .prepare(`INSERT INTO users (username, email, password_hash) VALUES (?, ?, ?)`)
      .run("bad_seed", "leak@example.com", "hash123");

    assert.throws(() => {
      db.createPublicDbSnapshot("should-fail");
    }, /Public-Database Mode schema\/data audit failed/);

    const snapshotDir = path.join(dbDir, "public-snapshots");
    const leftovers = fs.existsSync(snapshotDir) ? fs.readdirSync(snapshotDir) : [];
    assert.equal(leftovers.length, 0, "Failed snapshot must not leave .db or .db.gz artifacts behind");

    db.db.exec(`DELETE FROM users;`);
    assert.equal(verifyPublicDbSafety(db.db).ok, true);
  });

  await t.test(
    "createPublicDbSnapshot creates a verified, compressed SQLite snapshot and exposes public HTTP endpoints",
    async () => {
      const createdUser = db.registerFederatedUser(
        "public_alice",
        makePublicPlaceholderEmail("github", "1001"),
        "github",
        "1001",
      );
      const fedInfo = db.getUserFederationInfo(createdUser.id);
      assert.ok(fedInfo?.ed25519_private_key);
      // Ensure private keys were NOT persisted into SQLite
      const rawUserRow = db.db
        .prepare(`SELECT rsa_private_key, ed25519_private_key FROM users WHERE id = ?`)
        .get(createdUser.id) as { rsa_private_key: string | null; ed25519_private_key: string | null };
      assert.equal(rawUserRow.rsa_private_key, null);
      assert.equal(rawUserRow.ed25519_private_key, null);

      const snapshot = db.createPublicDbSnapshot("daily");
      assert.match(snapshot.fileName, /^modelscript-public-.*-daily\.db\.gz$/);
      assert.match(snapshot.sha256, /^[a-f0-9]{64}$/);
      assert.ok(snapshot.sizeBytes > 0);

      const snapPath = db.resolvePublicDbSnapshotPath(snapshot.fileName);
      assert.ok(snapPath);
      const gzBytes = fs.readFileSync(snapPath);
      const actualSha = crypto.createHash("sha256").update(gzBytes).digest("hex");
      assert.equal(actualSha, snapshot.sha256);

      const decompressed = zlib.gunzipSync(gzBytes);
      const unpackedPath = path.join(tmpDir, "unpacked.db");
      fs.writeFileSync(unpackedPath, decompressed);
      const unpackedDb = new Database(unpackedPath, { readonly: true });
      try {
        const row = unpackedDb.prepare(`SELECT username, email FROM users WHERE id = ?`).get(createdUser.id) as {
          username: string;
          email: string;
        };
        assert.equal(row.username, "public_alice");
        assert.equal(row.email, "public+github+1001@public.modelscript.invalid");
      } finally {
        unpackedDb.close();
      }

      // Capabilities & auth config report edition: "fe"
      const capRes = await request(app).get("/api/v1/instance/capabilities");
      assert.equal(capRes.status, 200);
      assert.equal(capRes.body.edition, "fe");
      assert.equal("publicDbMode" in capRes.body.capabilities, false);

      const authCfgRes = await request(app).get("/api/v1/auth/config");
      assert.equal(authCfgRes.status, 200);
      assert.equal(authCfgRes.body.edition, "fe");
      assert.equal(authCfgRes.body.passwordAuthEnabled, false);

      // Password registration and login are blocked
      const regRes = await request(app).post("/api/v1/auth/register").send({
        username: "blocked_user",
        email: "blocked@example.com",
        password: "Password123!",
        acceptTerms: true,
      });
      assert.equal(regRes.status, 403);

      const loginRes = await request(app).post("/api/v1/auth/login").send({
        email: "blocked@example.com",
        password: "Password123!",
      });
      assert.equal(loginRes.status, 403);

      // Public DB status, list, download, and checksum endpoints
      const statusRes = await request(app).get("/api/v1/public-db/status");
      assert.equal(statusRes.status, 200);
      assert.equal(statusRes.body.enabled, true);
      assert.equal(statusRes.body.schemaGuard.passed, true);
      assert.equal(statusRes.body.snapshotCount, 1);
      assert.equal(statusRes.body.latestSnapshot.fileName, snapshot.fileName);

      const listRes = await request(app).get("/api/v1/public-db/snapshots");
      assert.equal(listRes.status, 200);
      assert.equal(listRes.body.snapshots.length, 1);
      assert.equal(listRes.body.snapshots[0].fileName, snapshot.fileName);

      const latestRes = await request(app)
        .get("/api/v1/public-db/latest.db.gz")
        .buffer(true)
        .parse(parseBinaryResponse);
      assert.equal(latestRes.status, 200);
      assert.equal(latestRes.headers["x-content-sha256"], snapshot.sha256);
      assert.equal(Buffer.compare(latestRes.body as Buffer, gzBytes), 0);

      const shaRes = await request(app).get("/api/v1/public-db/latest.db.gz.sha256");
      assert.equal(shaRes.status, 200);
      assert.equal(shaRes.text.trim(), `${snapshot.sha256}  ${snapshot.fileName}`);

      // Automatic side-effect writes are no-ops and keep DB clean
      db.logAudit({
        actorId: createdUser.id,
        action: "test_noop",
        resourceType: "auth",
        ipAddress: "127.0.0.1",
      });
      db.createNotification(createdUser.id, createdUser.id, "security_alert");
      db.recordUserLocationRequest(createdUser.id, "US");
      assert.equal(verifyPublicDbSafety(db.db).ok, true);

      // User-triggered forbidden table routes return 403
      const waitlistRes = await request(app).post("/api/v1/waitlist/apply").send({ email: "applicant@university.edu" });
      assert.equal(waitlistRes.status, 403);

      const pushRes = await request(app).get("/api/v1/push/vapid-key");
      assert.equal(pushRes.status, 403);

      const userToken = jwt.sign(
        { id: createdUser.id, username: createdUser.username, email: createdUser.email, tokenVersion: 1 },
        JWT_SECRET,
        { expiresIn: "1h" },
      );

      const patRes = await request(app)
        .post("/api/v1/auth/tokens")
        .set("Authorization", `Bearer ${userToken}`)
        .send({ name: "cli-token", scopes: ["packages:read"] });
      assert.equal(patRes.status, 403);

      const reportRes = await request(app)
        .post("/api/v1/social/reports")
        .set("Authorization", `Bearer ${userToken}`)
        .send({ targetType: "post", reason: "spam" });
      assert.equal(reportRes.status, 403);

      const setupStatusRes = await request(app).get("/api/v1/setup/status");
      assert.equal(setupStatusRes.status, 200);
      assert.equal(setupStatusRes.body.needsSetup, false);
      assert.equal(setupStatusRes.body.edition, "fe");

      const setupCompleteRes = await request(app)
        .post("/api/v1/setup/complete")
        .send({
          admin: { username: "attacker", email: "attacker@example.com", password: "StrongPassword123!" },
        });
      assert.equal(setupCompleteRes.status, 403);

      assert.equal(verifyPublicDbSafety(db.db).ok, true);
    },
  );
});
