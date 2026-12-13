// SPDX-License-Identifier: AGPL-3.0-or-later

import { AssemblyBVH, computeAABBDistance, type AABB } from "@modelscript/cad";
import { IfcErrorCode, formatIfcErrorCode } from "../errors.js";
import type { IfcClashReportItem, IfcDiagnostic, IfcDocumentIndex, IfcSerializedMesh } from "../types.js";

const DEFAULT_IGNORED_TYPES = new Set<string>([
  "IFCSPACE",
  "IFCOPENINGELEMENT",
  "IFCVIRTUALELEMENT",
  "IFCPROJECTIONELEMENT",
]);

const MEP_TYPE_PREFIXES = [
  "IFCDUCT",
  "IFCPIPE",
  "IFCCABLE",
  "IFCFLOW",
  "IFCAIRTERMINAL",
  "IFCDISTRIBUTION",
  "IFCPUMP",
  "IFCVALVE",
  "IFCDAMPER",
  "IFCFAN",
  "IFCFILTER",
  "IFCSANITARY",
  "IFCLIGHTFIXTURE",
];

const STRUCTURAL_TYPE_PREFIXES = [
  "IFCBEAM",
  "IFCCOLUMN",
  "IFCSLAB",
  "IFCWALL",
  "IFCFOOTING",
  "IFCPILE",
  "IFCMEMBER",
  "IFCPLATE",
  "IFCROOF",
  "IFCSTAIR",
  "IFCRAMP",
];

const CLASH_EPSILON_M = 1e-4; // 0.1 mm tolerance to avoid touching-face false positives

export interface IfcClashDetectionOptions {
  /** Minimum required clearance in meters (default: `0`, i.e. hard clashes only). */
  minClearanceM?: number | undefined;
  /** Entity ID pairs to ignore (order-independent). */
  ignorePairs?: Array<[number, number]> | undefined;
  /** IFC entity types to exclude from clash detection (added to default exclusions). */
  ignoreTypes?: string[] | undefined;
  /** Optional document index to automatically skip void/fill, port-connected, and aggregated pairs. */
  index?: IfcDocumentIndex | undefined;
  /** Run exact triangle-level narrow phase when mesh buffers are present (default: `true`). */
  enableTriangleNarrowPhase?: boolean | undefined;
}

function classifyDiscipline(ifcType: string): "mep" | "structural" | "other" {
  const upper = ifcType.toUpperCase();
  if (MEP_TYPE_PREFIXES.some((p) => upper.startsWith(p))) return "mep";
  if (STRUCTURAL_TYPE_PREFIXES.some((p) => upper.startsWith(p))) return "structural";
  return "other";
}

function isMepVsStructural(typeA: string, typeB: string): boolean {
  const dA = classifyDiscipline(typeA);
  const dB = classifyDiscipline(typeB);
  return (dA === "mep" && dB === "structural") || (dA === "structural" && dB === "mep");
}

function pairKey(a: number, b: number): string {
  return a < b ? `${a}:${b}` : `${b}:${a}`;
}

function expandAABB(box: AABB, margin: number): AABB {
  if (margin <= 0) return box;
  return {
    min: [box.min[0] - margin, box.min[1] - margin, box.min[2] - margin],
    max: [box.max[0] + margin, box.max[1] + margin, box.max[2] + margin],
  };
}

function computeOverlapAABB(a: AABB, b: AABB): AABB {
  return {
    min: [Math.max(a.min[0], b.min[0]), Math.max(a.min[1], b.min[1]), Math.max(a.min[2], b.min[2])],
    max: [Math.min(a.max[0], b.max[0]), Math.min(a.max[1], b.max[1]), Math.min(a.max[2], b.max[2])],
  };
}

