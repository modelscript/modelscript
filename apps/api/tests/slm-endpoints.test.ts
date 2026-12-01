// SPDX-License-Identifier: AGPL-3.0-or-later

import jwt from "jsonwebtoken";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import request from "supertest";

process.env["NODE_ENV"] = "test";

import type { SlmTrainingRecipeV1 } from "@modelscript/runtime";
import { createApp } from "../src/app.js";
import { LibraryDatabase } from "../src/database.js";
import { JWT_SECRET } from "../src/middleware/auth-middleware.js";
import { LibraryStorage } from "../src/storage.js";

function makeAuthHeader(user: { id: number; username: string; email: string; account_type: string }): string {
  return `Bearer ${jwt.sign(
    { id: user.id, username: user.username, email: user.email, accountType: user.account_type },
    JWT_SECRET,
    { expiresIn: "1h" },
  )}`;
}

function makeValidSlmRecipe(overrides: Partial<SlmTrainingRecipeV1> = {}): SlmTrainingRecipeV1 {
  return {
    schema: "modelscript.slm-recipe.v1",
    id: "modelica-nano-42m",
    name: "Modelica Nano 42M",
    target: "hpc-slurm",
    model: {
      mode: "nano-scratch",
      arch: "llama",
      vocabSize: 4096,
      dim: 512,
      nLayers: 8,
      nHeads: 8,
      nKvHeads: 4,
      ffnDim: 1536,
      seqLen: 1024,
    },
    pretrain: {
      datasetRefs: ["shard://modelica-pretrain-v1"],
      steps: 1000,
      microBatchSize: 2,
      gradAccumSteps: 4,
      lr: 3e-4,
    },
    sft: {
      qaPackRefs: ["/api/v1/rlhf/sft-pack?verifiedOnly=true"],
      requireCompilerVerified: true,
      minUpvotes: 1,
      epochs: 2,
      lr: 1e-4,
    },
    rlvr: {
      algorithm: "grpo",
      envRefs: [{ envId: "modelica-dae-env", version: "1.0.0", seedRange: [0, 99] }],
      groupSize: 4,
      maxCompletionTokens: 512,
      klBeta: 0.04,
      steps: 200,
      lr: 5e-5,
    },
    export: {
      format: "gguf-q4_0",
      generateOllamaModelfile: true,
      registerInEditorChat: true,
    },
    ...overrides,
  };
}

