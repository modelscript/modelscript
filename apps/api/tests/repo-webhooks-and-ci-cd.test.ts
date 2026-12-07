// SPDX-License-Identifier: AGPL-3.0-or-later

import jwt from "jsonwebtoken";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import request from "supertest";

process.env["NODE_ENV"] = "test";

import { createApp } from "../src/app.js";
import { LibraryDatabase } from "../src/database.js";
import { JWT_SECRET } from "../src/middleware/auth-middleware.js";
import { LibraryStorage } from "../src/storage.js";

test("Stored Repository Webhooks Removed Across All Editions (410 Gone)", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "webhook-test-"));
  const dbDir = path.join(tmpDir, "db");
  const storageDir = path.join(tmpDir, "storage");
  fs.mkdirSync(dbDir, { recursive: true });
  fs.mkdirSync(storageDir, { recursive: true });

  const db = new LibraryDatabase(dbDir);
  const storage = new LibraryStorage(storageDir);
  const app = createApp({ database: db, storage });

  t.after(() => {
    try {
      db.db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error
    }
  });

  const alice = db.createUser("alice", "alice@example.com", "hash", { emailVerified: true });
  const aliceToken = jwt.sign({ id: alice.id, username: alice.username }, JWT_SECRET);

  db.linkRepo(alice.id, "github", "123456", "alice/modelica-chassis", "main", "Vehicle dynamics modeling");
  const aliceRepos = db.getLinkedRepos(alice.id);
  const repoId = aliceRepos[0]!.id;
  assert.ok(repoId);

  await t.test("repo_webhooks and webhook_deliveries tables do not exist", () => {
    const tables = db.db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('repo_webhooks', 'webhook_deliveries')`,
      )
      .all();
    assert.strictEqual(tables.length, 0);
  });

  await t.test("GET/POST/DELETE /api/v1/repos/:id/webhooks return 410 Gone", async () => {
    await request(app)
      .post(`/api/v1/repos/${repoId}/webhooks`)
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({ provider: "github", secret: "should-not-be-stored" })
      .expect(410);

    await request(app).get(`/api/v1/repos/${repoId}/webhooks`).set("Authorization", `Bearer ${aliceToken}`).expect(410);

    await request(app)
      .delete(`/api/v1/repos/${repoId}/webhooks/1`)
      .set("Authorization", `Bearer ${aliceToken}`)
      .expect(410);
  });

  await t.test("POST /api/v1/webhooks/incoming/:provider returns 410 Gone", async () => {
    await request(app)
      .post("/api/v1/webhooks/incoming/github")
      .set("x-github-event", "push")
      .send({ repository: { full_name: "alice/modelica-chassis" }, ref: "refs/tags/v1.0.0" })
      .expect(410);

    await request(app)
      .post("/api/v1/webhooks/incoming/gitlab")
      .set("x-gitlab-event", "Tag Push Hook")
      .send({ project: { path_with_namespace: "alice/modelica-chassis" }, ref: "refs/tags/v1.0.0" })
      .expect(410);
  });
});
