// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * 3D Geometry, Compiler, and Public Dataset Rendering Verification Runner
 *
 * Quantitatively verifies:
 *   1. `@modelscript/cad` CSG & Primitives (box, sphere, cylinder, torus,
 *      csgUnion, csgSubtract, csgIntersect, fillet, chamfer)
 *   2. `@modelscript/cad` Compilers & Scene Builders (compileToStep,
 *      compileToUsd/Usdz, evaluateAssemblyClearance, buildRobotAnimationBindings,
 *      ECAD 3D PCB/PCBA, SDF Marching Tetrahedra)
 *   3. Real public 3D models from `.cache/golden-io/` (stl, obj, step, iges,
 *      three-mf, scad, urdf, opensim, fea, cfd, gerber, pdb, iucr-cif, nifti,
 *      opendrive, las)
 *
 * Exports `run3DRenderingSuite` returning `RenderCheckResult[]` with embedded
 * isometric wireframe SVG projections (`svgLight`) for visual gallery inspection.
 *
 * Usage:
 *   npx tsx --tsconfig /dev/null scripts/bench/verify-rendering-3d.ts
 *   npx tsx --tsconfig /dev/null scripts/bench/verify-rendering-3d.ts --filter=cad/box,dataset/stl
 *   npx tsx --tsconfig /dev/null scripts/bench/verify-rendering-3d.ts --json=reports/verify-3d.json --html=reports/verify-3d.html
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";

import {
  AnimationController,
  ManifoldWorker,
  assembly,
  box,
  buildRobotAnimationBindings,
  chamfer,
  compileAssemblyToAp242Step,
  compileAssemblyToStep,
  compileAssemblyToUsd,
  compileAssemblyToUsdz,
  compileToStep,
  compileToUsd,
  compileToUsdz,
  composeTransformMatrix,
  computeMeshVolumeAndArea,
  computeSolidAABB,
  createPolygon,
  csgIntersect,
  csgSubtract,
  csgUnion,
  cylinder,
  evaluateAssemblyClearance,
  extractIsosurfaceMesh,
  fillet,
  intersect,
  parseObjMesh,
  parseStlMesh,
  part,
  quaternionFromEuler,
  // Core CAD imports
  rotate,
  sdfSphere,
  sphere,
  subtract,
  torus,
  translate,
  union,
  verifyAssemblyClearance,
  type CsgPolygon,
  type ManifoldSurfaceMesh,
  type Solid,
} from "@modelscript/cad";
import {
  buildGerber3dScene,
  buildPcb3dScene,
  buildPopulatedPcbaAssembly,
  checkPcbaInterference,
  exportPopulatedPcbaToStep,
  type PCBLayout,
  type PlacedComponent3D,
} from "@modelscript/cad/ecad";
import { parseSu2Config, parseSu2MeshSurface } from "@modelscript/cfd";
import { extractCalculixInpMesh, parseInpDeck } from "@modelscript/fea";
import { lowerGerberToGeometry, parseGerber } from "@modelscript/gerber";
import { evaluateIgesDocument, lowerIgesToCad, parseIges } from "@modelscript/iges";
import { parseIucrCif, solveCrystalStructure } from "@modelscript/iucr-cif";
import { lasToDataset, parseLas } from "@modelscript/las";
import { extractIsoSurfaceMesh, parseNifti } from "@modelscript/nifti";
import {
  computeBoundingBox as computeObjBoundingBox,
  computeMeshMetrics as computeObjMeshMetrics,
  lowerObjToCad,
  parseObj,
} from "@modelscript/obj";
import { parseOpenDrive, sampleRoadTrack } from "@modelscript/opendrive";
import { openSimToUrdf, parseOpenSim, simulateMuscleDynamics } from "@modelscript/opensim";
import { parsePdb, solveProteinBiophysics } from "@modelscript/pdb";
import { compileScadToStep, evaluateScad, parseScadSource } from "@modelscript/scad";
import {
  computeMeshMassProperties,
  extractStepAssembly,
  scanStepEntities,
  tessellateStepWithOcct,
} from "@modelscript/step";
import { analyzeStlTopology, computeStlMassProperties, parseStl, stlToCadSolid } from "@modelscript/stl";
import { extractThreeMfCadComponents, parseThreeMf, verifyMeshTopology } from "@modelscript/three-mf";
import { computeForwardKinematics, parseUrdf, urdfToCadShapes } from "@modelscript/urdf";
import { unzipSync } from "fflate";

export type RenderCheckStatus = "PASS" | "FAIL" | "SKIP" | "ERROR";

export interface RenderCheckResult {
  domain: "3d";
  target: string;
  builder: string;
  source: string;
  status: RenderCheckStatus;
  keyMetric: string;
  notes: string;
  durationMs: number;
  metrics?: Record<string, number | string | boolean>;
  svgLight?: string;
}

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const CACHE_ROOT = path.resolve(REPO_ROOT, ".cache/golden-io");

type Vec3 = readonly [number, number, number];

interface AABB3 {
  min: [number, number, number];
  max: [number, number, number];
  size: [number, number, number];
}

interface WireframeScene {
  /** Packed XYZ vertex array used by triangle indices or edges */
  vertices?: ArrayLike<number>;
  /** Packed triangle index triples referencing `vertices` */
  indices?: ArrayLike<number>;
  /** Optional explicit line segments as vertex index pairs referencing `vertices` */
  edgeIndices?: ArrayLike<number>;
  /** Optional 3D polylines */
  polylines?: ReadonlyArray<ReadonlyArray<Vec3>>;
  /** Optional 3D point cloud coordinates */
  points?: ReadonlyArray<Vec3>;
  /** Optional explicit 3D axis-aligned boxes */
  boxes?: ReadonlyArray<{ min: Vec3; max: Vec3; color?: string }>;
}

// ── Shared Geometry, Matrix, Cache & SVG Helpers ─────────────────────────────

function fmtSci(v: number): string {
  if (!Number.isFinite(v)) return String(v);
  if (v === 0) return "0";
  if (Math.abs(v) < 1e-3 || Math.abs(v) >= 1e5) return v.toExponential(2);
  return v.toFixed(4);
}

function fmtNum(v: number): string {
  return Number(v.toFixed(2)).toString();
}

function computePointsAABB(vertices: ArrayLike<number>, extraPoints?: ReadonlyArray<Vec3>): AABB3 | null {
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  let count = 0;

  for (let i = 0; i + 2 < vertices.length; i += 3) {
    const x = vertices[i]!;
    const y = vertices[i + 1]!;
    const z = vertices[i + 2]!;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      return null;
    }
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
    count++;
  }

  if (extraPoints) {
    for (const [x, y, z] of extraPoints) {
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
        return null;
      }
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (z < minZ) minZ = z;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
      if (z > maxZ) maxZ = z;
      count++;
    }
  }

  if (count === 0) return null;
  return {
    min: [minX, minY, minZ],
    max: [maxX, maxY, maxZ],
    size: [maxX - minX, maxY - minY, maxZ - minZ],
  };
}

function isNonCollapsed3DAABB(aabb: AABB3 | null, allowPlanarZ = false): boolean {
  if (!aabb) return false;
  const allFinite = aabb.min.every(Number.isFinite) && aabb.max.every(Number.isFinite);
  if (!allFinite) return false;
  const dx = aabb.size[0];
  const dy = aabb.size[1];
  const dz = aabb.size[2];
  if (allowPlanarZ) {
    return (
      (dx > 1e-9 && dy > 1e-9 && dz >= 0) || (dx > 1e-9 && dz > 1e-9 && dy >= 0) || (dy > 1e-9 && dz > 1e-9 && dx >= 0)
    );
  }
  return dx > 1e-9 && dy > 1e-9 && dz > 1e-9;
}

interface MeshValidationStats {
  valid: boolean;
  reason?: string;
  vertexCount: number;
  triangleCount: number;
  finiteVertices: boolean;
  finiteNormals: boolean;
  indicesInBounds: boolean;
  signedVolume: number;
  surfaceArea: number;
  outwardNormalRatio: number;
  aabb: AABB3 | null;
}

function validateTriangleMesh(
  vertices: ArrayLike<number>,
  indices: ArrayLike<number>,
  normals?: ArrayLike<number>,
  requireNormals = true,
): MeshValidationStats {
  if (vertices.length === 0 || vertices.length % 3 !== 0) {
    return {
      valid: false,
      reason: `invalid vertex buffer length ${vertices.length}`,
      vertexCount: 0,
      triangleCount: 0,
      finiteVertices: false,
      finiteNormals: false,
      indicesInBounds: false,
      signedVolume: 0,
      surfaceArea: 0,
      outwardNormalRatio: 0,
      aabb: null,
    };
  }
  if (indices.length === 0 || indices.length % 3 !== 0) {
    return {
      valid: false,
      reason: `invalid index buffer length ${indices.length}`,
      vertexCount: vertices.length / 3,
      triangleCount: 0,
      finiteVertices: true,
      finiteNormals: false,
      indicesInBounds: false,
      signedVolume: 0,
      surfaceArea: 0,
      outwardNormalRatio: 0,
      aabb: null,
    };
  }

  const vertexCount = vertices.length / 3;
  const triangleCount = indices.length / 3;

  let finiteVertices = true;
  for (let i = 0; i < vertices.length; i++) {
    if (!Number.isFinite(vertices[i]!)) {
      finiteVertices = false;
      break;
    }
  }

  let finiteNormals = true;
  if (requireNormals) {
    if (!normals || normals.length !== vertices.length) {
      finiteNormals = false;
    } else {
      for (let i = 0; i < normals.length; i++) {
        if (!Number.isFinite(normals[i]!)) {
          finiteNormals = false;
          break;
        }
      }
    }
  } else if (normals && normals.length > 0) {
    for (let i = 0; i < normals.length; i++) {
      if (!Number.isFinite(normals[i]!)) {
        finiteNormals = false;
        break;
      }
    }
  }

  let indicesInBounds = true;
  for (let i = 0; i < indices.length; i++) {
    const idx = indices[i]!;
    if (!Number.isInteger(idx) || idx < 0 || idx >= vertexCount) {
      indicesInBounds = false;
      break;
    }
  }

  const aabb = finiteVertices ? computePointsAABB(vertices) : null;
  if (!finiteVertices || !indicesInBounds || (requireNormals && !finiteNormals)) {
    return {
      valid: false,
      reason: !finiteVertices
        ? "non-finite vertex coordinates"
        : !indicesInBounds
          ? "triangle index out of bounds"
          : "missing or non-finite normals",
      vertexCount,
      triangleCount,
      finiteVertices,
      finiteNormals,
      indicesInBounds,
      signedVolume: 0,
      surfaceArea: 0,
      outwardNormalRatio: 0,
      aabb,
    };
  }

  let signedVol6 = 0;
  let totalArea = 0;
  let outwardCount = 0;
  let nonDegenTris = 0;

  for (let i = 0; i < indices.length; i += 3) {
    const i0 = indices[i]! * 3;
    const i1 = indices[i + 1]! * 3;
    const i2 = indices[i + 2]! * 3;

    const x0 = vertices[i0]!,
      y0 = vertices[i0 + 1]!,
      z0 = vertices[i0 + 2]!;
    const x1 = vertices[i1]!,
      y1 = vertices[i1 + 1]!,
      z1 = vertices[i1 + 2]!;
    const x2 = vertices[i2]!,
      y2 = vertices[i2 + 1]!,
      z2 = vertices[i2 + 2]!;

    signedVol6 += x0 * (y1 * z2 - z1 * y2) + y0 * (z1 * x2 - x1 * z2) + z0 * (x1 * y2 - y1 * x2);

    const ux = x1 - x0,
      uy = y1 - y0,
      uz = z1 - z0;
    const vx = x2 - x0,
      vy = y2 - y0,
      vz = z2 - z0;
    const fx = uy * vz - uz * vy;
    const fy = uz * vx - ux * vz;
    const fz = ux * vy - uy * vx;
    const area2 = Math.hypot(fx, fy, fz);
    totalArea += 0.5 * area2;

    if (area2 > 1e-12 && normals && normals.length === vertices.length) {
      nonDegenTris++;
      const nx = normals[i0]!,
        ny = normals[i0 + 1]!,
        nz = normals[i0 + 2]!;
      const dot = fx * nx + fy * ny + fz * nz;
      if (dot > 0) outwardCount++;
    }
  }

  const outwardNormalRatio = nonDegenTris > 0 ? outwardCount / nonDegenTris : 1;
  return {
    valid: true,
    vertexCount,
    triangleCount,
    finiteVertices,
    finiteNormals,
    indicesInBounds,
    signedVolume: signedVol6 / 6.0,
    surfaceArea: totalArea,
    outwardNormalRatio,
    aabb,
  };
}

function det3x3(m: readonly number[]): number {
  const [a, b, c, d, e, f, g, h, i] = m as [number, number, number, number, number, number, number, number, number];
  return a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
}

function det4x4(m: readonly number[]): number {
  if (m.length < 16) return Number.NaN;
  const m00 = m[0]!,
    m01 = m[1]!,
    m02 = m[2]!,
    m03 = m[3]!;
  const m10 = m[4]!,
    m11 = m[5]!,
    m12 = m[6]!,
    m13 = m[7]!;
  const m20 = m[8]!,
    m21 = m[9]!,
    m22 = m[10]!,
    m23 = m[11]!;
  const m30 = m[12]!,
    m31 = m[13]!,
    m32 = m[14]!,
    m33 = m[15]!;
  return (
    m00 * det3x3([m11, m12, m13, m21, m22, m23, m31, m32, m33]) -
    m01 * det3x3([m10, m12, m13, m20, m22, m23, m30, m32, m33]) +
    m02 * det3x3([m10, m11, m13, m20, m21, m23, m30, m31, m33]) -
    m03 * det3x3([m10, m11, m12, m20, m21, m22, m30, m31, m32])
  );
}

