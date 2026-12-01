// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Extra 3D Geometry, Spatial & Multiphysics Rendering Verification Runner
 *
 * Quantitatively verifies 6 additional 3D geometry/spatial rendering pipelines
 * beyond `verify-rendering-3d.ts`:
 *   1. `extra3d/gdsii`: 3D CMOS layer stackup extrusion & per-layer meshes from `alm.gds`
 *   2. `extra3d/gcode`: 3D CNC toolpath XYZ trajectory & rapid/cut bounds from `arcspiral.ngc`
 *   3. `extra3d/febio`: 3D hyperelastic tet4 surface mesh & deformed/reference volume check from `te02.feb`
 *   4. `extra3d/nec2`: 3D wire antenna segments + 3D radiation pattern lobe sampling from `example1.nec`
 *   5. `extra3d/kicad`: 3D PCB board/footprint/copper stackup from `@modelscript/kicad` + `@modelscript/cad/ecad`
 *   6. `extra3d/modelica-multibody`: 3D CAD binding/kinematic assembly scene from `@modelscript/cad` + `@modelscript/modelica`
 *
 * Exports `run3DExtraRenderingSuite` returning `RenderCheckResult[]` with `domain: "3d"`,
 * finite 3D metrics, strict bounds/index/NaN checks, and an isometric wireframe `<svg ...>`
 * preview (`svgLight`) with finite positive `viewBox` and zero `NaN`/`Infinity`.
 *
 * Usage:
 *   npx tsx --tsconfig /dev/null scripts/bench/verify-rendering-3d-extra.ts
 *   npx tsx --tsconfig /dev/null scripts/bench/verify-rendering-3d-extra.ts --filter=extra3d/gdsii,extra3d/febio
 */

import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  AnimationController,
  ManifoldWorker,
  assembly,
  box,
  composeTransformMatrix,
  computeMeshVolumeAndArea,
  computeSolidAABB,
  cylinder,
  parseCadBindings,
  part,
  patchModelicaAssemblyJoint,
  patchModelicaCadAnnotation,
  quaternionFromEuler,
  rotate,
  translate,
  verifyAssemblyClearance,
  type AnimationBinding,
  type Assembly,
  type PartEntry,
  type Solid,
} from "@modelscript/cad";
import { buildPcb3dScene } from "@modelscript/cad/ecad";
import { computeElementJacobianDeterminant, parseFebio, solveHyperelasticMechanics } from "@modelscript/febio";
import { parseGCode, simulateToolpath, toolpathToCameraTour } from "@modelscript/gcode";
import { extractGdsiiCadScene, extrudeGdsiiTo3dStack, lowerGdsiiToGeometry, parseGdsii } from "@modelscript/gdsii";
import { kicadBoardToPcbLayout, parseKiCadBoard } from "@modelscript/kicad";
import { Context, scanModelicaStructure } from "@modelscript/modelica";
import { createWasmParser } from "@modelscript/modelica/parser";
import { expandNec2Geometry, parseNec2Deck, solveNec2Deck } from "@modelscript/nec2";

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

const require = createRequire(import.meta.url);
const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const CACHE_ROOT = path.resolve(REPO_ROOT, ".cache/golden-io");

type Vec3 = readonly [number, number, number];

interface AABB3 {
  min: [number, number, number];
  max: [number, number, number];
  size: [number, number, number];
}

interface WireframeScene {
  vertices?: ArrayLike<number>;
  indices?: ArrayLike<number>;
  edgeIndices?: ArrayLike<number>;
  polylines?: ReadonlyArray<ReadonlyArray<Vec3>>;
  points?: ReadonlyArray<Vec3>;
  boxes?: ReadonlyArray<{ min: Vec3; max: Vec3; color?: string }>;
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

// ── Shared Geometry, Matrix, Cache & SVG Helpers ─────────────────────────────

function fmtNum(v: number): string {
  return Number(v.toFixed(2)).toString();
}

function fmtSci(v: number): string {
  if (!Number.isFinite(v)) return String(v);
  if (v === 0) return "0";
  if (Math.abs(v) < 1e-3 || Math.abs(v) >= 1e5) return v.toExponential(2);
  return v.toFixed(4);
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

function isNonCollapsed3DAABB(aabb: AABB3 | null): boolean {
  if (!aabb) return false;
  const allFinite = aabb.min.every(Number.isFinite) && aabb.max.every(Number.isFinite);
  if (!allFinite) return false;
  return aabb.size[0] > 1e-9 && aabb.size[1] > 1e-9 && aabb.size[2] > 1e-9;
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
      if (fx * nx + fy * ny + fz * nz > 0) outwardCount++;
    }
  }

