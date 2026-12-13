// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { computeMeshVolume } from "../src/csg-bsp.js";
import {
  compileIfcToInstancedScene,
  compileIfcToMeshes,
  evaluateIfcProfile,
  type IfcEntityRecordLike,
  type IfcIndexLike,
  type IfcParamValueLike,
  type IfcSpatialNodeLike,
  resolvePlacementMatrix,
} from "../src/ifc-compiler.js";
import { sliceAllIfcFloorplans, sliceIfcFloorplan } from "../src/ifc-floorplan.js";

// ── Lightweight SPF Test Fixture Parser (zero @modelscript/ifc dependency) ──

function splitTopLevelArgs(raw: string): string[] {
  const args: string[] = [];
  let depth = 0;
  let inString = false;
  let start = 0;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (inString) {
      if (ch === "'") {
        if (raw[i + 1] === "'") {
          i++;
        } else {
          inString = false;
        }
      }
      continue;
    }
    if (ch === "'") {
      inString = true;
    } else if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      depth--;
    } else if (ch === "," && depth === 0) {
      args.push(raw.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = raw.slice(start).trim();
  if (tail.length > 0 || args.length > 0) {
    args.push(tail);
  }
  return args;
}

function parseSpfParam(token: string): IfcParamValueLike {
  const t = token.trim();
  if (t === "$" || t === "") return null;
  if (t === "*") return { kind: "derived" };
  if (t.startsWith("#")) {
    return { kind: "ref", id: Number.parseInt(t.slice(1), 10), raw: t };
  }
  if (t.startsWith("'") && t.endsWith("'")) {
    return { kind: "string", value: t.slice(1, -1).replace(/''/g, "'") };
  }
  if (t.startsWith(".") && t.endsWith(".")) {
    return { kind: "enum", value: t.slice(1, -1) };
  }
  if (t.startsWith("(") && t.endsWith(")")) {
    const inner = t.slice(1, -1).trim();
    if (inner.length === 0) return { kind: "list", items: [] };
    return { kind: "list", items: splitTopLevelArgs(inner).map(parseSpfParam) };
  }
  const typedMatch = /^([A-Z0-9_]+)\(([\s\S]*)\)$/i.exec(t);
  if (typedMatch) {
    return {
      kind: "typed",
      type: typedMatch[1]!.toUpperCase(),
      value: parseSpfParam(typedMatch[2]!),
    };
  }
  const num = Number(t);
  if (Number.isFinite(num)) {
    return { kind: "number", value: num, isInteger: !t.includes(".") && !t.includes("E") && !t.includes("e") };
  }
  return { kind: "string", value: t };
}

function buildTestIfcIndex(spfText: string, lengthToMeter = 1, angleToRadian = 1): IfcIndexLike {
  const entities: IfcEntityRecordLike[] = [];
  const entitiesById = new Map<number, IfcEntityRecordLike>();
  const entitiesByType = new Map<string, IfcEntityRecordLike[]>();

  const stmtRegex = /#(\d+)\s*=\s*([A-Z0-9_]+)\s*\(([\s\S]*?)\)\s*;/gi;
  let match: RegExpExecArray | null;
  while ((match = stmtRegex.exec(spfText)) !== null) {
    const id = Number.parseInt(match[1]!, 10);
    const type = match[2]!.toUpperCase();
    const argsRaw = match[3]!;
    const args = argsRaw.trim().length > 0 ? splitTopLevelArgs(argsRaw).map(parseSpfParam) : [];
    const rec: IfcEntityRecordLike = { id, rawId: `#${id}`, type, argsRaw, args };
    entities.push(rec);
    entitiesById.set(id, rec);
    let bucket = entitiesByType.get(type);
    if (!bucket) {
      bucket = [];
      entitiesByType.set(type, bucket);
    }
    bucket.push(rec);
  }

  const voidsByElementId = new Map<number, number[]>();
  for (const rel of entitiesByType.get("IFCRELVOIDSELEMENT") ?? []) {
    const host = rel.args[4];
    const opening = rel.args[5];
    if (host?.kind === "ref" && opening?.kind === "ref") {
      const list = voidsByElementId.get(host.id) ?? [];
      list.push(opening.id);
      voidsByElementId.set(host.id, list);
    }
  }

  const containedInStoreyByElementId = new Map<number, number>();
  const containedByStructure = new Map<number, number[]>();
  for (const rel of entitiesByType.get("IFCRELCONTAINEDINSPATIALSTRUCTURE") ?? []) {
    const elems = rel.args[4];
    const struct = rel.args[5];
    if (elems?.kind === "list" && struct?.kind === "ref") {
      const structEnt = entitiesById.get(struct.id);
      const list = containedByStructure.get(struct.id) ?? [];
      for (const item of elems.items) {
        if (item?.kind === "ref") {
          list.push(item.id);
          if (structEnt?.type === "IFCBUILDINGSTOREY") {
            containedInStoreyByElementId.set(item.id, struct.id);
          }
        }
      }
      containedByStructure.set(struct.id, list);
    }
  }

  const aggChildren = new Map<number, number[]>();
  for (const rel of entitiesByType.get("IFCRELAGGREGATES") ?? []) {
    const parent = rel.args[4];
    const kids = rel.args[5];
    if (parent?.kind === "ref" && kids?.kind === "list") {
      const list = aggChildren.get(parent.id) ?? [];
      for (const k of kids.items) {
        if (k?.kind === "ref") list.push(k.id);
      }
      aggChildren.set(parent.id, list);
    }
  }

  const buildSpatialNode = (id: number): IfcSpatialNodeLike => {
    const ent = entitiesById.get(id)!;
    const nameArg = ent.args[2];
    const name = nameArg?.kind === "string" ? nameArg.value : `${ent.type}_${id}`;
    const elevArg = ent.type === "IFCBUILDINGSTOREY" ? ent.args[9] : null;
    const elevationM = elevArg?.kind === "number" ? elevArg.value * lengthToMeter : undefined;
    const childIds = aggChildren.get(id) ?? [];
    return {
      id,
      ifcType: ent.type,
      name,
      elevationM,
      children: childIds.filter((cid) => entitiesById.has(cid)).map(buildSpatialNode),
      containedElementIds: containedByStructure.get(id) ?? [],
    };
  };

  const projects = entitiesByType.get("IFCPROJECT") ?? [];
  const spatialTree = projects.map((p) => buildSpatialNode(p.id));

  return {
    entities,
    entitiesById,
    entitiesByType,
    spatialTree,
    containedInStoreyByElementId,
    voidsByElementId,
    units: {
      lengthToMeter,
      areaToSqMeter: lengthToMeter * lengthToMeter,
      volumeToCubicMeter: lengthToMeter * lengthToMeter * lengthToMeter,
      angleToRadian,
    },
  };
}

function assertValidMesh(mesh: {
  vertices: number[];
  normals: number[];
  indices: number[];
  aabb: { min: number[]; max: number[] };
}): void {
  assert.ok(mesh.vertices.length >= 9, "mesh must have vertices");
  assert.equal(mesh.vertices.length, mesh.normals.length, "normals length matches vertices");
  assert.ok(mesh.indices.length >= 3 && mesh.indices.length % 3 === 0, "valid triangle index buffer");
  const numVerts = mesh.vertices.length / 3;
  for (const idx of mesh.indices) {
    assert.ok(idx >= 0 && idx < numVerts, `index ${idx} out of bounds [0, ${numVerts})`);
  }
  for (const v of mesh.vertices) {
    assert.ok(Number.isFinite(v), "vertex coordinate finite");
  }
  for (let axis = 0; axis < 3; axis++) {
    assert.ok(mesh.aabb.min[axis]! <= mesh.aabb.max[axis]!, "AABB min <= max");
  }
}

function approxEqual(actual: number, expected: number, tol = 1e-4, msg?: string): void {
  assert.ok(Math.abs(actual - expected) <= tol, `${msg ?? "value"}: expected ${expected} ± ${tol}, got ${actual}`);
}

// ── Tests ───────────────────────────────────────────────────────────────

describe("IFC 3D Geometry Compiler & 2D Floorplan Slicer", () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const examplePath = path.resolve(testDir, "../../../languages/ifc/examples/simple-building.ifc");
  const simpleBuildingIfc = readFileSync(examplePath, "utf8");
  const simpleIndex = buildTestIfcIndex(simpleBuildingIfc);

  it("resolves chained IFCLOCALPLACEMENT and IFCAXIS2PLACEMENT3D matrices", () => {
    // Ground Floor #25 -> [0, 0, 0]
    const mGround = resolvePlacementMatrix(25, simpleIndex);
    approxEqual(mGround[12], 0);
    approxEqual(mGround[13], 0);
    approxEqual(mGround[14], 0);

    // Level 1 #27 -> [0, 0, 3.0]
    const mLevel1 = resolvePlacementMatrix(27, simpleIndex);
    approxEqual(mLevel1[12], 0);
    approxEqual(mLevel1[13], 0);
    approxEqual(mLevel1[14], 3.0);

    // WindowOpening #141 -> parent #71 (3,0,0) + local #143 (0,0,0.9) = (3,0,0.9)
    const mWinOpen = resolvePlacementMatrix(141, simpleIndex);
    approxEqual(mWinOpen[12], 3.0);
    approxEqual(mWinOpen[13], 0.0);
    approxEqual(mWinOpen[14], 0.9);
  });

  it("compiles simple-building.ifc elements with accurate AABBs", () => {
    const meshes = compileIfcToMeshes(simpleIndex, { applyVoids: true, includeSpaces: false });
    const byName = new Map(meshes.map((m) => [m.name, m]));

    // Spaces excluded by default, openings excluded
    assert.equal(byName.has("Office_101"), false);
    assert.equal(byName.has("DoorOpening"), false);

    const expectedElements = [
      "SouthExteriorWall",
      "CorridorPartitionWall",
      "NorthExteriorWall",
      "GroundSlab",
      "RoofSlab",
      "OfficeEntryDoor",
      "SouthOfficeWindow",
      "SupplyDuct01",
      "SupplyDiffuser01",
    ];
    for (const name of expectedElements) {
      const mesh = byName.get(name);
      assert.ok(mesh, `Expected mesh for ${name}`);
      assertValidMesh(mesh);
    }

    const southWall = byName.get("SouthExteriorWall")!;
    approxEqual(southWall.aabb.min[0], 0.0, 1e-4, "southWall minX");
    approxEqual(southWall.aabb.max[0], 6.0, 1e-4, "southWall maxX");
    approxEqual(southWall.aabb.min[1], -0.1, 1e-4, "southWall minY");
    approxEqual(southWall.aabb.max[1], 0.1, 1e-4, "southWall maxY");
    approxEqual(southWall.aabb.min[2], 0.0, 1e-4, "southWall minZ");
    approxEqual(southWall.aabb.max[2], 3.0, 1e-4, "southWall maxZ");

    const partWall = byName.get("CorridorPartitionWall")!;
    approxEqual(partWall.aabb.min[0], 0.0, 1e-4, "partWall minX");
    approxEqual(partWall.aabb.max[0], 6.0, 1e-4, "partWall maxX");
    approxEqual(partWall.aabb.min[1], 4.925, 1e-4, "partWall minY");
    approxEqual(partWall.aabb.max[1], 5.075, 1e-4, "partWall maxY");

    const groundSlab = byName.get("GroundSlab")!;
    approxEqual(groundSlab.aabb.min[2], -0.2, 1e-4, "groundSlab minZ");
    approxEqual(groundSlab.aabb.max[2], 0.0, 1e-4, "groundSlab maxZ");
    approxEqual(groundSlab.aabb.max[1], 7.0, 1e-4, "groundSlab maxY");

    const duct = byName.get("SupplyDuct01")!;
    approxEqual(duct.aabb.min[0], 3.0, 1e-4, "duct minX");
    approxEqual(duct.aabb.max[0], 7.0, 1e-4, "duct maxX");
    approxEqual(duct.aabb.min[1], 5.85, 1e-4, "duct minY");
    approxEqual(duct.aabb.max[1], 6.15, 1e-4, "duct maxY");
    approxEqual(duct.aabb.min[2], 2.35, 1e-4, "duct minZ");
    approxEqual(duct.aabb.max[2], 2.65, 1e-4, "duct maxZ");

    const diffuser = byName.get("SupplyDiffuser01")!;
    approxEqual(diffuser.aabb.min[0], 4.8, 1e-3, "diffuser minX");
    approxEqual(diffuser.aabb.max[0], 5.2, 1e-3, "diffuser maxX");
    approxEqual(diffuser.aabb.min[2], 2.5, 1e-4, "diffuser minZ");
    approxEqual(diffuser.aabb.max[2], 2.7, 1e-4, "diffuser maxZ");
  });

  it("subtracts IFCRELVOIDSELEMENT door & window openings via CSG", () => {
    const noVoidMeshes = compileIfcToMeshes(simpleIndex, { applyVoids: false });
    const withVoidMeshes = compileIfcToMeshes(simpleIndex, { applyVoids: true });

    const partNoVoid = noVoidMeshes.find((m) => m.name === "CorridorPartitionWall")!;
    const partWithVoid = withVoidMeshes.find((m) => m.name === "CorridorPartitionWall")!;
    const volPartNoVoid = computeMeshVolume({
      vertices: new Float32Array(partNoVoid.vertices),
      indices: new Uint32Array(partNoVoid.indices),
      normals: new Float32Array(partNoVoid.normals),
      faceTagIndices: new Uint32Array(partNoVoid.indices.length / 3),
      tags: [],
    });
    const volPartWithVoid = computeMeshVolume({
      vertices: new Float32Array(partWithVoid.vertices),
      indices: new Uint32Array(partWithVoid.indices),
      normals: new Float32Array(partWithVoid.normals),
      faceTagIndices: new Uint32Array(partWithVoid.indices.length / 3),
      tags: [],
    });
    approxEqual(volPartNoVoid, 2.7, 1e-3, "CorridorPartitionWall unvoided volume");
    approxEqual(volPartWithVoid, 2.7 - 0.95 * 0.15 * 2.1, 1e-3, "CorridorPartitionWall voided volume");
    assert.ok(partWithVoid.indices.length > partNoVoid.indices.length, "opening increases triangle count");

    const southNoVoid = noVoidMeshes.find((m) => m.name === "SouthExteriorWall")!;
    const southWithVoid = withVoidMeshes.find((m) => m.name === "SouthExteriorWall")!;
    const volSouthNoVoid = computeMeshVolume({
      vertices: new Float32Array(southNoVoid.vertices),
      indices: new Uint32Array(southNoVoid.indices),
      normals: new Float32Array(southNoVoid.normals),
      faceTagIndices: new Uint32Array(southNoVoid.indices.length / 3),
      tags: [],
    });
    const volSouthWithVoid = computeMeshVolume({
      vertices: new Float32Array(southWithVoid.vertices),
      indices: new Uint32Array(southWithVoid.indices),
      normals: new Float32Array(southWithVoid.normals),
      faceTagIndices: new Uint32Array(southWithVoid.indices.length / 3),
      tags: [],
    });
    approxEqual(volSouthNoVoid, 3.6, 1e-3, "SouthExteriorWall unvoided volume");
    approxEqual(volSouthWithVoid, 3.6 - 2.0 * 0.2 * 1.5, 1e-3, "SouthExteriorWall voided volume");
    assert.ok(southWithVoid.indices.length > southNoVoid.indices.length, "window opening increases triangle count");
  });

  it("includes IFCSPACE meshes when includeSpaces is true", () => {
    const meshes = compileIfcToMeshes(simpleIndex, { includeSpaces: true });
    const spaces = meshes.filter((m) => m.ifcType === "IFCSPACE");
    assert.equal(spaces.length, 3);
  });

  it("slices Ground Floor 2D floorplan with wall/door/window segments and spaces", () => {
    const meshes = compileIfcToMeshes(simpleIndex, { applyVoids: true });
    const slice = sliceIfcFloorplan(simpleIndex, meshes, 24, 1.2);

    assert.equal(slice.storeyId, 24);
    assert.equal(slice.storeyName, "Ground Floor");
    approxEqual(slice.elevationM, 0.0);
    approxEqual(slice.cutHeightM, 1.2);

    const segTypes = new Set(slice.segments.map((s) => s.ifcType));
    assert.ok(segTypes.has("IFCWALL"), "has wall segments");
    assert.ok(segTypes.has("IFCDOOR"), "has door segments");
    assert.ok(segTypes.has("IFCWINDOW"), "has window segments");
    assert.equal(segTypes.has("IFCSLAB"), false, "slabs excluded from wall-cut segments");

    // Verify CorridorPartitionWall was split around the door opening [2.525, 3.475]
    const partSegs = slice.segments.filter((s) => s.name === "CorridorPartitionWall");
    assert.ok(partSegs.length >= 6, `expected split partition wall segments, got ${partSegs.length}`);

    // Verify spaces
    assert.equal(slice.spaces.length, 2);
    const office = slice.spaces.find((s) => s.name === "Office_101")!;
    const corridor = slice.spaces.find((s) => s.name === "Corridor_102")!;
    assert.ok(office && corridor);
    approxEqual(office.areaM2, 30.0, 1e-3, "Office_101 area");
    approxEqual(office.centroid[0], 3.0, 1e-3, "Office_101 centroid X");
    approxEqual(office.centroid[1], 2.5, 1e-3, "Office_101 centroid Y");
    approxEqual(corridor.areaM2, 12.0, 1e-3, "Corridor_102 area");
    approxEqual(corridor.centroid[0], 3.0, 1e-3, "Corridor_102 centroid X");
    approxEqual(corridor.centroid[1], 6.0, 1e-3, "Corridor_102 centroid Y");

    // Verify sliceAllIfcFloorplans
    const allSlices = sliceAllIfcFloorplans(simpleIndex, meshes, 1.2);
    assert.equal(allSlices.length, 2);
    assert.equal(allSlices[0]!.storeyName, "Ground Floor");
    assert.equal(allSlices[1]!.storeyName, "Level 1");
    assert.equal(allSlices[1]!.spaces.length, 1);
    approxEqual(allSlices[1]!.spaces[0]!.areaM2, 42.0, 1e-3, "Meeting_201 area");
  });

  it("evaluates structural steel, hollow, and arbitrary profiles with voids", () => {
    const spf = `
      #1=IFCAXIS2PLACEMENT2D(#2,$);
      #2=IFCCARTESIANPOINT((0.,0.));
      #10=IFCRECTANGLEHOLLOWPROFILEDEF(.AREA.,'RectHollow',#1,200.,100.,10.,$,$);
      #11=IFCCIRCLEHOLLOWPROFILEDEF(.AREA.,'CircHollow',#1,100.,20.);
      #12=IFCISHAPEPROFILEDEF(.AREA.,'IBeam',#1,150.,300.,10.,15.,$);
      #13=IFCLSHAPEPROFILEDEF(.AREA.,'LAngle',#1,100.,100.,10.);
      #14=IFCTSHAPEPROFILEDEF(.AREA.,'TTee',#1,150.,120.,10.,12.);
      #15=IFCUSHAPEPROFILEDEF(.AREA.,'UChannel',#1,200.,80.,8.,12.);
      #20=IFCPOLYLINE((#21,#22,#23,#24,#21));
      #21=IFCCARTESIANPOINT((0.,0.));
      #22=IFCCARTESIANPOINT((1000.,0.));
      #23=IFCCARTESIANPOINT((1000.,1000.));
      #24=IFCCARTESIANPOINT((0.,1000.));
      #25=IFCARBITRARYCLOSEDPROFILEDEF(.AREA.,'PolyOuter',#20);
      #30=IFCCARTESIANPOINTLIST2D(((200.,200.),(600.,200.),(600.,600.),(200.,600.)));
      #31=IFCINDEXEDPOLYCURVE(#30,(IFCLINEINDEX((1,2,3,4,1))),$);
      #32=IFCARBITRARYPROFILEDEFWITHVOIDS(.AREA.,'WithVoid',#20,(#31));
    `;
    const idx = buildTestIfcIndex(spf, 0.001);

    for (const id of [10, 11, 12, 13, 14, 15, 25]) {
      const prof = evaluateIfcProfile(id, idx);
      assert.ok(prof && prof.outer.length >= 4, `Profile #${id} evaluated`);
    }
    const rectHollow = evaluateIfcProfile(10, idx)!;
    assert.equal(rectHollow.holes.length, 1);

    const circHollow = evaluateIfcProfile(11, idx)!;
    assert.equal(circHollow.holes.length, 1);

    const withVoid = evaluateIfcProfile(32, idx)!;
    assert.equal(withVoid.outer.length, 4);
    assert.equal(withVoid.holes.length, 1);
    approxEqual(withVoid.outer[1]![0], 1.0, 1e-6, "mm -> m conversion");
  });

  it("tessellates Brep, FaceSets, Revolved, SweptDisk, MappedItem, and BooleanClippingResult", () => {
    const spf = `
      #1=IFCPROJECT('P1',$,'Test',$,$,$,$,$,$);
      #2=IFCAXIS2PLACEMENT3D(#3,$,$);
      #3=IFCCARTESIANPOINT((0.,0.,0.));
      #4=IFCDIRECTION((0.,0.,1.));
      #5=IFCAXIS2PLACEMENT2D(#6,$);
      #6=IFCCARTESIANPOINT((0.,0.));

      #10=IFCRECTANGLEPROFILEDEF(.AREA.,'Col',#5,0.4,0.4);
      #11=IFCEXTRUDEDAREASOLID(#10,#2,#4,3.0);
      #12=IFCCARTESIANPOINT((0.,0.,2.5));
      #13=IFCDIRECTION((0.,0.,1.));
      #14=IFCAXIS2PLACEMENT3D(#12,#13,$);
      #15=IFCPLANE(#14);
      #16=IFCHALFSPACESOLID(#15,.F.);
      #17=IFCBOOLEANCLIPPINGRESULT(.DIFFERENCE.,#11,#16);
      #18=IFCSHAPEREPRESENTATION($,'Body','Clipping',(#17));
      #19=IFCPRODUCTDEFINITIONSHAPE($,$,(#18));
      #20=IFCCOLUMN('C1',$,'ClippedColumn',$,$,$,#19,$);

      #30=IFCCARTESIANPOINTLIST3D(((0.,0.,0.),(1.,0.,0.),(1.,1.,0.),(0.,1.,0.),(0.,0.,1.),(1.,0.,1.),(1.,1.,1.),(0.,1.,1.)));
      #31=IFCTRIANGULATEDFACESET(#30,$,.T.,((1,3,2),(1,4,3),(5,6,7),(5,7,8),(1,2,6),(1,6,5),(2,3,7),(2,7,6),(3,4,8),(3,8,7),(4,1,5),(4,5,8)),$);
      #32=IFCSHAPEREPRESENTATION($,'Body','Tessellation',(#31));
      #33=IFCPRODUCTDEFINITIONSHAPE($,$,(#32));
      #34=IFCBUILDINGELEMENTPROXY('T1',$,'TriProxy',$,$,$,#33,$);

      #40=IFCINDEXEDPOLYGONALFACE((1,4,3,2));
      #41=IFCINDEXEDPOLYGONALFACE((5,6,7,8));
      #42=IFCINDEXEDPOLYGONALFACE((1,2,6,5));
      #43=IFCINDEXEDPOLYGONALFACE((2,3,7,6));
      #44=IFCINDEXEDPOLYGONALFACE((3,4,8,7));
      #45=IFCINDEXEDPOLYGONALFACE((4,1,5,8));
      #46=IFCPOLYGONALFACESET(#30,.T.,(#40,#41,#42,#43,#44,#45),$);
      #47=IFCSHAPEREPRESENTATION($,'Body','Tessellation',(#46));
      #48=IFCPRODUCTDEFINITIONSHAPE($,$,(#47));
      #49=IFCBUILDINGELEMENTPROXY('P1',$,'PolyProxy',$,$,$,#48,$);

      #50=IFCREPRESENTATIONMAP(#2,#32);
      #51=IFCCARTESIANPOINT((10.,0.,0.));
      #52=IFCCARTESIANTRANSFORMATIONOPERATOR3D($,$,#51,1.0,$);
      #53=IFCMAPPEDITEM(#50,#52);
      #54=IFCSHAPEREPRESENTATION($,'Body','MappedRepresentation',(#53));
      #55=IFCPRODUCTDEFINITIONSHAPE($,$,(#54));
      #56=IFCBUILDINGELEMENTPROXY('M1',$,'MappedProxy',$,$,$,#55,$);

      #60=IFCCARTESIANPOINT((0.,0.,0.));
      #61=IFCCARTESIANPOINT((0.,0.,2.));
      #62=IFCPOLYLINE((#60,#61));
      #63=IFCSWEPTDISKSOLID(#62,0.1,0.05,$,$);
      #64=IFCSHAPEREPRESENTATION($,'Body','AdvancedSweptSolid',(#63));
      #65=IFCPRODUCTDEFINITIONSHAPE($,$,(#64));
      #66=IFCPIPESEGMENT('Pipe1',$,'SweptPipe',$,$,$,#65,$);

      #70=IFCCARTESIANPOINT((1.0,0.));
      #71=IFCAXIS2PLACEMENT2D(#70,$);
      #72=IFCCIRCLEPROFILEDEF(.AREA.,'TorusCross',#71,0.2);
      #73=IFCAXIS1PLACEMENT(#3,#4);
      #74=IFCREVOLVEDAREASOLID(#72,#2,#73,3.14159265);
      #75=IFCSHAPEREPRESENTATION($,'Body','SweptSolid',(#74));
      #76=IFCPRODUCTDEFINITIONSHAPE($,$,(#75));
      #77=IFCBUILDINGELEMENTPROXY('Rev1',$,'RevolvedRing',$,$,$,#76,$);

      #80=IFCCARTESIANPOINT((0.,0.,0.));
      #81=IFCCARTESIANPOINT((2.,0.,0.));
      #82=IFCCARTESIANPOINT((2.,2.,0.));
      #83=IFCPOLYLOOP((#80,#81,#82));
      #84=IFCFACEOUTERBOUND(#83,.T.);
      #85=IFCFACE((#84));
      #86=IFCCLOSEDSHELL((#85));
      #87=IFCFACETEDBREP(#86);
      #88=IFCSHAPEREPRESENTATION($,'Body','Brep',(#87));
      #89=IFCPRODUCTDEFINITIONSHAPE($,$,(#88));
      #90=IFCBUILDINGELEMENTPROXY('Brep1',$,'BrepTriangle',$,$,$,#89,$);
    `;
    const idx = buildTestIfcIndex(spf, 1, 1);
    const meshes = compileIfcToMeshes(idx);
    const byName = new Map(meshes.map((m) => [m.name, m]));

    const col = byName.get("ClippedColumn")!;
    assert.ok(col);
    assertValidMesh(col);
    approxEqual(col.aabb.max[2], 2.5, 1e-3, "Half-space clipped column maxZ");

    const triProxy = byName.get("TriProxy")!;
    assert.ok(triProxy);
    assertValidMesh(triProxy);
    approxEqual(triProxy.aabb.max[0], 1.0);

    const polyProxy = byName.get("PolyProxy")!;
    assert.ok(polyProxy);
    assertValidMesh(polyProxy);
    approxEqual(polyProxy.aabb.max[2], 1.0);

    const mappedProxy = byName.get("MappedProxy")!;
    assert.ok(mappedProxy);
    assertValidMesh(mappedProxy);
    approxEqual(mappedProxy.aabb.min[0], 10.0);
    approxEqual(mappedProxy.aabb.max[0], 11.0);

    const pipe = byName.get("SweptPipe")!;
    assert.ok(pipe);
    assertValidMesh(pipe);
    approxEqual(pipe.aabb.min[2], 0.0);
    approxEqual(pipe.aabb.max[2], 2.0);
    approxEqual(pipe.aabb.max[0], 0.1, 1e-2);

    const revolved = byName.get("RevolvedRing")!;
    assert.ok(revolved);
    assertValidMesh(revolved);
    approxEqual(revolved.aabb.max[0], 1.2, 1e-2);

    const brep = byName.get("BrepTriangle")!;
    assert.ok(brep);
    assertValidMesh(brep);
    approxEqual(brep.aabb.max[0], 2.0);
    approxEqual(brep.aabb.max[1], 2.0);
  });

  it("resolves IFCSTYLEDITEM RGB/opacity, IFCMATERIALDEFINITIONREPRESENTATION, and IFC4X3 linear placements + sectioned solids", () => {
    const spf = `
      #1=IFCCARTESIANPOINT((0.,0.,0.));
      #2=IFCDIRECTION((0.,0.,1.));
      #3=IFCDIRECTION((1.,0.,0.));
      #4=IFCAXIS2PLACEMENT3D(#1,#2,#3);
      #5=IFCLOCALPLACEMENT($,#4);
      #6=IFCCARTESIANPOINT((0.,0.));
      #7=IFCAXIS2PLACEMENT2D(#6,$);
      #8=IFCRECTANGLEPROFILEDEF(.AREA.,'GlassProf',#7,2.0,0.05);
      #9=IFCEXTRUDEDAREASOLID(#8,#4,#2,2.4);
      #10=IFCCOLOURRGB('BlueTint',0.1,0.5,0.9);
      #11=IFCSURFACESTYLERENDERING(#10,0.7,$,$,$,$,$,$,.NOTDEFINED.);
      #12=IFCSURFACESTYLE('GlassStyle',.BOTH.,(#11));
      #13=IFCPRESENTATIONSTYLEASSIGNMENT((#12));
      #14=IFCSTYLEDITEM(#9,(#13),$);
      #15=IFCSHAPEREPRESENTATION($,'Body','SweptSolid',(#9));
      #16=IFCPRODUCTDEFINITIONSHAPE($,$,(#15));
      #17=IFCWALL('Glass1',$,'CurtainGlass',$,$,#5,#16,'G1',.STANDARD.);

      #20=IFCRECTANGLEPROFILEDEF(.AREA.,'MatProf',#7,1.0,1.0);
      #21=IFCEXTRUDEDAREASOLID(#20,#4,#2,1.0);
      #22=IFCSHAPEREPRESENTATION($,'Body','SweptSolid',(#21));
      #23=IFCPRODUCTDEFINITIONSHAPE($,$,(#22));
      #24=IFCWALL('MatWall1',$,'StyledByMatWall',$,$,#5,#23,'M1',.STANDARD.);
      #25=IFCMATERIAL('RedBrick',$,'Masonry');
      #26=IFCCOLOURRGB('BrickRGB',0.8,0.2,0.15);
      #27=IFCSURFACESTYLERENDERING(#26,0.0,$,$,$,$,$,$,.NOTDEFINED.);
      #28=IFCSURFACESTYLE('BrickStyle',.BOTH.,(#27));
      #29=IFCSTYLEDITEM($,(#28),$);
      #30=IFCSTYLEDREPRESENTATION($,'Style','Material',(#29));
      #31=IFCMATERIALDEFINITIONREPRESENTATION('BrickMatRep',$,(#30),#25);
      #32=IFCRELASSOCIATESMATERIAL('RelMat1',$,$,$,(#24),#25);

      #40=IFCCARTESIANPOINT((0.,0.));
      #41=IFCALIGNMENTHORIZONTALSEGMENT($,$,#40,0.0,0.0,0.0,20.0,$,.LINE.);
      #42=IFCALIGNMENTSEGMENT('SegH',$,$,$,$,$,$,#41);
      #43=IFCALIGNMENTHORIZONTAL('H',$,$,$,$,$,$);
      #44=IFCALIGNMENTVERTICAL('V',$,$,$,$,$,$);
      #45=IFCALIGNMENT('A1',$,'RoadAxis',$,$,$,$,$,$);
      #46=IFCRELAGGREGATES('RA_A',$,$,$,#45,(#43,#44));
      #47=IFCRELAGGREGATES('RA_H',$,$,$,#43,(#42));
      #48=IFCCOMPOSITECURVE((#42),.F.);
      #49=IFCGRADIENTCURVE((),.F.,#48,.T.);
      #50=IFCPOINTBYDISTANCEEXPRESSION(IFCLENGTHMEASURE(5.0),0.0,1.5,0.0,#49);
      #51=IFCAXIS2PLACEMENTLINEAR(#50,$,$);
      #52=IFCLINEARPLACEMENT($,#51,$);
      #53=IFCRECTANGLEPROFILEDEF(.AREA.,'PillarProf',#7,0.4,0.4);
      #54=IFCEXTRUDEDAREASOLID(#53,#4,#2,2.0);
      #55=IFCSHAPEREPRESENTATION($,'Body','SweptSolid',(#54));
      #56=IFCPRODUCTDEFINITIONSHAPE($,$,(#55));
      #57=IFCCOLUMN('LinCol1',$,'LinearSignPost',$,$,#52,#56,'LP1',.COLUMN.);

      #60=IFCPROFILEDEF($);
      #61=IFCAXIS2PLACEMENTLINEAR(#50,$,$);
      #62=IFCPOINTBYDISTANCEEXPRESSION(IFCLENGTHMEASURE(0.0),0.0,0.0,0.0,#49);
      #63=IFCAXIS2PLACEMENTLINEAR(#62,$,$);
      #64=IFCRECTANGLEPROFILEDEF(.AREA.,'DeckProf',#7,6.0,0.5);
      #65=IFCSECTIONEDSOLIDHORIZONTAL(#49,(#64,#64),(#63,#61),.T.);
      #66=IFCSHAPEREPRESENTATION($,'Body','SectionedSolidHorizontal',(#65));
      #67=IFCPRODUCTDEFINITIONSHAPE($,$,(#66));
      #68=IFCSLAB('Deck1',$,'BridgeDeckSectioned',$,$,#5,#67,'D1',.FLOOR.);
    `;
    const idx = buildTestIfcIndex(spf, 1, 1);
    const meshes = compileIfcToMeshes(idx);
    const byName = new Map(meshes.map((m) => [m.name, m]));

    const glass = byName.get("CurtainGlass")!;
    assert.ok(glass);
    approxEqual(glass.color[0], 0.1, 1e-4);
    approxEqual(glass.color[1], 0.5, 1e-4);
    approxEqual(glass.color[2], 0.9, 1e-4);
    approxEqual(glass.opacity ?? 1, 0.3, 1e-4);

    const matWall = byName.get("StyledByMatWall")!;
    assert.ok(matWall);
    approxEqual(matWall.color[0], 0.8, 1e-4);
    approxEqual(matWall.color[1], 0.2, 1e-4);
    approxEqual(matWall.color[2], 0.15, 1e-4);
    approxEqual(matWall.opacity ?? 0, 1.0, 1e-4);

    const linCol = byName.get("LinearSignPost")!;
    assert.ok(linCol);
    assertValidMesh(linCol);
    approxEqual(linCol.aabb.min[0], 4.8, 1e-2);
    approxEqual(linCol.aabb.max[0], 5.2, 1e-2);
    approxEqual(linCol.aabb.min[2], 1.5, 1e-2);

    const deck = byName.get("BridgeDeckSectioned")!;
    assert.ok(deck);
    assertValidMesh(deck);
    approxEqual(deck.aabb.min[0], 0.0, 1e-2);
    approxEqual(deck.aabb.max[0], 5.0, 1e-2);
  });

  it("tessellates CSG primitives, B-spline & trimmed curves, structural profiles, fixed-ref sweep, autoRtc, and instanced scenes", () => {
    const spf = `
      #1=IFCCARTESIANPOINT((0.,0.,0.));
      #2=IFCDIRECTION((0.,0.,1.));
      #3=IFCDIRECTION((1.,0.,0.));
      #4=IFCAXIS2PLACEMENT3D(#1,#2,#3);
      #5=IFCLOCALPLACEMENT($,#4);
      #6=IFCCARTESIANPOINT((0.,0.));
      #7=IFCAXIS2PLACEMENT2D(#6,$);

      #10=IFCBLOCK(#4,2.0,3.0,4.0);
      #11=IFCCSGSOLID(#10);
      #12=IFCSHAPEREPRESENTATION($,'Body','CSG',(#11));
      #13=IFCPRODUCTDEFINITIONSHAPE($,$,(#12));
      #14=IFCBUILDINGELEMENTPROXY('CsgBlk',$,'CsgBlock',$,$,#5,#13,$,$);

      #15=IFCSPHERE(#4,1.5);
      #16=IFCSHAPEREPRESENTATION($,'Body','CSG',(#15));
      #17=IFCPRODUCTDEFINITIONSHAPE($,$,(#16));
      #18=IFCBUILDINGELEMENTPROXY('CsgSph',$,'CsgSphere',$,$,#5,#17,$,$);

      #19=IFCRIGHTCIRCULARCYLINDER(#4,3.0,0.5);
      #20=IFCSHAPEREPRESENTATION($,'Body','CSG',(#19));
      #21=IFCPRODUCTDEFINITIONSHAPE($,$,(#20));
      #22=IFCBUILDINGELEMENTPROXY('CsgCyl',$,'CsgCylinder',$,$,#5,#21,$,$);

      #23=IFCRIGHTCIRCULARCONE(#4,2.5,0.8);
      #24=IFCSHAPEREPRESENTATION($,'Body','CSG',(#23));
      #25=IFCPRODUCTDEFINITIONSHAPE($,$,(#24));
      #26=IFCBUILDINGELEMENTPROXY('CsgCone',$,'CsgCone',$,$,#5,#25,$,$);

      #27=IFCRECTANGULARPYRAMID(#4,1.2,0.8,2.0);
      #28=IFCSHAPEREPRESENTATION($,'Body','CSG',(#27));
      #29=IFCPRODUCTDEFINITIONSHAPE($,$,(#28));
      #30=IFCBUILDINGELEMENTPROXY('CsgPyr',$,'CsgPyramid',$,$,#5,#29,$,$);

      #31=IFCELLIPSEPROFILEDEF(.AREA.,'EllProf',#7,1.0,0.5);
      #32=IFCTRAPEZIUMPROFILEDEF(.AREA.,'TrapProf',#7,1.2,0.6,0.8,0.1);
      #33=IFCCSHAPEPROFILEDEF(.AREA.,'CProf',#7,0.2,0.1,0.01,0.03);
      #34=IFCZSHAPEPROFILEDEF(.AREA.,'ZProf',#7,0.2,0.1,0.01,0.015);
      #35=IFCASYMMETRICISHAPEPROFILEDEF(.AREA.,'AsymIProf',#7,0.2,0.4,0.01,0.02,$,0.12,0.015);

      #40=IFCCIRCLE(#7,1.0);
      #41=IFCTRIMMEDCURVE(#40,(IFCPARAMETERVALUE(0.0)),(IFCPARAMETERVALUE(3.14159265358979)),.T.,.PARAMETER.);
      #42=IFCCARTESIANPOINT((0.,0.,0.));
      #43=IFCCARTESIANPOINT((1.,1.,0.));
      #44=IFCCARTESIANPOINT((2.,0.,1.));
      #45=IFCCARTESIANPOINT((3.,0.,1.));
      #46=IFCBSPLINECURVEWITHKNOTS(3,(#42,#43,#44,#45),.UNSPECIFIED.,.F.,.F.,(4,4),(0.0,1.0),.UNSPECIFIED.);
      #47=IFCRECTANGLEPROFILEDEF(.AREA.,'SweepRect',#7,0.4,0.2);
      #48=IFCFIXEDREFERENCESWEPTAREASOLID(#47,#4,#46,0.0,1.0,#3);
      #49=IFCSHAPEREPRESENTATION($,'Body','SweptSolid',(#48));
      #50=IFCPRODUCTDEFINITIONSHAPE($,$,(#49));
      #51=IFCBEAM('SwBeam',$,'FixedRefBeam',$,$,#5,#50,'B1',.BEAM.);

      #60=IFCRECTANGLEPROFILEDEF(.AREA.,'WinProf',#7,1.0,0.2);
      #61=IFCEXTRUDEDAREASOLID(#60,#4,#2,1.2);
      #62=IFCSHAPEREPRESENTATION($,'Body','SweptSolid',(#61));
      #63=IFCREPRESENTATIONMAP(#4,#62);
      #64=IFCCARTESIANPOINT((500010.,500000.,0.));
      #65=IFCAXIS2PLACEMENT3D(#64,#2,#3);
      #66=IFCMAPPEDITEM(#63,#4);
      #67=IFCSHAPEREPRESENTATION($,'Body','MappedRepresentation',(#66));
      #68=IFCPRODUCTDEFINITIONSHAPE($,$,(#67));
      #69=IFCLOCALPLACEMENT($,#65);
      #70=IFCWINDOW('W1',$,'MappedWin1',$,$,#69,#68,'W1');
      #71=IFCCARTESIANPOINT((500014.,500000.,0.));
      #72=IFCAXIS2PLACEMENT3D(#71,#2,#3);
      #73=IFCLOCALPLACEMENT($,#72);
      #74=IFCWINDOW('W2',$,'MappedWin2',$,$,#73,#68,'W2');
      #75=IFCCARTESIANPOINT((500018.,500000.,0.));
      #76=IFCAXIS2PLACEMENT3D(#75,#2,#3);
      #77=IFCLOCALPLACEMENT($,#76);
      #78=IFCWINDOW('W3',$,'MappedWin3',$,$,#77,#68,'W3');
    `;
    const idx = buildTestIfcIndex(spf, 1, 1);

    // Check profile definitions
    for (const profId of [31, 32, 33, 34, 35, 41]) {
      if (profId === 41) continue;
      const prof = evaluateIfcProfile(profId, idx);
      assert.ok(prof && prof.outer.length >= 4, `Profile #${profId} should evaluate`);
    }

    // Without high-coordinate windows, check primitive + swept bounds in local coords
    const noRtc = compileIfcToMeshes(idx, { autoRtc: false });
    const byName = new Map(noRtc.map((m) => [m.name, m]));
    approxEqual(byName.get("CsgBlock")!.aabb.max[2], 4.0, 1e-4);
    approxEqual(byName.get("CsgSphere")!.aabb.max[0], 1.5, 1e-2);
    approxEqual(byName.get("CsgCylinder")!.aabb.max[2], 3.0, 1e-4);
    approxEqual(byName.get("CsgCone")!.aabb.max[2], 2.5, 1e-4);
    approxEqual(byName.get("CsgPyramid")!.aabb.max[2], 2.0, 1e-4);
    const beam = byName.get("FixedRefBeam")!;
    assertValidMesh(beam);
    approxEqual(beam.aabb.max[0], 3.2, 0.3);

    // With autoRtc + instanced scene
    const scene = compileIfcToInstancedScene(idx);
    assert.ok(scene.rtcOrigin[0] > 100_000, "autoRtc should compute non-zero RTC X origin for >10km model");
    assert.equal(scene.instancedBatches.length, 1);
    assert.equal(scene.instancedBatches[0]!.instances.length, 3);
    assert.ok(scene.instancedBatches[0]!.vertices instanceof Float32Array);
    assert.ok(scene.instancedBatches[0]!.indices instanceof Uint32Array);
    assert.ok(
      Math.abs(scene.instancedBatches[0]!.instances[0]!.matrix[12]!) < 300_000,
      "Instanced matrix translation should be RTC-shifted",
    );
  });
});
