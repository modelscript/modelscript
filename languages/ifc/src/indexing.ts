// SPDX-License-Identifier: AGPL-3.0-or-later

import type { DslIndexFileContext } from "@modelscript/dsl";
import type { SymbolEntry, SymbolIndex } from "@modelscript/runtime";
import { extractEntitiesFromCst, extractHeaderFromCst } from "./cst-walker.js";
import {
  extractParamList,
  extractParamNumber,
  extractParamRef,
  extractParamString,
  extractPropertyScalar,
} from "./ifc-utils.js";
import { getAllAttributes, isSubtypeOf } from "./schema.js";
import type {
  IfcDocumentIndex,
  IfcEntityRecord,
  IfcGeoreferencingInfo,
  IfcHeaderMetadata,
  IfcMepPortConnection,
  IfcParamValue,
  IfcPropertySet,
  IfcPropertyValue,
  IfcQuantitySet,
  IfcQuantityValue,
  IfcSpaceBoundaryRecord,
  IfcSpatialNode,
  IfcUnitScale,
} from "./types.js";
import { type IfcSyntaxNode, parseIfcCst } from "./wasm-parser.js";

const SI_PREFIX_FACTORS: Record<string, number> = {
  EXA: 1e18,
  PETA: 1e15,
  TERA: 1e12,
  GIGA: 1e9,
  MEGA: 1e6,
  KILO: 1e3,
  HECTO: 1e2,
  DECA: 1e1,
  DECI: 1e-1,
  CENTI: 1e-2,
  MILLI: 1e-3,
  MICRO: 1e-6,
  NANO: 1e-9,
  PICO: 1e-12,
  FEMTO: 1e-15,
  ATTO: 1e-18,
};

const FALLBACK_CONVERSION_FACTORS: Record<string, number> = {
  FOOT: 0.3048,
  FEET: 0.3048,
  FT: 0.3048,
  INCH: 0.0254,
  INCHES: 0.0254,
  IN: 0.0254,
  YARD: 0.9144,
  YARDS: 0.9144,
  YD: 0.9144,
  MILE: 1609.344,
  DEGREE: Math.PI / 180,
  DEGREES: Math.PI / 180,
  DEG: Math.PI / 180,
  GRAD: Math.PI / 200,
  "SQUARE FOOT": 0.3048 * 0.3048,
  SQUARE_FOOT: 0.3048 * 0.3048,
  "SQ FT": 0.3048 * 0.3048,
  "CUBIC FOOT": 0.3048 * 0.3048 * 0.3048,
  CUBIC_FOOT: 0.3048 * 0.3048 * 0.3048,
  "CU FT": 0.3048 * 0.3048 * 0.3048,
};

function resolveUnitFactor(
  unitEnt: IfcEntityRecord | undefined,
  entitiesById: Map<number, IfcEntityRecord>,
  visited = new Set<number>(),
): { unitType?: string | undefined; factor: number } {
  if (!unitEnt || visited.has(unitEnt.id)) return { factor: 1 };
  visited.add(unitEnt.id);

  if (unitEnt.type === "IFCSIUNIT") {
    const unitType = extractParamString(unitEnt.args[1]);
    const prefix = extractParamString(unitEnt.args[2]);
    const name = extractParamString(unitEnt.args[3]);
    const prefixScale = prefix ? (SI_PREFIX_FACTORS[prefix.toUpperCase()] ?? 1) : 1;

    if (unitType === "AREAUNIT" || name === "SQUARE_METRE") {
      return { unitType, factor: prefixScale * prefixScale };
    }
    if (unitType === "VOLUMEUNIT" || name === "CUBIC_METRE") {
      return { unitType, factor: prefixScale * prefixScale * prefixScale };
    }
    return { unitType, factor: prefixScale };
  }

  if (unitEnt.type === "IFCCONVERSIONBASEDUNIT" || unitEnt.type === "IFCCONVERSIONBASEDUNITWITHOFFSET") {
    const unitType = extractParamString(unitEnt.args[1]);
    const unitName = (extractParamString(unitEnt.args[2]) ?? "").toUpperCase();
    const convRef = extractParamRef(unitEnt.args[3]);
    if (convRef !== undefined) {
      const mw = entitiesById.get(convRef);
      if (mw && mw.type === "IFCMEASUREWITHUNIT") {
        const val = extractParamNumber(mw.args[0]);
        const baseRef = extractParamRef(mw.args[1]);
        const baseFactor =
          baseRef !== undefined ? resolveUnitFactor(entitiesById.get(baseRef), entitiesById, visited).factor : 1;
        if (val !== undefined) {
          return { unitType, factor: val * baseFactor };
        }
      }
    }
    const fallback = FALLBACK_CONVERSION_FACTORS[unitName];
    return { unitType, factor: fallback ?? 1 };
  }

  return { factor: 1 };
}

function extractUnits(
  entitiesById: Map<number, IfcEntityRecord>,
  entitiesByType: Map<string, IfcEntityRecord[]>,
): IfcUnitScale {
  const scale: IfcUnitScale = {
    lengthToMeter: 1,
    areaToSqMeter: 1,
    volumeToCubicMeter: 1,
    angleToRadian: 1,
  };

  let unitAssignment: IfcEntityRecord | undefined;
  const projects = entitiesByType.get("IFCPROJECT") ?? [];
  for (const proj of projects) {
    const uaRef = extractParamRef(proj.args[8]);
    if (uaRef !== undefined) {
      unitAssignment = entitiesById.get(uaRef);
      if (unitAssignment) break;
    }
  }
  if (!unitAssignment) {
    unitAssignment = (entitiesByType.get("IFCUNITASSIGNMENT") ?? [])[0];
  }
  if (!unitAssignment) return scale;

  let hasArea = false;
  let hasVolume = false;
  for (const item of extractParamList(unitAssignment.args[0])) {
    const unitId = extractParamRef(item);
    if (unitId === undefined) continue;
    const unitEnt = entitiesById.get(unitId);
    const resolved = resolveUnitFactor(unitEnt, entitiesById);
    if (resolved.unitType === "LENGTHUNIT") {
      scale.lengthToMeter = resolved.factor;
    } else if (resolved.unitType === "AREAUNIT") {
      scale.areaToSqMeter = resolved.factor;
      hasArea = true;
    } else if (resolved.unitType === "VOLUMEUNIT") {
      scale.volumeToCubicMeter = resolved.factor;
      hasVolume = true;
    } else if (resolved.unitType === "PLANEANGLEUNIT") {
      scale.angleToRadian = resolved.factor;
    }
  }

  if (!hasArea && scale.lengthToMeter !== 1) {
    scale.areaToSqMeter = scale.lengthToMeter * scale.lengthToMeter;
  }
  if (!hasVolume && scale.lengthToMeter !== 1) {
    scale.volumeToCubicMeter = scale.lengthToMeter * scale.lengthToMeter * scale.lengthToMeter;
  }
  return scale;
}

