// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — IFC 3D Geometry Compiler.
 *
 * Compiles IFC4 / IFC2x3 entity indices (`IfcIndexLike`) into indexed 3D triangle meshes:
 * - Chained `IFCLOCALPLACEMENT` + `IFCAXIS2PLACEMENT3D` / `IFCAXIS2PLACEMENT2D` resolution
 * - Parametric & arbitrary 2D profile evaluation (with voids/holes)
 * - Solid tessellation (`IFCEXTRUDEDAREASOLID`, `IFCREVOLVEDAREASOLID`, `IFCSWEPTDISKSOLID`,
 *   `IFCFACETEDBREP`, `IFCPOLYGONALFACESET`, `IFCTRIANGULATEDFACESET`, `IFCMAPPEDITEM`)
 * - CSG boolean operations (`IFCBOOLEANCLIPPINGRESULT`, `IFCBOOLEANRESULT`) and
 *   `IFCRELVOIDSELEMENT` opening subtraction via BSP CSG (`csgSubtract`, `csgUnion`, `csgIntersect`).
 *
 * NOTE: This module intentionally defines structural interfaces (`IfcIndexLike`, `IfcMeshLike`)
 * without importing `@modelscript/ifc` to prevent circular package dependencies.
 */

import {
  type CsgPolygon,
  type CsgVertex,
  createPolygon,
  csgIntersect,
  csgSubtract,
  csgUnion,
  planeFromPoints,
} from "./csg-bsp.js";
import { tessellateIfcAdvancedBrep } from "./ifc-advanced-brep.js";
import { IDENTITY, mat4Multiply } from "./transforms.js";
import type { Mat4, Vec3 } from "./types.js";

// ── Structural IFC Interfaces (compatible with @modelscript/ifc) ────────

/** Structural representation of a parsed STEP SPF parameter value. */
export type IfcParamValueLike =
  | null
  | { kind: "derived" }
  | { kind: "ref"; id: number; raw: string }
  | { kind: "string"; value: string }
  | { kind: "number"; value: number; isInteger?: boolean }
  | { kind: "enum"; value: string }
  | { kind: "typed"; type: string; value: IfcParamValueLike }
  | { kind: "list"; items: IfcParamValueLike[] };

/** Structural representation of an indexed IFC entity record. */
export interface IfcEntityRecordLike {
  id: number;
  rawId?: string | undefined;
  type: string;
  argsRaw?: string | undefined;
  args: IfcParamValueLike[];
  startOffset?: number | undefined;
  endOffset?: number | undefined;
  line?: number | undefined;
}

/** Structural representation of an IFC spatial hierarchy node. */
export interface IfcSpatialNodeLike {
  id: number;
  globalId?: string | undefined;
  ifcType: string;
  name: string;
  longName?: string | undefined;
  elevationM?: number | undefined;
  children: readonly IfcSpatialNodeLike[];
  containedElementIds: readonly number[];
}

/** Structural representation of IFC unit conversion multipliers to SI meters/radians. */
export interface IfcUnitScaleLike {
  lengthToMeter: number;
  areaToSqMeter: number;
  volumeToCubicMeter: number;
  angleToRadian: number;
}

/** Structural representation of an IFC document index required for geometry compilation. */
export interface IfcIndexLike {
  entities?: readonly IfcEntityRecordLike[] | undefined;
  entitiesById: ReadonlyMap<number, IfcEntityRecordLike>;
  entitiesByType: ReadonlyMap<string, readonly IfcEntityRecordLike[]>;
  spatialTree: readonly IfcSpatialNodeLike[];
  containedInStoreyByElementId: ReadonlyMap<number, number>;
  voidsByElementId: ReadonlyMap<number, readonly number[]>;
  materialsByElementId?: ReadonlyMap<number, readonly string[]> | undefined;
  units: IfcUnitScaleLike;
}

/** Axis-aligned 3D bounding box. */
export interface IfcAabbLike {
  min: [number, number, number];
  max: [number, number, number];
}

/** Serialized indexed 3D triangle mesh for an IFC product element. */
export interface IfcMeshLike {
  id: number;
  globalId?: string | undefined;
  name: string;
  ifcType: string;
  storeyId?: number | undefined;
  color: [number, number, number];
  vertices: number[];
  normals: number[];
  indices: number[];
  aabb: IfcAabbLike;
}

/** Options controlling IFC 3D geometry compilation. */
export interface CompileIfcOptions {
  /** Whether to subtract `IFCRELVOIDSELEMENT` openings from host elements (default `true`). */
  applyVoids?: boolean | undefined;
  /** Whether to emit 3D meshes for `IFCSPACE` volumes (default `false`). */
  includeSpaces?: boolean | undefined;
}

/** Evaluated 2D profile boundary in meters (outer CCW ring + CW hole rings). */
export interface IfcEvaluatedProfile {
  outer: Array<[number, number]>;
  holes: Array<Array<[number, number]>>;
}

/** Internal raw triangle mesh buffer. */
interface RawMesh {
  vertices: number[];
  normals: number[];
  indices: number[];
}

const EPS = 1e-7;

// ── STEP Parameter Helpers ──────────────────────────────────────────────

function argRef(args: readonly IfcParamValueLike[], idx: number): number | null {
  const v = args[idx];
  return v && v.kind === "ref" ? v.id : null;
}

function unwrapTyped(v: IfcParamValueLike | undefined): IfcParamValueLike | null {
  let cur = v ?? null;
  while (cur && cur.kind === "typed") {
    cur = cur.value;
  }
  return cur;
}

function argNum(args: readonly IfcParamValueLike[], idx: number): number | null {
  const v = unwrapTyped(args[idx]);
  return v && v.kind === "number" && Number.isFinite(v.value) ? v.value : null;
}

function argStr(args: readonly IfcParamValueLike[], idx: number): string | undefined {
  const v = unwrapTyped(args[idx]);
  return v && v.kind === "string" ? v.value : undefined;
}

function argEnum(args: readonly IfcParamValueLike[], idx: number): string | undefined {
  const v = unwrapTyped(args[idx]);
  return v && v.kind === "enum" ? v.value : undefined;
}

function argList(args: readonly IfcParamValueLike[], idx: number): IfcParamValueLike[] {
  const v = args[idx];
  return v && v.kind === "list" ? v.items : [];
}

function getEntity(index: IfcIndexLike, id: number | null): IfcEntityRecordLike | undefined {
  return id !== null ? index.entitiesById.get(id) : undefined;
}

function readNumList(items: readonly IfcParamValueLike[]): number[] {
  const out: number[] = [];
  for (let i = 0; i < items.length; i++) {
    const v = unwrapTyped(items[i]);
    if (v && v.kind === "number" && Number.isFinite(v.value)) {
      out.push(v.value);
    }
  }
  return out;
}

function readCartesianPoint3D(index: IfcIndexLike, id: number | null, scale: number): Vec3 | null {
  const ent = getEntity(index, id);
  if (!ent) return null;
  const nums = readNumList(argList(ent.args, 0));
  if (nums.length < 2) return null;
  return [nums[0]! * scale, nums[1]! * scale, (nums[2] ?? 0) * scale];
}

function readCartesianPoint2D(index: IfcIndexLike, id: number | null, scale: number): [number, number] | null {
  const ent = getEntity(index, id);
  if (!ent) return null;
  const nums = readNumList(argList(ent.args, 0));
  if (nums.length < 2) return null;
  return [nums[0]! * scale, nums[1]! * scale];
}

function readDirection3D(index: IfcIndexLike, id: number | null): Vec3 | null {
  const ent = getEntity(index, id);
  if (!ent) return null;
  const nums = readNumList(argList(ent.args, 0));
  if (nums.length < 2) return null;
  return normalizeVec3([nums[0]!, nums[1]!, nums[2] ?? 0]);
}

function readDirection2D(index: IfcIndexLike, id: number | null): [number, number] | null {
  const ent = getEntity(index, id);
  if (!ent) return null;
  const nums = readNumList(argList(ent.args, 0));
  if (nums.length < 2) return null;
  const len = Math.hypot(nums[0]!, nums[1]!);
  if (len < 1e-12) return null;
  return [nums[0]! / len, nums[1]! / len];
}

// ── Vector & Matrix Math ────────────────────────────────────────────────

function normalizeVec3(v: Vec3): Vec3 | null {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (len < 1e-12) return null;
  return [v[0] / len, v[1] / len, v[2] / len];
}

