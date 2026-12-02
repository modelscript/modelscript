// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseOpenScenario, simulateScenario } from "@modelscript/openscenario";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { encodeCdrOdometry, yawToQuaternion } from "../src/parser/cdr-codec.js";
import { extractScenarioFromMcap, parseMcap } from "../src/parser/mcap-parser.js";
import { writeMcap } from "../src/parser/mcap-writer.js";

describe("MCAP Scenario Mining -> ASAM OpenSCENARIO -> Simulation", () => {
  it("should mine ego and lead vehicle trajectories from MCAP into valid .xosc and simulate cleanly", () => {
    const messages = [];
    for (let i = 0; i <= 20; i++) {
      const t = i * 0.2;
      const tNs = BigInt(Math.round(t * 1e9));
      const egoSpeed = t < 2.0 ? 20.0 : 14.0;
      const egoX = t < 2.0 ? 20.0 * t : 40.0 + 14.0 * (t - 2.0);
      const leadSpeed = 14.0;
      const leadX = 45.0 + leadSpeed * t;

      messages.push({
        channelId: 1,
        sequence: i + 1,
        logTime: tNs,
        data: encodeCdrOdometry({
          header: { frameId: "map" },
          childFrameId: "ego",
          pose: { position: { x: egoX, y: 0, z: 0 }, orientation: yawToQuaternion(0) },
          twist: { linear: { x: egoSpeed, y: 0, z: 0 }, angular: { x: 0, y: 0, z: 0 } },
        }),
      });

      messages.push({
        channelId: 2,
        sequence: i + 1,
        logTime: tNs,
        data: encodeCdrOdometry({
          header: { frameId: "map" },
          childFrameId: "lead",
          pose: { position: { x: leadX, y: 0, z: 0 }, orientation: yawToQuaternion(0) },
          twist: { linear: { x: leadSpeed, y: 0, z: 0 }, angular: { x: 0, y: 0, z: 0 } },
        }),
      });
    }

    const buf = writeMcap({
      schemas: [{ id: 1, name: "nav_msgs/msg/Odometry", encoding: "ros2msg" }],
      channels: [
        { id: 1, schemaId: 1, topic: "/ego/odom", messageEncoding: "cdr" },
        { id: 2, schemaId: 1, topic: "/lead/odom", messageEncoding: "cdr" },
      ],
      messages,
    });

    const doc = parseMcap(buf);
    const mined = extractScenarioFromMcap(doc, { startTimeSec: 0, endTimeSec: 4.0 });
    assert.ok(mined.xosc.includes("<OpenSCENARIO>"));
    assert.equal(mined.egoName, "Ego");
    assert.ok(mined.actorNames.includes("lead"));

    const reparsed = parseOpenScenario(mined.xosc);
    assert.ok(reparsed.entities.has("Ego"));
    assert.ok(reparsed.entities.has("lead"));

    const sim = simulateScenario(reparsed, { duration: 4.0, stepSize: 0.1 });
    assert.equal(sim.hasCollision, false);
    assert.ok((sim.finalStates["Ego"]?.speed ?? 99) <= 15.0);
  });
});
