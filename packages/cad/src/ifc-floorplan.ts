// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — IFC 2D Architectural Floorplan Slicer.
 *
 * Slices compiled 3D IFC meshes against horizontal storey cut planes
 * (`z = elevationM + cutHeightM`) to produce 2D CAD wall/door/window/column
 * line segments and extracts `IFCSPACE` 2D boundary polygons, areas, and centroids.
 */

import {
  compileIfcProductToMesh,
  evaluateIfcProfile,
  type IfcEntityRecordLike,
  type IfcIndexLike,
  type IfcMeshLike,
  type IfcParamValueLike,
  type IfcSpatialNodeLike,
  resolvePlacementMatrix,
} from "./ifc-compiler.js";
import { mat4Multiply } from "./transforms.js";
import type { Mat4, Vec3 } from "./types.js";

// ── Structural Floorplan Output Interfaces ──────────────────────────────

/** 2D floorplan line segment obtained by slicing a 3D building element. */
export interface IfcFloorplanSegmentLike {
  entityId: number;
  ifcType: string;
  name?: string | undefined;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

/** 2D room/space boundary polygon, area, and centroid extracted for a floorplan. */
export interface IfcFloorplanSpaceLike {
  entityId: number;
  name: string;
  polygon: Array<[number, number]>;
  areaM2: number;
  centroid: [number, number];
}

/** Complete 2D floorplan slice for a single `IFCBUILDINGSTOREY`. */
export interface IfcFloorplanSliceLike {
  storeyId: number;
  storeyName: string;
  elevationM: number;
  cutHeightM: number;
  segments: IfcFloorplanSegmentLike[];
  spaces: IfcFloorplanSpaceLike[];
}

const SLICE_EPS = 1e-6;

const EXCLUDED_SLICE_TYPES = new Set([
  "IFCSPACE",
  "IFCSLAB",
  "IFCSLABSTANDARDCASE",
  "IFCSLABELEMENTEDCASE",
  "IFCROOF",
  "IFCCOVERING",
  "IFCFOOTING",
]);

// ── Helpers ─────────────────────────────────────────────────────────────

function argRef(args: readonly IfcParamValueLike[], idx: number): number | null {
  const v = args[idx];
  return v && v.kind === "ref" ? v.id : null;
}

function argNum(args: readonly IfcParamValueLike[], idx: number): number | null {
  let v: IfcParamValueLike | null = args[idx] ?? null;
  while (v && v.kind === "typed") v = v.value;
  return v && v.kind === "number" && Number.isFinite(v.value) ? v.value : null;
}

function argStr(args: readonly IfcParamValueLike[], idx: number): string | undefined {
  let v: IfcParamValueLike | null = args[idx] ?? null;
  while (v && v.kind === "typed") v = v.value;
  return v && v.kind === "string" ? v.value : undefined;
}

function argList(args: readonly IfcParamValueLike[], idx: number): IfcParamValueLike[] {
  const v = args[idx];
  return v && v.kind === "list" ? v.items : [];
}

function findSpatialNode(nodes: readonly IfcSpatialNodeLike[], id: number): IfcSpatialNodeLike | undefined {
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]!;
    if (n.id === id) return n;
    const found = findSpatialNode(n.children, id);
    if (found) return found;
  }
  return undefined;
}

function collectStoreyNodes(nodes: readonly IfcSpatialNodeLike[], out: IfcSpatialNodeLike[]): void {
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]!;
    if (n.ifcType.toUpperCase() === "IFCBUILDINGSTOREY") {
      out.push(n);
    }
    collectStoreyNodes(n.children, out);
  }
}