function crossVec3(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function dotVec3(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function buildOrthonormalBasisFromZ(zRaw: Vec3, xRefRaw: Vec3 | null): [Vec3, Vec3, Vec3] {
  const z = normalizeVec3(zRaw) ?? [0, 0, 1];
  const candidate = xRefRaw ?? [1, 0, 0];
  let d = dotVec3(candidate, z);
  let rx = candidate[0] - d * z[0];
  let ry = candidate[1] - d * z[1];
  let rz = candidate[2] - d * z[2];
  let x = normalizeVec3([rx, ry, rz]);
  if (!x) {
    const fallback: Vec3 = Math.abs(z[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
    d = dotVec3(fallback, z);
    rx = fallback[0] - d * z[0];
    ry = fallback[1] - d * z[1];
    rz = fallback[2] - d * z[2];
    x = normalizeVec3([rx, ry, rz]) ?? [1, 0, 0];
  }
  const y = normalizeVec3(crossVec3(z, x)) ?? [0, 1, 0];
  return [x, y, z];
}

function mat4FromBasisAndOrigin(x: Vec3, y: Vec3, z: Vec3, origin: Vec3): Mat4 {
  return [x[0], x[1], x[2], 0, y[0], y[1], y[2], 0, z[0], z[1], z[2], 0, origin[0], origin[1], origin[2], 1];
}

function transformPointMat4(p: Vec3, m: Mat4): Vec3 {
  return [
    m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12],
    m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13],
    m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14],
  ];
}

function mat4Det3(m: Mat4): number {
  const a00 = m[0],
    a01 = m[4],
    a02 = m[8];
  const a10 = m[1],
    a11 = m[5],
    a12 = m[9];
  const a20 = m[2],
    a21 = m[6],
    a22 = m[10];
  return a00 * (a11 * a22 - a12 * a21) - a01 * (a10 * a22 - a12 * a20) + a02 * (a10 * a21 - a11 * a20);
}

/** Inverts a rigid-body (rotation + translation) 4x4 matrix. */
function invertRigidMat4(m: Mat4): Mat4 {
  const r00 = m[0],
    r01 = m[1],
    r02 = m[2];
  const r10 = m[4],
    r11 = m[5],
    r12 = m[6];
  const r20 = m[8],
    r21 = m[9],
    r22 = m[10];
  const tx = m[12],
    ty = m[13],
    tz = m[14];
  const itx = -(r00 * tx + r01 * ty + r02 * tz);
  const ity = -(r10 * tx + r11 * ty + r12 * tz);
  const itz = -(r20 * tx + r21 * ty + r22 * tz);
  return [r00, r10, r20, 0, r01, r11, r21, 0, r02, r12, r22, 0, itx, ity, itz, 1];
}

// ── Placement Matrix Resolution ─────────────────────────────────────────

function resolveAxisPlacementMatrix(placementId: number | null, index: IfcIndexLike): Mat4 {
  const ent = getEntity(index, placementId);
  if (!ent) return IDENTITY;
  const scale = index.units.lengthToMeter || 1;
  const t = ent.type.toUpperCase();

  if (t === "IFCAXIS2PLACEMENT3D") {
    const origin = readCartesianPoint3D(index, argRef(ent.args, 0), scale) ?? [0, 0, 0];
    const zAxis = readDirection3D(index, argRef(ent.args, 1)) ?? [0, 0, 1];
    const xRef = readDirection3D(index, argRef(ent.args, 2));
    const [x, y, z] = buildOrthonormalBasisFromZ(zAxis, xRef);
    return mat4FromBasisAndOrigin(x, y, z, origin);
  }

  if (t === "IFCAXIS2PLACEMENT2D") {
    const loc = readCartesianPoint2D(index, argRef(ent.args, 0), scale) ?? [0, 0];
    const dir = readDirection2D(index, argRef(ent.args, 1)) ?? [1, 0];
    const x: Vec3 = [dir[0], dir[1], 0];
    const y: Vec3 = [-dir[1], dir[0], 0];
    const z: Vec3 = [0, 0, 1];
    return mat4FromBasisAndOrigin(x, y, z, [loc[0], loc[1], 0]);
  }

  if (t === "IFCCARTESIANTRANSFORMATIONOPERATOR3D" || t === "IFCCARTESIANTRANSFORMATIONOPERATOR3DNONUNIFORM") {
    const a1 = readDirection3D(index, argRef(ent.args, 0));
    const a2 = readDirection3D(index, argRef(ent.args, 1));
    const origin = readCartesianPoint3D(index, argRef(ent.args, 2), scale) ?? [0, 0, 0];
    const s1 = argNum(ent.args, 3) ?? 1;
    const a3 = readDirection3D(index, argRef(ent.args, 4)) ?? [0, 0, 1];
    const isNonUniform = t === "IFCCARTESIANTRANSFORMATIONOPERATOR3DNONUNIFORM";
    const s2 = isNonUniform ? (argNum(ent.args, 5) ?? s1) : s1;
    const s3 = isNonUniform ? (argNum(ent.args, 6) ?? s1) : s1;

    const [ux, uyRaw, uz] = buildOrthonormalBasisFromZ(a3, a1);
    let uy = uyRaw;
    if (a2) {
      const dot = dotVec3(a2, uyRaw);
      if (dot < 0) {
        uy = [-uyRaw[0], -uyRaw[1], -uyRaw[2]];
      }
    }
    return mat4FromBasisAndOrigin(
      [ux[0] * s1, ux[1] * s1, ux[2] * s1],
      [uy[0] * s2, uy[1] * s2, uy[2] * s2],
      [uz[0] * s3, uz[1] * s3, uz[2] * s3],
      origin,
    );
  }

  return IDENTITY;
}

function resolvePlacementMatrixImpl(placementId: number, index: IfcIndexLike, visited: Set<number>): Mat4 {
  if (visited.has(placementId)) return IDENTITY;
  visited.add(placementId);

  const ent = getEntity(index, placementId);
  if (!ent) return IDENTITY;
  const t = ent.type.toUpperCase();

  if (t === "IFCLOCALPLACEMENT") {
    const parentId = argRef(ent.args, 0);
    const relId = argRef(ent.args, 1);
    const parentMat = parentId !== null ? resolvePlacementMatrixImpl(parentId, index, visited) : IDENTITY;
    const relMat = resolveAxisPlacementMatrix(relId, index);
    return mat4Multiply(parentMat, relMat);
  }

  return resolveAxisPlacementMatrix(placementId, index);
}

/**
 * Resolves a chained `IFCLOCALPLACEMENT` (or `IFCAXIS2PLACEMENT3D` / `IFCAXIS2PLACEMENT2D`)
 * into a 4x4 column-major world transformation matrix in meters.
 */
export function resolvePlacementMatrix(placementId: number, index: IfcIndexLike): Mat4 {
  return resolvePlacementMatrixImpl(placementId, index, new Set<number>());
}

// ── 2D Curve & Profile Evaluation ───────────────────────────────────────

function dedupeRing2D(pts: Array<[number, number]>): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i]!;
    const prev = out[out.length - 1];
    if (!prev || Math.hypot(p[0] - prev[0], p[1] - prev[1]) > 1e-6) {
      out.push(p);
    }
  }
  if (out.length > 1) {
    const first = out[0]!;
    const last = out[out.length - 1]!;
    if (Math.hypot(first[0] - last[0], first[1] - last[1]) <= 1e-6) {
      out.pop();
    }
  }
  return out;
}

function signedArea2D(ring: readonly [number, number][]): number {
  let area = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i]!;
    const b = ring[(i + 1) % ring.length]!;
    area += a[0] * b[1] - b[0] * a[1];
  }
  return 0.5 * area;
}

function ensureWinding2D(ring: Array<[number, number]>, ccw: boolean): Array<[number, number]> {
  if (ring.length < 3) return ring;
  const a = signedArea2D(ring);
  if ((ccw && a < 0) || (!ccw && a > 0)) {
    return ring.slice().reverse();
  }
  return ring;
}

function transformPoints2D(
  pts: readonly [number, number][],
  positionId: number | null,
  index: IfcIndexLike,
): Array<[number, number]> {
  if (positionId === null) {
    return pts.map((p) => [p[0], p[1]]);
  }
  const ent = getEntity(index, positionId);
  if (!ent) return pts.map((p) => [p[0], p[1]]);
  const scale = index.units.lengthToMeter || 1;
  const loc = readCartesianPoint2D(index, argRef(ent.args, 0), scale) ?? [0, 0];
  const dir = readDirection2D(index, argRef(ent.args, 1)) ?? [1, 0];
  const ux = dir[0];
  const uy = dir[1];
  const vx = -uy;
  const vy = ux;
  return pts.map(([x, y]) => [loc[0] + ux * x + vx * y, loc[1] + uy * x + vy * y]);
}

function sampleThreePointArc2D(
  p1: [number, number],
  p2: [number, number],
  p3: [number, number],
  segments = 10,
): Array<[number, number]> {
  const ax = p1[0],
    ay = p1[1];
  const bx = p2[0],
    by = p2[1];
  const cx = p3[0],
    cy = p3[1];
  const d = 2 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by));
  if (Math.abs(d) < 1e-9) {
    return [p1, p2, p3];
  }
  const a2 = ax * ax + ay * ay;
  const b2 = bx * bx + by * by;
  const c2 = cx * cx + cy * cy;
  const ox = (a2 * (by - cy) + b2 * (cy - ay) + c2 * (ay - by)) / d;
  const oy = (a2 * (cx - bx) + b2 * (ax - cx) + c2 * (bx - ax)) / d;
  const r = Math.hypot(ax - ox, ay - oy);

  const a1 = Math.atan2(ay - oy, ax - ox);
  const am = Math.atan2(by - oy, bx - ox);
  const a3 = Math.atan2(cy - oy, cx - ox);

  const normAngle = (ang: number): number => {
    let x = ang % (2 * Math.PI);
    if (x < 0) x += 2 * Math.PI;
    return x;
  };
  const dMid = normAngle(am - a1);
  const dEnd = normAngle(a3 - a1);
  const sweep = dMid <= dEnd ? dEnd : dEnd - 2 * Math.PI;

  const out: Array<[number, number]> = [];
  for (let i = 0; i <= segments; i++) {
    const theta = a1 + (sweep * i) / segments;
    out.push([ox + r * Math.cos(theta), oy + r * Math.sin(theta)]);
  }
  return out;
}

function sampleCurve2D(curveId: number | null, index: IfcIndexLike): Array<[number, number]> {
  const ent = getEntity(index, curveId);
  if (!ent) return [];
  const scale = index.units.lengthToMeter || 1;
  const t = ent.type.toUpperCase();

  if (t === "IFCPOLYLINE") {
    const ptRefs = argList(ent.args, 0);
    const pts: Array<[number, number]> = [];
    for (const item of ptRefs) {
      if (item && item.kind === "ref") {
        const p = readCartesianPoint2D(index, item.id, scale);
        if (p) pts.push(p);
      }
    }
    return dedupeRing2D(pts);
  }

  if (t === "IFCINDEXEDPOLYCURVE") {
    const ptListEnt = getEntity(index, argRef(ent.args, 0));
    if (!ptListEnt) return [];
    const coordList = argList(ptListEnt.args, 0);
    const allPts: Array<[number, number]> = [];
    for (const row of coordList) {
      if (row && row.kind === "list") {
        const nums = readNumList(row.items);
        if (nums.length >= 2) {
          allPts.push([nums[0]! * scale, nums[1]! * scale]);
        }
      }
    }
    const segs = argList(ent.args, 1);
    if (segs.length === 0) {
      return dedupeRing2D(allPts);
    }
    const pts: Array<[number, number]> = [];
    for (const seg of segs) {
      if (!seg || seg.kind !== "typed") continue;
      const segType = seg.type.toUpperCase();
      const idxList = seg.value && seg.value.kind === "list" ? readNumList(seg.value.items) : [];
      if (segType === "IFCLINEINDEX") {
        for (const rawIdx of idxList) {
          const p = allPts[Math.round(rawIdx) - 1];
          if (p) pts.push(p);
        }
      } else if (segType === "IFCARCINDEX" && idxList.length >= 3) {
        const p1 = allPts[Math.round(idxList[0]!) - 1];
        const p2 = allPts[Math.round(idxList[1]!) - 1];
        const p3 = allPts[Math.round(idxList[2]!) - 1];
        if (p1 && p2 && p3) {
          pts.push(...sampleThreePointArc2D(p1, p2, p3));
        }
      }
    }
    return dedupeRing2D(pts);
  }

  if (t === "IFCCOMPOSITECURVE") {
    const segRefs = argList(ent.args, 0);
    const pts: Array<[number, number]> = [];
    for (const item of segRefs) {
      if (!item || item.kind !== "ref") continue;
      const segEnt = getEntity(index, item.id);
      if (!segEnt) continue;
      const sameSense = argEnum(segEnt.args, 1) !== "F";
      const parentPts = sampleCurve2D(argRef(segEnt.args, 2), index);
      if (!sameSense) parentPts.reverse();
      pts.push(...parentPts);
    }
    return dedupeRing2D(pts);
  }

  if (t === "IFCCIRCLE") {
    const posMat = resolveAxisPlacementMatrix(argRef(ent.args, 0), index);
    const r = (argNum(ent.args, 1) ?? 0) * scale;
    if (r <= 0) return [];
    const segs = 24;
    const pts: Array<[number, number]> = [];
    for (let i = 0; i < segs; i++) {
      const a = (2 * Math.PI * i) / segs;
      const p = transformPointMat4([r * Math.cos(a), r * Math.sin(a), 0], posMat);
      pts.push([p[0], p[1]]);
    }
    return pts;
  }

  return [];
}

