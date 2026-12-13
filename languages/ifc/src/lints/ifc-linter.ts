// SPDX-License-Identifier: AGPL-3.0-or-later

import { collectCstSyntaxErrors, inspectCstFraming } from "../cst-walker.js";
import { IfcErrorCode, formatIfcErrorCode } from "../errors.js";
import { validateIfcGuid } from "../ifc-utils.js";
import { indexIfcFromCst } from "../indexing.js";
import "../schema-gen/ifc4x3-catalog.js";
import { getEntityArityRange, getSchemaEntityDef } from "../schema.js";
import type { IfcDiagnostic, IfcDocumentIndex, IfcEntityRecord, IfcParamValue } from "../types.js";
import { parseIfcCst } from "../wasm-parser.js";

function isDigitsOnly(s: string): boolean {
  if (s.length === 0) return false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 48 || c > 57) return false;
  }
  return true;
}

function isSupportedIfcSchema(schema: string): boolean {
  const upper = schema.trim().toUpperCase();
  if (upper === "IFC2X3" || upper === "IFC4") return true;
  if (!upper.startsWith("IFC4X")) return false;
  const xChar = upper.charCodeAt(5);
  if (xChar !== 49 && xChar !== 50 && xChar !== 51) return false; // 1, 2, 3
  if (upper.length === 6) return true;
  const suffix = upper.slice(6);
  if (suffix.startsWith("_ADD")) return isDigitsOnly(suffix.slice(4));
  if (suffix.startsWith("_RC")) return isDigitsOnly(suffix.slice(3));
  return false;
}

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

function isKnownIfcKeyword(type: string, schemaVersion?: string): boolean {
  const upper = type.toUpperCase();
  return (
    isRootType(upper) || KNOWN_NON_ROOT_ENTITIES.has(upper) || getSchemaEntityDef(upper, schemaVersion) !== undefined
  );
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

function asRefId(val: IfcParamValue | undefined): number | undefined {
  return val && val.kind === "ref" ? val.id : undefined;
}

function asString(val: IfcParamValue | undefined): string | undefined {
  return val && val.kind === "string" ? val.value : undefined;
}

function asNumber(val: IfcParamValue | undefined): number | undefined {
  return val && val.kind === "number" ? val.value : undefined;
}

function asRefIds(val: IfcParamValue | undefined): number[] {
  if (!val || val.kind !== "list") return [];
  const ids: number[] = [];
  for (const item of val.items) {
    if (item && item.kind === "ref") ids.push(item.id);
  }
  return ids;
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
    if (!isSupportedIfcSchema(schema)) {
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
    if (ent.type !== "COMPLEX_ENTITY" && ent.type !== "COMPLEX_RECORD" && !isKnownIfcKeyword(ent.type, index.schema)) {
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

    // Arity mismatch on schema entities (IFC3002)
    const arity = CORE_ENTITY_ARITY[ent.type]
      ? (getEntityArityRange(ent.type, index.schema) ?? CORE_ENTITY_ARITY[ent.type])
      : undefined;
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
        if (!validateIfcGuid(guid)) {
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
 * Lint raw IFC STEP-21 file content via the canonical `@modelscript/dsl` WASM GLR CST.
 */
export function lintIfcContent(content: string, index?: IfcDocumentIndex): IfcDiagnostic[] {
  const tree = parseIfcCst(content);
  const rootNode = tree?.rootNode;
  const syntaxDiagnostics: IfcDiagnostic[] = [];

  if (!rootNode) {
    syntaxDiagnostics.push(
      makeDiagnostic(IfcErrorCode.MISSING_ISO_HEADER, IfcErrorCode.MISSING_ISO_HEADER.message(), 1, 1),
      makeDiagnostic(IfcErrorCode.MISSING_ISO_TRAILER, IfcErrorCode.MISSING_ISO_TRAILER.message(), 1, 1),
    );
  } else {
    const framing = inspectCstFraming(rootNode, content);
    if (!framing.hasIsoHeader) {
      syntaxDiagnostics.push(
        makeDiagnostic(IfcErrorCode.MISSING_ISO_HEADER, IfcErrorCode.MISSING_ISO_HEADER.message(), 1, 1),
      );
    }
    if (!framing.hasTrailer) {
      syntaxDiagnostics.push(
        makeDiagnostic(
          IfcErrorCode.MISSING_ISO_TRAILER,
          IfcErrorCode.MISSING_ISO_TRAILER.message(),
          Math.max(1, rootNode.endPosition.row + 1),
          1,
        ),
      );
    }
    if (!framing.hasHeaderSection) {
      syntaxDiagnostics.push(
        makeDiagnostic(
          IfcErrorCode.IFC_SYNTAX_ERROR,
          IfcErrorCode.IFC_SYNTAX_ERROR.message("Missing or unclosed 'HEADER; ... ENDSEC;' section"),
          1,
          1,
        ),
      );
    } else if (!framing.hasFileSchema) {
      syntaxDiagnostics.push(
        makeDiagnostic(IfcErrorCode.MISSING_FILE_SCHEMA, IfcErrorCode.MISSING_FILE_SCHEMA.message(), 1, 1),
      );
    }
    if (!framing.hasDataSection) {
      syntaxDiagnostics.push(
        makeDiagnostic(
          IfcErrorCode.IFC_SYNTAX_ERROR,
          IfcErrorCode.IFC_SYNTAX_ERROR.message("Missing or unclosed 'DATA; ... ENDSEC;' section"),
          1,
          1,
        ),
      );
    }
    syntaxDiagnostics.push(...collectCstSyntaxErrors(rootNode, content));
  }

  const effectiveIndex =
    index ??
    (rootNode
      ? indexIfcFromCst(rootNode, content)
      : {
          schema: "",
          header: { descriptions: [], schemas: [] },
          entities: [],
          entitiesById: new Map(),
          entitiesByGuid: new Map(),
          entitiesByType: new Map(),
          spatialTree: [],
          containedInStoreyByElementId: new Map(),
          propertySetsByElementId: new Map(),
          quantitiesByElementId: new Map(),
          voidsByElementId: new Map(),
          fillsByOpeningId: new Map(),
          spaceBoundaries: [],
          portConnections: [],
          systemsByElementId: new Map(),
          materialsByElementId: new Map(),
          classificationsByElementId: new Map(),
          units: { lengthToMeter: 1, areaToSqMeter: 1, volumeToCubicMeter: 1, angleToRadian: 1 },
        });

  const indexDiags = lintIfcIndex(effectiveIndex);
  const combined = [...syntaxDiagnostics, ...indexDiags];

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