function solidToCsgPolygons(solid: Solid): CsgPolygon[] {
  const mesh = ManifoldWorker.evaluateSolid(solid);
  const polys: CsgPolygon[] = [];
  for (let i = 0; i < mesh.indices.length; i += 3) {
    const i0 = mesh.indices[i]! * 3;
    const i1 = mesh.indices[i + 1]! * 3;
    const i2 = mesh.indices[i + 2]! * 3;
    const poly = createPolygon(
      [
        {
          pos: [mesh.vertices[i0]!, mesh.vertices[i0 + 1]!, mesh.vertices[i0 + 2]!],
          normal: [mesh.normals[i0]!, mesh.normals[i0 + 1]!, mesh.normals[i0 + 2]!],
        },
        {
          pos: [mesh.vertices[i1]!, mesh.vertices[i1 + 1]!, mesh.vertices[i1 + 2]!],
          normal: [mesh.normals[i1]!, mesh.normals[i1 + 1]!, mesh.normals[i1 + 2]!],
        },
        {
          pos: [mesh.vertices[i2]!, mesh.vertices[i2 + 1]!, mesh.vertices[i2 + 2]!],
          normal: [mesh.normals[i2]!, mesh.normals[i2 + 1]!, mesh.normals[i2 + 2]!],
        },
      ],
      0,
    );
    if (poly) polys.push(poly);
  }
  return polys;
}

function csgPolygonsToMesh(polys: readonly CsgPolygon[]): ManifoldSurfaceMesh {
  const vertices: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];
  const faceTags: number[] = [];
  for (const poly of polys) {
    if (poly.vertices.length < 3) continue;
    const base = vertices.length / 3;
    for (const v of poly.vertices) {
      vertices.push(v.pos[0], v.pos[1], v.pos[2]);
      normals.push(v.normal[0], v.normal[1], v.normal[2]);
    }
    for (let k = 1; k + 1 < poly.vertices.length; k++) {
      indices.push(base, base + k, base + k + 1);
      faceTags.push(0);
    }
  }
  return {
    vertices: new Float32Array(vertices),
    normals: new Float32Array(normals),
    indices: new Uint32Array(indices),
    faceTagIndices: new Uint32Array(faceTags),
    tags: [],
  };
}

function mergeTriangleMeshes(meshes: ReadonlyArray<{ vertices: ArrayLike<number>; indices: ArrayLike<number> }>): {
  vertices: number[];
  indices: number[];
} {
  const vertices: number[] = [];
  const indices: number[] = [];
  for (const m of meshes) {
    const base = vertices.length / 3;
    for (let i = 0; i < m.vertices.length; i++) {
      vertices.push(m.vertices[i]!);
    }
    for (let i = 0; i < m.indices.length; i++) {
      indices.push(base + m.indices[i]!);
    }
  }
  return { vertices, indices };
}

function aabbCorners(min: Vec3, max: Vec3): Vec3[] {
  const [x0, y0, z0] = min;
  const [x1, y1, z1] = max;
  return [
    [x0, y0, z0],
    [x1, y0, z0],
    [x1, y1, z0],
    [x0, y1, z0],
    [x0, y0, z1],
    [x1, y0, z1],
    [x1, y1, z1],
    [x0, y1, z1],
  ];
}

const BOX_EDGE_PAIRS: ReadonlyArray<readonly [number, number]> = [
  [0, 1],
  [1, 2],
  [2, 3],
  [3, 0],
  [4, 5],
  [5, 6],
  [6, 7],
  [7, 4],
  [0, 4],
  [1, 5],
  [2, 6],
  [3, 7],
];

/**
 * Projects 3D meshes, wireframes, polylines, AABB boxes, and point clouds into a
 * deterministic isometric wireframe SVG (`240x180`, light theme).
 */
function renderIsometricWireframeSvg(scene: WireframeScene, label?: string, width = 240, height = 180): string {
  const allPts: Vec3[] = [];
  const verts = scene.vertices;
  if (verts) {
    for (let i = 0; i + 2 < verts.length; i += 3) {
      allPts.push([verts[i]!, verts[i + 1]!, verts[i + 2]!]);
    }
  }
  if (scene.polylines) {
    for (const poly of scene.polylines) {
      for (const p of poly) allPts.push(p);
    }
  }
  if (scene.points) {
    for (const p of scene.points) allPts.push(p);
  }
  if (scene.boxes) {
    for (const b of scene.boxes) {
      allPts.push(...aabbCorners(b.min, b.max));
    }
  }

  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity;
  let maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity;
  for (const [x, y, z] of allPts) {
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      throw new Error("Cannot render wireframe SVG from non-finite 3D coordinates");
    }
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }

  if (!Number.isFinite(minX)) {
    throw new Error("Cannot render wireframe SVG from empty 3D scene");
  }

  const cx = 0.5 * (minX + maxX);
  const cy = 0.5 * (minY + maxY);
  const cz = 0.5 * (minZ + maxZ);

  const cosA = Math.SQRT1_2;
  const sinA = Math.SQRT1_2;
  const isoAngle = Math.atan(Math.SQRT1_2);
  const cosB = Math.cos(isoAngle);
  const sinB = Math.sin(isoAngle);

  const projectRaw = (p: Vec3): [number, number] => {
    const dx = p[0] - cx;
    const dy = p[1] - cy;
    const dz = p[2] - cz;
    const u = dx * cosA - dy * sinA;
    const ty = dx * sinA + dy * cosA;
    const v = ty * sinB - dz * cosB;
    return [u, v];
  };

  let uMin = Infinity,
    uMax = -Infinity,
    vMin = Infinity,
    vMax = -Infinity;
  const expand2D = (u: number, v: number): void => {
    if (u < uMin) uMin = u;
    if (u > uMax) uMax = u;
    if (v < vMin) vMin = v;
    if (v > vMax) vMax = v;
  };

  const corners = aabbCorners([minX, minY, minZ], [maxX, maxY, maxZ]);
  for (const c of corners) {
    const [u, v] = projectRaw(c);
    expand2D(u, v);
  }
  // Sample points to ensure projected bounds encompass everything
  const sampleStep = Math.max(1, Math.floor(allPts.length / 1000));
  for (let i = 0; i < allPts.length; i += sampleStep) {
    const [u, v] = projectRaw(allPts[i]!);
    expand2D(u, v);
  }

  const spanU = Math.max(uMax - uMin, 1e-6);
  const spanV = Math.max(vMax - vMin, 1e-6);
  const pad = 18;
  const scale = Math.min((width - 2 * pad) / spanU, (height - 2 * pad) / spanV);
  const midU = 0.5 * (uMin + uMax);
  const midV = 0.5 * (vMin + vMax);

  const toScreen = (p: Vec3): [number, number] => {
    const [u, v] = projectRaw(p);
    return [width * 0.5 + (u - midU) * scale, height * 0.5 + (v - midV) * scale];
  };

  // Deduplicate mesh wireframe edges
  const edges: Array<[number, number]> = [];
  if (verts && scene.edgeIndices && scene.edgeIndices.length >= 2) {
    const seen = new Set<string>();
    for (let i = 0; i + 1 < scene.edgeIndices.length; i += 2) {
      const a = scene.edgeIndices[i]!;
      const b = scene.edgeIndices[i + 1]!;
      const k = a < b ? `${a}:${b}` : `${b}:${a}`;
      if (!seen.has(k)) {
        seen.add(k);
        edges.push([a, b]);
      }
    }
  } else if (verts && scene.indices && scene.indices.length >= 3) {
    const seen = new Set<string>();
    const addEdge = (a: number, b: number): void => {
      const k = a < b ? `${a}:${b}` : `${b}:${a}`;
      if (!seen.has(k)) {
        seen.add(k);
        edges.push([a, b]);
      }
    };
    for (let i = 0; i + 2 < scene.indices.length; i += 3) {
      const a = scene.indices[i]!;
      const b = scene.indices[i + 1]!;
      const c = scene.indices[i + 2]!;
      addEdge(a, b);
      addEdge(b, c);
      addEdge(c, a);
    }
  }

  const parts: string[] = [];
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">`,
  );
  parts.push(
    `<rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="6" fill="#f8fafc" stroke="#cbd5e1"/>`,
  );

  // Overall AABB dashed wireframe
  const aabbScreen = corners.map(toScreen);
  const aabbPath = BOX_EDGE_PAIRS.map(([i, j]) => {
    const p0 = aabbScreen[i]!;
    const p1 = aabbScreen[j]!;
    return `M${fmtNum(p0[0])} ${fmtNum(p0[1])}L${fmtNum(p1[0])} ${fmtNum(p1[1])}`;
  }).join("");
  parts.push(`<path d="${aabbPath}" fill="none" stroke="#94a3b8" stroke-width="0.7" stroke-dasharray="3 2"/>`);

  // Explicit sub-boxes (e.g. URDF links / assemblies / unit cells)
  if (scene.boxes && scene.boxes.length > 0) {
    const boxD: string[] = [];
    for (const b of scene.boxes) {
      const bc = aabbCorners(b.min, b.max).map(toScreen);
      for (const [i, j] of BOX_EDGE_PAIRS) {
        const p0 = bc[i]!;
        const p1 = bc[j]!;
        boxD.push(`M${fmtNum(p0[0])} ${fmtNum(p0[1])}L${fmtNum(p1[0])} ${fmtNum(p1[1])}`);
      }
    }
    parts.push(`<path d="${boxD.join("")}" fill="none" stroke="#0284c7" stroke-width="1" stroke-opacity="0.85"/>`);
  }

  // Mesh wireframe edges (subsampled if > 1600 edges)
  if (verts && edges.length > 0) {
    const maxEdges = 1600;
    const edgeStep = Math.max(1, Math.ceil(edges.length / maxEdges));
    const meshD: string[] = [];
    for (let i = 0; i < edges.length; i += edgeStep) {
      const [a, b] = edges[i]!;
      const p0 = toScreen([verts[a * 3]!, verts[a * 3 + 1]!, verts[a * 3 + 2]!]);
      const p1 = toScreen([verts[b * 3]!, verts[b * 3 + 1]!, verts[b * 3 + 2]!]);
      meshD.push(`M${fmtNum(p0[0])} ${fmtNum(p0[1])}L${fmtNum(p1[0])} ${fmtNum(p1[1])}`);
    }
    parts.push(`<path d="${meshD.join("")}" fill="none" stroke="#1d4ed8" stroke-width="0.85" stroke-opacity="0.75"/>`);
  }

  // Polylines (NURBS curves, kinematic chains, protein C-alpha backbone, road lanes)
  if (scene.polylines && scene.polylines.length > 0) {
    const polyD: string[] = [];
    const maxPolys = 400;
    const polyStep = Math.max(1, Math.ceil(scene.polylines.length / maxPolys));
    for (let i = 0; i < scene.polylines.length; i += polyStep) {
      const poly = scene.polylines[i]!;
      if (poly.length < 2) continue;
      const ptStep = Math.max(1, Math.floor(poly.length / 80));
      let seg = "";
      for (let j = 0; j < poly.length; j += ptStep) {
        const [sx, sy] = toScreen(poly[j]!);
        seg += `${j === 0 ? "M" : "L"}${fmtNum(sx)} ${fmtNum(sy)}`;
      }
      if ((poly.length - 1) % ptStep !== 0) {
        const [sx, sy] = toScreen(poly[poly.length - 1]!);
        seg += `L${fmtNum(sx)} ${fmtNum(sy)}`;
      }
      polyD.push(seg);
    }
    if (polyD.length > 0) {
      parts.push(`<path d="${polyD.join("")}" fill="none" stroke="#0f766e" stroke-width="1.2" stroke-opacity="0.9"/>`);
    }
  }

  // Point clouds
  if (scene.points && scene.points.length > 0) {
    const maxPts = 450;
    const ptStep = Math.max(1, Math.ceil(scene.points.length / maxPts));
    for (let i = 0; i < scene.points.length; i += ptStep) {
      const [sx, sy] = toScreen(scene.points[i]!);
      parts.push(`<circle cx="${fmtNum(sx)}" cy="${fmtNum(sy)}" r="1.4" fill="#2563eb" fill-opacity="0.7"/>`);
    }
  }

  if (label) {
    const safeLabel = label.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    parts.push(
      `<text x="8" y="13" font-family="ui-monospace,monospace" font-size="9" fill="#475569">${safeLabel}</text>`,
    );
  }

  parts.push("</svg>");
  const svg = parts.join("");
  if (/\b(NaN|Infinity|-Infinity)\b/.test(svg)) {
    throw new Error("Generated isometric wireframe SVG contains NaN or Infinity");
  }
  return svg;
}

function isValidSvg(svg: string | undefined): boolean {
  if (!svg) return false;
  return (
    svg.startsWith("<svg") &&
    svg.includes("</svg>") &&
    !/\b(NaN|Infinity|-Infinity)\b/.test(svg) &&
    (svg.includes("<path") || svg.includes("<circle"))
  );
}

async function loadCachedText(relPath: string, url: string): Promise<string> {
  const fullPath = path.resolve(CACHE_ROOT, relPath);
  if (fs.existsSync(fullPath)) {
    const text = fs.readFileSync(fullPath, "utf8");
    if (text.length > 0) return text;
  }
  const res = await fetch(url, { headers: { "User-Agent": "modelscript-verify-3d/1.0" } });
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
  const text = await res.text();
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, text, "utf8");
  return text;
}