function makeRoundedRectRing(hx: number, hy: number, r: number): Array<[number, number]> {
  const rad = Math.min(r, hx * 0.99, hy * 0.99);
  if (rad <= 1e-6) {
    return [
      [-hx, -hy],
      [hx, -hy],
      [hx, hy],
      [-hx, hy],
    ];
  }
  const corners: Array<[number, number, number]> = [
    [hx - rad, -hy + rad, -Math.PI / 2],
    [hx - rad, hy - rad, 0],
    [-hx + rad, hy - rad, Math.PI / 2],
    [-hx + rad, -hy + rad, Math.PI],
  ];
  const pts: Array<[number, number]> = [];
  const steps = 4;
  for (const [cx, cy, startAng] of corners) {
    for (let s = 0; s <= steps; s++) {
      const a = startAng + (s / steps) * (Math.PI / 2);
      pts.push([cx + rad * Math.cos(a), cy + rad * Math.sin(a)]);
    }
  }
  return dedupeRing2D(pts);
}

function makeCircleRing(radius: number, segments = 24): Array<[number, number]> {
  const pts: Array<[number, number]> = [];
  for (let i = 0; i < segments; i++) {
    const a = (2 * Math.PI * i) / segments;
    pts.push([radius * Math.cos(a), radius * Math.sin(a)]);
  }
  return pts;
}

/**
 * Evaluates an IFC 2D profile definition into CCW outer and CW inner polygon rings in meters.
 */
export function evaluateIfcProfile(profileId: number | null, index: IfcIndexLike): IfcEvaluatedProfile | null {
  const ent = getEntity(index, profileId);
  if (!ent) return null;
  const scale = index.units.lengthToMeter || 1;
  const t = ent.type.toUpperCase();

  if (t === "IFCRECTANGLEPROFILEDEF" || t === "IFCROUNDEDRECTANGLEPROFILEDEF") {
    const posId = argRef(ent.args, 2);
    const xDim = (argNum(ent.args, 3) ?? 0) * scale;
    const yDim = (argNum(ent.args, 4) ?? 0) * scale;
    if (xDim <= 0 || yDim <= 0) return null;
    const r = t === "IFCROUNDEDRECTANGLEPROFILEDEF" ? (argNum(ent.args, 5) ?? 0) * scale : 0;
    const ring = makeRoundedRectRing(xDim * 0.5, yDim * 0.5, r);
    return {
      outer: ensureWinding2D(transformPoints2D(ring, posId, index), true),
      holes: [],
    };
  }

  if (t === "IFCRECTANGLEHOLLOWPROFILEDEF") {
    const posId = argRef(ent.args, 2);
    const xDim = (argNum(ent.args, 3) ?? 0) * scale;
    const yDim = (argNum(ent.args, 4) ?? 0) * scale;
    const wall = (argNum(ent.args, 5) ?? 0) * scale;
    const innerR = (argNum(ent.args, 6) ?? 0) * scale;
    const outerR = (argNum(ent.args, 7) ?? 0) * scale;
    if (xDim <= 0 || yDim <= 0) return null;
    const outer = ensureWinding2D(
      transformPoints2D(makeRoundedRectRing(xDim * 0.5, yDim * 0.5, outerR), posId, index),
      true,
    );
    const holes: Array<Array<[number, number]>> = [];
    const ix = xDim * 0.5 - wall;
    const iy = yDim * 0.5 - wall;
    if (wall > 0 && ix > 1e-6 && iy > 1e-6) {
      holes.push(ensureWinding2D(transformPoints2D(makeRoundedRectRing(ix, iy, innerR), posId, index), false));
    }
    return { outer, holes };
  }

  if (t === "IFCCIRCLEPROFILEDEF") {
    const posId = argRef(ent.args, 2);
    const radius = (argNum(ent.args, 3) ?? 0) * scale;
    if (radius <= 0) return null;
    return {
      outer: ensureWinding2D(transformPoints2D(makeCircleRing(radius, 24), posId, index), true),
      holes: [],
    };
  }

  if (t === "IFCCIRCLEHOLLOWPROFILEDEF") {
    const posId = argRef(ent.args, 2);
    const radius = (argNum(ent.args, 3) ?? 0) * scale;
    const wall = (argNum(ent.args, 4) ?? 0) * scale;
    if (radius <= 0) return null;
    const outer = ensureWinding2D(transformPoints2D(makeCircleRing(radius, 24), posId, index), true);
    const holes: Array<Array<[number, number]>> = [];
    const innerR = radius - wall;
    if (wall > 0 && innerR > 1e-6) {
      holes.push(ensureWinding2D(transformPoints2D(makeCircleRing(innerR, 24), posId, index), false));
    }
    return { outer, holes };
  }

  if (t === "IFCISHAPEPROFILEDEF") {
    const posId = argRef(ent.args, 2);
    const w = (argNum(ent.args, 3) ?? 0) * scale;
    const d = (argNum(ent.args, 4) ?? 0) * scale;
    const tw = (argNum(ent.args, 5) ?? 0) * scale;
    const tf = (argNum(ent.args, 6) ?? 0) * scale;
    if (w <= 0 || d <= 0 || tw <= 0 || tf <= 0) return null;
    const hw = w * 0.5;
    const hd = d * 0.5;
    const htw = Math.min(tw * 0.5, hw);
    const effTf = Math.min(tf, hd);
    const raw: Array<[number, number]> = [
      [-hw, -hd],
      [hw, -hd],
      [hw, -hd + effTf],
      [htw, -hd + effTf],
      [htw, hd - effTf],
      [hw, hd - effTf],
      [hw, hd],
      [-hw, hd],
      [-hw, hd - effTf],
      [-htw, hd - effTf],
      [-htw, -hd + effTf],
      [-hw, -hd + effTf],
    ];
    return {
      outer: ensureWinding2D(transformPoints2D(dedupeRing2D(raw), posId, index), true),
      holes: [],
    };
  }

  if (t === "IFCLSHAPEPROFILEDEF") {
    const posId = argRef(ent.args, 2);
    const d = (argNum(ent.args, 3) ?? 0) * scale;
    const w = (argNum(ent.args, 4) ?? d / scale) * scale;
    const th = (argNum(ent.args, 5) ?? 0) * scale;
    if (w <= 0 || d <= 0 || th <= 0) return null;
    const hw = w * 0.5;
    const hd = d * 0.5;
    const effT = Math.min(th, w, d);
    const raw: Array<[number, number]> = [
      [-hw, -hd],
      [hw, -hd],
      [hw, -hd + effT],
      [-hw + effT, -hd + effT],
      [-hw + effT, hd],
      [-hw, hd],
    ];
    return {
      outer: ensureWinding2D(transformPoints2D(dedupeRing2D(raw), posId, index), true),
      holes: [],
    };
  }

  if (t === "IFCTSHAPEPROFILEDEF") {
    const posId = argRef(ent.args, 2);
    const d = (argNum(ent.args, 3) ?? 0) * scale;
    const w = (argNum(ent.args, 4) ?? 0) * scale;
    const tw = (argNum(ent.args, 5) ?? 0) * scale;
    const tf = (argNum(ent.args, 6) ?? 0) * scale;
    if (w <= 0 || d <= 0 || tw <= 0 || tf <= 0) return null;
    const hw = w * 0.5;
    const hd = d * 0.5;
    const htw = Math.min(tw * 0.5, hw);
    const effTf = Math.min(tf, d);
    const raw: Array<[number, number]> = [
      [-htw, -hd],
      [htw, -hd],
      [htw, hd - effTf],
      [hw, hd - effTf],
      [hw, hd],
      [-hw, hd],
      [-hw, hd - effTf],
      [-htw, hd - effTf],
    ];
    return {
      outer: ensureWinding2D(transformPoints2D(dedupeRing2D(raw), posId, index), true),
      holes: [],
    };
  }

  if (t === "IFCUSHAPEPROFILEDEF") {
    const posId = argRef(ent.args, 2);
    const d = (argNum(ent.args, 3) ?? 0) * scale;
    const w = (argNum(ent.args, 4) ?? 0) * scale;
    const tw = (argNum(ent.args, 5) ?? 0) * scale;
    const tf = (argNum(ent.args, 6) ?? 0) * scale;
    if (w <= 0 || d <= 0 || tw <= 0 || tf <= 0) return null;
    const hw = w * 0.5;
    const hd = d * 0.5;
    const effTw = Math.min(tw, w);
    const effTf = Math.min(tf, hd);
    const raw: Array<[number, number]> = [
      [-hw, -hd],
      [hw, -hd],
      [hw, -hd + effTf],
      [-hw + effTw, -hd + effTf],
      [-hw + effTw, hd - effTf],
      [hw, hd - effTf],
      [hw, hd],
      [-hw, hd],
    ];
    return {
      outer: ensureWinding2D(transformPoints2D(dedupeRing2D(raw), posId, index), true),
      holes: [],
    };
  }

  if (t === "IFCARBITRARYCLOSEDPROFILEDEF") {
    const outerPts = sampleCurve2D(argRef(ent.args, 2), index);
    if (outerPts.length < 3) return null;
    return {
      outer: ensureWinding2D(outerPts, true),
      holes: [],
    };
  }

  if (t === "IFCARBITRARYPROFILEDEFWITHVOIDS") {
    const outerPts = sampleCurve2D(argRef(ent.args, 2), index);
    if (outerPts.length < 3) return null;
    const holes: Array<Array<[number, number]>> = [];
    for (const item of argList(ent.args, 3)) {
      if (item && item.kind === "ref") {
        const holePts = sampleCurve2D(item.id, index);
        if (holePts.length >= 3) {
          holes.push(ensureWinding2D(holePts, false));
        }
      }
    }
    return {
      outer: ensureWinding2D(outerPts, true),
      holes,
    };
  }

  return null;
}

