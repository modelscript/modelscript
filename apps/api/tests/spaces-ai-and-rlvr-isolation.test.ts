// SPDX-License-Identifier: AGPL-3.0-or-later

import express from "express";
import jwt from "jsonwebtoken";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import request from "supertest";

process.env["NODE_ENV"] = "test";

import { createApp } from "../src/app.js";
import { LibraryDatabase } from "../src/database.js";
import { JWT_SECRET, setAuthDatabase } from "../src/middleware/auth-middleware.js";
import {
  evaluateFormalGatesForCandidate,
  parseWithCachedModelicaWasm,
  warmModelicaGateParser,
} from "../src/routes/rlhf-arena/arena-helpers.js";
import { rlvrRouter } from "../src/routes/rlvr.js";
import { commitFilesToBareGitVault } from "../src/services/spaces/space-git-vault.js";
import { LibraryStorage } from "../src/storage.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");
const BUCK_ENV_DIR = path.join(REPO_ROOT, "packages", "examples", "rlvr-buck-controller");

async function pollEvalJobUntilDone(
  app: express.Express,
  jobId: string,
  authHeader: string,
  timeoutMs = 15_000,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await request(app).get(`/api/v1/rlvr/eval-jobs/${jobId}`).set("Authorization", authHeader).expect(200);
    const status = res.body.status as string;
    if (status === "completed" || status === "failed") {
      return res.body as Record<string, unknown>;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for RLVR eval job '${jobId}' to finish`);
}

test("Workstream 3: Space-scoped AI datasets, overlays, corpus, WASM GLR Gate 1, and RLVR isolation", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ws3-spaces-rlvr-test-"));
  const prevGitReposDir = process.env["GIT_REPOS_DIR"];
  process.env["GIT_REPOS_DIR"] = path.join(tmpDir, "git-repos");

  const db = new LibraryDatabase(path.join(tmpDir, "db"));
  const storage = new LibraryStorage(path.join(tmpDir, "storage"));
  setAuthDatabase(db);
  const app = createApp({ database: db, storage });

  const owner = db.createUser("ws3_owner", "ws3_owner@modelscript.test", "hash_pw", "WS3 Owner");
  const other = db.createUser("ws3_other", "ws3_other@modelscript.test", "hash_pw", "WS3 Other");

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

  const spaceA = db.createSpace({
    slug: "space-alpha-rlvr",
    name: "Space Alpha",
    tagline: "Alpha digital twin space",
    description: "Alpha space for dataset and RLVR scoping",
    ownerType: "user",
    userId: owner.id,
    creatorUserId: owner.id,
    visibility: "public",
    domainPreset: "mechatronics",
  });

  const spaceB = db.createSpace({
    slug: "space-beta-rlvr",
    name: "Space Beta",
    tagline: "Beta digital twin space",
    description: "Beta space for isolation verification",
    ownerType: "user",
    userId: other.id,
    creatorUserId: other.id,
    visibility: "public",
    domainPreset: "systems_general",
  });

  t.after(() => {
    if (prevGitReposDir === undefined) {
      delete process.env["GIT_REPOS_DIR"];
    } else {
      process.env["GIT_REPOS_DIR"] = prevGitReposDir;
    }
    try {
      db.db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error
    }
  });

  await t.test("1. Space-scoped dataset shard & memory-shard compilation + ?spaceId= filtering", async () => {
    const validMo = [
      "model ThermalWall",
      "  parameter Real R = 1.5;",
      "  Real T(start = 300.0);",
      "equation",
      "  der(T) = -T / R;",
      "end ThermalWall;",
    ].join("\n");

    const compileA = await request(app)
      .post("/api/v1/memory/datasets/compile")
      .set("Authorization", ownerAuth)
      .send({
        recipeName: "@ws3/alpha-ds",
        recipeVersion: "1.0.0",
        datasetKind: "training-recipe",
        spaceId: spaceA.id,
        files: [{ uri: "models/ThermalWall.mo", dialect: "modelica", source: validMo }],
      })
      .expect(201);

    assert.equal(compileA.body.spaceId, spaceA.id);
    assert.ok(compileA.body.shards.length >= 1);
    const shardIdA = compileA.body.shards[0].shardId as string;

    const compileB = await request(app)
      .post("/api/v1/memory/datasets/compile")
      .set("Authorization", otherAuth)
      .send({
        recipeName: "@ws3/beta-ds",
        recipeVersion: "1.0.0",
        datasetKind: "training-recipe",
        spaceId: spaceB.id,
        files: [
          { uri: "models/BetaWall.mo", dialect: "modelica", source: validMo.replace(/ThermalWall/g, "BetaWall") },
        ],
      })
      .expect(201);

    const shardIdB = compileB.body.shards[0].shardId as string;

    // Also test memory-shard manifest with spaceId
    const memShardRes = await request(app)
      .post("/api/v1/memory/datasets/compile")
      .set("Authorization", ownerAuth)
      .send({
        recipeName: "@ws3/alpha-mem",
        recipeVersion: "1.0.0",
        datasetKind: "memory-shard",
        spaceId: spaceA.id,
        files: [
          { uri: "docs/alpha.md", dialect: "markdown", source: "# Alpha Space Notes\n\nThermal modeling notes." },
        ],
      })
      .expect(201);
    assert.equal(memShardRes.body.spaceId, spaceA.id);
    const memShardIdA = memShardRes.body.shardId as string;

    // Verify SQLite persistence of space_id
    const dbShardRow = db.db
      .prepare("SELECT space_id FROM compiled_dataset_shards WHERE shard_id = ?")
      .get(shardIdA) as { space_id: string | null } | undefined;
    assert.equal(dbShardRow?.space_id, spaceA.id);

    const dbMemRow = db.db
      .prepare("SELECT space_id FROM memory_shard_manifests WHERE shard_id = ?")
      .get(memShardIdA) as { space_id: string | null } | undefined;
    assert.equal(dbMemRow?.space_id, spaceA.id);

    // Filter via GET /api/v1/memory/datasets/shards?spaceId=...
    const listShardsA = await request(app)
      .get("/api/v1/memory/datasets/shards")
      .query({ spaceId: spaceA.id })
      .expect(200);
    const shardIdsA = (listShardsA.body.shards as Array<{ shardId: string; spaceId: string | null }>).map(
      (s) => s.shardId,
    );
    assert.ok(shardIdsA.includes(shardIdA));
    assert.ok(shardIdsA.includes(memShardIdA));
    assert.ok(!shardIdsA.includes(shardIdB));
    assert.ok((listShardsA.body.shards as Array<{ spaceId: string | null }>).every((s) => s.spaceId === spaceA.id));

    // Filter via GET /api/v1/memory/datasets?spaceId=...
    const listDatasetsB = await request(app).get("/api/v1/memory/datasets").query({ spaceId: spaceB.id }).expect(200);
    const shardIdsB = (listDatasetsB.body.shards as Array<{ shardId: string }>).map((s) => s.shardId);
    assert.deepEqual(shardIdsB, [shardIdB]);
  });

  await t.test("2. Space-scoped overlay patch & corpus release creation + ?spaceId= filtering", async () => {
    const patchARes = await request(app)
      .post("/api/v1/recipes/patches")
      .set("Authorization", ownerAuth)
      .send({
        recipeName: "@ws3/alpha-ds",
        exampleId: "models/ThermalWall.mo",
        action: "quarantine",
        reason: "Faulty boundary condition",
        spaceId: spaceA.id,
      })
      .expect(201);
    assert.equal(patchARes.body.patch.spaceId, spaceA.id);

    await request(app)
      .post("/api/v1/recipes/patches")
      .set("Authorization", otherAuth)
      .send({
        recipeName: "@ws3/beta-ds",
        exampleId: "models/BetaWall.mo",
        action: "quarantine",
        reason: "Beta issue",
        spaceId: spaceB.id,
      })
      .expect(201);

    const dbPatchA = db.db
      .prepare("SELECT space_id FROM dataset_overlay_patches WHERE id = ?")
      .get(patchARes.body.patch.id) as { space_id: string | null } | undefined;
    assert.equal(dbPatchA?.space_id, spaceA.id);

    // GET /api/v1/recipes/overlays?spaceId=...
    const overlaysA = await request(app).get("/api/v1/recipes/overlays").query({ spaceId: spaceA.id }).expect(200);
    assert.equal(overlaysA.body.total, 1);
    assert.equal(overlaysA.body.patches[0].exampleId, "models/ThermalWall.mo");
    assert.equal(overlaysA.body.patches[0].spaceId, spaceA.id);

    // GET /api/v1/recipes/patches?spaceId=...
    const patchesB = await request(app).get("/api/v1/recipes/patches").query({ spaceId: spaceB.id }).expect(200);
    assert.equal(patchesB.body.total, 1);
    assert.equal(patchesB.body.patches[0].exampleId, "models/BetaWall.mo");

    // Seed space-scoped wiki articles and compile corpus releases
    db.db
      .prepare(
        `INSERT INTO wiki_articles (
          slug, space_id, file_path, commit_sha, title, domain, body_md, split, tier,
          license, token_count, density_score, content_sha256
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pretrain', 'compiled', 'CC-BY-SA-4.0', 20, 0.9, ?)`,
      )
      .run(
        "alpha/conduction",
        spaceA.id,
        "wiki/alpha-conduction.md",
        "aaa111",
        "Alpha Conduction",
        "thermal",
        "Fourier heat conduction in Space Alpha solids.",
        "hash_alpha_1",
      );
    db.db
      .prepare(
        `INSERT INTO wiki_articles (
          slug, space_id, file_path, commit_sha, title, domain, body_md, split, tier,
          license, token_count, density_score, content_sha256
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pretrain', 'compiled', 'CC-BY-SA-4.0', 20, 0.9, ?)`,
      )
      .run(
        "beta/convection",
        spaceB.id,
        "wiki/beta-convection.md",
        "bbb222",
        "Beta Convection",
        "fluids",
        "Convective heat transfer in Space Beta fluids.",
        "hash_beta_1",
      );

    const buildCorpusA = await request(app)
      .post("/api/v1/corpus/build")
      .set("Authorization", ownerAuth)
      .send({
        packageName: "@ws3/alpha-corpus",
        version: "1.0.0",
        phase: "pretrain",
        spaceId: spaceA.id,
      })
      .expect(201);
    assert.equal(buildCorpusA.body.release.spaceId, spaceA.id);
    assert.equal(buildCorpusA.body.rows.length, 1);
    assert.equal(buildCorpusA.body.rows[0].slug, "alpha/conduction");

    const buildCorpusB = await request(app)
      .post("/api/v1/corpus/build")
      .set("Authorization", otherAuth)
      .send({
        packageName: "@ws3/beta-corpus",
        version: "1.0.0",
        phase: "pretrain",
        spaceId: spaceB.id,
      })
      .expect(201);
    assert.equal(buildCorpusB.body.release.spaceId, spaceB.id);

    const releasesA = await request(app).get("/api/v1/corpus/releases").query({ spaceId: spaceA.id }).expect(200);
    assert.equal(releasesA.body.releases.length, 1);
    assert.equal(releasesA.body.releases[0].packageName, "@ws3/alpha-corpus");
    assert.equal(releasesA.body.releases[0].spaceId, spaceA.id);
  });

  await t.test(
    "3. rlvr_eval_jobs SQLite persistence, ?spaceId= filter, isolation fallback & Space git discovery",
    async () => {
      const goldBuckSource = fs.readFileSync(path.join(BUCK_ENV_DIR, "checks", "gold_pi_ff.mo"), "utf-8");

      // Commit a Space-hosted .modelscript/rlvr-card.json into spaceA's bare Git vault
      const rlvrCardPayload = {
        isRlvrEnvironment: true,
        name: "@ws3_owner/space-alpha-buck",
        version: "0.2.0",
        modality: "code",
        episodeMode: "single-turn",
        procedural: true,
        sealedEval: true,
        ciBadge: "gold-certified",
        passed: true,
        p50Ms: 12,
        p95Ms: 25,
        manifestSha256: "c".repeat(64),
        redactedManifest: {
          name: "@ws3_owner/space-alpha-buck",
          version: "0.2.0",
          description: "Space-hosted RLVR Buck controller benchmark",
          languages: ["modelica"],
          workspace: { public: ["README.md"], editable: ["Controller.mo"] },
        },
        cases: [],
      };
      const commitSha = commitFilesToBareGitVault({
        repoPath: spaceA.git_repo_path!,
        branch: spaceA.default_branch,
        message: "Publish .modelscript/rlvr-card.json",
        files: [
          {
            path: ".modelscript/rlvr-card.json",
            content: JSON.stringify(rlvrCardPayload, null, 2),
          },
        ],
      });
      assert.ok(commitSha, "Expected Space bare git vault commit to succeed");

      const spaceEnvsRes = await request(app).get("/api/v1/rlvr/envs").query({ spaceId: spaceA.id }).expect(200);
      assert.equal(spaceEnvsRes.body.total, 1);
      const spaceCard = spaceEnvsRes.body.environments[0];
      assert.equal(spaceCard.envId, "ws3_owner/space-alpha-buck");
      assert.equal(spaceCard.spaceId, spaceA.id);
      assert.equal(spaceCard.spaceNamespace, owner.username);
      assert.equal(spaceCard.spaceSlug, spaceA.slug);

      // Submit eval job requesting wasi_fuel (falls back gracefully to worker_thread when wasmtime is absent)
      const createJobRes = await request(app)
        .post("/api/v1/rlvr/eval-jobs")
        .set("Authorization", ownerAuth)
        .send({
          envId: "modelscript/rlvr-buck-controller",
          modelId: "ws3-isolation-agent",
          seed: 101,
          spaceId: spaceA.id,
          isolationTier: "wasi_fuel",
          submission: goldBuckSource,
        })
        .expect(202);

      const jobId = createJobRes.body.jobId as string;
      assert.equal(createJobRes.body.spaceId, spaceA.id);
      assert.equal(createJobRes.body.ownerUserId, owner.id);
      assert.equal(createJobRes.body.isolationTierRequested, "wasi_fuel");

      // Submit a second job in spaceB for filtering test
      const createJobBRes = await request(app)
        .post("/api/v1/rlvr/eval-jobs")
        .set("Authorization", ownerAuth)
        .send({
          envId: "modelscript/rlvr-buck-controller",
          modelId: "ws3-space-b-agent",
          seed: 102,
          spaceId: spaceB.id,
          isolationTier: "worker_thread",
          submission: goldBuckSource,
        })
        .expect(202);
      const jobIdB = createJobBRes.body.jobId as string;

      const completedJob = await pollEvalJobUntilDone(app, jobId, ownerAuth);
      assert.equal(completedJob["status"], "completed");
      assert.equal(completedJob["spaceId"], spaceA.id);
      assert.equal(completedJob["ownerUserId"], owner.id);
      assert.equal(completedJob["isolationTierRequested"], "wasi_fuel");
      assert.equal(completedJob["isolationTierExecuted"], "worker_thread");

      const jobResult = completedJob["result"] as Record<string, unknown>;
      assert.equal(jobResult["hardPass"], true);
      assert.equal(jobResult["isolationTierRequested"], "wasi_fuel");
      assert.equal(jobResult["isolationTierExecuted"], "worker_thread");

      const cert = jobResult["certificate"] as Record<string, unknown>;
      assert.equal(cert["isolationTierRequested"], "wasi_fuel");
      assert.equal(cert["isolationTierExecuted"], "worker_thread");

      await pollEvalJobUntilDone(app, jobIdB, ownerAuth);

      // Verify SQLite persistence in rlvr_eval_jobs
      const dbJobRow = db.db
        .prepare(
          "SELECT space_id, owner_user_id, isolation_tier, certificate_json, status FROM rlvr_eval_jobs WHERE job_id = ?",
        )
        .get(jobId) as
        | {
            space_id: string | null;
            owner_user_id: number | null;
            isolation_tier: string;
            certificate_json: string | null;
            status: string;
          }
        | undefined;
      assert.ok(dbJobRow);
      assert.equal(dbJobRow.space_id, spaceA.id);
      assert.equal(dbJobRow.owner_user_id, owner.id);
      assert.equal(dbJobRow.isolation_tier, "worker_thread");
      assert.equal(dbJobRow.status, "completed");
      assert.ok(dbJobRow.certificate_json);
      const persistedCert = JSON.parse(dbJobRow.certificate_json) as Record<string, unknown>;
      assert.equal(persistedCert["isolationTierRequested"], "wasi_fuel");
      assert.equal(persistedCert["isolationTierExecuted"], "worker_thread");

      // Verify GET /api/v1/rlvr/eval-jobs?spaceId=...
      const listSpaceARes = await request(app)
        .get("/api/v1/rlvr/eval-jobs")
        .query({ spaceId: spaceA.id })
        .set("Authorization", ownerAuth)
        .expect(200);
      const listedIdsA = (listSpaceARes.body.jobs as Array<{ jobId: string }>).map((j) => j.jobId);
      assert.deepEqual(listedIdsA, [jobId]);

      // Verify ownership recovery across a fresh router instance backed by the same SQLite DB
      const freshApp = express();
      freshApp.use(express.json());
      freshApp.use("/api/v1/rlvr", rlvrRouter({ storageDataDir: path.join(tmpDir, "storage"), database: db.db }));

      await request(freshApp).get(`/api/v1/rlvr/eval-jobs/${jobId}`).set("Authorization", otherAuth).expect(403);
      const recoveredRes = await request(freshApp)
        .get(`/api/v1/rlvr/eval-jobs/${jobId}`)
        .set("Authorization", ownerAuth)
        .expect(200);
      assert.equal(recoveredRes.body.jobId, jobId);
      assert.equal(recoveredRes.body.spaceId, spaceA.id);
      assert.equal(recoveredRes.body.ownerUserId, owner.id);
      assert.equal(recoveredRes.body.status, "completed");
    },
  );

  await t.test("4. Real WASM GLR Gate 1 parser verification in arena-helpers.ts", async () => {
    const warmed = await warmModelicaGateParser();
    assert.equal(warmed, true, "warmModelicaGateParser() should initialize @modelscript/modelica WASM parser");

    const validModelica = [
      "model SimplePendulum",
      "  parameter Real L = 1.0;",
      "  Real theta(start = 0.1);",
      "equation",
      "  der(theta) = -theta / L;",
      "end SimplePendulum;",
    ].join("\n");

    const directParseOk = parseWithCachedModelicaWasm(validModelica);
    assert.ok(directParseOk);
    assert.equal(directParseOk.ok, true);

    const validCert = evaluateFormalGatesForCandidate(validModelica, "modelica");
    assert.equal(validCert.verifierEngine, "wasm_glr");
    assert.equal(validCert.gate1GlrSyntax, true);
    assert.equal(validCert.gate4DaeBalance, true);

    // Balanced delimiters but invalid Modelica syntax (heuristic regex alone would pass this!)
    const invalidSyntaxModelica = ["model BrokenSyntax", "  Real x = ;", "end BrokenSyntax;"].join("\n");
    const invalidCert = evaluateFormalGatesForCandidate(invalidSyntaxModelica, "modelica");
    assert.equal(invalidCert.verifierEngine, "wasm_glr");
    assert.equal(invalidCert.gate1GlrSyntax, false);
    assert.ok(
      invalidCert.diagnostics.some((d) => d.includes("WASM GLR")),
      `Expected WASM GLR diagnostic, got ${JSON.stringify(invalidCert.diagnostics)}`,
    );

    // Identifier mismatch still fails Gate 1 even when WASM GLR is active
    const mismatchModelica = "model Foo\n  Real x;\nend Bar;";
    const mismatchCert = evaluateFormalGatesForCandidate(mismatchModelica, "modelica");
    assert.equal(mismatchCert.verifierEngine, "wasm_glr");
    assert.equal(mismatchCert.gate1GlrSyntax, false);
  });
});
