// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @fileoverview Executable Building-Code Packs & 2D Floorplan Egress Solver.
 *
 * Provides prescriptive building-code presets (`IBC-2024`, `ADA-2010`,
 * `ASHRAE-90.1-2022`, `NFPA-101`), a 2D floorplan Dijkstra shortest-path egress
 * travel distance solver over `IFCSPACE` centroids connected through `IFCDOOR` /
 * `IFCRELSPACEBOUNDARY` adjacency, and unified code-pack verification reports.
 */

import { detectIfcClashes } from "../lints/clash-clearance.js";
import { sliceIfcFloorplan } from "../tessellator.js";
import type {
  IfcClashReportItem,
  IfcDocumentIndex,
  IfcEntityRecord,
  IfcFloorplanSlice,
  IfcParamValue,
  IfcSerializedMesh,
  IfcSpatialNode,
  IfcVerificationWitness,
} from "../types.js";
import { verifyIfcBuildingCodes, verifyIfcBuildingCodesSync } from "./code-verifier.js";
import {
  type CodeRulePack,
  type CodeThresholds,
  DEFAULT_CODE_THRESHOLDS,
  type ResolvedCodeThresholds,
  resolveCodeThresholds,
} from "./smtlib-exporter.js";

export type CodePackId = "IBC-2024" | "ADA-2010" | "ASHRAE-90.1-2022" | "NFPA-101";

export interface IfcCodePackPreset {
  id: CodePackId;
  title: string;
  edition: string;
  description: string;
  rulePacks: readonly CodeRulePack[];
  thresholds: ResolvedCodeThresholds;
  maxEgressUnsprinkleredM: number;
  maxEgressSprinkleredM: number;
}

export const CODE_PACK_PRESETS: Record<CodePackId, IfcCodePackPreset> = {
  "IBC-2024": {
    id: "IBC-2024",
    title: "International Building Code (IBC 2024)",
    edition: "2024",
    description:
      "IBC Chapter 10 means of egress (32 in door clear width, 44 in corridor width, 200/250 ft travel distance), Chapter 7 fire barriers, and Chapter 12 headroom clearance.",
    rulePacks: ["egress", "fire", "clearance"],
    thresholds: resolveCodeThresholds({
      minDoorWidthM: 0.813,
      minCorridorWidthM: 1.118,
      maxEgressDistanceM: 61.0,
      minFireRatingHours: 1.0,
      minClearHeightM: 2.1,
    }),
    maxEgressUnsprinkleredM: 61.0,
    maxEgressSprinkleredM: 76.0,
  },
  "ADA-2010": {
    id: "ADA-2010",
    title: "ADA 2010 Standards for Accessible Design",
    edition: "2010",
    description:
      "DOJ 2010 ADA Standards Section 404.2.3 (32 in minimum door clear opening), Section 403.5.1 (36 in accessible route width), and Section 307.4 (80 in vertical clearance).",
    rulePacks: ["egress", "clearance"],
    thresholds: resolveCodeThresholds({
      minDoorWidthM: 0.813,
      minCorridorWidthM: 0.915,
      maxEgressDistanceM: 61.0,
      minClearHeightM: 2.032,
    }),
    maxEgressUnsprinkleredM: 61.0,
    maxEgressSprinkleredM: 76.0,
  },
  "ASHRAE-90.1-2022": {
    id: "ASHRAE-90.1-2022",
    title: "ASHRAE Standard 90.1-2022 Energy Standard",
    edition: "2022",
    description:
      "ASHRAE 90.1-2022 prescriptive building envelope limits: 40% maximum Window-to-Wall Ratio, fenestration U <= 1.99 W/m²K, and opaque wall U <= 0.36 W/m²K.",
    rulePacks: ["envelope"],
    thresholds: resolveCodeThresholds({
      maxWwr: 0.4,
      maxWindowU: 1.99,
      maxWallU: 0.36,
    }),
    maxEgressUnsprinkleredM: DEFAULT_CODE_THRESHOLDS.maxEgressDistanceM,
    maxEgressSprinkleredM: 76.0,
  },
  "NFPA-101": {
    id: "NFPA-101",
    title: "NFPA 101 Life Safety Code",
    edition: "2024",
    description:
      "NFPA 101 Chapter 7 means of egress (32 in door clear width, 44 in exit access corridor, 200/250 ft travel distance, 6 ft 8 in headroom) and Chapter 8 fire compartmentation.",
    rulePacks: ["egress", "fire", "clearance"],
    thresholds: resolveCodeThresholds({
      minDoorWidthM: 0.813,
      minCorridorWidthM: 1.118,
      maxEgressDistanceM: 61.0,
      minFireRatingHours: 1.0,
      minClearHeightM: 2.032,
    }),
    maxEgressUnsprinkleredM: 61.0,
    maxEgressSprinkleredM: 76.0,
  },
};

