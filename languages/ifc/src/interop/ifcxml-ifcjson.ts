// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Bidirectional Multi-Format OpenBIM Compilers for `@modelscript/ifc`:
 * - buildingSMART `ifcJSON 4` (`exportIfcToIfcJson` / `importIfcJsonToSpf`)
 * - ISO 10303-28 `ifcXML4` (`exportIfcToIfcXml` / `importIfcXmlToSpf`)
 *
 * Uses deterministic linear-time parsing with zero regex backtracking and
 * reconstructs lint-clean ISO 10303-21 IFC4 SPF with preserved GlobalIds,
 * spatial hierarchy, placements, openings/fills, space boundaries, MEP ports/systems,
 * and `Pset_*` / `Qto_*` definitions.
 */

import {
  extractParamList,
  extractParamNumber,
  extractParamRef,
  extractParamString,
  validateIfcGuid,
} from "../ifc-utils.js";
import { getAllAttributes, isSubtypeOf } from "../schema.js";
import type {
  IfcDocumentIndex,
  IfcEntityRecord,
  IfcParamValue,
  IfcPropertySet,
  IfcQuantitySet,
  IfcSpatialNode,
} from "../types.js";
import { generateIfcGuid } from "../writeback.js";

// ============================================================================
// Canonical IFC Entity Naming (UPPERCASE <-> PascalCase)
// ============================================================================

const IFC_PASCAL_NAMES: Record<string, string> = {
  IFCPROJECT: "IfcProject",
  IFCPROJECTLIBRARY: "IfcProjectLibrary",
  IFCSITE: "IfcSite",
  IFCBUILDING: "IfcBuilding",
  IFCBUILDINGSTOREY: "IfcBuildingStorey",
  IFCSPACE: "IfcSpace",
  IFCSPATIALZONE: "IfcSpatialZone",
  IFCEXTERNALSPATIALELEMENT: "IfcExternalSpatialElement",
  IFCWALL: "IfcWall",
  IFCWALLSTANDARDCASE: "IfcWallStandardCase",
  IFCWALLELEMENTEDCASE: "IfcWallElementedCase",
  IFCCURTAINWALL: "IfcCurtainWall",
  IFCSLAB: "IfcSlab",
  IFCSLABSTANDARDCASE: "IfcSlabStandardCase",
  IFCSLABELEMENTEDCASE: "IfcSlabElementedCase",
  IFCROOF: "IfcRoof",
  IFCBEAM: "IfcBeam",
  IFCBEAMSTANDARDCASE: "IfcBeamStandardCase",
  IFCCOLUMN: "IfcColumn",
  IFCCOLUMNSTANDARDCASE: "IfcColumnStandardCase",
  IFCMEMBER: "IfcMember",
  IFCMEMBERSTANDARDCASE: "IfcMemberStandardCase",
  IFCPLATE: "IfcPlate",
  IFCPLATESTANDARDCASE: "IfcPlateStandardCase",
  IFCDOOR: "IfcDoor",
  IFCDOORSTANDARDCASE: "IfcDoorStandardCase",
  IFCWINDOW: "IfcWindow",
  IFCWINDOWSTANDARDCASE: "IfcWindowStandardCase",
  IFCSTAIR: "IfcStair",
  IFCSTAIRFLIGHT: "IfcStairFlight",
  IFCRAMP: "IfcRamp",
  IFCRAMPFLIGHT: "IfcRampFlight",
  IFCRAILING: "IfcRailing",
  IFCCOVERING: "IfcCovering",
  IFCFOOTING: "IfcFooting",
  IFCPILE: "IfcPile",
  IFCCHIMNEY: "IfcChimney",
  IFCSHADINGDEVICE: "IfcShadingDevice",
  IFCOPENINGELEMENT: "IfcOpeningElement",
  IFCOPENINGSTANDARDCASE: "IfcOpeningStandardCase",
  IFCPROJECTIONELEMENT: "IfcProjectionElement",
  IFCFURNISHINGELEMENT: "IfcFurnishingElement",
  IFCFURNITURE: "IfcFurniture",
  IFCBUILDINGELEMENTPROXY: "IfcBuildingElementProxy",
  IFCTRANSPORTELEMENT: "IfcTransportElement",
  IFCDUCTSEGMENT: "IfcDuctSegment",
  IFCDUCTFITTING: "IfcDuctFitting",
  IFCDUCTSILENCER: "IfcDuctSilencer",
  IFCPIPESEGMENT: "IfcPipeSegment",
  IFCPIPEFITTING: "IfcPipeFitting",
  IFCCABLESEGMENT: "IfcCableSegment",
  IFCCABLEFITTING: "IfcCableFitting",
  IFCCABLECARRIERSEGMENT: "IfcCableCarrierSegment",
  IFCCABLECARRIERFITTING: "IfcCableCarrierFitting",
  IFCFLOWSEGMENT: "IfcFlowSegment",
  IFCFLOWFITTING: "IfcFlowFitting",
  IFCFLOWTERMINAL: "IfcFlowTerminal",
  IFCFLOWCONTROLLER: "IfcFlowController",
  IFCFLOWMOVINGDEVICE: "IfcFlowMovingDevice",
  IFCFLOWSTORAGEDEVICE: "IfcFlowStorageDevice",
  IFCFLOWTREATMENTDEVICE: "IfcFlowTreatmentDevice",
  IFCENERGYCONVERSIONDEVICE: "IfcEnergyConversionDevice",
  IFCAIRTERMINAL: "IfcAirTerminal",
  IFCAIRTERMINALBOX: "IfcAirTerminalBox",
  IFCDAMPER: "IfcDamper",
  IFCFILTER: "IfcFilter",
  IFCFAN: "IfcFan",
  IFCPUMP: "IfcPump",
  IFCVALVE: "IfcValve",
  IFCBOILER: "IfcBoiler",
  IFCCHILLER: "IfcChiller",
  IFCDISTRIBUTIONELEMENT: "IfcDistributionElement",
  IFCDISTRIBUTIONFLOWELEMENT: "IfcDistributionFlowElement",
  IFCDISTRIBUTIONCONTROLELEMENT: "IfcDistributionControlElement",
  IFCDISTRIBUTIONCHAMBERELEMENT: "IfcDistributionChamberElement",
  IFCDISTRIBUTIONPORT: "IfcDistributionPort",
  IFCDISTRIBUTIONSYSTEM: "IfcDistributionSystem",
  IFCDISTRIBUTIONCIRCUIT: "IfcDistributionCircuit",
  IFCBUILDINGSYSTEM: "IfcBuildingSystem",
  IFCSYSTEM: "IfcSystem",
  IFCGROUP: "IfcGroup",
  IFCZONE: "IfcZone",
  IFCPROPERTYSET: "IfcPropertySet",
  IFCPROPERTYSINGLEVALUE: "IfcPropertySingleValue",
  IFCELEMENTQUANTITY: "IfcElementQuantity",
  IFCQUANTITYLENGTH: "IfcQuantityLength",
  IFCQUANTITYAREA: "IfcQuantityArea",
  IFCQUANTITYVOLUME: "IfcQuantityVolume",
  IFCQUANTITYCOUNT: "IfcQuantityCount",
  IFCQUANTITYWEIGHT: "IfcQuantityWeight",
  IFCQUANTITYTIME: "IfcQuantityTime",
  IFCLOCALPLACEMENT: "IfcLocalPlacement",
  IFCAXIS2PLACEMENT3D: "IfcAxis2Placement3D",
  IFCAXIS2PLACEMENT2D: "IfcAxis2Placement2D",
  IFCCARTESIANPOINT: "IfcCartesianPoint",
  IFCDIRECTION: "IfcDirection",
  IFCPRODUCTDEFINITIONSHAPE: "IfcProductDefinitionShape",
  IFCSHAPEREPRESENTATION: "IfcShapeRepresentation",
  IFCEXTRUDEDAREASOLID: "IfcExtrudedAreaSolid",
  IFCRECTANGLEPROFILEDEF: "IfcRectangleProfileDef",
  IFCCIRCLEPROFILEDEF: "IfcCircleProfileDef",
  IFCRELAGGREGATES: "IfcRelAggregates",
  IFCRELCONTAINEDINSPATIALSTRUCTURE: "IfcRelContainedInSpatialStructure",
  IFCRELDEFINESBYPROPERTIES: "IfcRelDefinesByProperties",
  IFCRELVOIDSELEMENT: "IfcRelVoidsElement",
  IFCRELFILLSELEMENT: "IfcRelFillsElement",
  IFCRELSPACEBOUNDARY: "IfcRelSpaceBoundary",
  IFCRELSPACEBOUNDARY1STLEVEL: "IfcRelSpaceBoundary1stLevel",
  IFCRELSPACEBOUNDARY2NDLEVEL: "IfcRelSpaceBoundary2ndLevel",
  IFCRELCONNECTSPORTTOELEMENT: "IfcRelConnectsPortToElement",
  IFCRELCONNECTSPORTS: "IfcRelConnectsPorts",
  IFCRELASSIGNSTOGROUP: "IfcRelAssignsToGroup",
  IFCLABEL: "IfcLabel",
  IFCTEXT: "IfcText",
  IFCIDENTIFIER: "IfcIdentifier",
  IFCBOOLEAN: "IfcBoolean",
  IFCLOGICAL: "IfcLogical",
  IFCINTEGER: "IfcInteger",
  IFCREAL: "IfcReal",
  IFCLENGTHMEASURE: "IfcLengthMeasure",
  IFCAREAMEASURE: "IfcAreaMeasure",
  IFCVOLUMEMEASURE: "IfcVolumeMeasure",
  IFCTHERMALTRANSMITTANCEMEASURE: "IfcThermalTransmittanceMeasure",
  IFCTHERMODYNAMICTEMPERATUREMEASURE: "IfcThermodynamicTemperatureMeasure",
};

function toIfcPascalType(rawType: string): string {
  const upper = rawType.trim().toUpperCase();
  const mapped = IFC_PASCAL_NAMES[upper];
  if (mapped) return mapped;
  if (upper.startsWith("IFC") && upper.length > 3) {
    return `Ifc${upper[3]!}${upper.slice(4).toLowerCase()}`;
  }
  return rawType;
}

function toIfcUpperType(rawType: string): string {
  return rawType.trim().toUpperCase();
}

// ============================================================================
// Formatting, GUID & SPF Helpers (Zero Regexes)
// ============================================================================

const BUILDING_ELEMENT_CHECK_SET = new Set<string>([
  "IFCWALL",
  "IFCWALLSTANDARDCASE",
  "IFCWALLELEMENTEDCASE",
  "IFCSLAB",
  "IFCSLABSTANDARDCASE",
  "IFCSLABELEMENTEDCASE",
  "IFCBEAM",
  "IFCBEAMSTANDARDCASE",
  "IFCCOLUMN",
  "IFCCOLUMNSTANDARDCASE",
  "IFCDOOR",
  "IFCDOORSTANDARDCASE",
  "IFCWINDOW",
  "IFCWINDOWSTANDARDCASE",
  "IFCROOF",
  "IFCSTAIR",
  "IFCSTAIRFLIGHT",
  "IFCRAMP",
  "IFCRAMPFLIGHT",
  "IFCRAILING",
  "IFCCURTAINWALL",
  "IFCCOVERING",
  "IFCMEMBER",
  "IFCMEMBERSTANDARDCASE",
  "IFCPLATE",
  "IFCPLATESTANDARDCASE",
  "IFCFOOTING",
  "IFCPILE",
  "IFCFURNISHINGELEMENT",
  "IFCFURNITURE",
  "IFCBUILDINGELEMENTPROXY",
  "IFCCHIMNEY",
  "IFCSHADINGDEVICE",
  "IFCTRANSPORTELEMENT",
  "IFCDUCTSEGMENT",
  "IFCDUCTFITTING",
  "IFCDUCTSILENCER",
  "IFCPIPESEGMENT",
  "IFCPIPEFITTING",
  "IFCCABLESEGMENT",
  "IFCCABLEFITTING",
  "IFCCABLECARRIERSEGMENT",
  "IFCCABLECARRIERFITTING",
  "IFCFLOWTERMINAL",
  "IFCFLOWSEGMENT",
  "IFCFLOWFITTING",
  "IFCFLOWCONTROLLER",
  "IFCFLOWMOVINGDEVICE",
  "IFCFLOWSTORAGEDEVICE",
  "IFCFLOWTREATMENTDEVICE",
  "IFCENERGYCONVERSIONDEVICE",
  "IFCAIRTERMINAL",
  "IFCPUMP",
  "IFCVALVE",
  "IFCDISTRIBUTIONELEMENT",
  "IFCDISTRIBUTIONFLOWELEMENT",
  "IFCDISTRIBUTIONCONTROLELEMENT",
]);

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isSpfEnumChar(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || isAsciiDigit(code) || code === 95;
}

function formatSpfEnum(raw: string | undefined, fallback = "$"): string {
  if (!raw) return fallback;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return fallback;
  const unwrapped =
    trimmed.startsWith(".") && trimmed.endsWith(".") && trimmed.length >= 2 ? trimmed.slice(1, -1) : trimmed;
  let out = "";
  for (let i = 0; i < unwrapped.length; i++) {
    const ch = unwrapped.charCodeAt(i);
    if (isSpfEnumChar(ch)) out += unwrapped[i]!.toUpperCase();
  }
  return out.length > 0 ? `.${out}.` : fallback;
}

function formatSpfReal(value: number): string {
  if (!Number.isFinite(value)) return "0.0";
  const clean = Math.abs(value) < 1e-12 ? 0 : value;
  const rounded = Math.abs(clean) >= 1e-9 && Math.abs(clean) < 1e12 ? Number(clean.toFixed(9)) : clean;
  let str = String(rounded);
  if (str.includes("e") || str.includes("E")) {
    const upper = str.toUpperCase();
    const eIdx = upper.indexOf("E");
    const mantissa = upper.slice(0, eIdx);
    const exp = upper.slice(eIdx);
    return mantissa.includes(".") ? `${mantissa}${exp}` : `${mantissa}.${exp}`;
  }
  if (!str.includes(".")) str += ".0";
  return str;
}

function encodeSpfString(value: string): string {
  let out = "'";
  for (let i = 0; i < value.length; i++) {
    const ch = value.charCodeAt(i);
    if (ch === 39 /* ' */) {
      out += "''";
    } else if (ch === 92 /* \ */) {
      out += "\\\\";
    } else if (ch === 10 /* \n */) {
      out += "\\N\\";
    } else if (ch === 13 /* \r */) {
      // Skip CR in CRLF pairs
    } else if (ch === 9 /* \t */) {
      out += "\\T\\";
    } else if (ch > 126 || ch < 32) {
      out += `\\X2\\${ch.toString(16).toUpperCase().padStart(4, "0")}\\X0\\`;
    } else {
      out += value[i]!;
    }
  }
  out += "'";
  return out;
}

function isSpfSafeGuid(candidate: string): boolean {
  if (candidate.length === 0 || candidate.length > 64) return false;
  for (let i = 0; i < candidate.length; i++) {
    const ch = candidate.charCodeAt(i);
    const ok =
      (ch >= 48 && ch <= 57) ||
      (ch >= 65 && ch <= 90) ||
      (ch >= 97 && ch <= 122) ||
      ch === 95 /* _ */ ||
      ch === 36; /* $ */
    if (!ok) return false;
  }
  return true;
}

function allocateUniqueGuid(candidate: string | undefined, usedGuids: Set<string>): string {
  if (candidate && (validateIfcGuid(candidate) || isSpfSafeGuid(candidate)) && !usedGuids.has(candidate)) {
    usedGuids.add(candidate);
    return candidate;
  }
  let fresh = generateIfcGuid();
  while (usedGuids.has(fresh)) {
    fresh = generateIfcGuid();
  }
  usedGuids.add(fresh);
  return fresh;
}

function normalizeSchemaIdentifier(raw: string | undefined): string {
  const upper = (raw ?? "IFC4").trim().toUpperCase();
  if (upper.startsWith("IFC4X3") || upper === "IFC4" || upper === "IFC2X3") {
    return upper;
  }
  return "IFC4";
}

function formatSpfNominalValue(prop: NormalizedProperty): string {
  const vt = prop.valueType ? toIfcUpperType(prop.valueType) : undefined;
  if (typeof prop.value === "boolean") {
    const kind = vt === "IFCLOGICAL" ? "IFCLOGICAL" : "IFCBOOLEAN";
    return `${kind}(.${prop.value ? "T" : "F"}.)`;
  }
  if (typeof prop.value === "number") {
    if (vt === "IFCINTEGER") {
      return `IFCINTEGER(${Math.round(prop.value)})`;
    }
    if (vt && vt.startsWith("IFC")) {
      return `${vt}(${formatSpfReal(prop.value)})`;
    }
    if (prop.name === "ThermalTransmittance") {
      return `IFCTHERMALTRANSMITTANCEMEASURE(${formatSpfReal(prop.value)})`;
    }
    if (prop.name.includes("Temperature")) {
      return `IFCTHERMODYNAMICTEMPERATUREMEASURE(${formatSpfReal(prop.value)})`;
    }
    return `IFCREAL(${formatSpfReal(prop.value)})`;
  }
  if (prop.value === null) {
    return vt && vt.startsWith("IFC") ? `${vt}($)` : "IFCLABEL('')";
  }
  const strKind = vt && vt.startsWith("IFC") ? vt : "IFCLABEL";
  return `${strKind}(${encodeSpfString(String(prop.value))})`;
}

function quantityEntityTypeFromKind(kind: NormalizedQuantity["kind"]): string {
  switch (kind) {
    case "area":
      return "IFCQUANTITYAREA";
    case "volume":
      return "IFCQUANTITYVOLUME";
    case "count":
      return "IFCQUANTITYCOUNT";
    case "weight":
      return "IFCQUANTITYWEIGHT";
    case "time":
      return "IFCQUANTITYTIME";
    default:
      return "IFCQUANTITYLENGTH";
  }
}

function inferQuantityKind(rawTypeOrName: string): NormalizedQuantity["kind"] {
  const lower = rawTypeOrName.toLowerCase();
  if (lower.includes("area")) return "area";
  if (lower.includes("volume")) return "volume";
  if (lower.includes("weight") || lower.includes("mass")) return "weight";
  if (lower.includes("count") || lower.includes("number")) return "count";
  if (lower.includes("time") || lower.includes("duration")) return "time";
  return "length";
}

// ============================================================================
// Normalized Intermediate Model & ISO 10303-21 SPF Emitter
// ============================================================================

interface NormalizedPlacement {
  relativeToGuid?: string | undefined;
  relativeToPlacementKey?: string | undefined;
  location: [number, number, number];
  axis?: [number, number, number] | undefined;
  refDirection?: [number, number, number] | undefined;
}

interface NormalizedExtrusion {
  positionLocation?: [number, number, number] | undefined;
  extrudedDirection: [number, number, number];
  depth: number;
  profileType: "AREA" | "CURVE";
  profileName?: string | undefined;
  profileKind: "rectangle" | "circle";
  xDim?: number | undefined;
  yDim?: number | undefined;
  radius?: number | undefined;
}

interface NormalizedProperty {
  name: string;
  description?: string | undefined;
  value: string | number | boolean | null;
  valueType?: string | undefined;
}

interface NormalizedPropertySet {
  globalId?: string | undefined;
  name: string;
  description?: string | undefined;
  properties: NormalizedProperty[];
}

interface NormalizedQuantity {
  name: string;
  kind: "length" | "area" | "volume" | "count" | "weight" | "time";
  value: number;
  description?: string | undefined;
}

interface NormalizedQuantitySet {
  globalId?: string | undefined;
  name: string;
  description?: string | undefined;
  methodOfMeasurement?: string | undefined;
  quantities: NormalizedQuantity[];
}

interface NormalizedSpaceBoundary {
  globalId?: string | undefined;
  spaceGuid: string;
  relatedElementGuid?: string | undefined;
  physicalOrVirtual: string;
  internalOrExternal: string;
}

interface NormalizedObject {
  ifcClass: string;
  globalId: string;
  name?: string | undefined;
  description?: string | undefined;
  objectType?: string | undefined;
  longName?: string | undefined;
  phase?: string | undefined;
  compositionType?: string | undefined;
  interiorOrExteriorSpace?: string | undefined;
  elevation?: number | undefined;
  elevationOfRefHeight?: number | undefined;
  elevationOfTerrain?: number | undefined;
  refElevation?: number | undefined;
  elevationWithFlooring?: number | undefined;
  tag?: string | undefined;
  predefinedType?: string | undefined;
  operationType?: string | undefined;
  partitioningType?: string | undefined;
  overallHeight?: number | undefined;
  overallWidth?: number | undefined;
  flowDirection?: string | undefined;
  systemType?: string | undefined;
  placementKey?: string | undefined;
  placement?: NormalizedPlacement | undefined;
  extrusion?: NormalizedExtrusion | undefined;
  propertySets: NormalizedPropertySet[];
  quantitySets: NormalizedQuantitySet[];
}

