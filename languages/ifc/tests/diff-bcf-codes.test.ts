// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { diffIfcModels, diffIfcModelsSync, exportFindingsToBcf } from "../src/diff-bcf.js";
import { indexIfcDocument } from "../src/indexing.js";
import { readZipArchive } from "../src/interop/zip-utils.js";
import { detectIfcClashes } from "../src/lints/clash-clearance.js";
import { compileIfcDocument } from "../src/tessellator.js";
import {
  CODE_PACK_PRESETS,
  type CodePackId,
  computeEgressTravelPaths,
  verifyIfcCodePack,
} from "../src/verification/code-packs.js";
import { verifyIfcBuildingCodes, verifyIfcBuildingCodesSync } from "../src/verification/code-verifier.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const examplesDir = path.resolve(__dirname, "../examples");
const simpleBuildingIfc = fs.readFileSync(path.join(examplesDir, "simple-building.ifc"), "utf8");
const noncompliantIfc = fs.readFileSync(path.join(examplesDir, "noncompliant-clash.ifc"), "utf8");

/**
 * Renumbers every SPF entity `#id` (and `#ref`) in an IFC text by `offset`,
 * preserving strings and header metadata.
 */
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

/**
 * Builds a synthetic multi-room 2D floorplan IFC fixture to test Dijkstra
 * shortest-path egress routing, unsprinklered (61m) vs sprinklered (76m)
 * limits, and unreachable spaces.
 */