export interface IfcEgressWaypoint {
  kind: "space" | "door" | "exit-door";
  entityId: number;
  globalId?: string | undefined;
  name: string;
  position: [number, number];
}

export interface IfcEgressPathResult {
  spaceId: number;
  spaceGlobalId: string;
  spaceName: string;
  storeyId?: number | undefined;
  storeyName?: string | undefined;
  centroid: [number, number];
  hasEgressContext: boolean;
  reachable: boolean;
  travelDistanceM: number;
  maxAllowedDistanceM: number;
  sprinklered: boolean;
  exceedsLimit: boolean;
  exitDoorId?: number | undefined;
  exitDoorGlobalId?: string | undefined;
  exitDoorName?: string | undefined;
  pathSpaceIds: number[];
  pathDoorIds: number[];
  waypoints: IfcEgressWaypoint[];
}

export interface ComputeEgressOptions {
  sprinklered?: boolean | undefined;
  maxDistanceUnsprinkleredM?: number | undefined;
  maxDistanceSprinkleredM?: number | undefined;
}

export interface IfcCodePackReport {
  packId: CodePackId;
  preset: IfcCodePackPreset;
  passed: boolean;
  sprinklered: boolean;
  witnesses: IfcVerificationWitness[];
  egressPaths: IfcEgressPathResult[];
  clashes: IfcClashReportItem[];
  violations: string[];
  summary: string;
}

// ---------------------------------------------------------------------------
// Low-level Parameter & Placement Helpers
// ---------------------------------------------------------------------------

function getStr(arg: IfcParamValue | undefined): string | undefined {
  let v = arg;
  while (v && v.kind === "typed") v = v.value;
  return v?.kind === "string" ? v.value : undefined;
}

function getNum(arg: IfcParamValue | undefined): number | undefined {
  let v = arg;
  while (v && v.kind === "typed") v = v.value;
  return v?.kind === "number" && Number.isFinite(v.value) ? v.value : undefined;
}

function getRef(arg: IfcParamValue | undefined): number | undefined {
  return arg?.kind === "ref" ? arg.id : undefined;
}

function getBoolProp(index: IfcDocumentIndex, entityId: number, ...names: string[]): boolean | undefined {
  const psets = index.propertySetsByElementId.get(entityId);
  if (!psets) return undefined;
  const targets = names.map((n) => n.toLowerCase());
  for (const pset of psets) {
    for (const [k, prop] of Object.entries(pset.properties)) {
      if (targets.includes(k.toLowerCase()) || targets.includes(prop.name.toLowerCase())) {
        if (typeof prop.value === "boolean") return prop.value;
        if (typeof prop.value === "string") {
          const u = prop.value.trim().toUpperCase();
          if (u === "T" || u === ".T." || u === "TRUE") return true;
          if (u === "F" || u === ".F." || u === "FALSE") return false;
        }
      }
    }
  }
  return undefined;
}

function getGlobalId(ent: IfcEntityRecord): string {
  return getStr(ent.args[0]) ?? "";
}

function getName(ent: IfcEntityRecord): string {
  return getStr(ent.args[2]) ?? `${ent.type}_${ent.id}`;
}

function resolveWorldPlacement2D(
  index: IfcDocumentIndex,
  placementId: number | undefined,
  visited = new Set<number>(),
): [number, number] {
  if (placementId === undefined || visited.has(placementId)) return [0, 0];
  visited.add(placementId);
  const pl = index.entitiesById.get(placementId);
  if (!pl || pl.type.toUpperCase() !== "IFCLOCALPLACEMENT") return [0, 0];
  const parent = resolveWorldPlacement2D(index, getRef(pl.args[0]), visited);
  const axisId = getRef(pl.args[1]);
  const axis = axisId !== undefined ? index.entitiesById.get(axisId) : undefined;
  const ptId = axis ? getRef(axis.args[0]) : undefined;
  const pt = ptId !== undefined ? index.entitiesById.get(ptId) : undefined;
  const coords = pt?.args[0];
  if (!coords || coords.kind !== "list") return parent;
  const scale = index.units.lengthToMeter || 1;
  const lx = (getNum(coords.items[0]) ?? 0) * scale;
  const ly = (getNum(coords.items[1]) ?? 0) * scale;
  return [parent[0] + lx, parent[1] + ly];
}

