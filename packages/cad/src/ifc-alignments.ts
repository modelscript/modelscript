// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — IFC4X3 Alignments, Linear Placement, Sectioned Solids & Multi-Layer Assemblies.
 *
 * Implements:
 * - `sampleIfcAlignment3D`: 3D alignment centerline sampling from `IFCALIGNMENT` ->
 *   `IFCALIGNMENTHORIZONTAL` (`LINE`, `CIRCULARARC`, `CLOTHOID` via composite Simpson / Fresnel
 *   curvature integration) + `IFCALIGNMENTVERTICAL` (`CONSTANTGRADIENT`, `PARABOLICARC`, `CIRCULARARC`).
 * - `resolveLinearPlacementMatrix`: `IFCLINEARPLACEMENT` / `IFCAXIS2PLACEMENTLINEAR` /
 *   `IFCPOINTBYDISTANCEEXPRESSION` station + offset frame evaluation.
 * - `tessellateSectionedSolidHorizontal`: sweeps 2D cross-section profiles along sampled 3D
 *   stations into a closed indexed triangle mesh (`IfcMeshLike`).
 * - `extractMaterialLayerStack`: resolves `IFCRELASSOCIATESMATERIAL` ->
 *   `IFCMATERIALLAYERSETUSAGE` -> `IFCMATERIALLAYERSET` -> `IFCMATERIALLAYER` into ordered layers.
 *
 * NOTE: Intentionally uses structural interfaces from `./ifc-compiler.js` with zero
 * dependency on `@modelscript/ifc`.
 */

import {
  evaluateIfcProfile,
  type IfcAabbLike,
  type IfcEntityRecordLike,
  type IfcEvaluatedProfile,
  type IfcIndexLike,
  type IfcMeshLike,
  type IfcParamValueLike,
  resolvePlacementMatrix,
} from "./ifc-compiler.js";
import { IDENTITY, mat4Multiply } from "./transforms.js";
import type { Mat4, Vec3 } from "./types.js";

// ── Public Types ────────────────────────────────────────────────────────

/** A sampled 3D station along an IFC4X3 alignment centerline. */
export interface AlignmentStation {
  /** Chainage / distance along horizontal alignment in meters. */
  distAlongM: number;
  /** World X coordinate in meters. */
  x: number;
  /** World Y coordinate in meters. */
  y: number;
  /** World Z elevation in meters. */
  z: number;
  /** Unit 3D forward tangent vector along the 3D alignment. */
  tangent: [number, number, number];
  /** Unit 3D upward normal vector orthogonal to `tangent`. */
  normal: [number, number, number];
}

/** A single resolved material ply from an IFC material layer assembly. */
export interface MaterialLayerEntry {
  /** Material name (from `IFCMATERIAL.Name` or `IFCMATERIALLAYER.Name`). */
  materialName: string;
  /** Layer thickness in meters. */
  thicknessM: number;
  /** Whether the layer represents an air gap / ventilated cavity. */
  isVentilated: boolean;
  /** Optional layer or material category label. */
  category?: string | undefined;
}

// ── STEP Parameter Helpers ──────────────────────────────────────────────

function argRef(args: readonly IfcParamValueLike[], idx: number): number | null {
  const v = args[idx];
  return v && v.kind === "ref" ? v.id : null;
}

function unwrapTyped(v: IfcParamValueLike | undefined): {
  value: IfcParamValueLike | null;
  typeName?: string | undefined;
} {
  let cur: IfcParamValueLike | null = v ?? null;
  let typeName: string | undefined;
  while (cur && cur.kind === "typed") {
    typeName = cur.type.toUpperCase();
    cur = cur.value;
  }
  return { value: cur, typeName };
}

function argNum(args: readonly IfcParamValueLike[], idx: number): number | null {
  const { value } = unwrapTyped(args[idx]);
  return value && value.kind === "number" && Number.isFinite(value.value) ? value.value : null;
}

function argStr(args: readonly IfcParamValueLike[], idx: number): string | undefined {
  const { value } = unwrapTyped(args[idx]);
  return value && value.kind === "string" ? value.value : undefined;
}

function argEnum(args: readonly IfcParamValueLike[], idx: number): string | undefined {
  const { value } = unwrapTyped(args[idx]);
  return value && value.kind === "enum" ? value.value.toUpperCase() : undefined;
}

function argList(args: readonly IfcParamValueLike[], idx: number): IfcParamValueLike[] {
  const v = args[idx];
  return v && v.kind === "list" ? v.items : [];
}

function getEnt(index: IfcIndexLike, id: number | null): IfcEntityRecordLike | undefined {
  return id !== null ? index.entitiesById.get(id) : undefined;
}

function readNumList(items: readonly IfcParamValueLike[]): number[] {
  const out: number[] = [];
  for (let i = 0; i < items.length; i++) {
    const { value } = unwrapTyped(items[i]);
    if (value && value.kind === "number" && Number.isFinite(value.value)) {
      out.push(value.value);
    }
  }
  return out;
}

function readPoint2D(index: IfcIndexLike, id: number | null, scale: number): [number, number] | null {
  const ent = getEnt(index, id);
  if (!ent) return null;
  const nums = readNumList(argList(ent.args, 0));
  if (nums.length < 2) return null;
  return [nums[0]! * scale, nums[1]! * scale];
}

function readDir3D(index: IfcIndexLike, id: number | null): Vec3 | null {
  const ent = getEnt(index, id);
  if (!ent) return null;
  const nums = readNumList(argList(ent.args, 0));
  if (nums.length < 2) return null;
  return normalizeVec3([nums[0]!, nums[1]!, nums[2] ?? 0]);
}

// ── Vector & Basis Helpers ──────────────────────────────────────────────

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

function buildBasisFromZX(zRaw: Vec3, xRefRaw: Vec3 | null): [Vec3, Vec3, Vec3] {
  const z = normalizeVec3(zRaw) ?? [0, 0, 1];
  const candidate = xRefRaw ?? [1, 0, 0];
  let d = dotVec3(candidate, z);
  let x = normalizeVec3([candidate[0] - d * z[0], candidate[1] - d * z[1], candidate[2] - d * z[2]]);
  if (!x) {
    const fb: Vec3 = Math.abs(z[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
    d = dotVec3(fb, z);
    x = normalizeVec3([fb[0] - d * z[0], fb[1] - d * z[1], fb[2] - d * z[2]]) ?? [1, 0, 0];
  }
  const y = normalizeVec3(crossVec3(z, x)) ?? [0, 1, 0];
  return [x, y, z];
}

function mat4FromBasis(x: Vec3, y: Vec3, z: Vec3, origin: Vec3): Mat4 {
  return [x[0], x[1], x[2], 0, y[0], y[1], y[2], 0, z[0], z[1], z[2], 0, origin[0], origin[1], origin[2], 1];
}

function transformPoint(p: Vec3, m: Mat4): Vec3 {
  return [
    m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12],
    m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13],
    m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14],
  ];
}

function transformDir(d: Vec3, m: Mat4): Vec3 {
  const v: Vec3 = [
    m[0] * d[0] + m[4] * d[1] + m[8] * d[2],
    m[1] * d[0] + m[5] * d[1] + m[9] * d[2],
    m[2] * d[0] + m[6] * d[1] + m[10] * d[2],
  ];
  return normalizeVec3(v) ?? d;
}

// ── Horizontal & Vertical Segment Parsing ───────────────────────────────

interface HorizontalSegment {
  startDistM: number;
  lengthM: number;
  x0: number;
  y0: number;
  theta0: number;
  k0: number;
  k1: number;
  kind: string;
}

