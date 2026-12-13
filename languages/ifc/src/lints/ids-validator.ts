// SPDX-License-Identifier: AGPL-3.0-or-later

import { IfcErrorCode, formatIfcErrorCode } from "../errors.js";
import type { IfcDiagnostic, IfcDocumentIndex, IfcEntityRecord, IfcParamValue, IfcUnitScale } from "../types.js";

// ============================================================================
// buildingSMART IDS Data Model
// ============================================================================

export type IdsCardinality = "required" | "optional" | "prohibited";

export type IdsValueConstraint =
  | { kind: "simpleValue"; value: string }
  | {
      kind: "restriction";
      base?: string | undefined;
      enumerations?: string[] | undefined;
      patterns?: string[] | undefined;
      minInclusive?: number | undefined;
      maxInclusive?: number | undefined;
      minExclusive?: number | undefined;
      maxExclusive?: number | undefined;
      length?: number | undefined;
      minLength?: number | undefined;
      maxLength?: number | undefined;
    };

export interface IdsEntityFacet {
  kind: "entity";
  name: IdsValueConstraint;
  predefinedType?: IdsValueConstraint | undefined;
  cardinality?: IdsCardinality | undefined;
}

export interface IdsAttributeFacet {
  kind: "attribute";
  name: IdsValueConstraint;
  value?: IdsValueConstraint | undefined;
  cardinality?: IdsCardinality | undefined;
}

export interface IdsPropertyFacet {
  kind: "property";
  propertySet: IdsValueConstraint;
  baseName: IdsValueConstraint;
  value?: IdsValueConstraint | undefined;
  dataType?: string | undefined;
  cardinality?: IdsCardinality | undefined;
}

export interface IdsMaterialFacet {
  kind: "material";
  value?: IdsValueConstraint | undefined;
  cardinality?: IdsCardinality | undefined;
}

export interface IdsClassificationFacet {
  kind: "classification";
  value?: IdsValueConstraint | undefined;
  system?: IdsValueConstraint | undefined;
  cardinality?: IdsCardinality | undefined;
}

export interface IdsPartOfFacet {
  kind: "partOf";
  relation?: string | undefined;
  entity: {
    name: IdsValueConstraint;
    predefinedType?: IdsValueConstraint | undefined;
  };
  cardinality?: IdsCardinality | undefined;
}

export type IdsFacet =
  IdsEntityFacet | IdsAttributeFacet | IdsPropertyFacet | IdsMaterialFacet | IdsClassificationFacet | IdsPartOfFacet;

export interface IdsSpecification {
  name: string;
  identifier?: string | undefined;
  ifcVersion: string[];
  description?: string | undefined;
  instructions?: string | undefined;
  applicability: {
    minOccurs: number;
    maxOccurs: number | "unbounded";
    facets: IdsFacet[];
  };
  requirements: IdsFacet[];
}

// ============================================================================
// Deterministic Linear-Time XML Parser (Zero Regex Backtracking)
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

