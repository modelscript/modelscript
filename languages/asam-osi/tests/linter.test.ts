// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { lintOsi } from "../src/lints/osi-linter.js";
import { parseOsi } from "../src/parser/osi-parser.js";
import type { OsiTraceDocument } from "../src/types.js";

describe("ASAM OSI Linter (M9751-M9760)", () => {
  it("should pass cleanly with zero diagnostics on a valid OSI trace", () => {
    const doc: OsiTraceDocument = {
      format: "json",
      parseErrors: [],
      frames: [
        {
          version: { versionMajor: 3, versionMinor: 6, versionPatch: 0 },
          timestamp: { seconds: 0, nanos: 0 },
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
                position: { x: 0, y: 0, z: 0 },
                orientation: { roll: 0, pitch: 0, yaw: 0 },
                velocity: { x: 20, y: 0, z: 0 },
              },
            },
          ],
        },
        {
          version: { versionMajor: 3, versionMinor: 6, versionPatch: 0 },
          timestamp: { seconds: 0, nanos: 100_000_000 },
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
                position: { x: 2, y: 0, z: 0 },
                orientation: { roll: 0, pitch: 0, yaw: 0 },
                velocity: { x: 20, y: 0, z: 0 },
              },
            },
          ],
        },
      ],
    };
    assert.equal(lintOsi(doc).length, 0);
  });

  it("should report M9751 malformed wire/json and M9760 empty trace", () => {
    const badJson = parseOsi("{not-valid-json");
    const diags1 = lintOsi(badJson);
    assert.ok(diags1.some((d) => d.code === "M9751"));
    assert.ok(diags1.some((d) => d.code === "M9760"));

    const badBin = parseOsi(new Uint8Array([0xff, 0x00]));
    assert.ok(lintOsi(badBin).some((d) => d.code === "M9751"));
  });

  it("should report M9752 missing version/timestamp, M9753 missing host, M9754 duplicate ID, M9755 non-monotonic timestamp", () => {
    const doc: OsiTraceDocument = {
      format: "json",
      parseErrors: [],
      frames: [
        {
          // missing version & timestamp -> M9752
          hostVehicleId: 99, // not in movingObjects -> M9753
          lanes: [],
          stationaryObjects: [],
          movingObjects: [
            {
              id: 10,
              type: "CAR",
              base: {
                dimension: { length: 4.5, width: 2.0, height: 1.5 },
                position: { x: 0, y: 0, z: 0 },
                orientation: { roll: 0, pitch: 0, yaw: 0 },
              },
            },
            {
              id: 10, // duplicate -> M9754
              type: "CAR",
              base: {
                dimension: { length: 4.5, width: 2.0, height: 1.5 },
                position: { x: 10, y: 0, z: 0 },
                orientation: { roll: 0, pitch: 0, yaw: 0 },
              },
            },
          ],
        },
        {
          version: { versionMajor: 3, versionMinor: 6, versionPatch: 0 },
          timestamp: { seconds: 5, nanos: 0 },
          hostVehicleId: 1,
          lanes: [],
          stationaryObjects: [],
          movingObjects: [
            {
              id: 1,
              type: "CAR",
              base: {
                dimension: { length: 4.5, width: 2.0, height: 1.5 },
                position: { x: 0, y: 0, z: 0 },
                orientation: { roll: 0, pitch: 0, yaw: 0 },
              },
            },
          ],
        },
        {
          version: { versionMajor: 3, versionMinor: 6, versionPatch: 0 },
          timestamp: { seconds: 4, nanos: 0 }, // retrograde -> M9755
          hostVehicleId: 1,
          lanes: [],
          stationaryObjects: [],
          movingObjects: [
            {
              id: 1,
              type: "CAR",
              base: {
                dimension: { length: 4.5, width: 2.0, height: 1.5 },
                position: { x: 0, y: 0, z: 0 },
                orientation: { roll: 0, pitch: 0, yaw: 0 },
              },
            },
          ],
        },
      ],
    };

    const diags = lintOsi(doc);
    assert.ok(diags.some((d) => d.code === "M9752"));
    assert.ok(diags.some((d) => d.code === "M9753"));
    assert.ok(diags.some((d) => d.code === "M9754"));
    assert.ok(diags.some((d) => d.code === "M9755"));
  });

  it("should report M9756 NaN/Inf, M9757 non-positive dimensions, M9758 invalid ISO 8855 angle, M9759 unreferenced lane ID", () => {
    const doc: OsiTraceDocument = {
      format: "json",
      parseErrors: [],
      frames: [
        {
          version: { versionMajor: 3, versionMinor: 6, versionPatch: 0 },
          timestamp: { seconds: 1, nanos: 0 },
          hostVehicleId: 1,
          lanes: [{ id: 1 }],
          stationaryObjects: [],
          movingObjects: [
            {
              id: 1,
              type: "CAR",
              assignedLaneIds: [999], // M9759
              base: {
                dimension: { length: -4.5, width: 2.0, height: 1.5 }, // M9757
                position: { x: Number.NaN, y: 0, z: 0 }, // M9756
                orientation: { roll: 0, pitch: 0, yaw: 7.5 }, // M9758 (> 2*PI)
                velocity: { x: 10, y: 0, z: 0 },
              },
            },
          ],
        },
      ],
    };

    const diags = lintOsi(doc);
    assert.ok(diags.some((d) => d.code === "M9756"));
    assert.ok(diags.some((d) => d.code === "M9757"));
    assert.ok(diags.some((d) => d.code === "M9758"));
    assert.ok(diags.some((d) => d.code === "M9759"));
  });
});
