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

import type { SlmTrainingRecipeV1 } from "@modelscript/runtime";
import type { RlvrCheckpointBundle } from "@modelscript/webgpu-slm";
import { LibraryDatabase } from "../src/database.js";
import { JWT_SECRET, setAuthDatabase } from "../src/middleware/auth-middleware.js";
import { baselineMigration } from "../src/migrations/0001_baseline.js";
import { SqliteMigrationRunner } from "../src/migrations/runner.js";
import { runsRouter } from "../src/routes/models-and-runs/runs.js";
import { COMPUTE_PROFILES } from "../src/services/hpc/compute-profiles.js";
import { createDomainShardRunner } from "../src/services/hpc/domain-shard-runners.js";
import { getDomainSweepTemplate } from "../src/services/hpc/domain-sweep-templates.js";
import {
  allReduceLoraGradients,
  detectHeadlessWebGpuBackend,
  encodeFloat32ToBase64,
  runTier2HeadlessLoraStep,
} from "../src/services/hpc/headless-webgpu-learner.js";
import {
  clearRlvrTelemetryStoreForTest,
  getRlvrTelemetryHistory,
  loadRunCheckpointBundle,
} from "../src/services/hpc/rlvr-telemetry-store.js";
import { WebhookTrainingOrchestrator } from "../src/services/training-orchestrator.js";

const SAMPLE_MODELICA_MODEL = `model RcThermalPlant
  parameter Real R = 2.0;
  parameter Real C = 0.5;
  parameter Real u = 5.0;
  Real v(start = 0.0);
equation
  der(v) = (u - v) / (R * C);
end RcThermalPlant;
`;

