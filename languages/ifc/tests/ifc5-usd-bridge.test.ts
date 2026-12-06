// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { compileIfcDocument, indexIfcDocument, lintIfcContent } from "../src/index.js";
import { exportIfcToIfc5Usd, importIfc5UsdToIfc4Spf } from "../src/interop/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const examplesDir = path.resolve(__dirname, "../examples");
const simpleBuildingIfc = fs.readFileSync(path.join(examplesDir, "simple-building.ifc"), "utf8");

describe("IFC5 OpenUSD (.usda) <-> IFC4 SPF Bidirectional Compiler", () => {
  it("exports simple-building.ifc to valid IFC5 .usda and round-trips back to lint-clean, compilable IFC4 SPF", () => {
    const srcIndex = indexIfcDocument(simpleBuildingIfc);
    const srcMeshes = compileIfcDocument(srcIndex, { applyVoids: true });
    assert.ok(srcMeshes.length >= 9, `Expected >= 9 compiled meshes, got ${srcMeshes.length}`);

    const usda = exportIfcToIfc5Usd(srcIndex, srcMeshes);

    // Verify OpenUSD ASCII header and ECS conventions
    assert.ok(usda.startsWith("#usda 1.0\n"), "Missing #usda 1.0 header");
    assert.ok(usda.includes('upAxis = "Z"'), "Missing upAxis = Z");
    assert.ok(usda.includes("metersPerUnit = 1.0"), "Missing metersPerUnit = 1.0");
    assert.ok(usda.includes("def Xform "), "Missing def Xform spatial hierarchy");
    assert.ok(usda.includes('def Mesh "Body"'), "Missing def Mesh geometry primitives");
    assert.ok(usda.includes('custom string ifc:class = "IFCPROJECT"'), "Missing IfcProject class");
    assert.ok(usda.includes('custom string ifc:class = "IFCSITE"'), "Missing IfcSite class");
    assert.ok(usda.includes('custom string ifc:class = "IFCBUILDING"'), "Missing IfcBuilding class");
    assert.ok(usda.includes('custom string ifc:class = "IFCBUILDINGSTOREY"'), "Missing IfcBuildingStorey class");
    assert.ok(usda.includes('custom string ifc:class = "IFCSPACE"'), "Missing IfcSpace class");
    assert.ok(usda.includes("custom double ifc:storeyElevation = 3"), "Missing ifc:storeyElevation");
    assert.ok(usda.includes('custom string ifc:globalId = "0WallSouth000000000001"'), "Missing wall GlobalId");
    assert.ok(
      usda.includes('custom string ifc:pset:Pset_WallCommon:FireRating = "2HR"'),
      "Missing Pset_WallCommon:FireRating",
    );
    assert.ok(
      usda.includes("custom double ifc:pset:Pset_WallCommon:ThermalTransmittance = 0.22"),
      "Missing Pset_WallCommon:ThermalTransmittance",
    );
    assert.ok(
      usda.includes("custom bool ifc:pset:Pset_WallCommon:IsExternal = true"),
      "Missing Pset_WallCommon:IsExternal",
    );
    assert.ok(
      usda.includes("custom double ifc:qto:Qto_SpaceBaseQuantities:NetFloorArea = 30"),
      "Missing Qto_SpaceBaseQuantities:NetFloorArea",
    );
    assert.ok(usda.includes("point3f[] points = ["), "Missing point3f[] points");
    assert.ok(usda.includes("int[] faceVertexCounts = ["), "Missing faceVertexCounts");
    assert.ok(usda.includes("int[] faceVertexIndices = ["), "Missing faceVertexIndices");
    assert.ok(usda.includes("normal3f[] normals = ["), "Missing normals");
    assert.ok(usda.includes("color3f[] primvars:displayColor = ["), "Missing primvars:displayColor");

    // Import .usda back into IFC4 SPF
    const reimportedIfc = importIfc5UsdToIfc4Spf(usda);
    assert.ok(reimportedIfc.includes("ISO-10303-21;"));
    assert.ok(reimportedIfc.includes("FILE_SCHEMA(('IFC4'));"));
    assert.ok(reimportedIfc.includes("IFCTRIANGULATEDFACESET("));
    assert.ok(reimportedIfc.includes("IFCCARTESIANPOINTLIST3D("));
    assert.ok(reimportedIfc.includes("END-ISO-10303-21;"));

    const dstIndex = indexIfcDocument(reimportedIfc);
    const diags = lintIfcContent(reimportedIfc, dstIndex);
    const errors = diags.filter((d) => d.severity === "error");
    assert.equal(errors.length, 0, `Expected 0 lint errors, got: ${JSON.stringify(errors)}`);

    // Verify preserved GlobalIds across spatial hierarchy and building/MEP elements
    const expectedGuids = [
      "0YvctVUKr0kugbFTf53O9A", // Project
      "1YvctVUKr0kugbFTf53O9B", // Site
      "2YvctVUKr0kugbFTf53O9C", // Building
      "3YvctVUKr0kugbFTf53O9D", // Ground Floor
      "4YvctVUKr0kugbFTf53O9E", // Level 1
      "0Space1010000000000001", // Office_101
      "0Space1020000000000002", // Corridor_102
      "0Space2010000000000003", // Meeting_201
      "0WallSouth000000000001", // SouthExteriorWall
      "0WallPart0000000000002", // CorridorPartitionWall
      "0WallNorth000000000003", // NorthExteriorWall
      "0SlabGround00000000001", // GroundSlab
      "0SlabLevel100000000002", // RoofSlab
      "0Door10100000000000001", // OfficeEntryDoor
      "0Win101000000000000001", // SouthOfficeWindow
      "0DuctSeg0000000000001", // SupplyDuct01
      "0DuctFit0000000000002", // SupplyDiffuser01
    ];
    for (const guid of expectedGuids) {
      const ents = dstIndex.entitiesByGuid.get(guid);
      assert.ok(ents && ents.length === 1, `Expected preserved GlobalId '${guid}'`);
    }

    // Verify preserved element types and storey containment
    const southWall = dstIndex.entitiesByGuid.get("0WallSouth000000000001")![0]!;
    assert.equal(southWall.type, "IFCWALL");
    const groundStorey = dstIndex.entitiesByGuid.get("3YvctVUKr0kugbFTf53O9D")![0]!;
    const level1Storey = dstIndex.entitiesByGuid.get("4YvctVUKr0kugbFTf53O9E")![0]!;
    assert.equal(dstIndex.containedInStoreyByElementId.get(southWall.id), groundStorey.id);

    const roofSlab = dstIndex.entitiesByGuid.get("0SlabLevel100000000002")![0]!;
    assert.equal(roofSlab.type, "IFCSLAB");
    assert.equal(dstIndex.containedInStoreyByElementId.get(roofSlab.id), level1Storey.id);

    const doorEnt = dstIndex.entitiesByGuid.get("0Door10100000000000001")![0]!;
    assert.equal(doorEnt.type, "IFCDOOR");
    const winEnt = dstIndex.entitiesByGuid.get("0Win101000000000000001")![0]!;
    assert.equal(winEnt.type, "IFCWINDOW");
    const ductEnt = dstIndex.entitiesByGuid.get("0DuctSeg0000000000001")![0]!;
    assert.equal(ductEnt.type, "IFCDUCTSEGMENT");

    // Verify preserved Pset_* and Qto_* values
    const southWallPsets = dstIndex.propertySetsByElementId.get(southWall.id) ?? [];
    const wallCommon = southWallPsets.find((p) => p.name === "Pset_WallCommon");
    assert.ok(wallCommon, "Missing Pset_WallCommon on SouthExteriorWall");
    assert.equal(wallCommon.properties["FireRating"]?.value, "2HR");
    assert.equal(wallCommon.properties["ThermalTransmittance"]?.value, 0.22);
    assert.equal(wallCommon.properties["IsExternal"]?.value, true);
    assert.equal(wallCommon.properties["LoadBearing"]?.value, true);

    const space101 = dstIndex.entitiesByGuid.get("0Space1010000000000001")![0]!;
    const spaceQtos = dstIndex.quantitiesByElementId.get(space101.id) ?? [];
    const baseQto = spaceQtos.find((q) => q.name === "Qto_SpaceBaseQuantities");
    assert.ok(baseQto, "Missing Qto_SpaceBaseQuantities on Office_101");
    assert.equal(baseQto.quantities["NetFloorArea"]?.value, 30);
    assert.equal(baseQto.quantities["GrossVolume"]?.value, 90);
    assert.equal(baseQto.quantities["Height"]?.value, 3);

    // Compile re-imported IFC back to 3D meshes and check AABB parity
    const dstMeshes = compileIfcDocument(dstIndex, { applyVoids: true });
    assert.equal(dstMeshes.length, srcMeshes.length);

    const dstMeshByGuid = new Map(dstMeshes.map((m) => [m.globalId, m]));
    for (const sm of srcMeshes) {
      const dm = dstMeshByGuid.get(sm.globalId);
      assert.ok(dm, `Missing recompiled mesh for ${sm.globalId} (${sm.ifcType})`);
      assert.equal(dm.ifcType, sm.ifcType);
      assert.ok(dm.indices.length > 0, `Empty triangle indices for ${sm.globalId}`);
      for (let axis = 0; axis < 3; axis++) {
        assert.ok(
          Math.abs(dm.aabb.min[axis]! - sm.aabb.min[axis]!) < 1e-4,
          `AABB min[${axis}] mismatch for ${sm.globalId}`,
        );
        assert.ok(
          Math.abs(dm.aabb.max[axis]! - sm.aabb.max[axis]!) < 1e-4,
          `AABB max[${axis}] mismatch for ${sm.globalId}`,
        );
      }
    }
  });

  it("supports Y-up coordinate conversion round-trip and includeSpaces=false option", () => {
    const srcIndex = indexIfcDocument(simpleBuildingIfc);
    const srcMeshes = compileIfcDocument(srcIndex, { applyVoids: true });

    const usdaYUp = exportIfcToIfc5Usd(srcIndex, srcMeshes, {
      upAxis: "Y",
      includeSpaces: false,
    });
    assert.ok(usdaYUp.includes('upAxis = "Y"'));
    assert.ok(!usdaYUp.includes('ifc:class = "IFCSPACE"'));

    const reimportedIfc = importIfc5UsdToIfc4Spf(usdaYUp);
    const dstIndex = indexIfcDocument(reimportedIfc);
    const errors = lintIfcContent(reimportedIfc, dstIndex).filter((d) => d.severity === "error");
    assert.equal(errors.length, 0);

    const dstMeshes = compileIfcDocument(dstIndex, { applyVoids: true });
    assert.equal(dstMeshes.length, srcMeshes.length);

    const dstMeshByGuid = new Map(dstMeshes.map((m) => [m.globalId, m]));
    for (const sm of srcMeshes) {
      const dm = dstMeshByGuid.get(sm.globalId)!;
      assert.ok(dm);
      for (let axis = 0; axis < 3; axis++) {
        assert.ok(Math.abs(dm.aabb.min[axis]! - sm.aabb.min[axis]!) < 1e-4);
        assert.ok(Math.abs(dm.aabb.max[axis]! - sm.aabb.max[axis]!) < 1e-4);
      }
    }
  });

  it("parses standalone .usda with quad faces, comments, millimeter scale, and synthesizes valid IFC4 spatial containment", () => {
    const customUsda = `#usda 1.0
(
    doc = """Standalone IFC5 test mesh"""
    metersPerUnit = 0.001
    upAxis = "Z"
)

/* Block comment */
def Mesh "StandaloneBox" (
    kind = "component"
)
{
    custom string ifc:class = "IFCCOLUMN"
    custom string ifc:name = "Column_C1"
    custom string ifc:pset:Pset_ColumnCommon:Reference = "C-01"
    custom bool ifc:pset:Pset_ColumnCommon:LoadBearing = true
    int[] faceVertexCounts = [4, 4, 4, 4, 4, 4]
    int[] faceVertexIndices = [
        0, 3, 2, 1,
        4, 5, 6, 7,
        0, 1, 5, 4,
        1, 2, 6, 5,
        2, 3, 7, 6,
        3, 0, 4, 7
    ]
    point3f[] points = [
        (0, 0, 0), (400, 0, 0), (400, 400, 0), (0, 400, 0),
        (0, 0, 3000), (400, 0, 3000), (400, 400, 3000), (0, 400, 3000)
    ]
    color3f[] primvars:displayColor = [(0.6, 0.63, 0.68)]
}
`;

    const ifc = importIfc5UsdToIfc4Spf(customUsda);
    const idx = indexIfcDocument(ifc);
    const errors = lintIfcContent(ifc, idx).filter((d) => d.severity === "error");
    assert.equal(errors.length, 0, `Unexpected lint errors: ${JSON.stringify(errors)}`);

    const meshes = compileIfcDocument(idx);
    assert.equal(meshes.length, 1);
    assert.equal(meshes[0]!.ifcType, "IFCCOLUMN");
    assert.equal(meshes[0]!.name, "Column_C1");
    // 400 mm = 0.4 m, 3000 mm = 3.0 m
    assert.ok(Math.abs(meshes[0]!.aabb.max[0] - 0.4) < 1e-4);
    assert.ok(Math.abs(meshes[0]!.aabb.max[1] - 0.4) < 1e-4);
    assert.ok(Math.abs(meshes[0]!.aabb.max[2] - 3.0) < 1e-4);

    assert.throws(() => importIfc5UsdToIfc4Spf("not a usda file"), /#usda/);
  });
});
