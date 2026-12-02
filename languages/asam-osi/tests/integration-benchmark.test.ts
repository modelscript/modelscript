// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseOpenScenario, simulateScenario } from "@modelscript/openscenario";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { lowerOsiToDae } from "../src/dae/osi-to-dae.js";
import { lintOsi } from "../src/lints/osi-linter.js";
import { parseOsi } from "../src/parser/osi-parser.js";
import { encodeOsiTrace } from "../src/parser/osi-protobuf.js";
import { osiTraceToOpenScenario } from "../src/projections/osi-openscenario.js";
import type { OsiGroundTruth } from "../src/types.js";

describe("ASAM OSI End-to-End Integration & Benchmark", () => {
  it("should encode, parse, lint, lower to DAE, and simulate a 100-frame multi-vehicle OSI protobuf trace within tolerance", () => {
    const n = 100;
    const frames: OsiGroundTruth[] = [];
    for (let i = 0; i < n; i++) {
      const t = i * 0.05;
      const sec = Math.floor(t);
      const nanos = Math.round((t - sec) * 1e9);
      const egoSpeed = t < 2.0 ? 22.0 : 16.0;
      const egoX = t < 2.0 ? 22.0 * t : 44.0 + 16.0 * (t - 2.0);
      frames.push({
        version: { versionMajor: 3, versionMinor: 6, versionPatch: 0 },
        timestamp: { seconds: sec, nanos },
        hostVehicleId: 1,
        lanes: [{ id: 1, isHostVehicleLane: true }],
        stationaryObjects: [],
        movingObjects: [
          {
            id: 1,
            type: "CAR",
            assignedLaneIds: [1],
            base: {
              dimension: { length: 4.5, width: 2.0, height: 1.5 },
              position: { x: egoX, y: 0, z: 0 },
              orientation: { roll: 0, pitch: 0, yaw: 0 },
              velocity: { x: egoSpeed, y: 0, z: 0 },
            },
          },
          {
            id: 2,
            type: "TRUCK",
            assignedLaneIds: [1],
            base: {
              dimension: { length: 9.0, width: 2.5, height: 3.3 },
              position: { x: 60.0 + 16.0 * t, y: 0, z: 0 },
              orientation: { roll: 0, pitch: 0, yaw: 0 },
              velocity: { x: 16.0, y: 0, z: 0 },
            },
          },
        ],
      });
    }

    const bin = encodeOsiTrace(frames);
    const parsed = parseOsi(bin);
    assert.equal(parsed.frames.length, n);
    assert.equal(lintOsi(parsed).length, 0);

    const maxPosErr = parsed.frames.reduce((acc, f, idx) => {
      return Math.max(
        acc,
        Math.abs(f.movingObjects[0]!.base.position.x - frames[idx]!.movingObjects[0]!.base.position.x),
      );
    }, 0);
    assert.ok(maxPosErr <= 1e-12);

    const dae = lowerOsiToDae(parsed);
    assert.ok(dae.lookupVariable("ego_x") >= 0);

    const xosc = osiTraceToOpenScenario(parsed);
    const sim = simulateScenario(parseOpenScenario(xosc), { duration: 4.0, stepSize: 0.1 });
    assert.equal(sim.hasCollision, false);
  });
});