// ── 2D Ear-Clipping Triangulation with Holes ────────────────────────────

function bridgeHolesIntoOuter(
  outerCCW: readonly [number, number][],
  holesCW: readonly (readonly [number, number][])[],
): Array<[number, number]> {
  let poly: Array<[number, number]> = outerCCW.map((p) => [p[0], p[1]]);
  if (holesCW.length === 0) return poly;

  // Sort holes by descending max-X so inner nested cuts resolve from right to left
  const sortedHoles = holesCW
    .filter((h) => h.length >= 3)
    .map((hole) => {
      let maxIdx = 0;
      for (let i = 1; i < hole.length; i++) {
        if (hole[i]![0] > hole[maxIdx]![0]) maxIdx = i;
      }
      return { hole, maxIdx, maxX: hole[maxIdx]![0] };
    })
    .sort((a, b) => b.maxX - a.maxX);

  for (const { hole, maxIdx } of sortedHoles) {
    const M = hole[maxIdx]!;
    const mx = M[0];
    const my = M[1];

    // Cast horizontal ray +X from M to find closest intersection with outer polygon edges
    let bestT = Infinity;
    let bestEdgeIdx = 0;
    let bestIx = mx;
    let found = false;

    for (let i = 0; i < poly.length; i++) {
      const a = poly[i]!;
      const b = poly[(i + 1) % poly.length]!;
      const ay = a[1];
      const by = b[1];
      if ((ay <= my && by > my) || (by <= my && ay > my)) {
        const frac = (my - ay) / (by - ay);
        const ix = a[0] + frac * (b[0] - a[0]);
        if (ix >= mx - 1e-9 && ix - mx < bestT) {
          bestT = ix - mx;
          bestEdgeIdx = i;
          bestIx = ix;
          found = true;
        }
      }
    }

    let bridgeOuterIdx = 0;
    if (found) {
      const a = poly[bestEdgeIdx]!;
      const b = poly[(bestEdgeIdx + 1) % poly.length]!;
      bridgeOuterIdx = a[0] >= b[0] ? bestEdgeIdx : (bestEdgeIdx + 1) % poly.length;
      const P = poly[bridgeOuterIdx]!;
      // Check if any reflex outer vertex falls inside triangle (M, I, P); if so, pick closest inside
      let bestDist = Infinity;
      const minX = Math.min(mx, bestIx, P[0]);
      const maxX = Math.max(mx, bestIx, P[0]);
      const minY = Math.min(my, P[1]);
      const maxY = Math.max(my, P[1]);
      for (let i = 0; i < poly.length; i++) {
        const q = poly[i]!;
        if (q[0] < minX - 1e-9 || q[0] > maxX + 1e-9 || q[1] < minY - 1e-9 || q[1] > maxY + 1e-9) continue;
        if (pointInTriangle2D(q, M, [bestIx, my], P)) {
          const dist = Math.hypot(q[0] - mx, q[1] - my);
          if (dist < bestDist) {
            bestDist = dist;
            bridgeOuterIdx = i;
          }
        }
      }
    } else {
      // Fallback: nearest vertex of outer polygon
      let minDist = Infinity;
      for (let i = 0; i < poly.length; i++) {
        const dist = Math.hypot(poly[i]![0] - mx, poly[i]![1] - my);
        if (dist < minDist) {
          minDist = dist;
          bridgeOuterIdx = i;
        }
      }
    }

    const rotatedHole: Array<[number, number]> = [];
    for (let k = 0; k < hole.length; k++) {
      const pt = hole[(maxIdx + k) % hole.length]!;
      rotatedHole.push([pt[0], pt[1]]);
    }

    const pBridge = poly[bridgeOuterIdx]!;
    const merged: Array<[number, number]> = [];
    for (let i = 0; i <= bridgeOuterIdx; i++) {
      merged.push(poly[i]!);
    }
    for (let k = 0; k < rotatedHole.length; k++) {
      merged.push(rotatedHole[k]!);
    }
    merged.push([M[0], M[1]]);
    merged.push([pBridge[0], pBridge[1]]);
    for (let i = bridgeOuterIdx + 1; i < poly.length; i++) {
      merged.push(poly[i]!);
    }
    poly = merged;
  }

  return poly;
}

