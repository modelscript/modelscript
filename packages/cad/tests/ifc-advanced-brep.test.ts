// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  type AdvancedBrepMeshBuffers,
  evaluateBSplineBasis,
  evaluateNurbsSurfacePoint,
  type NurbsSurfaceData,
  tessellateIfcAdvancedBrep,
} from "../src/ifc-advanced-brep.js";
import type { IfcEntityRecordLike, IfcIndexLike, IfcParamValueLike } from "../src/ifc-compiler.js";

// ── Lightweight SPF Test Parser (zero @modelscript/ifc dependency) ──────

function splitTopLevelArgs(raw: string): string[] {
  const args: string[] = [];
  let depth = 0;
  let inString = false;
  let start = 0;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (inString) {
      if (ch === "'") {
        if (raw[i + 1] === "'") i++;
        else inString = false;
      }
      continue;
    }
    if (ch === "'") inString = true;
    else if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (ch === "," && depth === 0) {
      args.push(raw.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = raw.slice(start).trim();
  if (tail.length > 0 || args.length > 0) args.push(tail);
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
  if (!Number.isNaN(num)) {
    return {
      kind: "number",
      value: num,
      isInteger: !t.includes(".") && !t.includes("E") && !t.includes("e"),
    };
  }
  return { kind: "string", value: t };
}

function buildTestIndex(spfText: string, lengthToMeter = 1, angleToRadian = 1): IfcIndexLike {
  const entities: IfcEntityRecordLike[] = [];
  const entitiesById = new Map<number, IfcEntityRecordLike>();
  const entitiesByType = new Map<string, IfcEntityRecordLike[]>();

  const stmtRegex = /#(\d+)\s*=\s*([A-Z0-9_]+)\(([\s\S]*?)\)\s*;/gi;
  let m: RegExpExecArray | null;
  while ((m = stmtRegex.exec(spfText)) !== null) {
    const id = Number.parseInt(m[1]!, 10);
    const type = m[2]!.toUpperCase();
    const args = splitTopLevelArgs(m[3]!).map(parseSpfParam);
    const rec: IfcEntityRecordLike = { id, rawId: `#${id}`, type, argsRaw: m[3]!, args };
    entities.push(rec);
    entitiesById.set(id, rec);
    let list = entitiesByType.get(type);
    if (!list) {
      list = [];
      entitiesByType.set(type, list);
    }
    list.push(rec);
  }

  return {
    entities,
    entitiesById,
    entitiesByType,
    spatialTree: [],
    containedInStoreyByElementId: new Map(),
    voidsByElementId: new Map(),
    units: {
      lengthToMeter,
      areaToSqMeter: lengthToMeter * lengthToMeter,
      volumeToCubicMeter: lengthToMeter * lengthToMeter * lengthToMeter,
      angleToRadian,
    },
  };
}

// ── Mesh Verification Helpers ───────────────────────────────────────────

function computeMeshAabb(mesh: AdvancedBrepMeshBuffers): {
  min: [number, number, number];
  max: [number, number, number];
} {
  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity;
  let maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity;
  for (let i = 0; i < mesh.vertices.length; i += 3) {
    const x = mesh.vertices[i]!;
    const y = mesh.vertices[i + 1]!;
    const z = mesh.vertices[i + 2]!;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  return { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] };
}

function assertValidMesh(mesh: AdvancedBrepMeshBuffers | null): AdvancedBrepMeshBuffers {
  assert.ok(mesh !== null, "Expected non-null tessellation mesh");
  assert.ok(mesh.vertices.length >= 9, "Expected at least one triangle's vertices");
  assert.equal(mesh.vertices.length % 3, 0, "Vertices array length must be a multiple of 3");
  assert.equal(mesh.normals.length, mesh.vertices.length, "Normals length must match vertices length");
  assert.ok(mesh.indices.length >= 3, "Expected non-empty triangle indices");
  assert.equal(mesh.indices.length % 3, 0, "Indices length must be a multiple of 3");

  const vertCount = mesh.vertices.length / 3;
  for (let i = 0; i < mesh.indices.length; i++) {
    const idx = mesh.indices[i]!;
    assert.ok(Number.isInteger(idx) && idx >= 0 && idx < vertCount, `Index ${idx} out of bounds`);
  }

  for (let i = 0; i < mesh.normals.length; i += 3) {
    const nx = mesh.normals[i]!;
    const ny = mesh.normals[i + 1]!;
    const nz = mesh.normals[i + 2]!;
    const len = Math.hypot(nx, ny, nz);
    assert.ok(Math.abs(len - 1) < 1e-5, `Expected unit normal, got length ${len}`);
  }

  return mesh;
}

// ── Tests ───────────────────────────────────────────────────────────────

describe("IfcAdvancedBrep & NURBS / Analytic Surface Tessellator", () => {
  it("evaluates Cox-de Boor B-spline basis functions with partition of unity", () => {
    const knots = [0, 0, 0, 0, 0.5, 1, 1, 1, 1];
    const degree = 3;
    const nControlPoints = knots.length - degree - 1; // 5 basis functions

    for (const u of [0, 0.1, 0.25, 0.5, 0.75, 0.9, 1]) {
      let sum = 0;
      for (let i = 0; i < nControlPoints; i++) {
        const val = evaluateBSplineBasis(i, degree, u, knots);
        assert.ok(val >= -1e-12 && val <= 1 + 1e-12, `Basis N_${i},${degree}(${u})=${val} out of [0,1]`);
        sum += val;
      }
      assert.ok(Math.abs(sum - 1) < 1e-12, `Partition of unity failed at u=${u}: sum=${sum}`);
    }

    assert.equal(evaluateBSplineBasis(0, degree, 0, knots), 1);
    assert.equal(evaluateBSplineBasis(nControlPoints - 1, degree, 1, knots), 1);
    assert.equal(evaluateBSplineBasis(0, degree, -0.1, knots), 0);
    assert.equal(evaluateBSplineBasis(0, degree, 1.1, knots), 0);
  });

  it("evaluates rational NURBS quarter-cylinder surface with exact radius", () => {
    const r = 2.5;
    const wMid = Math.SQRT1_2;
    const surface: NurbsSurfaceData = {
      uDegree: 2,
      vDegree: 1,
      controlPoints: [
        [
          [r, 0, 0],
          [r, 0, 5],
        ],
        [
          [r, r, 0],
          [r, r, 5],
        ],
        [
          [0, r, 0],
          [0, r, 5],
        ],
      ],
      uKnots: [0, 0, 0, 1, 1, 1],
      vKnots: [0, 0, 1, 1],
      weights: [
        [1, 1],
        [wMid, wMid],
        [1, 1],
      ],
    };

    for (const u of [0, 0.2, 0.5, 0.8, 1]) {
      for (const v of [0, 0.5, 1]) {
        const pt = evaluateNurbsSurfacePoint(u, v, surface);
        const rad = Math.hypot(pt[0], pt[1]);
        assert.ok(Math.abs(rad - r) < 1e-12, `Expected exact radius ${r}, got ${rad}`);
        assert.ok(Math.abs(pt[2] - 5 * v) < 1e-12, `Expected z=${5 * v}, got ${pt[2]}`);
      }
    }
  });

  it("tessellates a rational NURBS freeform roof/shell inside IFCADVANCEDBREP", () => {
    const spf = `
      #1=IFCCARTESIANPOINT((0.,0.,0.));
      #2=IFCCARTESIANPOINT((5000.,0.,1500.));
      #3=IFCCARTESIANPOINT((10000.,0.,0.));
      #4=IFCCARTESIANPOINT((0.,4000.,2000.));
      #5=IFCCARTESIANPOINT((5000.,4000.,4500.));
      #6=IFCCARTESIANPOINT((10000.,4000.,2000.));
      #7=IFCCARTESIANPOINT((0.,8000.,0.));
      #8=IFCCARTESIANPOINT((5000.,8000.,1500.));
      #9=IFCCARTESIANPOINT((10000.,8000.,0.));
      #10=IFCRATIONALBSPLINESURFACEWITHKNOTS(2,2,((#1,#2,#3),(#4,#5,#6),(#7,#8,#9)),.UNSPECIFIED.,.F.,.F.,.F.,(3,3),(3,3),(0.,1.),(0.,1.),.PIECEWISE_BEZIER_KNOTS.,((1.,0.8,1.),(1.,2.5,1.),(1.,0.8,1.)));
      #11=IFCADVANCEDFACE((),#10,.T.);
      #12=IFCCLOSEDSHELL((#11));
      #13=IFCADVANCEDBREP(#12);
    `;
    // Millimeters to meters (lengthToMeter = 0.001)
    const index = buildTestIndex(spf, 0.001);
    const mesh = assertValidMesh(tessellateIfcAdvancedBrep(13, index, { uSegments: 16, vSegments: 16 }));

    assert.equal(mesh.indices.length, 16 * 16 * 2 * 3);
    const aabb = computeMeshAabb(mesh);
    assert.ok(Math.abs(aabb.min[0] - 0) < 1e-6);
    assert.ok(Math.abs(aabb.max[0] - 10) < 1e-6);
    assert.ok(Math.abs(aabb.min[1] - 0) < 1e-6);
    assert.ok(Math.abs(aabb.max[1] - 8) < 1e-6);
    assert.ok(Math.abs(aabb.min[2] - 0) < 1e-6);
    // Peak height is inside [2.0m, 4.5m] due to convex hull / rational weights
    assert.ok(aabb.max[2] > 2.2 && aabb.max[2] <= 4.5 + 1e-6, `Unexpected roof peak z=${aabb.max[2]}`);
  });

  it("tessellates a non-rational IFCBSPLINESURFACEWITHKNOTS hyperbolic paraboloid shell", () => {
    const spf = `
      #1=IFCCARTESIANPOINT((0.,0.,0.));
      #2=IFCCARTESIANPOINT((4.,0.,2.));
      #3=IFCCARTESIANPOINT((0.,4.,2.));
      #4=IFCCARTESIANPOINT((4.,4.,0.));
      #5=IFCBSPLINESURFACEWITHKNOTS(1,1,((#1,#2),(#3,#4)),.UNSPECIFIED.,.F.,.F.,.F.,(2,2),(2,2),(0.,1.),(0.,1.),.UNIFORM_KNOTS.);
      #6=IFCADVANCEDFACE((),#5,.T.);
      #7=IFCCLOSEDSHELL((#6));
      #8=IFCADVANCEDBREP(#7);
    `;
    const index = buildTestIndex(spf);
    const mesh = assertValidMesh(tessellateIfcAdvancedBrep(8, index, { uSegments: 8, vSegments: 8 }));
    assert.equal(mesh.indices.length, 8 * 8 * 2 * 3);
    const aabb = computeMeshAabb(mesh);
    assert.ok(Math.abs(aabb.min[0] - 0) < 1e-6);
    assert.ok(Math.abs(aabb.max[0] - 4) < 1e-6);
    assert.ok(Math.abs(aabb.min[1] - 0) < 1e-6);
    assert.ok(Math.abs(aabb.max[1] - 4) < 1e-6);
    assert.ok(Math.abs(aabb.min[2] - 0) < 1e-6);
    assert.ok(Math.abs(aabb.max[2] - 2) < 1e-6);
  });

  it("tessellates IFCCYLINDRICALSURFACE with Z bounds from IFCFACEOUTERBOUND and supports voids", () => {
    const spf = `
      #1=IFCCARTESIANPOINT((1.,2.,0.));
      #2=IFCDIRECTION((0.,0.,1.));
      #3=IFCDIRECTION((1.,0.,0.));
      #4=IFCAXIS2PLACEMENT3D(#1,#2,#3);
      #5=IFCCYLINDRICALSURFACE(#4,2.0);
      #6=IFCCARTESIANPOINT((1.,2.,3.0));
      #7=IFCAXIS2PLACEMENT3D(#6,#2,#3);
      #8=IFCCIRCLE(#4,2.0);
      #9=IFCCIRCLE(#7,2.0);
      #10=IFCCARTESIANPOINT((3.,2.,0.));
      #11=IFCCARTESIANPOINT((3.,2.,3.0));
      #12=IFCVERTEXPOINT(#10);
      #13=IFCVERTEXPOINT(#11);
      #14=IFCEDGECURVE(#12,#12,#8,.T.);
      #15=IFCEDGECURVE(#13,#13,#9,.T.);
      #16=IFCORIENTEDEDGE(*,*,#14,.T.);
      #17=IFCORIENTEDEDGE(*,*,#15,.T.);
      #18=IFCEDGELOOP((#16));
      #19=IFCEDGELOOP((#17));
      #20=IFCFACEOUTERBOUND(#19,.T.);
      #21=IFCFACEBOUND(#18,.F.);
      #22=IFCADVANCEDFACE((#20,#21),#5,.T.);
      #23=IFCPLANE(#4);
      #24=IFCPLANE(#7);
      #25=IFCFACEOUTERBOUND(#18,.F.);
      #26=IFCADVANCEDFACE((#25),#23,.F.);
      #27=IFCADVANCEDFACE((#20),#24,.T.);
      #28=IFCCLOSEDSHELL((#22,#26,#27));
      #29=IFCADVANCEDBREP(#28);

      /* Inner cylindrical void of radius 0.5, z in [0.5, 2.5] */
      #30=IFCCARTESIANPOINT((1.,2.,0.5));
      #31=IFCCARTESIANPOINT((1.,2.,2.5));
      #32=IFCAXIS2PLACEMENT3D(#30,#2,#3);
      #33=IFCAXIS2PLACEMENT3D(#31,#2,#3);
      #34=IFCCYLINDRICALSURFACE(#32,0.5);
      #35=IFCCIRCLE(#32,0.5);
      #36=IFCCIRCLE(#33,0.5);
      #37=IFCCARTESIANPOINT((1.5,2.,0.5));
      #38=IFCCARTESIANPOINT((1.5,2.,2.5));
      #39=IFCVERTEXPOINT(#37);
      #40=IFCVERTEXPOINT(#38);
      #41=IFCEDGECURVE(#39,#39,#35,.T.);
      #42=IFCEDGECURVE(#40,#40,#36,.T.);
      #43=IFCORIENTEDEDGE(*,*,#41,.T.);
      #44=IFCORIENTEDEDGE(*,*,#42,.T.);
      #45=IFCEDGELOOP((#43));
      #46=IFCEDGELOOP((#44));
      #47=IFCFACEOUTERBOUND(#46,.T.);
      #48=IFCFACEBOUND(#45,.F.);
      #49=IFCADVANCEDFACE((#47,#48),#34,.T.);
      #50=IFCCLOSEDSHELL((#49));
      #51=IFCADVANCEDBREPWITHVOIDS(#28,(#50));
    `;
    const index = buildTestIndex(spf);
    const mesh = assertValidMesh(tessellateIfcAdvancedBrep(29, index, { uSegments: 32, curveSegments: 32 }));

    const aabb = computeMeshAabb(mesh);
    assert.ok(Math.abs(aabb.min[0] - -1.0) < 1e-4);
    assert.ok(Math.abs(aabb.max[0] - 3.0) < 1e-4);
    assert.ok(Math.abs(aabb.min[1] - 0.0) < 1e-4);
    assert.ok(Math.abs(aabb.max[1] - 4.0) < 1e-4);
    assert.ok(Math.abs(aabb.min[2] - 0.0) < 1e-4);
    assert.ok(Math.abs(aabb.max[2] - 3.0) < 1e-4);

    // Also verify partial 90-degree cylindrical arc face and void brep
    const brepWithVoids = assertValidMesh(tessellateIfcAdvancedBrep(51, index, { uSegments: 24 }));
    assert.ok(brepWithVoids.indices.length > mesh.indices.length);
  });

  it("tessellates a partial 90-degree cylindrical arc surface accurately", () => {
    const spf = `
      #1=IFCCARTESIANPOINT((0.,0.,0.));
      #2=IFCDIRECTION((0.,0.,1.));
      #3=IFCDIRECTION((1.,0.,0.));
      #4=IFCAXIS2PLACEMENT3D(#1,#2,#3);
      #5=IFCCYLINDRICALSURFACE(#4,3.0);
      #6=IFCCARTESIANPOINT((0.,0.,2.5));
      #7=IFCAXIS2PLACEMENT3D(#6,#2,#3);
      #8=IFCCIRCLE(#4,3.0);
      #9=IFCCIRCLE(#7,3.0);
      #10=IFCVERTEXPOINT(#11);
      #11=IFCCARTESIANPOINT((3.,0.,0.));
      #12=IFCCARTESIANPOINT((0.,3.,0.));
      #13=IFCCARTESIANPOINT((0.,3.,2.5));
      #14=IFCCARTESIANPOINT((3.,0.,2.5));
      #15=IFCVERTEXPOINT(#12);
      #16=IFCVERTEXPOINT(#13);
      #17=IFCVERTEXPOINT(#14);
      #18=IFCEDGECURVE(#10,#15,#8,.T.);
      #19=IFCEDGECURVE(#15,#16,$,.T.);
      #20=IFCEDGECURVE(#16,#17,#9,.F.);
      #21=IFCEDGECURVE(#17,#10,$,.T.);
      #22=IFCORIENTEDEDGE(*,*,#18,.T.);
      #23=IFCORIENTEDEDGE(*,*,#19,.T.);
      #24=IFCORIENTEDEDGE(*,*,#20,.T.);
      #25=IFCORIENTEDEDGE(*,*,#21,.T.);
      #26=IFCEDGELOOP((#22,#23,#24,#25));
      #27=IFCFACEOUTERBOUND(#26,.T.);
      #28=IFCADVANCEDFACE((#27),#5,.T.);
      #29=IFCOPENSHELL((#28));
    `;
    const index = buildTestIndex(spf);
    const mesh = assertValidMesh(tessellateIfcAdvancedBrep(29, index, { uSegments: 32 }));
    const aabb = computeMeshAabb(mesh);
    assert.ok(Math.abs(aabb.min[0] - 0) < 1e-4);
    assert.ok(Math.abs(aabb.max[0] - 3) < 1e-4);
    assert.ok(Math.abs(aabb.min[1] - 0) < 1e-4);
    assert.ok(Math.abs(aabb.max[1] - 3) < 1e-4);
    assert.ok(Math.abs(aabb.min[2] - 0) < 1e-4);
    assert.ok(Math.abs(aabb.max[2] - 2.5) < 1e-4);
  });

  it("tessellates IFCSPHERICALSURFACE (full sphere and upper hemisphere dome)", () => {
    const spf = `
      #1=IFCCARTESIANPOINT((2.,-1.,4.));
      #2=IFCDIRECTION((0.,0.,1.));
      #3=IFCDIRECTION((1.,0.,0.));
      #4=IFCAXIS2PLACEMENT3D(#1,#2,#3);
      #5=IFCSPHERICALSURFACE(#4,2.5);
      #6=IFCADVANCEDFACE((),#5,.T.);
      #7=IFCCLOSEDSHELL((#6));
      #8=IFCADVANCEDBREP(#7);

      /* Upper hemisphere bounded by equator circle */
      #9=IFCCIRCLE(#4,2.5);
      #10=IFCCARTESIANPOINT((4.5,-1.,4.));
      #11=IFCVERTEXPOINT(#10);
      #12=IFCEDGECURVE(#11,#11,#9,.T.);
      #13=IFCORIENTEDEDGE(*,*,#12,.T.);
      #14=IFCEDGELOOP((#13));
      #15=IFCFACEOUTERBOUND(#14,.T.);
      #16=IFCADVANCEDFACE((#15),#5,.T.);
      #17=IFCOPENSHELL((#16));
    `;
    const index = buildTestIndex(spf);

    const sphereMesh = assertValidMesh(tessellateIfcAdvancedBrep(8, index, { uSegments: 24, vSegments: 16 }));
    const sAabb = computeMeshAabb(sphereMesh);
    assert.ok(Math.abs(sAabb.min[0] - -0.5) < 1e-4);
    assert.ok(Math.abs(sAabb.max[0] - 4.5) < 1e-4);
    assert.ok(Math.abs(sAabb.min[1] - -3.5) < 1e-4);
    assert.ok(Math.abs(sAabb.max[1] - 1.5) < 1e-4);
    assert.ok(Math.abs(sAabb.min[2] - 1.5) < 1e-4);
    assert.ok(Math.abs(sAabb.max[2] - 6.5) < 1e-4);

    // Every vertex on sphere lies at distance R = 2.5 from (2, -1, 4)
    for (let i = 0; i < sphereMesh.vertices.length; i += 3) {
      const dx = sphereMesh.vertices[i]! - 2;
      const dy = sphereMesh.vertices[i + 1]! - -1;
      const dz = sphereMesh.vertices[i + 2]! - 4;
      assert.ok(Math.abs(Math.hypot(dx, dy, dz) - 2.5) < 1e-6);
      // Outward normal matches normalized radial vector
      const dot =
        (dx / 2.5) * sphereMesh.normals[i]! +
        (dy / 2.5) * sphereMesh.normals[i + 1]! +
        (dz / 2.5) * sphereMesh.normals[i + 2]!;
      assert.ok(dot > 0.9999);
    }

    const domeMesh = assertValidMesh(tessellateIfcAdvancedBrep(17, index, { uSegments: 24, vSegments: 16 }));
    const dAabb = computeMeshAabb(domeMesh);
    assert.ok(Math.abs(dAabb.min[2] - 4.0) < 1e-4);
    assert.ok(Math.abs(dAabb.max[2] - 6.5) < 1e-4);
  });

  it("tessellates IFCTOROIDALSURFACE with accurate AABB and outward normals", () => {
    const spf = `
      #1=IFCCARTESIANPOINT((1.,-2.,3.));
      #2=IFCDIRECTION((0.,0.,1.));
      #3=IFCDIRECTION((1.,0.,0.));
      #4=IFCAXIS2PLACEMENT3D(#1,#2,#3);
      #5=IFCTOROIDALSURFACE(#4,3.0,0.75);
      #6=IFCADVANCEDFACE((),#5,.T.);
      #7=IFCCLOSEDSHELL((#6));
      #8=IFCADVANCEDBREP(#7);
    `;
    const index = buildTestIndex(spf);
    const mesh = assertValidMesh(tessellateIfcAdvancedBrep(8, index, { uSegments: 32, vSegments: 24 }));
    const aabb = computeMeshAabb(mesh);

    assert.ok(Math.abs(aabb.min[0] - (1 - 3.75)) < 1e-4);
    assert.ok(Math.abs(aabb.max[0] - (1 + 3.75)) < 1e-4);
    assert.ok(Math.abs(aabb.min[1] - (-2 - 3.75)) < 1e-4);
    assert.ok(Math.abs(aabb.max[1] - (-2 + 3.75)) < 1e-4);
    assert.ok(Math.abs(aabb.min[2] - (3 - 0.75)) < 1e-4);
    assert.ok(Math.abs(aabb.max[2] - (3 + 0.75)) < 1e-4);
  });

  it("tessellates planar IFCADVANCEDFACE (IFCPLANE) with edge loop, hole bound, and SameSense", () => {
    const spf = `
      #1=IFCCARTESIANPOINT((0.,0.,2.));
      #2=IFCDIRECTION((0.,0.,1.));
      #3=IFCDIRECTION((1.,0.,0.));
      #4=IFCAXIS2PLACEMENT3D(#1,#2,#3);
      #5=IFCPLANE(#4);

      /* Outer 4x4 square via IFCEDGELOOP */
      #10=IFCCARTESIANPOINT((0.,0.,2.));
      #11=IFCCARTESIANPOINT((4.,0.,2.));
      #12=IFCCARTESIANPOINT((4.,4.,2.));
      #13=IFCCARTESIANPOINT((0.,4.,2.));
      #14=IFCVERTEXPOINT(#10);
      #15=IFCVERTEXPOINT(#11);
      #16=IFCVERTEXPOINT(#12);
      #17=IFCVERTEXPOINT(#13);
      #18=IFCEDGECURVE(#14,#15,$,.T.);
      #19=IFCEDGECURVE(#15,#16,$,.T.);
      #20=IFCEDGECURVE(#16,#17,$,.T.);
      #21=IFCEDGECURVE(#17,#14,$,.T.);
      #22=IFCORIENTEDEDGE(*,*,#18,.T.);
      #23=IFCORIENTEDEDGE(*,*,#19,.T.);
      #24=IFCORIENTEDEDGE(*,*,#20,.T.);
      #25=IFCORIENTEDEDGE(*,*,#21,.T.);
      #26=IFCEDGELOOP((#22,#23,#24,#25));
      #27=IFCFACEOUTERBOUND(#26,.T.);

      /* Inner 2x2 square hole via IFCPOLYLOOP */
      #30=IFCCARTESIANPOINT((1.,1.,2.));
      #31=IFCCARTESIANPOINT((1.,3.,2.));
      #32=IFCCARTESIANPOINT((3.,3.,2.));
      #33=IFCCARTESIANPOINT((3.,1.,2.));
      #34=IFCPOLYLOOP((#30,#31,#32,#33));
      #35=IFCFACEBOUND(#34,.T.);

      #40=IFCADVANCEDFACE((#27,#35),#5,.T.);
      #41=IFCCLOSEDSHELL((#40));
      #42=IFCADVANCEDBREP(#41);

      /* Flipped SameSense = .F. */
      #43=IFCADVANCEDFACE((#27,#35),#5,.F.);
      #44=IFCCLOSEDSHELL((#43));
      #45=IFCADVANCEDBREP(#44);
    `;
    const index = buildTestIndex(spf);

    const meshUp = assertValidMesh(tessellateIfcAdvancedBrep(42, index));
    const aabb = computeMeshAabb(meshUp);
    assert.ok(Math.abs(aabb.min[0] - 0) < 1e-6);
    assert.ok(Math.abs(aabb.max[0] - 4) < 1e-6);
    assert.ok(Math.abs(aabb.min[1] - 0) < 1e-6);
    assert.ok(Math.abs(aabb.max[1] - 4) < 1e-6);
    assert.ok(Math.abs(aabb.min[2] - 2) < 1e-6);
    assert.ok(Math.abs(aabb.max[2] - 2) < 1e-6);

    // Total area of 4x4 square minus 2x2 hole = 16 - 4 = 12 m^2
    let areaUp = 0;
    for (let i = 0; i < meshUp.indices.length; i += 3) {
      const i0 = meshUp.indices[i]! * 3;
      const i1 = meshUp.indices[i + 1]! * 3;
      const i2 = meshUp.indices[i + 2]! * 3;
      const ax = meshUp.vertices[i1]! - meshUp.vertices[i0]!;
      const ay = meshUp.vertices[i1 + 1]! - meshUp.vertices[i0 + 1]!;
      const az = meshUp.vertices[i1 + 2]! - meshUp.vertices[i0 + 2]!;
      const bx = meshUp.vertices[i2]! - meshUp.vertices[i0]!;
      const by = meshUp.vertices[i2 + 1]! - meshUp.vertices[i0 + 1]!;
      const bz = meshUp.vertices[i2 + 2]! - meshUp.vertices[i0 + 2]!;
      areaUp += 0.5 * Math.hypot(ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx);
      assert.ok(meshUp.normals[i0 + 2]! > 0.9999);
    }
    assert.ok(Math.abs(areaUp - 12) < 1e-6, `Expected area 12, got ${areaUp}`);

    const meshDown = assertValidMesh(tessellateIfcAdvancedBrep(45, index));
    for (let i = 2; i < meshDown.normals.length; i += 3) {
      assert.ok(meshDown.normals[i]! < -0.9999);
    }
  });

  it("returns null for missing or unsupported entities", () => {
    const index = buildTestIndex(`#1=IFCCARTESIANPOINT((0.,0.,0.));`);
    assert.equal(tessellateIfcAdvancedBrep(999, index), null);
    assert.equal(tessellateIfcAdvancedBrep(1, index), null);
  });
});