interface VerticalSegment {
  startDistM: number;
  lengthM: number;
  z0: number;
  g0: number;
  g1: number;
  radiusM: number | null;
  kind: string;
}

function collectNestedChildren(index: IfcIndexLike, parentId: number): number[] {
  const children: number[] = [];
  for (const relType of ["IFCRELNESTS", "IFCRELAGGREGATES"]) {
    const rels = index.entitiesByType.get(relType) ?? [];
    for (let i = 0; i < rels.length; i++) {
      const rel = rels[i]!;
      if (argRef(rel.args, 4) !== parentId) continue;
      const items = argList(rel.args, 5);
      for (let j = 0; j < items.length; j++) {
        const it = items[j];
        if (it && it.kind === "ref") children.push(it.id);
      }
    }
  }
  return children;
}

function findAlignmentSegments(
  alignmentId: number,
  index: IfcIndexLike,
): { horizontal: HorizontalSegment[]; vertical: VerticalSegment[]; rootPlacementMat: Mat4 } {
  const ent = getEnt(index, alignmentId);
  const lengthScale = index.units.lengthToMeter || 1;
  const angleScale = index.units.angleToRadian || 1;
  const horizSegs: HorizontalSegment[] = [];
  const vertSegs: VerticalSegment[] = [];

  if (!ent) {
    return { horizontal: horizSegs, vertical: vertSegs, rootPlacementMat: IDENTITY };
  }

  const rootPlacementId = argRef(ent.args, 5);
  const rootPlacementMat = rootPlacementId !== null ? resolvePlacementMatrix(rootPlacementId, index) : IDENTITY;

  const t = ent.type.toUpperCase();
  const horizContainers: number[] = [];
  const vertContainers: number[] = [];

  if (t === "IFCALIGNMENTHORIZONTAL") {
    horizContainers.push(alignmentId);
  } else if (t === "IFCALIGNMENTVERTICAL") {
    vertContainers.push(alignmentId);
  } else {
    for (const childId of collectNestedChildren(index, alignmentId)) {
      const child = getEnt(index, childId);
      if (!child) continue;
      const ct = child.type.toUpperCase();
      if (ct === "IFCALIGNMENTHORIZONTAL") horizContainers.push(childId);
      else if (ct === "IFCALIGNMENTVERTICAL") vertContainers.push(childId);
    }
  }

  const extractGeomParamEnt = (segOrParamId: number): IfcEntityRecordLike | undefined => {
    const node = getEnt(index, segOrParamId);
    if (!node) return undefined;
    const nt = node.type.toUpperCase();
    if (nt === "IFCALIGNMENTSEGMENT") {
      return getEnt(index, argRef(node.args, 7));
    }
    return node;
  };

  let accumDistM = 0;
  for (const hId of horizContainers) {
    for (const segId of collectNestedChildren(index, hId)) {
      const param = extractGeomParamEnt(segId);
      if (!param || param.type.toUpperCase() !== "IFCALIGNMENTHORIZONTALSEGMENT") continue;

      const pt = readPoint2D(index, argRef(param.args, 2), lengthScale) ?? [0, 0];
      const theta0 = (argNum(param.args, 3) ?? 0) * angleScale;
      const rStartRaw = argNum(param.args, 4) ?? 0;
      const rEndRaw = argNum(param.args, 5) ?? 0;
      const rStart = rStartRaw * lengthScale;
      const rEnd = rEndRaw * lengthScale;
      const lengthM = Math.max(0, (argNum(param.args, 6) ?? 0) * lengthScale);
      const kind = argEnum(param.args, 8) ?? "LINE";

      const k0 = Math.abs(rStart) > 1e-12 ? 1 / rStart : 0;
      const k1 = Math.abs(rEnd) > 1e-12 ? 1 / rEnd : 0;

      horizSegs.push({
        startDistM: accumDistM,
        lengthM,
        x0: pt[0],
        y0: pt[1],
        theta0,
        k0,
        k1,
        kind,
      });
      accumDistM += lengthM;
    }
  }

  for (const vId of vertContainers) {
    for (const segId of collectNestedChildren(index, vId)) {
      const param = extractGeomParamEnt(segId);
      if (!param || param.type.toUpperCase() !== "IFCALIGNMENTVERTICALSEGMENT") continue;

      const startDistM = (argNum(param.args, 2) ?? 0) * lengthScale;
      const lengthM = Math.max(0, (argNum(param.args, 3) ?? 0) * lengthScale);
      const z0 = (argNum(param.args, 4) ?? 0) * lengthScale;
      const g0 = argNum(param.args, 5) ?? 0;
      const g1Raw = argNum(param.args, 6);
      const radiusRaw = argNum(param.args, 7);
      const radiusM = radiusRaw !== null ? radiusRaw * lengthScale : null;
      const kind = argEnum(param.args, 8) ?? "CONSTANTGRADIENT";

      const g1 = g1Raw !== null ? g1Raw : radiusM !== null && Math.abs(radiusM) > 1e-12 ? g0 + lengthM / radiusM : g0;

      vertSegs.push({
        startDistM,
        lengthM,
        z0,
        g0,
        g1,
        radiusM,
        kind,
      });
    }
  }

  vertSegs.sort((a, b) => a.startDistM - b.startDistM);
  return { horizontal: horizSegs, vertical: vertSegs, rootPlacementMat };
}

// ── Horizontal & Vertical Analytic / Simpson Evaluation ─────────────────

function clothoidAngle(seg: HorizontalSegment, u: number): number {
  if (seg.lengthM <= 1e-12) return seg.theta0;
  return seg.theta0 + seg.k0 * u + ((seg.k1 - seg.k0) / (2 * seg.lengthM)) * u * u;
}

function transitionCurvatureAngle(seg: HorizontalSegment, u: number): number {
  const L = seg.lengthM;
  if (L <= 1e-12) return seg.theta0;
  if (seg.kind === "BLOSSCURVE") {
    const t = u / L;
    // kappa(u) = k0 + (k1 - k0)*(3t^2 - 2t^3) => int = k0*u + (k1-k0)*L*(t^3 - 0.5*t^4)
    return seg.theta0 + seg.k0 * u + (seg.k1 - seg.k0) * L * (t * t * t - 0.5 * t * t * t * t);
  }
  if (seg.kind === "COSINECURVE") {
    const dk = seg.k1 - seg.k0;
    // kappa(u) = k0 + dk*0.5*(1 - cos(pi*u/L)) => int = k0*u + 0.5*dk*(u - (L/pi)*sin(pi*u/L))
    return seg.theta0 + seg.k0 * u + 0.5 * dk * (u - (L / Math.PI) * Math.sin((Math.PI * u) / L));
  }
  if (seg.kind === "SINECURVE") {
    const dk = seg.k1 - seg.k0;
    // kappa(u) = k0 + dk*(u/L - (1/(2pi))*sin(2pi*u/L))
    return (
      seg.theta0 +
      seg.k0 * u +
      dk * ((u * u) / (2 * L) - (L / (4 * Math.PI * Math.PI)) * (1 - Math.cos((2 * Math.PI * u) / L)))
    );
  }
  // Standard CLOTHOID / CUBICSPIRAL / HELMERTCURVE / linear curvature transition
  return clothoidAngle(seg, u);
}

/**
 * Integrates `(cos(theta(t)), sin(theta(t)))` from `uStart` to `uEnd` using
 * composite Simpson's 1/3 rule for Fresnel / transition spiral evaluation.
 */