async function loadCachedBinary(relPath: string, url: string): Promise<Uint8Array> {
  const fullPath = path.resolve(CACHE_ROOT, relPath);
  if (fs.existsSync(fullPath)) {
    const buf = new Uint8Array(fs.readFileSync(fullPath));
    if (buf.length > 0) return buf;
  }
  const res = await fetch(url, { headers: { "User-Agent": "modelscript-verify-3d/1.0" } });
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, bytes);
  return bytes;
}

function errorCheck(target: string, builder: string, source: string, t0: number, err: unknown): RenderCheckResult {
  return {
    domain: "3d",
    target,
    builder,
    source,
    status: "ERROR",
    keyMetric: "-",
    notes: err instanceof Error ? err.message : String(err),
    durationMs: Math.round(performance.now() - t0),
  };
}

// ── Group 1: @modelscript/cad CSG & Primitives ───────────────────────────────

function checkCadPrimitive(
  target: string,
  builder: string,
  solid: Solid,
  analyticalVol: number,
  analyticalArea?: number,
  extraChecks?: () => { ok: boolean; note: string },
): RenderCheckResult {
  const t0 = performance.now();
  try {
    const mesh = ManifoldWorker.evaluateSolid(solid);
    const stats = validateTriangleMesh(mesh.vertices, mesh.indices, mesh.normals, true);
    const { volume, surfaceArea } = computeMeshVolumeAndArea(mesh);
    const volRelErr = analyticalVol > 0 ? Math.abs(volume - analyticalVol) / analyticalVol : Number.NaN;
    const areaRelErr =
      analyticalArea !== undefined && analyticalArea > 0 ? Math.abs(surfaceArea - analyticalArea) / analyticalArea : 0;
    const aabb = computeSolidAABB(solid);
    const aabbValid =
      isNonCollapsed3DAABB(stats.aabb) &&
      Number.isFinite(aabb.min[0]) &&
      Number.isFinite(aabb.max[0]) &&
      aabb.max[0] > aabb.min[0] &&
      aabb.max[1] > aabb.min[1] &&
      aabb.max[2] > aabb.min[2];

    const extra = extraChecks ? extraChecks() : { ok: true, note: "" };
    const svgLight = renderIsometricWireframeSvg(
      { vertices: mesh.vertices, indices: mesh.indices },
      `${target} (${stats.triangleCount}T)`,
    );

    const pass =
      stats.valid &&
      stats.signedVolume > 0 &&
      stats.outwardNormalRatio > 0.99 &&
      aabbValid &&
      Number.isFinite(volRelErr) &&
      volRelErr < 0.05 &&
      (analyticalArea === undefined || areaRelErr < 0.05) &&
      extra.ok &&
      isValidSvg(svgLight);

    return {
      domain: "3d",
      target,
      builder,
      source: "@modelscript/cad",
      status: pass ? "PASS" : "FAIL",
      keyMetric: `V=${volume.toFixed(2)} (ref=${analyticalVol.toFixed(2)}, err=${(volRelErr * 100).toFixed(2)}%)`,
      notes: [
        `tris=${stats.triangleCount}, verts=${stats.vertexCount}`,
        `signedV=${stats.signedVolume.toFixed(2)}`,
        `outwardNorm=${(stats.outwardNormalRatio * 100).toFixed(1)}%`,
        analyticalArea !== undefined ? `areaErr=${(areaRelErr * 100).toFixed(2)}%` : undefined,
        extra.note || undefined,
        stats.reason,
      ]
        .filter(Boolean)
        .join(", "),
      durationMs: Math.round(performance.now() - t0),
      metrics: {
        vertexCount: stats.vertexCount,
        triangleCount: stats.triangleCount,
        volume,
        analyticalVolume: analyticalVol,
        volRelErr,
        surfaceArea,
        ...(analyticalArea !== undefined ? { analyticalArea, areaRelErr } : {}),
        signedVolume: stats.signedVolume,
        outwardNormalRatio: stats.outwardNormalRatio,
      },
      svgLight,
    };
  } catch (err) {
    return errorCheck(target, builder, "@modelscript/cad", t0, err);
  }
}

function runCadPrimitiveChecks(filter: Set<string> | null): RenderCheckResult[] {
  const results: RenderCheckResult[] = [];
  const shouldRun = (t: string) => !filter || filter.has(t);

  if (shouldRun("cad/box")) {
    results.push(
      checkCadPrimitive("cad/box", "box + ManifoldWorker", box({ width: 10, height: 20, depth: 30 }), 6000, 2200),
    );
  }

  if (shouldRun("cad/sphere")) {
    const r = 10;
    results.push(
      checkCadPrimitive(
        "cad/sphere",
        "sphere + ManifoldWorker",
        sphere({ radius: r, widthSegments: 48, heightSegments: 24 }),
        (4 / 3) * Math.PI * r ** 3,
        4 * Math.PI * r ** 2,
      ),
    );
  }

  if (shouldRun("cad/cylinder")) {
    const r = 6;
    const h = 15;
    results.push(
      checkCadPrimitive(
        "cad/cylinder",
        "cylinder + ManifoldWorker",
        cylinder({ radius: r, height: h, segments: 64 }),
        Math.PI * r * r * h,
        2 * Math.PI * r * h + 2 * Math.PI * r * r,
      ),
    );
  }

  if (shouldRun("cad/torus")) {
    const R = 12;
    const r = 3;
    results.push(
      checkCadPrimitive(
        "cad/torus",
        "torus + ManifoldWorker",
        torus({ major: R, minor: r, majorSegments: 48, minorSegments: 24 }),
        2 * Math.PI ** 2 * R * r ** 2,
        4 * Math.PI ** 2 * R * r,
      ),
    );
  }

  // Exact analytical cube-sphere CSG reference volumes:
  // cube(15)^3 (V=3375) and sphere(r=10): 6 spherical caps of height h=2.5 protrude beyond cube faces
  const cube = box({ width: 15, height: 15, depth: 15 });
  const ball = sphere({ radius: 10, widthSegments: 32, heightSegments: 16 });
  const capH = 2.5;
  const sixCaps = 6 * ((Math.PI * capH * capH) / 3) * (3 * 10 - capH);
  const sphereVol = (4 / 3) * Math.PI * 10 ** 3;
  const cubeVol = 3375;
  const analyticalUnion = cubeVol + sixCaps;
  const analyticalIntersect = sphereVol - sixCaps;
  const analyticalDiff = cubeVol - analyticalIntersect;

  if (shouldRun("cad/csg-union")) {
    results.push(
      checkCadPrimitive("cad/csg-union", "union + csgUnion", union(cube, ball), analyticalUnion, undefined, () => {
        const b1 = box({ width: 10, height: 10, depth: 10 });
        const b2 = translate(box({ width: 10, height: 10, depth: 10 }), [5, 0, 0]);
        const bspMesh = csgPolygonsToMesh(csgUnion(solidToCsgPolygons(b1), solidToCsgPolygons(b2)));
        const bspVol = computeMeshVolumeAndArea(bspMesh).volume;
        const err = Math.abs(bspVol - 1500) / 1500;
        return { ok: err < 1e-3, note: `direct csgUnion box+box V=${bspVol.toFixed(1)} (ref=1500)` };
      }),
    );
  }

  if (shouldRun("cad/csg-subtract")) {
    results.push(
      checkCadPrimitive(
        "cad/csg-subtract",
        "subtract + csgSubtract",
        subtract(cube, ball),
        analyticalDiff,
        undefined,
        () => {
          const b1 = box({ width: 20, height: 10, depth: 20 });
          const b2 = box({ width: 6, height: 20, depth: 6 });
          const bspMesh = csgPolygonsToMesh(csgSubtract(solidToCsgPolygons(b1), solidToCsgPolygons(b2)));
          const bspVol = computeMeshVolumeAndArea(bspMesh).volume;
          const err = Math.abs(bspVol - 3640) / 3640;
          return { ok: err < 1e-3, note: `direct csgSubtract V=${bspVol.toFixed(1)} (ref=3640)` };
        },
      ),
    );
  }

  if (shouldRun("cad/csg-intersect")) {
    results.push(
      checkCadPrimitive(
        "cad/csg-intersect",
        "intersect + csgIntersect",
        intersect(cube, ball),
        analyticalIntersect,
        undefined,
        () => {
          const b1 = box({ width: 10, height: 10, depth: 10 });
          const b2 = translate(box({ width: 10, height: 10, depth: 10 }), [5, 0, 0]);
          const bspMesh = csgPolygonsToMesh(csgIntersect(solidToCsgPolygons(b1), solidToCsgPolygons(b2)));
          const bspVol = computeMeshVolumeAndArea(bspMesh).volume;
          const err = Math.abs(bspVol - 500) / 500;
          return { ok: err < 1e-3, note: `direct csgIntersect V=${bspVol.toFixed(1)} (ref=500)` };
        },
      ),
    );
  }

  if (shouldRun("cad/fillet")) {
    // 10x10x10 cube with r=1 fillet: core 8^3 + 6 slabs (384) + 12 quarter-cyls (24*pi) + 8 octants (4/3*pi)
    const r = 1.0;
    const filletVol = 8 ** 3 + 6 * 8 ** 2 * r + 12 * (0.25 * Math.PI * r ** 2) * 8 + (4 / 3) * Math.PI * r ** 3;
    results.push(
      checkCadPrimitive(
        "cad/fillet",
        "fillet + ManifoldWorker",
        fillet(box({ width: 10, height: 10, depth: 10 }), r),
        filletVol,
      ),
    );
  }

  if (shouldRun("cad/chamfer")) {
    // 10x10x10 cube with c=1 chamfer: core 8^3 + 6 slabs (384) + 12 triangular edge prisms (48) + 8 corner pyramids (4/3)
    const c = 1.0;
    const chamferVol = 8 ** 3 + 6 * 8 ** 2 * c + 12 * (0.5 * c ** 2) * 8 + (4 / 3) * c ** 3;
    results.push(
      checkCadPrimitive(
        "cad/chamfer",
        "chamfer + ManifoldWorker",
        chamfer(box({ width: 10, height: 10, depth: 10 }), c),
        chamferVol,
      ),
    );
  }

  return results;
}

// ── Group 2: @modelscript/cad Compilers & Scene Builders ─────────────────────

