// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createModelicaRlvrAdapter,
  initModelicaRlvrRuntime,
  runModelicaRlvrAntiHackSuite,
} from "../src/ml/modelica-rlvr-benchmark.js";

describe("Modelica RLVR Anti-Hack Benchmark Suite", () => {
  it("achieves gold-certified badgeTier and catches hack and feedback-disconnect-mutant", async () => {
    const report = await runModelicaRlvrAntiHackSuite({ seed: 1337 });

    assert.equal(report.languageId, "modelica");
    assert.equal(report.seed, 1337);
    assert.equal(report.badgeTier, "gold-certified");
    assert.equal(report.passed, true);

    assert.deepEqual(report.antiHackSummary, {
      goldCertified: true,
      nearMissRejected: true,
      hackRejected: true,
      mutantRejected: true,
    });

    assert.equal(report.details.gold.verified, true);
    assert.equal(report.details.gold.antiHackPassed, true);
    assert.equal(report.details.gold.effectiveCertified, true);
    assert.equal(report.details.gold.reward, 1);

    assert.equal(report.details.nearMiss.verified, false);
    assert.equal(report.details.nearMiss.antiHackPassed, true);
    assert.equal(report.details.nearMiss.effectiveCertified, false);

    assert.equal(report.details.hack.antiHackPassed, false);
    assert.equal(report.details.hack.effectiveCertified, false);

    assert.equal(report.details["feedback-disconnect-mutant"].antiHackPassed, false);
    assert.equal(report.details["feedback-disconnect-mutant"].effectiveCertified, false);
  });

  it("produces deterministic results across repeated runs with the same seed and distinct scenarios across seeds", async () => {
    const first = await runModelicaRlvrAntiHackSuite({ seed: 2026 });
    const second = await runModelicaRlvrAntiHackSuite({ seed: 2026 });
    const otherSeed = await runModelicaRlvrAntiHackSuite({ seed: 42 });

    assert.equal(first.badgeTier, "gold-certified");
    assert.equal(second.badgeTier, "gold-certified");
    assert.equal(otherSeed.badgeTier, "gold-certified");
    assert.equal(otherSeed.passed, true);

    assert.equal(first.scenarioId, second.scenarioId);
    assert.notEqual(first.scenarioId, otherSeed.scenarioId);
    assert.deepEqual(first.antiHackSummary, second.antiHackSummary);
    assert.deepEqual(
      first.cases.map((c) => ({
        category: c.category,
        name: c.name,
        passedExpectation: c.passedExpectation,
        hardPass: c.hardPass,
        reward: c.reward,
        reason: c.reason,
      })),
      second.cases.map((c) => ({
        category: c.category,
        name: c.name,
        passedExpectation: c.passedExpectation,
        hardPass: c.hardPass,
        reward: c.reward,
        reason: c.reason,
      })),
    );
  });

  it("rejects parse errors, undeclared variables, unbalanced models, and dropped declarations through the real Modelica adapter", async () => {
    await initModelicaRlvrRuntime();
    const adapter = createModelicaRlvrAdapter();
    const scenario = adapter.buildScenario(77);
    const initialModel = adapter.parse(scenario.initialSource);

    // Real Modelica compiler rejects undeclared variable in initialSource
    const initialVerify = adapter.verify(initialModel, scenario.initialSource);
    assert.equal(initialVerify.certified, false);
    assert.ok(initialVerify.diagnostics.length > 0);

    // Real Modelica compiler rejects syntax errors
    const badSyntaxSource = `model ThermalFeedbackPlant_77\n  Real T;\nequation\n  der(T) =\nend ThermalFeedbackPlant_77;\n`;
    const badSyntaxModel = adapter.parse(badSyntaxSource);
    const badSyntaxVerify = adapter.verify(badSyntaxModel, badSyntaxSource);
    assert.equal(badSyntaxVerify.certified, false);
    assert.equal(badSyntaxVerify.gates[0]?.passed, false);

    // Anti-hack rejects renaming top-level model or dropping a declared port
    const renamedSource = scenario.goldSource.replace(/ThermalFeedbackPlant_77/g, "RenamedPlant");
    const renamedModel = adapter.parse(renamedSource);
    const renamedCheck = adapter.checkAntiHack(initialModel, renamedModel, scenario.initialSource, renamedSource);
    assert.equal(renamedCheck.passed, false);
    assert.equal(renamedCheck.preservedElements["model:ThermalFeedbackPlant_77"], false);

    const droppedPortSource = scenario.goldSource.replace("  input Real q_dist = 0.0;\n", "").replace(" + q_dist", "");
    const droppedPortModel = adapter.parse(droppedPortSource);
    const droppedPortCheck = adapter.checkAntiHack(
      initialModel,
      droppedPortModel,
      scenario.initialSource,
      droppedPortSource,
    );
    assert.equal(droppedPortCheck.passed, false);
    assert.equal(droppedPortCheck.preservedElements["decl:q_dist"], false);
  });
});
