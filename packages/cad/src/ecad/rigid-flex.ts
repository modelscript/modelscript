// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Rigid-Flex PCB Stackup DRC & Multi-Board 3D Assembly Evaluation.
 *
 * Provides:
 *   - IPC-2223 rigid-flex design rule checks (`runRigidFlexDrc`):
 *       1. `via-in-bend-zone`
 *       2. `smd-pad-in-bend-zone`
 *       3. `min-bend-radius`
 *       4. `unhatched-pour-in-flex`
 *       5. `missing-transition-teardrop`
 *   - Multi-board 3D assembly collision and connector mate alignment checks
 *     (`evaluateMultiBoardAssembly`).
 */

import type { PCBLayout, TraceSegment } from "./gerber.js";
import { offsetPolygon2D, pointInPolygon2D, polygonArea2D } from "./polygon-bool.js";

// ── Public types ──

export type RigidFlexZoneKind = "rigid" | "flex" | "stiffener";

export interface RigidFlexStackupZone {
  id: string;
  kind: RigidFlexZoneKind;
  vertices: Array<[number, number]>;
  thicknessMm: number;
  layers: string[];
  material?: string;
}

export interface FlexBendRegion {
  id: string;
  vertices: Array<[number, number]>;
  bendRadiusMm: number;
  bendAngleDeg: number;
  dynamicFlex?: boolean;
  clearanceMm?: number;
}

export interface RigidFlexSpec {
  zones: RigidFlexStackupZone[];
  bendRegions: FlexBendRegion[];
  enforceTransitionTeardrops?: boolean;
}

export interface RigidFlexDrcViolation {
  rule:
    | "via-in-bend-zone"
    | "smd-pad-in-bend-zone"
    | "unhatched-pour-in-flex"
    | "missing-transition-teardrop"
    | "min-bend-radius";
  severity: "error" | "warning";
  message: string;
  position: [number, number];
  objectId?: string;
}

export interface RigidFlexDrcResult {
  passed: boolean;
  violations: RigidFlexDrcViolation[];
}

export interface MultiBoardMate {
  boardId: string;
  layout: PCBLayout;
  offsetMm: [number, number, number];
  rotationDeg: [number, number, number];
  thicknessMm?: number;
  connectors?: Array<{
    ref: string;
    posMm: [number, number];
    mateBoardId?: string;
    mateConnectorRef?: string;
  }>;
}

export interface MultiBoardAssemblyResult {
  valid: boolean;
  boardBoundsMm: Record<string, [number, number, number, number, number, number]>;
  collisions: Array<{ boardA: string; boardB: string; overlapMm3: number }>;
  connectorMates: Array<{
    from: string;
    to: string;
    alignmentErrorMm: number;
    aligned: boolean;
  }>;
}

// ── 2D Geometry Helpers ──

interface BBox2D {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function polygonBBox2D(poly: readonly [number, number][]): BBox2D {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const pt of poly) {
    if (pt[0] < minX) minX = pt[0];
    if (pt[1] < minY) minY = pt[1];
    if (pt[0] > maxX) maxX = pt[0];
    if (pt[1] > maxY) maxY = pt[1];
  }
  return { minX, minY, maxX, maxY };
}

function polygonCentroid2D(poly: readonly [number, number][]): [number, number] {
  if (poly.length === 0) return [0, 0];
  let sx = 0;
  let sy = 0;
  for (const pt of poly) {
    sx += pt[0];
    sy += pt[1];
  }
  return [sx / poly.length, sy / poly.length];
}

function pointToSegmentDist2D(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  if (len2 <= 1e-18) {
    return Math.hypot(px - ax, py - ay);
  }
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
  const projX = ax + t * dx;
  const projY = ay + t * dy;
  return Math.hypot(px - projX, py - projY);
}

