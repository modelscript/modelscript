// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  IfcErrorCode,
  clashesToDiagnostics,
  detectIfcClashes,
  lintIfcContent,
  lintIfcIndex,
} from "../src/lints/index.js";
import type { IfcDocumentIndex, IfcEntityRecord, IfcParamValue, IfcSerializedMesh } from "../src/types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "../examples");

function createBoxMesh(
  id: number,
  ifcType: string,
  name: string,
  min: [number, number, number],
  max: [number, number, number],
  globalId?: string,
): IfcSerializedMesh {
  const [x0, y0, z0] = min;
  const [x1, y1, z1] = max;
  // 8 box corners
  const vertices = [x0, y0, z0, x1, y0, z0, x1, y1, z0, x0, y1, z0, x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1];
  // 12 triangles (CCW)
  const indices = [
    0,
    2,
    1,
    0,
    3,
    2, // bottom
    4,
    5,
    6,
    4,
    6,
    7, // top
    0,
    1,
    5,
    0,
    5,
    4, // south
    2,
    3,
    7,
    2,
    7,
    6, // north
    1,
    2,
    6,
    1,
    6,
    5, // east
    3,
    0,
    4,
    3,
    4,
    7, // west
  ];
  return {
    id,
    globalId,
    name,
    ifcType,
    color: [0.8, 0.8, 0.8],
    vertices,
    normals: [],
    indices,
    aabb: { min, max },
  };
}

function makeEmptyIndex(schema = "IFC4"): IfcDocumentIndex {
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
    units: { lengthToMeter: 1, areaToSqMeter: 1, volumeToCubicMeter: 1, angleToRadian: 1 },
  };
}

function addEntityToIndex(index: IfcDocumentIndex, ent: IfcEntityRecord): void {
  index.entities.push(ent);
  if (!index.entitiesById.has(ent.id)) index.entitiesById.set(ent.id, ent);
  const arr = index.entitiesByType.get(ent.type) ?? [];
  arr.push(ent);
  index.entitiesByType.set(ent.type, arr);
}

function ref(id: number): IfcParamValue {
  return { kind: "ref", id, raw: `#${id}` };
}
function str(value: string): IfcParamValue {
  return { kind: "string", value };
}
function num(value: number): IfcParamValue {
  return { kind: "number", value };
}
function enm(value: string): IfcParamValue {
  return { kind: "enum", value };
}
function lst(items: IfcParamValue[]): IfcParamValue {
  return { kind: "list", items };
}

