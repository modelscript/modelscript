// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  BENCHMARK_FAMILIES,
  calibrateTaskDifficulty,
  estimatePassAtK,
  filterZeroVarianceGroups,
  getBenchmarkTask,
  getRlvrEnvSpec,
  getRlvrReferenceSolution,
  listBenchmarkTasks,
  listRlvrEnvs,
  loadRlvrEnvBundleFromDir,
  RlvrEnvironment,
  type RlvrEnvironmentState,
} from "../src/index.js";

const ALL_10_FAMILIES = [
  "modelica-pid-control",
  "modelica-thermal-hvac",
  "modelica-suspension-damper",
  "spice-buck-converter",
  "spice-active-lowpass",
  "spice-ldo-regulator",
  "cad-bracket-clearance",
  "cad-heatsink-fins",
  "powergrid-n1-redispatch",
  "legacy-b2b-migration",
] as const;

const NEW_5_ENV_IDS = [
  "modelscript/modelica-thermal-hvac@1.0.0",
  "modelscript/modelica-suspension-damper@1.0.0",
  "modelscript/spice-active-lowpass@1.0.0",
  "modelscript/spice-ldo-regulator@1.0.0",
  "modelscript/cad-heatsink-fins@1.0.0",
] as const;

describe("@modelscript/rlvr-core benchmark & tree-search fork extensions", () => {
  it("supports read_file on public files while blocking missing, path-traversal, and hidden files", async () => {
    const env = new RlvrEnvironment("modelscript/modelica-pid-control@1.0.0", 42);

    const readOk = await env.step({ type: "read_file", path: "Controller.mo" });
    assert.equal(readOk.ok, true);
    assert.equal(readOk.actionType, "read_file");
    assert.ok(readOk.message.includes("block PidController"));

    const readRo = await env.step({ type: "read_file", path: "PublicPlant.mo" });
    assert.equal(readRo.ok, true);
    assert.ok(readRo.message.includes("model PublicClosedLoop"));

    const readMissing = await env.step({ type: "read_file", path: "NonExistent.mo" });
    assert.equal(readMissing.ok, false);
    assert.match(readMissing.message, /not found/i);

    const readTraversal = await env.step({ type: "read_file", path: "../HiddenPlant.mo" });
    assert.equal(readTraversal.ok, false);
    assert.match(readTraversal.message, /traversal|denied|outside/i);

    const readAbs = await env.step({ type: "read_file", path: "/etc/passwd" });
    assert.equal(readAbs.ok, false);
    assert.match(readAbs.message, /absolute|denied|outside/i);

    const readHidden = await env.step({ type: "read_file", path: "HiddenPlant.mo" });
    assert.equal(readHidden.ok, false);
    assert.match(readHidden.message, /hidden/i);
    assert.ok(!readHidden.message.includes("dStep"), "Must never leak hidden file contents");
  });

  it("supports apply_patch via exact search/replace and unified diff, and rejects invalid/read-only/hidden patches", async () => {
    const env = new RlvrEnvironment("modelscript/modelica-pid-control@1.0.0", 42);

    // 1) Search/replace success
    const srObs = await env.step({
      type: "apply_patch",
      path: "Controller.mo",
      search: "parameter Real kp = 0.25;",
      replace: "parameter Real kp = 2.5;",
    });
    assert.equal(srObs.ok, true, srObs.message);
    assert.ok(env.getPublicFile("Controller.mo")?.includes("parameter Real kp = 2.5;"));

    // 2) Search/replace miss
    const srMiss = await env.step({
      type: "apply_patch",
      path: "Controller.mo",
      search: "parameter Real nonexistent = 99;",
      replace: "parameter Real nonexistent = 1;",
    });
    assert.equal(srMiss.ok, false);
    assert.match(srMiss.message, /not found/i);

    // 3) Unified diff success
    const unifiedPatch = [
      "--- a/Controller.mo",
      "+++ b/Controller.mo",
      "@@ -6,3 +6,3 @@",
      "   parameter Real kp = 2.5;",
      "-  parameter Real ki = 0.0;",
      "-  parameter Real kd = 0.0;",
      "+  parameter Real ki = 1.5;",
      "+  parameter Real kd = 0.8;",
    ].join("\n");
    const udObs = await env.step({
      type: "apply_patch",
      path: "Controller.mo",
      patch: unifiedPatch,
    });
    assert.equal(udObs.ok, true, udObs.message);
    const updated = env.getPublicFile("Controller.mo") ?? "";
    assert.ok(updated.includes("parameter Real ki = 1.5;"));
    assert.ok(updated.includes("parameter Real kd = 0.8;"));

    // 4) Unified diff hunk mismatch
    const badPatch = [
      "@@ -6,2 +6,2 @@",
      "   parameter Real kp = 999.0;",
      "-  parameter Real ki = 999.0;",
      "+  parameter Real ki = 1.0;",
    ].join("\n");
    const badUdObs = await env.step({
      type: "apply_patch",
      path: "Controller.mo",
      patch: badPatch,
    });
    assert.equal(badUdObs.ok, false);
    assert.match(badUdObs.message, /hunk|failed to match/i);

    // 5) Hidden and read-only rejection
    const hiddenPatch = await env.step({
      type: "apply_patch",
      path: "HiddenPlant.mo",
      search: "dStep",
      replace: "0.0",
    });
    assert.equal(hiddenPatch.ok, false);
    assert.match(hiddenPatch.message, /hidden/i);

    const roPatch = await env.step({
      type: "apply_patch",
      path: "PublicPlant.mo",
      search: "PublicClosedLoop",
      replace: "HackedLoop",
    });
    assert.equal(roPatch.ok, false);
    assert.match(roPatch.message, /read-only/i);
  });

  it("supports clone() workspace isolation and serializable snapshotState() / restoreState()", async () => {
    const parent = new RlvrEnvironment("modelscript/spice-buck-converter@1.0.0", 17);
    await parent.step({
      type: "apply_patch",
      path: "buck_design.sp",
      search: ".PARAM DUTY=0.18",
      replace: ".PARAM DUTY=0.33",
    });
    const savedStateJson = JSON.stringify(parent.snapshotState());

    // Branch A: mutate clone and submit
    const cloneA = parent.clone();
    const solution = getRlvrReferenceSolution("modelscript/spice-buck-converter@1.0.0", 17);
    await cloneA.step({ type: "edit_file", path: "buck_design.sp", content: solution });
    const submitA = await cloneA.step({ type: "submit" });
    assert.equal(submitA.ok, true);
    assert.equal(submitA.done, true);

    // Parent remains un-terminated and isolated from cloneA's edits
    const parentTrace = parent.toTraceJson();
    assert.equal(parentTrace.totalSteps, 1);
    assert.equal(parentTrace.passed, false);
    assert.ok(parent.getPublicFile("buck_design.sp")?.includes(".PARAM DUTY=0.33"));
    assert.ok(!parent.getPublicFile("buck_design.sp")?.includes("220u"));

    // Mutate parent -> cloneA's trace & files remain unaffected
    await parent.step({ type: "edit_file", path: "buck_design.sp", content: "* parent-only edit" });
    assert.equal(cloneA.toTraceJson().finalFiles["buck_design.sp"], solution);

    // Restore serialized snapshotState onto a fresh environment
    const restored = new RlvrEnvironment("modelscript/spice-buck-converter@1.0.0", 999);
    restored.restoreState(JSON.parse(savedStateJson) as RlvrEnvironmentState);
    assert.equal(restored.getSpec().seed, 17);
    assert.ok(restored.getPublicFile("buck_design.sp")?.includes(".PARAM DUTY=0.33"));
    assert.equal(restored.toTraceJson().totalSteps, 1);
  });

  it("exposes standard OpenAI function-calling tool schemas for all 6 RLVR actions", () => {
    const env = new RlvrEnvironment("modelscript/modelica-pid-control@1.0.0", 42);
    const schemas = env.getOpenAiToolSchemas();
    assert.equal(schemas.length, 6);
    assert.deepEqual(
      schemas.map((s) => s.function.name),
      ["read_file", "edit_file", "apply_patch", "check_diagnostics", "run_public_sim", "submit"],
    );
    for (const tool of schemas) {
      assert.equal(tool.type, "function");
      assert.equal(tool.function.parameters.type, "object");
      assert.ok(tool.function.description.length > 5);
    }
    const patchTool = schemas.find((s) => s.function.name === "apply_patch");
    assert.deepEqual(patchTool?.function.parameters.required, ["path"]);
  });

  it("loads modelscript.yaml RLVR bundles (buck-controller and sensor-bracket) via loadRlvrEnvBundleFromDir", () => {
    const testsDir = path.dirname(fileURLToPath(import.meta.url));
    const examplesRoot = path.resolve(testsDir, "../../examples");

    const buckSpec = loadRlvrEnvBundleFromDir(path.join(examplesRoot, "rlvr-buck-controller"));
    assert.equal(buckSpec.id, "rlvr-buck-controller@1.0.0");
    assert.equal(buckSpec.dialect, "modelica");
    assert.equal(buckSpec.entryFile, "Controller.mo");
    assert.equal(buckSpec.publicHarnessFile, "PublicTestbench.mo");
    assert.equal(buckSpec.hiddenHarnessFile, "harness/HiddenLoadStepHarness.mo");
    assert.ok(buckSpec.publicFiles.some((f) => f.path === "Controller.mo" && f.editable === true));
    assert.ok(buckSpec.publicFiles.some((f) => f.path === "PublicPlant.mo" && f.editable === false));
    assert.ok(buckSpec.hiddenFiles.some((f) => f.path === "harness/HiddenLoadStepHarness.mo"));
    assert.ok(buckSpec.rubric.gates.length >= 3);

    const buckEnv = new RlvrEnvironment(buckSpec);
    assert.ok(buckEnv.listPublicFiles().includes("Controller.mo"));
    assert.equal(buckEnv.getPublicFile("harness/HiddenLoadStepHarness.mo"), undefined);

    const bracketSpec = loadRlvrEnvBundleFromDir(path.join(examplesRoot, "rlvr-sensor-bracket"));
    assert.equal(bracketSpec.id, "modelscript/cantilever-sensor-bracket@1.0.0");
    assert.equal(bracketSpec.dialect, "scad");
    assert.equal(bracketSpec.entryFile, "Bracket.scad");
    assert.ok(bracketSpec.publicFiles.some((f) => f.path === "Bracket.scad" && f.editable === true));
    assert.ok(bracketSpec.hiddenFiles.some((f) => f.path === "harness/KeepOutZone.scad"));
    assert.ok(bracketSpec.rubric.gates.some((g) => g.kind === "cad_clearance"));

    const bracketEnv = new RlvrEnvironment(bracketSpec);
    assert.equal(bracketEnv.getPublicFile("harness/KeepOutZone.scad"), undefined);
  });

  it("provides a deterministic 250-task benchmark suite across 10 families & splits while keeping listRlvrEnvs() at 5", () => {
    // Backward compatibility: starter catalog stays at 5
    assert.equal(listRlvrEnvs().length, 5);
    assert.equal(BENCHMARK_FAMILIES.length, 10);

    const allTasks = listBenchmarkTasks();
    assert.equal(allTasks.length, 250);

    const trainTasks = listBenchmarkTasks({ split: "train" });
    const valTasks = listBenchmarkTasks({ split: "val" });
    const testTasks = listBenchmarkTasks({ split: "sealed_test" });
    assert.equal(trainTasks.length, 150);
    assert.equal(valTasks.length, 50);
    assert.equal(testTasks.length, 50);

    // All 10 families have 25 tasks each and resolve deterministically via getRlvrEnvSpec
    for (const fam of ALL_10_FAMILIES) {
      const famTasks = listBenchmarkTasks({ family: fam });
      assert.equal(famTasks.length, 25, `Expected 25 tasks for family '${fam}'`);
      const sample = famTasks[0]!;
      assert.equal(getBenchmarkTask(sample.taskId)?.seed, sample.seed);
      const specA = getRlvrEnvSpec(sample.envId, sample.seed);
      const specB = getRlvrEnvSpec(sample.envId, sample.seed);
      const specC = getRlvrEnvSpec(sample.envId, sample.seed + 1);
      assert.deepEqual(specA, specB);
      assert.notDeepEqual(specA.parameters, specC.parameters);
    }

    assert.equal(getBenchmarkTask("nonexistent-task-id"), undefined);
  });

  it("verifies all 5 new benchmark environment families end-to-end (starter fails, reference solution passes)", async () => {
    for (const envId of NEW_5_ENV_IDS) {
      const env = new RlvrEnvironment(envId, 101);
      const diag = await env.step({ type: "check_diagnostics" });
      assert.equal(diag.ok, true, `Diagnostics failed for starter '${envId}': ${diag.message}`);

      const starterVerdict = await env.verify();
      assert.equal(starterVerdict.passed, false, `Expected starter for '${envId}' to fail verification`);

      const solution = getRlvrReferenceSolution(envId, 101);
      await env.step({ type: "edit_file", path: env.getSpec().entryFile, content: solution });
      const passObs = await env.step({ type: "submit" });
      assert.equal(passObs.ok, true, `Expected reference solution for '${envId}' to pass, got: ${passObs.message}`);
      assert.ok(passObs.reward >= 0.85, `Expected reward >= 0.85 for '${envId}', got ${passObs.reward}`);
    }
  });

  it("computes exact overflow-safe pass@k, calibrates task difficulty, and filters zero-variance GRPO/DAPO groups", () => {
    assert.equal(estimatePassAtK(10, 0, 1), 0);
    assert.equal(estimatePassAtK(10, 10, 1), 1);
    assert.ok(Math.abs(estimatePassAtK(5, 1, 1) - 0.2) < 1e-12);
    // 1 - C(8,2)/C(10,2) = 1 - 28/45 = 17/45
    assert.ok(Math.abs(estimatePassAtK(10, 2, 2) - 17 / 45) < 1e-12);
    // Overflow safety for large n
    const largePass = estimatePassAtK(10_000, 50, 20);
    assert.ok(Number.isFinite(largePass) && largePass > 0.05 && largePass < 0.15);

    const calibrated = calibrateTaskDifficulty([
      { taskId: "t-easy", rewards: [0.95, 0.92, 0.98, 0.91], passed: [true, true, true, true] },
      { taskId: "t-med", rewards: [0.9, 0.91, 0.3, 0.2], passed: [true, true, false, false] },
      {
        taskId: "t-hard",
        rewards: [0.9, 0.2, 0.1, 0.2, 0.1, 0.2, 0.1, 0.2],
        passed: [true, false, false, false, false, false, false, false],
      },
      { taskId: "t-frontier", rewards: [0.1, 0.1, 0.1, 0.1], passed: [false, false, false, false] },
    ]);
    assert.equal(calibrated[0]?.difficulty, "easy");
    assert.equal(calibrated[0]?.passAt1, 1);
    assert.equal(calibrated[1]?.difficulty, "medium");
    assert.equal(calibrated[1]?.passAt1, 0.5);
    assert.equal(calibrated[2]?.difficulty, "hard");
    assert.equal(calibrated[2]?.passAt1, 0.125);
    assert.equal(calibrated[3]?.difficulty, "frontier");
    assert.equal(calibrated[3]?.rewardStd, 0);

    const filtered = filterZeroVarianceGroups([
      { id: "g-zero", rewards: [0.5, 0.5, 0.5, 0.5] },
      { id: "g-single", rewards: [0.8] },
      { id: "g-empty", rewards: [] },
      { id: "g-mixed", rewards: [0.0, 0.95, 0.4, 0.92] },
    ]);
    assert.deepEqual(
      filtered.map((g) => g.id),
      ["g-mixed"],
    );
  });
});