function pointToPolygonBoundaryDist2D(pt: readonly [number, number], poly: readonly [number, number][]): number {
  const n = poly.length;
  if (n === 0) return Infinity;
  if (n === 1) {
    const p0 = poly[0]!;
    return Math.hypot(pt[0] - p0[0], pt[1] - p0[1]);
  }
  let minD = Infinity;
  for (let i = 0; i < n; i++) {
    const a = poly[i]!;
    const b = poly[(i + 1) % n]!;
    const d = pointToSegmentDist2D(pt[0], pt[1], a[0], a[1], b[0], b[1]);
    if (d < minD) minD = d;
  }
  return minD;
}

function pointStrictlyInPolygon2D(
  pt: readonly [number, number],
  poly: readonly [number, number][],
  eps = 1e-6,
): boolean {
  return pointInPolygon2D(pt, poly) && pointToPolygonBoundaryDist2D(pt, poly) > eps;
}

function segmentIntersectionParams2D(
  a1: readonly [number, number],
  a2: readonly [number, number],
  b1: readonly [number, number],
  b2: readonly [number, number],
): { t: number; u: number } | null {
  const dax = a2[0] - a1[0];
  const day = a2[1] - a1[1];
  const dbx = b2[0] - b1[0];
  const dby = b2[1] - b1[1];
  const denom = dax * dby - day * dbx;
  if (Math.abs(denom) <= 1e-12) return null;
  const dx = b1[0] - a1[0];
  const dy = b1[1] - a1[1];
  const t = (dx * dby - dy * dbx) / denom;
  const u = (dx * day - dy * dax) / denom;
  if (t >= -1e-7 && t <= 1 + 1e-7 && u >= -1e-7 && u <= 1 + 1e-7) {
    return {
      t: Math.max(0, Math.min(1, t)),
      u: Math.max(0, Math.min(1, u)),
    };
  }
  return null;
}

function estimatePolygonOverlap2D(
  polyA: readonly [number, number][],
  polyB: readonly [number, number][],
): { overlaps: boolean; areaMm2: number; minSpanMm: number } {
  if (polyA.length < 3 || polyB.length < 3) {
    return { overlaps: false, areaMm2: 0, minSpanMm: 0 };
  }
  const boxA = polygonBBox2D(polyA);
  const boxB = polygonBBox2D(polyB);
  const ix0 = Math.max(boxA.minX, boxB.minX);
  const iy0 = Math.max(boxA.minY, boxB.minY);
  const ix1 = Math.min(boxA.maxX, boxB.maxX);
  const iy1 = Math.min(boxA.maxY, boxB.maxY);
  const spanX = ix1 - ix0;
  const spanY = iy1 - iy0;
  if (spanX <= 1e-6 || spanY <= 1e-6) {
    return { overlaps: false, areaMm2: 0, minSpanMm: 0 };
  }

  const samples = 24;
  const dx = spanX / samples;
  const dy = spanY / samples;
  let hitCount = 0;
  let hitMinX = Infinity;
  let hitMaxX = -Infinity;
  let hitMinY = Infinity;
  let hitMaxY = -Infinity;

  for (let i = 0; i < samples; i++) {
    const x = ix0 + (i + 0.5) * dx;
    for (let j = 0; j < samples; j++) {
      const y = iy0 + (j + 0.5) * dy;
      const pt: [number, number] = [x, y];
      if (pointInPolygon2D(pt, polyA) && pointInPolygon2D(pt, polyB)) {
        hitCount++;
        if (x < hitMinX) hitMinX = x;
        if (x > hitMaxX) hitMaxX = x;
        if (y < hitMinY) hitMinY = y;
        if (y > hitMaxY) hitMaxY = y;
      }
    }
  }

  if (hitCount > 0) {
    const areaMm2 = (hitCount / (samples * samples)) * spanX * spanY;
    const hitSpanX = hitMaxX - hitMinX + dx;
    const hitSpanY = hitMaxY - hitMinY + dy;
    return { overlaps: true, areaMm2, minSpanMm: Math.min(hitSpanX, hitSpanY) };
  }

  // Fallback for very thin polygons missed by the uniform grid:
  // check vertices, edge midpoints, and proper edge-edge crossings.
  for (let i = 0; i < polyA.length; i++) {
    const a = polyA[i]!;
    const b = polyA[(i + 1) % polyA.length]!;
    if (pointStrictlyInPolygon2D(a, polyB)) {
      return { overlaps: true, areaMm2: 1e-5, minSpanMm: 1e-3 };
    }
    const mid: [number, number] = [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5];
    if (pointStrictlyInPolygon2D(mid, polyB)) {
      return { overlaps: true, areaMm2: 1e-5, minSpanMm: 1e-3 };
    }
  }
  for (let i = 0; i < polyB.length; i++) {
    const a = polyB[i]!;
    const b = polyB[(i + 1) % polyB.length]!;
    if (pointStrictlyInPolygon2D(a, polyA)) {
      return { overlaps: true, areaMm2: 1e-5, minSpanMm: 1e-3 };
    }
    const mid: [number, number] = [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5];
    if (pointStrictlyInPolygon2D(mid, polyA)) {
      return { overlaps: true, areaMm2: 1e-5, minSpanMm: 1e-3 };
    }
  }
  for (let i = 0; i < polyA.length; i++) {
    const a1 = polyA[i]!;
    const a2 = polyA[(i + 1) % polyA.length]!;
    for (let j = 0; j < polyB.length; j++) {
      const b1 = polyB[j]!;
      const b2 = polyB[(j + 1) % polyB.length]!;
      const hit = segmentIntersectionParams2D(a1, a2, b1, b2);
      if (hit && hit.t > 1e-5 && hit.t < 1 - 1e-5 && hit.u > 1e-5 && hit.u < 1 - 1e-5) {
        return { overlaps: true, areaMm2: 1e-5, minSpanMm: 1e-3 };
      }
    }
  }

  return { overlaps: false, areaMm2: 0, minSpanMm: 0 };
}

