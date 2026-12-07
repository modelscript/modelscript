// SPDX-License-Identifier: AGPL-3.0-or-later

import jwt from "jsonwebtoken";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import request from "supertest";

process.env["NODE_ENV"] = "test";

import { createApp } from "../src/app.js";
import { LibraryDatabase } from "../src/database.js";
import { JWT_SECRET } from "../src/middleware/auth-middleware.js";
import { readSpaceGitFileAtRef } from "../src/services/spaces/space-git-vault.js";
import { signTrainingCallbackPayload, verifyTrainingCallbackSignature } from "../src/services/training-orchestrator.js";
import { LibraryStorage } from "../src/storage.js";
import { gitSubprocessEnv } from "../src/util/git-hardening.js";

test("Spaces End-to-End Lifecycle: Org -> Space + Sidecar -> Import/Sync -> Docs -> Escalate -> Overlay -> Compile -> Webhook Dispatch -> Model Registry", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "spaces-e2e-lifecycle-"));
  const dbDir = path.join(tmpDir, "db");
  const storageDir = path.join(tmpDir, "storage");
  const gitReposDir = path.join(tmpDir, "git-repos");
  fs.mkdirSync(dbDir, { recursive: true });
  fs.mkdirSync(storageDir, { recursive: true });
  fs.mkdirSync(gitReposDir, { recursive: true });

  const prevGitReposDir = process.env["GIT_REPOS_DIR"];
  const prevWebhookUrl = process.env["TRAINING_ORCHESTRATOR_WEBHOOK_URL"];
  const prevOrchSecret = process.env["TRAINING_ORCHESTRATOR_SECRET"];
  const prevCallbackSecret = process.env["TRAINING_CALLBACK_SECRET"];

  process.env["GIT_REPOS_DIR"] = gitReposDir;

  const webhookSecret = "whsec_e2e_lifecycle_secret_12345";
  const callbackSecret = "cbsec_e2e_lifecycle_secret_67890";
  const receivedWebhooks: Array<{
    rawBody: string;
    parsed: Record<string, unknown>;
    signature: string | undefined;
  }> = [];

  const mockWebhookServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const signature =
        typeof req.headers["x-training-signature"] === "string" ? req.headers["x-training-signature"] : undefined;
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        // ignore parse errors
      }
      receivedWebhooks.push({ rawBody, parsed, signature });
      res.writeHead(202, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          externalJobId: "ext_e2e_job_001",
          status: "running",
        }),
      );
    });
  });

  await new Promise<void>((resolve) => mockWebhookServer.listen(0, "127.0.0.1", () => resolve()));
  const webhookPort = (mockWebhookServer.address() as AddressInfo).port;
  process.env["TRAINING_ORCHESTRATOR_WEBHOOK_URL"] = `http://127.0.0.1:${webhookPort}/dispatch`;
  process.env["TRAINING_ORCHESTRATOR_SECRET"] = webhookSecret;
  process.env["TRAINING_CALLBACK_SECRET"] = callbackSecret;

  const db = new LibraryDatabase(dbDir);
  const storage = new LibraryStorage(storageDir);
  const app = createApp({ database: db, storage, enableWorkers: false });

  t.after(async () => {
    if (prevGitReposDir === undefined) delete process.env["GIT_REPOS_DIR"];
    else process.env["GIT_REPOS_DIR"] = prevGitReposDir;

    if (prevWebhookUrl === undefined) delete process.env["TRAINING_ORCHESTRATOR_WEBHOOK_URL"];
    else process.env["TRAINING_ORCHESTRATOR_WEBHOOK_URL"] = prevWebhookUrl;

    if (prevOrchSecret === undefined) delete process.env["TRAINING_ORCHESTRATOR_SECRET"];
    else process.env["TRAINING_ORCHESTRATOR_SECRET"] = prevOrchSecret;

    if (prevCallbackSecret === undefined) delete process.env["TRAINING_CALLBACK_SECRET"];
    else process.env["TRAINING_CALLBACK_SECRET"] = prevCallbackSecret;

    await new Promise<void>((resolve) => mockWebhookServer.close(() => resolve()));
    try {
      app.locals["jobQueue"]?.clear();
      db.db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  });

  const owner = db.createUser("e2e_owner", "e2e_owner@modelscript.test", "hash_pw", { emailVerified: true });
  const ownerAuth = `Bearer ${jwt.sign(
    { id: owner.id, username: owner.username, email: owner.email, accountType: owner.account_type },
    JWT_SECRET,
    { expiresIn: "1h" },
  )}`;

  const orgSlug = "acme-e2e";
  const spaceSlug = "thermal-twin";

  // 1. Create an organization and a Space (verifying both <slug>.git and <slug>.space.git exist)
  const orgRes = await request(app)
    .post("/api/v1/organizations")
    .set("Authorization", ownerAuth)
    .send({
      slug: orgSlug,
      name: "Acme E2E Engineering",
      description: "Organization for end-to-end Spaces lifecycle verification",
    })
    .expect(201);

  assert.equal(orgRes.body.organization.slug, orgSlug);
  const orgId = orgRes.body.organization.id as number;

  const spaceRes = await request(app)
    .post("/api/v1/spaces")
    .set("Authorization", ownerAuth)
    .send({
      slug: spaceSlug,
      name: "Thermal Twin",
      ownerType: "organization",
      organizationId: orgId,
      domainPreset: "aerospace_cad",
      visibility: "public",
      defaultBranch: "main",
    })
    .expect(201);

  const spaceId = spaceRes.body.space.id as string;
  const primaryRepoPath = spaceRes.body.space.git_repo_path as string;
  const metaRepoPath = spaceRes.body.space.meta_git_repo_path as string;

  assert.equal(spaceRes.body.space.owner_namespace, orgSlug);
  assert.ok(primaryRepoPath.endsWith(path.join(orgSlug, `${spaceSlug}.git`)));
  assert.ok(metaRepoPath.endsWith(path.join(orgSlug, `${spaceSlug}.space.git`)));
  assert.ok(fs.existsSync(primaryRepoPath), "Primary <slug>.git must exist on disk");
  assert.ok(fs.existsSync(metaRepoPath), "Sidecar <slug>.space.git must exist on disk");

  // 2. Import an external bare Git repo into the Space and verify sidecar <slug>.space.git is preserved
  const gitEnv = {
    ...gitSubprocessEnv(),
    GIT_AUTHOR_NAME: "Upstream Engineer",
    GIT_AUTHOR_EMAIL: "upstream@acme-e2e.test",
    GIT_COMMITTER_NAME: "Upstream Engineer",
    GIT_COMMITTER_EMAIL: "upstream@acme-e2e.test",
  };
  const upstreamBareDir = path.join(tmpDir, "upstream-bare.git");
  const upstreamWorkDir = path.join(tmpDir, "upstream-work");
  execFileSync("git", ["init", "--bare", "-b", "main", upstreamBareDir], { env: gitEnv, stdio: "ignore" });
  fs.mkdirSync(path.join(upstreamWorkDir, "models"), { recursive: true });
  execFileSync("git", ["init", "-b", "main", upstreamWorkDir], { env: gitEnv, stdio: "ignore" });

  const v1Model = [
    "model ThermalPlant",
    "  parameter Real R = 2.0;",
    "  Real T(start = 300.0);",
    "equation",
    "  der(T) = -T / R;",
    "end ThermalPlant;",
    "",
  ].join("\n");
  fs.writeFileSync(path.join(upstreamWorkDir, "models", "ThermalPlant.mo"), v1Model, "utf8");
  execFileSync("git", ["-C", upstreamWorkDir, "add", "."], { env: gitEnv, stdio: "ignore" });
  execFileSync("git", ["-C", upstreamWorkDir, "commit", "-m", "feat: v1 thermal plant"], {
    env: gitEnv,
    stdio: "ignore",
  });
  execFileSync("git", ["-C", upstreamWorkDir, "push", upstreamBareDir, "main"], { env: gitEnv, stdio: "ignore" });
  const v1Sha = execFileSync("git", ["-C", upstreamWorkDir, "rev-parse", "HEAD"], {
    env: gitEnv,
    encoding: "utf8",
  }).trim();

  const importRes = await request(app)
    .post(`/api/v1/spaces/${orgSlug}/${spaceSlug}/import-repo`)
    .set("Authorization", ownerAuth)
    .send({ sourceUrl: pathToFileURL(upstreamBareDir).href })
    .expect(200);

  assert.equal(importRes.body.success, true);
  assert.equal(importRes.body.defaultBranch, "main");
  assert.equal(importRes.body.headCommitSha, v1Sha);
  assert.equal(importRes.body.sidecarPreserved, true);
  assert.ok(fs.existsSync(metaRepoPath), "Sidecar .space.git must remain on disk after import");
  assert.ok(
    readSpaceGitFileAtRef({ repoPath: primaryRepoPath, ref: "main", filePath: "models/ThermalPlant.mo" })?.includes(
      "model ThermalPlant",
    ),
    "Imported model must exist in primary <slug>.git",
  );
  assert.notEqual(
    readSpaceGitFileAtRef({ repoPath: metaRepoPath, ref: "main", filePath: "docs/.gitkeep" }),
    null,
    "Sidecar initial layout must be preserved after import",
  );

  // 3. Create a Living Doc and verify docs/<slug>.md is committed to <slug>.space.git while primary <slug>.git stays clean
  const docSlug = "thermal-design-spec";
  const docRes = await request(app)
    .post(`/api/v1/spaces/${orgSlug}/${spaceSlug}/docs`)
    .set("Authorization", ownerAuth)
    .send({
      slug: docSlug,
      title: "Thermal Design Spec",
      summary: "Operating envelope and cooling assumptions",
      contentMarkdown: "# Thermal Design Spec\n\nNominal steady-state temperature: `350 K`.\n",
    })
    .expect(201);

  assert.equal(docRes.body.page.slug, docSlug);
  const sidecarDocContent = readSpaceGitFileAtRef({
    repoPath: metaRepoPath,
    ref: "main",
    filePath: `docs/${docSlug}.md`,
  });
  assert.ok(sidecarDocContent?.includes("Nominal steady-state temperature"), "Living Doc must be committed to sidecar");
  assert.equal(
    readSpaceGitFileAtRef({
      repoPath: primaryRepoPath,
      ref: "main",
      filePath: `docs/${docSlug}.md`,
    }),
    null,
    "Primary <slug>.git must remain clean of sidecar Living Docs",
  );
  const primaryHeadBeforeSync = execFileSync("git", ["-C", primaryRepoPath, "rev-parse", "main"], {
    env: gitEnv,
    encoding: "utf8",
  }).trim();
  assert.equal(primaryHeadBeforeSync, v1Sha);

  // 4. Push a new commit to the upstream repo and run sync-upstream, verifying primary updates while sidecar doc remains intact
  const v2Model = [
    "model HeatExchanger",
    "  parameter Real U = 100.0;",
    "  Real T(start = 300.0);",
    "equation",
    "  der(T) = (350.0 - T) / U;",
    "end HeatExchanger;",
    "",
  ].join("\n");
  fs.writeFileSync(path.join(upstreamWorkDir, "models", "HeatExchanger.mo"), v2Model, "utf8");
  execFileSync("git", ["-C", upstreamWorkDir, "add", "."], { env: gitEnv, stdio: "ignore" });
  execFileSync("git", ["-C", upstreamWorkDir, "commit", "-m", "feat: add heat exchanger model"], {
    env: gitEnv,
    stdio: "ignore",
  });
  execFileSync("git", ["-C", upstreamWorkDir, "push", upstreamBareDir, "main"], { env: gitEnv, stdio: "ignore" });
  const v2Sha = execFileSync("git", ["-C", upstreamWorkDir, "rev-parse", "HEAD"], {
    env: gitEnv,
    encoding: "utf8",
  }).trim();
  assert.notEqual(v2Sha, v1Sha);

  const syncRes = await request(app)
    .post(`/api/v1/spaces/${orgSlug}/${spaceSlug}/sync-upstream`)
    .set("Authorization", ownerAuth)
    .send({})
    .expect(200);

  assert.equal(syncRes.body.success, true);
  assert.equal(syncRes.body.headCommitSha, v2Sha);
  assert.equal(syncRes.body.sidecarPreserved, true);
  assert.ok(
    readSpaceGitFileAtRef({ repoPath: primaryRepoPath, ref: "main", filePath: "models/HeatExchanger.mo" })?.includes(
      "model HeatExchanger",
    ),
    "Upstream commit must land in primary <slug>.git after sync-upstream",
  );
  assert.ok(
    readSpaceGitFileAtRef({ repoPath: metaRepoPath, ref: "main", filePath: `docs/${docSlug}.md` })?.includes(
      "Nominal steady-state temperature",
    ),
    "Sidecar Living Doc must remain intact after sync-upstream",
  );
  assert.equal(
    readSpaceGitFileAtRef({ repoPath: primaryRepoPath, ref: "main", filePath: `docs/${docSlug}.md` }),
    null,
    "Primary <slug>.git must still not contain sidecar Living Doc after sync-upstream",
  );

  // 5. Create a social post, escalate it into a Space Issue (sourceType: "post"), and create an overlay patch
  const postRes = await request(app)
    .post("/api/v1/social/posts")
    .set("Authorization", ownerAuth)
    .send({
      content: "Observed numerical drift in HeatExchanger at step size 0.01s.",
      visibility: "public",
    })
    .expect(201);

  const postId = postRes.body.post.id;
  assert.ok(postId);

  const escalateRes = await request(app)
    .post(`/api/v1/social/posts/${postId}/escalate-issue`)
    .set("Authorization", ownerAuth)
    .send({
      spaceNamespace: orgSlug,
      spaceSlug,
      severity: "major",
    })
    .expect(201);

  const issueId = escalateRes.body.issue.id as string;
  assert.equal(escalateRes.body.space.id, spaceId);
  const issueRow = db.db.prepare(`SELECT source_type, source_ref_id FROM space_issues WHERE id = ?`).get(issueId) as
    { source_type: string; source_ref_id: string } | undefined;
  assert.equal(issueRow?.source_type, "post");
  assert.equal(issueRow?.source_ref_id, String(postId));

  const recipeName = `@${orgSlug}/thermal-flywheel`;
  const patchRes = await request(app)
    .post(`/api/v1/spaces/${orgSlug}/${spaceSlug}/issues/${issueId}/create-overlay-patch`)
    .set("Authorization", ownerAuth)
    .send({
      recipeName,
      exampleId: "models/HeatExchanger.mo",
      action: "patch_source",
      reason: "Tighten thermal conductance parameter from escalated post",
      patchContent: v2Model.replace("U = 100.0", "U = 120.0"),
    })
    .expect(201);

  assert.equal(typeof patchRes.body.patchId, "number");
  assert.equal(patchRes.body.issueId, issueId);
  const patchRow = db.db
    .prepare(`SELECT space_id, recipe_name, action FROM dataset_overlay_patches WHERE id = ?`)
    .get(patchRes.body.patchId) as { space_id: string; recipe_name: string; action: string } | undefined;
  assert.equal(patchRow?.space_id, spaceId);
  assert.equal(patchRow?.recipe_name, recipeName);
  assert.equal(patchRow?.action, "patch_source");

  // 6. Compile a Space-scoped dataset shard and verify ?spaceId= listing
  const compileRes = await request(app)
    .post("/api/v1/memory/datasets/compile")
    .set("Authorization", ownerAuth)
    .send({
      recipeName,
      recipeVersion: "1.0.0",
      datasetKind: "training-recipe",
      spaceId,
      applyOverlayPatches: true,
      files: [
        {
          uri: "models/ThermalPlant.mo",
          dialect: "modelica",
          source: v1Model,
        },
      ],
    })
    .expect(201);

  assert.equal(compileRes.body.spaceId, spaceId);
  assert.ok(Array.isArray(compileRes.body.shards) && compileRes.body.shards.length >= 1);
  const shardId = compileRes.body.shards[0].shardId as string;

  const listShardsRes = await request(app)
    .get(`/api/v1/memory/datasets/shards?spaceId=${encodeURIComponent(spaceId)}`)
    .set("Authorization", ownerAuth)
    .expect(200);

  assert.ok(listShardsRes.body.total >= 1);
  assert.ok(
    listShardsRes.body.shards.some(
      (s: { shardId: string; spaceId: string | null }) => s.shardId === shardId && s.spaceId === spaceId,
    ),
    "Compiled Space-scoped shard must appear in ?spaceId= listing",
  );

  // 7. Create Space-scoped run, dispatch via WebhookTrainingOrchestrator, send HMAC worker-callback, verify GET /api/v1/models?spaceId=
  const runCreateRes = await request(app)
    .post("/api/v1/runs")
    .set("Authorization", ownerAuth)
    .send({
      spaceId,
      recipeName,
      recipeVersion: "1.0.0",
      modelName: "Qwen/Qwen2.5-Coder-1.5B",
      backend: "pytorch",
      hyperparams: { loraRank: 16, parameterScale: "1.5B" },
      shardIds: [shardId],
    })
    .expect(201);

  const runUid = runCreateRes.body.run.runUid as string;
  assert.equal(runCreateRes.body.run.spaceId, spaceId);
  assert.equal(runCreateRes.body.run.status, "queued");

  const dispatchRes = await request(app)
    .post(`/api/v1/runs/${runUid}/dispatch`)
    .set("Authorization", ownerAuth)
    .send({ apiBaseUrl: "http://127.0.0.1:3001" })
    .expect(200);

  assert.equal(dispatchRes.body.success, true);
  assert.equal(dispatchRes.body.dispatched, true);
  assert.equal(dispatchRes.body.orchestrator, "webhook");
  assert.equal(dispatchRes.body.externalJobId, "ext_e2e_job_001");
  assert.equal(dispatchRes.body.run.status, "running");

  assert.equal(receivedWebhooks.length, 1);
  const webhookCall = receivedWebhooks[0]!;
  assert.equal(
    verifyTrainingCallbackSignature(webhookCall.rawBody, webhookCall.signature, webhookSecret),
    true,
    "Webhook dispatch payload must carry a valid HMAC-SHA256 X-Training-Signature",
  );
  assert.equal(webhookCall.parsed["runUid"], runUid);
  assert.equal(webhookCall.parsed["spaceId"], spaceId);

  const callbackPayload = JSON.stringify({
    status: "completed",
    step: 100,
    loss: 0.14,
    evalPassRate: 0.97,
    checkpoint: {
      name: "acme-thermal-lora",
      version: "1.0.0-e2e",
      kind: "lora-adapter",
      artifactUri: "s3://msx-checkpoints/acme/thermal-lora-100.safetensors",
      sha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      parameterCount: "1.5B",
    },
  });
  const callbackSig = signTrainingCallbackPayload(callbackPayload, callbackSecret);

  const callbackRes = await request(app)
    .post(`/api/v1/runs/${runUid}/worker-callback`)
    .set("X-Training-Signature", callbackSig)
    .set("Content-Type", "application/json")
    .send(callbackPayload)
    .expect(200);

  assert.equal(callbackRes.body.success, true);
  assert.equal(callbackRes.body.run.status, "completed");
  assert.ok(callbackRes.body.registeredModel);
  assert.equal(callbackRes.body.registeredModel.name, "acme-thermal-lora");
  assert.equal(callbackRes.body.registeredModel.version, "1.0.0-e2e");
  assert.equal(callbackRes.body.registeredModel.spaceId, spaceId);

  const modelsRes = await request(app)
    .get(`/api/v1/models?spaceId=${encodeURIComponent(spaceId)}`)
    .expect(200);

  assert.equal(modelsRes.body.total, 1);
  assert.equal(modelsRes.body.models[0].name, "acme-thermal-lora");
  assert.equal(modelsRes.body.models[0].version, "1.0.0-e2e");
  assert.equal(modelsRes.body.models[0].spaceId, spaceId);
});
