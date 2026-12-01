// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import yargs from "yargs";
import {
  formatCalibrationReport,
  formatIsolationReadinessReport,
  generateRlvrTrainingRecipe,
  runRlvrCalibrate,
  runRlvrIsolationCheck,
} from "../src/commands/rlvr-ops.js";
import { RlvrCommand } from "../src/commands/rlvr.js";

describe("CLI RLVR Operational Subcommands (rlvr-ops)", () => {
  it("runRlvrCalibrate evaluates starter vs reference solutions, pass@k, difficulty calibration, and zero-variance filtering", async () => {
    const report = await runRlvrCalibrate({
      family: "spice-buck-converter",
      split: "train",
      dialect: "spice",
      limit: 2,
      k: 2,
    });

    assert.equal(report.schemaVersion, "1.0.0");
    assert.equal(report.totalMatching, 15);
    assert.equal(report.evaluatedCount, 2);
    assert.equal(report.tasks.length, 2);
    assert.equal(report.k, 2);

    assert.equal(report.summary.starterPassCount, 0);
    assert.equal(report.summary.referencePassCount, 2);
    assert.equal(report.summary.starterPassAt1, 0);
    assert.equal(report.summary.referencePassAt1, 1);
    assert.equal(report.summary.combinedPassAt1, 0.5);
    assert.ok(report.summary.meanReward > 0.4 && report.summary.meanReward < 1.0);

    // Since starter fails and reference passes on each task, rewards have non-zero variance
    assert.equal(report.summary.zeroVarianceFiltering.totalGroups, 2);
    assert.equal(report.summary.zeroVarianceFiltering.retainedGroups, 2);
    assert.equal(report.summary.zeroVarianceFiltering.droppedGroups, 0);

    for (const task of report.tasks) {
      assert.equal(task.family, "spice-buck-converter");
      assert.equal(task.split, "train");
      assert.equal(task.dialect, "spice");
      assert.equal(task.starter.passed, false);
      assert.equal(task.reference.passed, true);
      assert.ok(task.reference.reward > task.starter.reward);
      assert.equal(task.passAt1, 0.5);
      assert.equal(task.passAtK, 1);
      assert.equal(task.difficulty, "medium");
      assert.equal(task.zeroVariance, false);
    }

    const formatted = formatCalibrationReport(report);
    assert.match(formatted, /RLVR Benchmark Calibration/);
    assert.match(formatted, /Reference Pass@1 : 100\.0%/);
  });

  it("runRlvrCalibrate applies default limit=10 and drops zero-variance groups when starter and reference tie", async () => {
    const report = await runRlvrCalibrate({
      dialect: "scad",
    });
    assert.equal(report.totalMatching, 50);
    assert.equal(report.evaluatedCount, 10);
    assert.equal(report.filter.limit, 10);
    assert.equal(report.summary.starterPassCount, 0);
    assert.equal(report.summary.referencePassCount, 9);
    assert.equal(report.summary.zeroVarianceFiltering.totalGroups, 10);
    assert.equal(report.summary.zeroVarianceFiltering.retainedGroups, 9);
    assert.equal(report.summary.zeroVarianceFiltering.droppedGroups, 1);
    assert.deepEqual(report.summary.zeroVarianceFiltering.droppedTaskIds, ["cad-bracket-clearance-t10"]);
    assert.ok(report.tasks.every((t) => t.dialect === "scad"));
  });

  it("generateRlvrTrainingRecipe generates verl, prime-rl, and trl configs wired to msx rlvr-serve and writes --out files", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-rlvr-recipe-"));
    try {
      const verlOut = path.join(tmpDir, "nested", "verl.yaml");
      const verl = generateRlvrTrainingRecipe({
        format: "verl",
        envId: "modelscript/modelica-pid-control@1.0.0",
        modelName: "Qwen/Qwen2.5-Coder-7B-Instruct",
        serveUrl: "http://127.0.0.1:8765",
        groupSize: 6,
        maxTurns: 10,
        outPath: verlOut,
      });
      assert.equal(verl.language, "yaml");
      assert.equal(verl.adapterClass, "VerlAgentLoopAdapter");
      assert.equal(verl.serveCommand, "msx rlvr-serve --host 127.0.0.1 --port 8765");
      assert.ok(verl.content.includes("VerlAgentLoopAdapter"));
      assert.ok(verl.content.includes("msx rlvr-serve --host 127.0.0.1 --port 8765"));
      assert.ok(verl.content.includes("modelscript/modelica-pid-control@1.0.0"));
      assert.ok(verl.content.includes("n: 6"));
      assert.ok(verl.content.includes("max_turns: 10"));
      assert.equal(fs.readFileSync(verlOut, "utf-8"), verl.content);

      const primeOut = path.join(tmpDir, "prime-rl.toml");
      const prime = generateRlvrTrainingRecipe({
        format: "prime-rl",
        serveUrl: "http://127.0.0.1:9001",
        outPath: primeOut,
      });
      assert.equal(prime.language, "toml");
      assert.equal(prime.adapterClass, "ModelScriptMultiTurnVerifiersEnv");
      assert.equal(prime.serveCommand, "msx rlvr-serve --host 127.0.0.1 --port 9001");
      assert.ok(prime.content.includes("ModelScriptMultiTurnVerifiersEnv"));
      assert.ok(prime.content.includes("msx rlvr-serve --host 127.0.0.1 --port 9001"));
      assert.ok(prime.content.includes("Qwen/Qwen2.5-Coder-7B-Instruct"));
      assert.equal(fs.readFileSync(primeOut, "utf-8"), prime.content);

      const trlOut = path.join(tmpDir, "train_trl.py");
      const trl = generateRlvrTrainingRecipe({
        format: "trl",
        groupSize: 8,
        outPath: trlOut,
      });
      assert.equal(trl.language, "python");
      assert.equal(trl.adapterClass, "TrlMultiTurnRewardAdapter");
      assert.ok(trl.content.includes("from modelscript_rlvr import TrlMultiTurnRewardAdapter"));
      assert.ok(trl.content.includes("msx rlvr-serve --host 127.0.0.1 --port 8765"));
      assert.ok(trl.content.includes("GROUP_SIZE = 8"));
      assert.equal(fs.readFileSync(trlOut, "utf-8"), trl.content);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("runRlvrIsolationCheck probes all 3 trust tiers cleanly and captures fail-closed errors gracefully", async () => {
    const liveReport = await runRlvrIsolationCheck({ timeoutMs: 500 });
    assert.equal(liveReport.schemaVersion, "1.0.0");
    assert.equal(liveReport.checks.length, 3);
    assert.deepEqual(
      liveReport.checks.map((c) => c.trust),
      ["trusted_local", "untrusted_wasm", "untrusted_native"],
    );
    assert.equal(liveReport.tiers.trusted_local.ready, true);
    assert.equal(liveReport.tiers.trusted_local.selectedTier, "worker_thread");

    const formatted = formatIsolationReadinessReport(liveReport);
    assert.match(formatted, /RLVR Isolation Readiness Check/);
    assert.match(formatted, /trusted_local/);
    assert.match(formatted, /untrusted_wasm/);
    assert.match(formatted, /untrusted_native/);

    // Deterministic fail-closed simulation: only workerThread enabled
    const failClosedReport = await runRlvrIsolationCheck({
      capabilities: {
        workerThread: true,
        wasmtimeCli: false,
        containerRuntime: null,
        gvisorAvailable: false,
      },
    });
    assert.equal(failClosedReport.trustedLocalReady, true);
    assert.equal(failClosedReport.allReady, false);
    assert.equal(failClosedReport.tiers.trusted_local.status, "ready");
    assert.equal(failClosedReport.tiers.trusted_local.selectedTier, "worker_thread");
    assert.equal(failClosedReport.tiers.untrusted_wasm.ready, false);
    assert.equal(failClosedReport.tiers.untrusted_wasm.status, "fail_closed_unavailable");
    assert.equal(failClosedReport.tiers.untrusted_wasm.requiredTier, "wasi_fuel");
    assert.equal(failClosedReport.tiers.untrusted_wasm.failClosed, true);
    assert.ok((failClosedReport.tiers.untrusted_wasm.reason ?? "").length > 0);
    assert.equal(failClosedReport.tiers.untrusted_native.ready, false);
    assert.equal(failClosedReport.tiers.untrusted_native.status, "fail_closed_unavailable");
    assert.equal(failClosedReport.tiers.untrusted_native.requiredTier, "container_gvisor");
    assert.equal(failClosedReport.tiers.untrusted_native.failClosed, true);
    assert.ok((failClosedReport.tiers.untrusted_native.reason ?? "").length > 0);

    // Deterministic full-ready simulation: workerThread + wasmtime + gVisor
    const allReadyReport = await runRlvrIsolationCheck({
      capabilities: {
        workerThread: true,
        wasmtimeCli: true,
        wasmtimeVersion: "wasmtime-cli 25.0.0",
        containerRuntime: "runsc",
        gvisorAvailable: true,
      },
    });
    assert.equal(allReadyReport.allReady, true);
    assert.equal(allReadyReport.tiers.trusted_local.selectedTier, "worker_thread");
    assert.equal(allReadyReport.tiers.untrusted_wasm.selectedTier, "wasi_fuel");
    assert.equal(allReadyReport.tiers.untrusted_native.selectedTier, "container_gvisor");
  });

  it("RlvrCommand builder accepts serve/verify/ci alongside calibrate/export-recipe/isolation-check and dispatches new actions", async () => {
    const parser = yargs()
      .command({
        ...RlvrCommand,
        handler: () => {},
      })
      .exitProcess(false)
      .fail((msg, err) => {
        throw err ?? new Error(msg);
      });

    for (const action of ["serve", "verify", "ci", "calibrate", "export-recipe", "isolation-check"]) {
      const parsed = await parser.parseAsync(["rlvr", action]);
      assert.equal(parsed.action, action);
    }

    const recipeParsed = await parser.parseAsync([
      "rlvr",
      "export-recipe",
      "--format",
      "prime-rl",
      "--env-id",
      "modelscript/spice-buck-converter@1.0.0",
      "--model",
      "Qwen/Qwen2.5-Coder-7B-Instruct",
      "--serve-url",
      "http://127.0.0.1:8765",
      "--group-size",
      "6",
      "--max-turns",
      "12",
      "--json",
    ]);
    assert.equal(recipeParsed.format, "prime-rl");
    assert.equal(recipeParsed.envId, "modelscript/spice-buck-converter@1.0.0");
    assert.equal(recipeParsed.groupSize, 6);
    assert.equal(recipeParsed.maxTurns, 12);
    assert.equal(recipeParsed.json, true);

    const calParsed = await parser.parseAsync([
      "rlvr",
      "calibrate",
      "--family",
      "spice-buck-converter",
      "--split",
      "val",
      "--dialect",
      "spice",
      "--limit",
      "5",
      "--json",
    ]);
    assert.equal(calParsed.family, "spice-buck-converter");
    assert.equal(calParsed.split, "val");
    assert.equal(calParsed.dialect, "spice");
    assert.equal(calParsed.limit, 5);
    assert.equal(calParsed.json, true);

    // Exercise RlvrCommand.handler dispatch for export-recipe --out
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-rlvr-cmd-"));
    try {
      const outPath = path.join(tmpDir, "verl.yaml");
      const realParser = yargs()
        .command(RlvrCommand)
        .exitProcess(false)
        .fail((msg, err) => {
          throw err ?? new Error(msg);
        });
      await realParser.parseAsync(["rlvr", "export-recipe", "--format", "verl", "--out", outPath]);
      const written = fs.readFileSync(outPath, "utf-8");
      assert.ok(written.includes("VerlAgentLoopAdapter"));
      assert.ok(written.includes("msx rlvr-serve"));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