function resolveStoreyInfo(
  index: IfcIndexLike,
  storeyId: number,
): { storeyName: string; elevationM: number; node?: IfcSpatialNodeLike | undefined } {
  const node = findSpatialNode(index.spatialTree, storeyId);
  const ent = index.entitiesById.get(storeyId);
  const scale = index.units.lengthToMeter || 1;
  const entName = ent ? (argStr(ent.args, 2) ?? argStr(ent.args, 7)) : undefined;
  const entElev = ent ? argNum(ent.args, 9) : null;
  const elevationM = node?.elevationM ?? (entElev !== null ? entElev * scale : 0);
  const storeyName = node?.name ?? entName ?? `Storey_${storeyId}`;
  return { storeyName, elevationM, node };
}

function transformPointMat4(p: Vec3, m: Mat4): Vec3 {
  return [
    m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12],
    m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13],
    m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14],
  ];
}

// ── Triangle-Plane Intersection ─────────────────────────────────────────

function intersectTriangleWithZPlane(
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  cx: number,
  cy: number,
  cz: number,
  cutZ: number,
): [number, number, number, number] | null {
  const da = az - cutZ;
  const db = bz - cutZ;
  const dc = cz - cutZ;

  const sa = da > SLICE_EPS ? 1 : da < -SLICE_EPS ? -1 : 0;
  const sb = db > SLICE_EPS ? 1 : db < -SLICE_EPS ? -1 : 0;
  const sc = dc > SLICE_EPS ? 1 : dc < -SLICE_EPS ? -1 : 0;

  // Coplanar with cut plane or strictly on one side
  if (sa === 0 && sb === 0 && sc === 0) return null;
  if (sa > 0 && sb > 0 && sc > 0) return null;
  if (sa < 0 && sb < 0 && sc < 0) return null;

  // If exactly two vertices lie on the cut plane, emit edge only if 3rd is strictly above (avoids seam dupes)
  const zeroCount = (sa === 0 ? 1 : 0) + (sb === 0 ? 1 : 0) + (sc === 0 ? 1 : 0);
  if (zeroCount === 2) {
    const sum = sa + sb + sc;
    if (sum <= 0) return null;
    if (sa === 0 && sb === 0) return [ax, ay, bx, by];
    if (sb === 0 && sc === 0) return [bx, by, cx, cy];
    return [cx, cy, ax, ay];
  }

  const pts: Array<[number, number]> = [];
  const pushUnique = (x: number, y: number): void => {
    for (let i = 0; i < pts.length; i++) {
      if (Math.hypot(pts[i]![0] - x, pts[i]![1] - y) <= 1e-5) return;
    }
    pts.push([x, y]);
  };

  const checkEdge = (
    x0: number,
    y0: number,
    d0: number,
    s0: number,
    x1: number,
    y1: number,
    d1: number,
    s1: number,
  ): void => {
    if (s0 === 0) pushUnique(x0, y0);
    if (s1 === 0) pushUnique(x1, y1);
    if (s0 * s1 < 0) {
      const t = d0 / (d0 - d1);
      pushUnique(x0 + t * (x1 - x0), y0 + t * (y1 - y0));
    }
  };

  checkEdge(ax, ay, da, sa, bx, by, db, sb);
  checkEdge(bx, by, db, sb, cx, cy, dc, sc);
  checkEdge(cx, cy, dc, sc, ax, ay, da, sa);

  if (pts.length !== 2) return null;
  const p0 = pts[0]!;
  const p1 = pts[1]!;
  if (Math.hypot(p1[0] - p0[0], p1[1] - p0[1]) <= 1e-5) return null;
  return [p0[0], p0[1], p1[0], p1[1]];
}

function segmentKey(x1: number, y1: number, x2: number, y2: number): string {
  const q = (v: number): number => Math.round(v * 10000);
  const ax = q(x1),
    ay = q(y1),
    bx = q(x2),
    by = q(y2);
  if (ax < bx || (ax === bx && ay <= by)) {
    return `${ax},${ay}:${bx},${by}`;
  }
  return `${bx},${by}:${ax},${ay}`;
}