function simpsonIntegrateXY(seg: HorizontalSegment, uStart: number, uEnd: number): [number, number] {
  const du = uEnd - uStart;
  if (Math.abs(du) <= 1e-12) return [0, 0];

  const dTheta = Math.abs(transitionCurvatureAngle(seg, uEnd) - transitionCurvatureAngle(seg, uStart));
  const panels = Math.min(512, Math.max(8, Math.ceil(dTheta * 24), Math.ceil(Math.abs(du) / 0.5)));
  const n = panels * 2;
  const h = du / n;

  let sumX = 0;
  let sumY = 0;

  for (let i = 0; i <= n; i++) {
    const u = uStart + i * h;
    const th = transitionCurvatureAngle(seg, u);
    const w = i === 0 || i === n ? 1 : i % 2 === 1 ? 4 : 2;
    sumX += w * Math.cos(th);
    sumY += w * Math.sin(th);
  }

  return [(h / 3) * sumX, (h / 3) * sumY];
}

function evaluateHorizontalSegmentAt(seg: HorizontalSegment, uRaw: number): { x: number; y: number; theta: number } {
  const u = Math.max(0, Math.min(seg.lengthM, uRaw));

  if (seg.kind === "LINE" || (Math.abs(seg.k0) < 1e-12 && Math.abs(seg.k1) < 1e-12)) {
    return {
      x: seg.x0 + u * Math.cos(seg.theta0),
      y: seg.y0 + u * Math.sin(seg.theta0),
      theta: seg.theta0,
    };
  }

  if (seg.kind === "CIRCULARARC" || Math.abs(seg.k1 - seg.k0) < 1e-12) {
    const k = Math.abs(seg.k0) > 1e-12 ? seg.k0 : seg.k1;
    if (Math.abs(k) < 1e-12) {
      return {
        x: seg.x0 + u * Math.cos(seg.theta0),
        y: seg.y0 + u * Math.sin(seg.theta0),
        theta: seg.theta0,
      };
    }
    const R = 1 / k;
    const theta = seg.theta0 + k * u;
    return {
      x: seg.x0 + R * (Math.sin(theta) - Math.sin(seg.theta0)),
      y: seg.y0 - R * (Math.cos(theta) - Math.cos(seg.theta0)),
      theta,
    };
  }

  // CLOTHOID or general spiral curvature transition integrated via composite Simpson's rule
  const [dx, dy] = simpsonIntegrateXY(seg, 0, u);
  return {
    x: seg.x0 + dx,
    y: seg.y0 + dy,
    theta: transitionCurvatureAngle(seg, u),
  };
}

function evaluateVerticalProfileAt(vertSegs: readonly VerticalSegment[], s: number): { z: number; grade: number } {
  const active = vertSegs.filter((v) => v.lengthM > 1e-9);
  if (active.length === 0) {
    if (vertSegs.length > 0) {
      return { z: vertSegs[0]!.z0, grade: vertSegs[0]!.g0 };
    }
    return { z: 0, grade: 0 };
  }

  // Locate enclosing segment or extrapolate smoothly at ends
  let seg = active[0]!;
  if (s < seg.startDistM) {
    const du = s - seg.startDistM;
    return { z: seg.z0 + seg.g0 * du, grade: seg.g0 };
  }

  let found = false;
  for (let i = 0; i < active.length; i++) {
    const cand = active[i]!;
    if (s <= cand.startDistM + cand.lengthM + 1e-9 || i === active.length - 1) {
      seg = cand;
      found = true;
      break;
    }
  }
  if (!found) {
    seg = active[active.length - 1]!;
  }

  const u = s - seg.startDistM;
  if (u > seg.lengthM) {
    const endEval = evaluateVerticalSegmentLocal(seg, seg.lengthM);
    const du = u - seg.lengthM;
    return { z: endEval.z + endEval.grade * du, grade: endEval.grade };
  }

  return evaluateVerticalSegmentLocal(seg, Math.max(0, u));
}

function evaluateVerticalSegmentLocal(seg: VerticalSegment, u: number): { z: number; grade: number } {
  const L = seg.lengthM;
  if (L <= 1e-12 || seg.kind === "CONSTANTGRADIENT") {
    return {
      z: seg.z0 + seg.g0 * u,
      grade: seg.g0,
    };
  }

  if (seg.kind === "CIRCULARARC" && seg.radiusM !== null && Math.abs(seg.radiusM) > 1e-12) {
    const Rabs = Math.abs(seg.radiusM);
    const sign = seg.g1 < seg.g0 ? -1 : seg.g1 > seg.g0 ? 1 : Math.sign(seg.radiusM);
    const R = sign * Rabs;
    const a0 = Math.atan(seg.g0);
    const sinA = Math.max(-0.999999, Math.min(0.999999, Math.sin(a0) + u / R));
    const a = Math.asin(sinA);
    return {
      z: seg.z0 - R * (Math.cos(a) - Math.cos(a0)),
      grade: Math.tan(a),
    };
  }

  // PARABOLICARC (and fallback smooth gradient transition)
  const dg = seg.g1 - seg.g0;
  const grade = seg.g0 + (dg / L) * u;
  const z = seg.z0 + seg.g0 * u + (dg / (2 * L)) * u * u;
  return { z, grade };
}

function makeStation(
  distAlongM: number,
  x: number,
  y: number,
  z: number,
  theta: number,
  grade: number,
  rootMat: Mat4,
): AlignmentStation {
  const invLen = 1 / Math.hypot(1, grade);
  const cosT = Math.cos(theta);
  const sinT = Math.sin(theta);

  const localTangent: Vec3 = [cosT * invLen, sinT * invLen, grade * invLen];
  const localNormal: Vec3 = [-grade * cosT * invLen, -grade * sinT * invLen, invLen];

  const wp = transformPoint([x, y, z], rootMat);
  const wt = transformDir(localTangent, rootMat);
  const wnRaw = transformDir(localNormal, rootMat);
  // Re-orthonormalize normal against tangent after transform
  const dot = dotVec3(wnRaw, wt);
  const wn = normalizeVec3([wnRaw[0] - dot * wt[0], wnRaw[1] - dot * wt[1], wnRaw[2] - dot * wt[2]]) ?? wnRaw;

  return {
    distAlongM,
    x: wp[0],
    y: wp[1],
    z: wp[2],
    tangent: [wt[0], wt[1], wt[2]],
    normal: [wn[0], wn[1], wn[2]],
  };
}

// ── Public API: Alignment Sampling ──────────────────────────────────────

/**
 * Samples an IFC4X3 `IFCALIGNMENT` (horizontal `LINE`, `CIRCULARARC`, `CLOTHOID` +
 * vertical `CONSTANTGRADIENT`, `PARABOLICARC`, `CIRCULARARC`) into 3D stations.
 */