interface NormalizedIfcModel {
  schemaIdentifier: string;
  originatingSystem?: string | undefined;
  timeStamp?: string | undefined;
  fileName?: string | undefined;
  author?: string | undefined;
  organization?: string | undefined;
  objectsByGuid: Map<string, NormalizedObject>;
  aggregates: Array<{ globalId?: string | undefined; relatingGuid: string; relatedGuids: string[] }>;
  containments: Array<{ globalId?: string | undefined; structureGuid: string; elementGuids: string[] }>;
  voids: Array<{ globalId?: string | undefined; hostGuid: string; openingGuid: string }>;
  fills: Array<{ globalId?: string | undefined; openingGuid: string; fillingGuid: string }>;
  spaceBoundaries: NormalizedSpaceBoundary[];
  portToElement: Array<{ globalId?: string | undefined; portGuid: string; elementGuid: string }>;
  portToPort: Array<{ globalId?: string | undefined; relatingPortGuid: string; relatedPortGuid: string }>;
  groupAssigns: Array<{ globalId?: string | undefined; groupGuid: string; elementGuids: string[] }>;
}

function createEmptyModel(): NormalizedIfcModel {
  return {
    schemaIdentifier: "IFC4",
    objectsByGuid: new Map(),
    aggregates: [],
    containments: [],
    voids: [],
    fills: [],
    spaceBoundaries: [],
    portToElement: [],
    portToPort: [],
    groupAssigns: [],
  };
}

function addObjectToModel(model: NormalizedIfcModel, obj: NormalizedObject): NormalizedObject {
  const existing = model.objectsByGuid.get(obj.globalId);
  if (!existing) {
    model.objectsByGuid.set(obj.globalId, obj);
    return obj;
  }
  // Merge missing fields if an element was referenced before/after full definition
  if (!existing.name && obj.name) existing.name = obj.name;
  if (!existing.description && obj.description) existing.description = obj.description;
  if (!existing.objectType && obj.objectType) existing.objectType = obj.objectType;
  if (!existing.longName && obj.longName) existing.longName = obj.longName;
  if (!existing.tag && obj.tag) existing.tag = obj.tag;
  if (!existing.predefinedType && obj.predefinedType) existing.predefinedType = obj.predefinedType;
  if (!existing.placement && obj.placement) existing.placement = obj.placement;
  if (!existing.extrusion && obj.extrusion) existing.extrusion = obj.extrusion;
  if (existing.elevation === undefined && obj.elevation !== undefined) existing.elevation = obj.elevation;
  if (existing.overallHeight === undefined && obj.overallHeight !== undefined)
    existing.overallHeight = obj.overallHeight;
  if (existing.overallWidth === undefined && obj.overallWidth !== undefined) existing.overallWidth = obj.overallWidth;
  if (obj.propertySets.length > 0) existing.propertySets.push(...obj.propertySets);
  if (obj.quantitySets.length > 0) existing.quantitySets.push(...obj.quantitySets);
  return existing;
}

function emitNormalizedIfcToSpf(model: NormalizedIfcModel): string {
  const usedGuids = new Set<string>();
  const guidRemap = new Map<string, string>();
  const normalizedObjects: NormalizedObject[] = [];

  for (const obj of model.objectsByGuid.values()) {
    const cleanGuid = allocateUniqueGuid(obj.globalId, usedGuids);
    guidRemap.set(obj.globalId, cleanGuid);
    normalizedObjects.push({ ...obj, globalId: cleanGuid });
  }

  const resolveGuid = (raw: string | undefined): string | undefined =>
    raw !== undefined ? (guidRemap.get(raw) ?? raw) : undefined;

  const objByCleanGuid = new Map<string, NormalizedObject>();
  for (const obj of normalizedObjects) {
    objByCleanGuid.set(obj.globalId, obj);
  }

  const aggChildren = new Map<string, string[]>();
  const aggRelGuid = new Map<string, string>();
  const aggParentOf = new Map<string, string>();

  for (const agg of model.aggregates) {
    const pGuid = resolveGuid(agg.relatingGuid);
    if (!pGuid || !objByCleanGuid.has(pGuid)) continue;
    let kids = aggChildren.get(pGuid);
    if (!kids) {
      kids = [];
      aggChildren.set(pGuid, kids);
    }
    if (agg.globalId && !aggRelGuid.has(pGuid)) {
      aggRelGuid.set(pGuid, agg.globalId);
    }
    for (const rawKid of agg.relatedGuids) {
      const kGuid = resolveGuid(rawKid);
      if (!kGuid || !objByCleanGuid.has(kGuid) || kGuid === pGuid) continue;
      if (!kids.includes(kGuid)) kids.push(kGuid);
      if (!aggParentOf.has(kGuid)) aggParentOf.set(kGuid, pGuid);
    }
  }

  // Ensure Project -> Site -> Building -> BuildingStorey spine exists
  let projectObj = normalizedObjects.find((o) => o.ifcClass === "IFCPROJECT");
  if (!projectObj) {
    const projGuid = allocateUniqueGuid(undefined, usedGuids);
    projectObj = {
      ifcClass: "IFCPROJECT",
      globalId: projGuid,
      name: "ImportedProject",
      propertySets: [],
      quantitySets: [],
    };
    objByCleanGuid.set(projGuid, projectObj);
    normalizedObjects.unshift(projectObj);
  }

  const ensureAggEdge = (parentGuid: string, childGuid: string): void => {
    let kids = aggChildren.get(parentGuid);
    if (!kids) {
      kids = [];
      aggChildren.set(parentGuid, kids);
    }
    if (!kids.includes(childGuid)) kids.push(childGuid);
    if (!aggParentOf.has(childGuid)) aggParentOf.set(childGuid, parentGuid);
  };

  const sites = normalizedObjects.filter((o) => o.ifcClass === "IFCSITE");
  if (sites.length === 0) {
    const siteGuid = allocateUniqueGuid(undefined, usedGuids);
    const siteObj: NormalizedObject = {
      ifcClass: "IFCSITE",
      globalId: siteGuid,
      name: "DefaultSite",
      compositionType: "ELEMENT",
      propertySets: [],
      quantitySets: [],
    };
    objByCleanGuid.set(siteGuid, siteObj);
    normalizedObjects.push(siteObj);
    sites.push(siteObj);
  }
  for (const site of sites) {
    if (!aggParentOf.has(site.globalId)) {
      ensureAggEdge(projectObj.globalId, site.globalId);
    }
  }

  const buildings = normalizedObjects.filter((o) => o.ifcClass === "IFCBUILDING");
  if (buildings.length === 0) {
    const bldGuid = allocateUniqueGuid(undefined, usedGuids);
    const bldObj: NormalizedObject = {
      ifcClass: "IFCBUILDING",
      globalId: bldGuid,
      name: "DefaultBuilding",
      compositionType: "ELEMENT",
      propertySets: [],
      quantitySets: [],
    };
    objByCleanGuid.set(bldGuid, bldObj);
    normalizedObjects.push(bldObj);
    buildings.push(bldObj);
  }
  for (const bld of buildings) {
    if (!aggParentOf.has(bld.globalId)) {
      ensureAggEdge(sites[0]!.globalId, bld.globalId);
    }
  }

  const storeys = normalizedObjects.filter((o) => o.ifcClass === "IFCBUILDINGSTOREY");
  if (storeys.length === 0) {
    const storeyGuid = allocateUniqueGuid(undefined, usedGuids);
    const storeyObj: NormalizedObject = {
      ifcClass: "IFCBUILDINGSTOREY",
      globalId: storeyGuid,
      name: "Level 0",
      compositionType: "ELEMENT",
      elevation: 0,
      propertySets: [],
      quantitySets: [],
    };
    objByCleanGuid.set(storeyGuid, storeyObj);
    normalizedObjects.push(storeyObj);
    storeys.push(storeyObj);
  }
  for (const storey of storeys) {
    if (!aggParentOf.has(storey.globalId)) {
      ensureAggEdge(buildings[0]!.globalId, storey.globalId);
    }
  }

  // Ensure all spaces are aggregated under a storey
  for (const obj of normalizedObjects) {
    if (obj.ifcClass === "IFCSPACE" && !aggParentOf.has(obj.globalId)) {
      ensureAggEdge(storeys[0]!.globalId, obj.globalId);
    }
  }

  // Containment map (structureGuid -> elementGuids)
  const containedMap = new Map<string, string[]>();
  const containRelGuid = new Map<string, string>();
  const elementContainedIn = new Map<string, string>();

  for (const c of model.containments) {
    const sGuid = resolveGuid(c.structureGuid);
    if (!sGuid || !objByCleanGuid.has(sGuid)) continue;
    let list = containedMap.get(sGuid);
    if (!list) {
      list = [];
      containedMap.set(sGuid, list);
    }
    if (c.globalId && !containRelGuid.has(sGuid)) {
      containRelGuid.set(sGuid, c.globalId);
    }
    for (const rawElem of c.elementGuids) {
      const eGuid = resolveGuid(rawElem);
      if (!eGuid || !objByCleanGuid.has(eGuid)) continue;
      if (!list.includes(eGuid)) list.push(eGuid);
      if (!elementContainedIn.has(eGuid)) elementContainedIn.set(eGuid, sGuid);
    }
  }

  // Infer containment for any filling element (door/window) via fills -> voids -> host's storey
  const openingToHost = new Map<string, string>();
  for (const v of model.voids) {
    const hGuid = resolveGuid(v.hostGuid);
    const oGuid = resolveGuid(v.openingGuid);
    if (hGuid && oGuid) openingToHost.set(oGuid, hGuid);
  }
  for (const f of model.fills) {
    const oGuid = resolveGuid(f.openingGuid);
    const fGuid = resolveGuid(f.fillingGuid);
    if (!oGuid || !fGuid || elementContainedIn.has(fGuid) || aggParentOf.has(fGuid)) continue;
    const hGuid = openingToHost.get(oGuid);
    const hostStructure = hGuid ? elementContainedIn.get(hGuid) : undefined;
    const targetStructure = hostStructure ?? storeys[0]!.globalId;
    let list = containedMap.get(targetStructure);
    if (!list) {
      list = [];
      containedMap.set(targetStructure, list);
    }
    list.push(fGuid);
    elementContainedIn.set(fGuid, targetStructure);
  }

  // Ensure no building element is orphaned
  for (const obj of normalizedObjects) {
    if (
      BUILDING_ELEMENT_CHECK_SET.has(obj.ifcClass) &&
      !elementContainedIn.has(obj.globalId) &&
      !aggParentOf.has(obj.globalId)
    ) {
      const fallbackStorey = storeys[0]!.globalId;
      let list = containedMap.get(fallbackStorey);
      if (!list) {
        list = [];
        containedMap.set(fallbackStorey, list);
      }
      list.push(obj.globalId);
      elementContainedIn.set(obj.globalId, fallbackStorey);
    }
  }

  // Emit SPF records
  const entities: string[] = [];
  let nextId = 1;
  const allocId = (): number => nextId++;
  const emit = (id: number, type: string, args: string[]): number => {
    entities.push(`#${id}=${type}(${args.join(",")});`);
    return id;
  };

  // OwnerHistory, Geometry Context, Units
  const personId = emit(allocId(), "IFCPERSON", ["$", "'ModelScript'", "'OpenBIM'", "$", "$", "$", "$", "$"]);
  const orgId = emit(allocId(), "IFCORGANIZATION", ["$", "'ModelScript AEC'", "$", "$", "$"]);
  const personOrgId = emit(allocId(), "IFCPERSONANDORGANIZATION", [`#${personId}`, `#${orgId}`, "$"]);
  const appId = emit(allocId(), "IFCAPPLICATION", [`#${orgId}`, "'1.0'", "'ModelScript'", "'MSX-IFC'"]);
  const ownerId = emit(allocId(), "IFCOWNERHISTORY", [
    `#${personOrgId}`,
    `#${appId}`,
    "$",
    ".ADDED.",
    "1700000000",
    "$",
    "$",
    "1700000000",
  ]);

  const originPtId = emit(allocId(), "IFCCARTESIANPOINT", ["(0.,0.,0.)"]);
  const originPt2DId = emit(allocId(), "IFCCARTESIANPOINT", ["(0.,0.)"]);
  const dirZId = emit(allocId(), "IFCDIRECTION", ["(0.,0.,1.)"]);
  const dirXId = emit(allocId(), "IFCDIRECTION", ["(1.,0.,0.)"]);
  const worldAxisId = emit(allocId(), "IFCAXIS2PLACEMENT3D", [`#${originPtId}`, "$", "$"]);
  const axis2DId = emit(allocId(), "IFCAXIS2PLACEMENT2D", [`#${originPt2DId}`, "$"]);
  const ctxId = emit(allocId(), "IFCGEOMETRICREPRESENTATIONCONTEXT", [
    "$",
    "'Model'",
    "3",
    "1.E-05",
    `#${worldAxisId}`,
    "$",
  ]);

  const lenUnitId = emit(allocId(), "IFCSIUNIT", ["*", ".LENGTHUNIT.", "$", ".METRE."]);
  const areaUnitId = emit(allocId(), "IFCSIUNIT", ["*", ".AREAUNIT.", "$", ".SQUARE_METRE."]);
  const volUnitId = emit(allocId(), "IFCSIUNIT", ["*", ".VOLUMEUNIT.", "$", ".CUBIC_METRE."]);
  const angleUnitId = emit(allocId(), "IFCSIUNIT", ["*", ".PLANEANGLEUNIT.", "$", ".RADIAN."]);
  const unitAssignId = emit(allocId(), "IFCUNITASSIGNMENT", [
    `(#${lenUnitId},#${areaUnitId},#${volUnitId},#${angleUnitId})`,
  ]);

  // Placement resolution with cycle guard
  const placementIdByGuid = new Map<string, number>();
  const placementIdByKey = new Map<string, number>();
  const guidByPlacementKey = new Map<string, string>();
  for (const obj of normalizedObjects) {
    if (obj.placementKey) {
      guidByPlacementKey.set(obj.placementKey, obj.globalId);
    }
  }

  const ensurePlacementId = (guid: string, visiting = new Set<string>()): number => {
    const existing = placementIdByGuid.get(guid);
    if (existing !== undefined) return existing;
    const obj = objByCleanGuid.get(guid);
    if (!obj || visiting.has(guid)) {
      const lpId = emit(allocId(), "IFCLOCALPLACEMENT", ["$", `#${worldAxisId}`]);
      placementIdByGuid.set(guid, lpId);
      return lpId;
    }
    visiting.add(guid);

    const p = obj.placement;
    let relToArg = "$";
    if (p) {
      const parentGuidRaw =
        p.relativeToGuid ?? (p.relativeToPlacementKey ? guidByPlacementKey.get(p.relativeToPlacementKey) : undefined);
      const resolvedParentGuid = resolveGuid(parentGuidRaw);
      if (resolvedParentGuid && objByCleanGuid.has(resolvedParentGuid) && !visiting.has(resolvedParentGuid)) {
        const parentLpId = ensurePlacementId(resolvedParentGuid, visiting);
        relToArg = `#${parentLpId}`;
      } else if (p.relativeToPlacementKey && placementIdByKey.has(p.relativeToPlacementKey)) {
        relToArg = `#${placementIdByKey.get(p.relativeToPlacementKey)!}`;
      }
    }

    let axis3DId = worldAxisId;
    if (p) {
      const [lx, ly, lz] = p.location;
      const isOrigin =
        Math.abs(lx) < 1e-12 && Math.abs(ly) < 1e-12 && Math.abs(lz) < 1e-12 && !p.axis && !p.refDirection;
      if (!isOrigin) {
        const ptId = emit(allocId(), "IFCCARTESIANPOINT", [
          `(${formatSpfReal(lx)},${formatSpfReal(ly)},${formatSpfReal(lz)})`,
        ]);
        const axArg = p.axis
          ? `#${emit(allocId(), "IFCDIRECTION", [`(${p.axis.map(formatSpfReal).join(",")})`])}`
          : "$";
        const refArg = p.refDirection
          ? `#${emit(allocId(), "IFCDIRECTION", [`(${p.refDirection.map(formatSpfReal).join(",")})`])}`
          : "$";
        axis3DId = emit(allocId(), "IFCAXIS2PLACEMENT3D", [`#${ptId}`, axArg, refArg]);
      }
    }

    const lpId = emit(allocId(), "IFCLOCALPLACEMENT", [relToArg, `#${axis3DId}`]);
    placementIdByGuid.set(guid, lpId);
    if (obj.placementKey) {
      placementIdByKey.set(obj.placementKey, lpId);
    }
    visiting.delete(guid);
    return lpId;
  };

  const emitExtrusionRep = (ext: NormalizedExtrusion | undefined): number | null => {
    if (!ext || !Number.isFinite(ext.depth) || ext.depth <= 0) return null;
    let profileId: number;
    const pType = ext.profileType === "CURVE" ? ".CURVE." : ".AREA.";
    const pName = ext.profileName ? encodeSpfString(ext.profileName) : "$";
    if (ext.profileKind === "circle") {
      const r = ext.radius ?? 0.2;
      if (r <= 0) return null;
      profileId = emit(allocId(), "IFCCIRCLEPROFILEDEF", [pType, pName, `#${axis2DId}`, formatSpfReal(r)]);
    } else {
      const xDim = ext.xDim ?? 1.0;
      const yDim = ext.yDim ?? 0.2;
      if (xDim <= 0 || yDim <= 0) return null;
      profileId = emit(allocId(), "IFCRECTANGLEPROFILEDEF", [
        pType,
        pName,
        `#${axis2DId}`,
        formatSpfReal(xDim),
        formatSpfReal(yDim),
      ]);
    }

    let posAxisId = worldAxisId;
    if (ext.positionLocation) {
      const [px, py, pz] = ext.positionLocation;
      if (Math.abs(px) > 1e-12 || Math.abs(py) > 1e-12 || Math.abs(pz) > 1e-12) {
        const ptId = emit(allocId(), "IFCCARTESIANPOINT", [
          `(${formatSpfReal(px)},${formatSpfReal(py)},${formatSpfReal(pz)})`,
        ]);
        posAxisId = emit(allocId(), "IFCAXIS2PLACEMENT3D", [`#${ptId}`, "$", "$"]);
      }
    }

    const [dx, dy, dz] = ext.extrudedDirection;
    const magSq = dx * dx + dy * dy + dz * dz;
    let dirId = dirZId;
    if (magSq > 1e-12) {
      if (Math.abs(dx - 1) < 1e-9 && Math.abs(dy) < 1e-9 && Math.abs(dz) < 1e-9) {
        dirId = dirXId;
      } else if (!(Math.abs(dx) < 1e-9 && Math.abs(dy) < 1e-9 && Math.abs(dz - 1) < 1e-9)) {
        dirId = emit(allocId(), "IFCDIRECTION", [`(${formatSpfReal(dx)},${formatSpfReal(dy)},${formatSpfReal(dz)})`]);
      }
    }

    const solidId = emit(allocId(), "IFCEXTRUDEDAREASOLID", [
      `#${profileId}`,
      `#${posAxisId}`,
      `#${dirId}`,
      formatSpfReal(ext.depth),
    ]);
    const shapeRepId = emit(allocId(), "IFCSHAPEREPRESENTATION", [
      `#${ctxId}`,
      "'Body'",
      "'SweptSolid'",
      `(#${solidId})`,
    ]);
    return emit(allocId(), "IFCPRODUCTDEFINITIONSHAPE", ["$", "$", `(#${shapeRepId})`]);
  };

  // Deduplicated Pset / Qto accumulation
  interface PsetAcc {
    pset: NormalizedPropertySet;
    targetIds: number[];
  }
  interface QtoAcc {
    qto: NormalizedQuantitySet;
    targetIds: number[];
  }
  const psetByKey = new Map<string, PsetAcc>();
  const qtoByKey = new Map<string, QtoAcc>();

  const recordPropertiesAndQuantities = (entityId: number, obj: NormalizedObject): void => {
    for (const ps of obj.propertySets) {
      if (ps.properties.length === 0) continue;
      const key = ps.globalId ? `guid:${ps.globalId}` : `anon:${entityId}:${ps.name}`;
      let acc = psetByKey.get(key);
      if (!acc) {
        acc = { pset: ps, targetIds: [] };
        psetByKey.set(key, acc);
      } else {
        // Merge any additional properties if present
        const seenNames = new Set(acc.pset.properties.map((p) => p.name));
        for (const p of ps.properties) {
          if (!seenNames.has(p.name)) {
            acc.pset.properties.push(p);
            seenNames.add(p.name);
          }
        }
      }
      if (!acc.targetIds.includes(entityId)) acc.targetIds.push(entityId);
    }

    for (const qto of obj.quantitySets) {
      if (qto.quantities.length === 0) continue;
      const key = qto.globalId ? `guid:${qto.globalId}` : `anon:${entityId}:${qto.name}`;
      let acc = qtoByKey.get(key);
      if (!acc) {
        acc = { qto, targetIds: [] };
        qtoByKey.set(key, acc);
      } else {
        const seenNames = new Set(acc.qto.quantities.map((q) => q.name));
        for (const q of qto.quantities) {
          if (!seenNames.has(q.name)) {
            acc.qto.quantities.push(q);
            seenNames.add(q.name);
          }
        }
      }
      if (!acc.targetIds.includes(entityId)) acc.targetIds.push(entityId);
    }
  };

  // Emit all NormalizedObjects
  const emittedIdByGuid = new Map<string, number>();

  const emitObject = (obj: NormalizedObject): number => {
    const existing = emittedIdByGuid.get(obj.globalId);
    if (existing !== undefined) return existing;

    const gArg = encodeSpfString(obj.globalId);
    const oArg = `#${ownerId}`;
    const nArg = obj.name !== undefined ? encodeSpfString(obj.name) : "$";
    const dArg = obj.description !== undefined ? encodeSpfString(obj.description) : "$";
    const otArg = obj.objectType !== undefined ? encodeSpfString(obj.objectType) : "$";
    const lnArg = obj.longName !== undefined ? encodeSpfString(obj.longName) : "$";

    let elemId: number;
    if (obj.ifcClass === "IFCPROJECT") {
      elemId = emit(allocId(), "IFCPROJECT", [
        gArg,
        oArg,
        nArg,
        dArg,
        otArg,
        lnArg,
        obj.phase !== undefined ? encodeSpfString(obj.phase) : "$",
        `(#${ctxId})`,
        `#${unitAssignId}`,
      ]);
    } else if (obj.ifcClass === "IFCSITE") {
      const lpId = ensurePlacementId(obj.globalId);
      elemId = emit(allocId(), "IFCSITE", [
        gArg,
        oArg,
        nArg,
        dArg,
        otArg,
        `#${lpId}`,
        "$",
        lnArg,
        formatSpfEnum(obj.compositionType, ".ELEMENT."),
        "$",
        "$",
        obj.refElevation !== undefined ? formatSpfReal(obj.refElevation) : "$",
        "$",
        "$",
      ]);
    } else if (obj.ifcClass === "IFCBUILDING") {
      const lpId = ensurePlacementId(obj.globalId);
      elemId = emit(allocId(), "IFCBUILDING", [
        gArg,
        oArg,
        nArg,
        dArg,
        otArg,
        `#${lpId}`,
        "$",
        lnArg,
        formatSpfEnum(obj.compositionType, ".ELEMENT."),
        obj.elevationOfRefHeight !== undefined ? formatSpfReal(obj.elevationOfRefHeight) : "$",
        obj.elevationOfTerrain !== undefined ? formatSpfReal(obj.elevationOfTerrain) : "$",
        "$",
      ]);
    } else if (obj.ifcClass === "IFCBUILDINGSTOREY") {
      const lpId = ensurePlacementId(obj.globalId);
      elemId = emit(allocId(), "IFCBUILDINGSTOREY", [
        gArg,
        oArg,
        nArg,
        dArg,
        otArg,
        `#${lpId}`,
        "$",
        lnArg,
        formatSpfEnum(obj.compositionType, ".ELEMENT."),
        formatSpfReal(obj.elevation ?? 0),
      ]);
    } else if (obj.ifcClass === "IFCSPACE") {
      const lpId = ensurePlacementId(obj.globalId);
      const repId = emitExtrusionRep(obj.extrusion);
      elemId = emit(allocId(), "IFCSPACE", [
        gArg,
        oArg,
        nArg,
        dArg,
        otArg,
        `#${lpId}`,
        repId ? `#${repId}` : "$",
        lnArg,
        formatSpfEnum(obj.compositionType, ".ELEMENT."),
        formatSpfEnum(obj.interiorOrExteriorSpace, ".INTERNAL."),
        obj.elevationWithFlooring !== undefined ? formatSpfReal(obj.elevationWithFlooring) : "$",
      ]);
    } else if (obj.ifcClass === "IFCDOOR" || obj.ifcClass === "IFCDOORSTANDARDCASE") {
      const lpId = ensurePlacementId(obj.globalId);
      const repId = emitExtrusionRep(obj.extrusion);
      const h = obj.overallHeight !== undefined && obj.overallHeight > 0 ? obj.overallHeight : 2.1;
      const w = obj.overallWidth !== undefined && obj.overallWidth > 0 ? obj.overallWidth : 0.9;
      elemId = emit(allocId(), obj.ifcClass, [
        gArg,
        oArg,
        nArg,
        dArg,
        otArg,
        `#${lpId}`,
        repId ? `#${repId}` : "$",
        obj.tag !== undefined ? encodeSpfString(obj.tag) : "$",
        formatSpfReal(h),
        formatSpfReal(w),
        formatSpfEnum(obj.predefinedType, ".DOOR."),
        formatSpfEnum(obj.operationType, ".SINGLE_SWING_LEFT."),
        "$",
      ]);
    } else if (obj.ifcClass === "IFCWINDOW" || obj.ifcClass === "IFCWINDOWSTANDARDCASE") {
      const lpId = ensurePlacementId(obj.globalId);
      const repId = emitExtrusionRep(obj.extrusion);
      const h = obj.overallHeight !== undefined && obj.overallHeight > 0 ? obj.overallHeight : 1.5;
      const w = obj.overallWidth !== undefined && obj.overallWidth > 0 ? obj.overallWidth : 1.2;
      elemId = emit(allocId(), obj.ifcClass, [
        gArg,
        oArg,
        nArg,
        dArg,
        otArg,
        `#${lpId}`,
        repId ? `#${repId}` : "$",
        obj.tag !== undefined ? encodeSpfString(obj.tag) : "$",
        formatSpfReal(h),
        formatSpfReal(w),
        formatSpfEnum(obj.predefinedType, ".WINDOW."),
        formatSpfEnum(obj.partitioningType, ".SINGLE_PANEL."),
        "$",
      ]);
    } else if (obj.ifcClass === "IFCDISTRIBUTIONPORT") {
      const lpId = ensurePlacementId(obj.globalId);
      elemId = emit(allocId(), "IFCDISTRIBUTIONPORT", [
        gArg,
        oArg,
        nArg,
        dArg,
        otArg,
        `#${lpId}`,
        "$",
        formatSpfEnum(obj.flowDirection, ".NOTDEFINED."),
        formatSpfEnum(obj.predefinedType, "$"),
        formatSpfEnum(obj.systemType, "$"),
      ]);
    } else if (obj.ifcClass === "IFCDISTRIBUTIONSYSTEM" || obj.ifcClass === "IFCDISTRIBUTIONCIRCUIT") {
      elemId = emit(allocId(), obj.ifcClass, [
        gArg,
        oArg,
        nArg,
        dArg,
        otArg,
        lnArg,
        formatSpfEnum(obj.predefinedType, "$"),
      ]);
    } else if (isSubtypeOf(obj.ifcClass, "IFCGROUP")) {
      const attrs = getAllAttributes(obj.ifcClass);
      const args = [gArg, oArg, nArg, dArg, otArg];
      while (args.length < attrs.length) {
        const attr = attrs[args.length]!;
        if (attr.name === "LongName") args.push(lnArg);
        else if (attr.name === "PredefinedType") args.push(formatSpfEnum(obj.predefinedType, "$"));
        else args.push("$");
      }
      elemId = emit(allocId(), obj.ifcClass, args);
    } else {
      const lpId = ensurePlacementId(obj.globalId);
      const repId = emitExtrusionRep(obj.extrusion);
      const attrs = getAllAttributes(obj.ifcClass);
      const tagArg = obj.tag !== undefined ? encodeSpfString(obj.tag) : "$";
      const predefArg = formatSpfEnum(obj.predefinedType, "$");

      if (attrs.length === 0) {
        // Fallback standard 9-attribute building element shape
        elemId = emit(allocId(), obj.ifcClass, [
          gArg,
          oArg,
          nArg,
          dArg,
          otArg,
          `#${lpId}`,
          repId ? `#${repId}` : "$",
          tagArg,
          predefArg,
        ]);
      } else {
        const args: string[] = [];
        for (const attr of attrs) {
          switch (attr.name) {
            case "GlobalId":
              args.push(gArg);
              break;
            case "OwnerHistory":
              args.push(oArg);
              break;
            case "Name":
              args.push(nArg);
              break;
            case "Description":
              args.push(dArg);
              break;
            case "ObjectType":
              args.push(otArg);
              break;
            case "ObjectPlacement":
              args.push(`#${lpId}`);
              break;
            case "Representation":
              args.push(repId ? `#${repId}` : "$");
              break;
            case "Tag":
              args.push(tagArg);
              break;
            case "PredefinedType":
              args.push(predefArg);
              break;
            case "LongName":
              args.push(lnArg);
              break;
            default:
              args.push("$");
              break;
          }
        }
        elemId = emit(allocId(), obj.ifcClass, args);
      }
    }

    emittedIdByGuid.set(obj.globalId, elemId);
    recordPropertiesAndQuantities(elemId, obj);
    return elemId;
  };

  for (const obj of normalizedObjects) {
    emitObject(obj);
  }

  // Emit IFCRELAGGREGATES
  for (const [parentGuid, childGuids] of aggChildren) {
    const pId = emittedIdByGuid.get(parentGuid);
    const cIds = childGuids.map((g) => emittedIdByGuid.get(g)).filter((id): id is number => id !== undefined);
    if (pId === undefined || cIds.length === 0) continue;
    const relGuid = allocateUniqueGuid(aggRelGuid.get(parentGuid), usedGuids);
    emit(allocId(), "IFCRELAGGREGATES", [
      encodeSpfString(relGuid),
      `#${ownerId}`,
      "$",
      "$",
      `#${pId}`,
      `(${cIds.map((i) => `#${i}`).join(",")})`,
    ]);
  }

  // Emit IFCRELCONTAINEDINSPATIALSTRUCTURE
  for (const [structGuid, elemGuids] of containedMap) {
    const sId = emittedIdByGuid.get(structGuid);
    const eIds = elemGuids.map((g) => emittedIdByGuid.get(g)).filter((id): id is number => id !== undefined);
    if (sId === undefined || eIds.length === 0) continue;
    const relGuid = allocateUniqueGuid(containRelGuid.get(structGuid), usedGuids);
    emit(allocId(), "IFCRELCONTAINEDINSPATIALSTRUCTURE", [
      encodeSpfString(relGuid),
      `#${ownerId}`,
      "$",
      "$",
      `(${eIds.map((i) => `#${i}`).join(",")})`,
      `#${sId}`,
    ]);
  }

  // Emit IFCRELVOIDSELEMENT
  const emittedVoidPairs = new Set<string>();
  for (const v of model.voids) {
    const hGuid = resolveGuid(v.hostGuid);
    const oGuid = resolveGuid(v.openingGuid);
    if (!hGuid || !oGuid) continue;
    const pairKey = `${hGuid}=>${oGuid}`;
    if (emittedVoidPairs.has(pairKey)) continue;
    const hId = emittedIdByGuid.get(hGuid);
    const oId = emittedIdByGuid.get(oGuid);
    if (hId === undefined || oId === undefined) continue;
    emittedVoidPairs.add(pairKey);
    emit(allocId(), "IFCRELVOIDSELEMENT", [
      encodeSpfString(allocateUniqueGuid(v.globalId, usedGuids)),
      `#${ownerId}`,
      "$",
      "$",
      `#${hId}`,
      `#${oId}`,
    ]);
  }

  // Emit IFCRELFILLSELEMENT
  const emittedFillPairs = new Set<string>();
  for (const f of model.fills) {
    const oGuid = resolveGuid(f.openingGuid);
    const fGuid = resolveGuid(f.fillingGuid);
    if (!oGuid || !fGuid) continue;
    const pairKey = `${oGuid}=>${fGuid}`;
    if (emittedFillPairs.has(pairKey)) continue;
    const oId = emittedIdByGuid.get(oGuid);
    const fId = emittedIdByGuid.get(fGuid);
    if (oId === undefined || fId === undefined) continue;
    emittedFillPairs.add(pairKey);
    emit(allocId(), "IFCRELFILLSELEMENT", [
      encodeSpfString(allocateUniqueGuid(f.globalId, usedGuids)),
      `#${ownerId}`,
      "$",
      "$",
      `#${oId}`,
      `#${fId}`,
    ]);
  }

  // Emit IFCPROPERTYSET & IFCRELDEFINESBYPROPERTIES
  for (const { pset, targetIds } of psetByKey.values()) {
    const propIds: number[] = [];
    for (const prop of pset.properties) {
      const pId = emit(allocId(), "IFCPROPERTYSINGLEVALUE", [
        encodeSpfString(prop.name),
        prop.description !== undefined ? encodeSpfString(prop.description) : "$",
        formatSpfNominalValue(prop),
        "$",
      ]);
      propIds.push(pId);
    }
    if (propIds.length === 0) continue;
    const psetId = emit(allocId(), "IFCPROPERTYSET", [
      encodeSpfString(allocateUniqueGuid(pset.globalId, usedGuids)),
      `#${ownerId}`,
      encodeSpfString(pset.name),
      pset.description !== undefined ? encodeSpfString(pset.description) : "$",
      `(${propIds.map((i) => `#${i}`).join(",")})`,
    ]);
    emit(allocId(), "IFCRELDEFINESBYPROPERTIES", [
      encodeSpfString(allocateUniqueGuid(undefined, usedGuids)),
      `#${ownerId}`,
      "$",
      "$",
      `(${targetIds.map((i) => `#${i}`).join(",")})`,
      `#${psetId}`,
    ]);
  }

  // Emit IFCELEMENTQUANTITY & IFCRELDEFINESBYPROPERTIES
  for (const { qto, targetIds } of qtoByKey.values()) {
    const qtyIds: number[] = [];
    for (const q of qto.quantities) {
      const qId = emit(allocId(), quantityEntityTypeFromKind(q.kind), [
        encodeSpfString(q.name),
        q.description !== undefined ? encodeSpfString(q.description) : "$",
        "$",
        formatSpfReal(q.value),
        "$",
      ]);
      qtyIds.push(qId);
    }
    if (qtyIds.length === 0) continue;
    const qtoId = emit(allocId(), "IFCELEMENTQUANTITY", [
      encodeSpfString(allocateUniqueGuid(qto.globalId, usedGuids)),
      `#${ownerId}`,
      encodeSpfString(qto.name),
      qto.description !== undefined ? encodeSpfString(qto.description) : "$",
      qto.methodOfMeasurement ? encodeSpfString(qto.methodOfMeasurement) : "'BaseQuantities'",
      `(${qtyIds.map((i) => `#${i}`).join(",")})`,
    ]);
    emit(allocId(), "IFCRELDEFINESBYPROPERTIES", [
      encodeSpfString(allocateUniqueGuid(undefined, usedGuids)),
      `#${ownerId}`,
      "$",
      "$",
      `(${targetIds.map((i) => `#${i}`).join(",")})`,
      `#${qtoId}`,
    ]);
  }

  // Emit IFCRELSPACEBOUNDARY
  for (const sb of model.spaceBoundaries) {
    const sGuid = resolveGuid(sb.spaceGuid);
    if (!sGuid) continue;
    const sId = emittedIdByGuid.get(sGuid);
    if (sId === undefined) continue;
    const targetGuid = resolveGuid(sb.relatedElementGuid);
    const targetId = targetGuid ? emittedIdByGuid.get(targetGuid) : undefined;
    emit(allocId(), "IFCRELSPACEBOUNDARY", [
      encodeSpfString(allocateUniqueGuid(sb.globalId, usedGuids)),
      `#${ownerId}`,
      "$",
      "$",
      `#${sId}`,
      targetId !== undefined ? `#${targetId}` : "$",
      "$",
      formatSpfEnum(sb.physicalOrVirtual, ".PHYSICAL."),
      formatSpfEnum(sb.internalOrExternal, ".INTERNAL."),
    ]);
  }

  // Emit MEP port & group relationships
  for (const pe of model.portToElement) {
    const pGuid = resolveGuid(pe.portGuid);
    const eGuid = resolveGuid(pe.elementGuid);
    const pId = pGuid ? emittedIdByGuid.get(pGuid) : undefined;
    const eId = eGuid ? emittedIdByGuid.get(eGuid) : undefined;
    if (pId === undefined || eId === undefined) continue;
    emit(allocId(), "IFCRELCONNECTSPORTTOELEMENT", [
      encodeSpfString(allocateUniqueGuid(pe.globalId, usedGuids)),
      `#${ownerId}`,
      "$",
      "$",
      `#${pId}`,
      `#${eId}`,
    ]);
  }

  for (const pp of model.portToPort) {
    const p1Guid = resolveGuid(pp.relatingPortGuid);
    const p2Guid = resolveGuid(pp.relatedPortGuid);
    const p1Id = p1Guid ? emittedIdByGuid.get(p1Guid) : undefined;
    const p2Id = p2Guid ? emittedIdByGuid.get(p2Guid) : undefined;
    if (p1Id === undefined || p2Id === undefined) continue;
    emit(allocId(), "IFCRELCONNECTSPORTS", [
      encodeSpfString(allocateUniqueGuid(pp.globalId, usedGuids)),
      `#${ownerId}`,
      "$",
      "$",
      `#${p1Id}`,
      `#${p2Id}`,
      "$",
    ]);
  }

  for (const ga of model.groupAssigns) {
    const gGuid = resolveGuid(ga.groupGuid);
    const gId = gGuid ? emittedIdByGuid.get(gGuid) : undefined;
    const eIds = ga.elementGuids
      .map((g) => resolveGuid(g))
      .map((g) => (g ? emittedIdByGuid.get(g) : undefined))
      .filter((id): id is number => id !== undefined);
    if (gId === undefined || eIds.length === 0) continue;
    emit(allocId(), "IFCRELASSIGNSTOGROUP", [
      encodeSpfString(allocateUniqueGuid(ga.globalId, usedGuids)),
      `#${ownerId}`,
      "$",
      "$",
      `(${eIds.map((i) => `#${i}`).join(",")})`,
      "$",
      `#${gId}`,
    ]);
  }

  const schema = normalizeSchemaIdentifier(model.schemaIdentifier);
  const fileName = encodeSpfString(model.fileName ?? "imported.ifc");
  const timeStamp = encodeSpfString(model.timeStamp ?? "2026-12-06T00:00:00");
  const author = encodeSpfString(model.author ?? "ModelScript OpenBIM");
  const org = encodeSpfString(model.organization ?? "ModelScript AEC");
  const origSys = encodeSpfString(model.originatingSystem ?? "ModelScript OpenBIM Compiler");

  const headerLines = [
    "ISO-10303-21;",
    "HEADER;",
    "FILE_DESCRIPTION(('ViewDefinition [CoordinationView_V2.0]'),'2;1');",
    `FILE_NAME(${fileName},${timeStamp},(${author}),(${org}),'IfcEngine 4.0',${origSys},'');`,
    `FILE_SCHEMA(('${schema}'));`,
    "ENDSEC;",
    "DATA;",
  ];
  const footerLines = ["ENDSEC;", "END-ISO-10303-21;", ""];
  return [...headerLines, ...entities, ...footerLines].join("\n");
}

