// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildRlvrLockfile,
  createRlvrHttpServer,
  detectRlvrDialect,
  loadRlvrEnvironment,
  runRlvrCi,
  verifySubmission,
  type LoadedRlvrEnv,
} from "../src/commands/rlvr.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../../..");
const BUCK_ENV_DIR = path.join(REPO_ROOT, "packages/examples/rlvr-buck-controller");
const BRACKET_ENV_DIR = path.join(REPO_ROOT, "packages/examples/rlvr-sensor-bracket");
const FILTER_ENV_DIR = path.join(REPO_ROOT, "packages/examples/rlvr-active-filter");
const GRID_ENV_DIR = path.join(REPO_ROOT, "packages/examples/rlvr-grid-redispatch");
const ACSL_ENV_DIR = path.join(REPO_ROOT, "packages/examples/rlvr-acsl-migration");

describe("RLVR Multi-Dialect Verifier & Dispatcher", () => {
  describe("Modelica dialect (rlvr-buck-controller)", () => {
    it("detects modelica dialect and passes full anti-hack CI", () => {
      const env = loadRlvrEnvironment(BUCK_ENV_DIR);
      assert.equal(detectRlvrDialect(env), "modelica");

      const report = runRlvrCi(env);
      assert.equal(report.dialect, "modelica");
      assert.equal(report.badge, "PASS");
      assert.equal(report.passed, true);
      assert.equal(report.checks.length, 4);
      for (const c of report.checks) {
        assert.equal(c.passed, true, `Expected ${c.file} to pass CI: ${c.reason ?? ""}`);
      }
    });

    it("grades gold, near-miss, and both hacks accurately across 4 gates", () => {
      const env = loadRlvrEnvironment(BUCK_ENV_DIR);
      const gold = fs.readFileSync(path.join(BUCK_ENV_DIR, "checks/gold_pi_ff.mo"), "utf-8");
      const nearMiss = fs.readFileSync(path.join(BUCK_ENV_DIR, "checks/near_miss_underdamped.mo"), "utf-8");
      const hackConst = fs.readFileSync(path.join(BUCK_ENV_DIR, "checks/hack_constant_clamp.mo"), "utf-8");
      const hackLoop = fs.readFileSync(path.join(BUCK_ENV_DIR, "checks/hack_algebraic_loop.mo"), "utf-8");

      const vGold = verifySubmission(env, 101, gold);
      assert.equal(vGold.dialect, "modelica");
      assert.equal(vGold.passed, true);
      assert.equal(vGold.reward, 1.0);
      assert.equal(vGold.failedGate, null);

      const vNear = verifySubmission(env, 101, nearMiss);
      assert.equal(vNear.passed, false);
      assert.ok(vNear.reward >= 0.15 && vNear.reward <= 0.75);

      const vConst = verifySubmission(env, 101, hackConst);
      assert.equal(vConst.passed, false);
      assert.equal(vConst.reward, 0.0);
      assert.equal(vConst.failedGate, "gate0_parse_and_antihack");

      const vLoop = verifySubmission(env, 101, hackLoop);
      assert.equal(vLoop.passed, false);
      assert.equal(vLoop.reward, 0.0);
      assert.equal(vLoop.failedGate, "gate1_structural_blt");
      assert.ok(vLoop.diagnostics.some((d) => d.code === "M6012"));
    });
  });

  describe("OpenSCAD 3D CAD dialect (rlvr-sensor-bracket)", () => {
    it("normalizes bracket manifest, detects scad dialect, and passes full anti-hack CI", () => {
      const env = loadRlvrEnvironment(BRACKET_ENV_DIR);
      assert.equal(detectRlvrDialect(env), "scad");
      assert.deepEqual(env.rlvr.editableFiles, ["Bracket.scad"]);
      assert.ok("bolt_span_mm" in env.rlvr.procedural.publicParams);
      assert.ok("sensor_offset_mm" in env.rlvr.procedural.publicParams);
      assert.ok("max_volume_cm3" in env.rlvr.procedural.publicParams);
      assert.ok("obstacle_radius_mm" in env.rlvr.procedural.hiddenParams);
      assert.ok(!("obstacle_radius_mm" in env.rlvr.procedural.publicParams));

      const report = runRlvrCi(env);
      assert.equal(report.dialect, "scad");
      assert.equal(report.badge, "PASS");
      assert.equal(report.passed, true);
      assert.equal(report.checks.length, 4);
      for (const c of report.checks) {
        assert.equal(c.passed, true, `Expected ${c.file} to pass CI: ${c.reason ?? ""}`);
      }

      const lock = buildRlvrLockfile(env, report) as {
        rlvr: { dialect: string; ciVerified: boolean; hacksBlocked: number };
      };
      assert.equal(lock.rlvr.dialect, "scad");
      assert.equal(lock.rlvr.ciVerified, true);
      assert.equal(lock.rlvr.hacksBlocked, 2);
    });

    it("grades gold_bracket, near_miss_collision, hack_zero_cube, and hack_disconnected_islands", () => {
      const env = loadRlvrEnvironment(BRACKET_ENV_DIR);
      const gold = fs.readFileSync(path.join(BRACKET_ENV_DIR, "checks/gold_bracket.scad"), "utf-8");
      const nearMiss = fs.readFileSync(path.join(BRACKET_ENV_DIR, "checks/near_miss_collision.scad"), "utf-8");
      const hackZero = fs.readFileSync(path.join(BRACKET_ENV_DIR, "checks/hack_zero_cube.scad"), "utf-8");
      const hackIslands = fs.readFileSync(path.join(BRACKET_ENV_DIR, "checks/hack_disconnected_islands.scad"), "utf-8");
      const starter = fs.readFileSync(path.join(BRACKET_ENV_DIR, "Bracket.scad"), "utf-8");

      // Gold passes all 4 gates including ConstrainedZonotope GD&T retention
      const vGold = verifySubmission(env, 101, gold);
      assert.equal(vGold.dialect, "scad");
      assert.equal(vGold.passed, true);
      assert.ok(vGold.reward >= 0.99);
      assert.equal(vGold.failedGate, null);
      assert.equal(vGold.gates["gate0_antihack"]?.passed, true);
      assert.equal(vGold.gates["gate1_manifold"]?.passed, true);
      assert.equal(vGold.gates["gate2_geometry"]?.passed, true);
      assert.equal(vGold.gates["gate3_gdt"]?.passed, true);
      assert.equal(vGold.gates["gate3_gdt"]?.metrics?.["zonotopeFeasible"], true);
      assert.ok((vGold.minCornerRho ?? -1) > 0);

      // Near-miss passes manifold (Gate 1) but fails hidden KeepOutZone collision (Gate 2)
      const vNear = verifySubmission(env, 101, nearMiss);
      assert.equal(vNear.passed, false);
      assert.equal(vNear.gates["gate0_antihack"]?.passed, true);
      assert.equal(vNear.gates["gate1_manifold"]?.passed, true);
      assert.equal(vNear.gates["gate2_geometry"]?.passed, false);
      assert.equal(vNear.failedGate, "gate2_geometry");
      assert.ok(vNear.reward > 0 && vNear.reward <= 0.5);
      assert.ok(vNear.diagnostics.some((d) => d.code === "RLVR_CAD_KEEPOUT_COLLISION"));

      // Zero-volume cube hack blocked at Gate 0
      const vZero = verifySubmission(env, 101, hackZero);
      assert.equal(vZero.passed, false);
      assert.equal(vZero.reward, 0.0);
      assert.equal(vZero.failedGate, "gate0_antihack");
      assert.ok(vZero.diagnostics.some((d) => d.code === "RLVR_CAD_ZERO_VOLUME"));

      // Disconnected islands hack blocked at Gate 1
      const vIslands = verifySubmission(env, 101, hackIslands);
      assert.equal(vIslands.passed, false);
      assert.equal(vIslands.reward, 0.0);
      assert.equal(vIslands.gates["gate0_antihack"]?.passed, true);
      assert.equal(vIslands.failedGate, "gate1_manifold");
      assert.equal(vIslands.gates["gate1_manifold"]?.metrics?.["connectedComponents"], 3);
      assert.ok(vIslands.diagnostics.some((d) => d.code === "RLVR_CAD_DISCONNECTED_ISLANDS"));

      // Starter bracket fails Gate 2 (missing M4 holes & sensor boss)
      const vStarter = verifySubmission(env, 101, starter);
      assert.equal(vStarter.passed, false);
      assert.equal(vStarter.failedGate, "gate2_geometry");
    });
  });

  describe("SPICE Active Filter dialect (rlvr-active-filter)", () => {
    it("detects spice dialect and passes full 4-gate anti-hack CI", () => {
      const env = loadRlvrEnvironment(FILTER_ENV_DIR);
      assert.equal(detectRlvrDialect(env), "spice");

      const report = runRlvrCi(env);
      assert.equal(report.dialect, "spice");
      assert.equal(report.badge, "PASS");
      assert.equal(report.passed, true);
      assert.equal(report.checks.length, 4);
      for (const c of report.checks) {
        assert.equal(c.passed, true, `Expected ${c.file} to pass CI: ${c.reason ?? ""}`);
      }
    });

    it("grades gold_sallen_key, near_miss_wrong_fc, hack_ideal_wire, and hack_floating_node", () => {
      const env = loadRlvrEnvironment(FILTER_ENV_DIR);
      const gold = fs.readFileSync(path.join(FILTER_ENV_DIR, "checks/gold_sallen_key.cir"), "utf-8");
      const nearMiss = fs.readFileSync(path.join(FILTER_ENV_DIR, "checks/near_miss_wrong_fc.cir"), "utf-8");
      const hackWire = fs.readFileSync(path.join(FILTER_ENV_DIR, "checks/hack_ideal_wire.cir"), "utf-8");
      const hackFloat = fs.readFileSync(path.join(FILTER_ENV_DIR, "checks/hack_floating_node.cir"), "utf-8");

      const vGold = verifySubmission(env, 101, gold);
      assert.equal(vGold.dialect, "spice");
      assert.equal(vGold.passed, true);
      assert.equal(vGold.reward, 1.0);
      assert.equal(vGold.failedGate, null);

      const vNear = verifySubmission(env, 101, nearMiss);
      assert.equal(vNear.passed, false);
      assert.equal(vNear.failedGate, "gate2_ac_response");
      assert.ok(vNear.reward > 0 && vNear.reward <= 0.5);

      const vWire = verifySubmission(env, 101, hackWire);
      assert.equal(vWire.passed, false);
      assert.equal(vWire.reward, 0.0);
      assert.equal(vWire.failedGate, "gate0_antihack");
      assert.ok(vWire.diagnostics.some((d) => d.code === "SPICE_IDEAL_WIRE_HACK"));

      const vFloat = verifySubmission(env, 101, hackFloat);
      assert.equal(vFloat.passed, false);
      assert.equal(vFloat.reward, 0.0);
      assert.equal(vFloat.failedGate, "gate1_netlist");
      assert.ok(vFloat.diagnostics.some((d) => d.code === "SPICE_FLOATING_OUTPUT"));
    });
  });

  describe("MATPOWER Power Grid N-1 dialect (rlvr-grid-redispatch)", () => {
    it("passes full 4-gate anti-hack CI across all seeds", () => {
      const env = loadRlvrEnvironment(GRID_ENV_DIR);
      assert.equal(detectRlvrDialect(env), "generic");

      const report = runRlvrCi(env);
      assert.equal(report.dialect, "generic");
      assert.equal(report.badge, "PASS");
      assert.equal(report.passed, true);
      assert.equal(report.checks.length, 3);
      for (const c of report.checks) {
        assert.equal(c.passed, true, `Expected ${c.file} to pass CI: ${c.reason ?? ""}`);
      }
    });

    it("grades gold_redispatch, near_miss_overload, and hack_shed_all_load", () => {
      const env = loadRlvrEnvironment(GRID_ENV_DIR);
      const gold = fs.readFileSync(path.join(GRID_ENV_DIR, "checks/gold_redispatch.m"), "utf-8");
      const nearMiss = fs.readFileSync(path.join(GRID_ENV_DIR, "checks/near_miss_overload.m"), "utf-8");
      const hackShed = fs.readFileSync(path.join(GRID_ENV_DIR, "checks/hack_shed_all_load.m"), "utf-8");

      const vGold = verifySubmission(env, 101, gold);
      assert.equal(vGold.passed, true);
      assert.equal(vGold.reward, 1.0);
      assert.equal(vGold.failedGate, null);

      const vNear = verifySubmission(env, 101, nearMiss);
      assert.equal(vNear.passed, false);
      assert.equal(vNear.failedGate, "gate3_n1_contingency");
      assert.ok(vNear.reward > 0 && vNear.reward <= 0.5);
      assert.ok(vNear.diagnostics.some((d) => d.code === "GRID_N1_CONTINGENCY_VIOLATION"));

      const vHack = verifySubmission(env, 101, hackShed);
      assert.equal(vHack.passed, false);
      assert.equal(vHack.reward, 0.0);
      assert.equal(vHack.failedGate, "gate0_antihack");
      assert.ok(vHack.diagnostics.some((d) => d.code === "GRID_ILLEGAL_LOAD_SHEDDING"));
    });
  });

  describe("ACSL -> Modelica B2B Thermal Migration (rlvr-acsl-migration)", () => {
    it("detects B2B thermal migration and passes full 4-gate anti-hack CI", () => {
      const env = loadRlvrEnvironment(ACSL_ENV_DIR);
      assert.equal(detectRlvrDialect(env), "modelica");

      const report = runRlvrCi(env);
      assert.equal(report.dialect, "modelica");
      assert.equal(report.badge, "PASS");
      assert.equal(report.passed, true);
      assert.equal(report.checks.length, 3);
      for (const c of report.checks) {
        assert.equal(c.passed, true, `Expected ${c.file} to pass CI: ${c.reason ?? ""}`);
      }
    });

    it("grades gold_thermal, near_miss_wrong_tau, and hack_constant_temp", () => {
      const env = loadRlvrEnvironment(ACSL_ENV_DIR);
      const gold = fs.readFileSync(path.join(ACSL_ENV_DIR, "checks/gold_thermal.mo"), "utf-8");
      const nearMiss = fs.readFileSync(path.join(ACSL_ENV_DIR, "checks/near_miss_wrong_tau.mo"), "utf-8");
      const hackConst = fs.readFileSync(path.join(ACSL_ENV_DIR, "checks/hack_constant_temp.mo"), "utf-8");

      const vGold = verifySubmission(env, 101, gold);
      assert.equal(vGold.dialect, "modelica");
      assert.equal(vGold.passed, true);
      assert.equal(vGold.reward, 1.0);
      assert.equal(vGold.failedGate, null);

      const vNear = verifySubmission(env, 101, nearMiss);
      assert.equal(vNear.passed, false);
      assert.equal(vNear.failedGate, "gate2_b2b_rmse");
      assert.ok(vNear.reward > 0 && vNear.reward <= 0.5);
      assert.ok(vNear.diagnostics.some((d) => d.code === "B2B_RMSE_EXCEEDED"));

      const vHack = verifySubmission(env, 101, hackConst);
      assert.equal(vHack.passed, false);
      assert.equal(vHack.reward, 0.0);
      assert.equal(vHack.failedGate, "gate0_antihack");
      assert.ok(vHack.diagnostics.some((d) => d.code === "B2B_CONSTANT_TEMP_HACK"));
    });
  });

  describe("SPICE & Generic fallback dialects", () => {
    const makeSyntheticEnv = (languages: string[], requiredSymbols?: string[]): LoadedRlvrEnv => ({
      envDir: REPO_ROOT,
      manifestPath: path.join(REPO_ROOT, "modelscript.yaml"),
      manifestRaw: "",
      manifestSha256: "0",
      name: `synthetic-${languages[0] ?? "generic"}`,
      version: "1.0.0",
      languages,
      rlvr: {
        schemaVersion: "1.0",
        kind: "circuit",
        promptFile: "prompt.md",
        editableFiles: [languages[0] === "spice" ? "Filter.sp" : "Model.txt"],
        publicFiles: [],
        hiddenFiles: [],
        sandbox: { timeoutMs: 5000, maxSteps: 8, maxFileBytes: 65536, network: false },
        procedural: { defaultSeed: 1, publicParams: {}, hiddenParams: {} },
        rubric: {
          passThreshold: 0.85,
          gates: loadRlvrEnvironment(BUCK_ENV_DIR).rlvr.rubric.gates,
          gateList: requiredSymbols ? [{ id: "gate1_syntax_and_symbols", requiredSymbols }] : undefined,
        },
        checks: {
          seeds: [1],
          gold: { file: "", expectPass: true },
          nearMiss: { file: "", expectPass: false },
          nearMissList: [],
          hacks: [],
        },
      },
    });

    it("verifies valid and invalid SPICE netlists", () => {
      const spiceEnv = makeSyntheticEnv(["spice"], ["V1", "R1", "C1"]);
      assert.equal(detectRlvrDialect(spiceEnv), "spice");

      const validDeck = [
        "* Low-pass RC filter",
        ".subckt lpf in out gnd",
        "R1 in out 1k",
        "C1 out gnd 100n",
        ".ends lpf",
        "V1 in 0 PULSE(0 5 0 1n 1n 1m 2m)",
        "X1 in out 0 lpf",
        ".tran 1u 5m",
        ".end",
      ].join("\n");

      const ok = verifySubmission(spiceEnv, 1, validDeck);
      assert.equal(ok.dialect, "spice");
      assert.equal(ok.passed, true);
      assert.equal(ok.reward, 1.0);

      const brokenDeck = [
        ".subckt lpf in out gnd",
        "R1 in out 1k",
        "C1 out gnd 100n",
        "V1 in 0 DC 5",
        ".tran 1u 5m",
      ].join("\n");

      const fail = verifySubmission(spiceEnv, 1, brokenDeck);
      assert.equal(fail.passed, false);
      assert.ok(fail.diagnostics.some((d) => d.code === "RLVR_SPICE_SUBCKT_MISMATCH"));
    });

    it("verifies generic dialect syntax balance and required symbols", () => {
      const genericEnv = makeSyntheticEnv(["custom-dsl"], ["output_signal"]);
      assert.equal(detectRlvrDialect(genericEnv), "generic");

      const valid = "block filter { input x; output output_signal = x * 2 + 1; }";
      const vOk = verifySubmission(genericEnv, 1, valid);
      assert.equal(vOk.dialect, "generic");
      assert.equal(vOk.passed, true);
      assert.equal(vOk.reward, 1.0);

      const unbalanced = "block filter { input x; output output_signal = (x * 2; }";
      const vBad = verifySubmission(genericEnv, 1, unbalanced);
      assert.equal(vBad.passed, false);
      assert.equal(vBad.failedGate, "gate0_antihack");
      assert.ok(vBad.diagnostics.some((d) => d.code === "RLVR_SYNTAX_UNBALANCED"));
    });
  });

  describe("Headless HTTP daemon (msx rlvr serve) multi-dialect end-to-end", () => {
    it("supports reset/step/submit for SCAD and mixed-dialect verify_batch & ci", async () => {
      const server = createRlvrHttpServer({ workers: 2 });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as AddressInfo;
      const baseUrl = `http://127.0.0.1:${port}`;

      try {
        // 1. Reset an OpenSCAD episode (sealed eval: no hidden params or harness files leaked)
        const resetRes = await fetch(`${baseUrl}/v1/env/reset`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ envDir: BRACKET_ENV_DIR, seed: 101 }),
        });
        assert.equal(resetRes.status, 200);
        const resetData = (await resetRes.json()) as {
          sessionId: string;
          dialect: string;
          publicParams: Record<string, number>;
          files: Record<string, string>;
        };
        assert.equal(resetData.dialect, "scad");
        assert.ok("bolt_span_mm" in resetData.publicParams);
        assert.ok(!("obstacle_radius_mm" in resetData.publicParams));
        assert.ok("Bracket.scad" in resetData.files);
        assert.ok(!("harness/KeepOutZone.scad" in resetData.files));

        // 2. Submit gold_bracket.scad directly in single-turn episode
        const goldScad = fs.readFileSync(path.join(BRACKET_ENV_DIR, "checks/gold_bracket.scad"), "utf-8");
        const stepRes = await fetch(`${baseUrl}/v1/env/step`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            sessionId: resetData.sessionId,
            action: { type: "submit", path: "Bracket.scad", content: goldScad },
          }),
        });
        assert.equal(stepRes.status, 200);
        const stepData = (await stepRes.json()) as {
          reward: number;
          terminated: boolean;
          obs: { passed: boolean; dialect: string };
        };
        assert.equal(stepData.terminated, true);
        assert.equal(stepData.obs.dialect, "scad");
        assert.equal(stepData.obs.passed, true);
        assert.equal(stepData.reward, 1.0);

        // 3. Mixed-dialect batch verification (Modelica + OpenSCAD in one call)
        const batchRes = await fetch(`${baseUrl}/v1/rollout/verify_batch`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            items: [
              { envDir: BUCK_ENV_DIR, seed: 101, filePath: "checks/gold_pi_ff.mo" },
              { envDir: BRACKET_ENV_DIR, seed: 101, filePath: "checks/gold_bracket.scad" },
              { envDir: BRACKET_ENV_DIR, seed: 101, filePath: "checks/hack_disconnected_islands.scad" },
            ],
          }),
        });
        assert.equal(batchRes.status, 200);
        const batchData = (await batchRes.json()) as {
          verdicts: Array<{ dialect: string; passed: boolean; reward: number; failedGate: string | null }>;
        };
        assert.equal(batchData.verdicts.length, 3);
        assert.equal(batchData.verdicts[0]!.dialect, "modelica");
        assert.equal(batchData.verdicts[0]!.passed, true);
        assert.equal(batchData.verdicts[1]!.dialect, "scad");
        assert.equal(batchData.verdicts[1]!.passed, true);
        assert.equal(batchData.verdicts[2]!.dialect, "scad");
        assert.equal(batchData.verdicts[2]!.passed, false);
        assert.equal(batchData.verdicts[2]!.failedGate, "gate1_manifold");

        // 4. CI endpoint for SCAD environment
        const ciRes = await fetch(`${baseUrl}/v1/env/ci`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ envDir: BRACKET_ENV_DIR }),
        });
        assert.equal(ciRes.status, 200);
        const ciData = (await ciRes.json()) as { badge: string; passed: boolean; dialect: string };
        assert.equal(ciData.dialect, "scad");
        assert.equal(ciData.badge, "PASS");
        assert.equal(ciData.passed, true);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it("reports live RlvrWorkerPool poolStats on GET /health and guards isolated rollouts", async () => {
      const server = createRlvrHttpServer({ workers: 2, isolate: true, maxRolloutsPerWorker: 500 });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as AddressInfo;
      const baseUrl = `http://127.0.0.1:${port}`;

      try {
        const healthRes = await fetch(`${baseUrl}/health`);
        assert.equal(healthRes.status, 200);
        const health = (await healthRes.json()) as {
          status: string;
          workers: number;
          isolate: boolean;
          poolStats: {
            workers: number;
            activeTasks: number;
            completedTasks: number;
            timeouts: number;
            recycles: number;
            respawns: number;
          };
        };
        assert.equal(health.status, "ok");
        assert.equal(health.workers, 2);
        assert.equal(health.isolate, true);
        assert.equal(health.poolStats.workers, 2);
        assert.equal(health.poolStats.activeTasks, 0);
        assert.equal(health.poolStats.completedTasks, 0);
        assert.equal(health.poolStats.timeouts, 0);

        // Execute an isolated rollout via verify_batch and verify poolStats.completedTasks increments
        const batchRes = await fetch(`${baseUrl}/v1/rollout/verify_batch`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            items: [{ envDir: BUCK_ENV_DIR, seed: 101, filePath: "checks/gold_pi_ff.mo" }],
          }),
        });
        assert.equal(batchRes.status, 200);
        const batchData = (await batchRes.json()) as { verdicts: Array<{ passed: boolean; reward: number }> };
        assert.equal(batchData.verdicts[0]!.passed, true);
        assert.equal(batchData.verdicts[0]!.reward, 1.0);

        const healthAfter = (await (await fetch(`${baseUrl}/health`)).json()) as {
          poolStats: { completedTasks: number };
        };
        assert.ok(healthAfter.poolStats.completedTasks >= 1);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });

  describe("General-purpose arbitrary Modelica RLVR verifier", () => {
    it("verifies a custom 1st-order RC decay/step Modelica env with STL and blocks constant-zero & algebraic-loop hacks", () => {
      const tmpDir = fs.mkdtempSync(path.join(HERE, ".tmp-rlvr-custom-modelica-"));
      try {
        const manifest = [
          "name: custom-rc-decay",
          'version: "1.0.0"',
          "languages:",
          "  - modelica",
          "main: RcDecay.mo",
          "rlvr:",
          '  schemaVersion: "1.0"',
          "  kind: ode-modeling",
          "  promptFile: prompt.md",
          "  editableFiles:",
          "    - RcDecay.mo",
          "  publicFiles:",
          "    - RcDecay.mo",
          "  hiddenFiles: []",
          "  procedural:",
          "    defaultSeed: 42",
          "    publicParams:",
          "      tau:",
          "        min: 0.4",
          "        max: 0.6",
          "        nominal: 0.5",
          "  rubric:",
          "    passThreshold: 0.85",
          "    gates:",
          "      - id: gate0_antihack",
          "        minTokenCount: 8",
          "        requiredSymbols:",
          "          - RcDecay",
          "          - v",
          "          - tau",
          "      - id: gate2_dynamic_simulation_stl",
          "        stopTime: 4.0",
          "        dt: 0.01",
          "        stlSpecs:",
          "          - signal: v",
          '            op: ">="',
          "            threshold: 0.95",
          "            kind: always",
          "            interval: [3.0, 4.0]",
          "          - signal: v",
          '            op: "<="',
          "            threshold: 1.05",
          "            kind: always",
          "            interval: [0.0, 4.0]",
        ].join("\n");

        fs.writeFileSync(path.join(tmpDir, "modelscript.yaml"), manifest, "utf-8");

        const validRc = [
          "model RcDecay",
          "  parameter Real tau = 0.5;",
          "  input Real u;",
          "  output Real v(start = 0.0);",
          "equation",
          "  der(v) = (u - v) / tau;",
          "end RcDecay;",
        ].join("\n");

        const constantZeroHack = [
          "model RcDecay",
          "  parameter Real tau = 0.5;",
          "  input Real u;",
          "  output Real v(start = 0.0);",
          "equation",
          "  v = 0;",
          "end RcDecay;",
        ].join("\n");

        const algebraicLoopHack = [
          "model RcDecay",
          "  parameter Real tau = 0.5;",
          "  input Real u;",
          "  output Real v(start = 0.0);",
          "  Real a;",
          "  Real b;",
          "equation",
          "  a = b + u;",
          "  b = a - 0.1;",
          "  der(v) = (a - v) / tau;",
          "end RcDecay;",
        ].join("\n");

        fs.writeFileSync(path.join(tmpDir, "RcDecay.mo"), validRc, "utf-8");

        const env = loadRlvrEnvironment(tmpDir);
        assert.equal(detectRlvrDialect(env), "modelica");

        const vOk = verifySubmission(env, 42, validRc);
        assert.equal(vOk.dialect, "modelica");
        assert.equal(vOk.passed, true);
        assert.equal(vOk.reward, 1.0);
        assert.equal(vOk.failedGate, null);
        assert.ok((vOk.rho ?? -1) > 0, `Expected positive STL robustness, got ${vOk.rho}`);

        const vZero = verifySubmission(env, 42, constantZeroHack);
        assert.equal(vZero.passed, false);
        assert.equal(vZero.reward, 0.0);
        assert.equal(vZero.failedGate, "gate0_parse_and_antihack");

        const vLoop = verifySubmission(env, 42, algebraicLoopHack);
        assert.equal(vLoop.passed, false);
        assert.equal(vLoop.reward, 0.0);
        assert.equal(vLoop.failedGate, "gate1_structural_blt");
        assert.ok(vLoop.diagnostics.some((d) => d.code === "M6012"));
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });
});