export function sampleIfcAlignment3D(alignmentId: number, index: IfcIndexLike, stepM = 5): AlignmentStation[] {
  const step = Math.max(stepM, 1e-3);
  const { horizontal, vertical, rootPlacementMat } = findAlignmentSegments(alignmentId, index);
  const activeHoriz = horizontal.filter((s) => s.lengthM > 1e-9);

  if (activeHoriz.length === 0) {
    if (horizontal.length > 0) {
      const h0 = horizontal[0]!;
      const v0 = evaluateVerticalProfileAt(vertical, 0);
      return [makeStation(0, h0.x0, h0.y0, v0.z, h0.theta0, v0.grade, rootPlacementMat)];
    }
    return [];
  }

  const totalLength = activeHoriz.reduce((acc, s) => acc + s.lengthM, 0);

  // Collect sorted, deduplicated station distances: uniform stepM grid + all segment boundaries
  const distSet: number[] = [0, totalLength];
  for (let d = step; d < totalLength - 1e-6; d += step) {
    distSet.push(d);
  }
  for (let i = 0; i < activeHoriz.length; i++) {
    const s = activeHoriz[i]!;
    distSet.push(s.startDistM, s.startDistM + s.lengthM);
  }
  for (let i = 0; i < vertical.length; i++) {
    const v = vertical[i]!;
    if (v.startDistM >= 0 && v.startDistM <= totalLength) distSet.push(v.startDistM);
    const vEnd = v.startDistM + v.lengthM;
    if (vEnd >= 0 && vEnd <= totalLength) distSet.push(vEnd);
  }

  distSet.sort((a, b) => a - b);
  const distances: number[] = [];
  for (let i = 0; i < distSet.length; i++) {
    const d = distSet[i]!;
    if (distances.length === 0 || d - distances[distances.length - 1]! > 1e-6) {
      distances.push(d);
    }
  }
  if (distances.length > 0) {
    distances[distances.length - 1] = totalLength;
  }

  const stations: AlignmentStation[] = [];
  let segIdx = 0;

  for (let i = 0; i < distances.length; i++) {
    const s = distances[i]!;
    while (
      segIdx + 1 < activeHoriz.length &&
      s > activeHoriz[segIdx]!.startDistM + activeHoriz[segIdx]!.lengthM + 1e-9
    ) {
      segIdx++;
    }
    const hSeg = activeHoriz[segIdx]!;
    const u = Math.max(0, Math.min(hSeg.lengthM, s - hSeg.startDistM));
    const hEval = evaluateHorizontalSegmentAt(hSeg, u);
    const vEval = evaluateVerticalProfileAt(vertical, s);
    stations.push(makeStation(s, hEval.x, hEval.y, vEval.z, hEval.theta, vEval.grade, rootPlacementMat));
  }

  return stations;
}

// ── Station Interpolation & Linear Placement Resolution ─────────────────

function interpolateStationAt(stations: readonly AlignmentStation[], distAlongM: number): AlignmentStation {
  if (stations.length === 0) {
    return {
      distAlongM: 0,
      x: 0,
      y: 0,
      z: 0,
      tangent: [1, 0, 0],
      normal: [0, 0, 1],
    };
  }
  if (stations.length === 1 || distAlongM <= stations[0]!.distAlongM) {
    return stations[0]!;
  }
  const last = stations[stations.length - 1]!;
  if (distAlongM >= last.distAlongM) {
    return last;
  }

  // Binary search bracketing station pair
  let lo = 0;
  let hi = stations.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (stations[mid]!.distAlongM <= distAlongM) lo = mid;
    else hi = mid;
  }

  const a = stations[lo]!;
  const b = stations[hi]!;
  const span = b.distAlongM - a.distAlongM;
  const t = span > 1e-12 ? (distAlongM - a.distAlongM) / span : 0;

  const x = a.x + t * (b.x - a.x);
  const y = a.y + t * (b.y - a.y);
  const z = a.z + t * (b.z - a.z);

  const tan =
    normalizeVec3([
      a.tangent[0] + t * (b.tangent[0] - a.tangent[0]),
      a.tangent[1] + t * (b.tangent[1] - a.tangent[1]),
      a.tangent[2] + t * (b.tangent[2] - a.tangent[2]),
    ]) ?? a.tangent;

  const nRaw: Vec3 = [
    a.normal[0] + t * (b.normal[0] - a.normal[0]),
    a.normal[1] + t * (b.normal[1] - a.normal[1]),
    a.normal[2] + t * (b.normal[2] - a.normal[2]),
  ];
  const d = dotVec3(nRaw, tan);
  const norm = normalizeVec3([nRaw[0] - d * tan[0], nRaw[1] - d * tan[1], nRaw[2] - d * tan[2]]) ?? a.normal;

  return {
    distAlongM,
    x,
    y,
    z,
    tangent: [tan[0], tan[1], tan[2]],
    normal: [norm[0], norm[1], norm[2]],
  };
}

function findOwnerAlignmentIdForCurve(curveId: number, index: IfcIndexLike): number | null {
  const alignments = index.entitiesByType.get("IFCALIGNMENT") ?? [];
  for (let i = 0; i < alignments.length; i++) {
    const align = alignments[i]!;
    const prodShapeId = argRef(align.args, 6);
    if (prodShapeId === null) continue;
    const prodShape = getEnt(index, prodShapeId);
    if (!prodShape) continue;
    for (const repRef of argList(prodShape.args, 2)) {
      if (!repRef || repRef.kind !== "ref") continue;
      const rep = getEnt(index, repRef.id);
      if (!rep) continue;
      for (const item of argList(rep.args, 3)) {
        if (!item || item.kind !== "ref") continue;
        if (item.id === curveId) return align.id;
        const itemEnt = getEnt(index, item.id);
        if (itemEnt && itemEnt.type.toUpperCase() === "IFCGRADIENTCURVE") {
          if (argRef(itemEnt.args, 3) === curveId) return align.id;
        }
      }
    }
  }
  return alignments.length > 0 ? alignments[0]!.id : null;
}

function resolveStationsForBasisCurve(
  basisCurveId: number | null,
  index: IfcIndexLike,
  provided?: readonly AlignmentStation[],
): readonly AlignmentStation[] {
  if (basisCurveId !== null) {
    const curveEnt = getEnt(index, basisCurveId);
    if (curveEnt) {
      const ct = curveEnt.type.toUpperCase();
      if (ct === "IFCALIGNMENT" || ct === "IFCALIGNMENTHORIZONTAL" || ct === "IFCALIGNMENTVERTICAL") {
        // If caller explicitly passed stations and there's only one alignment or matching curve,
        // prefer provided stations if non-empty unless basisCurve points to a distinct alignment.
        const sampled = sampleIfcAlignment3D(basisCurveId, index, 2);
        if (sampled.length > 0) return sampled;
      }
      if (provided && provided.length > 0) return provided;

      const ownerId = findOwnerAlignmentIdForCurve(basisCurveId, index);
      if (ownerId !== null) {
        const sampled = sampleIfcAlignment3D(ownerId, index, 2);
        if (sampled.length > 0) return sampled;
      }

      // Fallback: IFCPOLYLINE directrix
      if (ct === "IFCPOLYLINE") {
        const scale = index.units.lengthToMeter || 1;
        const pts: Vec3[] = [];
        for (const item of argList(curveEnt.args, 0)) {
          if (!item || item.kind !== "ref") continue;
          const pEnt = getEnt(index, item.id);
          if (!pEnt) continue;
          const nums = readNumList(argList(pEnt.args, 0));
          if (nums.length >= 2) {
            pts.push([nums[0]! * scale, nums[1]! * scale, (nums[2] ?? 0) * scale]);
          }
        }
        if (pts.length >= 2) {
          const out: AlignmentStation[] = [];
          let dist = 0;
          for (let i = 0; i < pts.length; i++) {
            const p = pts[i]!;
            const next = i + 1 < pts.length ? pts[i + 1]! : p;
            const prev = i > 0 ? pts[i - 1]! : p;
            if (i > 0) dist += Math.hypot(p[0] - prev[0], p[1] - prev[1], p[2] - prev[2]);
            const dx = i + 1 < pts.length ? next[0] - p[0] : p[0] - prev[0];
            const dy = i + 1 < pts.length ? next[1] - p[1] : p[1] - prev[1];
            const dz = i + 1 < pts.length ? next[2] - p[2] : p[2] - prev[2];
            const tan = normalizeVec3([dx, dy, dz]) ?? [1, 0, 0];
            const lateral = normalizeVec3([-tan[1], tan[0], 0]) ?? [0, 1, 0];
            const norm = normalizeVec3(crossVec3(tan, lateral)) ?? [0, 0, 1];
            out.push({
              distAlongM: dist,
              x: p[0],
              y: p[1],
              z: p[2],
              tangent: [tan[0], tan[1], tan[2]],
              normal: [norm[0], norm[1], norm[2]],
            });
          }
          return out;
        }
      }
    }
  }

  if (provided && provided.length > 0) return provided;

  const firstAlign = (index.entitiesByType.get("IFCALIGNMENT") ?? [])[0];
  if (firstAlign) {
    return sampleIfcAlignment3D(firstAlign.id, index, 2);
  }
  return [];
}