// ============================================================================
// Index Extraction Helpers (SPF -> Export Intermediate Structures)
// ============================================================================

function extractVec3(val: IfcParamValue | undefined): [number, number, number] | undefined {
  const items = extractParamList(val);
  if (items.length === 0) return undefined;
  const x = extractParamNumber(items[0]) ?? 0;
  const y = extractParamNumber(items[1]) ?? 0;
  const z = extractParamNumber(items[2]) ?? 0;
  return [x, y, z];
}

function buildPlacementOwnerMap(
  index: IfcDocumentIndex,
): Map<number, { ownerId: number; ownerGuid?: string | undefined }> {
  const map = new Map<number, { ownerId: number; ownerGuid?: string | undefined }>();
  for (const ent of index.entities) {
    if (isSubtypeOf(ent.type, "IFCPRODUCT")) {
      const lpId = extractParamRef(ent.args[5]);
      if (lpId !== undefined && !map.has(lpId)) {
        const ownerGuid = extractParamString(ent.args[0]);
        map.set(lpId, {
          ownerId: ent.id,
          ...(ownerGuid !== undefined ? { ownerGuid } : {}),
        });
      }
    }
  }
  return map;
}

function extractPlacementInfo(
  ent: IfcEntityRecord,
  index: IfcDocumentIndex,
  placementOwners: Map<number, { ownerId: number; ownerGuid?: string | undefined }>,
):
  | {
      placementId?: number;
      parentPlacementId?: number;
      parentOwnerGuid?: string;
      location: [number, number, number];
      axis?: [number, number, number];
      refDirection?: [number, number, number];
    }
  | undefined {
  if (!isSubtypeOf(ent.type, "IFCPRODUCT")) return undefined;
  const lpId = extractParamRef(ent.args[5]);
  if (lpId === undefined) return undefined;
  const lpEnt = index.entitiesById.get(lpId);
  if (!lpEnt || lpEnt.type !== "IFCLOCALPLACEMENT") return undefined;

  const parentLpId = extractParamRef(lpEnt.args[0]);
  const parentOwnerGuid = parentLpId !== undefined ? placementOwners.get(parentLpId)?.ownerGuid : undefined;

  const relPlaceId = extractParamRef(lpEnt.args[1]);
  const relPlaceEnt = relPlaceId !== undefined ? index.entitiesById.get(relPlaceId) : undefined;
  let location: [number, number, number] = [0, 0, 0];
  let axis: [number, number, number] | undefined;
  let refDirection: [number, number, number] | undefined;

  if (relPlaceEnt && relPlaceEnt.type === "IFCAXIS2PLACEMENT3D") {
    const ptId = extractParamRef(relPlaceEnt.args[0]);
    const ptEnt = ptId !== undefined ? index.entitiesById.get(ptId) : undefined;
    if (ptEnt && ptEnt.type === "IFCCARTESIANPOINT") {
      location = extractVec3(ptEnt.args[0]) ?? [0, 0, 0];
    }
    const axId = extractParamRef(relPlaceEnt.args[1]);
    const axEnt = axId !== undefined ? index.entitiesById.get(axId) : undefined;
    if (axEnt && axEnt.type === "IFCDIRECTION") {
      axis = extractVec3(axEnt.args[0]);
    }
    const refDirId = extractParamRef(relPlaceEnt.args[2]);
    const refDirEnt = refDirId !== undefined ? index.entitiesById.get(refDirId) : undefined;
    if (refDirEnt && refDirEnt.type === "IFCDIRECTION") {
      refDirection = extractVec3(refDirEnt.args[0]);
    }
  }

  return {
    placementId: lpId,
    ...(parentLpId !== undefined ? { parentPlacementId: parentLpId } : {}),
    ...(parentOwnerGuid !== undefined ? { parentOwnerGuid } : {}),
    location,
    ...(axis !== undefined ? { axis } : {}),
    ...(refDirection !== undefined ? { refDirection } : {}),
  };
}

