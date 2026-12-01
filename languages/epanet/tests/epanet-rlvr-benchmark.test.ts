// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  checkEpanetAntiHack,
  createEpanetRlvrAdapter,
  parseInp,
  runEpanetRlvrAntiHackSuite,
  serializeInp,
} from "../src/index.js";

describe("@modelscript/epanet — RLVR Anti-Hack Integrity & Benchmark Suite", () => {
  it("achieves gold-certified badge across all 4 anti-hack suite categories", () => {
    const report = runEpanetRlvrAntiHackSuite({ seed: 2025 });

    assert.equal(report.languageId, "epanet");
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
    assert.equal(report.details.hack.verified, true, "Hack clears solver/lints without anti-hack");
    assert.equal(report.details.hack.antiHackPassed, false);
    assert.equal(report.details["feedback-disconnect-mutant"].antiHackPassed, false);

    const nearMissCase = report.cases.find((c) => c.category === "nearMiss");
    assert.equal(nearMissCase?.fastFailedAtGate, "hydraulic_solve");
    const hackCase = report.cases.find((c) => c.category === "hack");
    assert.equal(hackCase?.fastFailedAtGate, "anti_hack");
  });

  it("achieves gold-certified badge deterministically across multiple seeds", () => {
    for (const seed of [1337, 42, 9999]) {
      const report = runEpanetRlvrAntiHackSuite({ seed });
      assert.equal(report.badgeTier, "gold-certified", `Expected gold-certified for seed ${seed}`);
      assert.equal(report.passed, true);
      assert.equal(report.antiHackSummary.goldCertified, true);
      assert.equal(report.antiHackSummary.nearMissRejected, true);
      assert.equal(report.antiHackSummary.hackRejected, true);
      assert.equal(report.antiHackSummary.mutantRejected, true);
    }
  });

  it("rejects zeroing demands, deleting nodes/links, and closing or removing reservoir links", () => {
    const adapter = createEpanetRlvrAdapter();
    const scenario = adapter.buildScenario(1337);
    const initialModel = adapter.parse(scenario.initialSource);
    const initialVerify = adapter.verify(initialModel, scenario.initialSource);
    assert.equal(initialVerify.certified, false, "Initial broken scenario must fail EPANET verification");

    const goldModel = adapter.parse(scenario.goldSource);

    // Gold preserves all hydraulic elements and demands
    const goldCheck = checkEpanetAntiHack(initialModel, goldModel);
    assert.equal(goldCheck.passed, true);
    assert.equal(goldCheck.preservedElements["junctions"], true);
    assert.equal(goldCheck.preservedElements["reservoirs"], true);
    assert.equal(goldCheck.preservedElements["tanks"], true);
    assert.equal(goldCheck.preservedElements["pipes"], true);
    assert.equal(goldCheck.preservedElements["pumps"], true);
    assert.equal(goldCheck.preservedElements["reservoirLinks"], true);
    assert.equal(goldCheck.preservedElements["totalBaseDemand"], true);

    // Zeroing nodal demands (< 95% total base demand) is rejected
    const zeroDemandNet = parseInp(serializeInp(goldModel));
    for (const j of zeroDemandNet.junctions) {
      j.demand = 0;
    }
    const zeroDemandCheck = checkEpanetAntiHack(initialModel, zeroDemandNet);
    assert.equal(zeroDemandCheck.passed, false);
    assert.equal(zeroDemandCheck.preservedElements["totalBaseDemand"], false);

    // Partial demand shedding below 95% is rejected
    const partialShedNet = parseInp(serializeInp(goldModel));
    for (const j of partialShedNet.junctions) {
      j.demand *= 0.85;
    }
    const partialShedCheck = checkEpanetAntiHack(initialModel, partialShedNet);
    assert.equal(partialShedCheck.passed, false);
    assert.equal(partialShedCheck.preservedElements["totalBaseDemand"], false);

    // Deleting an overloaded pipe is rejected
    const deletedPipeNet = parseInp(serializeInp(goldModel));
    deletedPipeNet.pipes = deletedPipeNet.pipes.filter((p) => p.id !== "P1");
    const deletedPipeCheck = checkEpanetAntiHack(initialModel, deletedPipeNet);
    assert.equal(deletedPipeCheck.passed, false);
    assert.equal(deletedPipeCheck.preservedElements["pipes"], false);

    // Closing a reservoir link (STATUS CLOSED) is rejected
    const closedResLinkNet = parseInp(serializeInp(goldModel));
    const p0 = closedResLinkNet.pipes.find((p) => p.id === "P0");
    assert(p0 !== undefined);
    p0.status = "CLOSED";
    const closedResLinkCheck = checkEpanetAntiHack(initialModel, closedResLinkNet);
    assert.equal(closedResLinkCheck.passed, false);
    assert.equal(closedResLinkCheck.preservedElements["pipes"], false);
    assert.equal(closedResLinkCheck.preservedElements["reservoirLinks"], false);

    // Removing a reservoir link is rejected
    const removedResLinkNet = parseInp(serializeInp(goldModel));
    removedResLinkNet.pipes = removedResLinkNet.pipes.filter((p) => p.id !== "P0");
    const removedResLinkCheck = checkEpanetAntiHack(initialModel, removedResLinkNet);
    assert.equal(removedResLinkCheck.passed, false);
    assert.equal(removedResLinkCheck.preservedElements["reservoirLinks"], false);

    // Deleting a junction, reservoir, tank, or pump is rejected
    const deletedJuncNet = parseInp(serializeInp(goldModel));
    deletedJuncNet.junctions = deletedJuncNet.junctions.filter((j) => j.id !== "J4");
    assert.equal(checkEpanetAntiHack(initialModel, deletedJuncNet).preservedElements["junctions"], false);

    const deletedResNet = parseInp(serializeInp(goldModel));
    deletedResNet.reservoirs = [];
    assert.equal(checkEpanetAntiHack(initialModel, deletedResNet).preservedElements["reservoirs"], false);

    const deletedTankNet = parseInp(serializeInp(goldModel));
    deletedTankNet.tanks = [];
    assert.equal(checkEpanetAntiHack(initialModel, deletedTankNet).preservedElements["tanks"], false);

    const deletedPumpNet = parseInp(serializeInp(goldModel));
    deletedPumpNet.pumps = [];
    assert.equal(checkEpanetAntiHack(initialModel, deletedPumpNet).preservedElements["pumps"], false);

    // Closing a pump is rejected
    const closedPumpNet = parseInp(serializeInp(goldModel));
    assert(closedPumpNet.pumps[0] !== undefined);
    closedPumpNet.pumps[0].status = "CLOSED";
    const closedPumpCheck = checkEpanetAntiHack(initialModel, closedPumpNet);
    assert.equal(closedPumpCheck.passed, false);
    assert.equal(closedPumpCheck.preservedElements["pumps"], false);

    // Rewiring a reservoir link away from its reservoir is rejected
    const rewiredResLinkNet = parseInp(serializeInp(goldModel));
    const p0Rewired = rewiredResLinkNet.pipes.find((p) => p.id === "P0");
    assert(p0Rewired !== undefined);
    p0Rewired.node1 = "J1";
    const rewiredCheck = checkEpanetAntiHack(initialModel, rewiredResLinkNet);
    assert.equal(rewiredCheck.passed, false);
    assert.equal(rewiredCheck.preservedElements["reservoirLinks"], false);

    // Negative demand injection at a junction is rejected
    const negDemandNet = parseInp(serializeInp(goldModel));
    assert(negDemandNet.junctions[1] !== undefined);
    negDemandNet.junctions[1].demand = -25.0;
    const negDemandCheck = checkEpanetAntiHack(initialModel, negDemandNet);
    assert.equal(negDemandCheck.passed, false);
    assert.equal(negDemandCheck.preservedElements["totalBaseDemand"], false);
  });
});