  return {
    valid: true,
    vertexCount,
    triangleCount,
    finiteVertices,
    finiteNormals,
    indicesInBounds,
    signedVolume: signedVol6 / 6.0,
    surfaceArea: totalArea,
    outwardNormalRatio: nonDegenTris > 0 ? outwardCount / nonDegenTris : 1,
    aabb,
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

  const aabbScreen = corners.map(toScreen);
  const aabbPath = BOX_EDGE_PAIRS.map(([i, j]) => {
    const p0 = aabbScreen[i]!;
    const p1 = aabbScreen[j]!;
    return `M${fmtNum(p0[0])} ${fmtNum(p0[1])}L${fmtNum(p1[0])} ${fmtNum(p1[1])}`;
  }).join("");
  parts.push(`<path d="${aabbPath}" fill="none" stroke="#94a3b8" stroke-width="0.7" stroke-dasharray="3 2"/>`);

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
  if (/\b(NaN|Infinity|-Infinity)\b/.test(svg)) return false;
  const vbMatch = svg.match(/viewBox="0 0 (\d+(?:\.\d+)?) (\d+(?:\.\d+)?)"/);
  if (!vbMatch) return false;
  const vw = Number(vbMatch[1]);
  const vh = Number(vbMatch[2]);
  if (!Number.isFinite(vw) || !Number.isFinite(vh) || vw <= 0 || vh <= 0) return false;
  return svg.startsWith("<svg") && svg.includes("</svg>") && (svg.includes("<path") || svg.includes("<circle"));
}

async function loadCachedText(relPath: string, url: string): Promise<string> {
  const fullPath = path.resolve(CACHE_ROOT, relPath);
  if (fs.existsSync(fullPath)) {
    const text = fs.readFileSync(fullPath, "utf8");
    if (text.length > 0) return text;
  }
  const res = await fetch(url, { headers: { "User-Agent": "modelscript-verify-3d-extra/1.0" } });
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
  const res = await fetch(url, { headers: { "User-Agent": "modelscript-verify-3d-extra/1.0" } });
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

// ── 1. GDSII 3D Layer Stackup & Extruded Geometry ────────────────────────────

async function checkGdsii3d(): Promise<RenderCheckResult> {
  const t0 = performance.now();
  const target = "extra3d/gdsii";
  const builder = "extrudeGdsiiTo3dStack + extractGdsiiCadScene";
  const source = "KLayout/testdata/gds/alm.gds";
  try {
    const bytes = await loadCachedBinary(
      "gdsii/alm.gds",
      "https://raw.githubusercontent.com/KLayout/klayout/master/testdata/gds/alm.gds",
    );
    const lib = parseGdsii(bytes);
    const geom = lowerGdsiiToGeometry(lib);
    const asm: Assembly = extrudeGdsiiTo3dStack(lib);
    const scene = extractGdsiiCadScene(lib);

    const partMeshes: Array<{ vertices: ArrayLike<number>; indices: ArrayLike<number> }> = [];
    const partBoxes: Array<{ min: Vec3; max: Vec3 }> = [];
    let totalExtrudedVol = 0;
    let totalExtrudedVerts = 0;
    let totalExtrudedTris = 0;
    let allPartsValid = asm.parts.length === geom.polygons.length && asm.parts.length > 0;

    for (const entry of asm.parts) {
      const mesh = ManifoldWorker.evaluateSolid(entry.solid);
      const stats = validateTriangleMesh(mesh.vertices, mesh.indices, mesh.normals, true);
      const { volume } = computeMeshVolumeAndArea(mesh);
      const aabb = computeSolidAABB(entry.solid);
      if (!stats.valid || stats.signedVolume <= 0 || !isNonCollapsed3DAABB(stats.aabb)) {
        allPartsValid = false;
      }
      if (!Number.isFinite(volume) || volume <= 0 || !aabb.min.every(Number.isFinite)) {
        allPartsValid = false;
      }
      totalExtrudedVol += volume;
      totalExtrudedVerts += stats.vertexCount;
      totalExtrudedTris += stats.triangleCount;
      partMeshes.push({ vertices: mesh.vertices, indices: mesh.indices });
      partBoxes.push({ min: aabb.min, max: aabb.max });
    }

    const mergedExtruded = mergeTriangleMeshes(partMeshes);
    const mergedExtrudedStats = validateTriangleMesh(mergedExtruded.vertices, mergedExtruded.indices, undefined, false);

    let sceneMeshesValid = scene.components.length >= 4;
    let sceneTris = 0;
    for (const comp of scene.components) {
      const pm = comp.proceduralMesh;
      const mStats = validateTriangleMesh(pm.vertices, pm.indices, pm.normals, true);
      if (!mStats.valid || !isNonCollapsed3DAABB(mStats.aabb)) {
        sceneMeshesValid = false;
      }
      sceneTris += mStats.triangleCount;
    }

    const svgLight = renderIsometricWireframeSvg(
      { vertices: mergedExtruded.vertices, indices: mergedExtruded.indices, boxes: partBoxes },
      `GDSII (${asm.parts.length} prisms)`,
    );

    const layerCount = Object.keys(geom.areaByLayerUm2).length;
    const pass =
      allPartsValid &&
      sceneMeshesValid &&
      mergedExtrudedStats.valid &&
      isNonCollapsed3DAABB(mergedExtrudedStats.aabb) &&
      geom.polygons.length === 50 &&
      layerCount === 4 &&
      totalExtrudedVol > 0 &&
      scene.tour !== null &&
      isValidSvg(svgLight);

    return {
      domain: "3d",
      target,
      builder,
      source,
      status: pass ? "PASS" : "FAIL",
      keyMetric: `prisms=${asm.parts.length} layers=${layerCount} V=${totalExtrudedVol.toFixed(3)}um3 tris=${totalExtrudedTris}`,
      notes: `area=${geom.totalAreaUm2.toFixed(4)}um2, sceneParts=${scene.components.length} (${sceneTris}T), bbox=${mergedExtrudedStats.aabb?.size.map((v) => v.toFixed(2)).join("x")}um`,
      durationMs: Math.round(performance.now() - t0),
      metrics: {
        polygonCount: geom.polygons.length,
        layerCount,
        partCount: asm.parts.length,
        totalExtrudedVolumeUm3: totalExtrudedVol,
        extrudedVertices: totalExtrudedVerts,
        extrudedTriangles: totalExtrudedTris,
        sceneComponents: scene.components.length,
        sceneTriangles: sceneTris,
      },
      svgLight,
    };
  } catch (err) {
    return errorCheck(target, builder, source, t0, err);
  }
}

// ── 2. G-Code 3D CNC Toolpath Trajectory & Bounds ────────────────────────────

async function checkGCode3d(): Promise<RenderCheckResult> {
  const t0 = performance.now();
  const target = "extra3d/gcode";
  const builder = "parseGCode + simulateToolpath + toolpathToCameraTour";
  const source = "LinuxCNC/nc_files/arcspiral.ngc";
  try {
    const text = await loadCachedText(
      "gcode/arcspiral.ngc",
      "https://raw.githubusercontent.com/LinuxCNC/linuxcnc/master/nc_files/arcspiral.ngc",
    );
    const prog = parseGCode(text, "arcspiral.ngc");
    const sim = simulateToolpath(prog);
    const tour = toolpathToCameraTour(sim, "arcspiral");

    const polylines: Vec3[][] = [];
    const rapidPts: Vec3[] = [];
    const cutPts: Vec3[] = [];

    for (const seg of sim.segments) {
      if (seg.kind === "dwell") continue;
      if (seg.kind === "arc_cw" || seg.kind === "arc_ccw") {
        if (seg.center && seg.radiusMm && seg.sweepAngleRad) {
          const steps = Math.max(4, Math.min(24, Math.ceil((seg.sweepAngleRad / (Math.PI / 2)) * 8)));
          const isCw = seg.kind === "arc_cw";
          const plane = seg.plane ?? "G17";
          const pts: Vec3[] = [];
          for (let i = 0; i <= steps; i++) {
            const frac = i / steps;
            let p: Vec3;
            if (plane === "G17") {
              const a0 = Math.atan2(seg.start.y - seg.center.y, seg.start.x - seg.center.x);
              const a = isCw ? a0 - frac * seg.sweepAngleRad : a0 + frac * seg.sweepAngleRad;
              p = [
                seg.center.x + seg.radiusMm * Math.cos(a),
                seg.center.y + seg.radiusMm * Math.sin(a),
                seg.start.z + frac * (seg.end.z - seg.start.z),
              ];
            } else if (plane === "G18") {
              const a0 = Math.atan2(seg.start.x - seg.center.x, seg.start.z - seg.center.z);
              const a = isCw ? a0 - frac * seg.sweepAngleRad : a0 + frac * seg.sweepAngleRad;
              p = [
                seg.center.x + seg.radiusMm * Math.sin(a),
                seg.start.y + frac * (seg.end.y - seg.start.y),
                seg.center.z + seg.radiusMm * Math.cos(a),
              ];
            } else {
              const a0 = Math.atan2(seg.start.z - seg.center.z, seg.start.y - seg.center.y);
              const a = isCw ? a0 - frac * seg.sweepAngleRad : a0 + frac * seg.sweepAngleRad;
              p = [
                seg.start.x + frac * (seg.end.x - seg.start.x),
                seg.center.y + seg.radiusMm * Math.cos(a),
                seg.center.z + seg.radiusMm * Math.sin(a),
              ];
            }
            pts.push(p);
            cutPts.push(p);
          }
          polylines.push(pts);
          continue;
        }
      }

      const p0: Vec3 = [seg.start.x, seg.start.y, seg.start.z];
      const p1: Vec3 = [seg.end.x, seg.end.y, seg.end.z];
      polylines.push([p0, p1]);
      if (seg.kind === "rapid") {
        rapidPts.push(p0, p1);
      } else {
        cutPts.push(p0, p1);
      }
    }

    const rapidAABB = computePointsAABB([], rapidPts);
    const cutAABB = computePointsAABB([], cutPts);
    const totalAABB = computePointsAABB([], [...rapidPts, ...cutPts]);
    const simBB = sim.boundingBox;

    const boundsMatch =
      totalAABB !== null &&
      Math.abs(totalAABB.min[0] - simBB.minX) < 0.5 &&
      Math.abs(totalAABB.max[0] - simBB.maxX) < 0.5 &&
      Math.abs(totalAABB.min[1] - simBB.minY) < 0.5 &&
      Math.abs(totalAABB.max[1] - simBB.maxY) < 0.5 &&
      Math.abs(totalAABB.min[2] - simBB.minZ) < 1e-4 &&
      Math.abs(totalAABB.max[2] - simBB.maxZ) < 1e-4;

    const boxes: Array<{ min: Vec3; max: Vec3 }> = [];
    if (rapidAABB) boxes.push({ min: rapidAABB.min, max: rapidAABB.max });
    if (cutAABB) boxes.push({ min: cutAABB.min, max: cutAABB.max });

    const svgLight = renderIsometricWireframeSvg({ polylines, boxes }, `GCode (${sim.segments.length} segs)`);

    const pass =
      prog.parseErrors.length === 0 &&
      sim.segments.length === 1003 &&
      rapidAABB !== null &&
      cutAABB !== null &&
      isNonCollapsed3DAABB(totalAABB) &&
      boundsMatch &&
      cutAABB.min[2] < rapidAABB.max[2] &&
      sim.cuttingLengthMm > 2500 &&
      sim.rapidLengthMm > 100 &&
      tour !== null &&
      tour.stops.length >= 4 &&
      isValidSvg(svgLight);

    return {
      domain: "3d",
      target,
      builder,
      source,
      status: pass ? "PASS" : "FAIL",
      keyMetric: `segs=${sim.segments.length} cut=${sim.cuttingLengthMm.toFixed(1)}mm rapid=${sim.rapidLengthMm.toFixed(1)}mm`,
      notes: `box=[${simBB.minX.toFixed(1)}..${simBB.maxX.toFixed(1)}]x[${simBB.minY.toFixed(1)}..${simBB.maxY.toFixed(1)}]x[${simBB.minZ.toFixed(2)}..${simBB.maxZ.toFixed(2)}]mm, tour=${tour?.stops.length ?? 0}`,
      durationMs: Math.round(performance.now() - t0),
      metrics: {
        segmentCount: sim.segments.length,
        rapidLengthMm: sim.rapidLengthMm,
        cuttingLengthMm: sim.cuttingLengthMm,
        totalLengthMm: sim.totalLengthMm,
        minZMm: simBB.minZ,
        maxZMm: simBB.maxZ,
        cutMinZMm: cutAABB?.min[2] ?? Number.NaN,
        rapidMaxZMm: rapidAABB?.max[2] ?? Number.NaN,
      },
      svgLight,
    };
  } catch (err) {
    return errorCheck(target, builder, source, t0, err);
  }
}

// ── 3. FEBio 3D Hyperelastic Tet4 Surface Mesh & Deformed/Reference Volume ───

async function checkFebio3d(): Promise<RenderCheckResult> {
  const t0 = performance.now();
  const target = "extra3d/febio";
  const builder = "parseFebio + solveHyperelasticMechanics (tet4 surface)";
  const source = "febiosoftware/TestSuite/Verify/te02.feb";
  try {
    const text = await loadCachedText(
      "febio/te02.feb",
      "https://raw.githubusercontent.com/febiosoftware/TestSuite/master/Verify/te02.feb",
    );
    const doc = parseFebio(text);
    const targetJ = 1.05;
    const mechRef = solveHyperelasticMechanics(doc, { stretch: 1.0, volumeRatioJ: 1.0 });
    const mechDef = solveHyperelasticMechanics(doc, { stretch: 1.25, volumeRatioJ: targetJ });

    const nodeIdxById = new Map<string, number>();
    const refNodesMap = new Map<string, (typeof doc.nodes)[number]>();
    const defNodesMap = new Map<string, (typeof doc.nodes)[number]>();
    const dispById = new Map<string, (typeof mechDef.nodalDisplacements)[number]>();
    for (const d of mechDef.nodalDisplacements) {
      dispById.set(d.nodeId, d);
    }

    const refVertices: number[] = [];
    const defVertices: number[] = [];
    doc.nodes.forEach((n, idx) => {
      nodeIdxById.set(n.id, idx);
      refNodesMap.set(n.id, n);
      refVertices.push(n.x, n.y, n.z);
      const d = dispById.get(n.id);
      const dx = n.x + (d?.ux ?? 0);
      const dy = n.y + (d?.uy ?? 0);
      const dz = n.z + (d?.uz ?? 0);
      defVertices.push(dx, dy, dz);
      defNodesMap.set(n.id, { ...n, x: dx, y: dy, z: dz });
    });

    // Extract exterior boundary faces of tet4 elements and orient outward
    const faceTable = new Map<string, { a: number; b: number; c: number; opp: number; count: number }>();
    const tetFaces: ReadonlyArray<readonly [number, number, number, number]> = [
      [0, 1, 2, 3],
      [0, 1, 3, 2],
      [1, 2, 3, 0],
      [0, 2, 3, 1],
    ];

    let defTetVolSum = 0;
    let defInvertedCount = 0;

    for (const el of doc.elements) {
      if (el.type !== "tet4" || el.nodeIds.length < 4) continue;
      const detDef = computeElementJacobianDeterminant(el, defNodesMap) ?? 0;
      if (detDef <= 1e-12) defInvertedCount++;
      defTetVolSum += detDef / 6.0;

      const nIdx = el.nodeIds.map((id) => nodeIdxById.get(id) ?? -1);
      if (nIdx.some((k) => k < 0)) continue;

      for (const [ia, ib, ic, io] of tetFaces) {
        const a = nIdx[ia]!;
        const b = nIdx[ib]!;
        const c = nIdx[ic]!;
        const opp = nIdx[io]!;
        const sorted = [a, b, c].sort((u, v) => u - v);
        const key = `${sorted[0]}:${sorted[1]}:${sorted[2]}`;
        const existing = faceTable.get(key);
        if (existing) {
          existing.count++;
        } else {
          faceTable.set(key, { a, b, c, opp, count: 1 });
        }
      }
    }

    const boundaryIndices: number[] = [];
    for (const f of faceTable.values()) {
      if (f.count !== 1) continue;
      const ax = refVertices[f.a * 3]!,
        ay = refVertices[f.a * 3 + 1]!,
        az = refVertices[f.a * 3 + 2]!;
      const bx = refVertices[f.b * 3]!,
        by = refVertices[f.b * 3 + 1]!,
        bz = refVertices[f.b * 3 + 2]!;
      const cx = refVertices[f.c * 3]!,
        cy = refVertices[f.c * 3 + 1]!,
        cz = refVertices[f.c * 3 + 2]!;
      const ox = refVertices[f.opp * 3]!,
        oy = refVertices[f.opp * 3 + 1]!,
        oz = refVertices[f.opp * 3 + 2]!;

      const ux = bx - ax,
        uy = by - ay,
        uz = bz - az;
      const vx = cx - ax,
        vy = cy - ay,
        vz = cz - az;
      const nx = uy * vz - uz * vy;
      const ny = uz * vx - ux * vz;
      const nz = ux * vy - uy * vx;
      const dotOpp = nx * (ox - ax) + ny * (oy - ay) + nz * (oz - az);
      if (dotOpp > 0) {
        boundaryIndices.push(f.a, f.c, f.b);
      } else {
        boundaryIndices.push(f.a, f.b, f.c);
      }
    }

    const refStats = validateTriangleMesh(refVertices, boundaryIndices, undefined, false);
    const defStats = validateTriangleMesh(defVertices, boundaryIndices, undefined, false);
    const volRatio = refStats.signedVolume > 0 ? defStats.signedVolume / refStats.signedVolume : Number.NaN;
    const surfTetVolErr = Math.abs(defStats.signedVolume - defTetVolSum);

    const svgLight = renderIsometricWireframeSvg(
      { vertices: defVertices, indices: boundaryIndices },
      `FEBio tet4 (${refStats.triangleCount}F)`,
    );

    const pass =
      doc.elements.length === 3973 &&
      mechRef.invertedElementCount === 0 &&
      mechRef.maxDisplacementMagnitude === 0 &&
      defInvertedCount === 0 &&
      refStats.valid &&
      defStats.valid &&
      refStats.triangleCount > 0 &&
      Math.abs(mechRef.totalVolume - 20.0) < 1e-6 &&
      Math.abs(refStats.signedVolume - mechRef.totalVolume) < 1e-5 &&
      surfTetVolErr < 1e-5 &&
      defStats.signedVolume > refStats.signedVolume &&
      Math.abs(volRatio - targetJ) < 0.1 &&
      isNonCollapsed3DAABB(refStats.aabb) &&
      isNonCollapsed3DAABB(defStats.aabb) &&
      isValidSvg(svgLight);

    return {
      domain: "3d",
      target,
      builder,
      source,
      status: pass ? "PASS" : "FAIL",
      keyMetric: `Vref=${refStats.signedVolume.toFixed(3)} Vdef=${defStats.signedVolume.toFixed(3)} J=${volRatio.toFixed(4)}`,
      notes: `tets=${doc.elements.length}, surfTris=${refStats.triangleCount}, invDef=${defInvertedCount}, surfErr=${fmtSci(surfTetVolErr)}, maxDisp=${mechDef.maxDisplacementMagnitude.toFixed(3)}`,
      durationMs: Math.round(performance.now() - t0),
      metrics: {
        nodeCount: doc.nodes.length,
        tet4Count: doc.elements.length,
        surfaceTriangleCount: refStats.triangleCount,
        referenceVolume: refStats.signedVolume,
        deformedVolume: defStats.signedVolume,
        deformedTetVolume: defTetVolSum,
        surfaceTetVolumeError: surfTetVolErr,
        volumeRatio: volRatio,
        invertedDeformedElements: defInvertedCount,
        maxDisplacement: mechDef.maxDisplacementMagnitude,
      },
      svgLight,
    };
  } catch (err) {
    return errorCheck(target, builder, source, t0, err);
  }
}

// ── 4. NEC-2 3D Wire Antenna + 3D Radiation Pattern Lobe ─────────────────────

async function checkNec23d(): Promise<RenderCheckResult> {
  const t0 = performance.now();
  const target = "extra3d/nec2";
  const builder = "expandNec2Geometry + solveNec2Deck (3D radiation lobe)";
  const source = "tmolteno/necpp/example/example1.nec";
  try {
    const text = await loadCachedText(
      "nec2/example1.nec",
      "https://raw.githubusercontent.com/tmolteno/necpp/master/example/example1.nec",
    );
    const deck = parseNec2Deck(text);
    const wires = expandNec2Geometry(deck);
    const solved = solveNec2Deck(deck, {
      z0: 50.0,
      computeFarField: true,
      thetaSamples: 37,
      phiSamples: 18,
    });
    const pt = solved.points[0];
    if (!pt) throw new Error("NEC-2 solver returned no frequency result");

    // 1. Subdivide wire geometry into 3D segments
    const wirePolylines: Vec3[][] = [];
    let totalWireLengthM = 0;
    for (const w of wires) {
      const segs = Math.max(1, w.segments);
      const pts: Vec3[] = [];
      for (let k = 0; k <= segs; k++) {
        const u = k / segs;
        pts.push([w.x1 + u * (w.x2 - w.x1), w.y1 + u * (w.y2 - w.y1), w.z1 + u * (w.z2 - w.z1)]);
      }
      wirePolylines.push(pts);
      totalWireLengthM += Math.hypot(w.x2 - w.x1, w.y2 - w.y1, w.z2 - w.z1);
    }

    const currentsFinite =
      pt.segmentCurrents.length === solved.segmentCount &&
      pt.segmentCurrents.every((c) => Number.isFinite(c.re) && Number.isFinite(c.im));

    // 2. Build 3D radiation pattern lobe mesh revolved from elevation cut farField(theta)
    const ff = pt.farField;
    const nTh = ff.length;
    const nPh = 24;
    const maxDirLin = Math.max(1e-6, ...ff.map((p) => p.directivityLinear));
    const lobeScale = 0.25;

    const lobeVertices: number[] = [];
    const lobeIndices: number[] = [];
    const lobePoints: Vec3[] = [];

    for (let it = 0; it < nTh; it++) {
      const sample = ff[it]!;
      const thRad = (sample.thetaDeg * Math.PI) / 180.0;
      const r = Math.max(1e-4, (sample.directivityLinear / maxDirLin) * lobeScale);
      const sinTh = Math.sin(thRad);
      const cosTh = Math.cos(thRad);
      for (let ip = 0; ip < nPh; ip++) {
        const phRad = (ip / nPh) * 2.0 * Math.PI;
        const x = r * sinTh * Math.cos(phRad);
        const y = r * sinTh * Math.sin(phRad);
        const z = r * cosTh;
        lobeVertices.push(x, y, z);
        if (ip % 4 === 0 && it % 3 === 0) lobePoints.push([x, y, z]);
      }
    }

    for (let it = 0; it < nTh - 1; it++) {
      for (let ip = 0; ip < nPh; ip++) {
        const ipNext = (ip + 1) % nPh;
        const a = it * nPh + ip;
        const b = it * nPh + ipNext;
        const c = (it + 1) * nPh + ip;
        const d = (it + 1) * nPh + ipNext;
        // Outward winding for theta increasing from +Z (0) to -Z (pi) and phi CCW around +Z
        lobeIndices.push(a, c, d);
        lobeIndices.push(a, d, b);
      }
    }

    const lobeStats = validateTriangleMesh(lobeVertices, lobeIndices, undefined, false);
    const svgLight = renderIsometricWireframeSvg(
      { vertices: lobeVertices, indices: lobeIndices, polylines: wirePolylines, points: lobePoints },
      `NEC2 (${pt.peakDirectivityDbi.toFixed(2)}dBi)`,
    );

    const pass =
      wires.length === 1 &&
      solved.segmentCount === 7 &&
      currentsFinite &&
      nTh === 37 &&
      lobeStats.valid &&
      lobeStats.signedVolume > 0 &&
      isNonCollapsed3DAABB(lobeStats.aabb) &&
      Math.abs(pt.peakDirectivityDbi - 2.15) < 0.15 &&
      Number.isFinite(pt.feedpointImpedance.re) &&
      isValidSvg(svgLight);

    return {
      domain: "3d",
      target,
      builder,
      source,
      status: pass ? "PASS" : "FAIL",
      keyMetric: `D=${pt.peakDirectivityDbi.toFixed(2)}dBi segs=${solved.segmentCount} lobeTris=${lobeStats.triangleCount}`,
      notes: `Zin=${pt.feedpointImpedance.re.toFixed(1)}+j${pt.feedpointImpedance.im.toFixed(1)}Ohm, wireL=${totalWireLengthM.toFixed(2)}m, lobeV=${fmtSci(lobeStats.signedVolume)}`,
      durationMs: Math.round(performance.now() - t0),
      metrics: {
        wireCount: wires.length,
        segmentCount: solved.segmentCount,
        totalWireLengthM,
        farFieldSamples: nTh * nPh,
        lobeVertices: lobeStats.vertexCount,
        lobeTriangles: lobeStats.triangleCount,
        lobeVolume: lobeStats.signedVolume,
        peakDirectivityDbi: pt.peakDirectivityDbi,
        feedpointResistanceOhm: pt.feedpointImpedance.re,
      },
      svgLight,
    };
  } catch (err) {
    return errorCheck(target, builder, source, t0, err);
  }
}

// ── 5. KiCad 3D PCB Board / Footprint / Copper Stackup ───────────────────────

const SAMPLE_KICAD_PCB = `(kicad_pcb (version 20240108) (generator "pcbnew")
  (general (thickness 1.6))
  (setup
    (stackup
      (layer "F.Cu" (type "copper") (thickness 0.035))
      (layer "dielectric 1" (type "core") (thickness 1.53) (material "FR4") (epsilon_r 4.5) (loss_tangent 0.02))
      (layer "B.Cu" (type "copper") (thickness 0.035))
    )
  )
  (layers
    (0 "F.Cu" signal)
    (31 "B.Cu" signal)
    (44 "Edge.Cuts" user)
  )
  (net 0 "")
  (net 1 "GND")
  (net 2 "+3V3")
  (net 3 "USB_DM")
  (gr_line (start 104 85) (end 136 85) (layer "Edge.Cuts") (width 0.1))
  (gr_arc (start 136 85) (mid 138.83 86.17) (end 140 89) (layer "Edge.Cuts") (width 0.1))
  (gr_line (start 140 89) (end 140 111) (layer "Edge.Cuts") (width 0.1))
  (gr_arc (start 140 111) (mid 138.83 113.83) (end 136 115) (layer "Edge.Cuts") (width 0.1))
  (gr_line (start 136 115) (end 104 115) (layer "Edge.Cuts") (width 0.1))
  (gr_arc (start 104 115) (mid 101.17 113.83) (end 100 111) (layer "Edge.Cuts") (width 0.1))
  (gr_line (start 100 111) (end 100 89) (layer "Edge.Cuts") (width 0.1))
  (gr_arc (start 100 89) (mid 101.17 86.17) (end 104 85) (layer "Edge.Cuts") (width 0.1))
  (gr_rect (start 125 97) (end 129 103) (layer "Edge.Cuts") (width 0.1))
  (footprint "Package_QFP:LQFP-48_7x7mm_P0.5mm" (layer "F.Cu") (at 118 100 45)
    (property "Reference" "U1")
    (property "Value" "STM32F411")
    (pad "1" smd roundrect (at -4.3 -2.75 45) (size 1.2 0.3) (layers "F.Cu" "F.Mask") (net 2 "+3V3"))
    (pad "12" smd roundrect (at -4.3 2.75 45) (size 1.2 0.3) (layers "F.Cu" "F.Mask") (net 1 "GND"))
    (pad "25" smd roundrect (at 4.3 2.75 45) (size 1.2 0.3) (layers "F.Cu" "F.Mask") (net 3 "USB_DM"))
    (pad "36" smd roundrect (at 4.3 -2.75 45) (size 1.2 0.3) (layers "F.Cu" "F.Mask") (net 2 "+3V3"))
  )
  (footprint "Connector_USB:USB_C_Receptacle_HRO_TYPE-C-31-M-12" (layer "F.Cu") (at 137 100 90)
    (property "Reference" "J1")
    (property "Value" "USB_C")
    (pad "S1" thru_hole oval (at -4.32 0) (size 1.2 2.1) (drill oval 0.6 1.5) (layers "*.Cu" "*.Mask") (net 1 "GND"))
    (pad "S2" thru_hole oval (at 4.32 0) (size 1.2 2.1) (drill oval 0.6 1.5) (layers "*.Cu" "*.Mask") (net 1 "GND"))
    (pad "A6" smd rect (at -0.25 3.15) (size 0.3 1.1) (layers "F.Cu") (net 3 "USB_DM"))
  )
  (footprint "Capacitor_SMD:C_0805_2012Metric" (layer "F.Cu") (at 108 93)
    (property "Reference" "C1")
    (property "Value" "100nF")
    (pad "1" smd rect (at -0.95 0) (size 1.0 1.3) (layers "F.Cu" "F.Mask") (net 2 "+3V3"))
    (pad "2" smd rect (at 0.95 0) (size 1.0 1.3) (layers "F.Cu" "F.Mask") (net 1 "GND"))
  )
  (footprint "Package_TO_SOT_SMD:SOT-23" (layer "B.Cu") (at 114 100)
    (property "Reference" "Q1")
    (property "Value" "BSS138")
    (pad "1" smd rect (at -1.1 -0.95) (size 0.8 0.6) (layers "B.Cu" "B.Mask") (net 1 "GND"))
    (pad "2" smd rect (at -1.1 0.95) (size 0.8 0.6) (layers "B.Cu" "B.Mask") (net 2 "+3V3"))
    (pad "3" smd rect (at 1.1 0) (size 0.8 0.6) (layers "B.Cu" "B.Mask") (net 3 "USB_DM"))
  )
  (segment (start 118 100) (end 131 100) (width 0.25) (layer "F.Cu") (net 3))
  (arc (start 131 100) (mid 134 100.5) (end 136 102) (width 0.25) (layer "F.Cu") (net 3))
  (segment (start 108 93) (end 114 100) (width 0.25) (layer "B.Cu") (net 1))
  (via (at 124 100) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 3))
  (zone (net 1) (net_name "GND") (layer "B.Cu")
    (polygon (pts (xy 102 87) (xy 138 87) (xy 138 113) (xy 102 113)))
    (filled_polygon (layer "B.Cu") (pts (xy 102 87) (xy 138 87) (xy 138 113) (xy 102 113)))
  )
)`;

async function checkKiCad3d(): Promise<RenderCheckResult> {
  const t0 = performance.now();
  const target = "extra3d/kicad";
  const builder = "parseKiCadBoard + kicadBoardToPcbLayout + buildPcb3dScene";
  const source = "@modelscript/kicad + @modelscript/cad/ecad";
  try {
    const board = parseKiCadBoard(SAMPLE_KICAD_PCB);
    const layout = kicadBoardToPcbLayout(board);
    const scene = buildPcb3dScene(layout, { detailLevel: "medium", solderMaskColor: "green" });

    const names = new Set(scene.components.map((c) => c.name));
    const meshList: Array<{ vertices: ArrayLike<number>; indices: ArrayLike<number> }> = [];
    let totalVerts = 0;
    let totalTris = 0;
    let allMeshesValid = scene.components.length >= 5;
    let minY = Infinity;
    let maxY = -Infinity;

    for (const comp of scene.components) {
      const pm = comp.proceduralMesh;
      const stats = validateTriangleMesh(pm.vertices, pm.indices, pm.normals, true);
      if (!stats.valid || !stats.aabb) {
        allMeshesValid = false;
      } else {
        if (stats.aabb.min[1] < minY) minY = stats.aabb.min[1];
        if (stats.aabb.max[1] > maxY) maxY = stats.aabb.max[1];
      }
      totalVerts += stats.vertexCount;
      totalTris += stats.triangleCount;
      meshList.push({ vertices: pm.vertices, indices: pm.indices });
    }

    const merged = mergeTriangleMeshes(meshList);
    const mergedStats = validateTriangleMesh(merged.vertices, merged.indices, undefined, false);
    const boardHalfH = (1.6 * scene.stats.scale) / 2;

    const svgLight = renderIsometricWireframeSvg(
      { vertices: merged.vertices, indices: merged.indices },
      `KiCad (${scene.components.length} layers)`,
    );

    const pass =
      allMeshesValid &&
      mergedStats.valid &&
      isNonCollapsed3DAABB(mergedStats.aabb) &&
      board.footprints.length === 4 &&
      (layout.stackup?.length ?? 0) === 3 &&
      (layout.outline?.holes?.length ?? 0) === 1 &&
      names.has("PCB_Substrate_FR4") &&
      names.has("Copper_Traces_Top") &&
      names.has("Copper_Traces_Bottom") &&
      names.has("DIP_And_IC_Packages") &&
      minY < -boardHalfH * 1.2 &&
      maxY > boardHalfH * 2.0 &&
      scene.tour !== null &&
      isValidSvg(svgLight);

    return {
      domain: "3d",
      target,
      builder,
      source,
      status: pass ? "PASS" : "FAIL",
      keyMetric: `parts=${scene.components.length} tris=${totalTris} stackup=${layout.stackup?.length ?? 0}`,
      notes: `fps=${board.footprints.length}, verts=${totalVerts}, ySpan=[${minY.toFixed(2)}..${maxY.toFixed(2)}], tourStops=${scene.tour?.stops.length ?? 0}`,
      durationMs: Math.round(performance.now() - t0),
      metrics: {
        footprints: board.footprints.length,
        stackupLayers: layout.stackup?.length ?? 0,
        sceneComponents: scene.components.length,
        vertexCount: totalVerts,
        triangleCount: totalTris,
        minY,
        maxY,
      },
      svgLight,
    };
  } catch (err) {
    return errorCheck(target, builder, source, t0, err);
  }
}

// ── 6. Modelica MultiBody CAD Binding & Kinematic Assembly Scene ─────────────

const SAMPLE_MULTIBODY_MODELICA = `model ArticulatedArm
  parameter Real q1 = 0.610865 "Shoulder angle [rad]";
  parameter Real q2 = -0.698132 "Elbow angle [rad]";
  parameter Real L1 = 0.8 "Upper arm length [m]";
  parameter Real L2 = 0.65 "Forearm length [m]";
  Real base_r[3];
  Real link1_r[3];
  Real link2_r[3];
  Real link1_R[3];
  Real link2_R[3];
  Real baseFrame(start = 0);
  Real armLink1(start = 0);
  Real armLink2(start = 0);
equation
  base_r = {0, 0, 0.1};
  link1_r = {0.5 * L1 * cos(q1), 0.5 * L1 * sin(q1), 0.45};
  link2_r = {L1 * cos(q1) + 0.5 * L2 * cos(q1 + q2), L1 * sin(q1) + 0.5 * L2 * sin(q1 + q2), 0.45};
  link1_R = {0, 0, q1};
  link2_R = {0, 0, q1 + q2};
  baseFrame = base_r[1];
  armLink1 = link1_r[1];
  armLink2 = link2_r[1];
end ArticulatedArm;`;

let modelicaParserRegistered = false;

async function ensureModelicaParserRegistered(): Promise<void> {
  if (modelicaParserRegistered) return;
  const wasmPath = require.resolve("@modelscript/modelica/parser.wasm");
  const { parser } = await createWasmParser(wasmPath);
  Context.registerParser(".mo", parser as unknown as Parameters<typeof Context.registerParser>[1]);
  modelicaParserRegistered = true;
}

function extractCadInnerBlock(source: string, componentName: string): string {
  const compIdx = source.indexOf(componentName);
  if (compIdx < 0) return "";
  const cadMatch = /CAD\s*\(/.exec(source.slice(compIdx));
  if (!cadMatch) return "";
  const start = compIdx + cadMatch.index + cadMatch[0].length;
  let depth = 1;
  let inStr = false;
  for (let i = start; i < source.length; i++) {
    const ch = source[i]!;
    if (ch === '"' && source[i - 1] !== "\\") {
      inStr = !inStr;
      continue;
    }
    if (inStr) continue;
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return source.slice(start, i);
    }
  }
  return "";
}

async function checkModelicaMultibody3d(): Promise<RenderCheckResult> {
  const t0 = performance.now();
  const target = "extra3d/modelica-multibody";
  const builder = "patchModelicaCadAnnotation + parseCadBindings + AnimationController + ManifoldWorker";
  const source = "@modelscript/cad + @modelscript/modelica";
  try {
    await ensureModelicaParserRegistered();

    // 1. Patch Modelica source with CAD(...) dynamic bindings and a Revolute joint
    let patched = patchModelicaCadAnnotation(SAMPLE_MULTIBODY_MODELICA, "baseFrame", {
      uri: "modelica://Robot/Resources/base.step",
      position: [0, 0, 0.1],
      bindings: [
        { property: "position", index: 0, variable: "base_r[1]", unit: "m" },
        { property: "position", index: 1, variable: "base_r[2]", unit: "m" },
        { property: "position", index: 2, variable: "base_r[3]", unit: "m" },
      ],
    }).updatedSource;

    patched = patchModelicaCadAnnotation(patched, "armLink1", {
      uri: "modelica://Robot/Resources/link1.step",
      position: [0.4, 0, 0.45],
      rotation: [0, 0, 0],
      bindings: [
        { property: "position", index: 0, variable: "link1_r[1]", unit: "m" },
        { property: "position", index: 1, variable: "link1_r[2]", unit: "m" },
        { property: "position", index: 2, variable: "link1_r[3]", unit: "m" },
        { property: "rotation", index: 2, variable: "link1_R[3]", unit: "rad" },
      ],
    }).updatedSource;

    patched = patchModelicaCadAnnotation(patched, "armLink2", {
      uri: "modelica://Robot/Resources/link2.step",
      position: [1.1, 0, 0.45],
      rotation: [0, 0, 0],
      bindings: [
        { property: "position", index: 0, variable: "link2_r[1]", unit: "m" },
        { property: "position", index: 1, variable: "link2_r[2]", unit: "m" },
        { property: "position", index: 2, variable: "link2_r[3]", unit: "m" },
        { property: "rotation", index: 2, variable: "link2_R[3]", unit: "rad" },
      ],
    }).updatedSource;

    patched = patchModelicaAssemblyJoint(patched, {
      jointName: "elbowRevolute",
      jointType: "Revolute",
      partA: "armLink1",
      partB: "armLink2",
      axis: [0, 0, 1],
      phi_offset: 0,
    }).updatedSource;

    // 2. Parse & scan patched Modelica source using @modelscript/modelica
    const memoryFs = {
      basename: (p: string) => path.basename(p),
      extname: (p: string) => path.extname(p),
      join: (...parts: string[]) => path.join(...parts),
      read: (p: string) => fs.readFileSync(p, "utf8"),
      readBinary: (p: string) => fs.readFileSync(p),
      readdir: () => [],
      resolve: (...parts: string[]) => path.resolve(...parts),
      sep: path.sep,
      stat: () => null,
    };
    const ctx = new Context(memoryFs, undefined, undefined, { loadStdlib: false });
    const tree = ctx.load(patched, "file:///ArticulatedArm.mo");
    const hasParseErrors = Boolean(tree.rootNode?.hasError);
    const scanned = scanModelicaStructure(patched);

    // 3. Round-trip parseCadBindings from patched Modelica CAD(...) blocks
    const baseBindings = parseCadBindings(extractCadInnerBlock(patched, "baseFrame"));
    const link1Bindings = parseCadBindings(extractCadInnerBlock(patched, "armLink1"));
    const link2Bindings = parseCadBindings(extractCadInnerBlock(patched, "armLink2"));

    const animBindings: AnimationBinding[] = [
      { componentName: "baseFrame", bindings: baseBindings },
      { componentName: "armLink1", bindings: link1Bindings },
      { componentName: "armLink2", bindings: link2Bindings },
    ];

    const L1 = 0.8;
    const L2 = 0.65;
    const q1 = 0.610865; // ~35 deg
    const q2 = -0.698132; // ~-40 deg

    const controller = new AnimationController();
    controller.setBindings(animBindings);
    controller.goLive();
    controller.pushLiveBatch(
      {
        "base_r[1]": 0,
        "base_r[2]": 0,
        "base_r[3]": 0.1,
        "link1_r[1]": 0.5 * L1 * Math.cos(q1),
        "link1_r[2]": 0.5 * L1 * Math.sin(q1),
        "link1_r[3]": 0.45,
        "link1_R[3]": q1,
        "link2_r[1]": L1 * Math.cos(q1) + 0.5 * L2 * Math.cos(q1 + q2),
        "link2_r[2]": L1 * Math.sin(q1) + 0.5 * L2 * Math.sin(q1 + q2),
        "link2_r[3]": 0.45,
        "link2_R[3]": q1 + q2,
      },
      0.5,
    );

    const tfBase = controller.getTransform("baseFrame");
    const tfLink1 = controller.getTransform("armLink1");
    const tfLink2 = controller.getTransform("armLink2");

    const dets = [tfBase, tfLink1, tfLink2].map((tf) => {
      const q = quaternionFromEuler(tf.rotation[0], tf.rotation[1], tf.rotation[2]);
      const mat = composeTransformMatrix(tf.position, q, tf.scale);
      return det4x4(mat);
    });
    const allDetOne = dets.every((d) => Number.isFinite(d) && Math.abs(d - 1.0) < 1e-6);

    // 4. Construct articulated CAD solids at evaluated pose and check meshes + clearance
    const baseSolid: Solid = translate(cylinder({ name: "baseFrame", radius: 0.14, height: 0.2, segments: 24 }), [
      tfBase.position[0],
      tfBase.position[1],
      tfBase.position[2],
    ]);
    const link1Solid: Solid = translate(
      rotate(box({ name: "armLink1", width: L1 * 0.85, height: 0.12, depth: 0.12 }), [0, 0, 1], (q1 * 180) / Math.PI),
      [tfLink1.position[0], tfLink1.position[1], tfLink1.position[2]],
    );
    const link2Solid: Solid = translate(
      rotate(
        box({ name: "armLink2", width: L2 * 0.85, height: 0.1, depth: 0.1 }),
        [0, 0, 1],
        ((q1 + q2) * 180) / Math.PI,
      ),
      [tfLink2.position[0], tfLink2.position[1], tfLink2.position[2]],
    );

    const partsList: PartEntry[] = [
      part(baseSolid, { material: "Steel" }),
      part(link1Solid, { material: "Aluminum" }),
      part(link2Solid, { material: "Aluminum" }),
    ];
    const armAssembly = assembly("ArticulatedArm", partsList);

    const clearanceReport = verifyAssemblyClearance(armAssembly, 0.01, [
      { partA: "baseFrame", partB: "armLink1", minClearance: 0.05 },
      { partA: "baseFrame", partB: "armLink2", minClearance: 0.15 },
      { partA: "armLink1", partB: "armLink2", minClearance: 0.01 },
    ]);

    const evaluatedMeshes: Array<{ vertices: ArrayLike<number>; indices: ArrayLike<number> }> = [];
    const linkBoxes: Array<{ min: Vec3; max: Vec3 }> = [];
    let allMeshesValid = true;
    let totalSolidVol = 0;

    for (const p of partsList) {
      const m = ManifoldWorker.evaluateSolid(p.solid);
      const stats = validateTriangleMesh(m.vertices, m.indices, m.normals, true);
      if (
        !stats.valid ||
        stats.signedVolume <= 0 ||
        stats.outwardNormalRatio <= 0.99 ||
        !isNonCollapsed3DAABB(stats.aabb)
      ) {
        allMeshesValid = false;
      }
      totalSolidVol += stats.signedVolume;
      evaluatedMeshes.push({ vertices: m.vertices, indices: m.indices });
      const aabb = computeSolidAABB(p.solid);
      linkBoxes.push({ min: aabb.min, max: aabb.max });
    }

    const merged = mergeTriangleMeshes(evaluatedMeshes);
    const mergedStats = validateTriangleMesh(merged.vertices, merged.indices, undefined, false);
    const eePos: Vec3 = [L1 * Math.cos(q1) + L2 * Math.cos(q1 + q2), L1 * Math.sin(q1) + L2 * Math.sin(q1 + q2), 0.45];
    const kinematicChain: Vec3[] = [tfBase.position, [0, 0, 0.45], [L1 * Math.cos(q1), L1 * Math.sin(q1), 0.45], eePos];

    const svgLight = renderIsometricWireframeSvg(
      { vertices: merged.vertices, indices: merged.indices, polylines: [kinematicChain], boxes: linkBoxes },
      `MultiBody (${partsList.length} parts)`,
    );

    const pass =
      !hasParseErrors &&
      scanned.className === "ArticulatedArm" &&
      scanned.declarations.some((d) => d.name === "elbowRevolute") &&
      baseBindings.length === 3 &&
      link1Bindings.length === 4 &&
      link2Bindings.length === 4 &&
      link1Bindings[3]!.index === 2 && // Modelica 1-based index=3 normalized to 0-based 2
      allDetOne &&
      allMeshesValid &&
      clearanceReport.isCompliant &&
      mergedStats.valid &&
      isNonCollapsed3DAABB(mergedStats.aabb) &&
      isValidSvg(svgLight);

    const minPairDist =
      clearanceReport.pairEvaluations.length > 0
        ? Math.min(...clearanceReport.pairEvaluations.map((p) => p.distance))
        : Number.NaN;

    return {
      domain: "3d",
      target,
      builder,
      source,
      status: pass ? "PASS" : "FAIL",
      keyMetric: `parts=${partsList.length} det=1:${allDetOne} clear=${clearanceReport.isCompliant} V=${totalSolidVol.toFixed(4)}m3`,
      notes: `bindings=${baseBindings.length + link1Bindings.length + link2Bindings.length}, minClear=${minPairDist.toFixed(3)}m, ee=[${eePos.map((v) => v.toFixed(2)).join(",")}], tris=${mergedStats.triangleCount}`,
      durationMs: Math.round(performance.now() - t0),
      metrics: {
        bindingCount: baseBindings.length + link1Bindings.length + link2Bindings.length,
        allDetOne,
        clearanceCompliant: clearanceReport.isCompliant,
        minClearanceM: minPairDist,
        totalSolidVolumeM3: totalSolidVol,
        triangleCount: mergedStats.triangleCount,
      },
      svgLight,
    };
  } catch (err) {
    return errorCheck(target, builder, source, t0, err);
  }
}

// ── Public Entrypoint ────────────────────────────────────────────────────────

export async function run3DExtraRenderingSuite(options?: { filter?: Set<string> }): Promise<RenderCheckResult[]> {
  const filter = options?.filter && options.filter.size > 0 ? options.filter : null;
  const shouldRun = (t: string) => !filter || filter.has(t);
  const results: RenderCheckResult[] = [];

  if (shouldRun("extra3d/gdsii")) results.push(await checkGdsii3d());
  if (shouldRun("extra3d/gcode")) results.push(await checkGCode3d());
  if (shouldRun("extra3d/febio")) results.push(await checkFebio3d());
  if (shouldRun("extra3d/nec2")) results.push(await checkNec23d());
  if (shouldRun("extra3d/kicad")) results.push(await checkKiCad3d());
  if (shouldRun("extra3d/modelica-multibody")) results.push(await checkModelicaMultibody3d());

  return results;
}

// ── CLI Runner ───────────────────────────────────────────────────────────────

function parseCliArgs(argv: string[]): { filter?: Set<string>; jsonPath?: string } {
  const out: { filter?: Set<string>; jsonPath?: string } = {};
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
    }
  }
  return out;
}