function isCorridorLike(name: string, longName?: string): boolean {
  const s = `${name} ${longName ?? ""}`.toLowerCase();
  return (
    s.includes("corridor") ||
    s.includes("hallway") ||
    s.includes("hall") ||
    s.includes("passage") ||
    s.includes("egress") ||
    s.includes("exit")
  );
}

function isExitDoorName(name: string): boolean {
  const s = name.toLowerCase();
  return s.includes("exit") || s.includes("egress") || s.includes("exterior");
}

/**
 * Detects whether the building/model has automatic fire sprinkler protection
 * via `Pset_*` sprinkler properties or `IFCFIRESUPPRESSIONTERMINAL` entities.
 */
export function detectSprinklerProtection(index: IfcDocumentIndex): boolean {
  if ((index.entitiesByType.get("IFCFIRESUPPRESSIONTERMINAL")?.length ?? 0) > 0) {
    return true;
  }
  for (const [elemId] of index.propertySetsByElementId) {
    const sp = getBoolProp(
      index,
      elemId,
      "SprinklerProtection",
      "SprinklerProtectionAutomatic",
      "IsSprinklered",
      "AutomaticSprinkler",
    );
    if (sp === true) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// 2D Geometry & Min-Heap Helpers
// ---------------------------------------------------------------------------

function dist2D(a: readonly [number, number], b: readonly [number, number]): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1]);
}

function pointToSegmentDist2D(
  p: readonly [number, number],
  a: readonly [number, number],
  b: readonly [number, number],
): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-12) return dist2D(p, a);
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / lenSq));
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

function pointToPolygonDist2D(p: readonly [number, number], poly: ReadonlyArray<readonly [number, number]>): number {
  if (poly.length === 0) return Infinity;
  // Ray-casting point-in-polygon check
  let inside = false;
  let minEdge = Infinity;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const vi = poly[i]!;
    const vj = poly[j]!;
    minEdge = Math.min(minEdge, pointToSegmentDist2D(p, vj, vi));
    const intersect =
      vi[1] > p[1] !== vj[1] > p[1] && p[0] < ((vj[0] - vi[0]) * (p[1] - vi[1])) / (vj[1] - vi[1] || 1e-12) + vi[0];
    if (intersect) inside = !inside;
  }
  return inside ? 0 : minEdge;
}

interface HeapItem {
  nodeKey: string;
  dist: number;
}

class MinHeap {
  private data: HeapItem[] = [];

  get size(): number {
    return this.data.length;
  }

  push(item: HeapItem): void {
    this.data.push(item);
    let idx = this.data.length - 1;
    while (idx > 0) {
      const parent = (idx - 1) >> 1;
      if (this.data[parent]!.dist <= this.data[idx]!.dist) break;
      const tmp = this.data[parent]!;
      this.data[parent] = this.data[idx]!;
      this.data[idx] = tmp;
      idx = parent;
    }
  }

  pop(): HeapItem | undefined {
    if (this.data.length === 0) return undefined;
    const top = this.data[0]!;
    const last = this.data.pop()!;
    if (this.data.length > 0) {
      this.data[0] = last;
      let idx = 0;
      const n = this.data.length;
      while (true) {
        const left = idx * 2 + 1;
        const right = left + 1;
        let smallest = idx;
        if (left < n && this.data[left]!.dist < this.data[smallest]!.dist) smallest = left;
        if (right < n && this.data[right]!.dist < this.data[smallest]!.dist) smallest = right;
        if (smallest === idx) break;
        const tmp = this.data[idx]!;
        this.data[idx] = this.data[smallest]!;
        this.data[smallest] = tmp;
        idx = smallest;
      }
    }
    return top;
  }
}

// ---------------------------------------------------------------------------
// 2D Floorplan Shortest-Path Egress Travel Distance Solver
// ---------------------------------------------------------------------------

interface GraphEdge {
  to: string;
  weight: number;
  doorId?: number | undefined;
  doorGlobalId?: string | undefined;
  doorName?: string | undefined;
  doorPos?: [number, number] | undefined;
  isExitDoor?: boolean | undefined;
}

interface StoreyInfo {
  id: number | undefined;
  name: string | undefined;
}

