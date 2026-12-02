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
import { HpcEngine } from "../src/services/hpc/hpc-engine.js";
import type {
  ComputeProfile,
  HpcDriver,
  HpcJobSpec,
  HpcJobState,
  HpcSubmissionResult,
  HpcUsageMetrics,
} from "../src/services/hpc/hpc-types.js";
import {
  createClusterArrayShardRunner,
  estimatePolyglotSweepCost,
  executePolyglotShardBatch,
} from "../src/services/hpc/polyglot-shard-executor.js";

test("Polyglot Sweep Pre-Flight Estimator, HTTP /estimate, and Cluster Array Runner", async (t) => {
  await t.test("estimatePolyglotSweepCost computes finite speedup, credits, wall clock, and array directive", () => {
    const estimate = estimatePolyglotSweepCost({
      templateId: "psse-n1",
      sampleCount: 10_000,
    });

    assert.strictEqual(estimate.templateId, "psse-n1");
    assert.strictEqual(estimate.totalSamples, 10_000);
    assert.strictEqual(estimate.shardSize, 250);
    assert.strictEqual(estimate.totalShards, 40);
    assert.strictEqual(estimate.profileId, "high-memory");
    assert.ok(Number.isFinite(estimate.perSampleSeconds) && estimate.perSampleSeconds > 0);
    assert.ok(Number.isFinite(estimate.desktopBaselineSeconds) && estimate.desktopBaselineSeconds > 0);
    assert.ok(Number.isFinite(estimate.estimatedWallClockSeconds) && estimate.estimatedWallClockSeconds > 0);
    assert.ok(Number.isFinite(estimate.estimatedCpuCoreHours) && estimate.estimatedCpuCoreHours > 0);
    assert.ok(Number.isFinite(estimate.estimatedCredits) && estimate.estimatedCredits > 0);
    assert.ok(Number.isFinite(estimate.estimatedSpeedupFactor) && estimate.estimatedSpeedupFactor > 1);
    assert.match(estimate.arrayDirective, /^#SBATCH --array=0-39%\d+$/);

    const custom = estimatePolyglotSweepCost({
      templateId: "psse-n1",
      sampleCount: 10_000,
      shardSize: 500,
      maxParallelShards: 10,
      profileId: "standard",
    });
    assert.strictEqual(custom.totalShards, 20);
    assert.strictEqual(custom.shardSize, 500);
    assert.strictEqual(custom.maxParallelShards, 10);
    assert.strictEqual(custom.profileId, "standard");
    assert.strictEqual(custom.arrayDirective, "#SBATCH --array=0-19%10");

    assert.throws(
      () => estimatePolyglotSweepCost({ templateId: "unknown-template", sampleCount: 100 }),
      /Unknown domain sweep template/,
    );
    assert.throws(() => estimatePolyglotSweepCost({ templateId: "psse-n1", sampleCount: 0 }), /Invalid sampleCount/);
  });

  await t.test(
    "HTTP POST /api/v1/cae/sweeps/polyglot/estimate handles valid 200 and invalid 400 requests",
    async () => {
      const tmpDbDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-polyglot-est-db-"));
      const db = new LibraryDatabase(tmpDbDir);
      db.createUser("dev", "dev@polyglot-est.test", "hashed_pwd", "Dev User");
      const app = createApp({ database: db });

      t.after(() => {
        try {
          db.db.close();
        } catch {
          // ignore close error
        }
        fs.rmSync(tmpDbDir, { recursive: true, force: true });
      });

      const validRes = await request(app)
        .post("/api/v1/cae/sweeps/polyglot/estimate")
        .send({
          templateId: "psse-n1",
          sampling: { sampleCount: 10_000 },
        })
        .expect(200);

      assert.strictEqual(validRes.body.templateId, "psse-n1");
      assert.strictEqual(validRes.body.totalSamples, 10_000);
      assert.strictEqual(validRes.body.totalShards, 40);
      assert.strictEqual(validRes.body.profileId, "high-memory");
      assert.ok(Number.isFinite(validRes.body.estimatedCredits) && validRes.body.estimatedCredits > 0);
      assert.ok(Number.isFinite(validRes.body.estimatedSpeedupFactor) && validRes.body.estimatedSpeedupFactor > 1);
      assert.match(String(validRes.body.arrayDirective), /^#SBATCH --array=0-39%\d+$/);

      const flatRes = await request(app)
        .post("/api/v1/cae/sweeps/polyglot/estimate")
        .send({
          templateId: "psse-n1",
          sampleCount: 5_000,
          shardSize: 250,
          maxParallelShards: 8,
          profile: "standard",
        })
        .expect(200);

      assert.strictEqual(flatRes.body.totalShards, 20);
      assert.strictEqual(flatRes.body.profileId, "standard");
      assert.strictEqual(flatRes.body.arrayDirective, "#SBATCH --array=0-19%8");

      const unknownTplRes = await request(app)
        .post("/api/v1/cae/sweeps/polyglot/estimate")
        .send({
          templateId: "does-not-exist",
          sampling: { sampleCount: 100 },
        })
        .expect(400);
      assert.match(String(unknownTplRes.body.error), /Unknown domain sweep template/);

      const excessiveRes = await request(app)
        .post("/api/v1/cae/sweeps/polyglot/estimate")
        .send({
          templateId: "psse-n1",
          sampling: { sampleCount: 500_000 },
        })
        .expect(400);
      assert.match(String(excessiveRes.body.error), /sampleCount/);

      await request(app)
        .post("/api/v1/cae/sweeps/polyglot/estimate")
        .send({
          templateId: "psse-n1",
          sampleCount: 0,
        })
        .expect(400);
    },
  );

  await t.test("createClusterArrayShardRunner passes arrayRange/arrayThrottle and parses summary JSON", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-cluster-runner-"));
    t.after(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const submittedSpecs: HpcJobSpec[] = [];
    let forceExitCode: number | undefined;
    let skipWriteSummary = false;

    const mockDriver: HpcDriver = {
      type: "slurm",
      async submit(spec: HpcJobSpec): Promise<HpcSubmissionResult> {
        submittedSpecs.push(spec);
        const outIdx = spec.args.indexOf("--out-summary");
        const outSummaryPath = outIdx >= 0 ? spec.args[outIdx + 1] : undefined;
        const shardIdxArg = spec.args.indexOf("--shard-index");
        const shardIndex = shardIdxArg >= 0 ? Number(spec.args[shardIdxArg + 1]) : 0;

        if (outSummaryPath && !skipWriteSummary) {
          fs.mkdirSync(path.dirname(outSummaryPath), { recursive: true });
          fs.writeFileSync(
            outSummaryPath,
            JSON.stringify({
              shardIndex,
              status: "completed",
              completedSamples: spec.resources.shardSize ?? 25,
              failedSamples: 0,
              durationMs: 42,
              metrics: {
                minBusVoltagePu: { min: 0.94, max: 1.03, mean: 0.99, p95: 1.02, violationCount: 1 },
              },
            }),
            "utf8",
          );
        }

        return {
          nativeJobId: `slurm-${submittedSpecs.length}`,
          driverType: "slurm",
          allocatedResources: spec.resources,
          estimatedCreditsPerHour: 35,
        };
      },
      async pollStatus(): Promise<{ state: HpcJobState; exitCode?: number | undefined }> {
        if (forceExitCode !== undefined && forceExitCode !== 0) {
          return { state: "FAILED", exitCode: forceExitCode };
        }
        return { state: "COMPLETED", exitCode: 0 };
      },
      async cancel(): Promise<boolean> {
        return true;
      },
      async getMetrics(nativeJobId: string, _workingDir: string, _profile: ComputeProfile): Promise<HpcUsageMetrics> {
        return {
          wallClockSeconds: 1.5,
          cpuCoreSeconds: 24,
          peakMemoryMb: 512,
          costCredits: 0.02,
          nativeJobId,
          exitCode: forceExitCode ?? 0,
        };
      },
      getLogPath(nativeJobId: string, workingDir: string): string {
        return path.join(workingDir, `slurm-${nativeJobId}.out`);
      },
    };

    const hpcEngine = new HpcEngine({ driver: mockDriver });
    const clusterRunner = createClusterArrayShardRunner(hpcEngine, { profileId: "high-memory" });

    const manifest0Path = path.join(tmpDir, "shard-0.json");
    fs.writeFileSync(
      manifest0Path,
      JSON.stringify({
        shardIndex: 0,
        count: 25,
        arrayRange: "0-1",
        maxParallelShards: 4,
        samples: Array.from({ length: 25 }, (_, i) => ({ sampleIndex: i, parameters: { loadScaleFactor: 1.0 } })),
      }),
      "utf8",
    );

    const manifest1Path = path.join(tmpDir, "shard-1.json");
    fs.writeFileSync(
      manifest1Path,
      JSON.stringify({
        shardIndex: 1,
        count: 25,
        samples: Array.from({ length: 25 }, (_, i) => ({ sampleIndex: 25 + i, parameters: { loadScaleFactor: 1.1 } })),
      }),
      "utf8",
    );

    const batchOut = await executePolyglotShardBatch({
      sweepId: "psweep_cluster_test",
      templateId: "psse-n1",
      totalSamples: 50,
      metrics: ["minBusVoltagePu"],
      shardManifestPaths: [
        { shardIndex: 0, manifestPath: manifest0Path },
        { shardIndex: 1, manifestPath: manifest1Path },
      ],
      maxParallel: 1,
      maxRetries: 0,
      shardRunner: clusterRunner,
    });

    assert.strictEqual(submittedSpecs.length, 2);
    assert.strictEqual(submittedSpecs[0]!.command, "msx-hpc-worker");
    assert.ok(submittedSpecs[0]!.args.includes("--manifest"));
    assert.ok(submittedSpecs[0]!.args.includes("--out-summary"));
    assert.strictEqual(submittedSpecs[0]!.resources.arrayRange, "0-1");
    assert.strictEqual(submittedSpecs[0]!.resources.arrayThrottle, 4);
    assert.strictEqual(submittedSpecs[1]!.resources.arrayRange, "1");
    assert.strictEqual(submittedSpecs[1]!.resources.arrayThrottle, 1);

    assert.strictEqual(batchOut.summary.completedShards, 2);
    assert.strictEqual(batchOut.summary.completedSamples, 50);
    assert.strictEqual(batchOut.summary.aggregatedMetrics["minBusVoltagePu"]?.min, 0.94);
    assert.strictEqual(batchOut.summary.aggregatedMetrics["minBusVoltagePu"]?.violationCount, 2);

    // Verify clean failure when worker exits with non-zero code
    forceExitCode = 2;
    const failExitRes = await clusterRunner({
      sweepId: "psweep_cluster_fail",
      templateId: "psse-n1",
      shardIndex: 0,
      manifestPath: manifest0Path,
      manifest: JSON.parse(fs.readFileSync(manifest0Path, "utf8")) as Record<string, unknown>,
      metrics: ["minBusVoltagePu"],
      signal: new AbortController().signal,
    });
    assert.strictEqual(failExitRes.status, "failed");
    assert.match(String(failExitRes.error), /exited with code 2/);

    // Verify clean failure when summary output JSON is missing
    forceExitCode = undefined;
    skipWriteSummary = true;
    const missingSummaryPath = path.join(tmpDir, "shard-missing-0.json");
    fs.writeFileSync(missingSummaryPath, JSON.stringify({ shardIndex: 0, count: 10, samples: [] }), "utf8");
    const failMissingRes = await clusterRunner({
      sweepId: "psweep_cluster_missing",
      templateId: "psse-n1",
      shardIndex: 2,
      manifestPath: missingSummaryPath,
      manifest: { shardIndex: 2, count: 10, samples: [] },
      metrics: ["minBusVoltagePu"],
      signal: new AbortController().signal,
    });
    assert.strictEqual(failMissingRes.status, "failed");
    assert.match(String(failMissingRes.error), /Missing shard summary output/);
  });
});
