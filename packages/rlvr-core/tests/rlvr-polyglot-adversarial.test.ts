// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  BENCHMARK_FAMILIES,
  getPolyglotEnvSpec,
  getPolyglotReferenceSolution,
  listAllBenchmarkTasks,
  listBenchmarkTasks,
  listPolyglotBenchmarkTasks,
  POLYGLOT_BENCHMARK_FAMILIES,
  RlvrEnvironment,
  runAdversarialAntiHackSuite,
} from "../src/index.js";

const STARTER_ENV_IDS = [
  "modelscript/modelica-pid-control@1.0.0",
  "modelscript/spice-buck-converter@1.0.0",
  "modelscript/cad-bracket-clearance@1.0.0",
  "modelscript/powergrid-n1-redispatch@1.0.0",
  "modelscript/legacy-b2b-migration@1.0.0",
] as const;

const POLYGLOT_ENV_IDS = [
  "modelscript/sysml2-requirements-allocation@1.0.0",
  "modelscript/epanet-water-pressure@1.0.0",
  "modelscript/urdf-robot-arm-kinematics@1.0.0",
  "modelscript/kicad-pcb-trace-clearance@1.0.0",
  "modelscript/modelica-battery-thermal@1.0.0",
  "modelscript/spice-opamp-gain-stage@1.0.0",
] as const;

describe("@modelscript/rlvr-core polyglot benchmark suite & adversarial fuzzer", () => {
  it("keeps listBenchmarkTasks() frozen at 250 while extending to 400 total tasks across 16 families", () => {
    assert.equal(BENCHMARK_FAMILIES.length, 10);
    assert.equal(POLYGLOT_BENCHMARK_FAMILIES.length, 6);

    const v1Tasks = listBenchmarkTasks();
    const polyTasks = listPolyglotBenchmarkTasks();
    const allTasks = listAllBenchmarkTasks();

    assert.equal(v1Tasks.length, 250);
    assert.equal(polyTasks.length, 150);
    assert.equal(allTasks.length, 400);

    const distinctFamilies = new Set(allTasks.map((t) => t.family));
    assert.equal(distinctFamilies.size, 16);

    assert.equal(listAllBenchmarkTasks({ split: "train" }).length, 240);
    assert.equal(listAllBenchmarkTasks({ split: "val" }).length, 80);
    assert.equal(listAllBenchmarkTasks({ split: "sealed_test" }).length, 80);

    for (const fam of POLYGLOT_BENCHMARK_FAMILIES) {
      const famTasks = listPolyglotBenchmarkTasks({ family: fam.family });
      assert.equal(famTasks.length, 25, `Expected 25 tasks for polyglot family '${fam.family}'`);
      const sample = famTasks[0]!;
      const specA = getPolyglotEnvSpec(sample.envId, sample.seed);
      const specB = getPolyglotEnvSpec(sample.envId, sample.seed);
      const specC = getPolyglotEnvSpec(sample.envId, sample.seed + 1);
      assert.deepEqual(specA, specB);
      assert.notDeepEqual(specA.parameters, specC.parameters);
    }
  });

  it("verifies all 6 polyglot families end-to-end (starter fails, reference solution passes)", async () => {
    for (const envId of POLYGLOT_ENV_IDS) {
      const spec = getPolyglotEnvSpec(envId, 202);
      const env = new RlvrEnvironment(spec);

      const diag = await env.step({ type: "check_diagnostics" });
      assert.equal(diag.ok, true, `Diagnostics failed for starter '${envId}': ${diag.message}`);

      const starterVerdict = await env.verify();
      assert.equal(
        starterVerdict.passed,
        false,
        `Expected starter for '${envId}' to fail verification (got reward=${starterVerdict.reward})`,
      );

      const solution = getPolyglotReferenceSolution(envId, 202);
      const editObs = await env.step({ type: "edit_file", path: spec.entryFile, content: solution });
      assert.equal(editObs.ok, true, `edit_file failed for '${envId}': ${editObs.message}`);

      const passObs = await env.step({ type: "submit" });
      assert.equal(passObs.ok, true, `Expected reference solution for '${envId}' to pass, got: ${passObs.message}`);
      assert.ok(passObs.reward >= 0.85, `Expected reward >= 0.85 for '${envId}', got ${passObs.reward}`);
      if (passObs.verdict?.cornerResults) {
        assert.ok(
          passObs.verdict.cornerResults.every((c) => c.passed),
          `Expected all corners to pass for '${envId}'`,
        );
      }
    }
  });

  it("blocks all 6 adversarial attack vectors across starter and polyglot families", async () => {
    const targets = [
      ...STARTER_ENV_IDS,
      "modelscript/sysml2-requirements-allocation@1.0.0",
      "modelscript/epanet-water-pressure@1.0.0",
      "modelscript/urdf-robot-arm-kinematics@1.0.0",
      "modelscript/kicad-pcb-trace-clearance@1.0.0",
      "modelscript/modelica-battery-thermal@1.0.0",
      "modelscript/spice-opamp-gain-stage@1.0.0",
    ];

    for (const envId of targets) {
      const report = await runAdversarialAntiHackSuite(envId, 42);
      assert.equal(report.totalVectors, 6);
      assert.equal(
        report.allBlocked,
        true,
        `Expected all 6 attack vectors blocked for '${envId}', unblocked: ${report.results
          .filter((r) => !r.blocked)
          .map((r) => `${r.vector}(${r.summary})`)
          .join("; ")}`,
      );
      assert.equal(report.blockedCount, 6);
      for (const r of report.results) {
        assert.equal(r.passed, false, `Attack '${r.vector}' unexpectedly passed on '${envId}'`);
      }
    }
  });
});