function sliceMeshAtZ(mesh: IfcMeshLike, cutZ: number): IfcFloorplanSegmentLike[] {
  const out: IfcFloorplanSegmentLike[] = [];
  const seen = new Set<string>();
  const verts = mesh.vertices;
  const indices = mesh.indices;

  for (let i = 0; i < indices.length; i += 3) {
    const i0 = indices[i]! * 3;
    const i1 = indices[i + 1]! * 3;
    const i2 = indices[i + 2]! * 3;

    const seg = intersectTriangleWithZPlane(
      verts[i0]!,
      verts[i0 + 1]!,
      verts[i0 + 2]!,
      verts[i1]!,
      verts[i1 + 1]!,
      verts[i1 + 2]!,
      verts[i2]!,
      verts[i2 + 1]!,
      verts[i2 + 2]!,
      cutZ,
    );
    if (!seg) continue;

    const key = segmentKey(seg[0], seg[1], seg[2], seg[3]);
    if (seen.has(key)) continue;
    seen.add(key);

    out.push({
      entityId: mesh.id,
      ifcType: mesh.ifcType,
      name: mesh.name,
      x1: seg[0],
      y1: seg[1],
      x2: seg[2],
      y2: seg[3],
    });
  }

  return out;
}

// ── Space Polygon, Area & Centroid Extraction ───────────────────────────

function computePolygonAreaAndCentroid(poly: readonly [number, number][]): {
  areaM2: number;
  centroid: [number, number];
} {
  const n = poly.length;
  if (n < 3) {
    return { areaM2: 0, centroid: [0, 0] };
  }
  let signedArea2 = 0;
  let cx6 = 0;
  let cy6 = 0;
  for (let i = 0; i < n; i++) {
    const a = poly[i]!;
    const b = poly[(i + 1) % n]!;
    const cross = a[0] * b[1] - b[0] * a[1];
    signedArea2 += cross;
    cx6 += (a[0] + b[0]) * cross;
    cy6 += (a[1] + b[1]) * cross;
  }
  const areaM2 = Math.abs(signedArea2) * 0.5;
  if (areaM2 < 1e-9) {
    let sx = 0,
      sy = 0;
    for (const p of poly) {
      sx += p[0];
      sy += p[1];
    }
    return { areaM2: 0, centroid: [sx / n, sy / n] };
  }
  const denom = 3 * signedArea2;
  return { areaM2, centroid: [cx6 / denom, cy6 / denom] };
}

function chainSegmentsIntoPolygon(segments: readonly IfcFloorplanSegmentLike[]): Array<[number, number]> {
  if (segments.length < 3) return [];
  const unused = segments.map((s) => ({ x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2 }));
  const first = unused.shift()!;
  const poly: Array<[number, number]> = [
    [first.x1, first.y1],
    [first.x2, first.y2],
  ];
  const tol = 1e-3;

  while (unused.length > 0) {
    const cur = poly[poly.length - 1]!;
    let bestIdx = -1;
    let bestDist = Infinity;
    let reverse = false;

    for (let i = 0; i < unused.length; i++) {
      const s = unused[i]!;
      const d1 = Math.hypot(s.x1 - cur[0], s.y1 - cur[1]);
      if (d1 < bestDist) {
        bestDist = d1;
        bestIdx = i;
        reverse = false;
      }
      const d2 = Math.hypot(s.x2 - cur[0], s.y2 - cur[1]);
      if (d2 < bestDist) {
        bestDist = d2;
        bestIdx = i;
        reverse = true;
      }
    }

    if (bestIdx === -1 || bestDist > tol) break;
    const next = unused.splice(bestIdx, 1)[0]!;
    const endPt: [number, number] = reverse ? [next.x1, next.y1] : [next.x2, next.y2];
    if (Math.hypot(endPt[0] - poly[0]![0], endPt[1] - poly[0]![1]) <= tol) {
      break;
    }
    poly.push(endPt);
  }

  return poly;
}

