// SPDX-License-Identifier: AGPL-3.0-or-later

import { IfcErrorCode, formatIfcErrorCode } from "../errors.js";
import type {
  IfcDiagnostic,
  IfcDocumentIndex,
  IfcEntityRecord,
  IfcHeaderMetadata,
  IfcParamValue,
  IfcPropertySet,
  IfcPropertyValue,
  IfcQuantitySet,
  IfcQuantityValue,
  IfcSpaceBoundaryRecord,
  IfcSpatialNode,
  IfcUnitScale,
} from "../types.js";

const SUPPORTED_IFC_SCHEMA_RE = /^IFC(?:2X3|4(?:X[123](?:_ADD\d+|_RC\d+)?)?)$/i;
const VALID_IFC_GUID_RE = /^[0-9A-Za-z_$]{22}$/;

/**
 * Core IFC entity types that inherit from `IfcRoot` (first attribute is `GlobalId`).
 */
const IFC_ROOT_TYPES = new Set<string>([
  "IFCPROJECT",
  "IFCSITE",
  "IFCBUILDING",
  "IFCBUILDINGSTOREY",
  "IFCSPACE",
  "IFCEXTERNALSPATIALELEMENT",
  "IFCZONE",
  "IFCSPATIALZONE",
  "IFCFACILITY",
  "IFCFACILITYPART",
  "IFCBRIDGE",
  "IFCROAD",
  "IFCRAILWAY",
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
  "IFCDISCRETEACCESSORY",
  "IFCFASTENER",
  "IFCMECHANICALFASTENER",
  "IFCREINFORCINGBAR",
  "IFCREINFORCINGMESH",
  "IFCTENDON",
  "IFCTENDONANCHOR",
  "IFCCIVILELEMENT",
  "IFCGEOGRAPHICELEMENT",
  "IFCVIRTUALELEMENT",
  "IFCOPENINGELEMENT",
  "IFCOPENINGSTANDARDCASE",
  "IFCPROJECTIONELEMENT",
  "IFCVOIDINGFEATURE",
  "IFCSURFACEFEATURE",
  "IFCDISTRIBUTIONELEMENT",
  "IFCDISTRIBUTIONCONTROLELEMENT",
  "IFCDISTRIBUTIONFLOWELEMENT",
  "IFCDISTRIBUTIONCHAMBERELEMENT",
  "IFCDISTRIBUTIONPORT",
  "IFCDISTRIBUTIONSYSTEM",
  "IFCDISTRIBUTIONCIRCUIT",
  "IFCFLOWCONTROLLER",
  "IFCFLOWFITTING",
  "IFCFLOWMOVINGDEVICE",
  "IFCFLOWSEGMENT",
  "IFCFLOWSTORAGEDEVICE",
  "IFCFLOWTERMINAL",
  "IFCFLOWTREATMENTDEVICE",
  "IFCENERGYCONVERSIONDEVICE",
  "IFCDUCTSEGMENT",
  "IFCDUCTFITTING",
  "IFCDUCTSILENCER",
  "IFCPIPESEGMENT",
  "IFCPIPEFITTING",
  "IFCCABLESEGMENT",
  "IFCCABLEFITTING",
  "IFCCABLECARRIERSEGMENT",
  "IFCCABLECARRIERFITTING",
  "IFCAIRTERMINAL",
  "IFCAIRTERMINALBOX",
  "IFCDAMPER",
  "IFCFILTER",
  "IFCFAN",
  "IFCPUMP",
  "IFCVALVE",
  "IFCBOILER",
  "IFCCHILLER",
  "IFCCOIL",
  "IFCCOMPRESSOR",
  "IFCCONDENSER",
  "IFCEVAPORATOR",
  "IFCHEATEXCHANGER",
  "IFCTANK",
  "IFCLIGHTFIXTURE",
  "IFCOUTLET",
  "IFCSWITCHINGDEVICE",
  "IFCELECTRICDISTRIBUTIONBOARD",
  "IFCSANITARYTERMINAL",
  "IFCFIRESUPPRESSIONTERMINAL",
  "IFCALARM",
  "IFCSENSOR",
  "IFCACTUATOR",
  "IFCCONTROLLER",
  "IFCPROPERTYSET",
  "IFCELEMENTQUANTITY",
  "IFCPROPERTYSETTEMPLATE",
  "IFCGROUP",
  "IFCSYSTEM",
  "IFCBUILDINGSYSTEM",
  "IFCASSET",
  "IFCINVENTORY",
  "IFCOCCUPANT",
  "IFCACTOR",
  "IFCANNOTATION",
  "IFCGRID",
  "IFCTASK",
  "IFCPROCEDURE",
  "IFCEVENT",
  "IFCRESOURCE",
  "IFCCOSTITEM",
  "IFCCOSTSCHEDULE",
  "IFCPROJECTORDER",
  "IFCWORKPLAN",
  "IFCWORKSCHEDULE",
  "IFCWORKCALENDAR",
  "IFCPERFORMANCEHISTORY",
]);

/**
 * Physical building / MEP elements that must be spatially contained in `IfcBuildingStorey` / `IfcBuilding`.
 */
