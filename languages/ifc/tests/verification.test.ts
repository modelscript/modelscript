// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
  IfcDocumentIndex,
  IfcEntityRecord,
  IfcParamValue,
  IfcPropertySet,
  IfcQuantitySet,
  IfcSpaceBoundaryRecord,
  IfcSpatialNode,
} from "../src/types.js";
import {
  emitSmtLibForRulePack,
  evaluateLinearAssertionsFallback,
  extractCodeFactsFromIndex,
  isZ3Available,
  parseFireRatingHours,
  verifyIfcBuildingCodes,
  verifyIfcBuildingCodesSync,
} from "../src/verification/index.js";

// ---------------------------------------------------------------------------
// Minimal Standalone Index Fixture Builder (mirrors Track A IfcDocumentIndex)
// ---------------------------------------------------------------------------

const str = (value: string): IfcParamValue => ({ kind: "string", value });
const num = (value: number): IfcParamValue => ({ kind: "number", value });
const ref = (id: number): IfcParamValue => ({ kind: "ref", id, raw: `#${id}` });
const enm = (value: string): IfcParamValue => ({ kind: "enum", value });
const list = (...items: IfcParamValue[]): IfcParamValue => ({ kind: "list", items });

function makeEntity(id: number, type: string, args: IfcParamValue[]): IfcEntityRecord {
  return {
    id,
    rawId: `#${id}`,
    type,
    argsRaw: "",
    args,
    startOffset: 0,
    endOffset: 0,
    line: id,
  };
}

function makeExtrudedBoxEntities(
  baseId: number,
  placementParentId: number | null,
  origin: [number, number, number],
  xDim: number,
  yDim: number,
  depth: number,
  profileName: string,
): { placementId: number; shapeId: number; entities: IfcEntityRecord[] } {
  const ptId = baseId;
  const axisId = baseId + 1;
  const plId = baseId + 2;
  const originPtId = baseId + 3;
  const profPlId = baseId + 4;
  const profId = baseId + 5;
  const solidId = baseId + 6;
  const repId = baseId + 7;
  const shapeId = baseId + 8;

  const entities: IfcEntityRecord[] = [
    makeEntity(ptId, "IFCCARTESIANPOINT", [list(num(origin[0]), num(origin[1]), num(origin[2]))]),
    makeEntity(axisId, "IFCAXIS2PLACEMENT3D", [ref(ptId), null, null]),
    makeEntity(plId, "IFCLOCALPLACEMENT", [placementParentId !== null ? ref(placementParentId) : null, ref(axisId)]),
    makeEntity(originPtId, "IFCCARTESIANPOINT", [list(num(0), num(0))]),
    makeEntity(profPlId, "IFCAXIS2PLACEMENT2D", [ref(originPtId), null]),
    makeEntity(profId, "IFCRECTANGLEPROFILEDEF", [enm("AREA"), str(profileName), ref(profPlId), num(xDim), num(yDim)]),
    makeEntity(solidId, "IFCEXTRUDEDAREASOLID", [ref(profId), ref(11), ref(13), num(depth)]),
    makeEntity(repId, "IFCSHAPEREPRESENTATION", [ref(10), str("Body"), str("SweptSolid"), list(ref(solidId))]),
    makeEntity(shapeId, "IFCPRODUCTDEFINITIONSHAPE", [null, null, list(ref(repId))]),
  ];

  return { placementId: plId, shapeId, entities };
}

function createEmptyIndex(schema = "IFC4"): IfcDocumentIndex {
  return {
    schema,
    header: { descriptions: [], schemas: [schema] },
    entities: [],
    entitiesById: new Map(),
    entitiesByGuid: new Map(),
    entitiesByType: new Map(),
    spatialTree: [],
    containedInStoreyByElementId: new Map(),
    propertySetsByElementId: new Map(),
    quantitiesByElementId: new Map(),
    voidsByElementId: new Map(),
    fillsByOpeningId: new Map(),
    spaceBoundaries: [],
    portConnections: [],
    systemsByElementId: new Map(),
    materialsByElementId: new Map(),
    classificationsByElementId: new Map(),
    units: {
      lengthToMeter: 1,
      areaToSqMeter: 1,
      volumeToCubicMeter: 1,
      angleToRadian: 1,
    },
  };
}

function registerEntities(index: IfcDocumentIndex, records: IfcEntityRecord[]): void {
  for (const rec of records) {
    index.entities.push(rec);
    index.entitiesById.set(rec.id, rec);
    const typeKey = rec.type.toUpperCase();
    let byType = index.entitiesByType.get(typeKey);
    if (!byType) {
      byType = [];
      index.entitiesByType.set(typeKey, byType);
    }
    byType.push(rec);
    const guid = rec.args[0];
    if (guid && guid.kind === "string") {
      let byGuid = index.entitiesByGuid.get(guid.value);
      if (!byGuid) {
        byGuid = [];
        index.entitiesByGuid.set(guid.value, byGuid);
      }
      byGuid.push(rec);
    }
  }
}