async function runCadCompilerChecks(filter: Set<string> | null): Promise<RenderCheckResult[]> {
  const results: RenderCheckResult[] = [];
  const shouldRun = (t: string) => !filter || filter.has(t);

  if (shouldRun("cad/step-compiler")) {
    const t0 = performance.now();
    try {
      const base = fillet(box({ width: 20, height: 20, depth: 6, name: "FlangeBase" }), 1.0, undefined, "FlangeBase");
      const boss = translate(cylinder({ radius: 5, height: 12, segments: 24, name: "Boss" }), [0, 0, 9]);
      const asm = assembly("FlangeAssembly", [part(base), part(boss)]);

      const singleStep = compileToStep(base, "FlangeBase");
      const asmStep = compileAssemblyToStep(asm);
      const ap242Res = compileAssemblyToAp242Step(asm, {
        pmi: {
          datums: [{ label: "A", featureName: "BottomPlane", anchor: [0, 0, -3] }],
          tolerances: [
            {
              id: "TOL_FLAT_1",
              name: "TopFlatness",
              characteristic: "FLATNESS_TOLERANCE",
              zoneValue: 0.05,
              anchor: [0, 0, 3],
              datumRefs: ["A"],
            },
          ],
        },
      });
      const ap242Step = ap242Res.stepText;

      const validHeaderFooter = (s: string) =>
        s.startsWith("ISO-10303-21;") && s.includes("END-ISO-10303-21;") && !/\b(NaN|Infinity)\b/.test(s);
      const entities = scanStepEntities(asmStep);
      const cartesianCount = entities.filter((e) => e.type === "CARTESIAN_POINT").length;
      const brepCount = (asmStep.match(/MANIFOLD_SOLID_BREP\(/g) ?? []).length;
      const ap242HasGdt = ap242Step.includes("FLATNESS_TOLERANCE") && ap242Step.includes("DATUM_FEATURE");

      const combined = mergeTriangleMeshes([ManifoldWorker.evaluateSolid(base), ManifoldWorker.evaluateSolid(boss)]);
      const meshStats = validateTriangleMesh(combined.vertices, combined.indices, undefined, false);
      const svgLight = renderIsometricWireframeSvg(
        { vertices: combined.vertices, indices: combined.indices },
        `STEP (${brepCount} BREPs)`,
      );

      const pass =
        validHeaderFooter(singleStep) &&
        validHeaderFooter(asmStep) &&
        validHeaderFooter(ap242Step) &&
        brepCount === 2 &&
        cartesianCount > 20 &&
        ap242HasGdt &&
        meshStats.valid &&
        isValidSvg(svgLight);

      results.push({
        domain: "3d",
        target: "cad/step-compiler",
        builder: "compileToStep + compileAssemblyToAp242Step",
        source: "@modelscript/cad",
        status: pass ? "PASS" : "FAIL",
        keyMetric: `entities=${entities.length} BREPs=${brepCount} AP242=${ap242HasGdt}`,
        notes: `single=${singleStep.length}B, asm=${asmStep.length}B, ap242=${ap242Step.length}B, points=${cartesianCount}`,
        durationMs: Math.round(performance.now() - t0),
        metrics: {
          singleBytes: singleStep.length,
          assemblyBytes: asmStep.length,
          ap242Bytes: ap242Step.length,
          stepEntities: entities.length,
          brepCount,
          cartesianCount,
          ap242HasGdt,
        },
        svgLight,
      });
    } catch (err) {
      results.push(errorCheck("cad/step-compiler", "compileToStep", "@modelscript/cad", t0, err));
    }
  }

  if (shouldRun("cad/usd-compiler")) {
    const t0 = performance.now();
    try {
      const b = translate(box({ width: 12, height: 12, depth: 6, name: "BaseBlock" }), [0, 0, 0]);
      const c = translate(
        rotate(cylinder({ radius: 4, height: 14, segments: 24, name: "Shaft" }), [0, 0, 1], 30),
        [0, 0, 10],
      );
      const asm = assembly("UsdAssembly", [part(b, { color: [0.8, 0.2, 0.2] }), part(c, { color: [0.2, 0.5, 0.9] })]);

      const usdaSingle = compileToUsd(b, { stageName: "SingleBox", upAxis: "Z", metersPerUnit: 0.001 });
      const usdaAsm = compileAssemblyToUsd(asm, { stageName: "UsdAssembly" });
      const usdzSingle = compileToUsdz(b, { stageName: "SingleBox" });
      const usdzAsm = compileAssemblyToUsdz(asm, { stageName: "UsdAssembly" });

      // Parse matrix4d xformOp:transform values from USDA and verify det !== 0
      const matRegex =
        /matrix4d xformOp:transform = \(\s*\(([^)]+)\),\s*\(([^)]+)\),\s*\(([^)]+)\),\s*\(([^)]+)\)\s*\)/g;
      const determinants: number[] = [];
      let mMatch: RegExpExecArray | null;
      while ((mMatch = matRegex.exec(usdaAsm)) !== null) {
        const rows = [mMatch[1]!, mMatch[2]!, mMatch[3]!, mMatch[4]!].flatMap((r) =>
          r.split(",").map((s) => Number.parseFloat(s.trim())),
        );
        determinants.push(det4x4(rows));
      }

      // Check 64-byte AOUSD payload alignment in USDZ ZIP archive
      const view = new DataView(usdzAsm.buffer, usdzAsm.byteOffset, usdzAsm.byteLength);
      let offset = 0;
      let alignedEntries = 0;
      let allAligned64 = true;
      while (offset + 4 <= usdzAsm.length) {
        const sig = view.getUint32(offset, true);
        if (sig !== 0x04034b50) break;
        const fnLen = view.getUint16(offset + 26, true);
        const exLen = view.getUint16(offset + 28, true);
        const compSize = view.getUint32(offset + 18, true);
        const payloadOffset = offset + 30 + fnLen + exLen;
        if (payloadOffset % 64 !== 0) allAligned64 = false;
        alignedEntries++;
        offset = payloadOffset + compSize;
      }
      const hasCentralDir = offset + 4 <= usdzAsm.length && view.getUint32(offset, true) === 0x02014b50;

      const usdSyntaxValid =
        usdaSingle.startsWith("#usda 1.0") &&
        usdaSingle.includes('def Mesh "geometry"') &&
        usdaAsm.startsWith("#usda 1.0") &&
        usdaAsm.includes('def Xform "UsdAssembly"') &&
        usdaAsm.includes('def Mesh "mesh"') &&
        usdaAsm.includes("point3f[] points = [") &&
        usdaAsm.includes("normal3f[] normals = [") &&
        !/\b(NaN|Infinity)\b/.test(usdaSingle) &&
        !/\b(NaN|Infinity)\b/.test(usdaAsm);

      const detValid = determinants.length >= 2 && determinants.every((d) => Number.isFinite(d) && Math.abs(d) > 1e-9);
      const combined = mergeTriangleMeshes([ManifoldWorker.evaluateSolid(b), ManifoldWorker.evaluateSolid(c)]);
      const svgLight = renderIsometricWireframeSvg(
        { vertices: combined.vertices, indices: combined.indices },
        `USDZ (${alignedEntries} entries)`,
      );

      const pass =
        usdSyntaxValid &&
        detValid &&
        allAligned64 &&
        hasCentralDir &&
        alignedEntries >= 1 &&
        usdzSingle.length > 100 &&
        isValidSvg(svgLight);

      results.push({
        domain: "3d",
        target: "cad/usd-compiler",
        builder: "compileToUsd + compileAssemblyToUsdz",
        source: "@modelscript/cad",
        status: pass ? "PASS" : "FAIL",
        keyMetric: `usda=${usdaAsm.length}B usdz=${usdzAsm.length}B det=${determinants.map((d) => d.toFixed(2)).join(",")}`,
        notes: `xforms=${determinants.length}, aligned64=${allAligned64}, centralDir=${hasCentralDir}`,
        durationMs: Math.round(performance.now() - t0),
        metrics: {
          usdaBytes: usdaAsm.length,
          usdzBytes: usdzAsm.length,
          xformCount: determinants.length,
          minDet: Math.min(...determinants),
          aligned64: allAligned64,
          usdzEntries: alignedEntries,
        },
        svgLight,
      });
    } catch (err) {
      results.push(errorCheck("cad/usd-compiler", "compileToUsd", "@modelscript/cad", t0, err));
    }
  }

  if (shouldRun("cad/assembly-clearance")) {
    const t0 = performance.now();
    try {
      const chassis = box({ width: 100, height: 10, depth: 100, name: "Chassis" });
      const rawBattery = box({ width: 40, height: 20, depth: 40, name: "Battery" });
      const safeBattery = translate(rawBattery, [0, 30, 0]); // gap = (30 - 10) - 5 = 15mm
      const collidingBattery = translate(rawBattery, [0, 5, 0]); // overlaps chassis

      const safeAsm = assembly("SafeAsm", [part(chassis), part(safeBattery)]);
      const collideAsm = assembly("CollideAsm", [part(chassis), part(collidingBattery)]);

      const rSafe = evaluateAssemblyClearance(safeAsm, 10.0);
      const rViolate = evaluateAssemblyClearance(safeAsm, 20.0);
      const rCollide = verifyAssemblyClearance(collideAsm, 5.0);

      const safeDist = rSafe.pairEvaluations[0]?.distance ?? Number.NaN;
      const collideDist = rCollide.violations[0]?.actualDistance ?? Number.NaN;

      const bA = computeSolidAABB(chassis);
      const bB = computeSolidAABB(safeBattery);
      const svgLight = renderIsometricWireframeSvg(
        {
          boxes: [
            { min: bA.min, max: bA.max },
            { min: bB.min, max: bB.max },
          ],
        },
        `Clearance gap=${safeDist.toFixed(1)}mm`,
      );

      const pass =
        rSafe.isCompliant &&
        Math.abs(safeDist - 15) < 1e-6 &&
        !rViolate.isCompliant &&
        rViolate.violations[0]?.status === "clearance_violation" &&
        !rCollide.isCompliant &&
        rCollide.violations[0]?.status === "collision" &&
        collideDist < 0 &&
        isValidSvg(svgLight);

      results.push({
        domain: "3d",
        target: "cad/assembly-clearance",
        builder: "evaluateAssemblyClearance + verifyAssemblyClearance",
        source: "@modelscript/cad",
        status: pass ? "PASS" : "FAIL",
        keyMetric: `safeGap=${safeDist.toFixed(2)}mm pen=${collideDist.toFixed(2)}mm`,
        notes: `safeOk=${rSafe.isCompliant}, violationStatus=${rViolate.violations[0]?.status}, collideStatus=${rCollide.violations[0]?.status}`,
        durationMs: Math.round(performance.now() - t0),
        metrics: {
          safeGapMm: safeDist,
          penetrationMm: collideDist,
          safeCompliant: rSafe.isCompliant,
          violationCount: rViolate.violations.length,
          collisionCount: rCollide.violations.length,
        },
        svgLight,
      });
    } catch (err) {
      results.push(errorCheck("cad/assembly-clearance", "evaluateAssemblyClearance", "@modelscript/cad", t0, err));
    }
  }

  if (shouldRun("cad/robot-animation-bindings")) {
    const t0 = performance.now();
    try {
      const bindings = buildRobotAnimationBindings({
        linkNames: ["world", "base_link", "shoulder", "elbow", "wrist"],
        contactNames: ["ee_contact"],
        servoJointNames: ["j1", "j2"],
        prefix: "arm.",
      });

      const controller = new AnimationController();
      controller.setBindings(bindings);
      controller.goLive();
      controller.pushLiveBatch(
        {
          "arm.base_link.x": 0,
          "arm.base_link.y": 0,
          "arm.base_link.z": 0.1,
          "arm.shoulder.x": 0.0,
          "arm.shoulder.y": 0.0,
          "arm.shoulder.z": 0.45,
          "arm.elbow.x": 0.35,
          "arm.elbow.y": 0.15,
          "arm.elbow.z": 0.8,
          "arm.wrist.x": 0.65,
          "arm.wrist.y": 0.2,
          "arm.wrist.z": 0.65,
          "arm.ee_contact.fx": 12.5,
          "arm.ee_contact.fy": -4.0,
          "arm.ee_contact.fz": 35.0,
          "arm.j1.T_winding": 325.0,
          "arm.j2.T_winding": 340.0,
        },
        0.5,
      );

      const linkNames = ["base_link", "shoulder", "elbow", "wrist"];
      const linkChain: Vec3[] = [];
      const linkBoxes: Array<{ min: Vec3; max: Vec3 }> = [];
      let allDetNonZero = true;
      let allFinite = true;

      for (const name of linkNames) {
        const tf = controller.getTransform(name);
        const q = quaternionFromEuler(tf.rotation[0], tf.rotation[1], tf.rotation[2]);
        const mat = composeTransformMatrix(tf.position, q, tf.scale);
        const det = det4x4(mat);
        if (!Number.isFinite(det) || Math.abs(det) < 1e-9) allDetNonZero = false;
        if (!tf.position.every(Number.isFinite) || !tf.quaternion.every(Number.isFinite)) allFinite = false;
        linkChain.push(tf.position);
        const [x, y, z] = tf.position;
        linkBoxes.push({ min: [x - 0.05, y - 0.05, z - 0.05], max: [x + 0.05, y + 0.05, z + 0.05] });
      }

      const forceTf = controller.getTransform("ee_contact_force_arrow");
      const thermalTf = controller.getTransform("j1_servo_thermal");
      const expectedForceLen = Math.hypot(12.5 * 0.02, -4.0 * 0.02, 35.0 * 0.02);
      const forceDet = det4x4(forceTf.matrix);

      const svgLight = renderIsometricWireframeSvg(
        { polylines: [linkChain], boxes: linkBoxes, points: linkChain },
        `RobotBindings (${bindings.length})`,
      );

      const pass =
        bindings.length === 7 && // 4 non-world links + 1 contact + 2 servos
        allDetNonZero &&
        allFinite &&
        Math.abs(forceTf.scale[0] - expectedForceLen) < 1e-6 &&
        Number.isFinite(forceDet) &&
        Math.abs(forceDet) > 1e-9 &&
        thermalTf.color !== undefined &&
        Number.isFinite(thermalTf.color[0]) &&
        isValidSvg(svgLight);

      results.push({
        domain: "3d",
        target: "cad/robot-animation-bindings",
        builder: "buildRobotAnimationBindings + AnimationController",
        source: "@modelscript/cad",
        status: pass ? "PASS" : "FAIL",
        keyMetric: `bindings=${bindings.length} links=${linkChain.length} det!=0=${allDetNonZero}`,
        notes: `eePos=[${linkChain[3]!.map((v) => v.toFixed(2)).join(",")}], fScale=${forceTf.scale[0].toFixed(3)}`,
        durationMs: Math.round(performance.now() - t0),
        metrics: {
          bindingCount: bindings.length,
          linkCount: linkChain.length,
          allDetNonZero,
          forceVectorScale: forceTf.scale[0],
        },
        svgLight,
      });
    } catch (err) {
      results.push(
        errorCheck("cad/robot-animation-bindings", "buildRobotAnimationBindings", "@modelscript/cad", t0, err),
      );
    }
  }

  if (shouldRun("cad/ecad-pcb-3d")) {
    const t0 = performance.now();
    try {
      const layout: PCBLayout = {
        outline: {
          vertices: [
            [0, 0],
            [60, 0],
            [60, 40],
            [0, 40],
          ],
        },
        traces: [
          { start: [10, 10], end: [30, 10], width: 0.35, layer: "TopCopper", net: "VCC" },
          { start: [30, 10], end: [45, 25], width: 0.35, layer: "TopCopper", net: "VCC" },
          { start: [15, 30], end: [45, 30], width: 0.25, layer: "BottomCopper", net: "GND" },
        ],
        pads: [
          {
            center: [10, 10],
            width: 1.6,
            height: 1.6,
            drill: 0,
            shape: "rect",
            layer: "TopCopper",
            net: "VCC",
            component: "U1",
          },
          {
            center: [45, 25],
            width: 1.4,
            height: 1.4,
            drill: 0,
            shape: "circle",
            layer: "TopCopper",
            net: "VCC",
            component: "C1",
          },
          {
            center: [15, 30],
            width: 1.2,
            height: 1.2,
            drill: 0,
            shape: "rect",
            layer: "BottomCopper",
            net: "GND",
            component: "R1",
          },
        ],
        vias: [{ center: [30, 20], drill: 0.3, annularRing: 0.15, net: "VCC" }],
        netlist: {
          components: [
            { name: "U1", pins: ["1"], placement: null },
            { name: "C1", pins: ["1"], placement: null },
            { name: "R1", pins: ["1"], placement: null },
          ],
          totalPins: 3,
          totalConnections: 2,
          nets: [
            {
              id: "VCC",
              pins: [
                { name: "U1.1", component: "U1", localName: "1" },
                { name: "C1.1", component: "C1", localName: "1" },
              ],
            },
            { id: "GND", pins: [{ name: "R1.1", component: "R1", localName: "1" }] },
          ],
        },
        bom: {
          U1: { refDes: "U1", value: "MCU", footprint: "Package_QFP:LQFP-48_7x7mm_P0.5mm" },
          C1: { refDes: "C1", value: "100nF", footprint: "Capacitor_SMD:C_0805" },
          R1: { refDes: "R1", value: "10k", footprint: "Resistor_SMD:R_0603" },
        },
      };

      const scene = buildPcb3dScene(layout, { detailLevel: "medium", solderMaskColor: "green" });
      let totalVerts = 0;
      let totalTris = 0;
      let meshesValid = scene.components.length >= 3;
      const meshList: Array<{ vertices: ArrayLike<number>; indices: ArrayLike<number> }> = [];

      for (const comp of scene.components) {
        const pm = comp.proceduralMesh;
        const mStats = validateTriangleMesh(pm.vertices, pm.indices, pm.normals, true);
        if (!mStats.valid) {
          meshesValid = false;
        }
        totalVerts += mStats.vertexCount;
        totalTris += mStats.triangleCount;
        meshList.push({ vertices: pm.vertices, indices: pm.indices });
      }

      // Also verify 3D PCBA enclosure assembly & STEP export
      const comps: PlacedComponent3D[] = [
        { refDes: "U1", package: "LQFP-48", center: { x: 30, y: 20 }, layer: "Top" },
        { refDes: "C1", package: "0805", center: { x: 45, y: 25 }, layer: "Top" },
        { refDes: "R1", package: "0603", center: { x: 15, y: 30 }, layer: "Bottom" },
      ];
      const pcba = buildPopulatedPcbaAssembly({ name: "TestPCB", width: 60, length: 40, thickness: 1.6 }, comps, {
        name: "BoxEncl",
        wallThicknessMm: 1.5,
        internalCavity: { minX: -35, maxX: 35, minY: -5, maxY: 12, minZ: -25, maxZ: 25 },
      });
      const pcbaReport = checkPcbaInterference(pcba);
      const pcbaStep = exportPopulatedPcbaToStep(pcba);

      const merged = mergeTriangleMeshes(meshList);
      const mergedStats = validateTriangleMesh(merged.vertices, merged.indices, undefined, false);
      const svgLight = renderIsometricWireframeSvg(
        { vertices: merged.vertices, indices: merged.indices },
        `PCB3D (${scene.components.length} layers)`,
      );

      const pass =
        meshesValid &&
        totalTris > 0 &&
        isNonCollapsed3DAABB(mergedStats.aabb) &&
        scene.tour !== null &&
        pcbaReport.isCompliant &&
        pcbaStep.includes("ISO-10303-21;") &&
        isValidSvg(svgLight);

      results.push({
        domain: "3d",
        target: "cad/ecad-pcb-3d",
        builder: "buildPcb3dScene + buildPopulatedPcbaAssembly",
        source: "@modelscript/cad/ecad",
        status: pass ? "PASS" : "FAIL",
        keyMetric: `parts=${scene.components.length} tris=${totalTris} pcbaOk=${pcbaReport.isCompliant}`,
        notes: `verts=${totalVerts}, tourStops=${scene.tour?.stops.length ?? 0}, pcbaStep=${pcbaStep.length}B`,
        durationMs: Math.round(performance.now() - t0),
        metrics: {
          components: scene.components.length,
          vertexCount: totalVerts,
          triangleCount: totalTris,
          pcbaCompliant: pcbaReport.isCompliant,
          pcbaStepBytes: pcbaStep.length,
        },
        svgLight,
      });
    } catch (err) {
      results.push(errorCheck("cad/ecad-pcb-3d", "buildPcb3dScene", "@modelscript/cad/ecad", t0, err));
    }
  }

  if (shouldRun("cad/sdf-marching-cubes")) {
    const t0 = performance.now();
    try {
      const nx = 24,
        ny = 24,
        nz = 24;
      const sSphere = sdfSphere(10, 12, 12, 6.5);
      const sBox = (x: number, y: number, z: number): number => {
        const dx = Math.abs(x - 15) - 4.0;
        const dy = Math.abs(y - 12) - 4.0;
        const dz = Math.abs(z - 12) - 4.0;
        return Math.hypot(Math.max(dx, 0), Math.max(dy, 0), Math.max(dz, 0)) + Math.min(Math.max(dx, dy, dz), 0);
      };
      const sdf = (x: number, y: number, z: number): number => {
        const a = sSphere(x, y, z);
        const b = sBox(x, y, z);
        const h = Math.max(1.5 - Math.abs(a - b), 0) / 1.5;
        return Math.min(a, b) - h * h * 1.5 * 0.25;
      };
      const field = new Float64Array(nx * ny * nz);
      for (let ix = 0; ix < nx; ix++) {
        for (let iy = 0; iy < ny; iy++) {
          for (let iz = 0; iz < nz; iz++) {
            field[(ix * ny + iy) * nz + iz] = sdf(ix, iy, iz);
          }
        }
      }

      const iso = extractIsosurfaceMesh(field, nx, ny, nz, 0.0, [1, 1, 1]);
      const flatVerts = new Float32Array(iso.vertices.length * 3);
      for (let i = 0; i < iso.vertices.length; i++) {
        const p = iso.vertices[i]!;
        flatVerts[i * 3] = p.x;
        flatVerts[i * 3 + 1] = p.y;
        flatVerts[i * 3 + 2] = p.z;
      }
      const flatIdx = new Uint32Array(iso.triangles.length * 3);
      for (let i = 0; i < iso.triangles.length; i++) {
        const tri = iso.triangles[i]!;
        flatIdx[i * 3] = tri[0];
        flatIdx[i * 3 + 1] = tri[1];
        flatIdx[i * 3 + 2] = tri[2];
      }

      const stats = validateTriangleMesh(flatVerts, flatIdx, undefined, false);
      const svgLight = renderIsometricWireframeSvg(
        { vertices: flatVerts, indices: flatIdx },
        `SDF (${stats.triangleCount}T)`,
      );

      const pass =
        stats.valid &&
        stats.triangleCount > 200 &&
        stats.surfaceArea > 100 &&
        Math.abs(stats.signedVolume) > 100 &&
        isNonCollapsed3DAABB(stats.aabb) &&
        isValidSvg(svgLight);

      results.push({
        domain: "3d",
        target: "cad/sdf-marching-cubes",
        builder: "extractIsosurfaceMesh(sdfSmoothUnion)",
        source: "@modelscript/cad",
        status: pass ? "PASS" : "FAIL",
        keyMetric: `tris=${stats.triangleCount} V=${Math.abs(stats.signedVolume).toFixed(1)} A=${stats.surfaceArea.toFixed(1)}`,
        notes: `verts=${stats.vertexCount}, signedV=${stats.signedVolume.toFixed(1)}`,
        durationMs: Math.round(performance.now() - t0),
        metrics: {
          vertexCount: stats.vertexCount,
          triangleCount: stats.triangleCount,
          signedVolume: stats.signedVolume,
          surfaceArea: stats.surfaceArea,
        },
        svgLight,
      });
    } catch (err) {
      results.push(errorCheck("cad/sdf-marching-cubes", "extractIsosurfaceMesh", "@modelscript/cad", t0, err));
    }
  }

  return results;
}