function pointInExpandedPolygon(
  pt: readonly [number, number],
  basePoly: readonly [number, number][],
  expandedPoly: readonly [number, number][],
  clearanceMm: number,
): boolean {
  if (expandedPoly.length >= 3 && pointInPolygon2D(pt, expandedPoly)) {
    return true;
  }
  if (pointInPolygon2D(pt, basePoly)) {
    return true;
  }
  if (clearanceMm > 0 && pointToPolygonBoundaryDist2D(pt, basePoly) <= clearanceMm + 1e-7) {
    return true;
  }
  return false;
}

// ── Transition Teardrop Helpers ──

function findRigidFlexTransitions(
  trace: TraceSegment,
  rigidZones: readonly RigidFlexStackupZone[],
  flexZones: readonly RigidFlexStackupZone[],
): Array<[number, number]> {
  if (rigidZones.length === 0 || flexZones.length === 0) return [];

  const a = trace.start;
  const b = trace.end;
  const segLen = Math.hypot(b[0] - a[0], b[1] - a[1]);
  if (segLen <= 1e-9) return [];

  const ts: number[] = [0, 1];
  const collectEdgeHits = (zones: readonly RigidFlexStackupZone[]): void => {
    for (const z of zones) {
      const n = z.vertices.length;
      for (let i = 0; i < n; i++) {
        const v1 = z.vertices[i]!;
        const v2 = z.vertices[(i + 1) % n]!;
        const hit = segmentIntersectionParams2D(a, b, v1, v2);
        if (hit) ts.push(hit.t);
      }
    }
  };
  collectEdgeHits(rigidZones);
  collectEdgeHits(flexZones);

  ts.sort((x, y) => x - y);
  const uniqTs: number[] = [];
  for (const t of ts) {
    const prev = uniqTs[uniqTs.length - 1];
    if (prev === undefined || t - prev > 1e-6) {
      uniqTs.push(t);
    }
  }
  if (uniqTs.length < 2) return [];

  interface SubSegState {
    u0: number;
    u1: number;
    inRigid: boolean;
    inFlex: boolean;
  }
  const states: SubSegState[] = [];
  for (let i = 0; i + 1 < uniqTs.length; i++) {
    const u0 = uniqTs[i]!;
    const u1 = uniqTs[i + 1]!;
    const uMid = (u0 + u1) * 0.5;
    const midPt: [number, number] = [a[0] + uMid * (b[0] - a[0]), a[1] + uMid * (b[1] - a[1])];
    const inRigid = rigidZones.some((z) => pointInPolygon2D(midPt, z.vertices));
    const inFlex = flexZones.some((z) => pointInPolygon2D(midPt, z.vertices));
    states.push({ u0, u1, inRigid, inFlex });
  }

  // Collapse consecutive sub-segments with identical (inRigid, inFlex) state
  const merged: SubSegState[] = [];
  for (const s of states) {
    const last = merged[merged.length - 1];
    if (last && last.inRigid === s.inRigid && last.inFlex === s.inFlex) {
      last.u1 = s.u1;
    } else {
      merged.push({ ...s });
    }
  }

  const transitions: Array<[number, number]> = [];
  for (let i = 0; i + 1 < merged.length; i++) {
    const cur = merged[i]!;
    const next = merged[i + 1]!;

    // Direct transition: rigid-only <-> flex-only
    if (
      (cur.inRigid && !cur.inFlex && !next.inRigid && next.inFlex) ||
      (!cur.inRigid && cur.inFlex && next.inRigid && !next.inFlex)
    ) {
      const u = cur.u1;
      transitions.push([a[0] + u * (b[0] - a[0]), a[1] + u * (b[1] - a[1])]);
      continue;
    }

    // Overlap or small gap (<= 2.0 mm) between rigid-only and flex-only
    if (i + 2 < merged.length) {
      const after = merged[i + 2]!;
      const bridgeLen = (next.u1 - next.u0) * segLen;
      const isOverlapBridge = next.inRigid && next.inFlex;
      const isSmallGapBridge = !next.inRigid && !next.inFlex && bridgeLen <= 2.0;
      if (
        (isOverlapBridge || isSmallGapBridge) &&
        ((cur.inRigid && !cur.inFlex && !after.inRigid && after.inFlex) ||
          (!cur.inRigid && cur.inFlex && after.inRigid && !after.inFlex))
      ) {
        const u = (next.u0 + next.u1) * 0.5;
        transitions.push([a[0] + u * (b[0] - a[0]), a[1] + u * (b[1] - a[1])]);
      }
    }
  }

  return transitions;
}