function addPset(index: IfcDocumentIndex, elementIds: number[], pset: IfcPropertySet): void {
  for (const id of elementIds) {
    let listP = index.propertySetsByElementId.get(id);
    if (!listP) {
      listP = [];
      index.propertySetsByElementId.set(id, listP);
    }
    listP.push(pset);
  }
}

function addQset(index: IfcDocumentIndex, elementIds: number[], qset: IfcQuantitySet): void {
  for (const id of elementIds) {
    let listQ = index.quantitiesByElementId.get(id);
    if (!listQ) {
      listQ = [];
      index.quantitiesByElementId.set(id, listQ);
    }
    listQ.push(qset);
  }
}

function buildSimpleBuildingFixture(): IfcDocumentIndex {
  const index = createEmptyIndex("IFC4");

  // Shared geometry helpers (#10-#14, #25, #27)
  registerEntities(index, [
    makeEntity(11, "IFCAXIS2PLACEMENT3D", [ref(12), null, null]),
    makeEntity(12, "IFCCARTESIANPOINT", [list(num(0), num(0), num(0))]),
    makeEntity(13, "IFCDIRECTION", [list(num(0), num(0), num(1))]),
    makeEntity(14, "IFCDIRECTION", [list(num(1), num(0), num(0))]),
    makeEntity(23, "IFCLOCALPLACEMENT", [null, ref(11)]),
    makeEntity(24, "IFCBUILDINGSTOREY", [
      str("3YvctVUKr0kugbFTf53O9D"),
      ref(2),
      str("Ground Floor"),
      null,
      null,
      ref(25),
      null,
      null,
      enm("ELEMENT"),
      num(0.0),
    ]),
    makeEntity(25, "IFCLOCALPLACEMENT", [ref(23), ref(11)]),
    makeEntity(26, "IFCBUILDINGSTOREY", [
      str("4YvctVUKr0kugbFTf53O9E"),
      ref(2),
      str("Level 1"),
      null,
      null,
      ref(27),
      null,
      null,
      enm("ELEMENT"),
      num(3.0),
    ]),
    makeEntity(27, "IFCLOCALPLACEMENT", [ref(23), ref(28)]),
    makeEntity(28, "IFCAXIS2PLACEMENT3D", [ref(29), null, null]),
    makeEntity(29, "IFCCARTESIANPOINT", [list(num(0), num(0), num(3.0))]),
  ]);

  const g40 = makeExtrudedBoxEntities(400, 25, [3.0, 2.5, 0.0], 6.0, 5.0, 3.0, "Office101Profile");
  const g50 = makeExtrudedBoxEntities(500, 25, [3.0, 6.0, 0.0], 6.0, 2.0, 3.0, "Corridor102Profile");
  const g58 = makeExtrudedBoxEntities(580, 27, [3.0, 3.5, 0.0], 6.0, 7.0, 3.0, "Meeting201Profile");
  const g70 = makeExtrudedBoxEntities(700, 25, [3.0, 0.0, 0.0], 6.0, 0.2, 3.0, "SouthWallProfile");
  const g80 = makeExtrudedBoxEntities(800, 25, [3.0, 5.0, 0.0], 6.0, 0.15, 3.0, "PartWallProfile");
  const g90 = makeExtrudedBoxEntities(900, 25, [3.0, 7.0, 0.0], 6.0, 0.2, 3.0, "NorthWallProfile");
  const g100 = makeExtrudedBoxEntities(1000, 25, [3.0, 3.5, -0.2], 6.0, 7.0, 0.2, "GroundSlabProfile");
  const g110 = makeExtrudedBoxEntities(1100, 27, [3.0, 3.5, 3.0], 6.0, 7.0, 0.25, "RoofSlabProfile");
  const g130 = makeExtrudedBoxEntities(1300, g80.placementId, [0.0, 0.0, 0.0], 0.95, 0.05, 2.1, "DoorLeafProfile");
  const g150 = makeExtrudedBoxEntities(1500, g70.placementId, [0.0, 0.0, 0.9], 2.0, 0.04, 1.5, "WindowPanelProfile");
  const g160 = makeExtrudedBoxEntities(1600, 25, [3.0, 6.0, 2.5], 0.3, 0.3, 4.0, "DuctProfile");
  const g170 = makeExtrudedBoxEntities(1700, 25, [5.0, 6.0, 2.5], 0.4, 0.4, 0.2, "DiffuserProfile");

  registerEntities(index, [
    ...g40.entities,
    ...g50.entities,
    ...g58.entities,
    ...g70.entities,
    ...g80.entities,
    ...g90.entities,
    ...g100.entities,
    ...g110.entities,
    ...g130.entities,
    ...g150.entities,
    ...g160.entities,
    ...g170.entities,
    makeEntity(40, "IFCSPACE", [
      str("0Space1010000000000001"),
      ref(2),
      str("Office_101"),
      null,
      null,
      ref(g40.placementId),
      ref(g40.shapeId),
      str("Office 101"),
      enm("ELEMENT"),
      enm("INTERNAL"),
      num(0.0),
    ]),
    makeEntity(50, "IFCSPACE", [
      str("0Space1020000000000002"),
      ref(2),
      str("Corridor_102"),
      null,
      null,
      ref(g50.placementId),
      ref(g50.shapeId),
      str("Corridor 102"),
      enm("ELEMENT"),
      enm("INTERNAL"),
      num(0.0),
    ]),
    makeEntity(58, "IFCSPACE", [
      str("0Space2010000000000003"),
      ref(2),
      str("Meeting_201"),
      null,
      null,
      ref(g58.placementId),
      ref(g58.shapeId),
      str("Meeting 201"),
      enm("ELEMENT"),
      enm("INTERNAL"),
      num(3.0),
    ]),
    makeEntity(70, "IFCWALL", [
      str("0WallSouth000000000001"),
      ref(2),
      str("SouthExteriorWall"),
      null,
      null,
      ref(g70.placementId),
      ref(g70.shapeId),
      str("W-EXT-01"),
      enm("STANDARD"),
    ]),
    makeEntity(80, "IFCWALL", [
      str("0WallPart0000000000002"),
      ref(2),
      str("CorridorPartitionWall"),
      null,
      null,
      ref(g80.placementId),
      ref(g80.shapeId),
      str("W-INT-01"),
      enm("STANDARD"),
    ]),
    makeEntity(90, "IFCWALL", [
      str("0WallNorth000000000003"),
      ref(2),
      str("NorthExteriorWall"),
      null,
      null,
      ref(g90.placementId),
      ref(g90.shapeId),
      str("W-EXT-02"),
      enm("STANDARD"),
    ]),
    makeEntity(100, "IFCSLAB", [
      str("0SlabGround00000000001"),
      ref(2),
      str("GroundSlab"),
      null,
      null,
      ref(g100.placementId),
      ref(g100.shapeId),
      str("S-01"),
      enm("FLOOR"),
    ]),
    makeEntity(110, "IFCSLAB", [
      str("0SlabLevel100000000002"),
      ref(2),
      str("RoofSlab"),
      null,
      null,
      ref(g110.placementId),
      ref(g110.shapeId),
      str("S-02"),
      enm("ROOF"),
    ]),
    makeEntity(120, "IFCOPENINGELEMENT", [
      str("0OpenDoor0000000000001"),
      ref(2),
      str("DoorOpening"),
      null,
      null,
      ref(g80.placementId),
      null,
      str("OP-01"),
      enm("OPENING"),
    ]),
    makeEntity(130, "IFCDOOR", [
      str("0Door10100000000000001"),
      ref(2),
      str("OfficeEntryDoor"),
      null,
      null,
      ref(g130.placementId),
      ref(g130.shapeId),
      str("D-101"),
      num(2.1),
      num(0.95),
      enm("DOOR"),
      enm("SINGLE_SWING_LEFT"),
      null,
    ]),
    makeEntity(140, "IFCOPENINGELEMENT", [
      str("0OpenWin00000000000002"),
      ref(2),
      str("WindowOpening"),
      null,
      null,
      ref(g70.placementId),
      null,
      str("OP-02"),
      enm("OPENING"),
    ]),
    makeEntity(150, "IFCWINDOW", [
      str("0Win101000000000000001"),
      ref(2),
      str("SouthOfficeWindow"),
      null,
      null,
      ref(g150.placementId),
      ref(g150.shapeId),
      str("WN-101"),
      num(1.5),
      num(2.0),
      enm("WINDOW"),
      enm("SINGLE_PANEL"),
      null,
    ]),
    makeEntity(160, "IFCDUCTSEGMENT", [
      str("0DuctSeg0000000000001"),
      ref(2),
      str("SupplyDuct01"),
      null,
      null,
      ref(g160.placementId),
      ref(g160.shapeId),
      str("DUCT-01"),
      enm("RIGIDSEGMENT"),
    ]),
    makeEntity(170, "IFCDUCTFITTING", [
      str("0DuctFit0000000000002"),
      ref(2),
      str("SupplyDiffuser01"),
      null,
      null,
      ref(g170.placementId),
      ref(g170.shapeId),
      str("DIFF-01"),
      enm("EXIT"),
    ]),
  ]);

  index.voidsByElementId.set(80, [120]);
  index.fillsByOpeningId.set(120, [130]);
  index.voidsByElementId.set(70, [140]);
  index.fillsByOpeningId.set(140, [150]);

  for (const id of [70, 80, 90, 100, 130, 150, 160, 170]) {
    index.containedInStoreyByElementId.set(id, 24);
  }
  index.containedInStoreyByElementId.set(110, 26);

  const groundStorey: IfcSpatialNode = {
    id: 24,
    globalId: "3YvctVUKr0kugbFTf53O9D",
    ifcType: "IFCBUILDINGSTOREY",
    name: "Ground Floor",
    elevationM: 0.0,
    containedElementIds: [70, 80, 90, 100, 130, 150, 160, 170],
    children: [
      {
        id: 40,
        globalId: "0Space1010000000000001",
        ifcType: "IFCSPACE",
        name: "Office_101",
        longName: "Office 101",
        children: [],
        containedElementIds: [],
      },
      {
        id: 50,
        globalId: "0Space1020000000000002",
        ifcType: "IFCSPACE",
        name: "Corridor_102",
        longName: "Corridor 102",
        children: [],
        containedElementIds: [],
      },
    ],
  };
  const level1Storey: IfcSpatialNode = {
    id: 26,
    globalId: "4YvctVUKr0kugbFTf53O9E",
    ifcType: "IFCBUILDINGSTOREY",
    name: "Level 1",
    elevationM: 3.0,
    containedElementIds: [110],
    children: [
      {
        id: 58,
        globalId: "0Space2010000000000003",
        ifcType: "IFCSPACE",
        name: "Meeting_201",
        longName: "Meeting 201",
        children: [],
        containedElementIds: [],
      },
    ],
  };
  index.spatialTree = [groundStorey, level1Storey];

  addPset(index, [70, 90], {
    id: 200,
    name: "Pset_WallCommon",
    properties: {
      FireRating: { name: "FireRating", value: "2HR", entityId: 201 },
      ThermalTransmittance: { name: "ThermalTransmittance", value: 0.22, entityId: 202 },
      IsExternal: { name: "IsExternal", value: true, entityId: 203 },
      LoadBearing: { name: "LoadBearing", value: true, entityId: 204 },
    },
  });
  addPset(index, [80], {
    id: 210,
    name: "Pset_WallCommon",
    properties: {
      FireRating: { name: "FireRating", value: "1HR", entityId: 211 },
      ThermalTransmittance: { name: "ThermalTransmittance", value: 1.4, entityId: 212 },
      IsExternal: { name: "IsExternal", value: false, entityId: 213 },
    },
  });
  addPset(index, [130], {
    id: 220,
    name: "Pset_DoorCommon",
    properties: {
      FireRating: { name: "FireRating", value: "1HR", entityId: 221 },
      IsExternal: { name: "IsExternal", value: false, entityId: 222 },
    },
  });
  addPset(index, [150], {
    id: 230,
    name: "Pset_WindowCommon",
    properties: {
      ThermalTransmittance: { name: "ThermalTransmittance", value: 1.3, entityId: 231 },
      IsExternal: { name: "IsExternal", value: true, entityId: 232 },
    },
  });
  addPset(index, [40], {
    id: 270,
    name: "Pset_SpaceThermalRequirements",
    properties: {
      FireCompartment: { name: "FireCompartment", value: "CompartmentA", entityId: 271 },
      TargetTemperature: { name: "TargetTemperature", value: 21.0, entityId: 272 },
    },
  });
  addPset(index, [50], {
    id: 280,
    name: "Pset_SpaceThermalRequirements",
    properties: {
      FireCompartment: { name: "FireCompartment", value: "CompartmentA", entityId: 281 },
      IsExitRoute: { name: "IsExitRoute", value: true, entityId: 282 },
    },
  });

  addQset(index, [40], {
    id: 240,
    name: "Qto_SpaceBaseQuantities",
    quantities: {
      NetFloorArea: { name: "NetFloorArea", kind: "area", value: 30.0, entityId: 241 },
      GrossVolume: { name: "GrossVolume", kind: "volume", value: 90.0, entityId: 242 },
      Height: { name: "Height", kind: "length", value: 3.0, entityId: 243 },
    },
  });
  addQset(index, [50], {
    id: 250,
    name: "Qto_SpaceBaseQuantities",
    quantities: {
      NetFloorArea: { name: "NetFloorArea", kind: "area", value: 12.0, entityId: 251 },
      GrossVolume: { name: "GrossVolume", kind: "volume", value: 36.0, entityId: 252 },
      Height: { name: "Height", kind: "length", value: 3.0, entityId: 253 },
    },
  });
  addQset(index, [58], {
    id: 260,
    name: "Qto_SpaceBaseQuantities",
    quantities: {
      NetFloorArea: { name: "NetFloorArea", kind: "area", value: 42.0, entityId: 261 },
      GrossVolume: { name: "GrossVolume", kind: "volume", value: 126.0, entityId: 262 },
      Height: { name: "Height", kind: "length", value: 3.0, entityId: 263 },
    },
  });

  const boundaries: IfcSpaceBoundaryRecord[] = [
    { id: 290, spaceId: 40, relatedElementId: 70, physicalOrVirtual: "PHYSICAL", internalOrExternal: "EXTERNAL" },
    { id: 291, spaceId: 40, relatedElementId: 80, physicalOrVirtual: "PHYSICAL", internalOrExternal: "INTERNAL" },
    {
      id: 292,
      spaceId: 40,
      relatedElementId: 100,
      physicalOrVirtual: "PHYSICAL",
      internalOrExternal: "EXTERNAL_EARTH",
    },
    { id: 293, spaceId: 40, relatedElementId: 150, physicalOrVirtual: "PHYSICAL", internalOrExternal: "EXTERNAL" },
    { id: 294, spaceId: 50, relatedElementId: 80, physicalOrVirtual: "PHYSICAL", internalOrExternal: "INTERNAL" },
    { id: 295, spaceId: 50, relatedElementId: 90, physicalOrVirtual: "PHYSICAL", internalOrExternal: "EXTERNAL" },
    { id: 296, spaceId: 58, relatedElementId: 110, physicalOrVirtual: "PHYSICAL", internalOrExternal: "EXTERNAL" },
  ];
  index.spaceBoundaries = boundaries;

  return index;
}