describe("IFC Linter (IFC1xxx–IFC5xxx)", () => {
  it("validates simple-building.ifc with zero errors", () => {
    const content = fs.readFileSync(path.join(EXAMPLES_DIR, "simple-building.ifc"), "utf-8");
    const diags = lintIfcContent(content);
    const errors = diags.filter((d) => d.severity === "error");
    assert.equal(errors.length, 0, `Expected 0 errors, got: ${JSON.stringify(errors, null, 2)}`);
  });

  it("flags dangling #9999, duplicate GlobalId, orphaned wall #90, and missing fire/thermal props in noncompliant-clash.ifc", () => {
    const content = fs.readFileSync(path.join(EXAMPLES_DIR, "noncompliant-clash.ifc"), "utf-8");
    const diags = lintIfcContent(content);

    const dangling = diags.find((d) => d.code === "IFC2001" && d.message.includes("#9999"));
    assert.ok(dangling, "Expected IFC2001 for dangling #9999");

    const dupGuid = diags.find(
      (d) => d.code === "IFC2003" && d.entityId === 100 && d.globalId === "0WallSouth000000000001",
    );
    assert.ok(dupGuid, "Expected IFC2003 duplicate GlobalId on #100");

    const orphanWall = diags.find((d) => d.code === "IFC4001" && d.entityId === 90);
    assert.ok(orphanWall, "Expected IFC4001 orphaned wall #90");

    const missingFireWall = diags.find((d) => d.code === "IFC5004" && d.entityId === 80);
    assert.ok(missingFireWall, "Expected IFC5004 missing fire/thermal property on #80");
  });

  it("detects IFC1001–IFC1005 header and framing errors", () => {
    const missingFraming = `HEADER;\nENDSEC;\nDATA;\nENDSEC;`;
    const d1 = lintIfcContent(missingFraming);
    assert.ok(
      d1.some((d) => d.code === "IFC1002"),
      "Expected IFC1002 missing ISO-10303-21;",
    );
    assert.ok(
      d1.some((d) => d.code === "IFC1003"),
      "Expected IFC1003 missing END-ISO-10303-21;",
    );
    assert.ok(
      d1.some((d) => d.code === "IFC1004"),
      "Expected IFC1004 missing FILE_SCHEMA",
    );

    const unsupportedSchema = [
      "ISO-10303-21;",
      "HEADER;",
      "FILE_DESCRIPTION(('ViewDefinition'),'2;1');",
      "FILE_NAME('test.ifc','2026-01-01',('A'),('B'),'C','D','');",
      "FILE_SCHEMA(('IFC99'));",
      "ENDSEC;",
      "DATA;",
      "#1=IFCPROJECT('0YvctVUKr0kugbFTf53O9A',$,'P',$,$,$,$,$,#2);",
      "#2=IFCUNITASSIGNMENT(());",
      "ENDSEC;",
      "END-ISO-10303-21;",
    ].join("\n");
    const d2 = lintIfcContent(unsupportedSchema);
    assert.ok(
      d2.some((d) => d.code === "IFC1005"),
      "Expected IFC1005 unsupported schema IFC99",
    );

    // Supported schemas should not trigger IFC1005
    for (const schema of ["IFC2X3", "IFC4", "IFC4X3_ADD2"]) {
      const validSchema = unsupportedSchema.replace("IFC99", schema);
      const dOk = lintIfcContent(validSchema);
      assert.equal(
        dOk.some((d) => d.code === "IFC1005"),
        false,
        `Schema ${schema} should be supported`,
      );
    }

    const badSyntax = `ISO-10303-21;\nHEADER;\nFILE_SCHEMA(('IFC4'));\nENDSEC;\nDATA;\n#1=IFCPROJECT('unterminated);\nENDSEC;\nEND-ISO-10303-21;`;
    const d3 = lintIfcContent(badSyntax);
    assert.ok(
      d3.some((d) => d.code === "IFC1001"),
      "Expected IFC1001 syntax error",
    );
  });

  it("detects IFC2002 duplicate #id, IFC2004 invalid GlobalId, and IFC2005 cyclic hierarchies", () => {
    const ifc = [
      "ISO-10303-21;",
      "HEADER;",
      "FILE_SCHEMA(('IFC4'));",
      "ENDSEC;",
      "DATA;",
      "#1=IFCPROJECT('0YvctVUKr0kugbFTf53O9A',$,'P',$,$,$,$,$,#2);",
      "#2=IFCUNITASSIGNMENT(());",
      "#2=IFCUNITASSIGNMENT(());",
      "#10=IFCAXIS2PLACEMENT3D(#11,$,$);",
      "#11=IFCCARTESIANPOINT((0.,0.,0.));",
      "#20=IFCLOCALPLACEMENT(#21,#10);",
      "#21=IFCLOCALPLACEMENT(#20,#10);",
      "#30=IFCSITE('short-bad-guid',$,'Site',$,$,#20,$,$,.ELEMENT.,$,$,$,$,$);",
      "#31=IFCRELAGGREGATES('1YvctVUKr0kugbFTf53O9B',$,$,$,#1,(#30));",
      "#32=IFCRELAGGREGATES('2YvctVUKr0kugbFTf53O9C',$,$,$,#30,(#1));",
      "ENDSEC;",
      "END-ISO-10303-21;",
    ].join("\n");

    const diags = lintIfcContent(ifc);
    assert.ok(
      diags.some((d) => d.code === "IFC2002" && d.entityId === 2),
      "Expected IFC2002 duplicate #2",
    );
    assert.ok(
      diags.some((d) => d.code === "IFC2004" && d.entityId === 30),
      "Expected IFC2004 bad GlobalId",
    );
    assert.ok(
      diags.some((d) => d.code === "IFC2005" && d.message.includes("IfcLocalPlacement")),
      "Expected IFC2005 cyclic IfcLocalPlacement",
    );
    assert.ok(
      diags.some((d) => d.code === "IFC2005" && d.message.includes("IfcRelAggregates")),
      "Expected IFC2005 cyclic IfcRelAggregates",
    );
  });

  it("detects IFC3001–IFC3004 schema, arity, enum, and unit assignment checks", () => {
    const idx = makeEmptyIndex("IFC4");
    addEntityToIndex(idx, {
      id: 1,
      rawId: "#1",
      type: "IFCPROJECT",
      argsRaw: "",
      args: [str("0YvctVUKr0kugbFTf53O9A"), null, str("Proj"), null, null, null, null, null, null],
      startOffset: 0,
      endOffset: 10,
      line: 8,
    });
    addEntityToIndex(idx, {
      id: 2,
      rawId: "#2",
      type: "IFCMYUNKNOWNENTITY",
      argsRaw: "",
      args: [],
      startOffset: 11,
      endOffset: 20,
      line: 9,
    });
    addEntityToIndex(idx, {
      id: 3,
      rawId: "#3",
      type: "IFCCARTESIANPOINT",
      argsRaw: "",
      args: [num(1), num(2)], // expects 1 list arg
      startOffset: 21,
      endOffset: 30,
      line: 10,
    });
    addEntityToIndex(idx, {
      id: 4,
      rawId: "#4",
      type: "IFCSPACE",
      argsRaw: "",
      args: [
        str("1YvctVUKr0kugbFTf53O9B"),
        null,
        str("Space1"),
        null,
        null,
        null,
        null,
        str("Space 1"),
        enm("BOGUS_ENUM"),
        enm("INTERNAL"),
        num(0),
      ],
      startOffset: 31,
      endOffset: 40,
      line: 11,
    });

    const diags = lintIfcIndex(idx);
    assert.ok(
      diags.some((d) => d.code === "IFC3001" && d.entityId === 2),
      "Expected IFC3001 unknown entity",
    );
    assert.ok(
      diags.some((d) => d.code === "IFC3002" && d.entityId === 3),
      "Expected IFC3002 arity mismatch",
    );
    assert.ok(
      diags.some((d) => d.code === "IFC3003" && d.entityId === 4),
      "Expected IFC3003 invalid enum",
    );
    assert.ok(
      diags.some((d) => d.code === "IFC3004" && d.entityId === 1),
      "Expected IFC3004 missing unit assignment",
    );
    assert.ok(
      diags.some((d) => d.code === "IFC4003" && d.entityId === 4),
      "Expected IFC4003 missing space boundary",
    );
  });

  it("detects IFC4002 missing IfcProject and IFC4004 EXPRESS WHERE violations", () => {
    const ifc = [
      "ISO-10303-21;",
      "HEADER;",
      "FILE_SCHEMA(('IFC4'));",
      "ENDSEC;",
      "DATA;",
      "#10=IFCCARTESIANPOINT((0.,0.,0.));",
      "#11=IFCDIRECTION((0.,0.,0.));",
      "#12=IFCAXIS2PLACEMENT2D(#10,$);",
      "#13=IFCRECTANGLEPROFILEDEF(.AREA.,'Bad',#12,2.0,-1.0);",
      "#14=IFCAXIS2PLACEMENT3D(#10,$,$);",
      "#15=IFCEXTRUDEDAREASOLID(#13,#14,#11,0.0);",
      "#20=IFCWALL('',$,'EmptyGuidWall',$,$,$,$,'W-1',.STANDARD.);",
      "ENDSEC;",
      "END-ISO-10303-21;",
    ].join("\n");

    const diags = lintIfcContent(ifc);
    assert.ok(
      diags.some((d) => d.code === "IFC4002"),
      "Expected IFC4002 missing IfcProject",
    );
    assert.ok(
      diags.some((d) => d.code === "IFC4004" && d.entityId === 15 && d.message.includes("ValidExtrusionDepth")),
      "Expected IFC4004 positive extrusion depth rule",
    );
    assert.ok(
      diags.some((d) => d.code === "IFC4004" && d.entityId === 13 && d.message.includes("PositiveDimensions")),
      "Expected IFC4004 positive rectangle profile dimensions",
    );
    assert.ok(
      diags.some((d) => d.code === "IFC4004" && d.entityId === 11 && d.message.includes("MagnitudeGreaterZero")),
      "Expected IFC4004 zero direction vector",
    );
    assert.ok(
      diags.some((d) => d.code === "IFC4004" && d.entityId === 20 && d.message.includes("GlobalIdNonEmpty")),
      "Expected IFC4004 empty GlobalId",
    );
  });
});