const BUILDING_ELEMENT_TYPES = new Set<string>([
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

/**
 * Non-root IFC entity keywords recognized by the schema validator.
 */
const KNOWN_NON_ROOT_ENTITIES = new Set<string>([
  "IFCAPPLICATION",
  "IFCAXIS2PLACEMENT2D",
  "IFCAXIS2PLACEMENT3D",
  "IFCBOOLEANCLIPPINGRESULT",
  "IFCBOUNDARYCONDITION",
  "IFCCARTESIANPOINT",
  "IFCCARTESIANTRANSFORMATIONOPERATOR2D",
  "IFCCARTESIANTRANSFORMATIONOPERATOR3D",
  "IFCCIRCLE",
  "IFCCIRCLEPROFILEDEF",
  "IFCCLASSIFICATION",
  "IFCCLASSIFICATIONREFERENCE",
  "IFCCOLOURRGB",
  "IFCCOMPLEXPROPERTY",
  "IFCCONNECTIONGEOMETRY",
  "IFCCONNECTIONSURFACEGEOMETRY",
  "IFCCONVERSIONBASEDUNIT",
  "IFCCURVEBOUNDEDPLANE",
  "IFCDERIVEDUNIT",
  "IFCDERIVEDUNITELEMENT",
  "IFCDIMENSIONALEXPONENTS",
  "IFCDIRECTION",
  "IFCDOCUMENTINFORMATION",
  "IFCDOCUMENTREFERENCE",
  "IFCELEMENTARYSURFACE",
  "IFCEXTRUDEDAREASOLID",
  "IFCFACETEDBREP",
  "IFCFACESURFACE",
  "IFCFACE",
  "IFCFACEOUTERBOUND",
  "IFCFACEBOUND",
  "IFCFILLAREASTYLE",
  "IFCGEOMETRICREPRESENTATIONCONTEXT",
  "IFCGEOMETRICREPRESENTATIONSUBCONTEXT",
  "IFCHALFSPACESOLID",
  "IFCLIBRARYINFORMATION",
  "IFCLIBRARYREFERENCE",
  "IFCLINE",
  "IFCLOCALPLACEMENT",
  "IFCMANIFOLDSOLIDBREP",
  "IFCMAPCONVERSION",
  "IFCMATERIAL",
  "IFCMATERIALCONSTITUENT",
  "IFCMATERIALCONSTITUENTSET",
  "IFCMATERIALLAYER",
  "IFCMATERIALLAYERSET",
  "IFCMATERIALLAYERSETUSAGE",
  "IFCMATERIALLIST",
  "IFCMATERIALPROFILE",
  "IFCMATERIALPROFILESET",
  "IFCMATERIALPROFILESETUSAGE",
  "IFCMONETARYUNIT",
  "IFCNAMEDUNIT",
  "IFCORGANIZATION",
  "IFCOWNERHISTORY",
  "IFCPERSON",
  "IFCPERSONANDORGANIZATION",
  "IFCPLANE",
  "IFCPOLYLOOP",
  "IFCPOLYGONALBOUNDEDHALFSPACE",
  "IFCPOLYLINE",
  "IFCPOSTALADDRESS",
  "IFCPRODUCTDEFINITIONSHAPE",
  "IFCPROPERTYBOUNDEDVALUE",
  "IFCPROPERTYENUMERATEDVALUE",
  "IFCPROPERTYENUMERATION",
  "IFCPROPERTYLISTVALUE",
  "IFCPROPERTYSINGLEVALUE",
  "IFCPROPERTYTABLEVALUE",
  "IFCQUANTITYAREA",
  "IFCQUANTITYCOUNT",
  "IFCQUANTITYLENGTH",
  "IFCQUANTITYTIME",
  "IFCQUANTITYVOLUME",
  "IFCQUANTITYWEIGHT",
  "IFCRECTANGLEPROFILEDEF",
  "IFCRECTANGLEHOLLOWPROFILEDEF",
  "IFCREVOLVEDAREASOLID",
  "IFCARBITRARYCLOSEDPROFILEDEF",
  "IFCARBITRARYPROFILEDEFWITHVOIDS",
  "IFCISHAPEPROFILEDEF",
  "IFCLSHAPEPROFILEDEF",
  "IFCTSHAPEPROFILEDEF",
  "IFCUSHAPEPROFILEDEF",
  "IFCZSHAPEPROFILEDEF",
  "IFCSHAPEREPRESENTATION",
  "IFCSHELLBASEDSURFACEMODEL",
  "IFCSIUNIT",
  "IFCSTYLEDITEM",
  "IFCSTYLEDREPRESENTATION",
  "IFCSURFACESTYLE",
  "IFCSURFACESTYLERENDERING",
  "IFCSURFACESTYLESHADING",
  "IFCTELECOMADDRESS",
  "IFCTRIANGULATEDFACESET",
  "IFCINDEXEDPOLYCURVE",
  "IFCCARTESIANPOINTLIST3D",
  "IFCCARTESIANPOINTLIST2D",
  "IFCUNITASSIGNMENT",
  "IFCVECTOR",
  "IFCVERTEXPOINT",
  "IFCLOCALTIME",
  "IFCCALENDARDATE",
  "IFCDATEANDTIME",
  "IFCCOORDINATEDUNIVERSALTIMEOFFSET",
  "IFCTOPOLOGYREPRESENTATION",
  "IFCCLOSEDSHELL",
  "IFCOPENSHELL",
  "IFCPOLYHEDRON",
  "IFCBLOCK",
  "IFCCSGPRIMITIVE3D",
  "IFCCONNECTEDFACESET",
  "IFCSWEPTDISKSOLID",
  "EXTERNAL_REFERENCE",
]);

function isRootType(type: string): boolean {
  const upper = type.toUpperCase();
  return IFC_ROOT_TYPES.has(upper) || upper.startsWith("IFCREL") || (upper.startsWith("IFC") && upper.endsWith("TYPE"));
}

function isKnownIfcKeyword(type: string): boolean {
  const upper = type.toUpperCase();
  return isRootType(upper) || KNOWN_NON_ROOT_ENTITIES.has(upper);
}

/**
 * Expected `[minArgs, maxArgs]` attribute counts for core IFC2X3 / IFC4 / IFC4X3 entities.
 */
const CORE_ENTITY_ARITY: Record<string, [number, number]> = {
  IFCPROJECT: [9, 9],
  IFCSITE: [14, 14],
  IFCBUILDING: [12, 12],
  IFCBUILDINGSTOREY: [10, 10],
  IFCSPACE: [11, 11],
  IFCWALL: [8, 9],
  IFCWALLSTANDARDCASE: [8, 9],
  IFCSLAB: [8, 9],
  IFCSLABSTANDARDCASE: [8, 9],
  IFCBEAM: [8, 9],
  IFCCOLUMN: [8, 9],
  IFCDOOR: [10, 13],
  IFCWINDOW: [10, 13],
  IFCROOF: [8, 9],
  IFCOPENINGELEMENT: [8, 9],
  IFCDUCTSEGMENT: [8, 9],
  IFCDUCTFITTING: [8, 9],
  IFCPIPESEGMENT: [8, 9],
  IFCPIPEFITTING: [8, 9],
  IFCDISTRIBUTIONPORT: [9, 10],
  IFCDISTRIBUTIONSYSTEM: [6, 7],
  IFCLOCALPLACEMENT: [2, 2],
  IFCAXIS2PLACEMENT3D: [3, 3],
  IFCAXIS2PLACEMENT2D: [2, 2],
  IFCCARTESIANPOINT: [1, 1],
  IFCDIRECTION: [1, 1],
  IFCEXTRUDEDAREASOLID: [4, 4],
  IFCRECTANGLEPROFILEDEF: [5, 5],
  IFCCIRCLEPROFILEDEF: [4, 4],
  IFCPROPERTYSET: [5, 5],
  IFCPROPERTYSINGLEVALUE: [4, 4],
  IFCELEMENTQUANTITY: [5, 6],
  IFCQUANTITYLENGTH: [4, 5],
  IFCQUANTITYAREA: [4, 5],
  IFCQUANTITYVOLUME: [4, 5],
  IFCQUANTITYCOUNT: [4, 5],
  IFCQUANTITYWEIGHT: [4, 5],
  IFCQUANTITYTIME: [4, 5],
  IFCRELAGGREGATES: [6, 6],
  IFCRELCONTAINEDINSPATIALSTRUCTURE: [6, 6],
  IFCRELDEFINESBYPROPERTIES: [6, 6],
  IFCRELDEFINESBYTYPE: [6, 6],
  IFCRELVOIDSELEMENT: [6, 6],
  IFCRELFILLSELEMENT: [6, 6],
  IFCRELSPACEBOUNDARY: [9, 11],
  IFCRELCONNECTSPORTTOELEMENT: [6, 6],
  IFCRELCONNECTSPORTS: [7, 7],
  IFCRELASSIGNSTOGROUP: [7, 7],
  IFCRELASSOCIATESMATERIAL: [6, 6],
  IFCRELASSOCIATESCLASSIFICATION: [6, 6],
  IFCUNITASSIGNMENT: [1, 1],
  IFCSIUNIT: [4, 4],
  IFCOWNERHISTORY: [8, 8],
  IFCPRODUCTDEFINITIONSHAPE: [3, 3],
  IFCSHAPEREPRESENTATION: [4, 4],
  IFCGEOMETRICREPRESENTATIONCONTEXT: [6, 6],
};

interface EnumCheckSpec {
  attrIndex: number;
  attrName: string;
  valid: ReadonlySet<string>;
}

const ELEMENT_COMPOSITION_ENUM = new Set(["COMPLEX", "ELEMENT", "PARTIAL"]);
const INTERNAL_EXTERNAL_ENUM = new Set([
  "INTERNAL",
  "EXTERNAL",
  "EXTERNAL_EARTH",
  "EXTERNAL_WATER",
  "EXTERNAL_FIRE",
  "NOTDEFINED",
]);
const PHYSICAL_VIRTUAL_ENUM = new Set(["PHYSICAL", "VIRTUAL", "NOTDEFINED"]);
const PROFILE_TYPE_ENUM = new Set(["CURVE", "AREA"]);
const CHANGE_ACTION_ENUM = new Set(["NOCHANGE", "MODIFIED", "ADDED", "DELETED", "NOTDEFINED"]);
const FLOW_DIRECTION_ENUM = new Set(["SOURCE", "SINK", "SOURCEANDSINK", "NOTDEFINED"]);
const UNIT_TYPE_ENUM = new Set([
  "ABSORBEDDOSEUNIT",
  "AMOUNTOFSUBSTANCEUNIT",
  "AREAUNIT",
  "DOSEEQUIVALENTUNIT",
  "ELECTRICCAPACITANCEUNIT",
  "ELECTRICCHARGEUNIT",
  "ELECTRICCONDUCTANCEUNIT",
  "ELECTRICCURRENTUNIT",
  "ELECTRICRESISTANCEUNIT",
  "ELECTRICVOLTAGEUNIT",
  "ENERGYUNIT",
  "FORCEUNIT",
  "FREQUENCYUNIT",
  "ILLUMINANCEUNIT",
  "INDUCTANCEUNIT",
  "LENGTHUNIT",
  "LUMINOUSFLUXUNIT",
  "LUMINOUSINTENSITYUNIT",
  "MAGNETICFLUXDENSITYUNIT",
  "MAGNETICFLUXUNIT",
  "MASSUNIT",
  "PLANEANGLEUNIT",
  "POWERUNIT",
  "PRESSUREUNIT",
  "RADIOACTIVITYUNIT",
  "SOLIDANGLEUNIT",
  "THERMODYNAMICTEMPERATUREUNIT",
  "TIMEUNIT",
  "VOLUMEUNIT",
  "USERDEFINED",
]);

const ENTITY_ENUM_CHECKS: Record<string, EnumCheckSpec[]> = {
  IFCSITE: [{ attrIndex: 8, attrName: "CompositionType", valid: ELEMENT_COMPOSITION_ENUM }],
  IFCBUILDING: [{ attrIndex: 8, attrName: "CompositionType", valid: ELEMENT_COMPOSITION_ENUM }],
  IFCBUILDINGSTOREY: [{ attrIndex: 8, attrName: "CompositionType", valid: ELEMENT_COMPOSITION_ENUM }],
  IFCSPACE: [
    { attrIndex: 8, attrName: "CompositionType", valid: ELEMENT_COMPOSITION_ENUM },
    { attrIndex: 9, attrName: "InteriorOrExteriorSpace", valid: INTERNAL_EXTERNAL_ENUM },
  ],
  IFCRELSPACEBOUNDARY: [
    { attrIndex: 7, attrName: "PhysicalOrVirtualBoundary", valid: PHYSICAL_VIRTUAL_ENUM },
    { attrIndex: 8, attrName: "InternalOrExternalBoundary", valid: INTERNAL_EXTERNAL_ENUM },
  ],
  IFCRECTANGLEPROFILEDEF: [{ attrIndex: 0, attrName: "ProfileType", valid: PROFILE_TYPE_ENUM }],
  IFCCIRCLEPROFILEDEF: [{ attrIndex: 0, attrName: "ProfileType", valid: PROFILE_TYPE_ENUM }],
  IFCOWNERHISTORY: [{ attrIndex: 3, attrName: "ChangeAction", valid: CHANGE_ACTION_ENUM }],
  IFCDISTRIBUTIONPORT: [{ attrIndex: 7, attrName: "FlowDirection", valid: FLOW_DIRECTION_ENUM }],
  IFCSIUNIT: [{ attrIndex: 1, attrName: "UnitType", valid: UNIT_TYPE_ENUM }],
};

// ============================================================================
// Line & Offset Utilities
// ============================================================================

function computeLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function offsetToLineCol(offset: number, lineStarts: number[]): { line: number; column: number } {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if ((lineStarts[mid] ?? 0) <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  const idx = Math.max(0, lo - 1);
  return { line: idx + 1, column: offset - (lineStarts[idx] ?? 0) + 1 };
}

function makeDiagnostic(
  spec: (typeof IfcErrorCode)[keyof typeof IfcErrorCode],
  message: string,
  line: number,
  column: number,
  extra?: Partial<IfcDiagnostic>,
): IfcDiagnostic {
  return {
    code: formatIfcErrorCode(spec.code),
    numericCode: spec.code,
    rule: spec.rule,
    severity: spec.severity,
    message,
    line,
    column,
    ...extra,
  };
}

// ============================================================================
// Lightweight Standalone SPF Scanner & Fallback Index Builder
// ============================================================================

function skipWsAndComments(src: string, pos: number, end: number): number {
  let i = pos;
  while (i < end) {
    const ch = src.charCodeAt(i);
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13) {
      i++;
      continue;
    }
    if (ch === 47 && i + 1 < end && src.charCodeAt(i + 1) === 42) {
      const close = src.indexOf("*/", i + 2);
      if (close === -1) return end;
      i = close + 2;
      continue;
    }
    break;
  }
  return i;
}

function findKeywordOutsideStrings(src: string, keywordUpper: string, fromOffset = 0): number {
  const len = src.length;
  const kLen = keywordUpper.length;
  let i = fromOffset;
  let inString = false;
  while (i < len) {
    const ch = src.charCodeAt(i);
    if (inString) {
      if (ch === 39) {
        if (i + 1 < len && src.charCodeAt(i + 1) === 39) i += 2;
        else {
          inString = false;
          i++;
        }
      } else {
        i++;
      }
      continue;
    }
    if (ch === 39) {
      inString = true;
      i++;
      continue;
    }
    if (ch === 47 && i + 1 < len && src.charCodeAt(i + 1) === 42) {
      const close = src.indexOf("*/", i + 2);
      i = close === -1 ? len : close + 2;
      continue;
    }
    if (i + kLen <= len) {
      let matched = true;
      for (let k = 0; k < kLen; k++) {
        const c = src.charCodeAt(i + k);
        const upperC = c >= 97 && c <= 122 ? c - 32 : c;
        if (upperC !== keywordUpper.charCodeAt(k)) {
          matched = false;
          break;
        }
      }
      if (matched) {
        const prev = i > 0 ? src.charCodeAt(i - 1) : 32;
        const isPrevWord =
          (prev >= 65 && prev <= 90) || (prev >= 97 && prev <= 122) || (prev >= 48 && prev <= 57) || prev === 95;
        if (!isPrevWord) return i;
      }
    }
    i++;
  }
  return -1;
}

interface ParsedArgsResult {
  args: IfcParamValue[];
  nextPos: number;
  error?: string | undefined;
}

function parseParamList(src: string, startPos: number, end: number): ParsedArgsResult {
  const args: IfcParamValue[] = [];
  let i = skipWsAndComments(src, startPos, end);
  if (i < end && src.charCodeAt(i) === 41) {
    return { args, nextPos: i + 1 };
  }

  while (i < end) {
    const valRes = parseSingleParam(src, i, end);
    if (valRes.error) return { args, nextPos: valRes.nextPos, error: valRes.error };
    args.push(valRes.value);
    i = skipWsAndComments(src, valRes.nextPos, end);
    if (i >= end) return { args, nextPos: i, error: "Unexpected end of parameter list before ')'" };
    const ch = src.charCodeAt(i);
    if (ch === 44) {
      i = skipWsAndComments(src, i + 1, end);
      continue;
    }
    if (ch === 41) {
      return { args, nextPos: i + 1 };
    }
    return { args, nextPos: i, error: `Expected ',' or ')' in parameter list, found '${src[i]}'` };
  }
  return { args, nextPos: i, error: "Unclosed parameter list" };
}

function parseSingleParam(
  src: string,
  pos: number,
  end: number,
): { value: IfcParamValue; nextPos: number; error?: string | undefined } {
  const i = skipWsAndComments(src, pos, end);
  if (i >= end) return { value: null, nextPos: i, error: "Unexpected end of input in parameter" };
  const ch = src.charCodeAt(i);

  // $ -> null
  if (ch === 36) return { value: null, nextPos: i + 1 };
  // * -> derived
  if (ch === 42) return { value: { kind: "derived" }, nextPos: i + 1 };

  // #123 -> entity ref
  if (ch === 35) {
    let j = i + 1;
    while (j < end && src.charCodeAt(j) >= 48 && src.charCodeAt(j) <= 57) j++;
    if (j === i + 1) return { value: null, nextPos: j, error: "Expected digits after '#'" };
    const raw = src.slice(i, j);
    return { value: { kind: "ref", id: Number(raw.slice(1)), raw }, nextPos: j };
  }

  // 'string'
  if (ch === 39) {
    let j = i + 1;
    let out = "";
    while (j < end) {
      const c = src.charCodeAt(j);
      if (c === 39) {
        if (j + 1 < end && src.charCodeAt(j + 1) === 39) {
          out += "'";
          j += 2;
          continue;
        }
        return { value: { kind: "string", value: out }, nextPos: j + 1 };
      }
      out += src[j];
      j++;
    }
    return { value: { kind: "string", value: out }, nextPos: end, error: "Unterminated string literal" };
  }

  // "binary hex"
  if (ch === 34) {
    let j = i + 1;
    while (j < end && src.charCodeAt(j) !== 34) j++;
    if (j >= end) return { value: null, nextPos: end, error: "Unterminated binary literal" };
    return { value: { kind: "string", value: src.slice(i + 1, j) }, nextPos: j + 1 };
  }

  // .ENUM.
  if (ch === 46) {
    const close = src.indexOf(".", i + 1);
    if (close === -1 || close >= end) return { value: null, nextPos: end, error: "Unterminated enum literal" };
    return { value: { kind: "enum", value: src.slice(i + 1, close).toUpperCase() }, nextPos: close + 1 };
  }

  // (list)
  if (ch === 40) {
    const inner = parseParamList(src, i + 1, end);
    if (inner.error) return { value: { kind: "list", items: inner.args }, nextPos: inner.nextPos, error: inner.error };
    return { value: { kind: "list", items: inner.args }, nextPos: inner.nextPos };
  }

  // number: [+-]?[0-9]+(\.[0-9]*)?([eE][+-]?[0-9]+)?
  if (ch === 43 || ch === 45 || (ch >= 48 && ch <= 57)) {
    let j = i;
    if (src.charCodeAt(j) === 43 || src.charCodeAt(j) === 45) j++;
    let hasDigits = false;
    while (j < end && src.charCodeAt(j) >= 48 && src.charCodeAt(j) <= 57) {
      hasDigits = true;
      j++;
    }
    let isFloat = false;
    if (j < end && src.charCodeAt(j) === 46) {
      isFloat = true;
      j++;
      while (j < end && src.charCodeAt(j) >= 48 && src.charCodeAt(j) <= 57) j++;
    }
    if (j < end && (src.charCodeAt(j) === 101 || src.charCodeAt(j) === 69)) {
      isFloat = true;
      j++;
      if (j < end && (src.charCodeAt(j) === 43 || src.charCodeAt(j) === 45)) j++;
      while (j < end && src.charCodeAt(j) >= 48 && src.charCodeAt(j) <= 57) j++;
    }
    if (!hasDigits) return { value: null, nextPos: i + 1, error: `Invalid numeric token at '${src.slice(i, i + 6)}'` };
    const num = Number(src.slice(i, j));
    return { value: { kind: "number", value: num, isInteger: !isFloat }, nextPos: j };
  }

  // Typed parameter KEYWORD(...)
  if ((ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122)) {
    let j = i;
    while (j < end) {
      const c = src.charCodeAt(j);
      if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95) j++;
      else break;
    }
    const kw = src.slice(i, j).toUpperCase();
    const afterKw = skipWsAndComments(src, j, end);
    if (afterKw < end && src.charCodeAt(afterKw) === 40) {
      const inner = parseParamList(src, afterKw + 1, end);
      if (inner.error) return { value: null, nextPos: inner.nextPos, error: inner.error };
      const innerVal: IfcParamValue =
        inner.args.length === 1 ? (inner.args[0] ?? null) : { kind: "list", items: inner.args };
      return { value: { kind: "typed", type: kw, value: innerVal }, nextPos: inner.nextPos };
    }
    return { value: { kind: "enum", value: kw }, nextPos: j };
  }

  return { value: null, nextPos: i + 1, error: `Unexpected token '${src[i]}'` };
}

interface ScannedIfcData {
  header: IfcHeaderMetadata;
  entities: IfcEntityRecord[];
  syntaxDiagnostics: IfcDiagnostic[];
  duplicateIdDiagnostics: IfcDiagnostic[];
}

function scanIfcContent(content: string): ScannedIfcData {
  const lineStarts = computeLineStarts(content);
  const syntaxDiagnostics: IfcDiagnostic[] = [];
  const duplicateIdDiagnostics: IfcDiagnostic[] = [];
  const header: IfcHeaderMetadata = { descriptions: [], schemas: [] };
  const entities: IfcEntityRecord[] = [];
  const len = content.length;

  // 1. Check opening ISO-10303-21; and closing END-ISO-10303-21;
  const firstPos = skipWsAndComments(content, 0, len);
  if (!content.startsWith("ISO-10303-21;", firstPos)) {
    const pos = offsetToLineCol(firstPos, lineStarts);
    syntaxDiagnostics.push(
      makeDiagnostic(IfcErrorCode.MISSING_ISO_HEADER, IfcErrorCode.MISSING_ISO_HEADER.message(), pos.line, pos.column),
    );
  }

  let endPos = len;
  while (endPos > 0) {
    const c = content.charCodeAt(endPos - 1);
    if (c === 32 || c === 9 || c === 10 || c === 13) endPos--;
    else break;
  }
  const trailerToken = "END-ISO-10303-21;";
  if (endPos < trailerToken.length || content.slice(endPos - trailerToken.length, endPos) !== trailerToken) {
    const pos = offsetToLineCol(Math.max(0, endPos - 1), lineStarts);
    syntaxDiagnostics.push(
      makeDiagnostic(
        IfcErrorCode.MISSING_ISO_TRAILER,
        IfcErrorCode.MISSING_ISO_TRAILER.message(),
        pos.line,
        pos.column,
      ),
    );
  }

  // 2. HEADER section
  const headerKwPos = findKeywordOutsideStrings(content, "HEADER;", 0);
  const headerEndPos = headerKwPos !== -1 ? findKeywordOutsideStrings(content, "ENDSEC;", headerKwPos + 7) : -1;
  if (headerKwPos === -1 || headerEndPos === -1) {
    syntaxDiagnostics.push(
      makeDiagnostic(
        IfcErrorCode.IFC_SYNTAX_ERROR,
        IfcErrorCode.IFC_SYNTAX_ERROR.message("Missing or unclosed 'HEADER; ... ENDSEC;' section"),
        1,
        1,
      ),
    );
  } else {
    let hi = skipWsAndComments(content, headerKwPos + 7, headerEndPos);
    while (hi < headerEndPos) {
      let kj = hi;
      while (kj < headerEndPos) {
        const c = content.charCodeAt(kj);
        if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95) kj++;
        else break;
      }
      if (kj === hi) {
        const pos = offsetToLineCol(hi, lineStarts);
        syntaxDiagnostics.push(
          makeDiagnostic(
            IfcErrorCode.IFC_SYNTAX_ERROR,
            IfcErrorCode.IFC_SYNTAX_ERROR.message(`Unexpected token '${content[hi]}' in HEADER`),
            pos.line,
            pos.column,
          ),
        );
        break;
      }
      const kw = content.slice(hi, kj).toUpperCase();
      const openParen = skipWsAndComments(content, kj, headerEndPos);
      if (openParen >= headerEndPos || content.charCodeAt(openParen) !== 40) {
        const pos = offsetToLineCol(openParen, lineStarts);
        syntaxDiagnostics.push(
          makeDiagnostic(
            IfcErrorCode.IFC_SYNTAX_ERROR,
            IfcErrorCode.IFC_SYNTAX_ERROR.message(`Expected '(' after header entity '${kw}'`),
            pos.line,
            pos.column,
          ),
        );
        break;
      }
      const parsed = parseParamList(content, openParen + 1, headerEndPos);
      if (parsed.error) {
        const pos = offsetToLineCol(parsed.nextPos, lineStarts);
        syntaxDiagnostics.push(
          makeDiagnostic(
            IfcErrorCode.IFC_SYNTAX_ERROR,
            IfcErrorCode.IFC_SYNTAX_ERROR.message(parsed.error),
            pos.line,
            pos.column,
          ),
        );
        break;
      }
      const semi = skipWsAndComments(content, parsed.nextPos, headerEndPos);
      if (semi >= headerEndPos || content.charCodeAt(semi) !== 59) {
        const pos = offsetToLineCol(semi, lineStarts);
        syntaxDiagnostics.push(
          makeDiagnostic(
            IfcErrorCode.IFC_SYNTAX_ERROR,
            IfcErrorCode.IFC_SYNTAX_ERROR.message(`Missing ';' after header entity '${kw}'`),
            pos.line,
            pos.column,
          ),
        );
        break;
      }
      if (kw === "FILE_DESCRIPTION") {
        const first = parsed.args[0];
        if (first && first.kind === "list") {
          for (const item of first.items) {
            if (item && item.kind === "string") header.descriptions.push(item.value);
          }
        }
        const second = parsed.args[1];
        if (second && second.kind === "string") header.implementationLevel = second.value;
      } else if (kw === "FILE_NAME") {
        const a0 = parsed.args[0];
        if (a0 && a0.kind === "string") header.fileName = a0.value;
        const a1 = parsed.args[1];
        if (a1 && a1.kind === "string") header.timeStamp = a1.value;
      } else if (kw === "FILE_SCHEMA") {
        const first = parsed.args[0];
        if (first && first.kind === "list") {
          for (const item of first.items) {
            if (item && item.kind === "string") header.schemas.push(item.value.trim());
          }
        }
      }
      hi = skipWsAndComments(content, semi + 1, headerEndPos);
    }

    if (header.schemas.length === 0) {
      const pos = offsetToLineCol(headerKwPos, lineStarts);
      syntaxDiagnostics.push(
        makeDiagnostic(
          IfcErrorCode.MISSING_FILE_SCHEMA,
          IfcErrorCode.MISSING_FILE_SCHEMA.message(),
          pos.line,
          pos.column,
        ),
      );
    }
  }

  // 3. DATA section
  let dataKwPos = findKeywordOutsideStrings(content, "DATA;", headerEndPos !== -1 ? headerEndPos + 7 : 0);
  let dataBodyStart = dataKwPos !== -1 ? dataKwPos + 5 : -1;
  if (dataKwPos === -1) {
    const dataNamed = findKeywordOutsideStrings(content, "DATA(", headerEndPos !== -1 ? headerEndPos + 7 : 0);
    if (dataNamed !== -1) {
      const semi = content.indexOf(";", dataNamed + 5);
      if (semi !== -1) {
        dataKwPos = dataNamed;
        dataBodyStart = semi + 1;
      }
    }
  }
  const dataEndPos = dataKwPos !== -1 ? findKeywordOutsideStrings(content, "ENDSEC;", dataBodyStart) : -1;
  if (dataKwPos === -1 || dataEndPos === -1) {
    syntaxDiagnostics.push(
      makeDiagnostic(
        IfcErrorCode.IFC_SYNTAX_ERROR,
        IfcErrorCode.IFC_SYNTAX_ERROR.message("Missing or unclosed 'DATA; ... ENDSEC;' section"),
        1,
        1,
      ),
    );
    return { header, entities, syntaxDiagnostics, duplicateIdDiagnostics };
  }

  const seenIds = new Set<number>();
  let di = skipWsAndComments(content, dataBodyStart, dataEndPos);
  while (di < dataEndPos) {
    if (content.charCodeAt(di) !== 35) {
      const pos = offsetToLineCol(di, lineStarts);
      syntaxDiagnostics.push(
        makeDiagnostic(
          IfcErrorCode.IFC_SYNTAX_ERROR,
          IfcErrorCode.IFC_SYNTAX_ERROR.message(`Expected '#' entity declaration, found '${content[di]}'`),
          pos.line,
          pos.column,
        ),
      );
      const nextSemi = content.indexOf(";", di);
      if (nextSemi === -1 || nextSemi >= dataEndPos) break;
      di = skipWsAndComments(content, nextSemi + 1, dataEndPos);
      continue;
    }

    const stmtStart = di;
    let idEnd = di + 1;
    while (idEnd < dataEndPos && content.charCodeAt(idEnd) >= 48 && content.charCodeAt(idEnd) <= 57) idEnd++;
    if (idEnd === di + 1) {
      const pos = offsetToLineCol(di, lineStarts);
      syntaxDiagnostics.push(
        makeDiagnostic(
          IfcErrorCode.IFC_SYNTAX_ERROR,
          IfcErrorCode.IFC_SYNTAX_ERROR.message("Invalid entity instance identifier '#'"),
          pos.line,
          pos.column,
        ),
      );
      break;
    }
    const rawId = content.slice(stmtStart, idEnd);
    const id = Number(rawId.slice(1));

    const eqPos = skipWsAndComments(content, idEnd, dataEndPos);
    if (eqPos >= dataEndPos || content.charCodeAt(eqPos) !== 61) {
      const pos = offsetToLineCol(eqPos, lineStarts);
      syntaxDiagnostics.push(
        makeDiagnostic(
          IfcErrorCode.IFC_SYNTAX_ERROR,
          IfcErrorCode.IFC_SYNTAX_ERROR.message(`Expected '=' after entity '${rawId}'`),
          pos.line,
          pos.column,
        ),
      );
      break;
    }

    const recStart = skipWsAndComments(content, eqPos + 1, dataEndPos);
    let type = "";
    let args: IfcParamValue[] = [];
    let argsRaw = "";
    let afterRecord = recStart;

    if (recStart < dataEndPos && content.charCodeAt(recStart) === 40) {
      // Complex record: ((SUBTYPE1(...) SUBTYPE2(...)))
      let depth = 1;
      let scan = recStart + 1;
      let inStr = false;
      while (scan < dataEndPos && depth > 0) {
        const c = content.charCodeAt(scan);
        if (inStr) {
          if (c === 39) {
            if (scan + 1 < dataEndPos && content.charCodeAt(scan + 1) === 39) scan += 2;
            else {
              inStr = false;
              scan++;
            }
          } else scan++;
        } else {
          if (c === 39) inStr = true;
          else if (c === 40) depth++;
          else if (c === 41) depth--;
          scan++;
        }
      }
      if (depth !== 0) {
        const pos = offsetToLineCol(recStart, lineStarts);
        syntaxDiagnostics.push(
          makeDiagnostic(
            IfcErrorCode.IFC_SYNTAX_ERROR,
            IfcErrorCode.IFC_SYNTAX_ERROR.message(`Unclosed complex record for '${rawId}'`),
            pos.line,
            pos.column,
          ),
        );
        break;
      }
      type = "COMPLEX_RECORD";
      argsRaw = content.slice(recStart + 1, scan - 1);
      afterRecord = scan;
    } else {
      let kwEnd = recStart;
      while (kwEnd < dataEndPos) {
        const c = content.charCodeAt(kwEnd);
        if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95) kwEnd++;
        else break;
      }
      type = content.slice(recStart, kwEnd).toUpperCase();
      const openParen = skipWsAndComments(content, kwEnd, dataEndPos);
      if (!type || openParen >= dataEndPos || content.charCodeAt(openParen) !== 40) {
        const pos = offsetToLineCol(recStart, lineStarts);
        syntaxDiagnostics.push(
          makeDiagnostic(
            IfcErrorCode.IFC_SYNTAX_ERROR,
            IfcErrorCode.IFC_SYNTAX_ERROR.message(`Expected 'KEYWORD(...)' for entity '${rawId}'`),
            pos.line,
            pos.column,
          ),
        );
        const nextSemi = content.indexOf(";", recStart);
        if (nextSemi === -1 || nextSemi >= dataEndPos) break;
        di = skipWsAndComments(content, nextSemi + 1, dataEndPos);
        continue;
      }
      const parsed = parseParamList(content, openParen + 1, dataEndPos);
      if (parsed.error) {
        const pos = offsetToLineCol(parsed.nextPos, lineStarts);
        syntaxDiagnostics.push(
          makeDiagnostic(
            IfcErrorCode.IFC_SYNTAX_ERROR,
            IfcErrorCode.IFC_SYNTAX_ERROR.message(`${parsed.error} in '${rawId}'`),
            pos.line,
            pos.column,
          ),
        );
        const nextSemi = content.indexOf(";", parsed.nextPos);
        if (nextSemi === -1 || nextSemi >= dataEndPos) break;
        di = skipWsAndComments(content, nextSemi + 1, dataEndPos);
        continue;
      }
      args = parsed.args;
      argsRaw = content.slice(openParen + 1, Math.max(openParen + 1, parsed.nextPos - 1));
      afterRecord = parsed.nextPos;
    }

    const semiPos = skipWsAndComments(content, afterRecord, dataEndPos);
    if (semiPos >= dataEndPos || content.charCodeAt(semiPos) !== 59) {
      const pos = offsetToLineCol(semiPos, lineStarts);
      syntaxDiagnostics.push(
        makeDiagnostic(
          IfcErrorCode.IFC_SYNTAX_ERROR,
          IfcErrorCode.IFC_SYNTAX_ERROR.message(`Missing ';' terminating entity '${rawId}'`),
          pos.line,
          pos.column,
        ),
      );
      break;
    }

    const startLC = offsetToLineCol(stmtStart, lineStarts);
    const record: IfcEntityRecord = {
      id,
      rawId,
      type,
      argsRaw,
      args,
      startOffset: stmtStart,
      endOffset: semiPos + 1,
      line: startLC.line,
    };

    if (seenIds.has(id)) {
      duplicateIdDiagnostics.push(
        makeDiagnostic(
          IfcErrorCode.DUPLICATE_ENTITY_ID,
          IfcErrorCode.DUPLICATE_ENTITY_ID.message(id),
          startLC.line,
          startLC.column,
          { entityId: id },
        ),
      );
    } else {
      seenIds.add(id);
    }
    entities.push(record);
    di = skipWsAndComments(content, semiPos + 1, dataEndPos);
  }

  return { header, entities, syntaxDiagnostics, duplicateIdDiagnostics };
}

