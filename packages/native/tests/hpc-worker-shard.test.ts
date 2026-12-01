// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PKG_ROOT = path.resolve(__dirname, "..");

interface MetricSummary {
  min: number;
  max: number;
  mean: number;
  p95: number;
  violationCount: number;
}

interface ShardExecutionResult {
  shardIndex: number;
  shardCount?: number;
  sweepId?: string;
  templateId?: string;
  status: string;
  completedSamples: number;
  failedSamples: number;
  durationMs: number;
  metrics: Record<string, MetricSummary>;
  workerBackend: string;
}

function findWorkerBinary(): string | null {
  const exeName = process.platform === "win32" ? "msx-hpc-worker.exe" : "msx-hpc-worker";
  const candidates = [
    path.join(PKG_ROOT, "build-hpc", exeName),
    path.join(PKG_ROOT, "build-hpc", "Release", exeName),
    path.join(PKG_ROOT, "build", exeName),
    path.join(PKG_ROOT, "build", "Release", exeName),
    path.join(PKG_ROOT, "build", "Debug", exeName),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function assertFiniteMetricSummary(summary: MetricSummary, name: string): void {
  assert.equal(typeof summary.min, "number", `${name}.min must be a number`);
  assert.equal(typeof summary.max, "number", `${name}.max must be a number`);
  assert.equal(typeof summary.mean, "number", `${name}.mean must be a number`);
  assert.equal(typeof summary.p95, "number", `${name}.p95 must be a number`);
  assert.equal(typeof summary.violationCount, "number", `${name}.violationCount must be a number`);
  assert.ok(Number.isFinite(summary.min), `${name}.min must be finite`);
  assert.ok(Number.isFinite(summary.max), `${name}.max must be finite`);
  assert.ok(Number.isFinite(summary.mean), `${name}.mean must be finite`);
  assert.ok(Number.isFinite(summary.p95), `${name}.p95 must be finite`);
  assert.ok(summary.min <= summary.mean && summary.mean <= summary.max, `${name} mean within [min, max]`);
  assert.ok(summary.min <= summary.p95 && summary.p95 <= summary.max, `${name} p95 within [min, max]`);
  assert.ok(summary.violationCount >= 0 && Number.isInteger(summary.violationCount));
}

describe("msx-hpc-worker shard manifest execution", () => {
  const workerBin = findWorkerBinary();

  it("defines shard execution CLI flags and scheduler env fallbacks in hpc_worker_main.cpp", () => {
    const cppPath = path.join(PKG_ROOT, "src", "hpc_worker_main.cpp");
    const src = fs.readFileSync(cppPath, "utf8");
    const requiredTokens = [
      "--manifest",
      "--shard-index",
      "--shard-count",
      "--out-summary",
      "--out-tsv",
      "SLURM_ARRAY_TASK_ID",
      "JOB_COMPLETION_INDEX",
    ];
    for (const token of requiredTokens) {
      assert.ok(src.includes(token), `Expected hpc_worker_main.cpp to define '${token}'`);
    }
  });

  it("executes shard-0.json manifest and writes structured summary JSON and TSV", () => {
    if (!workerBin) {
      console.log("[hpc-worker-shard] msx-hpc-worker binary not built; skipping binary execution.");
      return;
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-hpc-shard-"));
    try {
      const manifestPath = path.join(tmpDir, "shard-0.json");
      const summaryPath = path.join(tmpDir, "summary.json");
      const tsvPath = path.join(tmpDir, "metrics.tsv");

      fs.writeFileSync(
        manifestPath,
        JSON.stringify(
          {
            sweepId: "sweep-alpha",
            templateId: "thermal-rc",
            shardIndex: 0,
            sampleCount: 25,
            metrics: ["residual", "objective", "peakTemp"],
          },
          null,
          2,
        ),
        "utf8",
      );

      const stdout = execFileSync(
        workerBin,
        ["--manifest", manifestPath, "--shard-count", "4", "--out-summary", summaryPath, "--out-tsv", tsvPath],
        { encoding: "utf8" },
      );
      assert.equal(stdout.trim(), "");
      assert.ok(fs.existsSync(summaryPath));
      assert.ok(fs.existsSync(tsvPath));

      const summary = JSON.parse(fs.readFileSync(summaryPath, "utf8")) as ShardExecutionResult;
      assert.equal(summary.shardIndex, 0);
      assert.equal(summary.shardCount, 4);
      assert.equal(summary.sweepId, "sweep-alpha");
      assert.equal(summary.templateId, "thermal-rc");
      assert.equal(summary.status, "completed");
      assert.equal(summary.completedSamples, 25);
      assert.equal(summary.failedSamples, 0);
      assert.equal(typeof summary.durationMs, "number");
      assert.ok(Number.isFinite(summary.durationMs) && summary.durationMs >= 0);
      assert.equal(summary.workerBackend, "wasm2c-native");

      assert.deepEqual(Object.keys(summary.metrics), ["residual", "objective", "peakTemp"]);
      for (const [metricName, metricStats] of Object.entries(summary.metrics)) {
        assertFiniteMetricSummary(metricStats, metricName);
      }

      const tsvLines = fs.readFileSync(tsvPath, "utf8").trim().split("\n");
      assert.equal(tsvLines.length, 4);
      assert.equal(tsvLines[0], "metric\tmin\tmax\tmean\tp95\tviolationCount");
      for (let i = 1; i < tsvLines.length; i += 1) {
        const cols = tsvLines[i]!.split("\t");
        assert.equal(cols.length, 6);
        const metricName = cols[0]!;
        assert.ok(metricName in summary.metrics);
        assert.ok(Number.isFinite(Number(cols[1])));
        assert.ok(Number.isFinite(Number(cols[2])));
        assert.ok(Number.isFinite(Number(cols[3])));
        assert.ok(Number.isFinite(Number(cols[4])));
        assert.ok(Number.isInteger(Number(cols[5])));
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports samples array fallback, default metrics, stdout summary, and shardIndex precedence", () => {
    if (!workerBin) return;

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-hpc-shard-env-"));
    try {
      const manifestPath = path.join(tmpDir, "shard-manifest.json");
      fs.writeFileSync(
        manifestPath,
        JSON.stringify({
          sweepId: "sweep-beta",
          shardIndex: 1,
          samples: [{ x: 1 }, { x: 2 }, { x: 3 }],
        }),
        "utf8",
      );

      // 1. JOB_COMPLETION_INDEX fallback when SLURM_ARRAY_TASK_ID is unset
      const k8sEnv = { ...process.env, JOB_COMPLETION_INDEX: "7" };
      delete k8sEnv["SLURM_ARRAY_TASK_ID"];
      const k8sOut = execFileSync(workerBin, [`--manifest=${manifestPath}`], {
        encoding: "utf8",
        env: k8sEnv,
      });
      const k8sRes = JSON.parse(k8sOut) as ShardExecutionResult;
      assert.equal(k8sRes.shardIndex, 7);
      assert.equal(k8sRes.status, "completed");
      assert.equal(k8sRes.completedSamples, 3);
      assert.deepEqual(Object.keys(k8sRes.metrics), ["residual", "objective"]);
      assertFiniteMetricSummary(k8sRes.metrics["residual"]!, "residual");
      assertFiniteMetricSummary(k8sRes.metrics["objective"]!, "objective");

      // 2. SLURM_ARRAY_TASK_ID takes precedence over JOB_COMPLETION_INDEX
      const slurmOut = execFileSync(workerBin, [`--manifest=${manifestPath}`], {
        encoding: "utf8",
        env: { ...process.env, SLURM_ARRAY_TASK_ID: "3", JOB_COMPLETION_INDEX: "7" },
      });
      const slurmRes = JSON.parse(slurmOut) as ShardExecutionResult;
      assert.equal(slurmRes.shardIndex, 3);

      // 3. Explicit --shard-index overrides env vars
      const cliOut = execFileSync(workerBin, [`--manifest=${manifestPath}`, "--shard-index=11", "--shard-count=16"], {
        encoding: "utf8",
        env: { ...process.env, SLURM_ARRAY_TASK_ID: "3", JOB_COMPLETION_INDEX: "7" },
      });
      const cliRes = JSON.parse(cliOut) as ShardExecutionResult;
      assert.equal(cliRes.shardIndex, 11);
      assert.equal(cliRes.shardCount, 16);

      // 4. Deterministic output across identical invocations
      const cliOut2 = execFileSync(
        workerBin,
        ["--manifest", manifestPath, "--shard-index", "11", "--shard-count", "16"],
        {
          encoding: "utf8",
          env: { ...process.env, SLURM_ARRAY_TASK_ID: "3", JOB_COMPLETION_INDEX: "7" },
        },
      );
      const cliRes2 = JSON.parse(cliOut2) as ShardExecutionResult;
      assert.deepEqual(cliRes.metrics, cliRes2.metrics);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("fails cleanly with non-zero exit code on missing or empty manifest", () => {
    if (!workerBin) return;

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-hpc-shard-err-"));
    try {
      const missingPath = path.join(tmpDir, "missing.json");
      const emptyPath = path.join(tmpDir, "empty.json");
      fs.writeFileSync(emptyPath, "   \n", "utf8");

      const missingRes = spawnSync(workerBin, ["--manifest", missingPath], { encoding: "utf8" });
      assert.notEqual(missingRes.status, 0);

      const emptyRes = spawnSync(workerBin, ["--manifest", emptyPath], { encoding: "utf8" });
      assert.notEqual(emptyRes.status, 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