function readPointByDistanceMeta(
  ptId: number | null,
  index: IfcIndexLike,
): {
  distAlongM: number;
  offsetLateralM: number;
  offsetVerticalM: number;
  offsetLongitudinalM: number;
  basisCurveId: number | null;
  isNormalizedParam: boolean;
} | null {
  const ent = getEnt(index, ptId);
  if (!ent || ent.type.toUpperCase() !== "IFCPOINTBYDISTANCEEXPRESSION") return null;
  const scale = index.units.lengthToMeter || 1;
  const { value: distVal, typeName } = unwrapTyped(ent.args[0]);
  const rawDist = distVal && distVal.kind === "number" && Number.isFinite(distVal.value) ? distVal.value : 0;
  const isNormalizedParam = typeName === "IFCPARAMETERVALUE";

  return {
    distAlongM: isNormalizedParam ? rawDist : rawDist * scale,
    offsetLateralM: (argNum(ent.args, 1) ?? 0) * scale,
    offsetVerticalM: (argNum(ent.args, 2) ?? 0) * scale,
    offsetLongitudinalM: (argNum(ent.args, 3) ?? 0) * scale,
    basisCurveId: argRef(ent.args, 4),
    isNormalizedParam,
  };
}

function resolveAxis2PlacementLinearMatrix(
  axisLinearId: number,
  index: IfcIndexLike,
  alignmentStations?: readonly AlignmentStation[],
): { mat: Mat4; distAlongM: number } {
  const ent = getEnt(index, axisLinearId);
  if (!ent) return { mat: IDENTITY, distAlongM: 0 };

  const t = ent.type.toUpperCase();
  if (t === "IFCAXIS2PLACEMENT3D") {
    return { mat: resolvePlacementMatrix(axisLinearId, index), distAlongM: 0 };
  }

  let ptMeta: ReturnType<typeof readPointByDistanceMeta> = null;
  let axisOverride: Vec3 | null = null;
  let refOverride: Vec3 | null = null;

  if (t === "IFCPOINTBYDISTANCEEXPRESSION") {
    ptMeta = readPointByDistanceMeta(axisLinearId, index);
  } else if (t === "IFCAXIS2PLACEMENTLINEAR") {
    ptMeta = readPointByDistanceMeta(argRef(ent.args, 0), index);
    axisOverride = readDir3D(index, argRef(ent.args, 1));
    refOverride = readDir3D(index, argRef(ent.args, 2));
  }

  if (!ptMeta) {
    return { mat: resolvePlacementMatrix(axisLinearId, index), distAlongM: 0 };
  }

  const stations =
    alignmentStations && alignmentStations.length > 0 && ptMeta.basisCurveId === null
      ? alignmentStations
      : alignmentStations && alignmentStations.length > 0
        ? alignmentStations
        : resolveStationsForBasisCurve(ptMeta.basisCurveId, index);

  const totalLen = stations.length > 0 ? stations[stations.length - 1]!.distAlongM : 0;
  const distAlongM = ptMeta.isNormalizedParam ? ptMeta.distAlongM * totalLen : ptMeta.distAlongM;
  const st = interpolateStationAt(stations, distAlongM);

  const tangent: Vec3 = st.tangent;
  const upNormal: Vec3 = st.normal;
  const lateralLeft: Vec3 = normalizeVec3(crossVec3(upNormal, tangent)) ?? [0, 1, 0];

  const origin: Vec3 = [
    st.x +
      tangent[0] * ptMeta.offsetLongitudinalM +
      lateralLeft[0] * ptMeta.offsetLateralM +
      upNormal[0] * ptMeta.offsetVerticalM,
    st.y +
      tangent[1] * ptMeta.offsetLongitudinalM +
      lateralLeft[1] * ptMeta.offsetLateralM +
      upNormal[1] * ptMeta.offsetVerticalM,
    st.z +
      tangent[2] * ptMeta.offsetLongitudinalM +
      lateralLeft[2] * ptMeta.offsetLateralM +
      upNormal[2] * ptMeta.offsetVerticalM,
  ];

  const zAxis = axisOverride ?? upNormal;
  const xRef = refOverride ?? tangent;
  const [x, y, z] = buildBasisFromZX(zAxis, xRef);

  return { mat: mat4FromBasis(x, y, z, origin), distAlongM };
}

/**
 * Resolves an IFC4X3 `IFCLINEARPLACEMENT`, `IFCAXIS2PLACEMENTLINEAR`, or
 * `IFCPOINTBYDISTANCEEXPRESSION` into a 4x4 column-major world transformation matrix in meters.
 */
export function resolveLinearPlacementMatrix(
  linearPlacementId: number,
  index: IfcIndexLike,
  alignmentStations?: readonly AlignmentStation[],
): Mat4 {
  const ent = getEnt(index, linearPlacementId);
  if (!ent) return IDENTITY;

  const t = ent.type.toUpperCase();
  if (t === "IFCLINEARPLACEMENT") {
    const relToId = argRef(ent.args, 0);
    const relLinearId = argRef(ent.args, 1);
    const cartesianFallbackId = argRef(ent.args, 2);

    const parentMat = relToId !== null ? resolveLinearPlacementMatrix(relToId, index, alignmentStations) : IDENTITY;

    if (relLinearId !== null) {
      const { mat } = resolveAxis2PlacementLinearMatrix(relLinearId, index, alignmentStations);
      return mat4Multiply(parentMat, mat);
    }
    if (cartesianFallbackId !== null) {
      return mat4Multiply(parentMat, resolvePlacementMatrix(cartesianFallbackId, index));
    }
    return parentMat;
  }

  if (t === "IFCAXIS2PLACEMENTLINEAR" || t === "IFCPOINTBYDISTANCEEXPRESSION") {
    return resolveAxis2PlacementLinearMatrix(linearPlacementId, index, alignmentStations).mat;
  }

  return resolvePlacementMatrix(linearPlacementId, index);
}

// ── 2D Polygon Triangulation & Profile Resampling ───────────────────────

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

