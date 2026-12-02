// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import { subtract } from "../src/booleans.js";
import { ManifoldWorker } from "../src/manifold-worker.js";
import { encodeRgbaToPng, renderMeshOrthographicPng } from "../src/png-rasterizer.js";
import { box, cylinder } from "../src/primitives.js";
import { compileSolidToSimReadyUsd, validateSimReadyUsd } from "../src/usd-simready.js";

test("SimReady OpenUSD & Software PNG Rasterizer", async (t) => {
  await t.test("compileSolidToSimReadyUsd emits SimReady physics schemas and passes validateSimReadyUsd", () => {
    const bracket = subtract(
      box({ width: 40, height: 30, depth: 10 }),
      cylinder({ radius: 5, height: 14, segments: 24 }),
    );
    const usda = compileSolidToSimReadyUsd(bracket, {
      stageName: "SimBracket",
      upAxis: "Z",
      metersPerUnit: 0.001,
      density: 2700,
    });

    assert.ok(usda.startsWith("#usda 1.0"));
    assert.ok(usda.includes('def PhysicsScene "physicsScene"'));
    assert.ok(usda.includes("PhysicsRigidBodyAPI"));
    assert.ok(usda.includes("PhysicsCollisionAPI"));
    assert.ok(usda.includes("PhysicsMassAPI"));
    assert.ok(usda.includes("float physics:mass = "));
    assert.ok(usda.includes("float physics:density = 2700.0"));
    assert.ok(usda.includes("float3 physics:diagonalInertia = ("));

    const validation = validateSimReadyUsd(usda);
    assert.strictEqual(validation.valid, true, JSON.stringify(validation.checks, null, 2));
    assert.strictEqual(validation.score, 100);
    assert.ok(validation.primCount >= 3);
  });

  await t.test("validateSimReadyUsd flags missing headers, negative mass, and missing articulation roots", () => {
    const emptyRes = validateSimReadyUsd('def Xform "Empty" {}');
    assert.strictEqual(emptyRes.valid, false);
    assert.ok(emptyRes.score < 50);
    assert.strictEqual(emptyRes.primCount, 1);

    const negativeMassUsd = `#usda 1.0
(
    defaultPrim = "BadPart"
    metersPerUnit = 1.0
    upAxis = "Z"
)
def Xform "BadPart" (
    prepend apiSchemas = ["PhysicsRigidBodyAPI", "PhysicsMassAPI", "PhysicsArticulationRootAPI"]
)
{
    float physics:mass = -5.0
    def PhysicsScene "physicsScene" {}
    def PhysicsRevoluteJoint "joint0" {}
    def Mesh "geometry" (
        prepend apiSchemas = ["PhysicsCollisionAPI"]
    )
    {
        int[] faceVertexCounts = [3]
        int[] faceVertexIndices = [0, 1, 2]
        point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
    }
}
`;
    const negRes = validateSimReadyUsd(negativeMassUsd);
    assert.strictEqual(negRes.valid, false);
    const massCheck = negRes.checks.find((c) => c.name === "physics_mass");
    assert.strictEqual(massCheck?.passed, false);

    const missingArticulationUsd = negativeMassUsd
      .replace("float physics:mass = -5.0", "float physics:mass = 2.5")
      .replace(', "PhysicsArticulationRootAPI"', "");
    const artRes = validateSimReadyUsd(missingArticulationUsd);
    assert.strictEqual(artRes.valid, false);
    const artCheck = artRes.checks.find((c) => c.name === "articulation_root");
    assert.strictEqual(artCheck?.passed, false);

    const fixedArticulationUsd = missingArticulationUsd.replace(
      'prepend apiSchemas = ["PhysicsRigidBodyAPI", "PhysicsMassAPI"]',
      'prepend apiSchemas = ["PhysicsRigidBodyAPI", "PhysicsMassAPI", "PhysicsArticulationRootAPI"]',
    );
    const okRes = validateSimReadyUsd(fixedArticulationUsd);
    assert.strictEqual(okRes.valid, true, JSON.stringify(okRes.checks, null, 2));
    assert.strictEqual(okRes.score, 100);
  });

  await t.test("encodeRgbaToPng writes valid PNG signature, IHDR, IDAT, and IEND chunks", () => {
    const width = 4;
    const height = 3;
    const rgba = new Uint8Array(width * height * 4);
    for (let i = 0; i < width * height; i++) {
      rgba[i * 4] = 255;
      rgba[i * 4 + 1] = 128;
      rgba[i * 4 + 2] = 64;
      rgba[i * 4 + 3] = 255;
    }

    const png = encodeRgbaToPng(rgba, width, height);
    assert.deepStrictEqual(Array.from(png.subarray(0, 8)), [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

    const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
    assert.strictEqual(String.fromCharCode(...png.subarray(12, 16)), "IHDR");
    assert.strictEqual(view.getUint32(16, false), width);
    assert.strictEqual(view.getUint32(20, false), height);
    assert.strictEqual(String.fromCharCode(...png.subarray(png.length - 8, png.length - 4)), "IEND");
  });

  await t.test("renderMeshOrthographicPng renders 2x2 shaded Z-buffered orthographic PNG", () => {
    const plate = box({ width: 40, height: 30, depth: 8 });
    const hole = cylinder({ radius: 5, height: 12, segments: 24 });
    const bracket = subtract(plate, hole);
    const mesh = ManifoldWorker.evaluateSolid(bracket);

    const result = renderMeshOrthographicPng(mesh, {
      views: ["iso", "front", "top", "right"],
      width: 320,
      height: 240,
      showDimensions: true,
    });

    assert.strictEqual(result.width, 640);
    assert.strictEqual(result.height, 480);
    assert.ok(result.pngBytes.length > 500, "PNG output should be non-empty");
    assert.deepStrictEqual(
      Array.from(result.pngBytes.subarray(0, 8)),
      [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
      "PNG must start with \\x89PNG magic header",
    );
    assert.strictEqual(Buffer.from(result.pngBase64, "base64").byteLength, result.pngBytes.byteLength);
    assert.ok(result.metrics.volume > 0);
    assert.ok(result.metrics.triangleCount > 0);

    const cubeMesh = ManifoldWorker.evaluateSolid(box({ width: 10, height: 10, depth: 10 }));
    const cubePng = renderMeshOrthographicPng(cubeMesh, { width: 160, height: 120 });
    assert.strictEqual(cubePng.metrics.isWatertight, true);
    assert.strictEqual(cubePng.metrics.isManifold, true);
  });

  await t.test("renderMeshOrthographicPng handles empty meshes cleanly", () => {
    const emptyPng = renderMeshOrthographicPng(
      {
        vertices: new Float32Array(0),
        indices: new Uint32Array(0),
        normals: new Float32Array(0),
        faceTagIndices: new Uint32Array(0),
        tags: [],
      },
      { width: 160, height: 120 },
    );
    assert.strictEqual(emptyPng.width, 320);
    assert.strictEqual(emptyPng.height, 240);
    assert.deepStrictEqual(
      Array.from(emptyPng.pngBytes.subarray(0, 8)),
      [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    );
  });
});