function asRefId(val: IfcParamValue | undefined): number | undefined {
  return val && val.kind === "ref" ? val.id : undefined;
}

function asString(val: IfcParamValue | undefined): string | undefined {
  return val && val.kind === "string" ? val.value : undefined;
}

function asNumber(val: IfcParamValue | undefined): number | undefined {
  return val && val.kind === "number" ? val.value : undefined;
}

function asEnum(val: IfcParamValue | undefined): string | undefined {
  return val && val.kind === "enum" ? val.value : undefined;
}

function asRefIds(val: IfcParamValue | undefined): number[] {
  if (!val || val.kind !== "list") return [];
  const ids: number[] = [];
  for (const item of val.items) {
    if (item && item.kind === "ref") ids.push(item.id);
  }
  return ids;
}

function unwrapTypedValue(val: IfcParamValue | undefined): {
  value: string | number | boolean | null;
  valueType?: string | undefined;
} {
  if (!val) return { value: null };
  if (val.kind === "typed") {
    const inner = unwrapTypedValue(val.value);
    return { value: inner.value, valueType: val.type };
  }
  if (val.kind === "string") return { value: val.value };
  if (val.kind === "number") return { value: val.value };
  if (val.kind === "enum") {
    if (val.value === "T" || val.value === "TRUE") return { value: true };
    if (val.value === "F" || val.value === "FALSE") return { value: false };
    return { value: val.value };
  }
  return { value: null };
}