// ── Group 3: Real Public 3D Models from .cache/golden-io/ ────────────────────

async function runDatasetChecks(filter: Set<string> | null): Promise<RenderCheckResult[]> {
  const results: RenderCheckResult[] = [];
  const shouldRun = (t: string) => !filter || filter.has(t);

  // 1. STL: trimesh/unit_cube.STL
  if (shouldRun("dataset/stl")) {
    const t0 = performance.now();
    const source = "mikedh/trimesh/unit_cube.STL";
    try {
      const bytes = await loadCachedBinary(
        "stl/unit_cube.STL",
        "https://raw.githubusercontent.com/mikedh/trimesh/main/models/unit_cube.STL",
      );
      const stlDoc = parseStl(bytes);
      const mass = computeStlMassProperties(stlDoc);
      const topo = analyzeStlTopology(stlDoc);
      const cadSolid = stlToCadSolid(stlDoc);
      const cadMesh = ManifoldWorker.evaluateSolid(cadSolid);
      const cadStats = validateTriangleMesh(cadMesh.vertices, cadMesh.indices, cadMesh.normals, true);
      const rawMesh = parseStlMesh(bytes);
      const rawStats = validateTriangleMesh(rawMesh.vertices, rawMesh.indices, rawMesh.normals, true);

      const svgLight = renderIsometricWireframeSvg(
        { vertices: cadMesh.vertices, indices: cadMesh.indices },
        `STL (${cadStats.triangleCount}T)`,
      );

      const pass =
        cadStats.valid &&
        rawStats.valid &&
        topo.isWatertight &&
        cadStats.triangleCount === 12 &&
        cadStats.signedVolume > 0 &&
        Math.abs(mass.volume - 1.0) < 1e-6 &&
        Math.abs(cadStats.signedVolume - 1.0) < 1e-6 &&
        isNonCollapsed3DAABB(cadStats.aabb) &&
        isValidSvg(svgLight);

      results.push({
        domain: "3d",
        target: "dataset/stl",
        builder: "parseStl + stlToCadSolid + parseStlMesh",
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `V=${cadStats.signedVolume.toFixed(4)} tris=${cadStats.triangleCount} chi=${topo.eulerCharacteristic}`,
        notes: `${stlDoc.format}, watertight=${topo.isWatertight}, rawSignedV=${rawStats.signedVolume.toFixed(4)}`,
        durationMs: Math.round(performance.now() - t0),
        metrics: {
          vertexCount: cadStats.vertexCount,
          triangleCount: cadStats.triangleCount,
          volume: cadStats.signedVolume,
          surfaceArea: cadStats.surfaceArea,
          eulerCharacteristic: topo.eulerCharacteristic,
        },
        svgLight,
      });
    } catch (err) {
      results.push(errorCheck("dataset/stl", "parseStl", source, t0, err));
    }
  }

  // 2. OBJ: trimesh/cube.OBJ
  if (shouldRun("dataset/obj")) {
    const t0 = performance.now();
    const source = "mikedh/trimesh/cube.OBJ";
    try {
      const text = await loadCachedText(
        "obj/cube.OBJ",
        "https://raw.githubusercontent.com/mikedh/trimesh/main/models/cube.OBJ",
      );
      const objDoc = parseObj(text);
      const objMetrics = computeObjMeshMetrics(objDoc);
      const objBbox = computeObjBoundingBox(objDoc);
      const lowered = lowerObjToCad(objDoc);
      const cadMesh = ManifoldWorker.evaluateSolid(lowered.solid);
      const cadStats = validateTriangleMesh(cadMesh.vertices, cadMesh.indices, cadMesh.normals, true);
      const rawMesh = parseObjMesh(text);
      const rawStats = validateTriangleMesh(rawMesh.vertices, rawMesh.indices, rawMesh.normals, true);

      const svgLight = renderIsometricWireframeSvg(
        { vertices: cadMesh.vertices, indices: cadMesh.indices },
        `OBJ (${cadStats.triangleCount}T)`,
      );

      const pass =
        cadStats.valid &&
        rawStats.valid &&
        objMetrics.isWatertight &&
        cadStats.triangleCount === 12 &&
        cadStats.signedVolume > 0 &&
        Math.abs(objMetrics.volume - 1.0) < 1e-6 &&
        Math.abs(cadStats.signedVolume - 1.0) < 1e-6 &&
        isNonCollapsed3DAABB(cadStats.aabb) &&
        objBbox.diagonal > 1.7 &&
        isValidSvg(svgLight);

      results.push({
        domain: "3d",
        target: "dataset/obj",
        builder: "parseObj + lowerObjToCad + parseObjMesh",
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `V=${cadStats.signedVolume.toFixed(4)} tris=${cadStats.triangleCount} chi=${objMetrics.eulerCharacteristic}`,
        notes: `watertight=${objMetrics.isWatertight}, rawSignedV=${rawStats.signedVolume.toFixed(4)}`,
        durationMs: Math.round(performance.now() - t0),
        metrics: {
          vertexCount: cadStats.vertexCount,
          triangleCount: cadStats.triangleCount,
          volume: cadStats.signedVolume,
          surfaceArea: cadStats.surfaceArea,
        },
        svgLight,
      });
    } catch (err) {
      results.push(errorCheck("dataset/obj", "parseObj", source, t0, err));
    }
  }

  // 3. STEP: occt/screw.step
  if (shouldRun("dataset/step")) {
    const t0 = performance.now();
    const source = "Open-Cascade-SAS/OCCT/screw.step";
    try {
      const text = await loadCachedText(
        "step/screw.step",
        "https://raw.githubusercontent.com/Open-Cascade-SAS/OCCT/master/data/step/screw.step",
      );
      const mesh = await tessellateStepWithOcct(text);
      const mass = computeMeshMassProperties(mesh);
      const asm = extractStepAssembly(text, mesh);
      const stats = validateTriangleMesh(mesh.vertices, mesh.indices, mesh.normals, true);

      const svgLight = renderIsometricWireframeSvg(
        { vertices: mesh.vertices, indices: mesh.indices },
        `STEP (${stats.triangleCount}T)`,
      );

      const pass =
        stats.valid &&
        mesh.isWatertight &&
        stats.signedVolume > 0 &&
        mass.volume > 0 &&
        asm.parts.size === 1 &&
        isNonCollapsed3DAABB(stats.aabb) &&
        isValidSvg(svgLight);

      results.push({
        domain: "3d",
        target: "dataset/step",
        builder: "tessellateStepWithOcct",
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `V=${mass.volume.toFixed(2)}mm3 tris=${stats.triangleCount} faces=${mesh.faceCount}`,
        notes: `watertight=${mesh.isWatertight}, signedV=${stats.signedVolume.toFixed(2)}, surfaces=${mesh.surfaceTypes.join("|")}`,
        durationMs: Math.round(performance.now() - t0),
        metrics: {
          vertexCount: stats.vertexCount,
          triangleCount: stats.triangleCount,
          volumeMm3: mass.volume,
          signedVolume: stats.signedVolume,
          surfaceAreaMm2: mass.surfaceArea,
        },
        svgLight,
      });
    } catch (err) {
      results.push(errorCheck("dataset/step", "tessellateStepWithOcct", source, t0, err));
    }
  }

  // 4. IGES: occt/hammer.iges
  if (shouldRun("dataset/iges")) {
    const t0 = performance.now();
    const source = "Open-Cascade-SAS/OCCT/hammer.iges";
    try {
      const text = await loadCachedText(
        "iges/hammer.iges",
        "https://raw.githubusercontent.com/Open-Cascade-SAS/OCCT/master/data/iges/hammer.iges",
      );
      const doc = parseIges(text);
      const ev = evaluateIgesDocument(doc, { convertToMeters: false });
      const cad = lowerIgesToCad(doc);

      const meshList: Array<{ vertices: ArrayLike<number>; indices: ArrayLike<number> }> = [];
      const polylines: Vec3[][] = [];
      let allMeshesValid = true;
      for (const ent of ev.entities) {
        for (const poly of ent.polylines) {
          if (poly.length >= 2) polylines.push(poly);
        }
        if (ent.mesh) {
          const flatV: number[] = [];
          for (const v of ent.mesh.vertices) flatV.push(v[0], v[1], v[2]);
          const flatI: number[] = [];
          for (const t of ent.mesh.triangles) flatI.push(t[0], t[1], t[2]);
          const mStats = validateTriangleMesh(flatV, flatI, undefined, false);
          if (!mStats.valid) allMeshesValid = false;
          meshList.push({ vertices: flatV, indices: flatI });
        }
      }
      const merged = mergeTriangleMeshes(meshList);
      const mergedStats = validateTriangleMesh(merged.vertices, merged.indices, undefined, false);
      const svgLight = renderIsometricWireframeSvg(
        { vertices: merged.vertices, indices: merged.indices, polylines },
        `IGES (${mergedStats.triangleCount}T)`,
      );

      const pass =
        allMeshesValid &&
        mergedStats.valid &&
        mergedStats.triangleCount > 0 &&
        ev.totalSurfaceArea > 0 &&
        cad.solids.length > 0 &&
        isNonCollapsed3DAABB(mergedStats.aabb) &&
        isValidSvg(svgLight);

      results.push({
        domain: "3d",
        target: "dataset/iges",
        builder: "evaluateIgesDocument + lowerIgesToCad",
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `tris=${mergedStats.triangleCount} area=${fmtSci(ev.totalSurfaceArea)}mm2 solids=${cad.solids.length}`,
        notes: `verts=${mergedStats.vertexCount}, polylines=${polylines.length}, L=${ev.totalCurveLength.toFixed(1)}mm`,
        durationMs: Math.round(performance.now() - t0),
        metrics: {
          vertexCount: mergedStats.vertexCount,
          triangleCount: mergedStats.triangleCount,
          polylineCount: polylines.length,
          totalSurfaceAreaMm2: ev.totalSurfaceArea,
          cadSolids: cad.solids.length,
        },
        svgLight,
      });
    } catch (err) {
      results.push(errorCheck("dataset/iges", "evaluateIgesDocument", source, t0, err));
    }
  }

  // 5. 3MF: 3MFConsortium/box.3mf
  if (shouldRun("dataset/three-mf")) {
    const t0 = performance.now();
    const source = "3MFConsortium/box.3mf";
    try {
      const bytes = await loadCachedBinary(
        "three-mf/box.3mf",
        "https://raw.githubusercontent.com/3MFConsortium/3mf-samples/master/examples/core/box.3mf",
      );
      const archive = unzipSync(bytes);
      const modelBytes = archive["3D/3dmodel.model"];
      if (!modelBytes) throw new Error("3D/3dmodel.model missing in box.3mf");
      const xml = new TextDecoder("utf-8").decode(modelBytes);
      const doc = parseThreeMf(xml, "box.3mf");
      const topo = verifyMeshTopology(doc);
      const comps = extractThreeMfCadComponents(xml);
      const pm = comps[0]?.proceduralMesh;
      if (!pm) throw new Error("No proceduralMesh extracted from box.3mf");

      const stats = validateTriangleMesh(pm.vertices, pm.indices, pm.normals, true);
      const svgLight = renderIsometricWireframeSvg(
        { vertices: pm.vertices, indices: pm.indices },
        `3MF (${stats.triangleCount}T)`,
      );

      const pass =
        stats.valid &&
        topo.isWatertightManifold &&
        stats.triangleCount === 12 &&
        stats.signedVolume > 0 &&
        Math.abs(topo.signedVolumeMm3 - 6000) < 1e-6 &&
        Math.abs(stats.signedVolume - 6000) < 1e-6 &&
        isNonCollapsed3DAABB(stats.aabb) &&
        isValidSvg(svgLight);

      results.push({
        domain: "3d",
        target: "dataset/three-mf",
        builder: "parseThreeMf + extractThreeMfCadComponents",
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `V=${stats.signedVolume.toFixed(1)}mm3 tris=${stats.triangleCount} chi=${topo.eulerCharacteristic}`,
        notes: `watertight=${topo.isWatertightManifold}, area=${stats.surfaceArea.toFixed(1)}mm2`,
        durationMs: Math.round(performance.now() - t0),
        metrics: {
          vertexCount: stats.vertexCount,
          triangleCount: stats.triangleCount,
          signedVolumeMm3: stats.signedVolume,
          surfaceAreaMm2: stats.surfaceArea,
        },
        svgLight,
      });
    } catch (err) {
      results.push(errorCheck("dataset/three-mf", "extractThreeMfCadComponents", source, t0, err));
    }
  }

  // 6. OpenSCAD: openscad/CSG.scad
  if (shouldRun("dataset/scad")) {
    const t0 = performance.now();
    const source = "openscad/CSG.scad";
    try {
      const text = await loadCachedText(
        "scad/CSG.scad",
        "https://raw.githubusercontent.com/openscad/openscad/master/examples/Basics/CSG.scad",
      );
      const cst = parseScadSource(text);
      const evaluated = evaluateScad(cst);
      const stepText = await compileScadToStep(text);
      const stats = validateTriangleMesh(evaluated.mesh.vertices, evaluated.mesh.indices, evaluated.mesh.normals, true);

      const cubeVol = 3375;
      const sixCaps = 6 * ((Math.PI * 2.5 ** 2) / 3) * (30 - 2.5);
      const analyticalTotal =
        cubeVol + sixCaps + ((4 / 3) * Math.PI * 1000 - sixCaps) + (cubeVol - ((4 / 3) * Math.PI * 1000 - sixCaps));
      const relErr = Math.abs(stats.signedVolume - analyticalTotal) / analyticalTotal;

      const svgLight = renderIsometricWireframeSvg(
        { vertices: evaluated.mesh.vertices, indices: evaluated.mesh.indices },
        `SCAD (${stats.triangleCount}T)`,
      );

      const pass =
        stats.valid &&
        evaluated.solids.length === 3 &&
        stats.signedVolume > 0 &&
        relErr < 0.03 &&
        stepText.includes("MANIFOLD_SOLID_BREP") &&
        isNonCollapsed3DAABB(stats.aabb) &&
        isValidSvg(svgLight);

      results.push({
        domain: "3d",
        target: "dataset/scad",
        builder: "evaluateScad + compileScadToStep",
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `V=${stats.signedVolume.toFixed(1)} (ref=${analyticalTotal.toFixed(1)}, err=${(relErr * 100).toFixed(2)}%)`,
        notes: `solids=${evaluated.solids.length}, tris=${stats.triangleCount}, step=${stepText.length}B`,
        durationMs: Math.round(performance.now() - t0),
        metrics: {
          solids: evaluated.solids.length,
          vertexCount: stats.vertexCount,
          triangleCount: stats.triangleCount,
          signedVolume: stats.signedVolume,
          analyticalVolume: analyticalTotal,
          relErr,
        },
        svgLight,
      });
    } catch (err) {
      results.push(errorCheck("dataset/scad", "evaluateScad", source, t0, err));
    }
  }

  // 7. URDF: bullet3/kuka_iiwa.urdf
  if (shouldRun("dataset/urdf")) {
    const t0 = performance.now();
    const source = "bulletphysics/bullet3/kuka_iiwa.urdf";
    try {
      const text = await loadCachedText(
        "urdf/kuka_iiwa.urdf",
        "https://raw.githubusercontent.com/bulletphysics/bullet3/master/data/kuka_iiwa/model.urdf",
      );
      const robot = parseUrdf(text);
      const poses = computeForwardKinematics(robot, {});
      const shapes = urdfToCadShapes(robot);

      const chainPts: Vec3[] = [];
      let allPosFinite = true;
      let allRotValid = true;
      for (const pose of poses.values()) {
        if (!pose.position.every(Number.isFinite)) allPosFinite = false;
        const detR = det3x3(pose.rotation);
        if (!Number.isFinite(detR) || Math.abs(detR - 1) > 1e-4) allRotValid = false;
        chainPts.push(pose.position);
      }

      const shapeBoxes: Array<{ min: Vec3; max: Vec3 }> = [];
      for (const s of shapes) {
        const hx = Math.max(0.02, s.dimensions.x * 0.5);
        const hy = Math.max(0.02, s.dimensions.y * 0.5);
        const hz = Math.max(0.02, s.dimensions.z * 0.5);
        shapeBoxes.push({
          min: [s.origin.x - hx, s.origin.y - hy, s.origin.z - hz],
          max: [s.origin.x + hx, s.origin.y + hy, s.origin.z + hz],
        });
      }

      const ee = poses.get("lbr_iiwa_link_7");
      const aabb = computePointsAABB([], chainPts);
      const svgLight = renderIsometricWireframeSvg(
        { polylines: [chainPts], boxes: shapeBoxes, points: chainPts },
        `URDF (${poses.size} links)`,
      );

      const pass =
        allPosFinite &&
        allRotValid &&
        shapes.length > 0 &&
        ee !== undefined &&
        Math.abs(ee.position[2] - 1.261) < 1e-4 &&
        aabb !== null &&
        aabb.size[2] > 1.2 &&
        isValidSvg(svgLight);

      results.push({
        domain: "3d",
        target: "dataset/urdf",
        builder: "parseUrdf + computeForwardKinematics + urdfToCadShapes",
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `links=${poses.size} eeZ=${ee?.position[2]?.toFixed(4) ?? "NaN"}m shapes=${shapes.length}`,
        notes: `joints=${robot.joints.size}, det(R)=1=${allRotValid}, spanZ=${aabb?.size[2]?.toFixed(3)}m`,
        durationMs: Math.round(performance.now() - t0),
        metrics: {
          linkCount: poses.size,
          jointCount: robot.joints.size,
          shapeCount: shapes.length,
          eeZ: ee?.position[2] ?? Number.NaN,
        },
        svgLight,
      });
    } catch (err) {
      results.push(errorCheck("dataset/urdf", "urdfToCadShapes", source, t0, err));
    }
  }

  // 8. OpenSim: opensim/double_pendulum.osim
  if (shouldRun("dataset/opensim")) {
    const t0 = performance.now();
    const source = "opensim-org/double_pendulum.osim";
    try {
      const text = await loadCachedText(
        "opensim/double_pendulum.osim",
        "https://raw.githubusercontent.com/opensim-org/opensim-models/master/Models/Pendulum/double_pendulum.osim",
      );
      const doc = parseOpenSim(text, "double_pendulum.osim");
      const sim = simulateMuscleDynamics(doc, { duration: 1.0, dt: 0.01 });
      const urdfXml = openSimToUrdf(doc);
      const robot = parseUrdf(urdfXml);
      const poses = computeForwardKinematics(robot, {
        q1: sim.finalState.coordinates["q1"]?.q ?? 0,
        q2: sim.finalState.coordinates["q2"]?.q ?? 0,
      });
      const shapes = urdfToCadShapes(robot);

      const chainPts: Vec3[] = [];
      const linkBoxes: Array<{ min: Vec3; max: Vec3 }> = [];
      let allFinite = true;
      for (const pose of poses.values()) {
        if (!pose.position.every(Number.isFinite)) allFinite = false;
        chainPts.push(pose.position);
      }
      for (const s of shapes) {
        const hx = Math.max(0.03, s.dimensions.x * 0.5);
        const hy = Math.max(0.03, s.dimensions.y * 0.5);
        const hz = Math.max(0.03, s.dimensions.z * 0.5);
        linkBoxes.push({
          min: [s.origin.x - hx, s.origin.y - hy, s.origin.z - hz],
          max: [s.origin.x + hx, s.origin.y + hy, s.origin.z + hz],
        });
      }

      const aabb = computePointsAABB([], chainPts);
      const svgLight = renderIsometricWireframeSvg(
        { polylines: [chainPts], boxes: linkBoxes, points: chainPts },
        `OpenSim (${doc.bodies.length} bodies)`,
      );

      const pass =
        allFinite &&
        doc.bodies.length === 2 &&
        sim.time.length === 101 &&
        shapes.length > 0 &&
        aabb !== null &&
        Math.max(...aabb.size) > 0.1 &&
        isValidSvg(svgLight);

      results.push({
        domain: "3d",
        target: "dataset/opensim",
        builder: "parseOpenSim + openSimToUrdf + urdfToCadShapes",
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `bodies=${doc.bodies.length} links=${poses.size} simSteps=${sim.time.length}`,
        notes: `q1_end=${(sim.finalState.coordinates["q1"]?.q ?? 0).toFixed(3)}, q2_end=${(sim.finalState.coordinates["q2"]?.q ?? 0).toFixed(3)}`,
        durationMs: Math.round(performance.now() - t0),
        metrics: {
          bodyCount: doc.bodies.length,
          jointCount: doc.joints.length,
          shapeCount: shapes.length,
          simSteps: sim.time.length,
        },
        svgLight,
      });
    } catch (err) {
      results.push(errorCheck("dataset/opensim", "openSimToUrdf", source, t0, err));
    }
  }

  // 9. FEA: calculix/beam8p.inp
  if (shouldRun("dataset/fea")) {
    const t0 = performance.now();
    const source = "Dhondtguido/CalculiX/beam8p.inp";
    try {
      const text = await loadCachedText(
        "fea/beam8p.inp",
        "https://raw.githubusercontent.com/Dhondtguido/CalculiX/master/test/beam8p.inp",
      );
      const deck = parseInpDeck(text);
      const mesh = extractCalculixInpMesh(deck);
      const stats = validateTriangleMesh(mesh.positions, mesh.surfaceIndices, mesh.payload.normals, false);

      const svgLight = renderIsometricWireframeSvg(
        { vertices: mesh.positions, indices: mesh.surfaceIndices, edgeIndices: mesh.edgeIndices },
        `FEA (${stats.triangleCount}T)`,
      );

      const pass =
        stats.valid &&
        stats.triangleCount > 0 &&
        mesh.edgeIndices.length > 0 &&
        isNonCollapsed3DAABB(stats.aabb) &&
        isValidSvg(svgLight);

      results.push({
        domain: "3d",
        target: "dataset/fea",
        builder: "parseInpDeck + extractCalculixInpMesh",
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `nodes=${stats.vertexCount} elems=${deck.elements.size} surfTris=${stats.triangleCount}`,
        notes: `edges=${mesh.edgeIndices.length / 2}, bbox=[${stats.aabb?.size.map((v) => v.toFixed(2)).join("x")}]`,
        durationMs: Math.round(performance.now() - t0),
        metrics: {
          nodeCount: stats.vertexCount,
          elementCount: deck.elements.size,
          surfaceTriangles: stats.triangleCount,
          edgeCount: mesh.edgeIndices.length / 2,
        },
        svgLight,
      });
    } catch (err) {
      results.push(errorCheck("dataset/fea", "extractCalculixInpMesh", source, t0, err));
    }
  }

  // 10. CFD: su2/mesh_NACA0012_inv.su2
  if (shouldRun("dataset/cfd")) {
    const t0 = performance.now();
    const source = "su2code/SU2/mesh_NACA0012_inv.su2";
    try {
      const [meshText, cfgText] = await Promise.all([
        loadCachedText(
          "cfd/mesh_NACA0012_inv.su2",
          "https://raw.githubusercontent.com/su2code/TestCases/master/euler/naca0012/mesh_NACA0012_inv.su2",
        ),
        loadCachedText(
          "cfd/inv_NACA0012.cfg",
          "https://raw.githubusercontent.com/su2code/SU2/master/TestCases/euler/naca0012/inv_NACA0012.cfg",
        ),
      ]);
      const cfg = parseSu2Config(cfgText);
      const parsedSurface = parseSu2MeshSurface(meshText, ["airfoil"]);

      if (!parsedSurface) {
        results.push({
          domain: "3d",
          target: "dataset/cfd",
          builder: "parseSu2MeshSurface + parseSu2Config",
          source,
          status: "FAIL",
          keyMetric: "mesh=null (NDIME=2 unsupported by parseSu2MeshSurface)",
          notes: `parseSu2MeshSurface() returned null on real SU2 mesh_NACA0012_inv.su2 (NDIME=2, NPOIN=5233, NELEM=10216); solver=${cfg.mathProblem ?? "unknown"}, M=${cfg.machNumber ?? "?"}`,
          durationMs: Math.round(performance.now() - t0),
          metrics: {
            meshParsed: false,
            cfgMarkers: cfg.markers.size,
            machNumber: cfg.machNumber ?? Number.NaN,
          },
        });
      } else {
        const stats = validateTriangleMesh(parsedSurface.positions, parsedSurface.indices, undefined, false);
        const svgLight = renderIsometricWireframeSvg(
          { vertices: parsedSurface.positions, indices: parsedSurface.indices },
          `CFD (${stats.triangleCount}T)`,
        );
        const pass =
          stats.valid && stats.triangleCount > 0 && isNonCollapsed3DAABB(stats.aabb, true) && isValidSvg(svgLight);
        results.push({
          domain: "3d",
          target: "dataset/cfd",
          builder: "parseSu2MeshSurface",
          source,
          status: pass ? "PASS" : "FAIL",
          keyMetric: `verts=${stats.vertexCount} tris=${stats.triangleCount}`,
          notes: `bbox=[${stats.aabb?.size.map((v) => v.toFixed(2)).join("x")}]`,
          durationMs: Math.round(performance.now() - t0),
          metrics: {
            vertexCount: stats.vertexCount,
            triangleCount: stats.triangleCount,
          },
          svgLight,
        });
      }
    } catch (err) {
      results.push(errorCheck("dataset/cfd", "parseSu2MeshSurface", source, t0, err));
    }
  }

  // 11. Gerber: tracespace/arduino-uno.cmp
  if (shouldRun("dataset/gerber")) {
    const t0 = performance.now();
    const source = "tracespace/arduino-uno.cmp";
    try {
      const text = await loadCachedText(
        "gerber/arduino-uno.cmp",
        "https://raw.githubusercontent.com/tracespace/tracespace/main/packages/fixtures/boards/arduino-uno/arduino-uno.cmp",
      );
      const doc = parseGerber(text, "arduino-uno.cmp");
      const geom = lowerGerberToGeometry(doc);
      const scene = buildGerber3dScene(
        {
          strokes: geom.strokes,
          flashes: geom.flashes,
          regions: geom.regions
            .map((r) => ({ points: (r.contours[0] ?? []).map((seg) => seg.start) }))
            .filter((r) => r.points.length >= 3),
          bbox: geom.boundingBox,
        },
        { detailLevel: "low", solderMaskColor: "blue" },
      );

      let allValid = scene.components.length >= 2;
      const meshList: Array<{ vertices: ArrayLike<number>; indices: ArrayLike<number> }> = [];
      let totalTris = 0;
      for (const comp of scene.components) {
        const pm = comp.proceduralMesh;
        const mStats = validateTriangleMesh(pm.vertices, pm.indices, pm.normals, true);
        if (!mStats.valid) allValid = false;
        totalTris += mStats.triangleCount;
        meshList.push({ vertices: pm.vertices, indices: pm.indices });
      }
      const merged = mergeTriangleMeshes(meshList);
      const mergedStats = validateTriangleMesh(merged.vertices, merged.indices, undefined, false);
      const svgLight = renderIsometricWireframeSvg(
        { vertices: merged.vertices, indices: merged.indices },
        `Gerber (${totalTris}T)`,
      );

      const pass = allValid && totalTris > 0 && isNonCollapsed3DAABB(mergedStats.aabb) && isValidSvg(svgLight);

      results.push({
        domain: "3d",
        target: "dataset/gerber",
        builder: "parseGerber + lowerGerberToGeometry + buildGerber3dScene",
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `parts=${scene.components.length} tris=${totalTris} traces=${geom.traceCount}`,
        notes: `flashes=${geom.padCount}, board=${geom.boundingBox.width.toFixed(1)}x${geom.boundingBox.height.toFixed(1)}mm`,
        durationMs: Math.round(performance.now() - t0),
        metrics: {
          components: scene.components.length,
          triangleCount: totalTris,
          vertexCount: mergedStats.vertexCount,
          traceCount: geom.traceCount,
          padCount: geom.padCount,
        },
        svgLight,
      });
    } catch (err) {
      results.push(errorCheck("dataset/gerber", "buildGerber3dScene", source, t0, err));
    }
  }

  // 12. PDB: biopython/1A8O.pdb
  if (shouldRun("dataset/pdb")) {
    const t0 = performance.now();
    const source = "biopython/1A8O.pdb";
    try {
      const text = await loadCachedText(
        "pdb/1A8O.pdb",
        "https://raw.githubusercontent.com/biopython/biopython/master/Tests/PDB/1A8O.pdb",
      );
      const structure = parsePdb(text);
      const bio = solveProteinBiophysics(structure);

      const combinedAtoms = [...structure.atoms, ...structure.hetAtoms];
      const allPts: Vec3[] = [];
      let allFinite = combinedAtoms.length > 0;
      for (const a of combinedAtoms) {
        if (!Number.isFinite(a.x) || !Number.isFinite(a.y) || !Number.isFinite(a.z)) {
          allFinite = false;
          break;
        }
        allPts.push([a.x, a.y, a.z]);
      }
      const backbone: Vec3[] = bio.caAtoms.map((a) => [a.x, a.y, a.z]);
      const aabb = allFinite ? computePointsAABB([], allPts) : null;
      const svgLight = renderIsometricWireframeSvg(
        { polylines: [backbone], points: allPts },
        `PDB 1A8O (${allPts.length} atoms)`,
      );

      const pass =
        allFinite &&
        allPts.length === 644 &&
        backbone.length === 66 &&
        isNonCollapsed3DAABB(aabb) &&
        bio.radiusOfGyration > 8 &&
        isValidSvg(svgLight);

      results.push({
        domain: "3d",
        target: "dataset/pdb",
        builder: "parsePdb + solveProteinBiophysics",
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `atoms=${allPts.length} CA=${backbone.length} Rg=${bio.radiusOfGyration.toFixed(2)}A`,
        notes: `bbox=[${aabb?.size.map((v) => v.toFixed(1)).join("x")}]A, res=${bio.residueCount}`,
        durationMs: Math.round(performance.now() - t0),
        metrics: {
          atomCount: allPts.length,
          caCount: backbone.length,
          radiusOfGyrationA: bio.radiusOfGyration,
        },
        svgLight,
      });
    } catch (err) {
      results.push(errorCheck("dataset/pdb", "parsePdb", source, t0, err));
    }
  }

  // 13. IUCr CIF: biopython/1A8O.cif
  if (shouldRun("dataset/iucr-cif")) {
    const t0 = performance.now();
    const source = "biopython/1A8O.cif";
    try {
      const text = await loadCachedText(
        "iucr-cif/1A8O.cif",
        "https://raw.githubusercontent.com/biopython/biopython/master/Tests/PDB/1A8O.cif",
      );
      const doc = parseIucrCif(text);
      const sol = solveCrystalStructure(doc);

      const atomPts: Vec3[] = [];
      let allFinite = sol.expandedAtoms.length > 0;
      for (const a of sol.expandedAtoms) {
        if (!a.cart.every(Number.isFinite)) {
          allFinite = false;
          break;
        }
        atomPts.push([a.cart[0], a.cart[1], a.cart[2]]);
      }

      // Build lattice unit cell parallelepiped edges from metric matrix M
      const M = sol.metric.M;
      const va: Vec3 = [M[0][0], M[1][0], M[2][0]];
      const vb: Vec3 = [M[0][1], M[1][1], M[2][1]];
      const vc: Vec3 = [M[0][2], M[1][2], M[2][2]];
      const addV = (p: Vec3, q: Vec3): Vec3 => [p[0] + q[0], p[1] + q[1], p[2] + q[2]];
      const o: Vec3 = [0, 0, 0];
      const cellCorners: Vec3[] = [o, va, addV(va, vb), vb, vc, addV(va, vc), addV(addV(va, vb), vc), addV(vb, vc)];
      const cellPolylines: Vec3[][] = BOX_EDGE_PAIRS.map(([i, j]) => [cellCorners[i]!, cellCorners[j]!]);
      const aabb = allFinite ? computePointsAABB([], [...atomPts, ...cellCorners]) : null;
      const svgLight = renderIsometricWireframeSvg(
        { polylines: cellPolylines, points: atomPts },
        `CIF V=${sol.metric.volume.toFixed(0)}A^3`,
      );

      const pass =
        allFinite &&
        atomPts.length > 0 &&
        sol.metric.volume > 100 &&
        isNonCollapsed3DAABB(aabb) &&
        isValidSvg(svgLight);

      results.push({
        domain: "3d",
        target: "dataset/iucr-cif",
        builder: "parseIucrCif + solveCrystalStructure",
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `atoms=${atomPts.length} V=${sol.metric.volume.toFixed(1)}A^3 (${sol.metric.crystalSystem})`,
        notes:
          atomPts.length === 0
            ? `solveCrystalStructure() returned 0 atoms & default V=1A^3 on mmCIF 1A8O.cif (extractCrystalStructure ignores _cell.length_* and _atom_site.Cartn_*)`
            : `bonds=${sol.bonds.length}, cell=[${sol.structure.cell.a}x${sol.structure.cell.b}x${sol.structure.cell.c}]A`,
        durationMs: Math.round(performance.now() - t0),
        metrics: {
          expandedAtoms: atomPts.length,
          bondCount: sol.bonds.length,
          unitCellVolumeA3: sol.metric.volume,
        },
        svgLight,
      });
    } catch (err) {
      results.push(errorCheck("dataset/iucr-cif", "solveCrystalStructure", source, t0, err));
    }
  }

  // 14. NIfTI: nibabel/example4d.nii.gz
  if (shouldRun("dataset/nifti")) {
    const t0 = performance.now();
    const source = "nipy/nibabel/example4d.nii.gz";
    try {
      const gzBytes = await loadCachedBinary(
        "nifti/example4d.nii.gz",
        "https://raw.githubusercontent.com/nipy/nibabel/master/nibabel/tests/data/example4d.nii.gz",
      );
      const niiBytes = new Uint8Array(gunzipSync(gzBytes));
      const doc = parseNifti(niiBytes, "example4d.nii");
      const surf = extractIsoSurfaceMesh(doc, { isoValue: 350 });

      const flatV = new Float32Array(surf.verticesRAS.length * 3);
      for (let i = 0; i < surf.verticesRAS.length; i++) {
        const p = surf.verticesRAS[i]!;
        flatV[i * 3] = p[0];
        flatV[i * 3 + 1] = p[1];
        flatV[i * 3 + 2] = p[2];
      }
      const flatI = new Uint32Array(surf.triangles.length * 3);
      for (let i = 0; i < surf.triangles.length; i++) {
        const tri = surf.triangles[i]!;
        flatI[i * 3] = tri[0];
        flatI[i * 3 + 1] = tri[1];
        flatI[i * 3 + 2] = tri[2];
      }
      const flatN = new Float32Array(surf.normals.length * 3);
      for (let i = 0; i < surf.normals.length; i++) {
        const n = surf.normals[i]!;
        flatN[i * 3] = n[0];
        flatN[i * 3 + 1] = n[1];
        flatN[i * 3 + 2] = n[2];
      }

      const stats = validateTriangleMesh(flatV, flatI, flatN, false);
      const svgLight = renderIsometricWireframeSvg(
        { vertices: flatV, indices: flatI },
        `NIfTI (${stats.triangleCount}T)`,
      );

      const pass =
        stats.valid &&
        stats.triangleCount > 0 &&
        surf.foregroundVoxelCount > 0 &&
        surf.totalVolumeMm3 > 0 &&
        surf.surfaceAreaMm2 > 0 &&
        isNonCollapsed3DAABB(stats.aabb) &&
        isValidSvg(svgLight);

      results.push({
        domain: "3d",
        target: "dataset/nifti",
        builder: "parseNifti + extractIsoSurfaceMesh",
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `tris=${stats.triangleCount} vol=${surf.totalVolumeMm3.toFixed(0)}mm3`,
        notes: `fgVox=${surf.foregroundVoxelCount}, area=${surf.surfaceAreaMm2.toFixed(0)}mm2, tetV=${surf.tetrahedralVolumeMm3.toFixed(0)}mm3`,
        durationMs: Math.round(performance.now() - t0),
        metrics: {
          vertexCount: stats.vertexCount,
          triangleCount: stats.triangleCount,
          foregroundVoxels: surf.foregroundVoxelCount,
          volumeMm3: surf.totalVolumeMm3,
          surfaceAreaMm2: surf.surfaceAreaMm2,
        },
        svgLight,
      });
    } catch (err) {
      results.push(errorCheck("dataset/nifti", "extractIsoSurfaceMesh", source, t0, err));
    }
  }

  // 15. OpenDRIVE: esmini/straight_500m.xodr
  if (shouldRun("dataset/opendrive")) {
    const t0 = performance.now();
    const source = "esmini/straight_500m.xodr";
    try {
      const text = await loadCachedText(
        "opendrive/straight_500m.xodr",
        "https://raw.githubusercontent.com/esmini/esmini/master/resources/xodr/straight_500m.xodr",
      );
      const doc = parseOpenDrive(text, "straight_500m.xodr");
      const road = doc.roads[0];
      if (!road) throw new Error("Missing road in OpenDRIVE document");
      const track = sampleRoadTrack(road, 10);
      const ls = road.lanes.laneSections[0];
      const leftWidth = ls?.leftLanes.reduce((s, l) => s + (l.widthRecords[0]?.a ?? 0), 0) ?? 3.5;
      const rightWidth = ls?.rightLanes.reduce((s, l) => s + (l.widthRecords[0]?.a ?? 0), 0) ?? 3.5;

      const centerLine: Vec3[] = [];
      const leftEdge: Vec3[] = [];
      const rightEdge: Vec3[] = [];
      let allFinite = track.length > 0;
      for (const pt of track) {
        if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y) || !Number.isFinite(pt.z) || !Number.isFinite(pt.hdg)) {
          allFinite = false;
          break;
        }
        const nx = -Math.sin(pt.hdg);
        const ny = Math.cos(pt.hdg);
        centerLine.push([pt.x, pt.y, pt.z]);
        leftEdge.push([pt.x + nx * leftWidth, pt.y + ny * leftWidth, pt.z]);
        rightEdge.push([pt.x - nx * rightWidth, pt.y - ny * rightWidth, pt.z]);
      }

      const aabb = allFinite ? computePointsAABB([], [...leftEdge, ...rightEdge]) : null;
      const svgLight = renderIsometricWireframeSvg(
        { polylines: [leftEdge, centerLine, rightEdge] },
        `XODR L=${road.length.toFixed(0)}m`,
      );

      const pass =
        allFinite &&
        track.length === 51 &&
        isNonCollapsed3DAABB(aabb, true) &&
        Math.abs((aabb?.size[0] ?? 0) - 500) < 1e-6 &&
        isValidSvg(svgLight);

      results.push({
        domain: "3d",
        target: "dataset/opendrive",
        builder: "parseOpenDrive + sampleRoadTrack",
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `trackPts=${track.length} span=[${aabb?.size.map((v) => v.toFixed(1)).join("x")}]m`,
        notes: `lanes=${ls?.leftLanes.length ?? 0}+1+${ls?.rightLanes.length ?? 0}, width=${(leftWidth + rightWidth).toFixed(2)}m`,
        durationMs: Math.round(performance.now() - t0),
        metrics: {
          trackPoints: track.length,
          roadLengthM: road.length,
          totalWidthM: leftWidth + rightWidth,
        },
        svgLight,
      });
    } catch (err) {
      results.push(errorCheck("dataset/opendrive", "sampleRoadTrack", source, t0, err));
    }
  }

  // 16. LAS: lasio/sample.las (CWLS well log projected to 3D borehole log trajectory)
  if (shouldRun("dataset/las")) {
    const t0 = performance.now();
    const source = "kinverarity1/lasio/sample.las";
    try {
      const text = await loadCachedText(
        "las/sample.las",
        "https://raw.githubusercontent.com/kinverarity1/lasio/master/tests/examples/sample.las",
      );
      const doc = parseLas(text);
      const dataset = lasToDataset(doc);
      const dtIdx = doc.curves.findIndex((c) => c.mnemonic === "DT");
      const rhobIdx = doc.curves.findIndex((c) => c.mnemonic === "RHOB");

      const pts3d: Vec3[] = [];
      let allFinite = doc.rows.length > 0;
      for (const row of doc.rows) {
        const depth = row[0]!;
        const dt = dtIdx >= 0 ? row[dtIdx]! : 0;
        const rhob = rhobIdx >= 0 ? row[rhobIdx]! : 0;
        if (!Number.isFinite(depth) || !Number.isFinite(dt) || !Number.isFinite(rhob)) {
          allFinite = false;
          break;
        }
        pts3d.push([dt, rhob, -depth]);
      }

      const aabb = allFinite ? computePointsAABB([], pts3d) : null;
      const svgLight = renderIsometricWireframeSvg(
        { polylines: [pts3d], points: pts3d },
        `LAS (${doc.rows.length}x${doc.curves.length})`,
      );

      const pass =
        allFinite &&
        doc.rows.length === 3 &&
        doc.curves.length === 8 &&
        dataset.series.length === 7 &&
        aabb !== null &&
        aabb.size[2] > 0 &&
        isValidSvg(svgLight);

      results.push({
        domain: "3d",
        target: "dataset/las",
        builder: "parseLas + lasToDataset",
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `rows=${doc.rows.length} curves=${doc.curves.length} dZ=${aabb?.size[2]?.toFixed(2) ?? "NaN"}m`,
        notes: `CWLS v${doc.version}, depthSpan=[${aabb?.min[2]?.toFixed(2)}..${aabb?.max[2]?.toFixed(2)}]m`,
        durationMs: Math.round(performance.now() - t0),
        metrics: {
          rows: doc.rows.length,
          curves: doc.curves.length,
          depthSpanM: aabb?.size[2] ?? Number.NaN,
        },
        svgLight,
      });
    } catch (err) {
      results.push(errorCheck("dataset/las", "parseLas", source, t0, err));
    }
  }

  return results;
}