function buildNonCompliantClashFixture(): IfcDocumentIndex {
  const index = createEmptyIndex("IFC4");

  registerEntities(index, [
    makeEntity(11, "IFCAXIS2PLACEMENT3D", [ref(12), null, null]),
    makeEntity(12, "IFCCARTESIANPOINT", [list(num(0), num(0), num(0))]),
    makeEntity(13, "IFCDIRECTION", [list(num(0), num(0), num(1))]),
    makeEntity(23, "IFCLOCALPLACEMENT", [null, ref(11)]),
    makeEntity(24, "IFCBUILDINGSTOREY", [
      str("3YvctVUKr0kugbFTf53O9D"),
      ref(2),
      str("Ground Floor"),
      null,
      null,
      ref(25),
      null,
      null,
      enm("ELEMENT"),
      num(0.0),
    ]),
    makeEntity(25, "IFCLOCALPLACEMENT", [ref(23), ref(11)]),
  ]);

  const g40 = makeExtrudedBoxEntities(400, 25, [3.0, 2.5, 0.0], 6.0, 5.0, 2.8, "Lab101Profile");
  const g50 = makeExtrudedBoxEntities(500, 25, [3.0, 6.0, 0.0], 6.0, 2.0, 2.8, "Corridor102Profile");
  const g70 = makeExtrudedBoxEntities(700, 25, [3.0, 0.0, 0.0], 6.0, 0.2, 2.8, "SouthWallProfile");
  const g80 = makeExtrudedBoxEntities(800, 25, [3.0, 5.0, 0.0], 6.0, 0.15, 2.8, "PartWallProfile");
  const g90 = makeExtrudedBoxEntities(900, 25, [3.0, 7.0, 0.0], 6.0, 0.2, 2.8, "OrphanWallProfile");
  const g100 = makeExtrudedBoxEntities(1000, 25, [3.0, 2.2, 1.9], 6.0, 0.4, 0.4, "BeamProfile");
  const g110 = makeExtrudedBoxEntities(1100, 25, [3.0, 2.2, 1.8], 2.0, 0.6, 0.5, "ClashingDuctProfile");
  const g130 = makeExtrudedBoxEntities(1300, g80.placementId, [0.0, 0.0, 0.0], 0.65, 0.05, 2.0, "NarrowDoorProfile");
  const g150 = makeExtrudedBoxEntities(1500, g70.placementId, [0.0, 0.0, 0.0], 5.0, 0.04, 2.5, "BigWindowProfile");

  registerEntities(index, [
    ...g40.entities,
    ...g50.entities,
    ...g70.entities,
    ...g80.entities,
    ...g90.entities,
    ...g100.entities,
    ...g110.entities,
    ...g130.entities,
    ...g150.entities,
    makeEntity(40, "IFCSPACE", [
      str("0Space1010000000000001"),
      ref(2),
      str("Lab_101"),
      null,
      null,
      ref(g40.placementId),
      ref(g40.shapeId),
      str("Lab 101"),
      enm("ELEMENT"),
      enm("INTERNAL"),
      num(0.0),
    ]),
    makeEntity(50, "IFCSPACE", [
      str("0Space1020000000000002"),
      ref(2),
      str("Corridor_102"),
      null,
      null,
      ref(g50.placementId),
      ref(g50.shapeId),
      str("Corridor 102"),
      enm("ELEMENT"),
      enm("INTERNAL"),
      num(0.0),
    ]),
    makeEntity(70, "IFCWALL", [
      str("0WallSouth000000000001"),
      ref(2),
      str("SouthWall"),
      null,
      null,
      ref(g70.placementId),
      ref(g70.shapeId),
      str("W-EXT-01"),
      enm("STANDARD"),
    ]),
    makeEntity(80, "IFCWALL", [
      str("0WallPart0000000000002"),
      ref(2),
      str("FireBoundaryWallMissingRating"),
      null,
      null,
      ref(g80.placementId),
      ref(g80.shapeId),
      str("W-FIRE-01"),
      enm("STANDARD"),
    ]),
    makeEntity(90, "IFCWALL", [
      str("0WallNorth000000000003"),
      ref(2),
      str("OrphanedWall"),
      null,
      null,
      ref(g90.placementId),
      ref(g90.shapeId),
      str("W-ORPHAN"),
      enm("STANDARD"),
    ]),
    makeEntity(100, "IFCBEAM", [
      str("0WallSouth000000000001"),
      ref(2),
      str("LowHeadroomBeam"),
      null,
      null,
      ref(g100.placementId),
      ref(g100.shapeId),
      str("B-01"),
      enm("BEAM"),
    ]),
    makeEntity(110, "IFCDUCTSEGMENT", [
      str("0DuctClash000000000001"),
      ref(2),
      str("ClashingSupplyDuct"),
      null,
      null,
      ref(g110.placementId),
      ref(g110.shapeId),
      str("DUCT-CLASH"),
      enm("RIGIDSEGMENT"),
    ]),
    makeEntity(130, "IFCDOOR", [
      str("0NarrowDoor00000000001"),
      ref(2),
      str("NarrowNonAdaDoor"),
      null,
      null,
      ref(g80.placementId),
      ref(g130.shapeId),
      str("D-NARROW"),
      num(2.0),
      num(0.65),
      enm("DOOR"),
      enm("SINGLE_SWING_LEFT"),
      null,
    ]),
    makeEntity(150, "IFCWINDOW", [
      str("0HighGlazingWin0000001"),
      ref(2),
      str("OversizedPoorGlazing"),
      null,
      null,
      ref(g70.placementId),
      ref(g150.shapeId),
      str("WN-BAD"),
      num(2.5),
      num(5.0),
      enm("WINDOW"),
      enm("SINGLE_PANEL"),
      null,
    ]),
  ]);

  for (const id of [70, 80, 100, 110, 130, 150]) {
    index.containedInStoreyByElementId.set(id, 24);
  }

  index.spatialTree = [
    {
      id: 24,
      globalId: "3YvctVUKr0kugbFTf53O9D",
      ifcType: "IFCBUILDINGSTOREY",
      name: "Ground Floor",
      elevationM: 0.0,
      containedElementIds: [70, 80, 100, 110, 130, 150],
      children: [
        {
          id: 40,
          globalId: "0Space1010000000000001",
          ifcType: "IFCSPACE",
          name: "Lab_101",
          longName: "Lab 101",
          children: [],
          containedElementIds: [],
        },
        {
          id: 50,
          globalId: "0Space1020000000000002",
          ifcType: "IFCSPACE",
          name: "Corridor_102",
          longName: "Corridor 102",
          children: [],
          containedElementIds: [],
        },
      ],
    },
  ];

  addPset(index, [70], {
    id: 200,
    name: "Pset_WallCommon",
    properties: {
      ThermalTransmittance: { name: "ThermalTransmittance", value: 0.35, entityId: 201 },
      IsExternal: { name: "IsExternal", value: true, entityId: 202 },
    },
  });
  addPset(index, [80], {
    id: 210,
    name: "Pset_WallCommon",
    properties: {
      IsExternal: { name: "IsExternal", value: false, entityId: 211 },
    },
  });
  addPset(index, [150], {
    id: 230,
    name: "Pset_WindowCommon",
    properties: {
      ThermalTransmittance: { name: "ThermalTransmittance", value: 4.8, entityId: 231 },
      IsExternal: { name: "IsExternal", value: true, entityId: 232 },
    },
  });
  addPset(index, [40], {
    id: 270,
    name: "Pset_SpaceThermalRequirements",
    properties: {
      FireCompartment: { name: "FireCompartment", value: "ZoneA", entityId: 271 },
      ClearHeight: { name: "ClearHeight", value: 1.9, entityId: 272 },
    },
  });
  addPset(index, [50], {
    id: 280,
    name: "Pset_SpaceThermalRequirements",
    properties: {
      FireCompartment: { name: "FireCompartment", value: "ZoneB", entityId: 281 },
      ClearHeight: { name: "ClearHeight", value: 2.8, entityId: 282 },
    },
  });

  index.spaceBoundaries = [
    { id: 290, spaceId: 40, relatedElementId: 70, physicalOrVirtual: "PHYSICAL", internalOrExternal: "EXTERNAL" },
    { id: 291, spaceId: 40, relatedElementId: 80, physicalOrVirtual: "PHYSICAL", internalOrExternal: "INTERNAL" },
    { id: 294, spaceId: 50, relatedElementId: 80, physicalOrVirtual: "PHYSICAL", internalOrExternal: "INTERNAL" },
  ];

  return index;
}