function extractSpacePolygonFromEntity(
  ent: IfcEntityRecordLike,
  index: IfcIndexLike,
  meshesById: ReadonlyMap<number, IfcMeshLike>,
  cutZ: number,
  storeyId: number,
): Array<[number, number]> {
  const repEnt = index.entitiesById.get(argRef(ent.args, 6) ?? -1);
  if (repEnt) {
    const placementId = argRef(ent.args, 5);
    const worldMat = placementId !== null ? resolvePlacementMatrix(placementId, index) : null;
    for (const r of argList(repEnt.args, 2)) {
      if (!r || r.kind !== "ref") continue;
      const shapeRep = index.entitiesById.get(r.id);
      if (!shapeRep) continue;
      for (const itemRef of argList(shapeRep.args, 3)) {
        if (!itemRef || itemRef.kind !== "ref") continue;
        const itemEnt = index.entitiesById.get(itemRef.id);
        if (!itemEnt) continue;
        if (itemEnt.type.toUpperCase() === "IFCEXTRUDEDAREASOLID") {
          const profile = evaluateIfcProfile(argRef(itemEnt.args, 0), index);
          if (profile && profile.outer.length >= 3) {
            const itemPosId = argRef(itemEnt.args, 1);
            const itemMat = itemPosId !== null ? resolvePlacementMatrix(itemPosId, index) : null;
            const fullMat = worldMat && itemMat ? mat4Multiply(worldMat, itemMat) : (worldMat ?? itemMat);
            return profile.outer.map(([x, y]) => {
              if (!fullMat) return [x, y];
              const p = transformPointMat4([x, y, 0], fullMat);
              return [p[0], p[1]];
            });
          }
        }
      }
    }
  }

  // Fallback: slice the space mesh at cutZ
  const spaceMesh = meshesById.get(ent.id) ?? compileIfcProductToMesh(ent, index, storeyId);
  if (spaceMesh) {
    const segs = sliceMeshAtZ(spaceMesh, cutZ);
    const chained = chainSegmentsIntoPolygon(segs);
    if (chained.length >= 3) return chained;
  }

  return [];
}

function collectStoreySpaceEntities(
  index: IfcIndexLike,
  storeyId: number,
  elevationM: number,
  storeyNode?: IfcSpatialNodeLike,
): IfcEntityRecordLike[] {
  const spaceIds = new Set<number>();

  if (storeyNode) {
    const walk = (n: IfcSpatialNodeLike): void => {
      if (n.ifcType.toUpperCase() === "IFCSPACE") {
        spaceIds.add(n.id);
      }
      for (const cid of n.containedElementIds) {
        const ce = index.entitiesById.get(cid);
        if (ce && ce.type.toUpperCase() === "IFCSPACE") {
          spaceIds.add(cid);
        }
      }
      for (const ch of n.children) walk(ch);
    };
    walk(storeyNode);
  }

  for (const [elemId, stId] of index.containedInStoreyByElementId) {
    if (stId === storeyId) {
      const ent = index.entitiesById.get(elemId);
      if (ent && ent.type.toUpperCase() === "IFCSPACE") {
        spaceIds.add(elemId);
      }
    }
  }

  const allSpaces = index.entitiesByType.get("IFCSPACE") ?? [];
  for (let i = 0; i < allSpaces.length; i++) {
    const sp = allSpaces[i]!;
    if (spaceIds.has(sp.id)) continue;
    const mappedStorey = index.containedInStoreyByElementId.get(sp.id);
    if (mappedStorey !== undefined) continue;
    const placementId = argRef(sp.args, 5);
    if (placementId !== null) {
      const mat = resolvePlacementMatrix(placementId, index);
      if (Math.abs(mat[14] - elevationM) <= 0.5) {
        spaceIds.add(sp.id);
      }
    }
  }

  const out: IfcEntityRecordLike[] = [];
  for (const id of spaceIds) {
    const ent = index.entitiesById.get(id);
    if (ent) out.push(ent);
  }
  return out;
}

