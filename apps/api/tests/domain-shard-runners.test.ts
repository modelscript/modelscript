// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

process.env["NODE_ENV"] = "test";

import { CaeSolverRunner } from "../src/services/cae-solver-runner.js";
import { CaeSweepOrchestrator } from "../src/services/cae-sweep-orchestrator.js";
import { createDomainShardRunner } from "../src/services/hpc/domain-shard-runners.js";
import { HpcEngine } from "../src/services/hpc/hpc-engine.js";
import { defaultPolyglotShardRunner, type ShardRunnerContext } from "../src/services/hpc/polyglot-shard-executor.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const NATIVE_WORKER_PATH = path.resolve(__dirname, "../../../packages/native/build/msx-hpc-worker");

const SAMPLE_5BUS_RAW = `0, 100.00, 33, 0, 0, 60.00 / PSS/E-33.0 IEEE 5 BUS TEST CASE
IEEE 5 BUS TEST CASE
TRANSMISSION PLANNING MODEL
1, 'BUS 1       ', 138.00, 3, 1, 1, 1, 1.0400, 0.0000
2, 'BUS 2       ', 138.00, 2, 1, 1, 1, 1.0200, -4.9800
3, 'BUS 3       ', 138.00, 2, 1, 1, 1, 1.0100, -12.7200
4, 'BUS 4       ', 138.00, 1, 1, 1, 1, 1.0000, -10.3300
5, 'BUS 5       ', 138.00, 1, 1, 1, 1, 1.0000, -8.7800
0 / END OF BUS DATA
2, '1 ', 1, 1, 1, 21.700, 12.700, 0.000, 0.000, 0.000, 0.000, 1, 1, 1
3, '1 ', 1, 1, 1, 94.200, 19.000, 0.000, 0.000, 0.000, 0.000, 1, 1, 1
4, '1 ', 1, 1, 1, 47.800, 12.000, 0.000, 0.000, 0.000, 0.000, 1, 1, 1
5, '1 ', 1, 1, 1, 27.600, 8.600, 0.000, 0.000, 0.000, 0.000, 1, 1, 1
0 / END OF LOAD DATA
0 / END OF FIXED SHUNT DATA
1, '1 ', 150.000, -16.900, 50.000, -50.000, 1.0400, 0, 100.00, 0.00000, 1.00000, 0.00000, 0.00000, 1.0000, 1, 100.0, 250.000, -50.000
2, '1 ', 40.000, 20.000, 50.000, -40.000, 1.0200, 0, 100.00, 0.00000, 1.00000, 0.00000, 0.00000, 1.0000, 1, 100.0, 150.000, -50.000
3, '1 ', 0.000, 15.000, 40.000, -20.000, 1.0100, 0, 100.00, 0.00000, 1.00000, 0.00000, 0.00000, 1.0000, 1, 100.0, 150.000, -50.000
0 / END OF GENERATOR DATA
1, 2, '1 ', 0.01938, 0.05917, 0.05280, 150.00, 150.00, 150.00, 0.00000, 0.00000, 0.00000, 0.00000, 1, 1, 0.00
1, 5, '1 ', 0.05403, 0.22304, 0.04920, 120.00, 120.00, 120.00, 0.00000, 0.00000, 0.00000, 0.00000, 1, 1, 0.00
2, 3, '1 ', 0.04699, 0.19797, 0.04380, 120.00, 120.00, 120.00, 0.00000, 0.00000, 0.00000, 0.00000, 1, 1, 0.00
2, 4, '1 ', 0.05811, 0.17632, 0.03400, 120.00, 120.00, 120.00, 0.00000, 0.00000, 0.00000, 0.00000, 1, 1, 0.00
2, 5, '1 ', 0.05695, 0.17388, 0.03460, 120.00, 120.00, 120.00, 0.00000, 0.00000, 0.00000, 0.00000, 1, 1, 0.00
3, 4, '1 ', 0.06701, 0.17103, 0.01280, 120.00, 120.00, 120.00, 0.00000, 0.00000, 0.00000, 0.00000, 1, 1, 0.00
4, 5, '1 ', 0.01335, 0.04211, 0.00000, 120.00, 120.00, 120.00, 0.00000, 0.00000, 0.00000, 0.00000, 1, 1, 0.00
0 / END OF BRANCH DATA
0 / END OF TRANSFORMER DATA
0 / END OF AREA DATA
0 / END OF TWO-TERMINAL DC DATA
0 / END OF VSC DC DATA
0 / END OF SWITCHED SHUNT DATA
`;