function assertBalancedParens(smt: string): void {
  let depth = 0;
  for (const ch of smt) {
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    assert.ok(depth >= 0, `Unbalanced parentheses (negative depth) in SMT-LIB:\n${smt}`);
  }
  assert.equal(depth, 0, `Unbalanced parentheses (unclosed) in SMT-LIB:\n${smt}`);
}

// ---------------------------------------------------------------------------
// Test Suites
// ---------------------------------------------------------------------------

describe("Track E: Z3 Driver & Analytical Fallback", () => {
  it("checks Z3 availability cleanly without throwing", async () => {
    const missing = await isZ3Available("nonexistent-z3-binary-xyz");
    assert.equal(missing, false);
    const available = await isZ3Available();
    assert.equal(typeof available, "boolean");
  });

  it("evaluates ground sat and unsat SMT-LIB 2 scripts via analytical fallback", () => {
    const satScript = [
      "(set-logic QF_LRA)",
      "(declare-const door_130_width Real)",
      "(assert (= door_130_width 0.65))",
      "(assert (not (and (>= door_130_width 0.813))))",
      "(check-sat)",
      "(get-value (door_130_width))",
    ].join("\n");

    const resSat = evaluateLinearAssertionsFallback(satScript);
    assert.equal(resSat.status, "sat");
    if (resSat.status === "sat") {
      assert.equal(resSat.values.get("door_130_width"), 0.65);
    }

    const unsatScript = [
      "(set-logic QF_LRA)",
      "(declare-const door_130_width Real)",
      "(assert (= door_130_width 0.95))",
      "(assert (not (and (>= door_130_width 0.813))))",
      "(check-sat)",
      "(get-value (door_130_width))",
    ].join("\n");

    const resUnsat = evaluateLinearAssertionsFallback(unsatScript);
    assert.equal(resUnsat.status, "unsat");
  });

  it("solves open linear interval bounds via analytical fallback", () => {
    const feasible = [
      "(set-logic QF_LRA)",
      "(declare-const x Real)",
      "(assert (> x 2.0))",
      "(assert (< x 5.0))",
      "(check-sat)",
      "(get-value (x))",
    ].join("\n");
    const res1 = evaluateLinearAssertionsFallback(feasible);
    assert.equal(res1.status, "sat");
    if (res1.status === "sat") {
      const x = res1.values.get("x") as number;
      assert.ok(x > 2.0 && x < 5.0, `Expected 2 < x < 5, got ${x}`);
    }

    const infeasible = [
      "(set-logic QF_LRA)",
      "(declare-const x Real)",
      "(assert (> x 5.0))",
      "(assert (< x 2.0))",
      "(check-sat)",
    ].join("\n");
    const res2 = evaluateLinearAssertionsFallback(infeasible);
    assert.equal(res2.status, "unsat");
  });

  it("parses fire rating strings deterministically", () => {
    assert.equal(parseFireRatingHours("1HR"), 1);
    assert.equal(parseFireRatingHours("2HR"), 2);
    assert.equal(parseFireRatingHours("90 min"), 1.5);
    assert.equal(parseFireRatingHours("REI 60"), 1);
    assert.equal(parseFireRatingHours("FD30"), 0.5);
    assert.equal(parseFireRatingHours(""), 0);
    assert.equal(parseFireRatingHours(undefined), 0);
  });
});