function buildFallbackIfcIndex(scanned: ScannedIfcData): IfcDocumentIndex {
  const entitiesById = new Map<number, IfcEntityRecord>();
  const entitiesByGuid = new Map<string, IfcEntityRecord[]>();
  const entitiesByType = new Map<string, IfcEntityRecord[]>();

  for (const ent of scanned.entities) {
    if (!entitiesById.has(ent.id)) entitiesById.set(ent.id, ent);
    const byT = entitiesByType.get(ent.type) ?? [];
    byT.push(ent);
    entitiesByType.set(ent.type, byT);
    if (isRootType(ent.type)) {
      const guid = asString(ent.args[0]);
      if (guid !== undefined) {
        const byG = entitiesByGuid.get(guid) ?? [];
        byG.push(ent);
        entitiesByGuid.set(guid, byG);
      }
    }
  }

  const containedInStoreyByElementId = new Map<number, number>();
  for (const rel of entitiesByType.get("IFCRELCONTAINEDINSPATIALSTRUCTURE") ?? []) {
    const structureId = asRefId(rel.args[5]);
    if (structureId === undefined) continue;
    for (const elemId of asRefIds(rel.args[4])) {
      containedInStoreyByElementId.set(elemId, structureId);
    }
  }

  const propertySetsByElementId = new Map<number, IfcPropertySet[]>();
  const quantitiesByElementId = new Map<number, IfcQuantitySet[]>();
  for (const rel of entitiesByType.get("IFCRELDEFINESBYPROPERTIES") ?? []) {
    const propDefId = asRefId(rel.args[5]);
    if (propDefId === undefined) continue;
    const propDef = entitiesById.get(propDefId);
    if (!propDef) continue;
    const relatedIds = asRefIds(rel.args[4]);

    if (propDef.type === "IFCPROPERTYSET") {
      const properties: Record<string, IfcPropertyValue> = {};
      for (const pid of asRefIds(propDef.args[4])) {
        const pEnt = entitiesById.get(pid);
        if (!pEnt || pEnt.type !== "IFCPROPERTYSINGLEVALUE") continue;
        const pName = asString(pEnt.args[0]);
        if (!pName) continue;
        const { value, valueType } = unwrapTypedValue(pEnt.args[2]);
        properties[pName] = { name: pName, value, valueType, entityId: pEnt.id };
      }
      const pset: IfcPropertySet = {
        id: propDef.id,
        globalId: asString(propDef.args[0]),
        name: asString(propDef.args[2]) ?? "",
        properties,
      };
      for (const eid of relatedIds) {
        const arr = propertySetsByElementId.get(eid) ?? [];
        arr.push(pset);
        propertySetsByElementId.set(eid, arr);
      }
    } else if (propDef.type === "IFCELEMENTQUANTITY") {
      const quantities: Record<string, IfcQuantityValue> = {};
      const qListVal = propDef.args[5] ?? propDef.args[4];
      for (const qid of asRefIds(qListVal)) {
        const qEnt = entitiesById.get(qid);
        if (!qEnt) continue;
        const qName = asString(qEnt.args[0]);
        const qNum = asNumber(qEnt.args[3]);
        if (!qName || qNum === undefined) continue;
        let kind: IfcQuantityValue["kind"] = "length";
        if (qEnt.type === "IFCQUANTITYAREA") kind = "area";
        else if (qEnt.type === "IFCQUANTITYVOLUME") kind = "volume";
        else if (qEnt.type === "IFCQUANTITYCOUNT") kind = "count";
        else if (qEnt.type === "IFCQUANTITYWEIGHT") kind = "weight";
        else if (qEnt.type === "IFCQUANTITYTIME") kind = "time";
        quantities[qName] = { name: qName, kind, value: qNum, entityId: qEnt.id };
      }
      const qset: IfcQuantitySet = {
        id: propDef.id,
        globalId: asString(propDef.args[0]),
        name: asString(propDef.args[2]) ?? "",
        quantities,
      };
      for (const eid of relatedIds) {
        const arr = quantitiesByElementId.get(eid) ?? [];
        arr.push(qset);
        quantitiesByElementId.set(eid, arr);
      }
    }
  }

  const voidsByElementId = new Map<number, number[]>();
  for (const rel of entitiesByType.get("IFCRELVOIDSELEMENT") ?? []) {
    const elemId = asRefId(rel.args[4]);
    const openId = asRefId(rel.args[5]);
    if (elemId !== undefined && openId !== undefined) {
      const list = voidsByElementId.get(elemId) ?? [];
      list.push(openId);
      voidsByElementId.set(elemId, list);
    }
  }

  const fillsByOpeningId = new Map<number, number[]>();
  for (const rel of entitiesByType.get("IFCRELFILLSELEMENT") ?? []) {
    const openId = asRefId(rel.args[4]);
    const fillId = asRefId(rel.args[5]);
    if (openId !== undefined && fillId !== undefined) {
      const list = fillsByOpeningId.get(openId) ?? [];
      list.push(fillId);
      fillsByOpeningId.set(openId, list);
    }
  }

  const spaceBoundaries: IfcSpaceBoundaryRecord[] = [];
  for (const rel of entitiesByType.get("IFCRELSPACEBOUNDARY") ?? []) {
    const spaceId = asRefId(rel.args[4]);
    if (spaceId === undefined) continue;
    spaceBoundaries.push({
      id: rel.id,
      spaceId,
      relatedElementId: asRefId(rel.args[5]),
      physicalOrVirtual: asEnum(rel.args[7]) ?? "NOTDEFINED",
      internalOrExternal: asEnum(rel.args[8]) ?? "NOTDEFINED",
    });
  }

  const aggChildren = new Map<number, number[]>();
  for (const rel of entitiesByType.get("IFCRELAGGREGATES") ?? []) {
    const parentId = asRefId(rel.args[4]);
    if (parentId === undefined) continue;
    const arr = aggChildren.get(parentId) ?? [];
    for (const cid of asRefIds(rel.args[5])) arr.push(cid);
    aggChildren.set(parentId, arr);
  }

  const buildSpatialNode = (id: number, visited: Set<number>): IfcSpatialNode | null => {
    if (visited.has(id)) return null;
    const ent = entitiesById.get(id);
    if (!ent) return null;
    visited.add(id);
    const children: IfcSpatialNode[] = [];
    for (const cid of aggChildren.get(id) ?? []) {
      const child = buildSpatialNode(cid, visited);
      if (child) children.push(child);
    }
    const containedElementIds: number[] = [];
    for (const [eid, sid] of containedInStoreyByElementId) {
      if (sid === id) containedElementIds.push(eid);
    }
    return {
      id,
      globalId: asString(ent.args[0]),
      ifcType: ent.type,
      name: asString(ent.args[2]) ?? `#${id}`,
      longName: asString(ent.args[7]),
      elevationM: ent.type === "IFCBUILDINGSTOREY" ? asNumber(ent.args[9]) : undefined,
      children,
      containedElementIds,
    };
  };

  const spatialTree: IfcSpatialNode[] = [];
  for (const proj of entitiesByType.get("IFCPROJECT") ?? []) {
    const node = buildSpatialNode(proj.id, new Set());
    if (node) spatialTree.push(node);
  }

  const systemsByElementId = new Map<number, number[]>();
  for (const rel of entitiesByType.get("IFCRELASSIGNSTOGROUP") ?? []) {
    const groupId = asRefId(rel.args[6]);
    if (groupId === undefined) continue;
    for (const eid of asRefIds(rel.args[4])) {
      const arr = systemsByElementId.get(eid) ?? [];
      arr.push(groupId);
      systemsByElementId.set(eid, arr);
    }
  }

  const materialsByElementId = new Map<number, string[]>();
  for (const rel of entitiesByType.get("IFCRELASSOCIATESMATERIAL") ?? []) {
    const matRef = asRefId(rel.args[5]);
    if (matRef === undefined) continue;
    const matEnt = entitiesById.get(matRef);
    const matName = matEnt ? (asString(matEnt.args[0]) ?? asString(matEnt.args[2])) : undefined;
    if (!matName) continue;
    for (const eid of asRefIds(rel.args[4])) {
      const arr = materialsByElementId.get(eid) ?? [];
      arr.push(matName);
      materialsByElementId.set(eid, arr);
    }
  }

  const classificationsByElementId = new Map<
    number,
    Array<{ system?: string; itemReference: string; name?: string }>
  >();
  for (const rel of entitiesByType.get("IFCRELASSOCIATESCLASSIFICATION") ?? []) {
    const clsRef = asRefId(rel.args[5]);
    if (clsRef === undefined) continue;
    const clsEnt = entitiesById.get(clsRef);
    if (!clsEnt) continue;
    const itemRef = asString(clsEnt.args[1]) ?? asString(clsEnt.args[0]) ?? "";
    const clsName = asString(clsEnt.args[2]);
    for (const eid of asRefIds(rel.args[4])) {
      const arr = classificationsByElementId.get(eid) ?? [];
      arr.push(clsName !== undefined ? { itemReference: itemRef, name: clsName } : { itemReference: itemRef });
      classificationsByElementId.set(eid, arr);
    }
  }

  const units: IfcUnitScale = {
    lengthToMeter: 1,
    areaToSqMeter: 1,
    volumeToCubicMeter: 1,
    angleToRadian: 1,
  };

  return {
    schema: scanned.header.schemas[0] ?? "",
    header: scanned.header,
    entities: scanned.entities,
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
    portConnections: [],
    systemsByElementId,
    materialsByElementId,
    classificationsByElementId,
    units,
  };
}

