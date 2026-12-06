// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  Causality,
  DAEBuilder,
  EqKind,
  FLAG_VAR_STATE,
  printArenaDAE,
  StringInterner,
  Variability,
  VarType,
} from "@modelscript/runtime";
import assert from "node:assert";
import { describe, it } from "node:test";
import { lowerIfcToThermalDae } from "../src/dae/index.js";
import type { IfcDocumentIndex, IfcEntityRecord, IfcParamValue, IfcPropertySet, IfcQuantitySet } from "../src/types.js";

function strParam(value: string): IfcParamValue {
  return { kind: "string", value };
}

function refParam(id: number): IfcParamValue {
  return { kind: "ref", id, raw: `#${id}` };
}

function enumParam(value: string): IfcParamValue {
  return { kind: "enum", value };
}

function numParam(value: number): IfcParamValue {
  return { kind: "number", value };
}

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

/**
 * Builds a standalone `IfcDocumentIndex` matching `languages/ifc/examples/simple-building.ifc`
 * so DAE lowering tests execute independently without requiring Track A's indexer.
 */
function buildSimpleBuildingFixture(): IfcDocumentIndex {
  const entities: IfcEntityRecord[] = [
    makeEntity(1, "IFCPROJECT", [strParam("0YvctVUKr0kugbFTf53O9A"), refParam(2), strParam("SimpleTwoStoreyBuilding")]),
    makeEntity(22, "IFCBUILDING", [strParam("2YvctVUKr0kugbFTf53O9C"), refParam(2), strParam("OfficeBuilding")]),
    makeEntity(40, "IFCSPACE", [
      strParam("0Space1010000000000001"),
      refParam(2),
      strParam("Office_101"),
      null,
      null,
      refParam(41),
      refParam(42),
      strParam("Office 101"),
      enumParam("ELEMENT"),
      enumParam("INTERNAL"),
      numParam(0.0),
    ]),
    makeEntity(50, "IFCSPACE", [
      strParam("0Space1020000000000002"),
      refParam(2),
      strParam("Corridor_102"),
      null,
      null,
      refParam(51),
      refParam(52),
      strParam("Corridor 102"),
      enumParam("ELEMENT"),
      enumParam("INTERNAL"),
      numParam(0.0),
    ]),
    makeEntity(58, "IFCSPACE", [
      strParam("0Space2010000000000003"),
      refParam(2),
      strParam("Meeting_201"),
      null,
      null,
      refParam(59),
      refParam(60),
      strParam("Meeting 201"),
      enumParam("ELEMENT"),
      enumParam("INTERNAL"),
      numParam(3.0),
    ]),
    makeEntity(70, "IFCWALL", [strParam("0WallSouth000000000001"), refParam(2), strParam("SouthExteriorWall")]),
    makeEntity(80, "IFCWALL", [strParam("0WallPart0000000000002"), refParam(2), strParam("CorridorPartitionWall")]),
    makeEntity(90, "IFCWALL", [strParam("0WallNorth000000000003"), refParam(2), strParam("NorthExteriorWall")]),
    makeEntity(100, "IFCSLAB", [strParam("0SlabGround00000000001"), refParam(2), strParam("GroundSlab")]),
    makeEntity(110, "IFCSLAB", [strParam("0SlabLevel100000000002"), refParam(2), strParam("RoofSlab")]),
    makeEntity(150, "IFCWINDOW", [
      strParam("0Win101000000000000001"),
      refParam(2),
      strParam("SouthOfficeWindow"),
      null,
      null,
      refParam(151),
      refParam(152),
      strParam("WN-101"),
      numParam(1.5),
      numParam(2.0),
    ]),
  ];

  const entitiesById = new Map<number, IfcEntityRecord>();
  const entitiesByGuid = new Map<string, IfcEntityRecord[]>();
  const entitiesByType = new Map<string, IfcEntityRecord[]>();

  for (const e of entities) {
    entitiesById.set(e.id, e);
    const typeList = entitiesByType.get(e.type) ?? [];
    typeList.push(e);
    entitiesByType.set(e.type, typeList);
    const guid = e.args[0]?.kind === "string" ? e.args[0].value : undefined;
    if (guid) {
      const gList = entitiesByGuid.get(guid) ?? [];
      gList.push(e);
      entitiesByGuid.set(guid, gList);
    }
  }

  const propertySetsByElementId = new Map<number, IfcPropertySet[]>([
    [
      40,
      [
        {
          id: 270,
          name: "Pset_SpaceThermalRequirements",
          properties: {
            FireCompartment: { name: "FireCompartment", value: "CompartmentA", entityId: 271 },
            TargetTemperature: { name: "TargetTemperature", value: 21.0, entityId: 272 },
          },
        },
      ],
    ],
    [
      70,
      [
        {
          id: 200,
          name: "Pset_WallCommon",
          properties: {
            ThermalTransmittance: { name: "ThermalTransmittance", value: 0.22, entityId: 202 },
            IsExternal: { name: "IsExternal", value: true, entityId: 203 },
          },
        },
      ],
    ],
    [
      80,
      [
        {
          id: 210,
          name: "Pset_WallCommon",
          properties: {
            ThermalTransmittance: { name: "ThermalTransmittance", value: 1.4, entityId: 212 },
            IsExternal: { name: "IsExternal", value: false, entityId: 213 },
          },
        },
      ],
    ],
    [
      90,
      [
        {
          id: 200,
          name: "Pset_WallCommon",
          properties: {
            ThermalTransmittance: { name: "ThermalTransmittance", value: 0.22, entityId: 202 },
            IsExternal: { name: "IsExternal", value: true, entityId: 203 },
          },
        },
      ],
    ],
    [
      150,
      [
        {
          id: 230,
          name: "Pset_WindowCommon",
          properties: {
            ThermalTransmittance: { name: "ThermalTransmittance", value: 1.3, entityId: 231 },
            IsExternal: { name: "IsExternal", value: true, entityId: 232 },
          },
        },
      ],
    ],
  ]);

  const quantitiesByElementId = new Map<number, IfcQuantitySet[]>([
    [
      40,
      [
        {
          id: 240,
          name: "Qto_SpaceBaseQuantities",
          quantities: {
            NetFloorArea: { name: "NetFloorArea", kind: "area", value: 30.0, entityId: 241 },
            GrossVolume: { name: "GrossVolume", kind: "volume", value: 90.0, entityId: 242 },
            Height: { name: "Height", kind: "length", value: 3.0, entityId: 243 },
          },
        },
      ],
    ],
    [
      50,
      [
        {
          id: 250,
          name: "Qto_SpaceBaseQuantities",
          quantities: {
            NetFloorArea: { name: "NetFloorArea", kind: "area", value: 12.0, entityId: 251 },
            GrossVolume: { name: "GrossVolume", kind: "volume", value: 36.0, entityId: 252 },
            Height: { name: "Height", kind: "length", value: 3.0, entityId: 253 },
          },
        },
      ],
    ],
    [
      58,
      [
        {
          id: 260,
          name: "Qto_SpaceBaseQuantities",
          quantities: {
            NetFloorArea: { name: "NetFloorArea", kind: "area", value: 42.0, entityId: 261 },
            GrossVolume: { name: "GrossVolume", kind: "volume", value: 126.0, entityId: 262 },
            Height: { name: "Height", kind: "length", value: 3.0, entityId: 263 },
          },
        },
      ],
    ],
  ]);

  return {
    schema: "IFC4",
    header: { descriptions: ["ViewDefinition [CoordinationView_V2.0]"], schemas: ["IFC4"] },
    entities,
    entitiesById,
    entitiesByGuid,
    entitiesByType,
    spatialTree: [],
    containedInStoreyByElementId: new Map(),
    propertySetsByElementId,
    quantitiesByElementId,
    voidsByElementId: new Map(),
    fillsByOpeningId: new Map(),
    spaceBoundaries: [
      {
        id: 290,
        spaceId: 40,
        relatedElementId: 70,
        physicalOrVirtual: "PHYSICAL",
        internalOrExternal: "EXTERNAL",
        areaM2: 15.0,
      },
      {
        id: 291,
        spaceId: 40,
        relatedElementId: 80,
        physicalOrVirtual: "PHYSICAL",
        internalOrExternal: "INTERNAL",
        areaM2: 18.0,
      },
      {
        id: 292,
        spaceId: 40,
        relatedElementId: 100,
        physicalOrVirtual: "PHYSICAL",
        internalOrExternal: "EXTERNAL_EARTH",
        areaM2: 30.0,
      },
      {
        id: 293,
        spaceId: 40,
        relatedElementId: 150,
        physicalOrVirtual: "PHYSICAL",
        internalOrExternal: "EXTERNAL",
        areaM2: 3.0,
      },
      {
        id: 294,
        spaceId: 50,
        relatedElementId: 80,
        physicalOrVirtual: "PHYSICAL",
        internalOrExternal: "INTERNAL",
        areaM2: 18.0,
      },
      {
        id: 295,
        spaceId: 50,
        relatedElementId: 90,
        physicalOrVirtual: "PHYSICAL",
        internalOrExternal: "EXTERNAL",
        areaM2: 18.0,
      },
      {
        id: 296,
        spaceId: 58,
        relatedElementId: 110,
        physicalOrVirtual: "PHYSICAL",
        internalOrExternal: "EXTERNAL",
        areaM2: 42.0,
      },
    ],
    portConnections: [],
    systemsByElementId: new Map(),
    materialsByElementId: new Map(),
    classificationsByElementId: new Map(),
    units: {
      lengthToMeter: 1.0,
      areaToSqMeter: 1.0,
      volumeToCubicMeter: 1.0,
      angleToRadian: 1.0,
    },
  };
}