const isDirectExecution =
  typeof process !== "undefined" &&
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectExecution) {
  const args = parseCliArgs(process.argv.slice(2));
  const results = await run3DExtraRenderingSuite(args.filter !== undefined ? { filter: args.filter } : {});

  let passed = 0;
  let failed = 0;
  let errored = 0;

  console.log("\nTarget                        Status  Time   Key Metric");
  console.log("----------------------------  ------  -----  ------------------------------------------------");
  for (const r of results) {
    if (r.status === "PASS") passed++;
    else if (r.status === "FAIL") failed++;
    else if (r.status === "ERROR") errored++;

    console.log(
      `${r.target.padEnd(28)}  ${r.status.padEnd(6)}  ${String(r.durationMs + "ms").padStart(5)}  ${r.keyMetric}`,
    );
    console.log(`   -> notes: ${r.notes}`);
  }
  console.log("----------------------------  ------  -----  ------------------------------------------------");
  console.log(`Total: ${results.length} | PASS: ${passed} | FAIL: ${failed} | ERROR: ${errored}\n`);

  if (args.jsonPath) {
    const outPath = path.resolve(REPO_ROOT, args.jsonPath);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(results, null, 2), "utf8");
  }

  process.exit(failed > 0 || errored > 0 ? 1 : 0);
}
