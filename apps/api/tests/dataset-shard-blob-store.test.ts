// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

process.env["NODE_ENV"] = "test";

import { LibraryDatabase } from "../src/database.js";
import {
  createRlvrWorkerJobEvaluator,
  createRlvrWorkerRuntime,
  parseRlvrWorkerConfig,
  main as rlvrWorkerMain,
} from "../src/rlvr-worker-main.js";
import { compileDatasetShards } from "../src/services/dataset-compiler.js";
import { LocalDiskBlobStore } from "../src/services/storage/git-and-shard-store.js";

test("Dataset shard blob store integration and RLVR worker main helpers", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dataset-shard-blob-store-"));

  t.after(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  });

  await t.test(
    "compileDatasetShards uploads datasets/<sha256>.jsonl to injected LocalDiskBlobStore and preserves local disk write",
    async () => {
      const dbDir = path.join(tmpDir, "db-1");
      const storageDir = path.join(tmpDir, "local-storage");
      const blobRootDir = path.join(tmpDir, "blob-store");
      fs.mkdirSync(dbDir, { recursive: true });

      const database = new LibraryDatabase(dbDir);
      try {
        const blobStore = new LocalDiskBlobStore(blobRootDir);
        const validMoA = [
          "model ThermalWallA",
          "  parameter Real R = 1.5;",
          "  Real T(start = 300.0);",
          "equation",
          "  der(T) = -T / R;",
          "end ThermalWallA;",
        ].join("\n");
        const validMoB = [
          "model ThermalWallB",
          "  parameter Real R = 2.5;",
          "  Real T(start = 310.0);",
          "equation",
          "  der(T) = -T / R;",
          "end ThermalWallB;",
        ].join("\n");

        const result = await compileDatasetShards(database, storageDir, {
          recipeName: "@test/blob-shard-recipe",
          recipeVersion: "1.0.0",
          datasetKind: "dataset-pretrain",
          files: [
            { uri: "models/ThermalWallA.mo", dialect: "modelica", source: validMoA },
            { uri: "models/ThermalWallB.mo", dialect: "modelica", source: validMoB },
          ],
          requireFormalPass: false,
          blobStore,
        });

        assert.ok(result.shards.length >= 1);
        assert.strictEqual(result.verifiedExamples, 2);

        for (const shard of result.shards) {
          const expectedKey = `datasets/${shard.shardId}.jsonl`;
          assert.strictEqual(await blobStore.exists(expectedKey), true);

          const blobBuf = await blobStore.getObject(expectedKey);
          assert.ok(blobBuf, `Expected blob '${expectedKey}' to exist`);

          const blobSha256 = crypto.createHash("sha256").update(blobBuf).digest("hex");
          assert.strictEqual(blobSha256, shard.shardId);
          assert.strictEqual(blobBuf.length, shard.byteSize);

          // Local disk write under <storageDir>/datasets/<sha256>.jsonl must still be preserved
          const localShardPath = path.join(storageDir, shard.storagePath);
          assert.strictEqual(fs.existsSync(localShardPath), true);
          const localBuf = fs.readFileSync(localShardPath);
          assert.deepEqual(blobBuf, localBuf);

          const blobLines = blobBuf.toString("utf8").trimEnd().split("\n");
          const localLines = localBuf.toString("utf8").trimEnd().split("\n");
          assert.deepEqual(blobLines, localLines);
          assert.strictEqual(blobLines.length, shard.exampleCount);

          for (const line of blobLines) {
            const parsed = JSON.parse(line) as Record<string, unknown>;
            assert.strictEqual(typeof parsed["example_id"], "string");
            assert.strictEqual(typeof parsed["uri"], "string");
            assert.strictEqual(parsed["dialect"], "modelica");
            assert.ok(Array.isArray(parsed["token_ids"]));
          }
        }
      } finally {
        database.db.close();
      }
    },
  );

  await t.test("compileDatasetShards uploads to blobStore when storageDir is empty", async () => {
    const dbDir = path.join(tmpDir, "db-2");
    const blobRootDir = path.join(tmpDir, "blob-store-only");
    fs.mkdirSync(dbDir, { recursive: true });

    const database = new LibraryDatabase(dbDir);
    try {
      const blobStore = new LocalDiskBlobStore(blobRootDir);
      const result = await compileDatasetShards(database, "", {
        recipeName: "@test/blob-only-recipe",
        recipeVersion: "0.2.0",
        datasetKind: "training-recipe",
        files: [
          {
            uri: "models/SimpleGain.mo",
            dialect: "modelica",
            source: "model SimpleGain\n  Real x(start = 1.0);\nequation\n  der(x) = -x;\nend SimpleGain;\n",
          },
        ],
        requireFormalPass: false,
        blobStore,
      });

      assert.strictEqual(result.shards.length, 1);
      const shard = result.shards[0]!;
      const key = `datasets/${shard.shardId}.jsonl`;
      assert.strictEqual(await blobStore.exists(key), true);
      const buf = await blobStore.getObject(key);
      assert.ok(buf);
      assert.strictEqual(crypto.createHash("sha256").update(buf).digest("hex"), shard.shardId);
    } finally {
      database.db.close();
    }
  });

  await t.test("rlvr-worker-main helpers import cleanly without auto-starting and parse config/runtime", async () => {
    assert.strictEqual(typeof rlvrWorkerMain, "function");

    const defaults = parseRlvrWorkerConfig({});
    assert.strictEqual(defaults.maxConcurrent, 2);
    assert.strictEqual(defaults.pollIntervalMs, 2000);
    assert.strictEqual(defaults.staleReclaimMs, 300_000);
    assert.strictEqual(defaults.dbDir, undefined);
    assert.strictEqual(defaults.storageDataDir, undefined);

    const custom = parseRlvrWorkerConfig({
      DATA_DIR: path.join(tmpDir, "data-dir"),
      DB_DIR: path.join(tmpDir, "custom-db"),
      RLVR_WORKER_MAX_CONCURRENT: "4",
      RLVR_WORKER_POLL_MS: "500",
      RLVR_STALE_RECLAIM_MS: "120000",
    });
    assert.strictEqual(custom.dbDir, path.join(tmpDir, "custom-db"));
    assert.strictEqual(custom.storageDataDir, path.join(tmpDir, "data-dir", "libraries"));
    assert.strictEqual(custom.maxConcurrent, 4);
    assert.strictEqual(custom.pollIntervalMs, 500);
    assert.strictEqual(custom.staleReclaimMs, 120_000);

    const workerDbDir = path.join(tmpDir, "worker-runtime-db");
    const workerStorageDir = path.join(tmpDir, "worker-runtime-storage");
    fs.mkdirSync(workerDbDir, { recursive: true });
    fs.mkdirSync(workerStorageDir, { recursive: true });

    const runtime = createRlvrWorkerRuntime({
      dbDir: workerDbDir,
      storageDataDir: workerStorageDir,
      maxConcurrent: 2,
      pollIntervalMs: 1000,
      staleReclaimMs: 60_000,
    });

    try {
      assert.strictEqual(runtime.daemon.isRunning, false);
      const tick = await runtime.daemon.tickOnce();
      assert.deepEqual(tick, { reclaimed: 0, claimed: 0, completed: 0, failed: 0 });

      const evaluator = createRlvrWorkerJobEvaluator(runtime.ctx);
      await assert.rejects(
        () =>
          evaluator({
            jobId: "job-missing-submission",
            envId: "modelscript/rlvr-buck-controller",
            modelId: "test-model",
            seed: 1,
            turns: 1,
            status: "queued",
            createdAtMs: Date.now(),
            updatedAtMs: Date.now(),
          }),
        /missing a submission payload/i,
      );
    } finally {
      await runtime.shutdown();
    }
  });
});
