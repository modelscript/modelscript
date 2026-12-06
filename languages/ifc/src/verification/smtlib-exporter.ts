// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @fileoverview IFC Building-Code Fact Extraction & SMT-LIB 2 Exporter.
 *
 * Extracts quantitative architectural, life-safety, fire-compartment, thermal-envelope,
 * and headroom-clearance facts from an `IfcDocumentIndex`, and emits `QF_LRA` SMT-LIB 2
 * verification scripts asserting the negation of code compliance invariants
 * (`sat` = counterexample witness found; `unsat` = formally proved compliant).
 */

import type {
  IfcDocumentIndex,
  IfcEntityRecord,
  IfcParamValue,
  IfcPropertyValue,
  IfcQuantityValue,
  IfcSpatialNode,
} from "../types.js";

export type CodeRulePack = "egress" | "fire" | "envelope" | "clearance";

export interface CodeThresholds {
  /** Minimum ADA door clear width in meters (default: 0.813 m / 32 in). */
  minDoorWidthM?: number | undefined;
  /** Minimum corridor clear width in meters (default: 1.118 m / 44 in). */
  minCorridorWidthM?: number | undefined;
  /** Maximum egress travel distance in meters (default: 60.0 m). */
  maxEgressDistanceM?: number | undefined;
  /** Minimum fire rating in hours for fire-compartment boundaries (default: 1.0 hr). */
  minFireRatingHours?: number | undefined;
  /** Maximum Window-to-Wall Ratio (default: 0.40). */
  maxWwr?: number | undefined;
  /** Maximum external window thermal transmittance U-value in W/m²K (default: 2.2). */
  maxWindowU?: number | undefined;
  /** Maximum external wall thermal transmittance U-value in W/m²K (default: 0.45). */
  maxWallU?: number | undefined;
  /** Minimum clear headroom height in meters (default: 2.10 m). */
  minClearHeightM?: number | undefined;
}

export interface ResolvedCodeThresholds {
  minDoorWidthM: number;
  minCorridorWidthM: number;
  maxEgressDistanceM: number;
  minFireRatingHours: number;
  maxWwr: number;
  maxWindowU: number;
  maxWallU: number;
  minClearHeightM: number;
}

export const DEFAULT_CODE_THRESHOLDS: ResolvedCodeThresholds = {
  minDoorWidthM: 0.813,
  minCorridorWidthM: 1.118,
  maxEgressDistanceM: 60.0,
  minFireRatingHours: 1.0,
  maxWwr: 0.4,
  maxWindowU: 2.2,
  maxWallU: 0.45,
  minClearHeightM: 2.1,
};

export function resolveCodeThresholds(thresholds?: CodeThresholds): ResolvedCodeThresholds {
  return {
    minDoorWidthM: thresholds?.minDoorWidthM ?? DEFAULT_CODE_THRESHOLDS.minDoorWidthM,
    minCorridorWidthM: thresholds?.minCorridorWidthM ?? DEFAULT_CODE_THRESHOLDS.minCorridorWidthM,
    maxEgressDistanceM: thresholds?.maxEgressDistanceM ?? DEFAULT_CODE_THRESHOLDS.maxEgressDistanceM,
    minFireRatingHours: thresholds?.minFireRatingHours ?? DEFAULT_CODE_THRESHOLDS.minFireRatingHours,
    maxWwr: thresholds?.maxWwr ?? DEFAULT_CODE_THRESHOLDS.maxWwr,
    maxWindowU: thresholds?.maxWindowU ?? DEFAULT_CODE_THRESHOLDS.maxWindowU,
    maxWallU: thresholds?.maxWallU ?? DEFAULT_CODE_THRESHOLDS.maxWallU,
    minClearHeightM: thresholds?.minClearHeightM ?? DEFAULT_CODE_THRESHOLDS.minClearHeightM,
  };
}

export interface DoorFact {
  entityId: number;
  globalId: string;
  name: string;
  widthM: number;
  heightM: number | undefined;
  fireRatingHours: number | undefined;
  fireRatingRaw: string | undefined;
  isExternal: boolean;
  hostWallId: number | undefined;
}

export interface CorridorFact {
  entityId: number;
  globalId: string;
  name: string;
  widthM: number;
  isExitRoute: boolean;
  storeyId: number | undefined;
}

export interface SpaceEgressFact {
  entityId: number;
  globalId: string;
  name: string;
  storeyId: number | undefined;
  isExitRoute: boolean;
  reachableToExit: boolean;
  hopDistance: number;
  travelDistanceM: number;
  hasEgressContext: boolean;
}

export interface FireCompartmentBoundaryFact {
  elementId: number;
  elementGlobalId: string;
  elementName: string;
  elementType: string;
  spaceAId: number;
  spaceAName: string;
  compartmentA: string;
  spaceBId: number;
  spaceBName: string;
  compartmentB: string;
  fireRatingHours: number;
  fireRatingRaw: string | undefined;
  doorIds: number[];
}

export interface EnvelopeWallFact {
  entityId: number;
  globalId: string;
  name: string;
  areaM2: number;
  uValue: number | undefined;
  isExternal: boolean;
}

export interface EnvelopeWindowFact {
  entityId: number;
  globalId: string;
  name: string;
  areaM2: number;
  uValue: number | undefined;
  isExternal: boolean;
  hostWallId: number | undefined;
}

export interface ClearanceFact {
  entityId: number;
  globalId: string;
  name: string;
  ifcType: string;
  clearHeightM: number;
  source: "property" | "quantity" | "geometry-extrusion" | "placement-elevation" | "door-height";
}

export interface IfcCodeVerificationFacts {
  schema: string;
  doors: DoorFact[];
  corridors: CorridorFact[];
  spaceEgress: SpaceEgressFact[];
  fireBoundaries: FireCompartmentBoundaryFact[];
  externalWalls: EnvelopeWallFact[];
  externalWindows: EnvelopeWindowFact[];
  totalExternalWallAreaM2: number;
  totalExternalWindowAreaM2: number;
  clearances: ClearanceFact[];
}

