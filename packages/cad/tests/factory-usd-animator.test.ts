// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import { exportTimeSampledFactoryUsda, type UsdInstancedBatch, type UsdTimeSampledTransform } from "../src/index.js";

test("exportTimeSampledFactoryUsda emits time-sampled transforms, UsdPreviewSurface PBR materials, and 1,000-instance PointInstancer", async (t) => {
  await t.test("time-sampled transforms and UsdPreviewSurface PBR materials with mm -> m conversion", () => {
    const animatedPrims: UsdTimeSampledTransform[] = [
      {
        primPath: "/FactoryCell/Conveyor_01/PalletCarrier",
        pbrColorRgb: [0.15, 0.45, 0.85],
        metallic: 0.85,
        roughness: 0.25,
        samples: [
          { timeSec: 2.0, translateMm: [2500, 500, 1000], rotateDeg: [0, 0, 90] },
          { timeSec: 0.0, translateMm: [0, 500, 1000], rotateDeg: [0, 0, 0] },
        ],
      },
      {
        primPath: "/FactoryCell/Conveyor_01/GateArm",
        samples: [
          { timeSec: 0.0, translateMm: [100, 0, 0] },
          { timeSec: 1.5, translateMm: [100, 0, 750] },
        ],
      },
    ];

    const usda = exportTimeSampledFactoryUsda({
      stageName: "FactoryCell",
      fps: 30,
      durationSec: 2.0,
      animatedPrims,
    });

    assert.ok(usda.startsWith("#usda 1.0"));
    assert.ok(usda.includes('defaultPrim = "FactoryCell"'));
    assert.ok(usda.includes("startTimeCode = 0"));
    assert.ok(usda.includes("endTimeCode = 60"));
    assert.ok(usda.includes("timeCodesPerSecond = 30.0"));
    assert.ok(usda.includes("metersPerUnit = 1.0"));

    // PBR material shader + binding
    assert.ok(usda.includes('uniform token info:id = "UsdPreviewSurface"'));
    assert.ok(usda.includes("color3f inputs:diffuseColor = (0.15, 0.45, 0.85)"));
    assert.ok(usda.includes("float inputs:metallic = 0.85"));
    assert.ok(usda.includes("float inputs:roughness = 0.25"));
    assert.ok(usda.includes('prepend apiSchemas = ["MaterialBindingAPI"]'));
    assert.ok(usda.includes("rel material:binding = </FactoryCell/Materials/Mat_0_PalletCarrier>"));

    // Sorted timeSamples with mm -> m conversion (2500mm -> 2.5m, 500mm -> 0.5m, 1000mm -> 1.0m)
    assert.ok(usda.includes("double3 xformOp:translate.timeSamples = {"));
    const idx0 = usda.indexOf("0: (0.0, 0.5, 1.0),");
    const idx60 = usda.indexOf("60: (2.5, 0.5, 1.0),");
    assert.ok(idx0 !== -1, "Should contain t=0 translated sample in meters");
    assert.ok(idx60 !== -1 && idx60 > idx0, "Should sort samples chronologically");

    assert.ok(usda.includes("float3 xformOp:rotateXYZ.timeSamples = {"));
    assert.ok(usda.includes("60: (0.0, 0.0, 90.0),"));
    assert.ok(usda.includes('uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:rotateXYZ"]'));

    // GateArm has no rotateDeg, so only xformOp:translate should be emitted
    assert.ok(usda.includes("45: (0.1, 0.0, 0.75),"));
    assert.ok(usda.includes('uniform token[] xformOpOrder = ["xformOp:translate"]'));
  });

  await t.test("emits 1,000-instance UsdGeom.PointInstancer batch", () => {
    const positionsMm: Array<[number, number, number]> = [];
    const orientationsQuat: Array<[number, number, number, number]> = [];

    for (let i = 0; i < 1000; i++) {
      const col = i % 50;
      const row = Math.floor(i / 50);
      positionsMm.push([col * 500, row * 500, 0]);
      orientationsQuat.push([1, 0, 0, 0]);
    }

    const batch: UsdInstancedBatch = {
      primPath: "/Warehouse/FastenerGrid",
      prototypePrimPath: "/Warehouse/Prototypes/BoltM8",
      positionsMm,
      orientationsQuat,
    };

    const usda = exportTimeSampledFactoryUsda({
      stageName: "Warehouse",
      durationSec: 1.0,
      animatedPrims: [],
      instancedBatches: [batch],
    });

    assert.ok(usda.includes('def PointInstancer "FastenerGrid"'));
    assert.ok(usda.includes("rel prototypes = [</Warehouse/Prototypes/BoltM8>]"));

    const protoMatch = /int\[\] protoIndices = \[([^\]]+)\]/.exec(usda);
    assert.ok(protoMatch?.[1], "Should emit protoIndices array");
    const protoTokens = protoMatch[1].split(",").map((s) => s.trim());
    assert.equal(protoTokens.length, 1000);
    assert.ok(protoTokens.every((tok) => tok === "0"));

    const posMatch = /point3f\[\] positions = \[([^\]]+)\]/.exec(usda);
    assert.ok(posMatch?.[1], "Should emit positions array");
    const posTuples = posMatch[1].match(/\([^)]+\)/g) ?? [];
    assert.equal(posTuples.length, 1000);
    assert.equal(posTuples[0], "(0.0, 0.0, 0.0)");
    // Index 999: col=49 -> 24500mm = 24.5m, row=19 -> 9500mm = 9.5m
    assert.equal(posTuples[999], "(24.5, 9.5, 0.0)");

    const orientMatch = /quath\[\] orientations = \[([^\]]+)\]/.exec(usda);
    assert.ok(orientMatch?.[1], "Should emit orientations array");
    const orientTuples = orientMatch[1].match(/\([^)]+\)/g) ?? [];
    assert.equal(orientTuples.length, 1000);
  });
});