function buildEgressFloorplanIfc(opts: {
  corridorLengthM: number;
  sprinklered?: boolean;
  includeIsolatedRoom?: boolean;
}): string {
  const L = opts.corridorLengthM;
  const cx = L / 2;
  const sprinklerPset = opts.sprinklered
    ? [
        `#210=IFCPROPERTYSET('0PsetBldgSprink000001',#2,'Pset_BuildingCommon',$,(#211));`,
        `#211=IFCPROPERTYSINGLEVALUE('SprinklerProtection',$,IFCBOOLEAN(.T.),$);`,
        `#212=IFCRELDEFINESBYPROPERTIES('0RelBldgSprink0000001',#2,$,$,(#22),#210);`,
      ]
    : [];

  const isolatedRoom = opts.includeIsolatedRoom
    ? [
        `#150=IFCSPACE('0SpaceIso0000000000001',#2,'Vault_Isolated',$,$,#151,#152,'Isolated Vault',.ELEMENT.,.INTERNAL.,0.0);`,
        `#151=IFCLOCALPLACEMENT(#25,#153);`,
        `#152=IFCPRODUCTDEFINITIONSHAPE($,$,(#155));`,
        `#153=IFCAXIS2PLACEMENT3D(#154,$,$);`,
        `#154=IFCCARTESIANPOINT((10.0,10.0,0.0));`,
        `#155=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#156));`,
        `#156=IFCEXTRUDEDAREASOLID(#157,#11,#13,3.0);`,
        `#157=IFCRECTANGLEPROFILEDEF(.AREA.,'VaultProf',#48,4.0,4.0);`,
        `#158=IFCRELAGGREGATES('0RelIsoSpace0000000001',#2,$,$,#24,(#40,#50,#60,#150));`,
      ]
    : [`#158=IFCRELAGGREGATES('0RelFloorSpaces000001',#2,$,$,#24,(#40,#50,#60));`];

  return [
    `ISO-10303-21;`,
    `HEADER;`,
    `FILE_DESCRIPTION(('ViewDefinition [CoordinationView_V2.0]'),'2;1');`,
    `FILE_NAME('egress-test.ifc','2026-12-06T00:00:00',('QA'),('ModelScript'),'IfcEngine','MSX','');`,
    `FILE_SCHEMA(('IFC4'));`,
    `ENDSEC;`,
    `DATA;`,
    `#1=IFCPROJECT('0ProjEgress00000000001',#2,'EgressProject',$,$,$,$,(#10),#15);`,
    `#2=IFCOWNERHISTORY(#3,#6,$,.ADDED.,1700000000,$,$,1700000000);`,
    `#3=IFCPERSONANDORGANIZATION(#4,#5,$);`,
    `#4=IFCPERSON($,'QA','User',$,$,$,$,$);`,
    `#5=IFCORGANIZATION($,'ModelScript',$,$,$);`,
    `#6=IFCAPPLICATION(#5,'1.0','ModelScript','MSX');`,
    `#10=IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-05,#11,$);`,
    `#11=IFCAXIS2PLACEMENT3D(#12,$,$);`,
    `#12=IFCCARTESIANPOINT((0.,0.,0.));`,
    `#13=IFCDIRECTION((0.,0.,1.));`,
    `#15=IFCUNITASSIGNMENT((#16,#17,#18,#19));`,
    `#16=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);`,
    `#17=IFCSIUNIT(*,.AREAUNIT.,$,.SQUARE_METRE.);`,
    `#18=IFCSIUNIT(*,.VOLUMEUNIT.,$,.CUBIC_METRE.);`,
    `#19=IFCSIUNIT(*,.PLANEANGLEUNIT.,$,.RADIAN.);`,
    `#20=IFCSITE('0SiteEgress00000000001',#2,'Site',$,$,#21,$,$,.ELEMENT.,$,$,$,$,$);`,
    `#21=IFCLOCALPLACEMENT($,#11);`,
    `#22=IFCBUILDING('0BldgEgress00000000001',#2,'EgressBldg',$,$,#23,$,$,.ELEMENT.,$,$,$);`,
    `#23=IFCLOCALPLACEMENT(#21,#11);`,
    `#24=IFCBUILDINGSTOREY('0StryEgress00000000001',#2,'Ground',$,$,#25,$,$,.ELEMENT.,0.0);`,
    `#25=IFCLOCALPLACEMENT(#23,#11);`,
    `#30=IFCRELAGGREGATES('0RelProjSite0000000001',#2,$,$,#1,(#20));`,
    `#31=IFCRELAGGREGATES('0RelSiteBldg0000000001',#2,$,$,#20,(#22));`,
    `#32=IFCRELAGGREGATES('0RelBldgStry0000000001',#2,$,$,#22,(#24));`,
    `#48=IFCAXIS2PLACEMENT2D(#49,$);`,
    `#49=IFCCARTESIANPOINT((0.,0.));`,
    // Remote Office at x = -2, y = 1 (centroid [-2, 1])
    `#40=IFCSPACE('0SpaceRemote0000000001',#2,'Remote_Office',$,$,#41,#42,'Remote Office',.ELEMENT.,.INTERNAL.,0.0);`,
    `#41=IFCLOCALPLACEMENT(#25,#43);`,
    `#42=IFCPRODUCTDEFINITIONSHAPE($,$,(#45));`,
    `#43=IFCAXIS2PLACEMENT3D(#44,$,$);`,
    `#44=IFCCARTESIANPOINT((-2.0,1.0,0.0));`,
    `#45=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#46));`,
    `#46=IFCEXTRUDEDAREASOLID(#47,#11,#13,3.0);`,
    `#47=IFCRECTANGLEPROFILEDEF(.AREA.,'RemoteProf',#48,4.0,4.0);`,
    // Long Corridor from x = 0 to x = L (centroid [L/2, 1])
    `#50=IFCSPACE('0SpaceCorridor00000001',#2,'Corridor_Main',$,$,#51,#52,'Main Corridor',.ELEMENT.,.INTERNAL.,0.0);`,
    `#51=IFCLOCALPLACEMENT(#25,#53);`,
    `#52=IFCPRODUCTDEFINITIONSHAPE($,$,(#55));`,
    `#53=IFCAXIS2PLACEMENT3D(#54,$,$);`,
    `#54=IFCCARTESIANPOINT((${cx},1.0,0.0));`,
    `#55=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#56));`,
    `#56=IFCEXTRUDEDAREASOLID(#57,#11,#13,3.0);`,
    `#57=IFCRECTANGLEPROFILEDEF(.AREA.,'CorridorProf',#48,${L},2.0);`,
    // Secondary closer room at x = L - 2, y = 4 (connected directly to Corridor near exit -> shorter)
    `#60=IFCSPACE('0SpaceLobby00000000001',#2,'Exit_Lobby',$,$,#61,#62,'Exit Lobby',.ELEMENT.,.INTERNAL.,0.0);`,
    `#61=IFCLOCALPLACEMENT(#25,#63);`,
    `#62=IFCPRODUCTDEFINITIONSHAPE($,$,(#65));`,
    `#63=IFCAXIS2PLACEMENT3D(#64,$,$);`,
    `#64=IFCCARTESIANPOINT((${L - 2},4.0,0.0));`,
    `#65=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#66));`,
    `#66=IFCEXTRUDEDAREASOLID(#67,#11,#13,3.0);`,
    `#67=IFCRECTANGLEPROFILEDEF(.AREA.,'LobbyProf',#48,4.0,4.0);`,
    ...isolatedRoom,
    // Partition wall between Remote_Office and Corridor at x=0
    `#70=IFCWALL('0WallPartRem0000000001',#2,'RemotePartWall',$,$,#71,#72,'W-01',.STANDARD.);`,
    `#71=IFCLOCALPLACEMENT(#25,#73);`,
    `#72=IFCPRODUCTDEFINITIONSHAPE($,$,(#75));`,
    `#73=IFCAXIS2PLACEMENT3D(#74,$,$);`,
    `#74=IFCCARTESIANPOINT((0.0,1.0,0.0));`,
    `#75=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#76));`,
    `#76=IFCEXTRUDEDAREASOLID(#77,#11,#13,3.0);`,
    `#77=IFCRECTANGLEPROFILEDEF(.AREA.,'W1Prof',#48,0.2,4.0);`,
    `#78=IFCOPENINGELEMENT('0OpenRem00000000000001',#2,'OpRem',$,$,#71,$,'OP-1',.OPENING.);`,
    `#79=IFCRELVOIDSELEMENT('0RelVoidRem00000000001',#2,$,$,#70,#78);`,
    `#80=IFCDOOR('0DoorRem00000000000001',#2,'Door_Remote_To_Corridor',$,$,#71,$,'D-01',2.1,1.0,.DOOR.,.SINGLE_SWING_LEFT.,$);`,
    `#81=IFCRELFILLSELEMENT('0RelFillRem00000000001',#2,$,$,#78,#80);`,
    // Wall between Corridor and Exit_Lobby at x = L - 2, y = 2
    `#90=IFCWALL('0WallPartLob0000000001',#2,'LobbyPartWall',$,$,#91,#92,'W-02',.STANDARD.);`,
    `#91=IFCLOCALPLACEMENT(#25,#93);`,
    `#92=IFCPRODUCTDEFINITIONSHAPE($,$,(#95));`,
    `#93=IFCAXIS2PLACEMENT3D(#94,$,$);`,
    `#94=IFCCARTESIANPOINT((${L - 2},2.0,0.0));`,
    `#95=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#96));`,
    `#96=IFCEXTRUDEDAREASOLID(#97,#11,#13,3.0);`,
    `#97=IFCRECTANGLEPROFILEDEF(.AREA.,'W2Prof',#48,4.0,0.2);`,
    `#98=IFCOPENINGELEMENT('0OpenLob00000000000001',#2,'OpLob',$,$,#91,$,'OP-2',.OPENING.);`,
    `#99=IFCRELVOIDSELEMENT('0RelVoidLob00000000001',#2,$,$,#90,#98);`,
    `#100=IFCDOOR('0DoorLob00000000000001',#2,'Door_Corridor_To_Lobby',$,$,#91,$,'D-02',2.1,1.0,.DOOR.,.SINGLE_SWING_LEFT.,$);`,
    `#101=IFCRELFILLSELEMENT('0RelFillLob00000000001',#2,$,$,#98,#100);`,
    // Exterior Exit Door at end of Corridor (x = L, y = 1)
    `#110=IFCWALL('0WallExtExit0000000001',#2,'ExteriorExitWall',$,$,#111,#112,'W-EXT',.STANDARD.);`,
    `#111=IFCLOCALPLACEMENT(#25,#113);`,
    `#112=IFCPRODUCTDEFINITIONSHAPE($,$,(#115));`,
    `#113=IFCAXIS2PLACEMENT3D(#114,$,$);`,
    `#114=IFCCARTESIANPOINT((${L},1.0,0.0));`,
    `#115=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#116));`,
    `#116=IFCEXTRUDEDAREASOLID(#117,#11,#13,3.0);`,
    `#117=IFCRECTANGLEPROFILEDEF(.AREA.,'WExtProf',#48,0.2,2.0);`,
    `#118=IFCOPENINGELEMENT('0OpenExt00000000000001',#2,'OpExt',$,$,#111,$,'OP-EXIT',.OPENING.);`,
    `#119=IFCRELVOIDSELEMENT('0RelVoidExt00000000001',#2,$,$,#110,#118);`,
    `#120=IFCDOOR('0DoorExitExt0000000001',#2,'Exterior_Exit_Door',$,$,#111,$,'D-EXIT',2.1,1.0,.DOOR.,.SINGLE_SWING_LEFT.,$);`,
    `#121=IFCRELFILLSELEMENT('0RelFillExt00000000001',#2,$,$,#118,#120);`,
    `#122=IFCPROPERTYSET('0PsetDoorExit000000001',#2,'Pset_DoorCommon',$,(#123,#124));`,
    `#123=IFCPROPERTYSINGLEVALUE('IsExternal',$,IFCBOOLEAN(.T.),$);`,
    `#124=IFCPROPERTYSINGLEVALUE('FireRating',$,IFCLABEL('1HR'),$);`,
    `#125=IFCRELDEFINESBYPROPERTIES('0RelPropExitDoor000001',#2,$,$,(#120),#122);`,
    `#126=IFCPROPERTYSET('0PsetDoorInt0000000001',#2,'Pset_DoorCommon',$,(#127));`,
    `#127=IFCPROPERTYSINGLEVALUE('FireRating',$,IFCLABEL('1HR'),$);`,
    `#128=IFCRELDEFINESBYPROPERTIES('0RelPropIntDoors00001',#2,$,$,(#80,#100),#126);`,
    `#130=IFCRELCONTAINEDINSPATIALSTRUCTURE('0RelContain00000000001',#2,$,$,(#70,#80,#90,#100,#110,#120),#24);`,
    // Space boundaries connecting spaces to walls/doors
    `#140=IFCRELSPACEBOUNDARY('0SB0000000000000000001',#2,$,$,#40,#70,$,.PHYSICAL.,.INTERNAL.);`,
    `#141=IFCRELSPACEBOUNDARY('0SB0000000000000000002',#2,$,$,#50,#70,$,.PHYSICAL.,.INTERNAL.);`,
    `#142=IFCRELSPACEBOUNDARY('0SB0000000000000000003',#2,$,$,#50,#90,$,.PHYSICAL.,.INTERNAL.);`,
    `#143=IFCRELSPACEBOUNDARY('0SB0000000000000000004',#2,$,$,#60,#90,$,.PHYSICAL.,.INTERNAL.);`,
    `#144=IFCRELSPACEBOUNDARY('0SB0000000000000000005',#2,$,$,#50,#110,$,.PHYSICAL.,.EXTERNAL.);`,
    ...sprinklerPset,
    `ENDSEC;`,
    `END-ISO-10303-21;`,
  ].join("\n");
}

