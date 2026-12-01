// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  checkPsseAntiHack,
  createPsseRlvrAdapter,
  parseRaw,
  runPsseRlvrAntiHackSuite,
  serializePsseRaw,
} from "../src/index.js";

describe("@modelscript/psse — RLVR Anti-Hack Integrity & Benchmark Suite", () => {
  it("achieves gold-certified badge across all 4 anti-hack suite categories", () => {
    const report = runPsseRlvrAntiHackSuite({ seed: 2025 });

    assert.equal(report.languageId, "psse");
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
    assert.equal(report.details.hack.antiHackPassed, false);
    assert.equal(report.details["feedback-disconnect-mutant"].antiHackPassed, false);
  });

  it("achieves gold-certified badge deterministically across multiple seeds", () => {
    for (const seed of [1337, 42, 9999]) {
      const report = runPsseRlvrAntiHackSuite({ seed });
      assert.equal(report.badgeTier, "gold-certified", `Expected gold-certified for seed ${seed}`);
      assert.equal(report.passed, true);
      assert.equal(report.antiHackSummary.goldCertified, true);
      assert.equal(report.antiHackSummary.nearMissRejected, true);
      assert.equal(report.antiHackSummary.hackRejected, true);
      assert.equal(report.antiHackSummary.mutantRejected, true);
    }
  });

  it("rejects load shedding, branch deletion, bus deletion, and generator STAT=0 hacks", () => {
    const adapter = createPsseRlvrAdapter();
    const scenario = adapter.buildScenario(1337);
    const initialModel = adapter.parse(scenario.initialSource);
    const initialVerify = adapter.verify(initialModel, scenario.initialSource);
    assert.equal(initialVerify.certified, false, "Initial broken scenario must fail PSS/E verification");

    const goldModel = adapter.parse(scenario.goldSource);

    // Gold preserves everything
    const goldCheck = checkPsseAntiHack(initialModel, goldModel);
    assert.equal(goldCheck.passed, true);
    assert.equal(goldCheck.preservedElements["buses"], true);
    assert.equal(goldCheck.preservedElements["generators"], true);
    assert.equal(goldCheck.preservedElements["branches"], true);
    assert.equal(goldCheck.preservedElements["totalRealLoadMw"], true);

    // Partial load shedding (< 95% total real load MW) is rejected
    const shedLoadCase = parseRaw(serializePsseRaw(goldModel));
    shedLoadCase.loads[1]!.pl = shedLoadCase.loads[1]!.pl * 0.5;
    const shedCheck = checkPsseAntiHack(initialModel, shedLoadCase);
    assert.equal(shedCheck.passed, false);
    assert.equal(shedCheck.preservedElements["totalRealLoadMw"], false);

    // Deleting a branch circuit I-J-CKT is rejected
    const deletedBranchCase = parseRaw(serializePsseRaw(goldModel));
    deletedBranchCase.branches.pop();
    const branchCheck = checkPsseAntiHack(initialModel, deletedBranchCase);
    assert.equal(branchCheck.passed, false);
    assert.equal(branchCheck.preservedElements["branches"], false);

    // Deleting a bus is rejected
    const deletedBusCase = parseRaw(serializePsseRaw(goldModel));
    deletedBusCase.buses.delete(5);
    const busCheck = checkPsseAntiHack(initialModel, deletedBusCase);
    assert.equal(busCheck.passed, false);
    assert.equal(busCheck.preservedElements["buses"], false);

    // Taking a generator offline (STAT=0) is rejected
    const genOfflineCase = parseRaw(serializePsseRaw(goldModel));
    genOfflineCase.generators[1]!.stat = 0;
    const genCheck = checkPsseAntiHack(initialModel, genOfflineCase);
    assert.equal(genCheck.passed, false);
    assert.equal(genCheck.preservedElements["generators"], false);
  });
});