function extractExtrusionInfo(ent: IfcEntityRecord, index: IfcDocumentIndex): NormalizedExtrusion | undefined {
  if (!isSubtypeOf(ent.type, "IFCPRODUCT")) return undefined;
  const repId = extractParamRef(ent.args[6]);
  if (repId === undefined) return undefined;
  const prodRep = index.entitiesById.get(repId);
  if (!prodRep || prodRep.type !== "IFCPRODUCTDEFINITIONSHAPE") return undefined;

  for (const repItem of extractParamList(prodRep.args[2])) {
    const sRepId = extractParamRef(repItem);
    const sRep = sRepId !== undefined ? index.entitiesById.get(sRepId) : undefined;
    if (!sRep || sRep.type !== "IFCSHAPEREPRESENTATION") continue;
    for (const geomItem of extractParamList(sRep.args[3])) {
      const gId = extractParamRef(geomItem);
      const gEnt = gId !== undefined ? index.entitiesById.get(gId) : undefined;
      if (!gEnt || gEnt.type !== "IFCEXTRUDEDAREASOLID") continue;

      const profId = extractParamRef(gEnt.args[0]);
      const profEnt = profId !== undefined ? index.entitiesById.get(profId) : undefined;
      if (!profEnt) continue;

      const depth = extractParamNumber(gEnt.args[3]);
      if (depth === undefined || depth <= 0) continue;

      let posLoc: [number, number, number] | undefined;
      const posId = extractParamRef(gEnt.args[1]);
      const posEnt = posId !== undefined ? index.entitiesById.get(posId) : undefined;
      if (posEnt && posEnt.type === "IFCAXIS2PLACEMENT3D") {
        const ptId = extractParamRef(posEnt.args[0]);
        const ptEnt = ptId !== undefined ? index.entitiesById.get(ptId) : undefined;
        if (ptEnt && ptEnt.type === "IFCCARTESIANPOINT") {
          posLoc = extractVec3(ptEnt.args[0]);
        }
      }

      const dirId = extractParamRef(gEnt.args[2]);
      const dirEnt = dirId !== undefined ? index.entitiesById.get(dirId) : undefined;
      const extrudedDirection = (dirEnt ? extractVec3(dirEnt.args[0]) : undefined) ?? [0, 0, 1];

      const profileTypeRaw = (extractParamString(profEnt.args[0]) ?? "AREA").toUpperCase();
      const profileType: "AREA" | "CURVE" = profileTypeRaw === "CURVE" ? "CURVE" : "AREA";
      const profileName = extractParamString(profEnt.args[1]);

      if (profEnt.type === "IFCRECTANGLEPROFILEDEF") {
        const xDim = extractParamNumber(profEnt.args[3]);
        const yDim = extractParamNumber(profEnt.args[4]);
        if (xDim !== undefined && yDim !== undefined && xDim > 0 && yDim > 0) {
          return {
            ...(posLoc ? { positionLocation: posLoc } : {}),
            extrudedDirection,
            depth,
            profileType,
            ...(profileName ? { profileName } : {}),
            profileKind: "rectangle",
            xDim,
            yDim,
          };
        }
      } else if (profEnt.type === "IFCCIRCLEPROFILEDEF") {
        const radius = extractParamNumber(profEnt.args[3]);
        if (radius !== undefined && radius > 0) {
          return {
            ...(posLoc ? { positionLocation: posLoc } : {}),
            extrudedDirection,
            depth,
            profileType,
            ...(profileName ? { profileName } : {}),
            profileKind: "circle",
            radius,
          };
        }
      }
    }
  }
  return undefined;
}

// ============================================================================
// buildingSMART ifcJSON 4 Exporter & Importer
// ============================================================================

interface IfcJsonRef {
  type: string;
  ref: string;
}

function buildJsonObjectPlacement(
  ent: IfcEntityRecord,
  index: IfcDocumentIndex,
  placementOwners: Map<number, { ownerId: number; ownerGuid?: string | undefined }>,
): Record<string, unknown> | undefined {
  const info = extractPlacementInfo(ent, index, placementOwners);
  if (!info) return undefined;

  const relPlace: Record<string, unknown> = {
    type: "IfcAxis2Placement3D",
    location: {
      type: "IfcCartesianPoint",
      coordinates: info.location,
    },
  };
  if (info.axis) {
    relPlace["axis"] = { type: "IfcDirection", directionRatios: info.axis };
  }
  if (info.refDirection) {
    relPlace["refDirection"] = { type: "IfcDirection", directionRatios: info.refDirection };
  }

  const lp: Record<string, unknown> = {
    type: "IfcLocalPlacement",
    relativePlacement: relPlace,
  };
  if (info.parentOwnerGuid) {
    lp["placementRelTo"] = { type: "IfcLocalPlacement", ref: info.parentOwnerGuid };
  }
  return lp;
}

function buildJsonRepresentation(ext: NormalizedExtrusion | undefined): Record<string, unknown> | undefined {
  if (!ext) return undefined;
  const sweptArea: Record<string, unknown> =
    ext.profileKind === "circle"
      ? {
          type: "IfcCircleProfileDef",
          profileType: ext.profileType,
          ...(ext.profileName ? { profileName: ext.profileName } : {}),
          radius: ext.radius,
        }
      : {
          type: "IfcRectangleProfileDef",
          profileType: ext.profileType,
          ...(ext.profileName ? { profileName: ext.profileName } : {}),
          xDim: ext.xDim,
          yDim: ext.yDim,
        };

  return {
    type: "IfcProductDefinitionShape",
    representations: [
      {
        type: "IfcShapeRepresentation",
        representationIdentifier: "Body",
        representationType: "SweptSolid",
        items: [
          {
            type: "IfcExtrudedAreaSolid",
            sweptArea,
            ...(ext.positionLocation
              ? {
                  position: {
                    type: "IfcAxis2Placement3D",
                    location: { type: "IfcCartesianPoint", coordinates: ext.positionLocation },
                  },
                }
              : {}),
            extrudedDirection: { type: "IfcDirection", directionRatios: ext.extrudedDirection },
            depth: ext.depth,
          },
        ],
      },
    ],
  };
}

function buildJsonPropertySet(ps: IfcPropertySet): Record<string, unknown> {
  const hasProperties = Object.values(ps.properties).map((prop) => {
    const nomType = prop.valueType ? toIfcPascalType(prop.valueType) : "IfcLabel";
    return {
      type: "IfcPropertySingleValue",
      name: prop.name,
      nominalValue: {
        type: nomType,
        value: prop.value,
      },
    };
  });
  return {
    type: "IfcPropertySet",
    ...(ps.globalId ? { globalId: ps.globalId } : {}),
    name: ps.name,
    hasProperties,
  };
}

function buildJsonQuantitySet(qto: IfcQuantitySet): Record<string, unknown> {
  const quantities = Object.values(qto.quantities).map((q) => {
    const qType = toIfcPascalType(quantityEntityTypeFromKind(q.kind));
    const valKey =
      q.kind === "area"
        ? "areaValue"
        : q.kind === "volume"
          ? "volumeValue"
          : q.kind === "count"
            ? "countValue"
            : q.kind === "weight"
              ? "weightValue"
              : q.kind === "time"
                ? "timeValue"
                : "lengthValue";
    return {
      type: qType,
      name: q.name,
      [valKey]: q.value,
    };
  });
  return {
    type: "IfcElementQuantity",
    ...(qto.globalId ? { globalId: qto.globalId } : {}),
    name: qto.name,
    methodOfMeasurement: "BaseQuantities",
    quantities,
  };
}

/**
 * Exports an indexed IFC document (`IfcDocumentIndex`) to buildingSMART `ifcJSON 4` JSON text.
 */
export function exportIfcToIfcJson(index: IfcDocumentIndex): string {
  const usedGuids = new Set<string>();
  const guidByEntityId = new Map<number, string>();
  const placementOwners = buildPlacementOwnerMap(index);

  const getGuid = (ent: IfcEntityRecord): string => {
    const existing = guidByEntityId.get(ent.id);
    if (existing) return existing;
    const raw = extractParamString(ent.args[0]);
    const guid = allocateUniqueGuid(raw, usedGuids);
    guidByEntityId.set(ent.id, guid);
    return guid;
  };

  // Pre-register all IfcRoot entity GlobalIds so references resolve cleanly
  for (const ent of index.entities) {
    if (isSubtypeOf(ent.type, "IFCROOT")) {
      getGuid(ent);
    }
  }

  // Build maps of IFCRELAGGREGATES / IFCRELCONTAINEDINSPATIALSTRUCTURE / IFCRELVOIDSELEMENT / IFCRELFILLSELEMENT GlobalIds
  const aggRelGuidByParent = new Map<number, string>();
  for (const rel of index.entitiesByType.get("IFCRELAGGREGATES") ?? []) {
    const pId = extractParamRef(rel.args[4]);
    if (pId !== undefined && !aggRelGuidByParent.has(pId)) {
      aggRelGuidByParent.set(pId, getGuid(rel));
    }
  }

  const containRelGuidByStruct = new Map<number, string>();
  for (const rel of index.entitiesByType.get("IFCRELCONTAINEDINSPATIALSTRUCTURE") ?? []) {
    const sId = extractParamRef(rel.args[5]);
    if (sId !== undefined && !containRelGuidByStruct.has(sId)) {
      containRelGuidByStruct.set(sId, getGuid(rel));
    }
  }

  const voidRelGuidByPair = new Map<string, string>();
  for (const rel of index.entitiesByType.get("IFCRELVOIDSELEMENT") ?? []) {
    const hId = extractParamRef(rel.args[4]);
    const oId = extractParamRef(rel.args[5]);
    if (hId !== undefined && oId !== undefined) {
      voidRelGuidByPair.set(`${hId}=>${oId}`, getGuid(rel));
    }
  }

  const fillRelGuidByPair = new Map<string, string>();
  for (const rel of index.entitiesByType.get("IFCRELFILLSELEMENT") ?? []) {
    const oId = extractParamRef(rel.args[4]);
    const fId = extractParamRef(rel.args[5]);
    if (oId !== undefined && fId !== undefined) {
      fillRelGuidByPair.set(`${oId}=>${fId}`, getGuid(rel));
    }
  }

  const data: Record<string, unknown>[] = [];
  const emittedEntityIds = new Set<number>();

  const serializeEntity = (ent: IfcEntityRecord, spatialNode?: IfcSpatialNode): Record<string, unknown> => {
    const guid = getGuid(ent);
    const name = extractParamString(ent.args[2]);
    const description = extractParamString(ent.args[3]);
    const objectType = extractParamString(ent.args[4]);

    const obj: Record<string, unknown> = {
      type: toIfcPascalType(ent.type),
      globalId: guid,
    };
    if (name !== undefined) obj["name"] = name;
    if (description !== undefined) obj["description"] = description;
    if (objectType !== undefined) obj["objectType"] = objectType;

    if (ent.type === "IFCPROJECT" || ent.type === "IFCPROJECTLIBRARY") {
      const longName = extractParamString(ent.args[5]);
      const phase = extractParamString(ent.args[6]);
      if (longName !== undefined) obj["longName"] = longName;
      if (phase !== undefined) obj["phase"] = phase;
    } else if (isSubtypeOf(ent.type, "IFCSPATIALELEMENT")) {
      const longName = extractParamString(ent.args[7]);
      const compType = extractParamString(ent.args[8]);
      if (longName !== undefined) obj["longName"] = longName;
      if (compType !== undefined) obj["compositionType"] = compType;
      if (ent.type === "IFCBUILDINGSTOREY") {
        const elev = extractParamNumber(ent.args[9]);
        if (elev !== undefined) obj["elevation"] = elev;
      } else if (ent.type === "IFCSPACE") {
        const ioe = extractParamString(ent.args[9]);
        const ewf = extractParamNumber(ent.args[10]);
        if (ioe !== undefined) obj["interiorOrExteriorSpace"] = ioe;
        if (ewf !== undefined) obj["elevationWithFlooring"] = ewf;
      } else if (ent.type === "IFCSITE") {
        const refElev = extractParamNumber(ent.args[11]);
        if (refElev !== undefined) obj["refElevation"] = refElev;
      } else if (ent.type === "IFCBUILDING") {
        const eRef = extractParamNumber(ent.args[9]);
        const eTer = extractParamNumber(ent.args[10]);
        if (eRef !== undefined) obj["elevationOfRefHeight"] = eRef;
        if (eTer !== undefined) obj["elevationOfTerrain"] = eTer;
      }
    } else if (ent.type === "IFCDISTRIBUTIONPORT") {
      const flowDir = extractParamString(ent.args[7]);
      const predef = extractParamString(ent.args[8]);
      const sysType = extractParamString(ent.args[9]);
      if (flowDir !== undefined) obj["flowDirection"] = flowDir;
      if (predef !== undefined) obj["predefinedType"] = predef;
      if (sysType !== undefined) obj["systemType"] = sysType;
    } else if (ent.type === "IFCDISTRIBUTIONSYSTEM" || ent.type === "IFCDISTRIBUTIONCIRCUIT") {
      const longName = extractParamString(ent.args[5]);
      const predef = extractParamString(ent.args[6]);
      if (longName !== undefined) obj["longName"] = longName;
      if (predef !== undefined) obj["predefinedType"] = predef;
    } else if (isSubtypeOf(ent.type, "IFCELEMENT")) {
      const tag = extractParamString(ent.args[7]);
      if (tag !== undefined) obj["tag"] = tag;
      if (ent.type === "IFCDOOR" || ent.type === "IFCDOORSTANDARDCASE") {
        const h = extractParamNumber(ent.args[8]);
        const w = extractParamNumber(ent.args[9]);
        const predef = extractParamString(ent.args[10]);
        const op = extractParamString(ent.args[11]);
        if (h !== undefined) obj["overallHeight"] = h;
        if (w !== undefined) obj["overallWidth"] = w;
        if (predef !== undefined) obj["predefinedType"] = predef;
        if (op !== undefined) obj["operationType"] = op;
      } else if (ent.type === "IFCWINDOW" || ent.type === "IFCWINDOWSTANDARDCASE") {
        const h = extractParamNumber(ent.args[8]);
        const w = extractParamNumber(ent.args[9]);
        const predef = extractParamString(ent.args[10]);
        const part = extractParamString(ent.args[11]);
        if (h !== undefined) obj["overallHeight"] = h;
        if (w !== undefined) obj["overallWidth"] = w;
        if (predef !== undefined) obj["predefinedType"] = predef;
        if (part !== undefined) obj["partitioningType"] = part;
      } else {
        const predef = extractParamString(ent.args[8]);
        if (predef !== undefined) obj["predefinedType"] = predef;
      }
    }

    const placement = buildJsonObjectPlacement(ent, index, placementOwners);
    if (placement) obj["objectPlacement"] = placement;

    const ext = extractExtrusionInfo(ent, index);
    const rep = buildJsonRepresentation(ext);
    if (rep) obj["representation"] = rep;

    if (spatialNode) {
      if (spatialNode.children.length > 0) {
        const relatedObjects: IfcJsonRef[] = [];
        for (const ch of spatialNode.children) {
          const chEnt = index.entitiesById.get(ch.id);
          if (!chEnt) continue;
          relatedObjects.push({ type: toIfcPascalType(chEnt.type), ref: getGuid(chEnt) });
        }
        if (relatedObjects.length > 0) {
          obj["isDecomposedBy"] = [
            {
              type: "IfcRelAggregates",
              globalId: aggRelGuidByParent.get(ent.id) ?? allocateUniqueGuid(undefined, usedGuids),
              relatedObjects,
            },
          ];
        }
      }

      if (spatialNode.containedElementIds.length > 0) {
        const relatedElements: IfcJsonRef[] = [];
        for (const eid of spatialNode.containedElementIds) {
          const eEnt = index.entitiesById.get(eid);
          if (!eEnt) continue;
          relatedElements.push({ type: toIfcPascalType(eEnt.type), ref: getGuid(eEnt) });
        }
        if (relatedElements.length > 0) {
          obj["containsElements"] = [
            {
              type: "IfcRelContainedInSpatialStructure",
              globalId: containRelGuidByStruct.get(ent.id) ?? allocateUniqueGuid(undefined, usedGuids),
              relatedElements,
            },
          ];
        }
      }
    }

    const psets = index.propertySetsByElementId.get(ent.id) ?? [];
    if (psets.length > 0) {
      obj["hasProperties"] = psets.map(buildJsonPropertySet);
    }

    const qtos = index.quantitiesByElementId.get(ent.id) ?? [];
    if (qtos.length > 0) {
      obj["hasQuantities"] = qtos.map(buildJsonQuantitySet);
    }

    const voidOpeningIds = index.voidsByElementId.get(ent.id) ?? [];
    if (voidOpeningIds.length > 0) {
      const voidsElements: Record<string, unknown>[] = [];
      for (const opId of voidOpeningIds) {
        const opEnt = index.entitiesById.get(opId);
        if (!opEnt) continue;
        voidsElements.push({
          type: "IfcRelVoidsElement",
          globalId: voidRelGuidByPair.get(`${ent.id}=>${opId}`) ?? allocateUniqueGuid(undefined, usedGuids),
          relatedOpeningElement: {
            type: toIfcPascalType(opEnt.type),
            ref: getGuid(opEnt),
          },
        });
      }
      if (voidsElements.length > 0) obj["voidsElements"] = voidsElements;
    }

    const fillElemIds = index.fillsByOpeningId.get(ent.id) ?? [];
    if (fillElemIds.length > 0) {
      const fillsElements: Record<string, unknown>[] = [];
      for (const fId of fillElemIds) {
        const fEnt = index.entitiesById.get(fId);
        if (!fEnt) continue;
        fillsElements.push({
          type: "IfcRelFillsElement",
          globalId: fillRelGuidByPair.get(`${ent.id}=>${fId}`) ?? allocateUniqueGuid(undefined, usedGuids),
          relatedBuildingElement: {
            type: toIfcPascalType(fEnt.type),
            ref: getGuid(fEnt),
          },
        });
      }
      if (fillsElements.length > 0) obj["fillsElements"] = fillsElements;
    }

    return obj;
  };

  const emitSpatialRecursive = (node: IfcSpatialNode): void => {
    const ent = index.entitiesById.get(node.id);
    if (ent && !emittedEntityIds.has(ent.id)) {
      emittedEntityIds.add(ent.id);
      data.push(serializeEntity(ent, node));
    }
    for (const ch of node.children) {
      emitSpatialRecursive(ch);
    }
    for (const eid of node.containedElementIds) {
      const eEnt = index.entitiesById.get(eid);
      if (eEnt && !emittedEntityIds.has(eEnt.id)) {
        emittedEntityIds.add(eEnt.id);
        data.push(serializeEntity(eEnt));
      }
    }
  };

  for (const rootNode of index.spatialTree) {
    emitSpatialRecursive(rootNode);
  }

  // Emit remaining openings, ports, systems, or unreached products
  for (const ent of index.entities) {
    if (emittedEntityIds.has(ent.id)) continue;
    if (
      isSubtypeOf(ent.type, "IFCPRODUCT") ||
      isSubtypeOf(ent.type, "IFCDISTRIBUTIONSYSTEM") ||
      ent.type === "IFCDISTRIBUTIONPORT" ||
      ent.type === "IFCSYSTEM" ||
      ent.type === "IFCZONE"
    ) {
      emittedEntityIds.add(ent.id);
      data.push(serializeEntity(ent));
    }
  }

  // Emit IfcRelSpaceBoundary entries
  for (const rel of index.entitiesByType.get("IFCRELSPACEBOUNDARY") ?? []) {
    const spaceId = extractParamRef(rel.args[4]);
    const elemId = extractParamRef(rel.args[5]);
    const spaceEnt = spaceId !== undefined ? index.entitiesById.get(spaceId) : undefined;
    if (!spaceEnt) continue;
    const elemEnt = elemId !== undefined ? index.entitiesById.get(elemId) : undefined;
    data.push({
      type: toIfcPascalType(rel.type),
      globalId: getGuid(rel),
      relatingSpace: { type: toIfcPascalType(spaceEnt.type), ref: getGuid(spaceEnt) },
      ...(elemEnt ? { relatedBuildingElement: { type: toIfcPascalType(elemEnt.type), ref: getGuid(elemEnt) } } : {}),
      physicalOrVirtualBoundary: extractParamString(rel.args[7]) ?? "PHYSICAL",
      internalOrExternalBoundary: extractParamString(rel.args[8]) ?? "INTERNAL",
    });
  }

  // Emit MEP connectivity relationships
  for (const rel of index.entitiesByType.get("IFCRELCONNECTSPORTTOELEMENT") ?? []) {
    const portId = extractParamRef(rel.args[4]);
    const elemId = extractParamRef(rel.args[5]);
    const portEnt = portId !== undefined ? index.entitiesById.get(portId) : undefined;
    const elemEnt = elemId !== undefined ? index.entitiesById.get(elemId) : undefined;
    if (!portEnt || !elemEnt) continue;
    data.push({
      type: "IfcRelConnectsPortToElement",
      globalId: getGuid(rel),
      relatingPort: { type: toIfcPascalType(portEnt.type), ref: getGuid(portEnt) },
      relatedElement: { type: toIfcPascalType(elemEnt.type), ref: getGuid(elemEnt) },
    });
  }

  for (const rel of index.entitiesByType.get("IFCRELCONNECTSPORTS") ?? []) {
    const p1Id = extractParamRef(rel.args[4]);
    const p2Id = extractParamRef(rel.args[5]);
    const p1Ent = p1Id !== undefined ? index.entitiesById.get(p1Id) : undefined;
    const p2Ent = p2Id !== undefined ? index.entitiesById.get(p2Id) : undefined;
    if (!p1Ent || !p2Ent) continue;
    data.push({
      type: "IfcRelConnectsPorts",
      globalId: getGuid(rel),
      relatingPort: { type: toIfcPascalType(p1Ent.type), ref: getGuid(p1Ent) },
      relatedPort: { type: toIfcPascalType(p2Ent.type), ref: getGuid(p2Ent) },
    });
  }

  for (const rel of index.entitiesByType.get("IFCRELASSIGNSTOGROUP") ?? []) {
    const groupId = extractParamRef(rel.args[6]);
    const groupEnt = groupId !== undefined ? index.entitiesById.get(groupId) : undefined;
    if (!groupEnt) continue;
    const relatedObjects: IfcJsonRef[] = [];
    for (const item of extractParamList(rel.args[4])) {
      const objId = extractParamRef(item);
      const objEnt = objId !== undefined ? index.entitiesById.get(objId) : undefined;
      if (objEnt) {
        relatedObjects.push({ type: toIfcPascalType(objEnt.type), ref: getGuid(objEnt) });
      }
    }
    if (relatedObjects.length > 0) {
      data.push({
        type: "IfcRelAssignsToGroup",
        globalId: getGuid(rel),
        relatedObjects,
        relatingGroup: { type: toIfcPascalType(groupEnt.type), ref: getGuid(groupEnt) },
      });
    }
  }

  const root = {
    type: "ifcJSON",
    version: "0.0.1",
    schemaIdentifier: index.schema || "IFC4",
    originatingSystem: index.header.originatingSystem ?? "ModelScript IFC Generator",
    ...(index.header.timeStamp ? { timeStamp: index.header.timeStamp } : {}),
    data,
  };

  return JSON.stringify(root, null, 2);
}