function bridgeHolesIntoOuter(
  outerCCW: readonly [number, number][],
  holesCW: readonly (readonly [number, number][])[],
): Array<[number, number]> {
  let poly: Array<[number, number]> = outerCCW.map((p) => [p[0], p[1]]);
  if (holesCW.length === 0) return poly;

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
    let bestT = Infinity;
    let bestEdgeIdx = 0;
    let bestIx = mx;
    let found = false;

    for (let i = 0; i < poly.length; i++) {
      const a = poly[i]!;
      const b = poly[(i + 1) % poly.length]!;
      if ((a[1] <= my && b[1] > my) || (b[1] <= my && a[1] > my)) {
        const frac = (my - a[1]) / (b[1] - a[1]);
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
      let bestDist = Infinity;
      for (let i = 0; i < poly.length; i++) {
        const q = poly[i]!;
        if (pointInTriangle2D(q, M, [bestIx, my], P)) {
          const dist = Math.hypot(q[0] - mx, q[1] - my);
          if (dist < bestDist) {
            bestDist = dist;
            bridgeOuterIdx = i;
          }
        }
      }
    } else {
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
    for (let i = 0; i <= bridgeOuterIdx; i++) merged.push(poly[i]!);
    for (let k = 0; k < rotatedHole.length; k++) merged.push(rotatedHole[k]!);
    merged.push([M[0], M[1]], [pBridge[0], pBridge[1]]);
    for (let i = bridgeOuterIdx + 1; i < poly.length; i++) merged.push(poly[i]!);
    poly = merged;
  }

  return poly;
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

function resampleClosedRing(ring: readonly [number, number][], targetCount: number): Array<[number, number]> {
  if (ring.length === targetCount || ring.length < 2) {
    return ring.map((p) => [p[0], p[1]]);
  }
  const cumLen: number[] = [0];
  let total = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i]!;
    const b = ring[(i + 1) % ring.length]!;
    total += Math.hypot(b[0] - a[0], b[1] - a[1]);
    cumLen.push(total);
  }
  if (total <= 1e-12) {
    return Array.from({ length: targetCount }, () => [ring[0]![0], ring[0]![1]]);
  }

  const out: Array<[number, number]> = [];
  let seg = 0;
  for (let k = 0; k < targetCount; k++) {
    const s = (k / targetCount) * total;
    while (seg + 1 < ring.length && cumLen[seg + 1]! < s) seg++;
    const s0 = cumLen[seg]!;
    const s1 = cumLen[seg + 1]!;
    const frac = s1 - s0 > 1e-12 ? (s - s0) / (s1 - s0) : 0;
    const a = ring[seg]!;
    const b = ring[(seg + 1) % ring.length]!;
    out.push([a[0] + frac * (b[0] - a[0]), a[1] + frac * (b[1] - a[1])]);
  }
  return out;
}

function interpolateProfile(a: IfcEvaluatedProfile, b: IfcEvaluatedProfile, t: number): IfcEvaluatedProfile {
  if (t <= 1e-9) return a;
  if (t >= 1 - 1e-9) return b;

  const nOuter = Math.max(a.outer.length, b.outer.length);
  const ao = resampleClosedRing(a.outer, nOuter);
  const bo = resampleClosedRing(b.outer, nOuter);
  const outer: Array<[number, number]> = [];
  for (let i = 0; i < nOuter; i++) {
    outer.push([ao[i]![0] + t * (bo[i]![0] - ao[i]![0]), ao[i]![1] + t * (bo[i]![1] - ao[i]![1])]);
  }

  const holes: Array<Array<[number, number]>> = [];
  if (a.holes.length === b.holes.length) {
    for (let h = 0; h < a.holes.length; h++) {
      const ha = a.holes[h]!;
      const hb = b.holes[h]!;
      const nh = Math.max(ha.length, hb.length);
      const ra = resampleClosedRing(ha, nh);
      const rb = resampleClosedRing(hb, nh);
      const hr: Array<[number, number]> = [];
      for (let i = 0; i < nh; i++) {
        hr.push([ra[i]![0] + t * (rb[i]![0] - ra[i]![0]), ra[i]![1] + t * (rb[i]![1] - ra[i]![1])]);
      }
      holes.push(hr);
    }
  }

  return { outer, holes };
}

// ── Mesh Assembly Helpers ───────────────────────────────────────────────

function appendTri(vertices: number[], normals: number[], indices: number[], a: Vec3, b: Vec3, c: Vec3): void {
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
  const nx = cx / len,
    ny = cy / len,
    nz = cz / len;
  const base = vertices.length / 3;
  vertices.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
  normals.push(nx, ny, nz, nx, ny, nz, nx, ny, nz);
  indices.push(base, base + 1, base + 2);
}

function appendQuad(
  vertices: number[],
  normals: number[],
  indices: number[],
  p0: Vec3,
  p1: Vec3,
  p2: Vec3,
  p3: Vec3,
): void {
  appendTri(vertices, normals, indices, p0, p1, p2);
  appendTri(vertices, normals, indices, p0, p2, p3);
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
    const x = vertices[i]!,
      y = vertices[i + 1]!,
      z = vertices[i + 2]!;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  return { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] };
}

function findSectionedSolidInProduct(
  ent: IfcEntityRecordLike,
  index: IfcIndexLike,
): { solidEnt: IfcEntityRecordLike; productPlacementMat: Mat4 } | null {
  const t = ent.type.toUpperCase();
  if (t === "IFCSECTIONEDSOLIDHORIZONTAL" || t === "IFCSECTIONEDSOLID" || t === "IFCSECTIONEDSPINE") {
    return { solidEnt: ent, productPlacementMat: IDENTITY };
  }
  const prodShape = getEnt(index, argRef(ent.args, 6));
  if (!prodShape) return null;
  const placementId = argRef(ent.args, 5);
  const productPlacementMat = placementId !== null ? resolvePlacementMatrix(placementId, index) : IDENTITY;

  for (const repRef of argList(prodShape.args, 2)) {
    if (!repRef || repRef.kind !== "ref") continue;
    const rep = getEnt(index, repRef.id);
    if (!rep) continue;
    for (const itemRef of argList(rep.args, 3)) {
      if (!itemRef || itemRef.kind !== "ref") continue;
      const item = getEnt(index, itemRef.id);
      if (!item) continue;
      const it = item.type.toUpperCase();
      if (it === "IFCSECTIONEDSOLIDHORIZONTAL" || it === "IFCSECTIONEDSOLID" || it === "IFCSECTIONEDSPINE") {
        return { solidEnt: item, productPlacementMat };
      }
    }
  }
  return null;
}

// ── Public API: Sectioned Solid Horizontal Sweeping ─────────────────────

/**
 * Tessellates an IFC4X3 `IFCSECTIONEDSOLIDHORIZONTAL` (or a product containing one)
 * by sweeping evaluated 2D cross-section profiles along sampled 3D alignment stations.
 */
