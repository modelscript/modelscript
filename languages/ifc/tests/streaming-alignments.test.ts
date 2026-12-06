// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { indexIfcDocument } from "../src/indexing.js";
import { StreamingIfcIndexer } from "../src/streaming-indexer.js";
import { compileIfcDocument } from "../src/tessellator.js";

/**
 * Generates a realistic synthetic 3-storey IFC4 document with >= 10,000 entities,
 * including block comments, escaped single quotes, and per-storey wall assemblies
 * (8 entities per wall: Point, DirZ, DirX, Axis2, LocalPlacement, Profile, Extrusion, ShapeRep, ProdShape, Wall = 10 entities/wall).
 */
function buildSyntheticThreeStoreyIfc(wallsPerStorey = 340): {
  text: string;
  storeyIds: [number, number, number];
  expectedEntityCount: number;
  wallIdsByStorey: [number[], number[], number[]];
} {
  const lines: string[] = [
    "ISO-10303-21;",
    "HEADER;",
    "FILE_DESCRIPTION(('ViewDefinition [CoordinationView_V2.0]'),'2;1');",
    "FILE_NAME('mega-tower.ifc','2026-06-01T12:00:00',('Architect'),('ModelScript'),'MS-IFC','ModelScript','');",
    "FILE_SCHEMA(('IFC4'));",
    "ENDSEC;",
    "DATA;",
    "/* Root spatial hierarchy & SI units */",
    "#1=IFCPROJECT('P001',$,'ThreeStoreyTower',$,$,$,$,$,#2);",
    "#2=IFCUNITASSIGNMENT((#3,#4));",
    "#3=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);",
    "#4=IFCSIUNIT(*,.PLANEANGLEUNIT.,$,.RADIAN.);",
    "#5=IFCCARTESIANPOINT((0.,0.,0.));",
    "#6=IFCDIRECTION((0.,0.,1.));",
    "#7=IFCDIRECTION((1.,0.,0.));",
    "#8=IFCAXIS2PLACEMENT3D(#5,#6,#7);",
    "#9=IFCLOCALPLACEMENT($,#8);",
    "#10=IFCSITE('S001',$,'Site',$,$,#9,$,$,.ELEMENT.,$,$,$,$,$);",
    "#11=IFCBUILDING('B001',$,'Tower',$,$,#9,$,$,.ELEMENT.,0.,0.,$);",
    "#12=IFCBUILDINGSTOREY('ST01',$,'Level 1',$,$,#9,$,$,.ELEMENT.,0.0);",
    "#13=IFCBUILDINGSTOREY('ST02',$,'Level 2',$,$,#9,$,$,.ELEMENT.,3.5);",
    "#14=IFCBUILDINGSTOREY('ST03',$,'Level 3',$,$,#9,$,$,.ELEMENT.,7.0);",
    "#15=IFCRELAGGREGATES('RA1',$,$,$,#1,(#10));",
    "#16=IFCRELAGGREGATES('RA2',$,$,$,#10,(#11));",
    "#17=IFCRELAGGREGATES('RA3',$,$,$,#11,(#12,#13,#14));",
  ];

  let nextId = 100;
  let entityCount = 17;
  const storeyIds: [number, number, number] = [12, 13, 14];
  const wallIdsByStorey: [number[], number[], number[]] = [[], [], []];

  for (let sIdx = 0; sIdx < 3; sIdx++) {
    const elev = sIdx * 3.5;
    const storeyId = storeyIds[sIdx]!;
    const storeyWalls: number[] = [];

    for (let w = 0; w < wallsPerStorey; w++) {
      const row = Math.floor(w / 20);
      const col = w % 20;
      const x = col * 5.0;
      const y = row * 4.0;

      const ptId = nextId++;
      const axId = nextId++;
      const lpId = nextId++;
      const profId = nextId++;
      const extPosId = nextId++;
      const extId = nextId++;
      const repId = nextId++;
      const prodShapeId = nextId++;
      const wallId = nextId++;
      const relPropId = nextId++; // 10 entities per wall -> 3 * 340 * 10 = 10,200 entities!

      lines.push(
        `#${ptId}=IFCCARTESIANPOINT((${x.toFixed(2)},${y.toFixed(2)},${elev.toFixed(2)}));`,
        `#${axId}=IFCAXIS2PLACEMENT3D(#${ptId},#6,#7);`,
        `#${lpId}=IFCLOCALPLACEMENT(#9,#${axId});`,
        `#${profId}=IFCRECTANGLEPROFILEDEF(.AREA.,$,$,4.0,0.25);`,
        `#${extPosId}=IFCAXIS2PLACEMENT3D(#5,#6,#7);`,
        `#${extId}=IFCEXTRUDEDAREASOLID(#${profId},#${extPosId},#6,3.0);`,
        `#${repId}=IFCSHAPEREPRESENTATION($,'Body','SweptSolid',(#${extId}));`,
        `#${prodShapeId}=IFCPRODUCTDEFINITIONSHAPE($,$,(#${repId}));`,
        `#${wallId}=IFCWALL('W_${sIdx}_${w}',$,'Wall ''L${sIdx + 1}'' #${w}',$,$,#${lpId},#${prodShapeId},'W${w}',.STANDARD.);`,
        `#${relPropId}=IFCPROPERTYSINGLEVALUE('FireRating',$,IFCLABEL('REI90 /* #999999 */'),$);`,
      );
      entityCount += 10;
      storeyWalls.push(wallId);
    }

    const relContainId = nextId++;
    lines.push(
      `#${relContainId}=IFCRELCONTAINEDINSPATIALSTRUCTURE('RC_${sIdx}',$,$,$,(${storeyWalls.map((id) => `#${id}`).join(",")}),#${storeyId});`,
    );
    entityCount += 1;
    wallIdsByStorey[sIdx] = storeyWalls;
  }

  lines.push("ENDSEC;", "END-ISO-10303-21;");
  return {
    text: lines.join("\n"),
    storeyIds,
    expectedEntityCount: entityCount,
    wallIdsByStorey,
  };
}

