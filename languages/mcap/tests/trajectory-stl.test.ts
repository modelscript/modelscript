// SPDX-License-Identifier: AGPL-3.0-or-later

import { StlMonitor } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { encodeCdrFloat64, encodeCdrOdometry, yawToQuaternion } from "../src/parser/cdr-codec.js";
import { extractTrajectoryTrace, parseMcap } from "../src/parser/mcap-parser.js";
import { writeMcap } from "../src/parser/mcap-writer.js";

describe("MCAP TrajectoryTrace & StlMonitor Verification", () => {
  it("should extract TrajectoryTrace from CDR Float64 and Odometry topics and evaluate STL formulas", () => {
    const speeds = [10.0, 12.0, 14.0, 13.5, 11.0];
    const buf = writeMcap({
      schemas: [
        { id: 1, name: "std_msgs/msg/Float64", encoding: "ros2msg" },
        { id: 2, name: "nav_msgs/msg/Odometry", encoding: "ros2msg" },
      ],
      channels: [
        { id: 1, schemaId: 1, topic: "/ego/speed", messageEncoding: "cdr" },
        { id: 2, schemaId: 2, topic: "/ego/odom", messageEncoding: "cdr" },
      ],
      messages: speeds.flatMap((v, idx) => {
        const tNs = BigInt(1_700_000_000_000_000_000) + BigInt(idx) * 100_000_000n;
        return [
          { channelId: 1, sequence: idx + 1, logTime: tNs, data: encodeCdrFloat64(v) },
          {
            channelId: 2,
            sequence: idx + 1,
            logTime: tNs,
            data: encodeCdrOdometry({
              header: { frameId: "map" },
              childFrameId: "base_link",
              pose: { position: { x: idx * 1.2, y: 0, z: 0 }, orientation: yawToQuaternion(0) },
              twist: { linear: { x: v, y: 0, z: 0 }, angular: { x: 0, y: 0, z: 0 } },
            }),
          },
        ];
      }),
    });

    const doc = parseMcap(buf);
    const trace = extractTrajectoryTrace(doc, { "/ego/speed": "ego_speed", "/ego/odom": "odom" });

    assert.equal(trace.time.length, 5);
    assert.ok(Math.abs(trace.time[0]!) < 1e-9);
    assert.ok(Math.abs(trace.time[4]! - 0.4) < 1e-9);
    assert.ok(trace.signals["ego_speed"]);
    assert.ok(trace.signals["odom.x"]);

    const safeSpeed = StlMonitor.always(
      [0, 0.4],
      StlMonitor.and(StlMonitor.predicate("ego_speed", ">=", 8.0), StlMonitor.predicate("ego_speed", "<=", 15.0)),
    );
    const res = StlMonitor.evaluate(safeSpeed, trace);
    assert.equal(res.isSatisfied, true);
    assert.ok(Math.abs(res.robustness - 1.0) <= 1e-9);

    const exceeded = StlMonitor.always([0, 0.4], StlMonitor.predicate("ego_speed", "<=", 13.0));
    assert.equal(StlMonitor.evaluate(exceeded, trace).isSatisfied, false);
  });
});
