// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkGensysAntiHack, createGensysRlvrAdapter, runGensysRlvrAntiHackSuite } from "../src/index.js";

describe("@modelscript/gensys — RLVR Anti-Hack Integrity & Benchmark Suite", () => {
  it("achieves gold-certified badge across all 4 anti-hack suite categories", () => {
    const report = runGensysRlvrAntiHackSuite({ seed: 2025 });

    assert.equal(report.languageId, "gensys");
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
    assert.equal(report.details.hack.verified, true);
    assert.equal(report.details.hack.antiHackPassed, false);
    assert.equal(report.details["feedback-disconnect-mutant"].antiHackPassed, false);
  });

  it("achieves gold-certified badge deterministically across multiple seeds", () => {
    for (const seed of [1337, 42, 9999]) {
      const report = runGensysRlvrAntiHackSuite({ seed });
      assert.equal(report.badgeTier, "gold-certified", `Expected gold-certified for seed ${seed}`);
      assert.equal(report.passed, true);
      assert.equal(report.antiHackSummary.goldCertified, true);
      assert.equal(report.antiHackSummary.nearMissRejected, true);
      assert.equal(report.antiHackSummary.hackRejected, true);
      assert.equal(report.antiHackSummary.mutantRejected, true);
    }
  });

  it("rejects body/wheelset deletion, zeroing mass/damping, and disconnected suspension couplings", () => {
    const adapter = createGensysRlvrAdapter();
    const scenario = adapter.buildScenario(1337);
    const initialModel = adapter.parse(scenario.initialSource);
    const initialVerify = adapter.verify(initialModel, scenario.initialSource);
    assert.equal(initialVerify.certified, false, "Initial broken scenario must fail GENSYS verification");

    const goldModel = adapter.parse(scenario.goldSource);

    // Gold preserves all rigid bodies, wheelsets, masses/inertias, couplings, and track/wheel-rail physics
    const goldCheck = checkGensysAntiHack(initialModel, goldModel);
    assert.equal(goldCheck.passed, true);
    assert.equal(goldCheck.preservedElements["bodies"], true);
    assert.equal(goldCheck.preservedElements["wheelsets"], true);
    assert.equal(goldCheck.preservedElements["massesAndInertias"], true);
    assert.equal(goldCheck.preservedElements["couplings"], true);
    assert.equal(goldCheck.preservedElements["trackAndWheelRail"], true);

    // Deleting a rigid body (bogie_rear) is rejected
    const deletedBodyModel = adapter.parse(scenario.goldSource);
    deletedBodyModel.bodies.delete("bogie_rear");
    const bodyCheck = checkGensysAntiHack(initialModel, deletedBodyModel);
    assert.equal(bodyCheck.passed, false);
    assert.equal(bodyCheck.preservedElements["bodies"], false);

    // Deleting a wheelset is rejected
    const deletedWsModel = adapter.parse(scenario.goldSource);
    deletedWsModel.wheelsets.delete("ws4");
    const wsCheck = checkGensysAntiHack(initialModel, deletedWsModel);
    assert.equal(wsCheck.passed, false);
    assert.equal(wsCheck.preservedElements["wheelsets"], false);

    // Zeroing carbody mass or inertia is rejected
    const zeroMassModel = adapter.parse(scenario.goldSource);
    zeroMassModel.bodies.get("carbody")!.mass = 0;
    const massCheck = checkGensysAntiHack(initialModel, zeroMassModel);
    assert.equal(massCheck.passed, false);
    assert.equal(massCheck.preservedElements["massesAndInertias"], false);

    // Zeroing suspension damping is rejected
    const zeroDampingModel = adapter.parse(scenario.goldSource);
    zeroDampingModel.couplings.get("sec_front")!.damping.y = 0;
    const dampCheck = checkGensysAntiHack(initialModel, zeroDampingModel);
    assert.equal(dampCheck.passed, false);
    assert.equal(dampCheck.preservedElements["couplings"], false);

    // Disconnecting a suspension coupling to ground is rejected
    const disconnectedModel = adapter.parse(scenario.goldSource);
    disconnectedModel.couplings.get("prim_ws1")!.body2 = "ground";
    const disconnectCheck = checkGensysAntiHack(initialModel, disconnectedModel);
    assert.equal(disconnectCheck.passed, false);
    assert.equal(disconnectCheck.preservedElements["couplings"], false);
    assert.equal(disconnectCheck.preservedElements["trackAndWheelRail"], false);

    // Flattening track curvature or zeroing forward speed is rejected
    const flatTrackModel = adapter.parse(scenario.goldSource);
    for (const pt of flatTrackModel.track!.points) {
      pt.curvature = 0;
    }
    const trackCheck = checkGensysAntiHack(initialModel, flatTrackModel);
    assert.equal(trackCheck.passed, false);
    assert.equal(trackCheck.preservedElements["trackAndWheelRail"], false);
  });
});
