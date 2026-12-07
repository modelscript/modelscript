// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import request from "supertest";

process.env["NODE_ENV"] = "test";

import { createApp } from "../src/app.js";
import { LibraryDatabase } from "../src/database.js";
import { CaeSolverRunner } from "../src/services/cae-solver-runner.js";
import {
  CaeSweepOrchestrator,
  MAX_INLINE_EXECUTION_SAMPLES,
  MAX_SWEEP_SAMPLES,
  type PolyglotShardManifest,
} from "../src/services/cae-sweep-orchestrator.js";
import {
  DOMAIN_SWEEP_TEMPLATES,
  computeShardPlan,
  getDomainSweepTemplate,
  type DomainSweepTier,
} from "../src/services/hpc/domain-sweep-templates.js";
import { HpcEngine } from "../src/services/hpc/hpc-engine.js";
import type { HpcJobSpec } from "../src/services/hpc/hpc-types.js";
import { generateSbatchScript } from "../src/services/hpc/sbatch-generator.js";

test("Polyglot HPC Batch Sweep Engine & Slurm Array Sharding", async (t) => {
  await t.test("DOMAIN_SWEEP_TEMPLATES covers all prioritized tiers and template IDs", () => {
    const expectedIdsByTier: Record<DomainSweepTier, string[]> = {
      "1A": ["psse-n1", "pscad-scr-lvrt", "opendss-hosting"],
      "1B": ["modelica-uq", "ssp-cosim-uq", "ampl-scenario-opt", "rlvr-harness-train"],
      "2A": ["spice-pvt", "kicad-tolerance", "telecom-rf-siting"],
      "2B": ["olga-flow-assurance", "lps-surge"],
      "2C": ["adas-openscenario", "gensys-homologation", "cad-cae-parametric"],
      "3": ["nuclear-bepu-wilks", "pharma-poppk", "water-climate-ensemble"],
    };

    const allTiers: DomainSweepTier[] = ["1A", "1B", "2A", "2B", "2C", "3"];
    for (const tier of allTiers) {
      const tierTemplates = DOMAIN_SWEEP_TEMPLATES.filter((tpl) => tpl.tier === tier);
      assert.ok(tierTemplates.length >= 2, `Tier ${tier} must have at least 2 templates`);
      for (const expectedId of expectedIdsByTier[tier]) {
        const tpl = getDomainSweepTemplate(expectedId);
        assert.ok(tpl, `Missing domain sweep template '${expectedId}'`);
        assert.strictEqual(tpl.tier, tier);
        assert.ok(tpl.languages.length > 0);
        assert.ok(tpl.parameters.length > 0);
        assert.ok(tpl.metrics.length > 0);
        assert.ok(tpl.complianceStandards.length > 0);
        assert.ok(tpl.maxSamples >= 10_000);
        assert.ok(tpl.defaultShardSize >= 1);
      }
    }

    assert.strictEqual(DOMAIN_SWEEP_TEMPLATES.length, 18);
  });

  await t.test(
    "computeShardPlan(10000, 250, 32) produces 40 shards (0-39) and sbatch emits #SBATCH --array=0-39%32",
    () => {
      const plan = computeShardPlan(10_000, 250, 32);

      assert.strictEqual(plan.totalShards, 40);
      assert.strictEqual(plan.shardSize, 250);
      assert.strictEqual(plan.arrayRange, "0-39");
      assert.strictEqual(plan.arrayThrottle, 32);
      assert.strictEqual(plan.shards.length, 40);

      assert.deepStrictEqual(plan.shards[0], {
        shardIndex: 0,
        startSample: 0,
        endSample: 249,
        count: 250,
      });
      assert.deepStrictEqual(plan.shards[39], {
        shardIndex: 39,
        startSample: 9750,
        endSample: 9999,
        count: 250,
      });

      const totalCovered = plan.shards.reduce((acc, s) => acc + s.count, 0);
      assert.strictEqual(totalCovered, 10_000);

      const spec: HpcJobSpec = {
        jobId: "array-sweep-1",
        name: "Polyglot-Array-Sweep",
        command: "modelscript",
        args: ["worker", "--shard-id", "$SLURM_ARRAY_TASK_ID"],
        workingDir: "/workspace",
        resources: {
          partition: "compute",
          cpusPerTask: 4,
          memoryMb: 16384,
          arrayRange: plan.arrayRange,
          arrayThrottle: plan.arrayThrottle,
          shardSize: plan.shardSize,
        },
      };

      const sbatch = generateSbatchScript(spec);
      assert.ok(sbatch.includes("#SBATCH --array=0-39%32\n"), "Must emit #SBATCH --array=0-39%32");

      // Validation & clamping edge cases
      assert.throws(() => computeShardPlan(0, 250), /sampleCount/);
      assert.throws(() => computeShardPlan(100, 0), /shardSize/);

      const clampedSbatch = generateSbatchScript({
        ...spec,
        resources: {
          ...spec.resources,
          arrayRange: "0-9:2",
          arrayThrottle: 99999,
        },
      });
      assert.ok(clampedSbatch.includes("#SBATCH --array=0-9:2%10000\n"), "Throttle must clamp to 10000");

      const unsafeSbatch = generateSbatchScript({
        ...spec,
        resources: {
          ...spec.resources,
          arrayRange: "0-39\n#SBATCH --partition=root",
          arrayThrottle: 16,
        },
      });
      assert.ok(!unsafeSbatch.includes("#SBATCH --array="), "Unsafe arrayRange must be rejected");
      assert.ok(!unsafeSbatch.includes("--partition=root"), "Injected SBATCH directive must be rejected");
    },
  );

  await t.test(
    "submitPolyglotSweep handles 10,000 samples and persists durable state.json + shard manifests across restarts",
    () => {
      const tmpCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-polyglot-sweep-"));
      t.after(() => {
        fs.rmSync(tmpCacheDir, { recursive: true, force: true });
      });

      assert.strictEqual(MAX_INLINE_EXECUTION_SAMPLES, 200);
      assert.strictEqual(MAX_SWEEP_SAMPLES, 100_000);

      const runner = new CaeSolverRunner(new HpcEngine());
      const orchestrator1 = new CaeSweepOrchestrator(runner, tmpCacheDir);

      const state = orchestrator1.submitPolyglotSweep({
        templateId: "psse-n1",
        title: "10k N-1 Transmission Screening",
        workspaceBundleHash: "deadbeef12345678",
        files: [{ path: "models/grid.raw", content: "0, 100.0 / PSS/E RAW" }],
        sampling: {
          strategy: "lhs",
          sampleCount: 10_000,
          concurrency: 32,
          parameters: [
            { name: "loadScaleFactor", min: 0.8, max: 1.2, nominal: 1.0 },
            { name: "windPenetrationPu", min: 0.0, max: 0.8, nominal: 0.3 },
          ],
        },
        sharding: {
          shardSize: 250,
          maxParallelShards: 32,
        },
      });

      assert.strictEqual(state.templateId, "psse-n1");
      assert.strictEqual(state.tier, "1A");
      assert.strictEqual(state.sampleCount, 10_000);
      assert.strictEqual(state.shardPlan.totalShards, 40);
      assert.strictEqual(state.shardPlan.arrayRange, "0-39");
      assert.strictEqual(state.shardPlan.arrayThrottle, 32);
      assert.strictEqual(state.shards.length, 40);
      assert.deepStrictEqual(state.filePaths, ["models/grid.raw"]);

      const stateJsonPath = path.join(tmpCacheDir, "sweeps", state.sweepId, "state.json");
      assert.ok(fs.existsSync(stateJsonPath), "state.json must be written to disk");

      const shard0Path = path.join(tmpCacheDir, "sweeps", state.sweepId, "shards", "shard-0.json");
      const shard39Path = path.join(tmpCacheDir, "sweeps", state.sweepId, "shards", "shard-39.json");
      assert.ok(fs.existsSync(shard0Path), "shard-0.json must exist");
      assert.ok(fs.existsSync(shard39Path), "shard-39.json must exist");

      const shard0 = JSON.parse(fs.readFileSync(shard0Path, "utf8")) as PolyglotShardManifest;
      assert.strictEqual(shard0.shardIndex, 0);
      assert.strictEqual(shard0.startSample, 0);
      assert.strictEqual(shard0.endSample, 249);
      assert.strictEqual(shard0.count, 250);
      assert.strictEqual(shard0.samples.length, 250);
      assert.strictEqual(shard0.samples[0]?.sampleIndex, 0);
      assert.ok(shard0.samples[0]?.parameters["loadScaleFactor"] !== undefined);

      const shard39 = JSON.parse(fs.readFileSync(shard39Path, "utf8")) as PolyglotShardManifest;
      assert.strictEqual(shard39.shardIndex, 39);
      assert.strictEqual(shard39.startSample, 9750);
      assert.strictEqual(shard39.endSample, 9999);
      assert.strictEqual(shard39.samples.length, 250);
      assert.strictEqual(shard39.samples[249]?.sampleIndex, 9999);

      // Add a malformed sweep dir to verify constructor resilience
      const corruptDir = path.join(tmpCacheDir, "sweeps", "sweep_corrupt");
      fs.mkdirSync(corruptDir, { recursive: true });
      fs.writeFileSync(path.join(corruptDir, "state.json"), "{ invalid json", "utf8");

      // Simulate process restart by instantiating a fresh orchestrator pointing at the same cacheDir
      const orchestrator2 = new CaeSweepOrchestrator(runner, tmpCacheDir);
      const reloaded = orchestrator2.getPolyglotSweep(state.sweepId);
      assert.ok(reloaded, "Persisted polyglot sweep must survive orchestrator restart");
      assert.strictEqual(reloaded.sweepId, state.sweepId);
      assert.strictEqual(reloaded.sampleCount, 10_000);
      assert.strictEqual(reloaded.shardPlan.totalShards, 40);
      assert.strictEqual(reloaded.shardPlan.arrayRange, "0-39");
      assert.ok(orchestrator2.listPolyglotSweeps().some((s) => s.sweepId === state.sweepId));
    },
  );

  await t.test("CAE sweep routes expose /templates, /polyglot, and sharded sampleCount bounds", async () => {
    const tmpDbDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-polyglot-db-"));
    const db = new LibraryDatabase(tmpDbDir);
    // Provision 'dev' user (100.0 initial credits) so quota & escrow paths execute
    db.createUser("dev", "dev@polyglot.test", "hashed_pwd", "Dev User");
    const app = createApp({ database: db });
    const createdSweepDirs: string[] = [];
    t.after(() => {
      for (const dir of createdSweepDirs) {
        if (fs.existsSync(dir)) {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      }
      try {
        db.db.close();
      } catch {
        // ignore close error
      }
      fs.rmSync(tmpDbDir, { recursive: true, force: true });
    });

    const tplRes = await request(app).get("/api/v1/cae/sweeps/templates").expect(200);
    assert.ok(Array.isArray(tplRes.body.templates));
    assert.strictEqual(tplRes.body.templates.length, 18);

    const submitRes = await request(app)
      .post("/api/v1/cae/sweeps/polyglot")
      .send({
        templateId: "modelica-uq",
        title: "API 10k Modelica UQ Sweep",
        sampling: {
          strategy: "sobol",
          sampleCount: 10_000,
          parameters: [
            { name: "ambientTempK", min: 250, max: 320, nominal: 293.15 },
            { name: "dampingRatio", min: 0.1, max: 0.9, nominal: 0.3 },
          ],
        },
        sharding: {
          shardSize: 250,
          maxParallelShards: 32,
        },
      })
      .expect(200);

    assert.ok(submitRes.body.sweepId);
    assert.strictEqual(submitRes.body.templateId, "modelica-uq");
    assert.strictEqual(submitRes.body.sampleCount, 10_000);
    assert.strictEqual(submitRes.body.shardPlan.totalShards, 40);
    assert.strictEqual(submitRes.body.shardPlan.arrayRange, "0-39");
    assert.strictEqual(submitRes.body.shardPlan.arrayThrottle, 32);

    const pollRes = await request(app).get(`/api/v1/cae/sweeps/polyglot/${submitRes.body.sweepId}`).expect(200);
    assert.strictEqual(pollRes.body.sweepId, submitRes.body.sweepId);
    assert.strictEqual(pollRes.body.sampleCount, 10_000);
    if (pollRes.body.resultDir) {
      createdSweepDirs.push(pollRes.body.resultDir);
    }

    // Verify quota enforcement returns 402 when estimated cost exceeds remaining credits
    const quotaRes = await request(app)
      .post("/api/v1/cae/sweeps/polyglot")
      .send({
        templateId: "modelica-uq",
        sampling: {
          strategy: "lhs",
          sampleCount: 100_000,
          parameters: [{ name: "ambientTempK", min: 250, max: 320 }],
        },
      })
      .expect(402);
    assert.ok(String(quotaRes.body.error).includes("Payment Required"));

    // Verify sharded POST /cae/sweeps validates against 100,000 instead of 200
    const overShardedRes = await request(app)
      .post("/api/v1/cae/sweeps")
      .send({
        solver: "calculix",
        templateDeck: "*HEADING\ntest",
        sampling: {
          strategy: "lhs",
          sampleCount: 100_001,
          parameters: [{ name: "force", min: 1, max: 10 }],
        },
        options: { sharded: true },
      })
      .expect(400);
    assert.ok(overShardedRes.body.error.includes("between 1 and 100000"));
  });
});