function buildIgnoredPairSet(options?: IfcClashDetectionOptions): Set<string> {
  const ignored = new Set<string>();
  if (options?.ignorePairs) {
    for (const [a, b] of options.ignorePairs) {
      ignored.add(pairKey(a, b));
    }
  }
  const index = options?.index;
  if (!index) return ignored;

  // Skip host <-> opening and opening <-> filling and host <-> filling pairs
  for (const [hostId, openingIds] of index.voidsByElementId) {
    for (const openId of openingIds) {
      ignored.add(pairKey(hostId, openId));
      for (const fillId of index.fillsByOpeningId.get(openId) ?? []) {
        ignored.add(pairKey(hostId, fillId));
        ignored.add(pairKey(openId, fillId));
      }
    }
  }
  for (const [openId, fillIds] of index.fillsByOpeningId) {
    for (const fillId of fillIds) {
      ignored.add(pairKey(openId, fillId));
    }
  }

  // Skip directly port-connected MEP elements (e.g., duct segment <-> fitting)
  for (const conn of index.portConnections) {
    if (conn.relatingElementId !== undefined && conn.relatedElementId !== undefined) {
      ignored.add(pairKey(conn.relatingElementId, conn.relatedElementId));
    }
  }

  // Skip parent <-> child aggregate assemblies
  for (const rel of index.entitiesByType.get("IFCRELAGGREGATES") ?? []) {
    const parentVal = rel.args[4];
    const childrenVal = rel.args[5];
    if (parentVal?.kind === "ref" && childrenVal?.kind === "list") {
      for (const item of childrenVal.items) {
        if (item?.kind === "ref") ignored.add(pairKey(parentVal.id, item.id));
      }
    }
  }

  return ignored;
}

// ============================================================================
// Exact Narrow-Phase Triangle Intersection & Containment
// ============================================================================

type Vec3 = [number, number, number];