export function tessellateSectionedSolidHorizontal(
  solidId: number,
  index: IfcIndexLike,
  stations?: readonly AlignmentStation[],
): IfcMeshLike {
  const rootEnt = getEnt(index, solidId);
  const emptyMesh: IfcMeshLike = {
    id: solidId,
    globalId: rootEnt ? argStr(rootEnt.args, 0) : undefined,
    name: rootEnt ? (argStr(rootEnt.args, 2) ?? `${rootEnt.type}_${solidId}`) : `SectionedSolid_${solidId}`,
    ifcType: rootEnt ? rootEnt.type : "IFCSECTIONEDSOLIDHORIZONTAL",
    color: [0.68, 0.7, 0.72],
    vertices: [],
    normals: [],
    indices: [],
    aabb: { min: [0, 0, 0], max: [0, 0, 0] },
  };
  if (!rootEnt) return emptyMesh;

  const found = findSectionedSolidInProduct(rootEnt, index);
  if (!found) return emptyMesh;
  const { solidEnt, productPlacementMat } = found;

  const directrixId = argRef(solidEnt.args, 0);
  const crossSectionRefs = argList(solidEnt.args, 1);
  const positionRefs = argList(solidEnt.args, 2);
  const fixedAxisVertical = argEnum(solidEnt.args, 3) !== "F";

  const baseStations = stations && stations.length > 0 ? stations : resolveStationsForBasisCurve(directrixId, index);

  if (baseStations.length < 2 || crossSectionRefs.length === 0) {
    return emptyMesh;
  }

  // Evaluate cross-sections and their anchor distances/offsets
  interface SectionKey {
    distAlongM: number;
    offsetLateralM: number;
    offsetVerticalM: number;
    profile: IfcEvaluatedProfile;
  }

  const sectionKeys: SectionKey[] = [];
  const totalLen = baseStations[baseStations.length - 1]!.distAlongM;

  for (let i = 0; i < crossSectionRefs.length; i++) {
    const pRef = crossSectionRefs[i];
    if (!pRef || pRef.kind !== "ref") continue;
    const profile = evaluateIfcProfile(pRef.id, index);
    if (!profile || profile.outer.length < 3) continue;

    let distAlongM = crossSectionRefs.length > 1 ? (i / (crossSectionRefs.length - 1)) * totalLen : 0;
    let offsetLateralM = 0;
    let offsetVerticalM = 0;

    const posRef = positionRefs[i];
    if (posRef && posRef.kind === "ref") {
      const posEnt = getEnt(index, posRef.id);
      if (posEnt) {
        const pt = posEnt.type.toUpperCase();
        if (pt === "IFCAXIS2PLACEMENTLINEAR") {
          const meta = readPointByDistanceMeta(argRef(posEnt.args, 0), index);
          if (meta) {
            distAlongM = meta.isNormalizedParam ? meta.distAlongM * totalLen : meta.distAlongM;
            offsetLateralM = meta.offsetLateralM;
            offsetVerticalM = meta.offsetVerticalM;
          }
        } else if (pt === "IFCPOINTBYDISTANCEEXPRESSION") {
          const meta = readPointByDistanceMeta(posEnt.id, index);
          if (meta) {
            distAlongM = meta.isNormalizedParam ? meta.distAlongM * totalLen : meta.distAlongM;
            offsetLateralM = meta.offsetLateralM;
            offsetVerticalM = meta.offsetVerticalM;
          }
        }
      }
    }

    sectionKeys.push({ distAlongM, offsetLateralM, offsetVerticalM, profile });
  }

  if (sectionKeys.length === 0) return emptyMesh;
  sectionKeys.sort((a, b) => a.distAlongM - b.distAlongM);

  const sMin = sectionKeys.length > 1 ? sectionKeys[0]!.distAlongM : baseStations[0]!.distAlongM;
  const sMax = sectionKeys.length > 1 ? sectionKeys[sectionKeys.length - 1]!.distAlongM : totalLen;
  if (sMax - sMin <= 1e-9) return emptyMesh;

  // Build ordered sweep station list covering [sMin, sMax] + all sectionKey distances
  const sweepDists: number[] = [sMin, sMax];
  for (let i = 0; i < baseStations.length; i++) {
    const d = baseStations[i]!.distAlongM;
    if (d > sMin + 1e-6 && d < sMax - 1e-6) sweepDists.push(d);
  }
  for (let i = 0; i < sectionKeys.length; i++) {
    const d = sectionKeys[i]!.distAlongM;
    if (d > sMin + 1e-6 && d < sMax - 1e-6) sweepDists.push(d);
  }
  sweepDists.sort((a, b) => a - b);

  const uniqueDists: number[] = [];
  for (let i = 0; i < sweepDists.length; i++) {
    const d = sweepDists[i]!;
    if (uniqueDists.length === 0 || d - uniqueDists[uniqueDists.length - 1]! > 1e-6) {
      uniqueDists.push(d);
    }
  }
  if (uniqueDists.length < 2) return emptyMesh;

  const evalSectionAt = (
    s: number,
  ): {
    profile: IfcEvaluatedProfile;
    offsetLateralM: number;
    offsetVerticalM: number;
  } => {
    if (sectionKeys.length === 1 || s <= sectionKeys[0]!.distAlongM) {
      const k = sectionKeys[0]!;
      return { profile: k.profile, offsetLateralM: k.offsetLateralM, offsetVerticalM: k.offsetVerticalM };
    }
    const last = sectionKeys[sectionKeys.length - 1]!;
    if (s >= last.distAlongM) {
      return { profile: last.profile, offsetLateralM: last.offsetLateralM, offsetVerticalM: last.offsetVerticalM };
    }
    let idx = 0;
    while (idx + 1 < sectionKeys.length && sectionKeys[idx + 1]!.distAlongM < s) idx++;
    const k0 = sectionKeys[idx]!;
    const k1 = sectionKeys[idx + 1]!;
    const span = k1.distAlongM - k0.distAlongM;
    const t = span > 1e-12 ? (s - k0.distAlongM) / span : 0;
    return {
      profile: interpolateProfile(k0.profile, k1.profile, t),
      offsetLateralM: k0.offsetLateralM + t * (k1.offsetLateralM - k0.offsetLateralM),
      offsetVerticalM: k0.offsetVerticalM + t * (k1.offsetVerticalM - k0.offsetVerticalM),
    };
  };

  interface StationRings3D {
    profile2D: IfcEvaluatedProfile;
    outer3D: Vec3[];
    holes3D: Vec3[][];
    map2D: (pt: readonly [number, number]) => Vec3;
  }

  const slices: StationRings3D[] = [];
  // Normalize outer & hole vertex counts across all sweep slices for clean quad stitching
  const sampledProfiles = uniqueDists.map((d) => ({ d, ...evalSectionAt(d) }));
  let maxOuterCount = 3;
  for (let i = 0; i < sampledProfiles.length; i++) {
    if (sampledProfiles[i]!.profile.outer.length > maxOuterCount) {
      maxOuterCount = sampledProfiles[i]!.profile.outer.length;
    }
  }

  for (let i = 0; i < sampledProfiles.length; i++) {
    const sp = sampledProfiles[i]!;
    const st = interpolateStationAt(baseStations, sp.d);
    const tangent: Vec3 = st.tangent;
    const lateral: Vec3 = normalizeVec3(crossVec3(st.normal, tangent)) ?? [0, 1, 0];
    const upVec: Vec3 = fixedAxisVertical ? (normalizeVec3(crossVec3(tangent, lateral)) ?? [0, 0, 1]) : st.normal;

    const center: Vec3 = [
      st.x + lateral[0] * sp.offsetLateralM + upVec[0] * sp.offsetVerticalM,
      st.y + lateral[1] * sp.offsetLateralM + upVec[1] * sp.offsetVerticalM,
      st.z + lateral[2] * sp.offsetLateralM + upVec[2] * sp.offsetVerticalM,
    ];

    const map2D = (pt: readonly [number, number]): Vec3 => {
      const local: Vec3 = [
        center[0] + lateral[0] * pt[0] + upVec[0] * pt[1],
        center[1] + lateral[1] * pt[0] + upVec[1] * pt[1],
        center[2] + lateral[2] * pt[0] + upVec[2] * pt[1],
      ];
      return productPlacementMat === IDENTITY ? local : transformPoint(local, productPlacementMat);
    };

    const outerResampled = resampleClosedRing(sp.profile.outer, maxOuterCount);
    const outer3D = outerResampled.map(map2D);
    const holes3D = sp.profile.holes.map((h) => h.map(map2D));
    slices.push({
      profile2D: { outer: outerResampled, holes: sp.profile.holes },
      outer3D,
      holes3D,
      map2D,
    });
  }

  const vertices: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];

  // Stitch side quads along outer ring and matching hole rings
  for (let k = 0; k < slices.length - 1; k++) {
    const sA = slices[k]!;
    const sB = slices[k + 1]!;
    const nO = sA.outer3D.length;
    for (let i = 0; i < nO; i++) {
      const j = (i + 1) % nO;
      appendQuad(vertices, normals, indices, sA.outer3D[i]!, sA.outer3D[j]!, sB.outer3D[j]!, sB.outer3D[i]!);
    }

    if (sA.holes3D.length === sB.holes3D.length) {
      for (let h = 0; h < sA.holes3D.length; h++) {
        const hA = sA.holes3D[h]!;
        const hB = sB.holes3D[h]!;
        if (hA.length !== hB.length || hA.length < 3) continue;
        for (let i = 0; i < hA.length; i++) {
          const j = (i + 1) % hA.length;
          appendQuad(vertices, normals, indices, hA[i]!, hA[j]!, hB[j]!, hB[i]!);
        }
      }
    }
  }

  // Start cap (reversed winding -> outward normal = -tangent)
  const firstSlice = slices[0]!;
  const startTri = triangulatePolygon2D(firstSlice.profile2D.outer, firstSlice.profile2D.holes);
  const startPts3D = startTri.points.map(firstSlice.map2D);
  for (let i = 0; i < startTri.triangles.length; i++) {
    const [a, b, c] = startTri.triangles[i]!;
    appendTri(vertices, normals, indices, startPts3D[a]!, startPts3D[c]!, startPts3D[b]!);
  }

  // End cap (CCW winding -> outward normal = +tangent)
  const lastSlice = slices[slices.length - 1]!;
  const endTri = triangulatePolygon2D(lastSlice.profile2D.outer, lastSlice.profile2D.holes);
  const endPts3D = endTri.points.map(lastSlice.map2D);
  for (let i = 0; i < endTri.triangles.length; i++) {
    const [a, b, c] = endTri.triangles[i]!;
    appendTri(vertices, normals, indices, endPts3D[a]!, endPts3D[b]!, endPts3D[c]!);
  }

  return {
    id: solidId,
    globalId: argStr(rootEnt.args, 0),
    name: argStr(rootEnt.args, 2) ?? `${rootEnt.type}_${solidId}`,
    ifcType: rootEnt.type,
    color: [0.68, 0.7, 0.72],
    vertices,
    normals,
    indices,
    aabb: computeAabb(vertices),
  };
}

