// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import {
  buildComfortEnvelopeFormula,
  buildNoCollisionFormula,
  buildRssSafetyFormula,
  evaluateScenarioStl,
  falsifyScenario,
  parseOpenScenario,
  simulateScenario,
} from "../src/index.js";

const PARAM_HIGHWAY_SCENARIO = `<?xml version="1.0" encoding="UTF-8"?>
<OpenSCENARIO>
  <FileHeader revMajor="1" revMinor="2" date="2026-12-01T00:00:00" description="Parameterized Highway Car Following" author="ModelScript"/>
  <ParameterDeclarations>
    <ParameterDeclaration name="EgoSpeed" parameterType="double" value="22.0"/>
    <ParameterDeclaration name="LeadX" parameterType="double" value="60.0"/>
    <ParameterDeclaration name="LeadSpeed" parameterType="double" value="20.0"/>
  </ParameterDeclarations>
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
              <Position><WorldPosition x="0.0" y="0.0" z="0.0"/></Position>
            </TeleportAction>
          </PrivateAction>
          <PrivateAction>
            <LongitudinalAction>
              <SpeedAction>
                <SpeedActionDynamics dynamicsShape="step" value="0.0" dynamicsDimension="time"/>
                <SpeedActionTarget><AbsoluteTargetSpeed value="$EgoSpeed"/></SpeedActionTarget>
              </SpeedAction>
            </LongitudinalAction>
          </PrivateAction>
        </Private>
        <Private entityRef="Lead">
          <PrivateAction>
            <TeleportAction>
              <Position><WorldPosition x="$LeadX" y="0.0" z="0.0"/></Position>
            </TeleportAction>
          </PrivateAction>
          <PrivateAction>
            <LongitudinalAction>
              <SpeedAction>
                <SpeedActionDynamics dynamicsShape="step" value="0.0" dynamicsDimension="time"/>
                <SpeedActionTarget><AbsoluteTargetSpeed value="$LeadSpeed"/></SpeedActionTarget>
              </SpeedAction>
            </LongitudinalAction>
          </PrivateAction>
        </Private>
      </Actions>
    </Init>
  </Storyboard>
</OpenSCENARIO>`;

test("STL Falsification: discovers collision/RSS counterexample on unsafe box and emits replayable XOSC", () => {
  const doc = parseOpenScenario(PARAM_HIGHWAY_SCENARIO, "highway.xosc");

  const falsifyRes = falsifyScenario(doc, {
    domains: [
      { name: "EgoSpeed", min: 20.0, max: 35.0 },
      { name: "LeadX", min: 25.0, max: 70.0 },
      { name: "LeadSpeed", min: 10.0, max: 20.0 },
    ],
    duration: 5.0,
    stepSize: 0.1,
    maxEvaluations: 50,
    seed: 123,
  });

  assert.equal(falsifyRes.status, "FALSIFIED");
  assert.ok(falsifyRes.worstRobustness < 0, `Expected negative robustness, got ${falsifyRes.worstRobustness}`);
  assert.ok(falsifyRes.counterexampleXosc, "Expected counterexample XML output");

  // Re-parse counterexample XML and confirm it reproduces STL violation
  const ceDoc = parseOpenScenario(falsifyRes.counterexampleXosc!, "counterexample.xosc");
  const ceSim = simulateScenario(ceDoc, { duration: 5.0, stepSize: 0.1 });
  const ceStl = evaluateScenarioStl(ceSim);
  assert.equal(ceStl.isSatisfied, false);
  assert.ok(ceStl.minRobustness < 0);
});

test("STL Falsification: safe parameter box passes all STL safety & comfort specs with positive robustness", () => {
  const doc = parseOpenScenario(PARAM_HIGHWAY_SCENARIO, "highway_safe.xosc");
  const duration = 4.0;

  const specs = [
    { name: "no_collision", formula: buildNoCollisionFormula(duration) },
    { name: "rss_safety", formula: buildRssSafetyFormula(duration) },
    { name: "comfort", formula: buildComfortEnvelopeFormula(duration) },
  ];

  const safeRes = falsifyScenario(doc, {
    domains: [
      { name: "EgoSpeed", min: 15.0, max: 20.0 },
      { name: "LeadX", min: 80.0, max: 110.0 },
      { name: "LeadSpeed", min: 20.0, max: 25.0 },
    ],
    duration,
    stepSize: 0.1,
    maxEvaluations: 30,
    specs,
    seed: 7,
  });

  assert.equal(safeRes.status, "NO_COUNTEREXAMPLE_FOUND");
  assert.ok(safeRes.worstRobustness > 0, `Expected positive robustness, got ${safeRes.worstRobustness}`);
  assert.equal(safeRes.stlReport.isSatisfied, true);
  assert.equal(safeRes.counterexampleXosc, undefined);
});