describe("Track E: IFC Formal Verification on simple-building.ifc", () => {
  const simpleIndex = buildSimpleBuildingFixture();

  it("extracts expected facts from simple-building.ifc", () => {
    const facts = extractCodeFactsFromIndex(simpleIndex);
    assert.equal(facts.doors.length, 1);
    assert.equal(facts.doors[0]?.entityId, 130);
    assert.equal(facts.doors[0]?.widthM, 0.95);
    assert.equal(facts.corridors.length, 1);
    assert.equal(facts.corridors[0]?.widthM, 2.0);
    assert.equal(facts.fireBoundaries.length, 0);
    assert.equal(facts.totalExternalWallAreaM2, 36.0);
    assert.equal(facts.totalExternalWindowAreaM2, 3.0);
  });

  it("passes all 4 building-code rule packs (unsat)", async () => {
    const witnesses = await verifyIfcBuildingCodes(simpleIndex);
    assert.equal(witnesses.length, 4);

    for (const w of witnesses) {
      assert.equal(w.passed, true, `Expected pack '${w.category}' to pass, got: ${w.message}`);
      assert.equal(w.status, "unsat", `Expected unsat for '${w.category}'`);
      assert.deepEqual(w.entityIds, []);
      assert.ok(w.smtLib && w.smtLib.includes("(set-logic QF_LRA)"));
      assert.ok(w.smtLib.includes("(check-sat)"));
      assertBalancedParens(w.smtLib);
    }
  });

  it("produces identical sync and async results on simple-building.ifc", async () => {
    const syncW = verifyIfcBuildingCodesSync(simpleIndex);
    const asyncW = await verifyIfcBuildingCodes(simpleIndex, { useZ3: false });
    assert.equal(syncW.length, 4);
    assert.deepEqual(
      syncW.map((w) => ({ category: w.category, status: w.status, passed: w.passed })),
      asyncW.map((w) => ({ category: w.category, status: w.status, passed: w.passed })),
    );
  });
});

