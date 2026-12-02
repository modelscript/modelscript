// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseOsi } from "../src/parser/osi-parser.js";

describe("ASAM OSI .osi.json Parser", () => {
  it("should parse single GroundTruth, frames array, and SensorView JSON payloads", () => {
    const jsonTrace = JSON.stringify({
      frames: [
        {
          version: { version_major: 3, version_minor: 5, version_patch: 0 },
          timestamp: { seconds: 1, nanos: 0 },
          host_vehicle_id: { value: 7 },
          moving_object: [
            {
              id: { value: 7 },
              type: "TYPE_CAR",
              assigned_lane_id: [{ value: 1 }],
              base: {
                dimension: { length: 4.5, width: 1.9, height: 1.5 },
                position: { x: 10, y: 0, z: 0 },
                orientation: { roll: 0, pitch: 0, yaw: 0.1 },
                velocity: { x: 15, y: 0, z: 0 },
              },
            },
          ],
          lane: [{ id: { value: 1 }, classification: { isHostVehicleLane: true } }],
        },
      ],
    });

    const doc = parseOsi(jsonTrace);
    assert.equal(doc.format, "json");
    assert.equal(doc.parseErrors.length, 0);
    assert.equal(doc.frames.length, 1);
    assert.equal(doc.frames[0]?.hostVehicleId, 7);
    assert.equal(doc.frames[0]?.movingObjects[0]?.type, "CAR");
    assert.deepEqual(doc.frames[0]?.movingObjects[0]?.assignedLaneIds, [1]);

    const sensorViewJson = JSON.stringify({
      version: { versionMajor: 3, versionMinor: 6, versionPatch: 0 },
      timestamp: { seconds: 2, nanos: 0 },
      sensorId: 100,
      globalGroundTruth: {
        version: { versionMajor: 3, versionMinor: 6, versionPatch: 0 },
        timestamp: { seconds: 2, nanos: 0 },
        hostVehicleId: 1,
        movingObjects: [
          {
            id: 1,
            type: "TRUCK",
            base: {
              dimension: { length: 8.0, width: 2.5, height: 3.2 },
              position: { x: 0, y: 0, z: 0 },
              orientation: { roll: 0, pitch: 0, yaw: 0 },
            },
          },
        ],
      },
    });
    const svDoc = parseOsi(sensorViewJson);
    assert.equal(svDoc.frames.length, 1);
    assert.equal(svDoc.sensorViews?.length, 1);
    assert.equal(svDoc.frames[0]?.movingObjects[0]?.type, "TRUCK");
  });
});
