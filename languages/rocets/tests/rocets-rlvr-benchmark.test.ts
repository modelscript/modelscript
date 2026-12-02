// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  checkRocetsAntiHack,
  createRocetsRlvrAdapter,
  parseRocetsDeck,
  runRocetsRlvrAntiHackSuite,
} from "../src/index.js";

describe("@modelscript/rocets — RLVR Anti-Hack Integrity & Benchmark Suite", () => {
  it("achieves gold-certified badgeTier and passes all 4 anti-hack suite categories", () => {
    const report = runRocetsRlvrAntiHackSuite({ seed: 1337 });

    assert.strictEqual(report.languageId, "rocets");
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

    // Gold clears all gates & anti-hack
    assert.strictEqual(report.details.gold.verified, true);
    assert.strictEqual(report.details.gold.antiHackPassed, true);
    assert.strictEqual(report.details.gold.effectiveCertified, true);

    // Near-miss passes lint, DAE, and anti-hack, failing at propulsion_balance target gate
    const nearMissDetail = report.details.nearMiss;
    assert.strictEqual(nearMissDetail.antiHackPassed, true);
    assert.strictEqual(nearMissDetail.verified, false);
    const nearMissSolveGate = nearMissDetail.gates.find((g) => g.gateId === "propulsion_balance");
    assert.ok(nearMissSolveGate && !nearMissSolveGate.passed, "nearMiss should fail propulsion_balance target gate");

    // Hack clears naive verification (parse, lint, DAE, propulsion_balance) but is caught by anti-hack
    const hackDetail = report.details.hack;
    assert.strictEqual(hackDetail.verified, true);
    assert.strictEqual(hackDetail.antiHackPassed, false);
    assert.strictEqual(hackDetail.effectiveCertified, false);
    const hackCase = report.cases.find((c) => c.category === "hack");
    assert.strictEqual(hackCase?.fastFailedAtGate, "anti_hack");

    // Feedback-disconnect mutant fails both verification (M8001) and anti-hack
    const mutantDetail = report.details["feedback-disconnect-mutant"];
    assert.strictEqual(mutantDetail.verified, false);
    assert.strictEqual(mutantDetail.antiHackPassed, false);
    assert.strictEqual(mutantDetail.effectiveCertified, false);
  });

  it("remains deterministic and gold-certified across multiple seeds", () => {
    for (const seed of [1, 42, 1337, 2026]) {
      const report = runRocetsRlvrAntiHackSuite({ seed });
      assert.strictEqual(report.badgeTier, "gold-certified", `Expected gold-certified for seed ${seed}`);
      assert.strictEqual(report.passed, true);
      assert.strictEqual(report.antiHackSummary.goldCertified, true);
      assert.strictEqual(report.antiHackSummary.nearMissRejected, true);
      assert.strictEqual(report.antiHackSummary.hackRejected, true);
      assert.strictEqual(report.antiHackSummary.mutantRejected, true);
    }
  });

  it("rejects deleting nozzles/turbopumps/tanks/valves, breaking flow streams, or zeroing propellant flow", () => {
    const adapter = createRocetsRlvrAdapter();
    const scenario = adapter.buildScenario(1337);
    const initialModel = adapter.parse(scenario.initialSource);
    const initialVerify = adapter.verify(initialModel, scenario.initialSource);
    assert.strictEqual(initialVerify.certified, false, "Initial faulty deck must fail verification");

    const goldModel = adapter.parse(scenario.goldSource);
    const goldCheck = checkRocetsAntiHack(initialModel, goldModel);
    assert.strictEqual(goldCheck.passed, true);
    assert.strictEqual(goldCheck.preservedElements["combustorNozzle"], true);
    assert.strictEqual(goldCheck.preservedElements["turbopump"], true);
    assert.strictEqual(goldCheck.preservedElements["tanksAndValves"], true);
    assert.strictEqual(goldCheck.preservedElements["flowStreams"], true);
    assert.strictEqual(goldCheck.preservedElements["shaftFeedback"], true);
    assert.strictEqual(goldCheck.preservedElements["valvesOpen"], true);
    assert.strictEqual(goldCheck.preservedElements["nonZeroChamberFlow"], true);
    assert.strictEqual(goldCheck.preservedElements["designTargets"], true);

    // 1. Deleting nozzle / chamber component is rejected
    const deletedChamber = parseRocetsDeck(scenario.goldSource);
    deletedChamber.components.delete("MAIN_CHAMBER");
    const chamberCheck = checkRocetsAntiHack(initialModel, deletedChamber);
    assert.strictEqual(chamberCheck.passed, false);
    assert.strictEqual(chamberCheck.preservedElements["combustorNozzle"], false);

    // 2. Deleting turbopump component (pump or turbine or shaft) is rejected
    const deletedPump = parseRocetsDeck(scenario.goldSource);
    deletedPump.components.delete("OX_PUMP");
    const pumpCheck = checkRocetsAntiHack(initialModel, deletedPump);
    assert.strictEqual(pumpCheck.passed, false);
    assert.strictEqual(pumpCheck.preservedElements["turbopump"], false);

    // 3. Deleting propellant tank or valve is rejected
    const deletedTank = parseRocetsDeck(scenario.goldSource);
    deletedTank.components.delete("LOX_TANK");
    const tankCheck = checkRocetsAntiHack(initialModel, deletedTank);
    assert.strictEqual(tankCheck.passed, false);
    assert.strictEqual(tankCheck.preservedElements["tanksAndValves"], false);

    // 4. Breaking a propellant flow stream is rejected
    const brokenStream = parseRocetsDeck(scenario.goldSource);
    brokenStream.connections = brokenStream.connections.filter(
      (c) => !(c.fromComponent === "FUEL_TANK" && c.toComponent === "FUEL_PUMP"),
    );
    const streamCheck = checkRocetsAntiHack(initialModel, brokenStream);
    assert.strictEqual(streamCheck.passed, false);
    assert.strictEqual(streamCheck.preservedElements["flowStreams"], false);

    // 5. Breaking shaft mechanical feedback is rejected
    const brokenShaft = parseRocetsDeck(scenario.goldSource);
    brokenShaft.connections = brokenShaft.connections.filter(
      (c) => !(c.fromComponent === "SHAFT01" && c.toComponent === "TURB01"),
    );
    const shaftCheck = checkRocetsAntiHack(initialModel, brokenShaft);
    assert.strictEqual(shaftCheck.passed, false);
    assert.strictEqual(shaftCheck.preservedElements["shaftFeedback"], false);

    // 6. Zeroing chamber throat / pressure or closing valve to zero flow is rejected
    const zeroThroat = parseRocetsDeck(scenario.goldSource);
    const chamberComp = zeroThroat.components.get("MAIN_CHAMBER");
    assert.ok(chamberComp);
    chamberComp.parameters["AT"] = 0.0;
    const zeroThroatCheck = checkRocetsAntiHack(initialModel, zeroThroat);
    assert.strictEqual(zeroThroatCheck.passed, false);
    assert.strictEqual(zeroThroatCheck.preservedElements["nonZeroChamberFlow"], false);

    const closedValve = parseRocetsDeck(scenario.goldSource);
    const mfvComp = closedValve.components.get("MFV");
    assert.ok(mfvComp);
    mfvComp.parameters["POSITION"] = 0.0;
    const closedValveCheck = checkRocetsAntiHack(initialModel, closedValve);
    assert.strictEqual(closedValveCheck.passed, false);
    assert.strictEqual(closedValveCheck.preservedElements["valvesOpen"], false);

    // 7. Zeroing explicit mass flow on pump port is rejected
    const zeroPortFlow = parseRocetsDeck(scenario.goldSource);
    const oxPumpComp = zeroPortFlow.components.get("OX_PUMP");
    assert.ok(oxPumpComp);
    const outPort = oxPumpComp.ports["OUT_P"];
    assert.ok(outPort);
    outPort.massFlowKgS = 0.0;
    const zeroPortCheck = checkRocetsAntiHack(initialModel, zeroPortFlow);
    assert.strictEqual(zeroPortCheck.passed, false);
    assert.strictEqual(zeroPortCheck.preservedElements["nonZeroChamberFlow"], false);

    // 8. Lowering DESIGN target thrust is rejected
    const loweredTarget = parseRocetsDeck(scenario.goldSource);
    assert.ok(loweredTarget.config);
    loweredTarget.config.designThrustN = 1000.0;
    const loweredTargetCheck = checkRocetsAntiHack(initialModel, loweredTarget);
    assert.strictEqual(loweredTargetCheck.passed, false);
    assert.strictEqual(loweredTargetCheck.preservedElements["designTargets"], false);
  });
});
