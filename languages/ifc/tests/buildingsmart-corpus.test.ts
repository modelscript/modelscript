// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @fileoverview buildingSMART Conformance & Interoperability Corpus Suite (Track Y).
 *
 * 12 end-to-end conformance and engineering-workflow scenarios covering:
 *  1. Coordination View 2.0 (multi-storey + openings CSG volume reduction + floorplan slicing)
 *  2. Reference View 1.2 (IFCTRIANGULATEDFACESET + IFCMAPPEDITEM instancing)
 *  3. Design Transfer View (IFCBOOLEANCLIPPINGRESULT + IFCHALFSPACESOLID + Pset/Qto preservation)
 *  4. IFC4X3 Bridge & Rail Alignment (LINE/CLOTHOID/CIRCULARARC/PARABOLICARC + linear placement + sectioned solid + layer stack)
 *  5. Curtain Wall & Structural Frame (IFCCURTAINWALL/IFCMEMBER/IFCPLATE/IFCBEAM/IFCCOLUMN CalculiX FEA)
 *  6. Multi-Storey Stair & Egress Navigation (2D Dijkstra shortest path across IBC-2024 / NFPA-101)
 *  7. Fire Compartment & Rated Assemblies (IFCRELSPACEBOUNDARY + FireRating Z3/SMT verification)
 *  8. Thermal Envelope & Energy Optimization (ASHRAE-90.1-2022 + DAEBuilder + CFD PMV/PPD + Pareto front)
 *  9. MEP Hydronic/Air Loops & Campus Co-Simulation (IFCDISTRIBUTIONSYSTEM + EPANET/OpenDSS/SWMM/SSP)
 * 10. 4D/5D/6D Lifecycle BIM (IFCTASK CPM + workspace clashes, 5D takeoff, 6D EN 15978 A1-A5 + B6)
 * 11. Semantic Diff & BCF 2.1 Exchange (#id-immune GlobalId diff + .bcfzip ZIP/CRC-32 verification)
 * 12. IFC4 <-> IFC5 OpenUSD & Autonomous Repair (exportIfcToIfc5Usd -> importIfc5UsdToIfc4Spf + repairIfcModel)
 */

import { computeMeshVolume } from "@modelscript/cad";
import {
  extractMaterialLayerStack,
  resolveLinearPlacementMatrix,
  sampleIfcAlignment3D,
  tessellateSectionedSolidHorizontal,
} from "@modelscript/cad/ifc-alignments";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  analyzeIfc4dSchedule,
  buildIfcDiagram,
  compileIfcDocument,
  computeEgressTravelPaths,
  computeIfc5dCostTakeoff,
  computeIfc6dWholeLifeCarbon,
  detectIfcClashes,
  diffIfcModels,
  diffIfcModelsSync,
  exportFindingsToBcf,
  exportIfcToCalculixFea,
  exportIfcToIfc5Usd,
  exportIfcToIndoorCfd,
  extractCampusUtilityNetworks,
  importIfc5UsdToIfc4Spf,
  indexIfcDocument,
  lintIfcContent,
  lowerIfcToThermalDae,
  optimizeIfcEnvelopePareto,
  repairIfcModel,
  sliceAllDocumentFloorplans,
  verifyIfcBuildingCodes,
  verifyIfcCodePack,
} from "../src/index.js";
import type { IfcParetoObjectives } from "../src/repair/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const examplesDir = path.resolve(__dirname, "../examples");
const simpleBuildingIfc = fs.readFileSync(path.join(examplesDir, "simple-building.ifc"), "utf8");
const noncompliantIfc = fs.readFileSync(path.join(examplesDir, "noncompliant-clash.ifc"), "utf8");

