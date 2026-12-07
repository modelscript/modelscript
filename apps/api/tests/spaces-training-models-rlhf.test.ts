// SPDX-License-Identifier: AGPL-3.0-or-later

import jwt from "jsonwebtoken";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import request from "supertest";

process.env["NODE_ENV"] = "test";

import { createApp } from "../src/app.js";
import { LibraryDatabase } from "../src/database.js";
import { JWT_SECRET, setAuthDatabase } from "../src/middleware/auth-middleware.js";
import { LibraryStorage } from "../src/storage.js";

test("Space-Scoped Training Runs, Model Registry, Dry-Run Dispatch & RLHF Challenges", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "spaces-training-models-rlhf-"));
  const storageDir = path.join(tmpDir, "storage");
  const db = new LibraryDatabase(path.join(tmpDir, "db"));
  const storage = new LibraryStorage(storageDir);
  setAuthDatabase(db);
  const app = createApp({ database: db, storage });

  t.after(() => {
    try {
      db.db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  });

  const owner = db.createUser("space_ml_owner", "space-ml-owner@modelscript.test", "hash_pw", "Space ML Owner");
  const other = db.createUser("space_ml_other", "space-ml-other@modelscript.test", "hash_pw", "Space ML Other");
  const admin = db.createUser("space_ml_admin", "space-ml-admin@modelscript.test", "hash_pw", "Space ML Admin");
  assert.ok(owner && other && admin);
  db.db.prepare(`UPDATE users SET account_type = 'admin' WHERE id = ?`).run(admin.id);

  const ownerAuth = `Bearer ${jwt.sign(
    { id: owner.id, username: owner.username, email: owner.email, accountType: owner.account_type },
    JWT_SECRET,
    { expiresIn: "1h" },
  )}`;
  const otherAuth = `Bearer ${jwt.sign(
    { id: other.id, username: other.username, email: other.email, accountType: other.account_type },
    JWT_SECRET,
    { expiresIn: "1h" },
  )}`;
  const adminAuth = `Bearer ${jwt.sign(
    { id: admin.id, username: admin.username, email: admin.email, role: "admin", accountType: "admin" },
    JWT_SECRET,
    { expiresIn: "1h" },
  )}`;

  const spaceA = db.createSpace({
    slug: "space-alpha-ml",
    name: "Space Alpha ML",
    tagline: "Alpha training space",
    description: "Alpha space for training runs, models, and RLHF",
    ownerType: "user",
    userId: owner.id,
    creatorUserId: owner.id,
    visibility: "public",
    domainPreset: "mechatronics",
  });

  const spaceB = db.createSpace({
    slug: "space-beta-ml",
    name: "Space Beta ML",
    tagline: "Beta training space",
    description: "Beta space for isolation verification",
    ownerType: "user",
    userId: other.id,
    creatorUserId: other.id,
    visibility: "public",
    domainPreset: "systems_general",
  });

  let runSpaceA = "";
  let runSpaceASlurm = "";

  await t.test("1. Creates and filters Space-scoped training runs via ?spaceId=", async () => {
    const createA = await request(app)
      .post("/api/v1/runs")
      .set("Authorization", ownerAuth)
      .send({
        spaceId: spaceA.id,
        recipeName: "@alpha/thermal-control",
        recipeVersion: "1.0.0",
        modelName: "Qwen/Qwen2.5-Coder-1.5B",
        backend: "pytorch",
        hyperparams: { loraRank: 16 },
      })
      .expect(201);

    assert.equal(createA.body.run.spaceId, spaceA.id);
    assert.equal(createA.body.run.status, "queued");
    runSpaceA = createA.body.run.runUid as string;

    const createASlurm = await request(app)
      .post("/api/v1/runs")
      .set("Authorization", adminAuth)
      .send({
        space_id: spaceA.id,
        recipeName: "@alpha/thermal-slurm",
        recipeVersion: "1.1.0",
        modelName: "Qwen/Qwen2.5-Coder-1.5B",
        backend: "slurm",
      })
      .expect(201);

    assert.equal(createASlurm.body.run.spaceId, spaceA.id);
    runSpaceASlurm = createASlurm.body.run.runUid as string;

    const createB = await request(app)
      .post("/api/v1/runs")
      .set("Authorization", otherAuth)
      .send({
        spaceId: spaceB.id,
        recipeName: "@beta/grid-stability",
        backend: "webgpu",
      })
      .expect(201);
    assert.equal(createB.body.run.spaceId, spaceB.id);

    const createUnscoped = await request(app)
      .post("/api/v1/runs")
      .set("Authorization", ownerAuth)
      .send({
        recipeName: "@global/unscoped-run",
        backend: "pytorch",
      })
      .expect(201);
    assert.equal(createUnscoped.body.run.spaceId, null);

    // Filter by spaceA
    const listA = await request(app)
      .get(`/api/v1/runs?spaceId=${encodeURIComponent(spaceA.id)}`)
      .expect(200);
    assert.equal(listA.body.total, 2);
    assert.ok(listA.body.runs.every((r: { spaceId: string | null }) => r.spaceId === spaceA.id));

    // Filter by spaceB
    const listB = await request(app)
      .get(`/api/v1/runs?spaceId=${encodeURIComponent(spaceB.id)}`)
      .expect(200);
    assert.equal(listB.body.total, 1);
    assert.equal(listB.body.runs[0].recipeName, "@beta/grid-stability");

    // Inspect individual run retains spaceId
    const inspectA = await request(app).get(`/api/v1/runs/${runSpaceA}`).expect(200);
    assert.equal(inspectA.body.run.spaceId, spaceA.id);
  });

  await t.test("2. Dry-run dispatch keeps status 'queued' and returns dryRun: true, dispatched: false", async () => {
    const dryRes = await request(app)
      .post(`/api/v1/runs/${runSpaceA}/dispatch`)
      .set("Authorization", ownerAuth)
      .send({})
      .expect(200);

    assert.equal(dryRes.body.success, true);
    assert.equal(dryRes.body.dryRun, true);
    assert.equal(dryRes.body.dispatched, false);
    assert.equal(dryRes.body.run.status, "queued");
    assert.equal(dryRes.body.run.startedAt, null);
    assert.equal(dryRes.body.dispatchPlan.mode, "pytorch-cli");

    const dbRow = db.db.prepare(`SELECT status, started_at FROM training_runs WHERE run_uid = ?`).get(runSpaceA) as {
      status: string;
      started_at: string | null;
    };
    assert.equal(dbRow.status, "queued");
    assert.equal(dbRow.started_at, null);

    // Explicit dryRun: true on slurm run also keeps status 'queued'
    const drySlurm = await request(app)
      .post(`/api/v1/runs/${runSpaceASlurm}/dispatch`)
      .set("Authorization", adminAuth)
      .send({ dryRun: true, submit: true })
      .expect(200);

    assert.equal(drySlurm.body.dryRun, true);
    assert.equal(drySlurm.body.dispatched, false);
    assert.equal(drySlurm.body.run.status, "queued");
    assert.equal(drySlurm.body.dispatchPlan.mode, "slurm-sbatch");

    // Actual sbatch submission transitions to 'running' and returns dryRun: false, dispatched: true
    const fakeBinDir = path.join(tmpDir, "fake-bin");
    fs.mkdirSync(fakeBinDir, { recursive: true });
    fs.writeFileSync(path.join(fakeBinDir, "sbatch"), "#!/usr/bin/env bash\necho 'Submitted batch job 543210'\n", {
      mode: 0o755,
    });
    const prevPath = process.env["PATH"];
    const prevEnabled = process.env["MODELSCRIPT_SLURM_SUBMIT_ENABLED"];
    process.env["PATH"] = `${fakeBinDir}${path.delimiter}${prevPath ?? ""}`;
    process.env["MODELSCRIPT_SLURM_SUBMIT_ENABLED"] = "1";
    try {
      const submitRes = await request(app)
        .post(`/api/v1/runs/${runSpaceASlurm}/dispatch`)
        .set("Authorization", adminAuth)
        .send({ submit: true })
        .expect(200);

      assert.equal(submitRes.body.dryRun, false);
      assert.equal(submitRes.body.dispatched, true);
      assert.equal(submitRes.body.slurmJobId, "543210");
      assert.equal(submitRes.body.run.status, "running");
      assert.equal(submitRes.body.run.slurmJobId, "543210");
      assert.ok(submitRes.body.run.startedAt);
    } finally {
      process.env["PATH"] = prevPath;
      if (prevEnabled === undefined) {
        delete process.env["MODELSCRIPT_SLURM_SUBMIT_ENABLED"];
      } else {
        process.env["MODELSCRIPT_SLURM_SUBMIT_ENABLED"] = prevEnabled;
      }
    }
  });

  await t.test("3. Creates and filters Space-scoped model registry entries via ?spaceId=", async () => {
    const modelA = await request(app)
      .post("/api/v1/models")
      .set("Authorization", ownerAuth)
      .send({
        spaceId: spaceA.id,
        name: "alpha-thermal-core",
        version: "1.0.0",
        kind: "model-core",
        parameterScale: "1.5B",
        retrieverEmbeddingDim: 256,
      })
      .expect(201);

    assert.equal(modelA.body.model.spaceId, spaceA.id);
    assert.equal(modelA.body.model.promotionStage, "draft");

    const modelB = await request(app)
      .post("/api/v1/models")
      .set("Authorization", otherAuth)
      .send({
        spaceId: spaceB.id,
        name: "beta-grid-lora",
        version: "0.2.0",
        kind: "lora-adapter",
        loraRank: 8,
      })
      .expect(201);

    assert.equal(modelB.body.model.spaceId, spaceB.id);

    await request(app)
      .post("/api/v1/models")
      .set("Authorization", ownerAuth)
      .send({
        name: "global-unscoped-core",
        version: "1.0.0",
        kind: "model-core",
      })
      .expect(201);

    const listA = await request(app)
      .get(`/api/v1/models?spaceId=${encodeURIComponent(spaceA.id)}`)
      .expect(200);
    assert.equal(listA.body.total, 1);
    assert.equal(listA.body.models[0].name, "alpha-thermal-core");
    assert.equal(listA.body.models[0].spaceId, spaceA.id);

    const listB = await request(app)
      .get(`/api/v1/models?spaceId=${encodeURIComponent(spaceB.id)}`)
      .expect(200);
    assert.equal(listB.body.total, 1);
    assert.equal(listB.body.models[0].name, "beta-grid-lora");

    const cardA = await request(app).get("/api/v1/models/alpha-thermal-core/1.0.0").expect(200);
    assert.equal(cardA.body.model.spaceId, spaceA.id);
  });

  await t.test("4. Creates and filters Space-scoped RLHF challenges via ?spaceId=", async () => {
    const validScadA = "wall = 3.0;\ncube([20, 10, wall]);";
    const validScadB = "wall = 4.0;\ncube([20, 10, wall]);";

    const chalA = await request(app)
      .post("/api/v1/rlhf/challenges")
      .set("Authorization", ownerAuth)
      .send({
        spaceId: spaceA.id,
        challengeType: "pairwise_arena",
        dialect: "scad",
        title: "Alpha Space Bracket Wall Comparison",
        prompt: "Select the better parametric CAD bracket.",
        candidates: [
          { label: "A", code: validScadA },
          { label: "B", code: validScadB },
        ],
      })
      .expect(201);

    assert.equal(chalA.body.spaceId, spaceA.id);
    const chalAId = chalA.body.id as number;

    const chalB = await request(app)
      .post("/api/v1/rlhf/challenges")
      .set("Authorization", otherAuth)
      .send({
        spaceId: spaceB.id,
        challengeType: "pairwise_arena",
        dialect: "scad",
        title: "Beta Space Plate Comparison",
        prompt: "Select the better base plate.",
        candidates: [
          { label: "A", code: validScadA },
          { label: "B", code: validScadB },
        ],
      })
      .expect(201);

    assert.equal(chalB.body.spaceId, spaceB.id);

    await request(app)
      .post("/api/v1/rlhf/challenges")
      .set("Authorization", ownerAuth)
      .send({
        challengeType: "pairwise_arena",
        dialect: "scad",
        title: "Global Unscoped Challenge",
        prompt: "Unscoped arena item.",
        candidates: [
          { label: "A", code: validScadA },
          { label: "B", code: validScadB },
        ],
      })
      .expect(201);

    const listA = await request(app)
      .get(`/api/v1/rlhf/challenges?spaceId=${encodeURIComponent(spaceA.id)}`)
      .expect(200);
    assert.equal(listA.body.total, 1);
    assert.equal(listA.body.challenges[0].id, chalAId);
    assert.equal(listA.body.challenges[0].spaceId, spaceA.id);
    assert.equal(listA.body.challenges[0].title, "Alpha Space Bracket Wall Comparison");

    const listB = await request(app)
      .get(`/api/v1/rlhf/challenges?spaceId=${encodeURIComponent(spaceB.id)}`)
      .expect(200);
    assert.equal(listB.body.total, 1);
    assert.equal(listB.body.challenges[0].title, "Beta Space Plate Comparison");

    const detailA = await request(app).get(`/api/v1/rlhf/challenges/${chalAId}`).expect(200);
    assert.equal(detailA.body.challenge.spaceId, spaceA.id);

    const queueA = await request(app)
      .get(`/api/v1/rlhf/queue/next?spaceId=${encodeURIComponent(spaceA.id)}`)
      .set("Authorization", otherAuth)
      .expect(200);
    assert.equal(queueA.body.remainingCount, 1);
    assert.equal(queueA.body.challenge.id, chalAId);
    assert.equal(queueA.body.challenge.spaceId, spaceA.id);
  });
});
