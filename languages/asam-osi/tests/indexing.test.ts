// SPDX-License-Identifier: AGPL-3.0-or-later

import { UnifiedWorkspace } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { canIndexOsi, getAllOsiModels, getOsiModel, indexOsiInput } from "../src/indexing.js";
import { asamOsiLanguage } from "../src/language.js";
import { encodeOsiTrace } from "../src/parser/osi-protobuf.js";
import { createOsiTggTransformer, osiTggPlan } from "../src/tgg/index.js";

describe("ASAM OSI Workspace Indexing, Language Plugin, and TGG", () => {
  const traceBytes = encodeOsiTrace([
    {
      version: { versionMajor: 3, versionMinor: 6, versionPatch: 0 },
      timestamp: { seconds: 1, nanos: 0 },
      hostVehicleId: 1,
      lanes: [{ id: 10, isHostVehicleLane: true }],
      stationaryObjects: [],
      movingObjects: [
        {
          id: 1,
          type: "CAR",
          assignedLaneIds: [10],
          base: {
            dimension: { length: 4.5, width: 2.0, height: 1.5 },
            position: { x: 0, y: 0, z: 0 },
            orientation: { roll: 0, pitch: 0, yaw: 0 },
          },
        },
      ],
    },
  ]);

  it("should declare Alpha-tier language metadata and TGG plan", () => {
    assert.equal(asamOsiLanguage.name, "asam-osi");
    assert.ok(asamOsiLanguage.fileExtensions?.includes(".osi"));
    assert.ok(asamOsiLanguage.fileExtensions?.includes(".osi.json"));
    assert.ok(osiTggPlan);
    assert.ok(createOsiTggTransformer());
  });

  it("should index binary .osi and .osi.json traces in UnifiedWorkspace", () => {
    assert.equal(canIndexOsi("scenario.osi"), true);
    assert.equal(canIndexOsi("scenario.osi.json"), true);
    assert.equal(canIndexOsi("readme.md"), false);

    const model = indexOsiInput("scenario.osi", traceBytes);
    assert.equal(model.format, "protobuf");
    assert.equal(model.frameCount, 1);
    assert.deepEqual(model.movingObjectIds, [1]);
    assert.deepEqual(model.laneIds, [10]);

    const latin1 = Array.from(traceBytes, (b) => String.fromCharCode(b)).join("");
    const ws = new UnifiedWorkspace(asamOsiLanguage);
    ws.setDocument("scenario.osi", latin1);
    const wsModel = getOsiModel(ws, "scenario.osi");
    assert.ok(wsModel);
    assert.equal(getAllOsiModels(ws).length, 1);
    assert.ok(ws.findSymbolsByName("Host_1").length >= 1);
    assert.ok(ws.findSymbolsByName("Lane_10").length >= 1);
  });
});
