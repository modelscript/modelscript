// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import request from "supertest";

process.env["NODE_ENV"] = "test";

import { createApp } from "../src/app.js";
import { LibraryDatabase } from "../src/database.js";
import { CaeSolverRunner } from "../src/services/cae-solver-runner.js";
import { CaeSweepOrchestrator } from "../src/services/cae-sweep-orchestrator.js";
import { HpcEngine } from "../src/services/hpc/hpc-engine.js";
import {
  executePolyglotShardBatch,
  reduceShardResults,
  type ShardExecutionResult,
  type ShardRunnerFn,
} from "../src/services/hpc/polyglot-shard-executor.js";

function parseSseEvents(rawBody: string): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [];
  for (const chunk of rawBody.split("\n\n")) {
    const trimmed = chunk.trim();
    if (!trimmed || trimmed.startsWith(":")) continue;
    for (const line of trimmed.split("\n")) {
      if (line.startsWith("data:")) {
        const jsonStr = line.slice(5).trim();
        if (jsonStr) {
          events.push(JSON.parse(jsonStr) as Record<string, unknown>);
        }
      }
    }
  }
  return events;
}

test("Live Polyglot Shard Execution Dispatcher, SSE Streaming & Metric Reducer", async (t) => {
  await t.test(
    "reduceShardResults computes exact global min, max, weighted mean, pooled p95, violations, and passRate",
    () => {
      const shardResults: ShardExecutionResult[] = [
        {
          shardIndex: 0,
          status: "completed",
          completedSamples: 100,
          failedSamples: 0,
          durationMs: 12,
          metrics: {
            maxStress: { min: 10, max: 50, mean: 20, p95: 45, violationCount: 2 },
          },
        },
        {
          shardIndex: 1,
          status: "completed",
          completedSamples: 300,
          failedSamples: 0,
          durationMs: 18,
          metrics: {
            maxStress: { min: 5, max: 80, mean: 40, p95: 72, violationCount: 5 },
          },
        },
        {
          shardIndex: 2,
          status: "failed",
          completedSamples: 0,
          failedSamples: 100,
          durationMs: 5,
          metrics: {},
          error: "solver crash",
        },
      ];

      const summary = reduceShardResults("psweep_test", "cad-cae-parametric", 3, 500, shardResults);
      assert.strictEqual(summary.sweepId, "psweep_test");
      assert.strictEqual(summary.templateId, "cad-cae-parametric");
      assert.strictEqual(summary.totalShards, 3);
      assert.strictEqual(summary.completedShards, 2);
      assert.strictEqual(summary.failedShards, 1);
      assert.strictEqual(summary.totalSamples, 500);
      assert.strictEqual(summary.completedSamples, 400);
      assert.strictEqual(summary.passRate, 0.8);

      const stress = summary.aggregatedMetrics["maxStress"];
      assert.ok(stress, "maxStress metric must exist");
      assert.strictEqual(stress.min, 5);
      assert.strictEqual(stress.max, 80);
      // Weighted mean: (100 * 20 + 300 * 40) / 400 = 14000 / 400 = 35
      assert.strictEqual(stress.mean, 35);
      assert.strictEqual(stress.p95, 72);
      assert.strictEqual(stress.violationCount, 7);
      assert.ok(Date.parse(summary.generatedAt) > 0);
    },
  );

  await t.test(
    "end-to-end 1,000-sample execution across 10 shards persists state.json and summary.json across restart",
    async () => {
      const tmpCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-shard-exec-"));
      t.after(() => {
        fs.rmSync(tmpCacheDir, { recursive: true, force: true });
      });

      const runner = new CaeSolverRunner(new HpcEngine());
      const orchestrator1 = new CaeSweepOrchestrator(runner, tmpCacheDir);

      const state = orchestrator1.submitPolyglotSweep({
        templateId: "psse-n1",
        title: "1,000-Sample N-1 Batch",
        sampling: {
          strategy: "lhs",
          sampleCount: 1000,
          concurrency: 4,
          parameters: [
            { name: "loadScaleFactor", min: 0.75, max: 1.3 },
            { name: "windPenetrationPu", min: 0.0, max: 0.85 },
          ],
        },
        sharding: {
          shardSize: 100,
          maxParallelShards: 4,
        },
      });

      assert.strictEqual(state.shardPlan.totalShards, 10);
      assert.strictEqual(state.status, "queued");

      let finalizedCalled = false;
      const summary = await orchestrator1.executePolyglotSweep(state.sweepId, {
        onFinalized: (finalState) => {
          finalizedCalled = true;
          assert.strictEqual(finalState.status, "completed");
        },
      });

      assert.ok(finalizedCalled, "onFinalized callback must execute");
      assert.strictEqual(state.status, "completed");
      assert.ok(state.completedAt);
      assert.strictEqual(summary.totalShards, 10);
      assert.strictEqual(summary.completedShards, 10);
      assert.strictEqual(summary.failedShards, 0);
      assert.strictEqual(summary.totalSamples, 1000);
      assert.strictEqual(summary.completedSamples, 1000);
      assert.strictEqual(summary.passRate, 1);

      for (const metricName of [
        "minBusVoltagePu",
        "maxBranchLoadingPct",
        "voltageViolationsCount",
        "thermalOverloadCount",
      ]) {
        const m = summary.aggregatedMetrics[metricName];
        assert.ok(m, `Aggregated metric '${metricName}' must exist`);
        assert.ok(Number.isFinite(m.min));
        assert.ok(Number.isFinite(m.max));
        assert.ok(Number.isFinite(m.mean));
        assert.ok(Number.isFinite(m.p95));
        assert.ok(m.min <= m.mean && m.mean <= m.max);
        assert.ok(m.p95 >= m.min && m.p95 <= m.max);
        assert.ok(m.violationCount >= 0);
      }

      for (const shard of state.shards) {
        assert.strictEqual(shard.status, "completed");
        assert.strictEqual(shard.completedSamples, 100);
      }

      const summaryPath = path.join(state.resultDir, "summary.json");
      assert.ok(fs.existsSync(summaryPath), "summary.json must be written atomically");

      // Verify orchestrator restart reloads state and summary from disk
      const orchestrator2 = new CaeSweepOrchestrator(runner, tmpCacheDir);
      const reloadedState = orchestrator2.getPolyglotSweep(state.sweepId);
      assert.ok(reloadedState);
      assert.strictEqual(reloadedState.status, "completed");
      const reloadedSummary = orchestrator2.getPolyglotSweepSummary(state.sweepId);
      assert.ok(reloadedSummary);
      assert.strictEqual(reloadedSummary.completedSamples, 1000);
      assert.strictEqual(reloadedSummary.passRate, 1);
    },
  );

  await t.test("executePolyglotShardBatch retries transient shard errors up to maxRetries", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-shard-retry-"));
    t.after(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const manifestPaths: Array<{ shardIndex: number; manifestPath: string }> = [];
    for (let i = 0; i < 3; i++) {
      const manifestPath = path.join(tmpDir, `shard-${i}.json`);
      fs.writeFileSync(
        manifestPath,
        JSON.stringify({
          shardIndex: i,
          count: 50,
          samples: Array.from({ length: 50 }, (_, idx) => ({ sampleIndex: i * 50 + idx, parameters: { x: idx } })),
        }),
        "utf8",
      );
      manifestPaths.push({ shardIndex: i, manifestPath });
    }

    const attempts = new Map<number, number>();
    const flakyRunner: ShardRunnerFn = async (ctx) => {
      const count = (attempts.get(ctx.shardIndex) ?? 0) + 1;
      attempts.set(ctx.shardIndex, count);

      // Shard 1 fails transiently on first attempt, succeeds on retry
      if (ctx.shardIndex === 1 && count === 1) {
        throw new Error("Transient RPC timeout");
      }

      return {
        shardIndex: ctx.shardIndex,
        status: "completed",
        completedSamples: 50,
        failedSamples: 0,
        durationMs: 5,
        metrics: {
          yieldPassRate: { min: 0.85, max: 0.99, mean: 0.92, p95: 0.98, violationCount: 1 },
        },
      };
    };

    const output = await executePolyglotShardBatch({
      sweepId: "psweep_retry",
      templateId: "kicad-tolerance",
      totalSamples: 150,
      metrics: ["yieldPassRate"],
      shardManifestPaths: manifestPaths,
      maxParallel: 2,
      maxRetries: 1,
      shardRunner: flakyRunner,
    });

    assert.strictEqual(attempts.get(0), 1);
    assert.strictEqual(attempts.get(1), 2, "Shard 1 must be retried once and recover");
    assert.strictEqual(attempts.get(2), 1);
    assert.strictEqual(output.cancelled, false);
    assert.strictEqual(output.summary.completedShards, 3);
    assert.strictEqual(output.summary.failedShards, 0);
    assert.strictEqual(output.summary.completedSamples, 150);
    assert.strictEqual(output.summary.passRate, 1);
  });

  await t.test("cancelPolyglotSweep aborts execution and marks remaining shards cancelled", async () => {
    const tmpCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-shard-cancel-"));
    t.after(() => {
      fs.rmSync(tmpCacheDir, { recursive: true, force: true });
    });

    const runner = new CaeSolverRunner(new HpcEngine());
    const orchestrator = new CaeSweepOrchestrator(runner, tmpCacheDir);

    const state = orchestrator.submitPolyglotSweep({
      templateId: "modelica-uq",
      sampling: {
        strategy: "lhs",
        sampleCount: 400,
        concurrency: 2,
        parameters: [{ name: "ambientTempK", min: 250, max: 320 }],
      },
      sharding: {
        shardSize: 50,
        maxParallelShards: 2,
      },
    });

    let startedShards = 0;
    const slowRunner: ShardRunnerFn = (ctx) =>
      new Promise((resolve) => {
        startedShards++;
        if (startedShards >= 2) {
          setImmediate(() => {
            orchestrator.cancelPolyglotSweep(state.sweepId);
          });
        }
        const timer = setTimeout(() => {
          resolve({
            shardIndex: ctx.shardIndex,
            status: "completed",
            completedSamples: 50,
            failedSamples: 0,
            durationMs: 250,
            metrics: { peakOvershootPct: { min: 1, max: 10, mean: 5, p95: 9, violationCount: 0 } },
          });
        }, 250);
        ctx.signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve({
              shardIndex: ctx.shardIndex,
              status: "cancelled",
              completedSamples: 0,
              failedSamples: 0,
              durationMs: 5,
              metrics: {},
              error: "Aborted",
            });
          },
          { once: true },
        );
      });

    const summary = await orchestrator.executePolyglotSweep(state.sweepId, {
      shardRunner: slowRunner,
    });

    assert.strictEqual(state.status, "cancelled");
    assert.ok(
      state.shards.some((s) => s.status === "cancelled"),
      "Remaining shards must be marked cancelled",
    );
    assert.ok(summary.completedShards < 8, `Expected fewer than 8 completed shards, got ${summary.completedShards}`);
  });

  await t.test("HTTP routes (/execute, /stream, /summary, DELETE) execute sweep and stream SSE events", async () => {
    const tmpDbDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-polyglot-exec-db-"));
    const db = new LibraryDatabase(tmpDbDir);
    db.createUser("dev", "dev@polyglot-exec.test", "hashed_pwd", "Dev User");
    const app = createApp({ database: db });
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const baseUrl = `http://127.0.0.1:${address.port}`;

    const createdSweepDirs: string[] = [];
    t.after(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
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

    // 1. Submit a 500-sample polyglot sweep (5 shards of 100)
    const submitRes = await request(app)
      .post("/api/v1/cae/sweeps/polyglot")
      .send({
        templateId: "modelica-uq",
        title: "Live HTTP Execution Sweep",
        sampling: {
          strategy: "sobol",
          sampleCount: 500,
          concurrency: 2,
          parameters: [
            { name: "ambientTempK", min: 250, max: 320, nominal: 293.15 },
            { name: "dampingRatio", min: 0.1, max: 0.9, nominal: 0.3 },
          ],
        },
        sharding: {
          shardSize: 100,
          maxParallelShards: 2,
        },
      })
      .expect(200);

    const sweepId = submitRes.body.sweepId as string;
    assert.ok(sweepId);

    const detailBefore = await request(app).get(`/api/v1/cae/sweeps/polyglot/${sweepId}`).expect(200);
    if (detailBefore.body.resultDir) {
      createdSweepDirs.push(detailBefore.body.resultDir as string);
    }

    // Summary must be 404 before execution
    await request(app).get(`/api/v1/cae/sweeps/polyglot/${sweepId}/summary`).expect(404);

    // 2. Attach SSE stream before triggering execution
    const ssePromise = fetch(`${baseUrl}/api/v1/cae/sweeps/polyglot/${sweepId}/stream`).then(async (resp) => {
      assert.strictEqual(resp.status, 200);
      assert.ok(resp.headers.get("content-type")?.includes("text/event-stream"));
      return resp.text();
    });

    // Small yield so SSE response headers & listener attach before execution finishes
    await new Promise((r) => setTimeout(r, 20));

    // 3. Trigger execution -> 202 Accepted
    const execRes = await request(app).post(`/api/v1/cae/sweeps/polyglot/${sweepId}/execute`).expect(202);
    assert.strictEqual(execRes.body.sweepId, sweepId);
    assert.ok(execRes.body.status === "running" || execRes.body.status === "completed");

    // 4. Wait for SSE stream to receive sweep_complete and close
    const sseRaw = await ssePromise;
    const events = parseSseEvents(sseRaw);
    assert.ok(events.length >= 2, `Expected multiple SSE events, got ${events.length}`);
    assert.strictEqual(events[0]?.["type"], "sweep_progress");
    const shardEvents = events.filter((e) => e["type"] === "shard_progress");
    assert.strictEqual(shardEvents.length, 5, "Must receive shard_progress for all 5 shards");
    const completeEvent = events.find((e) => e["type"] === "sweep_complete");
    assert.ok(completeEvent, "Must receive sweep_complete SSE event");
    assert.strictEqual(completeEvent["status"], "completed");

    // 5. Fetch summary via HTTP
    const summaryRes = await request(app).get(`/api/v1/cae/sweeps/polyglot/${sweepId}/summary`).expect(200);
    assert.strictEqual(summaryRes.body.sweepId, sweepId);
    assert.strictEqual(summaryRes.body.totalShards, 5);
    assert.strictEqual(summaryRes.body.completedShards, 5);
    assert.strictEqual(summaryRes.body.completedSamples, 500);
    assert.strictEqual(summaryRes.body.passRate, 1);
    assert.ok(summaryRes.body.aggregatedMetrics.peakOvershootPct);

    // 5b. Fetch zero-external-CDN interactive HTML report via HTTP
    const reportRes = await request(app).get(`/api/v1/cae/sweeps/polyglot/${sweepId}/report.html`).expect(200);
    assert.ok(reportRes.headers["content-type"]?.includes("text/html"));
    assert.ok(reportRes.headers["content-security-policy"]?.includes("default-src 'none'"));
    assert.ok(reportRes.text.includes("<svg") && reportRes.text.includes("Live HTTP Execution Sweep"));
    assert.ok(!/https?:\/\//i.test(reportRes.text));

    // 6. Submit another sweep and cancel it via DELETE /cae/sweeps/polyglot/:sweepId
    const submitCancelRes = await request(app)
      .post("/api/v1/cae/sweeps/polyglot")
      .send({
        templateId: "psse-n1",
        sampling: {
          strategy: "lhs",
          sampleCount: 100,
          parameters: [{ name: "loadScaleFactor", min: 0.8, max: 1.2 }],
        },
        sharding: { shardSize: 50 },
      })
      .expect(200);

    const cancelSweepId = submitCancelRes.body.sweepId as string;
    const cancelDetail = await request(app).get(`/api/v1/cae/sweeps/polyglot/${cancelSweepId}`).expect(200);
    if (cancelDetail.body.resultDir) {
      createdSweepDirs.push(cancelDetail.body.resultDir as string);
    }

    const deleteRes = await request(app).delete(`/api/v1/cae/sweeps/polyglot/${cancelSweepId}`).expect(200);
    assert.strictEqual(deleteRes.body.cancelled, true);
    assert.strictEqual(deleteRes.body.sweepId, cancelSweepId);

    const afterDelete = await request(app).get(`/api/v1/cae/sweeps/polyglot/${cancelSweepId}`).expect(200);
    assert.strictEqual(afterDelete.body.status, "cancelled");

    // 7. Missing sweep returns 404 on new routes
    await request(app).post("/api/v1/cae/sweeps/polyglot/psweep_missing/execute").expect(404);
    await request(app).get("/api/v1/cae/sweeps/polyglot/psweep_missing/stream").expect(404);
    await request(app).get("/api/v1/cae/sweeps/polyglot/psweep_missing/summary").expect(404);
    await request(app).get("/api/v1/cae/sweeps/polyglot/psweep_missing/report.html").expect(404);
    await request(app).delete("/api/v1/cae/sweeps/polyglot/psweep_missing").expect(404);
  });
});