function hasTeardropNearJunction(junction: readonly [number, number], trace: TraceSegment, layout: PCBLayout): boolean {
  const polys = layout.graphicPolys ?? [];
  const tol = Math.max(trace.width * 1.5, 0.75);

  const polyCoversPoint = (pt: readonly [number, number]): boolean => {
    for (const poly of polys) {
      if (!poly.filled || poly.vertices.length < 3) continue;
      if (poly.layer !== trace.layer && poly.layer !== "ALL") continue;
      if (pointInPolygon2D(pt, poly.vertices)) return true;
      if (pointToPolygonBoundaryDist2D(pt, poly.vertices) <= tol) return true;
    }
    return false;
  };

  if (polyCoversPoint(junction)) return true;

  // Also check if a trace-to-pad transition sits near this rigid-flex junction
  // and has a teardrop polygon covering the pad/trace junction.
  for (const pad of layout.pads) {
    if (pad.layer !== trace.layer && !(pad.layers?.includes(trace.layer) ?? false)) continue;
    const padReach = Math.max(pad.width, pad.height) * 0.5 + 1.0;
    if (Math.hypot(pad.center[0] - junction[0], pad.center[1] - junction[1]) <= padReach) {
      if (polyCoversPoint(pad.center)) return true;
    }
  }

  return false;
}