const SAMPLE_SPICE_CIRCUIT = `* RC Low-Pass AC + DC Operating Point Netlist
V1 in 0 DC 1.8 AC 1
R1 in out 1k
C1 out 0 159.155n
Rload out 0 100k
.OP
.AC DEC 10 10 100k
.END
`;

test("Live Domain Solver Shard Runners", async (t) => {
  await t.test("psse-n1 live shard runner solves staged .raw model and scales loads per sample", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-domain-psse-"));
    t.after(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const workspaceDir = path.join(tmpDir, "workspace");
    const shardsDir = path.join(tmpDir, "shards");
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(shardsDir, { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, "ieee5.raw"), SAMPLE_5BUS_RAW, "utf8");

    const manifest = {
      sweepId: "psweep_psse_live",
      templateId: "psse-n1",
      shardIndex: 0,
      count: 3,
      samples: [
        { sampleIndex: 0, parameters: { loadScaleFactor: 0.8 } },
        { sampleIndex: 1, parameters: { loadScaleFactor: 1.0 } },
        { sampleIndex: 2, parameters: { loadScaleFactor: 1.8 } },
      ],
    };
    const manifestPath = path.join(shardsDir, "shard-0.json");
    fs.writeFileSync(manifestPath, JSON.stringify(manifest), "utf8");

    const runner = createDomainShardRunner({ workspaceDir });
    const res = await runner({
      sweepId: "psweep_psse_live",
      templateId: "psse-n1",
      shardIndex: 0,
      manifestPath,
      manifest,
      metrics: ["minBusVoltagePu", "maxBranchLoadingPct", "voltageViolationsCount", "thermalOverloadCount"],
      signal: new AbortController().signal,
    });

    assert.strictEqual(res.status, "completed");
    assert.strictEqual(res.completedSamples, 3);
    assert.strictEqual(res.failedSamples, 0);

    const minV = res.metrics["minBusVoltagePu"];
    const maxLoading = res.metrics["maxBranchLoadingPct"];
    assert.ok(minV, "minBusVoltagePu metric must be present");
    assert.ok(maxLoading, "maxBranchLoadingPct metric must be present");

    assert.ok(minV.min > 0.7 && minV.min < 1.05, `Expected realistic solved min bus voltage, got ${minV.min}`);
    assert.ok(
      minV.max > minV.min,
      "Higher loadScaleFactor must yield lower minBusVoltagePu than lower loadScaleFactor",
    );
    assert.ok(
      maxLoading.max > maxLoading.min && maxLoading.max > 0,
      "maxBranchLoadingPct must reflect real branch flows",
    );

    // Verify orchestrator defaults to createDomainShardRunner when workspace files are staged
    const orchestrator = new CaeSweepOrchestrator(new CaeSolverRunner(new HpcEngine()), tmpDir);
    const state = orchestrator.submitPolyglotSweep({
      templateId: "psse-n1",
      title: "Orchestrator Live PSSE Sweep",
      files: [{ path: "models/grid.raw", content: SAMPLE_5BUS_RAW }],
      sampling: {
        strategy: "grid",
        sampleCount: 4,
        parameters: [{ name: "loadScaleFactor", min: 0.85, max: 1.15 }],
      },
      sharding: { shardSize: 4 },
    });

    const summary = await orchestrator.executePolyglotSweep(state.sweepId);
    assert.strictEqual(summary.completedShards, 1);
    assert.strictEqual(summary.completedSamples, 4);
    assert.ok(summary.aggregatedMetrics["minBusVoltagePu"]);
    assert.ok(summary.aggregatedMetrics["maxBranchLoadingPct"]!.max > 0);
  });

  await t.test("spice-pvt live shard runner solves staged .cir netlist and computes electrical metrics", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-domain-spice-"));
    t.after(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const workspaceDir = path.join(tmpDir, "workspace");
    const shardsDir = path.join(tmpDir, "shards");
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(shardsDir, { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, "rc_filter.cir"), SAMPLE_SPICE_CIRCUIT, "utf8");

    const manifest = {
      sweepId: "psweep_spice_live",
      templateId: "spice-pvt",
      shardIndex: 0,
      count: 3,
      samples: [
        { sampleIndex: 0, parameters: { vddVolts: 0.75, temperatureC: -40 } },
        { sampleIndex: 1, parameters: { vddVolts: 0.9, temperatureC: 27 } },
        { sampleIndex: 2, parameters: { vddVolts: 1.05, temperatureC: 125 } },
      ],
    };
    const manifestPath = path.join(shardsDir, "shard-0.json");
    fs.writeFileSync(manifestPath, JSON.stringify(manifest), "utf8");

    const runner = createDomainShardRunner({ workspaceDir });
    const res = await runner({
      sweepId: "psweep_spice_live",
      templateId: "spice-pvt",
      shardIndex: 0,
      manifestPath,
      manifest,
      metrics: ["gainDb", "bandwidthHz", "powerMw", "phaseMarginDeg"],
      signal: new AbortController().signal,
    });

    assert.strictEqual(res.status, "completed");
    assert.strictEqual(res.completedSamples, 3);
    assert.strictEqual(res.failedSamples, 0);

    const gain = res.metrics["gainDb"];
    const bw = res.metrics["bandwidthHz"];
    const pwr = res.metrics["powerMw"];
    const pm = res.metrics["phaseMarginDeg"];
    assert.ok(gain && bw && pwr && pm, "All requested SPICE metrics must be populated");

    // 1k + 100k divider DC gain ~ -0.086 dB; RC cutoff ~ 1kHz; positive powerMw; ~135 deg phase margin
    assert.ok(gain.mean > -1.0 && gain.mean <= 0.1, `Expected RC divider gainDb near 0 dB, got ${gain.mean}`);
    assert.ok(bw.mean > 700 && bw.mean < 1400, `Expected 1kHz RC bandwidthHz, got ${bw.mean}`);
    assert.ok(bw.max > bw.min, "Temperature perturbation should vary RC bandwidth across samples");
    assert.ok(pwr.mean > 0 && pwr.max > pwr.min, "VDD scaling should vary real powerMw across samples");
    assert.ok(pm.mean > 100 && pm.mean < 170, `Expected RC phase margin near 135 deg, got ${pm.mean}`);
  });

  await t.test("preferNativeWorker invokes msx-hpc-worker binary when present and normalizes output", async () => {
    if (!fs.existsSync(NATIVE_WORKER_PATH)) {
      console.log("[domain-shard-runners] msx-hpc-worker binary not built; skipping native worker test.");
      return;
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-domain-native-"));
    t.after(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const manifestPath = path.join(tmpDir, "shard-2.json");
    const manifest = {
      sweepId: "psweep_native_test",
      templateId: "psse-n1",
      shardIndex: 2,
      sampleCount: 20,
      metrics: ["minBusVoltagePu", "maxBranchLoadingPct"],
      samples: Array.from({ length: 20 }, (_, i) => ({
        sampleIndex: 40 + i,
        parameters: { loadScaleFactor: 0.8 + i * 0.02 },
      })),
    };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest), "utf8");

    const runner = createDomainShardRunner({
      preferNativeWorker: true,
      nativeWorkerPath: NATIVE_WORKER_PATH,
    });

    const res = await runner({
      sweepId: "psweep_native_test",
      templateId: "psse-n1",
      shardIndex: 2,
      manifestPath,
      manifest,
      metrics: ["minBusVoltagePu", "maxBranchLoadingPct"],
      signal: new AbortController().signal,
    });

    assert.strictEqual(res.shardIndex, 2);
    assert.strictEqual(res.status, "completed");
    assert.strictEqual(res.completedSamples, 20);
    assert.strictEqual(res.failedSamples, 0);
    assert.ok(res.durationMs >= 1);
    assert.ok(res.metrics["minBusVoltagePu"]);
    assert.ok(res.metrics["maxBranchLoadingPct"]);
  });

  await t.test(
    "falls back cleanly to defaultPolyglotShardRunner when workspaceDir has no matching model files",
    async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-domain-fallback-"));
      t.after(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      });

      const workspaceDir = path.join(tmpDir, "workspace");
      fs.mkdirSync(workspaceDir, { recursive: true });
      fs.writeFileSync(path.join(workspaceDir, "README.txt"), "unrelated file", "utf8");

      const manifest = {
        sweepId: "psweep_fallback",
        templateId: "psse-n1",
        shardIndex: 0,
        samples: [
          { sampleIndex: 0, parameters: { loadScaleFactor: 0.9 } },
          { sampleIndex: 1, parameters: { loadScaleFactor: 1.1 } },
        ],
      };

      const ctx: ShardRunnerContext = {
        sweepId: "psweep_fallback",
        templateId: "psse-n1",
        shardIndex: 0,
        manifestPath: path.join(tmpDir, "shards", "shard-0.json"),
        manifest,
        metrics: ["minBusVoltagePu", "maxBranchLoadingPct"],
        signal: new AbortController().signal,
      };

      const runner = createDomainShardRunner({ workspaceDir });
      const actual = await runner(ctx);
      const expected = await defaultPolyglotShardRunner(ctx);

      assert.strictEqual(actual.status, expected.status);
      assert.strictEqual(actual.completedSamples, expected.completedSamples);
      assert.deepStrictEqual(actual.metrics, expected.metrics);
    },
  );
});
