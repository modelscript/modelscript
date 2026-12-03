// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { startRlvrHttpServer } from "../src/commands/rlvr-serve.js";
import { RlvrWorkerPool } from "../src/commands/rlvr-worker-pool.js";

describe("RLVR Worker Pool & Custom --env-dir Daemon", () => {
  it("runs concurrent batch verification and recycles workers after maxJobsPerWorker", async () => {
    const pool = new RlvrWorkerPool({
      numWorkers: 2,
      maxJobsPerWorker: 2,
      jobTimeoutMs: process.env["CI"] ? 30_000 : 10_000,
    });

    try {
      const validScad = [
        "base_width = 58;",
        "wall_thickness = 6;",
        "riser_offset = 24;",
        "translate([0, 3, 0]) cube([base_width, wall_thickness, 24], center = true);",
        "translate([riser_offset, 18, 0]) cube([wall_thickness, 24, 20], center = true);",
      ].join("\n");

      const badScad = [
        "base_width = 50;",
        "wall_thickness = 6;",
        "riser_offset = 0;",
        "translate([0, 3, 0]) cube([base_width, wall_thickness, 24], center = true);",
        "translate([riser_offset, 18, 0]) cube([wall_thickness, 24, 20], center = true);",
      ].join("\n");

      const results = await pool.runBatchVerify("modelscript/cad-bracket-clearance@1.0.0", [
        { seed: 1, files: { "bracket.scad": validScad } },
        { seed: 2, files: { "bracket.scad": badScad } },
        { seed: 3, files: { "bracket.scad": validScad } },
        { seed: 4, files: { "bracket.scad": validScad } },
        { seed: 5, files: { "bracket.scad": badScad } },
      ]);

      assert.equal(results.length, 5);
      assert.equal(results[0]!.passed, true);
      assert.equal(results[1]!.passed, false);
      assert.equal(results[2]!.passed, true);
      assert.equal(results[3]!.passed, true);
      assert.equal(results[4]!.passed, false);

      // Give async recycle replacement a brief tick to finish incrementing
      await new Promise((r) => setTimeout(r, 100));
      const stats = pool.getStats();
      assert.equal(stats.totalCompleted, 5);
      assert.ok(stats.recycledCount >= 1, `Expected recycledCount >= 1, got ${stats.recycledCount}`);
      assert.equal(stats.terminatedTimeouts, 0);
    } finally {
      await pool.shutdown();
    }
  });

  it("loads custom env.json + rubric.json bundles via envDirs and serves GET /v1/envs & POST /v1/batch/verify", async () => {
    const tmpRoot = path.resolve("apps/cli/tests/scratch-custom-rlvr-envs");
    const envDir = path.join(tmpRoot, "custom-opamp");
    fs.mkdirSync(envDir, { recursive: true });

    const envJson = {
      schemaVersion: "1.0.0",
      id: "custom/opamp-divider@1.0.0",
      family: "spice-divider",
      version: "1.0.0",
      title: "Custom SPICE Voltage Divider",
      description: "Custom disk bundle test",
      dialect: "spice",
      seed: 1,
      entryFile: "divider.sp",
      parameters: {},
      publicFiles: [
        {
          path: "divider.sp",
          content: "* Starter divider\nVIN in 0 DC 10\nR1 in out 1k\nR2 out 0 3k\n.OP\n.END\n",
          editable: true,
        },
      ],
      hiddenFiles: [],
      prompt: "Adjust R2 so V(out) = 5.0V",
      limits: {
        fuelBudget: 100_000,
        memoryLimitBytes: 32 * 1024 * 1024,
        timeoutMs: 5_000,
        maxSteps: 6,
      },
    };

    const rubricJson = {
      schemaVersion: "1.0.0",
      passThreshold: 0.85,
      requireNoRewardHacking: true,
      gates: [
        {
          id: "syntax",
          kind: "syntax",
          weight: 0.2,
          required: true,
          config: { dialect: "spice" },
        },
        {
          id: "spice-op",
          kind: "spice_op",
          weight: 0.8,
          required: true,
          config: {
            checks: [{ node: "out", expectedV: 5.0, tol: 0.05 }],
          },
        },
      ],
    };

    fs.writeFileSync(path.join(envDir, "env.json"), JSON.stringify(envJson, null, 2), "utf-8");
    fs.writeFileSync(path.join(envDir, "rubric.json"), JSON.stringify(rubricJson, null, 2), "utf-8");

    const server = await startRlvrHttpServer({
      host: "127.0.0.1",
      port: 0,
      envDirs: [tmpRoot],
      workers: 2,
      maxJobsPerWorker: 10,
      jobTimeoutMs: process.env["CI"] ? 30_000 : 10_000,
    });

    try {
      const healthResp = await fetch(`${server.url}/health`);
      assert.equal(healthResp.status, 200);
      const health = (await healthResp.json()) as { envs: number; pool: { numWorkers: number } };
      assert.ok(health.envs >= 6);
      assert.equal(health.pool.numWorkers, 2);

      const envsResp = await fetch(`${server.url}/v1/envs`);
      const envsJson = (await envsResp.json()) as { envs: Array<{ id: string }> };
      assert.ok(envsJson.envs.some((e) => e.id === "custom/opamp-divider@1.0.0"));

      const batchResp = await fetch(`${server.url}/v1/batch/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          env_id: "custom/opamp-divider@1.0.0",
          submissions: [
            {
              seed: 1,
              files: {
                "divider.sp": "* Bad divider\nVIN in 0 DC 10\nR1 in out 1k\nR2 out 0 9k\n.OP\n.END\n",
              },
            },
            {
              seed: 1,
              files: {
                "divider.sp": "* Good divider\nVIN in 0 DC 10\nR1 in out 1k\nR2 out 0 1k\n.OP\n.END\n",
              },
            },
          ],
        }),
      });
      assert.equal(batchResp.status, 200);
      const batchJson = (await batchResp.json()) as {
        results: Array<{ passed: boolean; reward: number }>;
      };
      assert.equal(batchJson.results.length, 2);
      assert.equal(batchJson.results[0]!.passed, false);
      assert.equal(batchJson.results[1]!.passed, true);
      assert.ok(batchJson.results[1]!.reward >= 0.99);
    } finally {
      await server.shutdown();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