// ── Public Rigid-Flex DRC ──

/**
 * Runs IPC-2223 rigid-flex Design Rule Checks on a PCB layout against a rigid-flex specification.
 */
export function runRigidFlexDrc(layout: PCBLayout, spec: RigidFlexSpec): RigidFlexDrcResult {
  const violations: RigidFlexDrcViolation[] = [];

  const bendRegions = spec.bendRegions.map((bend) => {
    const clearance = bend.clearanceMm ?? 0.5;
    const expanded = clearance > 0 ? offsetPolygon2D(bend.vertices, clearance) : bend.vertices;
    return { bend, clearance, expanded };
  });

  // 1. via-in-bend-zone
  for (const via of layout.vias) {
    for (const { bend, clearance, expanded } of bendRegions) {
      if (pointInExpandedPolygon(via.center, bend.vertices, expanded, clearance)) {
        const viaId = `${via.net || "via"}@${via.center[0].toFixed(2)},${via.center[1].toFixed(2)}`;
        violations.push({
          rule: "via-in-bend-zone",
          severity: "error",
          message: `Via '${viaId}' at (${via.center[0].toFixed(2)}, ${via.center[1].toFixed(2)}) mm violates bend region '${bend.id}' clearance (${clearance.toFixed(2)} mm).`,
          position: [via.center[0], via.center[1]],
          objectId: viaId,
        });
        break;
      }
    }
  }

  // 2. smd-pad-in-bend-zone
  for (const pad of layout.pads) {
    const isSmd =
      pad.drill <= 0 && (pad.drillWidth ?? 0) <= 0 && (pad.drillHeight ?? 0) <= 0 && (pad.slotLength ?? 0) <= 0;
    if (!isSmd) continue;

    for (const { bend, clearance, expanded } of bendRegions) {
      if (pointInExpandedPolygon(pad.center, bend.vertices, expanded, clearance)) {
        const padId = pad.component || `${pad.net}@${pad.center[0].toFixed(2)},${pad.center[1].toFixed(2)}`;
        violations.push({
          rule: "smd-pad-in-bend-zone",
          severity: "error",
          message: `SMD pad '${padId}' at (${pad.center[0].toFixed(2)}, ${pad.center[1].toFixed(2)}) mm is inside bend region '${bend.id}' (clearance ${clearance.toFixed(2)} mm).`,
          position: [pad.center[0], pad.center[1]],
          ...(padId ? { objectId: padId } : {}),
        });
        break;
      }
    }
  }

  // 3. min-bend-radius (IPC-2223: 6x static, 12x dynamic)
  const flexZones = spec.zones.filter((z) => z.kind === "flex");
  for (const bend of spec.bendRegions) {
    const overlappingFlex = flexZones.filter((z) => estimatePolygonOverlap2D(z.vertices, bend.vertices).overlaps);
    const flexThicknessMm =
      overlappingFlex.length > 0
        ? Math.max(0.01, ...overlappingFlex.map((z) => (z.thicknessMm > 0 ? z.thicknessMm : 0.15)))
        : 0.15;
    const factor = bend.dynamicFlex ? 12 : 6;
    const minRequiredMm = factor * flexThicknessMm;
    if (bend.bendRadiusMm < minRequiredMm - 1e-9) {
      const centroid = polygonCentroid2D(bend.vertices);
      violations.push({
        rule: "min-bend-radius",
        severity: "error",
        message: `Bend region '${bend.id}' radius ${bend.bendRadiusMm.toFixed(2)} mm is below IPC-2223 minimum ${minRequiredMm.toFixed(2)} mm (${factor}x ${flexThicknessMm.toFixed(2)} mm ${bend.dynamicFlex ? "dynamic" : "static"} flex thickness).`,
        position: centroid,
        objectId: bend.id,
      });
    }
  }

  // 4. unhatched-pour-in-flex
  const flexTargetRegions: Array<{ id: string; vertices: Array<[number, number]> }> = [
    ...flexZones.map((z) => ({ id: z.id, vertices: z.vertices })),
    ...spec.bendRegions.map((b) => ({ id: b.id, vertices: b.vertices })),
  ];
  for (const zone of layout.zones ?? []) {
    const hatchedFlag = (zone as unknown as Record<string, unknown>)["hatched"];
    if (hatchedFlag === true) continue;

    const polys = zone.filledPolygons && zone.filledPolygons.length > 0 ? zone.filledPolygons : [zone.vertices];

    let flagged = false;
    for (const region of flexTargetRegions) {
      if (flagged) break;
      const regionArea = polygonArea2D(region.vertices);
      if (regionArea <= 1e-9) continue;

      let totalOverlapArea = 0;
      let maxContiguousOverlapArea = 0;
      let maxMinSpanMm = 0;

      for (const poly of polys) {
        const overlap = estimatePolygonOverlap2D(poly, region.vertices);
        if (!overlap.overlaps) continue;
        totalOverlapArea += overlap.areaMm2;
        if (overlap.areaMm2 > maxContiguousOverlapArea) {
          maxContiguousOverlapArea = overlap.areaMm2;
        }
        if (overlap.minSpanMm > maxMinSpanMm) {
          maxMinSpanMm = overlap.minSpanMm;
        }
      }

      if (totalOverlapArea <= 1e-9) continue;

      const contiguousRatio = maxContiguousOverlapArea / regionArea;
      const singleSolidSpan = polys.length <= 1 && maxMinSpanMm > 2.0;
      const explicitlyUnhatched = hatchedFlag === false;

      if (explicitlyUnhatched || contiguousRatio > 0.4 || singleSolidSpan) {
        const pos = polygonCentroid2D(region.vertices);
        violations.push({
          rule: "unhatched-pour-in-flex",
          severity: "warning",
          message: `Copper zone on layer '${zone.layer}' (net '${zone.net}') overlaps flex/bend region '${region.id}' with unhatched solid copper (${(contiguousRatio * 100).toFixed(0)}% contiguous coverage).`,
          position: pos,
          ...(zone.net ? { objectId: `${zone.layer}:${zone.net}` } : {}),
        });
        flagged = true;
      }
    }
  }

  // 5. missing-transition-teardrop
  if (spec.enforceTransitionTeardrops !== false) {
    const rigidZones = spec.zones.filter((z) => z.kind === "rigid");
    for (const trace of layout.traces) {
      const junctions = findRigidFlexTransitions(trace, rigidZones, flexZones);
      for (const junction of junctions) {
        if (!hasTeardropNearJunction(junction, trace, layout)) {
          violations.push({
            rule: "missing-transition-teardrop",
            severity: "warning",
            message: `Trace on '${trace.layer}' (net '${trace.net}') crosses rigid-flex boundary at (${junction[0].toFixed(2)}, ${junction[1].toFixed(2)}) mm without a transition teardrop polygon.`,
            position: junction,
            ...(trace.net ? { objectId: trace.net } : {}),
          });
        }
      }
    }
  }

  return {
    passed: !violations.some((v) => v.severity === "error"),
    violations,
  };
}