describe("3D Clash & Clearance Detector (IFC5002 / IFC5003)", () => {
  it("flags hard clash between IFCBEAM #100 and IFCDUCTSEGMENT #110 from noncompliant-clash.ifc", () => {
    // From noncompliant-clash.ifc:
    // #100 Beam: center (3.0, 2.2, 1.9), profile 6.0 x 0.4, depth 0.4 -> [0..6, 2.0..2.4, 1.9..2.3]
    // #110 Duct: center (3.0, 2.2, 1.8), profile 2.0 x 0.6, depth 0.5 -> [2.0..4.0, 1.9..2.5, 1.8..2.3]
    // #40 Space: [0..6, 0..5, 0..2.8] (must be skipped as IFCSPACE!)
    // #70 SouthWall: [0..6, -0.1..0.1, 0..2.8] (no clash with beam or duct)
    const meshes: IfcSerializedMesh[] = [
      createBoxMesh(40, "IFCSPACE", "Lab_101", [0, 0, 0], [6, 5, 2.8], "0Space1010000000000001"),
      createBoxMesh(70, "IFCWALL", "SouthWall", [0, -0.1, 0], [6, 0.1, 2.8], "0WallSouth000000000001"),
      createBoxMesh(100, "IFCBEAM", "LowHeadroomBeam", [0, 2.0, 1.9], [6, 2.4, 2.3], "0WallSouth000000000001"),
      createBoxMesh(
        110,
        "IFCDUCTSEGMENT",
        "ClashingSupplyDuct",
        [2.0, 1.9, 1.8],
        [4.0, 2.5, 2.3],
        "0DuctClash000000000001",
      ),
    ];

    const clashes = detectIfcClashes(meshes);
    assert.equal(clashes.length, 1);
    const clash = clashes[0]!;
    assert.equal(clash.kind, "hard-clash");
    assert.equal(clash.elementA.id, 100);
    assert.equal(clash.elementB.id, 110);
    assert.ok(
      Math.abs(clash.penetrationDepthM - 0.4) < 1e-6,
      `Expected 0.4m penetration, got ${clash.penetrationDepthM}`,
    );

    const diags = clashesToDiagnostics(clashes);
    assert.equal(diags.length, 1);
    assert.equal(diags[0]!.code, "IFC5002");
    assert.equal(diags[0]!.numericCode, IfcErrorCode.HARD_GEOMETRIC_CLASH.code);
    assert.equal(diags[0]!.severity, "error");
  });

  it("reports 0 hard clashes for compliant touching elements in simple-building.ifc and skips void/fill & port-connected pairs", () => {
    const idx = makeEmptyIndex("IFC4");
    idx.voidsByElementId.set(80, [120]);
    idx.fillsByOpeningId.set(120, [130]);
    idx.portConnections.push({
      relId: 182,
      relatingPortId: 178,
      relatedPortId: 179,
      relatingElementId: 160,
      relatedElementId: 170,
    });

    const meshes: IfcSerializedMesh[] = [
      // GroundSlab z=[-0.2, 0.0], Wall z=[0.0, 3.0], RoofSlab z=[3.0, 3.25] (touching only, 0 overlap)
      createBoxMesh(100, "IFCSLAB", "GroundSlab", [0, 0, -0.2], [6, 7, 0.0]),
      createBoxMesh(80, "IFCWALL", "PartitionWall", [0, 4.925, 0.0], [6, 5.075, 3.0]),
      createBoxMesh(120, "IFCOPENINGELEMENT", "DoorOpening", [2.5, 4.85, 0.0], [3.45, 5.15, 2.1]),
      createBoxMesh(130, "IFCDOOR", "OfficeEntryDoor", [2.5, 4.975, 0.0], [3.45, 5.025, 2.1]),
      createBoxMesh(110, "IFCSLAB", "RoofSlab", [0, 0, 3.0], [6, 7, 3.25]),
      // Port-connected duct and diffuser overlapping at port interface
      createBoxMesh(160, "IFCDUCTSEGMENT", "SupplyDuct01", [3.0, 5.85, 2.35], [7.0, 6.15, 2.65]),
      createBoxMesh(170, "IFCDUCTFITTING", "SupplyDiffuser01", [4.8, 5.8, 2.5], [5.2, 6.2, 2.7]),
    ];

    const clashes = detectIfcClashes(meshes, { index: idx });
    assert.equal(clashes.length, 0, `Expected 0 clashes, got: ${JSON.stringify(clashes)}`);
  });

  it("detects soft clearance violations (IFC5003) and prioritizes MEP-vs-structural pairs", () => {
    const meshes: IfcSerializedMesh[] = [
      // Wall-to-wall hard clash (structural-structural)
      createBoxMesh(1, "IFCWALL", "WallA", [0, 0, 0], [2, 0.2, 3]),
      createBoxMesh(2, "IFCWALL", "WallB", [1.9, 0, 0], [4, 0.2, 3]),
      // Beam-to-duct hard clash (MEP-vs-structural, smaller penetration 0.05m but prioritized first!)
      createBoxMesh(3, "IFCBEAM", "BeamA", [10, 0, 2], [14, 0.4, 2.4]),
      createBoxMesh(4, "IFCDUCTSEGMENT", "DuctA", [11, 0.1, 2.35], [13, 0.3, 2.65]),
      // Pipe near column with 0.03m clearance (< 0.10m minClearanceM) -> soft-clearance
      createBoxMesh(5, "IFCCOLUMN", "ColA", [20, 0, 0], [20.4, 0.4, 3]),
      createBoxMesh(6, "IFCPIPESEGMENT", "PipeA", [20.43, 0, 1], [21.0, 0.2, 1.2]),
    ];

    const clashes = detectIfcClashes(meshes, { minClearanceM: 0.1 });
    assert.equal(clashes.length, 3);
    // MEP-vs-structural hard clash comes first despite smaller penetration depth
    assert.equal(clashes[0]!.kind, "hard-clash");
    assert.equal(clashes[0]!.elementA.id, 3);
    assert.equal(clashes[0]!.elementB.id, 4);

    assert.equal(clashes[1]!.kind, "hard-clash");
    assert.equal(clashes[1]!.elementA.id, 1);
    assert.equal(clashes[1]!.elementB.id, 2);

    assert.equal(clashes[2]!.kind, "soft-clearance");
    assert.equal(clashes[2]!.elementA.id, 5);
    assert.equal(clashes[2]!.elementB.id, 6);
    assert.ok(Math.abs(clashes[2]!.clearanceDistanceM - 0.03) < 1e-6);

    const diags = clashesToDiagnostics(clashes);
    assert.deepEqual(
      diags.map((d) => d.code),
      ["IFC5002", "IFC5002", "IFC5003"],
    );
  });

  it("supports ignorePairs and detects enclosure clashes via narrow phase", () => {
    const outer = createBoxMesh(10, "IFCSLAB", "OuterSlab", [0, 0, 0], [10, 10, 1]);
    const inner = createBoxMesh(11, "IFCPIPESEGMENT", "EmbeddedPipe", [2, 2, 0.2], [4, 2.2, 0.4]);

    const clashes = detectIfcClashes([outer, inner]);
    assert.equal(clashes.length, 1, "Strict enclosure inside mesh should still detect hard clash");

    const ignored = detectIfcClashes([outer, inner], { ignorePairs: [[11, 10]] });
    assert.equal(ignored.length, 0);
  });
});