// ---------------------------------------------------------------------------
// Low-level Entity & Property Helpers
// ---------------------------------------------------------------------------

function getEntitiesOfTypes(index: IfcDocumentIndex, ...types: string[]): IfcEntityRecord[] {
  const seen = new Set<number>();
  const out: IfcEntityRecord[] = [];
  for (const t of types) {
    const candidates = index.entitiesByType.get(t) ?? index.entitiesByType.get(t.toUpperCase());
    if (candidates) {
      for (const e of candidates) {
        if (!seen.has(e.id)) {
          seen.add(e.id);
          out.push(e);
        }
      }
    }
  }
  if (out.length === 0) {
    const targetSet = new Set(types.map((t) => t.toUpperCase()));
    for (const e of index.entities) {
      if (targetSet.has(e.type.toUpperCase()) && !seen.has(e.id)) {
        seen.add(e.id);
        out.push(e);
      }
    }
  }
  return out;
}

function getStringArg(arg: IfcParamValue | undefined): string | undefined {
  if (!arg) return undefined;
  if (arg.kind === "string") return arg.value;
  if (arg.kind === "typed") return getStringArg(arg.value);
  return undefined;
}

function getNumberArg(arg: IfcParamValue | undefined): number | undefined {
  if (!arg) return undefined;
  if (arg.kind === "number") return arg.value;
  if (arg.kind === "typed") return getNumberArg(arg.value);
  return undefined;
}

function getEnumArg(arg: IfcParamValue | undefined): string | undefined {
  if (!arg) return undefined;
  if (arg.kind === "enum") return arg.value;
  return undefined;
}

function getRefId(arg: IfcParamValue | undefined): number | undefined {
  if (!arg) return undefined;
  if (arg.kind === "ref") return arg.id;
  return undefined;
}

function getRefIds(arg: IfcParamValue | undefined): number[] {
  if (!arg || arg.kind !== "list") return [];
  const ids: number[] = [];
  for (const item of arg.items) {
    if (item && item.kind === "ref") ids.push(item.id);
  }
  return ids;
}

function getGlobalId(entity: IfcEntityRecord): string {
  return getStringArg(entity.args[0]) ?? "";
}

function getEntityName(entity: IfcEntityRecord): string {
  return getStringArg(entity.args[2]) ?? `${entity.type}_${entity.id}`;
}

function getProperty(index: IfcDocumentIndex, elementId: number, ...names: string[]): IfcPropertyValue | undefined {
  const psets = index.propertySetsByElementId.get(elementId);
  if (!psets) return undefined;
  const targets = names.map((n) => n.toLowerCase());
  for (const pset of psets) {
    for (const [key, prop] of Object.entries(pset.properties)) {
      const kLower = key.toLowerCase();
      const pLower = prop.name.toLowerCase();
      if (targets.includes(kLower) || targets.includes(pLower)) {
        return prop;
      }
    }
  }
  return undefined;
}

function getQuantity(index: IfcDocumentIndex, elementId: number, ...names: string[]): IfcQuantityValue | undefined {
  const qsets = index.quantitiesByElementId.get(elementId);
  if (!qsets) return undefined;
  const targets = names.map((n) => n.toLowerCase());
  for (const qset of qsets) {
    for (const [key, qty] of Object.entries(qset.quantities)) {
      const kLower = key.toLowerCase();
      const qLower = qty.name.toLowerCase();
      if (targets.includes(kLower) || targets.includes(qLower)) {
        return qty;
      }
    }
  }
  return undefined;
}

function getNumericProperty(index: IfcDocumentIndex, elementId: number, ...names: string[]): number | undefined {
  const prop = getProperty(index, elementId, ...names);
  if (!prop || typeof prop.value !== "number") return undefined;
  return prop.value;
}

function getBooleanProperty(index: IfcDocumentIndex, elementId: number, ...names: string[]): boolean | undefined {
  const prop = getProperty(index, elementId, ...names);
  if (!prop) return undefined;
  if (typeof prop.value === "boolean") return prop.value;
  if (typeof prop.value === "string") {
    const v = prop.value.trim().toUpperCase();
    if (v === "T" || v === ".T." || v === "TRUE") return true;
    if (v === "F" || v === ".F." || v === "FALSE") return false;
  }
  return undefined;
}

function getStringProperty(index: IfcDocumentIndex, elementId: number, ...names: string[]): string | undefined {
  const prop = getProperty(index, elementId, ...names);
  if (!prop || prop.value === null || prop.value === undefined) return undefined;
  return String(prop.value);
}

// ---------------------------------------------------------------------------
// Deterministic Fire Rating Parser (Zero-Backtracking)
// ---------------------------------------------------------------------------

/**
 * Parses fire rating strings (e.g. "1HR", "2HR", "60 min", "REI 90", "FD30") into hours.
 */
export function parseFireRatingHours(raw: string | number | boolean | null | undefined): number {
  if (raw === null || raw === undefined || typeof raw === "boolean") return 0;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return 0;
    return raw >= 15 ? raw / 60 : raw;
  }
  const s = raw.trim().toUpperCase();
  if (s.length === 0 || s === "NONE" || s === "N/A" || s === "-" || s === "0") return 0;

  // Scan first contiguous numeric token and trailing unit suffix
  let numStart = -1;
  let numEnd = -1;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    const isDigit = code >= 48 && code <= 57;
    if (numStart === -1) {
      if (isDigit) {
        numStart = i;
        numEnd = i + 1;
      }
    } else if (isDigit || (code === 46 && i + 1 < s.length && s.charCodeAt(i + 1) >= 48 && s.charCodeAt(i + 1) <= 57)) {
      numEnd = i + 1;
    } else {
      break;
    }
  }
  if (numStart === -1) return 0;
  const val = Number(s.slice(numStart, numEnd));
  if (!Number.isFinite(val) || val <= 0) return 0;

  const prefix = s.slice(0, numStart).trim();
  const suffix = s.slice(numEnd).trim();
  if (suffix.startsWith("H")) return val;
  if (suffix.startsWith("M")) return val / 60;
  if (prefix.includes("REI") || prefix.includes("EI") || prefix.includes("FD") || prefix === "F" || prefix === "R") {
    return val >= 15 ? val / 60 : val;
  }
  return val >= 15 ? val / 60 : val;
}