// ── Public API: Multi-Layer Material Stack Extraction ───────────────────

function extractLayersFromMaterialNode(matId: number, index: IfcIndexLike, visited: Set<number>): MaterialLayerEntry[] {
  if (visited.has(matId)) return [];
  visited.add(matId);
  const ent = getEnt(index, matId);
  if (!ent) return [];

  const scale = index.units.lengthToMeter || 1;
  const t = ent.type.toUpperCase();

  if (t === "IFCMATERIALLAYERSETUSAGE") {
    const setId = argRef(ent.args, 0);
    return setId !== null ? extractLayersFromMaterialNode(setId, index, visited) : [];
  }

  if (t === "IFCMATERIALLAYERSET") {
    const layers: MaterialLayerEntry[] = [];
    for (const item of argList(ent.args, 0)) {
      if (item && item.kind === "ref") {
        layers.push(...extractLayersFromMaterialNode(item.id, index, visited));
      }
    }
    return layers;
  }

  if (t === "IFCMATERIALLAYER") {
    const innerMatId = argRef(ent.args, 0);
    const innerMat = getEnt(index, innerMatId);
    const thicknessRaw = argNum(ent.args, 1) ?? 0;
    const ventEnum = argEnum(ent.args, 2);
    const layerName = argStr(ent.args, 3);
    const layerCategory = argStr(ent.args, 5);
    const matName = innerMat ? argStr(innerMat.args, 0) : undefined;
    const matCategory = innerMat ? argStr(innerMat.args, 2) : undefined;
    const category = layerCategory ?? matCategory;

    return [
      {
        materialName: matName ?? layerName ?? `Material_${matId}`,
        thicknessM: thicknessRaw * scale,
        isVentilated: ventEnum === "T" || ventEnum === "TRUE",
        ...(category !== undefined ? { category } : {}),
      },
    ];
  }

  if (t === "IFCMATERIAL") {
    const name = argStr(ent.args, 0);
    const category = argStr(ent.args, 2);
    return name
      ? [
          {
            materialName: name,
            thicknessM: 0,
            isVentilated: false,
            ...(category !== undefined ? { category } : {}),
          },
        ]
      : [];
  }

  if (t === "IFCMATERIALLIST") {
    const layers: MaterialLayerEntry[] = [];
    for (const item of argList(ent.args, 0)) {
      if (item && item.kind === "ref") {
        layers.push(...extractLayersFromMaterialNode(item.id, index, visited));
      }
    }
    return layers;
  }

  if (t === "IFCMATERIALCONSTITUENTSET") {
    const layers: MaterialLayerEntry[] = [];
    for (const item of argList(ent.args, 2)) {
      if (item && item.kind === "ref") {
        layers.push(...extractLayersFromMaterialNode(item.id, index, visited));
      }
    }
    return layers;
  }

  if (t === "IFCMATERIALCONSTITUENT") {
    const innerMatId = argRef(ent.args, 2);
    const innerMat = getEnt(index, innerMatId);
    const matName = innerMat ? argStr(innerMat.args, 0) : undefined;
    const constituentName = argStr(ent.args, 0);
    const category = argStr(ent.args, 4) ?? (innerMat ? argStr(innerMat.args, 2) : undefined);
    return [
      {
        materialName: matName ?? constituentName ?? `Material_${matId}`,
        thicknessM: 0,
        isVentilated: false,
        ...(category !== undefined ? { category } : {}),
      },
    ];
  }

  return [];
}

/**
 * Resolves `IFCRELASSOCIATESMATERIAL` -> `IFCMATERIALLAYERSETUSAGE` -> `IFCMATERIALLAYERSET` ->
 * `IFCMATERIALLAYER` for `elementId` (falling back to the element's `IFCRELDEFINESBYTYPE` type
 * object if no direct material association exists) into ordered material layer entries.
 */
export function extractMaterialLayerStack(elementId: number, index: IfcIndexLike): MaterialLayerEntry[] {
  const findDirectMatRef = (targetId: number): number | null => {
    const rels = index.entitiesByType.get("IFCRELASSOCIATESMATERIAL") ?? [];
    for (let i = 0; i < rels.length; i++) {
      const rel = rels[i]!;
      const matRef = argRef(rel.args, 5);
      if (matRef === null) continue;
      for (const obj of argList(rel.args, 4)) {
        if (obj && obj.kind === "ref" && obj.id === targetId) {
          return matRef;
        }
      }
    }
    return null;
  };

  let matRef = findDirectMatRef(elementId);
  if (matRef === null) {
    // Fallback to material associated with the element's RelatingType
    const typeRels = index.entitiesByType.get("IFCRELDEFINESBYTYPE") ?? [];
    for (let i = 0; i < typeRels.length && matRef === null; i++) {
      const rel = typeRels[i]!;
      const typeId = argRef(rel.args, 5);
      if (typeId === null) continue;
      for (const obj of argList(rel.args, 4)) {
        if (obj && obj.kind === "ref" && obj.id === elementId) {
          matRef = findDirectMatRef(typeId);
          break;
        }
      }
    }
  }

  if (matRef === null) return [];
  return extractLayersFromMaterialNode(matRef, index, new Set<number>());
}
