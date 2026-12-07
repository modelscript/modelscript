// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import {
  boundarySurface,
  computeBendAllowance,
  computeMeshVolume,
  defaultProprietaryCadTranslators,
  evaluateBoundarySurfaceMesh,
  evaluateGuideLoftMesh,
  evaluateThickenSurfaceMesh,
  exportFlatPatternToDxf,
  exportFlatPatternToSvg,
  importGltfJsonMesh,
  importIgesMesh,
  importThreeMfMesh,
  ManifoldWorker,
  sheetMetalBase,
  sheetMetalFlange,
  thicken,
  unfoldSheetMetalToFlatPattern,
} from "../src/index.js";

console.log("=== Testing Tier 3: Sheet Metal, Surfacing & CAD Importers ===");

{
  // 1. Sheet Metal Bend Allowance, Unfolding & SVG/DXF Flat Patterns
  const ba = computeBendAllowance(90, 2, 2, 0.44);
  assert(Math.abs(ba - (Math.PI / 2) * (2 + 0.44 * 2)) < 1e-6);

  const flat = unfoldSheetMetalToFlatPattern(
    100,
    50,
    2,
    [
      { id: "fl_n", side: "north", length: 20, angleDeg: 90, bendRadius: 2, direction: "up" },
      { id: "fl_e", side: "east", length: 15, angleDeg: 90, bendRadius: 2, direction: "down" },
    ],
    0.44,
  );
  assert.strictEqual(flat.bendLines.length, 2);
  assert(flat.totalHeight > 70 && flat.totalWidth > 115);
  assert(exportFlatPatternToSvg(flat).includes("<polygon"));
  assert(exportFlatPatternToDxf(flat).includes("BEND_UP"));

  const sm3d = sheetMetalFlange(sheetMetalBase(40, 30, 2), "north", 15);
  assert(computeMeshVolume(ManifoldWorker.evaluateSolid(sm3d)) > 1000);

  // 2. Class-A Surfacing: Boundary Coons Patch, Guide Loft, Thicken
  const bSurf = evaluateBoundarySurfaceMesh(
    [
      [0, 0, 0],
      [10, 0, 1],
    ],
    [
      [0, 10, 0],
      [10, 10, 2],
    ],
    [
      [0, 0, 0],
      [0, 10, 0],
    ],
    [
      [10, 0, 1],
      [10, 10, 2],
    ],
    8,
    8,
  );
  assert(bSurf.vertices.length > 0 && bSurf.indices.length > 0);
  const thickened = evaluateThickenSurfaceMesh(bSurf, 2.0);
  assert(computeMeshVolume(thickened) > 50, "Expected thickened boundary surface to enclose positive volume");

  const solidThick = thicken(
    boundarySurface(
      [
        [0, 0, 0],
        [10, 0, 0],
      ],
      [
        [0, 10, 0],
        [10, 10, 0],
      ],
      [
        [0, 0, 0],
        [0, 10, 0],
      ],
      [
        [10, 0, 0],
        [10, 10, 0],
      ],
    ),
    2.0,
  );
  assert(computeMeshVolume(ManifoldWorker.evaluateSolid(solidThick)) > 50);

  const gLoft = evaluateGuideLoftMesh(
    [
      {
        z: 0,
        polygon: [
          [-2, -2],
          [2, -2],
          [2, 2],
          [-2, 2],
        ],
      },
      {
        z: 10,
        polygon: [
          [-1, -1],
          [1, -1],
          [1, 1],
          [-1, 1],
        ],
      },
    ],
    [
      [0, 0, 0],
      [3, 0, 5],
      [5, 0, 10],
    ],
  );
  assert(gLoft.vertices.length > 0 && gLoft.indices.length > 0);

  // 3. Importers: IGES, 3MF, glTF JSON, Proprietary Registry
  const iges = [
    `${"110,0.0,0.0,0.0,10.0,0.0,0.0;".padEnd(72, " ")}P      1`,
    `${"110,10.0,0.0,0.0,5.0,8.0,0.0;".padEnd(72, " ")}P      2`,
  ].join("\n");
  const igesRes = importIgesMesh(iges);
  assert.strictEqual(igesRes.entities.length, 2);
  assert(igesRes.mesh.indices.length >= 3);

  const mf = `<mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh>`;
  assert.strictEqual(importThreeMfMesh(mf).indices.length, 3);

  assert.strictEqual(
    importGltfJsonMesh({ positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] }).indices.length,
    3,
  );

  defaultProprietaryCadTranslators.register(".sldprt", async (name) => ({
    stepText: `ISO-10303-21;\n/* ${name} */\nEND-ISO-10303-21;`,
    suggestedMsxOverlay: `let imported = importStep("${name}");\nreturn imported;`,
  }));
  assert(defaultProprietaryCadTranslators.supports("gear.SLDPRT"));
}

console.log("✅ Tier 3 Sheet Metal, Surfacing & CAD Importer tests passed");