function sub3(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function cross3(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function dot3(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function segmentIntersectsTriangle(p0: Vec3, p1: Vec3, v0: Vec3, v1: Vec3, v2: Vec3): boolean {
  const dir = sub3(p1, p0);
  const e1 = sub3(v1, v0);
  const e2 = sub3(v2, v0);
  const h = cross3(dir, e2);
  const a = dot3(e1, h);
  if (Math.abs(a) < 1e-10) return false;

  const f = 1 / a;
  const s = sub3(p0, v0);
  const u = f * dot3(s, h);
  if (u < -1e-6 || u > 1 + 1e-6) return false;

  const q = cross3(s, e1);
  const v = f * dot3(dir, q);
  if (v < -1e-6 || u + v > 1 + 1e-6) return false;

  const t = f * dot3(e2, q);
  return t > 1e-5 && t < 1 - 1e-5;
}

function rayIntersectsTriangle(origin: Vec3, dir: Vec3, v0: Vec3, v1: Vec3, v2: Vec3): boolean {
  const e1 = sub3(v1, v0);
  const e2 = sub3(v2, v0);
  const h = cross3(dir, e2);
  const a = dot3(e1, h);
  if (Math.abs(a) < 1e-10) return false;

  const f = 1 / a;
  const s = sub3(origin, v0);
  const u = f * dot3(s, h);
  if (u < 0 || u > 1) return false;

  const q = cross3(s, e1);
  const v = f * dot3(dir, q);
  if (v < 0 || u + v > 1) return false;

  const t = f * dot3(e2, q);
  return t > 1e-6;
}

function getVertex(verts: number[], idx: number): Vec3 {
  const o = idx * 3;
  return [verts[o] ?? 0, verts[o + 1] ?? 0, verts[o + 2] ?? 0];
}

function triAabbOverlaps(a0: Vec3, a1: Vec3, a2: Vec3, b0: Vec3, b1: Vec3, b2: Vec3): boolean {
  for (let axis = 0; axis < 3; axis++) {
    const aMin = Math.min(a0[axis]!, a1[axis]!, a2[axis]!);
    const aMax = Math.max(a0[axis]!, a1[axis]!, a2[axis]!);
    const bMin = Math.min(b0[axis]!, b1[axis]!, b2[axis]!);
    const bMax = Math.max(b0[axis]!, b1[axis]!, b2[axis]!);
    if (aMax < bMin - 1e-7 || bMax < aMin - 1e-7) return false;
  }
  return true;
}

function isPointInsideMesh(pt: Vec3, mesh: IfcSerializedMesh): boolean {
  const dir: Vec3 = [1, 0.000137, 0.000271];
  let hits = 0;
  for (let i = 0; i + 2 < mesh.indices.length; i += 3) {
    const v0 = getVertex(mesh.vertices, mesh.indices[i]!);
    const v1 = getVertex(mesh.vertices, mesh.indices[i + 1]!);
    const v2 = getVertex(mesh.vertices, mesh.indices[i + 2]!);
    if (rayIntersectsTriangle(pt, dir, v0, v1, v2)) hits++;
  }
  return (hits & 1) === 1;
}

function meshesIntersectNarrowPhase(a: IfcSerializedMesh, b: IfcSerializedMesh): boolean {
  const hasTrisA = a.vertices.length >= 9 && a.indices.length >= 3;
  const hasTrisB = b.vertices.length >= 9 && b.indices.length >= 3;
  if (!hasTrisA || !hasTrisB) return true;

  for (let i = 0; i + 2 < a.indices.length; i += 3) {
    const a0 = getVertex(a.vertices, a.indices[i]!);
    const a1 = getVertex(a.vertices, a.indices[i + 1]!);
    const a2 = getVertex(a.vertices, a.indices[i + 2]!);

    for (let j = 0; j + 2 < b.indices.length; j += 3) {
      const b0 = getVertex(b.vertices, b.indices[j]!);
      const b1 = getVertex(b.vertices, b.indices[j + 1]!);
      const b2 = getVertex(b.vertices, b.indices[j + 2]!);

      if (!triAabbOverlaps(a0, a1, a2, b0, b1, b2)) continue;

      if (
        segmentIntersectsTriangle(a0, a1, b0, b1, b2) ||
        segmentIntersectsTriangle(a1, a2, b0, b1, b2) ||
        segmentIntersectsTriangle(a2, a0, b0, b1, b2) ||
        segmentIntersectsTriangle(b0, b1, a0, a1, a2) ||
        segmentIntersectsTriangle(b1, b2, a0, a1, a2) ||
        segmentIntersectsTriangle(b2, b0, a0, a1, a2)
      ) {
        return true;
      }
    }
  }

  // Handle strict enclosure (one mesh fully inside the other without crossing faces).
  // Sample a surface point guaranteed to lie on each mesh (first triangle centroid) rather than
  // the AABB midpoint, which can fall inside an empty void/archway of a hollow or concave element.
  const a0 = getVertex(a.vertices, a.indices[0]!);
  const a1 = getVertex(a.vertices, a.indices[1]!);
  const a2 = getVertex(a.vertices, a.indices[2]!);
  const sampleOnA: Vec3 = [(a0[0] + a1[0] + a2[0]) / 3, (a0[1] + a1[1] + a2[1]) / 3, (a0[2] + a1[2] + a2[2]) / 3];
  const b0 = getVertex(b.vertices, b.indices[0]!);
  const b1 = getVertex(b.vertices, b.indices[1]!);
  const b2 = getVertex(b.vertices, b.indices[2]!);
  const sampleOnB: Vec3 = [(b0[0] + b1[0] + b2[0]) / 3, (b0[1] + b1[1] + b2[1]) / 3, (b0[2] + b1[2] + b2[2]) / 3];
  return isPointInsideMesh(sampleOnA, b) || isPointInsideMesh(sampleOnB, a);
}

// ============================================================================
// Public Clash & Clearance Detection API
// ============================================================================

/**
 * Detect 3D hard clashes and soft clearance violations across serialized IFC meshes
 * using `@modelscript/cad`'s `AssemblyBVH` broad-phase and narrow-phase AABB/triangle checks.
 */
export function detectIfcClashes(
  meshes: IfcSerializedMesh[],
  options?: IfcClashDetectionOptions,
): IfcClashReportItem[] {
  const minClearanceM = Math.max(0, options?.minClearanceM ?? 0);
  const useTriangleNarrow = options?.enableTriangleNarrowPhase ?? true;

  const ignoredTypes = new Set<string>(DEFAULT_IGNORED_TYPES);
  if (options?.ignoreTypes) {
    for (const t of options.ignoreTypes) ignoredTypes.add(t.toUpperCase());
  }

  const ignoredPairs = buildIgnoredPairSet(options);
  const activeMeshes = meshes.filter((m) => !ignoredTypes.has(m.ifcType.toUpperCase()));
  if (activeMeshes.length < 2) return [];

  const bvh = new AssemblyBVH(activeMeshes.map((m, idx) => ({ id: idx, aabb: m.aabb })));
  const clashes: IfcClashReportItem[] = [];

  for (let i = 0; i < activeMeshes.length; i++) {
    const meshA = activeMeshes[i]!;
    const candidates = bvh.queryAABB(expandAABB(meshA.aabb, minClearanceM));

    for (const j of candidates) {
      if (j <= i) continue;
      const meshB = activeMeshes[j]!;
      if (ignoredPairs.has(pairKey(meshA.id, meshB.id))) continue;

      const dist = computeAABBDistance(meshA.aabb, meshB.aabb);

      if (dist < -CLASH_EPSILON_M) {
        if (useTriangleNarrow && !meshesIntersectNarrowPhase(meshA, meshB)) {
          continue;
        }
        const penetrationDepthM = -dist;
        const overlapAabb = computeOverlapAABB(meshA.aabb, meshB.aabb);
        const depthMm = (penetrationDepthM * 1000).toFixed(1);
        const elemALabel = `${meshA.ifcType} #${meshA.id}`;
        const elemBLabel = `${meshB.ifcType} #${meshB.id}`;

        clashes.push({
          id: `clash-${meshA.id}-${meshB.id}`,
          kind: "hard-clash",
          severity: "error",
          elementA: {
            id: meshA.id,
            ifcType: meshA.ifcType,
            name: meshA.name,
            globalId: meshA.globalId,
          },
          elementB: {
            id: meshB.id,
            ifcType: meshB.ifcType,
            name: meshB.name,
            globalId: meshB.globalId,
          },
          penetrationDepthM,
          clearanceDistanceM: 0,
          overlapAabb,
          message: IfcErrorCode.HARD_GEOMETRIC_CLASH.message(elemALabel, elemBLabel, depthMm),
        });
      } else if (minClearanceM > 0 && dist < minClearanceM - CLASH_EPSILON_M) {
        const clearanceDistanceM = Math.max(0, dist);
        const distMm = (clearanceDistanceM * 1000).toFixed(1);
        const reqMm = (minClearanceM * 1000).toFixed(1);
        const elemALabel = `${meshA.ifcType} #${meshA.id}`;
        const elemBLabel = `${meshB.ifcType} #${meshB.id}`;

        clashes.push({
          id: `clearance-${meshA.id}-${meshB.id}`,
          kind: "soft-clearance",
          severity: "warning",
          elementA: {
            id: meshA.id,
            ifcType: meshA.ifcType,
            name: meshA.name,
            globalId: meshA.globalId,
          },
          elementB: {
            id: meshB.id,
            ifcType: meshB.ifcType,
            name: meshB.name,
            globalId: meshB.globalId,
          },
          penetrationDepthM: 0,
          clearanceDistanceM,
          overlapAabb: computeOverlapAABB(expandAABB(meshA.aabb, minClearanceM), expandAABB(meshB.aabb, minClearanceM)),
          message: IfcErrorCode.SOFT_CLEARANCE_VIOLATION.message(elemALabel, elemBLabel, distMm, reqMm),
        });
      }
    }
  }

  // Prioritize: hard clashes first, MEP-vs-structural pairs first, then severity/depth
  clashes.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "hard-clash" ? -1 : 1;
    const rankA = isMepVsStructural(a.elementA.ifcType, a.elementB.ifcType) ? 0 : 1;
    const rankB = isMepVsStructural(b.elementA.ifcType, b.elementB.ifcType) ? 0 : 1;
    if (rankA !== rankB) return rankA - rankB;
    if (a.kind === "hard-clash" && b.penetrationDepthM !== a.penetrationDepthM) {
      return b.penetrationDepthM - a.penetrationDepthM;
    }
    if (a.kind === "soft-clearance" && a.clearanceDistanceM !== b.clearanceDistanceM) {
      return a.clearanceDistanceM - b.clearanceDistanceM;
    }
    if (a.elementA.id !== b.elementA.id) return a.elementA.id - b.elementA.id;
    return a.elementB.id - b.elementB.id;
  });

  return clashes;
}

/**
 * Convert `IfcClashReportItem[]` into `IfcDiagnostic[]` (`IFC5002` / `IFC5003`).
 */
export function clashesToDiagnostics(clashes: IfcClashReportItem[], index?: IfcDocumentIndex): IfcDiagnostic[] {
  return clashes.map((c) => {
    const spec = c.kind === "hard-clash" ? IfcErrorCode.HARD_GEOMETRIC_CLASH : IfcErrorCode.SOFT_CLEARANCE_VIOLATION;
    const ent = index?.entitiesById.get(c.elementA.id);
    return {
      code: formatIfcErrorCode(spec.code),
      numericCode: spec.code,
      rule: spec.rule,
      severity: spec.severity,
      message: c.message,
      line: ent?.line ?? 1,
      column: 1,
      entityId: c.elementA.id,
      globalId: c.elementA.globalId,
    };
  });
}