function parseXml(xml: string): XmlNode | null {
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
      const attrName = stripNsPrefix(xml.slice(aStart, pos));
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
            attrs[attrName] = decodeXmlEntities(xml.slice(valStart));
            pos = len;
          } else {
            attrs[attrName] = decodeXmlEntities(xml.slice(valStart, valEnd));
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

function findChild(node: XmlNode, tag: string): XmlNode | undefined {
  return node.children.find((c) => c.tag === tag);
}

function findChildren(node: XmlNode, tag: string): XmlNode[] {
  return node.children.filter((c) => c.tag === tag);
}

// ============================================================================
// IDS XML Deserialization
// ============================================================================

function parseValueConstraint(container: XmlNode | undefined): IdsValueConstraint | undefined {
  if (!container) return undefined;
  const simple = findChild(container, "simpleValue");
  if (simple) {
    return { kind: "simpleValue", value: simple.text.trim() };
  }
  const restriction = findChild(container, "restriction");
  if (restriction) {
    const enums = findChildren(restriction, "enumeration")
      .map((n) => n.attrs["value"])
      .filter((v): v is string => v !== undefined);
    const patterns = findChildren(restriction, "pattern")
      .map((n) => n.attrs["value"])
      .filter((v): v is string => v !== undefined);

    const parseOptNum = (tag: string): number | undefined => {
      const child = findChild(restriction, tag);
      if (!child || child.attrs["value"] === undefined) return undefined;
      const n = Number(child.attrs["value"]);
      return Number.isFinite(n) ? n : undefined;
    };

    const parseOptInt = (tag: string): number | undefined => {
      const n = parseOptNum(tag);
      return n !== undefined ? Math.trunc(n) : undefined;
    };

    return {
      kind: "restriction",
      base: restriction.attrs["base"],
      enumerations: enums.length > 0 ? enums : undefined,
      patterns: patterns.length > 0 ? patterns : undefined,
      minInclusive: parseOptNum("minInclusive"),
      maxInclusive: parseOptNum("maxInclusive"),
      minExclusive: parseOptNum("minExclusive"),
      maxExclusive: parseOptNum("maxExclusive"),
      length: parseOptInt("length"),
      minLength: parseOptInt("minLength"),
      maxLength: parseOptInt("maxLength"),
    };
  }
  if (container.text.trim().length > 0) {
    return { kind: "simpleValue", value: container.text.trim() };
  }
  return undefined;
}

function parseCardinality(node: XmlNode): IdsCardinality | undefined {
  const c = node.attrs["cardinality"];
  if (c === "required" || c === "optional" || c === "prohibited") return c;
  const minOccurs = node.attrs["minOccurs"];
  const maxOccurs = node.attrs["maxOccurs"];
  if (maxOccurs === "0") return "prohibited";
  if (minOccurs === "0") return "optional";
  return undefined;
}

function parseFacet(node: XmlNode): IdsFacet | null {
  const cardinality = parseCardinality(node);
  switch (node.tag) {
    case "entity": {
      const name = parseValueConstraint(findChild(node, "name"));
      if (!name) return null;
      return {
        kind: "entity",
        name,
        predefinedType: parseValueConstraint(findChild(node, "predefinedType")),
        cardinality,
      };
    }
    case "attribute": {
      const name = parseValueConstraint(findChild(node, "name"));
      if (!name) return null;
      return {
        kind: "attribute",
        name,
        value: parseValueConstraint(findChild(node, "value")),
        cardinality,
      };
    }
    case "property": {
      const propertySet = parseValueConstraint(findChild(node, "propertySet"));
      const baseName = parseValueConstraint(findChild(node, "baseName"));
      if (!propertySet || !baseName) return null;
      return {
        kind: "property",
        propertySet,
        baseName,
        value: parseValueConstraint(findChild(node, "value")),
        dataType: node.attrs["dataType"],
        cardinality,
      };
    }
    case "material": {
      return {
        kind: "material",
        value: parseValueConstraint(findChild(node, "value")),
        cardinality,
      };
    }
    case "classification": {
      return {
        kind: "classification",
        value: parseValueConstraint(findChild(node, "value")),
        system: parseValueConstraint(findChild(node, "system")),
        cardinality,
      };
    }
    case "partOf": {
      const entityNode = findChild(node, "entity");
      const name = parseValueConstraint(entityNode ? findChild(entityNode, "name") : undefined);
      if (!name) return null;
      return {
        kind: "partOf",
        relation: node.attrs["relation"],
        entity: {
          name,
          predefinedType: parseValueConstraint(entityNode ? findChild(entityNode, "predefinedType") : undefined),
        },
        cardinality,
      };
    }
    default:
      return null;
  }
}

/**
 * Parse a buildingSMART IDS XML document into typed `IdsSpecification` objects.
 */
export function parseIdsXml(idsXml: string): IdsSpecification[] {
  const root = parseXml(idsXml);
  if (!root) return [];

  const specsContainer = root.tag === "specifications" ? root : findChild(root, "specifications");
  const specNodes = specsContainer
    ? findChildren(specsContainer, "specification")
    : root.tag === "specification"
      ? [root]
      : [];

  const specs: IdsSpecification[] = [];
  for (const specNode of specNodes) {
    const name = specNode.attrs["name"] ?? "Unnamed Specification";
    const ifcVersionRaw = specNode.attrs["ifcVersion"] ?? "";
    const ifcVersion = ifcVersionRaw
      .split(/\s+/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);

    const appNode = findChild(specNode, "applicability");
    const minOccursRaw = appNode?.attrs["minOccurs"];
    const maxOccursRaw = appNode?.attrs["maxOccurs"];
    const minOccurs = minOccursRaw !== undefined ? Math.max(0, Number(minOccursRaw) || 0) : 1;
    const maxOccurs: number | "unbounded" =
      maxOccursRaw === undefined || maxOccursRaw === "unbounded" ? "unbounded" : Math.max(0, Number(maxOccursRaw) || 0);

    const appFacets: IdsFacet[] = [];
    if (appNode) {
      for (const child of appNode.children) {
        const f = parseFacet(child);
        if (f) appFacets.push(f);
      }
    }

    const reqNode = findChild(specNode, "requirements");
    const reqFacets: IdsFacet[] = [];
    if (reqNode) {
      for (const child of reqNode.children) {
        const f = parseFacet(child);
        if (f) reqFacets.push(f);
      }
    }

    specs.push({
      name,
      identifier: specNode.attrs["identifier"],
      ifcVersion,
      description: specNode.attrs["description"],
      instructions: specNode.attrs["instructions"],
      applicability: {
        minOccurs,
        maxOccurs,
        facets: appFacets,
      },
      requirements: reqFacets,
    });
  }

  return specs;
}

// ============================================================================
// IDS Constraint & Facet Evaluation
// ============================================================================

export function measureUnitScale(measureType: string | undefined, units: IfcUnitScale): number {
  if (!measureType) return 1;
  const upper = measureType.toUpperCase();
  if (
    upper === "LENGTH" ||
    upper === "IFCLENGTHMEASURE" ||
    upper === "IFCPOSITIVELENGTHMEASURE" ||
    upper === "IFCNONNEGATIVELENGTHMEASURE"
  ) {
    return units.lengthToMeter || 1;
  }
  if (upper === "AREA" || upper === "IFCAREAMEASURE") {
    return units.areaToSqMeter || 1;
  }
  if (upper === "VOLUME" || upper === "IFCVOLUMEMEASURE") {
    return units.volumeToCubicMeter || 1;
  }
  if (upper === "IFCPLANEANGLEMEASURE" || upper === "IFCPOSITIVEPLANEANGLEMEASURE") {
    return units.angleToRadian || 1;
  }
  return 1;
}

function normalizePropertyValueForIds(
  value: string | number | boolean | null | undefined,
  measureType: string | undefined,
  units: IfcUnitScale,
): string | number | boolean | null | undefined {
  if (typeof value !== "number") return value;
  const factor = measureUnitScale(measureType, units);
  return factor === 1 ? value : value * factor;
}

function matchesConstraint(
  constraint: IdsValueConstraint,
  actual: string | number | boolean | null | undefined,
  caseInsensitive = false,
): boolean {
  if (actual === null || actual === undefined) return false;
  const actualStr = String(actual);
  const normActual = caseInsensitive ? actualStr.toUpperCase() : actualStr;

  if (constraint.kind === "simpleValue") {
    const expected = caseInsensitive ? constraint.value.toUpperCase() : constraint.value;
    if (normActual === expected) return true;
    if (typeof actual === "number" && expected.trim() !== "") {
      const expNum = Number(expected);
      if (Number.isFinite(expNum) && Math.abs(actual - expNum) <= 1e-9) return true;
    }
    return false;
  }

  if (constraint.enumerations) {
    const ok = constraint.enumerations.some((e) => {
      const cmp = caseInsensitive ? e.toUpperCase() : e;
      if (normActual === cmp) return true;
      if (typeof actual === "number" && e.trim() !== "") {
        const expNum = Number(e);
        if (Number.isFinite(expNum) && Math.abs(actual - expNum) <= 1e-9) return true;
      }
      return false;
    });
    if (!ok) return false;
  }

  if (constraint.patterns) {
    for (const pat of constraint.patterns) {
      try {
        const re = new RegExp(`^(?:${pat})$`, caseInsensitive ? "i" : "");
        if (!re.test(actualStr)) return false;
      } catch {
        return false;
      }
    }
  }

  if (
    constraint.minInclusive !== undefined ||
    constraint.maxInclusive !== undefined ||
    constraint.minExclusive !== undefined ||
    constraint.maxExclusive !== undefined
  ) {
    const num = typeof actual === "number" ? actual : Number(actualStr);
    if (!Number.isFinite(num)) return false;
    if (constraint.minInclusive !== undefined && num < constraint.minInclusive) return false;
    if (constraint.maxInclusive !== undefined && num > constraint.maxInclusive) return false;
    if (constraint.minExclusive !== undefined && num <= constraint.minExclusive) return false;
    if (constraint.maxExclusive !== undefined && num >= constraint.maxExclusive) return false;
  }

  if (constraint.length !== undefined && actualStr.length !== constraint.length) return false;
  if (constraint.minLength !== undefined && actualStr.length < constraint.minLength) return false;
  if (constraint.maxLength !== undefined && actualStr.length > constraint.maxLength) return false;

  return true;
}

function paramToScalar(val: IfcParamValue | undefined): string | number | boolean | null | undefined {
  if (!val) return undefined;
  if (val.kind === "string") return val.value;
  if (val.kind === "number") return val.value;
  if (val.kind === "enum") {
    if (val.value === "T" || val.value === "TRUE") return true;
    if (val.value === "F" || val.value === "FALSE") return false;
    return val.value;
  }
  if (val.kind === "typed") return paramToScalar(val.value);
  return undefined;
}

function getPredefinedType(ent: IfcEntityRecord, index?: IfcDocumentIndex): string | undefined {
  const t = ent.type.toUpperCase();
  let own: string | undefined;
  if (t === "IFCDOOR" || t === "IFCWINDOW") own = paramToScalar(ent.args[10]) as string | undefined;
  else if (t === "IFCSPACE") own = paramToScalar(ent.args[9]) as string | undefined;
  else if (t === "IFCDISTRIBUTIONPORT") own = paramToScalar(ent.args[8]) as string | undefined;
  else if (t === "IFCDISTRIBUTIONSYSTEM") own = paramToScalar(ent.args[6]) as string | undefined;
  else {
    const candidate = ent.args[8];
    if (candidate && candidate.kind === "enum") own = candidate.value;
  }
  if (own && own !== "NOTDEFINED") return own;
  return index?.predefinedTypeByElementId?.get(ent.id) ?? own;
}

function getEntityAttribute(
  ent: IfcEntityRecord,
  attrName: string,
  index?: IfcDocumentIndex,
): string | number | boolean | null | undefined {
  const key = attrName.toLowerCase();
  if (key === "globalid") return paramToScalar(ent.args[0]);
  if (key === "name") return paramToScalar(ent.args[2]);
  if (key === "description") return paramToScalar(ent.args[3]);
  if (key === "objecttype") return paramToScalar(ent.args[4]);
  if (key === "predefinedtype") return getPredefinedType(ent, index);
  if (key === "longname") return paramToScalar(ent.args[7]);
  if (key === "tag") return paramToScalar(ent.args[7]);
  if (key === "overallheight") return paramToScalar(ent.args[8]);
  if (key === "overallwidth") return paramToScalar(ent.args[9]);
  if (key === "elevationwithflooring") return paramToScalar(ent.args[9]);
  return undefined;
}

const KNOWN_ATTRIBUTE_NAMES = [
  "GlobalId",
  "Name",
  "Description",
  "ObjectType",
  "Tag",
  "LongName",
  "PredefinedType",
  "OverallHeight",
  "OverallWidth",
  "ElevationWithFlooring",
];

function quantityKindToIfcMeasure(kind: string): string {
  switch (kind) {
    case "area":
      return "IFCAREAMEASURE";
    case "volume":
      return "IFCVOLUMEMEASURE";
    case "length":
      return "IFCLENGTHMEASURE";
    case "count":
      return "IFCCOUNTMEASURE";
    case "weight":
      return "IFCMASSMEASURE";
    case "time":
      return "IFCTIMEMEASURE";
    default:
      return "";
  }
}

interface ParentLinkMap {
  parentsOf: Map<number, Array<{ parentId: number; relation: string }>>;
}

function buildParentLinkMap(index: IfcDocumentIndex): ParentLinkMap {
  const parentsOf = new Map<number, Array<{ parentId: number; relation: string }>>();
  const add = (childId: number, parentId: number, relation: string) => {
    const arr = parentsOf.get(childId) ?? [];
    arr.push({ parentId, relation });
    parentsOf.set(childId, arr);
  };

  for (const [elemId, storeyId] of index.containedInStoreyByElementId) {
    add(elemId, storeyId, "IFCRELCONTAINEDINSPATIALSTRUCTURE");
  }
  for (const rel of index.entitiesByType.get("IFCRELAGGREGATES") ?? []) {
    const parentVal = rel.args[4];
    const childrenVal = rel.args[5];
    if (parentVal?.kind === "ref" && childrenVal?.kind === "list") {
      for (const item of childrenVal.items) {
        if (item?.kind === "ref") add(item.id, parentVal.id, "IFCRELAGGREGATES");
      }
    }
  }
  for (const [elemId, openingIds] of index.voidsByElementId) {
    for (const openId of openingIds) add(openId, elemId, "IFCRELVOIDSELEMENT");
  }
  for (const [openId, fillIds] of index.fillsByOpeningId) {
    for (const fillId of fillIds) add(fillId, openId, "IFCRELFILLSELEMENT");
  }
  return { parentsOf };
}

function evaluateFacetForEntity(
  ent: IfcEntityRecord,
  facet: IdsFacet,
  index: IfcDocumentIndex,
  parentLinks: ParentLinkMap,
): { matched: boolean; presentButValueInvalid: boolean; reason: string } {
  switch (facet.kind) {
    case "entity": {
      if (!matchesConstraint(facet.name, ent.type, true)) {
        return { matched: false, presentButValueInvalid: false, reason: `Entity type '${ent.type}' did not match` };
      }
      if (facet.predefinedType) {
        const pt = getPredefinedType(ent, index);
        if (!matchesConstraint(facet.predefinedType, pt, true)) {
          return {
            matched: false,
            presentButValueInvalid: true,
            reason: `PredefinedType '${pt ?? "<unset>"}' on '${ent.type}' '#${ent.id}' failed constraint`,
          };
        }
      }
      return { matched: true, presentButValueInvalid: false, reason: "" };
    }

    case "attribute": {
      let foundAttr = false;
      for (const candidateName of KNOWN_ATTRIBUTE_NAMES) {
        if (!matchesConstraint(facet.name, candidateName, true)) continue;
        const val = getEntityAttribute(ent, candidateName, index);
        if (val === undefined || val === null) continue;
        foundAttr = true;
        if (!facet.value || matchesConstraint(facet.value, val, false)) {
          return { matched: true, presentButValueInvalid: false, reason: "" };
        }
      }
      return {
        matched: false,
        presentButValueInvalid: foundAttr,
        reason: `Attribute matching '${describeConstraint(facet.name)}' missing or invalid on '#${ent.id}'`,
      };
    }

    case "property": {
      const psets = index.propertySetsByElementId.get(ent.id) ?? [];
      const qsets = index.quantitiesByElementId.get(ent.id) ?? [];
      let foundProperty = false;

      for (const ps of psets) {
        if (!matchesConstraint(facet.propertySet, ps.name, false)) continue;
        for (const prop of Object.values(ps.properties)) {
          if (!matchesConstraint(facet.baseName, prop.name, false)) continue;
          foundProperty = true;
          if (facet.dataType && prop.valueType && prop.valueType.toUpperCase() !== facet.dataType.toUpperCase()) {
            continue;
          }
          if (facet.dataType && !prop.valueType) {
            continue;
          }
          const scaledPropVal = normalizePropertyValueForIds(prop.value, facet.dataType ?? prop.valueType, index.units);
          if (!facet.value || matchesConstraint(facet.value, scaledPropVal, false)) {
            return { matched: true, presentButValueInvalid: false, reason: "" };
          }
        }
      }

      for (const qs of qsets) {
        if (!matchesConstraint(facet.propertySet, qs.name, false)) continue;
        for (const qty of Object.values(qs.quantities)) {
          if (!matchesConstraint(facet.baseName, qty.name, false)) continue;
          foundProperty = true;
          const inferredMeasure = quantityKindToIfcMeasure(qty.kind);
          if (facet.dataType) {
            if (inferredMeasure !== facet.dataType.toUpperCase()) continue;
          }
          const scaledQtyVal = normalizePropertyValueForIds(qty.value, facet.dataType ?? inferredMeasure, index.units);
          if (!facet.value || matchesConstraint(facet.value, scaledQtyVal, false)) {
            return { matched: true, presentButValueInvalid: false, reason: "" };
          }
        }
      }

      return {
        matched: false,
        presentButValueInvalid: foundProperty,
        reason: `Property '${describeConstraint(facet.propertySet)}.${describeConstraint(facet.baseName)}' missing or non-compliant on '${ent.type}' '#${ent.id}'`,
      };
    }

    case "material": {
      const mats = index.materialsByElementId.get(ent.id) ?? [];
      if (mats.length === 0) {
        return { matched: false, presentButValueInvalid: false, reason: `Material missing on '#${ent.id}'` };
      }
      if (!facet.value) return { matched: true, presentButValueInvalid: false, reason: "" };
      const ok = mats.some((m) => matchesConstraint(facet.value!, m, false));
      return {
        matched: ok,
        presentButValueInvalid: !ok,
        reason: ok ? "" : `Material '${mats.join(", ")}' on '#${ent.id}' did not satisfy constraint`,
      };
    }

    case "classification": {
      const classes = index.classificationsByElementId.get(ent.id) ?? [];
      if (classes.length === 0) {
        return { matched: false, presentButValueInvalid: false, reason: `Classification missing on '#${ent.id}'` };
      }
      const ok = classes.some((c) => {
        const sysOk = !facet.system || matchesConstraint(facet.system, c.system, false);
        const valOk =
          !facet.value ||
          matchesConstraint(facet.value, c.itemReference, false) ||
          matchesConstraint(facet.value, c.name, false);
        return sysOk && valOk;
      });
      return {
        matched: ok,
        presentButValueInvalid: !ok,
        reason: ok ? "" : `Classification on '#${ent.id}' did not satisfy constraint`,
      };
    }

    case "partOf": {
      const targetRel = facet.relation?.toUpperCase();
      const visited = new Set<number>();
      const queue: number[] = [];
      for (const link of parentLinks.parentsOf.get(ent.id) ?? []) {
        if (!targetRel || link.relation === targetRel) queue.push(link.parentId);
      }
      while (queue.length > 0) {
        const pid = queue.shift()!;
        if (visited.has(pid)) continue;
        visited.add(pid);
        const pEnt = index.entitiesById.get(pid);
        if (pEnt) {
          const nameOk = matchesConstraint(facet.entity.name, pEnt.type, true);
          const ptOk =
            !facet.entity.predefinedType ||
            matchesConstraint(facet.entity.predefinedType, getPredefinedType(pEnt, index), true);
          if (nameOk && ptOk) {
            return { matched: true, presentButValueInvalid: false, reason: "" };
          }
        }
        if (!targetRel) {
          for (const next of parentLinks.parentsOf.get(pid) ?? []) {
            if (!visited.has(next.parentId)) queue.push(next.parentId);
          }
        }
      }
      return {
        matched: false,
        presentButValueInvalid: false,
        reason: `Entity '#${ent.id}' is not partOf '${describeConstraint(facet.entity.name)}'`,
      };
    }
  }
}

function describeConstraint(c: IdsValueConstraint): string {
  if (c.kind === "simpleValue") return c.value;
  if (c.enumerations) return `[${c.enumerations.join("|")}]`;
  if (c.patterns) return `/${c.patterns.join("|")}/`;
  return "<restriction>";
}

function schemaMatchesSpec(modelSchema: string, specVersions: string[]): boolean {
  if (specVersions.length === 0 || !modelSchema.trim()) return true;
  const normModel = modelSchema.trim().toUpperCase();
  return specVersions.some((v) => {
    const normV = v.trim().toUpperCase();
    if (normV === normModel) return true;
    if (normV.startsWith("IFC4X3") && normModel.startsWith("IFC4X3")) return true;
    return false;
  });
}

/**
 * Validate an indexed IFC document against a buildingSMART IDS XML specification
 * (or pre-parsed `IdsSpecification[]`). Returns `IFC5001` diagnostics for failures.
 */
export function validateIfcAgainstIds(
  index: IfcDocumentIndex,
  idsXmlOrSpecs: string | IdsSpecification[],
): IfcDiagnostic[] {
  return evaluateIdsSpecifications(index, idsXmlOrSpecs).diagnostics;
}

export interface IdsSpecificationAudit {
  name: string;
  identifier?: string | undefined;
  ifcVersion: string[];
  applicableCount: number;
  passedEntities: number;
  failedEntities: number;
  requirementChecks: number;
  failedChecks: number;
  passRate: number;
  status: "passed" | "failed" | "not-applicable";
  diagnostics: IfcDiagnostic[];
}

export interface IdsAuditReport {
  schema: string;
  totalSpecifications: number;
  passedSpecifications: number;
  failedSpecifications: number;
  totalChecks: number;
  failedChecks: number;
  passRate: number;
  specifications: IdsSpecificationAudit[];
  diagnostics: IfcDiagnostic[];
  html: string;
}

function escapeIdsHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function renderIdsAuditHtml(report: Omit<IdsAuditReport, "html">): string {
  const rows = report.specifications
    .map(
      (s) =>
        `<tr><td>${escapeIdsHtml(s.name)}</td><td>${escapeIdsHtml(s.status)}</td><td>${s.applicableCount}</td><td>${s.passedEntities}/${s.applicableCount}</td><td>${(s.passRate * 100).toFixed(1)}%</td><td>${s.failedChecks}</td></tr>`,
    )
    .join("");
  const diagRows = report.diagnostics
    .slice(0, 100)
    .map(
      (d) =>
        `<tr><td>${escapeIdsHtml(d.code)}</td><td>#${d.entityId ?? "-"}</td><td>${d.line}</td><td>${escapeIdsHtml(d.message)}</td></tr>`,
    )
    .join("");
  return [
    "<!doctype html>",
    '<html lang="en"><head><meta charset="utf-8"><title>IDS Audit Report</title>',
    "<style>body{font-family:system-ui,sans-serif;background:#0f172a;color:#e2e8f0;padding:24px;line-height:1.45}h1,h2{color:#f8fafc}table{border-collapse:collapse;width:100%;margin:12px 0 24px}th,td{border:1px solid #334155;padding:8px 10px;text-align:left;font-size:13px}th{background:#1e293b}code{color:#93c5fd}.kpi{display:flex;gap:16px;flex-wrap:wrap;margin:12px 0}.card{background:#1e293b;border:1px solid #334155;border-radius:6px;padding:10px 14px}</style>",
    "</head><body>",
    `<h1>IDS 1.0 Audit Report (${escapeIdsHtml(report.schema)})</h1>`,
    `<div class="kpi"><div class="card">Specs Passed: <strong>${report.passedSpecifications}/${report.totalSpecifications}</strong></div><div class="card">Overall Pass Rate: <strong>${(report.passRate * 100).toFixed(1)}%</strong></div><div class="card">Total Checks: <strong>${report.totalChecks}</strong></div><div class="card">Failures: <strong>${report.failedChecks}</strong></div></div>`,
    "<h2>Specifications</h2>",
    `<table><thead><tr><th>Specification</th><th>Status</th><th>Applicable</th><th>Passed Entities</th><th>Pass Rate</th><th>Failed Checks</th></tr></thead><tbody>${rows}</tbody></table>`,
    report.diagnostics.length > 0
      ? `<h2>Diagnostics (${report.diagnostics.length})</h2><table><thead><tr><th>Code</th><th>Entity</th><th>Line</th><th>Message</th></tr></thead><tbody>${diagRows}</tbody></table>`
      : "<p>All IDS checks passed with zero diagnostics.</p>",
    "</body></html>",
  ].join("");
}

function evaluateIdsSpecifications(
  index: IfcDocumentIndex,
  idsXmlOrSpecs: string | IdsSpecification[],
): Omit<IdsAuditReport, "html"> {
  const specs = typeof idsXmlOrSpecs === "string" ? parseIdsXml(idsXmlOrSpecs) : idsXmlOrSpecs;
  const parentLinks = buildParentLinkMap(index);
  const specAudits: IdsSpecificationAudit[] = [];
  const allDiagnostics: IfcDiagnostic[] = [];

  for (const spec of specs) {
    if (!schemaMatchesSpec(index.schema, spec.ifcVersion)) continue;

    const applicable: IfcEntityRecord[] = [];
    if (spec.applicability.facets.length > 0) {
      for (const ent of index.entities) {
        let matchesAll = true;
        for (const facet of spec.applicability.facets) {
          if (!evaluateFacetForEntity(ent, facet, index, parentLinks).matched) {
            matchesAll = false;
            break;
          }
        }
        if (matchesAll) applicable.push(ent);
      }
    }

    const specDiags: IfcDiagnostic[] = [];
    let cardinalityFailed = false;
    if (applicable.length < spec.applicability.minOccurs) {
      cardinalityFailed = true;
      specDiags.push({
        code: formatIfcErrorCode(IfcErrorCode.IDS_REQUIREMENT_FAILED.code),
        numericCode: IfcErrorCode.IDS_REQUIREMENT_FAILED.code,
        rule: IfcErrorCode.IDS_REQUIREMENT_FAILED.rule,
        severity: IfcErrorCode.IDS_REQUIREMENT_FAILED.severity,
        message: IfcErrorCode.IDS_REQUIREMENT_FAILED.message(
          spec.name,
          `Expected at least ${spec.applicability.minOccurs} applicable element(s), found ${applicable.length}`,
        ),
        line: 1,
        column: 1,
      });
    }
    if (spec.applicability.maxOccurs !== "unbounded" && applicable.length > spec.applicability.maxOccurs) {
      cardinalityFailed = true;
      specDiags.push({
        code: formatIfcErrorCode(IfcErrorCode.IDS_REQUIREMENT_FAILED.code),
        numericCode: IfcErrorCode.IDS_REQUIREMENT_FAILED.code,
        rule: IfcErrorCode.IDS_REQUIREMENT_FAILED.rule,
        severity: IfcErrorCode.IDS_REQUIREMENT_FAILED.severity,
        message: IfcErrorCode.IDS_REQUIREMENT_FAILED.message(
          spec.name,
          `Expected at most ${spec.applicability.maxOccurs} applicable element(s), found ${applicable.length}`,
        ),
        line: 1,
        column: 1,
      });
    }

    let passedEntities = 0;
    let failedEntities = 0;
    let requirementChecks = 0;
    let failedChecks = 0;

    for (const ent of applicable) {
      const globalId = ent.args[0]?.kind === "string" ? ent.args[0].value : undefined;
      let entFailed = false;
      for (const req of spec.requirements) {
        requirementChecks++;
        const cardinality = req.cardinality ?? "required";
        const res = evaluateFacetForEntity(ent, req, index, parentLinks);
        let failed = false;
        let detail = res.reason;

        if (cardinality === "required") {
          failed = !res.matched;
        } else if (cardinality === "prohibited") {
          failed = res.matched;
          if (failed) detail = `Prohibited facet matched on '${ent.type}' '#${ent.id}'`;
        } else if (cardinality === "optional") {
          failed = res.presentButValueInvalid;
        }

        if (failed) {
          failedChecks++;
          entFailed = true;
          specDiags.push({
            code: formatIfcErrorCode(IfcErrorCode.IDS_REQUIREMENT_FAILED.code),
            numericCode: IfcErrorCode.IDS_REQUIREMENT_FAILED.code,
            rule: IfcErrorCode.IDS_REQUIREMENT_FAILED.rule,
            severity: IfcErrorCode.IDS_REQUIREMENT_FAILED.severity,
            message: IfcErrorCode.IDS_REQUIREMENT_FAILED.message(spec.name, detail),
            line: ent.line,
            column: 1,
            entityId: ent.id,
            globalId,
          });
        }
      }
      if (entFailed) failedEntities++;
      else passedEntities++;
    }

    const totalForRate = requirementChecks + (cardinalityFailed ? 1 : 0);
    const failedForRate = failedChecks + (cardinalityFailed ? 1 : 0);
    const passRate =
      totalForRate > 0 ? Math.max(0, (totalForRate - failedForRate) / totalForRate) : cardinalityFailed ? 0 : 1;
    const status: IdsSpecificationAudit["status"] =
      specDiags.length > 0 ? "failed" : applicable.length === 0 ? "not-applicable" : "passed";

    specAudits.push({
      name: spec.name,
      ...(spec.identifier !== undefined ? { identifier: spec.identifier } : {}),
      ifcVersion: spec.ifcVersion,
      applicableCount: applicable.length,
      passedEntities,
      failedEntities,
      requirementChecks,
      failedChecks: failedForRate,
      passRate,
      status,
      diagnostics: specDiags,
    });
    allDiagnostics.push(...specDiags);
  }

  const passedSpecifications = specAudits.filter((s) => s.status !== "failed").length;
  const failedSpecifications = specAudits.filter((s) => s.status === "failed").length;
  const totalChecks = specAudits.reduce((sum, s) => sum + s.requirementChecks, 0);
  const failedChecks = specAudits.reduce((sum, s) => sum + s.failedChecks, 0);
  const overallPassRate =
    totalChecks > 0 ? Math.max(0, (totalChecks - failedChecks) / totalChecks) : failedSpecifications === 0 ? 1 : 0;

  return {
    schema: index.schema,
    totalSpecifications: specAudits.length,
    passedSpecifications,
    failedSpecifications,
    totalChecks,
    failedChecks,
    passRate: overallPassRate,
    specifications: specAudits,
    diagnostics: allDiagnostics,
  };
}

/**
 * Produces a structured JSON + HTML IDS 1.0 audit report with per-specification pass rates.
 */
export function generateIdsAuditReport(
  index: IfcDocumentIndex,
  idsXmlOrSpecs: string | IdsSpecification[],
): IdsAuditReport {
  const base = evaluateIdsSpecifications(index, idsXmlOrSpecs);
  return { ...base, html: renderIdsAuditHtml(base) };
}
