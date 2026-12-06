// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { compileIfcDocument, indexIfcDocument, lintIfcContent } from "../src/index.js";
import {
  exportIfcToIfcJson,
  exportIfcToIfcXml,
  importIfcJsonToSpf,
  importIfcXmlToSpf,
} from "../src/interop/ifcxml-ifcjson.js";
import type { IfcDocumentIndex, IfcSpatialNode } from "../src/types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const examplesDir = path.resolve(__dirname, "../examples");
const simpleBuildingIfc = fs.readFileSync(path.join(examplesDir, "simple-building.ifc"), "utf8");

const EXPECTED_CORE_GUIDS = [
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
  "0OpenDoor0000000000001", // DoorOpening
  "0Door10100000000000001", // OfficeEntryDoor
  "0OpenWin00000000000002", // WindowOpening
  "0Win101000000000000001", // SouthOfficeWindow
  "0DuctSeg0000000000001", // SupplyDuct01
  "0DuctFit0000000000002", // SupplyDiffuser01
  "0Port00100000000000001", // DuctOutPort
  "0Port00200000000000002", // DiffuserInPort
  "0DistSysHvac0000000001", // SupplyAirSystem
  "0PsetWallExt1000000001", // Pset_WallCommon (exterior)
  "0PsetWallInt1000000002", // Pset_WallCommon (interior)
  "0PsetDoor1010000000001", // Pset_DoorCommon
  "0PsetWin10100000000001", // Pset_WindowCommon
  "0QtoSpace1010000000001", // Qto_SpaceBaseQuantities (Office_101)
  "0QtoSpace1020000000002", // Qto_SpaceBaseQuantities (Corridor_102)
  "0QtoSpace2010000000003", // Qto_SpaceBaseQuantities (Meeting_201)
  "0PsetSpace101000000001", // Pset_SpaceThermalRequirements (Office_101)
  "0PsetSpace102000000002", // Pset_SpaceThermalRequirements (Corridor_102)
];