describe("Track E: IFC Formal Verification on noncompliant-clash.ifc", () => {
  const badIndex = buildNonCompliantClashFixture();

  it("fails all 4 building-code rule packs with concrete counterexample entity IDs", async () => {
    const witnesses = await verifyIfcBuildingCodes(badIndex);
    assert.equal(witnesses.length, 4);

    const byCat = new Map(witnesses.map((w) => [w.category, w]));

    const egress = byCat.get("egress")!;
    assert.equal(egress.passed, false);
    assert.equal(egress.status, "sat");
    assert.ok(egress.entityIds.includes(130), `Expected #130 narrow door in ${JSON.stringify(egress.entityIds)}`);
    assert.ok(egress.globalIds.includes("0NarrowDoor00000000001"));
    assert.equal(egress.values["door_130_width"], 0.65);
    assert.ok(egress.smtLib);
    assertBalancedParens(egress.smtLib);

    const fire = byCat.get("fire")!;
    assert.equal(fire.passed, false);
    assert.equal(fire.status, "sat");
    assert.ok(fire.entityIds.includes(80), `Expected #80 unrated fire wall in ${JSON.stringify(fire.entityIds)}`);
    assert.ok(fire.globalIds.includes("0WallPart0000000000002"));
    assert.equal(fire.values["fire_elem_80_40_50_hr"], 0);
    assert.ok(fire.smtLib);
    assertBalancedParens(fire.smtLib);

    const envelope = byCat.get("envelope")!;
    assert.equal(envelope.passed, false);
    assert.equal(envelope.status, "sat");
    assert.ok(
      envelope.entityIds.includes(150),
      `Expected #150 oversized high-U window in ${JSON.stringify(envelope.entityIds)}`,
    );
    assert.ok(envelope.globalIds.includes("0HighGlazingWin0000001"));
    assert.equal(envelope.values["window_150_u"], 4.8);
    assert.ok((envelope.values["wwr"] as number) > 0.4);
    assert.ok(envelope.smtLib);
    assertBalancedParens(envelope.smtLib);

    const clearance = byCat.get("clearance")!;
    assert.equal(clearance.passed, false);
    assert.equal(clearance.status, "sat");
    assert.ok(
      clearance.entityIds.includes(40),
      `Expected #40 low headroom space in ${JSON.stringify(clearance.entityIds)}`,
    );
    assert.ok(
      clearance.entityIds.includes(100),
      `Expected #100 low headroom beam in ${JSON.stringify(clearance.entityIds)}`,
    );
    assert.equal(clearance.values["clear_40_height"], 1.9);
    assert.equal(clearance.values["clear_100_height"], 1.9);
    assert.ok(clearance.smtLib);
    assertBalancedParens(clearance.smtLib);
  });

  it("supports custom threshold overrides and subset rule selection", () => {
    const facts = extractCodeFactsFromIndex(badIndex);
    const relaxedSmt = emitSmtLibForRulePack(facts, "egress", { minDoorWidthM: 0.6 });
    assertBalancedParens(relaxedSmt);

    const relaxedWitnesses = verifyIfcBuildingCodesSync(badIndex, {
      rules: ["egress"],
      thresholds: { minDoorWidthM: 0.6 },
    });
    assert.equal(relaxedWitnesses.length, 1);
    assert.equal(relaxedWitnesses[0]?.passed, true);
    assert.equal(relaxedWitnesses[0]?.status, "unsat");
  });

  it("fails simple-building.ifc when clearance threshold is raised above 3.0 m", () => {
    const simpleIndex = buildSimpleBuildingFixture();
    const strictWitnesses = verifyIfcBuildingCodesSync(simpleIndex, {
      rules: ["clearance"],
      thresholds: { minClearHeightM: 3.1 },
    });
    assert.equal(strictWitnesses.length, 1);
    assert.equal(strictWitnesses[0]?.passed, false);
    assert.equal(strictWitnesses[0]?.status, "sat");
    assert.ok(strictWitnesses[0]!.entityIds.includes(40));
  });
});