function collectStoreyInfos(index: IfcDocumentIndex): Map<number, StoreyInfo> {
  const spaceToStorey = new Map<number, StoreyInfo>();
  const walk = (node: IfcSpatialNode, cur?: StoreyInfo): void => {
    const active = node.ifcType.toUpperCase() === "IFCBUILDINGSTOREY" ? { id: node.id, name: node.name } : cur;
    if (node.ifcType.toUpperCase() === "IFCSPACE" && active) {
      spaceToStorey.set(node.id, active);
    }
    for (const cid of node.containedElementIds) {
      if (active && !spaceToStorey.has(cid)) {
        spaceToStorey.set(cid, active);
      }
    }
    for (const ch of node.children) walk(ch, active);
  };
  for (const root of index.spatialTree) walk(root);
  for (const [elemId, stId] of index.containedInStoreyByElementId) {
    if (!spaceToStorey.has(elemId)) {
      const stEnt = index.entitiesById.get(stId);
      spaceToStorey.set(elemId, {
        id: stId,
        name: stEnt ? getName(stEnt) : undefined,
      });
    }
  }
  return spaceToStorey;
}

function buildHostWallMap(index: IfcDocumentIndex): Map<number, number> {
  const openingToWall = new Map<number, number>();
  for (const [wallId, openingIds] of index.voidsByElementId) {
    for (const opId of openingIds) openingToWall.set(opId, wallId);
  }
  const elemToWall = new Map<number, number>();
  for (const [opId, fillIds] of index.fillsByOpeningId) {
    const wallId = openingToWall.get(opId);
    if (wallId !== undefined) {
      for (const fillId of fillIds) elemToWall.set(fillId, wallId);
    }
  }
  return elemToWall;
}

/**
 * Computes 2D shortest-path egress travel distances for every `IFCSPACE` in the
 * model using Dijkstra's algorithm over space centroids connected via `IFCDOOR`
 * and `IFCRELSPACEBOUNDARY` adjacency to exterior exit doors or exit corridors.
 */