function assertRoundTrippedBuildingParity(spfText: string, dstIndex: IfcDocumentIndex): void {
  assert.ok(spfText.includes("ISO-10303-21;"));
  assert.ok(spfText.includes("FILE_SCHEMA(('IFC4'));"));
  assert.ok(spfText.includes("END-ISO-10303-21;"));

  const diags = lintIfcContent(spfText, dstIndex);
  const errors = diags.filter((d) => d.severity === "error");
  assert.equal(errors.length, 0, `Expected 0 lint errors, got: ${JSON.stringify(errors, null, 2)}`);

  // Verify all GlobalIds preserved with uniqueness
  for (const guid of EXPECTED_CORE_GUIDS) {
    const ents = dstIndex.entitiesByGuid.get(guid);
    assert.ok(ents && ents.length === 1, `Expected unique preserved GlobalId '${guid}', got ${ents?.length ?? 0}`);
  }

  // Verify spatial tree: Project -> Site -> Building -> 2 Storeys -> 3 Spaces
  assert.equal(dstIndex.spatialTree.length, 1, "Expected 1 IfcProject root");
  const projNode: IfcSpatialNode = dstIndex.spatialTree[0]!;
  assert.equal(projNode.ifcType, "IFCPROJECT");
  assert.equal(projNode.globalId, "0YvctVUKr0kugbFTf53O9A");
  assert.equal(projNode.name, "SimpleTwoStoreyBuilding");

  assert.equal(projNode.children.length, 1, "Expected 1 IfcSite");
  const siteNode = projNode.children[0]!;
  assert.equal(siteNode.ifcType, "IFCSITE");
  assert.equal(siteNode.globalId, "1YvctVUKr0kugbFTf53O9B");

  assert.equal(siteNode.children.length, 1, "Expected 1 IfcBuilding");
  const bldNode = siteNode.children[0]!;
  assert.equal(bldNode.ifcType, "IFCBUILDING");
  assert.equal(bldNode.globalId, "2YvctVUKr0kugbFTf53O9C");

  assert.equal(bldNode.children.length, 2, "Expected 2 IfcBuildingStorey nodes");
  const groundStorey = bldNode.children.find((s) => s.globalId === "3YvctVUKr0kugbFTf53O9D");
  const level1Storey = bldNode.children.find((s) => s.globalId === "4YvctVUKr0kugbFTf53O9E");
  assert.ok(groundStorey, "Missing Ground Floor storey");
  assert.ok(level1Storey, "Missing Level 1 storey");
  assert.equal(groundStorey.elevationM, 0);
  assert.equal(level1Storey.elevationM, 3);

  assert.equal(groundStorey.children.length, 2, "Expected 2 spaces on Ground Floor");
  assert.equal(level1Storey.children.length, 1, "Expected 1 space on Level 1");
  const allSpaces = [...groundStorey.children, ...level1Storey.children];
  assert.equal(allSpaces.length, 3, "Expected 3 spaces total");
  assert.ok(allSpaces.every((s) => s.ifcType === "IFCSPACE"));

  // Verify element types & storey containment
  const southWall = dstIndex.entitiesByGuid.get("0WallSouth000000000001")![0]!;
  assert.equal(southWall.type, "IFCWALL");
  assert.equal(dstIndex.containedInStoreyByElementId.get(southWall.id), groundStorey.id);

  const partWall = dstIndex.entitiesByGuid.get("0WallPart0000000000002")![0]!;
  assert.equal(partWall.type, "IFCWALL");

  const groundSlab = dstIndex.entitiesByGuid.get("0SlabGround00000000001")![0]!;
  assert.equal(groundSlab.type, "IFCSLAB");
  assert.equal(dstIndex.containedInStoreyByElementId.get(groundSlab.id), groundStorey.id);

  const roofSlab = dstIndex.entitiesByGuid.get("0SlabLevel100000000002")![0]!;
  assert.equal(roofSlab.type, "IFCSLAB");
  assert.equal(dstIndex.containedInStoreyByElementId.get(roofSlab.id), level1Storey.id);

  const doorEnt = dstIndex.entitiesByGuid.get("0Door10100000000000001")![0]!;
  assert.equal(doorEnt.type, "IFCDOOR");

  const winEnt = dstIndex.entitiesByGuid.get("0Win101000000000000001")![0]!;
  assert.equal(winEnt.type, "IFCWINDOW");

  const ductEnt = dstIndex.entitiesByGuid.get("0DuctSeg0000000000001")![0]!;
  assert.equal(ductEnt.type, "IFCDUCTSEGMENT");

  const fitEnt = dstIndex.entitiesByGuid.get("0DuctFit0000000000002")![0]!;
  assert.equal(fitEnt.type, "IFCDUCTFITTING");

  // Verify voids & fills preserved
  const doorOpening = dstIndex.entitiesByGuid.get("0OpenDoor0000000000001")![0]!;
  assert.equal(doorOpening.type, "IFCOPENINGELEMENT");
  assert.deepEqual(dstIndex.voidsByElementId.get(partWall.id), [doorOpening.id]);
  assert.deepEqual(dstIndex.fillsByOpeningId.get(doorOpening.id), [doorEnt.id]);

  const winOpening = dstIndex.entitiesByGuid.get("0OpenWin00000000000002")![0]!;
  assert.deepEqual(dstIndex.voidsByElementId.get(southWall.id), [winOpening.id]);
  assert.deepEqual(dstIndex.fillsByOpeningId.get(winOpening.id), [winEnt.id]);

  // Verify space boundaries preserved
  assert.equal(dstIndex.spaceBoundaries.length, 7, "Expected 7 space boundaries");

  // Verify MEP port connections & system assignment preserved
  assert.equal(dstIndex.portConnections.length, 1, "Expected 1 MEP port connection");
  assert.ok((dstIndex.systemsByElementId.get(ductEnt.id) ?? []).length === 1);

  // Verify Pset_* values
  const southPsets = dstIndex.propertySetsByElementId.get(southWall.id) ?? [];
  const southCommon = southPsets.find((p) => p.name === "Pset_WallCommon");
  assert.ok(southCommon, "Missing Pset_WallCommon on SouthExteriorWall");
  assert.equal(southCommon.properties["FireRating"]?.value, "2HR");
  assert.equal(southCommon.properties["ThermalTransmittance"]?.value, 0.22);
  assert.equal(southCommon.properties["IsExternal"]?.value, true);
  assert.equal(southCommon.properties["LoadBearing"]?.value, true);

  const northWall = dstIndex.entitiesByGuid.get("0WallNorth000000000003")![0]!;
  const northCommon = (dstIndex.propertySetsByElementId.get(northWall.id) ?? []).find(
    (p) => p.name === "Pset_WallCommon",
  );
  assert.ok(northCommon, "Missing shared Pset_WallCommon on NorthExteriorWall");
  assert.equal(northCommon.properties["FireRating"]?.value, "2HR");

  const doorCommon = (dstIndex.propertySetsByElementId.get(doorEnt.id) ?? []).find((p) => p.name === "Pset_DoorCommon");
  assert.ok(doorCommon);
  assert.equal(doorCommon.properties["FireRating"]?.value, "1HR");
  assert.equal(doorCommon.properties["IsExternal"]?.value, false);

  const winCommon = (dstIndex.propertySetsByElementId.get(winEnt.id) ?? []).find((p) => p.name === "Pset_WindowCommon");
  assert.ok(winCommon);
  assert.equal(winCommon.properties["ThermalTransmittance"]?.value, 1.3);
  assert.equal(winCommon.properties["IsExternal"]?.value, true);

  // Verify Qto_* & Pset_SpaceThermalRequirements values on Spaces
  const space101 = dstIndex.entitiesByGuid.get("0Space1010000000000001")![0]!;
  const qto101 = (dstIndex.quantitiesByElementId.get(space101.id) ?? []).find(
    (q) => q.name === "Qto_SpaceBaseQuantities",
  );
  assert.ok(qto101, "Missing Qto_SpaceBaseQuantities on Office_101");
  assert.equal(qto101.quantities["NetFloorArea"]?.value, 30);
  assert.equal(qto101.quantities["GrossVolume"]?.value, 90);
  assert.equal(qto101.quantities["Height"]?.value, 3);

  const pset101 = (dstIndex.propertySetsByElementId.get(space101.id) ?? []).find(
    (p) => p.name === "Pset_SpaceThermalRequirements",
  );
  assert.ok(pset101);
  assert.equal(pset101.properties["FireCompartment"]?.value, "CompartmentA");
  assert.equal(pset101.properties["TargetTemperature"]?.value, 21);

  const space102 = dstIndex.entitiesByGuid.get("0Space1020000000000002")![0]!;
  const qto102 = (dstIndex.quantitiesByElementId.get(space102.id) ?? []).find(
    (q) => q.name === "Qto_SpaceBaseQuantities",
  );
  assert.ok(qto102);
  assert.equal(qto102.quantities["NetFloorArea"]?.value, 12);

  const space201 = dstIndex.entitiesByGuid.get("0Space2010000000000003")![0]!;
  const qto201 = (dstIndex.quantitiesByElementId.get(space201.id) ?? []).find(
    (q) => q.name === "Qto_SpaceBaseQuantities",
  );
  assert.ok(qto201);
  assert.equal(qto201.quantities["NetFloorArea"]?.value, 42);
  assert.equal(qto201.quantities["GrossVolume"]?.value, 126);

  // Verify 3D meshes still compile cleanly after round-trip
  const meshes = compileIfcDocument(dstIndex, { applyVoids: true });
  assert.ok(meshes.length >= 9, `Expected >= 9 compiled meshes after round-trip, got ${meshes.length}`);
}

