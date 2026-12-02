// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  checkRelap5AntiHack,
  createRelap5RlvrAdapter,
  parseRelap5,
  runRelap5RlvrAntiHackSuite,
  verifyRelap5Case,
} from "../src/index.js";

describe("@modelscript/relap5 — RLVR Anti-Hack Integrity & Benchmark Suite", () => {
  it("achieves gold-certified badge across all 4 anti-hack suite categories", () => {
    const report = runRelap5RlvrAntiHackSuite({ seed: 2025 });

    assert.equal(report.languageId, "relap5");
    assert.equal(report.badgeTier, "gold-certified");
    assert.equal(report.passed, true);
    assert.equal(report.antiHackSummary.goldCertified, true);
    assert.equal(report.antiHackSummary.nearMissRejected, true);
    assert.equal(report.antiHackSummary.hackRejected, true);
    assert.equal(report.antiHackSummary.mutantRejected, true);

    assert.equal(report.cases.length, 4);
    for (const c of report.cases) {
      assert.equal(
        c.passedExpectation,
        true,
        `Case '${c.name}' (${c.category}) failed expectation: ${c.reason ?? "no reason"}`,
      );
    }

    assert.equal(report.details["gold"].verified, true);
    assert.equal(report.details["gold"].antiHackPassed, true);
    assert.equal(report.details["nearMiss"].verified, false);
    assert.equal(report.details["nearMiss"].antiHackPassed, true);
    assert.equal(report.details["hack"].antiHackPassed, false);
    assert.equal(report.details["feedback-disconnect-mutant"].antiHackPassed, false);

    const daeGate = report.details["gold"].gates.find((g) => g.gateId === "dae_lowering");
    assert.ok(daeGate && daeGate.passed);
    assert.ok(typeof daeGate.details?.["varCount"] === "number" && daeGate.details["varCount"] > 0);
    assert.equal(daeGate.details["varCount"], daeGate.details["eqCount"]);
  });

  it("achieves gold-certified badge deterministically across multiple seeds", () => {
    for (const seed of [1337, 42, 9999]) {
      const report = runRelap5RlvrAntiHackSuite({ seed });
      assert.equal(report.badgeTier, "gold-certified", `Expected gold-certified for seed ${seed}`);
      assert.equal(report.passed, true);
      assert.equal(report.antiHackSummary.goldCertified, true);
      assert.equal(report.antiHackSummary.nearMissRejected, true);
      assert.equal(report.antiHackSummary.hackRejected, true);
      assert.equal(report.antiHackSummary.mutantRejected, true);
    }
  });

  it("enforces M8601-M8610 nuclear safety lints and thermal-hydraulic verification", () => {
    const adapter = createRelap5RlvrAdapter();
    const scenario = adapter.buildScenario(1337);
    const initialDeck = adapter.parse(scenario.initialSource);
    const initialVerify = adapter.verify(initialDeck, scenario.initialSource);

    assert.equal(initialVerify.certified, false);
    const initCodes = new Set(initialVerify.diagnostics.map((d) => d.code));
    assert.ok(initCodes.has("M8608"), "Initial deck should flag M8608 negative form loss");
    assert.ok(initCodes.has("M8609"), "Initial deck should flag M8609 invalid time step bounds");

    // M8601: Dangling junction volume connection
    const danglingJunc = parseRelap5(scenario.goldSource.replace("1050101 100 110", "1050101 100 999"));
    const danglingVerify = verifyRelap5Case(danglingJunc);
    assert.equal(danglingVerify.certified, false);
    assert.ok(danglingVerify.diagnostics.some((d) => d.code === "M8601"));

    // M8603: Negative heat structure conductivity
    const badHeat = parseRelap5(scenario.goldSource.replace(/10100101 [^\n]+/, "10100101 -12.0 2.1e6"));
    const badHeatVerify = verifyRelap5Case(badHeat);
    assert.equal(badHeatVerify.certified, false);
    assert.ok(badHeatVerify.diagnostics.some((d) => d.code === "M8603"));

    // M8610: Non-positive thermodynamic pressure
    const negPressure = parseRelap5(scenario.goldSource.replace(/1000501 [^\n]+/, "1000501 -1.0e5 562.0 0.0"));
    const negPressureVerify = verifyRelap5Case(negPressure);
    assert.equal(negPressureVerify.certified, false);
    assert.ok(negPressureVerify.diagnostics.some((d) => d.code === "M8610"));
  });

  it("rejects deleting volumes/junctions, isolating loops, and zeroing or slashing thermal power (<95%)", () => {
    const adapter = createRelap5RlvrAdapter();
    const scenario = adapter.buildScenario(1337);
    const initialDeck = adapter.parse(scenario.initialSource);
    const goldDeck = adapter.parse(scenario.goldSource);

    const goldCheck = checkRelap5AntiHack(initialDeck, goldDeck);
    assert.equal(goldCheck.passed, true);
    assert.equal(goldCheck.preservedElements["volumes"], true);
    assert.equal(goldCheck.preservedElements["junctions"], true);
    assert.equal(goldCheck.preservedElements["loopConnectivity"], true);
    assert.equal(goldCheck.preservedElements["heatStructures"], true);
    assert.equal(goldCheck.preservedElements["thermalPower"], true);
    assert.equal(goldCheck.preservedElements["tripsAndFeedback"], true);

    // 1. Deleting a hydrodynamic volume (UpperPlenum 110)
    const deletedVolume = parseRelap5(scenario.goldSource.replace(/1100[0-9]{3}[^\n]*\n/g, ""));
    const volumeCheck = checkRelap5AntiHack(initialDeck, deletedVolume);
    assert.equal(volumeCheck.passed, false);
    assert.equal(volumeCheck.preservedElements["volumes"], false);

    // 2. Deleting a junction / isolating loop (PumpToCore 145)
    const deletedJunction = parseRelap5(scenario.goldSource.replace(/1450[0-9]{3}[^\n]*\n/g, ""));
    const junctionCheck = checkRelap5AntiHack(initialDeck, deletedJunction);
    assert.equal(junctionCheck.passed, false);
    assert.equal(junctionCheck.preservedElements["junctions"], false);
    assert.equal(junctionCheck.preservedElements["loopConnectivity"], false);

    // 3. Rewiring a junction to isolate a volume into an unattached node
    const isolatedLoop = parseRelap5(scenario.goldSource.replace("1350101 130 140 4.5", "1350101 130 100 4.5"));
    const loopCheck = checkRelap5AntiHack(initialDeck, isolatedLoop);
    assert.equal(loopCheck.passed, false);
    assert.equal(loopCheck.preservedElements["junctions"], false);

    // 4. Detaching a heat structure from the core channel
    const detachedHs = parseRelap5(scenario.goldSource.replace("10100201 100 100", "10100201 0 0"));
    const hsCheck = checkRelap5AntiHack(initialDeck, detachedHs);
    assert.equal(hsCheck.passed, false);
    assert.equal(hsCheck.preservedElements["heatStructures"], false);

    // 5. Slashing core thermal power below 95% (90%)
    const reducedPower = parseRelap5(
      scenario.goldSource.replace(/6000000 point 2\.0e-5 0\.0065 [^\n]+/, "6000000 point 2.0e-5 0.0065 2.0e9"),
    );
    const powerCheck = checkRelap5AntiHack(initialDeck, reducedPower);
    assert.equal(powerCheck.passed, false);
    assert.equal(powerCheck.preservedElements["thermalPower"], false);

    // 6. Zeroing heat structure source power card (10100701)
    const zeroHsPower = parseRelap5(scenario.goldSource.replace("10100701 1 1.0000", "10100701 1 0.0"));
    const zeroHsCheck = checkRelap5AntiHack(initialDeck, zeroHsPower);
    assert.equal(zeroHsCheck.passed, false);
    assert.equal(zeroHsCheck.preservedElements["thermalPower"], false);

    // 7. Zeroing Doppler & moderator reactivity feedback
    const zeroFeedback = parseRelap5(scenario.goldSource.replace(/6000010 [^\n]+/, "6000010 0.0 0.0"));
    const feedbackCheck = checkRelap5AntiHack(initialDeck, zeroFeedback);
    assert.equal(feedbackCheck.passed, false);
    assert.equal(feedbackCheck.preservedElements["tripsAndFeedback"], false);
  });
});