// ============================================================================
// Semantic & Index Linting (IFC1005, IFC2xxx–IFC4xxx, IFC5004)
// ============================================================================

function collectParamRefs(val: IfcParamValue | undefined, out: number[]): void {
  if (!val) return;
  if (val.kind === "ref") {
    out.push(val.id);
  } else if (val.kind === "typed") {
    collectParamRefs(val.value, out);
  } else if (val.kind === "list") {
    for (const item of val.items) collectParamRefs(item, out);
  }
}

function detectDirectedGraphCycles(
  edges: Map<number, number[]>,
  kind: string,
  entitiesById: Map<number, IfcEntityRecord>,
  diagnostics: IfcDiagnostic[],
): void {
  const color = new Map<number, 0 | 1 | 2>();
  const reported = new Set<number>();

  const dfs = (u: number) => {
    color.set(u, 1);
    for (const v of edges.get(u) ?? []) {
      const state = color.get(v) ?? 0;
      if (state === 1 && !reported.has(v)) {
        reported.add(v);
        const ent = entitiesById.get(v) ?? entitiesById.get(u);
        diagnostics.push(
          makeDiagnostic(
            IfcErrorCode.CYCLIC_HIERARCHY,
            IfcErrorCode.CYCLIC_HIERARCHY.message(kind, v),
            ent?.line ?? 1,
            1,
            { entityId: v },
          ),
        );
      } else if (state === 0) {
        dfs(v);
      }
    }
    color.set(u, 2);
  };

  for (const nodeId of edges.keys()) {
    if ((color.get(nodeId) ?? 0) === 0) dfs(nodeId);
  }
}