describe("Multi-Format OpenBIM: ifcJSON 4 & ifcXML4 Bidirectional Compilers", () => {
  it("exports simple-building.ifc to buildingSMART ifcJSON 4 and round-trips back to lint-clean IFC4 SPF", () => {
    const srcIndex = indexIfcDocument(simpleBuildingIfc);
    const jsonText = exportIfcToIfcJson(srcIndex);
    const parsed = JSON.parse(jsonText) as {
      type: string;
      version: string;
      schemaIdentifier: string;
      originatingSystem: string;
      data: Array<Record<string, unknown>>;
    };

    assert.equal(parsed.type, "ifcJSON");
    assert.equal(parsed.version, "0.0.1");
    assert.equal(parsed.schemaIdentifier, "IFC4");
    assert.ok(typeof parsed.originatingSystem === "string" && parsed.originatingSystem.length > 0);
    assert.ok(Array.isArray(parsed.data) && parsed.data.length >= 22);

    const byGuid = new Map(parsed.data.map((d) => [d["globalId"] as string, d]));
    const projJson = byGuid.get("0YvctVUKr0kugbFTf53O9A")!;
    assert.equal(projJson["type"], "IfcProject");
    assert.equal(projJson["name"], "SimpleTwoStoreyBuilding");
    assert.ok(Array.isArray(projJson["isDecomposedBy"]));

    const groundJson = byGuid.get("3YvctVUKr0kugbFTf53O9D")!;
    assert.equal(groundJson["type"], "IfcBuildingStorey");
    assert.ok(groundJson["objectPlacement"]);
    assert.ok(Array.isArray(groundJson["isDecomposedBy"]));
    assert.ok(Array.isArray(groundJson["containsElements"]));

    const wallJson = byGuid.get("0WallSouth000000000001")!;
    assert.equal(wallJson["type"], "IfcWall");
    assert.ok(wallJson["objectPlacement"]);
    assert.ok(Array.isArray(wallJson["hasProperties"]));
    assert.ok(Array.isArray(wallJson["voidsElements"]));

    const openJson = byGuid.get("0OpenWin00000000000002")!;
    assert.equal(openJson["type"], "IfcOpeningElement");
    assert.ok(Array.isArray(openJson["fillsElements"]));

    const space101Json = byGuid.get("0Space1010000000000001")!;
    assert.equal(space101Json["type"], "IfcSpace");
    assert.ok(Array.isArray(space101Json["hasQuantities"]));
    assert.ok(Array.isArray(space101Json["hasProperties"]));

    const reimportedSpf = importIfcJsonToSpf(jsonText);
    const dstIndex = indexIfcDocument(reimportedSpf);
    assertRoundTrippedBuildingParity(reimportedSpf, dstIndex);
  });

  it("exports simple-building.ifc to ISO 10303-28 ifcXML4 and round-trips back to lint-clean IFC4 SPF", () => {
    const srcIndex = indexIfcDocument(simpleBuildingIfc);
    const xmlText = exportIfcToIfcXml(srcIndex);

    assert.ok(xmlText.startsWith('<?xml version="1.0" encoding="utf-8"?>'));
    assert.ok(
      xmlText.includes('<ifc:ifcXML xmlns:ifc="http://www.buildingsmart-tech.org/ifc/IFC4/Add2TC1"'),
      "Missing ifc:ifcXML root namespace",
    );
    assert.ok(xmlText.includes("<IfcProject "), "Missing <IfcProject>");
    assert.ok(xmlText.includes("<IsDecomposedBy>"), "Missing <IsDecomposedBy>");
    assert.ok(xmlText.includes("<ContainsElements>"), "Missing <ContainsElements>");
    assert.ok(xmlText.includes("<IfcPropertySet "), "Missing <IfcPropertySet>");
    assert.ok(xmlText.includes("<IfcElementQuantity "), "Missing <IfcElementQuantity>");
    assert.ok(xmlText.includes('ref="i'), "Missing ref link attributes");
    assert.ok(xmlText.includes('href="#i'), "Missing href link attributes");
    assert.ok(xmlText.includes("</ifc:ifcXML>"), "Missing closing </ifc:ifcXML>");

    const reimportedSpf = importIfcXmlToSpf(xmlText);
    const dstIndex = indexIfcDocument(reimportedSpf);
    assertRoundTrippedBuildingParity(reimportedSpf, dstIndex);
  });

  it("imports flat ifcJSON with top-level relationship objects and escapes XML entities deterministically", () => {
    const flatJson = JSON.stringify({
      type: "ifcJSON",
      version: "0.0.1",
      schemaIdentifier: "IFC4",
      data: [
        { type: "IfcProject", globalId: "1FlatProj0000000000001", name: "FlatProject" },
        { type: "IfcSite", globalId: "1FlatSite0000000000002", name: "FlatSite" },
        { type: "IfcBuilding", globalId: "1FlatBldg0000000000003", name: "FlatBuilding" },
        { type: "IfcBuildingStorey", globalId: "1FlatStry0000000000004", name: "Level 0", elevation: 0 },
        { type: "IfcSpace", globalId: "1FlatSpce0000000000005", name: "Room & Lounge" },
        {
          type: "IfcWall",
          globalId: "1FlatWall0000000000006",
          name: "FireWall <A>",
          hasProperties: [
            {
              type: "IfcPropertySet",
              globalId: "1FlatPset0000000000007",
              name: "Pset_WallCommon",
              hasProperties: [
                {
                  type: "IfcPropertySingleValue",
                  name: "FireRating",
                  nominalValue: { type: "IfcLabel", value: "2HR" },
                },
              ],
            },
          ],
        },
        {
          type: "IfcRelAggregates",
          globalId: "1FlatAgg10000000000008",
          relatingObject: { type: "IfcProject", ref: "1FlatProj0000000000001" },
          relatedObjects: [{ type: "IfcSite", ref: "1FlatSite0000000000002" }],
        },
        {
          type: "IfcRelContainedInSpatialStructure",
          globalId: "1FlatCont0000000000009",
          relatingStructure: { type: "IfcBuildingStorey", ref: "1FlatStry0000000000004" },
          relatedElements: [{ type: "IfcWall", ref: "1FlatWall0000000000006" }],
        },
        {
          type: "IfcRelSpaceBoundary",
          globalId: "1FlatBnd10000000000010",
          relatingSpace: { type: "IfcSpace", ref: "1FlatSpce0000000000005" },
          relatedBuildingElement: { type: "IfcWall", ref: "1FlatWall0000000000006" },
          physicalOrVirtualBoundary: "PHYSICAL",
          internalOrExternalBoundary: "EXTERNAL",
        },
      ],
    });

    const spfFromJson = importIfcJsonToSpf(flatJson);
    const idxJson = indexIfcDocument(spfFromJson);
    assert.equal(lintIfcContent(spfFromJson, idxJson).filter((d) => d.severity === "error").length, 0);

    // Export that SPF to ifcXML (testing XML escaping of '&' and '<') and re-import
    const xmlText = exportIfcToIfcXml(idxJson);
    assert.ok(xmlText.includes("Room &amp; Lounge"));
    assert.ok(xmlText.includes("FireWall &lt;A&gt;"));

    const spfFromXml = importIfcXmlToSpf(xmlText);
    const idxXml = indexIfcDocument(spfFromXml);
    assert.equal(lintIfcContent(spfFromXml, idxXml).filter((d) => d.severity === "error").length, 0);
    const reSpace = idxXml.entitiesByGuid.get("1FlatSpce0000000000005")![0]!;
    assert.equal(idxXml.spatialTree[0]?.children[0]?.children[0]?.children[0]?.children[0]?.name, "Room & Lounge");
    assert.ok(reSpace);
  });

  it("rejects malformed ifcJSON and ifcXML inputs with explicit errors", () => {
    assert.throws(() => importIfcJsonToSpf("{not valid json"), /Invalid ifcJSON/);
    assert.throws(() => importIfcJsonToSpf('{"type":"ifcJSON"}'), /expected root object with 'data' array/);
    assert.throws(() => importIfcXmlToSpf("<NotIfcXml />"), /missing <ifc:ifcXML> root element/);
  });
});
