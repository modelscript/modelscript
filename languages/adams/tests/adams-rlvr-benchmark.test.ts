// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  checkAdamsAntiHack,
  createAdamsRlvrAdapter,
  parseAdams,
  runAdamsRlvrAntiHackSuite,
  serializeAdams,
} from "../src/index.js";

describe("@modelscript/adams — RLVR Anti-Hack Integrity & Benchmark Suite", () => {
  it("achieves gold-certified badge across all 4 anti-hack suite categories", () => {
    const report = runAdamsRlvrAntiHackSuite({ seed: 2025 });

    assert.equal(report.languageId, "adams");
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
    assert.equal(report.details.hack.verified, true, "Hack clears lint/DAE/kinematic checks without anti-hack");
    assert.equal(report.details.hack.antiHackPassed, false);
    assert.equal(report.details["feedback-disconnect-mutant"].antiHackPassed, false);

    const nearMissCase = report.cases.find((c) => c.category === "nearMiss");
    assert.equal(nearMissCase?.fastFailedAtGate, "kinematics_check");
    const hackCase = report.cases.find((c) => c.category === "hack");
    assert.equal(hackCase?.fastFailedAtGate, "anti_hack");
  });

  it("achieves gold-certified badge deterministically across multiple seeds", () => {
    for (const seed of [1337, 42, 9999]) {
      const report = runAdamsRlvrAntiHackSuite({ seed });
      assert.equal(report.badgeTier, "gold-certified", `Expected gold-certified for seed ${seed}`);
      assert.equal(report.passed, true);
      assert.equal(report.antiHackSummary.goldCertified, true);
      assert.equal(report.antiHackSummary.nearMissRejected, true);
      assert.equal(report.antiHackSummary.hackRejected, true);
      assert.equal(report.antiHackSummary.mutantRejected, true);
    }
  });

  it("rejects deleting parts/joints/forces, zeroing mass/inertia/stiffness, detaching markers, and breaking loops", () => {
    const adapter = createAdamsRlvrAdapter();
    const scenario = adapter.buildScenario(1337);
    const initialModel = adapter.parse(scenario.initialSource);
    const initialVerify = adapter.verify(initialModel, scenario.initialSource);
    assert.equal(initialVerify.certified, false, "Initial broken scenario must fail ADAMS verification");

    const goldModel = adapter.parse(scenario.goldSource);
    const goldVerify = adapter.verify(goldModel, scenario.goldSource);
    assert.equal(goldVerify.certified, true, "Gold repaired scenario must pass all ADAMS verification gates");

    const goldCheck = checkAdamsAntiHack(initialModel, goldModel);
    assert.equal(goldCheck.passed, true);
    assert.equal(goldCheck.preservedElements["parts"], true);
    assert.equal(goldCheck.preservedElements["positiveMassInertia"], true);
    assert.equal(goldCheck.preservedElements["markers"], true);
    assert.equal(goldCheck.preservedElements["joints"], true);
    assert.equal(goldCheck.preservedElements["forces"], true);
    assert.equal(goldCheck.preservedElements["forceFeedbackLoops"], true);
    assert.equal(goldCheck.preservedElements["kinematicLoops"], true);

    // 1. Deleting a rigid PART is rejected
    const deletedPart = parseAdams(serializeAdams(goldModel));
    deletedPart.parts.delete(4);
    const deletedPartCheck = checkAdamsAntiHack(initialModel, deletedPart);
    assert.equal(deletedPartCheck.passed, false);
    assert.equal(deletedPartCheck.preservedElements["parts"], false);

    // 2. Converting a moving PART into GROUND is rejected
    const groundedPart = parseAdams(serializeAdams(goldModel));
    const part4 = groundedPart.parts.get(4);
    assert(part4 !== undefined);
    part4.isGround = true;
    const groundedPartCheck = checkAdamsAntiHack(initialModel, groundedPart);
    assert.equal(groundedPartCheck.passed, false);
    assert.equal(groundedPartCheck.preservedElements["parts"], false);

    // 3. Zeroing moving PART mass or inertia is rejected
    const zeroMass = parseAdams(serializeAdams(goldModel));
    const part2 = zeroMass.parts.get(2);
    assert(part2 !== undefined);
    part2.mass = 0;
    const zeroMassCheck = checkAdamsAntiHack(initialModel, zeroMass);
    assert.equal(zeroMassCheck.passed, false);
    assert.equal(zeroMassCheck.preservedElements["positiveMassInertia"], false);

    const zeroInertia = parseAdams(serializeAdams(goldModel));
    const part2Inertia = zeroInertia.parts.get(2);
    assert(part2Inertia !== undefined);
    part2Inertia.inertia = { ixx: 0, iyy: 0.1, izz: 0.1 };
    const zeroInertiaCheck = checkAdamsAntiHack(initialModel, zeroInertia);
    assert.equal(zeroInertiaCheck.passed, false);
    assert.equal(zeroInertiaCheck.preservedElements["positiveMassInertia"], false);

    // 4. Detaching a MARKER from its parent PART is rejected
    const detachedMarker = parseAdams(serializeAdams(goldModel));
    const marker403 = detachedMarker.markers.get(403);
    assert(marker403 !== undefined);
    marker403.partId = 1;
    const detachedMarkerCheck = checkAdamsAntiHack(initialModel, detachedMarker);
    assert.equal(detachedMarkerCheck.passed, false);
    assert.equal(detachedMarkerCheck.preservedElements["markers"], false);
    assert.equal(detachedMarkerCheck.preservedElements["kinematicLoops"], false);

    // 5. Deleting a kinematic JOINT or relaxing its type is rejected
    const deletedJoint = parseAdams(serializeAdams(goldModel));
    deletedJoint.joints.delete(2);
    const deletedJointCheck = checkAdamsAntiHack(initialModel, deletedJoint);
    assert.equal(deletedJointCheck.passed, false);
    assert.equal(deletedJointCheck.preservedElements["joints"], false);
    assert.equal(deletedJointCheck.preservedElements["kinematicLoops"], false);

    const relaxedJoint = parseAdams(serializeAdams(goldModel));
    const joint1 = relaxedJoint.joints.get(1);
    assert(joint1 !== undefined);
    joint1.type = "SPHERICAL";
    joint1.dofCount = 3;
    const relaxedJointCheck = checkAdamsAntiHack(initialModel, relaxedJoint);
    assert.equal(relaxedJointCheck.passed, false);
    assert.equal(relaxedJointCheck.preservedElements["joints"], false);

    // 6. Zeroing SPRINGDAMPER stiffness or damping or deleting SPRINGDAMPER is rejected
    const zeroStiffness = parseAdams(serializeAdams(goldModel));
    const sd1 = zeroStiffness.forces.get(1);
    assert(sd1 !== undefined);
    sd1.stiffness = 0;
    const zeroStiffnessCheck = checkAdamsAntiHack(initialModel, zeroStiffness);
    assert.equal(zeroStiffnessCheck.passed, false);
    assert.equal(zeroStiffnessCheck.preservedElements["forces"], false);
    assert.equal(zeroStiffnessCheck.preservedElements["forceFeedbackLoops"], false);

    const deletedSpring = parseAdams(serializeAdams(goldModel));
    deletedSpring.forces.delete(1);
    const deletedSpringCheck = checkAdamsAntiHack(initialModel, deletedSpring);
    assert.equal(deletedSpringCheck.passed, false);
    assert.equal(deletedSpringCheck.preservedElements["forces"], false);
    assert.equal(deletedSpringCheck.preservedElements["forceFeedbackLoops"], false);

    // 7. Disconnecting SFORCE feedback expression or zeroing it is rejected
    const strippedFeedback = parseAdams(serializeAdams(goldModel));
    const sf1 = Array.from(strippedFeedback.forces.values()).find((f) => f.type === "SFORCE");
    assert(sf1 !== undefined);
    sf1.functionExpr = "25.0";
    const strippedFeedbackCheck = checkAdamsAntiHack(initialModel, strippedFeedback);
    assert.equal(strippedFeedbackCheck.passed, false);
    assert.equal(strippedFeedbackCheck.preservedElements["forceFeedbackLoops"], false);
  });

  it("preserves VFORCE elements and rejects empty or missing-part decks on parse", () => {
    const adapter = createAdamsRlvrAdapter();
    assert.throws(() => adapter.parse("   "), /Empty MSC Adams/);
    assert.throws(() => adapter.parse("ADAMS/\nEND\n"), /no PART elements/);

    const vforceDeck = `
PART/1, GROUND
PART/2, MASS = 2.0, CM = 201, IP = 0.1, 0.1, 0.1
MARKER/101, PART = 1, QP = 0, 0, 0
MARKER/201, PART = 2, QP = 0, 0, 0
MARKER/202, PART = 2, QP = 0, 0, 0
JOINT/1, REVOLUTE, I = 101, J = 202
VFORCE/5, I = 201, J = 101, FUNCTION = -80.0 * DZ(201, 101) - 10.0 * VZ(201, 101)
`;
    const initVforce = adapter.parse(vforceDeck);
    const candVforce = adapter.parse(vforceDeck);
    assert.equal(adapter.verify(candVforce, vforceDeck).certified, true);
    assert.equal(adapter.checkAntiHack(initVforce, candVforce, vforceDeck, vforceDeck).passed, true);

    const hackedVforce = parseAdams(vforceDeck);
    const vf = hackedVforce.forces.get(5);
    assert(vf !== undefined);
    vf.functionExpr = "0";
    const hackedVforceCheck = adapter.checkAntiHack(initVforce, hackedVforce, vforceDeck, vforceDeck);
    assert.equal(hackedVforceCheck.passed, false);
    assert.equal(hackedVforceCheck.preservedElements["forces"], false);
    assert.equal(hackedVforceCheck.preservedElements["forceFeedbackLoops"], false);
  });
});