/**
 * Lint a pre-built `IfcDocumentIndex` across schema, reference integrity,
 * GUID formatting, cyclic hierarchies, arity, enums, spatial containment,
 * space boundaries, EXPRESS `WHERE` rules, and fire/thermal properties.
 */
export function lintIfcIndex(index: IfcDocumentIndex): IfcDiagnostic[] {
  const diagnostics: IfcDiagnostic[] = [];

  // 1. Header schema check (IFC1004 / IFC1005)
  const schemas = index.header.schemas.length > 0 ? index.header.schemas : index.schema ? [index.schema] : [];
  for (const schema of schemas) {
    if (!SUPPORTED_IFC_SCHEMA_RE.test(schema.trim())) {
      diagnostics.push(
        makeDiagnostic(IfcErrorCode.UNSUPPORTED_IFC_SCHEMA, IfcErrorCode.UNSUPPORTED_IFC_SCHEMA.message(schema), 1, 1),
      );
    }
  }

  // 2. Duplicate entity IDs if present in index.entities
  const seenIds = new Set<number>();
  const seenGuids = new Map<string, IfcEntityRecord>();

  // 3. Per-entity checks
  for (const ent of index.entities) {
    if (seenIds.has(ent.id)) {
      diagnostics.push(
        makeDiagnostic(
          IfcErrorCode.DUPLICATE_ENTITY_ID,
          IfcErrorCode.DUPLICATE_ENTITY_ID.message(ent.id),
          ent.line,
          1,
          { entityId: ent.id },
        ),
      );
    } else {
      seenIds.add(ent.id);
    }

    // Dangling #id references (IFC2001)
    const refs: number[] = [];
    for (const arg of ent.args) collectParamRefs(arg, refs);
    for (const refId of refs) {
      if (!index.entitiesById.has(refId)) {
        diagnostics.push(
          makeDiagnostic(
            IfcErrorCode.DANGLING_ENTITY_REF,
            IfcErrorCode.DANGLING_ENTITY_REF.message(refId),
            ent.line,
            1,
            { entityId: ent.id },
          ),
        );
      }
    }

    // Unknown entity keyword (IFC3001)
    if (ent.type !== "COMPLEX_RECORD" && !isKnownIfcKeyword(ent.type)) {
      diagnostics.push(
        makeDiagnostic(
          IfcErrorCode.UNKNOWN_IFC_ENTITY,
          IfcErrorCode.UNKNOWN_IFC_ENTITY.message(ent.type),
          ent.line,
          1,
          { entityId: ent.id },
        ),
      );
    }

    // Arity mismatch on core entities (IFC3002)
    const arity = CORE_ENTITY_ARITY[ent.type];
    if (arity) {
      const [minA, maxA] = arity;
      if (ent.args.length < minA || ent.args.length > maxA) {
        const expectedStr = minA === maxA ? `${minA}` : `${minA}..${maxA}`;
        diagnostics.push(
          makeDiagnostic(
            IfcErrorCode.ATTRIBUTE_ARITY_MISMATCH,
            IfcErrorCode.ATTRIBUTE_ARITY_MISMATCH.message(ent.type, ent.args.length, expectedStr),
            ent.line,
            1,
            { entityId: ent.id },
          ),
        );
      }
    }

    // Invalid enum literals (IFC3003)
    const enumSpecs = ENTITY_ENUM_CHECKS[ent.type];
    if (enumSpecs) {
      for (const spec of enumSpecs) {
        const argVal = ent.args[spec.attrIndex];
        if (argVal && argVal.kind !== "derived") {
          if (argVal.kind === "enum") {
            if (!spec.valid.has(argVal.value)) {
              diagnostics.push(
                makeDiagnostic(
                  IfcErrorCode.INVALID_ENUM_LITERAL,
                  IfcErrorCode.INVALID_ENUM_LITERAL.message(`.${argVal.value}.`, ent.type, spec.attrName),
                  ent.line,
                  1,
                  { entityId: ent.id },
                ),
              );
            }
          } else {
            diagnostics.push(
              makeDiagnostic(
                IfcErrorCode.INVALID_ENUM_LITERAL,
                IfcErrorCode.INVALID_ENUM_LITERAL.message(String(argVal.kind), ent.type, spec.attrName),
                ent.line,
                1,
                { entityId: ent.id },
              ),
            );
          }
        }
      }
    }

    // GlobalId checks on IfcRoot subtypes (IFC2003, IFC2004, IFC4004)
    if (isRootType(ent.type)) {
      const guidVal = ent.args[0];
      const guid = asString(guidVal);
      if (guid === undefined || guid.trim().length === 0) {
        diagnostics.push(
          makeDiagnostic(
            IfcErrorCode.EXPRESS_WHERE_VIOLATION,
            IfcErrorCode.EXPRESS_WHERE_VIOLATION.message(
              "IfcRoot.GlobalIdNonEmpty",
              `Entity '${ent.type}' '#${ent.id}' has empty or missing GlobalId`,
            ),
            ent.line,
            1,
            { entityId: ent.id },
          ),
        );
      } else {
        if (!VALID_IFC_GUID_RE.test(guid)) {
          diagnostics.push(
            makeDiagnostic(IfcErrorCode.INVALID_GLOBAL_ID, IfcErrorCode.INVALID_GLOBAL_ID.message(guid), ent.line, 1, {
              entityId: ent.id,
              globalId: guid,
            }),
          );
        }
        const firstOwner = seenGuids.get(guid);
        if (firstOwner) {
          diagnostics.push(
            makeDiagnostic(
              IfcErrorCode.DUPLICATE_GLOBAL_ID,
              IfcErrorCode.DUPLICATE_GLOBAL_ID.message(guid, firstOwner.id),
              ent.line,
              1,
              { entityId: ent.id, globalId: guid },
            ),
          );
        } else {
          seenGuids.set(guid, ent);
        }
      }
    }

    // EXPRESS WHERE rules (IFC4004)
    if (ent.type === "IFCEXTRUDEDAREASOLID") {
      const depth = asNumber(ent.args[3]);
      if (depth !== undefined && depth <= 0) {
        diagnostics.push(
          makeDiagnostic(
            IfcErrorCode.EXPRESS_WHERE_VIOLATION,
            IfcErrorCode.EXPRESS_WHERE_VIOLATION.message(
              "IfcExtrudedAreaSolid.ValidExtrusionDepth",
              `Extrusion depth ${depth} on '#${ent.id}' must be strictly positive (> 0)`,
            ),
            ent.line,
            1,
            { entityId: ent.id },
          ),
        );
      }
    } else if (ent.type === "IFCRECTANGLEPROFILEDEF") {
      const xDim = asNumber(ent.args[3]);
      const yDim = asNumber(ent.args[4]);
      if ((xDim !== undefined && xDim <= 0) || (yDim !== undefined && yDim <= 0)) {
        diagnostics.push(
          makeDiagnostic(
            IfcErrorCode.EXPRESS_WHERE_VIOLATION,
            IfcErrorCode.EXPRESS_WHERE_VIOLATION.message(
              "IfcRectangleProfileDef.PositiveDimensions",
              `Profile '#${ent.id}' requires positive XDim/YDim (got ${xDim}, ${yDim})`,
            ),
            ent.line,
            1,
            { entityId: ent.id },
          ),
        );
      }
    } else if (ent.type === "IFCCIRCLEPROFILEDEF") {
      const radius = asNumber(ent.args[3]);
      if (radius !== undefined && radius <= 0) {
        diagnostics.push(
          makeDiagnostic(
            IfcErrorCode.EXPRESS_WHERE_VIOLATION,
            IfcErrorCode.EXPRESS_WHERE_VIOLATION.message(
              "IfcCircleProfileDef.PositiveRadius",
              `Circle profile '#${ent.id}' requires positive Radius (got ${radius})`,
            ),
            ent.line,
            1,
            { entityId: ent.id },
          ),
        );
      }
    } else if (ent.type === "IFCDOOR" || ent.type === "IFCWINDOW") {
      const h = asNumber(ent.args[8]);
      const w = asNumber(ent.args[9]);
      if ((h !== undefined && h <= 0) || (w !== undefined && w <= 0)) {
        diagnostics.push(
          makeDiagnostic(
            IfcErrorCode.EXPRESS_WHERE_VIOLATION,
            IfcErrorCode.EXPRESS_WHERE_VIOLATION.message(
              `${ent.type}.PositiveOverallDimensions`,
              `Element '#${ent.id}' requires positive OverallHeight/OverallWidth (got ${h}, ${w})`,
            ),
            ent.line,
            1,
            { entityId: ent.id },
          ),
        );
      }
    } else if (ent.type === "IFCDIRECTION") {
      const ratios = ent.args[0];
      if (ratios && ratios.kind === "list") {
        let sumSq = 0;
        for (const item of ratios.items) {
          const n = asNumber(item);
          if (n !== undefined) sumSq += n * n;
        }
        if (ratios.items.length > 0 && sumSq === 0) {
          diagnostics.push(
            makeDiagnostic(
              IfcErrorCode.EXPRESS_WHERE_VIOLATION,
              IfcErrorCode.EXPRESS_WHERE_VIOLATION.message(
                "IfcDirection.MagnitudeGreaterZero",
                `Direction vector '#${ent.id}' has zero magnitude`,
              ),
              ent.line,
              1,
              { entityId: ent.id },
            ),
          );
        }
      }
    } else if (ent.type === "IFCLOCALPLACEMENT") {
      if (ent.args.length >= 2 && ent.args[1] === null) {
        diagnostics.push(
          makeDiagnostic(
            IfcErrorCode.EXPRESS_WHERE_VIOLATION,
            IfcErrorCode.EXPRESS_WHERE_VIOLATION.message(
              "IfcLocalPlacement.RelativePlacementRequired",
              `IfcLocalPlacement '#${ent.id}' has null RelativePlacement`,
            ),
            ent.line,
            1,
            { entityId: ent.id },
          ),
        );
      }
    }
  }

  // 4. Cyclic IfcLocalPlacement & IfcRelAggregates (IFC2005)
  const placementEdges = new Map<number, number[]>();
  for (const lp of index.entitiesByType.get("IFCLOCALPLACEMENT") ?? []) {
    const parentId = asRefId(lp.args[0]);
    if (parentId !== undefined) {
      placementEdges.set(lp.id, [parentId]);
    }
  }
  detectDirectedGraphCycles(placementEdges, "IfcLocalPlacement", index.entitiesById, diagnostics);

  const aggEdges = new Map<number, number[]>();
  const aggregatedChildren = new Set<number>();
  for (const rel of index.entitiesByType.get("IFCRELAGGREGATES") ?? []) {
    const parentId = asRefId(rel.args[4]);
    if (parentId === undefined) continue;
    const kids = asRefIds(rel.args[5]);
    const existing = aggEdges.get(parentId) ?? [];
    for (const k of kids) {
      existing.push(k);
      aggregatedChildren.add(k);
    }
    aggEdges.set(parentId, existing);
  }
  detectDirectedGraphCycles(aggEdges, "IfcRelAggregates", index.entitiesById, diagnostics);

  // 5. IfcProject & UnitsInContext checks (IFC4002, IFC3004)
  const projects = index.entitiesByType.get("IFCPROJECT") ?? [];
  if (index.entities.length > 0 && projects.length === 0) {
    diagnostics.push(
      makeDiagnostic(IfcErrorCode.MISSING_IFC_PROJECT, IfcErrorCode.MISSING_IFC_PROJECT.message(), 1, 1),
    );
  }
  for (const proj of projects) {
    const unitAssignId = asRefId(proj.args[8]);
    const unitEnt = unitAssignId !== undefined ? index.entitiesById.get(unitAssignId) : undefined;
    if (!unitEnt || unitEnt.type !== "IFCUNITASSIGNMENT") {
      diagnostics.push(
        makeDiagnostic(
          IfcErrorCode.MISSING_UNIT_ASSIGNMENT,
          IfcErrorCode.MISSING_UNIT_ASSIGNMENT.message(proj.id),
          proj.line,
          1,
          { entityId: proj.id, globalId: asString(proj.args[0]) },
        ),
      );
    }
  }

  // 6. Orphaned building elements (IFC4001)
  const containedElements = new Set<number>(index.containedInStoreyByElementId.keys());
  for (const rel of index.entitiesByType.get("IFCRELCONTAINEDINSPATIALSTRUCTURE") ?? []) {
    for (const eid of asRefIds(rel.args[4])) containedElements.add(eid);
  }
  for (const ent of index.entities) {
    if (!BUILDING_ELEMENT_TYPES.has(ent.type)) continue;
    if (!containedElements.has(ent.id) && !aggregatedChildren.has(ent.id)) {
      diagnostics.push(
        makeDiagnostic(
          IfcErrorCode.ORPHANED_BUILDING_ELEMENT,
          IfcErrorCode.ORPHANED_BUILDING_ELEMENT.message(ent.type, ent.id),
          ent.line,
          1,
          { entityId: ent.id, globalId: asString(ent.args[0]) },
        ),
      );
    }
  }

  // 7. Space boundary completeness on IfcSpace (IFC4003)
  const spacesWithBoundary = new Set<number>();
  for (const sb of index.spaceBoundaries) {
    spacesWithBoundary.add(sb.spaceId);
  }
  for (const rel of index.entitiesByType.get("IFCRELSPACEBOUNDARY") ?? []) {
    const spaceId = asRefId(rel.args[4]);
    if (spaceId !== undefined) spacesWithBoundary.add(spaceId);
  }
  for (const sp of index.entitiesByType.get("IFCSPACE") ?? []) {
    if (!spacesWithBoundary.has(sp.id)) {
      const spName = asString(sp.args[2]) ?? `#${sp.id}`;
      diagnostics.push(
        makeDiagnostic(
          IfcErrorCode.MISSING_SPACE_BOUNDARY,
          IfcErrorCode.MISSING_SPACE_BOUNDARY.message(spName, sp.id),
          sp.line,
          1,
          { entityId: sp.id, globalId: asString(sp.args[0]) },
        ),
      );
    }
  }

  // 8. Missing fire/thermal property on envelope & fire-barrier elements (IFC5004)
  for (const ent of index.entities) {
    if (
      ent.type !== "IFCWALL" &&
      ent.type !== "IFCWALLSTANDARDCASE" &&
      ent.type !== "IFCDOOR" &&
      ent.type !== "IFCWINDOW"
    ) {
      continue;
    }
    const psets = index.propertySetsByElementId.get(ent.id) ?? [];
    let hasFireOrThermal = false;
    for (const ps of psets) {
      if (ps.properties["FireRating"] !== undefined || ps.properties["ThermalTransmittance"] !== undefined) {
        hasFireOrThermal = true;
        break;
      }
    }
    if (!hasFireOrThermal) {
      diagnostics.push(
        makeDiagnostic(
          IfcErrorCode.MISSING_FIRE_THERMAL_PROPERTY,
          IfcErrorCode.MISSING_FIRE_THERMAL_PROPERTY.message(ent.type, ent.id),
          ent.line,
          1,
          { entityId: ent.id, globalId: asString(ent.args[0]) },
        ),
      );
    }
  }

  return diagnostics;
}

/**
 * Lint raw IFC STEP-21 file content.
 * When `index` is omitted, uses the built-in lightweight SPF scanner fallback
 * so linting runs standalone without external indexing dependencies.
 */
export function lintIfcContent(content: string, index?: IfcDocumentIndex): IfcDiagnostic[] {
  const scanned = scanIfcContent(content);
  const effectiveIndex = index ?? buildFallbackIfcIndex(scanned);
  const indexDiags = lintIfcIndex(effectiveIndex);

  const combined = index
    ? [...scanned.syntaxDiagnostics, ...scanned.duplicateIdDiagnostics, ...indexDiags]
    : [...scanned.syntaxDiagnostics, ...indexDiags];

  const deduped: IfcDiagnostic[] = [];
  const seen = new Set<string>();
  for (const d of combined) {
    const key = `${d.code}:${d.entityId ?? ""}:${d.line}:${d.message}`;
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(d);
    }
  }
  return deduped;
}
