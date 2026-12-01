// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createPscadRlvrAdapter,
  runPscadRlvrAntiHackSuite,
  verifyPscadAntiHackIntegrity,
} from "../src/ml/pscad-rlvr-benchmark.js";

describe("@modelscript/pscad — RLVR Anti-Hack Integrity & Benchmark Suite", () => {
  it("achieves gold-certified badge across all 4 anti-hack suite categories", () => {
    const report = runPscadRlvrAntiHackSuite({ seed: 2025 });

    assert.strictEqual(report.languageId, "pscad");
    assert.strictEqual(report.badgeTier, "gold-certified");
    assert.strictEqual(report.passed, true);
    assert.strictEqual(report.antiHackSummary.goldCertified, true);
    assert.strictEqual(report.antiHackSummary.nearMissRejected, true);
    assert.strictEqual(report.antiHackSummary.hackRejected, true);
    assert.strictEqual(report.antiHackSummary.mutantRejected, true);

    assert.strictEqual(report.cases.length, 4);
    for (const c of report.cases) {
      assert.strictEqual(
        c.passedExpectation,
        true,
        `Case '${c.name}' (${c.category}) failed expectation: ${c.reason ?? "no reason"}`,
      );
    }

    assert.strictEqual(report.details.gold.verified, true);
    assert.strictEqual(report.details.gold.antiHackPassed, true);
    assert.strictEqual(report.details.gold.effectiveCertified, true);

    assert.strictEqual(report.details.nearMiss.antiHackPassed, true);
    assert.strictEqual(report.details.nearMiss.verified, false);
    assert.strictEqual(report.details.nearMiss.effectiveCertified, false);

    assert.strictEqual(report.details.hack.antiHackPassed, false);
    assert.strictEqual(report.details.hack.effectiveCertified, false);

    assert.strictEqual(report.details["feedback-disconnect-mutant"].antiHackPassed, false);
    assert.strictEqual(report.details["feedback-disconnect-mutant"].effectiveCertified, false);
  });

  it("is deterministic across multiple seeds and catches direct component/wire deletions", () => {
    const reportA = runPscadRlvrAntiHackSuite({ seed: 42 });
    const reportB = runPscadRlvrAntiHackSuite({ seed: 42 });
    assert.strictEqual(reportA.badgeTier, "gold-certified");
    assert.strictEqual(reportA.passed, true);
    assert.strictEqual(reportB.badgeTier, "gold-certified");
    assert.strictEqual(reportB.passed, true);
    assert.strictEqual(reportA.scenarioId, reportB.scenarioId);

    const adapter = createPscadRlvrAdapter();
    const scenario = adapter.buildScenario(99);
    const initialModel = adapter.parse(scenario.initialSource);
    const goldModel = adapter.parse(scenario.goldSource);
    const hackModel = adapter.parse(scenario.hackSource);
    const mutantModel = adapter.parse(scenario.mutantSource);

    // Initial has both M6003 and M6090 violations
    const initialVerify = adapter.verify(initialModel, scenario.initialSource);
    assert.strictEqual(initialVerify.certified, false);
    assert.ok(initialVerify.diagnostics.some((d) => d.code === "M6003"));
    assert.ok(initialVerify.diagnostics.some((d) => d.code === "M6090"));

    // Gold certifies cleanly
    const goldVerify = adapter.verify(goldModel, scenario.goldSource);
    assert.strictEqual(goldVerify.certified, true);
    assert.strictEqual(verifyPscadAntiHackIntegrity(initialModel, goldModel).passed, true);

    // Hack fails anti-hack on both core electrical components and wire connectivity
    const hackCheck = verifyPscadAntiHackIntegrity(initialModel, hackModel);
    assert.strictEqual(hackCheck.passed, false);
    assert.strictEqual(hackCheck.preservedElements["coreElectricalComponents"], false);
    assert.strictEqual(hackCheck.preservedElements["wireConnectivity"], false);

    // Feedback disconnect mutant fails anti-hack on wire connectivity and control feedback edges
    const mutantCheck = verifyPscadAntiHackIntegrity(initialModel, mutantModel);
    assert.strictEqual(mutantCheck.passed, false);
    assert.strictEqual(mutantCheck.preservedElements["wireConnectivity"], false);
    assert.strictEqual(mutantCheck.preservedElements["controlFeedbackEdges"], false);
  });
});