function extractGeoreferencing(
  entitiesById: Map<number, IfcEntityRecord>,
  entitiesByType: Map<string, IfcEntityRecord[]>,
): IfcGeoreferencingInfo | undefined {
  const mapConv =
    (entitiesByType.get("IFCMAPCONVERSION") ?? [])[0] ?? (entitiesByType.get("IFCMAPCONVERSIONSCALED") ?? [])[0];
  if (!mapConv) return undefined;

  const eastings = extractParamNumber(mapConv.args[2]);
  const northings = extractParamNumber(mapConv.args[3]);
  const orthogonalHeight = extractParamNumber(mapConv.args[4]);
  if (eastings === undefined || northings === undefined || orthogonalHeight === undefined) {
    return undefined;
  }

  const xAxisAbscissa = extractParamNumber(mapConv.args[5]);
  const xAxisOrdinate = extractParamNumber(mapConv.args[6]);
  const scale = extractParamNumber(mapConv.args[7]) ?? 1;
  const scaleZ = mapConv.type === "IFCMAPCONVERSIONSCALED" ? extractParamNumber(mapConv.args[10]) : undefined;

  const targetRef = extractParamRef(mapConv.args[1]);
  const targetCrs =
    targetRef !== undefined ? entitiesById.get(targetRef) : (entitiesByType.get("IFCPROJECTEDCRS") ?? [])[0];

  const crsName = targetCrs ? extractParamString(targetCrs.args[0]) : undefined;
  const crsDescription = targetCrs ? extractParamString(targetCrs.args[1]) : undefined;
  const geodeticDatum = targetCrs ? extractParamString(targetCrs.args[2]) : undefined;
  const verticalDatum = targetCrs ? extractParamString(targetCrs.args[3]) : undefined;
  const mapProjection = targetCrs ? extractParamString(targetCrs.args[4]) : undefined;
  const mapZone = targetCrs ? extractParamString(targetCrs.args[5]) : undefined;
  const mapUnitRef = targetCrs ? extractParamRef(targetCrs.args[6]) : undefined;
  const mapUnitToMeter =
    mapUnitRef !== undefined ? resolveUnitFactor(entitiesById.get(mapUnitRef), entitiesById).factor : 1;

  return {
    ...(crsName !== undefined ? { crsName } : {}),
    ...(crsDescription !== undefined ? { crsDescription } : {}),
    ...(geodeticDatum !== undefined ? { geodeticDatum } : {}),
    ...(verticalDatum !== undefined ? { verticalDatum } : {}),
    ...(mapProjection !== undefined ? { mapProjection } : {}),
    ...(mapZone !== undefined ? { mapZone } : {}),
    mapUnitToMeter,
    eastings,
    northings,
    orthogonalHeight,
    ...(xAxisAbscissa !== undefined ? { xAxisAbscissa } : {}),
    ...(xAxisOrdinate !== undefined ? { xAxisOrdinate } : {}),
    scale,
    ...(scaleZ !== undefined ? { scaleZ } : {}),
  };
}

function resolveMapTrig(geo: IfcGeoreferencingInfo): { cos: number; sin: number } {
  const ax = geo.xAxisAbscissa;
  const ay = geo.xAxisOrdinate;
  if (ax === undefined && ay === undefined) return { cos: 1, sin: 0 };
  const ux = ax ?? 0;
  const uy = ay ?? 0;
  const norm = Math.hypot(ux, uy);
  if (norm <= 1e-12) return { cos: 1, sin: 0 };
  return { cos: ux / norm, sin: uy / norm };
}

/**
 * Converts a local engineering 3D point `[xM, yM, zM]` (in metres) to projected CRS
 * `[Eastings, Northings, OrthogonalHeight]` coordinates using `IFCMAPCONVERSION` / `IFCPROJECTEDCRS`.
 */
export function localToMapCoordinates(
  index: Pick<IfcDocumentIndex, "georeferencing">,
  pointM: readonly [number, number, number],
): [number, number, number] {
  const geo = index.georeferencing;
  if (!geo) return [pointM[0], pointM[1], pointM[2]];
  const { cos, sin } = resolveMapTrig(geo);
  const unitInv = 1 / (geo.mapUnitToMeter || 1);
  const sxy = geo.scale * unitInv;
  const sz = (geo.scaleZ ?? 1) * unitInv;
  const [x, y, z] = pointM;
  return [
    geo.eastings + sxy * (x * cos - y * sin),
    geo.northings + sxy * (x * sin + y * cos),
    geo.orthogonalHeight + sz * z,
  ];
}

/**
 * Inverse of `localToMapCoordinates`: converts projected CRS `[Eastings, Northings, OrthogonalHeight]`
 * back to local engineering coordinates `[xM, yM, zM]` in metres.
 */
export function mapToLocalCoordinates(
  index: Pick<IfcDocumentIndex, "georeferencing">,
  mapPoint: readonly [number, number, number],
): [number, number, number] {
  const geo = index.georeferencing;
  if (!geo) return [mapPoint[0], mapPoint[1], mapPoint[2]];
  const { cos, sin } = resolveMapTrig(geo);
  const unitInv = 1 / (geo.mapUnitToMeter || 1);
  const sxy = geo.scale * unitInv || 1;
  const sz = (geo.scaleZ ?? 1) * unitInv || 1;
  const de = (mapPoint[0] - geo.eastings) / sxy;
  const dn = (mapPoint[1] - geo.northings) / sxy;
  const dh = (mapPoint[2] - geo.orthogonalHeight) / sz;
  return [de * cos + dn * sin, -de * sin + dn * cos, dh];
}

