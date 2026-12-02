// SPDX-License-Identifier: AGPL-3.0-or-later

import { printArenaDAE } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { lowerOsiToDae } from "../src/dae/osi-to-dae.js";
import type { OsiTraceDocument } from "../src/types.js";

describe("ASAM OSI Linear-Memory DAE Lowering", () => {
  it("should lower OSI GroundTruth moving objects into DAEBuilder kinematic equations", () => {
    const doc: OsiTraceDocument = {
      format: "json",
      parseErrors: [],
      frames: [
        {
          version: { versionMajor: 3, versionMinor: 6, versionPatch: 0 },
          timestamp: { seconds: 0, nanos: 0 },
          hostVehicleId: 1,
          lanes: [{ id: 1 }],
          stationaryObjects: [],
          movingObjects: [
            {
              id: 1,
              type: "CAR",
              base: {
                dimension: { length: 4.5, width: 2.0, height: 1.5 },
                position: { x: 5.0, y: 0.0, z: 0.0 },
                orientation: { roll: 0, pitch: 0, yaw: 0.05 },
                velocity: { x: 22.0, y: 1.1, z: 0.0 },
              },
            },
            {
              id: 2,
              type: "TRUCK",
              base: {
                dimension: { length: 8.5, width: 2.5, height: 3.2 },
                position: { x: 55.0, y: 0.0, z: 0.0 },
                orientation: { roll: 0, pitch: 0, yaw: 0.0 },
                velocity: { x: 18.0, y: 0.0, z: 0.0 },
              },
            },
          ],
        },
      ],
    };

    const dae = lowerOsiToDae(doc, { modelName: "HighwayScene" });
    assert.equal(dae.varCount, 11); // time + 5*ego + 5*obj_2
    assert.equal(dae.eqCount, 10);
    assert.ok(dae.lookupVariable("ego_x") >= 0);
    assert.ok(dae.lookupVariable("obj_2_vx") >= 0);

    const printed = printArenaDAE(dae);
    assert.ok(printed.includes("der(ego_x)"));
    assert.ok(printed.includes("obj_2_vx"));
  });
});