test("Stream 3 SLM Endpoints: GET /api/v1/rlhf/sft-pack & POST /api/v1/runs/slm-recipe/dispatch", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "slm-endpoints-test-"));
  const storageDir = path.join(tmpDir, "storage");
  const db = new LibraryDatabase(tmpDir);
  const storage = new LibraryStorage(storageDir);
  const app = createApp({ database: db, storage });

  t.after(() => {
    try {
      db.db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  });

  const alice = db.createUser("slm_alice", "slm-alice@modelscript.test", "hash_pw", "Alice SLM");
  const bob = db.createUser("slm_bob", "slm-bob@modelscript.test", "hash_pw", "Bob SLM");
  const carol = db.createUser("slm_carol", "slm-carol@modelscript.test", "hash_pw", "Carol SLM");
  const admin = db.createUser("slm_admin", "slm-admin@modelscript.test", "hash_pw", { accountType: "admin" });
  assert.ok(alice && bob && carol && admin);

  const aliceAuth = makeAuthHeader(alice);
  const bobAuth = makeAuthHeader(bob);
  const carolAuth = makeAuthHeader(carol);
  const adminAuth = makeAuthHeader(admin);

  await t.test("GET /api/v1/rlhf/sft-pack returns empty examples gracefully when database has no records", async () => {
    const res = await request(app).get("/api/v1/rlhf/sft-pack").expect(200);
    assert.equal(res.body.schema, "modelscript.sft-qa-pack.v1");
    assert.equal(res.body.count, 0);
    assert.deepEqual(res.body.examples, []);
  });

  await t.test("GET /api/v1/rlhf/sft-pack filters by verifiedOnly, minUpvotes, dialect, and limit", async () => {
    // 1. Pairwise Modelica challenge with verified winner and 3 upvotes (votes)
    const moChallenge = await request(app)
      .post("/api/v1/rlhf/challenges")
      .set("Authorization", aliceAuth)
      .send({
        challengeType: "pairwise_arena",
        dialect: "modelica",
        title: "Simple RC circuit DAE",
        prompt: "Write a valid Modelica RC model with voltage v and equation der(v) = -v.",
        candidates: [
          {
            label: "A",
            code: "model RC\n  Real v(start=1.0);\nequation\n  der(v) = -v;\nend RC;",
          },
          {
            label: "B",
            code: "model BrokenRC\n  Real v;\nequation\nend BrokenRC;",
          },
        ],
      })
      .expect(201);

    const moCandAId = moChallenge.body.candidates[0].id as number;
    for (const auth of [aliceAuth, bobAuth, carolAuth]) {
      await request(app)
        .post(`/api/v1/rlhf/challenges/${moChallenge.body.id}/annotate`)
        .set("Authorization", auth)
        .send({ preferredCandidateId: moCandAId, preferenceOutcome: "candidate" })
        .expect(200);
    }

    // 2. Pairwise OpenSCAD challenge with verified winner and 1 vote
    const scadChallenge = await request(app)
      .post("/api/v1/rlhf/challenges")
      .set("Authorization", aliceAuth)
      .send({
        challengeType: "pairwise_arena",
        dialect: "scad",
        title: "Parametric plate",
        prompt: "Create a 20x10x3mm OpenSCAD mounting plate.",
        candidates: [
          { label: "A", code: "wall_thickness = 3.0; cube([20, 10, wall_thickness]);" },
          { label: "B", code: "wall_thickness = -2.0; cube([20, 10, wall_thickness]);" },
        ],
      })
      .expect(201);

    const scadCandAId = scadChallenge.body.candidates[0].id as number;
    await request(app)
      .post(`/api/v1/rlhf/challenges/${scadChallenge.body.id}/annotate`)
      .set("Authorization", aliceAuth)
      .send({ preferredCandidateId: scadCandAId, preferenceOutcome: "candidate" })
      .expect(200);

    // 3. Pairwise OpenSCAD challenge where winning_candidate_id is unverified (Gate 3 fail) with 2 votes
    const unverifiedScad = await request(app)
      .post("/api/v1/rlhf/challenges")
      .set("Authorization", aliceAuth)
      .send({
        challengeType: "pairwise_arena",
        dialect: "scad",
        title: "Invalid negative thickness challenge",
        prompt: "Create a bracket with wall_thickness.",
        candidates: [
          { label: "A", code: "wall_thickness = -1.5; cube([10, 10, wall_thickness]);" },
          { label: "B", code: "wall_thickness = 2.5; cube([10, 10, wall_thickness]);" },
        ],
      })
      .expect(201);

    const badCandId = unverifiedScad.body.candidates[0].id as number;
    for (const auth of [aliceAuth, bobAuth]) {
      await request(app)
        .post(`/api/v1/rlhf/challenges/${unverifiedScad.body.id}/annotate`)
        .set("Authorization", auth)
        .send({ preferredCandidateId: badCandId, preferenceOutcome: "candidate" })
        .expect(200);
    }

    // 4. Fix-It Bounty linked to a post with 5 likes (upvotes = 5)
    const postInfo = db.db
      .prepare(`INSERT INTO posts (author_id, content, like_count, visibility) VALUES (?, ?, ?, 'public')`)
      .run(alice.id, "Fix-It bounty for Modelica thermal resistor", 5);
    const bountyChallenge = await request(app)
      .post("/api/v1/rlhf/challenges")
      .set("Authorization", aliceAuth)
      .send({
        challengeType: "fix_it_bounty",
        dialect: "modelica",
        postId: Number(postInfo.lastInsertRowid),
        title: "Fix under-constrained thermal resistor",
        prompt: "Fix the missing equation in ThermalRes.",
        sourceCode: "model ThermalRes\n  Real T;\nequation\nend ThermalRes;",
      })
      .expect(201);

    await request(app)
      .post(`/api/v1/rlhf/challenges/${bountyChallenge.body.id}/annotate`)
      .set("Authorization", bobAuth)
      .send({
        fixedCode: "model ThermalRes\n  Real T(start=300);\nequation\n  der(T) = 0;\nend ThermalRes;",
      })
      .expect(200);

    // 5. Honeypot challenge (must always be excluded from training pack)
    const honeypot = await request(app)
      .post("/api/v1/rlhf/challenges")
      .set("Authorization", aliceAuth)
      .send({
        challengeType: "pairwise_arena",
        dialect: "modelica",
        title: "Honeypot calibration",
        prompt: "Honeypot prompt",
        isHoneypot: true,
        goldAnswer: { preferredLabel: "A" },
        candidates: [
          { label: "A", code: "model HP\n  Real x;\nequation\n  x = 1;\nend HP;" },
          { label: "B", code: "model HP\n  Real x;\nequation\nend HP;" },
        ],
      })
      .expect(201);
    await request(app)
      .post(`/api/v1/rlhf/challenges/${honeypot.body.id}/annotate`)
      .set("Authorization", aliceAuth)
      .send({ preferredCandidateId: honeypot.body.candidates[0].id, preferenceOutcome: "candidate" })
      .expect(200);

    // Default query: verifiedOnly=true, minUpvotes=0 -> 3 verified examples (bounty=5, mo=3, scad=1)
    const defaultRes = await request(app).get("/api/v1/rlhf/sft-pack").expect(200);
    assert.equal(defaultRes.body.schema, "modelscript.sft-qa-pack.v1");
    assert.equal(defaultRes.body.count, 3);
    assert.equal(defaultRes.body.examples.length, 3);
    assert.deepEqual(
      defaultRes.body.examples.map((e: { upvotes: number }) => e.upvotes),
      [5, 3, 1],
    );
    for (const ex of defaultRes.body.examples) {
      assert.equal(typeof ex.id, "string");
      assert.equal(typeof ex.question, "string");
      assert.equal(typeof ex.answer, "string");
      assert.equal(ex.compilerVerified, true);
      assert.ok(!ex.question.includes("Honeypot"));
    }

    // verifiedOnly=false includes the unverified scad example (upvotes=2)
    const unverifiedRes = await request(app).get("/api/v1/rlhf/sft-pack").query({ verifiedOnly: "false" }).expect(200);
    assert.equal(unverifiedRes.body.count, 4);
    assert.ok(unverifiedRes.body.examples.some((e: { compilerVerified: boolean }) => e.compilerVerified === false));

    // minUpvotes=2 filters out the 1-upvote scad example
    const minUpvotesRes = await request(app).get("/api/v1/rlhf/sft-pack").query({ minUpvotes: "2" }).expect(200);
    assert.equal(minUpvotesRes.body.count, 2);
    assert.ok(minUpvotesRes.body.examples.every((e: { upvotes: number }) => e.upvotes >= 2));

    // dialect=modelica filters to only Modelica examples
    const modelicaRes = await request(app).get("/api/v1/rlhf/sft-pack").query({ dialect: "modelica" }).expect(200);
    assert.equal(modelicaRes.body.count, 2);
    assert.ok(modelicaRes.body.examples.every((e: { dialect: string }) => e.dialect === "modelica"));

    // dialect=scad & verifiedOnly=false returns both scad examples
    const scadRes = await request(app)
      .get("/api/v1/rlhf/sft-pack")
      .query({ dialect: "scad", verifiedOnly: "false" })
      .expect(200);
    assert.equal(scadRes.body.count, 2);
    assert.ok(scadRes.body.examples.every((e: { dialect: string }) => e.dialect === "scad"));

    // limit=1 returns top-upvoted item only
    const limitedRes = await request(app).get("/api/v1/rlhf/sft-pack").query({ limit: "1" }).expect(200);
    assert.equal(limitedRes.body.count, 1);
    assert.equal(limitedRes.body.examples[0].upvotes, 5);
  });

  await t.test(
    "POST /api/v1/runs/slm-recipe/dispatch validates SlmTrainingRecipeV1 and returns Slurm dispatch plan",
    async () => {
      const validRecipe = makeValidSlmRecipe({ id: "recipe/nano.v1" });
      await request(app).post("/api/v1/runs/slm-recipe/dispatch").send(validRecipe).expect(401);
      const res = await request(app)
        .post("/api/v1/runs/slm-recipe/dispatch")
        .set("Authorization", aliceAuth)
        .send(validRecipe)
        .expect(201);

      assert.equal(typeof res.body.runUid, "string");
      assert.match(res.body.runUid, /^slm_recipe_nano_v1_[0-9a-f]{8}$/);
      assert.equal(res.body.submissionMode, "script-only");
      assert.equal(res.body.slurmJobId, undefined);
      assert.equal(res.body.recipeId, "recipe/nano.v1");
      assert.equal(res.body.status, "queued");
      assert.equal(res.body.backend, "slurm");
      assert.match(res.body.command, /torchrun/);
      assert.match(res.body.command, /--slm-recipe slm-recipe\.json --output-dir checkpoints\/recipe_nano_v1/);
      assert.match(res.body.slurmScript, /^#!\/usr\/bin\/env bash/);
      assert.match(res.body.slurmScript, /#SBATCH --job-name=msx_recipe_nano_v1/);
      assert.match(res.body.slurmScript, /--slm-recipe slm-recipe\.json --output-dir checkpoints\/recipe_nano_v1/);
      assert.deepEqual(res.body.recipe, validRecipe);

      const inserted = db.db
        .prepare(
          "SELECT run_uid, recipe_name, model_name, backend, status, slurm_job_id FROM training_runs WHERE run_uid = ?",
        )
        .get(res.body.runUid as string) as
        | {
            run_uid: string;
            recipe_name: string;
            model_name: string;
            backend: string;
            status: string;
            slurm_job_id: string | null;
          }
        | undefined;
      assert.ok(inserted);
      assert.equal(inserted.run_uid, res.body.runUid);
      assert.equal(inserted.recipe_name, validRecipe.name);
      assert.equal(inserted.model_name, validRecipe.id);
      assert.equal(inserted.backend, "slurm");
      assert.equal(inserted.status, "queued");
      assert.equal(inserted.slurm_job_id, null);
    },
  );

  await t.test("POST /api/v1/runs/slm-recipe/dispatch supports wrapped { recipe, submitSlurm } envelope", async () => {
    const validRecipe = makeValidSlmRecipe({ id: "recipe/wrapped.v1" });
    const res = await request(app)
      .post("/api/v1/runs/slm-recipe/dispatch")
      .set("Authorization", aliceAuth)
      .send({ recipe: validRecipe, submitSlurm: false })
      .expect(201);

    assert.equal(typeof res.body.runUid, "string");
    assert.match(res.body.runUid, /^slm_recipe_wrapped_v1_[0-9a-f]{8}$/);
    assert.equal(res.body.submissionMode, "script-only");
    assert.equal(res.body.slurmJobId, undefined);
    assert.equal(res.body.recipeId, "recipe/wrapped.v1");
    assert.equal(res.body.status, "queued");
    assert.equal(res.body.backend, "slurm");
    assert.match(res.body.command, /--slm-recipe slm-recipe\.json --output-dir checkpoints\/recipe_wrapped_v1/);
    assert.match(res.body.slurmScript, /^#!\/usr\/bin\/env bash/);
    assert.deepEqual(res.body.recipe, validRecipe);

    const inserted = db.db
      .prepare("SELECT run_uid, recipe_name, backend, status FROM training_runs WHERE run_uid = ?")
      .get(res.body.runUid as string) as
      { run_uid: string; recipe_name: string; backend: string; status: string } | undefined;
    assert.ok(inserted);
    assert.equal(inserted.run_uid, res.body.runUid);
    assert.equal(inserted.recipe_name, validRecipe.name);
    assert.equal(inserted.backend, "slurm");
    assert.equal(inserted.status, "queued");

    // Non-admin user cannot pass submitSlurm: true
    await request(app)
      .post("/api/v1/runs/slm-recipe/dispatch")
      .set("Authorization", aliceAuth)
      .send({ recipe: validRecipe, submitSlurm: true })
      .expect(403);

    // submitSlurm: true still falls back to script-only when MODELSCRIPT_SLURM_SUBMIT_ENABLED !== "1"
    const prevEnabled = process.env["MODELSCRIPT_SLURM_SUBMIT_ENABLED"];
    delete process.env["MODELSCRIPT_SLURM_SUBMIT_ENABLED"];
    try {
      const disabledRes = await request(app)
        .post("/api/v1/runs/slm-recipe/dispatch")
        .set("Authorization", adminAuth)
        .send({ recipe: validRecipe, submitSlurm: true })
        .expect(201);
      assert.equal(disabledRes.body.submissionMode, "script-only");
      assert.equal(disabledRes.body.slurmJobId, undefined);
    } finally {
      if (prevEnabled !== undefined) {
        process.env["MODELSCRIPT_SLURM_SUBMIT_ENABLED"] = prevEnabled;
      }
    }

    // submitSlurm: true with MODELSCRIPT_SLURM_SUBMIT_ENABLED=1 invokes sbatch and captures slurmJobId
    const fakeBinDir = path.join(tmpDir, "fake-slurm-bin");
    fs.mkdirSync(fakeBinDir, { recursive: true });
    const fakeSbatchPath = path.join(fakeBinDir, "sbatch");
    fs.writeFileSync(fakeSbatchPath, "#!/usr/bin/env bash\necho 'Submitted batch job 987654'\n", { mode: 0o755 });
    const prevPath = process.env["PATH"];
    process.env["PATH"] = `${fakeBinDir}${path.delimiter}${prevPath ?? ""}`;
    process.env["MODELSCRIPT_SLURM_SUBMIT_ENABLED"] = "1";
    try {
      const submittedRes = await request(app)
        .post("/api/v1/runs/slm-recipe/dispatch")
        .set("Authorization", adminAuth)
        .send({ recipe: validRecipe, submitSlurm: true })
        .expect(201);
      assert.equal(submittedRes.body.submissionMode, "sbatch-submitted");
      assert.equal(submittedRes.body.slurmJobId, "987654");

      const submittedRow = db.db
        .prepare("SELECT slurm_job_id FROM training_runs WHERE run_uid = ?")
        .get(submittedRes.body.runUid as string) as { slurm_job_id: string | null } | undefined;
      assert.ok(submittedRow);
      assert.equal(submittedRow.slurm_job_id, "987654");
    } finally {
      process.env["PATH"] = prevPath;
      if (prevEnabled === undefined) {
        delete process.env["MODELSCRIPT_SLURM_SUBMIT_ENABLED"];
      } else {
        process.env["MODELSCRIPT_SLURM_SUBMIT_ENABLED"] = prevEnabled;
      }
    }
  });

  await t.test(
    "POST /api/v1/runs/slm-recipe/dispatch returns 400 with validation errors for invalid recipes",
    async () => {
      const invalidRecipe = makeValidSlmRecipe({
        schema: "wrong.schema.v0" as "modelscript.slm-recipe.v1",
        id: "   ",
        target: "browser-webgpu",
        model: {
          mode: "nano-scratch",
          arch: "llama",
          vocabSize: 64,
          dim: 1024,
          nLayers: 24,
          nHeads: 7,
          nKvHeads: 3,
          ffnDim: 4096,
          seqLen: 1024,
        },
      });

      const invalidRes = await request(app)
        .post("/api/v1/runs/slm-recipe/dispatch")
        .set("Authorization", aliceAuth)
        .send(invalidRecipe)
        .expect(400);
      assert.equal(invalidRes.body.error, "Invalid SlmTrainingRecipeV1");
      assert.ok(Array.isArray(invalidRes.body.errors));
      assert.ok(invalidRes.body.errors.length >= 4);
      assert.ok(invalidRes.body.errors.some((e: string) => e.includes("modelscript.slm-recipe.v1")));
      assert.ok(invalidRes.body.errors.some((e: string) => e.includes("150M")));

      const invalidWrappedRes = await request(app)
        .post("/api/v1/runs/slm-recipe/dispatch")
        .set("Authorization", aliceAuth)
        .send({ recipe: invalidRecipe })
        .expect(400);
      assert.equal(invalidWrappedRes.body.error, "Invalid SlmTrainingRecipeV1");
      assert.ok(Array.isArray(invalidWrappedRes.body.errors));
      assert.ok(invalidWrappedRes.body.errors.length >= 4);
      assert.ok(invalidWrappedRes.body.errors.some((e: string) => e.includes("modelscript.slm-recipe.v1")));
      assert.ok(invalidWrappedRes.body.errors.some((e: string) => e.includes("150M")));

      // Missing model object must also return 400 cleanly (not 500)
      const missingModelRes = await request(app)
        .post("/api/v1/runs/slm-recipe/dispatch")
        .set("Authorization", aliceAuth)
        .send({ schema: "modelscript.slm-recipe.v1", id: "x", name: "x" })
        .expect(400);
      assert.equal(missingModelRes.body.error, "Invalid SlmTrainingRecipeV1");
      assert.ok(Array.isArray(missingModelRes.body.errors));
      assert.ok(missingModelRes.body.errors.length > 0);
    },
  );
});