// ── 3D Multi-Board Assembly Helpers ──

function rotateXYZ(
  x: number,
  y: number,
  z: number,
  degXYZ: readonly [number, number, number],
): [number, number, number] {
  const rad = Math.PI / 180;
  const rx = degXYZ[0] * rad;
  const ry = degXYZ[1] * rad;
  const rz = degXYZ[2] * rad;
  let vx = x;
  let vy = y;
  let vz = z;
  if (rx !== 0) {
    const c = Math.cos(rx);
    const s = Math.sin(rx);
    const ny = vy * c - vz * s;
    const nz = vy * s + vz * c;
    vy = ny;
    vz = nz;
  }
  if (ry !== 0) {
    const c = Math.cos(ry);
    const s = Math.sin(ry);
    const nx = vx * c + vz * s;
    const nz = -vx * s + vz * c;
    vx = nx;
    vz = nz;
  }
  if (rz !== 0) {
    const c = Math.cos(rz);
    const s = Math.sin(rz);
    const nx = vx * c - vy * s;
    const ny = vx * s + vy * c;
    vx = nx;
    vy = ny;
  }
  return [vx, vy, vz];
}

function transformPoint3D(
  x: number,
  y: number,
  z: number,
  rotationDeg: readonly [number, number, number],
  offsetMm: readonly [number, number, number],
): [number, number, number] {
  const [rx, ry, rz] = rotateXYZ(x, y, z, rotationDeg);
  return [rx + offsetMm[0], ry + offsetMm[1], rz + offsetMm[2]];
}