export function computeEgressTravelPaths(
  index: IfcDocumentIndex,
  meshes: readonly IfcSerializedMesh[],
  options?: ComputeEgressOptions,
): IfcEgressPathResult[] {
  const sprinklered = options?.sprinklered ?? detectSprinklerProtection(index);
  const maxAllowedDistanceM = sprinklered
    ? (options?.maxDistanceSprinkleredM ?? 76.0)
    : (options?.maxDistanceUnsprinkleredM ?? 61.0);

  const spaces = index.entitiesByType.get("IFCSPACE") ?? [];
  if (spaces.length === 0) return [];

  const doors = index.entitiesByType.get("IFCDOOR") ?? [];
  const meshById = new Map<number, IfcSerializedMesh>();
  for (const m of meshes) meshById.set(m.id, m);

  const elemToStorey = collectStoreyInfos(index);
  const elemToWall = buildHostWallMap(index);

  // Slice 2D floorplans per storey to obtain accurate polygons & centroids
  const floorplanByStorey = new Map<number, IfcFloorplanSlice>();
  const spacePolygonById = new Map<number, Array<[number, number]>>();
  const spaceCentroidById = new Map<number, [number, number]>();

  const storeyEntities = index.entitiesByType.get("IFCBUILDINGSTOREY") ?? [];
  for (const st of storeyEntities) {
    try {
      const slice = sliceIfcFloorplan(index, meshes, st.id, 1.2);
      floorplanByStorey.set(st.id, slice);
      for (const sp of slice.spaces) {
        if (sp.polygon.length >= 3) spacePolygonById.set(sp.entityId, sp.polygon);
        spaceCentroidById.set(sp.entityId, sp.centroid);
      }
    } catch {
      // Fall back to mesh/placement centroid below
    }
  }

  for (const sp of spaces) {
    if (!spaceCentroidById.has(sp.id)) {
      const mesh = meshById.get(sp.id);
      if (mesh) {
        spaceCentroidById.set(sp.id, [
          0.5 * (mesh.aabb.min[0] + mesh.aabb.max[0]),
          0.5 * (mesh.aabb.min[1] + mesh.aabb.max[1]),
        ]);
        spacePolygonById.set(sp.id, [
          [mesh.aabb.min[0], mesh.aabb.min[1]],
          [mesh.aabb.max[0], mesh.aabb.min[1]],
          [mesh.aabb.max[0], mesh.aabb.max[1]],
          [mesh.aabb.min[0], mesh.aabb.max[1]],
        ]);
      } else {
        spaceCentroidById.set(sp.id, resolveWorldPlacement2D(index, getRef(sp.args[5])));
      }
    }
  }

  // Door positions in 2D
  const doorPosById = new Map<number, [number, number]>();
  for (const d of doors) {
    const mesh = meshById.get(d.id);
    if (mesh) {
      doorPosById.set(d.id, [0.5 * (mesh.aabb.min[0] + mesh.aabb.max[0]), 0.5 * (mesh.aabb.min[1] + mesh.aabb.max[1])]);
    } else {
      doorPosById.set(d.id, resolveWorldPlacement2D(index, getRef(d.args[5])));
    }
  }

  // Build element -> bounding spaces from IFCRELSPACEBOUNDARY
  const spacesByBoundaryElem = new Map<number, Set<number>>();
  const externalBoundaryElems = new Set<number>();
  const virtualBoundaryElems = new Set<number>();

  for (const b of index.spaceBoundaries) {
    if (b.relatedElementId === undefined) continue;
    let set = spacesByBoundaryElem.get(b.relatedElementId);
    if (!set) {
      set = new Set<number>();
      spacesByBoundaryElem.set(b.relatedElementId, set);
    }
    set.add(b.spaceId);
    if (b.internalOrExternal.toUpperCase() === "EXTERNAL") {
      externalBoundaryElems.add(b.relatedElementId);
    }
    if (b.physicalOrVirtual.toUpperCase() === "VIRTUAL") {
      virtualBoundaryElems.add(b.relatedElementId);
    }
  }

  // Group spaces by storey
  const spacesByStorey = new Map<number | "none", IfcEntityRecord[]>();
  for (const sp of spaces) {
    const stId = elemToStorey.get(sp.id)?.id ?? "none";
    let list = spacesByStorey.get(stId);
    if (!list) {
      list = [];
      spacesByStorey.set(stId, list);
    }
    list.push(sp);
  }

  const results: IfcEgressPathResult[] = [];

  for (const [storeyKey, storeySpaces] of spacesByStorey) {
    const storeyId = storeyKey === "none" ? undefined : storeyKey;
    const storeyName =
      storeyId !== undefined
        ? (floorplanByStorey.get(storeyId)?.storeyName ??
          (index.entitiesById.get(storeyId) ? getName(index.entitiesById.get(storeyId)!) : undefined))
        : undefined;
    const storeySpaceIdSet = new Set<number>(storeySpaces.map((s) => s.id));

    const adj = new Map<string, GraphEdge[]>();
    const ensureNode = (key: string) => {
      if (!adj.has(key)) adj.set(key, []);
    };
    const addUndirectedEdge = (u: string, v: string, weight: number, meta?: Omit<GraphEdge, "to" | "weight">) => {
      ensureNode(u);
      ensureNode(v);
      adj.get(u)!.push({ to: v, weight, ...meta });
      adj.get(v)!.push({ to: u, weight, ...meta });
    };

    for (const sp of storeySpaces) ensureNode(`S:${sp.id}`);

    const exteriorExitDoorIds = new Set<number>();
    const doorsBySpaceId = new Map<
      number,
      Array<{
        id: number;
        globalId: string;
        name: string;
        pos: [number, number];
        isExteriorExit: boolean;
      }>
    >();

    // Connect spaces via each IFCDOOR portal on this storey
    for (const door of doors) {
      const doorStoreyId = elemToStorey.get(door.id)?.id;
      if (storeyId !== undefined && doorStoreyId !== undefined && doorStoreyId !== storeyId) {
        continue;
      }

      const dPos = doorPosById.get(door.id) ?? [0, 0];
      const hostWallId = elemToWall.get(door.id);

      // Collect spaces bounded by this door or its host wall
      const connectedSpaces = new Set<number>();
      for (const sid of spacesByBoundaryElem.get(door.id) ?? []) {
        if (storeySpaceIdSet.has(sid)) connectedSpaces.add(sid);
      }
      if (hostWallId !== undefined) {
        for (const sid of spacesByBoundaryElem.get(hostWallId) ?? []) {
          if (storeySpaceIdSet.has(sid)) connectedSpaces.add(sid);
        }
      }

      // Geometric proximity fallback (within 0.6 m of space polygon/AABB)
      if (connectedSpaces.size < 2) {
        for (const sp of storeySpaces) {
          const poly = spacePolygonById.get(sp.id);
          if (poly && pointToPolygonDist2D(dPos, poly) <= 0.6) {
            connectedSpaces.add(sp.id);
          }
        }
      }

      if (connectedSpaces.size === 0) continue;

      const doorName = getName(door);
      const doorGuid = getGlobalId(door);
      const isExtProp = getBoolProp(index, door.id, "IsExternal");
      const isExtWallBoundary =
        externalBoundaryElems.has(door.id) || (hostWallId !== undefined && externalBoundaryElems.has(hostWallId));
      const isExteriorExit =
        isExtProp === true ||
        (isExtProp !== false && isExtWallBoundary && connectedSpaces.size === 1) ||
        (isExitDoorName(doorName) && connectedSpaces.size === 1);

      const doorMeta = {
        doorId: door.id,
        doorGlobalId: doorGuid,
        doorName,
        doorPos: dPos,
        isExitDoor: isExteriorExit,
      };

      const doorKey = `D:${door.id}`;
      ensureNode(doorKey);
      if (isExteriorExit) {
        exteriorExitDoorIds.add(door.id);
      }

      for (const sid of connectedSpaces) {
        const c = spaceCentroidById.get(sid) ?? [0, 0];
        addUndirectedEdge(`S:${sid}`, doorKey, dist2D(c, dPos), doorMeta);
        let list = doorsBySpaceId.get(sid);
        if (!list) {
          list = [];
          doorsBySpaceId.set(sid, list);
        }
        list.push({
          id: door.id,
          globalId: doorGuid,
          name: doorName,
          pos: dPos,
          isExteriorExit,
        });
      }
    }

    // Direct door-to-door traversal across each shared space (e.g., walking along a corridor)
    for (const [, spaceDoors] of doorsBySpaceId) {
      for (let i = 0; i < spaceDoors.length; i++) {
        for (let j = i + 1; j < spaceDoors.length; j++) {
          const dA = spaceDoors[i]!;
          const dB = spaceDoors[j]!;
          const w = dist2D(dA.pos, dB.pos);
          // Forward edge D:A -> D:B carries destination door B's metadata; reverse carries A's
          adj.get(`D:${dA.id}`)!.push({
            to: `D:${dB.id}`,
            weight: w,
            doorId: dB.id,
            doorGlobalId: dB.globalId,
            doorName: dB.name,
            doorPos: dB.pos,
            isExitDoor: dB.isExteriorExit,
          });
          adj.get(`D:${dB.id}`)!.push({
            to: `D:${dA.id}`,
            weight: w,
            doorId: dA.id,
            doorGlobalId: dA.globalId,
            doorName: dA.name,
            doorPos: dA.pos,
            isExitDoor: dA.isExteriorExit,
          });
        }
      }
    }

    // Connect spaces sharing VIRTUAL boundaries (open-plan passageways)
    for (const elemId of virtualBoundaryElems) {
      const sSet = spacesByBoundaryElem.get(elemId);
      if (!sSet || sSet.size < 2) continue;
      const list = Array.from(sSet).filter((sid) => storeySpaceIdSet.has(sid));
      for (let i = 0; i < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) {
          const sA = list[i]!;
          const sB = list[j]!;
          const cA = spaceCentroidById.get(sA) ?? [0, 0];
          const cB = spaceCentroidById.get(sB) ?? [0, 0];
          addUndirectedEdge(`S:${sA}`, `S:${sB}`, dist2D(cA, cB));
        }
      }
    }

    // Determine Dijkstra sink targets (distance 0)
    const targetKeys: string[] = [];
    if (exteriorExitDoorIds.size > 0) {
      for (const did of exteriorExitDoorIds) targetKeys.push(`D:${did}`);
    } else {
      for (const sp of storeySpaces) {
        if (getBoolProp(index, sp.id, "IsExitRoute") === true) {
          targetKeys.push(`S:${sp.id}`);
        }
      }
      if (targetKeys.length === 0) {
        for (const sp of storeySpaces) {
          if (isCorridorLike(getName(sp), getStr(sp.args[7]))) {
            targetKeys.push(`S:${sp.id}`);
          }
        }
      }
    }

    const hasEgressContext = exteriorExitDoorIds.size > 0 || (targetKeys.length > 0 && storeySpaces.length > 1);

    // Multi-source Dijkstra from all exit targets simultaneously
    const dist = new Map<string, number>();
    const nextHop = new Map<string, { to: string; edge: GraphEdge }>();
    const heap = new MinHeap();

    for (const tk of targetKeys) {
      dist.set(tk, 0);
      heap.push({ nodeKey: tk, dist: 0 });
    }

    while (heap.size > 0) {
      const cur = heap.pop()!;
      if (cur.dist > (dist.get(cur.nodeKey) ?? Infinity)) continue;
      for (const edge of adj.get(cur.nodeKey) ?? []) {
        const nd = cur.dist + edge.weight;
        if (nd < (dist.get(edge.to) ?? Infinity)) {
          dist.set(edge.to, nd);
          // Reverse-direction edge from `edge.to` back toward exit `cur.nodeKey`
          const destDoorId = cur.nodeKey.startsWith("D:") ? Number.parseInt(cur.nodeKey.slice(2), 10) : undefined;
          const destDoorEnt = destDoorId !== undefined ? index.entitiesById.get(destDoorId) : undefined;
          const reverseEdge: GraphEdge =
            destDoorId !== undefined
              ? {
                  to: cur.nodeKey,
                  weight: edge.weight,
                  doorId: destDoorId,
                  doorGlobalId: destDoorEnt ? getGlobalId(destDoorEnt) : edge.doorGlobalId,
                  doorName: destDoorEnt ? getName(destDoorEnt) : edge.doorName,
                  doorPos: doorPosById.get(destDoorId) ?? edge.doorPos,
                  isExitDoor: exteriorExitDoorIds.has(destDoorId),
                }
              : {
                  to: cur.nodeKey,
                  weight: edge.weight,
                };
          nextHop.set(edge.to, { to: cur.nodeKey, edge: reverseEdge });
          heap.push({ nodeKey: edge.to, dist: nd });
        }
      }
    }

    // Reconstruct shortest egress path for each space on the storey
    for (const sp of storeySpaces) {
      const startKey = `S:${sp.id}`;
      const d = dist.get(startKey);
      const reachable = d !== undefined && Number.isFinite(d);
      const travelDistanceM = reachable ? Math.round(d * 1000) / 1000 : Infinity;
      const centroid = spaceCentroidById.get(sp.id) ?? [0, 0];

      const pathSpaceIds: number[] = [sp.id];
      const pathDoorIds: number[] = [];
      const waypoints: IfcEgressWaypoint[] = [
        {
          kind: "space",
          entityId: sp.id,
          globalId: getGlobalId(sp),
          name: getName(sp),
          position: centroid,
        },
      ];

      let exitDoorId: number | undefined;
      let exitDoorGlobalId: string | undefined;
      let exitDoorName: string | undefined;

      if (reachable) {
        let curKey = startKey;
        const visitedKeys = new Set<string>([curKey]);
        while (nextHop.has(curKey)) {
          const hop = nextHop.get(curKey)!;
          if (hop.edge.doorId !== undefined) {
            pathDoorIds.push(hop.edge.doorId);
            waypoints.push({
              kind: hop.edge.isExitDoor ? "exit-door" : "door",
              entityId: hop.edge.doorId,
              globalId: hop.edge.doorGlobalId,
              name: hop.edge.doorName ?? `Door_${hop.edge.doorId}`,
              position: hop.edge.doorPos ?? centroid,
            });
            if (hop.edge.isExitDoor) {
              exitDoorId = hop.edge.doorId;
              exitDoorGlobalId = hop.edge.doorGlobalId;
              exitDoorName = hop.edge.doorName;
            }
          }
          if (hop.to.startsWith("S:")) {
            const nextSid = Number.parseInt(hop.to.slice(2), 10);
            const nextEnt = index.entitiesById.get(nextSid);
            pathSpaceIds.push(nextSid);
            waypoints.push({
              kind: "space",
              entityId: nextSid,
              globalId: nextEnt ? getGlobalId(nextEnt) : undefined,
              name: nextEnt ? getName(nextEnt) : `Space_${nextSid}`,
              position: spaceCentroidById.get(nextSid) ?? centroid,
            });
          }
          if (visitedKeys.has(hop.to)) break;
          visitedKeys.add(hop.to);
          curKey = hop.to;
        }
      }

      const exceedsLimit = hasEgressContext && (!reachable || travelDistanceM > maxAllowedDistanceM);

      results.push({
        spaceId: sp.id,
        spaceGlobalId: getGlobalId(sp),
        spaceName: getName(sp),
        storeyId,
        storeyName,
        centroid,
        hasEgressContext,
        reachable,
        travelDistanceM,
        maxAllowedDistanceM,
        sprinklered,
        exceedsLimit,
        exitDoorId,
        exitDoorGlobalId,
        exitDoorName,
        pathSpaceIds,
        pathDoorIds,
        waypoints,
      });
    }
  }

  return results;
}

