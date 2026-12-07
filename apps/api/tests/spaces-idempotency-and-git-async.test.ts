// SPDX-License-Identifier: AGPL-3.0-or-later

import express from "express";
import jwt from "jsonwebtoken";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import request from "supertest";

process.env["NODE_ENV"] = "test";

import { LibraryDatabase } from "../src/database.js";
import { JWT_SECRET, setAuthDatabase } from "../src/middleware/auth-middleware.js";
import { createIdempotencyMiddleware } from "../src/middleware/idempotency.js";
import { spacesRouter } from "../src/routes/spaces.js";
import {
  commitFilesToBareGitVaultAsync,
  createSpaceGitBranch,
  ensureSpaceGitVaultInitialized,
  mergeSpaceGitBranchesAsync,
  readSpaceGitFileAtRefAsync,
  withSpaceGitRepoLock,
} from "../src/services/spaces/space-git-vault.js";

test("Idempotency-Key middleware behavior (400 long key, 409 in-flight, 5xx non-caching, TTL, LRU, close cleanup)", async (t) => {
  await t.test(
    "rejects keys > 256 chars, returns 409 for concurrent in-flight, skips caching 5xx, and cleans up on abort",
    async () => {
      const app = express();
      app.use(express.json());

      let execCount = 0;
      let releaseFirst!: () => void;
      const firstBlocked = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let firstStarted!: () => void;
      const waitFirstStarted = new Promise<void>((resolve) => {
        firstStarted = resolve;
      });

      const mw = createIdempotencyMiddleware({ ttlMs: 5000, maxEntries: 2 });

      app.post("/items", mw, async (req, res) => {
        execCount++;
        const mode = req.body?.mode;
        if (mode === "block") {
          firstStarted();
          await firstBlocked;
          res.status(201).json({ count: execCount });
          return;
        }
        if (mode === "fail500") {
          res.status(500).json({ error: "boom", count: execCount });
          return;
        }
        if (mode === "text") {
          res.status(200).send(`plain-${execCount}`);
          return;
        }
        res.status(201).json({ count: execCount, tag: req.body?.tag ?? null });
      });

      // 1. Key > 256 chars -> 400
      const tooLong = "k".repeat(257);
      const badRes = await request(app).post("/items").set("Idempotency-Key", tooLong).send({}).expect(400);
      assert.equal(badRes.body.error, "Idempotency-Key must be at most 256 characters");
      assert.equal(execCount, 0);

      // 2. Absent key passes through every time
      const noKey1 = await request(app).post("/items").send({ tag: "a" }).expect(201);
      const noKey2 = await request(app).post("/items").send({ tag: "b" }).expect(201);
      assert.equal(noKey1.body.count, 1);
      assert.equal(noKey2.body.count, 2);

      // 3. Concurrent in-flight request -> 409
      const inflightKey = "inflight-key-1";
      const p1 = request(app)
        .post("/items")
        .set("Idempotency-Key", inflightKey)
        .send({ mode: "block" })
        .then((res) => res);
      await waitFirstStarted;
      const dupRes = await request(app)
        .post("/items")
        .set("Idempotency-Key", inflightKey)
        .send({ mode: "block" })
        .expect(409);
      assert.equal(dupRes.body.error, "A request with this Idempotency-Key is already in progress");
      releaseFirst();
      const r1 = await p1;
      assert.equal(r1.status, 201);
      assert.equal(r1.body.count, 3);

      // After completion, same key replays cleanly
      const replayR1 = await request(app)
        .post("/items")
        .set("Idempotency-Key", inflightKey)
        .send({ mode: "block" })
        .expect(201);
      assert.equal(replayR1.headers["idempotency-replayed"], "true");
      assert.equal(replayR1.body.count, 3);

      // 4. 5xx responses are not cached
      const errKey = "err-key-1";
      const fail1 = await request(app)
        .post("/items")
        .set("Idempotency-Key", errKey)
        .send({ mode: "fail500" })
        .expect(500);
      assert.equal(fail1.body.count, 4);
      const retryAfter500 = await request(app)
        .post("/items")
        .set("Idempotency-Key", errKey)
        .send({ tag: "ok" })
        .expect(201);
      assert.equal(retryAfter500.headers["idempotency-replayed"], undefined);
      assert.equal(retryAfter500.body.count, 5);

      // 5. res.send string replay
      const textKey = "text-key-1";
      const txt1 = await request(app).post("/items").set("Idempotency-Key", textKey).send({ mode: "text" }).expect(200);
      assert.equal(txt1.text, "plain-6");
      const txt2 = await request(app).post("/items").set("Idempotency-Key", textKey).send({ mode: "text" }).expect(200);
      assert.equal(txt2.headers["idempotency-replayed"], "true");
      assert.equal(txt2.text, "plain-6");

      // 6. LRU eviction when maxEntries (2) is exceeded: inflightKey & errKey were oldest; textKey and evictKey remain
      await request(app).post("/items").set("Idempotency-Key", "evict-trigger").send({}).expect(201);
      const afterEvict = await request(app).post("/items").set("Idempotency-Key", inflightKey).send({}).expect(201);
      assert.equal(afterEvict.headers["idempotency-replayed"], undefined);
      assert.equal(afterEvict.body.count, 8);
    },
  );

  await t.test("cleans up in-flight marker when client aborts before response", async () => {
    const app = express();
    const mw = createIdempotencyMiddleware();
    let abortedEntered!: () => void;
    const waitAbortedEntered = new Promise<void>((resolve) => {
      abortedEntered = resolve;
    });
    let calls = 0;

    app.post("/abortable", mw, (_req, res) => {
      calls++;
      if (calls === 1) {
        abortedEntered();
        // Leave response open until client aborts
        return;
      }
      res.status(201).json({ ok: true, calls });
    });

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };

    try {
      const abortKey = "abort-cleanup-key";
      const clientReq = http.request({
        host: "127.0.0.1",
        port: addr.port,
        path: "/abortable",
        method: "POST",
        headers: { "Idempotency-Key": abortKey },
      });
      clientReq.on("error", () => {
        // Expected on destroy
      });
      clientReq.end();

      await waitAbortedEntered;
      clientReq.destroy();

      // Wait briefly for server socket 'close' event to propagate
      await new Promise((resolve) => setTimeout(resolve, 40));

      const retryRes = await request(app).post("/abortable").set("Idempotency-Key", abortKey).expect(201);
      assert.equal(retryRes.body.ok, true);
      assert.equal(retryRes.body.calls, 2);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

test("Spaces API Idempotency-Key replay on POST /api/v1/spaces and POST /:namespace/:slug/issues", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ms-idem-spaces-"));
  const gitDir = path.join(tmpDir, "git-repos");
  process.env["GIT_REPOS_DIR"] = gitDir;

  const db = new LibraryDatabase(tmpDir);
  setAuthDatabase(db);

  const user1 = db.createUser("idem_alice", "alice@modelscript.org", "hash", { emailVerified: true });
  const user2 = db.createUser("idem_bob", "bob@modelscript.org", "hash", { emailVerified: true });

  const signToken = (u: { id: number; username: string; email: string }) =>
    jwt.sign({ id: u.id, username: u.username, email: u.email, account_type: "user" }, JWT_SECRET);

  const token1 = signToken(user1);
  const token2 = signToken(user2);

  const app = express();
  app.use(express.json());
  app.use("/api/v1/spaces", spacesRouter(db));

  t.after(() => {
    try {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  });

  await t.test(
    "POST /api/v1/spaces replays exact same Space with Idempotency-Replayed: true and creates only 1 DB row",
    async () => {
      const idemKey = `space-create-${crypto.randomUUID()}`;
      const payload = {
        slug: "thermal-twin",
        name: "Thermal Twin",
        description: "Idempotent space creation test",
        visibility: "public",
        domainPreset: "mechatronics",
      };

      const res1 = await request(app)
        .post("/api/v1/spaces")
        .set("Authorization", `Bearer ${token1}`)
        .set("Idempotency-Key", idemKey)
        .send(payload)
        .expect(201);

      assert.equal(res1.headers["idempotency-replayed"], undefined);
      assert.ok(res1.body.space?.id);

      const res2 = await request(app)
        .post("/api/v1/spaces")
        .set("Authorization", `Bearer ${token1}`)
        .set("Idempotency-Key", idemKey)
        .send(payload)
        .expect(201);

      assert.equal(res2.headers["idempotency-replayed"], "true");
      assert.equal(res2.body.space.id, res1.body.space.id);
      assert.deepEqual(res2.body, res1.body);

      const rows = db.db
        .prepare(`SELECT id FROM spaces WHERE slug = ? AND user_id = ?`)
        .all("thermal-twin", user1.id) as { id: string }[];
      assert.equal(rows.length, 1);

      // Different authenticated user with the same Idempotency-Key does NOT hit user1's cache
      const resUser2 = await request(app)
        .post("/api/v1/spaces")
        .set("Authorization", `Bearer ${token2}`)
        .set("Idempotency-Key", idemKey)
        .send(payload)
        .expect(201);

      assert.equal(resUser2.headers["idempotency-replayed"], undefined);
      assert.notEqual(resUser2.body.space.id, res1.body.space.id);
    },
  );

  await t.test(
    "POST /:namespace/:slug/issues replays exact same Issue with Idempotency-Replayed: true and creates only 1 DB row",
    async () => {
      const space = db.getSpaceByNamespaceAndSlug(user1.username, "thermal-twin");
      assert.ok(space);

      const issueKey = `issue-create-${crypto.randomUUID()}`;
      const issuePayload = {
        title: "Coolant pump cavitation under high load",
        description: "Observed pressure oscillation at 3200 RPM",
        severity: "major",
        impactedModels: ["models/StarterModel.mo"],
        labels: ["fluid", "critical"],
      };

      const res1 = await request(app)
        .post(`/api/v1/spaces/${user1.username}/${space.slug}/issues`)
        .set("Authorization", `Bearer ${token1}`)
        .set("Idempotency-Key", issueKey)
        .send(issuePayload)
        .expect(201);

      assert.equal(res1.headers["idempotency-replayed"], undefined);
      assert.ok(res1.body.issue?.id);

      const res2 = await request(app)
        .post(`/api/v1/spaces/${user1.username}/${space.slug}/issues`)
        .set("Authorization", `Bearer ${token1}`)
        .set("Idempotency-Key", issueKey)
        .send(issuePayload)
        .expect(201);

      assert.equal(res2.headers["idempotency-replayed"], "true");
      assert.equal(res2.body.issue.id, res1.body.issue.id);
      assert.deepEqual(res2.body, res1.body);

      const issues = db.getSpaceIssues(space.id);
      assert.equal(issues.length, 1);
      assert.equal(issues[0]!.id, res1.body.issue.id);
    },
  );
});

test("Async Git Vault: withSpaceGitRepoLock, commitFilesToBareGitVaultAsync, readSpaceGitFileAtRefAsync & mergeSpaceGitBranchesAsync", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ms-git-async-"));
  process.env["GIT_REPOS_DIR"] = path.join(tmpDir, "git-repos");

  t.after(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  });

  await t.test(
    "withSpaceGitRepoLock serializes same-repo mutations while allowing distinct repos in parallel",
    async () => {
      const repoA = path.join(tmpDir, "repo-a.git");
      const repoAVariant = path.join(tmpDir, ".", "repo-a.git");
      const repoB = path.join(tmpDir, "repo-b.git");

      const events: string[] = [];
      let activeA = 0;
      let maxActiveA = 0;

      let releaseA1!: () => void;
      const a1Gate = new Promise<void>((resolve) => {
        releaseA1 = resolve;
      });
      let a1Started!: () => void;
      const waitA1Started = new Promise<void>((resolve) => {
        a1Started = resolve;
      });

      const pA1 = withSpaceGitRepoLock(repoA, async () => {
        activeA++;
        maxActiveA = Math.max(maxActiveA, activeA);
        events.push("A1-start");
        a1Started();
        await a1Gate;
        events.push("A1-end");
        activeA--;
        return "A1";
      });

      await waitA1Started;

      // Enqueue second task on same repo (via unnormalized path) and a task on repoB while A1 is blocked
      const pA2 = withSpaceGitRepoLock(repoAVariant, async () => {
        activeA++;
        maxActiveA = Math.max(maxActiveA, activeA);
        events.push("A2-start");
        events.push("A2-end");
        activeA--;
        return "A2";
      });

      // Repo B must NOT be blocked by Repo A
      const resB = await withSpaceGitRepoLock(repoB, async () => {
        events.push("B-run");
        return "B";
      });
      assert.equal(resB, "B");
      assert.deepEqual(events, ["A1-start", "B-run"]);

      releaseA1();
      const [resA1, resA2] = await Promise.all([pA1, pA2]);
      assert.equal(resA1, "A1");
      assert.equal(resA2, "A2");
      assert.equal(maxActiveA, 1);
      assert.deepEqual(events, ["A1-start", "B-run", "A1-end", "A2-start", "A2-end"]);
    },
  );

  await t.test("concurrent commitFilesToBareGitVaultAsync calls serialize cleanly with zero lost commits", async () => {
    const init = ensureSpaceGitVaultInitialized({
      namespace: "async_org",
      slug: "concurrent-vault",
      name: "Concurrent Vault",
      domainPreset: "mechatronics",
      defaultBranch: "main",
    });
    assert.ok(init.repoPath);
    const repoPath = init.repoPath;

    const totalCommits = 8;
    const commitPromises = Array.from({ length: totalCommits }, (_, i) =>
      commitFilesToBareGitVaultAsync({
        repoPath,
        branch: "main",
        message: `feat: concurrent async commit #${i}`,
        files: {
          [`models/concurrent/Module_${i}.mo`]: `model Module_${i}\n  parameter Real k = ${i}.0;\nend Module_${i};\n`,
        },
      }),
    );

    const shas = await Promise.all(commitPromises);
    for (const sha of shas) {
      assert.ok(sha && /^[a-f0-9]{40}$/.test(sha), `Expected valid 40-char commit SHA, got ${String(sha)}`);
    }
    assert.equal(new Set(shas).size, totalCommits);

    // Every single concurrently committed file must be present in the final main tree
    const readme = await readSpaceGitFileAtRefAsync({ repoPath, ref: "main", filePath: "README.md" });
    assert.ok(readme && readme.includes("Concurrent Vault"));

    for (let i = 0; i < totalCommits; i++) {
      const content = await readSpaceGitFileAtRefAsync({
        repoPath,
        ref: "main",
        filePath: `models/concurrent/Module_${i}.mo`,
      });
      assert.equal(
        content,
        `model Module_${i}\n  parameter Real k = ${i}.0;\nend Module_${i};\n`,
        `Missing or corrupted file from concurrent commit #${i}`,
      );
    }

    // Also test mergeSpaceGitBranchesAsync
    const branchRes = createSpaceGitBranch({ repoPath, branchName: "eco/async-merge", fromRef: "main" });
    assert.equal(branchRes.success, true);

    const ecoCommitSha = await commitFilesToBareGitVaultAsync({
      repoPath,
      branch: "eco/async-merge",
      message: "feat: eco branch file",
      files: {
        "models/eco/MergedSubsystem.mo": "model MergedSubsystem\nend MergedSubsystem;\n",
      },
    });
    assert.ok(ecoCommitSha);

    const mergeRes = await mergeSpaceGitBranchesAsync({
      repoPath,
      sourceBranch: "eco/async-merge",
      targetBranch: "main",
      message: "Merge eco/async-merge into main",
    });
    assert.equal(mergeRes.success, true);
    assert.ok(mergeRes.commitSha && /^[a-f0-9]{40}$/.test(mergeRes.commitSha));

    const mergedFile = await readSpaceGitFileAtRefAsync({
      repoPath,
      ref: "main",
      filePath: "models/eco/MergedSubsystem.mo",
    });
    assert.equal(mergedFile, "model MergedSubsystem\nend MergedSubsystem;\n");
  });
});