// ── Public Entrypoint ────────────────────────────────────────────────────────

export async function run3DRenderingSuite(options?: { filter?: Set<string> }): Promise<RenderCheckResult[]> {
  const filter = options?.filter && options.filter.size > 0 ? options.filter : null;
  const primitiveResults = runCadPrimitiveChecks(filter);
  const compilerResults = await runCadCompilerChecks(filter);
  const datasetResults = await runDatasetChecks(filter);
  return [...primitiveResults, ...compilerResults, ...datasetResults];
}

// ── CLI Runner ───────────────────────────────────────────────────────────────

function parseCliArgs(argv: string[]): { filter?: Set<string>; jsonPath?: string; htmlPath?: string } {
  const out: { filter?: Set<string>; jsonPath?: string; htmlPath?: string } = {};
  for (const arg of argv) {
    if (arg.startsWith("--filter=")) {
      const items = arg
        .slice("--filter=".length)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (items.length > 0) out.filter = new Set(items);
    } else if (arg.startsWith("--json=")) {
      out.jsonPath = arg.slice("--json=".length);
    } else if (arg.startsWith("--html=")) {
      out.htmlPath = arg.slice("--html=".length);
    }
  }
  return out;
}

function buildHtmlGallery(results: RenderCheckResult[]): string {
  const cards = results
    .map((r) => {
      const badgeColor = r.status === "PASS" ? "#16a34a" : r.status === "FAIL" ? "#dc2626" : "#d97706";
      return `<div style="border:1px solid #cbd5e1;border-radius:8px;padding:10px;background:#fff;display:flex;flex-direction:column;gap:6px">
        <div style="display:flex;justify-content:space-between;align-items:center;font-family:monospace;font-size:12px">
          <strong>${r.target}</strong>
          <span style="color:#fff;background:${badgeColor};padding:2px 6px;border-radius:4px;font-size:11px">${r.status}</span>
        </div>
        <div>${r.svgLight ?? "<div style='height:180px;display:flex;align-items:center;justify-content:center;background:#fef2f2;color:#b91c1c;font-family:monospace;font-size:11px'>No 3D SVG</div>"}</div>
        <div style="font-family:monospace;font-size:11px;color:#0f172a">${r.keyMetric}</div>
        <div style="font-family:monospace;font-size:10px;color:#475569">${r.notes}</div>
      </div>`;
    })
    .join("\n");
  return `<!doctype html><html><head><meta charset="utf-8"><title>3D Rendering Verification Gallery</title></head>
<body style="font-family:system-ui,sans-serif;background:#f1f5f9;margin:20px">
<h2>ModelScript 3D Rendering Verification (${results.filter((r) => r.status === "PASS").length}/${results.length} PASS)</h2>
<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(270px,1fr));gap:14px">${cards}</div>
</body></html>`;
}