// ── Public Slicing Functions ────────────────────────────────────────────

/**
 * Slices 3D compiled IFC meshes at `z = elevationM + cutHeightM` for a given `storeyId`
 * into 2D floorplan line segments and extracts `IFCSPACE` polygons, areas, and centroids.
 */
export function sliceIfcFloorplan(
  index: IfcIndexLike,
  meshes: readonly IfcMeshLike[],
  storeyId: number,
  cutHeightM = 1.2,
): IfcFloorplanSliceLike {
  const { storeyName, elevationM, node } = resolveStoreyInfo(index, storeyId);
  const cutZ = elevationM + cutHeightM;

  const meshesById = new Map<number, IfcMeshLike>();
  const segments: IfcFloorplanSegmentLike[] = [];

  for (let i = 0; i < meshes.length; i++) {
    const m = meshes[i]!;
    meshesById.set(m.id, m);

    const t = m.ifcType.toUpperCase();
    if (EXCLUDED_SLICE_TYPES.has(t)) continue;
    if (m.storeyId !== undefined && m.storeyId !== storeyId) continue;
    if (m.aabb.min[2] > cutZ + SLICE_EPS || m.aabb.max[2] < cutZ - SLICE_EPS) continue;

    const sliced = sliceMeshAtZ(m, cutZ);
    for (let k = 0; k < sliced.length; k++) {
      segments.push(sliced[k]!);
    }
  }

  const spaceEntities = collectStoreySpaceEntities(index, storeyId, elevationM, node);
  const spaces: IfcFloorplanSpaceLike[] = [];

  for (let i = 0; i < spaceEntities.length; i++) {
    const sp = spaceEntities[i]!;
    const polygon = extractSpacePolygonFromEntity(sp, index, meshesById, cutZ, storeyId);
    if (polygon.length < 3) continue;
    const { areaM2, centroid } = computePolygonAreaAndCentroid(polygon);
    const name = argStr(sp.args, 2) ?? `Space_${sp.id}`;
    spaces.push({
      entityId: sp.id,
      name,
      polygon,
      areaM2,
      centroid,
    });
  }

  return {
    storeyId,
    storeyName,
    elevationM,
    cutHeightM,
    segments,
    spaces,
  };
}

/**
 * Generates 2D floorplan slices for all `IFCBUILDINGSTOREY` levels in the IFC document,
 * sorted by elevation ascending.
 */
export function sliceAllIfcFloorplans(
  index: IfcIndexLike,
  meshes: readonly IfcMeshLike[],
  cutHeightM = 1.2,
): IfcFloorplanSliceLike[] {
  const storeyNodes: IfcSpatialNodeLike[] = [];
  collectStoreyNodes(index.spatialTree, storeyNodes);

  const storeyIds: Array<{ id: number; elevationM: number }> = [];
  const seen = new Set<number>();

  for (let i = 0; i < storeyNodes.length; i++) {
    const n = storeyNodes[i]!;
    if (!seen.has(n.id)) {
      seen.add(n.id);
      const { elevationM } = resolveStoreyInfo(index, n.id);
      storeyIds.push({ id: n.id, elevationM });
    }
  }

  const entStoreys = index.entitiesByType.get("IFCBUILDINGSTOREY") ?? [];
  for (let i = 0; i < entStoreys.length; i++) {
    const e = entStoreys[i]!;
    if (!seen.has(e.id)) {
      seen.add(e.id);
      const { elevationM } = resolveStoreyInfo(index, e.id);
      storeyIds.push({ id: e.id, elevationM });
    }
  }

  storeyIds.sort((a, b) => a.elevationM - b.elevationM || a.id - b.id);
  return storeyIds.map((s) => sliceIfcFloorplan(index, meshes, s.id, cutHeightM));
}