// ---------------------------------------------------------------------------
// Unified Building-Code Pack Verification
// ---------------------------------------------------------------------------

function assembleCodePackReport(
  index: IfcDocumentIndex,
  meshes: readonly IfcSerializedMesh[],
  packId: CodePackId,
  sprinklered: boolean,
  witnesses: IfcVerificationWitness[],
): IfcCodePackReport {
  const preset = CODE_PACK_PRESETS[packId];
  const egressPaths = computeEgressTravelPaths(index, meshes, {
    sprinklered,
    maxDistanceUnsprinkleredM: preset.maxEgressUnsprinkleredM,
    maxDistanceSprinkleredM: preset.maxEgressSprinkleredM,
  });
  const clashes = detectIfcClashes(meshes as IfcSerializedMesh[], { index });

  const violations: string[] = [];
  for (const w of witnesses) {
    if (!w.passed) violations.push(w.message);
  }

  const checksEgressTravel = preset.rulePacks.includes("egress");
  const updatedWitnesses = witnesses.map((w) => {
    if (w.category !== "egress" || !checksEgressTravel) return w;

    const failedPaths = egressPaths.filter((p) => p.hasEgressContext && p.exceedsLimit);
    if (failedPaths.length === 0) return w;

    const entityIds = [...w.entityIds];
    const globalIds = [...w.globalIds];
    const extraMsgs: string[] = [];

    for (const fp of failedPaths) {
      if (!entityIds.includes(fp.spaceId)) entityIds.push(fp.spaceId);
      if (fp.spaceGlobalId && !globalIds.includes(fp.spaceGlobalId)) {
        globalIds.push(fp.spaceGlobalId);
      }
      if (!fp.reachable) {
        extraMsgs.push(`Space #${fp.spaceId} ('${fp.spaceName}') has no 2D floorplan path to an exit`);
      } else {
        extraMsgs.push(
          `Space #${fp.spaceId} ('${fp.spaceName}') 2D egress travel distance ${fp.travelDistanceM.toFixed(2)} m > ${packId} max ${fp.maxAllowedDistanceM.toFixed(2)} m (${sprinklered ? "sprinklered" : "unsprinklered"})`,
        );
      }
    }

    const combinedMsg = w.passed
      ? `${packId} egress travel violation: ${extraMsgs.join("; ")}.`
      : `${w.message}; ${extraMsgs.join("; ")}`;

    for (const m of extraMsgs) {
      if (!violations.includes(m)) violations.push(m);
    }

    return {
      ...w,
      status: "sat" as const,
      passed: false,
      message: combinedMsg,
      entityIds,
      globalIds,
      values: {
        ...w.values,
        maxObservedEgressTravelM: Math.max(
          0,
          ...egressPaths
            .filter((p) => p.hasEgressContext && Number.isFinite(p.travelDistanceM))
            .map((p) => p.travelDistanceM),
        ),
        maxAllowedEgressTravelM: sprinklered ? preset.maxEgressSprinkleredM : preset.maxEgressUnsprinkleredM,
        sprinklered,
      },
    };
  });

  const passed = updatedWitnesses.every((w) => w.passed);
  const summary = passed
    ? `${packId} (${preset.title}) passed all ${updatedWitnesses.length} rule pack(s).`
    : `${packId} (${preset.title}) failed with ${violations.length} violation(s).`;

  return {
    packId,
    preset,
    passed,
    sprinklered,
    witnesses: updatedWitnesses,
    egressPaths,
    clashes,
    violations,
    summary,
  };
}