describe("IFC Direct Thermal DAE Lowering", () => {
  it("lowers simple-building.ifc IFCSPACE zones and boundaries directly into DAEBuilder", () => {
    const index = buildSimpleBuildingFixture();
    const result = lowerIfcToThermalDae(index);

    assert.strictEqual(result.zoneCount, 3);
    assert.strictEqual(result.outdoorTempVarName, "T_outdoor");
    assert.strictEqual(result.outdoorTempK, 283.15);
    assert.strictEqual(result.equationCount, 3);
    assert.strictEqual(result.variableCount, 4); // T_outdoor + 3 space states

    const { dae } = result;
    assert.strictEqual(dae.getVarCount(), 4);
    assert.strictEqual(dae.getEqCount(), 3);

    // Check T_outdoor parameter
    const tOutIdx = dae.lookupVariable("T_outdoor");
    assert.ok(tOutIdx >= 0, "Expected T_outdoor variable in DAEBuilder");
    assert.strictEqual(dae.getVarType(tOutIdx), VarType.Real);
    assert.strictEqual(dae.getVarVariability(tOutIdx), Variability.Parameter);
    assert.strictEqual(dae.getVarCausality(tOutIdx), Causality.Input);
    assert.strictEqual(dae.getVarStartValue(tOutIdx), 283.15);

    // Check space state variables and start temperatures
    const officeIdx = dae.lookupVariable("T_Office_101");
    const corridorIdx = dae.lookupVariable("T_Corridor_102");
    const meetingIdx = dae.lookupVariable("T_Meeting_201");
    assert.ok(officeIdx >= 0 && corridorIdx >= 0 && meetingIdx >= 0);

    assert.strictEqual(dae.getVarType(officeIdx), VarType.Real);
    assert.strictEqual(dae.getVarVariability(officeIdx), Variability.Continuous);
    assert.ok((dae.getVarFlags(officeIdx) & FLAG_VAR_STATE) !== 0);
    assert.ok(Math.abs(dae.getVarStartValue(officeIdx) - 294.15) < 1e-6); // 21 °C target temp
    assert.ok(Math.abs(dae.getVarStartValue(corridorIdx) - 293.15) < 1e-6); // default 20 °C
    assert.ok(Math.abs(dae.getVarStartValue(meetingIdx) - 293.15) < 1e-6); // default 20 °C

    // Check differential equations match thermal zones and include inter-zone coupling
    const officeZone = result.zones.find((z) => z.spaceName === "Office_101")!;
    assert.strictEqual(officeZone.boundaryCount, 4);
    assert.strictEqual(officeZone.volumeM3, 90.0);
    assert.strictEqual(officeZone.floorAreaM2, 30.0);
    assert.ok(Math.abs(officeZone.capacitanceJPerK - 90.0 * 1206.0) < 1e-6);
    assert.strictEqual(officeZone.internalGainW, 300.0);

    // Check printed Modelica/DAE equations contain der(T_...) and interzone coupling T_Corridor_102
    const printed = printArenaDAE(dae);
    assert.ok(printed.includes("der(T_Office_101)"), "Expected der(T_Office_101) in printed DAE");
    assert.ok(printed.includes("der(T_Corridor_102)"), "Expected der(T_Corridor_102) in printed DAE");
    assert.ok(printed.includes("der(T_Meeting_201)"), "Expected der(T_Meeting_201) in printed DAE");
    assert.ok(printed.includes("T_outdoor"), "Expected T_outdoor in printed DAE");

    // Verify Office_101 equation RHS references both T_outdoor and T_Corridor_102
    assert.strictEqual(dae.getEqKind(officeZone.equationIndex), EqKind.Simple);
    const rhsVars = dae.collectExprVarNames(dae.getEqRhs(officeZone.equationIndex));
    assert.ok(rhsVars.has("T_outdoor"), "Office_101 RHS must reference T_outdoor");
    assert.ok(rhsVars.has("T_Corridor_102"), "Office_101 RHS must couple to T_Corridor_102 via internal wall #80");
    assert.ok(rhsVars.has("T_Office_101"), "Office_101 RHS must reference T_Office_101");
  });

  it("supports custom thermal options and appending into an existing DAEBuilder", () => {
    const index = buildSimpleBuildingFixture();
    const existingDae = new DAEBuilder(new StringInterner(), "CustomThermalDae");

    const result = lowerIfcToThermalDae(index, {
      outdoorTempK: 273.15,
      airCapacitanceJPerM3K: 2400.0,
      internalGainWPerM2: 15.0,
      daeBuilder: existingDae,
    });

    assert.strictEqual(result.dae, existingDae);
    assert.strictEqual(result.outdoorTempK, 273.15);
    assert.strictEqual(existingDae.getVarStartValue(result.outdoorTempVarIndex), 273.15);

    const meeting = result.zones.find((z) => z.spaceName === "Meeting_201")!;
    assert.strictEqual(meeting.capacitanceJPerK, 126.0 * 2400.0);
    assert.strictEqual(meeting.internalGainW, 42.0 * 15.0);
    // Meeting_201 only has 1 external roof slab boundary (#110, area 42, default slab U=0.3 -> G=12.6 W/K)
    // Flux = 12.6 * (273.15 - 293.15) + 630 = -252 + 630 = 378 W
    assert.ok(Math.abs(meeting.estimatedDesignHeatFluxW - 378.0) < 1e-6);
  });

  it("handles empty IFC documents with zero IFCSPACE entities gracefully", () => {
    const emptyIndex: IfcDocumentIndex = {
      schema: "IFC4",
      header: { descriptions: [], schemas: ["IFC4"] },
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
      units: { lengthToMeter: 1, areaToSqMeter: 1, volumeToCubicMeter: 1, angleToRadian: 1 },
    };

    const result = lowerIfcToThermalDae(emptyIndex);
    assert.strictEqual(result.zoneCount, 0);
    assert.strictEqual(result.equationCount, 0);
    assert.strictEqual(result.variableCount, 1); // T_outdoor parameter
    assert.strictEqual(result.totalDesignHeatFluxW, 0);
  });
});
