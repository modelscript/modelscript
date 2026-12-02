// SPDX-License-Identifier: AGPL-3.0-or-later

import { evaluateGeometry, parseOpenDrive } from "@modelscript/opendrive";
import assert from "node:assert/strict";
import test from "node:test";
import { parseOpenScenario, sampleRoadPose, simulateScenario } from "../src/index.js";

const CLOTHOID_XODR = `<?xml version="1.0" encoding="UTF-8"?>
<OpenDRIVE>
  <header revMajor="1" revMinor="6" name="ClothoidCurveTest" version="1.0"/>
  <road name="CurvedHighway" length="300.0" id="1" junction="-1">
    <planView>
      <geometry s="0.0" x="0.0" y="0.0" hdg="0.0" length="100.0">
        <line/>
      </geometry>
      <geometry s="100.0" x="100.0" y="0.0" hdg="0.0" length="200.0">
        <spiral curvStart="0.0" curvEnd="0.02"/>
      </geometry>
    </planView>
    <lanes>
      <laneSection s="0.0">
        <center>
          <lane id="0" type="none" level="false"/>
        </center>
        <right>
          <lane id="-1" type="driving" level="false">
            <width sOffset="0.0" a="3.5" b="0.0" c="0.0" d="0.0"/>
          </lane>
          <lane id="-2" type="driving" level="false">
            <width sOffset="0.0" a="3.5" b="0.0" c="0.0" d="0.0"/>
          </lane>
        </right>
      </laneSection>
    </lanes>
  </road>
</OpenDRIVE>`;

const CURVE_SCENARIO_XOSC = `<?xml version="1.0" encoding="UTF-8"?>
<OpenSCENARIO>
  <FileHeader revMajor="1" revMinor="2" date="2026-12-01T00:00:00" description="Clothoid Curve Lateral Friction Test" author="ModelScript"/>
  <ParameterDeclarations>
    <ParameterDeclaration name="EgoSpeed" parameterType="double" value="30.0"/>
    <ParameterDeclaration name="LeadSpeed" parameterType="double" value="30.0"/>
  </ParameterDeclarations>
  <RoadNetwork>
    <LogicFile filepath="clothoid_highway.xodr"/>
  </RoadNetwork>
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
              <Position>
                <LanePosition roadId="1" laneId="-1" s="50.0"/>
              </Position>
            </TeleportAction>
          </PrivateAction>
          <PrivateAction>
            <LongitudinalAction>
              <SpeedAction>
                <SpeedActionDynamics dynamicsShape="step" value="0.0" dynamicsDimension="time"/>
                <SpeedActionTarget>
                  <AbsoluteTargetSpeed value="$EgoSpeed"/>
                </SpeedActionTarget>
              </SpeedAction>
            </LongitudinalAction>
          </PrivateAction>
        </Private>
        <Private entityRef="Lead">
          <PrivateAction>
            <TeleportAction>
              <Position>
                <LanePosition roadId="1" laneId="-1" s="140.0"/>
              </Position>
            </TeleportAction>
          </PrivateAction>
          <PrivateAction>
            <LongitudinalAction>
              <SpeedAction>
                <SpeedActionDynamics dynamicsShape="step" value="0.0" dynamicsDimension="time"/>
                <SpeedActionTarget>
                  <AbsoluteTargetSpeed value="$LeadSpeed"/>
                </SpeedActionTarget>
              </SpeedAction>
            </LongitudinalAction>
          </PrivateAction>
        </Private>
      </Actions>
    </Init>
  </Storyboard>
</OpenSCENARIO>`;

test("OpenDRIVE + OpenSCENARIO Coupling: extracts LogicFile and tracks Frenet-to-Cartesian clothoid pose", () => {
  const xodr = parseOpenDrive(CLOTHOID_XODR, "clothoid_highway.xodr");
  const xosc = parseOpenScenario(CURVE_SCENARIO_XOSC, "curve.xosc");

  assert.equal(xosc.roadNetworkFile, "clothoid_highway.xodr");

  const res = simulateScenario(xosc, {
    duration: 5.0,
    stepSize: 0.1,
    roadNetwork: xodr,
    parameterOverrides: { EgoSpeed: 20.0, LeadSpeed: 20.0 },
  });

  const egoFinal = res.finalStates["Ego"];
  assert.ok(egoFinal);
  assert.ok(egoFinal.s !== undefined && egoFinal.s > 140.0);
  assert.equal(egoFinal.t, -1.75);
  assert.ok(egoFinal.curvature !== undefined && egoFinal.curvature > 0);
  assert.ok(egoFinal.heading !== undefined && egoFinal.heading > 0);

  // Verify exact pose matches @modelscript/opendrive evaluateGeometry + Frenet lateral offset
  const road = xodr.roads[0]!;
  const spiralGeom = road.planView[1]!;
  const refPose = evaluateGeometry(spiralGeom, egoFinal.s! - spiralGeom.s);
  const expectedPose = sampleRoadPose(road, egoFinal.s!, -1.75);
  assert.ok(Math.abs(egoFinal.x - expectedPose.x) < 1e-6);
  assert.ok(Math.abs(egoFinal.y - expectedPose.y) < 1e-6);
  assert.ok(Math.abs(egoFinal.x - (refPose.x - -1.75 * Math.sin(refPose.hdg))) < 1e-6);
  assert.ok(Math.abs(egoFinal.y - (refPose.y + -1.75 * Math.cos(refPose.hdg))) < 1e-6);

  // Headway along curved road remains ~90 m (both at same speed on same road)
  assert.ok(Math.abs(res.minDistance - 90.0) < 1e-6);
});

test("OpenDRIVE + OpenSCENARIO Coupling: detects LATERAL_FRICTION_EXCEEDED at high speed vs safe at lower speed", () => {
  const xodr = parseOpenDrive(CLOTHOID_XODR, "clothoid_highway.xodr");
  const xosc = parseOpenScenario(CURVE_SCENARIO_XOSC, "curve.xosc");

  // At 30 m/s, at end of spiral k=0.02 => a_lat = 900 * 0.02 = 18 m/s^2 > 0.85 * 9.81 = 8.3385 m/s^2
  const unsafeRes = simulateScenario(xosc, {
    duration: 8.0,
    stepSize: 0.1,
    roadNetwork: xodr,
    frictionMu: 0.85,
    parameterOverrides: { EgoSpeed: 30.0 },
  });
  const latViolations = unsafeRes.violations.filter((v) => v.kind === "LATERAL_FRICTION_EXCEEDED");
  assert.ok(latViolations.length > 0, "Expected LATERAL_FRICTION_EXCEEDED at 30 m/s on clothoid");

  // At 15 m/s, max a_lat <= 225 * 0.02 = 4.5 m/s^2 < 8.3385 m/s^2 -> safe
  const safeRes = simulateScenario(xosc, {
    duration: 8.0,
    stepSize: 0.1,
    roadNetwork: xodr,
    frictionMu: 0.85,
    parameterOverrides: { EgoSpeed: 15.0, LeadSpeed: 15.0 },
  });
  const safeLatViolations = safeRes.violations.filter((v) => v.kind === "LATERAL_FRICTION_EXCEEDED");
  assert.equal(safeLatViolations.length, 0, "Expected zero lateral friction violations at 15 m/s");
});
