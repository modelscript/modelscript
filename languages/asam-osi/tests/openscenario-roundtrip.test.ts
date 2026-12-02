// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseOpenScenario, simulateScenario } from "@modelscript/openscenario";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { lintOsi } from "../src/lints/osi-linter.js";
import { openScenarioResultToOsiTrace, osiTraceToOpenScenario } from "../src/projections/osi-openscenario.js";

describe("ASAM OSI <-> OpenSCENARIO Round-Trip", () => {
  it("should convert OpenSCENARIO simulation results to OSI trace, lint cleanly, and project back to .xosc", () => {
    const xosc = `<?xml version="1.0" encoding="UTF-8"?>
<OpenSCENARIO>
  <FileHeader revMajor="1" revMinor="2" date="2026-12-01T00:00:00" description="Cut-in" author="Test"/>
  <Entities>
    <ScenarioObject name="Ego"><Vehicle name="Ego" vehicleCategory="car"/></ScenarioObject>
    <ScenarioObject name="Lead"><Vehicle name="Lead" vehicleCategory="car"/></ScenarioObject>
  </Entities>
  <Storyboard>
    <Init>
      <Actions>
        <Private entityRef="Ego">
          <PrivateAction><TeleportAction><Position><WorldPosition x="0" y="0" z="0"/></Position></TeleportAction></PrivateAction>
          <PrivateAction><LongitudinalAction><SpeedAction><SpeedActionDynamics dynamicsShape="step" value="0" dynamicsDimension="time"/><SpeedActionTarget><AbsoluteTargetSpeed value="20"/></SpeedActionTarget></SpeedAction></LongitudinalAction></PrivateAction>
        </Private>
        <Private entityRef="Lead">
          <PrivateAction><TeleportAction><Position><WorldPosition x="40" y="0" z="0"/></Position></TeleportAction></PrivateAction>
          <PrivateAction><LongitudinalAction><SpeedAction><SpeedActionDynamics dynamicsShape="step" value="0" dynamicsDimension="time"/><SpeedActionTarget><AbsoluteTargetSpeed value="18"/></SpeedActionTarget></SpeedAction></LongitudinalAction></PrivateAction>
        </Private>
      </Actions>
    </Init>
    <Story name="S1"><Act name="A1"><ManeuverGroup maximumExecutionCount="1" name="MG1"><Actors selectTriggeringEntities="false"><EntityRef entityRef="Ego"/></Actors><Maneuver name="M1"/></ManeuverGroup></Act></Story>
  </Storyboard>
</OpenSCENARIO>`;

    const simRes = simulateScenario(parseOpenScenario(xosc), { duration: 2.0, stepSize: 0.2 });
    const osiTrace = openScenarioResultToOsiTrace(simRes);

    assert.equal(osiTrace.frames.length, simRes.trajectory.length);
    assert.equal(lintOsi(osiTrace).length, 0);

    const roundTripXosc = osiTraceToOpenScenario(osiTrace);
    assert.ok(roundTripXosc.includes("<OpenSCENARIO>"));

    const reparsed = parseOpenScenario(roundTripXosc);
    assert.ok(reparsed.entities.has("Ego"));
    const simRes2 = simulateScenario(reparsed, { duration: 2.0, stepSize: 0.2 });
    assert.equal(simRes2.hasCollision, false);
  });
});
