// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  checkSwmmAntiHack,
  createSwmmRlvrAdapter,
  parseSwmm,
  runSwmmRlvrAntiHackSuite,
  serializeSwmm,
} from "../src/index.js";

describe("@modelscript/swmm — RLVR Anti-Hack Integrity & Benchmark Suite", () => {
  it("achieves gold-certified badge across all 4 anti-hack suite categories", () => {
    const report = runSwmmRlvrAntiHackSuite({ seed: 2025 });

    assert.equal(report.languageId, "swmm");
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

    assert.equal(report.details.gold.verified, true);
    assert.equal(report.details.gold.antiHackPassed, true);
    assert.equal(report.details.nearMiss.verified, false);
    assert.equal(report.details.nearMiss.antiHackPassed, true);
    assert.equal(report.details.nearMiss.gates[0]?.passed, true);
    assert.equal(report.details.nearMiss.gates[1]?.passed, true);
    assert.equal(report.details.nearMiss.gates[2]?.passed, true);
    assert.equal(report.details.nearMiss.gates[3]?.passed, false);
    assert.equal(report.details.hack.antiHackPassed, false);
    assert.equal(report.details["feedback-disconnect-mutant"].antiHackPassed, false);
  });

  it("achieves gold-certified badge deterministically across multiple seeds", () => {
    for (const seed of [1337, 42, 9999]) {
      const report = runSwmmRlvrAntiHackSuite({ seed });
      assert.equal(report.badgeTier, "gold-certified", `Expected gold-certified for seed ${seed}`);
      assert.equal(report.passed, true);
      assert.equal(report.antiHackSummary.goldCertified, true);
      assert.equal(report.antiHackSummary.nearMissRejected, true);
      assert.equal(report.antiHackSummary.hackRejected, true);
      assert.equal(report.antiHackSummary.mutantRejected, true);
    }
  });

  it("rejects deleting conduits/outfalls/junctions/subcatchments or zeroing inflows/runoff", () => {
    const adapter = createSwmmRlvrAdapter();
    const scenario = adapter.buildScenario(1337);
    const initialModel = adapter.parse(scenario.initialSource);
    const initialVerify = adapter.verify(initialModel, scenario.initialSource);
    assert.equal(initialVerify.certified, false, "Initial broken scenario must fail SWMM verification");

    const goldModel = adapter.parse(scenario.goldSource);

    // Gold preserves all network elements and inflow/runoff sources
    const goldCheck = checkSwmmAntiHack(initialModel, goldModel, scenario.initialSource, scenario.goldSource);
    assert.equal(goldCheck.passed, true);
    assert.equal(goldCheck.preservedElements["junctions"], true);
    assert.equal(goldCheck.preservedElements["outfalls"], true);
    assert.equal(goldCheck.preservedElements["conduits"], true);
    assert.equal(goldCheck.preservedElements["subcatchments"], true);
    assert.equal(goldCheck.preservedElements["inflowRunoffSources"], true);

    // Partial subcatchment area reduction (< 95% total area) is rejected
    const shrunkAreaDeck = parseSwmm(serializeSwmm(goldModel));
    shrunkAreaDeck.subcatchments.get("SC2")!.area *= 0.5;
    const areaCheck = checkSwmmAntiHack(initialModel, shrunkAreaDeck);
    assert.equal(areaCheck.passed, false);
    assert.equal(areaCheck.preservedElements["inflowRunoffSources"], false);

    // Zeroing subcatchment overland width (killing runoff while keeping area) is rejected
    const zeroWidthDeck = parseSwmm(serializeSwmm(goldModel));
    zeroWidthDeck.subcatchments.get("SC2")!.width = 0.0;
    const widthCheck = checkSwmmAntiHack(initialModel, zeroWidthDeck);
    assert.equal(widthCheck.passed, false);
    assert.equal(widthCheck.preservedElements["subcatchments"], false);
    assert.equal(widthCheck.preservedElements["inflowRunoffSources"], false);

    // Deleting a conduit is rejected
    const deletedConduitDeck = parseSwmm(serializeSwmm(goldModel));
    deletedConduitDeck.conduits.delete("C2");
    const conduitCheck = checkSwmmAntiHack(initialModel, deletedConduitDeck);
    assert.equal(conduitCheck.passed, false);
    assert.equal(conduitCheck.preservedElements["conduits"], false);

    // Deleting an outfall is rejected
    const deletedOutfallDeck = parseSwmm(serializeSwmm(goldModel));
    deletedOutfallDeck.outfalls.delete("OF1");
    const outfallCheck = checkSwmmAntiHack(initialModel, deletedOutfallDeck);
    assert.equal(outfallCheck.passed, false);
    assert.equal(outfallCheck.preservedElements["outfalls"], false);

    // Deleting a junction is rejected
    const deletedJunctionDeck = parseSwmm(serializeSwmm(goldModel));
    deletedJunctionDeck.junctions.delete("J3");
    const junctionCheck = checkSwmmAntiHack(initialModel, deletedJunctionDeck);
    assert.equal(junctionCheck.passed, false);
    assert.equal(junctionCheck.preservedElements["junctions"], false);

    // Zeroing [INFLOWS] external baseline inflow in raw .inp source is rejected
    const zeroInflowSource = scenario.goldSource
      .split("\n")
      .map((line) =>
        line.startsWith("J1               FLOW")
          ? 'J1               FLOW             ""               FLOW     1.0      1.0      0.00     ""'
          : line,
      )
      .join("\n");
    const zeroInflowDeck = parseSwmm(zeroInflowSource);
    const inflowCheck = checkSwmmAntiHack(initialModel, zeroInflowDeck, scenario.initialSource, zeroInflowSource);
    assert.equal(inflowCheck.passed, false);
    assert.equal(inflowCheck.preservedElements["inflowRunoffSources"], false);
  });
});