function pointInTriangle2D(
  p: readonly [number, number],
  a: readonly [number, number],
  b: readonly [number, number],
  c: readonly [number, number],
): boolean {
  const c0 = (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
  const c1 = (c[0] - b[0]) * (p[1] - b[1]) - (c[1] - b[1]) * (p[0] - b[0]);
  const c2 = (a[0] - c[0]) * (p[1] - c[1]) - (a[1] - c[1]) * (p[0] - c[0]);
  return c0 >= -1e-9 && c1 >= -1e-9 && c2 >= -1e-9;
}

function triangulatePolygon2D(
  outerCCW: readonly [number, number][],
  holesCW: readonly (readonly [number, number][])[] = [],
): { points: Array<[number, number]>; triangles: Array<[number, number, number]> } {
  const pts = bridgeHolesIntoOuter(outerCCW, holesCW);
  const n = pts.length;
  const triangles: Array<[number, number, number]> = [];
  if (n < 3) return { points: pts, triangles };

  const remaining = Array.from({ length: n }, (_, i) => i);
  let maxIters = n * n;

  const isEar = (prev: number, curr: number, next: number): boolean => {
    const a = pts[prev]!;
    const b = pts[curr]!;
    const c = pts[next]!;
    const cross = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    if (cross <= 1e-10) return false;
    for (let k = 0; k < remaining.length; k++) {
      const idx = remaining[k]!;
      if (idx === prev || idx === curr || idx === next) continue;
      const p = pts[idx]!;
      // Skip duplicate bridge vertices
      if (
        (Math.abs(p[0] - a[0]) < 1e-9 && Math.abs(p[1] - a[1]) < 1e-9) ||
        (Math.abs(p[0] - b[0]) < 1e-9 && Math.abs(p[1] - b[1]) < 1e-9) ||
        (Math.abs(p[0] - c[0]) < 1e-9 && Math.abs(p[1] - c[1]) < 1e-9)
      ) {
        continue;
      }
      if (pointInTriangle2D(p, a, b, c)) return false;
    }
    return true;
  };

  while (remaining.length > 3 && maxIters-- > 0) {
    let found = false;
    const len = remaining.length;
    for (let i = 0; i < len; i++) {
      const prev = remaining[(i - 1 + len) % len]!;
      const curr = remaining[i]!;
      const next = remaining[(i + 1) % len]!;
      if (isEar(prev, curr, next)) {
        triangles.push([prev, curr, next]);
        remaining.splice(i, 1);
        found = true;
        break;
      }
    }
    if (!found) break;
  }

  if (remaining.length >= 3) {
    for (let i = 1; i < remaining.length - 1; i++) {
      triangles.push([remaining[0]!, remaining[i]!, remaining[i + 1]!]);
    }
  }

  return { points: pts, triangles };
}

// ── Mesh Assembly Helpers ───────────────────────────────────────────────

function createEmptyMesh(): RawMesh {
  return { vertices: [], normals: [], indices: [] };
}

function appendTriangle(mesh: RawMesh, a: Vec3, b: Vec3, c: Vec3, normalOverride?: Vec3): void {
  const ux = b[0] - a[0],
    uy = b[1] - a[1],
    uz = b[2] - a[2];
  const vx = c[0] - a[0],
    vy = c[1] - a[1],
    vz = c[2] - a[2];
  const cx = uy * vz - uz * vy;
  const cy = uz * vx - ux * vz;
  const cz = ux * vy - uy * vx;
  const len = Math.hypot(cx, cy, cz);
  if (len <= 1e-12) return;

  const n: Vec3 = normalOverride ?? [cx / len, cy / len, cz / len];
  const base = mesh.vertices.length / 3;
  mesh.vertices.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
  mesh.normals.push(n[0], n[1], n[2], n[0], n[1], n[2], n[0], n[1], n[2]);
  mesh.indices.push(base, base + 1, base + 2);
}

function appendQuad(mesh: RawMesh, p0: Vec3, p1: Vec3, p2: Vec3, p3: Vec3): void {
  appendTriangle(mesh, p0, p1, p2);
  appendTriangle(mesh, p0, p2, p3);
}

function mergeMeshes(target: RawMesh, src: RawMesh): void {
  const base = target.vertices.length / 3;
  for (let i = 0; i < src.vertices.length; i++) target.vertices.push(src.vertices[i]!);
  for (let i = 0; i < src.normals.length; i++) target.normals.push(src.normals[i]!);
  for (let i = 0; i < src.indices.length; i++) target.indices.push(src.indices[i]! + base);
}

function transformMesh(mesh: RawMesh, mat: Mat4): RawMesh {
  const out = createEmptyMesh();
  const det = mat4Det3(mat);
  const flip = det < 0;

  for (let i = 0; i < mesh.indices.length; i += 3) {
    const i0 = mesh.indices[i]! * 3;
    const i1 = mesh.indices[i + 1]! * 3;
    const i2 = mesh.indices[i + 2]! * 3;
    const p0 = transformPointMat4([mesh.vertices[i0]!, mesh.vertices[i0 + 1]!, mesh.vertices[i0 + 2]!], mat);
    const p1 = transformPointMat4([mesh.vertices[i1]!, mesh.vertices[i1 + 1]!, mesh.vertices[i1 + 2]!], mat);
    const p2 = transformPointMat4([mesh.vertices[i2]!, mesh.vertices[i2 + 1]!, mesh.vertices[i2 + 2]!], mat);
    if (flip) {
      appendTriangle(out, p0, p2, p1);
    } else {
      appendTriangle(out, p0, p1, p2);
    }
  }
  return out;
}

function computeAabb(vertices: readonly number[]): IfcAabbLike {
  if (vertices.length < 3) {
    return { min: [0, 0, 0], max: [0, 0, 0] };
  }
  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity;
  let maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity;
  for (let i = 0; i < vertices.length; i += 3) {
    const x = vertices[i]!;
    const y = vertices[i + 1]!;
    const z = vertices[i + 2]!;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  return { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] };
}

function createBoxRawMesh(min: Vec3, max: Vec3): RawMesh {
  const mesh = createEmptyMesh();
  const [x0, y0, z0] = min;
  const [x1, y1, z1] = max;
  // Bottom (-Z)
  appendQuad(mesh, [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [x1, y0, z0]);
  // Top (+Z)
  appendQuad(mesh, [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]);
  // Front (-Y)
  appendQuad(mesh, [x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]);
  // Back (+Y)
  appendQuad(mesh, [x1, y1, z0], [x0, y1, z0], [x0, y1, z1], [x1, y1, z1]);
  // Left (-X)
  appendQuad(mesh, [x0, y1, z0], [x0, y0, z0], [x0, y0, z1], [x0, y1, z1]);
  // Right (+X)
  appendQuad(mesh, [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]);
  return mesh;
}

// ── CSG Conversion & Boolean Subtraction ────────────────────────────────

function rawMeshToCsgPolygons(mesh: RawMesh): CsgPolygon[] {
  const polys: CsgPolygon[] = [];
  for (let i = 0; i < mesh.indices.length; i += 3) {
    const i0 = mesh.indices[i]! * 3;
    const i1 = mesh.indices[i + 1]! * 3;
    const i2 = mesh.indices[i + 2]! * 3;
    const p0: [number, number, number] = [mesh.vertices[i0]!, mesh.vertices[i0 + 1]!, mesh.vertices[i0 + 2]!];
    const p1: [number, number, number] = [mesh.vertices[i1]!, mesh.vertices[i1 + 1]!, mesh.vertices[i1 + 2]!];
    const p2: [number, number, number] = [mesh.vertices[i2]!, mesh.vertices[i2 + 1]!, mesh.vertices[i2 + 2]!];
    const plane = planeFromPoints(p0, p1, p2);
    if (!plane) continue;
    const n: [number, number, number] = [plane.normal[0], plane.normal[1], plane.normal[2]];
    const verts: CsgVertex[] = [
      { pos: p0, normal: [n[0], n[1], n[2]] },
      { pos: p1, normal: [n[0], n[1], n[2]] },
      { pos: p2, normal: [n[0], n[1], n[2]] },
    ];
    const poly = createPolygon(verts, 0, plane);
    if (poly) polys.push(poly);
  }
  return polys;
}

function csgPolygonsToRawMesh(polys: readonly CsgPolygon[]): RawMesh {
  const mesh = createEmptyMesh();
  for (let p = 0; p < polys.length; p++) {
    const poly = polys[p]!;
    const verts = poly.vertices;
    if (verts.length < 3) continue;
    const n: Vec3 = [poly.plane.normal[0], poly.plane.normal[1], poly.plane.normal[2]];
    const v0 = verts[0]!.pos;
    for (let k = 1; k < verts.length - 1; k++) {
      appendTriangle(mesh, v0, verts[k]!.pos, verts[k + 1]!.pos, n);
    }
  }
  return mesh;
}

function runCsgBoolean(op: "DIFFERENCE" | "UNION" | "INTERSECTION", hostMesh: RawMesh, toolMesh: RawMesh): RawMesh {
  if (hostMesh.indices.length === 0) return hostMesh;
  if (toolMesh.indices.length === 0) {
    return op === "INTERSECTION" ? createEmptyMesh() : hostMesh;
  }
  const hostPolys = rawMeshToCsgPolygons(hostMesh);
  const toolPolys = rawMeshToCsgPolygons(toolMesh);
  if (hostPolys.length === 0 || toolPolys.length === 0) return hostMesh;

  try {
    const res =
      op === "DIFFERENCE"
        ? csgSubtract(hostPolys, toolPolys)
        : op === "UNION"
          ? csgUnion(hostPolys, toolPolys)
          : csgIntersect(hostPolys, toolPolys);
    const out = csgPolygonsToRawMesh(res);
    return out;
  } catch {
    return hostMesh;
  }
}

// ── Solid Tessellators ──────────────────────────────────────────────────

function tessellateExtrudedAreaSolid(ent: IfcEntityRecordLike, index: IfcIndexLike): RawMesh {
  const scale = index.units.lengthToMeter || 1;
  const profile = evaluateIfcProfile(argRef(ent.args, 0), index);
  if (!profile || profile.outer.length < 3) return createEmptyMesh();

  const posMat = resolveAxisPlacementMatrix(argRef(ent.args, 1), index);
  const dir = readDirection3D(index, argRef(ent.args, 2)) ?? [0, 0, 1];
  const depth = (argNum(ent.args, 3) ?? 0) * scale;
  if (Math.abs(depth) <= 1e-9) return createEmptyMesh();

  const { points, triangles } = triangulatePolygon2D(profile.outer, profile.holes);
  const localMesh = createEmptyMesh();

  // If ExtrudedDirection lies strictly in the XY plane (malformed IFC shorthand),
  // orient the 2D profile perpendicular to `dir` so the extrusion has valid 3D thickness.
  if (Math.abs(dir[2]) < 1e-6) {
    const [u, v, w] = buildOrthonormalBasisFromZ(dir, null);
    const toLocal3D = (px: number, py: number, t: number): Vec3 => [
      u[0] * px + v[0] * py + w[0] * (t * depth),
      u[1] * px + v[1] * py + w[1] * (t * depth),
      u[2] * px + v[2] * py + w[2] * (t * depth),
    ];
    const sign = depth >= 0 ? 1 : -1;

    for (const [i0, i1, i2] of triangles) {
      const p0 = toLocal3D(points[i0]![0], points[i0]![1], 0);
      const p1 = toLocal3D(points[i1]![0], points[i1]![1], 0);
      const p2 = toLocal3D(points[i2]![0], points[i2]![1], 0);
      if (sign > 0) appendTriangle(localMesh, p0, p2, p1);
      else appendTriangle(localMesh, p0, p1, p2);
    }
    for (const [i0, i1, i2] of triangles) {
      const p0 = toLocal3D(points[i0]![0], points[i0]![1], 1);
      const p1 = toLocal3D(points[i1]![0], points[i1]![1], 1);
      const p2 = toLocal3D(points[i2]![0], points[i2]![1], 1);
      if (sign > 0) appendTriangle(localMesh, p0, p1, p2);
      else appendTriangle(localMesh, p0, p2, p1);
    }
    const loops = [profile.outer, ...profile.holes];
    for (const loop of loops) {
      for (let i = 0; i < loop.length; i++) {
        const a = loop[i]!;
        const b = loop[(i + 1) % loop.length]!;
        const b0 = toLocal3D(a[0], a[1], 0);
        const b1 = toLocal3D(b[0], b[1], 0);
        const t1 = toLocal3D(b[0], b[1], 1);
        const t0 = toLocal3D(a[0], a[1], 1);
        if (sign > 0) appendQuad(localMesh, b0, b1, t1, t0);
        else appendQuad(localMesh, b1, b0, t0, t1);
      }
    }
    return transformMesh(localMesh, posMat);
  }

  const dx = dir[0] * depth;
  const dy = dir[1] * depth;
  const dz = dir[2] * depth;
  const flipWinding = dz < 0;

  // Bottom cap (z = 0)
  for (const [i0, i1, i2] of triangles) {
    const a: Vec3 = [points[i0]![0], points[i0]![1], 0];
    const b: Vec3 = [points[i1]![0], points[i1]![1], 0];
    const c: Vec3 = [points[i2]![0], points[i2]![1], 0];
    if (flipWinding) appendTriangle(localMesh, a, b, c);
    else appendTriangle(localMesh, a, c, b);
  }

  // Top cap (shifted by depth * dir)
  for (const [i0, i1, i2] of triangles) {
    const a: Vec3 = [points[i0]![0] + dx, points[i0]![1] + dy, dz];
    const b: Vec3 = [points[i1]![0] + dx, points[i1]![1] + dy, dz];
    const c: Vec3 = [points[i2]![0] + dx, points[i2]![1] + dy, dz];
    if (flipWinding) appendTriangle(localMesh, a, c, b);
    else appendTriangle(localMesh, a, b, c);
  }

  // Side walls for outer ring (CCW) and hole rings (CW)
  const loops = [profile.outer, ...profile.holes];
  for (const loop of loops) {
    for (let i = 0; i < loop.length; i++) {
      const p0 = loop[i]!;
      const p1 = loop[(i + 1) % loop.length]!;
      const b0: Vec3 = [p0[0], p0[1], 0];
      const b1: Vec3 = [p1[0], p1[1], 0];
      const t1: Vec3 = [p1[0] + dx, p1[1] + dy, dz];
      const t0: Vec3 = [p0[0] + dx, p0[1] + dy, dz];
      if (flipWinding) appendQuad(localMesh, b1, b0, t0, t1);
      else appendQuad(localMesh, b0, b1, t1, t0);
    }
  }

  return transformMesh(localMesh, posMat);
}

function rotatePointAroundAxis(p: Vec3, origin: Vec3, axis: Vec3, angle: number): Vec3 {
  const vx = p[0] - origin[0];
  const vy = p[1] - origin[1];
  const vz = p[2] - origin[2];
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const kDotV = axis[0] * vx + axis[1] * vy + axis[2] * vz;
  const cx = axis[1] * vz - axis[2] * vy;
  const cy = axis[2] * vx - axis[0] * vz;
  const cz = axis[0] * vy - axis[1] * vx;
  return [
    origin[0] + vx * c + cx * s + axis[0] * kDotV * (1 - c),
    origin[1] + vy * c + cy * s + axis[1] * kDotV * (1 - c),
    origin[2] + vz * c + cz * s + axis[2] * kDotV * (1 - c),
  ];
}

function tessellateRevolvedAreaSolid(ent: IfcEntityRecordLike, index: IfcIndexLike): RawMesh {
  const scale = index.units.lengthToMeter || 1;
  const angleScale = index.units.angleToRadian || 1;
  const profile = evaluateIfcProfile(argRef(ent.args, 0), index);
  if (!profile || profile.outer.length < 3) return createEmptyMesh();

  const posMat = resolveAxisPlacementMatrix(argRef(ent.args, 1), index);
  const axisEnt = getEntity(index, argRef(ent.args, 2));
  const axisOrigin: Vec3 = axisEnt
    ? (readCartesianPoint3D(index, argRef(axisEnt.args, 0), scale) ?? [0, 0, 0])
    : [0, 0, 0];
  const axisDir: Vec3 = axisEnt ? (readDirection3D(index, argRef(axisEnt.args, 1)) ?? [0, 1, 0]) : [0, 1, 0];
  const angle = (argNum(ent.args, 3) ?? 2 * Math.PI) * angleScale;
  if (Math.abs(angle) <= 1e-6) return createEmptyMesh();

  const steps = Math.max(8, Math.ceil((Math.abs(angle) / (2 * Math.PI)) * 24));
  const localMesh = createEmptyMesh();
  const isFullCircle = Math.abs(Math.abs(angle) - 2 * Math.PI) < 1e-4;
  const loops = [profile.outer, ...profile.holes];

  for (const loop of loops) {
    const n = loop.length;
    const rings: Vec3[][] = [];
    for (let s = 0; s <= steps; s++) {
      const theta = (angle * s) / steps;
      const ring: Vec3[] = [];
      for (let i = 0; i < n; i++) {
        ring.push(rotatePointAroundAxis([loop[i]![0], loop[i]![1], 0], axisOrigin, axisDir, theta));
      }
      rings.push(ring);
    }
    for (let s = 0; s < steps; s++) {
      const r0 = rings[s]!;
      const r1 = rings[s + 1]!;
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        if (angle > 0) appendQuad(localMesh, r0[i]!, r0[j]!, r1[j]!, r1[i]!);
        else appendQuad(localMesh, r0[j]!, r0[i]!, r1[i]!, r1[j]!);
      }
    }
  }

  if (!isFullCircle) {
    const { points, triangles } = triangulatePolygon2D(profile.outer, profile.holes);
    for (const [i0, i1, i2] of triangles) {
      const a0: Vec3 = [points[i0]![0], points[i0]![1], 0];
      const b0: Vec3 = [points[i1]![0], points[i1]![1], 0];
      const c0: Vec3 = [points[i2]![0], points[i2]![1], 0];
      const a1 = rotatePointAroundAxis(a0, axisOrigin, axisDir, angle);
      const b1 = rotatePointAroundAxis(b0, axisOrigin, axisDir, angle);
      const c1 = rotatePointAroundAxis(c0, axisOrigin, axisDir, angle);
      if (angle > 0) {
        appendTriangle(localMesh, a0, c0, b0);
        appendTriangle(localMesh, a1, b1, c1);
      } else {
        appendTriangle(localMesh, a0, b0, c0);
        appendTriangle(localMesh, a1, c1, b1);
      }
    }
  }

  return transformMesh(localMesh, posMat);
}

function readCurve3DPoints(curveId: number | null, index: IfcIndexLike): Vec3[] {
  const ent = getEntity(index, curveId);
  if (!ent) return [];
  const scale = index.units.lengthToMeter || 1;
  const t = ent.type.toUpperCase();

  if (t === "IFCPOLYLINE") {
    const out: Vec3[] = [];
    for (const item of argList(ent.args, 0)) {
      if (item && item.kind === "ref") {
        const p = readCartesianPoint3D(index, item.id, scale);
        if (p) {
          const prev = out[out.length - 1];
          if (!prev || Math.hypot(p[0] - prev[0], p[1] - prev[1], p[2] - prev[2]) > 1e-6) {
            out.push(p);
          }
        }
      }
    }
    return out;
  }

  if (t === "IFCINDEXEDPOLYCURVE") {
    const ptListEnt = getEntity(index, argRef(ent.args, 0));
    if (!ptListEnt) return [];
    const pts: Vec3[] = [];
    for (const row of argList(ptListEnt.args, 0)) {
      if (row && row.kind === "list") {
        const nums = readNumList(row.items);
        if (nums.length >= 2) {
          pts.push([nums[0]! * scale, nums[1]! * scale, (nums[2] ?? 0) * scale]);
        }
      }
    }
    return pts;
  }

  return [];
}

function tessellateSweptDiskSolid(ent: IfcEntityRecordLike, index: IfcIndexLike): RawMesh {
  const scale = index.units.lengthToMeter || 1;
  const path = readCurve3DPoints(argRef(ent.args, 0), index);
  const radius = (argNum(ent.args, 1) ?? 0) * scale;
  const innerRadius = (argNum(ent.args, 2) ?? 0) * scale;
  if (path.length < 2 || radius <= 0) return createEmptyMesh();

  const mesh = createEmptyMesh();
  const segs = 16;

  // Build parallel-transported cross-section rings along the polyline
  const rings: Vec3[][] = [];
  const innerRings: Vec3[][] = [];
  let prevTangent: Vec3 | null = null;
  let prevU: Vec3 | null = null;

  for (let pIdx = 0; pIdx < path.length; pIdx++) {
    const curr = path[pIdx]!;
    let tangent: Vec3;
    if (pIdx === 0) {
      const next = path[1]!;
      tangent = normalizeVec3([next[0] - curr[0], next[1] - curr[1], next[2] - curr[2]]) ?? [0, 0, 1];
    } else if (pIdx === path.length - 1) {
      const prev = path[pIdx - 1]!;
      tangent = normalizeVec3([curr[0] - prev[0], curr[1] - prev[1], curr[2] - prev[2]]) ?? [0, 0, 1];
    } else {
      const prev = path[pIdx - 1]!;
      const next = path[pIdx + 1]!;
      const t1 = normalizeVec3([curr[0] - prev[0], curr[1] - prev[1], curr[2] - prev[2]]);
      const t2 = normalizeVec3([next[0] - curr[0], next[1] - curr[1], next[2] - curr[2]]);
      tangent = (t1 && t2 ? normalizeVec3([t1[0] + t2[0], t1[1] + t2[1], t1[2] + t2[2]]) : null) ??
        t1 ??
        t2 ?? [0, 0, 1];
    }

    let u: Vec3;
    if (!prevU || !prevTangent) {
      [u] = buildOrthonormalBasisFromZ(tangent, null);
    } else {
      const d = dotVec3(prevU, tangent);
      u =
        normalizeVec3([prevU[0] - d * tangent[0], prevU[1] - d * tangent[1], prevU[2] - d * tangent[2]]) ??
        buildOrthonormalBasisFromZ(tangent, null)[0];
    }
    const v = normalizeVec3(crossVec3(tangent, u)) ?? [0, 1, 0];
    prevTangent = tangent;
    prevU = u;

    const ring: Vec3[] = [];
    const innerRing: Vec3[] = [];
    for (let s = 0; s < segs; s++) {
      const a = (2 * Math.PI * s) / segs;
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      const dx = u[0] * ca + v[0] * sa;
      const dy = u[1] * ca + v[1] * sa;
      const dz = u[2] * ca + v[2] * sa;
      ring.push([curr[0] + radius * dx, curr[1] + radius * dy, curr[2] + radius * dz]);
      if (innerRadius > 1e-6 && innerRadius < radius) {
        innerRing.push([curr[0] + innerRadius * dx, curr[1] + innerRadius * dy, curr[2] + innerRadius * dz]);
      }
    }
    rings.push(ring);
    if (innerRing.length > 0) innerRings.push(innerRing);
  }

  for (let r = 0; r < rings.length - 1; r++) {
    const r0 = rings[r]!;
    const r1 = rings[r + 1]!;
    for (let s = 0; s < segs; s++) {
      const sn = (s + 1) % segs;
      appendQuad(mesh, r0[s]!, r0[sn]!, r1[sn]!, r1[s]!);
    }
  }

  if (innerRings.length === rings.length) {
    for (let r = 0; r < innerRings.length - 1; r++) {
      const r0 = innerRings[r]!;
      const r1 = innerRings[r + 1]!;
      for (let s = 0; s < segs; s++) {
        const sn = (s + 1) % segs;
        appendQuad(mesh, r0[sn]!, r0[s]!, r1[s]!, r1[sn]!);
      }
    }
    const startOuter = rings[0]!;
    const startInner = innerRings[0]!;
    const endOuter = rings[rings.length - 1]!;
    const endInner = innerRings[innerRings.length - 1]!;
    for (let s = 0; s < segs; s++) {
      const sn = (s + 1) % segs;
      appendQuad(mesh, startOuter[sn]!, startOuter[s]!, startInner[s]!, startInner[sn]!);
      appendQuad(mesh, endOuter[s]!, endOuter[sn]!, endInner[sn]!, endInner[s]!);
    }
  } else {
    // End caps for solid disk
    const startRing = rings[0]!;
    const startCenter = path[0]!;
    const endRing = rings[rings.length - 1]!;
    const endCenter = path[path.length - 1]!;
    for (let s = 0; s < segs; s++) {
      const sn = (s + 1) % segs;
      appendTriangle(mesh, startCenter, startRing[sn]!, startRing[s]!);
      appendTriangle(mesh, endCenter, endRing[s]!, endRing[sn]!);
    }
  }

  return mesh;
}

function newellNormal3D(pts: readonly Vec3[]): Vec3 | null {
  let nx = 0,
    ny = 0,
    nz = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i]!;
    const b = pts[(i + 1) % pts.length]!;
    nx += (a[1] - b[1]) * (a[2] + b[2]);
    ny += (a[2] - b[2]) * (a[0] + b[0]);
    nz += (a[0] - b[0]) * (a[1] + b[1]);
  }
  return normalizeVec3([nx, ny, nz]);
}