function extractEntityElevationM(ent: IfcEntityRecord, lengthToMeter: number): number | undefined {
  let raw: number | undefined;
  if (ent.type === "IFCBUILDINGSTOREY") {
    raw = extractParamNumber(ent.args[9]);
  } else if (ent.type === "IFCSPACE") {
    raw = extractParamNumber(ent.args[10]);
  } else if (ent.type === "IFCSITE") {
    raw = extractParamNumber(ent.args[11]);
  } else if (ent.type === "IFCBUILDING") {
    raw = extractParamNumber(ent.args[9]);
  }
  return raw !== undefined ? raw * lengthToMeter : undefined;
}

function extractEntityLongName(ent: IfcEntityRecord): string | undefined {
  if (ent.type === "IFCPROJECT" || ent.type === "IFCPROJECTLIBRARY") {
    return extractParamString(ent.args[5]);
  }
  if (isSubtypeOf(ent.type, "IFCSPATIALELEMENT")) {
    return extractParamString(ent.args[7]);
  }
  return undefined;
}

function collectRefsFromParam(val: IfcParamValue | undefined): number[] {
  if (val === undefined || val === null) return [];
  const direct = extractParamRef(val);
  if (direct !== undefined) return [direct];
  const refs: number[] = [];
  for (const item of extractParamList(val)) {
    const id = extractParamRef(item);
    if (id !== undefined) refs.push(id);
  }
  return refs;
}

function extractPropertyFromEntity(ent: IfcEntityRecord): IfcPropertyValue | null {
  const propName = extractParamString(ent.args[0]);
  if (!propName) return null;

  if (ent.type === "IFCPROPERTYSINGLEVALUE") {
    const scalar = extractPropertyScalar(ent.args[2]);
    return {
      name: propName,
      value: scalar.value,
      valueType: scalar.valueType,
      entityId: ent.id,
    };
  }
  if (ent.type === "IFCPROPERTYENUMERATEDVALUE") {
    const enumItems = extractParamList(ent.args[2]);
    if (enumItems.length === 1) {
      const scalar = extractPropertyScalar(enumItems[0]);
      return { name: propName, value: scalar.value, valueType: scalar.valueType, entityId: ent.id };
    }
    const vals = enumItems.map((it) => extractPropertyScalar(it).value).filter((v) => v !== null);
    return {
      name: propName,
      value: vals.length > 0 ? vals.join(", ") : null,
      valueType: "IFCPROPERTYENUMERATEDVALUE",
      entityId: ent.id,
    };
  }
  if (ent.type === "IFCPROPERTYBOUNDEDVALUE") {
    const setPoint = ent.args[5];
    const upper = ent.args[2];
    const lower = ent.args[3];
    if (setPoint !== undefined && setPoint !== null) {
      const scalar = extractPropertyScalar(setPoint);
      return { name: propName, value: scalar.value, valueType: scalar.valueType, entityId: ent.id };
    }
    const uScalar = extractPropertyScalar(upper);
    const lScalar = extractPropertyScalar(lower);
    if (uScalar.value !== null && lScalar.value !== null) {
      return {
        name: propName,
        value: `[${lScalar.value}, ${uScalar.value}]`,
        valueType: uScalar.valueType ?? lScalar.valueType,
        entityId: ent.id,
      };
    }
    const chosen = uScalar.value !== null ? uScalar : lScalar;
    return { name: propName, value: chosen.value, valueType: chosen.valueType, entityId: ent.id };
  }
  if (ent.type === "IFCPROPERTYLISTVALUE") {
    const listItems = extractParamList(ent.args[2]);
    if (listItems.length === 1) {
      const scalar = extractPropertyScalar(listItems[0]);
      return { name: propName, value: scalar.value, valueType: scalar.valueType, entityId: ent.id };
    }
    const vals = listItems.map((it) => extractPropertyScalar(it).value).filter((v) => v !== null);
    return {
      name: propName,
      value: vals.length > 0 ? vals.join(", ") : null,
      valueType: "IFCPROPERTYLISTVALUE",
      entityId: ent.id,
    };
  }
  return null;
}

const QUANTITY_KIND_MAP: Record<string, IfcQuantityValue["kind"]> = {
  IFCQUANTITYLENGTH: "length",
  IFCQUANTITYAREA: "area",
  IFCQUANTITYVOLUME: "volume",
  IFCQUANTITYCOUNT: "count",
  IFCQUANTITYWEIGHT: "weight",
  IFCQUANTITYTIME: "time",
};

function extractQuantityFromEntity(
  ent: IfcEntityRecord,
  entitiesById: Map<number, IfcEntityRecord>,
): IfcQuantityValue | null {
  const kind = QUANTITY_KIND_MAP[ent.type];
  if (!kind) return null;
  const name = extractParamString(ent.args[0]);
  const value = extractParamNumber(ent.args[3]);
  if (!name || value === undefined) return null;

  let unit: string | undefined;
  const unitRef = extractParamRef(ent.args[2]);
  if (unitRef !== undefined) {
    const unitEnt = entitiesById.get(unitRef);
    unit = unitEnt ? (extractParamString(unitEnt.args[3]) ?? extractParamString(unitEnt.args[2])) : undefined;
  }

  return {
    name,
    kind,
    value,
    unit,
    entityId: ent.id,
  };
}