/**
 * Verifies an IFC model and its compiled 3D meshes against a named building-code
 * pack (`IBC-2024`, `ADA-2010`, `ASHRAE-90.1-2022`, or `NFPA-101`), combining
 * SMT-LIB formal verification with the 2D Dijkstra egress travel-distance solver.
 */
export async function verifyIfcCodePack(
  index: IfcDocumentIndex,
  meshes: readonly IfcSerializedMesh[],
  packId: CodePackId,
): Promise<IfcCodePackReport> {
  const preset = CODE_PACK_PRESETS[packId];
  if (!preset) {
    throw new Error(`Unknown building-code pack '${String(packId)}'.`);
  }

  const sprinklered = detectSprinklerProtection(index);
  const thresholds: CodeThresholds = {
    ...preset.thresholds,
    maxEgressDistanceM: sprinklered ? preset.maxEgressSprinkleredM : preset.maxEgressUnsprinkleredM,
  };

  const witnesses = await verifyIfcBuildingCodes(index, {
    rules: [...preset.rulePacks],
    thresholds,
  });

  return assembleCodePackReport(index, meshes, packId, sprinklered, witnesses);
}

/**
 * Synchronous deterministic variant of `verifyIfcCodePack` using the analytical
 * SMT-LIB evaluator fallback.
 */
export function verifyIfcCodePackSync(
  index: IfcDocumentIndex,
  meshes: readonly IfcSerializedMesh[],
  packId: CodePackId,
): IfcCodePackReport {
  const preset = CODE_PACK_PRESETS[packId];
  if (!preset) {
    throw new Error(`Unknown building-code pack '${String(packId)}'.`);
  }

  const sprinklered = detectSprinklerProtection(index);
  const thresholds: CodeThresholds = {
    ...preset.thresholds,
    maxEgressDistanceM: sprinklered ? preset.maxEgressSprinkleredM : preset.maxEgressUnsprinkleredM,
  };

  const witnesses = verifyIfcBuildingCodesSync(index, {
    rules: [...preset.rulePacks],
    thresholds,
  });

  return assembleCodePackReport(index, meshes, packId, sprinklered, witnesses);
}