// ---------------------------------------------------------------------------
// Placement & Geometry Extraction
// ---------------------------------------------------------------------------

function extractCartesianPoint(index: IfcDocumentIndex, pointId: number | undefined): [number, number, number] {
  if (pointId === undefined) return [0, 0, 0];
  const pt = index.entitiesById.get(pointId);
  if (!pt || pt.type.toUpperCase() !== "IFCCARTESIANPOINT") return [0, 0, 0];
  const coords = pt.args[0];
  if (!coords || coords.kind !== "list") return [0, 0, 0];
  const scale = index.units.lengthToMeter;
  const x = (getNumberArg(coords.items[0]) ?? 0) * scale;
  const y = (getNumberArg(coords.items[1]) ?? 0) * scale;
  const z = (getNumberArg(coords.items[2]) ?? 0) * scale;
  return [x, y, z];
}

function extractDirection(
  index: IfcDocumentIndex,
  dirId: number | undefined,
  fallback: [number, number, number],
): [number, number, number] {
  if (dirId === undefined) return fallback;
  const dir = index.entitiesById.get(dirId);
  if (!dir || dir.type.toUpperCase() !== "IFCDIRECTION") return fallback;
  const ratios = dir.args[0];
  if (!ratios || ratios.kind !== "list") return fallback;
  return [
    getNumberArg(ratios.items[0]) ?? fallback[0],
    getNumberArg(ratios.items[1]) ?? fallback[1],
    getNumberArg(ratios.items[2]) ?? fallback[2],
  ];
}

function extractAxis2Placement3DOrigin(index: IfcDocumentIndex, axisId: number | undefined): [number, number, number] {
  if (axisId === undefined) return [0, 0, 0];
  const axis = index.entitiesById.get(axisId);
  if (!axis || axis.type.toUpperCase() !== "IFCAXIS2PLACEMENT3D") return [0, 0, 0];
  return extractCartesianPoint(index, getRefId(axis.args[0]));
}

function resolveWorldPlacement(
  index: IfcDocumentIndex,
  placementId: number | undefined,
  visited = new Set<number>(),
): [number, number, number] {
  if (placementId === undefined || visited.has(placementId)) return [0, 0, 0];
  visited.add(placementId);
  const pl = index.entitiesById.get(placementId);
  if (!pl || pl.type.toUpperCase() !== "IFCLOCALPLACEMENT") return [0, 0, 0];
  const parent = resolveWorldPlacement(index, getRefId(pl.args[0]), visited);
  const local = extractAxis2Placement3DOrigin(index, getRefId(pl.args[1]));
  return [parent[0] + local[0], parent[1] + local[1], parent[2] + local[2]];
}

interface ExtrusionInfo {
  xDimM?: number | undefined;
  yDimM?: number | undefined;
  depthM: number;
  localOffsetZ: number;
  directionZ: number;
}