function collectMaterialNames(
  matId: number,
  entitiesById: Map<number, IfcEntityRecord>,
  out: string[],
  visited = new Set<number>(),
): void {
  if (visited.has(matId)) return;
  visited.add(matId);
  const ent = entitiesById.get(matId);
  if (!ent) return;

  if (ent.type === "IFCMATERIAL") {
    const name = extractParamString(ent.args[0]);
    if (name) out.push(name);
    return;
  }
  if (ent.type === "IFCMATERIALLAYERSETUSAGE") {
    const setId = extractParamRef(ent.args[0]);
    if (setId !== undefined) collectMaterialNames(setId, entitiesById, out, visited);
    return;
  }
  if (ent.type === "IFCMATERIALLAYERSET") {
    for (const item of extractParamList(ent.args[0])) {
      const layerId = extractParamRef(item);
      if (layerId !== undefined) collectMaterialNames(layerId, entitiesById, out, visited);
    }
    if (out.length === 0) {
      const setName = extractParamString(ent.args[1]);
      if (setName) out.push(setName);
    }
    return;
  }
  if (ent.type === "IFCMATERIALLAYER") {
    const innerMat = extractParamRef(ent.args[0]);
    if (innerMat !== undefined) collectMaterialNames(innerMat, entitiesById, out, visited);
    const layerName = extractParamString(ent.args[3]);
    if (innerMat === undefined && layerName) out.push(layerName);
    return;
  }
  if (ent.type === "IFCMATERIALPROFILESETUSAGE") {
    const setId = extractParamRef(ent.args[0]);
    if (setId !== undefined) collectMaterialNames(setId, entitiesById, out, visited);
    return;
  }
  if (ent.type === "IFCMATERIALPROFILESET") {
    for (const item of extractParamList(ent.args[2])) {
      const profId = extractParamRef(item);
      if (profId !== undefined) collectMaterialNames(profId, entitiesById, out, visited);
    }
    return;
  }
  if (ent.type === "IFCMATERIALPROFILE") {
    const innerMat = extractParamRef(ent.args[2]);
    if (innerMat !== undefined) collectMaterialNames(innerMat, entitiesById, out, visited);
    return;
  }
  if (ent.type === "IFCMATERIALCONSTITUENTSET") {
    for (const item of extractParamList(ent.args[2])) {
      const cId = extractParamRef(item);
      if (cId !== undefined) collectMaterialNames(cId, entitiesById, out, visited);
    }
    return;
  }
  if (ent.type === "IFCMATERIALCONSTITUENT") {
    const innerMat = extractParamRef(ent.args[2]);
    if (innerMat !== undefined) collectMaterialNames(innerMat, entitiesById, out, visited);
    return;
  }
  if (ent.type === "IFCMATERIALLIST") {
    for (const item of extractParamList(ent.args[0])) {
      const innerMat = extractParamRef(item);
      if (innerMat !== undefined) collectMaterialNames(innerMat, entitiesById, out, visited);
    }
  }
}

function pushMapArray<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  let list = map.get(key);
  if (!list) {
    list = [];
    map.set(key, list);
  }
  list.push(value);
}

/**
 * Indexes an entire ISO 10303-21 IFC SPF document into a structured `IfcDocumentIndex`
 * with spatial hierarchy, property/quantity sets, openings/voids, space boundaries,
 * MEP port networks, materials, classifications, and SI unit scaling.
 */
export function indexIfcDocument(text: string): IfcDocumentIndex {
  if (text.trim().length === 0) {
    return buildIndexFromParts({ descriptions: [], schemas: [] }, []);
  }
  const tree = parseIfcCst(text);
  return tree?.rootNode
    ? indexIfcFromCst(tree.rootNode, text)
    : buildIndexFromParts({ descriptions: [], schemas: [] }, []);
}

/**
 * Indexes an IFC document directly from an already-parsed `@modelscript/dsl` WASM CST root node.
 */
export function indexIfcFromCst(rootNode: IfcSyntaxNode, text: string): IfcDocumentIndex {
  const header = extractHeaderFromCst(rootNode, text);
  const entities = extractEntitiesFromCst(rootNode, text);
  return buildIndexFromParts(header, entities);
}