describe("StreamingIfcIndexer & Lazy Per-Storey Compilation", () => {
  const fixture = buildSyntheticThreeStoreyIfc(340); // 10,220 entities across 3 storeys

  it("streams >= 10,000 entities across arbitrary mid-entity/mid-string/mid-comment chunk splits", () => {
    const indexer = new StreamingIfcIndexer();

    // Feed with awkward prime chunk sizes (37, 113, 251, 97, 509) to hit every possible split boundary
    const chunkSizes = [37, 113, 251, 97, 509];
    let pos = 0;
    let cIdx = 0;
    while (pos < fixture.text.length) {
      const size = chunkSizes[cIdx % chunkSizes.length]!;
      indexer.feedChunk(fixture.text.slice(pos, pos + size));
      pos += size;
      cIdx++;
    }

    const summary = indexer.finalize();

    assert.ok(summary.entityCount >= 10_000, `Expected >= 10,000 entities, got ${summary.entityCount}`);
    assert.equal(summary.entityCount, fixture.expectedEntityCount);
    assert.equal(summary.schema, "IFC4");
    assert.equal(summary.header.fileName, "mega-tower.ifc");
    assert.equal(summary.header.originatingSystem, "ModelScript");
    assert.equal(summary.entitiesByType.get("IFCWALL")?.length, 3 * 340);
    assert.equal(summary.entitiesByType.get("IFCBUILDINGSTOREY")?.length, 3);

    // Check spatial tree and storey element membership
    assert.equal(summary.spatialTree.length, 1);
    assert.equal(summary.elementIdsByStoreyId.get(fixture.storeyIds[0])?.length, 340);
    assert.equal(summary.elementIdsByStoreyId.get(fixture.storeyIds[1])?.length, 340);
    assert.equal(summary.elementIdsByStoreyId.get(fixture.storeyIds[2])?.length, 340);

    // Verify on-demand getEntity across chunk boundaries & escaped strings
    const sampleWallId = fixture.wallIdsByStorey[1][123]!;
    const ent = indexer.getEntity(sampleWallId);
    assert.ok(ent, "Expected getEntity to return parsed record");
    assert.equal(ent.id, sampleWallId);
    assert.equal(ent.type, "IFCWALL");
    assert.equal(ent.args[2]?.kind, "string");
    if (ent.args[2]?.kind === "string") {
      assert.equal(ent.args[2].value, "Wall 'L2' #123");
    }

    // Verify fake #999999 inside string literal was NOT indexed as an entity
    assert.equal(indexer.getEntity(999999), null);
  });

  it("compiles only the requested storey lazily via compileStoreyLazy(storeyId)", () => {
    const indexer = new StreamingIfcIndexer();
    // Feed in 4KB chunks
    const chunkSize = 4096;
    for (let pos = 0; pos < fixture.text.length; pos += chunkSize) {
      indexer.feedChunk(fixture.text.slice(pos, pos + chunkSize));
    }
    indexer.finalize();

    const storey2Id = fixture.storeyIds[1];
    const lazyMeshes = indexer.compileStoreyLazy(storey2Id);

    assert.equal(lazyMeshes.length, 340, "Expected only the 340 walls of Storey 2");
    for (const m of lazyMeshes) {
      assert.equal(m.storeyId, storey2Id);
      assert.equal(m.ifcType, "IFCWALL");
      assert.ok(m.indices.length > 0);
      assert.ok(
        Math.abs(m.aabb.min[2] - 3.5) < 1e-4 && Math.abs(m.aabb.max[2] - 6.5) < 1e-4,
        `Expected storey 2 elevation [3.5, 6.5], got [${m.aabb.min[2]}, ${m.aabb.max[2]}]`,
      );
    }

    // Cross-check parity with full eager index + compile filtered to storey 2
    const fullIndex = indexIfcDocument(fixture.text);
    const fullStorey2 = compileIfcDocument(fullIndex).filter((m) => m.storeyId === storey2Id);
    assert.equal(lazyMeshes.length, fullStorey2.length);
    assert.deepEqual(lazyMeshes[0]!.aabb, fullStorey2[0]!.aabb);
    assert.equal(lazyMeshes[0]!.vertices.length, fullStorey2[0]!.vertices.length);

    // Unknown storey returns empty array
    assert.deepEqual(indexer.compileStoreyLazy(999_999), []);
  });
});