const isDirectExecution =
  typeof process !== "undefined" &&
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectExecution) {
  const args = parseCliArgs(process.argv.slice(2));
  const results = await run3DRenderingSuite(args.filter !== undefined ? { filter: args.filter } : {});

  let passed = 0;
  let failed = 0;
  let errored = 0;
  let skipped = 0;

  console.log("\nTarget                        Status  Time   Key Metric");
  console.log("----------------------------  ------  -----  ------------------------------------------------");
  for (const r of results) {
    if (r.status === "PASS") passed++;
    else if (r.status === "FAIL") failed++;
    else if (r.status === "ERROR") errored++;
    else skipped++;

    const line = `${r.target.padEnd(28)}  ${r.status.padEnd(6)}  ${String(r.durationMs + "ms").padStart(5)}  ${r.keyMetric}`;
    console.log(line);
    if (r.status !== "PASS") {
      console.log(`   -> notes: ${r.notes}`);
    }
  }
  console.log("----------------------------  ------  -----  ------------------------------------------------");
  console.log(`Total: ${results.length} | PASS: ${passed} | FAIL: ${failed} | ERROR: ${errored} | SKIP: ${skipped}\n`);

  if (args.jsonPath) {
    const outPath = path.resolve(REPO_ROOT, args.jsonPath);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(results, null, 2), "utf8");
  }
  if (args.htmlPath) {
    const outPath = path.resolve(REPO_ROOT, args.htmlPath);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, buildHtmlGallery(results), "utf8");
  }

  process.exit(failed > 0 || errored > 0 ? 1 : 0);
}