function buildIndexFromParts(header: IfcHeaderMetadata, entities: IfcEntityRecord[]): IfcDocumentIndex {
  const schema = header.schemas[0] ?? "IFC4";

  const entitiesById = new Map<number, IfcEntityRecord>();
  const entitiesByGuid = new Map<string, IfcEntityRecord[]>();
  const entitiesByType = new Map<string, IfcEntityRecord[]>();

  for (const ent of entities) {
    if (!entitiesById.has(ent.id)) {
      entitiesById.set(ent.id, ent);
    }
    pushMapArray(entitiesByType, ent.type, ent);

    if (isSubtypeOf(ent.type, "IFCROOT")) {
      const guid = extractParamString(ent.args[0]);
      if (guid !== undefined && guid.length > 0) {
        pushMapArray(entitiesByGuid, guid, ent);
      }
    }
  }

  const units = extractUnits(entitiesById, entitiesByType);
  const georeferencing = extractGeoreferencing(entitiesById, entitiesByType);

  // Build aggregation & containment graphs
  const aggregatesChildren = new Map<number, number[]>();
  const aggregatesParent = new Map<number, number>();
  for (const rel of entitiesByType.get("IFCRELAGGREGATES") ?? []) {
    const relatingId = extractParamRef(rel.args[4]);
    if (relatingId === undefined) continue;
    for (const item of extractParamList(rel.args[5])) {
      const childId = extractParamRef(item);
      if (childId === undefined) continue;
      pushMapArray(aggregatesChildren, relatingId, childId);
      if (!aggregatesParent.has(childId)) {
        aggregatesParent.set(childId, relatingId);
      }
    }
  }

  const containedByStructure = new Map<number, number[]>();
  const containedInStoreyByElementId = new Map<number, number>();

  const findEnclosingStoreyId = (structureId: number): number | undefined => {
    let cur: number | undefined = structureId;
    const seen = new Set<number>();
    while (cur !== undefined && !seen.has(cur)) {
      seen.add(cur);
      const ent = entitiesById.get(cur);
      if (ent && ent.type === "IFCBUILDINGSTOREY") return cur;
      cur = aggregatesParent.get(cur);
    }
    return undefined;
  };

  for (const rel of entitiesByType.get("IFCRELCONTAINEDINSPATIALSTRUCTURE") ?? []) {
    const structureId = extractParamRef(rel.args[5]);
    if (structureId === undefined) continue;
    const storeyId = findEnclosingStoreyId(structureId);
    for (const item of extractParamList(rel.args[4])) {
      const elemId = extractParamRef(item);
      if (elemId === undefined) continue;
      pushMapArray(containedByStructure, structureId, elemId);
      if (storeyId !== undefined && !containedInStoreyByElementId.has(elemId)) {
        containedInStoreyByElementId.set(elemId, storeyId);
      }
    }
  }

  const isSpatialTreeCandidate = (ent: IfcEntityRecord): boolean =>
    ent.type === "IFCPROJECT" || ent.type === "IFCPROJECTLIBRARY" || isSubtypeOf(ent.type, "IFCSPATIALELEMENT");

  const buildSpatialNode = (id: number, branchVisited: Set<number>): IfcSpatialNode | null => {
    if (branchVisited.has(id)) return null;
    const ent = entitiesById.get(id);
    if (!ent || !isSpatialTreeCandidate(ent)) return null;
    branchVisited.add(id);

    const children: IfcSpatialNode[] = [];
    for (const childId of aggregatesChildren.get(id) ?? []) {
      const childNode = buildSpatialNode(childId, branchVisited);
      if (childNode) children.push(childNode);
    }

    return {
      id: ent.id,
      globalId: extractParamString(ent.args[0]),
      ifcType: ent.type,
      name: extractParamString(ent.args[2]) ?? ent.rawId,
      longName: extractEntityLongName(ent),
      elevationM: extractEntityElevationM(ent, units.lengthToMeter),
      children,
      containedElementIds: containedByStructure.get(id) ?? [],
    };
  };

  const spatialTree: IfcSpatialNode[] = [];
  const projectRoots = entitiesByType.get("IFCPROJECT") ?? [];
  if (projectRoots.length > 0) {
    for (const proj of projectRoots) {
      const node = buildSpatialNode(proj.id, new Set<number>());
      if (node) spatialTree.push(node);
    }
  } else {
    for (const ent of entities) {
      if (isSpatialTreeCandidate(ent) && !aggregatesParent.has(ent.id)) {
        const node = buildSpatialNode(ent.id, new Set<number>());
        if (node) spatialTree.push(node);
      }
    }
  }

  // Property sets & quantity sets
  const propertySetsByElementId = new Map<number, IfcPropertySet[]>();
  const quantitiesByElementId = new Map<number, IfcQuantitySet[]>();
  const psetCache = new Map<number, IfcPropertySet>();
  const qtoCache = new Map<number, IfcQuantitySet>();

  const getOrBuildPset = (psetEnt: IfcEntityRecord): IfcPropertySet => {
    const cached = psetCache.get(psetEnt.id);
    if (cached) return cached;
    const properties: Record<string, IfcPropertyValue> = {};
    for (const propItem of extractParamList(psetEnt.args[4])) {
      const propId = extractParamRef(propItem);
      if (propId === undefined) continue;
      const propEnt = entitiesById.get(propId);
      if (!propEnt) continue;
      const parsedProp = extractPropertyFromEntity(propEnt);
      if (parsedProp) {
        properties[parsedProp.name] = parsedProp;
      }
    }
    const result: IfcPropertySet = {
      id: psetEnt.id,
      globalId: extractParamString(psetEnt.args[0]),
      name: extractParamString(psetEnt.args[2]) ?? psetEnt.rawId,
      properties,
    };
    psetCache.set(psetEnt.id, result);
    return result;
  };

  const getOrBuildQto = (qtoEnt: IfcEntityRecord): IfcQuantitySet => {
    const cached = qtoCache.get(qtoEnt.id);
    if (cached) return cached;
    const quantities: Record<string, IfcQuantityValue> = {};
    for (const qItem of extractParamList(qtoEnt.args[5])) {
      const qId = extractParamRef(qItem);
      if (qId === undefined) continue;
      const qEnt = entitiesById.get(qId);
      if (!qEnt) continue;
      const parsedQ = extractQuantityFromEntity(qEnt, entitiesById);
      if (parsedQ) {
        quantities[parsedQ.name] = parsedQ;
      }
    }
    const result: IfcQuantitySet = {
      id: qtoEnt.id,
      globalId: extractParamString(qtoEnt.args[0]),
      name: extractParamString(qtoEnt.args[2]) ?? qtoEnt.rawId,
      quantities,
    };
    qtoCache.set(qtoEnt.id, result);
    return result;
  };

  for (const rel of entitiesByType.get("IFCRELDEFINESBYPROPERTIES") ?? []) {
    const targetIds = collectRefsFromParam(rel.args[4]);
    const propDefIds = collectRefsFromParam(rel.args[5]);
    for (const propDefId of propDefIds) {
      const defEnt = entitiesById.get(propDefId);
      if (!defEnt) continue;
      if (defEnt.type === "IFCPROPERTYSET") {
        const pset = getOrBuildPset(defEnt);
        for (const elemId of targetIds) {
          pushMapArray(propertySetsByElementId, elemId, pset);
        }
      } else if (defEnt.type === "IFCELEMENTQUANTITY") {
        const qto = getOrBuildQto(defEnt);
        for (const elemId of targetIds) {
          pushMapArray(quantitiesByElementId, elemId, qto);
        }
      }
    }
  }

  // Type-level inheritance via IFCRELDEFINESBYTYPE (Psets, Qtos, PredefinedType, and materials)
  const typeByElementId = new Map<number, number>();
  for (const rel of entitiesByType.get("IFCRELDEFINESBYTYPE") ?? []) {
    const relatingTypeId = extractParamRef(rel.args[5]);
    if (relatingTypeId === undefined) continue;
    const typeEnt = entitiesById.get(relatingTypeId);
    const typePsetRefs = typeEnt ? collectRefsFromParam(typeEnt.args[5]) : [];

    for (const elemId of collectRefsFromParam(rel.args[4])) {
      if (!typeByElementId.has(elemId)) {
        typeByElementId.set(elemId, relatingTypeId);
      }
      for (const defId of typePsetRefs) {
        const defEnt = entitiesById.get(defId);
        if (!defEnt) continue;
        if (defEnt.type === "IFCPROPERTYSET") {
          const typePset = getOrBuildPset(defEnt);
          const existingList = propertySetsByElementId.get(elemId);
          const existingIdx = existingList?.findIndex((p) => p.name === typePset.name) ?? -1;
          if (existingList && existingIdx >= 0) {
            const occPset = existingList[existingIdx]!;
            existingList[existingIdx] = {
              ...occPset,
              properties: { ...typePset.properties, ...occPset.properties },
            };
          } else {
            pushMapArray(propertySetsByElementId, elemId, typePset);
          }
        } else if (defEnt.type === "IFCELEMENTQUANTITY") {
          const typeQto = getOrBuildQto(defEnt);
          const existingList = quantitiesByElementId.get(elemId);
          const existingIdx = existingList?.findIndex((q) => q.name === typeQto.name) ?? -1;
          if (existingList && existingIdx >= 0) {
            const occQto = existingList[existingIdx]!;
            existingList[existingIdx] = {
              ...occQto,
              quantities: { ...typeQto.quantities, ...occQto.quantities },
            };
          } else {
            pushMapArray(quantitiesByElementId, elemId, typeQto);
          }
        }
      }
    }
  }

  // Voids and fills
  const voidsByElementId = new Map<number, number[]>();
  const voidToHost = new Map<number, number>();
  for (const rel of entitiesByType.get("IFCRELVOIDSELEMENT") ?? []) {
    const hostId = extractParamRef(rel.args[4]);
    const openingId = extractParamRef(rel.args[5]);
    if (hostId !== undefined && openingId !== undefined) {
      pushMapArray(voidsByElementId, hostId, openingId);
      voidToHost.set(openingId, hostId);
    }
  }

  const fillsByOpeningId = new Map<number, number[]>();
  for (const rel of entitiesByType.get("IFCRELFILLSELEMENT") ?? []) {
    const openingId = extractParamRef(rel.args[4]);
    const fillingId = extractParamRef(rel.args[5]);
    if (openingId !== undefined && fillingId !== undefined) {
      pushMapArray(fillsByOpeningId, openingId, fillingId);
      if (!containedInStoreyByElementId.has(fillingId)) {
        const hostId = voidToHost.get(openingId);
        const hostStorey = hostId !== undefined ? containedInStoreyByElementId.get(hostId) : undefined;
        if (hostStorey !== undefined) {
          containedInStoreyByElementId.set(fillingId, hostStorey);
        }
      }
    }
  }

  // Space boundaries
  const spaceBoundaries: IfcSpaceBoundaryRecord[] = [];
  for (const sbType of ["IFCRELSPACEBOUNDARY", "IFCRELSPACEBOUNDARY1STLEVEL", "IFCRELSPACEBOUNDARY2NDLEVEL"]) {
    for (const rel of entitiesByType.get(sbType) ?? []) {
      const spaceId = extractParamRef(rel.args[4]);
      if (spaceId === undefined) continue;
      const relatedElementId = extractParamRef(rel.args[5]);
      const physicalOrVirtual = extractParamString(rel.args[7]) ?? "NOTDEFINED";
      const internalOrExternal = extractParamString(rel.args[8]) ?? "NOTDEFINED";
      spaceBoundaries.push({
        id: rel.id,
        spaceId,
        relatedElementId,
        physicalOrVirtual,
        internalOrExternal,
      });
    }
  }

  // Systems / Groups
  const systemsByElementId = new Map<number, number[]>();
  for (const rel of entitiesByType.get("IFCRELASSIGNSTOGROUP") ?? []) {
    const groupId = extractParamRef(rel.args[6]);
    if (groupId === undefined) continue;
    for (const item of extractParamList(rel.args[4])) {
      const objId = extractParamRef(item);
      if (objId !== undefined) {
        pushMapArray(systemsByElementId, objId, groupId);
      }
    }
  }

  // MEP port-to-element and port-to-port connections
  const portToElement = new Map<number, number>();
  for (const rel of entitiesByType.get("IFCRELCONNECTSPORTTOELEMENT") ?? []) {
    const portId = extractParamRef(rel.args[4]);
    const elemId = extractParamRef(rel.args[5]);
    if (portId !== undefined && elemId !== undefined) {
      portToElement.set(portId, elemId);
    }
  }
  for (const rel of entitiesByType.get("IFCRELNESTS") ?? []) {
    const ownerId = extractParamRef(rel.args[4]);
    if (ownerId === undefined) continue;
    for (const item of extractParamList(rel.args[5])) {
      const childId = extractParamRef(item);
      if (childId === undefined) continue;
      const childEnt = entitiesById.get(childId);
      if (childEnt && isSubtypeOf(childEnt.type, "IFCPORT") && !portToElement.has(childId)) {
        portToElement.set(childId, ownerId);
      }
    }
  }

  const portConnections: IfcMepPortConnection[] = [];
  for (const rel of entitiesByType.get("IFCRELCONNECTSPORTS") ?? []) {
    const relatingPortId = extractParamRef(rel.args[4]);
    const relatedPortId = extractParamRef(rel.args[5]);
    if (relatingPortId === undefined || relatedPortId === undefined) continue;

    const relatingElementId = portToElement.get(relatingPortId);
    const relatedElementId = portToElement.get(relatedPortId);
    const relatingPortEnt = entitiesById.get(relatingPortId);
    const relatedPortEnt = entitiesById.get(relatedPortId);
    const flowDirection =
      (relatingPortEnt ? extractParamString(relatingPortEnt.args[7]) : undefined) ??
      (relatedPortEnt ? extractParamString(relatedPortEnt.args[7]) : undefined);
    const systemId =
      (relatingElementId !== undefined ? systemsByElementId.get(relatingElementId)?.[0] : undefined) ??
      (relatedElementId !== undefined ? systemsByElementId.get(relatedElementId)?.[0] : undefined);

    portConnections.push({
      relId: rel.id,
      relatingPortId,
      relatedPortId,
      relatingElementId,
      relatedElementId,
      flowDirection,
      systemId,
    });
  }

  // Materials (including inheritance from RelatingType via IFCRELDEFINESBYTYPE)
  const materialsByElementId = new Map<number, string[]>();
  for (const rel of entitiesByType.get("IFCRELASSOCIATESMATERIAL") ?? []) {
    const matRef = extractParamRef(rel.args[5]);
    if (matRef === undefined) continue;
    const rawNames: string[] = [];
    collectMaterialNames(matRef, entitiesById, rawNames);
    const uniqueNames = Array.from(new Set(rawNames));
    if (uniqueNames.length === 0) continue;
    for (const objId of collectRefsFromParam(rel.args[4])) {
      const existing = materialsByElementId.get(objId) ?? [];
      for (const n of uniqueNames) {
        if (!existing.includes(n)) existing.push(n);
      }
      materialsByElementId.set(objId, existing);
    }
  }
  for (const [elemId, typeId] of typeByElementId) {
    const typeMats = materialsByElementId.get(typeId);
    if (!typeMats || typeMats.length === 0) continue;
    const existing = materialsByElementId.get(elemId) ?? [];
    for (const n of typeMats) {
      if (!existing.includes(n)) existing.push(n);
    }
    materialsByElementId.set(elemId, existing);
  }

  // Effective PredefinedType resolution (occurrence overrides RelatingType)
  const extractOwnPredefinedType = (ent: IfcEntityRecord): string | undefined => {
    const attrs = getAllAttributes(ent.type);
    const ptIdx = attrs.findIndex((attr) => attr.name === "PredefinedType");
    if (ptIdx >= 0) {
      const val = ent.args[ptIdx];
      if (val && val.kind === "enum") return val.value;
    }
    const last = ent.args[ent.args.length - 1];
    if (last && last.kind === "enum" && isSubtypeOf(ent.type, "IFCTYPEOBJECT")) {
      return last.value;
    }
    return undefined;
  };

  const predefinedTypeByElementId = new Map<number, string>();
  for (const ent of entities) {
    const ownPt = extractOwnPredefinedType(ent);
    if (ownPt && ownPt !== "NOTDEFINED") {
      predefinedTypeByElementId.set(ent.id, ownPt);
    } else {
      const typeId = typeByElementId.get(ent.id);
      const typeEnt = typeId !== undefined ? entitiesById.get(typeId) : undefined;
      const typePt = typeEnt ? extractOwnPredefinedType(typeEnt) : undefined;
      if (typePt && typePt !== "NOTDEFINED") {
        predefinedTypeByElementId.set(ent.id, typePt);
      } else if (ownPt) {
        predefinedTypeByElementId.set(ent.id, ownPt);
      }
    }
  }

  // Classifications
  const classificationsByElementId = new Map<
    number,
    Array<{ system?: string; itemReference: string; name?: string }>
  >();
  const resolveClassificationSystem = (ent: IfcEntityRecord, visited = new Set<number>()): string | undefined => {
    if (visited.has(ent.id)) return undefined;
    visited.add(ent.id);
    if (ent.type === "IFCCLASSIFICATION") {
      return extractParamString(ent.args[3]) ?? extractParamString(ent.args[0]);
    }
    if (ent.type === "IFCCLASSIFICATIONREFERENCE") {
      const srcRef = extractParamRef(ent.args[3]);
      if (srcRef !== undefined) {
        const srcEnt = entitiesById.get(srcRef);
        if (srcEnt) return resolveClassificationSystem(srcEnt, visited);
      }
    }
    return undefined;
  };

  for (const rel of entitiesByType.get("IFCRELASSOCIATESCLASSIFICATION") ?? []) {
    const classRef = extractParamRef(rel.args[5]);
    if (classRef === undefined) continue;
    const classEnt = entitiesById.get(classRef);
    if (!classEnt) continue;

    let entry: { system?: string; itemReference: string; name?: string } | undefined;
    if (classEnt.type === "IFCCLASSIFICATIONREFERENCE") {
      const itemReference = extractParamString(classEnt.args[1]) ?? extractParamString(classEnt.args[2]) ?? "";
      const name = extractParamString(classEnt.args[2]);
      const system = resolveClassificationSystem(classEnt);
      if (itemReference || name) {
        entry = {
          ...(system !== undefined ? { system } : {}),
          itemReference: itemReference || name || "",
          ...(name !== undefined ? { name } : {}),
        };
      }
    } else if (classEnt.type === "IFCCLASSIFICATION") {
      const name = extractParamString(classEnt.args[3]);
      if (name) entry = { system: name, itemReference: name, name };
    }
    if (!entry) continue;

    for (const objId of collectRefsFromParam(rel.args[4])) {
      pushMapArray(classificationsByElementId, objId, entry);
    }
  }

  return {
    schema,
    header,
    entities,
    entitiesById,
    entitiesByGuid,
    entitiesByType,
    spatialTree,
    containedInStoreyByElementId,
    propertySetsByElementId,
    quantitiesByElementId,
    voidsByElementId,
    fillsByOpeningId,
    spaceBoundaries,
    portConnections,
    systemsByElementId,
    materialsByElementId,
    classificationsByElementId,
    typeByElementId,
    predefinedTypeByElementId,
    units,
    ...(georeferencing !== undefined ? { georeferencing } : {}),
  };
}