function asJsonRecord(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function asJsonArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function asJsonString(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

function asJsonNumber(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function asVec3(v: unknown): [number, number, number] | undefined {
  if (!Array.isArray(v) || v.length === 0) return undefined;
  return [asJsonNumber(v[0]) ?? 0, asJsonNumber(v[1]) ?? 0, asJsonNumber(v[2]) ?? 0];
}

function extractRefGuid(v: unknown): string | undefined {
  if (typeof v === "string") return v;
  const rec = asJsonRecord(v);
  if (!rec) return undefined;
  return asJsonString(rec["ref"]) ?? asJsonString(rec["globalId"]);
}

function parseJsonPlacement(raw: unknown): NormalizedPlacement | undefined {
  const rec = asJsonRecord(raw);
  if (!rec) return undefined;
  const relTo = asJsonRecord(rec["placementRelTo"]);
  const relativeToGuid = relTo ? extractRefGuid(relTo) : undefined;
  const relPlace = asJsonRecord(rec["relativePlacement"]);
  const locObj = relPlace ? asJsonRecord(relPlace["location"]) : undefined;
  const location = asVec3(locObj?.["coordinates"] ?? relPlace?.["location"]) ?? [0, 0, 0];
  const axObj = relPlace ? asJsonRecord(relPlace["axis"]) : undefined;
  const axis = asVec3(axObj?.["directionRatios"]);
  const refObj = relPlace ? asJsonRecord(relPlace["refDirection"]) : undefined;
  const refDirection = asVec3(refObj?.["directionRatios"]);
  return {
    ...(relativeToGuid ? { relativeToGuid } : {}),
    location,
    ...(axis ? { axis } : {}),
    ...(refDirection ? { refDirection } : {}),
  };
}

function parseJsonExtrusion(raw: unknown): NormalizedExtrusion | undefined {
  const repRec = asJsonRecord(raw);
  if (!repRec) return undefined;
  const reps = asJsonArray(repRec["representations"]);
  for (const r of reps) {
    const sRep = asJsonRecord(r);
    if (!sRep) continue;
    for (const item of asJsonArray(sRep["items"])) {
      const solid = asJsonRecord(item);
      if (!solid) continue;
      const depth = asJsonNumber(solid["depth"]);
      if (depth === undefined || depth <= 0) continue;
      const swept = asJsonRecord(solid["sweptArea"]);
      if (!swept) continue;
      const sweptType = toIfcUpperType(asJsonString(swept["type"]) ?? "");
      const profileType: "AREA" | "CURVE" =
        asJsonString(swept["profileType"])?.toUpperCase() === "CURVE" ? "CURVE" : "AREA";
      const profileName = asJsonString(swept["profileName"]);
      const dirRec = asJsonRecord(solid["extrudedDirection"]);
      const extrudedDirection = asVec3(dirRec?.["directionRatios"]) ?? [0, 0, 1];
      const posRec = asJsonRecord(solid["position"]);
      const posLocRec = posRec ? asJsonRecord(posRec["location"]) : undefined;
      const positionLocation = asVec3(posLocRec?.["coordinates"]);

      if (sweptType === "IFCCIRCLEPROFILEDEF") {
        const radius = asJsonNumber(swept["radius"]);
        if (radius !== undefined && radius > 0) {
          return {
            ...(positionLocation ? { positionLocation } : {}),
            extrudedDirection,
            depth,
            profileType,
            ...(profileName ? { profileName } : {}),
            profileKind: "circle",
            radius,
          };
        }
      } else {
        const xDim = asJsonNumber(swept["xDim"]);
        const yDim = asJsonNumber(swept["yDim"]);
        if (xDim !== undefined && yDim !== undefined && xDim > 0 && yDim > 0) {
          return {
            ...(positionLocation ? { positionLocation } : {}),
            extrudedDirection,
            depth,
            profileType,
            ...(profileName ? { profileName } : {}),
            profileKind: "rectangle",
            xDim,
            yDim,
          };
        }
      }
    }
  }
  return undefined;
}

function parseJsonPropertySet(
  raw: unknown,
  psetsByGuid: Map<string, Record<string, unknown>>,
): NormalizedPropertySet | undefined {
  const rec = asJsonRecord(raw);
  if (!rec) return undefined;
  const resolved = rec["ref"] ? (psetsByGuid.get(String(rec["ref"])) ?? rec) : rec;
  const name = asJsonString(resolved["name"]) ?? "Pset_Custom";
  const globalId = asJsonString(resolved["globalId"]);
  const description = asJsonString(resolved["description"]);
  const rawProps = asJsonArray(resolved["hasProperties"]);
  const properties: NormalizedProperty[] = [];

  for (const p of rawProps) {
    const pRec = asJsonRecord(p);
    if (!pRec) continue;
    const propName = asJsonString(pRec["name"]);
    if (!propName) continue;
    const nomRec = asJsonRecord(pRec["nominalValue"]);
    let value: string | number | boolean | null = null;
    let valueType: string | undefined;
    if (nomRec) {
      valueType = asJsonString(nomRec["type"]);
      const rawVal = nomRec["value"];
      if (typeof rawVal === "string" || typeof rawVal === "number" || typeof rawVal === "boolean") {
        value = rawVal;
      }
    } else if (
      typeof pRec["value"] === "string" ||
      typeof pRec["value"] === "number" ||
      typeof pRec["value"] === "boolean"
    ) {
      value = pRec["value"];
      valueType = asJsonString(pRec["valueType"]);
    }
    properties.push({
      name: propName,
      ...(asJsonString(pRec["description"]) ? { description: asJsonString(pRec["description"]) } : {}),
      value,
      ...(valueType ? { valueType } : {}),
    });
  }

  return {
    ...(globalId ? { globalId } : {}),
    name,
    ...(description ? { description } : {}),
    properties,
  };
}

function parseJsonQuantitySet(
  raw: unknown,
  qtosByGuid: Map<string, Record<string, unknown>>,
): NormalizedQuantitySet | undefined {
  const rec = asJsonRecord(raw);
  if (!rec) return undefined;
  const resolved = rec["ref"] ? (qtosByGuid.get(String(rec["ref"])) ?? rec) : rec;
  const name = asJsonString(resolved["name"]) ?? "Qto_BaseQuantities";
  const globalId = asJsonString(resolved["globalId"]);
  const description = asJsonString(resolved["description"]);
  const methodOfMeasurement = asJsonString(resolved["methodOfMeasurement"]);
  const rawQtys = asJsonArray(resolved["quantities"] ?? resolved["hasQuantities"]);
  const quantities: NormalizedQuantity[] = [];

  for (const q of rawQtys) {
    const qRec = asJsonRecord(q);
    if (!qRec) continue;
    const qName = asJsonString(qRec["name"]);
    if (!qName) continue;
    const qType = asJsonString(qRec["type"]) ?? qName;
    const kind = inferQuantityKind(qType);
    const val =
      asJsonNumber(qRec["areaValue"]) ??
      asJsonNumber(qRec["volumeValue"]) ??
      asJsonNumber(qRec["lengthValue"]) ??
      asJsonNumber(qRec["countValue"]) ??
      asJsonNumber(qRec["weightValue"]) ??
      asJsonNumber(qRec["timeValue"]) ??
      asJsonNumber(qRec["value"]);
    if (val === undefined) continue;
    quantities.push({
      name: qName,
      kind,
      value: val,
      ...(asJsonString(qRec["description"]) ? { description: asJsonString(qRec["description"]) } : {}),
    });
  }

  return {
    ...(globalId ? { globalId } : {}),
    name,
    ...(description ? { description } : {}),
    ...(methodOfMeasurement ? { methodOfMeasurement } : {}),
    quantities,
  };
}

/**
 * Parses a buildingSMART `ifcJSON 4` JSON string and reconstructs a valid,
 * lint-clean ISO 10303-21 IFC4 SPF document.
 */
export function importIfcJsonToSpf(jsonText: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err) {
    throw new Error(`Invalid ifcJSON: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }

  const root = asJsonRecord(parsed);
  if (!root || !Array.isArray(root["data"])) {
    throw new Error("Invalid ifcJSON: expected root object with 'data' array.");
  }

  const model = createEmptyModel();
  model.schemaIdentifier = normalizeSchemaIdentifier(asJsonString(root["schemaIdentifier"]));
  model.originatingSystem = asJsonString(root["originatingSystem"]);
  model.timeStamp = asJsonString(root["timeStamp"]);

  const rawData = root["data"] as unknown[];
  const topPsetsByGuid = new Map<string, Record<string, unknown>>();
  const topQtosByGuid = new Map<string, Record<string, unknown>>();

  for (const item of rawData) {
    const rec = asJsonRecord(item);
    if (!rec) continue;
    const upperType = toIfcUpperType(asJsonString(rec["type"]) ?? "");
    const guid = asJsonString(rec["globalId"]);
    if (!guid) continue;
    if (upperType === "IFCPROPERTYSET") topPsetsByGuid.set(guid, rec);
    else if (upperType === "IFCELEMENTQUANTITY") topQtosByGuid.set(guid, rec);
  }

  const processNodeRecord = (rec: Record<string, unknown>): string | undefined => {
    const rawType = asJsonString(rec["type"]);
    if (!rawType) return undefined;
    const upperType = toIfcUpperType(rawType);
    const refOnly = asJsonString(rec["ref"]);
    if (refOnly) return refOnly;

    if (upperType === "IFCRELAGGREGATES") {
      const relatingGuid = extractRefGuid(rec["relatingObject"]);
      const relatedGuids = asJsonArray(rec["relatedObjects"])
        .map((c) => {
          const cRec = asJsonRecord(c);
          if (cRec && !cRec["ref"]) return processNodeRecord(cRec);
          return extractRefGuid(c);
        })
        .filter((g): g is string => Boolean(g));
      if (relatingGuid && relatedGuids.length > 0) {
        model.aggregates.push({
          globalId: asJsonString(rec["globalId"]),
          relatingGuid,
          relatedGuids,
        });
      }
      return undefined;
    }

    if (upperType === "IFCRELCONTAINEDINSPATIALSTRUCTURE") {
      const structureGuid = extractRefGuid(rec["relatingStructure"]);
      const elementGuids = asJsonArray(rec["relatedElements"])
        .map((c) => {
          const cRec = asJsonRecord(c);
          if (cRec && !cRec["ref"]) return processNodeRecord(cRec);
          return extractRefGuid(c);
        })
        .filter((g): g is string => Boolean(g));
      if (structureGuid && elementGuids.length > 0) {
        model.containments.push({
          globalId: asJsonString(rec["globalId"]),
          structureGuid,
          elementGuids,
        });
      }
      return undefined;
    }

    if (upperType === "IFCRELVOIDSELEMENT") {
      const hostGuid = extractRefGuid(rec["relatingBuildingElement"]);
      const openingGuid = extractRefGuid(rec["relatedOpeningElement"]);
      if (hostGuid && openingGuid) {
        model.voids.push({ globalId: asJsonString(rec["globalId"]), hostGuid, openingGuid });
      }
      return undefined;
    }

    if (upperType === "IFCRELFILLSELEMENT") {
      const openingGuid = extractRefGuid(rec["relatingOpeningElement"]);
      const fillingGuid = extractRefGuid(rec["relatedBuildingElement"]);
      if (openingGuid && fillingGuid) {
        model.fills.push({ globalId: asJsonString(rec["globalId"]), openingGuid, fillingGuid });
      }
      return undefined;
    }

    if (
      upperType === "IFCRELSPACEBOUNDARY" ||
      upperType === "IFCRELSPACEBOUNDARY1STLEVEL" ||
      upperType === "IFCRELSPACEBOUNDARY2NDLEVEL"
    ) {
      const spaceGuid = extractRefGuid(rec["relatingSpace"]);
      if (spaceGuid) {
        model.spaceBoundaries.push({
          globalId: asJsonString(rec["globalId"]),
          spaceGuid,
          relatedElementGuid: extractRefGuid(rec["relatedBuildingElement"]),
          physicalOrVirtual: asJsonString(rec["physicalOrVirtualBoundary"]) ?? "PHYSICAL",
          internalOrExternal: asJsonString(rec["internalOrExternalBoundary"]) ?? "INTERNAL",
        });
      }
      return undefined;
    }

    if (upperType === "IFCRELDEFINESBYPROPERTIES") {
      const targets = asJsonArray(rec["relatedObjects"])
        .map(extractRefGuid)
        .filter((g): g is string => Boolean(g));
      const propDef = asJsonRecord(rec["relatingPropertyDefinition"]);
      if (propDef && targets.length > 0) {
        const defType = toIfcUpperType(asJsonString(propDef["type"]) ?? "");
        const pset = defType !== "IFCELEMENTQUANTITY" ? parseJsonPropertySet(propDef, topPsetsByGuid) : undefined;
        const qto = defType === "IFCELEMENTQUANTITY" ? parseJsonQuantitySet(propDef, topQtosByGuid) : undefined;
        for (const tGuid of targets) {
          const targetObj = model.objectsByGuid.get(tGuid);
          if (targetObj) {
            if (pset) targetObj.propertySets.push(pset);
            if (qto) targetObj.quantitySets.push(qto);
          }
        }
      }
      return undefined;
    }

    if (upperType === "IFCRELCONNECTSPORTTOELEMENT") {
      const portGuid = extractRefGuid(rec["relatingPort"]);
      const elementGuid = extractRefGuid(rec["relatedElement"]);
      if (portGuid && elementGuid) {
        model.portToElement.push({ globalId: asJsonString(rec["globalId"]), portGuid, elementGuid });
      }
      return undefined;
    }

    if (upperType === "IFCRELCONNECTSPORTS") {
      const relatingPortGuid = extractRefGuid(rec["relatingPort"]);
      const relatedPortGuid = extractRefGuid(rec["relatedPort"]);
      if (relatingPortGuid && relatedPortGuid) {
        model.portToPort.push({
          globalId: asJsonString(rec["globalId"]),
          relatingPortGuid,
          relatedPortGuid,
        });
      }
      return undefined;
    }

    if (upperType === "IFCRELASSIGNSTOGROUP") {
      const groupGuid = extractRefGuid(rec["relatingGroup"]);
      const elementGuids = asJsonArray(rec["relatedObjects"])
        .map(extractRefGuid)
        .filter((g): g is string => Boolean(g));
      if (groupGuid && elementGuids.length > 0) {
        model.groupAssigns.push({
          globalId: asJsonString(rec["globalId"]),
          groupGuid,
          elementGuids,
        });
      }
      return undefined;
    }

    if (upperType === "IFCPROPERTYSET" || upperType === "IFCELEMENTQUANTITY") {
      return undefined;
    }

    const globalId = asJsonString(rec["globalId"]) ?? generateIfcGuid();
    const propertySets: NormalizedPropertySet[] = [];
    const quantitySets: NormalizedQuantitySet[] = [];

    for (const psRaw of asJsonArray(rec["hasProperties"])) {
      const ps = parseJsonPropertySet(psRaw, topPsetsByGuid);
      if (ps) propertySets.push(ps);
    }
    for (const qRaw of asJsonArray(rec["hasQuantities"])) {
      const qto = parseJsonQuantitySet(qRaw, topQtosByGuid);
      if (qto) quantitySets.push(qto);
    }
    for (const defRaw of asJsonArray(rec["isDefinedBy"])) {
      const defRec = asJsonRecord(defRaw);
      const propDef = defRec ? (defRec["relatingPropertyDefinition"] ?? defRec) : undefined;
      const pRec = asJsonRecord(propDef);
      if (!pRec) continue;
      const dType = toIfcUpperType(asJsonString(pRec["type"]) ?? "");
      if (dType === "IFCELEMENTQUANTITY") {
        const qto = parseJsonQuantitySet(pRec, topQtosByGuid);
        if (qto) quantitySets.push(qto);
      } else {
        const ps = parseJsonPropertySet(pRec, topPsetsByGuid);
        if (ps) propertySets.push(ps);
      }
    }

    const normObj: NormalizedObject = {
      ifcClass: upperType,
      globalId,
      name: asJsonString(rec["name"]),
      description: asJsonString(rec["description"]),
      objectType: asJsonString(rec["objectType"]),
      longName: asJsonString(rec["longName"]),
      phase: asJsonString(rec["phase"]),
      compositionType: asJsonString(rec["compositionType"]),
      interiorOrExteriorSpace: asJsonString(rec["interiorOrExteriorSpace"]),
      elevation: asJsonNumber(rec["elevation"]),
      elevationOfRefHeight: asJsonNumber(rec["elevationOfRefHeight"]),
      elevationOfTerrain: asJsonNumber(rec["elevationOfTerrain"]),
      refElevation: asJsonNumber(rec["refElevation"]),
      elevationWithFlooring: asJsonNumber(rec["elevationWithFlooring"]),
      tag: asJsonString(rec["tag"]),
      predefinedType: asJsonString(rec["predefinedType"]),
      operationType: asJsonString(rec["operationType"]),
      partitioningType: asJsonString(rec["partitioningType"]),
      overallHeight: asJsonNumber(rec["overallHeight"]),
      overallWidth: asJsonNumber(rec["overallWidth"]),
      flowDirection: asJsonString(rec["flowDirection"]),
      systemType: asJsonString(rec["systemType"]),
      placement: parseJsonPlacement(rec["objectPlacement"]),
      extrusion: parseJsonExtrusion(rec["representation"]),
      propertySets,
      quantitySets,
    };
    addObjectToModel(model, normObj);

    // Inline relationships on the object
    for (const decRaw of asJsonArray(rec["isDecomposedBy"])) {
      const decRec = asJsonRecord(decRaw);
      if (!decRec) continue;
      const relatedGuids = asJsonArray(decRec["relatedObjects"])
        .map((c) => {
          const cRec = asJsonRecord(c);
          if (cRec && !cRec["ref"]) return processNodeRecord(cRec);
          return extractRefGuid(c);
        })
        .filter((g): g is string => Boolean(g));
      if (relatedGuids.length > 0) {
        model.aggregates.push({
          globalId: asJsonString(decRec["globalId"]),
          relatingGuid: globalId,
          relatedGuids,
        });
      }
    }

    for (const contRaw of asJsonArray(rec["containsElements"])) {
      const contRec = asJsonRecord(contRaw);
      if (!contRec) continue;
      const elementGuids = asJsonArray(contRec["relatedElements"])
        .map((c) => {
          const cRec = asJsonRecord(c);
          if (cRec && !cRec["ref"]) return processNodeRecord(cRec);
          return extractRefGuid(c);
        })
        .filter((g): g is string => Boolean(g));
      if (elementGuids.length > 0) {
        model.containments.push({
          globalId: asJsonString(contRec["globalId"]),
          structureGuid: globalId,
          elementGuids,
        });
      }
    }

    for (const vRaw of asJsonArray(rec["voidsElements"] ?? rec["hasOpenings"])) {
      const vRec = asJsonRecord(vRaw);
      if (!vRec) continue;
      const opVal = vRec["relatedOpeningElement"];
      const opRec = asJsonRecord(opVal);
      const opGuid = opRec && !opRec["ref"] ? processNodeRecord(opRec) : extractRefGuid(opVal);
      if (opGuid) {
        model.voids.push({
          globalId: asJsonString(vRec["globalId"]),
          hostGuid: globalId,
          openingGuid: opGuid,
        });
      }
    }

    for (const fRaw of asJsonArray(rec["fillsElements"] ?? rec["hasFillings"])) {
      const fRec = asJsonRecord(fRaw);
      if (!fRec) continue;
      const fillVal = fRec["relatedBuildingElement"];
      const fillRec = asJsonRecord(fillVal);
      const fillGuid = fillRec && !fillRec["ref"] ? processNodeRecord(fillRec) : extractRefGuid(fillVal);
      if (fillGuid) {
        model.fills.push({
          globalId: asJsonString(fRec["globalId"]),
          openingGuid: globalId,
          fillingGuid: fillGuid,
        });
      }
    }

    for (const sbRaw of asJsonArray(rec["boundedBy"])) {
      const sbRec = asJsonRecord(sbRaw);
      if (!sbRec) continue;
      model.spaceBoundaries.push({
        globalId: asJsonString(sbRec["globalId"]),
        spaceGuid: globalId,
        relatedElementGuid: extractRefGuid(sbRec["relatedBuildingElement"]),
        physicalOrVirtual: asJsonString(sbRec["physicalOrVirtualBoundary"]) ?? "PHYSICAL",
        internalOrExternal: asJsonString(sbRec["internalOrExternalBoundary"]) ?? "INTERNAL",
      });
    }

    return globalId;
  };

  for (const item of rawData) {
    const rec = asJsonRecord(item);
    if (rec) processNodeRecord(rec);
  }

  return emitNormalizedIfcToSpf(model);
}

// ============================================================================
// ISO 10303-28 ifcXML4 Exporter
// ============================================================================

function escapeXmlText(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const ch = value.charCodeAt(i);
    if (ch === 38 /* & */) out += "&amp;";
    else if (ch === 60 /* < */) out += "&lt;";
    else if (ch === 62 /* > */) out += "&gt;";
    else if (ch === 34 /* " */) out += "&quot;";
    else if (ch === 39 /* ' */) out += "&apos;";
    else out += value[i]!;
  }
  return out;
}

function formatXmlAttr(name: string, value: string | number | boolean | undefined): string {
  if (value === undefined) return "";
  return ` ${name}="${escapeXmlText(String(value))}"`;
}

function formatXmlNum(n: number): string {
  if (!Number.isFinite(n)) return "0";
  const clean = Math.abs(n) < 1e-12 ? 0 : n;
  const rounded = Math.abs(clean) >= 1e-9 && Math.abs(clean) < 1e12 ? Number(clean.toFixed(9)) : clean;
  return String(rounded);
}

/**
 * Exports an indexed IFC document (`IfcDocumentIndex`) to ISO 10303-28 `ifcXML4` XML text.
 */
export function exportIfcToIfcXml(index: IfcDocumentIndex): string {
  const usedGuids = new Set<string>();
  const guidByEntityId = new Map<number, string>();
  const placementOwners = buildPlacementOwnerMap(index);

  const getGuid = (ent: IfcEntityRecord): string => {
    const existing = guidByEntityId.get(ent.id);
    if (existing) return existing;
    const raw = extractParamString(ent.args[0]);
    const guid = allocateUniqueGuid(raw, usedGuids);
    guidByEntityId.set(ent.id, guid);
    return guid;
  };

  for (const ent of index.entities) {
    if (isSubtypeOf(ent.type, "IFCROOT")) {
      getGuid(ent);
    }
  }

  const xmlId = (entityId: number): string => `i${entityId}`;

  const aggRelGuidByParent = new Map<number, string>();
  for (const rel of index.entitiesByType.get("IFCRELAGGREGATES") ?? []) {
    const pId = extractParamRef(rel.args[4]);
    if (pId !== undefined && !aggRelGuidByParent.has(pId)) {
      aggRelGuidByParent.set(pId, getGuid(rel));
    }
  }

  const containRelGuidByStruct = new Map<number, string>();
  for (const rel of index.entitiesByType.get("IFCRELCONTAINEDINSPATIALSTRUCTURE") ?? []) {
    const sId = extractParamRef(rel.args[5]);
    if (sId !== undefined && !containRelGuidByStruct.has(sId)) {
      containRelGuidByStruct.set(sId, getGuid(rel));
    }
  }

  const voidRelGuidByPair = new Map<string, string>();
  for (const rel of index.entitiesByType.get("IFCRELVOIDSELEMENT") ?? []) {
    const hId = extractParamRef(rel.args[4]);
    const oId = extractParamRef(rel.args[5]);
    if (hId !== undefined && oId !== undefined) {
      voidRelGuidByPair.set(`${hId}=>${oId}`, getGuid(rel));
    }
  }

  const fillRelGuidByPair = new Map<string, string>();
  for (const rel of index.entitiesByType.get("IFCRELFILLSELEMENT") ?? []) {
    const oId = extractParamRef(rel.args[4]);
    const fId = extractParamRef(rel.args[5]);
    if (oId !== undefined && fId !== undefined) {
      fillRelGuidByPair.set(`${oId}=>${fId}`, getGuid(rel));
    }
  }

  const lines: string[] = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<ifc:ifcXML xmlns:ifc="http://www.buildingsmart-tech.org/ifc/IFC4/Add2TC1" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">',
  ];

  // Header metadata
  lines.push("  <header>");
  lines.push(`    <name>${escapeXmlText(index.header.fileName ?? "model.ifc")}</name>`);
  lines.push(`    <time_stamp>${escapeXmlText(index.header.timeStamp ?? "2026-12-06T00:00:00")}</time_stamp>`);
  lines.push(`    <author>${escapeXmlText(index.header.author ?? "ModelScript")}</author>`);
  lines.push(`    <organization>${escapeXmlText(index.header.organization ?? "ModelScript AEC")}</organization>`);
  lines.push(
    `    <preprocessor_version>${escapeXmlText(index.header.preprocessorVersion ?? "IfcEngine 4.0")}</preprocessor_version>`,
  );
  lines.push(
    `    <originating_system>${escapeXmlText(index.header.originatingSystem ?? "ModelScript IFC Generator")}</originating_system>`,
  );
  lines.push(`    <documentation>${escapeXmlText(index.schema || "IFC4")}</documentation>`);
  lines.push("  </header>");

  const sharedPsets = new Map<number, IfcPropertySet>();
  const sharedQtos = new Map<number, IfcQuantitySet>();
  const emittedEntityIds = new Set<number>();

  const spaceBoundariesBySpaceId = new Map<number, IfcEntityRecord[]>();
  for (const rel of index.entitiesByType.get("IFCRELSPACEBOUNDARY") ?? []) {
    const sId = extractParamRef(rel.args[4]);
    if (sId === undefined) continue;
    let list = spaceBoundariesBySpaceId.get(sId);
    if (!list) {
      list = [];
      spaceBoundariesBySpaceId.set(sId, list);
    }
    list.push(rel);
  }

  const emitPlacementXml = (ent: IfcEntityRecord, indent: string): void => {
    const info = extractPlacementInfo(ent, index, placementOwners);
    if (!info) return;
    lines.push(`${indent}<ObjectPlacement>`);
    lines.push(
      `${indent}  <IfcLocalPlacement${formatXmlAttr("id", info.placementId ? xmlId(info.placementId) : undefined)}>`,
    );
    if (info.parentPlacementId !== undefined) {
      lines.push(`${indent}    <PlacementRelTo href="#${xmlId(info.parentPlacementId)}" />`);
    }
    lines.push(`${indent}    <RelativePlacement>`);
    lines.push(`${indent}      <IfcAxis2Placement3D>`);
    lines.push(`${indent}        <Location>`);
    lines.push(`${indent}          <IfcCartesianPoint Coordinates="${info.location.map(formatXmlNum).join(" ")}" />`);
    lines.push(`${indent}        </Location>`);
    if (info.axis) {
      lines.push(`${indent}        <Axis>`);
      lines.push(`${indent}          <IfcDirection DirectionRatios="${info.axis.map(formatXmlNum).join(" ")}" />`);
      lines.push(`${indent}        </Axis>`);
    }
    if (info.refDirection) {
      lines.push(`${indent}        <RefDirection>`);
      lines.push(
        `${indent}          <IfcDirection DirectionRatios="${info.refDirection.map(formatXmlNum).join(" ")}" />`,
      );
      lines.push(`${indent}        </RefDirection>`);
    }
    lines.push(`${indent}      </IfcAxis2Placement3D>`);
    lines.push(`${indent}    </RelativePlacement>`);
    lines.push(`${indent}  </IfcLocalPlacement>`);
    lines.push(`${indent}</ObjectPlacement>`);
  };

  const emitRepresentationXml = (ent: IfcEntityRecord, indent: string): void => {
    const ext = extractExtrusionInfo(ent, index);
    if (!ext) return;
    lines.push(`${indent}<Representation>`);
    lines.push(`${indent}  <IfcProductDefinitionShape>`);
    lines.push(`${indent}    <Representations>`);
    lines.push(
      `${indent}      <IfcShapeRepresentation RepresentationIdentifier="Body" RepresentationType="SweptSolid">`,
    );
    lines.push(`${indent}        <Items>`);
    lines.push(`${indent}          <IfcExtrudedAreaSolid Depth="${formatXmlNum(ext.depth)}">`);
    lines.push(`${indent}            <SweptArea>`);
    if (ext.profileKind === "circle") {
      lines.push(
        `${indent}              <IfcCircleProfileDef ProfileType="${ext.profileType.toLowerCase()}"${formatXmlAttr("ProfileName", ext.profileName)} Radius="${formatXmlNum(ext.radius ?? 0.2)}" />`,
      );
    } else {
      lines.push(
        `${indent}              <IfcRectangleProfileDef ProfileType="${ext.profileType.toLowerCase()}"${formatXmlAttr("ProfileName", ext.profileName)} XDim="${formatXmlNum(ext.xDim ?? 1)}" YDim="${formatXmlNum(ext.yDim ?? 0.2)}" />`,
      );
    }
    lines.push(`${indent}            </SweptArea>`);
    if (ext.positionLocation) {
      lines.push(`${indent}            <Position>`);
      lines.push(`${indent}              <IfcAxis2Placement3D>`);
      lines.push(
        `${indent}                <Location><IfcCartesianPoint Coordinates="${ext.positionLocation.map(formatXmlNum).join(" ")}" /></Location>`,
      );
      lines.push(`${indent}              </IfcAxis2Placement3D>`);
      lines.push(`${indent}            </Position>`);
    }
    lines.push(`${indent}            <ExtrudedDirection>`);
    lines.push(
      `${indent}              <IfcDirection DirectionRatios="${ext.extrudedDirection.map(formatXmlNum).join(" ")}" />`,
    );
    lines.push(`${indent}            </ExtrudedDirection>`);
    lines.push(`${indent}          </IfcExtrudedAreaSolid>`);
    lines.push(`${indent}        </Items>`);
    lines.push(`${indent}      </IfcShapeRepresentation>`);
    lines.push(`${indent}    </Representations>`);
    lines.push(`${indent}  </IfcProductDefinitionShape>`);
    lines.push(`${indent}</Representation>`);
  };

  const emitPropertyAndQuantityLinks = (ent: IfcEntityRecord, indent: string): void => {
    const psets = index.propertySetsByElementId.get(ent.id) ?? [];
    const qtos = index.quantitiesByElementId.get(ent.id) ?? [];
    if (psets.length === 0 && qtos.length === 0) return;

    lines.push(`${indent}<IsDefinedBy>`);
    for (const ps of psets) {
      sharedPsets.set(ps.id, ps);
      lines.push(
        `${indent}  <IfcRelDefinesByProperties GlobalId="${escapeXmlText(allocateUniqueGuid(undefined, usedGuids))}">`,
      );
      lines.push(`${indent}    <RelatingPropertyDefinition>`);
      lines.push(`${indent}      <IfcPropertySet ref="${xmlId(ps.id)}" />`);
      lines.push(`${indent}    </RelatingPropertyDefinition>`);
      lines.push(`${indent}  </IfcRelDefinesByProperties>`);
    }
    for (const qto of qtos) {
      sharedQtos.set(qto.id, qto);
      lines.push(
        `${indent}  <IfcRelDefinesByProperties GlobalId="${escapeXmlText(allocateUniqueGuid(undefined, usedGuids))}">`,
      );
      lines.push(`${indent}    <RelatingPropertyDefinition>`);
      lines.push(`${indent}      <IfcElementQuantity ref="${xmlId(qto.id)}" />`);
      lines.push(`${indent}    </RelatingPropertyDefinition>`);
      lines.push(`${indent}  </IfcRelDefinesByProperties>`);
    }
    lines.push(`${indent}</IsDefinedBy>`);
  };

  const buildEntityAttrs = (ent: IfcEntityRecord): string => {
    const guid = getGuid(ent);
    let attrs =
      formatXmlAttr("id", xmlId(ent.id)) +
      formatXmlAttr("GlobalId", guid) +
      formatXmlAttr("Name", extractParamString(ent.args[2])) +
      formatXmlAttr("Description", extractParamString(ent.args[3])) +
      formatXmlAttr("ObjectType", extractParamString(ent.args[4]));

    if (ent.type === "IFCPROJECT" || ent.type === "IFCPROJECTLIBRARY") {
      attrs += formatXmlAttr("LongName", extractParamString(ent.args[5]));
      attrs += formatXmlAttr("Phase", extractParamString(ent.args[6]));
    } else if (isSubtypeOf(ent.type, "IFCSPATIALELEMENT")) {
      attrs += formatXmlAttr("LongName", extractParamString(ent.args[7]));
      const comp = extractParamString(ent.args[8]);
      if (comp) attrs += formatXmlAttr("CompositionType", comp.toLowerCase());
      if (ent.type === "IFCBUILDINGSTOREY") {
        const elev = extractParamNumber(ent.args[9]);
        if (elev !== undefined) attrs += formatXmlAttr("Elevation", formatXmlNum(elev));
      } else if (ent.type === "IFCSPACE") {
        const ioe = extractParamString(ent.args[9]);
        if (ioe) attrs += formatXmlAttr("InteriorOrExteriorSpace", ioe.toLowerCase());
        const ewf = extractParamNumber(ent.args[10]);
        if (ewf !== undefined) attrs += formatXmlAttr("ElevationWithFlooring", formatXmlNum(ewf));
      } else if (ent.type === "IFCSITE") {
        const refElev = extractParamNumber(ent.args[11]);
        if (refElev !== undefined) attrs += formatXmlAttr("RefElevation", formatXmlNum(refElev));
      } else if (ent.type === "IFCBUILDING") {
        const eRef = extractParamNumber(ent.args[9]);
        const eTer = extractParamNumber(ent.args[10]);
        if (eRef !== undefined) attrs += formatXmlAttr("ElevationOfRefHeight", formatXmlNum(eRef));
        if (eTer !== undefined) attrs += formatXmlAttr("ElevationOfTerrain", formatXmlNum(eTer));
      }
    } else if (ent.type === "IFCDISTRIBUTIONPORT") {
      const fd = extractParamString(ent.args[7]);
      const pt = extractParamString(ent.args[8]);
      const st = extractParamString(ent.args[9]);
      if (fd) attrs += formatXmlAttr("FlowDirection", fd.toLowerCase());
      if (pt) attrs += formatXmlAttr("PredefinedType", pt.toLowerCase());
      if (st) attrs += formatXmlAttr("SystemType", st.toLowerCase());
    } else if (ent.type === "IFCDISTRIBUTIONSYSTEM" || ent.type === "IFCDISTRIBUTIONCIRCUIT") {
      attrs += formatXmlAttr("LongName", extractParamString(ent.args[5]));
      const pt = extractParamString(ent.args[6]);
      if (pt) attrs += formatXmlAttr("PredefinedType", pt.toLowerCase());
    } else if (isSubtypeOf(ent.type, "IFCELEMENT")) {
      attrs += formatXmlAttr("Tag", extractParamString(ent.args[7]));
      if (ent.type === "IFCDOOR" || ent.type === "IFCDOORSTANDARDCASE") {
        const h = extractParamNumber(ent.args[8]);
        const w = extractParamNumber(ent.args[9]);
        const pt = extractParamString(ent.args[10]);
        const op = extractParamString(ent.args[11]);
        if (h !== undefined) attrs += formatXmlAttr("OverallHeight", formatXmlNum(h));
        if (w !== undefined) attrs += formatXmlAttr("OverallWidth", formatXmlNum(w));
        if (pt) attrs += formatXmlAttr("PredefinedType", pt.toLowerCase());
        if (op) attrs += formatXmlAttr("OperationType", op.toLowerCase());
      } else if (ent.type === "IFCWINDOW" || ent.type === "IFCWINDOWSTANDARDCASE") {
        const h = extractParamNumber(ent.args[8]);
        const w = extractParamNumber(ent.args[9]);
        const pt = extractParamString(ent.args[10]);
        const part = extractParamString(ent.args[11]);
        if (h !== undefined) attrs += formatXmlAttr("OverallHeight", formatXmlNum(h));
        if (w !== undefined) attrs += formatXmlAttr("OverallWidth", formatXmlNum(w));
        if (pt) attrs += formatXmlAttr("PredefinedType", pt.toLowerCase());
        if (part) attrs += formatXmlAttr("PartitioningType", part.toLowerCase());
      } else {
        const pt = extractParamString(ent.args[8]);
        if (pt) attrs += formatXmlAttr("PredefinedType", pt.toLowerCase());
      }
    }
    return attrs;
  };

  const emitElementXml = (ent: IfcEntityRecord, indent: string, spatialNode?: IfcSpatialNode): void => {
    emittedEntityIds.add(ent.id);
    const tag = toIfcPascalType(ent.type);
    const attrs = buildEntityAttrs(ent);
    lines.push(`${indent}<${tag}${attrs}>`);

    emitPlacementXml(ent, `${indent}  `);
    emitRepresentationXml(ent, `${indent}  `);
    emitPropertyAndQuantityLinks(ent, `${indent}  `);

    // Voids / Openings (IfcRelVoidsElement -> IfcOpeningElement -> IfcRelFillsElement -> ref to filling)
    const voidOpenings = index.voidsByElementId.get(ent.id) ?? [];
    if (voidOpenings.length > 0) {
      lines.push(`${indent}  <HasOpenings>`);
      for (const opId of voidOpenings) {
        const opEnt = index.entitiesById.get(opId);
        if (!opEnt) continue;
        emittedEntityIds.add(opEnt.id);
        const relGuid = voidRelGuidByPair.get(`${ent.id}=>${opId}`) ?? allocateUniqueGuid(undefined, usedGuids);
        lines.push(`${indent}    <IfcRelVoidsElement GlobalId="${escapeXmlText(relGuid)}">`);
        lines.push(`${indent}      <RelatedOpeningElement>`);
        lines.push(`${indent}        <${toIfcPascalType(opEnt.type)}${buildEntityAttrs(opEnt)}>`);
        emitPlacementXml(opEnt, `${indent}          `);
        emitRepresentationXml(opEnt, `${indent}          `);
        emitPropertyAndQuantityLinks(opEnt, `${indent}          `);
        const fillings = index.fillsByOpeningId.get(opEnt.id) ?? [];
        if (fillings.length > 0) {
          lines.push(`${indent}          <HasFillings>`);
          for (const fId of fillings) {
            const fEnt = index.entitiesById.get(fId);
            if (!fEnt) continue;
            const fillRelGuid =
              fillRelGuidByPair.get(`${opEnt.id}=>${fId}`) ?? allocateUniqueGuid(undefined, usedGuids);
            lines.push(`${indent}            <IfcRelFillsElement GlobalId="${escapeXmlText(fillRelGuid)}">`);
            lines.push(`${indent}              <RelatedBuildingElement>`);
            lines.push(`${indent}                <${toIfcPascalType(fEnt.type)} ref="${xmlId(fEnt.id)}" />`);
            lines.push(`${indent}              </RelatedBuildingElement>`);
            lines.push(`${indent}            </IfcRelFillsElement>`);
          }
          lines.push(`${indent}          </HasFillings>`);
        }
        lines.push(`${indent}        </${toIfcPascalType(opEnt.type)}>`);
        lines.push(`${indent}      </RelatedOpeningElement>`);
        lines.push(`${indent}    </IfcRelVoidsElement>`);
      }
      lines.push(`${indent}  </HasOpenings>`);
    }

    // Space boundaries on IfcSpace
    if (ent.type === "IFCSPACE") {
      const sbs = spaceBoundariesBySpaceId.get(ent.id) ?? [];
      if (sbs.length > 0) {
        lines.push(`${indent}  <BoundedBy>`);
        for (const sb of sbs) {
          const targetId = extractParamRef(sb.args[5]);
          const targetEnt = targetId !== undefined ? index.entitiesById.get(targetId) : undefined;
          const phys = (extractParamString(sb.args[7]) ?? "PHYSICAL").toLowerCase();
          const ioe = (extractParamString(sb.args[8]) ?? "INTERNAL").toLowerCase();
          lines.push(
            `${indent}    <IfcRelSpaceBoundary id="${xmlId(sb.id)}" GlobalId="${escapeXmlText(getGuid(sb))}" PhysicalOrVirtualBoundary="${escapeXmlText(phys)}" InternalOrExternalBoundary="${escapeXmlText(ioe)}">`,
          );
          if (targetEnt) {
            lines.push(`${indent}      <RelatedBuildingElement>`);
            lines.push(`${indent}        <${toIfcPascalType(targetEnt.type)} ref="${xmlId(targetEnt.id)}" />`);
            lines.push(`${indent}      </RelatedBuildingElement>`);
          }
          lines.push(`${indent}    </IfcRelSpaceBoundary>`);
        }
        lines.push(`${indent}  </BoundedBy>`);
      }
    }

    // Spatial aggregation children
    if (spatialNode && spatialNode.children.length > 0) {
      const relGuid = aggRelGuidByParent.get(ent.id) ?? allocateUniqueGuid(undefined, usedGuids);
      lines.push(`${indent}  <IsDecomposedBy>`);
      lines.push(`${indent}    <IfcRelAggregates GlobalId="${escapeXmlText(relGuid)}">`);
      lines.push(`${indent}      <RelatedObjects>`);
      for (const ch of spatialNode.children) {
        const chEnt = index.entitiesById.get(ch.id);
        if (chEnt) emitElementXml(chEnt, `${indent}        `, ch);
      }
      lines.push(`${indent}      </RelatedObjects>`);
      lines.push(`${indent}    </IfcRelAggregates>`);
      lines.push(`${indent}  </IsDecomposedBy>`);
    }

    // Spatial containment elements
    if (spatialNode && spatialNode.containedElementIds.length > 0) {
      const relGuid = containRelGuidByStruct.get(ent.id) ?? allocateUniqueGuid(undefined, usedGuids);
      lines.push(`${indent}  <ContainsElements>`);
      lines.push(`${indent}    <IfcRelContainedInSpatialStructure GlobalId="${escapeXmlText(relGuid)}">`);
      lines.push(`${indent}      <RelatedElements>`);
      for (const eid of spatialNode.containedElementIds) {
        const eEnt = index.entitiesById.get(eid);
        if (eEnt) emitElementXml(eEnt, `${indent}        `);
      }
      lines.push(`${indent}      </RelatedElements>`);
      lines.push(`${indent}    </IfcRelContainedInSpatialStructure>`);
      lines.push(`${indent}  </ContainsElements>`);
    }

    lines.push(`${indent}</${tag}>`);
  };

  for (const rootNode of index.spatialTree) {
    const rootEnt = index.entitiesById.get(rootNode.id);
    if (rootEnt) emitElementXml(rootEnt, "  ", rootNode);
  }

  // Emit remaining unreached products, ports, systems
  for (const ent of index.entities) {
    if (emittedEntityIds.has(ent.id)) continue;
    if (
      isSubtypeOf(ent.type, "IFCPRODUCT") ||
      isSubtypeOf(ent.type, "IFCDISTRIBUTIONSYSTEM") ||
      ent.type === "IFCDISTRIBUTIONPORT" ||
      ent.type === "IFCSYSTEM" ||
      ent.type === "IFCZONE"
    ) {
      emitElementXml(ent, "  ");
    }
  }

  // Emit MEP connectivity relationships using ref links
  for (const rel of index.entitiesByType.get("IFCRELCONNECTSPORTTOELEMENT") ?? []) {
    const portId = extractParamRef(rel.args[4]);
    const elemId = extractParamRef(rel.args[5]);
    const portEnt = portId !== undefined ? index.entitiesById.get(portId) : undefined;
    const elemEnt = elemId !== undefined ? index.entitiesById.get(elemId) : undefined;
    if (!portEnt || !elemEnt) continue;
    lines.push(`  <IfcRelConnectsPortToElement id="${xmlId(rel.id)}" GlobalId="${escapeXmlText(getGuid(rel))}">`);
    lines.push(`    <RelatingPort><${toIfcPascalType(portEnt.type)} ref="${xmlId(portEnt.id)}" /></RelatingPort>`);
    lines.push(`    <RelatedElement><${toIfcPascalType(elemEnt.type)} ref="${xmlId(elemEnt.id)}" /></RelatedElement>`);
    lines.push("  </IfcRelConnectsPortToElement>");
  }

  for (const rel of index.entitiesByType.get("IFCRELCONNECTSPORTS") ?? []) {
    const p1Id = extractParamRef(rel.args[4]);
    const p2Id = extractParamRef(rel.args[5]);
    const p1Ent = p1Id !== undefined ? index.entitiesById.get(p1Id) : undefined;
    const p2Ent = p2Id !== undefined ? index.entitiesById.get(p2Id) : undefined;
    if (!p1Ent || !p2Ent) continue;
    lines.push(`  <IfcRelConnectsPorts id="${xmlId(rel.id)}" GlobalId="${escapeXmlText(getGuid(rel))}">`);
    lines.push(`    <RelatingPort><${toIfcPascalType(p1Ent.type)} ref="${xmlId(p1Ent.id)}" /></RelatingPort>`);
    lines.push(`    <RelatedPort><${toIfcPascalType(p2Ent.type)} ref="${xmlId(p2Ent.id)}" /></RelatedPort>`);
    lines.push("  </IfcRelConnectsPorts>");
  }

  for (const rel of index.entitiesByType.get("IFCRELASSIGNSTOGROUP") ?? []) {
    const groupId = extractParamRef(rel.args[6]);
    const groupEnt = groupId !== undefined ? index.entitiesById.get(groupId) : undefined;
    if (!groupEnt) continue;
    const itemEnts: IfcEntityRecord[] = [];
    for (const item of extractParamList(rel.args[4])) {
      const objId = extractParamRef(item);
      const objEnt = objId !== undefined ? index.entitiesById.get(objId) : undefined;
      if (objEnt) itemEnts.push(objEnt);
    }
    if (itemEnts.length === 0) continue;
    lines.push(`  <IfcRelAssignsToGroup id="${xmlId(rel.id)}" GlobalId="${escapeXmlText(getGuid(rel))}">`);
    lines.push("    <RelatedObjects>");
    for (const objEnt of itemEnts) {
      lines.push(`      <${toIfcPascalType(objEnt.type)} ref="${xmlId(objEnt.id)}" />`);
    }
    lines.push("    </RelatedObjects>");
    lines.push(`    <RelatingGroup><${toIfcPascalType(groupEnt.type)} ref="${xmlId(groupEnt.id)}" /></RelatingGroup>`);
    lines.push("  </IfcRelAssignsToGroup>");
  }

  // Emit shared IfcPropertySet definitions
  for (const ps of sharedPsets.values()) {
    const psGuid = ps.globalId ?? allocateUniqueGuid(undefined, usedGuids);
    lines.push(
      `  <IfcPropertySet id="${xmlId(ps.id)}" GlobalId="${escapeXmlText(psGuid)}" Name="${escapeXmlText(ps.name)}">`,
    );
    lines.push("    <HasProperties>");
    for (const prop of Object.values(ps.properties)) {
      const wrapperTag = `${prop.valueType ? toIfcPascalType(prop.valueType) : "IfcLabel"}-wrapper`;
      lines.push(`      <IfcPropertySingleValue Name="${escapeXmlText(prop.name)}">`);
      lines.push("        <NominalValue>");
      if (prop.value !== null) {
        lines.push(`          <${wrapperTag}>${escapeXmlText(String(prop.value))}</${wrapperTag}>`);
      }
      lines.push("        </NominalValue>");
      lines.push("      </IfcPropertySingleValue>");
    }
    lines.push("    </HasProperties>");
    lines.push("  </IfcPropertySet>");
  }

  // Emit shared IfcElementQuantity definitions
  for (const qto of sharedQtos.values()) {
    const qtoGuid = qto.globalId ?? allocateUniqueGuid(undefined, usedGuids);
    lines.push(
      `  <IfcElementQuantity id="${xmlId(qto.id)}" GlobalId="${escapeXmlText(qtoGuid)}" Name="${escapeXmlText(qto.name)}" MethodOfMeasurement="BaseQuantities">`,
    );
    lines.push("    <Quantities>");
    for (const q of Object.values(qto.quantities)) {
      const qTag = toIfcPascalType(quantityEntityTypeFromKind(q.kind));
      const valAttr =
        q.kind === "area"
          ? "AreaValue"
          : q.kind === "volume"
            ? "VolumeValue"
            : q.kind === "count"
              ? "CountValue"
              : q.kind === "weight"
                ? "WeightValue"
                : q.kind === "time"
                  ? "TimeValue"
                  : "LengthValue";
      lines.push(`      <${qTag} Name="${escapeXmlText(q.name)}" ${valAttr}="${formatXmlNum(q.value)}" />`);
    }
    lines.push("    </Quantities>");
    lines.push("  </IfcElementQuantity>");
  }

  lines.push("</ifc:ifcXML>");
  return `${lines.join("\n")}\n`;
}

// ============================================================================
// Deterministic Zero-Regex Character-Level XML Parser & ifcXML4 Importer
// ============================================================================

interface XmlNode {
  tag: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

function stripNsPrefix(name: string): string {
  const colon = name.indexOf(":");
  return colon >= 0 ? name.slice(colon + 1) : name;
}

function decodeXmlEntities(raw: string): string {
  let out = "";
  let i = 0;
  while (i < raw.length) {
    const amp = raw.indexOf("&", i);
    if (amp === -1) {
      out += raw.slice(i);
      break;
    }
    out += raw.slice(i, amp);
    const semi = raw.indexOf(";", amp + 1);
    if (semi === -1 || semi - amp > 12) {
      out += "&";
      i = amp + 1;
      continue;
    }
    const ent = raw.slice(amp + 1, semi);
    if (ent === "amp") out += "&";
    else if (ent === "lt") out += "<";
    else if (ent === "gt") out += ">";
    else if (ent === "quot") out += '"';
    else if (ent === "apos") out += "'";
    else if (ent.startsWith("#x") || ent.startsWith("#X")) {
      const cp = Number.parseInt(ent.slice(2), 16);
      out += Number.isFinite(cp) ? String.fromCodePoint(cp) : `&${ent};`;
    } else if (ent.startsWith("#")) {
      const cp = Number.parseInt(ent.slice(1), 10);
      out += Number.isFinite(cp) ? String.fromCodePoint(cp) : `&${ent};`;
    } else {
      out += `&${ent};`;
    }
    i = semi + 1;
  }
  return out;
}

function isXmlWs(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function isXmlNameChar(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 95 ||
    code === 45 ||
    code === 46 ||
    code === 58
  );
}

function parseXmlDeterministic(xml: string): XmlNode | null {
  const len = xml.length;
  const stack: XmlNode[] = [];
  let root: XmlNode | null = null;
  let i = 0;

  while (i < len) {
    const lt = xml.indexOf("<", i);
    if (lt === -1) {
      const trailing = xml.slice(i);
      if (stack.length > 0 && trailing.trim().length > 0) {
        stack[stack.length - 1]!.text += decodeXmlEntities(trailing);
      }
      break;
    }

    if (lt > i && stack.length > 0) {
      const chunk = xml.slice(i, lt);
      if (chunk.trim().length > 0) {
        stack[stack.length - 1]!.text += decodeXmlEntities(chunk);
      }
    }

    // Comment <!-- ... -->
    if (xml.startsWith("<!--", lt)) {
      const close = xml.indexOf("-->", lt + 4);
      i = close === -1 ? len : close + 3;
      continue;
    }

    // Processing instruction <?...?>
    if (xml.startsWith("<?", lt)) {
      const close = xml.indexOf("?>", lt + 2);
      i = close === -1 ? len : close + 2;
      continue;
    }

    // CDATA <![CDATA[...]]>
    if (xml.startsWith("<![CDATA[", lt)) {
      const close = xml.indexOf("]]>", lt + 9);
      const endCdata = close === -1 ? len : close;
      if (stack.length > 0) {
        stack[stack.length - 1]!.text += xml.slice(lt + 9, endCdata);
      }
      i = close === -1 ? len : close + 3;
      continue;
    }

    // DOCTYPE / declaration <!...>
    if (xml.startsWith("<!", lt)) {
      const close = xml.indexOf(">", lt + 2);
      i = close === -1 ? len : close + 1;
      continue;
    }

    // Closing tag </tag>
    if (xml.charCodeAt(lt + 1) === 47) {
      const close = xml.indexOf(">", lt + 2);
      if (close === -1) break;
      const closeName = stripNsPrefix(xml.slice(lt + 2, close).trim());
      while (stack.length > 0) {
        const popped = stack.pop()!;
        if (popped.tag === closeName) break;
      }
      i = close + 1;
      continue;
    }

    // Opening or self-closing tag <tag attr="val" ...>
    let pos = lt + 1;
    while (pos < len && isXmlWs(xml.charCodeAt(pos))) pos++;
    const nameStart = pos;
    while (pos < len && isXmlNameChar(xml.charCodeAt(pos))) pos++;
    const rawTag = xml.slice(nameStart, pos);
    const tag = stripNsPrefix(rawTag);

    const attrs: Record<string, string> = {};
    let selfClosing = false;

    while (pos < len) {
      while (pos < len && isXmlWs(xml.charCodeAt(pos))) pos++;
      if (pos >= len) break;
      if (xml.charCodeAt(pos) === 47 && pos + 1 < len && xml.charCodeAt(pos + 1) === 62) {
        selfClosing = true;
        pos += 2;
        break;
      }
      if (xml.charCodeAt(pos) === 62) {
        pos += 1;
        break;
      }

      const aStart = pos;
      while (pos < len && isXmlNameChar(xml.charCodeAt(pos))) pos++;
      const rawAttr = xml.slice(aStart, pos);
      const attrName = stripNsPrefix(rawAttr);
      while (pos < len && isXmlWs(xml.charCodeAt(pos))) pos++;
      if (pos < len && xml.charCodeAt(pos) === 61) {
        pos++;
        while (pos < len && isXmlWs(xml.charCodeAt(pos))) pos++;
        const quote = xml.charCodeAt(pos);
        if (quote === 34 || quote === 39) {
          pos++;
          const valStart = pos;
          const valEnd = xml.indexOf(quote === 34 ? '"' : "'", pos);
          if (valEnd === -1) {
            if (!rawAttr.startsWith("xmlns")) {
              attrs[attrName] = decodeXmlEntities(xml.slice(valStart));
            }
            pos = len;
          } else {
            if (!rawAttr.startsWith("xmlns")) {
              attrs[attrName] = decodeXmlEntities(xml.slice(valStart, valEnd));
            }
            pos = valEnd + 1;
          }
        }
      } else if (pos === aStart) {
        pos++;
      }
    }

    const node: XmlNode = { tag, attrs, children: [], text: "" };
    if (stack.length > 0) {
      stack[stack.length - 1]!.children.push(node);
    } else if (!root) {
      root = node;
    }
    if (!selfClosing) {
      stack.push(node);
    }
    i = pos;
  }

  return root;
}

function getXmlRefTarget(node: XmlNode): string | undefined {
  const refAttr = node.attrs["ref"];
  if (refAttr && refAttr.length > 0) return refAttr;
  const hrefAttr = node.attrs["href"];
  if (hrefAttr && hrefAttr.length > 0) {
    return hrefAttr.startsWith("#") ? hrefAttr.slice(1) : hrefAttr;
  }
  return undefined;
}

function parseXmlNumber(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim().length === 0) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

function parseSpaceVec3NoRegex(raw: string | undefined): [number, number, number] | undefined {
  if (!raw) return undefined;
  const nums: number[] = [];
  let i = 0;
  const len = raw.length;
  while (i < len) {
    while (i < len && isXmlWs(raw.charCodeAt(i))) i++;
    if (i >= len) break;
    const start = i;
    while (i < len && !isXmlWs(raw.charCodeAt(i))) i++;
    const n = Number(raw.slice(start, i));
    if (Number.isFinite(n)) nums.push(n);
  }
  if (nums.length === 0) return undefined;
  return [nums[0] ?? 0, nums[1] ?? 0, nums[2] ?? 0];
}

function findXmlChild(node: XmlNode, tag: string): XmlNode | undefined {
  return node.children.find((c) => c.tag === tag);
}

function parseXmlVec3Node(container: XmlNode | undefined, attrName: string): [number, number, number] | undefined {
  if (!container) return undefined;
  const child = container.children[0] ?? container;
  const fromAttr = parseSpaceVec3NoRegex(child.attrs[attrName] ?? container.attrs[attrName]);
  if (fromAttr) return fromAttr;
  const coordsChild = findXmlChild(child, attrName) ?? child;
  if (coordsChild.children.length > 0) {
    const nums = coordsChild.children.map((c) => parseXmlNumber(c.text)).filter((n): n is number => n !== undefined);
    if (nums.length > 0) return [nums[0] ?? 0, nums[1] ?? 0, nums[2] ?? 0];
  }
  return undefined;
}

function parseXmlPlacement(
  elemNode: XmlNode,
  nodesByXmlId: Map<string, XmlNode>,
  placementOwnerGuidByXmlId: Map<string, string>,
): NormalizedPlacement | undefined {
  const opWrapper = findXmlChild(elemNode, "ObjectPlacement");
  if (!opWrapper) return undefined;
  const lpNodeRaw = opWrapper.children[0];
  if (!lpNodeRaw) return undefined;
  const lpRef = getXmlRefTarget(lpNodeRaw);
  const lpNode = lpRef ? (nodesByXmlId.get(lpRef) ?? lpNodeRaw) : lpNodeRaw;

  const relToWrapper = findXmlChild(lpNode, "PlacementRelTo");
  let relativeToGuid: string | undefined;
  let relativeToPlacementKey: string | undefined;
  if (relToWrapper) {
    const directRef = getXmlRefTarget(relToWrapper);
    const nestedRef = relToWrapper.children[0] ? getXmlRefTarget(relToWrapper.children[0]) : undefined;
    const targetXmlId = directRef ?? nestedRef;
    if (targetXmlId) {
      relativeToPlacementKey = targetXmlId;
      relativeToGuid = placementOwnerGuidByXmlId.get(targetXmlId);
    }
  }

  const relPlaceWrapper = findXmlChild(lpNode, "RelativePlacement");
  const axis3D = relPlaceWrapper?.children[0];
  const locWrapper = axis3D ? findXmlChild(axis3D, "Location") : undefined;
  const location = parseXmlVec3Node(locWrapper, "Coordinates") ?? [0, 0, 0];
  const axWrapper = axis3D ? findXmlChild(axis3D, "Axis") : undefined;
  const axis = parseXmlVec3Node(axWrapper, "DirectionRatios");
  const refDirWrapper = axis3D ? findXmlChild(axis3D, "RefDirection") : undefined;
  const refDirection = parseXmlVec3Node(refDirWrapper, "DirectionRatios");

  return {
    ...(relativeToGuid ? { relativeToGuid } : {}),
    ...(relativeToPlacementKey ? { relativeToPlacementKey } : {}),
    location,
    ...(axis ? { axis } : {}),
    ...(refDirection ? { refDirection } : {}),
  };
}

function parseXmlExtrusion(elemNode: XmlNode): NormalizedExtrusion | undefined {
  const repWrapper = findXmlChild(elemNode, "Representation");
  const pds = repWrapper?.children[0];
  const repsWrapper = pds ? findXmlChild(pds, "Representations") : undefined;
  if (!repsWrapper) return undefined;

  for (const sRep of repsWrapper.children) {
    const itemsWrapper = findXmlChild(sRep, "Items");
    if (!itemsWrapper) continue;
    for (const solid of itemsWrapper.children) {
      if (toIfcUpperType(solid.tag) !== "IFCEXTRUDEDAREASOLID") continue;
      const depth = parseXmlNumber(solid.attrs["Depth"]);
      if (depth === undefined || depth <= 0) continue;
      const sweptWrapper = findXmlChild(solid, "SweptArea");
      const profile = sweptWrapper?.children[0];
      if (!profile) continue;
      const profTypeUpper = toIfcUpperType(profile.tag);
      const profileType: "AREA" | "CURVE" = profile.attrs["ProfileType"]?.toUpperCase() === "CURVE" ? "CURVE" : "AREA";
      const profileName = profile.attrs["ProfileName"];
      const dirWrapper = findXmlChild(solid, "ExtrudedDirection");
      const extrudedDirection = parseXmlVec3Node(dirWrapper, "DirectionRatios") ?? [0, 0, 1];
      const posWrapper = findXmlChild(solid, "Position");
      const posAxis = posWrapper?.children[0];
      const posLocWrapper = posAxis ? findXmlChild(posAxis, "Location") : undefined;
      const positionLocation = parseXmlVec3Node(posLocWrapper, "Coordinates");

      if (profTypeUpper === "IFCCIRCLEPROFILEDEF") {
        const radius = parseXmlNumber(profile.attrs["Radius"]);
        if (radius !== undefined && radius > 0) {
          return {
            ...(positionLocation ? { positionLocation } : {}),
            extrudedDirection,
            depth,
            profileType,
            ...(profileName ? { profileName } : {}),
            profileKind: "circle",
            radius,
          };
        }
      } else {
        const xDim = parseXmlNumber(profile.attrs["XDim"]);
        const yDim = parseXmlNumber(profile.attrs["YDim"]);
        if (xDim !== undefined && yDim !== undefined && xDim > 0 && yDim > 0) {
          return {
            ...(positionLocation ? { positionLocation } : {}),
            extrudedDirection,
            depth,
            profileType,
            ...(profileName ? { profileName } : {}),
            profileKind: "rectangle",
            xDim,
            yDim,
          };
        }
      }
    }
  }
  return undefined;
}

function parseXmlScalarByWrapper(
  wrapperTag: string,
  rawText: string,
): {
  value: string | number | boolean | null;
  valueType?: string;
} {
  const baseTag = wrapperTag.endsWith("-wrapper") ? wrapperTag.slice(0, -"-wrapper".length) : wrapperTag;
  const upperType = toIfcUpperType(baseTag);
  const trimmed = rawText.trim();

  if (upperType === "IFCBOOLEAN" || upperType === "IFCLOGICAL") {
    const low = trimmed.toLowerCase();
    if (low === "true" || low === ".t." || low === "1") {
      return { value: true, valueType: upperType };
    }
    if (low === "false" || low === ".f." || low === "0") {
      return { value: false, valueType: upperType };
    }
    return { value: null, valueType: upperType };
  }

  if (
    upperType === "IFCINTEGER" ||
    upperType === "IFCREAL" ||
    upperType.endsWith("MEASURE") ||
    upperType === "IFCNUMBER"
  ) {
    const num = Number(trimmed);
    if (trimmed.length > 0 && Number.isFinite(num)) {
      return { value: num, valueType: upperType };
    }
  }

  return {
    value: rawText,
    ...(upperType.startsWith("IFC") ? { valueType: upperType } : {}),
  };
}

function parseXmlPropertySetNode(node: XmlNode, nodesByXmlId: Map<string, XmlNode>): NormalizedPropertySet {
  const refId = getXmlRefTarget(node);
  const resolved = refId ? (nodesByXmlId.get(refId) ?? node) : node;
  const name = resolved.attrs["Name"] ?? "Pset_Custom";
  const globalId = resolved.attrs["GlobalId"];
  const description = resolved.attrs["Description"];
  const hasProps = findXmlChild(resolved, "HasProperties") ?? resolved;
  const properties: NormalizedProperty[] = [];

  for (const child of hasProps.children) {
    if (toIfcUpperType(child.tag) !== "IFCPROPERTYSINGLEVALUE") continue;
    const pName = child.attrs["Name"];
    if (!pName) continue;
    const nomNode = findXmlChild(child, "NominalValue");
    let value: string | number | boolean | null = null;
    let valueType: string | undefined;

    if (nomNode) {
      const wrapper = nomNode.children[0];
      if (wrapper) {
        const parsed = parseXmlScalarByWrapper(wrapper.tag, wrapper.text);
        value = parsed.value;
        valueType = parsed.valueType;
      } else if (nomNode.text.trim().length > 0) {
        value = nomNode.text.trim();
      }
    }
    properties.push({
      name: pName,
      ...(child.attrs["Description"] ? { description: child.attrs["Description"] } : {}),
      value,
      ...(valueType ? { valueType } : {}),
    });
  }

  return {
    ...(globalId ? { globalId } : {}),
    name,
    ...(description ? { description } : {}),
    properties,
  };
}

function parseXmlQuantitySetNode(node: XmlNode, nodesByXmlId: Map<string, XmlNode>): NormalizedQuantitySet {
  const refId = getXmlRefTarget(node);
  const resolved = refId ? (nodesByXmlId.get(refId) ?? node) : node;
  const name = resolved.attrs["Name"] ?? "Qto_BaseQuantities";
  const globalId = resolved.attrs["GlobalId"];
  const description = resolved.attrs["Description"];
  const methodOfMeasurement = resolved.attrs["MethodOfMeasurement"];
  const qtysContainer = findXmlChild(resolved, "Quantities") ?? resolved;
  const quantities: NormalizedQuantity[] = [];

  for (const child of qtysContainer.children) {
    const qName = child.attrs["Name"];
    if (!qName) continue;
    const kind = inferQuantityKind(child.tag);
    const val =
      parseXmlNumber(child.attrs["AreaValue"]) ??
      parseXmlNumber(child.attrs["VolumeValue"]) ??
      parseXmlNumber(child.attrs["LengthValue"]) ??
      parseXmlNumber(child.attrs["CountValue"]) ??
      parseXmlNumber(child.attrs["WeightValue"]) ??
      parseXmlNumber(child.attrs["TimeValue"]) ??
      parseXmlNumber(child.attrs["Value"]) ??
      parseXmlNumber(child.text);
    if (val === undefined) continue;
    quantities.push({
      name: qName,
      kind,
      value: val,
      ...(child.attrs["Description"] ? { description: child.attrs["Description"] } : {}),
    });
  }

  return {
    ...(globalId ? { globalId } : {}),
    name,
    ...(description ? { description } : {}),
    ...(methodOfMeasurement ? { methodOfMeasurement } : {}),
    quantities,
  };
}

/**
 * Parses an ISO 10303-28 `ifcXML4` XML document using a deterministic
 * zero-regex-backtracking character-level XML parser and reconstructs
 * a valid, lint-clean ISO 10303-21 IFC4 SPF document.
 */
export function importIfcXmlToSpf(xmlText: string): string {
  const root = parseXmlDeterministic(xmlText);
  if (!root || root.tag.toLowerCase() !== "ifcxml") {
    throw new Error("Invalid ifcXML4 document: missing <ifc:ifcXML> root element.");
  }

  const model = createEmptyModel();
  const headerNode = findXmlChild(root, "header");
  if (headerNode) {
    model.fileName = findXmlChild(headerNode, "name")?.text.trim() || undefined;
    model.timeStamp = findXmlChild(headerNode, "time_stamp")?.text.trim() || undefined;
    model.author = findXmlChild(headerNode, "author")?.text.trim() || undefined;
    model.organization = findXmlChild(headerNode, "organization")?.text.trim() || undefined;
    model.originatingSystem = findXmlChild(headerNode, "originating_system")?.text.trim() || undefined;
    const doc = findXmlChild(headerNode, "documentation")?.text.trim();
    if (doc) model.schemaIdentifier = normalizeSchemaIdentifier(doc);
  }

  // First pass: index all XML nodes by `id` and map placement XML ids -> owner GlobalId
  const nodesByXmlId = new Map<string, XmlNode>();
  const guidByXmlId = new Map<string, string>();
  const placementOwnerGuidByXmlId = new Map<string, string>();

  const indexTree = (node: XmlNode): void => {
    const idAttr = node.attrs["id"];
    if (idAttr) {
      nodesByXmlId.set(idAttr, node);
    }
    const gAttr = node.attrs["GlobalId"];
    if (idAttr && gAttr) {
      guidByXmlId.set(idAttr, gAttr);
    }
    if (gAttr) {
      const opWrapper = findXmlChild(node, "ObjectPlacement");
      const lp = opWrapper?.children[0];
      if (lp?.attrs["id"]) {
        placementOwnerGuidByXmlId.set(lp.attrs["id"], gAttr);
      }
    }
    for (const ch of node.children) {
      indexTree(ch);
    }
  };
  indexTree(root);

  const resolveNodeGuid = (node: XmlNode): string | undefined => {
    const refId = getXmlRefTarget(node);
    if (refId) {
      return guidByXmlId.get(refId) ?? nodesByXmlId.get(refId)?.attrs["GlobalId"] ?? refId;
    }
    return node.attrs["GlobalId"] ?? (node.attrs["id"] ? guidByXmlId.get(node.attrs["id"]) : undefined);
  };

  const visitEntityNode = (node: XmlNode): string | undefined => {
    const upperTag = toIfcUpperType(node.tag);
    if (!upperTag.startsWith("IFC") || node.tag.endsWith("-wrapper")) return undefined;

    // Reference-only stub pointing elsewhere
    const refId = getXmlRefTarget(node);
    if (refId && node.children.length === 0 && !node.attrs["GlobalId"]) {
      return resolveNodeGuid(node);
    }

    // Standalone or nested relationship nodes
    if (upperTag === "IFCRELAGGREGATES") {
      const relatingWrapper = findXmlChild(node, "RelatingObject");
      const relatingGuid = relatingWrapper?.children[0] ? resolveNodeGuid(relatingWrapper.children[0]) : undefined;
      const relatedWrapper = findXmlChild(node, "RelatedObjects");
      const relatedGuids: string[] = [];
      if (relatedWrapper) {
        for (const ch of relatedWrapper.children) {
          const g = visitEntityNode(ch);
          if (g) relatedGuids.push(g);
        }
      }
      if (relatingGuid && relatedGuids.length > 0) {
        model.aggregates.push({
          globalId: node.attrs["GlobalId"],
          relatingGuid,
          relatedGuids,
        });
      }
      return undefined;
    }

    if (upperTag === "IFCRELCONTAINEDINSPATIALSTRUCTURE") {
      const structWrapper = findXmlChild(node, "RelatingStructure");
      const structureGuid = structWrapper?.children[0] ? resolveNodeGuid(structWrapper.children[0]) : undefined;
      const elemWrapper = findXmlChild(node, "RelatedElements");
      const elementGuids: string[] = [];
      if (elemWrapper) {
        for (const ch of elemWrapper.children) {
          const g = visitEntityNode(ch);
          if (g) elementGuids.push(g);
        }
      }
      if (structureGuid && elementGuids.length > 0) {
        model.containments.push({
          globalId: node.attrs["GlobalId"],
          structureGuid,
          elementGuids,
        });
      }
      return undefined;
    }

    if (upperTag === "IFCRELVOIDSELEMENT") {
      const hostWrapper = findXmlChild(node, "RelatingBuildingElement");
      const hostGuid = hostWrapper?.children[0] ? resolveNodeGuid(hostWrapper.children[0]) : undefined;
      const opWrapper = findXmlChild(node, "RelatedOpeningElement");
      const openingGuid = opWrapper?.children[0] ? visitEntityNode(opWrapper.children[0]) : undefined;
      if (hostGuid && openingGuid) {
        model.voids.push({ globalId: node.attrs["GlobalId"], hostGuid, openingGuid });
      }
      return undefined;
    }

    if (upperTag === "IFCRELFILLSELEMENT") {
      const opWrapper = findXmlChild(node, "RelatingOpeningElement");
      const openingGuid = opWrapper?.children[0] ? resolveNodeGuid(opWrapper.children[0]) : undefined;
      const fillWrapper = findXmlChild(node, "RelatedBuildingElement");
      const fillingGuid = fillWrapper?.children[0] ? visitEntityNode(fillWrapper.children[0]) : undefined;
      if (openingGuid && fillingGuid) {
        model.fills.push({ globalId: node.attrs["GlobalId"], openingGuid, fillingGuid });
      }
      return undefined;
    }

    if (
      upperTag === "IFCRELSPACEBOUNDARY" ||
      upperTag === "IFCRELSPACEBOUNDARY1STLEVEL" ||
      upperTag === "IFCRELSPACEBOUNDARY2NDLEVEL"
    ) {
      const spWrapper = findXmlChild(node, "RelatingSpace");
      const spaceGuid = spWrapper?.children[0] ? resolveNodeGuid(spWrapper.children[0]) : undefined;
      const elemWrapper = findXmlChild(node, "RelatedBuildingElement");
      const relatedElementGuid = elemWrapper?.children[0] ? resolveNodeGuid(elemWrapper.children[0]) : undefined;
      if (spaceGuid) {
        model.spaceBoundaries.push({
          globalId: node.attrs["GlobalId"],
          spaceGuid,
          relatedElementGuid,
          physicalOrVirtual: node.attrs["PhysicalOrVirtualBoundary"] ?? "PHYSICAL",
          internalOrExternal: node.attrs["InternalOrExternalBoundary"] ?? "INTERNAL",
        });
      }
      return undefined;
    }

    if (upperTag === "IFCRELCONNECTSPORTTOELEMENT") {
      const portWrapper = findXmlChild(node, "RelatingPort");
      const elemWrapper = findXmlChild(node, "RelatedElement");
      const portGuid = portWrapper?.children[0] ? resolveNodeGuid(portWrapper.children[0]) : undefined;
      const elementGuid = elemWrapper?.children[0] ? resolveNodeGuid(elemWrapper.children[0]) : undefined;
      if (portGuid && elementGuid) {
        model.portToElement.push({ globalId: node.attrs["GlobalId"], portGuid, elementGuid });
      }
      return undefined;
    }

    if (upperTag === "IFCRELCONNECTSPORTS") {
      const p1Wrapper = findXmlChild(node, "RelatingPort");
      const p2Wrapper = findXmlChild(node, "RelatedPort");
      const relatingPortGuid = p1Wrapper?.children[0] ? resolveNodeGuid(p1Wrapper.children[0]) : undefined;
      const relatedPortGuid = p2Wrapper?.children[0] ? resolveNodeGuid(p2Wrapper.children[0]) : undefined;
      if (relatingPortGuid && relatedPortGuid) {
        model.portToPort.push({
          globalId: node.attrs["GlobalId"],
          relatingPortGuid,
          relatedPortGuid,
        });
      }
      return undefined;
    }

    if (upperTag === "IFCRELASSIGNSTOGROUP") {
      const groupWrapper = findXmlChild(node, "RelatingGroup");
      const groupGuid = groupWrapper?.children[0] ? resolveNodeGuid(groupWrapper.children[0]) : undefined;
      const objsWrapper = findXmlChild(node, "RelatedObjects");
      const elementGuids: string[] = [];
      if (objsWrapper) {
        for (const ch of objsWrapper.children) {
          const g = resolveNodeGuid(ch);
          if (g) elementGuids.push(g);
        }
      }
      if (groupGuid && elementGuids.length > 0) {
        model.groupAssigns.push({ globalId: node.attrs["GlobalId"], groupGuid, elementGuids });
      }
      return undefined;
    }

    if (upperTag === "IFCPROPERTYSET" || upperTag === "IFCELEMENTQUANTITY") {
      return undefined;
    }

    // Object / Product / Spatial / Port / System entity
    const globalId = node.attrs["GlobalId"] ?? generateIfcGuid();
    if (node.attrs["id"] && !guidByXmlId.has(node.attrs["id"])) {
      guidByXmlId.set(node.attrs["id"], globalId);
    }

    const propertySets: NormalizedPropertySet[] = [];
    const quantitySets: NormalizedQuantitySet[] = [];

    for (const defWrapper of node.children.filter((c) => c.tag === "IsDefinedBy")) {
      for (const rel of defWrapper.children) {
        const relTag = toIfcUpperType(rel.tag);
        if (relTag === "IFCRELDEFINESBYPROPERTIES") {
          const propDefWrapper = findXmlChild(rel, "RelatingPropertyDefinition");
          const defNode = propDefWrapper?.children[0];
          if (!defNode) continue;
          const defTag = toIfcUpperType(defNode.tag);
          if (defTag === "IFCELEMENTQUANTITY") {
            quantitySets.push(parseXmlQuantitySetNode(defNode, nodesByXmlId));
          } else if (defTag === "IFCPROPERTYSET") {
            propertySets.push(parseXmlPropertySetNode(defNode, nodesByXmlId));
          }
        } else if (relTag === "IFCELEMENTQUANTITY") {
          quantitySets.push(parseXmlQuantitySetNode(rel, nodesByXmlId));
        } else if (relTag === "IFCPROPERTYSET") {
          propertySets.push(parseXmlPropertySetNode(rel, nodesByXmlId));
        }
      }
    }

    const lpXmlId = findXmlChild(node, "ObjectPlacement")?.children[0]?.attrs["id"];
    const normObj: NormalizedObject = {
      ifcClass: upperTag,
      globalId,
      name: node.attrs["Name"],
      description: node.attrs["Description"],
      objectType: node.attrs["ObjectType"],
      longName: node.attrs["LongName"],
      phase: node.attrs["Phase"],
      compositionType: node.attrs["CompositionType"],
      interiorOrExteriorSpace: node.attrs["InteriorOrExteriorSpace"],
      elevation: parseXmlNumber(node.attrs["Elevation"]),
      elevationOfRefHeight: parseXmlNumber(node.attrs["ElevationOfRefHeight"]),
      elevationOfTerrain: parseXmlNumber(node.attrs["ElevationOfTerrain"]),
      refElevation: parseXmlNumber(node.attrs["RefElevation"]),
      elevationWithFlooring: parseXmlNumber(node.attrs["ElevationWithFlooring"]),
      tag: node.attrs["Tag"],
      predefinedType: node.attrs["PredefinedType"],
      operationType: node.attrs["OperationType"],
      partitioningType: node.attrs["PartitioningType"],
      overallHeight: parseXmlNumber(node.attrs["OverallHeight"]),
      overallWidth: parseXmlNumber(node.attrs["OverallWidth"]),
      flowDirection: node.attrs["FlowDirection"],
      systemType: node.attrs["SystemType"],
      placementKey: lpXmlId,
      placement: parseXmlPlacement(node, nodesByXmlId, placementOwnerGuidByXmlId),
      extrusion: parseXmlExtrusion(node),
      propertySets,
      quantitySets,
    };
    addObjectToModel(model, normObj);

    // Nested IsDecomposedBy
    for (const decWrapper of node.children.filter((c) => c.tag === "IsDecomposedBy")) {
      for (const rel of decWrapper.children) {
        const relObjs = findXmlChild(rel, "RelatedObjects") ?? rel;
        const relatedGuids: string[] = [];
        for (const ch of relObjs.children) {
          const g = visitEntityNode(ch);
          if (g) relatedGuids.push(g);
        }
        if (relatedGuids.length > 0) {
          model.aggregates.push({
            globalId: rel.attrs["GlobalId"],
            relatingGuid: globalId,
            relatedGuids,
          });
        }
      }
    }

    // Nested ContainsElements
    for (const contWrapper of node.children.filter((c) => c.tag === "ContainsElements")) {
      for (const rel of contWrapper.children) {
        const relElems = findXmlChild(rel, "RelatedElements") ?? rel;
        const elementGuids: string[] = [];
        for (const ch of relElems.children) {
          const g = visitEntityNode(ch);
          if (g) elementGuids.push(g);
        }
        if (elementGuids.length > 0) {
          model.containments.push({
            globalId: rel.attrs["GlobalId"],
            structureGuid: globalId,
            elementGuids,
          });
        }
      }
    }

    // Nested HasOpenings
    for (const openWrapper of node.children.filter((c) => c.tag === "HasOpenings")) {
      for (const rel of openWrapper.children) {
        const opTarget = findXmlChild(rel, "RelatedOpeningElement")?.children[0] ?? rel;
        const opGuid = visitEntityNode(opTarget);
        if (opGuid) {
          model.voids.push({
            globalId: rel.attrs["GlobalId"],
            hostGuid: globalId,
            openingGuid: opGuid,
          });
        }
      }
    }

    // Nested HasFillings
    for (const fillWrapper of node.children.filter((c) => c.tag === "HasFillings")) {
      for (const rel of fillWrapper.children) {
        const fillTarget = findXmlChild(rel, "RelatedBuildingElement")?.children[0] ?? rel;
        const fillGuid = visitEntityNode(fillTarget);
        if (fillGuid) {
          model.fills.push({
            globalId: rel.attrs["GlobalId"],
            openingGuid: globalId,
            fillingGuid: fillGuid,
          });
        }
      }
    }

    // Nested BoundedBy (Space boundaries)
    for (const bndWrapper of node.children.filter((c) => c.tag === "BoundedBy")) {
      for (const rel of bndWrapper.children) {
        const elemWrapper = findXmlChild(rel, "RelatedBuildingElement");
        const targetGuid = elemWrapper?.children[0] ? resolveNodeGuid(elemWrapper.children[0]) : undefined;
        model.spaceBoundaries.push({
          globalId: rel.attrs["GlobalId"],
          spaceGuid: globalId,
          relatedElementGuid: targetGuid,
          physicalOrVirtual: rel.attrs["PhysicalOrVirtualBoundary"] ?? "PHYSICAL",
          internalOrExternal: rel.attrs["InternalOrExternalBoundary"] ?? "INTERNAL",
        });
      }
    }

    return globalId;
  };

  for (const child of root.children) {
    if (child.tag === "header" || child.tag === "uos") continue;
    visitEntityNode(child);
  }

  // Also handle ifcXML4 <uos> wrapper if an external document wraps entities inside <uos>
  const uos = findXmlChild(root, "uos");
  if (uos) {
    for (const child of uos.children) {
      visitEntityNode(child);
    }
  }

  return emitNormalizedIfcToSpf(model);
}