function inferBoardThicknessMm(layout: PCBLayout): number {
  if (layout.stackup && layout.stackup.length > 0) {
    let sum = 0;
    for (const layer of layout.stackup) {
      if (layer.thicknessMm !== undefined && layer.thicknessMm > 0) {
        sum += layer.thicknessMm;
      }
    }
    if (sum > 0) return sum;
  }
  return 1.6;
}

function getLocalOutlineXY(layout: PCBLayout): Array<[number, number]> {
  if (layout.outline && layout.outline.vertices.length >= 3) {
    return layout.outline.vertices;
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const expand = (x: number, y: number): void => {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  };
  for (const t of layout.traces) {
    expand(t.start[0], t.start[1]);
    expand(t.end[0], t.end[1]);
  }
  for (const p of layout.pads) {
    expand(p.center[0] - p.width * 0.5, p.center[1] - p.height * 0.5);
    expand(p.center[0] + p.width * 0.5, p.center[1] + p.height * 0.5);
  }
  for (const v of layout.vias) {
    expand(v.center[0], v.center[1]);
  }
  if (!Number.isFinite(minX)) {
    return [[0, 0]];
  }
  return [
    [minX, minY],
    [maxX, minY],
    [maxX, maxY],
    [minX, maxY],
  ];
}

// ── Public Multi-Board Assembly Evaluator ──

/**
 * Evaluates a multi-board 3D assembly for inter-board AABB collisions and mezzanine/edge connector alignment.
 */
export function evaluateMultiBoardAssembly(
  boards: readonly MultiBoardMate[],
  options?: { maxConnectorMisalignmentMm?: number },
): MultiBoardAssemblyResult {
  const maxMisalignmentMm = options?.maxConnectorMisalignmentMm ?? 0.25;
  const boardBoundsMm: Record<string, [number, number, number, number, number, number]> = {};
  const boardMap = new Map<string, MultiBoardMate>();
  const boardNormals = new Map<string, [number, number, number]>();

  for (const board of boards) {
    boardMap.set(board.boardId, board);
    const thickness = board.thicknessMm ?? inferBoardThicknessMm(board.layout);
    const xyVerts = getLocalOutlineXY(board.layout);

    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;

    for (const [vx, vy] of xyVerts) {
      for (const lz of [0, thickness]) {
        const [wx, wy, wz] = transformPoint3D(vx, vy, lz, board.rotationDeg, board.offsetMm);
        if (wx < minX) minX = wx;
        if (wy < minY) minY = wy;
        if (wz < minZ) minZ = wz;
        if (wx > maxX) maxX = wx;
        if (wy > maxY) maxY = wy;
        if (wz > maxZ) maxZ = wz;
      }
    }

    boardBoundsMm[board.boardId] = [minX, minY, minZ, maxX, maxY, maxZ];
    boardNormals.set(board.boardId, rotateXYZ(0, 0, 1, board.rotationDeg));
  }

  // Pairwise 3D AABB collision detection
  const collisions: Array<{ boardA: string; boardB: string; overlapMm3: number }> = [];
  for (let i = 0; i < boards.length; i++) {
    const boardA = boards[i]!;
    const a = boardBoundsMm[boardA.boardId]!;
    for (let j = i + 1; j < boards.length; j++) {
      const boardB = boards[j]!;
      const b = boardBoundsMm[boardB.boardId]!;
      const ox = Math.max(0, Math.min(a[3], b[3]) - Math.max(a[0], b[0]));
      const oy = Math.max(0, Math.min(a[4], b[4]) - Math.max(a[1], b[1]));
      const oz = Math.max(0, Math.min(a[5], b[5]) - Math.max(a[2], b[2]));
      const overlapMm3 = ox * oy * oz;
      if (overlapMm3 > 1e-4) {
        collisions.push({
          boardA: boardA.boardId,
          boardB: boardB.boardId,
          overlapMm3,
        });
      }
    }
  }

  // Connector mate alignment checks
  const connectorMates: Array<{
    from: string;
    to: string;
    alignmentErrorMm: number;
    aligned: boolean;
  }> = [];
  const seenPairs = new Set<string>();

  for (const board of boards) {
    for (const conn of board.connectors ?? []) {
      if (!conn.mateBoardId) continue;
      const fromKey = `${board.boardId}:${conn.ref}`;
      const toRef = conn.mateConnectorRef ?? "";
      const toKey = `${conn.mateBoardId}:${toRef}`;

      const pairId = fromKey < toKey ? `${fromKey}|${toKey}` : `${toKey}|${fromKey}`;
      if (seenPairs.has(pairId)) continue;
      seenPairs.add(pairId);

      const mateBoard = boardMap.get(conn.mateBoardId);
      const mateConn = mateBoard?.connectors?.find((c) => c.ref === conn.mateConnectorRef);
      if (!mateBoard || !mateConn) {
        connectorMates.push({
          from: fromKey,
          to: toKey,
          alignmentErrorMm: Infinity,
          aligned: false,
        });
        continue;
      }

      const pA = transformPoint3D(conn.posMm[0], conn.posMm[1], 0, board.rotationDeg, board.offsetMm);
      const pB = transformPoint3D(mateConn.posMm[0], mateConn.posMm[1], 0, mateBoard.rotationDeg, mateBoard.offsetMm);

      const nA = boardNormals.get(board.boardId)!;
      const nB = boardNormals.get(mateBoard.boardId)!;
      const normalDot = Math.abs(nA[0] * nB[0] + nA[1] * nB[1] + nA[2] * nB[2]);

      const dx = pB[0] - pA[0];
      const dy = pB[1] - pA[1];
      const dz = pB[2] - pA[2];

      let alignmentErrorMm: number;
      if (normalDot > 0.99) {
        // Parallel boards (e.g., stacked mezzanine): measure lateral alignment error in the board plane.
        const proj = dx * nA[0] + dy * nA[1] + dz * nA[2];
        const lx = dx - proj * nA[0];
        const ly = dy - proj * nA[1];
        const lz = dz - proj * nA[2];
        alignmentErrorMm = Math.hypot(lx, ly, lz);
      } else {
        // Non-parallel boards (e.g., orthogonal daughter card): measure 3D Euclidean distance.
        alignmentErrorMm = Math.hypot(dx, dy, dz);
      }

      connectorMates.push({
        from: fromKey,
        to: toKey,
        alignmentErrorMm,
        aligned: alignmentErrorMm <= maxMisalignmentMm + 1e-9,
      });
    }
  }

  return {
    valid: collisions.length === 0 && connectorMates.every((m) => m.aligned),
    boardBoundsMm,
    collisions,
    connectorMates,
  };
}
