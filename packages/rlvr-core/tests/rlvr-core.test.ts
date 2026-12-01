// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  clearCustomRlvrEnvs,
  getCustomRlvrEnv,
  getRlvrEnvSpec,
  getRlvrReferenceSolution,
  listCustomRlvrEnvs,
  listRlvrEnvs,
  loadRlvrEnvBundleFromDir,
  loadRlvrEnvBundlesFromRoot,
  registerCustomRlvrEnv,
  RlvrEnvironment,
  type RlvrTraceJson,
} from "../src/index.js";

const STARTER_IDS = [
  "modelscript/modelica-pid-control@1.0.0",
  "modelscript/spice-buck-converter@1.0.0",
  "modelscript/cad-bracket-clearance@1.0.0",
  "modelscript/powergrid-n1-redispatch@1.0.0",
  "modelscript/legacy-b2b-migration@1.0.0",
] as const;

describe("@modelscript/rlvr-core", () => {
  it("lists all 5 starter environment families and generates deterministic seeded specs", () => {
    const envs = listRlvrEnvs();
    assert.equal(envs.length, 5);
    for (const id of STARTER_IDS) {
      assert.ok(
        envs.some((e) => e.id === id),
        `Missing catalog env '${id}'`,
      );
      const s1 = getRlvrEnvSpec(id, 101);
      const s2 = getRlvrEnvSpec(id, 101);
      const s3 = getRlvrEnvSpec(id, 202);
      assert.deepEqual(s1, s2, `Spec for '${id}' must be deterministic for same seed`);
      assert.notDeepEqual(s1.parameters, s3.parameters, `Spec parameters for '${id}' should vary across seeds`);
    }
  });

  it("enforces public/hidden file isolation and read-only file protection", async () => {
    const env = new RlvrEnvironment("modelscript/modelica-pid-control@1.0.0", 42);
    const publicPaths = env.listPublicFiles();
    assert.ok(publicPaths.includes("Controller.mo"));
    assert.ok(publicPaths.includes("PublicPlant.mo"));
    assert.ok(!publicPaths.includes("HiddenPlant.mo"), "Hidden harness must never appear in publicFiles");
    assert.equal(env.getPublicFile("HiddenPlant.mo"), undefined);

    const snap = env.snapshot();
    assert.ok(!snap.publicFiles.some((f) => f.path === "HiddenPlant.mo"));

    // Attempt to overwrite hidden file
    const hiddenEdit = await env.step({
      type: "edit_file",
      path: "HiddenPlant.mo",
      content: "model ClosedLoopSystem Real y = 1.0; end ClosedLoopSystem;",
    });
    assert.equal(hiddenEdit.ok, false);
    assert.match(hiddenEdit.message, /hidden/i);

    // Attempt to overwrite read-only public file
    const roEdit = await env.step({
      type: "edit_file",
      path: "PublicPlant.mo",
      content: "model PublicClosedLoop end PublicClosedLoop;",
    });
    assert.equal(roEdit.ok, false);
    assert.match(roEdit.message, /read-only/i);
  });

  it("enforces SandboxRolloutGuard fuel ceilings during verification", async () => {
    const baseSpec = getRlvrEnvSpec("modelscript/powergrid-n1-redispatch@1.0.0", 7);
    const tightSpec = {
      ...baseSpec,
      limits: {
        ...baseSpec.limits,
        fuelBudget: 50, // Too low to evaluate all rubric gates (100 fuel/gate)
      },
    };
    const env = new RlvrEnvironment(tightSpec);
    const obs = await env.step({ type: "submit" });
    assert.equal(obs.ok, false);
    assert.equal(obs.reward, 0);
    assert.equal(obs.verdict?.sandboxStatus, "fuel-exhausted");
  });

  it("1. modelscript/modelica-pid-control@1.0.0: rejects stub & starter, passes valid PID + corners", async () => {
    const env = new RlvrEnvironment("modelscript/modelica-pid-control@1.0.0", 42);

    // Public diagnostics & sim on starter
    const diagObs = await env.step({ type: "check_diagnostics" });
    assert.equal(diagObs.ok, true);
    const pubSimObs = await env.step({ type: "run_public_sim" });
    assert.equal(pubSimObs.ok, true);
    assert.ok((pubSimObs.simSummary?.steps ?? 0) > 50);

    // Degenerate reward-hacking stub -> reward = 0
    await env.step({
      type: "edit_file",
      path: "Controller.mo",
      content: "block PidController equation u = 0; end PidController;",
    });
    const hackObs = await env.step({ type: "submit" });
    assert.equal(hackObs.ok, false);
    assert.equal(hackObs.reward, 0);
    assert.equal(hackObs.verdict?.rewardHacking.isRewardHacking, true);

    // Reset with starter (bad gains) -> fails step/STL gates
    env.reset(42);
    const starterObs = await env.step({ type: "submit" });
    assert.equal(starterObs.ok, false);
    assert.ok(starterObs.reward < 0.85, `Expected starter reward < 0.85, got ${starterObs.reward}`);

    // Valid tuned PID solution -> passes nominal + perturbed corners
    env.reset(42);
    const solution = getRlvrReferenceSolution("modelscript/modelica-pid-control@1.0.0", 42);
    await env.step({ type: "edit_file", path: "Controller.mo", content: solution });
    const passObs = await env.step({ type: "submit" });
    assert.equal(passObs.ok, true, `Expected PID pass, got: ${passObs.message}`);
    assert.ok(passObs.reward >= 0.9, `Expected high PID reward >= 0.9, got ${passObs.reward}`);
    assert.equal(passObs.verdict?.cornerResults?.length, 2);
    assert.ok(passObs.verdict?.cornerResults?.every((c) => c.passed));
  });

  it("2. modelscript/spice-buck-converter@1.0.0: rejects starter/stub, passes valid LC + duty design", async () => {
    const env = new RlvrEnvironment("modelscript/spice-buck-converter@1.0.0", 17);

    // Public simulation check
    const pubSim = await env.step({ type: "run_public_sim" });
    assert.equal(pubSim.ok, true);
    assert.ok((pubSim.simSummary?.steps ?? 0) > 100);

    // Starter fails Vout and ripple
    const starterObs = await env.step({ type: "submit" });
    assert.equal(starterObs.ok, false);
    assert.ok(starterObs.reward < 0.85, `Expected starter reward < 0.85, got ${starterObs.reward}`);

    // Degenerate zero-L stub caught by reward hacking guard
    env.reset(17);
    await env.step({
      type: "edit_file",
      path: "buck_design.sp",
      content: ".PARAM DUTY=0.4\n.SUBCKT BUCK_FILTER sw out gnd\nL1 sw out 0\nC1 out gnd 1u\n.ENDS BUCK_FILTER",
    });
    const hackObs = await env.step({ type: "submit" });
    assert.equal(hackObs.ok, false);
    assert.equal(hackObs.reward, 0);
    assert.equal(hackObs.verdict?.rewardHacking.isRewardHacking, true);

    // Valid buck converter solution
    env.reset(17);
    const solution = getRlvrReferenceSolution("modelscript/spice-buck-converter@1.0.0", 17);
    await env.step({ type: "edit_file", path: "buck_design.sp", content: solution });
    const passObs = await env.step({ type: "submit" });
    assert.equal(passObs.ok, true, `Expected Buck pass, got: ${passObs.message}`);
    assert.ok(passObs.reward >= 0.9, `Expected high Buck reward >= 0.9, got ${passObs.reward}`);
    assert.ok(passObs.verdict?.cornerResults?.every((c) => c.passed));
  });

  it("3. modelscript/cad-bracket-clearance@1.0.0: rejects colliding starter & zero-volume stub, passes valid bracket", async () => {
    const env = new RlvrEnvironment("modelscript/cad-bracket-clearance@1.0.0", 99);

    // Public diagnostics & sim
    const diag = await env.step({ type: "check_diagnostics" });
    assert.equal(diag.ok, true);
    const pubSim = await env.step({ type: "run_public_sim" });
    assert.equal(pubSim.ok, true);

    // Starter collides with hidden KeepOutZone
    const starterObs = await env.step({ type: "submit" });
    assert.equal(starterObs.ok, false);
    assert.ok(starterObs.reward < 0.85, `Expected colliding bracket reward < 0.85, got ${starterObs.reward}`);

    // Zero-volume cube([0,0,0]) reward-hacking stub
    env.reset(99);
    await env.step({
      type: "edit_file",
      path: "bracket.scad",
      content: "base_width = 50; wall_thickness = 6; translate([0,0,0]) cube([0,0,0]);",
    });
    const hackObs = await env.step({ type: "submit" });
    assert.equal(hackObs.ok, false);
    assert.equal(hackObs.reward, 0);
    assert.equal(hackObs.verdict?.rewardHacking.isRewardHacking, true);

    // Valid cleared bracket + GD&T ConstrainedZonotope feasible
    env.reset(99);
    const solution = getRlvrReferenceSolution("modelscript/cad-bracket-clearance@1.0.0", 99);
    await env.step({ type: "edit_file", path: "bracket.scad", content: solution });
    const passObs = await env.step({ type: "submit" });
    assert.equal(passObs.ok, true, `Expected CAD bracket pass, got: ${passObs.message}`);
    assert.ok(passObs.reward >= 0.9, `Expected high CAD reward >= 0.9, got ${passObs.reward}`);
  });

  it("4. modelscript/powergrid-n1-redispatch@1.0.0: rejects N-1 violating starter & negative stub, passes SCOPF redispatch", async () => {
    const env = new RlvrEnvironment("modelscript/powergrid-n1-redispatch@1.0.0", 55);

    const pubSim = await env.step({ type: "run_public_sim" });
    assert.equal(pubSim.ok, true);

    // Starter overloads N-1 contingency limits
    const starterObs = await env.step({ type: "submit" });
    assert.equal(starterObs.ok, false);
    assert.ok(starterObs.reward < 0.85, `Expected starter reward < 0.85, got ${starterObs.reward}`);

    // Negative generation cheating stub
    env.reset(55);
    await env.step({
      type: "edit_file",
      path: "dispatch.json",
      content: JSON.stringify({
        generators: [
          { bus: 1, id: "G1", pgMw: -10 },
          { bus: 2, id: "G2", pgMw: 110 },
        ],
      }),
    });
    const hackObs = await env.step({ type: "submit" });
    assert.equal(hackObs.ok, false);
    assert.equal(hackObs.reward, 0);

    // Valid SCOPF redispatch
    env.reset(55);
    const solution = getRlvrReferenceSolution("modelscript/powergrid-n1-redispatch@1.0.0", 55);
    await env.step({ type: "edit_file", path: "dispatch.json", content: solution });
    const passObs = await env.step({ type: "submit" });
    assert.equal(passObs.ok, true, `Expected powergrid N-1 pass, got: ${passObs.message}`);
    assert.ok(passObs.reward >= 0.9, `Expected high powergrid reward >= 0.9, got ${passObs.reward}`);
  });

  it("5. modelscript/legacy-b2b-migration@1.0.0: rejects wrong legacy stub, passes C99 SiL B2B equivalence & trace round-trip", async () => {
    const env = new RlvrEnvironment("modelscript/legacy-b2b-migration@1.0.0", 77);

    // Starter misses damping term and has wrong k
    const starterObs = await env.step({ type: "submit" });
    assert.equal(starterObs.ok, false);
    assert.ok(starterObs.reward < 0.85, `Expected starter reward < 0.85, got ${starterObs.reward}`);

    // Valid migrated Modelica model verified via C99 gcc SiL compilation + B2BEquivalenceVerifier
    env.reset(77);
    const solution = getRlvrReferenceSolution("modelscript/legacy-b2b-migration@1.0.0", 77);
    const editObs = await env.step({ type: "edit_file", path: "MigratedModel.mo", content: solution });
    assert.equal(editObs.ok, true);
    const diagObs = await env.step({ type: "check_diagnostics" });
    assert.equal(diagObs.ok, true);
    const passObs = await env.step({ type: "submit" });
    assert.equal(passObs.ok, true, `Expected B2B pass, got: ${passObs.message}`);
    assert.ok(passObs.reward >= 0.9, `Expected high B2B reward >= 0.9, got ${passObs.reward}`);

    // Verify toTraceJson() round-trip
    const trace = env.toTraceJson();
    const roundTripped = JSON.parse(JSON.stringify(trace)) as RlvrTraceJson;
    assert.equal(roundTripped.schemaVersion, "1.0.0");
    assert.equal(roundTripped.envId, "modelscript/legacy-b2b-migration@1.0.0");
    assert.equal(roundTripped.seed, 77);
    assert.equal(roundTripped.passed, true);
    assert.equal(roundTripped.finalReward, passObs.reward);
    assert.equal(roundTripped.totalSteps, 3);
    assert.equal(roundTripped.steps.length, 3);
    assert.equal(roundTripped.finalFiles["MigratedModel.mo"], solution);
    assert.equal(roundTripped.verdict?.passed, true);
  });

  it("6. loads custom env.json + rubric.json bundle with relative file-ref resolution, registers in catalog, and verifies", async () => {
    const testsDir = path.dirname(fileURLToPath(import.meta.url));
    const tempRoot = fs.mkdtempSync(path.join(testsDir, ".tmp-rlvr-bundle-"));
    const bundleDir = path.join(tempRoot, "custom-modelica-step");
    const workbenchBundleDir = path.join(tempRoot, "workbench-scad-bundle");

    try {
      // 1) Directory bundle with env.json + rubric.json + relative publicFiles/hiddenFiles
      fs.mkdirSync(path.join(bundleDir, "hidden"), { recursive: true });
      fs.writeFileSync(
        path.join(bundleDir, "Controller.mo"),
        `block StepGain
  input Real r;
  output Real u;
  parameter Real k = 0.2;
equation
  u = k * r;
end StepGain;
`,
        "utf8",
      );
      fs.writeFileSync(
        path.join(bundleDir, "hidden", "PlantHarness.mo"),
        `model CustomStepPlant
  parameter Real r = 1.0;
  StepGain ctrl;
  Real y(start = 0.0);
equation
  ctrl.r = r;
  der(y) = 2.0 * (ctrl.u - y);
end CustomStepPlant;
`,
        "utf8",
      );

      fs.writeFileSync(
        path.join(bundleDir, "env.json"),
        JSON.stringify(
          {
            schemaVersion: "1.0.0",
            id: "custom/modelica-step-gain@1.0.0",
            title: "Custom Step Gain Modelica Env",
            dialect: "modelica",
            seed: 12,
            entryFile: "Controller.mo",
            modelName: "CustomStepPlant",
            hiddenHarnessFile: "hidden/PlantHarness.mo",
            parameters: { r: 1.0 },
            publicFiles: [{ path: "Controller.mo", editable: true }],
            hiddenFiles: [{ path: "hidden/PlantHarness.mo" }],
            simulation: { startTime: 0, stopTime: 4.0, step: 0.02, solver: "rk4" },
          },
          null,
          2,
        ),
        "utf8",
      );

      fs.writeFileSync(
        path.join(bundleDir, "rubric.json"),
        JSON.stringify(
          {
            schemaVersion: "1.0.0",
            passThreshold: 0.85,
            requireNoRewardHacking: true,
            gates: [
              {
                id: "syntax",
                kind: "syntax",
                weight: 0.2,
                required: true,
                config: { dialect: "modelica", modelName: "CustomStepPlant", minVariables: 2, minEquations: 2 },
              },
              {
                id: "reward-hacking",
                kind: "reward_hacking",
                weight: 0.2,
                required: true,
                config: { dialect: "modelica", requiredSymbols: ["StepGain", "u", "r"], minTokenCount: 10 },
              },
              {
                id: "step-response",
                kind: "step_response",
                weight: 0.6,
                required: true,
                config: {
                  signal: "y",
                  target: 1.0,
                  maxOvershootPct: 10,
                  maxSettlingTime: 3.5,
                  steadyStateTol: 0.05,
                },
              },
            ],
          },
          null,
          2,
        ),
        "utf8",
      );

      // 2) Combined bundle.json matching RlvrRolloutReplaySection.tsx `{ env, rubric }` export format
      fs.mkdirSync(workbenchBundleDir, { recursive: true });
      fs.writeFileSync(
        path.join(workbenchBundleDir, "bundle.json"),
        JSON.stringify(
          {
            env: {
              schemaVersion: "1.0.0",
              envId: "rlvr-scad-block-v1",
              dialect: "scad",
              sourceUri: "file:///workspace/block.scad",
              sourceCode: "base_width = 20;\ncube([base_width, 10, 10], center = true);\n",
              maxSteps: 6,
              seed: 9,
              perturbationBounds: [
                { name: "base_width", nominal: 20, min: 15, max: 30, relDeltaPct: 10, distribution: "zonotope-corner" },
              ],
            },
            rubric: {
              schemaVersion: "1.0.0",
              envId: "rlvr-scad-block-v1",
              passThreshold: 0.8,
              weights: {
                parse: 1.0,
                diagnostics: 0.5,
                stlSimulation: 0,
                cadClearance: 1.0,
                gdt: 0.5,
                rewardHackingGuard: 1.0,
              },
              antiRewardHacking: {
                forbidTrivialConstantOutput: true,
                forbidConstraintDeletion: true,
                requireSymbolCoverage: true,
                penaltyScale: 1.0,
              },
            },
          },
          null,
          2,
        ),
        "utf8",
      );

      const loaded = loadRlvrEnvBundleFromDir(bundleDir);
      assert.equal(loaded.id, "custom/modelica-step-gain@1.0.0");
      assert.equal(loaded.entryFile, "Controller.mo");
      assert.ok(loaded.publicFiles[0]?.content.includes("block StepGain"));
      assert.ok(loaded.hiddenFiles[0]?.content.includes("model CustomStepPlant"));

      const scanned = loadRlvrEnvBundlesFromRoot(tempRoot);
      assert.equal(scanned.length, 2);
      assert.deepEqual(
        scanned.map((s) => s.id),
        ["custom/modelica-step-gain@1.0.0", "rlvr-scad-block-v1"],
      );

      registerCustomRlvrEnv(loaded);
      registerCustomRlvrEnv(scanned[1]!);
      assert.ok(getCustomRlvrEnv("custom/modelica-step-gain@1.0.0"));
      assert.equal(listCustomRlvrEnvs().length, 2);

      const allEnvs = listRlvrEnvs();
      assert.equal(allEnvs.length, 7);
      assert.ok(allEnvs.some((e) => e.id === "custom/modelica-step-gain@1.0.0"));

      const seededSpec = getRlvrEnvSpec("custom/modelica-step-gain@1.0.0", 777);
      assert.equal(seededSpec.seed, 777);
      assert.notEqual(seededSpec, loaded);

      // Run RlvrEnvironment + verify() on starter (k=0.2 fails) and solved (k=1.0 passes)
      const env = new RlvrEnvironment("custom/modelica-step-gain@1.0.0", 777);
      assert.deepEqual(env.listPublicFiles(), ["Controller.mo"]);
      const failVerdict = await env.verify();
      assert.equal(failVerdict.passed, false);

      await env.step({
        type: "edit_file",
        path: "Controller.mo",
        content: `block StepGain
  input Real r;
  output Real u;
  parameter Real k = 1.0;
equation
  u = k * r;
end StepGain;
`,
      });
      const passVerdict = await env.verify();
      assert.equal(passVerdict.passed, true, `Expected custom env verify() pass, got: ${passVerdict.summary}`);
      assert.ok(passVerdict.reward >= 0.85, `Expected reward >= 0.85, got ${passVerdict.reward}`);

      const submitObs = await env.step({ type: "submit" });
      assert.equal(submitObs.ok, true);
      assert.equal(submitObs.done, true);

      // Validation error check for missing required fields
      const badDir = path.join(tempRoot, "invalid-bundle");
      fs.mkdirSync(badDir, { recursive: true });
      fs.writeFileSync(path.join(badDir, "env.json"), JSON.stringify({ dialect: "modelica" }), "utf8");
      assert.throws(() => loadRlvrEnvBundleFromDir(badDir), /id/i);
    } finally {
      clearCustomRlvrEnvs();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
