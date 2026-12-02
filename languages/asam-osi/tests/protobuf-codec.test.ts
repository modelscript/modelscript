// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseOsi } from "../src/parser/osi-parser.js";
import {
  decodeOsiGroundTruth,
  decodeOsiTrace,
  decodeOsiTrafficUpdate,
  encodeOsiGroundTruth,
  encodeOsiTrace,
  encodeOsiTrafficUpdate,
} from "../src/parser/osi-protobuf.js";
import type { OsiGroundTruth, OsiTrafficUpdate } from "../src/types.js";

describe("ASAM OSI 3.x Zero-Dependency Protobuf Codec", () => {
  it("should round-trip GroundTruth protobuf messages with exact field numbers", () => {
    const gt: OsiGroundTruth = {
      version: { versionMajor: 3, versionMinor: 6, versionPatch: 0 },
      timestamp: { seconds: 1700000000, nanos: 250_000_000 },
      hostVehicleId: 42,
      lanes: [
        {
          id: 1,
          isHostVehicleLane: true,
          centerline: [
            { x: 0, y: 0, z: 0 },
            { x: 100, y: 0, z: 0 },
          ],
        },
      ],
      movingObjects: [
        {
          id: 42,
          type: "CAR",
          assignedLaneIds: [1],
          base: {
            dimension: { length: 4.6, width: 1.9, height: 1.45 },
            position: { x: 12.5, y: 0.2, z: 0 },
            orientation: { roll: 0, pitch: 0, yaw: 0.02 },
            velocity: { x: 25.0, y: 0.5, z: 0 },
            acceleration: { x: 1.2, y: 0, z: 0 },
          },
        },
      ],
      stationaryObjects: [
        {
          id: 900,
          base: {
            dimension: { length: 1.0, width: 1.0, height: 2.5 },
            position: { x: 50, y: -4.0, z: 0 },
          },
        },
      ],
    };

    const bytes = encodeOsiGroundTruth(gt);
    const decoded = decodeOsiGroundTruth(bytes);
    assert.deepEqual(decoded.version, gt.version);
    assert.deepEqual(decoded.timestamp, gt.timestamp);
    assert.equal(decoded.hostVehicleId, 42);
    assert.equal(decoded.movingObjects.length, 1);
    assert.equal(decoded.movingObjects[0]?.type, "CAR");
    assert.deepEqual(decoded.movingObjects[0]?.assignedLaneIds, [1]);
    assert.equal(decoded.movingObjects[0]?.base.position.x, 12.5);
    assert.equal(decoded.stationaryObjects.length, 1);
    assert.equal(decoded.lanes.length, 1);
    assert.equal(decoded.lanes[0]?.isHostVehicleLane, true);
  });

  it("should round-trip 4-byte LE length-prefixed .osi traces and TrafficUpdate messages", () => {
    const frames: OsiGroundTruth[] = [0, 1, 2].map((i) => ({
      version: { versionMajor: 3, versionMinor: 6, versionPatch: 0 },
      timestamp: { seconds: 10, nanos: i * 100_000_000 },
      hostVehicleId: 1,
      movingObjects: [
        {
          id: 1,
          type: "CAR",
          base: {
            dimension: { length: 4.5, width: 2.0, height: 1.5 },
            position: { x: i * 2.0, y: 0, z: 0 },
            orientation: { roll: 0, pitch: 0, yaw: 0 },
            velocity: { x: 20.0, y: 0, z: 0 },
          },
        },
      ],
      stationaryObjects: [],
      lanes: [],
    }));

    const traceBytes = encodeOsiTrace(frames);
    const { frames: decodedFrames, parseErrors } = decodeOsiTrace(traceBytes);
    assert.equal(parseErrors.length, 0);
    assert.equal(decodedFrames.length, 3);
    assert.equal(decodedFrames[2]?.movingObjects[0]?.base.position.x, 4.0);

    const parsedDoc = parseOsi(traceBytes);
    assert.equal(parsedDoc.format, "protobuf");
    assert.equal(parsedDoc.frames.length, 3);

    const tu: OsiTrafficUpdate = {
      version: { versionMajor: 3, versionMinor: 6, versionPatch: 0 },
      timestamp: { seconds: 10, nanos: 300_000_000 },
      update: [frames[2]!.movingObjects[0]!],
    };
    const tuBytes = encodeOsiTrafficUpdate(tu);
    const tuDecoded = decodeOsiTrafficUpdate(tuBytes);
    assert.equal(tuDecoded.update.length, 1);
    assert.equal(tuDecoded.update[0]?.base.position.x, 4.0);
  });
});
