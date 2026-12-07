// SPDX-License-Identifier: AGPL-3.0-or-later

import express from "express";
import jwt from "jsonwebtoken";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import request from "supertest";

process.env["NODE_ENV"] = "test";

import { LibraryDatabase } from "../src/database.js";
import { JWT_SECRET, setAuthDatabase } from "../src/middleware/auth-middleware.js";
import { baselineMigration } from "../src/migrations/0001_baseline.js";
import { SqliteMigrationRunner } from "../src/migrations/runner.js";
import { modelsRouter } from "../src/routes/models-and-runs/models.js";
import { runsRouter } from "../src/routes/models-and-runs/runs.js";
import {
  DryRunTrainingOrchestrator,
  resolveTrainingOrchestratorFromEnv,
  signTrainingCallbackPayload,
  verifyTrainingCallbackSignature,
  WebhookTrainingOrchestrator,
} from "../src/services/training-orchestrator.js";

test("Training Orchestrator Dispatch, Signed Worker Callback Metrics & Checkpoint Auto-Registration", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "training-orchestrator-test-"));
  const storageDir = path.join(tmpDir, "storage");
  const db = new LibraryDatabase(tmpDir);
  const migrationRunner = new SqliteMigrationRunner(db.db);
  migrationRunner.runPendingSync([baselineMigration]);
  setAuthDatabase(db);

  const receivedWebhookPayloads: Array<{
    rawBody: string;
    parsed: Record<string, unknown>;
    signature: string | undefined;
  }> = [];
  const webhookSecret = "whsec_training_orchestrator_test_secret_12345";
  const callbackSecret = "cbsec_training_worker_callback_secret_67890";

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
        // ignore
      }
      receivedWebhookPayloads.push({ rawBody, parsed, signature });
      res.writeHead(202, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          externalJobId: "ext_gpu_job_98765",
          status: "running",
        }),
      );
    });
  });

  await new Promise<void>((resolve) => mockWebhookServer.listen(0, "127.0.0.1", () => resolve()));
  const webhookPort = (mockWebhookServer.address() as AddressInfo).port;
  const webhookUrl = `http://127.0.0.1:${webhookPort}/dispatch`;

  const prevWebhookEnv = process.env["TRAINING_ORCHESTRATOR_WEBHOOK_URL"];
  const prevOrchestratorSecretEnv = process.env["TRAINING_ORCHESTRATOR_SECRET"];
  const prevCallbackSecretEnv = process.env["TRAINING_CALLBACK_SECRET"];

  t.after(async () => {
    if (prevWebhookEnv === undefined) delete process.env["TRAINING_ORCHESTRATOR_WEBHOOK_URL"];
    else process.env["TRAINING_ORCHESTRATOR_WEBHOOK_URL"] = prevWebhookEnv;

    if (prevOrchestratorSecretEnv === undefined) delete process.env["TRAINING_ORCHESTRATOR_SECRET"];
    else process.env["TRAINING_ORCHESTRATOR_SECRET"] = prevOrchestratorSecretEnv;

    if (prevCallbackSecretEnv === undefined) delete process.env["TRAINING_CALLBACK_SECRET"];
    else process.env["TRAINING_CALLBACK_SECRET"] = prevCallbackSecretEnv;

    await new Promise<void>((resolve) => mockWebhookServer.close(() => resolve()));
    try {
      db.db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  });

  const owner = db.createUser("orch_owner", "orch-owner@modelscript.test", "hash_pw", "Orch Owner");
  const other = db.createUser("orch_other", "orch-other@modelscript.test", "hash_pw", "Orch Other");
  assert.ok(owner && other);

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

  const space = db.createSpace({
    slug: "space-orchestrator-flywheel",
    name: "Orchestrator Flywheel Space",
    tagline: "Space for live orchestrator dispatch & checkpoint auto-registration",
    description: "Tests live webhook dispatch and worker-callback registration",
    ownerType: "user",
    userId: owner.id,
    creatorUserId: owner.id,
    visibility: "public",
    domainPreset: "mechatronics",
  });

  const webhookOrchestrator = new WebhookTrainingOrchestrator({
    webhookUrl,
    secret: webhookSecret,
  });

  const app = express();
  app.locals["database"] = db;
  app.use(express.json({ limit: "2mb" }));
  app.use("/api/v1/runs", runsRouter(db, { orchestrator: webhookOrchestrator }));
  app.use("/api/v1/models", modelsRouter(db, storageDir));

  await t.test("1. Signing helpers, DryRunTrainingOrchestrator & resolveTrainingOrchestratorFromEnv", async () => {
    const sample = JSON.stringify({ step: 10, loss: 0.5 });
    const sig = signTrainingCallbackPayload(sample, webhookSecret);
    assert.ok(sig.startsWith("sha256="));
    assert.equal(verifyTrainingCallbackSignature(sample, sig, webhookSecret), true);
    assert.equal(verifyTrainingCallbackSignature(sample, "sha256=deadbeef", webhookSecret), false);
    assert.equal(verifyTrainingCallbackSignature(sample, undefined, webhookSecret), false);
    assert.equal(verifyTrainingCallbackSignature(sample, sig, "wrong-secret"), false);

    const dry = new DryRunTrainingOrchestrator();
    assert.equal(dry.name, "dry-run");
    const dryRes = await dry.submit({ backend: "pytorch", run_uid: "r1" }, {});
    assert.deepEqual(dryRes, {
      externalJobId: "",
      status: "queued",
      dryRun: true,
      dispatched: false,
      orchestratorName: "dry-run",
    });

    delete process.env["TRAINING_ORCHESTRATOR_WEBHOOK_URL"];
    assert.equal(resolveTrainingOrchestratorFromEnv().name, "dry-run");

    process.env["TRAINING_ORCHESTRATOR_WEBHOOK_URL"] = webhookUrl;
    assert.equal(resolveTrainingOrchestratorFromEnv().name, "webhook");
    delete process.env["TRAINING_ORCHESTRATOR_WEBHOOK_URL"];
  });

  let runUid = "";

  await t.test("2. WebhookTrainingOrchestrator dispatches run, sets status running & signs payload", async () => {
    const createRes = await request(app)
      .post("/api/v1/runs")
      .set("Authorization", ownerAuth)
      .send({
        spaceId: space.id,
        recipeName: "@ms/thermal-control-lora",
        recipeVersion: "2.1.0",
        modelName: "Qwen/Qwen2.5-Coder-1.5B",
        backend: "pytorch",
        hyperparams: { loraRank: 16, parameterScale: "1.5B", lr: 2e-4 },
        shardIds: ["shard_101"],
      })
      .expect(201);

    runUid = createRes.body.run.runUid as string;
    assert.equal(createRes.body.run.status, "queued");
    assert.equal(createRes.body.run.spaceId, space.id);

    // Explicit dryRun: true skips live orchestrator
    const dryRes = await request(app)
      .post(`/api/v1/runs/${runUid}/dispatch`)
      .set("Authorization", ownerAuth)
      .send({ dryRun: true })
      .expect(200);
    assert.equal(dryRes.body.dryRun, true);
    assert.equal(dryRes.body.dispatched, false);
    assert.equal(dryRes.body.run.status, "queued");
    assert.equal(receivedWebhookPayloads.length, 0);

    // Live dispatch calls WebhookTrainingOrchestrator
    const dispatchRes = await request(app)
      .post(`/api/v1/runs/${runUid}/dispatch`)
      .set("Authorization", ownerAuth)
      .send({ apiBaseUrl: "http://localhost:3001" })
      .expect(200);

    assert.equal(dispatchRes.body.success, true);
    assert.equal(dispatchRes.body.dryRun, false);
    assert.equal(dispatchRes.body.dispatched, true);
    assert.equal(dispatchRes.body.externalJobId, "ext_gpu_job_98765");
    assert.equal(dispatchRes.body.orchestrator, "webhook");
    assert.equal(dispatchRes.body.run.status, "running");
    assert.ok(dispatchRes.body.run.startedAt);
    assert.equal(dispatchRes.body.run.hyperparams.externalJobId, "ext_gpu_job_98765");
    assert.equal(dispatchRes.body.dispatchPlan.externalJobId, "ext_gpu_job_98765");

    assert.equal(receivedWebhookPayloads.length, 1);
    const webhookCall = receivedWebhookPayloads[0]!;
    assert.ok(webhookCall.signature, "Webhook must receive X-Training-Signature");
    assert.equal(
      verifyTrainingCallbackSignature(webhookCall.rawBody, webhookCall.signature, webhookSecret),
      true,
      "Received X-Training-Signature must verify against webhook secret",
    );
    assert.equal(webhookCall.parsed["runUid"], runUid);
    assert.equal(webhookCall.parsed["modelName"], "Qwen/Qwen2.5-Coder-1.5B");
    assert.equal(webhookCall.parsed["recipeName"], "@ms/thermal-control-lora");
    assert.equal(webhookCall.parsed["recipeVersion"], "2.1.0");
    assert.equal(webhookCall.parsed["backend"], "pytorch");
    assert.equal(webhookCall.parsed["spaceId"], space.id);
    assert.ok(webhookCall.parsed["dispatchPlan"]);
  });

  await t.test(
    "3. Worker callback rejects unauthorized calls, streams metrics & auto-registers checkpoint",
    async () => {
      process.env["TRAINING_CALLBACK_SECRET"] = callbackSecret;

      // Missing auth and missing signature -> 401
      await request(app).post(`/api/v1/runs/${runUid}/worker-callback`).send({ step: 50, loss: 0.65 }).expect(401);

      // Invalid signature -> 401
      await request(app)
        .post(`/api/v1/runs/${runUid}/worker-callback`)
        .set("X-Training-Signature", "sha256=0000000000000000000000000000000000000000000000000000000000000000")
        .send({ step: 50, loss: 0.65 })
        .expect(401);

      // Non-owner authenticated user without valid signature -> 403
      await request(app)
        .post(`/api/v1/runs/${runUid}/worker-callback`)
        .set("Authorization", otherAuth)
        .send({ step: 50, loss: 0.65 })
        .expect(403);

      // Valid HMAC-signed worker callback streaming step metrics (step 100)
      const stepPayload = {
        status: "running",
        step: 100,
        loss: 0.42,
        evalPassRate: 0.88,
        metrics: {
          ece: 0.05,
          mActive: 12,
          learningRate: 1.5e-4,
        },
      };
      const stepSig = signTrainingCallbackPayload(JSON.stringify(stepPayload), callbackSecret);
      const stepRes = await request(app)
        .post(`/api/v1/runs/${runUid}/worker-callback`)
        .set("X-Training-Signature", stepSig)
        .send(stepPayload)
        .expect(200);

      assert.equal(stepRes.body.success, true);
      assert.equal(stepRes.body.run.status, "running");
      assert.equal(stepRes.body.metric.step, 100);
      assert.equal(stepRes.body.metric.centerLoss, 0.42);
      assert.equal(stepRes.body.metric.gate1To4PassRate, 0.88);
      assert.equal(stepRes.body.metric.ece, 0.05);
      assert.equal(stepRes.body.metric.mActive, 12);

      // Completion callback with checkpoint auto-registers model_registry_entries row inheriting spaceId
      const completePayload = {
        status: "completed",
        step: 200,
        loss: 0.19,
        evalPassRate: 0.96,
        checkpoint: {
          name: "thermal-control-lora-adapter",
          version: "2.1.0-ckpt200",
          kind: "lora-adapter",
          artifactUri: "s3://msx-checkpoints/thermal-control/step-200.safetensors",
          sha256: "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
          parameterCount: "1.5B",
        },
      };
      const completeSig = signTrainingCallbackPayload(JSON.stringify(completePayload), callbackSecret);
      const completeRes = await request(app)
        .post(`/api/v1/runs/${runUid}/worker-callback`)
        .set("X-Training-Signature", completeSig)
        .send(completePayload)
        .expect(200);

      assert.equal(completeRes.body.success, true);
      assert.equal(completeRes.body.run.status, "completed");
      assert.ok(completeRes.body.run.finishedAt);
      assert.equal(
        completeRes.body.run.latestCheckpointKey,
        "s3://msx-checkpoints/thermal-control/step-200.safetensors",
      );
      assert.ok(completeRes.body.registeredModel);
      assert.equal(completeRes.body.registeredModel.name, "thermal-control-lora-adapter");
      assert.equal(completeRes.body.registeredModel.version, "2.1.0-ckpt200");
      assert.equal(completeRes.body.registeredModel.kind, "lora-adapter");
      assert.equal(completeRes.body.registeredModel.spaceId, space.id);
      assert.equal(
        completeRes.body.registeredModel.storageKey,
        "s3://msx-checkpoints/thermal-control/step-200.safetensors",
      );
      assert.equal(
        completeRes.body.registeredModel.weightSha256,
        "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
      );
      assert.equal(completeRes.body.registeredModel.parameterScale, "1.5B");

      // Verify run + ordered metrics via GET /api/v1/runs/:runUid
      const inspectRes = await request(app).get(`/api/v1/runs/${runUid}`).expect(200);
      assert.equal(inspectRes.body.run.status, "completed");
      assert.equal(inspectRes.body.metrics.length, 2);
      assert.equal(inspectRes.body.metrics[0].step, 100);
      assert.equal(inspectRes.body.metrics[0].centerLoss, 0.42);
      assert.equal(inspectRes.body.metrics[0].gate1To4PassRate, 0.88);
      assert.equal(inspectRes.body.metrics[1].step, 200);
      assert.equal(inspectRes.body.metrics[1].centerLoss, 0.19);

      // Verify auto-registered model appears in Space-scoped GET /api/v1/models?spaceId=...
      const modelsList = await request(app)
        .get(`/api/v1/models?spaceId=${encodeURIComponent(space.id)}`)
        .expect(200);
      assert.equal(modelsList.body.total, 1);
      assert.equal(modelsList.body.models[0].name, "thermal-control-lora-adapter");
      assert.equal(modelsList.body.models[0].version, "2.1.0-ckpt200");
      assert.equal(modelsList.body.models[0].spaceId, space.id);
    },
  );

  await t.test("4. Owner JWT callback authentication and failed run transition without checkpoint", async () => {
    const createRes = await request(app)
      .post("/api/v1/runs")
      .set("Authorization", ownerAuth)
      .send({
        spaceId: space.id,
        recipeName: "@ms/failed-run-check",
        backend: "pytorch",
      })
      .expect(201);
    const failedUid = createRes.body.run.runUid as string;

    // Owner authenticated via Bearer JWT (no X-Training-Signature) can also post worker-callback
    const failRes = await request(app)
      .post(`/api/v1/runs/${failedUid}/worker-callback`)
      .set("Authorization", ownerAuth)
      .send({
        status: "failed",
        step: 15,
        loss: 9.99,
      })
      .expect(200);

    assert.equal(failRes.body.run.status, "failed");
    assert.ok(failRes.body.run.finishedAt);
    assert.equal(failRes.body.metric.step, 15);
    assert.equal(failRes.body.metric.centerLoss, 9.99);
    assert.equal(failRes.body.registeredModel, undefined);
  });
});