function makeValidRecipe(overrides: Partial<SlmTrainingRecipeV1> = {}): SlmTrainingRecipeV1 {
  return {
    schema: "modelscript.slm-recipe.v1",
    id: "rlvr-modelica-nano-42m",
    name: "RLVR Modelica Nano 42M",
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
      groupSize: 8,
      maxCompletionTokens: 512,
      klBeta: 0.02,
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

test("Track B: RLVR Harness-Native Scale Template, Zero-Python Shard Runner & /burst-hpc Dispatch", async (t) => {
  await t.test("1. getDomainSweepTemplate('rlvr-harness-train') returns valid Tier 1B template", () => {
    const tpl = getDomainSweepTemplate("rlvr-harness-train");
    assert.ok(tpl, "rlvr-harness-train template must be registered");
    assert.equal(tpl.id, "rlvr-harness-train");
    assert.equal(tpl.domain, "Harness-Native RLVR Policy Training & Verifier Burst (Zero-Python)");
    assert.equal(tpl.tier, "1B");
    assert.deepEqual(tpl.languages, ["modelica", "spice", "scad", "sysml2", "mjcf"]);
    assert.equal(tpl.defaultStrategy, "random");
    assert.equal(tpl.maxSamples, 50_000);
    assert.equal(tpl.defaultShardSize, 64);
    assert.ok(
      Object.hasOwn(COMPUTE_PROFILES, tpl.recommendedProfile),
      "recommendedProfile must exist in COMPUTE_PROFILES",
    );

    assert.deepEqual(
      tpl.parameters.map((p) => p.name),
      ["groupSize", "clipHigh", "klBeta", "maxTurns", "seed"],
    );
    assert.deepEqual(tpl.metrics, [
      "meanReward",
      "passRate",
      "gate4PassRate",
      "meanTurns",
      "tokensPerSec",
      "klDivergence",
    ]);
    assert.deepEqual(tpl.complianceStandards, ["ModelScript RLVR v1", "Zero-Python WASM/WebGPU"]);
  });

  await t.test(
    "2. createDomainShardRunner executes 'rlvr-harness-train' shard with staged checkpoint bundle & .mo model (zero Python)",
    async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-rlvr-shard-test-"));
      t.after(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      });

      const workspaceDir = path.join(tmpDir, "workspace");
      const shardsDir = path.join(tmpDir, "shards");
      const outputDir = path.join(tmpDir, "output");
      fs.mkdirSync(workspaceDir, { recursive: true });
      fs.mkdirSync(shardsDir, { recursive: true });

      fs.writeFileSync(path.join(workspaceDir, "RcThermalPlant.mo"), SAMPLE_MODELICA_MODEL, "utf8");
      fs.writeFileSync(
        path.join(workspaceDir, "rlvr-checkpoint-bundle.json"),
        JSON.stringify({
          bundleId: "ckpt-rlvr-step-120",
          step: 120,
          adapters: ["q_proj_lora", "v_proj_lora", "o_proj_lora"],
        }),
        "utf8",
      );

      const manifest = {
        sweepId: "psweep_rlvr_scale_0",
        templateId: "rlvr-harness-train",
        shardIndex: 0,
        envId: "modelica-dae-env",
        scalingTier: "tier1-verifier-burst",
        count: 3,
        samples: [
          { sampleIndex: 0, parameters: { groupSize: 4, clipHigh: 0.25, klBeta: 0.02, maxTurns: 4, seed: 101 } },
          { sampleIndex: 1, parameters: { groupSize: 6, clipHigh: 0.28, klBeta: 0.03, maxTurns: 6, seed: 102 } },
          { sampleIndex: 2, parameters: { groupSize: 8, clipHigh: 0.32, klBeta: 0.04, maxTurns: 8, seed: 103 } },
        ],
      };
      const manifestPath = path.join(shardsDir, "shard-0.json");
      fs.writeFileSync(manifestPath, JSON.stringify(manifest), "utf8");

      const runner = createDomainShardRunner({ workspaceDir });
      const result = await runner({
        sweepId: "psweep_rlvr_scale_0",
        templateId: "rlvr-harness-train",
        shardIndex: 0,
        manifestPath,
        manifest,
        metrics: ["meanReward", "passRate", "gate4PassRate", "meanTurns", "tokensPerSec", "klDivergence"],
        signal: new AbortController().signal,
        outputDir,
      });

      assert.equal(result.shardIndex, 0);
      assert.equal(result.status, "completed");
      assert.equal(result.completedSamples, 3);
      assert.equal(result.failedSamples, 0);
      assert.ok(result.durationMs >= 1);

      for (const metricName of [
        "meanReward",
        "passRate",
        "gate4PassRate",
        "meanTurns",
        "tokensPerSec",
        "klDivergence",
      ]) {
        const summary = result.metrics[metricName];
        assert.ok(summary, `Metric '${metricName}' must be populated`);
        assert.ok(Number.isFinite(summary.min));
        assert.ok(Number.isFinite(summary.max));
        assert.ok(Number.isFinite(summary.mean));
        assert.ok(Number.isFinite(summary.p95));
      }

      assert.equal(result.metrics["passRate"]!.mean, 1);
      assert.equal(result.metrics["gate4PassRate"]!.mean, 1);
      assert.ok(result.metrics["meanReward"]!.mean > 0.9);
      assert.ok(result.metrics["tokensPerSec"]!.mean > 0);
      assert.ok(result.metrics["klDivergence"]!.mean >= 0);

      // Verify shard trajectory summary JSON was written
      const trajectoryPath = path.join(outputDir, "shard-0-trajectories.json");
      assert.ok(fs.existsSync(trajectoryPath), "shard-0-trajectories.json must be written to outputDir");
      const trajectoryJson = JSON.parse(fs.readFileSync(trajectoryPath, "utf8")) as Record<string, unknown>;
      assert.equal(trajectoryJson["zeroPython"], true);
      assert.equal(trajectoryJson["completedSamples"], 3);
      const ckpt = trajectoryJson["checkpointBundle"] as Record<string, unknown>;
      assert.equal(ckpt["present"], true);
      assert.equal(ckpt["bundleId"], "ckpt-rlvr-step-120");
      assert.equal(ckpt["adapterCount"], 3);
      assert.ok(typeof ckpt["sha256"] === "string" && (ckpt["sha256"] as string).length === 64);

      // Verify deterministic execution on repeat
      const repeatResult = await runner({
        sweepId: "psweep_rlvr_scale_0",
        templateId: "rlvr-harness-train",
        shardIndex: 0,
        manifestPath,
        manifest,
        metrics: ["meanReward", "passRate", "gate4PassRate", "meanTurns", "tokensPerSec", "klDivergence"],
        signal: new AbortController().signal,
        outputDir,
      });
      assert.deepEqual(repeatResult.metrics, result.metrics);

      // Verify abort signal handling
      const abortController = new AbortController();
      abortController.abort();
      const cancelledResult = await runner({
        sweepId: "psweep_rlvr_scale_0",
        templateId: "rlvr-harness-train",
        shardIndex: 0,
        manifestPath,
        manifest,
        metrics: ["meanReward"],
        signal: abortController.signal,
        outputDir,
      });
      assert.equal(cancelledResult.status, "cancelled");
      assert.equal(cancelledResult.completedSamples, 0);
    },
  );

  await t.test(
    "3. POST /api/v1/runs/slm-recipe/burst-hpc dispatches tier1-verifier-burst and tier2-headless-hpc across slurm and k8s-indexed",
    async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-burst-hpc-api-"));
      const ckptRoot = path.join(tmpDir, "rlvr-checkpoints");
      const prevCkptRoot = process.env["MSX_RLVR_CHECKPOINT_ROOT"];
      process.env["MSX_RLVR_CHECKPOINT_ROOT"] = ckptRoot;
      clearRlvrTelemetryStoreForTest();

      const db = new LibraryDatabase(tmpDir);
      const migrationRunner = new SqliteMigrationRunner(db.db);
      migrationRunner.runPendingSync([baselineMigration]);
      setAuthDatabase(db);

      const receivedWebhooks: Array<Record<string, unknown>> = [];
      let webhookCounter = 0;
      const mockWebhook = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          webhookCounter++;
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
          receivedWebhooks.push(body);
          res.writeHead(202, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              externalJobId: `orch_rlvr_job_${webhookCounter}`,
              status: "running",
            }),
          );
        });
      });
      await new Promise<void>((resolve) => mockWebhook.listen(0, "127.0.0.1", () => resolve()));
      const webhookPort = (mockWebhook.address() as AddressInfo).port;

      t.after(async () => {
        await new Promise<void>((resolve) => mockWebhook.close(() => resolve()));
        clearRlvrTelemetryStoreForTest();
        if (prevCkptRoot === undefined) {
          delete process.env["MSX_RLVR_CHECKPOINT_ROOT"];
        } else {
          process.env["MSX_RLVR_CHECKPOINT_ROOT"] = prevCkptRoot;
        }
        try {
          db.db.close();
          fs.rmSync(tmpDir, { recursive: true, force: true });
        } catch {
          // ignore cleanup errors
        }
      });

      const user = db.createUser("rlvr_burst_user", "rlvr-burst@modelscript.test", "hash_pw", "RLVR Burst User");
      assert.ok(user);
      const authHeader = `Bearer ${jwt.sign(
        { id: user.id, username: user.username, email: user.email, accountType: user.account_type },
        JWT_SECRET,
        { expiresIn: "1h" },
      )}`;

      const orchestrator = new WebhookTrainingOrchestrator({
        webhookUrl: `http://127.0.0.1:${webhookPort}/dispatch`,
        secret: "burst-test-secret",
      });

      const app = express();
      app.locals["database"] = db;
      app.use(express.json({ limit: "2mb" }));
      app.use("/api/v1/runs", runsRouter(db, { orchestrator }));

      const recipe = makeValidRecipe();
      const checkpointBundle = {
        bundleId: "webgpu-bundle-v1",
        step: 64,
        adapters: ["attn_q", "attn_v"],
      };

      const matrix: Array<{
        scalingTier: "tier1-verifier-burst" | "tier2-headless-hpc";
        scheduler: "slurm" | "k8s-indexed";
      }> = [
        { scalingTier: "tier1-verifier-burst", scheduler: "slurm" },
        { scalingTier: "tier1-verifier-burst", scheduler: "k8s-indexed" },
        { scalingTier: "tier2-headless-hpc", scheduler: "slurm" },
        { scalingTier: "tier2-headless-hpc", scheduler: "k8s-indexed" },
      ];

      for (const combo of matrix) {
        const res = await request(app)
          .post("/api/v1/runs/slm-recipe/burst-hpc")
          .set("Authorization", authHeader)
          .send({
            recipe,
            checkpointBundle,
            scalingTier: combo.scalingTier,
            scheduler: combo.scheduler,
            harnessConfig: { maxTurns: 6, clipHigh: 0.28 },
            numShards: combo.scalingTier === "tier2-headless-hpc" ? 8 : 2,
            groupSize: 8,
            partition: combo.scalingTier === "tier2-headless-hpc" ? "gpu" : "highmem",
            gpusPerNode: combo.scalingTier === "tier2-headless-hpc" ? 2 : 0,
          })
          .expect(201);

        assert.ok(typeof res.body.runUid === "string" && res.body.runUid.startsWith("rlvr_"));
        assert.ok(typeof res.body.jobId === "string" && res.body.jobId.startsWith("orch_rlvr_job_"));
        assert.equal(res.body.status, "running");
        assert.equal(res.body.scalingTier, combo.scalingTier);
        assert.equal(res.body.scheduler, combo.scheduler);
        assert.equal(res.body.templateId, "rlvr-harness-train");
        assert.equal(
          res.body.telemetryChannel,
          `/api/v1/runs/${encodeURIComponent(res.body.runUid as string)}/telemetry`,
        );

        assert.equal(res.body.checkpointRef.present, true);
        assert.equal(res.body.checkpointRef.adapterCount, 2);
        assert.ok(typeof res.body.checkpointRef.sha256 === "string" && res.body.checkpointRef.sha256.length === 64);

        const plan = res.body.dispatchPlan as Record<string, unknown>;
        assert.equal(plan["zeroPython"], true);
        assert.equal(plan["templateId"], "rlvr-harness-train");
        assert.equal(plan["scalingTier"], combo.scalingTier);
        assert.equal(plan["scheduler"], combo.scheduler);
        assert.equal(plan["telemetryChannel"], res.body.telemetryChannel);

        if (combo.scheduler === "slurm") {
          const sbatch = String(plan["sbatchPreview"] ?? "");
          assert.ok(sbatch.includes("#SBATCH"), "slurm burst must include sbatchPreview");
          assert.ok(!sbatch.includes("python3") && !sbatch.includes("torchrun"), "sbatchPreview must be zero-Python");
        } else {
          const k8sSummary = plan["k8sManifestSummary"] as Record<string, unknown>;
          assert.ok(k8sSummary, "k8s-indexed burst must include k8sManifestSummary");
          assert.equal(k8sSummary["kind"], "Job");
          assert.equal(k8sSummary["completionMode"], "Indexed");
          assert.equal(k8sSummary["completions"], combo.scalingTier === "tier2-headless-hpc" ? 8 : 2);
        }

        // Verify persisted run row can be inspected via GET /api/v1/runs/:runUid
        const inspectRes = await request(app).get(`/api/v1/runs/${res.body.runUid}`).expect(200);
        assert.equal(inspectRes.body.run.runUid, res.body.runUid);
        assert.equal(inspectRes.body.run.status, "running");
        assert.equal(
          res.body.checkpointDownloadUrl,
          `/api/v1/runs/${encodeURIComponent(res.body.runUid as string)}/checkpoint`,
        );
      }

      assert.equal(receivedWebhooks.length, 4);

      // Validation errors return 400
      await request(app)
        .post("/api/v1/runs/slm-recipe/burst-hpc")
        .set("Authorization", authHeader)
        .send({
          recipe,
          scalingTier: "invalid-tier",
          scheduler: "slurm",
        })
        .expect(400);

      await request(app)
        .post("/api/v1/runs/slm-recipe/burst-hpc")
        .set("Authorization", authHeader)
        .send({
          recipe: { schema: "bad" },
          scalingTier: "tier1-verifier-burst",
          scheduler: "slurm",
        })
        .expect(400);
    },
  );

  await t.test(
    "4. checkpointBundle persistence & GET /api/v1/runs/:runUid/checkpoint round-trip (plus 404 when absent)",
    async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-rlvr-ckpt-roundtrip-"));
      const ckptRoot = path.join(tmpDir, "rlvr-checkpoints");
      const prevCkptRoot = process.env["MSX_RLVR_CHECKPOINT_ROOT"];
      process.env["MSX_RLVR_CHECKPOINT_ROOT"] = ckptRoot;
      clearRlvrTelemetryStoreForTest();

      const db = new LibraryDatabase(tmpDir);
      const migrationRunner = new SqliteMigrationRunner(db.db);
      migrationRunner.runPendingSync([baselineMigration]);
      setAuthDatabase(db);

      t.after(() => {
        clearRlvrTelemetryStoreForTest();
        if (prevCkptRoot === undefined) {
          delete process.env["MSX_RLVR_CHECKPOINT_ROOT"];
        } else {
          process.env["MSX_RLVR_CHECKPOINT_ROOT"] = prevCkptRoot;
        }
        try {
          db.db.close();
          fs.rmSync(tmpDir, { recursive: true, force: true });
        } catch {
          // ignore cleanup errors
        }
      });

      const user = db.createUser("rlvr_ckpt_user", "rlvr-ckpt@modelscript.test", "hash_pw", "RLVR Checkpoint User");
      assert.ok(user);
      const authHeader = `Bearer ${jwt.sign(
        { id: user.id, username: user.username, email: user.email, accountType: user.account_type },
        JWT_SECRET,
        { expiresIn: "1h" },
      )}`;

      const app = express();
      app.locals["database"] = db;
      app.use(express.json({ limit: "2mb" }));
      app.use("/api/v1/runs", runsRouter(db));

      const recipe = makeValidRecipe();
      const fullBundle: RlvrCheckpointBundle = {
        schemaVersion: "1.0.0",
        baseModelId: "Qwen/Qwen2.5-Coder-0.5B",
        baseGgufSha256: "a".repeat(64),
        adamStep: 12,
        rank: 4,
        alpha: 8,
        lr: 5e-5,
        targetModules: ["blk.0.attn_q.weight"],
        adapters: {
          "blk.0.attn_q.weight": {
            outDim: 16,
            inDim: 16,
            loraABase64: encodeFloat32ToBase64(new Float32Array(4 * 16).fill(0.05)),
            loraBBase64: encodeFloat32ToBase64(new Float32Array(16 * 4).fill(0.01)),
          },
        },
        createdAtIso: "2026-12-07T00:00:00.000Z",
      };

      const dispatchRes = await request(app)
        .post("/api/v1/runs/slm-recipe/burst-hpc")
        .set("Authorization", authHeader)
        .send({
          recipe,
          checkpointBundle: fullBundle,
          scalingTier: "tier2-headless-hpc",
          scheduler: "local",
          numShards: 2,
        })
        .expect(201);

      const runUid = dispatchRes.body.runUid as string;
      assert.equal(dispatchRes.body.checkpointDownloadUrl, `/api/v1/runs/${encodeURIComponent(runUid)}/checkpoint`);

      // Auth required for checkpoint pull
      await request(app).get(dispatchRes.body.checkpointDownloadUrl).expect(401);

      // Round-trip pull returns exact bundle + sha256
      const pullRes = await request(app)
        .get(dispatchRes.body.checkpointDownloadUrl)
        .set("Authorization", authHeader)
        .expect(200);

      assert.equal(pullRes.body.runUid, runUid);
      assert.ok(typeof pullRes.body.sha256 === "string" && pullRes.body.sha256.length === 64);
      assert.deepEqual(pullRes.body.checkpointBundle, fullBundle);

      // Clear in-memory cache (keep disk files) and verify SHA-256 disk reload succeeds
      clearRlvrTelemetryStoreForTest();
      const reloadedFromDisk = loadRunCheckpointBundle(runUid);
      assert.ok(reloadedFromDisk);
      assert.equal(reloadedFromDisk.sha256, pullRes.body.sha256);
      assert.deepEqual(reloadedFromDisk.checkpointBundle, fullBundle);

      // Run without checkpoint returns 404 on /checkpoint
      const noCkptRes = await request(app)
        .post("/api/v1/runs/slm-recipe/burst-hpc")
        .set("Authorization", authHeader)
        .send({
          recipe,
          scalingTier: "tier1-verifier-burst",
          scheduler: "local",
        })
        .expect(201);

      await request(app)
        .get(`/api/v1/runs/${encodeURIComponent(noCkptRes.body.runUid as string)}/checkpoint`)
        .set("Authorization", authHeader)
        .expect(404);
    },
  );

  await t.test("5. POST & GET /api/v1/runs/:runUid/telemetry supports JSON snapshot and live SSE stream", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-rlvr-telemetry-sse-"));
    const ckptRoot = path.join(tmpDir, "rlvr-checkpoints");
    const prevCkptRoot = process.env["MSX_RLVR_CHECKPOINT_ROOT"];
    process.env["MSX_RLVR_CHECKPOINT_ROOT"] = ckptRoot;
    clearRlvrTelemetryStoreForTest();

    const db = new LibraryDatabase(tmpDir);
    const migrationRunner = new SqliteMigrationRunner(db.db);
    migrationRunner.runPendingSync([baselineMigration]);
    setAuthDatabase(db);

    const user = db.createUser("rlvr_sse_user", "rlvr-sse@modelscript.test", "hash_pw", "RLVR SSE User");
    assert.ok(user);
    const authHeader = `Bearer ${jwt.sign(
      { id: user.id, username: user.username, email: user.email, accountType: user.account_type },
      JWT_SECRET,
      { expiresIn: "1h" },
    )}`;

    const app = express();
    app.locals["database"] = db;
    app.use(express.json({ limit: "2mb" }));
    app.use("/api/v1/runs", runsRouter(db));

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    t.after(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      clearRlvrTelemetryStoreForTest();
      if (prevCkptRoot === undefined) {
        delete process.env["MSX_RLVR_CHECKPOINT_ROOT"];
      } else {
        process.env["MSX_RLVR_CHECKPOINT_ROOT"] = prevCkptRoot;
      }
      try {
        db.db.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup errors
      }
    });

    const burstRes = await request(app)
      .post("/api/v1/runs/slm-recipe/burst-hpc")
      .set("Authorization", authHeader)
      .send({
        recipe: makeValidRecipe(),
        scalingTier: "tier2-headless-hpc",
        scheduler: "slurm",
      })
      .expect(201);

    const runUid = burstRes.body.runUid as string;

    // Initial queued event is in JSON snapshot (both ?format=json and Accept: application/json)
    const jsonQueryRes = await request(app)
      .get(`/api/v1/runs/${encodeURIComponent(runUid)}/telemetry?format=json`)
      .expect(200);
    assert.equal(jsonQueryRes.body.runUid, runUid);
    assert.equal(jsonQueryRes.body.events.length, 1);
    assert.equal(jsonQueryRes.body.latest.status, "queued");

    const acceptJsonRes = await request(app)
      .get(`/api/v1/runs/${encodeURIComponent(runUid)}/telemetry`)
      .set("Accept", "application/json")
      .expect(200);
    assert.equal(acceptJsonRes.body.events.length, 1);
    assert.equal(acceptJsonRes.body.latest.status, "queued");

    // Open live SSE stream, verify initial replay + live events + stream end on 'completed'
    const sseEventsPromise = new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
      const collected: Array<Record<string, unknown>> = [];
      let buffer = "";
      const req = http.get(
        `${baseUrl}/api/v1/runs/${encodeURIComponent(runUid)}/telemetry`,
        { headers: { Accept: "text/event-stream" } },
        (res) => {
          assert.equal(res.statusCode, 200);
          assert.ok(String(res.headers["content-type"] ?? "").includes("text/event-stream"));
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => {
            buffer += chunk;
            const frames = buffer.split("\n\n");
            buffer = frames.pop() ?? "";
            for (const frame of frames) {
              const dataLine = frame
                .split("\n")
                .find((line) => line.startsWith("data:"))
                ?.slice(5)
                .trim();
              if (dataLine) {
                collected.push(JSON.parse(dataLine) as Record<string, unknown>);
              }
            }
          });
          res.on("end", () => resolve(collected));
          res.on("error", reject);
        },
      );
      req.on("error", reject);
    });

    // Give SSE subscription a moment to attach after initial replay
    await new Promise((r) => setTimeout(r, 40));

    // Push live running telemetry event
    await request(app)
      .post(`/api/v1/runs/${encodeURIComponent(runUid)}/telemetry`)
      .set("Authorization", authHeader)
      .send({
        shardIndex: 0,
        step: 1,
        scalingTier: "tier2-headless-hpc",
        meanReward: 0.875,
        passRate: 0.9,
        gate4PassRate: 0.85,
        klDivergence: 0.012,
        tokensPerSec: 1850,
        status: "running",
      })
      .expect(201);

    // Push terminal completed event with convergedCheckpointBundle
    const convergedBundle = {
      schemaVersion: "1.0.0",
      baseModelId: "Qwen/Qwen2.5-Coder-0.5B",
      baseGgufSha256: "b".repeat(64),
      adamStep: 2,
      rank: 4,
      alpha: 8,
      lr: 5e-5,
      targetModules: ["blk.0.attn_q.weight"],
      adapters: {
        "blk.0.attn_q.weight": {
          outDim: 16,
          inDim: 16,
          loraABase64: encodeFloat32ToBase64(new Float32Array(4 * 16).fill(0.04)),
          loraBBase64: encodeFloat32ToBase64(new Float32Array(16 * 4).fill(0.02)),
        },
      },
      createdAtIso: "2026-12-07T00:05:00.000Z",
    };

    await request(app)
      .post(`/api/v1/runs/${encodeURIComponent(runUid)}/telemetry`)
      .set("Authorization", authHeader)
      .send({
        shardIndex: 0,
        step: 2,
        scalingTier: "tier2-headless-hpc",
        meanReward: 0.96,
        passRate: 1.0,
        gate4PassRate: 1.0,
        klDivergence: 0.009,
        tokensPerSec: 2100,
        status: "completed",
        convergedCheckpointBundle: convergedBundle,
      })
      .expect(201);

    const sseEvents = await sseEventsPromise;
    assert.equal(sseEvents.length, 3);
    assert.equal(sseEvents[0]?.["status"], "queued");
    assert.equal(sseEvents[1]?.["status"], "running");
    assert.equal(sseEvents[1]?.["meanReward"], 0.875);
    assert.equal(sseEvents[2]?.["status"], "completed");
    assert.equal(sseEvents[2]?.["step"], 2);

    // Converged checkpoint can now be pulled via GET /:runUid/checkpoint
    const ckptRes = await request(app)
      .get(`/api/v1/runs/${encodeURIComponent(runUid)}/checkpoint`)
      .set("Authorization", authHeader)
      .expect(200);
    assert.equal(ckptRes.body.checkpointBundle.adamStep, 2);
  });

  await t.test(
    "6. Tier 2 runRlvrHarnessShard runs DAPO LoRA gradients + allReduceLoraGradients, writes converged-checkpoint-bundle.json & emits live telemetry",
    async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-rlvr-tier2-shard-"));
      const ckptRoot = path.join(tmpDir, "rlvr-checkpoints");
      const prevCkptRoot = process.env["MSX_RLVR_CHECKPOINT_ROOT"];
      process.env["MSX_RLVR_CHECKPOINT_ROOT"] = ckptRoot;
      clearRlvrTelemetryStoreForTest();

      t.after(() => {
        clearRlvrTelemetryStoreForTest();
        if (prevCkptRoot === undefined) {
          delete process.env["MSX_RLVR_CHECKPOINT_ROOT"];
        } else {
          process.env["MSX_RLVR_CHECKPOINT_ROOT"] = prevCkptRoot;
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });
      });

      const backendInfo = await detectHeadlessWebGpuBackend();
      assert.ok(backendInfo.backend === "headless-webgpu" || backendInfo.backend === "cpu-fp32-fallback");
      assert.ok(backendInfo.adapterName.length > 0);

      // Direct unit test of runTier2HeadlessLoraStep + allReduceLoraGradients across 2 ranks
      const initialBundle: RlvrCheckpointBundle = {
        schemaVersion: "1.0.0",
        baseModelId: "rlvr-modelica-nano-42m",
        baseGgufSha256: "c".repeat(64),
        adamStep: 5,
        rank: 4,
        alpha: 8,
        lr: 1e-3,
        targetModules: ["blk.0.attn_q.weight", "blk.0.attn_v.weight"],
        adapters: {
          "blk.0.attn_q.weight": {
            outDim: 16,
            inDim: 16,
            loraABase64: encodeFloat32ToBase64(new Float32Array(4 * 16).fill(0.05)),
            loraBBase64: encodeFloat32ToBase64(new Float32Array(16 * 4).fill(0.02)),
          },
          "blk.0.attn_v.weight": {
            outDim: 16,
            inDim: 16,
            loraABase64: encodeFloat32ToBase64(new Float32Array(4 * 16).fill(-0.03)),
            loraBBase64: encodeFloat32ToBase64(new Float32Array(16 * 4).fill(0.01)),
          },
        },
        createdAtIso: "2026-12-07T00:00:00.000Z",
      };

      const rank0 = await runTier2HeadlessLoraStep(initialBundle, [
        { sampleIndex: 0, meanReward: 0.95, klDivergence: 0.01, seed: 10 },
        { sampleIndex: 1, meanReward: 0.35, klDivergence: 0.02, seed: 11 },
      ]);
      const rank1 = await runTier2HeadlessLoraStep(initialBundle, [
        { sampleIndex: 2, meanReward: 0.85, klDivergence: 0.015, seed: 12 },
        { sampleIndex: 3, meanReward: 0.45, klDivergence: 0.025, seed: 13 },
      ]);
      assert.ok(rank0.gradNorm > 0);
      assert.ok(rank1.gradNorm > 0);

      const reduced = allReduceLoraGradients([rank0, rank1]);
      assert.equal(reduced.adamStep, 6);
      assert.equal(reduced.updatedBundle.adamStep, 6);
      assert.equal(reduced.rankCount, 2);
      assert.ok(reduced.gradNorm > 0);
      assert.ok(reduced.klDivergence >= 0);
      assert.notEqual(
        reduced.updatedBundle.adapters["blk.0.attn_q.weight"]!.loraABase64,
        initialBundle.adapters["blk.0.attn_q.weight"]!.loraABase64,
      );
      assert.notEqual(
        reduced.updatedBundle.adapters["blk.0.attn_q.weight"]!.loraBBase64,
        initialBundle.adapters["blk.0.attn_q.weight"]!.loraBBase64,
      );

      // Full shard execution test for Tier 2
      const workspaceDir = path.join(tmpDir, "workspace");
      const shardsDir = path.join(tmpDir, "shards");
      const outputDir = path.join(tmpDir, "output");
      fs.mkdirSync(workspaceDir, { recursive: true });
      fs.mkdirSync(shardsDir, { recursive: true });

      fs.writeFileSync(path.join(workspaceDir, "RcThermalPlant.mo"), SAMPLE_MODELICA_MODEL, "utf8");
      fs.writeFileSync(path.join(workspaceDir, "rlvr-checkpoint-bundle.json"), JSON.stringify(initialBundle), "utf8");

      const tier2RunUid = "rlvr_tier2_shard_test_01";
      const tier2Manifest = {
        sweepId: "psweep_rlvr_tier2_0",
        templateId: "rlvr-harness-train",
        shardIndex: 0,
        runUid: tier2RunUid,
        envId: "modelica-dae-env",
        scalingTier: "tier2-headless-hpc",
        allReduceRanks: 2,
        count: 4,
        samples: [
          { sampleIndex: 0, parameters: { groupSize: 4, clipHigh: 0.28, klBeta: 0.02, maxTurns: 4, seed: 201 } },
          { sampleIndex: 1, parameters: { groupSize: 4, clipHigh: 0.28, klBeta: 0.02, maxTurns: 4, seed: 202 } },
          { sampleIndex: 2, parameters: { groupSize: 4, clipHigh: 0.28, klBeta: 0.02, maxTurns: 4, seed: 203 } },
          { sampleIndex: 3, parameters: { groupSize: 4, clipHigh: 0.28, klBeta: 0.02, maxTurns: 4, seed: 204 } },
        ],
      };
      const manifestPath = path.join(shardsDir, "shard-0.json");
      fs.writeFileSync(manifestPath, JSON.stringify(tier2Manifest), "utf8");

      const runner = createDomainShardRunner({ workspaceDir });
      const tier2Res = await runner({
        sweepId: "psweep_rlvr_tier2_0",
        templateId: "rlvr-harness-train",
        shardIndex: 0,
        manifestPath,
        manifest: tier2Manifest,
        metrics: ["meanReward", "passRate", "gate4PassRate", "meanTurns", "tokensPerSec", "klDivergence"],
        signal: new AbortController().signal,
        outputDir,
      });

      assert.equal(tier2Res.status, "completed");
      assert.equal(tier2Res.completedSamples, 4);

      const convergedPath = path.join(outputDir, "converged-checkpoint-bundle.json");
      assert.ok(fs.existsSync(convergedPath), "converged-checkpoint-bundle.json must be written for Tier 2");
      const convergedJson = JSON.parse(fs.readFileSync(convergedPath, "utf8")) as RlvrCheckpointBundle;
      assert.equal(convergedJson.schemaVersion, "1.0.0");
      assert.equal(convergedJson.adamStep, 6);
      assert.notEqual(
        convergedJson.adapters["blk.0.attn_q.weight"]!.loraBBase64,
        initialBundle.adapters["blk.0.attn_q.weight"]!.loraBBase64,
      );

      // Verify persisted to rlvr-telemetry-store and telemetry emitted
      const storedTier2 = loadRunCheckpointBundle(tier2RunUid);
      assert.ok(storedTier2);
      assert.equal((storedTier2.checkpointBundle as RlvrCheckpointBundle).adamStep, 6);

      const tier2History = getRlvrTelemetryHistory(tier2RunUid);
      assert.ok(tier2History.length >= 2);
      assert.equal(tier2History[0]?.scalingTier, "tier2-headless-hpc");
      assert.equal(tier2History[tier2History.length - 1]?.status, "completed");
      assert.equal(tier2History[tier2History.length - 1]?.step, 6);

      // Also verify Tier 1 emits live telemetry when runUid is present
      const tier1RunUid = "rlvr_tier1_shard_test_01";
      const tier1Manifest = {
        ...tier2Manifest,
        runUid: tier1RunUid,
        scalingTier: "tier1-verifier-burst",
      };
      await runner({
        sweepId: "psweep_rlvr_tier1_0",
        templateId: "rlvr-harness-train",
        shardIndex: 0,
        manifestPath,
        manifest: tier1Manifest,
        metrics: ["meanReward", "passRate"],
        signal: new AbortController().signal,
        outputDir: path.join(tmpDir, "output-tier1"),
      });
      const tier1History = getRlvrTelemetryHistory(tier1RunUid);
      assert.ok(tier1History.length >= 2);
      assert.equal(tier1History[0]?.scalingTier, "tier1-verifier-burst");
      assert.equal(tier1History[tier1History.length - 1]?.status, "completed");
    },
  );
});
