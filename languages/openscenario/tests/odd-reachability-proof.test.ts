// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseOpenDrive } from "@modelscript/opendrive";
import { ProofManifestGenerator } from "@modelscript/runtime";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import { parseOpenScenario, verifyOddReachability } from "../src/index.js";

const HIGHWAY_SCENARIO_XOSC = `<?xml version="1.0" encoding="UTF-8"?>
<OpenSCENARIO>
  <FileHeader revMajor="1" revMinor="2" date="2026-12-01T00:00:00" description="ODD Reachability Proof Scenario" author="ModelScript"/>
  <Entities>
    <ScenarioObject name="Ego">
      <Vehicle name="Ego" vehicleCategory="car"/>
    </ScenarioObject>
    <ScenarioObject name="Lead">
      <Vehicle name="Lead" vehicleCategory="car"/>
    </ScenarioObject>
  </Entities>
  <Storyboard>
    <Init>
      <Actions>
        <Private entityRef="Ego">
          <PrivateAction>
            <TeleportAction>
              <Position><LanePosition roadId="1" laneId="-1" s="0.0"/></Position>
            </TeleportAction>
          </PrivateAction>
          <PrivateAction>
            <LongitudinalAction>
              <SpeedAction>
                <SpeedActionDynamics dynamicsShape="step" value="0.0" dynamicsDimension="time"/>
                <SpeedActionTarget><AbsoluteTargetSpeed value="18.0"/></SpeedActionTarget>
              </SpeedAction>
            </LongitudinalAction>
          </PrivateAction>
        </Private>
        <Private entityRef="Lead">
          <PrivateAction>
            <TeleportAction>
              <Position><LanePosition roadId="1" laneId="-1" s="90.0"/></Position>
            </TeleportAction>
          </PrivateAction>
          <PrivateAction>
            <LongitudinalAction>
              <SpeedAction>
                <SpeedActionDynamics dynamicsShape="step" value="0.0" dynamicsDimension="time"/>
                <SpeedActionTarget><AbsoluteTargetSpeed value="20.0"/></SpeedActionTarget>
              </SpeedAction>
            </LongitudinalAction>
          </PrivateAction>
        </Private>
      </Actions>
    </Init>
  </Storyboard>
</OpenSCENARIO>`;

const GENTLE_CURVE_XODR = `<?xml version="1.0" encoding="UTF-8"?>
<OpenDRIVE>
  <header revMajor="1" revMinor="6" name="GentleCurve" version="1.0"/>
  <road name="MainRoad" length="300.0" id="1" junction="-1">
    <planView>
      <geometry s="0.0" x="0.0" y="0.0" hdg="0.0" length="300.0">
        <spiral curvStart="0.0" curvEnd="0.005"/>
      </geometry>
    </planView>
    <lanes>
      <laneSection s="0.0">
        <center><lane id="0" type="none" level="false"/></center>
        <right>
          <lane id="-1" type="driving" level="false">
            <width sOffset="0.0" a="3.5" b="0.0" c="0.0" d="0.0"/>
          </lane>
        </right>
      </laneSection>
    </lanes>
  </road>
</OpenDRIVE>`;

test("ODD Reachability Proof: certifies safe ODD as PROVEN_SAFE with Ed25519 signed proof manifest", () => {
  const doc = parseOpenScenario(HIGHWAY_SCENARIO_XOSC, "safe_odd.xosc");
  const roadNetwork = parseOpenDrive(GENTLE_CURVE_XODR, "gentle_curve.xodr");
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");

  const proof = verifyOddReachability(doc, {
    egoSpeedRange: [14.0, 18.0],
    initialGapRange: [85.0, 110.0],
    leadSpeedRange: [19.0, 22.0],
    leadBrakingDecelRange: [0.0, 3.0],
    frictionMuRange: [0.8, 0.9],
    roadNetwork,
    duration: 5.0,
    stepSize: 0.1,
    signing: {
      algorithm: "ed25519",
      privateKey,
      publicKey,
    },
    gitCommitSha: "deadbeef1234",
  });

  assert.equal(proof.verdict, "PROVEN_SAFE");
  assert.ok(proof.minGapLowerBound > 4.0);
  assert.ok(proof.minRssMarginLowerBound >= 0);
  assert.ok(proof.minFrictionMarginLowerBound >= 0);
  assert.ok(proof.tube.length > 0);
  assert.equal(proof.counterexampleParams, undefined);

  assert.equal(proof.proofManifest.isCertifiedCompliant, true);
  assert.equal(proof.proofManifest.signatureAlgorithm, "ed25519");
  assert.equal(proof.proofManifest.items[0]?.verificationStatus, "CERTIFIED_SAFE");
  assert.equal(proof.proofManifest.items[0]?.engine, "odd_interval_zonotope");
  assert.equal(proof.proofManifest.items[0]?.rigor, "float-sound");

  const verification = ProofManifestGenerator.verifyManifest(proof.proofManifest);
  assert.equal(verification.isValid, true);
});

test("ODD Reachability Proof: refutes unsafe ODD as FALSIFIED and marks manifest non-compliant", () => {
  const doc = parseOpenScenario(HIGHWAY_SCENARIO_XOSC, "unsafe_odd.xosc");
  const roadNetwork = parseOpenDrive(GENTLE_CURVE_XODR, "gentle_curve.xodr");

  const proof = verifyOddReachability(doc, {
    egoSpeedRange: [25.0, 32.0],
    initialGapRange: [15.0, 35.0],
    leadSpeedRange: [10.0, 15.0],
    leadBrakingDecelRange: [0.0, 3.0],
    roadNetwork,
    duration: 5.0,
    stepSize: 0.1,
  });

  assert.equal(proof.verdict, "FALSIFIED");
  assert.ok(proof.counterexampleParams !== undefined);
  assert.equal(proof.proofManifest.isCertifiedCompliant, false);
  assert.equal(proof.proofManifest.items[0]?.verificationStatus, "FALSIFIED");

  const verification = ProofManifestGenerator.verifyManifest(proof.proofManifest);
  assert.equal(verification.isValid, true);
});