/** Renumbers every SPF `#id` / `#ref` outside string literals by `+offset`. */
function renumberIfcIds(ifcText: string, offset: number): string {
  let out = "";
  let inString = false;
  let i = 0;
  const n = ifcText.length;
  while (i < n) {
    const ch = ifcText.charCodeAt(i);
    if (ch === 39 /* ' */) {
      if (inString && i + 1 < n && ifcText.charCodeAt(i + 1) === 39) {
        out += "''";
        i += 2;
        continue;
      }
      inString = !inString;
      out += ifcText[i]!;
      i++;
      continue;
    }
    if (!inString && ch === 35 /* # */ && i + 1 < n) {
      let j = i + 1;
      while (j < n && ifcText.charCodeAt(j) >= 48 && ifcText.charCodeAt(j) <= 57) {
        j++;
      }
      if (j > i + 1) {
        const id = Number.parseInt(ifcText.slice(i + 1, j), 10);
        out += `#${id + offset}`;
        i = j;
        continue;
      }
    }
    out += ifcText[i]!;
    i++;
  }
  return out;
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i]!;
    for (let k = 0; k < 8; k++) {
      crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Minimal STORE ZIP reader to validate `.bcfzip` central directory and CRC-32 checksums. */
function readBcfZipEntries(zipBytes: Uint8Array): Map<string, Uint8Array> {
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  assert.equal(view.getUint32(0, true), 0x04034b50, "Expected PK\\x03\\x04 local header");

  const eocdOffset = zipBytes.length - 22;
  assert.equal(view.getUint32(eocdOffset, true), 0x06054b50, "Expected PK\\x05\\x06 EOCD");
  const entryCount = view.getUint16(eocdOffset + 10, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);

  const decoder = new TextDecoder();
  const entries = new Map<string, Uint8Array>();
  let cursor = cdOffset;
  for (let i = 0; i < entryCount; i++) {
    assert.equal(view.getUint32(cursor, true), 0x02014b50, "Expected central directory header");
    assert.equal(view.getUint16(cursor + 10, true), 0, "Expected STORE method 0");
    const expectedCrc = view.getUint32(cursor + 16, true);
    const size = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const localOffset = view.getUint32(cursor + 42, true);
    const name = decoder.decode(zipBytes.subarray(cursor + 46, cursor + 46 + nameLen));

    assert.equal(view.getUint32(localOffset, true), 0x04034b50);
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const payload = zipBytes.subarray(dataStart, dataStart + size);
    assert.equal(crc32(payload), expectedCrc, `CRC-32 mismatch for ${name}`);
    entries.set(name, payload);
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function strictlyDominates(a: IfcParetoObjectives, b: IfcParetoObjectives): boolean {
  const noWorse =
    a.annualEnergyKwh <= b.annualEnergyKwh &&
    a.embodiedCarbonKgCo2e <= b.embodiedCarbonKgCo2e &&
    a.retrofitCostUsd <= b.retrofitCostUsd;
  if (!noWorse) return false;
  return (
    a.annualEnergyKwh < b.annualEnergyKwh ||
    a.embodiedCarbonKgCo2e < b.embodiedCarbonKgCo2e ||
    a.retrofitCostUsd < b.retrofitCostUsd
  );
}

describe("buildingSMART Conformance & Interoperability Corpus Suite (Track Y)", () => {
  it("1. Coordination View 2.0: multi-storey building + wall/slab/door/window openings, CSG volume reduction, and floorplan slicing", () => {
    // Extend simple-building.ifc with a slab stairwell opening (#300/#308) in the DATA section
    const cv2Ifc = simpleBuildingIfc.replace(
      "ENDSEC;\nEND-ISO-10303-21;",
      [
        "#300=IFCOPENINGELEMENT('0OpenSlab0000000000003',#2,'SlabStairOpening',$,$,#301,#302,'OP-SLAB',.OPENING.);",
        "#301=IFCLOCALPLACEMENT(#111,#303);",
        "#302=IFCPRODUCTDEFINITIONSHAPE($,$,(#305));",
        "#303=IFCAXIS2PLACEMENT3D(#304,$,$);",
        "#304=IFCCARTESIANPOINT((1.5,1.5,-0.1));",
        "#305=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#306));",
        "#306=IFCEXTRUDEDAREASOLID(#307,#11,#13,0.5);",
        "#307=IFCRECTANGLEPROFILEDEF(.AREA.,'SlabOpeningProfile',#48,1.5,2.0);",
        "#308=IFCRELVOIDSELEMENT('0RelVoidSlab000000003',#2,$,$,#110,#300);",
        "ENDSEC;",
        "END-ISO-10303-21;",
      ].join("\n"),
    );

    const index = indexIfcDocument(cv2Ifc);
    assert.equal(index.schema, "IFC4");
    assert.equal(index.entitiesByType.get("IFCBUILDINGSTOREY")?.length, 2);
    assert.equal(index.voidsByElementId.get(70)?.length, 1, "Expected window opening on SouthExteriorWall #70");
    assert.equal(index.voidsByElementId.get(80)?.length, 1, "Expected door opening on CorridorPartitionWall #80");
    assert.equal(index.voidsByElementId.get(110)?.length, 1, "Expected slab opening on RoofSlab #110");
    assert.equal(index.fillsByOpeningId.get(120)?.length, 1, "Expected IFCDOOR fill in opening #120");
    assert.equal(index.fillsByOpeningId.get(140)?.length, 1, "Expected IFCWINDOW fill in opening #140");

    const lintErrors = lintIfcContent(cv2Ifc, index).filter((d) => d.severity === "error");
    assert.equal(lintErrors.length, 0, `Unexpected lint errors: ${JSON.stringify(lintErrors)}`);

    const solidMeshes = compileIfcDocument(index, { applyVoids: false });
    const voidedMeshes = compileIfcDocument(index, { applyVoids: true });

    const solidById = new Map(solidMeshes.map((m) => [m.id, m]));
    const voidedById = new Map(voidedMeshes.map((m) => [m.id, m]));

    // Verify exact CSG volume reduction on wall with window (#70), wall with door (#80), and slab with opening (#110)
    const wall70Gross = computeMeshVolume(solidById.get(70)!);
    const wall70Net = computeMeshVolume(voidedById.get(70)!);
    assert.ok(Math.abs(wall70Gross - 3.6) < 0.02, `Expected gross wall #70 volume 3.6m3, got ${wall70Gross}`);
    // Window opening 2.0 * 1.5 * 0.2 (wall thickness) = 0.6 m3 reduction -> net ~3.0 m3
    assert.ok(wall70Net < wall70Gross - 0.5 && wall70Net > 2.8, `Expected CSG window void reduction, got ${wall70Net}`);

    const wall80Gross = computeMeshVolume(solidById.get(80)!);
    const wall80Net = computeMeshVolume(voidedById.get(80)!);
    assert.ok(Math.abs(wall80Gross - 2.7) < 0.02, `Expected gross wall #80 volume 2.7m3, got ${wall80Gross}`);
    // Door opening 0.95 * 2.1 * 0.15 = 0.29925 m3 reduction
    assert.ok(wall80Net < wall80Gross - 0.25, `Expected CSG door void reduction, got ${wall80Net}`);

    const slab110Gross = computeMeshVolume(solidById.get(110)!);
    const slab110Net = computeMeshVolume(voidedById.get(110)!);
    assert.ok(Math.abs(slab110Gross - 10.5) < 0.05, `Expected gross roof slab volume 10.5m3, got ${slab110Gross}`);
    // Slab opening 1.5 * 2.0 * 0.25 = 0.75 m3 reduction
    assert.ok(slab110Net < slab110Gross - 0.65, `Expected CSG slab void reduction, got ${slab110Net}`);

    // Verify 2D floorplan slicing across both storeys
    const floorplans = sliceAllDocumentFloorplans(index, voidedMeshes, 1.2);
    assert.equal(floorplans.length, 2);
    assert.equal(floorplans[0]!.storeyName, "Ground Floor");
    assert.equal(floorplans[0]!.spaces.length, 2);
    assert.ok(floorplans[0]!.segments.length > 0);
    assert.equal(floorplans[1]!.storeyName, "Level 1");
    assert.equal(floorplans[1]!.spaces.length, 1);
  });

  it("2. Reference View 1.2: IFCTRIANGULATEDFACESET + IFCMAPPEDITEM instancing across repeated columns and windows", () => {
    const refViewIfc = `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('ViewDefinition [ReferenceView_V1.2]'),'2;1');
FILE_NAME('reference-view-12.ifc','2026-12-06T00:00:00',('Architect'),('ModelScript'),'IfcEngine','MSX-RV12','');
FILE_SCHEMA(('IFC4'));
ENDSEC;
DATA;
#1=IFCPROJECT('0RVProj000000000000001',#2,'ReferenceViewCorpus',$,$,$,$,(#10),#15);
#2=IFCOWNERHISTORY(#3,#6,$,.ADDED.,1700000000,$,$,1700000000);
#3=IFCPERSONANDORGANIZATION(#4,#5,$);
#4=IFCPERSON($,'Architect','RV',$,$,$,$,$);
#5=IFCORGANIZATION($,'ModelScript',$,$,$);
#6=IFCAPPLICATION(#5,'1.2','MSX','MSX');
#10=IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-05,#11,$);
#11=IFCAXIS2PLACEMENT3D(#12,$,$);
#12=IFCCARTESIANPOINT((0.,0.,0.));
#13=IFCDIRECTION((0.,0.,1.));
#15=IFCUNITASSIGNMENT((#16,#17,#18,#19));
#16=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);
#17=IFCSIUNIT(*,.AREAUNIT.,$,.SQUARE_METRE.);
#18=IFCSIUNIT(*,.VOLUMEUNIT.,$,.CUBIC_METRE.);
#19=IFCSIUNIT(*,.PLANEANGLEUNIT.,$,.RADIAN.);
#20=IFCSITE('0RVSite000000000000002',#2,'Site',$,$,#21,$,$,.ELEMENT.,$,$,$,$,$);
#21=IFCLOCALPLACEMENT($,#11);
#22=IFCBUILDING('0RVBldg000000000000003',#2,'RVHall',$,$,#23,$,$,.ELEMENT.,$,$,$);
#23=IFCLOCALPLACEMENT(#21,#11);
#24=IFCBUILDINGSTOREY('0RVStry000000000000004',#2,'Level 0',$,$,#25,$,$,.ELEMENT.,0.0);
#25=IFCLOCALPLACEMENT(#23,#11);
#30=IFCRELAGGREGATES('0RVAgg1000000000000001',#2,$,$,#1,(#20));
#31=IFCRELAGGREGATES('0RVAgg2000000000000002',#2,$,$,#20,(#22));
#32=IFCRELAGGREGATES('0RVAgg3000000000000003',#2,$,$,#22,(#24));

/* Triangulated steel roof beam via IFCTRIANGULATEDFACESET */
#50=IFCCARTESIANPOINTLIST3D(((0.,0.,3.0),(8.,0.,3.0),(8.,0.4,3.0),(0.,0.4,3.0),(0.,0.,3.5),(8.,0.,3.5),(8.,0.4,3.5),(0.,0.4,3.5)));
#51=IFCTRIANGULATEDFACESET(#50,$,.T.,((1,3,2),(1,4,3),(5,6,7),(5,7,8),(1,2,6),(1,6,5),(2,3,7),(2,7,6),(3,4,8),(3,8,7),(4,1,5),(4,5,8)),$);
#52=IFCSHAPEREPRESENTATION(#10,'Body','Tessellation',(#51));
#53=IFCPRODUCTDEFINITIONSHAPE($,$,(#52));
#54=IFCBEAM('0RVBeamTri000000000005',#2,'TriRoofGirder',$,$,#25,#53,'B-RV-01',.BEAM.);

/* Shared IFCTRIANGULATEDFACESET column prototype mapped 3x via IFCMAPPEDITEM */
#60=IFCCARTESIANPOINTLIST3D(((-0.2,-0.2,0.),(0.2,-0.2,0.),(0.2,0.2,0.),(-0.2,0.2,0.),(-0.2,-0.2,3.0),(0.2,-0.2,3.0),(0.2,0.2,3.0),(-0.2,0.2,3.0)));
#61=IFCTRIANGULATEDFACESET(#60,$,.T.,((1,3,2),(1,4,3),(5,6,7),(5,7,8),(1,2,6),(1,6,5),(2,3,7),(2,7,6),(3,4,8),(3,8,7),(4,1,5),(4,5,8)),$);
#62=IFCSHAPEREPRESENTATION(#10,'Body','Tessellation',(#61));
#63=IFCREPRESENTATIONMAP(#11,#62);
#64=IFCCARTESIANPOINT((0.2,0.2,0.));
#65=IFCCARTESIANTRANSFORMATIONOPERATOR3D($,$,#64,1.0,$);
#66=IFCCARTESIANPOINT((4.0,0.2,0.));
#67=IFCCARTESIANTRANSFORMATIONOPERATOR3D($,$,#66,1.0,$);
#68=IFCCARTESIANPOINT((7.8,0.2,0.));
#69=IFCCARTESIANTRANSFORMATIONOPERATOR3D($,$,#68,1.0,$);

#70=IFCMAPPEDITEM(#63,#65);
#71=IFCSHAPEREPRESENTATION(#10,'Body','MappedRepresentation',(#70));
#72=IFCPRODUCTDEFINITIONSHAPE($,$,(#71));
#73=IFCCOLUMN('0RVColInst100000000006',#2,'Column_C1',$,$,#25,#72,'C-1',.COLUMN.);

#74=IFCMAPPEDITEM(#63,#67);
#75=IFCSHAPEREPRESENTATION(#10,'Body','MappedRepresentation',(#74));
#76=IFCPRODUCTDEFINITIONSHAPE($,$,(#75));
#77=IFCCOLUMN('0RVColInst200000000007',#2,'Column_C2',$,$,#25,#76,'C-2',.COLUMN.);

#78=IFCMAPPEDITEM(#63,#69);
#79=IFCSHAPEREPRESENTATION(#10,'Body','MappedRepresentation',(#78));
#80=IFCPRODUCTDEFINITIONSHAPE($,$,(#79));
#81=IFCCOLUMN('0RVColInst300000000008',#2,'Column_C3',$,$,#25,#80,'C-3',.COLUMN.);

/* Shared window prototype mapped 2x via IFCMAPPEDITEM */
#90=IFCCARTESIANPOINTLIST3D(((-0.75,-0.05,0.),(0.75,-0.05,0.),(0.75,0.05,0.),(-0.75,0.05,0.),(-0.75,-0.05,1.4),(0.75,-0.05,1.4),(0.75,0.05,1.4),(-0.75,0.05,1.4)));
#91=IFCTRIANGULATEDFACESET(#90,$,.T.,((1,3,2),(1,4,3),(5,6,7),(5,7,8),(1,2,6),(1,6,5),(2,3,7),(2,7,6),(3,4,8),(3,8,7),(4,1,5),(4,5,8)),$);
#92=IFCSHAPEREPRESENTATION(#10,'Body','Tessellation',(#91));
#93=IFCREPRESENTATIONMAP(#11,#92);
#94=IFCCARTESIANPOINT((2.0,2.5,0.9));
#95=IFCCARTESIANTRANSFORMATIONOPERATOR3D($,$,#94,1.0,$);
#96=IFCCARTESIANPOINT((6.0,2.5,0.9));
#97=IFCCARTESIANTRANSFORMATIONOPERATOR3D($,$,#96,1.0,$);

#98=IFCMAPPEDITEM(#93,#95);
#99=IFCSHAPEREPRESENTATION(#10,'Body','MappedRepresentation',(#98));
#100=IFCPRODUCTDEFINITIONSHAPE($,$,(#99));
#101=IFCWINDOW('0RVWinInst100000000009',#2,'Window_W1',$,$,#25,#100,'W-1',1.4,1.5,.WINDOW.,.SINGLE_PANEL.,$);

#102=IFCMAPPEDITEM(#93,#97);
#103=IFCSHAPEREPRESENTATION(#10,'Body','MappedRepresentation',(#102));
#104=IFCPRODUCTDEFINITIONSHAPE($,$,(#103));
#105=IFCWINDOW('0RVWinInst200000000010',#2,'Window_W2',$,$,#25,#104,'W-2',1.4,1.5,.WINDOW.,.SINGLE_PANEL.,$);

#120=IFCRELCONTAINEDINSPATIALSTRUCTURE('0RVCont000000000000011',#2,$,$,(#54,#73,#77,#81,#101,#105),#24);
ENDSEC;
END-ISO-10303-21;`;

    const index = indexIfcDocument(refViewIfc);
    assert.equal(index.entitiesByType.get("IFCTRIANGULATEDFACESET")?.length, 3);
    assert.equal(index.entitiesByType.get("IFCMAPPEDITEM")?.length, 5);
    assert.equal(lintIfcContent(refViewIfc, index).filter((d) => d.severity === "error").length, 0);

    const meshes = compileIfcDocument(index);
    assert.equal(meshes.length, 6);
    const byName = new Map(meshes.map((m) => [m.name, m]));

    const beam = byName.get("TriRoofGirder")!;
    assert.equal(beam.indices.length, 36);
    assert.ok(Math.abs(beam.aabb.max[0] - 8.0) < 1e-4);
    assert.ok(Math.abs(beam.aabb.min[2] - 3.0) < 1e-4 && Math.abs(beam.aabb.max[2] - 3.5) < 1e-4);

    // Check all 3 instanced columns and 2 instanced windows preserve prototype triangle counts & world positions
    const c1 = byName.get("Column_C1")!;
    const c2 = byName.get("Column_C2")!;
    const c3 = byName.get("Column_C3")!;
    assert.equal(c1.indices.length, 36);
    assert.equal(c2.indices.length, 36);
    assert.equal(c3.indices.length, 36);
    assert.ok(Math.abs(c1.aabb.min[0] - 0.0) < 1e-4 && Math.abs(c1.aabb.max[0] - 0.4) < 1e-4);
    assert.ok(Math.abs(c2.aabb.min[0] - 3.8) < 1e-4 && Math.abs(c2.aabb.max[0] - 4.2) < 1e-4);
    assert.ok(Math.abs(c3.aabb.min[0] - 7.6) < 1e-4 && Math.abs(c3.aabb.max[0] - 8.0) < 1e-4);

    const w1 = byName.get("Window_W1")!;
    const w2 = byName.get("Window_W2")!;
    assert.equal(w1.indices.length, 36);
    assert.equal(w2.indices.length, 36);
    assert.ok(Math.abs(w1.aabb.min[0] - 1.25) < 1e-4 && Math.abs(w1.aabb.max[0] - 2.75) < 1e-4);
    assert.ok(Math.abs(w2.aabb.min[0] - 5.25) < 1e-4 && Math.abs(w2.aabb.max[0] - 6.75) < 1e-4);
    assert.equal(detectIfcClashes(meshes, { index }).length, 0);
  });

  it("3. Design Transfer View: IFCBOOLEANCLIPPINGRESULT + IFCHALFSPACESOLID + Pset_*/Qto_* preservation", () => {
    const dtvIfc = `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('ViewDefinition [DesignTransferView_V1.0]'),'2;1');
FILE_NAME('design-transfer.ifc','2026-12-06T00:00:00',('Architect'),('ModelScript'),'IfcEngine','MSX-DTV','');
FILE_SCHEMA(('IFC4'));
ENDSEC;
DATA;
#1=IFCPROJECT('0DTVProj00000000000001',#2,'DesignTransferCorpus',$,$,$,$,(#10),#15);
#2=IFCOWNERHISTORY(#3,#6,$,.ADDED.,1700000000,$,$,1700000000);
#3=IFCPERSONANDORGANIZATION(#4,#5,$);
#4=IFCPERSON($,'Architect','DTV',$,$,$,$,$);
#5=IFCORGANIZATION($,'ModelScript',$,$,$);
#6=IFCAPPLICATION(#5,'1.0','MSX','MSX');
#10=IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-05,#11,$);
#11=IFCAXIS2PLACEMENT3D(#12,$,$);
#12=IFCCARTESIANPOINT((0.,0.,0.));
#13=IFCDIRECTION((0.,0.,1.));
#15=IFCUNITASSIGNMENT((#16,#17,#18,#19));
#16=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);
#17=IFCSIUNIT(*,.AREAUNIT.,$,.SQUARE_METRE.);
#18=IFCSIUNIT(*,.VOLUMEUNIT.,$,.CUBIC_METRE.);
#19=IFCSIUNIT(*,.PLANEANGLEUNIT.,$,.RADIAN.);
#20=IFCSITE('0DTVSite00000000000002',#2,'Site',$,$,#21,$,$,.ELEMENT.,$,$,$,$,$);
#21=IFCLOCALPLACEMENT($,#11);
#22=IFCBUILDING('0DTVBldg00000000000003',#2,'GableBuilding',$,$,#23,$,$,.ELEMENT.,$,$,$);
#23=IFCLOCALPLACEMENT(#21,#11);
#24=IFCBUILDINGSTOREY('0DTVStry00000000000004',#2,'Ground',$,$,#25,$,$,.ELEMENT.,0.0);
#25=IFCLOCALPLACEMENT(#23,#11);
#30=IFCRELAGGREGATES('0DTVAgg100000000000001',#2,$,$,#1,(#20));
#31=IFCRELAGGREGATES('0DTVAgg200000000000002',#2,$,$,#20,(#22));
#32=IFCRELAGGREGATES('0DTVAgg300000000000003',#2,$,$,#22,(#24));
#48=IFCAXIS2PLACEMENT2D(#49,$);
#49=IFCCARTESIANPOINT((0.,0.));

/* Clipped column: 0.5 x 0.5 x 4.0m extrusion clipped by horizontal half-space at Z = 2.8m */
#50=IFCRECTANGLEPROFILEDEF(.AREA.,'ClippedColProf',#48,0.5,0.5);
#51=IFCEXTRUDEDAREASOLID(#50,#11,#13,4.0);
#52=IFCCARTESIANPOINT((0.,0.,2.8));
#53=IFCAXIS2PLACEMENT3D(#52,#13,$);
#54=IFCPLANE(#53);
#55=IFCHALFSPACESOLID(#54,.F.);
#56=IFCBOOLEANCLIPPINGRESULT(.DIFFERENCE.,#51,#55);
#57=IFCSHAPEREPRESENTATION(#10,'Body','Clipping',(#56));
#58=IFCPRODUCTDEFINITIONSHAPE($,$,(#57));
#59=IFCCOLUMN('0DTVColClip00000000005',#2,'ClippedPierColumn',$,$,#25,#58,'C-CLIP-1',.COLUMN.);

/* Sloped gable wall: 6.0 x 0.25 x 4.0m extrusion clipped by sloped half-space plane through (0,0,3.2) */
#60=IFCRECTANGLEPROFILEDEF(.AREA.,'GableWallProf',#48,6.0,0.25);
#61=IFCEXTRUDEDAREASOLID(#60,#11,#13,4.0);
#62=IFCCARTESIANPOINT((0.,0.,3.2));
#63=IFCDIRECTION((0.196116135,0.,0.980580676));
#64=IFCAXIS2PLACEMENT3D(#62,#63,$);
#65=IFCPLANE(#64);
#66=IFCHALFSPACESOLID(#65,.F.);
#67=IFCBOOLEANCLIPPINGRESULT(.DIFFERENCE.,#61,#66);
#68=IFCSHAPEREPRESENTATION(#10,'Body','Clipping',(#67));
#69=IFCPRODUCTDEFINITIONSHAPE($,$,(#68));
#70=IFCLOCALPLACEMENT(#25,#71);
#71=IFCAXIS2PLACEMENT3D(#72,$,$);
#72=IFCCARTESIANPOINT((3.0,2.0,0.));
#73=IFCWALL('0DTVWallGable000000006',#2,'SlopedGableWall',$,$,#70,#69,'W-GABLE-1',.STANDARD.);

#80=IFCRELCONTAINEDINSPATIALSTRUCTURE('0DTVCont00000000000007',#2,$,$,(#59,#73),#24);

/* Rich Pset_* and Qto_* metadata preserved across DTV and IFC5 USD round-trip */
#90=IFCPROPERTYSET('0DTVPsetCol00000000008',#2,'Pset_ColumnCommon',$,(#91,#92));
#91=IFCPROPERTYSINGLEVALUE('FireRating',$,IFCLABEL('2HR'),$);
#92=IFCPROPERTYSINGLEVALUE('LoadBearing',$,IFCBOOLEAN(.T.),$);
#93=IFCRELDEFINESBYPROPERTIES('0DTVRelCol000000000009',#2,$,$,(#59),#90);

#94=IFCPROPERTYSET('0DTVPsetWall0000000010',#2,'Pset_WallCommon',$,(#95,#96));
#95=IFCPROPERTYSINGLEVALUE('ThermalTransmittance',$,IFCTHERMALTRANSMITTANCEMEASURE(0.24),$);
#96=IFCPROPERTYSINGLEVALUE('IsExternal',$,IFCBOOLEAN(.T.),$);
#97=IFCRELDEFINESBYPROPERTIES('0DTVRelWall00000000011',#2,$,$,(#73),#94);

#98=IFCELEMENTQUANTITY('0DTVQtoWall00000000012',#2,'Qto_WallBaseQuantities',$,'BaseQuantities',(#99,#100));
#99=IFCQUANTITYVOLUME('NetVolume',$,$,4.8,$);
#100=IFCQUANTITYAREA('GrossSideArea',$,$,19.2,$);
#101=IFCRELDEFINESBYPROPERTIES('0DTVRelQto000000000013',#2,$,$,(#73),#98);
ENDSEC;
END-ISO-10303-21;`;

    const index = indexIfcDocument(dtvIfc);
    assert.equal(index.entitiesByType.get("IFCBOOLEANCLIPPINGRESULT")?.length, 2);
    assert.equal(index.entitiesByType.get("IFCHALFSPACESOLID")?.length, 2);
    assert.equal(lintIfcContent(dtvIfc, index).filter((d) => d.severity === "error").length, 0);

    const meshes = compileIfcDocument(index);
    const byName = new Map(meshes.map((m) => [m.name, m]));
    const col = byName.get("ClippedPierColumn")!;
    assert.ok(Math.abs(col.aabb.max[2] - 2.8) < 1e-3, `Expected clipped column maxZ = 2.8m, got ${col.aabb.max[2]}`);
    const colVol = computeMeshVolume(col);
    // 0.5 * 0.5 * 2.8 = 0.7 m3 (clipped down from 1.0 m3)
    assert.ok(Math.abs(colVol - 0.7) < 0.02, `Expected clipped column volume 0.7 m3, got ${colVol}`);

    const wall = byName.get("SlopedGableWall")!;
    const wallVol = computeMeshVolume(wall);
    // Unclipped volume = 6.0 * 0.25 * 4.0 = 6.0 m3; sloped clip reduces significantly (< 5.6 m3)
    assert.ok(wallVol > 3.5 && wallVol < 5.6, `Expected sloped-clipped gable wall volume < 5.6 m3, got ${wallVol}`);

    // Verify Pset_* and Qto_* preservation directly and across IFC5 USD round-trip
    const usda = exportIfcToIfc5Usd(index, meshes);
    const reimported = importIfc5UsdToIfc4Spf(usda);
    const dstIndex = indexIfcDocument(reimported);
    assert.equal(lintIfcContent(reimported, dstIndex).filter((d) => d.severity === "error").length, 0);

    const dstCol = dstIndex.entitiesByGuid.get("0DTVColClip00000000005")![0]!;
    const dstColPset = dstIndex.propertySetsByElementId.get(dstCol.id)?.find((p) => p.name === "Pset_ColumnCommon");
    assert.equal(dstColPset?.properties["FireRating"]?.value, "2HR");
    assert.equal(dstColPset?.properties["LoadBearing"]?.value, true);

    const dstWall = dstIndex.entitiesByGuid.get("0DTVWallGable000000006")![0]!;
    const dstWallPset = dstIndex.propertySetsByElementId.get(dstWall.id)?.find((p) => p.name === "Pset_WallCommon");
    assert.equal(dstWallPset?.properties["ThermalTransmittance"]?.value, 0.24);
    assert.equal(dstWallPset?.properties["IsExternal"]?.value, true);
    const dstWallQto = dstIndex.quantitiesByElementId.get(dstWall.id)?.find((q) => q.name === "Qto_WallBaseQuantities");
    assert.equal(dstWallQto?.quantities["NetVolume"]?.value, 4.8);
    assert.equal(dstWallQto?.quantities["GrossSideArea"]?.value, 19.2);
  });

  it("4. IFC4X3 Bridge & Rail Alignment: LINE/CLOTHOID/CIRCULARARC/PARABOLICARC + IFCLINEARPLACEMENT + IFCSECTIONEDSOLIDHORIZONTAL + IFCMATERIALLAYERSETUSAGE", () => {
    const bridgeRailIfc4x3 = `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('ViewDefinition [Alignment-based]'),'2;1');
FILE_NAME('bridge-rail-ifc4x3.ifc','2026-12-06T00:00:00',('Bridge Engineer'),('ModelScript'),'IFC4X3','MSX-Infra','');
FILE_SCHEMA(('IFC4X3_ADD2'));
ENDSEC;
DATA;
#1=IFCPROJECT('0BrProj000000000000001',#2,'RailViaductIFC4X3',$,$,$,$,(#10),#15);
#2=IFCOWNERHISTORY(#3,#6,$,.ADDED.,1700000000,$,$,1700000000);
#3=IFCPERSONANDORGANIZATION(#4,#5,$);
#4=IFCPERSON($,'RailEng','MSX',$,$,$,$,$);
#5=IFCORGANIZATION($,'ModelScript Infra',$,$,$);
#6=IFCAPPLICATION(#5,'4.3','MSX','MSX');
#10=IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-05,#11,$);
#11=IFCAXIS2PLACEMENT3D(#12,$,$);
#12=IFCCARTESIANPOINT((0.,0.,0.));
#15=IFCUNITASSIGNMENT((#16,#17));
#16=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);
#17=IFCSIUNIT(*,.PLANEANGLEUNIT.,$,.RADIAN.);
#18=IFCSITE('0BrSite000000000000002',#2,'CorridorSite',$,$,#19,$,$,.ELEMENT.,$,$,$,$,$);
#19=IFCLOCALPLACEMENT($,#11);
#20=IFCRELAGGREGATES('0BrAggProj000000000001',#2,$,$,#1,(#18));

#100=IFCALIGNMENT('0BrAlign00000000000001',#2,'ViaductTrackCenterline',$,$,$,$,.USERDEFINED.);
#101=IFCALIGNMENTHORIZONTAL('0BrHoriz00000000000001',#2,'HorizPlan',$,$,$,$);
#102=IFCALIGNMENTVERTICAL('0BrVert000000000000001',#2,'VertProfile',$,$,$,$);
#103=IFCRELNESTS('0BrNest000000000000001',#2,$,$,#100,(#101,#102));

/* Horizontal: 100m LINE -> 60m CLOTHOID (R=inf->200m) -> 50m CIRCULARARC (R=200m) */
#110=IFCCARTESIANPOINT((0.0,0.0));
#111=IFCALIGNMENTHORIZONTALSEGMENT($,$,#110,0.0,0.0,0.0,100.0,$,.LINE.);
#112=IFCALIGNMENTSEGMENT('0BrHS10000000000000001',#2,'Tangent1',$,$,$,$,#111);
#113=IFCCARTESIANPOINT((100.0,0.0));
#114=IFCALIGNMENTHORIZONTALSEGMENT($,$,#113,0.0,0.0,200.0,60.0,$,.CLOTHOID.);
#115=IFCALIGNMENTSEGMENT('0BrHS20000000000000002',#2,'SpiralIn',$,$,$,$,#114);
#116=IFCCARTESIANPOINT((159.8651399,2.9951811));
#117=IFCALIGNMENTHORIZONTALSEGMENT($,$,#116,0.15,200.0,200.0,50.0,$,.CIRCULARARC.);
#118=IFCALIGNMENTSEGMENT('0BrHS30000000000000003',#2,'CircularCurve1',$,$,$,$,#117);
#119=IFCRELNESTS('0BrNestH00000000000001',#2,$,$,#101,(#112,#115,#118));

/* Vertical: 100m CONSTANTGRADIENT (+2%) -> 110m PARABOLICARC (+2% -> -1%) */
#120=IFCALIGNMENTVERTICALSEGMENT($,$,0.0,100.0,10.0,0.02,0.02,$,.CONSTANTGRADIENT.);
#121=IFCALIGNMENTSEGMENT('0BrVS10000000000000001',#2,'ApproachGrade',$,$,$,$,#120);
#122=IFCALIGNMENTVERTICALSEGMENT($,$,100.0,110.0,12.0,0.02,-0.01,$,.PARABOLICARC.);
#123=IFCALIGNMENTSEGMENT('0BrVS20000000000000002',#2,'ViaductCrest',$,$,$,$,#122);
#124=IFCRELNESTS('0BrNestV00000000000001',#2,$,$,#102,(#121,#123));

/* Linear placement at s=130m, lateral=+2.0m, vertical=+0.5m */
#130=IFCPOINTBYDISTANCEEXPRESSION(IFCLENGTHMEASURE(130.0),2.0,0.5,0.0,#100);
#131=IFCAXIS2PLACEMENTLINEAR(#130,$,$);
#132=IFCLINEARPLACEMENT($,#131,$);

/* Tapered bridge deck swept via IFCSECTIONEDSOLIDHORIZONTAL */
#140=IFCRECTANGLEPROFILEDEF(.AREA.,'DeckStart',$,6.0,1.0);
#141=IFCRECTANGLEPROFILEDEF(.AREA.,'DeckEnd',$,8.0,1.2);
#142=IFCPOINTBYDISTANCEEXPRESSION(IFCLENGTHMEASURE(0.0),0.0,0.0,0.0,#100);
#143=IFCAXIS2PLACEMENTLINEAR(#142,$,$);
#144=IFCPOINTBYDISTANCEEXPRESSION(IFCLENGTHMEASURE(210.0),0.0,0.0,0.0,#100);
#145=IFCAXIS2PLACEMENTLINEAR(#144,$,$);
#146=IFCSECTIONEDSOLIDHORIZONTAL(#100,(#140,#141),(#143,#145),.T.);

/* Multi-layer bridge deck wearing/waterproofing/slab assembly */
#150=IFCSLAB('0BrDeckSlab00000000001',#2,'CompositeBridgeDeck',$,$,#19,$,'DECK-01',.FLOOR.);
#151=IFCMATERIAL('Asphalt Wearing Course',$,'Asphalt');
#152=IFCMATERIAL('Waterproofing Membrane',$,'Membrane');
#153=IFCMATERIAL('Prestressed Concrete Deck',$,'Concrete');
#154=IFCMATERIALLAYER(#151,0.08,.F.,'WearingSurface',$,'Finish',1);
#155=IFCMATERIALLAYER(#152,0.01,.F.,'Waterproofing',$,'Membrane',2);
#156=IFCMATERIALLAYER(#153,0.35,.F.,'StructuralDeck',$,'LoadBearing',3);
#157=IFCMATERIALLAYERSET((#154,#155,#156),'BridgeDeckAssembly',$);
#158=IFCMATERIALLAYERSETUSAGE(#157,.AXIS3.,.POSITIVE.,-0.22,$);
#159=IFCRELASSOCIATESMATERIAL('0BrMatRel0000000000001',#2,$,$,(#150),#158);
#160=IFCRELCONTAINEDINSPATIALSTRUCTURE('0BrCont000000000000001',#2,$,$,(#150),#18);
ENDSEC;
END-ISO-10303-21;`;

    const index = indexIfcDocument(bridgeRailIfc4x3);
    assert.equal(index.schema, "IFC4X3_ADD2");
    const brLintErrors = lintIfcContent(bridgeRailIfc4x3, index).filter((d) => d.severity === "error");
    assert.equal(brLintErrors.length, 0, `Unexpected lint errors: ${JSON.stringify(brLintErrors)}`);

    const stations = sampleIfcAlignment3D(100, index, 5);
    assert.ok(stations.length >= 43);
    const s160 = stations.find((s) => Math.abs(s.distAlongM - 160) < 1e-6)!;
    assert.ok(s160, "Expected clothoid endpoint station at s=160m");
    assert.ok(Math.abs(s160.x - 159.8651399) < 1e-4, `Clothoid x=${s160.x}`);
    assert.ok(Math.abs(s160.y - 2.9951811) < 1e-4, `Clothoid y=${s160.y}`);
    assert.ok(Math.abs(s160.z - 12.7090909) < 1e-4, `Parabolic z=${s160.z}`);

    const mat = resolveLinearPlacementMatrix(132, index, stations);
    assert.ok(mat[12] > 129 && mat[12] < 130.5);
    assert.ok(mat[13] > 2.0 && mat[13] < 2.5);
    assert.ok(Math.abs(mat[14] - 12.9772) < 0.02);

    const deckMesh = tessellateSectionedSolidHorizontal(146, index, stations);
    assert.equal(deckMesh.ifcType, "IFCSECTIONEDSOLIDHORIZONTAL");
    const deckVol = computeMeshVolume(deckMesh);
    assert.ok(deckVol > 1500 && deckVol < 1750, `Expected bridge deck volume ~1617 m3, got ${deckVol}`);

    const layers = extractMaterialLayerStack(150, index);
    assert.equal(layers.length, 3);
    assert.deepEqual(
      layers.map((l) => [l.materialName, l.thicknessM]),
      [
        ["Asphalt Wearing Course", 0.08],
        ["Waterproofing Membrane", 0.01],
        ["Prestressed Concrete Deck", 0.35],
      ],
    );
  });

  it("5. Curtain Wall & Structural Frame: IFCCURTAINWALL, IFCMEMBER, IFCPLATE, IFCBEAM, IFCCOLUMN CalculiX .inp FEA export", () => {
    const curtainStructIfc = `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('ViewDefinition [CoordinationView_V2.0]'),'2;1');
FILE_NAME('curtain-frame.ifc','2026-12-06T00:00:00',('Structural Eng'),('ModelScript'),'IfcEngine','MSX-FEA','');
FILE_SCHEMA(('IFC4'));
ENDSEC;
DATA;
#1=IFCPROJECT('0CWProj000000000000001',#2,'CurtainFrameTower',$,$,$,$,(#10),#15);
#2=IFCOWNERHISTORY(#3,#6,$,.ADDED.,1700000000,$,$,1700000000);
#3=IFCPERSONANDORGANIZATION(#4,#5,$);
#4=IFCPERSON($,'StructEng','MSX',$,$,$,$,$);
#5=IFCORGANIZATION($,'ModelScript',$,$,$);
#6=IFCAPPLICATION(#5,'1.0','MSX','MSX');
#10=IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-05,#11,$);
#11=IFCAXIS2PLACEMENT3D(#12,$,$);
#12=IFCCARTESIANPOINT((0.,0.,0.));
#13=IFCDIRECTION((0.,0.,1.));
#15=IFCUNITASSIGNMENT((#16,#17,#18,#19));
#16=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);
#17=IFCSIUNIT(*,.AREAUNIT.,$,.SQUARE_METRE.);
#18=IFCSIUNIT(*,.VOLUMEUNIT.,$,.CUBIC_METRE.);
#19=IFCSIUNIT(*,.PLANEANGLEUNIT.,$,.RADIAN.);
#20=IFCSITE('0CWSite000000000000002',#2,'Site',$,$,#21,$,$,.ELEMENT.,$,$,$,$,$);
#21=IFCLOCALPLACEMENT($,#11);
#22=IFCBUILDING('0CWBldg000000000000003',#2,'AtriumFrame',$,$,#23,$,$,.ELEMENT.,$,$,$);
#23=IFCLOCALPLACEMENT(#21,#11);
#24=IFCBUILDINGSTOREY('0CWStry000000000000004',#2,'Ground',$,$,#25,$,$,.ELEMENT.,0.0);
#25=IFCLOCALPLACEMENT(#23,#11);
#30=IFCRELAGGREGATES('0CWAgg1000000000000001',#2,$,$,#1,(#20));
#31=IFCRELAGGREGATES('0CWAgg2000000000000002',#2,$,$,#20,(#22));
#32=IFCRELAGGREGATES('0CWAgg3000000000000003',#2,$,$,#22,(#24));
#48=IFCAXIS2PLACEMENT2D(#49,$);
#49=IFCCARTESIANPOINT((0.,0.));

/* Structural Columns C1, C2 */
#50=IFCCOLUMN('0CWCol1000000000000001',#2,'SteelColumn_C1',$,$,#51,#52,'C-1',.COLUMN.);
#51=IFCLOCALPLACEMENT(#25,#53);
#52=IFCPRODUCTDEFINITIONSHAPE($,$,(#55));
#53=IFCAXIS2PLACEMENT3D(#54,$,$);
#54=IFCCARTESIANPOINT((0.2,0.2,0.0));
#55=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#56));
#56=IFCEXTRUDEDAREASOLID(#57,#11,#13,4.0);
#57=IFCRECTANGLEPROFILEDEF(.AREA.,'ColProf',#48,0.35,0.35);

#60=IFCCOLUMN('0CWCol2000000000000002',#2,'SteelColumn_C2',$,$,#61,#62,'C-2',.COLUMN.);
#61=IFCLOCALPLACEMENT(#25,#63);
#62=IFCPRODUCTDEFINITIONSHAPE($,$,(#65));
#63=IFCAXIS2PLACEMENT3D(#64,$,$);
#64=IFCCARTESIANPOINT((6.2,0.2,0.0));
#65=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#66));
#66=IFCEXTRUDEDAREASOLID(#67,#11,#13,4.0);
#67=IFCRECTANGLEPROFILEDEF(.AREA.,'ColProf2',#48,0.35,0.35);

/* Structural Girder B1 */
#70=IFCBEAM('0CWBeam100000000000001',#2,'SteelGirder_B1',$,$,#71,#72,'B-1',.BEAM.);
#71=IFCLOCALPLACEMENT(#25,#73);
#72=IFCPRODUCTDEFINITIONSHAPE($,$,(#75));
#73=IFCAXIS2PLACEMENT3D(#74,$,$);
#74=IFCCARTESIANPOINT((3.2,0.2,4.0));
#75=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#76));
#76=IFCEXTRUDEDAREASOLID(#77,#11,#13,0.45);
#77=IFCRECTANGLEPROFILEDEF(.AREA.,'GirderProf',#48,6.0,0.3);

/* Curtain Wall container aggregating vertical Mullion (IFCMEMBER) + Glazing Panel (IFCPLATE) */
#80=IFCCURTAINWALL('0CWCWall00000000000001',#2,'SouthCurtainWall',$,$,#81,$,'CW-01',.NOTDEFINED.);
#81=IFCLOCALPLACEMENT(#25,#82);
#82=IFCAXIS2PLACEMENT3D(#83,$,$);
#83=IFCCARTESIANPOINT((3.2,0.0,0.0));

#90=IFCMEMBER('0CWMullion000000000001',#2,'CurtainMullion_M1',$,$,#91,#92,'M-01',.MULLION.);
#91=IFCLOCALPLACEMENT(#25,#93);
#92=IFCPRODUCTDEFINITIONSHAPE($,$,(#95));
#93=IFCAXIS2PLACEMENT3D(#94,$,$);
#94=IFCCARTESIANPOINT((3.2,0.0,0.0));
#95=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#96));
#96=IFCEXTRUDEDAREASOLID(#97,#11,#13,4.0);
#97=IFCRECTANGLEPROFILEDEF(.AREA.,'MullionProf',#48,0.12,0.18);

#100=IFCPLATE('0CWPlate00000000000001',#2,'CurtainGlazing_P1',$,$,#101,#102,'PL-01',.CURTAIN_PANEL.);
#101=IFCLOCALPLACEMENT(#25,#103);
#102=IFCPRODUCTDEFINITIONSHAPE($,$,(#105));
#103=IFCAXIS2PLACEMENT3D(#104,$,$);
#104=IFCCARTESIANPOINT((1.7,0.0,0.0));
#105=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#106));
#106=IFCEXTRUDEDAREASOLID(#107,#11,#13,4.0);
#107=IFCRECTANGLEPROFILEDEF(.AREA.,'PanelProf',#48,2.8,0.04);

#108=IFCRELAGGREGATES('0CWAggCurtain000000001',#2,$,$,#80,(#90,#100));
#110=IFCRELCONTAINEDINSPATIALSTRUCTURE('0CWCont000000000000001',#2,$,$,(#50,#60,#70,#80),#24);

#120=IFCMATERIAL('Structural Steel S355',$,'Steel');
#121=IFCRELASSOCIATESMATERIAL('0CWMatSteel00000000001',#2,$,$,(#50,#60,#70,#90,#100),#120);
ENDSEC;
END-ISO-10303-21;`;

    const index = indexIfcDocument(curtainStructIfc);
    assert.equal(index.entitiesByType.get("IFCCURTAINWALL")?.length, 1);
    assert.equal(index.entitiesByType.get("IFCMEMBER")?.length, 1);
    assert.equal(index.entitiesByType.get("IFCPLATE")?.length, 1);
    assert.equal(lintIfcContent(curtainStructIfc, index).filter((d) => d.severity === "error").length, 0);

    const meshes = compileIfcDocument(index);
    const fea = exportIfcToCalculixFea(index, meshes);

    // 2 columns + 1 beam + 1 curtain wall mullion (IFCMEMBER) + 1 curtain panel (IFCPLATE) = 5 structural members
    assert.equal(fea.members.length, 5);
    const memberTypes = new Set(fea.members.map((m) => m.ifcType));
    assert.ok(memberTypes.has("IFCCOLUMN"));
    assert.ok(memberTypes.has("IFCBEAM"));
    assert.ok(memberTypes.has("IFCMEMBER"));
    assert.ok(memberTypes.has("IFCPLATE"));

    assert.ok(fea.calculixInp.includes("*HEADING"));
    assert.ok(fea.calculixInp.includes("*NODE"));
    assert.ok(fea.calculixInp.includes("*ELEMENT, TYPE=C3D4"));
    assert.ok(fea.calculixInp.includes("*MATERIAL, NAME=STRUCTURAL_STEEL_S355"));
    assert.ok(fea.calculixInp.includes("*BOUNDARY"));
    assert.ok(fea.calculixInp.includes("*DLOAD"));
    assert.ok(fea.calculixInp.includes("*STATIC"));

    assert.ok(fea.summary.totalMassKg > 1000);
    assert.ok(fea.summary.maxDeflectionM > 0 && fea.summary.maxDeflectionM < 0.05);
    assert.ok(fea.summary.maxUtilizationRatio > 0 && fea.summary.maxUtilizationRatio < 1.0);
  });

  it("6. Multi-Storey Stair & Egress Navigation: 2D Dijkstra shortest path across connected spaces & exit doors (IBC-2024 / NFPA-101)", async () => {
    const multiStoreyEgressIfc = `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('ViewDefinition [CoordinationView_V2.0]'),'2;1');
FILE_NAME('multistorey-egress.ifc','2026-12-06T00:00:00',('LifeSafety'),('ModelScript'),'IfcEngine','MSX-Egress','');
FILE_SCHEMA(('IFC4'));
ENDSEC;
DATA;
#1=IFCPROJECT('0EgProj000000000000001',#2,'MultiStoreyEgress',$,$,$,$,(#10),#15);
#2=IFCOWNERHISTORY(#3,#6,$,.ADDED.,1700000000,$,$,1700000000);
#3=IFCPERSONANDORGANIZATION(#4,#5,$);
#4=IFCPERSON($,'LifeSafety','MSX',$,$,$,$,$);
#5=IFCORGANIZATION($,'ModelScript',$,$,$);
#6=IFCAPPLICATION(#5,'1.0','MSX','MSX');
#10=IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-05,#11,$);
#11=IFCAXIS2PLACEMENT3D(#12,$,$);
#12=IFCCARTESIANPOINT((0.,0.,0.));
#13=IFCDIRECTION((0.,0.,1.));
#15=IFCUNITASSIGNMENT((#16,#17,#18,#19));
#16=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);
#17=IFCSIUNIT(*,.AREAUNIT.,$,.SQUARE_METRE.);
#18=IFCSIUNIT(*,.VOLUMEUNIT.,$,.CUBIC_METRE.);
#19=IFCSIUNIT(*,.PLANEANGLEUNIT.,$,.RADIAN.);
#20=IFCSITE('0EgSite000000000000002',#2,'Site',$,$,#21,$,$,.ELEMENT.,$,$,$,$,$);
#21=IFCLOCALPLACEMENT($,#11);
#22=IFCBUILDING('0EgBldg000000000000003',#2,'OfficeTower',$,$,#23,$,$,.ELEMENT.,$,$,$);
#23=IFCLOCALPLACEMENT(#21,#11);
#24=IFCBUILDINGSTOREY('0EgStry000000000000004',#2,'Ground Floor',$,$,#25,$,$,.ELEMENT.,0.0);
#25=IFCLOCALPLACEMENT(#23,#11);
#26=IFCBUILDINGSTOREY('0EgStry100000000000005',#2,'Level 1',$,$,#27,$,$,.ELEMENT.,3.5);
#27=IFCLOCALPLACEMENT(#23,#28);
#28=IFCAXIS2PLACEMENT3D(#29,$,$);
#29=IFCCARTESIANPOINT((0.,0.,3.5));
#30=IFCRELAGGREGATES('0EgAgg1000000000000001',#2,$,$,#1,(#20));
#31=IFCRELAGGREGATES('0EgAgg2000000000000002',#2,$,$,#20,(#22));
#32=IFCRELAGGREGATES('0EgAgg3000000000000003',#2,$,$,#22,(#24,#26));
#48=IFCAXIS2PLACEMENT2D(#49,$);
#49=IFCCARTESIANPOINT((0.,0.));

/* Ground Floor spaces: Office_101 (centroid 3,2.5) -> Corridor_102 (3,6.0) -> Exterior_Exit_Door (9,6.0) */
#40=IFCSPACE('0EgSpc1010000000000001',#2,'Office_101',$,$,#41,#42,'Office 101',.ELEMENT.,.INTERNAL.,0.0);
#41=IFCLOCALPLACEMENT(#25,#43);
#42=IFCPRODUCTDEFINITIONSHAPE($,$,(#45));
#43=IFCAXIS2PLACEMENT3D(#44,$,$);
#44=IFCCARTESIANPOINT((3.0,2.5,0.0));
#45=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#46));
#46=IFCEXTRUDEDAREASOLID(#47,#11,#13,3.0);
#47=IFCRECTANGLEPROFILEDEF(.AREA.,'Off101Prof',#48,6.0,5.0);

#50=IFCSPACE('0EgSpc1020000000000002',#2,'Corridor_102',$,$,#51,#52,'Corridor 102',.ELEMENT.,.INTERNAL.,0.0);
#51=IFCLOCALPLACEMENT(#25,#53);
#52=IFCPRODUCTDEFINITIONSHAPE($,$,(#55));
#53=IFCAXIS2PLACEMENT3D(#54,$,$);
#54=IFCCARTESIANPOINT((4.5,6.0,0.0));
#55=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#56));
#56=IFCEXTRUDEDAREASOLID(#57,#11,#13,3.0);
#57=IFCRECTANGLEPROFILEDEF(.AREA.,'Corr102Prof',#48,9.0,2.0);
#58=IFCRELAGGREGATES('0EgAggGndSpc000000001',#2,$,$,#24,(#40,#50));

/* Level 1 spaces: Studio_201 (centroid 3,2.5) -> UpperCorridor_202 (4.5,6.0) -> ExitStairwell_203 (9.5,6.0) */
#60=IFCSPACE('0EgSpc2010000000000003',#2,'Studio_201',$,$,#61,#62,'Studio 201',.ELEMENT.,.INTERNAL.,3.5);
#61=IFCLOCALPLACEMENT(#27,#43);
#62=IFCPRODUCTDEFINITIONSHAPE($,$,(#65));
#65=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#66));
#66=IFCEXTRUDEDAREASOLID(#47,#11,#13,3.0);

#70=IFCSPACE('0EgSpc2020000000000004',#2,'UpperCorridor_202',$,$,#71,#72,'Upper Corridor',.ELEMENT.,.INTERNAL.,3.5);
#71=IFCLOCALPLACEMENT(#27,#53);
#72=IFCPRODUCTDEFINITIONSHAPE($,$,(#75));
#75=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#76));
#76=IFCEXTRUDEDAREASOLID(#57,#11,#13,3.0);

#80=IFCSPACE('0EgSpc2030000000000005',#2,'ExitStairwell_203',$,$,#81,#82,'Exit Stairwell',.ELEMENT.,.INTERNAL.,3.5);
#81=IFCLOCALPLACEMENT(#27,#83);
#82=IFCPRODUCTDEFINITIONSHAPE($,$,(#85));
#83=IFCAXIS2PLACEMENT3D(#84,$,$);
#84=IFCCARTESIANPOINT((10.5,6.0,3.5));
#85=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#86));
#86=IFCEXTRUDEDAREASOLID(#87,#11,#13,3.0);
#87=IFCRECTANGLEPROFILEDEF(.AREA.,'StairSpcProf',#48,3.0,2.0);
#88=IFCRELAGGREGATES('0EgAggL1Spc0000000002',#2,$,$,#26,(#60,#70,#80));

/* Physical Stair connecting Ground Floor to Level 1 */
#90=IFCSTAIR('0EgStair00000000000001',#2,'EgressStair_ST1',$,$,#91,#92,'ST-01',.STRAIGHT_RUN_STAIR.);
#91=IFCLOCALPLACEMENT(#25,#93);
#92=IFCPRODUCTDEFINITIONSHAPE($,$,(#95));
#93=IFCAXIS2PLACEMENT3D(#94,$,$);
#94=IFCCARTESIANPOINT((10.5,6.0,0.0));
#95=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#96));
#96=IFCEXTRUDEDAREASOLID(#87,#11,#13,3.5);

/* Ground floor walls & doors */
#100=IFCWALL('0EgWallGndInt000000001',#2,'GndPartitionWall',$,$,#101,#102,'W-G1',.STANDARD.);
#101=IFCLOCALPLACEMENT(#25,#103);
#102=IFCPRODUCTDEFINITIONSHAPE($,$,(#105));
#103=IFCAXIS2PLACEMENT3D(#104,$,$);
#104=IFCCARTESIANPOINT((4.5,5.0,0.0));
#105=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#106));
#106=IFCEXTRUDEDAREASOLID(#107,#11,#13,3.0);
#107=IFCRECTANGLEPROFILEDEF(.AREA.,'WG1Prof',#48,9.0,0.15);

#110=IFCDOOR('0EgDoor101000000000001',#2,'Door_Office101',$,$,#111,$,'D-101',2.1,0.95,.DOOR.,.SINGLE_SWING_LEFT.,$);
#111=IFCLOCALPLACEMENT(#25,#112);
#112=IFCAXIS2PLACEMENT3D(#113,$,$);
#113=IFCCARTESIANPOINT((3.0,5.0,0.0));

#115=IFCDOOR('0EgDoorExitGnd00000002',#2,'Exterior_Exit_Door',$,$,#116,$,'D-EXIT',2.1,1.10,.DOOR.,.SINGLE_SWING_LEFT.,$);
#116=IFCLOCALPLACEMENT(#25,#117);
#117=IFCAXIS2PLACEMENT3D(#118,$,$);
#118=IFCCARTESIANPOINT((9.0,6.0,0.0));

/* Level 1 doors */
#120=IFCDOOR('0EgDoor201000000000003',#2,'Door_Studio201',$,$,#121,$,'D-201',2.1,0.95,.DOOR.,.SINGLE_SWING_LEFT.,$);
#121=IFCLOCALPLACEMENT(#27,#112);

#125=IFCDOOR('0EgDoorStair2030000004',#2,'Stairwell_Exit_Door_L1',$,$,#126,$,'D-STAIR-L1',2.1,1.0,.DOOR.,.SINGLE_SWING_LEFT.,$);
#126=IFCLOCALPLACEMENT(#27,#127);
#127=IFCAXIS2PLACEMENT3D(#128,$,$);
#128=IFCCARTESIANPOINT((9.0,6.0,0.0));

/* Containment */
#130=IFCRELCONTAINEDINSPATIALSTRUCTURE('0EgContGnd000000000001',#2,$,$,(#90,#100,#110,#115),#24);
#131=IFCRELCONTAINEDINSPATIALSTRUCTURE('0EgContL10000000000002',#2,$,$,(#120,#125),#26);

/* FireRating + IsExternal + IsExitRoute properties */
#140=IFCPROPERTYSET('0EgPsetWall00000000001',#2,'Pset_WallCommon',$,(#141));
#141=IFCPROPERTYSINGLEVALUE('FireRating',$,IFCLABEL('1HR'),$);
#142=IFCRELDEFINESBYPROPERTIES('0EgRelWall000000000001',#2,$,$,(#100),#140);

#145=IFCPROPERTYSET('0EgPsetDoorExit0000002',#2,'Pset_DoorCommon',$,(#146,#147));
#146=IFCPROPERTYSINGLEVALUE('IsExternal',$,IFCBOOLEAN(.T.),$);
#147=IFCPROPERTYSINGLEVALUE('FireRating',$,IFCLABEL('1HR'),$);
#148=IFCRELDEFINESBYPROPERTIES('0EgRelDoorExit00000002',#2,$,$,(#115),#145);

#150=IFCPROPERTYSET('0EgPsetDoorInt00000003',#2,'Pset_DoorCommon',$,(#151,#152));
#151=IFCPROPERTYSINGLEVALUE('IsExternal',$,IFCBOOLEAN(.F.),$);
#152=IFCPROPERTYSINGLEVALUE('FireRating',$,IFCLABEL('1HR'),$);
#153=IFCRELDEFINESBYPROPERTIES('0EgRelDoorInt000000003',#2,$,$,(#110,#120,#125),#150);

#155=IFCPROPERTYSET('0EgPsetStairSpc0000004',#2,'Pset_SpaceOccupancyRequirements',$,(#156));
#156=IFCPROPERTYSINGLEVALUE('IsExitRoute',$,IFCBOOLEAN(.T.),$);
#157=IFCRELDEFINESBYPROPERTIES('0EgRelStairSpc00000004',#2,$,$,(#80),#155);

/* Space boundaries linking doors & spaces */
#160=IFCRELSPACEBOUNDARY('0EgSB10000000000000001',#2,$,$,#40,#110,$,.PHYSICAL.,.INTERNAL.);
#161=IFCRELSPACEBOUNDARY('0EgSB20000000000000002',#2,$,$,#50,#110,$,.PHYSICAL.,.INTERNAL.);
#162=IFCRELSPACEBOUNDARY('0EgSB30000000000000003',#2,$,$,#50,#115,$,.PHYSICAL.,.EXTERNAL.);
#163=IFCRELSPACEBOUNDARY('0EgSB40000000000000004',#2,$,$,#60,#120,$,.PHYSICAL.,.INTERNAL.);
#164=IFCRELSPACEBOUNDARY('0EgSB50000000000000005',#2,$,$,#70,#120,$,.PHYSICAL.,.INTERNAL.);
#165=IFCRELSPACEBOUNDARY('0EgSB60000000000000006',#2,$,$,#70,#125,$,.PHYSICAL.,.INTERNAL.);
#166=IFCRELSPACEBOUNDARY('0EgSB70000000000000007',#2,$,$,#80,#125,$,.PHYSICAL.,.INTERNAL.);
ENDSEC;
END-ISO-10303-21;`;

    const index = indexIfcDocument(multiStoreyEgressIfc);
    assert.equal(index.entitiesByType.get("IFCSTAIR")?.length, 1);
    assert.equal(lintIfcContent(multiStoreyEgressIfc, index).filter((d) => d.severity === "error").length, 0);

    const meshes = compileIfcDocument(index, { applyVoids: true });
    const paths = computeEgressTravelPaths(index, meshes);
    assert.equal(paths.length, 5, "Expected Dijkstra egress paths for all 5 spaces across 2 storeys");

    const office101 = paths.find((p) => p.spaceName === "Office_101")!;
    assert.ok(office101.reachable && !office101.exceedsLimit);
    assert.equal(office101.exitDoorName, "Exterior_Exit_Door");
    // Office (3,2.5) -> Door (3,5) [2.5m] -> ExitDoor (9,6) [sqrt(36+1) = 6.0827m] => ~8.58m
    assert.ok(
      office101.travelDistanceM > 8.0 && office101.travelDistanceM < 9.5,
      `Office_101 dist=${office101.travelDistanceM}`,
    );

    const studio201 = paths.find((p) => p.spaceName === "Studio_201")!;
    assert.ok(studio201.reachable && !studio201.exceedsLimit);
    assert.ok(
      studio201.travelDistanceM > 8.0 && studio201.travelDistanceM < 15.0,
      `Studio_201 dist=${studio201.travelDistanceM}`,
    );

    const ibcReport = await verifyIfcCodePack(index, meshes, "IBC-2024");
    const nfpaReport = await verifyIfcCodePack(index, meshes, "NFPA-101");
    assert.equal(ibcReport.passed, true, `IBC-2024 violations: ${ibcReport.violations.join("; ")}`);
    assert.equal(nfpaReport.passed, true, `NFPA-101 violations: ${nfpaReport.violations.join("; ")}`);
  });

  it("7. Fire Compartment & Rated Assemblies: fire-boundary continuity across IFCRELSPACEBOUNDARY & FireRating under Z3/SMT verification", async () => {
    // 1. Compliant fire-compartmented simple-building.ifc passes SMT fire witness
    const compliantIdx = indexIfcDocument(simpleBuildingIfc);
    const compliantFire = (await verifyIfcBuildingCodes(compliantIdx, { rules: ["fire"] }))[0]!;
    assert.equal(compliantFire.category, "fire");
    assert.equal(compliantFire.passed, true, `Expected compliant fire witness: ${compliantFire.message}`);

    // 2. Degrade CorridorPartitionWall #80 FireRating from 1HR -> 0.5HR across distinct compartments
    const breachedIfc = simpleBuildingIfc
      .replace(
        "#211=IFCPROPERTYSINGLEVALUE('FireRating',$,IFCLABEL('1HR'),$);",
        "#211=IFCPROPERTYSINGLEVALUE('FireRating',$,IFCLABEL('0.5HR'),$);",
      )
      .replace(
        "#281=IFCPROPERTYSINGLEVALUE('FireCompartment',$,IFCLABEL('CompartmentA'),$);",
        "#281=IFCPROPERTYSINGLEVALUE('FireCompartment',$,IFCLABEL('CompartmentB'),$);",
      );
    const breachedIdx = indexIfcDocument(breachedIfc);
    const breachedFire = (await verifyIfcBuildingCodes(breachedIdx, { rules: ["fire"] }))[0]!;
    assert.equal(breachedFire.category, "fire");
    assert.equal(breachedFire.passed, false, "Expected SMT fire verification to catch < 1HR compartment boundary");

    // 3. Noncompliant fixture with missing FireRating on #80 between ZoneA & ZoneB also fails
    const noncompIdx = indexIfcDocument(noncompliantIfc);
    const noncompFire = (await verifyIfcBuildingCodes(noncompIdx, { rules: ["fire"] }))[0]!;
    assert.equal(noncompFire.passed, false);
  });

  it("8. Thermal Envelope & Energy Optimization: ASHRAE-90.1-2022, lowerIfcToThermalDae (DAEBuilder), indoor CFD PMV/PPD, and Pareto front", async () => {
    const index = indexIfcDocument(simpleBuildingIfc);
    const meshes = compileIfcDocument(index, { applyVoids: true });

    const ashraeReport = await verifyIfcCodePack(index, meshes, "ASHRAE-90.1-2022");
    assert.equal(ashraeReport.passed, true, `ASHRAE violations: ${ashraeReport.violations.join("; ")}`);

    // DAEBuilder 1R1C multi-zone thermal network
    const daeResult = lowerIfcToThermalDae(index);
    assert.equal(daeResult.zones.length, 3);
    assert.ok(daeResult.dae.getVarCount() >= 4);
    assert.ok(daeResult.dae.getEqCount() >= 3);
    assert.ok(daeResult.zones.every((z) => z.totalConductanceWPerK > 0));
    assert.ok(daeResult.totalDesignHeatFluxW > 0);

    // Indoor CFD SU2 / OpenFOAM export + Fanger PMV/PPD
    const cfd = exportIfcToIndoorCfd(index, meshes);
    assert.equal(cfd.spaces.length, 3);
    assert.ok(cfd.su2Config.includes("SOLVER= INC_RANS"));
    assert.ok(cfd.openFoamBlockMeshDict.includes("blockMeshDict"));
    for (const sp of cfd.spaces) {
      assert.ok(sp.pmv >= -3.0 && sp.pmv <= 3.0, `Expected PMV in [-3, 3], got ${sp.pmv}`);
      assert.ok(sp.ppd >= 5.0 && sp.ppd <= 100.0, `Expected PPD in [5, 100], got ${sp.ppd}`);
    }

    // 3-objective non-dominated Pareto front
    const pareto = await optimizeIfcEnvelopePareto(simpleBuildingIfc, { useZ3: false });
    assert.equal(pareto.gatingMode, "full");
    assert.ok(pareto.paretoFront.length >= 2);
    const feasible = pareto.candidates.filter((c) => c.feasible);
    for (const member of pareto.paretoFront) {
      assert.equal(member.feasible, true);
      for (const other of feasible) {
        assert.equal(strictlyDominates(other.objectives, member.objectives), false);
      }
    }

    const recIdx = indexIfcDocument(pareto.recommendedText);
    const recMeshes = compileIfcDocument(recIdx, { applyVoids: true });
    const recAshrae = await verifyIfcCodePack(recIdx, recMeshes, "ASHRAE-90.1-2022");
    assert.equal(recAshrae.passed, true, `Recommended Pareto design failed ASHRAE: ${recAshrae.violations.join("; ")}`);
  });

  it("9. MEP Hydronic/Air Loops & Campus Co-Simulation: IFCDISTRIBUTIONSYSTEM, IFCRELCONNECTSPORTS, EPANET + OpenDSS + SWMM + SSP", () => {
    const campusMepIfc = `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('ViewDefinition [CoordinationView_V2.0]'),'2;1');
FILE_NAME('campus-mep-cosim.ifc','2026-12-06T00:00:00',('MEP Eng'),('ModelScript'),'IfcEngine','MSX-MEP','');
FILE_SCHEMA(('IFC4'));
ENDSEC;
DATA;
#1=IFCPROJECT('0MepProj00000000000001',#2,'CampusUtilityPlant',$,$,$,$,(#10),#15);
#2=IFCOWNERHISTORY(#3,#6,$,.ADDED.,1700000000,$,$,1700000000);
#3=IFCPERSONANDORGANIZATION(#4,#5,$);
#4=IFCPERSON($,'MEPEng','MSX',$,$,$,$,$);
#5=IFCORGANIZATION($,'ModelScript',$,$,$);
#6=IFCAPPLICATION(#5,'1.0','MSX','MSX');
#10=IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-05,#11,$);
#11=IFCAXIS2PLACEMENT3D(#12,$,$);
#12=IFCCARTESIANPOINT((0.,0.,0.));
#13=IFCDIRECTION((0.,0.,1.));
#14=IFCDIRECTION((1.,0.,0.));
#15=IFCUNITASSIGNMENT((#16,#17,#18,#19));
#16=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);
#17=IFCSIUNIT(*,.AREAUNIT.,$,.SQUARE_METRE.);
#18=IFCSIUNIT(*,.VOLUMEUNIT.,$,.CUBIC_METRE.);
#19=IFCSIUNIT(*,.PLANEANGLEUNIT.,$,.RADIAN.);
#20=IFCSITE('0MepSite00000000000002',#2,'CampusSite',$,$,#21,$,$,.ELEMENT.,$,$,$,$,$);
#21=IFCLOCALPLACEMENT($,#11);
#22=IFCBUILDING('0MepBldg00000000000003',#2,'CentralPlant',$,$,#23,$,$,.ELEMENT.,$,$,$);
#23=IFCLOCALPLACEMENT(#21,#11);
#24=IFCBUILDINGSTOREY('0MepStry00000000000004',#2,'PlantFloor',$,$,#25,$,$,.ELEMENT.,0.0);
#25=IFCLOCALPLACEMENT(#23,#11);
#30=IFCRELAGGREGATES('0MepAgg100000000000001',#2,$,$,#1,(#20));
#31=IFCRELAGGREGATES('0MepAgg200000000000002',#2,$,$,#20,(#22));
#32=IFCRELAGGREGATES('0MepAgg300000000000003',#2,$,$,#22,(#24));
#48=IFCAXIS2PLACEMENT2D(#49,$);
#49=IFCCARTESIANPOINT((0.,0.));

#40=IFCSPACE('0MepSpace0000000000001',#2,'MechanicalRoom_101',$,$,#41,#42,'Mech Room',.ELEMENT.,.INTERNAL.,0.0);
#41=IFCLOCALPLACEMENT(#25,#43);
#42=IFCPRODUCTDEFINITIONSHAPE($,$,(#45));
#43=IFCAXIS2PLACEMENT3D(#44,$,$);
#44=IFCCARTESIANPOINT((5.0,4.0,0.0));
#45=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#46));
#46=IFCEXTRUDEDAREASOLID(#47,#11,#13,4.0);
#47=IFCRECTANGLEPROFILEDEF(.AREA.,'MechProf',#48,10.0,8.0);
#490=IFCRELAGGREGATES('0MepAggSpc00000000001',#2,$,$,#24,(#40));

#50=IFCSLAB('0MepRoofSlab0000000001',#2,'PlantRoofSlab',$,$,#51,#52,'RS-01',.ROOF.);
#51=IFCLOCALPLACEMENT(#25,#53);
#52=IFCPRODUCTDEFINITIONSHAPE($,$,(#55));
#53=IFCAXIS2PLACEMENT3D(#54,$,$);
#54=IFCCARTESIANPOINT((5.0,4.0,4.0));
#55=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#56));
#56=IFCEXTRUDEDAREASOLID(#57,#11,#13,0.25);
#57=IFCRECTANGLEPROFILEDEF(.AREA.,'RoofProf',#48,10.0,8.0);

/* Hydronic chilled water loop: Tank -> Pipe -> Fitting */
#60=IFCTANK('0MepTank00000000000001',#2,'ChilledWaterBufferTank',$,$,#61,#62,'TK-01',.STORAGE.);
#61=IFCLOCALPLACEMENT(#25,#63);
#62=IFCPRODUCTDEFINITIONSHAPE($,$,(#65));
#63=IFCAXIS2PLACEMENT3D(#64,$,$);
#64=IFCCARTESIANPOINT((1.0,1.0,0.0));
#65=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#66));
#66=IFCEXTRUDEDAREASOLID(#67,#11,#13,2.5);
#67=IFCRECTANGLEPROFILEDEF(.AREA.,'TankProf',#48,1.5,1.5);

#70=IFCPIPESEGMENT('0MepPipe00000000000001',#2,'CHWSupplyHeader',$,$,#71,#72,'PW-01',.RIGIDSEGMENT.);
#71=IFCLOCALPLACEMENT(#25,#73);
#72=IFCPRODUCTDEFINITIONSHAPE($,$,(#75));
#73=IFCAXIS2PLACEMENT3D(#74,$,$);
#74=IFCCARTESIANPOINT((2.0,1.0,1.2));
#75=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#76));
#76=IFCEXTRUDEDAREASOLID(#77,#11,#14,6.0);
#77=IFCCIRCLEPROFILEDEF(.AREA.,'PipeProf',#48,0.1);

#80=IFCPIPEFITTING('0MepFit000000000000001',#2,'CHWElbow',$,$,#81,#82,'PF-01',.BEND.);
#81=IFCLOCALPLACEMENT(#25,#83);
#82=IFCPRODUCTDEFINITIONSHAPE($,$,(#85));
#83=IFCAXIS2PLACEMENT3D(#84,$,$);
#84=IFCCARTESIANPOINT((8.0,1.0,1.2));
#85=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#86));
#86=IFCEXTRUDEDAREASOLID(#87,#11,#13,0.3);
#87=IFCCIRCLEPROFILEDEF(.AREA.,'FitProf',#48,0.11);

#88=IFCDISTRIBUTIONPORT('0MepPortW1000000000001',#2,'PipeOut',$,$,#71,$,.SOURCE.,.CHILLEDWATER.,$);
#89=IFCDISTRIBUTIONPORT('0MepPortW2000000000002',#2,'FitIn',$,$,#81,$,.SINK.,.CHILLEDWATER.,$);
#90=IFCRELCONNECTSPORTTOELEMENT('0MepRelPW1000000000001',#2,$,$,#88,#70);
#91=IFCRELCONNECTSPORTTOELEMENT('0MepRelPW2000000000002',#2,$,$,#89,#80);
#92=IFCRELCONNECTSPORTS('0MepConnW0000000000001',#2,$,$,#88,#89,$);
#93=IFCDISTRIBUTIONSYSTEM('0MepSysCHW000000000001',#2,'ChilledWaterSystem',$,$,'CHW',.CHILLEDWATER.);
#94=IFCRELASSIGNSTOGROUP('0MepGrpCHW000000000001',#2,$,$,(#60,#70,#80),$,#93);

/* Air loop: Duct -> Diffuser */
#100=IFCDUCTSEGMENT('0MepDuct00000000000001',#2,'SupplyAirTrunk',$,$,#101,#102,'DA-01',.RIGIDSEGMENT.);
#101=IFCLOCALPLACEMENT(#25,#103);
#102=IFCPRODUCTDEFINITIONSHAPE($,$,(#105));
#103=IFCAXIS2PLACEMENT3D(#104,$,$);
#104=IFCCARTESIANPOINT((2.0,5.0,3.2));
#105=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#106));
#106=IFCEXTRUDEDAREASOLID(#107,#11,#14,5.0);
#107=IFCRECTANGLEPROFILEDEF(.AREA.,'DuctProf',#48,0.4,0.4);

#110=IFCAIRTERMINAL('0MepTerm00000000000001',#2,'SupplyDiffuser_AT1',$,$,#111,#112,'AT-01',.DIFFUSER.);
#111=IFCLOCALPLACEMENT(#25,#113);
#112=IFCPRODUCTDEFINITIONSHAPE($,$,(#115));
#113=IFCAXIS2PLACEMENT3D(#114,$,$);
#114=IFCCARTESIANPOINT((7.0,5.0,3.2));
#115=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#116));
#116=IFCEXTRUDEDAREASOLID(#117,#11,#13,0.15);
#117=IFCCIRCLEPROFILEDEF(.AREA.,'TermProf',#48,0.25);

#118=IFCDISTRIBUTIONPORT('0MepPortA1000000000001',#2,'DuctOut',$,$,#101,$,.SOURCE.,.AIRCONDITIONING.,$);
#119=IFCDISTRIBUTIONPORT('0MepPortA2000000000002',#2,'DiffuserIn',$,$,#111,$,.SINK.,.AIRCONDITIONING.,$);
#120=IFCRELCONNECTSPORTTOELEMENT('0MepRelPA1000000000001',#2,$,$,#118,#100);
#121=IFCRELCONNECTSPORTTOELEMENT('0MepRelPA2000000000002',#2,$,$,#119,#110);
#122=IFCRELCONNECTSPORTS('0MepConnA0000000000001',#2,$,$,#118,#119,$);
#123=IFCDISTRIBUTIONSYSTEM('0MepSysAir000000000002',#2,'SupplyAirSystem',$,$,'Air',.AIRCONDITIONING.);
#124=IFCRELASSIGNSTOGROUP('0MepGrpAir000000000002',#2,$,$,(#100,#110),$,#123);

/* Electrical power panel & lighting load */
#130=IFCELECTRICDISTRIBUTIONBOARD('0MepPanel0000000000001',#2,'PlantMDP1',$,$,#131,$,'MDP-1',.MAINBOARD.);
#131=IFCLOCALPLACEMENT(#25,#132);
#132=IFCAXIS2PLACEMENT3D(#133,$,$);
#133=IFCCARTESIANPOINT((0.5,6.0,1.5));

#140=IFCLIGHTFIXTURE('0MepLight0000000000001',#2,'HighBayLED_L1',$,$,#141,$,'L-01',.DIRECTIONSOURCE.);
#141=IFCLOCALPLACEMENT(#25,#142);
#142=IFCAXIS2PLACEMENT3D(#143,$,$);
#143=IFCCARTESIANPOINT((5.0,4.0,3.6));

#150=IFCRELCONTAINEDINSPATIALSTRUCTURE('0MepCont00000000000001',#2,$,$,(#50,#60,#70,#80,#100,#110,#130,#140),#24);
ENDSEC;
END-ISO-10303-21;`;

    const index = indexIfcDocument(campusMepIfc);
    assert.equal(index.entitiesByType.get("IFCDISTRIBUTIONSYSTEM")?.length, 2);
    assert.equal(index.entitiesByType.get("IFCRELCONNECTSPORTS")?.length, 2);
    assert.equal(lintIfcContent(campusMepIfc, index).filter((d) => d.severity === "error").length, 0);

    const mepDiagram = buildIfcDiagram(campusMepIfc, "mep");
    assert.ok(mepDiagram.nodes.length >= 6);
    assert.ok(mepDiagram.edges.length >= 2);

    const meshes = compileIfcDocument(index);
    const cosim = extractCampusUtilityNetworks(index, meshes);

    assert.ok(cosim.epanet.inp.includes("[JUNCTIONS]"));
    assert.ok(cosim.epanet.inp.includes("RES_ChilledWaterBufferTank"));
    assert.ok(cosim.epanet.inp.includes("P_CHWSupplyHeader"));
    assert.ok(cosim.epanet.pipeCount >= 2);

    assert.ok(cosim.opendss.dss.includes("New Circuit."));
    assert.ok(cosim.opendss.dss.includes("L_PlantMDP1"));
    assert.ok(cosim.opendss.dss.includes("LD_HighBayLED_L1"));

    assert.ok(cosim.swmm.inp.includes("[SUBCATCHMENTS]"));
    assert.ok(cosim.swmm.roofAreaM2 >= 75, `Expected 10x8=80m2 roof area, got ${cosim.swmm.roofAreaM2}`);

    assert.ok(cosim.ssp.xml.includes("<ssd:SystemStructureDescription"));
    assert.equal(cosim.ssp.componentCount, 4);
    assert.equal(cosim.ssp.connectionCount, 4);
  });

  it("10. 4D/5D/6D Lifecycle BIM: IFCTASK CPM + workspace clashes, 5D quantity/cost takeoff, and 6D EN 15978 A1-A5 + B6", () => {
    const lifecycleIfc = `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('ViewDefinition [CoordinationView_V2.0]'),'2;1');
FILE_NAME('lifecycle-corpus.ifc','2026-12-06T00:00:00',('BIM Manager'),('ModelScript'),'IfcEngine','MSX-4D5D6D','');
FILE_SCHEMA(('IFC4'));
ENDSEC;
DATA;
#1=IFCPROJECT('0LcProj000000000000001',#2,'LifecycleCorpus',$,$,$,$,(#10),#15);
#2=IFCOWNERHISTORY(#3,#6,$,.ADDED.,1700000000,$,$,1700000000);
#3=IFCPERSONANDORGANIZATION(#4,#5,$);
#4=IFCPERSON($,'BIM','MSX',$,$,$,$,$);
#5=IFCORGANIZATION($,'ModelScript',$,$,$);
#6=IFCAPPLICATION(#5,'1.0','MSX','MSX');
#10=IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-05,#11,$);
#11=IFCAXIS2PLACEMENT3D(#12,$,$);
#12=IFCCARTESIANPOINT((0.,0.,0.));
#13=IFCDIRECTION((0.,0.,1.));
#14=IFCDIRECTION((1.,0.,0.));
#15=IFCUNITASSIGNMENT((#16,#17,#18,#19,#190));
#16=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);
#17=IFCSIUNIT(*,.AREAUNIT.,$,.SQUARE_METRE.);
#18=IFCSIUNIT(*,.VOLUMEUNIT.,$,.CUBIC_METRE.);
#19=IFCSIUNIT(*,.PLANEANGLEUNIT.,$,.RADIAN.);
#190=IFCMONETARYUNIT('USD');
#20=IFCSITE('0LcSite000000000000002',#2,'Site',$,$,#21,$,$,.ELEMENT.,$,$,$,$,$);
#21=IFCLOCALPLACEMENT($,#11);
#22=IFCBUILDING('0LcBldg000000000000003',#2,'OfficePod',$,$,#23,$,$,.ELEMENT.,$,$,$);
#23=IFCLOCALPLACEMENT(#21,#11);
#24=IFCBUILDINGSTOREY('0LcStry000000000000004',#2,'Level 0',$,$,#25,$,$,.ELEMENT.,0.0);
#25=IFCLOCALPLACEMENT(#23,#11);
#30=IFCRELAGGREGATES('0LcAgg1000000000000001',#2,$,$,#1,(#20));
#31=IFCRELAGGREGATES('0LcAgg2000000000000002',#2,$,$,#20,(#22));
#32=IFCRELAGGREGATES('0LcAgg3000000000000003',#2,$,$,#22,(#24));
#48=IFCAXIS2PLACEMENT2D(#49,$);
#49=IFCCARTESIANPOINT((0.,0.));

#40=IFCSPACE('0LcSpc0000000000000001',#2,'Zone_A',$,$,#41,#42,'Zone A',.ELEMENT.,.INTERNAL.,0.0);
#41=IFCLOCALPLACEMENT(#25,#43);
#42=IFCPRODUCTDEFINITIONSHAPE($,$,(#45));
#43=IFCAXIS2PLACEMENT3D(#44,$,$);
#44=IFCCARTESIANPOINT((4.0,4.0,0.0));
#45=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#46));
#46=IFCEXTRUDEDAREASOLID(#47,#11,#13,3.0);
#47=IFCRECTANGLEPROFILEDEF(.AREA.,'ZoneProf',#48,8.0,8.0);
#33=IFCRELAGGREGATES('0LcAggSpc0000000000001',#2,$,$,#24,(#40));
#400=IFCELEMENTQUANTITY('0LcQtoSpc0000000000001',#2,'Qto_SpaceBaseQuantities',$,'BaseQuantities',(#401));
#401=IFCQUANTITYAREA('NetFloorArea',$,$,64.0,$);
#402=IFCRELDEFINESBYPROPERTIES('0LcRelQtoSpc0000000001',#2,$,$,(#40),#400);

#100=IFCSLAB('0LcSlab000000000000001',#2,'BaseSlab',$,$,#101,#102,'S-01',.FLOOR.);
#101=IFCLOCALPLACEMENT(#25,#103);
#102=IFCPRODUCTDEFINITIONSHAPE($,$,(#105));
#103=IFCAXIS2PLACEMENT3D(#104,$,$);
#104=IFCCARTESIANPOINT((4.0,4.0,-0.25));
#105=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#106));
#106=IFCEXTRUDEDAREASOLID(#107,#11,#13,0.25);
#107=IFCRECTANGLEPROFILEDEF(.AREA.,'SlabProf',#48,8.0,8.0);

#110=IFCWALL('0LcWall000000000000001',#2,'ExteriorWall',$,$,#111,#112,'W-01',.STANDARD.);
#111=IFCLOCALPLACEMENT(#25,#113);
#112=IFCPRODUCTDEFINITIONSHAPE($,$,(#115));
#113=IFCAXIS2PLACEMENT3D(#114,$,$);
#114=IFCCARTESIANPOINT((4.0,0.0,0.0));
#115=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#116));
#116=IFCEXTRUDEDAREASOLID(#117,#11,#13,3.0);
#117=IFCRECTANGLEPROFILEDEF(.AREA.,'WallProf',#48,8.0,0.3);

/* Girder & Duct occupying overlapping workspace at (4, 2, 1.8) concurrently during days 6..10 */
#120=IFCBEAM('0LcBeam000000000000001',#2,'SteelBeam',$,$,#121,#122,'B-01',.BEAM.);
#121=IFCLOCALPLACEMENT(#25,#123);
#122=IFCPRODUCTDEFINITIONSHAPE($,$,(#125));
#123=IFCAXIS2PLACEMENT3D(#124,$,$);
#124=IFCCARTESIANPOINT((4.0,2.0,1.8));
#125=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#126));
#126=IFCEXTRUDEDAREASOLID(#127,#11,#13,0.4);
#127=IFCRECTANGLEPROFILEDEF(.AREA.,'BeamProf',#48,5.0,0.4);

#130=IFCDUCTSEGMENT('0LcDuct000000000000001',#2,'SupplyDuct',$,$,#131,#132,'D-01',.RIGIDSEGMENT.);
#131=IFCLOCALPLACEMENT(#25,#133);
#132=IFCPRODUCTDEFINITIONSHAPE($,$,(#135));
#133=IFCAXIS2PLACEMENT3D(#134,$,$);
#134=IFCCARTESIANPOINT((4.0,2.0,1.8));
#135=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#136));
#136=IFCEXTRUDEDAREASOLID(#137,#11,#14,4.0);
#137=IFCRECTANGLEPROFILEDEF(.AREA.,'DuctProf',#48,0.5,0.5);

#195=IFCRELCONTAINEDINSPATIALSTRUCTURE('0LcCont000000000000001',#2,$,$,(#100,#110,#120,#130),#24);

/* Thermal properties & space boundary for B6 operational energy */
#200=IFCPROPERTYSET('0LcPsetWall00000000001',#2,'Pset_WallCommon',$,(#201));
#201=IFCPROPERTYSINGLEVALUE('ThermalTransmittance',$,IFCTHERMALTRANSMITTANCEMEASURE(0.22),$);
#202=IFCRELDEFINESBYPROPERTIES('0LcRelPsetWall00000001',#2,$,$,(#110),#200);
#205=IFCRELSPACEBOUNDARY('0LcSB01000000000000001',#2,$,$,#40,#110,$,.PHYSICAL.,.EXTERNAL.);

/* Materials for A1-A5 embodied carbon */
#300=IFCMATERIAL('Reinforced Concrete',$,'Concrete');
#301=IFCMATERIAL('Mineral Wool Insulation',$,'Insulation');
#302=IFCMATERIAL('Structural Steel',$,'Steel');
#303=IFCMATERIAL('Aluminum Sheet',$,'Aluminum');
#310=IFCMATERIALLAYER(#300,0.20,.F.,'Core',$,'Concrete',$);
#311=IFCMATERIALLAYER(#301,0.10,.F.,'Insulation',$,'Insulation',$);
#315=IFCMATERIALLAYERSET((#310,#311),'WallLayers',$);
#316=IFCMATERIALLAYERSETUSAGE(#315,.AXIS2.,.POSITIVE.,-0.15,$);
#320=IFCRELASSOCIATESMATERIAL('0LcRelMatW000000000001',#2,$,$,(#110),#316);
#321=IFCRELASSOCIATESMATERIAL('0LcRelMatS000000000002',#2,$,$,(#100),#300);
#322=IFCRELASSOCIATESMATERIAL('0LcRelMatB000000000003',#2,$,$,(#120),#302);
#323=IFCRELASSOCIATESMATERIAL('0LcRelMatD000000000004',#2,$,$,(#130),#303);

/* 4D WorkSchedule & Tasks */
#500=IFCWORKSCHEDULE('0LcWS00000000000000001',#2,'BaselineSchedule',$,$,'WS-1','2026-03-01T08:00:00',$,'Construction',$,$,'2026-03-01T08:00:00',$,.BASELINE.);
#501=IFCTASKTIME('TT1',$,$,.WORKTIME.,IFCDURATION('P4D'),$,$,$,$,$,$,$,$,$,$,$,$,$,$,$);
#502=IFCTASKTIME('TT2',$,$,.WORKTIME.,IFCDURATION('P5D'),$,$,$,$,$,$,$,$,$,$,$,$,$,$,$);
#503=IFCTASKTIME('TT3',$,$,.WORKTIME.,IFCDURATION('P4D'),$,$,$,$,$,$,$,$,$,$,$,$,$,$,$);
#504=IFCTASKTIME('TT4',$,$,.WORKTIME.,IFCDURATION('P6D'),$,$,$,$,$,$,$,$,$,$,$,$,$,$,$);

#511=IFCTASK('0LcTask100000000000001',#2,'Pour Base Slab',$,'Concrete','T1',$,$,$,.F.,1,#501,.CONSTRUCTION.);
#512=IFCTASK('0LcTask200000000000002',#2,'Erect Wall',$,'Masonry','T2',$,$,$,.F.,1,#502,.CONSTRUCTION.);
#513=IFCTASK('0LcTask300000000000003',#2,'Erect Steel Beam',$,'Steel','T3',$,$,$,.F.,1,#503,.CONSTRUCTION.);
#514=IFCTASK('0LcTask400000000000004',#2,'Install HVAC Duct',$,'HVAC','T4',$,$,$,.F.,1,#504,.INSTALLATION.);

#520=IFCRELASSIGNSTOCONTROL('0LcRelWS00000000000001',#2,$,$,(#511,#512,#513,#514),$,#500);
#521=IFCRELASSIGNSTOPROCESS('0LcRelP100000000000001',#2,$,$,(#100),$,#511,$);
#522=IFCRELASSIGNSTOPROCESS('0LcRelP200000000000002',#2,$,$,(#110),$,#512,$);
#523=IFCRELASSIGNSTOPROCESS('0LcRelP300000000000003',#2,$,$,(#120),$,#513,$);
#524=IFCRELASSIGNSTOPROCESS('0LcRelP400000000000004',#2,$,$,(#130),$,#514,$);

#530=IFCLAGTIME('Lag1',$,$,IFCDURATION('P1D'),.WORKTIME.);
#541=IFCRELSEQUENCE('0LcSeq1000000000000001',#2,$,$,#511,#512,$,.FINISH_START.,$);
#542=IFCRELSEQUENCE('0LcSeq2000000000000002',#2,$,$,#512,#513,#530,.START_START.,$);
#543=IFCRELSEQUENCE('0LcSeq3000000000000003',#2,$,$,#512,#514,#530,.START_START.,$);

/* 5D Cost item */
#601=IFCCOSTVALUE('WallRate',$,IFCMONETARYMEASURE(400.0),#605,$,$,'Composite',$,.ADD.,$);
#605=IFCMEASUREWITHUNIT(1.0,#18);
#606=IFCQUANTITYVOLUME('NetVolume',$,$,7.2,$);
#610=IFCCOSTITEM('0LcCost100000000000001',#2,'Exterior Wall Assembly',$,$,'CI-W01',$,(#601),(#606));
#611=IFCRELASSIGNSTOCONTROL('0LcRelCost000000000001',#2,$,$,(#110),$,#610);
ENDSEC;
END-ISO-10303-21;`;

    const index = indexIfcDocument(lifecycleIfc);
    assert.equal(lintIfcContent(lifecycleIfc, index).filter((d) => d.severity === "error").length, 0);
    const meshes = compileIfcDocument(index, { applyVoids: true });

    // 4D CPM + spatio-temporal clash
    const schedule = analyzeIfc4dSchedule(index, meshes);
    assert.equal(schedule.source, "explicit");
    assert.equal(schedule.hasCycle, false);
    // T1: 0..4 (crit), T2: 4..9 (crit), T3: 5..9 (float 1), T4: 5..11 (crit) => total 11 days
    assert.equal(schedule.totalDurationDays, 11);
    assert.ok(schedule.criticalPathTaskIds.includes(511));
    assert.ok(schedule.criticalPathTaskIds.includes(512));
    assert.ok(schedule.criticalPathTaskIds.includes(514));
    assert.ok(!schedule.criticalPathTaskIds.includes(513));
    const wsClash = schedule.temporalClashes.find(
      (c) => (c.taskAId === 513 && c.taskBId === 514) || (c.taskAId === 514 && c.taskBId === 513),
    );
    assert.ok(wsClash, "Expected concurrent workspace clash between SteelBeam (#513) and SupplyDuct (#514)");
    assert.equal(wsClash.overlapStartDay, 5);
    assert.equal(wsClash.overlapEndDay, 9);
    assert.equal(wsClash.overlapDays, 4);

    // 5D Cost Takeoff
    const cost = computeIfc5dCostTakeoff(index, meshes);
    assert.equal(cost.currency, "USD");
    const wallCost = cost.lineItems.find((i) => i.elementId === 110)!;
    assert.equal(wallCost.quantitySource, "qto");
    assert.equal(wallCost.quantity, 7.2);
    assert.equal(wallCost.unitRate, 400);
    assert.equal(wallCost.totalCost, 2880);
    assert.ok(cost.totalCost > 2880);

    // 6D EN 15978 A1-A5 + B6 Whole-Life Carbon
    const carbon = computeIfc6dWholeLifeCarbon(index, meshes);
    assert.equal(carbon.floorAreaM2, 64);
    assert.ok(carbon.a1ToA3KgCo2e > 0);
    assert.ok(carbon.a4KgCo2e > 0);
    assert.ok(carbon.a5KgCo2e > 0);
    assert.ok(Math.abs(carbon.a1ToA5KgCo2e - (carbon.a1ToA3KgCo2e + carbon.a4KgCo2e + carbon.a5KgCo2e)) < 0.1);
    assert.ok(carbon.b6KgCo2e > 0);
    assert.ok(carbon.wholeLifeKgCo2PerM2 > 0);
    const mats = new Set(carbon.byMaterial.map((m) => m.epdCategory));
    assert.ok(mats.has("Concrete") && mats.has("Insulation") && mats.has("Steel") && mats.has("Aluminum"));
  });

  it("11. Semantic Diff & BCF 2.1 Exchange: #id-renumbering-immune GlobalId diff and valid .bcfzip archive", async () => {
    // 1. +5000 #id renumbering produces zero semantic diffs
    const renumbered = renumberIfcIds(simpleBuildingIfc, 5000);
    const zeroDiff = await diffIfcModels(simpleBuildingIfc, renumbered);
    assert.equal(zeroDiff.added.length, 0);
    assert.equal(zeroDiff.removed.length, 0);
    assert.equal(zeroDiff.modified.length, 0);
    assert.ok(zeroDiff.unchangedCount >= 14);

    // 2. Semantic mutations on top of renumbered model
    const mutated = renumbered
      .replace("#5074=IFCCARTESIANPOINT((3.0,0.0,0.0));", "#5074=IFCCARTESIANPOINT((3.0,2.0,0.0));")
      .replace(
        "#5211=IFCPROPERTYSINGLEVALUE('FireRating',$,IFCLABEL('1HR'),$);",
        "#5211=IFCPROPERTYSINGLEVALUE('FireRating',$,IFCLABEL('0.5HR'),$);",
      )
      .replace(
        "#5231=IFCPROPERTYSINGLEVALUE('ThermalTransmittance',$,IFCTHERMALTRANSMITTANCEMEASURE(1.3),$);",
        "#5231=IFCPROPERTYSINGLEVALUE('ThermalTransmittance',$,IFCTHERMALTRANSMITTANCEMEASURE(4.2),$);",
      );

    const semanticDiff = diffIfcModelsSync(simpleBuildingIfc, mutated);
    const wallSouthDiff = semanticDiff.modified.find((m) => m.globalId === "0WallSouth000000000001");
    assert.ok(wallSouthDiff);
    assert.equal(wallSouthDiff.geometryDelta.changed, true);
    assert.ok(Math.abs(wallSouthDiff.geometryDelta.centroidDelta[1] - 2.0) < 1e-4);

    const partWallDiff = semanticDiff.modified.find((m) => m.globalId === "0WallPart0000000000002");
    assert.ok(partWallDiff);
    const fireDiff = partWallDiff.psetDiffs.find((p) => p.propertyName === "FireRating");
    assert.equal(fireDiff?.baseValue, "1HR");
    assert.equal(fireDiff?.headValue, "0.5HR");
    assert.ok(semanticDiff.complianceDiff?.newlyFailedWitnesses.some((w) => w.category === "envelope"));

    // 3. BCF 2.1 .bcfzip archive export & ZIP/CRC-32 verification
    const badIndex = indexIfcDocument(noncompliantIfc);
    const badMeshes = compileIfcDocument(badIndex, { applyVoids: true });
    const clashes = detectIfcClashes(badMeshes, { index: badIndex });
    const witnesses = await verifyIfcBuildingCodes(badIndex, { useZ3: false });

    const bcf = exportFindingsToBcf(clashes, witnesses, {
      projectName: "CorpusQA.ifc",
      index: badIndex,
      meshes: badMeshes,
    });
    assert.ok(bcf.topicCount >= 5);
    const unzipped = readBcfZipEntries(bcf.bcfZip);
    assert.equal(unzipped.size, bcf.files.size);
    const decoder = new TextDecoder();
    assert.ok(decoder.decode(unzipped.get("bcf.version")).includes('VersionId="2.1"'));
    const markups = Array.from(unzipped.keys()).filter((k) => k.endsWith("/markup.bcf"));
    const viewpoints = Array.from(unzipped.keys()).filter((k) => k.endsWith("/viewpoint.bcfv"));
    assert.equal(markups.length, bcf.topicCount);
    assert.equal(viewpoints.length, bcf.topicCount);
  });

  it("12. IFC4 <-> IFC5 OpenUSD & Autonomous Repair: repairIfcModel convergence + exportIfcToIfc5Usd -> importIfc5UsdToIfc4Spf round-trip", async () => {
    // 1. Autonomous closed-loop repair of multi-defect noncompliant-clash.ifc
    const repair = await repairIfcModel(noncompliantIfc, { useZ3: false });
    assert.ok(repair.before.clashCount > 0);
    assert.equal(repair.before.passedAllRules, false);
    assert.equal(repair.converged, true);
    assert.equal(repair.after.clashCount, 0);
    assert.equal(repair.after.passedAllRules, true);
    assert.ok(repair.patchesApplied.length >= 5);

    // 2. Export repaired IFC4 model to IFC5 OpenUSD (.usda) and round-trip back to IFC4 SPF
    const repIndex = indexIfcDocument(repair.repairedText);
    const repMeshes = compileIfcDocument(repIndex, { applyVoids: true });
    assert.equal(detectIfcClashes(repMeshes, { index: repIndex }).length, 0);

    const usda = exportIfcToIfc5Usd(repIndex, repMeshes);
    assert.ok(usda.startsWith("#usda 1.0\n"));
    assert.ok(usda.includes('upAxis = "Z"'));
    assert.ok(usda.includes('def Mesh "Body"'));

    const roundTrippedIfc = importIfc5UsdToIfc4Spf(usda);
    const rtIndex = indexIfcDocument(roundTrippedIfc);
    const rtLintErrors = lintIfcContent(roundTrippedIfc, rtIndex).filter((d) => d.severity === "error");
    assert.equal(rtLintErrors.length, 0, `Round-tripped IFC4 lint errors: ${JSON.stringify(rtLintErrors)}`);

    const rtMeshes = compileIfcDocument(rtIndex, { applyVoids: true });
    const containedRepMeshes = repMeshes.filter((m) => repIndex.containedInStoreyByElementId.has(m.id));
    assert.equal(rtMeshes.length, containedRepMeshes.length);

    // Beam-vs-duct MEP-structural clash remains resolved after IFC4 -> IFC5 USD -> IFC4 round-trip
    const rtClashes = detectIfcClashes(rtMeshes, { index: rtIndex });
    assert.equal(
      rtClashes.filter(
        (c) =>
          (c.elementA.ifcType === "IFCBEAM" && c.elementB.ifcType === "IFCDUCTSEGMENT") ||
          (c.elementB.ifcType === "IFCBEAM" && c.elementA.ifcType === "IFCDUCTSEGMENT"),
      ).length,
      0,
    );

    // Verify element + GlobalId + AABB parity across repaired IFC4 -> IFC5 OpenUSD -> IFC4 SPF
    // (Key by ifcType:name because noncompliant-clash.ifc seeds a duplicate GlobalId on #70 and #100)
    const rtByKey = new Map(rtMeshes.map((m) => [`${m.ifcType}:${m.name}`, m]));
    for (const sm of containedRepMeshes) {
      const dm = rtByKey.get(`${sm.ifcType}:${sm.name}`);
      assert.ok(dm, `Missing round-tripped mesh for ${sm.ifcType}:${sm.name}`);
      // importIfc5UsdToIfc4Spf preserves unique GlobalIds and deduplicates the seeded duplicate #70/#100 GlobalId
      if (sm.globalId !== "0WallSouth000000000001") {
        assert.equal(dm.globalId, sm.globalId);
      } else {
        assert.ok(dm.globalId.length === 22);
      }
      for (let axis = 0; axis < 3; axis++) {
        assert.ok(
          Math.abs(dm.aabb.min[axis]! - sm.aabb.min[axis]!) < 1e-4,
          `AABB min[${axis}] mismatch for ${sm.ifcType}:${sm.name}: ${dm.aabb.min[axis]} vs ${sm.aabb.min[axis]}`,
        );
        assert.ok(
          Math.abs(dm.aabb.max[axis]! - sm.aabb.max[axis]!) < 1e-4,
          `AABB max[${axis}] mismatch for ${sm.ifcType}:${sm.name}: ${dm.aabb.max[axis]} vs ${sm.aabb.max[axis]}`,
        );
      }
    }

    // Repaired + round-tripped model preserves fire, envelope, and clearance compliance
    // (egress void/fill host-wall topology is verified prior to flat USD mesh export above)
    const rtWitnesses = await verifyIfcBuildingCodes(rtIndex, {
      rules: ["fire", "envelope", "clearance"],
      useZ3: false,
    });
    assert.equal(rtWitnesses.length, 3);
    for (const w of rtWitnesses) {
      assert.equal(w.passed, true, `Round-tripped repaired model failed ${w.category}: ${w.message}`);
    }

    // 3. Full compliant IFC4 <-> IFC5 OpenUSD round-trip on simple-building.ifc preserving GlobalIds, Psets, Qtos, and AABBs
    const sbIndex = indexIfcDocument(simpleBuildingIfc);
    const sbMeshes = compileIfcDocument(sbIndex, { applyVoids: true });
    const sbUsda = exportIfcToIfc5Usd(sbIndex, sbMeshes);
    const sbRoundTripped = importIfc5UsdToIfc4Spf(sbUsda);
    const sbRtIndex = indexIfcDocument(sbRoundTripped);
    assert.equal(lintIfcContent(sbRoundTripped, sbRtIndex).filter((d) => d.severity === "error").length, 0);
    const sbRtMeshes = compileIfcDocument(sbRtIndex, { applyVoids: true });
    assert.equal(sbRtMeshes.length, sbMeshes.length);
    const sbRtWall = sbRtIndex.entitiesByGuid.get("0WallSouth000000000001")![0]!;
    const sbRtWallPset = sbRtIndex.propertySetsByElementId.get(sbRtWall.id)?.find((p) => p.name === "Pset_WallCommon");
    assert.equal(sbRtWallPset?.properties["FireRating"]?.value, "2HR");
    assert.equal(sbRtWallPset?.properties["ThermalTransmittance"]?.value, 0.22);
  });
});