function triangulate3DFaceLoops(
  mesh: RawMesh,
  outerPts: readonly Vec3[],
  holeLoops: readonly (readonly Vec3[])[] = [],
  flipNormal = false,
): void {
  if (outerPts.length < 3) return;
  const n = newellNormal3D(outerPts);
  if (!n) return;
  const effN: Vec3 = flipNormal ? [-n[0], -n[1], -n[2]] : n;

  // Choose orthonormal basis (u, v) on plane such that u x v = effN
  const ref: Vec3 = Math.abs(effN[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  const u = normalizeVec3(crossVec3(effN, ref));
  if (!u) return;
  const v = normalizeVec3(crossVec3(effN, u));
  if (!v) return;

  const origin = outerPts[0]!;
  const project = (p: Vec3): [number, number] => {
    const dx = p[0] - origin[0];
    const dy = p[1] - origin[1];
    const dz = p[2] - origin[2];
    return [dx * u[0] + dy * u[1] + dz * u[2], dx * v[0] + dy * v[1] + dz * v[2]];
  };

  const outer2D = ensureWinding2D(outerPts.map(project), true);
  const holes2D = holeLoops.filter((h) => h.length >= 3).map((h) => ensureWinding2D(h.map(project), false));

  const { points, triangles } = triangulatePolygon2D(outer2D, holes2D);
  for (const [i0, i1, i2] of triangles) {
    const to3D = (pt: readonly [number, number]): Vec3 => [
      origin[0] + pt[0] * u[0] + pt[1] * v[0],
      origin[1] + pt[0] * u[1] + pt[1] * v[1],
      origin[2] + pt[0] * u[2] + pt[1] * v[2],
    ];
    appendTriangle(mesh, to3D(points[i0]!), to3D(points[i1]!), to3D(points[i2]!), effN);
  }
}

function tessellateShell(shellId: number | null, index: IfcIndexLike, flipNormals = false): RawMesh {
  const shellEnt = getEntity(index, shellId);
  if (!shellEnt) return createEmptyMesh();
  const scale = index.units.lengthToMeter || 1;
  const mesh = createEmptyMesh();

  for (const faceItem of argList(shellEnt.args, 0)) {
    if (!faceItem || faceItem.kind !== "ref") continue;
    const faceEnt = getEntity(index, faceItem.id);
    if (!faceEnt) continue;

    let outerLoop: Vec3[] = [];
    const innerLoops: Vec3[][] = [];

    for (const boundItem of argList(faceEnt.args, 0)) {
      if (!boundItem || boundItem.kind !== "ref") continue;
      const boundEnt = getEntity(index, boundItem.id);
      if (!boundEnt) continue;
      const loopEnt = getEntity(index, argRef(boundEnt.args, 0));
      if (!loopEnt) continue;
      const orientation = argEnum(boundEnt.args, 1) !== "F";

      const pts: Vec3[] = [];
      for (const ptItem of argList(loopEnt.args, 0)) {
        if (ptItem && ptItem.kind === "ref") {
          const p = readCartesianPoint3D(index, ptItem.id, scale);
          if (p) pts.push(p);
        }
      }
      if (!orientation) pts.reverse();
      if (pts.length < 3) continue;

      if (boundEnt.type.toUpperCase() === "IFCFACEOUTERBOUND" || outerLoop.length === 0) {
        if (outerLoop.length > 0) innerLoops.push(outerLoop);
        outerLoop = pts;
      } else {
        innerLoops.push(pts);
      }
    }

    if (outerLoop.length >= 3) {
      triangulate3DFaceLoops(mesh, outerLoop, innerLoops, flipNormals);
    }
  }

  return mesh;
}

function readCartesianPointList3D(index: IfcIndexLike, id: number | null): Vec3[] {
  const ent = getEntity(index, id);
  if (!ent) return [];
  const scale = index.units.lengthToMeter || 1;
  const pts: Vec3[] = [];
  for (const row of argList(ent.args, 0)) {
    if (row && row.kind === "list") {
      const nums = readNumList(row.items);
      if (nums.length >= 3) {
        pts.push([nums[0]! * scale, nums[1]! * scale, nums[2]! * scale]);
      }
    }
  }
  return pts;
}

function tessellateTriangulatedFaceSet(ent: IfcEntityRecordLike, index: IfcIndexLike): RawMesh {
  const coords = readCartesianPointList3D(index, argRef(ent.args, 0));
  if (coords.length === 0) return createEmptyMesh();

  const pnList = readNumList(argList(ent.args, 4));
  const resolveCoord = (rawIdx: number): Vec3 | undefined => {
    const i1 = Math.round(rawIdx) - 1;
    const mapped = pnList.length > 0 ? Math.round(pnList[i1] ?? 0) - 1 : i1;
    return coords[mapped];
  };

  const mesh = createEmptyMesh();
  for (const tri of argList(ent.args, 3)) {
    if (!tri || tri.kind !== "list") continue;
    const nums = readNumList(tri.items);
    if (nums.length < 3) continue;
    const p0 = resolveCoord(nums[0]!);
    const p1 = resolveCoord(nums[1]!);
    const p2 = resolveCoord(nums[2]!);
    if (p0 && p1 && p2) {
      appendTriangle(mesh, p0, p1, p2);
    }
  }
  return mesh;
}

function tessellatePolygonalFaceSet(ent: IfcEntityRecordLike, index: IfcIndexLike): RawMesh {
  const coords = readCartesianPointList3D(index, argRef(ent.args, 0));
  if (coords.length === 0) return createEmptyMesh();

  const pnList = readNumList(argList(ent.args, 3));
  const resolveLoop = (items: readonly IfcParamValueLike[]): Vec3[] => {
    const loop: Vec3[] = [];
    for (const rawIdx of readNumList(items)) {
      const i1 = Math.round(rawIdx) - 1;
      const mapped = pnList.length > 0 ? Math.round(pnList[i1] ?? 0) - 1 : i1;
      const pt = coords[mapped];
      if (pt) loop.push(pt);
    }
    return loop;
  };

  const mesh = createEmptyMesh();
  for (const faceRef of argList(ent.args, 2)) {
    if (!faceRef || faceRef.kind !== "ref") continue;
    const faceEnt = getEntity(index, faceRef.id);
    if (!faceEnt) continue;
    const outer = resolveLoop(argList(faceEnt.args, 0));
    if (outer.length < 3) continue;
    const voids: Vec3[][] = [];
    if (faceEnt.type.toUpperCase() === "IFCINDEXEDPOLYGONALFACEWITHVOIDS") {
      for (const holeItem of argList(faceEnt.args, 1)) {
        if (holeItem && holeItem.kind === "list") {
          const hole = resolveLoop(holeItem.items);
          if (hole.length >= 3) voids.push(hole);
        }
      }
    }
    triangulate3DFaceLoops(mesh, outer, voids, false);
  }
  return mesh;
}

function tessellateHalfSpaceSolid(ent: IfcEntityRecordLike, index: IfcIndexLike): RawMesh {
  const scale = index.units.lengthToMeter || 1;
  const surfaceEnt = getEntity(index, argRef(ent.args, 0));
  if (!surfaceEnt || surfaceEnt.type.toUpperCase() !== "IFCPLANE") return createEmptyMesh();
  const planeMat = resolveAxisPlacementMatrix(argRef(surfaceEnt.args, 0), index);
  const agreement = argEnum(ent.args, 1) !== "F";

  // IFC4 IfcHalfSpaceSolid: AgreementFlag = .T. means half-space lies on -Z side of plane normal.
  const extent = 500;
  const box = agreement
    ? createBoxRawMesh([-extent, -extent, -extent], [extent, extent, 0])
    : createBoxRawMesh([-extent, -extent, 0], [extent, extent, extent]);
  const transformed = transformMesh(box, planeMat);

  if (ent.type.toUpperCase() === "IFCPOLYGONALBOUNDEDHALFSPACE") {
    const posMat = resolveAxisPlacementMatrix(argRef(ent.args, 2), index);
    const boundary = sampleCurve2D(argRef(ent.args, 3), index);
    if (boundary.length >= 3) {
      const { points, triangles } = triangulatePolygon2D(ensureWinding2D(boundary, true));
      const prism = createEmptyMesh();
      const zMin = -extent * scale;
      const zMax = extent * scale;
      for (const [i0, i1, i2] of triangles) {
        appendTriangle(
          prism,
          [points[i0]![0], points[i0]![1], zMin],
          [points[i2]![0], points[i2]![1], zMin],
          [points[i1]![0], points[i1]![1], zMin],
        );
        appendTriangle(
          prism,
          [points[i0]![0], points[i0]![1], zMax],
          [points[i1]![0], points[i1]![1], zMax],
          [points[i2]![0], points[i2]![1], zMax],
        );
      }
      for (let i = 0; i < boundary.length; i++) {
        const a = boundary[i]!;
        const b = boundary[(i + 1) % boundary.length]!;
        appendQuad(prism, [a[0], a[1], zMin], [b[0], b[1], zMin], [b[0], b[1], zMax], [a[0], a[1], zMax]);
      }
      return runCsgBoolean("INTERSECTION", transformed, transformMesh(prism, posMat));
    }
  }

  return transformed;
}

function tessellateRepresentationItem(itemId: number | null, index: IfcIndexLike, visited: Set<number>): RawMesh {
  if (itemId === null || visited.has(itemId)) return createEmptyMesh();
  visited.add(itemId);

  const ent = getEntity(index, itemId);
  if (!ent) return createEmptyMesh();
  const t = ent.type.toUpperCase();

  try {
    if (t === "IFCEXTRUDEDAREASOLID" || t === "IFCEXTRUDEDAREASOLIDTAPERED") {
      return tessellateExtrudedAreaSolid(ent, index);
    }
    if (t === "IFCREVOLVEDAREASOLID") {
      return tessellateRevolvedAreaSolid(ent, index);
    }
    if (t === "IFCSWEPTDISKSOLID") {
      return tessellateSweptDiskSolid(ent, index);
    }
    if (t === "IFCFACETEDBREP" || t === "IFCFACETEDBREPWITHVOIDS") {
      const outer = tessellateShell(argRef(ent.args, 0), index, false);
      if (t === "IFCFACETEDBREPWITHVOIDS") {
        for (const voidItem of argList(ent.args, 1)) {
          if (voidItem && voidItem.kind === "ref") {
            mergeMeshes(outer, tessellateShell(voidItem.id, index, true));
          }
        }
      }
      return outer;
    }
    if (t === "IFCADVANCEDBREP" || t === "IFCADVANCEDBREPWITHVOIDS") {
      const adv = tessellateIfcAdvancedBrep(ent.id, index);
      if (adv && adv.vertices.length > 0 && adv.indices.length > 0) {
        return {
          vertices: adv.vertices,
          normals: adv.normals,
          indices: adv.indices,
        };
      }
    }
    if (t === "IFCCLOSEDSHELL" || t === "IFCOPENSHELL") {
      return tessellateShell(ent.id, index, false);
    }
    if (t === "IFCTRIANGULATEDFACESET") {
      return tessellateTriangulatedFaceSet(ent, index);
    }
    if (t === "IFCPOLYGONALFACESET") {
      return tessellatePolygonalFaceSet(ent, index);
    }
    if (t === "IFCSHELLBASEDSURFACEMODEL") {
      const out = createEmptyMesh();
      for (const sRef of argList(ent.args, 0)) {
        if (sRef && sRef.kind === "ref") {
          mergeMeshes(out, tessellateShell(sRef.id, index, false));
        }
      }
      return out;
    }
    if (t === "IFCFACEBASEDSURFACEMODEL") {
      const out = createEmptyMesh();
      for (const fRef of argList(ent.args, 0)) {
        if (fRef && fRef.kind === "ref") {
          mergeMeshes(out, tessellateShell(fRef.id, index, false));
        }
      }
      return out;
    }
    if (t === "IFCHALFSPACESOLID" || t === "IFCPOLYGONALBOUNDEDHALFSPACE") {
      return tessellateHalfSpaceSolid(ent, index);
    }
    if (t === "IFCBOOLEANRESULT" || t === "IFCBOOLEANCLIPPINGRESULT") {
      const opRaw = (argEnum(ent.args, 0) ?? "DIFFERENCE").toUpperCase();
      const op: "DIFFERENCE" | "UNION" | "INTERSECTION" =
        opRaw === "UNION" ? "UNION" : opRaw === "INTERSECTION" ? "INTERSECTION" : "DIFFERENCE";
      const first = tessellateRepresentationItem(argRef(ent.args, 1), index, visited);
      const second = tessellateRepresentationItem(argRef(ent.args, 2), index, visited);
      return runCsgBoolean(op, first, second);
    }
    if (t === "IFCMAPPEDITEM") {
      const mapEnt = getEntity(index, argRef(ent.args, 0));
      if (!mapEnt) return createEmptyMesh();
      const originMat = resolveAxisPlacementMatrix(argRef(mapEnt.args, 0), index);
      const mappedRep = getEntity(index, argRef(mapEnt.args, 1));
      if (!mappedRep) return createEmptyMesh();
      const targetMat = resolveAxisPlacementMatrix(argRef(ent.args, 1), index);
      const combined = mat4Multiply(targetMat, invertRigidMat4(originMat));

      const raw = createEmptyMesh();
      for (const subItem of argList(mappedRep.args, 3)) {
        if (subItem && subItem.kind === "ref") {
          mergeMeshes(raw, tessellateRepresentationItem(subItem.id, index, visited));
        }
      }
      return transformMesh(raw, combined);
    }
    if (t === "IFCBOUNDINGBOX") {
      const scale = index.units.lengthToMeter || 1;
      const corner = readCartesianPoint3D(index, argRef(ent.args, 0), scale) ?? [0, 0, 0];
      const dx = (argNum(ent.args, 1) ?? 0) * scale;
      const dy = (argNum(ent.args, 2) ?? 0) * scale;
      const dz = (argNum(ent.args, 3) ?? 0) * scale;
      if (dx <= 0 || dy <= 0 || dz <= 0) return createEmptyMesh();
      return createBoxRawMesh(corner, [corner[0] + dx, corner[1] + dy, corner[2] + dz]);
    }
  } finally {
    visited.delete(itemId);
  }

  return createEmptyMesh();
}

function pickBodyShapeRepresentation(repId: number | null, index: IfcIndexLike): IfcEntityRecordLike | undefined {
  const prodRep = getEntity(index, repId);
  if (!prodRep) return undefined;
  const repRefs = argList(prodRep.args, 2);
  let fallback: IfcEntityRecordLike | undefined;
  let boxFallback: IfcEntityRecordLike | undefined;

  for (const r of repRefs) {
    if (!r || r.kind !== "ref") continue;
    const repEnt = getEntity(index, r.id);
    if (!repEnt) continue;
    const ident = (argStr(repEnt.args, 1) ?? "").toLowerCase();
    if (ident === "body") return repEnt;
    if (ident === "axis" || ident === "footprint") continue;
    if (ident === "box") {
      if (!boxFallback) boxFallback = repEnt;
      continue;
    }
    if (!fallback) fallback = repEnt;
  }

  return fallback ?? boxFallback;
}

function compileProductWorldMesh(ent: IfcEntityRecordLike, index: IfcIndexLike): RawMesh {
  const shapeRep = pickBodyShapeRepresentation(argRef(ent.args, 6), index);
  if (!shapeRep) return createEmptyMesh();

  const localMesh = createEmptyMesh();
  const visited = new Set<number>();
  for (const item of argList(shapeRep.args, 3)) {
    if (item && item.kind === "ref") {
      mergeMeshes(localMesh, tessellateRepresentationItem(item.id, index, visited));
    }
  }
  if (localMesh.indices.length === 0) return localMesh;

  const placementId = argRef(ent.args, 5);
  const worldMat = placementId !== null ? resolvePlacementMatrix(placementId, index) : IDENTITY;
  return transformMesh(localMesh, worldMat);
}

// ── Colors & Spatial Helpers ────────────────────────────────────────────

function colorForIfcType(ifcType: string): [number, number, number] {
  const t = ifcType.toUpperCase();
  if (t.startsWith("IFCWALL") || t === "IFCCURTAINWALL") return [0.85, 0.84, 0.8];
  if (t.startsWith("IFCSLAB") || t === "IFCFOOTING") return [0.72, 0.72, 0.74];
  if (t.startsWith("IFCROOF")) return [0.65, 0.35, 0.3];
  if (t.startsWith("IFCDOOR")) return [0.55, 0.36, 0.22];
  if (t.startsWith("IFCWINDOW")) return [0.55, 0.8, 0.92];
  if (t.startsWith("IFCCOLUMN") || t.startsWith("IFCBEAM") || t === "IFCMEMBER") return [0.6, 0.63, 0.68];
  if (t.startsWith("IFCDUCT") || t === "IFCAIRTERMINAL") return [0.35, 0.65, 0.85];
  if (t.startsWith("IFCPIPE") || t === "IFCVALVE" || t === "IFCPUMP") return [0.3, 0.72, 0.45];
  if (t === "IFCSPACE") return [0.45, 0.7, 0.9];
  return [0.75, 0.75, 0.78];
}

function buildElementToStoreyMap(index: IfcIndexLike): Map<number, number> {
  const map = new Map<number, number>();
  for (const [elemId, storeyId] of index.containedInStoreyByElementId) {
    map.set(elemId, storeyId);
  }
  const walk = (node: IfcSpatialNodeLike, currentStoreyId: number | undefined): void => {
    const nextStorey = node.ifcType.toUpperCase() === "IFCBUILDINGSTOREY" ? node.id : currentStoreyId;
    if (nextStorey !== undefined) {
      if (node.ifcType.toUpperCase() === "IFCSPACE") {
        map.set(node.id, nextStorey);
      }
      for (const cid of node.containedElementIds) {
        if (!map.has(cid)) map.set(cid, nextStorey);
      }
    }
    for (const child of node.children) {
      walk(child, nextStorey);
    }
  };
  for (const root of index.spatialTree) {
    walk(root, undefined);
  }
  return map;
}

const SKIPPED_NON_PHYSICAL_TYPES = new Set([
  "IFCOPENINGELEMENT",
  "IFCDISTRIBUTIONPORT",
  "IFCPORT",
  "IFCPROJECT",
  "IFCSITE",
  "IFCBUILDING",
  "IFCBUILDINGSTOREY",
  "IFCSPATIALZONE",
  "IFCANNOTATION",
  "IFCGRID",
]);

/**
 * Compiles all physical IFC product elements in `index` into world-space indexed triangle meshes.
 */
export function compileIfcToMeshes(index: IfcIndexLike, options: CompileIfcOptions = {}): IfcMeshLike[] {
  const applyVoids = options.applyVoids !== false;
  const includeSpaces = options.includeSpaces === true;
  const storeyMap = buildElementToStoreyMap(index);

  const entities: IfcEntityRecordLike[] = index.entities
    ? [...index.entities]
    : Array.from(index.entitiesById.values());

  const meshes: IfcMeshLike[] = [];

  for (let i = 0; i < entities.length; i++) {
    const ent = entities[i]!;
    const t = ent.type.toUpperCase();
    if (SKIPPED_NON_PHYSICAL_TYPES.has(t)) continue;
    if (t === "IFCSPACE" && !includeSpaces) continue;
    // Must be an IfcProduct with a ProductDefinitionShape at args[6]
    if (ent.args.length < 7 || argRef(ent.args, 6) === null) continue;

    let raw = compileProductWorldMesh(ent, index);
    if (raw.indices.length === 0) continue;

    if (applyVoids) {
      const openingIds = index.voidsByElementId.get(ent.id);
      if (openingIds && openingIds.length > 0) {
        for (let k = 0; k < openingIds.length; k++) {
          const openingEnt = getEntity(index, openingIds[k]!);
          if (!openingEnt) continue;
          const openingMesh = compileProductWorldMesh(openingEnt, index);
          if (openingMesh.indices.length > 0) {
            raw = runCsgBoolean("DIFFERENCE", raw, openingMesh);
          }
        }
      }
    }

    if (raw.indices.length === 0) continue;

    const globalId = argStr(ent.args, 0);
    const name = argStr(ent.args, 2) ?? `${ent.type}_${ent.id}`;
    const storeyId = storeyMap.get(ent.id);

    meshes.push({
      id: ent.id,
      globalId,
      name,
      ifcType: ent.type,
      storeyId,
      color: colorForIfcType(ent.type),
      vertices: raw.vertices,
      normals: raw.normals,
      indices: raw.indices,
      aabb: computeAabb(raw.vertices),
    });
  }

  return meshes;
}

/**
 * Compiles a single IFC product entity (e.g., an `IFCSPACE`) to a world-space mesh,
 * returning `null` if it has no valid geometric representation.
 */
export function compileIfcProductToMesh(
  ent: IfcEntityRecordLike,
  index: IfcIndexLike,
  storeyId?: number,
): IfcMeshLike | null {
  if (ent.args.length < 7 || argRef(ent.args, 6) === null) return null;
  const raw = compileProductWorldMesh(ent, index);
  if (raw.indices.length === 0) return null;
  return {
    id: ent.id,
    globalId: argStr(ent.args, 0),
    name: argStr(ent.args, 2) ?? `${ent.type}_${ent.id}`,
    ifcType: ent.type,
    storeyId,
    color: colorForIfcType(ent.type),
    vertices: raw.vertices,
    normals: raw.normals,
    indices: raw.indices,
    aabb: computeAabb(raw.vertices),
  };
}

export { EPS };