function verifyCrc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i]!;
    for (let k = 0; k < 8; k++) {
      crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Minimal ZIP reader for verifying `.bcfzip` central directory, local headers,
 * IEEE CRC-32 checksums, and file contents in tests.
 */
function readZipStoreEntries(zipBytes: Uint8Array): Map<string, Uint8Array> {
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  assert.equal(view.getUint32(0, true), 0x04034b50, "Expected PK\\x03\\x04 local header signature");

  // Locate End of Central Directory (PK\x05\x06) at tail
  const eocdOffset = zipBytes.length - 22;
  assert.equal(view.getUint32(eocdOffset, true), 0x06054b50, "Expected PK\\x05\\x06 EOCD signature");
  const entryCount = view.getUint16(eocdOffset + 10, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);

  const decoder = new TextDecoder();
  const entries = new Map<string, Uint8Array>();
  let cursor = cdOffset;

  for (let i = 0; i < entryCount; i++) {
    assert.equal(view.getUint32(cursor, true), 0x02014b50, "Expected PK\\x01\\x02 central header");
    const method = view.getUint16(cursor + 10, true);
    assert.equal(method, 0, "Expected STORE compression method 0");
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
    assert.equal(verifyCrc32(payload), expectedCrc, `CRC-32 mismatch for ${name}`);
    entries.set(name, payload);

    cursor += 46 + nameLen + extraLen + commentLen;
  }

  return entries;
}

describe("Track P: Building-Code Packs, 2D Egress Dijkstra, Semantic Diff & BCF Export", () => {
  it("exposes CODE_PACK_PRESETS and passes all 4 packs on simple-building.ifc", async () => {
    const packIds: CodePackId[] = ["IBC-2024", "ADA-2010", "ASHRAE-90.1-2022", "NFPA-101"];
    for (const id of packIds) {
      assert.ok(CODE_PACK_PRESETS[id], `Preset ${id} must be defined`);
      assert.equal(CODE_PACK_PRESETS[id].id, id);
    }

    const index = indexIfcDocument(simpleBuildingIfc);
    const meshes = compileIfcDocument(index, { applyVoids: true });

    for (const packId of packIds) {
      const report = await verifyIfcCodePack(index, meshes, packId);
      assert.equal(report.packId, packId);
      assert.equal(
        report.passed,
        true,
        `Expected ${packId} to pass on simple-building.ifc, violations: ${report.violations.join("; ")}`,
      );
      assert.ok(report.witnesses.length >= 1);
    }

    const noncompliantIndex = indexIfcDocument(noncompliantIfc);
    const noncompliantMeshes = compileIfcDocument(noncompliantIndex, { applyVoids: true });
    for (const packId of packIds) {
      const report = await verifyIfcCodePack(noncompliantIndex, noncompliantMeshes, packId);
      assert.equal(report.passed, false, `Expected ${packId} to fail on noncompliant-clash.ifc`);
      assert.ok(report.violations.length >= 1);
    }
  });

  it("computes 2D Dijkstra shortest-path egress travel distances and enforces 61m vs 76m limits", async () => {
    // 1. Simple compliant building
    const simpleIdx = indexIfcDocument(simpleBuildingIfc);
    const simpleMeshes = compileIfcDocument(simpleIdx, { applyVoids: true });
    const simplePaths = computeEgressTravelPaths(simpleIdx, simpleMeshes);
    const officePath = simplePaths.find((p) => p.spaceName === "Office_101");
    assert.ok(officePath, "Expected Office_101 egress path");
    assert.equal(officePath.reachable, true);
    assert.equal(officePath.exceedsLimit, false);
    assert.ok(
      Math.abs(officePath.travelDistanceM - 3.5) < 0.2,
      `Expected Office_101 -> Door -> Corridor distance ~3.5m, got ${officePath.travelDistanceM}`,
    );
    assert.ok(officePath.pathDoorIds.length >= 1);

    // 2. Long corridor = 66m -> total from Remote_Office (-2,1) through door (0,1) -> corridor (33,1) -> exit (66,1) = 68m
    // Exceeds 61m unsprinklered IBC-2024 & NFPA-101 limit, passes 76m sprinklered limit!
    const unsprinkleredIfc = buildEgressFloorplanIfc({
      corridorLengthM: 66,
      sprinklered: false,
    });
    const unsprIdx = indexIfcDocument(unsprinkleredIfc);
    const unsprMeshes = compileIfcDocument(unsprIdx, { applyVoids: true });
    const unsprPaths = computeEgressTravelPaths(unsprIdx, unsprMeshes);

    const remoteUnspr = unsprPaths.find((p) => p.spaceName === "Remote_Office");
    const lobbyUnspr = unsprPaths.find((p) => p.spaceName === "Exit_Lobby");
    assert.ok(remoteUnspr && lobbyUnspr);
    assert.equal(remoteUnspr.sprinklered, false);
    assert.equal(remoteUnspr.maxAllowedDistanceM, 61);
    assert.equal(remoteUnspr.reachable, true);
    assert.ok(
      Math.abs(remoteUnspr.travelDistanceM - 68) < 0.2,
      `Expected Remote_Office travel distance ~68m, got ${remoteUnspr.travelDistanceM}`,
    );
    assert.equal(remoteUnspr.exceedsLimit, true);
    assert.equal(remoteUnspr.exitDoorName, "Exterior_Exit_Door");
    assert.ok(lobbyUnspr.travelDistanceM < 40, "Expected Exit_Lobby closer to exit than Remote_Office");
    assert.equal(lobbyUnspr.exceedsLimit, false);

    const ibcUnsprReport = await verifyIfcCodePack(unsprIdx, unsprMeshes, "IBC-2024");
    assert.equal(ibcUnsprReport.passed, false);
    assert.ok(
      ibcUnsprReport.violations.some((v) => v.includes("Remote_Office") && v.includes("68.00 m")),
      `Expected IBC-2024 violation citing 68.00 m egress travel, got ${JSON.stringify(ibcUnsprReport.violations)}`,
    );

    const nfpaUnsprReport = await verifyIfcCodePack(unsprIdx, unsprMeshes, "NFPA-101");
    assert.equal(nfpaUnsprReport.passed, false);

    // 3. Same 66m corridor WITH sprinkler protection -> 68m <= 76m -> PASSES!
    const sprinkleredIfc = buildEgressFloorplanIfc({
      corridorLengthM: 66,
      sprinklered: true,
    });
    const sprIdx = indexIfcDocument(sprinkleredIfc);
    const sprMeshes = compileIfcDocument(sprIdx, { applyVoids: true });
    const sprPaths = computeEgressTravelPaths(sprIdx, sprMeshes);
    const remoteSpr = sprPaths.find((p) => p.spaceName === "Remote_Office");
    assert.ok(remoteSpr);
    assert.equal(remoteSpr.sprinklered, true);
    assert.equal(remoteSpr.maxAllowedDistanceM, 76);
    assert.equal(remoteSpr.exceedsLimit, false);

    const ibcSprReport = await verifyIfcCodePack(sprIdx, sprMeshes, "IBC-2024");
    assert.equal(
      ibcSprReport.passed,
      true,
      `Expected sprinklered 68m path to pass IBC-2024 (76m limit), got ${ibcSprReport.violations.join("; ")}`,
    );

    // 4. Isolated unreachable room fails egress verification
    const isolatedIfc = buildEgressFloorplanIfc({
      corridorLengthM: 20,
      sprinklered: true,
      includeIsolatedRoom: true,
    });
    const isoIdx = indexIfcDocument(isolatedIfc);
    const isoMeshes = compileIfcDocument(isoIdx, { applyVoids: true });
    const isoPaths = computeEgressTravelPaths(isoIdx, isoMeshes);
    const vaultPath = isoPaths.find((p) => p.spaceName === "Vault_Isolated");
    assert.ok(vaultPath);
    assert.equal(vaultPath.reachable, false);
    assert.equal(vaultPath.exceedsLimit, true);
  });

  it("diffIfcModels is immune to +1000 #id renumbering and detects moved walls, Pset edits, and added/removed elements", async () => {
    // 1. Renumber all #ids by +1000 -> zero diffs!
    const renumberedIfc = renumberIfcIds(simpleBuildingIfc, 1000);
    const churnReport = await diffIfcModels(simpleBuildingIfc, renumberedIfc);

    assert.equal(churnReport.added.length, 0, "Expected 0 added elements after +1000 #id renumbering");
    assert.equal(churnReport.removed.length, 0, "Expected 0 removed elements after +1000 #id renumbering");
    assert.equal(
      churnReport.modified.length,
      0,
      `Expected 0 modified elements after +1000 #id renumbering, got ${JSON.stringify(churnReport.modified)}`,
    );
    assert.ok(churnReport.unchangedCount >= 14);
    assert.equal(churnReport.complianceDiff?.introducedClashes.length, 0);
    assert.equal(churnReport.complianceDiff?.resolvedClashes.length, 0);
    assert.equal(churnReport.complianceDiff?.newlyFailedWitnesses.length, 0);
    assert.equal(churnReport.complianceDiff?.resolvedWitnesses.length, 0);

    // 2. Semantic mutations on top of +1000 renumbered model:
    //    a) Move SouthExteriorWall from (3.0,0.0,0.0) to (3.0,1.5,0.0)
    //    b) Modify Pset_WallCommon FireRating on CorridorPartitionWall from '1HR' to '0.5HR'
    //    c) Remove NorthExteriorWall (#1090) and its contained ref
    //    d) Add a new clashing IFCBEAM intersecting SupplyDuct01 at (3.0,6.0,2.5)
    let mutated = renumberedIfc;
    mutated = mutated.replace("#1074=IFCCARTESIANPOINT((3.0,0.0,0.0));", "#1074=IFCCARTESIANPOINT((3.0,1.5,0.0));");
    mutated = mutated.replace(
      "#1211=IFCPROPERTYSINGLEVALUE('FireRating',$,IFCLABEL('1HR'),$);",
      "#1211=IFCPROPERTYSINGLEVALUE('FireRating',$,IFCLABEL('0.5HR'),$);",
    );
    // Also reduce Office_101 FireCompartment -> CompartmentA and SouthOfficeWindow ThermalTransmittance -> 4.5 (triggers envelope witness regression)
    mutated = mutated.replace(
      "#1231=IFCPROPERTYSINGLEVALUE('ThermalTransmittance',$,IFCTHERMALTRANSMITTANCEMEASURE(1.3),$);",
      "#1231=IFCPROPERTYSINGLEVALUE('ThermalTransmittance',$,IFCTHERMALTRANSMITTANCEMEASURE(4.5),$);",
    );
    // Remove NorthExteriorWall (#1090) and update containment/property/boundary refs
    mutated = mutated
      .replace(
        "#1090=IFCWALL('0WallNorth000000000003',#1002,'NorthExteriorWall',$,$,#1091,#1092,'W-EXT-02',.STANDARD.);\n",
        "",
      )
      .replace(",#1090", "")
      .replace(
        "#1205=IFCRELDEFINESBYPROPERTIES('0RelPropWallExt0000001',#1002,$,$,(#1070,#1090),#1200);",
        "#1205=IFCRELDEFINESBYPROPERTIES('0RelPropWallExt0000001',#1002,$,$,(#1070),#1200);",
      )
      .replace(
        "#1295=IFCRELSPACEBOUNDARY('0SpaceBnd102N000000006',#1002,$,$,#1050,#1090,$,.PHYSICAL.,.EXTERNAL.);\n",
        "",
      );

    // Add a new clashing structural beam right through SupplyDuct01 (at (3.0, 6.0, 2.3), 2x0.4x0.5)
    const addedBeamSnippet = [
      "#1950=IFCBEAM('0AddedBeamClash0000001',#1002,'AddedClashingBeam',$,$,#1951,#1952,'B-NEW',.BEAM.);",
      "#1951=IFCLOCALPLACEMENT(#1025,#1953);",
      "#1952=IFCPRODUCTDEFINITIONSHAPE($,$,(#1955));",
      "#1953=IFCAXIS2PLACEMENT3D(#1954,$,$);",
      "#1954=IFCCARTESIANPOINT((3.0,6.0,2.3));",
      "#1955=IFCSHAPEREPRESENTATION(#1010,'Body','SweptSolid',(#1956));",
      "#1956=IFCEXTRUDEDAREASOLID(#1957,#1011,#1013,0.5);",
      "#1957=IFCRECTANGLEPROFILEDEF(.AREA.,'AddedBeamProf',#1048,2.0,0.4);",
      "#1958=IFCRELCONTAINEDINSPATIALSTRUCTURE('0RelContainNewBeam0001',#1002,$,$,(#1950),#1024);",
      "ENDSEC;",
    ].join("\n");
    mutated = mutated.replace("ENDSEC;\nEND-ISO-10303-21;", `${addedBeamSnippet}\nEND-ISO-10303-21;`);

    const diffReport = diffIfcModelsSync(simpleBuildingIfc, mutated);

    // Added beam
    assert.equal(diffReport.added.length, 1);
    assert.equal(diffReport.added[0]!.globalId, "0AddedBeamClash0000001");
    assert.equal(diffReport.added[0]!.ifcType, "IFCBEAM");
    assert.ok((diffReport.added[0]!.volumeM3 ?? 0) > 0.35);

    // Removed NorthExteriorWall
    assert.equal(diffReport.removed.length, 1);
    assert.equal(diffReport.removed[0]!.globalId, "0WallNorth000000000003");

    // Modified SouthExteriorWall (moved 1.5m in +Y)
    const southDiff = diffReport.modified.find((m) => m.globalId === "0WallSouth000000000001");
    assert.ok(southDiff, "Expected SouthExteriorWall in modified list");
    assert.equal(southDiff.geometryDelta.changed, true);
    assert.ok(Math.abs(southDiff.geometryDelta.centroidDelta[1] - 1.5) < 1e-4);
    assert.ok(Math.abs(southDiff.geometryDelta.translationDistanceM - 1.5) < 1e-4);

    // Modified CorridorPartitionWall (FireRating 1HR -> 0.5HR)
    const partDiff = diffReport.modified.find((m) => m.globalId === "0WallPart0000000000002");
    assert.ok(partDiff, "Expected CorridorPartitionWall in modified list");
    const firePropDiff = partDiff.psetDiffs.find(
      (p) => p.psetName === "Pset_WallCommon" && p.propertyName === "FireRating",
    );
    assert.ok(firePropDiff, "Expected Pset_WallCommon.FireRating diff");
    assert.equal(firePropDiff.kind, "modified");
    assert.equal(firePropDiff.baseValue, "1HR");
    assert.equal(firePropDiff.headValue, "0.5HR");

    // Introduced clash between AddedClashingBeam and SupplyDuct01
    assert.ok(
      diffReport.complianceDiff && diffReport.complianceDiff.introducedClashes.length >= 1,
      "Expected newly introduced clash in complianceDiff",
    );
    assert.ok(
      diffReport.complianceDiff.introducedClashes.some(
        (c) => c.elementA.globalId === "0AddedBeamClash0000001" || c.elementB.globalId === "0AddedBeamClash0000001",
      ),
    );
    assert.ok(
      diffReport.complianceDiff.newlyFailedWitnesses.some((w) => w.category === "envelope"),
      "Expected newly failed envelope witness after SouthOfficeWindow U-value regression",
    );
  });

  it("exportFindingsToBcf produces valid PK\\x03\\x04 BCF 2.1 ZIP archive with bcf.version, markup.bcf, and viewpoint.bcfv", () => {
    const index = indexIfcDocument(noncompliantIfc);
    const meshes = compileIfcDocument(index, { applyVoids: true });
    const clashes = detectIfcClashes(meshes, { index });
    const witnesses = verifyIfcBuildingCodesSync(index);

    const bcf = exportFindingsToBcf(clashes, witnesses, {
      projectName: "NonCompliantQA.ifc",
      index,
      meshes,
    });

    assert.ok(bcf.topicCount >= 5, `Expected at least 5 BCF topics (clashes + 4 failed packs), got ${bcf.topicCount}`);

    // Verify PK\x03\x04 ZIP header
    assert.equal(bcf.bcfZip[0], 0x50);
    assert.equal(bcf.bcfZip[1], 0x4b);
    assert.equal(bcf.bcfZip[2], 0x03);
    assert.equal(bcf.bcfZip[3], 0x04);

    // Parse ZIP archive back and compare every file against returned Map
    const unzipped = readZipStoreEntries(bcf.bcfZip);
    assert.equal(unzipped.size, bcf.files.size);
    for (const [name, content] of bcf.files) {
      const zippedBytes = unzipped.get(name);
      assert.ok(zippedBytes, `Missing ${name} inside .bcfzip archive`);
      assert.deepEqual(zippedBytes, content, `Byte mismatch for ${name}`);
    }

    const decoder = new TextDecoder();
    const versionXml = decoder.decode(unzipped.get("bcf.version"));
    assert.ok(versionXml.includes('VersionId="2.1"'));
    assert.ok(versionXml.includes("<DetailedVersion>2.1</DetailedVersion>"));

    // Verify markup.bcf and viewpoint.bcfv structure for every topic
    const markupFiles = Array.from(unzipped.keys()).filter((k) => k.endsWith("/markup.bcf"));
    const viewpointFiles = Array.from(unzipped.keys()).filter((k) => k.endsWith("/viewpoint.bcfv"));
    assert.equal(markupFiles.length, bcf.topicCount);
    assert.equal(viewpointFiles.length, bcf.topicCount);

    for (const mKey of markupFiles) {
      const guid = mKey.split("/")[0]!;
      assert.match(guid, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      const markupXml = decoder.decode(unzipped.get(mKey));
      assert.ok(markupXml.includes(`<Topic Guid="${guid}"`));
      assert.ok(markupXml.includes("<Viewpoint>viewpoint.bcfv</Viewpoint>"));

      const vpXml = decoder.decode(unzipped.get(`${guid}/viewpoint.bcfv`));
      assert.ok(vpXml.includes("<VisualizationInfo"));
      assert.ok(vpXml.includes("<PerspectiveCamera>"));
      assert.ok(vpXml.includes("<CameraViewPoint>"));
      assert.ok(vpXml.includes("<CameraDirection>"));
      assert.ok(vpXml.includes("<CameraUpVector>"));
      assert.ok(vpXml.includes("<FieldOfView>60</FieldOfView>"));
      assert.ok(vpXml.includes('<Component IfcGuid="'), "Expected IfcGuid selection component in viewpoint.bcfv");
    }

    // Verify clash viewpoint camera looks at the overlap AABB centroid of beam + duct
    const clashTopicMarkups = markupFiles.filter((k) => decoder.decode(unzipped.get(k)).includes('TopicType="Clash"'));
    assert.ok(clashTopicMarkups.length >= 1, "Expected at least one Clash topic in BCF export");
    const clashVpContents = clashTopicMarkups.map((k) => {
      const guid = k.split("/")[0]!;
      return decoder.decode(unzipped.get(`${guid}/viewpoint.bcfv`));
    });
    assert.ok(
      clashVpContents.some((vp) => vp.includes("0DuctClash000000000001")),
      "Expected a Clash viewpoint selecting ClashingSupplyDuct GlobalId",
    );
  });

  it("exportFindingsToBcf supports BCF 3.0 with DEFLATE ZIP compression, extensions.xml, and PNG snapshots", async () => {
    const index = indexIfcDocument(noncompliantIfc);
    const meshes = compileIfcDocument(index, { applyVoids: true });
    const clashes = detectIfcClashes(meshes, { index });
    const witnesses = await verifyIfcBuildingCodes(index);

    const bcf3 = exportFindingsToBcf(clashes, witnesses, {
      index,
      meshes,
      version: "3.0",
    });

    const unzipped = readZipArchive(bcf3.bcfZip);
    assert.equal(unzipped.size, bcf3.files.size);

    const decoder = new TextDecoder();
    const versionXml = decoder.decode(unzipped.get("bcf.version"));
    assert.ok(versionXml.includes('VersionId="3.0"'));

    const extensionsXml = decoder.decode(unzipped.get("extensions.xml"));
    assert.ok(extensionsXml.includes("<Extensions") && extensionsXml.includes("<TopicTypes>"));

    const snapshotFiles = Array.from(unzipped.keys()).filter((k) => k.endsWith("/snapshot.png"));
    assert.equal(snapshotFiles.length, bcf3.topicCount);
    for (const snapKey of snapshotFiles) {
      const png = unzipped.get(snapKey)!;
      assert.ok(png.length > 64, "Expected non-empty PNG snapshot");
      assert.deepEqual(Array.from(png.subarray(0, 4)), [0x89, 0x50, 0x4e, 0x47], "Expected valid PNG magic header");
      const guid = snapKey.split("/")[0]!;
      const markupXml = decoder.decode(unzipped.get(`${guid}/markup.bcf`));
      assert.ok(markupXml.includes("<Snapshot>snapshot.png</Snapshot>"));
      assert.ok(markupXml.includes("<ViewPoint "));
    }
  });
});