function extractExtrusions(index: IfcDocumentIndex, element: IfcEntityRecord): ExtrusionInfo[] {
  const shapeId = getRefId(element.args[6]);
  if (shapeId === undefined) return [];
  const shape = index.entitiesById.get(shapeId);
  if (!shape) return [];
  const repIds = getRefIds(shape.args[2]);
  const scale = index.units.lengthToMeter;
  const out: ExtrusionInfo[] = [];

  for (const repId of repIds) {
    const rep = index.entitiesById.get(repId);
    if (!rep) continue;
    const itemIds = getRefIds(rep.args[3]);
    for (const itemId of itemIds) {
      const item = index.entitiesById.get(itemId);
      if (!item || item.type.toUpperCase() !== "IFCEXTRUDEDAREASOLID") continue;
      const depth = (getNumberArg(item.args[3]) ?? 0) * scale;
      const posOrigin = extractAxis2Placement3DOrigin(index, getRefId(item.args[1]));
      const dir = extractDirection(index, getRefId(item.args[2]), [0, 0, 1]);
      const profileId = getRefId(item.args[0]);
      const profile = profileId !== undefined ? index.entitiesById.get(profileId) : undefined;
      let xDimM: number | undefined;
      let yDimM: number | undefined;
      if (profile && profile.type.toUpperCase() === "IFCRECTANGLEPROFILEDEF") {
        const xd = getNumberArg(profile.args[3]);
        const yd = getNumberArg(profile.args[4]);
        if (xd !== undefined) xDimM = xd * scale;
        if (yd !== undefined) yDimM = yd * scale;
      } else if (profile && profile.type.toUpperCase() === "IFCCIRCLEPROFILEDEF") {
        const r = getNumberArg(profile.args[3]);
        if (r !== undefined) {
          xDimM = 2 * r * scale;
          yDimM = 2 * r * scale;
        }
      }
      out.push({
        xDimM,
        yDimM,
        depthM: depth,
        localOffsetZ: posOrigin[2],
        directionZ: dir[2],
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Spatial & Relational Index Lookups
// ---------------------------------------------------------------------------

function buildStoreyElevationMap(index: IfcDocumentIndex): Map<number, number> {
  const map = new Map<number, number>();
  const visitNode = (node: IfcSpatialNode) => {
    if (node.ifcType.toUpperCase() === "IFCBUILDINGSTOREY" && node.elevationM !== undefined) {
      map.set(node.id, node.elevationM);
    }
    for (const c of node.children) visitNode(c);
  };
  for (const root of index.spatialTree) visitNode(root);

  const scale = index.units.lengthToMeter;
  for (const storey of getEntitiesOfTypes(index, "IFCBUILDINGSTOREY")) {
    if (!map.has(storey.id)) {
      const elev = getNumberArg(storey.args[9]);
      if (elev !== undefined) {
        map.set(storey.id, elev * scale);
      } else {
        const plZ = resolveWorldPlacement(index, getRefId(storey.args[5]))[2];
        map.set(storey.id, plZ);
      }
    }
  }
  return map;
}

function buildSpaceToStoreyMap(index: IfcDocumentIndex): Map<number, number> {
  const map = new Map<number, number>();
  const visitNode = (node: IfcSpatialNode, currentStoreyId: number | undefined) => {
    const isStorey = node.ifcType.toUpperCase() === "IFCBUILDINGSTOREY";
    const storeyId = isStorey ? node.id : currentStoreyId;
    if (node.ifcType.toUpperCase() === "IFCSPACE" && storeyId !== undefined) {
      map.set(node.id, storeyId);
    }
    for (const elId of node.containedElementIds) {
      if (storeyId !== undefined && !map.has(elId)) {
        map.set(elId, storeyId);
      }
    }
    for (const c of node.children) visitNode(c, storeyId);
  };
  for (const root of index.spatialTree) visitNode(root, undefined);
  for (const [elId, storeyId] of index.containedInStoreyByElementId) {
    if (!map.has(elId)) map.set(elId, storeyId);
  }
  return map;
}

function buildElementHostWallMap(index: IfcDocumentIndex): Map<number, number> {
  const openingToWall = new Map<number, number>();
  for (const [wallId, openingIds] of index.voidsByElementId) {
    for (const opId of openingIds) {
      openingToWall.set(opId, wallId);
    }
  }

  const elemToWall = new Map<number, number>();
  for (const [opId, fillIds] of index.fillsByOpeningId) {
    const wallId = openingToWall.get(opId);
    if (wallId !== undefined) {
      for (const fillId of fillIds) {
        elemToWall.set(fillId, wallId);
      }
    }
  }

  // Placement fallback: match doors/windows sharing a wall's ObjectPlacement
  const wallsByPlacement = new Map<number, number>();
  for (const wall of getEntitiesOfTypes(index, "IFCWALL", "IFCWALLSTANDARDCASE")) {
    const plId = getRefId(wall.args[5]);
    if (plId !== undefined && !wallsByPlacement.has(plId)) {
      wallsByPlacement.set(plId, wall.id);
    }
  }
  for (const el of getEntitiesOfTypes(index, "IFCDOOR", "IFCWINDOW", "IFCWINDOWSTANDARDCASE")) {
    if (elemToWall.has(el.id)) continue;
    const plId = getRefId(el.args[5]);
    if (plId !== undefined) {
      if (wallsByPlacement.has(plId)) {
        elemToWall.set(el.id, wallsByPlacement.get(plId)!);
      } else {
        const pl = index.entitiesById.get(plId);
        const relTo = pl ? getRefId(pl.args[0]) : undefined;
        if (relTo !== undefined && wallsByPlacement.has(relTo)) {
          elemToWall.set(el.id, wallsByPlacement.get(relTo)!);
        }
      }
    }
  }
  return elemToWall;
}

function isCorridorName(name: string, longName?: string): boolean {
  const combined = `${name} ${longName ?? ""}`.toLowerCase();
  return (
    combined.includes("corridor") ||
    combined.includes("hallway") ||
    combined.includes("hall") ||
    combined.includes("passage") ||
    combined.includes("egress") ||
    combined.includes("exit route")
  );
}

// ---------------------------------------------------------------------------
// Fact Extraction Entry Point
// ---------------------------------------------------------------------------

/**
 * Extracts quantitative code-compliance facts from an `IfcDocumentIndex`.
 */
export function extractCodeFactsFromIndex(index: IfcDocumentIndex): IfcCodeVerificationFacts {
  const lenScale = index.units.lengthToMeter;
  const areaScale = index.units.areaToSqMeter;
  const storeyElevations = buildStoreyElevationMap(index);
  const spaceToStorey = buildSpaceToStoreyMap(index);
  const elemToHostWall = buildElementHostWallMap(index);

  // Build wall -> doors mapping
  const wallToDoors = new Map<number, number[]>();
  const doors: DoorFact[] = [];

  for (const door of getEntitiesOfTypes(index, "IFCDOOR")) {
    const overallHeight = getNumberArg(door.args[8]);
    const overallWidth = getNumberArg(door.args[9]);
    const clearWidthProp = getNumericProperty(index, door.id, "ClearWidth", "Width");
    const widthQty = getQuantity(index, door.id, "Width");
    const heightQty = getQuantity(index, door.id, "Height");
    const extrusions = extractExtrusions(index, door);

    let widthM =
      clearWidthProp !== undefined
        ? clearWidthProp * lenScale
        : overallWidth !== undefined
          ? overallWidth * lenScale
          : widthQty !== undefined
            ? widthQty.value * lenScale
            : undefined;

    if (widthM === undefined && extrusions[0]?.xDimM !== undefined) {
      widthM = extrusions[0].xDimM;
    }

    const heightM =
      overallHeight !== undefined
        ? overallHeight * lenScale
        : heightQty !== undefined
          ? heightQty.value * lenScale
          : extrusions[0]?.depthM;

    const fireRatingRaw = getStringProperty(index, door.id, "FireRating");
    const fireRatingHours = fireRatingRaw !== undefined ? parseFireRatingHours(fireRatingRaw) : undefined;
    const isExternal = getBooleanProperty(index, door.id, "IsExternal") ?? false;
    const hostWallId = elemToHostWall.get(door.id);

    if (hostWallId !== undefined) {
      let arr = wallToDoors.get(hostWallId);
      if (!arr) {
        arr = [];
        wallToDoors.set(hostWallId, arr);
      }
      arr.push(door.id);
    }

    if (widthM !== undefined) {
      doors.push({
        entityId: door.id,
        globalId: getGlobalId(door),
        name: getEntityName(door),
        widthM,
        heightM,
        fireRatingHours,
        fireRatingRaw,
        isExternal,
        hostWallId,
      });
    }
  }

  // Extract spaces, corridors, and space clearances
  const spaces = getEntitiesOfTypes(index, "IFCSPACE");
  const corridors: CorridorFact[] = [];
  const clearances: ClearanceFact[] = [];
  const spaceCentroids = new Map<number, [number, number, number]>();
  const spaceExitFlag = new Map<number, boolean>();
  const spaceCompartments = new Map<number, string>();

  for (const space of spaces) {
    const name = getEntityName(space);
    const longName = getStringArg(space.args[7]);
    const storeyId = spaceToStorey.get(space.id);
    const isExitRoute = getBooleanProperty(index, space.id, "IsExitRoute") ?? false;
    const comp = getStringProperty(index, space.id, "FireCompartment", "Compartment");
    if (comp !== undefined && comp.trim().length > 0) {
      spaceCompartments.set(space.id, comp.trim());
    }

    const centroid = resolveWorldPlacement(index, getRefId(space.args[5]));
    spaceCentroids.set(space.id, centroid);
    spaceExitFlag.set(space.id, isExitRoute);

    const extrusions = extractExtrusions(index, space);

    // Corridor detection & width
    const isCorridor = isExitRoute || isCorridorName(name, longName);
    if (isCorridor) {
      const clearW = getNumericProperty(index, space.id, "ClearWidth", "Width");
      const qtyW = getQuantity(index, space.id, "Width");
      let widthM = clearW !== undefined ? clearW * lenScale : qtyW !== undefined ? qtyW.value * lenScale : undefined;
      if (widthM === undefined && extrusions[0]?.xDimM !== undefined && extrusions[0]?.yDimM !== undefined) {
        widthM = Math.min(extrusions[0].xDimM, extrusions[0].yDimM);
      }
      if (widthM !== undefined) {
        corridors.push({
          entityId: space.id,
          globalId: getGlobalId(space),
          name,
          widthM,
          isExitRoute,
          storeyId,
        });
      }
    }

    // Space clear headroom
    const clearHeightProp = getNumericProperty(index, space.id, "ClearHeight", "FinishCeilingHeight");
    const heightQty = getQuantity(index, space.id, "Height", "FinishCeilingHeight");
    if (clearHeightProp !== undefined) {
      clearances.push({
        entityId: space.id,
        globalId: getGlobalId(space),
        name,
        ifcType: space.type,
        clearHeightM: clearHeightProp * lenScale,
        source: "property",
      });
    } else if (heightQty !== undefined) {
      clearances.push({
        entityId: space.id,
        globalId: getGlobalId(space),
        name,
        ifcType: space.type,
        clearHeightM: heightQty.value * lenScale,
        source: "quantity",
      });
    } else if (extrusions[0] && extrusions[0].depthM > 0) {
      clearances.push({
        entityId: space.id,
        globalId: getGlobalId(space),
        name,
        ifcType: space.type,
        clearHeightM: extrusions[0].depthM,
        source: "geometry-extrusion",
      });
    }
  }

  // Overhead beams / ducts / roof slabs clearance
  for (const elem of getEntitiesOfTypes(
    index,
    "IFCBEAM",
    "IFCDUCTSEGMENT",
    "IFCDUCTFITTING",
    "IFCPIPESEGMENT",
    "IFCSLAB",
  )) {
    const typeUpper = elem.type.toUpperCase();
    if (typeUpper === "IFCSLAB") {
      const predefined = getEnumArg(elem.args[8]);
      if (predefined === "FLOOR" || predefined === "BASESLAB") continue;
    }

    const placement = resolveWorldPlacement(index, getRefId(elem.args[5]));
    const storeyId = index.containedInStoreyByElementId.get(elem.id);
    const storeyZ = storeyId !== undefined ? (storeyElevations.get(storeyId) ?? 0) : 0;
    const extrusions = extractExtrusions(index, elem);

    let bottomRelZ = placement[2] - storeyZ;
    if (extrusions[0]) {
      const ext = extrusions[0];
      if (ext.directionZ < 0) {
        bottomRelZ = placement[2] + ext.localOffsetZ - ext.depthM - storeyZ;
      } else {
        bottomRelZ = placement[2] + ext.localOffsetZ - storeyZ;
      }
    }

    // Only elements positioned above the floor surface (> 5 cm) act as overhead clearance obstacles
    if (bottomRelZ > 0.05) {
      clearances.push({
        entityId: elem.id,
        globalId: getGlobalId(elem),
        name: getEntityName(elem),
        ifcType: elem.type,
        clearHeightM: bottomRelZ,
        source: "placement-elevation",
      });
    }
  }

  // Door headroom clearance
  for (const door of doors) {
    if (door.heightM !== undefined) {
      clearances.push({
        entityId: door.entityId,
        globalId: door.globalId,
        name: door.name,
        ifcType: "IFCDOOR",
        clearHeightM: door.heightM,
        source: "door-height",
      });
    }
  }

  // Space egress graph via shared boundaries
  const boundarySpacesByElem = new Map<number, Set<number>>();
  const boundaryIsExternalByElem = new Map<number, boolean>();
  for (const b of index.spaceBoundaries) {
    if (b.relatedElementId === undefined) continue;
    let sSet = boundarySpacesByElem.get(b.relatedElementId);
    if (!sSet) {
      sSet = new Set<number>();
      boundarySpacesByElem.set(b.relatedElementId, sSet);
    }
    sSet.add(b.spaceId);
    if (b.internalOrExternal.toUpperCase() === "EXTERNAL") {
      boundaryIsExternalByElem.set(b.relatedElementId, true);
    }
  }

  const adj = new Map<number, Set<number>>();
  for (const s of spaces) adj.set(s.id, new Set<number>());

  for (const [elemId, sSet] of boundarySpacesByElem) {
    if (sSet.size < 2) continue;
    const elem = index.entitiesById.get(elemId);
    const elemType = elem?.type.toUpperCase() ?? "";
    const hasDoor = elemType === "IFCDOOR" || (wallToDoors.get(elemId)?.length ?? 0) > 0;
    const isVirtual = index.spaceBoundaries.some(
      (b) => b.relatedElementId === elemId && b.physicalOrVirtual.toUpperCase() === "VIRTUAL",
    );
    if (!hasDoor && !isVirtual) continue;

    const list = Array.from(sSet);
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        adj.get(list[i]!)?.add(list[j]!);
        adj.get(list[j]!)?.add(list[i]!);
      }
    }
  }

  // External door directly bounding a space also marks it as an exit space
  for (const door of doors) {
    if (door.isExternal && door.hostWallId !== undefined) {
      const boundSpaces = boundarySpacesByElem.get(door.hostWallId);
      if (boundSpaces) {
        for (const sid of boundSpaces) spaceExitFlag.set(sid, true);
      }
    }
  }

  // Group spaces by storey to determine egress context & shortest paths
  const spacesByStorey = new Map<number | "none", IfcEntityRecord[]>();
  for (const s of spaces) {
    const key = spaceToStorey.get(s.id) ?? "none";
    let list = spacesByStorey.get(key);
    if (!list) {
      list = [];
      spacesByStorey.set(key, list);
    }
    list.push(s);
  }

  const spaceEgress: SpaceEgressFact[] = [];
  for (const [, storeySpaces] of spacesByStorey) {
    const exitIds = new Set<number>();
    for (const s of storeySpaces) {
      if (spaceExitFlag.get(s.id)) exitIds.add(s.id);
    }
    if (exitIds.size === 0) {
      for (const s of storeySpaces) {
        const longName = getStringArg(s.args[7]);
        if (isCorridorName(getEntityName(s), longName)) {
          exitIds.add(s.id);
        }
      }
    }

    const hasContext = exitIds.size > 0 && storeySpaces.length > 1;
    const distMap = new Map<number, { hops: number; distM: number }>();
    const queue: number[] = [];
    for (const eid of exitIds) {
      distMap.set(eid, { hops: 0, distM: 0 });
      queue.push(eid);
    }

    // Shortest path BFS / Dijkstra over Euclidean centroid distances
    while (queue.length > 0) {
      const cur = queue.shift()!;
      const curInfo = distMap.get(cur)!;
      const cPos = spaceCentroids.get(cur) ?? [0, 0, 0];
      for (const nbr of adj.get(cur) ?? []) {
        const nPos = spaceCentroids.get(nbr) ?? [0, 0, 0];
        const seg = Math.hypot(nPos[0] - cPos[0], nPos[1] - cPos[1], nPos[2] - cPos[2]);
        const nextDist = curInfo.distM + seg;
        const nextHops = curInfo.hops + 1;
        const prev = distMap.get(nbr);
        if (!prev || nextDist < prev.distM) {
          distMap.set(nbr, { hops: nextHops, distM: nextDist });
          queue.push(nbr);
        }
      }
    }

    for (const s of storeySpaces) {
      const info = distMap.get(s.id);
      spaceEgress.push({
        entityId: s.id,
        globalId: getGlobalId(s),
        name: getEntityName(s),
        storeyId: spaceToStorey.get(s.id),
        isExitRoute: exitIds.has(s.id),
        reachableToExit: info !== undefined,
        hopDistance: info?.hops ?? -1,
        travelDistanceM: info?.distM ?? Infinity,
        hasEgressContext: hasContext,
      });
    }
  }

  // Fire compartment boundaries between differing FireCompartment spaces
  const fireBoundaries: FireCompartmentBoundaryFact[] = [];
  const spaceNameMap = new Map<number, string>();
  for (const s of spaces) spaceNameMap.set(s.id, getEntityName(s));

  for (const [elemId, sSet] of boundarySpacesByElem) {
    if (sSet.size < 2) continue;
    const elem = index.entitiesById.get(elemId);
    if (!elem) continue;
    const sIds = Array.from(sSet);
    const fireRatingRaw = getStringProperty(index, elemId, "FireRating");
    const fireRatingHours = parseFireRatingHours(fireRatingRaw);
    const doorIds = wallToDoors.get(elemId) ?? [];

    for (let i = 0; i < sIds.length; i++) {
      for (let j = i + 1; j < sIds.length; j++) {
        const sA = sIds[i]!;
        const sB = sIds[j]!;
        const compA = spaceCompartments.get(sA);
        const compB = spaceCompartments.get(sB);
        if (compA !== undefined && compB !== undefined && compA !== compB) {
          fireBoundaries.push({
            elementId: elemId,
            elementGlobalId: getGlobalId(elem),
            elementName: getEntityName(elem),
            elementType: elem.type,
            spaceAId: sA,
            spaceAName: spaceNameMap.get(sA) ?? `Space_${sA}`,
            compartmentA: compA,
            spaceBId: sB,
            spaceBName: spaceNameMap.get(sB) ?? `Space_${sB}`,
            compartmentB: compB,
            fireRatingHours,
            fireRatingRaw,
            doorIds,
          });
        }
      }
    }
  }

  // Envelope: External Walls & External Windows
  const externalWalls: EnvelopeWallFact[] = [];
  const externalWallIdSet = new Set<number>();

  for (const wall of getEntitiesOfTypes(index, "IFCWALL", "IFCWALLSTANDARDCASE", "IFCCURTAINWALL")) {
    const isExtProp = getBooleanProperty(index, wall.id, "IsExternal");
    const isExtBoundary = boundaryIsExternalByElem.get(wall.id) ?? false;
    const isExternal = isExtProp !== undefined ? isExtProp : isExtBoundary;
    if (!isExternal) continue;

    const sideAreaQty = getQuantity(index, wall.id, "GrossSideArea", "NetSideArea", "GrossArea", "Area");
    let areaM2 = sideAreaQty !== undefined ? sideAreaQty.value * areaScale : undefined;
    if (areaM2 === undefined) {
      const extrusions = extractExtrusions(index, wall);
      if (extrusions[0] && extrusions[0].xDimM !== undefined && extrusions[0].yDimM !== undefined) {
        const wallLen = Math.max(extrusions[0].xDimM, extrusions[0].yDimM);
        areaM2 = wallLen * extrusions[0].depthM;
      }
    }
    if (areaM2 === undefined || areaM2 <= 0) continue;

    const uValue = getNumericProperty(index, wall.id, "ThermalTransmittance", "UValue");
    externalWallIdSet.add(wall.id);
    externalWalls.push({
      entityId: wall.id,
      globalId: getGlobalId(wall),
      name: getEntityName(wall),
      areaM2,
      uValue,
      isExternal: true,
    });
  }

  const externalWindows: EnvelopeWindowFact[] = [];
  for (const win of getEntitiesOfTypes(index, "IFCWINDOW", "IFCWINDOWSTANDARDCASE")) {
    const hostWallId = elemToHostWall.get(win.id);
    const isExtProp = getBooleanProperty(index, win.id, "IsExternal");
    const isExtBoundary = boundaryIsExternalByElem.get(win.id) ?? false;
    const isExtHost = hostWallId !== undefined && externalWallIdSet.has(hostWallId);
    const isExternal = isExtProp !== undefined ? isExtProp : isExtBoundary || isExtHost;
    if (!isExternal) continue;

    const areaQty = getQuantity(index, win.id, "Area", "GrossArea");
    const overallH = getNumberArg(win.args[8]);
    const overallW = getNumberArg(win.args[9]);
    let areaM2 =
      areaQty !== undefined
        ? areaQty.value * areaScale
        : overallH !== undefined && overallW !== undefined
          ? overallH * lenScale * (overallW * lenScale)
          : undefined;
    if (areaM2 === undefined) {
      const extrusions = extractExtrusions(index, win);
      if (extrusions[0] && extrusions[0].xDimM !== undefined) {
        areaM2 = extrusions[0].xDimM * extrusions[0].depthM;
      }
    }
    if (areaM2 === undefined || areaM2 <= 0) continue;

    const uValue = getNumericProperty(index, win.id, "ThermalTransmittance", "UValue");
    externalWindows.push({
      entityId: win.id,
      globalId: getGlobalId(win),
      name: getEntityName(win),
      areaM2,
      uValue,
      isExternal: true,
      hostWallId,
    });
  }

  const totalExternalWallAreaM2 = externalWalls.reduce((acc, w) => acc + w.areaM2, 0);
  const totalExternalWindowAreaM2 = externalWindows.reduce((acc, w) => acc + w.areaM2, 0);

  return {
    schema: index.schema,
    doors,
    corridors,
    spaceEgress,
    fireBoundaries,
    externalWalls,
    externalWindows,
    totalExternalWallAreaM2,
    totalExternalWindowAreaM2,
    clearances,
  };
}

// ---------------------------------------------------------------------------
// SMT-LIB 2 Emission
// ---------------------------------------------------------------------------

/** Formats a finite JS number as an SMT-LIB 2 real literal without scientific notation. */
function formatSmtReal(value: number): string {
  if (!Number.isFinite(value)) return "999999.0";
  const rounded = Math.round(value * 1_000_000) / 1_000_000;
  if (rounded < 0) {
    return `(- ${formatSmtReal(-rounded)})`;
  }
  const s = rounded.toString();
  if (s.includes("e") || s.includes("E")) {
    return rounded.toFixed(6);
  }
  return s.includes(".") ? s : `${s}.0`;
}

function emitPackScript(
  comment: string,
  declarations: string[],
  factAssertions: string[],
  safetyClauses: string[],
  observedSymbols: string[],
): string {
  const lines: string[] = [`(set-logic QF_LRA)`, `; ${comment}`, ...declarations, ...factAssertions];

  if (safetyClauses.length === 0) {
    lines.push(`; No applicable constraints in model -> vacuously compliant`);
    lines.push(`(assert (not true))`);
    lines.push(`(check-sat)`);
  } else {
    const conj = safetyClauses.length === 1 ? safetyClauses[0]! : `(and ${safetyClauses.join(" ")})`;
    lines.push(`; Negation of building-code safety invariant (sat = counterexample, unsat = compliant)`);
    lines.push(`(assert (not ${conj}))`);
    lines.push(`(check-sat)`);
    if (observedSymbols.length > 0) {
      lines.push(`(get-value (${observedSymbols.join(" ")}))`);
    }
  }
  return lines.join("\n");
}

/**
 * Generates a valid `QF_LRA` SMT-LIB 2 verification script for a given building-code rule pack.
 * The script asserts extracted IFC facts and the negation of the safety property, so
 * `sat` yields a counterexample witness and `unsat` formally proves compliance.
 */
export function emitSmtLibForRulePack(
  facts: IfcCodeVerificationFacts,
  pack: CodeRulePack,
  thresholds?: CodeThresholds,
): string {
  const t = resolveCodeThresholds(thresholds);
  const decls: string[] = [];
  const factsAssert: string[] = [];
  const safety: string[] = [];
  const symbols: string[] = [];

  if (pack === "egress") {
    for (const door of facts.doors) {
      const sym = `door_${door.entityId}_width`;
      decls.push(`(declare-const ${sym} Real)`);
      factsAssert.push(`(assert (= ${sym} ${formatSmtReal(door.widthM)}))`);
      safety.push(`(>= ${sym} ${formatSmtReal(t.minDoorWidthM)})`);
      symbols.push(sym);
    }
    for (const cor of facts.corridors) {
      const sym = `corridor_${cor.entityId}_width`;
      decls.push(`(declare-const ${sym} Real)`);
      factsAssert.push(`(assert (= ${sym} ${formatSmtReal(cor.widthM)}))`);
      safety.push(`(>= ${sym} ${formatSmtReal(t.minCorridorWidthM)})`);
      symbols.push(sym);
    }
    for (const sp of facts.spaceEgress) {
      if (!sp.hasEgressContext) continue;
      const reachSym = `space_${sp.entityId}_reachable`;
      const distSym = `space_${sp.entityId}_egress_dist`;
      decls.push(`(declare-const ${reachSym} Bool)`);
      decls.push(`(declare-const ${distSym} Real)`);
      factsAssert.push(`(assert (= ${reachSym} ${sp.reachableToExit ? "true" : "false"}))`);
      factsAssert.push(
        `(assert (= ${distSym} ${formatSmtReal(sp.reachableToExit ? sp.travelDistanceM : t.maxEgressDistanceM + 100)}))`,
      );
      safety.push(reachSym);
      safety.push(`(<= ${distSym} ${formatSmtReal(t.maxEgressDistanceM)})`);
      symbols.push(reachSym, distSym);
    }
    return emitPackScript(
      `IFC Egress Rule Pack (minDoor=${t.minDoorWidthM}m, minCorridor=${t.minCorridorWidthM}m, maxDist=${t.maxEgressDistanceM}m)`,
      decls,
      factsAssert,
      safety,
      symbols,
    );
  }

  if (pack === "fire") {
    for (const fb of facts.fireBoundaries) {
      const sym = `fire_elem_${fb.elementId}_${fb.spaceAId}_${fb.spaceBId}_hr`;
      decls.push(`(declare-const ${sym} Real)`);
      factsAssert.push(`(assert (= ${sym} ${formatSmtReal(fb.fireRatingHours)}))`);
      safety.push(`(>= ${sym} ${formatSmtReal(t.minFireRatingHours)})`);
      symbols.push(sym);

      for (const doorId of fb.doorIds) {
        const door = facts.doors.find((d) => d.entityId === doorId);
        if (door) {
          const dSym = `fire_door_${door.entityId}_hr`;
          decls.push(`(declare-const ${dSym} Real)`);
          factsAssert.push(`(assert (= ${dSym} ${formatSmtReal(door.fireRatingHours ?? 0)}))`);
          safety.push(`(>= ${dSym} ${formatSmtReal(t.minFireRatingHours)})`);
          symbols.push(dSym);
        }
      }
    }
    return emitPackScript(
      `IFC Fire Compartmentation Rule Pack (minFireRating=${t.minFireRatingHours}hr)`,
      decls,
      factsAssert,
      safety,
      symbols,
    );
  }

  if (pack === "envelope") {
    if (facts.totalExternalWallAreaM2 > 0) {
      decls.push(`(declare-const total_ext_wall_area Real)`);
      decls.push(`(declare-const total_ext_window_area Real)`);
      factsAssert.push(`(assert (= total_ext_wall_area ${formatSmtReal(facts.totalExternalWallAreaM2)}))`);
      factsAssert.push(`(assert (= total_ext_window_area ${formatSmtReal(facts.totalExternalWindowAreaM2)}))`);
      safety.push(`(<= total_ext_window_area (* ${formatSmtReal(t.maxWwr)} total_ext_wall_area))`);
      symbols.push("total_ext_wall_area", "total_ext_window_area");
    }
    for (const win of facts.externalWindows) {
      if (win.uValue === undefined) continue;
      const sym = `window_${win.entityId}_u`;
      decls.push(`(declare-const ${sym} Real)`);
      factsAssert.push(`(assert (= ${sym} ${formatSmtReal(win.uValue)}))`);
      safety.push(`(<= ${sym} ${formatSmtReal(t.maxWindowU)})`);
      symbols.push(sym);
    }
    for (const wall of facts.externalWalls) {
      if (wall.uValue === undefined) continue;
      const sym = `wall_${wall.entityId}_u`;
      decls.push(`(declare-const ${sym} Real)`);
      factsAssert.push(`(assert (= ${sym} ${formatSmtReal(wall.uValue)}))`);
      safety.push(`(<= ${sym} ${formatSmtReal(t.maxWallU)})`);
      symbols.push(sym);
    }
    return emitPackScript(
      `IFC Thermal Envelope Rule Pack (maxWWR=${t.maxWwr}, maxWindowU=${t.maxWindowU}, maxWallU=${t.maxWallU})`,
      decls,
      factsAssert,
      safety,
      symbols,
    );
  }

  // pack === "clearance"
  for (const cl of facts.clearances) {
    const sym = `clear_${cl.entityId}_height`;
    decls.push(`(declare-const ${sym} Real)`);
    factsAssert.push(`(assert (= ${sym} ${formatSmtReal(cl.clearHeightM)}))`);
    safety.push(`(>= ${sym} ${formatSmtReal(t.minClearHeightM)})`);
    symbols.push(sym);
  }
  return emitPackScript(
    `IFC Clear Headroom Rule Pack (minClearHeight=${t.minClearHeightM}m)`,
    decls,
    factsAssert,
    safety,
    symbols,
  );
}