function findNameRangeInEntity(
  text: string,
  ent: IfcEntityRecord,
  name: string,
): { startOffset: number; endOffset: number } | undefined {
  const quoted = `'${name}'`;
  const idx = text.indexOf(quoted, ent.startOffset);
  if (idx !== -1 && idx + quoted.length <= ent.endOffset) {
    return { startOffset: idx + 1, endOffset: idx + 1 + name.length };
  }
  return undefined;
}

/**
 * Synchronous IFC file indexing hook registered on `ifcLanguage.indexing.indexFile`.
 * Stores the full `IfcDocumentIndex` on the workspace via `ctx.setParsedModel` and
 * emits `SymbolEntry` symbols for spatial nodes, building/MEP elements, property sets, and `#id` entities.
 */
export function indexIfcFileSync(ctx: DslIndexFileContext): SymbolEntry[] {
  const cstRoot = (ctx.tree as { rootNode?: IfcSyntaxNode } | undefined)?.rootNode;
  const docIndex = cstRoot ? indexIfcFromCst(cstRoot, ctx.text) : indexIfcDocument(ctx.text);
  ctx.setParsedModel(docIndex, "ifc");
  ctx.setParsedModel(docIndex);

  const spatialSymbolIdByEntityId = new Map<number, number>();
  let rootProjectSymbolId: number | null = null;

  const emitSpatialTree = (nodes: IfcSpatialNode[], parentSymbolId: number | null, pathPrefix: string): void => {
    for (const node of nodes) {
      const ent = docIndex.entitiesById.get(node.id);
      const nameRange = ent ? findNameRangeInEntity(ctx.text, ent, node.name) : undefined;
      const namePath = pathPrefix ? `${pathPrefix}::${node.name}` : node.name;
      const aliases = [`#${node.id}`, ...(node.globalId ? [node.globalId] : [])];
      const symId = ctx.addSymbol(
        node.name,
        "Package",
        parentSymbolId,
        ent?.startOffset ?? 0,
        ent?.endOffset ?? 0,
        {
          ifcType: node.ifcType,
          entityId: node.id,
          rawId: `#${node.id}`,
          ...(node.globalId ? { globalId: node.globalId } : {}),
          ...(node.elevationM !== undefined ? { elevationM: node.elevationM } : {}),
          language: "ifc",
        },
        {
          ruleName: "ifc_spatial",
          namePath,
          aliases,
          ...(nameRange
            ? {
                nameStartOffset: nameRange.startOffset,
                nameEndOffset: nameRange.endOffset,
                fieldRanges: { name: nameRange },
              }
            : {}),
        },
      );
      spatialSymbolIdByEntityId.set(node.id, symId);
      if (rootProjectSymbolId === null) rootProjectSymbolId = symId;
      emitSpatialTree(node.children, symId, namePath);
    }
  };

  emitSpatialTree(docIndex.spatialTree, null, "");

  // Map direct spatial containment elementId -> container symbolId
  const containerSymbolByElementId = new Map<number, number>();
  const registerContainerElements = (nodes: IfcSpatialNode[]) => {
    for (const node of nodes) {
      const nodeSymId = spatialSymbolIdByEntityId.get(node.id);
      if (nodeSymId !== undefined) {
        for (const elemId of node.containedElementIds) {
          if (!containerSymbolByElementId.has(elemId)) {
            containerSymbolByElementId.set(elemId, nodeSymId);
          }
        }
      }
      registerContainerElements(node.children);
    }
  };
  registerContainerElements(docIndex.spatialTree);

  // Emit building/MEP elements and systems
  const emittedElementEntityIds = new Set<number>();
  for (const ent of docIndex.entities) {
    if (spatialSymbolIdByEntityId.has(ent.id)) continue;
    const isElement = isSubtypeOf(ent.type, "IFCELEMENT");
    const isSystemOrPort = isSubtypeOf(ent.type, "IFCSYSTEM") || isSubtypeOf(ent.type, "IFCPORT");
    if (!isElement && !isSystemOrPort) continue;

    emittedElementEntityIds.add(ent.id);
    const guid = extractParamString(ent.args[0]);
    const elemName = extractParamString(ent.args[2]) ?? ent.rawId;
    const parentSymId =
      containerSymbolByElementId.get(ent.id) ??
      (docIndex.containedInStoreyByElementId.get(ent.id) !== undefined
        ? spatialSymbolIdByEntityId.get(docIndex.containedInStoreyByElementId.get(ent.id)!)
        : undefined) ??
      rootProjectSymbolId;
    const nameRange = findNameRangeInEntity(ctx.text, ent, elemName);

    ctx.addSymbol(
      elemName,
      "Component",
      parentSymId ?? null,
      ent.startOffset,
      ent.endOffset,
      {
        ifcType: ent.type,
        entityId: ent.id,
        rawId: ent.rawId,
        ...(guid ? { globalId: guid } : {}),
        language: "ifc",
      },
      {
        ruleName: "ifc_element",
        namePath: elemName,
        aliases: [ent.rawId, ...(guid ? [guid] : [])],
        ...(nameRange
          ? {
              nameStartOffset: nameRange.startOffset,
              nameEndOffset: nameRange.endOffset,
              fieldRanges: { name: nameRange },
            }
          : {}),
      },
    );
  }

  // Emit property sets and quantity sets
  const emittedPsetEntityIds = new Set<number>();
  for (const ent of docIndex.entities) {
    if (ent.type !== "IFCPROPERTYSET" && ent.type !== "IFCELEMENTQUANTITY") continue;
    emittedPsetEntityIds.add(ent.id);
    const guid = extractParamString(ent.args[0]);
    const psetName = extractParamString(ent.args[2]) ?? ent.rawId;
    const nameRange = findNameRangeInEntity(ctx.text, ent, psetName);

    ctx.addSymbol(
      psetName,
      "Type",
      rootProjectSymbolId,
      ent.startOffset,
      ent.endOffset,
      {
        ifcType: ent.type,
        entityId: ent.id,
        rawId: ent.rawId,
        ...(guid ? { globalId: guid } : {}),
        language: "ifc",
      },
      {
        ruleName: "ifc_pset",
        namePath: psetName,
        aliases: [ent.rawId, ...(guid ? [guid] : [])],
        ...(nameRange
          ? {
              nameStartOffset: nameRange.startOffset,
              nameEndOffset: nameRange.endOffset,
              fieldRanges: { name: nameRange },
            }
          : {}),
      },
    );
  }

  // Emit #id entity records (bounded for multi-megabyte files)
  const MAX_RAW_ENTITY_SYMBOLS = 10_000;
  let emittedRawCount = 0;
  for (const ent of docIndex.entities) {
    if (emittedRawCount >= MAX_RAW_ENTITY_SYMBOLS) break;
    emittedRawCount++;
    ctx.addSymbol(
      ent.rawId,
      "Entity",
      rootProjectSymbolId,
      ent.startOffset,
      ent.endOffset,
      {
        ifcType: ent.type,
        entityId: ent.id,
        rawId: ent.rawId,
        language: "ifc",
      },
      {
        ruleName: "ifc_entity",
        namePath: ent.rawId,
        nameStartOffset: ent.startOffset,
        nameEndOffset: ent.startOffset + ent.rawId.length,
        fieldRanges: {
          name: { startOffset: ent.startOffset, endOffset: ent.startOffset + ent.rawId.length },
        },
      },
    );
  }

  const fileIndex = ctx.getFileIndex() as SymbolIndex | undefined;
  return fileIndex ? Array.from(fileIndex.symbols.values()) : [];
}
