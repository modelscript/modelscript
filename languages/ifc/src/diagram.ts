// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ifc — Spatial Hierarchy, 2D Floorplan, and MEP Distribution X6 Diagram Builder.
 */

import { type IfcScannedEntity, scanIfcEntities, unquoteIfcString } from "./lsp-providers.js";

export type IfcDiagramMode = "spatial" | "floorplan" | "mep";

export interface IfcDiagramPort {
  id: string;
  group: string;
  args: { x: number; y: number; angle: number };
  markup: { tagName: string; selector?: string; attrs?: Record<string, unknown> };
  direction?: "in" | "out" | "inout";
}

export interface IfcDiagramNode {
  id: string;
  shape: string;
  x: number;
  y: number;
  width: number;
  height: number;
  angle: number;
  opacity: number;
  zIndex: number;
  autoLayout?: boolean;
  markup: {
    tagName: string;
    selector?: string;
    attrs?: Record<string, unknown>;
    children?: Array<{
      tagName: string;
      selector?: string;
      textContent?: string;
      attrs?: Record<string, unknown>;
    }>;
  };
  ports: {
    groups: Record<string, { position: string; zIndex: number }>;
    items: IfcDiagramPort[];
  };
  properties: {
    className: string;
    name: string;
    description: string;
    parameters: Array<{ name: string; value: string; group?: string }>;
  };
  attrs?: Record<string, Record<string, unknown>>;
  data?: Record<string, unknown>;
}

export interface IfcDiagramEdge {
  id: string;
  source: {
    cell: string;
    port: string;
    anchor: string;
    connectionPoint: { name: string };
  };
  target: {
    cell: string;
    port: string;
    anchor: string;
    connectionPoint: { name: string };
  };
  zIndex: number;
  router?: string;
  labels?: Array<{
    attrs?: {
      text?: { text?: string; fill?: string; fontSize?: number };
      rect?: Record<string, unknown>;
    };
    position?: number;
  }>;
  data?: Record<string, unknown>;
  attrs: {
    line: {
      stroke: string;
      strokeWidth: number;
      strokeDasharray?: string;
      targetMarker?: { name: string; width?: number; height?: number; fill?: string; stroke?: string };
      "vector-effect": string;
      "pointer-events": string;
    };
  };
}

export interface IfcDiagramData {
  className: string;
  coordinateSystem: {
    x: number;
    y: number;
    width: number;
    height: number;
    axesStyle: { visible: boolean };
    boundsStyle: { visible: boolean };
  };
  diagramBackground: null;
  availableViews: Array<{ id: IfcDiagramMode; label: string; description?: string }>;
  activeView: IfcDiagramMode;
  nodes: IfcDiagramNode[];
  edges: IfcDiagramEdge[];
  metadata: Record<string, unknown>;
}

// ── Summary Types for UI Panel ───────────────────────────────────────────────

export interface IfcSummarySpatialNode {
  id: number;
  rawId: string;
  ifcType: string;
  name: string;
  longName?: string | undefined;
  elevationM?: number | undefined;
  parentId?: number | undefined;
  depth: number;
  containedCount: number;
}

export interface IfcSummaryStorey {
  id: number;
  rawId: string;
  name: string;
  elevationM: number;
  spaceCount: number;
  elementCount: number;
}

export interface IfcSummaryElement {
  id: number;
  rawId: string;
  ifcType: string;
  category: "Architectural" | "Structural" | "MEP" | "Opening" | "Other";
  name: string;
  tag?: string | undefined;
  predefinedType?: string | undefined;
  storeyName?: string | undefined;
  psets: string[];
  qtos: string[];
}

export interface IfcSummaryPropertySet {
  id: number;
  rawId: string;
  kind: "Pset" | "Qto";
  name: string;
  ownerElements: string[];
  entries: Array<{ name: string; value: string; valueType: string }>;
}

export interface IfcSummaryMepSystem {
  id: number;
  rawId: string;
  name: string;
  predefinedType?: string | undefined;
  memberIds: string[];
  memberNames: string[];
}

export interface IfcSummaryMepConnection {
  relId: number;
  rawId: string;
  fromElementId: string;
  fromElementName: string;
  fromPortId: string;
  fromPortName: string;
  fromFlow: string;
  toElementId: string;
  toElementName: string;
  toPortId: string;
  toPortName: string;
  toFlow: string;
  systemName?: string | undefined;
}

export interface IfcSummary {
  schema: string;
  fileName: string;
  originatingSystem: string;
  entityCount: number;
  spatialNodes: IfcSummarySpatialNode[];
  storeys: IfcSummaryStorey[];
  elements: IfcSummaryElement[];
  propertySets: IfcSummaryPropertySet[];
  mepSystems: IfcSummaryMepSystem[];
  mepConnections: IfcSummaryMepConnection[];
  spaceBoundariesCount: number;
}

// ── Shared Extraction Helpers ────────────────────────────────────────────────

const SPATIAL_TYPES = new Set(["IFCPROJECT", "IFCSITE", "IFCBUILDING", "IFCBUILDINGSTOREY", "IFCSPACE"]);

const ARCHITECTURAL_TYPES = new Set([
  "IFCWALL",
  "IFCWALLSTANDARDCASE",
  "IFCDOOR",
  "IFCWINDOW",
  "IFCCURTAINWALL",
  "IFCSTAIR",
  "IFCRAMP",
  "IFCRAILING",
  "IFCCOVERING",
  "IFCFURNISHINGELEMENT",
]);

const STRUCTURAL_TYPES = new Set(["IFCSLAB", "IFCCOLUMN", "IFCBEAM", "IFCROOF", "IFCFOOTING", "IFCMEMBER", "IFCPLATE"]);

const MEP_TYPES = new Set([
  "IFCDUCTSEGMENT",
  "IFCDUCTFITTING",
  "IFCPIPESEGMENT",
  "IFCPIPEFITTING",
  "IFCDISTRIBUTIONFLOWELEMENT",
  "IFCFLOWSEGMENT",
  "IFCFLOWFITTING",
  "IFCFLOWTERMINAL",
  "IFCFLOWCONTROLLER",
  "IFCAIRTERMINAL",
  "IFCPUMP",
  "IFCFAN",
  "IFCDAMPER",
  "IFCVALVE",
  "IFCBOILER",
  "IFCCHILLER",
  "IFCUNITARYEQUIPMENT",
]);

const OPENING_TYPES = new Set(["IFCOPENINGELEMENT", "IFCOPENINGSTANDARDCASE"]);

function classifyElementCategory(ifcType: string): IfcSummaryElement["category"] {
  if (ARCHITECTURAL_TYPES.has(ifcType)) return "Architectural";
  if (STRUCTURAL_TYPES.has(ifcType)) return "Structural";
  if (MEP_TYPES.has(ifcType) || ifcType.startsWith("IFCDUCT") || ifcType.startsWith("IFCPIPE")) return "MEP";
  if (OPENING_TYPES.has(ifcType)) return "Opening";
  return "Other";
}

function parseRefs(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw.match(/#\d+/g) ?? [];
}

function parseNumberArg(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (trimmed === "$" || trimmed === "*") return undefined;
  const num = Number.parseFloat(trimmed);
  return Number.isFinite(num) ? num : undefined;
}

function parseNumberTuple(raw: string | undefined): number[] {
  if (!raw) return [];
  const inner = raw.trim().replace(/^\(/, "").replace(/\)$/, "");
  return inner
    .split(",")
    .map((s) => Number.parseFloat(s.trim()))
    .filter((n) => Number.isFinite(n));
}

function unquoteEnum(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (trimmed.startsWith(".") && trimmed.endsWith(".") && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  return undefined;
}

function formatTypedNominalValue(raw: string | undefined): { value: string; valueType: string } {
  if (!raw) return { value: "$", valueType: "Unspecified" };
  const trimmed = raw.trim();
  const parenIdx = trimmed.indexOf("(");
  if (parenIdx > 0 && trimmed.endsWith(")")) {
    const valueType = trimmed.slice(0, parenIdx).trim();
    const inner = trimmed.slice(parenIdx + 1, -1).trim();
    const unq = unquoteIfcString(inner);
    return {
      value: unq || inner,
      valueType,
    };
  }
  const unq = unquoteIfcString(trimmed);
  return { value: unq || trimmed, valueType: "Literal" };
}

function parseHeaderMetadata(content: string): { schema: string; fileName: string; originatingSystem: string } {
  let schema = "IFC4";
  let fileName = "model.ifc";
  let originatingSystem = "Unknown";

  const headerEnd = content.toUpperCase().indexOf("DATA;");
  const headerSlice = headerEnd !== -1 ? content.slice(0, headerEnd) : content.slice(0, 2000);

  const schemaMatch = headerSlice.match(/FILE_SCHEMA\s*\(\s*\(\s*'([^']*)'/i);
  if (schemaMatch?.[1]) schema = schemaMatch[1];

  const fileMatch = headerSlice.match(/FILE_NAME\s*\(\s*'([^']*)'([^;]*)\)/i);
  if (fileMatch?.[1]) {
    fileName = fileMatch[1];
    const parts = fileMatch[2]?.match(/'([^']*)'/g);
    if (parts && parts.length >= 4) {
      originatingSystem = parts[3]!.slice(1, -1) || originatingSystem;
    }
  }

  return { schema, fileName, originatingSystem };
}

interface ParsedModelGraph {
  schema: string;
  fileName: string;
  originatingSystem: string;
  entities: IfcScannedEntity[];
  byId: Map<string, IfcScannedEntity>;
  aggChildren: Map<string, string[]>;
  aggParent: Map<string, string>;
  containedInSpatial: Map<string, string[]>;
  elementToSpatial: Map<string, string>;
  voidsByElement: Map<string, string[]>;
  openingToHost: Map<string, string>;
  fillsByOpening: Map<string, string[]>;
  fillingToOpening: Map<string, string>;
  psetsByElement: Map<string, IfcSummaryPropertySet[]>;
  propertySets: IfcSummaryPropertySet[];
  portToElement: Map<string, string>;
  elementToPorts: Map<string, string[]>;
  systemToMembers: Map<string, string[]>;
  memberToSystem: Map<string, string>;
  mepConnections: IfcSummaryMepConnection[];
  spaceBoundaries: Array<{
    id: string;
    spaceId: string;
    elementId?: string | undefined;
    physical?: string | undefined;
    internal?: string | undefined;
  }>;
}

function buildParsedModelGraph(content: string): ParsedModelGraph {
  const { schema, fileName, originatingSystem } = parseHeaderMetadata(content);
  const entities = scanIfcEntities(content);
  const byId = new Map<string, IfcScannedEntity>(entities.map((e) => [e.id, e]));

  const aggChildren = new Map<string, string[]>();
  const aggParent = new Map<string, string>();
  const containedInSpatial = new Map<string, string[]>();
  const elementToSpatial = new Map<string, string>();
  const voidsByElement = new Map<string, string[]>();
  const openingToHost = new Map<string, string>();
  const fillsByOpening = new Map<string, string[]>();
  const fillingToOpening = new Map<string, string>();
  const portToElement = new Map<string, string>();
  const elementToPorts = new Map<string, string[]>();
  const systemToMembers = new Map<string, string[]>();
  const memberToSystem = new Map<string, string>();
  const psetOwners = new Map<string, string[]>();
  const spaceBoundaries: ParsedModelGraph["spaceBoundaries"] = [];

  for (const ent of entities) {
    switch (ent.type) {
      case "IFCRELAGGREGATES": {
        const parentId = ent.args[4]?.trim();
        const kids = parseRefs(ent.args[5]);
        if (parentId) {
          const list = aggChildren.get(parentId) ?? [];
          for (const k of kids) {
            list.push(k);
            aggParent.set(k, parentId);
          }
          aggChildren.set(parentId, list);
        }
        break;
      }
      case "IFCRELCONTAINEDINSPATIALSTRUCTURE": {
        const spatialId = ent.args[5]?.trim();
        const elems = parseRefs(ent.args[4]);
        if (spatialId) {
          const list = containedInSpatial.get(spatialId) ?? [];
          for (const el of elems) {
            list.push(el);
            elementToSpatial.set(el, spatialId);
          }
          containedInSpatial.set(spatialId, list);
        }
        break;
      }
      case "IFCRELVOIDSELEMENT": {
        const hostId = ent.args[4]?.trim();
        const openId = ent.args[5]?.trim();
        if (hostId && openId) {
          const list = voidsByElement.get(hostId) ?? [];
          list.push(openId);
          voidsByElement.set(hostId, list);
          openingToHost.set(openId, hostId);
        }
        break;
      }
      case "IFCRELFILLSELEMENT": {
        const openId = ent.args[4]?.trim();
        const fillId = ent.args[5]?.trim();
        if (openId && fillId) {
          const list = fillsByOpening.get(openId) ?? [];
          list.push(fillId);
          fillsByOpening.set(openId, list);
          fillingToOpening.set(fillId, openId);
        }
        break;
      }
      case "IFCRELDEFINESBYPROPERTIES": {
        const objs = parseRefs(ent.args[4]);
        const psetId = ent.args[5]?.trim();
        if (psetId) {
          const owners = psetOwners.get(psetId) ?? [];
          owners.push(...objs);
          psetOwners.set(psetId, owners);
        }
        break;
      }
      case "IFCRELCONNECTSPORTTOELEMENT": {
        const portId = ent.args[4]?.trim();
        const elemId = ent.args[5]?.trim();
        if (portId && elemId) {
          portToElement.set(portId, elemId);
          const list = elementToPorts.get(elemId) ?? [];
          list.push(portId);
          elementToPorts.set(elemId, list);
        }
        break;
      }
      case "IFCRELASSIGNSTOGROUP": {
        const members = parseRefs(ent.args[4]);
        const groupId = ent.args[6]?.trim();
        if (groupId) {
          const list = systemToMembers.get(groupId) ?? [];
          for (const m of members) {
            list.push(m);
            memberToSystem.set(m, groupId);
          }
          systemToMembers.set(groupId, list);
        }
        break;
      }
      case "IFCRELSPACEBOUNDARY": {
        const spaceId = ent.args[4]?.trim();
        const elementId = ent.args[5]?.trim();
        if (spaceId) {
          spaceBoundaries.push({
            id: ent.id,
            spaceId,
            ...(elementId && elementId !== "$" ? { elementId } : {}),
            ...(unquoteEnum(ent.args[7]) ? { physical: unquoteEnum(ent.args[7]) } : {}),
            ...(unquoteEnum(ent.args[8]) ? { internal: unquoteEnum(ent.args[8]) } : {}),
          });
        }
        break;
      }
      default:
        break;
    }
  }

  // Build PropertySets & QuantitySets
  const propertySets: IfcSummaryPropertySet[] = [];
  const psetsByElement = new Map<string, IfcSummaryPropertySet[]>();

  for (const ent of entities) {
    if (ent.type !== "IFCPROPERTYSET" && ent.type !== "IFCELEMENTQUANTITY") continue;
    const isQto = ent.type === "IFCELEMENTQUANTITY";
    const name = unquoteIfcString(ent.args[2]) || ent.id;
    const itemRefs = parseRefs(isQto ? ent.args[5] : ent.args[4]);
    const entries: Array<{ name: string; value: string; valueType: string }> = [];

    for (const r of itemRefs) {
      const item = byId.get(r);
      if (!item) continue;
      const itemName = unquoteIfcString(item.args[0]) || item.id;
      if (item.type === "IFCPROPERTYSINGLEVALUE") {
        const parsed = formatTypedNominalValue(item.args[2]);
        entries.push({ name: itemName, value: parsed.value, valueType: parsed.valueType });
      } else if (item.type.startsWith("IFCQUANTITY")) {
        const val = item.args[3]?.trim() ?? "$";
        entries.push({ name: itemName, value: val, valueType: item.type.replace("IFCQUANTITY", "") });
      }
    }

    const ownerIds = psetOwners.get(ent.id) ?? [];
    const ownerElements = ownerIds.map((oid) => {
      const o = byId.get(oid);
      const oName = o ? unquoteIfcString(o.args[2]) : "";
      return oName ? `${oName} (${oid})` : oid;
    });

    const summaryPset: IfcSummaryPropertySet = {
      id: ent.numericId,
      rawId: ent.id,
      kind: isQto ? "Qto" : "Pset",
      name,
      ownerElements,
      entries,
    };
    propertySets.push(summaryPset);

    for (const oid of ownerIds) {
      const list = psetsByElement.get(oid) ?? [];
      list.push(summaryPset);
      psetsByElement.set(oid, list);
    }
  }

  // Build MEP port connections
  const mepConnections: IfcSummaryMepConnection[] = [];
  for (const ent of entities) {
    if (ent.type !== "IFCRELCONNECTSPORTS") continue;
    const p1Id = ent.args[4]?.trim();
    const p2Id = ent.args[5]?.trim();
    if (!p1Id || !p2Id) continue;
    const p1 = byId.get(p1Id);
    const p2 = byId.get(p2Id);
    const e1Id = portToElement.get(p1Id) ?? p1Id;
    const e2Id = portToElement.get(p2Id) ?? p2Id;
    const e1 = byId.get(e1Id);
    const e2 = byId.get(e2Id);
    const sysId = memberToSystem.get(e1Id) ?? memberToSystem.get(e2Id);
    const sysEnt = sysId ? byId.get(sysId) : undefined;

    mepConnections.push({
      relId: ent.numericId,
      rawId: ent.id,
      fromElementId: e1Id,
      fromElementName: (e1 && unquoteIfcString(e1.args[2])) || e1Id,
      fromPortId: p1Id,
      fromPortName: (p1 && unquoteIfcString(p1.args[2])) || p1Id,
      fromFlow: unquoteEnum(p1?.args[7]) ?? "NOTDEFINED",
      toElementId: e2Id,
      toElementName: (e2 && unquoteIfcString(e2.args[2])) || e2Id,
      toPortId: p2Id,
      toPortName: (p2 && unquoteIfcString(p2.args[2])) || p2Id,
      toFlow: unquoteEnum(p2?.args[7]) ?? "NOTDEFINED",
      systemName: sysEnt ? unquoteIfcString(sysEnt.args[2]) || sysEnt.id : undefined,
    });
  }

  return {
    schema,
    fileName,
    originatingSystem,
    entities,
    byId,
    aggChildren,
    aggParent,
    containedInSpatial,
    elementToSpatial,
    voidsByElement,
    openingToHost,
    fillsByOpening,
    fillingToOpening,
    psetsByElement,
    propertySets,
    portToElement,
    elementToPorts,
    systemToMembers,
    memberToSystem,
    mepConnections,
    spaceBoundaries,
  };
}

// ── Summary Extraction for UI Panel ──────────────────────────────────────────

/**
 * Extracts a lightweight, structured BIM summary from an IFC SPF file for UI panel rendering.
 */
export function extractIfcSummary(content: string): IfcSummary {
  const g = buildParsedModelGraph(content);

  // Spatial tree flatten with depth
  const spatialNodes: IfcSummarySpatialNode[] = [];
  const visitedSpatial = new Set<string>();
  const walkSpatial = (entId: string, depth: number, parentNumericId?: number) => {
    if (visitedSpatial.has(entId)) return;
    const ent = g.byId.get(entId);
    if (!ent || !SPATIAL_TYPES.has(ent.type)) return;
    visitedSpatial.add(entId);

    const name = unquoteIfcString(ent.args[2]) || ent.id;
    const longName = unquoteIfcString(ent.args[7]) || undefined;
    const elevationM =
      ent.type === "IFCBUILDINGSTOREY"
        ? parseNumberArg(ent.args[9])
        : ent.type === "IFCSPACE"
          ? parseNumberArg(ent.args[10])
          : undefined;
    const containedCount = (g.containedInSpatial.get(entId) ?? []).length;

    spatialNodes.push({
      id: ent.numericId,
      rawId: ent.id,
      ifcType: ent.type,
      name,
      longName,
      elevationM,
      parentId: parentNumericId,
      depth,
      containedCount,
    });

    for (const childId of g.aggChildren.get(entId) ?? []) {
      walkSpatial(childId, depth + 1, ent.numericId);
    }
  };

  for (const ent of g.entities) {
    if (ent.type === "IFCPROJECT") walkSpatial(ent.id, 0);
  }
  for (const ent of g.entities) {
    if (SPATIAL_TYPES.has(ent.type) && !visitedSpatial.has(ent.id)) {
      walkSpatial(ent.id, 0);
    }
  }

  const storeys: IfcSummaryStorey[] = g.entities
    .filter((e) => e.type === "IFCBUILDINGSTOREY")
    .map((e) => {
      const kids = g.aggChildren.get(e.id) ?? [];
      const spaceCount = kids.filter((kid) => g.byId.get(kid)?.type === "IFCSPACE").length;
      const elementCount = (g.containedInSpatial.get(e.id) ?? []).length;
      return {
        id: e.numericId,
        rawId: e.id,
        name: unquoteIfcString(e.args[2]) || e.id,
        elevationM: parseNumberArg(e.args[9]) ?? 0,
        spaceCount,
        elementCount,
      };
    });

  const elements: IfcSummaryElement[] = [];
  for (const ent of g.entities) {
    if (
      SPATIAL_TYPES.has(ent.type) ||
      ent.type.startsWith("IFCREL") ||
      ent.type === "IFCPROPERTYSET" ||
      ent.type === "IFCPROPERTYSINGLEVALUE" ||
      ent.type === "IFCELEMENTQUANTITY" ||
      ent.type.startsWith("IFCQUANTITY") ||
      ent.type === "IFCLOCALPLACEMENT" ||
      ent.type === "IFCAXIS2PLACEMENT3D" ||
      ent.type === "IFCAXIS2PLACEMENT2D" ||
      ent.type === "IFCCARTESIANPOINT" ||
      ent.type === "IFCDIRECTION" ||
      ent.type === "IFCPRODUCTDEFINITIONSHAPE" ||
      ent.type === "IFCSHAPEREPRESENTATION" ||
      ent.type === "IFCEXTRUDEDAREASOLID" ||
      ent.type.endsWith("PROFILEDEF") ||
      ent.type === "IFCOWNERHISTORY" ||
      ent.type === "IFCPERSON" ||
      ent.type === "IFCORGANIZATION" ||
      ent.type === "IFCPERSONANDORGANIZATION" ||
      ent.type === "IFCAPPLICATION" ||
      ent.type === "IFCUNITASSIGNMENT" ||
      ent.type === "IFCSIUNIT" ||
      ent.type === "IFCGEOMETRICREPRESENTATIONCONTEXT" ||
      ent.type === "IFCDISTRIBUTIONPORT" ||
      ent.type === "IFCDISTRIBUTIONSYSTEM"
    ) {
      continue;
    }

    const spatialId = g.elementToSpatial.get(ent.id);
    const spatialEnt = spatialId ? g.byId.get(spatialId) : undefined;
    const attached = g.psetsByElement.get(ent.id) ?? [];

    elements.push({
      id: ent.numericId,
      rawId: ent.id,
      ifcType: ent.type,
      category: classifyElementCategory(ent.type),
      name: unquoteIfcString(ent.args[2]) || ent.id,
      tag: unquoteIfcString(ent.args[7]) || undefined,
      predefinedType: unquoteEnum(ent.args[8]) ?? unquoteEnum(ent.args[10]),
      storeyName: spatialEnt ? unquoteIfcString(spatialEnt.args[2]) || spatialEnt.id : undefined,
      psets: attached.filter((p) => p.kind === "Pset").map((p) => p.name),
      qtos: attached.filter((p) => p.kind === "Qto").map((p) => p.name),
    });
  }

  const mepSystems: IfcSummaryMepSystem[] = g.entities
    .filter((e) => e.type === "IFCDISTRIBUTIONSYSTEM")
    .map((sys) => {
      const memberIds = g.systemToMembers.get(sys.id) ?? [];
      return {
        id: sys.numericId,
        rawId: sys.id,
        name: unquoteIfcString(sys.args[2]) || sys.id,
        predefinedType: unquoteEnum(sys.args[6]),
        memberIds,
        memberNames: memberIds.map((mid) => {
          const m = g.byId.get(mid);
          return (m && unquoteIfcString(m.args[2])) || mid;
        }),
      };
    });

  return {
    schema: g.schema,
    fileName: g.fileName,
    originatingSystem: g.originatingSystem,
    entityCount: g.entities.length,
    spatialNodes,
    storeys,
    elements,
    propertySets: g.propertySets,
    mepSystems,
    mepConnections: g.mepConnections,
    spaceBoundariesCount: g.spaceBoundaries.length,
  };
}

// ── X6 Node & Edge Builders ──────────────────────────────────────────────────

function makeIfcNode(opts: {
  id: string;
  title: string;
  stereotype: string;
  subtitle: string;
  x: number;
  y: number;
  width: number;
  height: number;
  stroke: string;
  fill: string;
  headerFill: string;
  badgeColor: string;
  className: string;
  description: string;
  parameters: Array<{ name: string; value: string; group?: string }>;
  ports?: IfcDiagramPort[];
  zIndex?: number;
  opacity?: number;
  data?: Record<string, unknown>;
}): IfcDiagramNode {
  const portItems: IfcDiagramPort[] = opts.ports ?? [
    {
      id: "top",
      group: "top",
      args: { x: opts.width / 2, y: 0, angle: -90 },
      markup: { tagName: "circle", attrs: { r: 3.5, fill: opts.stroke, stroke: "#ffffff", strokeWidth: 1.5 } },
    },
    {
      id: "bottom",
      group: "bottom",
      args: { x: opts.width / 2, y: opts.height, angle: 90 },
      markup: { tagName: "circle", attrs: { r: 3.5, fill: opts.stroke, stroke: "#ffffff", strokeWidth: 1.5 } },
    },
    {
      id: "left",
      group: "left",
      args: { x: 0, y: opts.height / 2, angle: 180 },
      markup: { tagName: "circle", attrs: { r: 3.5, fill: opts.stroke, stroke: "#ffffff", strokeWidth: 1.5 } },
    },
    {
      id: "right",
      group: "right",
      args: { x: opts.width, y: opts.height / 2, angle: 0 },
      markup: { tagName: "circle", attrs: { r: 3.5, fill: opts.stroke, stroke: "#ffffff", strokeWidth: 1.5 } },
    },
  ];

  return {
    id: opts.id,
    shape: "ifc-block",
    x: opts.x,
    y: opts.y,
    width: opts.width,
    height: opts.height,
    angle: 0,
    opacity: opts.opacity ?? 1,
    zIndex: opts.zIndex ?? 2,
    autoLayout: false,
    markup: {
      tagName: "g",
      children: [
        {
          tagName: "rect",
          selector: "body",
          attrs: {
            width: opts.width,
            height: opts.height,
            rx: 6,
            ry: 6,
            fill: opts.fill,
            stroke: opts.stroke,
            strokeWidth: 1.5,
          },
        },
        {
          tagName: "rect",
          selector: "header",
          attrs: {
            width: opts.width,
            height: 22,
            rx: 6,
            ry: 6,
            fill: opts.headerFill,
          },
        },
        {
          tagName: "text",
          selector: "stereotype",
          textContent: `«${opts.stereotype}»`,
          attrs: { x: 10, y: 15, fontSize: 10, fontWeight: 600, fill: opts.badgeColor },
        },
        {
          tagName: "text",
          selector: "label",
          textContent: opts.title,
          attrs: { x: 10, y: 39, fontSize: 12, fontWeight: 700, fill: "#0f172a" },
        },
        {
          tagName: "text",
          selector: "subtitle",
          textContent: opts.subtitle,
          attrs: { x: 10, y: 55, fontSize: 10, fill: "#475569" },
        },
      ],
    },
    ports: {
      groups: {
        top: { position: "top", zIndex: 10 },
        bottom: { position: "bottom", zIndex: 10 },
        left: { position: "left", zIndex: 10 },
        right: { position: "right", zIndex: 10 },
      },
      items: portItems,
    },
    properties: {
      className: opts.className,
      name: opts.title,
      description: opts.description,
      parameters: opts.parameters,
    },
    ...(opts.data ? { data: opts.data } : {}),
  };
}

function makeIfcEdge(opts: {
  id: string;
  sourceCell: string;
  targetCell: string;
  sourcePort?: string;
  targetPort?: string;
  stroke: string;
  label?: string;
  dashed?: boolean;
  data?: Record<string, unknown>;
}): IfcDiagramEdge {
  return {
    id: opts.id,
    source: {
      cell: opts.sourceCell,
      port: opts.sourcePort ?? "bottom",
      anchor: "center",
      connectionPoint: { name: "boundary" },
    },
    target: {
      cell: opts.targetCell,
      port: opts.targetPort ?? "top",
      anchor: "center",
      connectionPoint: { name: "boundary" },
    },
    zIndex: 1,
    router: "manhattan",
    ...(opts.label
      ? {
          labels: [
            {
              attrs: {
                text: { text: opts.label, fill: opts.stroke, fontSize: 10 },
                rect: { fill: "#ffffff", stroke: opts.stroke, strokeWidth: 0.6, rx: 3, ry: 3 },
              },
              position: 0.5,
            },
          ],
        }
      : {}),
    ...(opts.data ? { data: opts.data } : {}),
    attrs: {
      line: {
        stroke: opts.stroke,
        strokeWidth: 1.5,
        ...(opts.dashed ? { strokeDasharray: "5 4" } : {}),
        targetMarker: { name: "block", width: 8, height: 6, fill: opts.stroke, stroke: opts.stroke },
        "vector-effect": "non-scaling-stroke",
        "pointer-events": "stroke",
      },
    },
  };
}

// ── Spatial Hierarchy Diagram ────────────────────────────────────────────────

const SPATIAL_PALETTE: Record<string, { stroke: string; fill: string; headerFill: string; badge: string }> = {
  IFCPROJECT: { stroke: "#1d4ed8", fill: "#eff6ff", headerFill: "#dbeafe", badge: "#1e40af" },
  IFCSITE: { stroke: "#0369a1", fill: "#f0f9ff", headerFill: "#e0f2fe", badge: "#075985" },
  IFCBUILDING: { stroke: "#0d9488", fill: "#f0fdfa", headerFill: "#ccfbf1", badge: "#0f766e" },
  IFCBUILDINGSTOREY: { stroke: "#059669", fill: "#ecfdf5", headerFill: "#d1fae5", badge: "#047857" },
  IFCSPACE: { stroke: "#7c3aed", fill: "#f5f3ff", headerFill: "#ede9fe", badge: "#6d28d9" },
  ELEMENT: { stroke: "#d97706", fill: "#fffbeb", headerFill: "#fef3c7", badge: "#b45309" },
};

function buildSpatialDiagram(g: ParsedModelGraph): {
  nodes: IfcDiagramNode[];
  edges: IfcDiagramEdge[];
  metadata: Record<string, unknown>;
} {
  const nodes: IfcDiagramNode[] = [];
  const edges: IfcDiagramEdge[] = [];
  const nodeIdByEntityId = new Map<string, string>();

  const layers = new Map<
    number,
    Array<{ ent: IfcScannedEntity; parentId?: string | undefined; relationKind?: string | undefined }>
  >();
  const visited = new Set<string>();

  const enqueue = (entId: string, depth: number, parentId?: string, relationKind?: string) => {
    if (visited.has(entId)) return;
    const ent = g.byId.get(entId);
    if (!ent) return;
    visited.add(entId);

    const row = layers.get(depth) ?? [];
    row.push({ ent, parentId, relationKind });
    layers.set(depth, row);

    for (const cid of g.aggChildren.get(entId) ?? []) {
      enqueue(cid, depth + 1, entId, "aggregates");
    }
    for (const eid of g.containedInSpatial.get(entId) ?? []) {
      enqueue(eid, depth + 1, entId, "contains");
    }
  };

  for (const ent of g.entities) {
    if (ent.type === "IFCPROJECT") enqueue(ent.id, 0);
  }
  for (const ent of g.entities) {
    if (SPATIAL_TYPES.has(ent.type) && !visited.has(ent.id)) enqueue(ent.id, 0);
  }

  const nodeW = 220;
  const nodeH = 68;
  const gapX = 34;
  const gapY = 58;
  const maxCols = Math.max(1, ...Array.from(layers.values()).map((r) => r.length));
  const canvasW = Math.max(640, maxCols * (nodeW + gapX) + 80);

  const sortedDepths = Array.from(layers.keys()).sort((a, b) => a - b);
  for (const depth of sortedDepths) {
    const items = layers.get(depth)!;
    const totalRowW = items.length * nodeW + Math.max(0, items.length - 1) * gapX;
    const startX = Math.max(40, (canvasW - totalRowW) / 2);
    const y = 40 + depth * (nodeH + gapY);

    items.forEach((item, idx) => {
      const { ent, parentId, relationKind } = item;
      const x = startX + idx * (nodeW + gapX);
      const nodeId = `ifc_${ent.numericId}`;
      nodeIdByEntityId.set(ent.id, nodeId);

      const palette = SPATIAL_PALETTE[ent.type] ?? SPATIAL_PALETTE["ELEMENT"]!;
      const title = unquoteIfcString(ent.args[2]) || ent.id;
      const elev = ent.type === "IFCBUILDINGSTOREY" ? parseNumberArg(ent.args[9]) : undefined;
      const subtitle = elev !== undefined ? `${ent.id} · Elev ${elev.toFixed(2)}m` : `${ent.id} · ${ent.type}`;

      nodes.push(
        makeIfcNode({
          id: nodeId,
          title,
          stereotype: ent.type.replace(/^IFC/, "").toLowerCase(),
          subtitle,
          x,
          y,
          width: nodeW,
          height: nodeH,
          stroke: palette.stroke,
          fill: palette.fill,
          headerFill: palette.headerFill,
          badgeColor: palette.badge,
          className: ent.type,
          description: `${ent.type} ${title} (${ent.id})`,
          parameters: [
            { name: "entityId", value: ent.id, group: "IFC" },
            { name: "ifcType", value: ent.type, group: "IFC" },
            ...(elev !== undefined ? [{ name: "elevationM", value: String(elev), group: "Spatial" }] : []),
          ],
          data: { ifcId: ent.id, ifcType: ent.type, depth },
        }),
      );

      if (parentId) {
        const srcNodeId = nodeIdByEntityId.get(parentId);
        if (srcNodeId) {
          edges.push(
            makeIfcEdge({
              id: `edge_${srcNodeId}_${nodeId}`,
              sourceCell: srcNodeId,
              targetCell: nodeId,
              stroke: relationKind === "contains" ? "#d97706" : "#2563eb",
              dashed: relationKind === "contains",
              label: relationKind === "contains" ? "«contains»" : "«aggregates»",
              data: { kind: relationKind },
            }),
          );
        }
      }
    });
  }

  // Link host walls -> doors/windows via voids/fills
  for (const [fillId, openId] of g.fillingToOpening.entries()) {
    const hostId = g.openingToHost.get(openId);
    if (!hostId) continue;
    const hostNodeId = nodeIdByEntityId.get(hostId);
    const fillNodeId = nodeIdByEntityId.get(fillId);
    if (hostNodeId && fillNodeId) {
      edges.push(
        makeIfcEdge({
          id: `edge_host_${hostNodeId}_${fillNodeId}`,
          sourceCell: hostNodeId,
          targetCell: fillNodeId,
          sourcePort: "right",
          targetPort: "left",
          stroke: "#dc2626",
          dashed: true,
          label: "«hosts»",
          data: { kind: "hosts_opening", openingId: openId },
        }),
      );
    }
  }

  return {
    nodes,
    edges,
    metadata: {
      mode: "spatial",
      schema: g.schema,
      entityCount: g.entities.length,
      layerCount: sortedDepths.length,
    },
  };
}

// ── 2D Floorplan Diagram ─────────────────────────────────────────────────────

interface WorldPlacement2D {
  x: number;
  y: number;
  z: number;
  angleRad: number;
}

function resolvePlacement2D(g: ParsedModelGraph, placementId: string | undefined, depth = 0): WorldPlacement2D {
  if (!placementId || placementId === "$" || depth > 16) return { x: 0, y: 0, z: 0, angleRad: 0 };
  const pl = g.byId.get(placementId);
  if (!pl || pl.type !== "IFCLOCALPLACEMENT") return { x: 0, y: 0, z: 0, angleRad: 0 };

  const parent = resolvePlacement2D(g, pl.args[0]?.trim(), depth + 1);
  const axisId = pl.args[1]?.trim();
  const axisEnt = axisId ? g.byId.get(axisId) : undefined;
  let lx = 0;
  let ly = 0;
  let lz = 0;
  let localAngle = 0;

  if (axisEnt && (axisEnt.type === "IFCAXIS2PLACEMENT3D" || axisEnt.type === "IFCAXIS2PLACEMENT2D")) {
    const ptId = axisEnt.args[0]?.trim();
    const ptEnt = ptId ? g.byId.get(ptId) : undefined;
    if (ptEnt?.type === "IFCCARTESIANPOINT") {
      const coords = parseNumberTuple(ptEnt.args[0]);
      lx = coords[0] ?? 0;
      ly = coords[1] ?? 0;
      lz = coords[2] ?? 0;
    }
    const refDirIdx = axisEnt.type === "IFCAXIS2PLACEMENT3D" ? 2 : 1;
    const dirId = axisEnt.args[refDirIdx]?.trim();
    const dirEnt = dirId ? g.byId.get(dirId) : undefined;
    if (dirEnt?.type === "IFCDIRECTION") {
      const ratios = parseNumberTuple(dirEnt.args[0]);
      if (ratios.length >= 2) {
        localAngle = Math.atan2(ratios[1]!, ratios[0]!);
      }
    }
  }

  const cos = Math.cos(parent.angleRad);
  const sin = Math.sin(parent.angleRad);
  return {
    x: parent.x + lx * cos - ly * sin,
    y: parent.y + lx * sin + ly * cos,
    z: parent.z + lz,
    angleRad: parent.angleRad + localAngle,
  };
}

function resolveProfileExtent2D(
  g: ParsedModelGraph,
  repId: string | undefined,
): { widthM: number; depthM: number } | null {
  if (!repId || repId === "$") return null;
  const prodShape = g.byId.get(repId);
  if (!prodShape || prodShape.type !== "IFCPRODUCTDEFINITIONSHAPE") return null;
  const shapeRefs = parseRefs(prodShape.args[2]);
  for (const srId of shapeRefs) {
    const sr = g.byId.get(srId);
    if (!sr || sr.type !== "IFCSHAPEREPRESENTATION") continue;
    for (const itemId of parseRefs(sr.args[3])) {
      const item = g.byId.get(itemId);
      if (!item || item.type !== "IFCEXTRUDEDAREASOLID") continue;
      const profId = item.args[0]?.trim();
      const prof = profId ? g.byId.get(profId) : undefined;
      if (!prof) continue;
      if (prof.type === "IFCRECTANGLEPROFILEDEF") {
        const w = parseNumberArg(prof.args[3]);
        const d = parseNumberArg(prof.args[4]);
        if (w !== undefined && d !== undefined) return { widthM: w, depthM: d };
      } else if (prof.type === "IFCCIRCLEPROFILEDEF") {
        const r = parseNumberArg(prof.args[3]);
        if (r !== undefined) return { widthM: r * 2, depthM: r * 2 };
      }
    }
  }
  return null;
}

function buildFloorplanDiagram(g: ParsedModelGraph): {
  nodes: IfcDiagramNode[];
  edges: IfcDiagramEdge[];
  metadata: Record<string, unknown>;
} {
  const nodes: IfcDiagramNode[] = [];
  const edges: IfcDiagramEdge[] = [];
  const PX_PER_M = 65;

  const storeys = g.entities
    .filter((e) => e.type === "IFCBUILDINGSTOREY")
    .sort((a, b) => (parseNumberArg(a.args[9]) ?? 0) - (parseNumberArg(b.args[9]) ?? 0));

  const storeyBuckets: Array<{
    storeyId: string;
    storeyName: string;
    elevationM: number;
    items: Array<{ ent: IfcScannedEntity; xM: number; yM: number; widthM: number; depthM: number; angleRad: number }>;
  }> = [];

  const assignedToStorey = new Set<string>();

  for (const st of storeys) {
    const stName = unquoteIfcString(st.args[2]) || st.id;
    const elev = parseNumberArg(st.args[9]) ?? 0;
    const candidateIds = [...(g.aggChildren.get(st.id) ?? []), ...(g.containedInSpatial.get(st.id) ?? [])];
    const items: (typeof storeyBuckets)[number]["items"] = [];

    for (const cid of candidateIds) {
      const ent = g.byId.get(cid);
      if (!ent) continue;
      if (
        ent.type !== "IFCSPACE" &&
        !ent.type.startsWith("IFCWALL") &&
        ent.type !== "IFCDOOR" &&
        ent.type !== "IFCWINDOW" &&
        ent.type !== "IFCCOLUMN" &&
        ent.type !== "IFCBEAM"
      ) {
        continue;
      }
      assignedToStorey.add(ent.id);
      const pos = resolvePlacement2D(g, ent.args[5]?.trim());
      const ext = resolveProfileExtent2D(g, ent.args[6]?.trim());
      const fallbackW = ent.type === "IFCDOOR" || ent.type === "IFCWINDOW" ? (parseNumberArg(ent.args[9]) ?? 1.0) : 1.0;
      const fallbackD = ent.type === "IFCDOOR" || ent.type === "IFCWINDOW" ? 0.28 : 1.0;
      items.push({
        ent,
        xM: pos.x,
        yM: pos.y,
        widthM: ext?.widthM ?? fallbackW,
        depthM: ext?.depthM ?? fallbackD,
        angleRad: pos.angleRad,
      });
    }

    storeyBuckets.push({ storeyId: st.id, storeyName: stName, elevationM: elev, items });
  }

  // Fallback bucket if model has spaces/walls without explicit storey links
  const orphanItems: (typeof storeyBuckets)[number]["items"] = [];
  for (const ent of g.entities) {
    if (assignedToStorey.has(ent.id)) continue;
    if (
      ent.type === "IFCSPACE" ||
      ent.type.startsWith("IFCWALL") ||
      ent.type === "IFCDOOR" ||
      ent.type === "IFCWINDOW"
    ) {
      const pos = resolvePlacement2D(g, ent.args[5]?.trim());
      const ext = resolveProfileExtent2D(g, ent.args[6]?.trim());
      orphanItems.push({
        ent,
        xM: pos.x,
        yM: pos.y,
        widthM: ext?.widthM ?? 1.0,
        depthM: ext?.depthM ?? 0.3,
        angleRad: pos.angleRad,
      });
    }
  }
  if (orphanItems.length > 0) {
    storeyBuckets.push({ storeyId: "unassigned", storeyName: "Unassigned Level", elevationM: 0, items: orphanItems });
  }

  let xCursor = 40;
  const nodeIdByEntityId = new Map<string, string>();
  const storeySummaries: Array<{ storeyId: string; storeyName: string; elevationM: number; elementCount: number }> = [];

  for (const bucket of storeyBuckets) {
    if (bucket.items.length === 0) continue;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const item of bucket.items) {
      minX = Math.min(minX, item.xM - item.widthM / 2);
      minY = Math.min(minY, item.yM - item.depthM / 2);
      maxX = Math.max(maxX, item.xM + item.widthM / 2);
      maxY = Math.max(maxY, item.yM + item.depthM / 2);
    }

    const planW = Math.max(240, Math.round((maxX - minX) * PX_PER_M));
    const planH = Math.max(220, Math.round((maxY - minY) * PX_PER_M));
    const originX = xCursor + 28;
    const originY = 92;

    // Storey container frame
    nodes.push(
      makeIfcNode({
        id: `storey_frame_${bucket.storeyId.replace("#", "")}`,
        title: `${bucket.storeyName} (${bucket.elevationM >= 0 ? "+" : ""}${bucket.elevationM.toFixed(2)}m)`,
        stereotype: "floorplan storey",
        subtitle: `${bucket.items.length} spaces & elements`,
        x: xCursor,
        y: 36,
        width: planW + 56,
        height: planH + 84,
        stroke: "#94a3b8",
        fill: "#f8fafc",
        headerFill: "#e2e8f0",
        badgeColor: "#334155",
        className: "IFCBUILDINGSTOREY",
        description: `2D Floorplan slice for ${bucket.storeyName}`,
        parameters: [
          { name: "elevationM", value: String(bucket.elevationM), group: "Storey" },
          { name: "itemCount", value: String(bucket.items.length), group: "Storey" },
        ],
        ports: [],
        zIndex: 0,
        data: { kind: "storey_frame", storeyId: bucket.storeyId, elevationM: bucket.elevationM },
      }),
    );

    // Draw spaces first (zIndex 1), then walls (zIndex 2), then doors/windows (zIndex 3)
    const ordered = [...bucket.items].sort((a, b) => {
      const rank = (t: string) => (t === "IFCSPACE" ? 1 : t.startsWith("IFCWALL") ? 2 : 3);
      return rank(a.ent.type) - rank(b.ent.type);
    });

    for (const item of ordered) {
      const { ent } = item;
      const wPx = Math.max(26, Math.round(item.widthM * PX_PER_M));
      const hPx = Math.max(18, Math.round(item.depthM * PX_PER_M));
      // Flip Y axis so +Y (North) is top of screen
      const leftM = item.xM - item.widthM / 2 - minX;
      const topM = maxY - (item.yM + item.depthM / 2);
      const x = originX + Math.round(leftM * PX_PER_M);
      const y = originY + Math.round(topM * PX_PER_M);

      const nodeId = `fp_${ent.numericId}`;
      nodeIdByEntityId.set(ent.id, nodeId);
      const title = unquoteIfcString(ent.args[2]) || ent.id;

      const isSpace = ent.type === "IFCSPACE";
      const isDoor = ent.type === "IFCDOOR";
      const isWin = ent.type === "IFCWINDOW";

      const stroke = isSpace ? "#7c3aed" : isDoor ? "#b45309" : isWin ? "#0284c7" : "#334155";
      const fill = isSpace ? "rgba(139, 92, 246, 0.14)" : isDoor ? "#fef3c7" : isWin ? "#e0f2fe" : "#cbd5e1";
      const headerFill = isSpace ? "#ede9fe" : isDoor ? "#fde68a" : isWin ? "#bae6fd" : "#94a3b8";

      nodes.push(
        makeIfcNode({
          id: nodeId,
          title,
          stereotype: ent.type.replace(/^IFC/, "").toLowerCase(),
          subtitle: `${item.widthM.toFixed(2)}m × ${item.depthM.toFixed(2)}m`,
          x,
          y,
          width: wPx,
          height: hPx,
          stroke,
          fill,
          headerFill,
          badgeColor: stroke,
          className: ent.type,
          description: `${ent.type} ${title} at (${item.xM.toFixed(2)}, ${item.yM.toFixed(2)})m`,
          parameters: [
            { name: "xM", value: item.xM.toFixed(2), group: "Geometry" },
            { name: "yM", value: item.yM.toFixed(2), group: "Geometry" },
            { name: "widthM", value: item.widthM.toFixed(2), group: "Geometry" },
            { name: "depthM", value: item.depthM.toFixed(2), group: "Geometry" },
          ],
          zIndex: isSpace ? 1 : isDoor || isWin ? 4 : 2,
          opacity: isSpace ? 0.9 : 1,
          data: {
            ifcId: ent.id,
            ifcType: ent.type,
            storeyId: bucket.storeyId,
            xM: item.xM,
            yM: item.yM,
            widthM: item.widthM,
            depthM: item.depthM,
          },
        }),
      );
    }

    storeySummaries.push({
      storeyId: bucket.storeyId,
      storeyName: bucket.storeyName,
      elevationM: bucket.elevationM,
      elementCount: bucket.items.length,
    });
    xCursor += planW + 110;
  }

  // Space boundary edges between spaces and bounding walls/windows
  for (const sb of g.spaceBoundaries) {
    if (!sb.elementId) continue;
    const src = nodeIdByEntityId.get(sb.spaceId);
    const dst = nodeIdByEntityId.get(sb.elementId);
    if (src && dst) {
      edges.push(
        makeIfcEdge({
          id: `edge_sb_${sb.id.replace("#", "")}`,
          sourceCell: src,
          targetCell: dst,
          stroke: "#8b5cf6",
          dashed: true,
          label: sb.internal ?? "BOUNDARY",
          data: { kind: "space_boundary", internal: sb.internal, physical: sb.physical },
        }),
      );
    }
  }

  return {
    nodes,
    edges,
    metadata: {
      mode: "floorplan",
      scalePxPerMeter: PX_PER_M,
      storeys: storeySummaries,
      spaceBoundaryCount: g.spaceBoundaries.length,
    },
  };
}

// ── MEP Schematic Diagram ────────────────────────────────────────────────────

function buildMepDiagram(g: ParsedModelGraph): {
  nodes: IfcDiagramNode[];
  edges: IfcDiagramEdge[];
  metadata: Record<string, unknown>;
} {
  const nodes: IfcDiagramNode[] = [];
  const edges: IfcDiagramEdge[] = [];
  const nodeIdByEntityId = new Map<string, string>();

  const systems = g.entities.filter((e) => e.type === "IFCDISTRIBUTIONSYSTEM");
  const mepElements = g.entities.filter(
    (e) =>
      MEP_TYPES.has(e.type) ||
      e.type.startsWith("IFCDUCT") ||
      e.type.startsWith("IFCPIPE") ||
      g.elementToPorts.has(e.id),
  );

  const nodeW = 220;
  const nodeH = 72;
  const gapX = 70;

  // Row 0: Distribution Systems
  systems.forEach((sys, idx) => {
    const nodeId = `mep_sys_${sys.numericId}`;
    nodeIdByEntityId.set(sys.id, nodeId);
    const name = unquoteIfcString(sys.args[2]) || sys.id;
    const sysType = unquoteEnum(sys.args[6]) ?? "DISTRIBUTION";
    nodes.push(
      makeIfcNode({
        id: nodeId,
        title: name,
        stereotype: "distribution system",
        subtitle: `${sys.id} · ${sysType}`,
        x: 60 + idx * (nodeW + gapX),
        y: 40,
        width: nodeW,
        height: nodeH,
        stroke: "#0284c7",
        fill: "#f0f9ff",
        headerFill: "#e0f2fe",
        badgeColor: "#0369a1",
        className: sys.type,
        description: `MEP System ${name} (${sysType})`,
        parameters: [
          { name: "entityId", value: sys.id, group: "MEP" },
          { name: "systemType", value: sysType, group: "MEP" },
        ],
        data: { ifcId: sys.id, ifcType: sys.type, systemType: sysType },
      }),
    );
  });

  // Row 1: MEP Equipment / Segments / Fittings with attached IFCDISTRIBUTIONPORT ports
  const mepY = systems.length > 0 ? 180 : 40;
  mepElements.forEach((elem, idx) => {
    const nodeId = `mep_${elem.numericId}`;
    nodeIdByEntityId.set(elem.id, nodeId);
    const name = unquoteIfcString(elem.args[2]) || elem.id;
    const tag = unquoteIfcString(elem.args[7]);
    const portIds = g.elementToPorts.get(elem.id) ?? [];

    const customPorts: IfcDiagramPort[] = [
      {
        id: "top",
        group: "top",
        args: { x: nodeW / 2, y: 0, angle: -90 },
        markup: { tagName: "circle", attrs: { r: 3.5, fill: "#0284c7", stroke: "#ffffff", strokeWidth: 1.5 } },
      },
    ];

    portIds.forEach((pid, pIdx) => {
      const pEnt = g.byId.get(pid);
      const flow = unquoteEnum(pEnt?.args[7]) ?? "SOURCEANDSINK";
      const direction: IfcDiagramPort["direction"] = flow === "SOURCE" ? "out" : flow === "SINK" ? "in" : "inout";
      const isLeft = flow === "SOURCE" && portIds.length === 1 ? false : pIdx === 0 && flow !== "SINK";
      const portGroup = isLeft ? "left" : "right";
      customPorts.push({
        id: `port_${pEnt?.numericId ?? pid}`,
        group: portGroup,
        direction,
        args: {
          x: portGroup === "left" ? 0 : nodeW,
          y: Math.round(nodeH / 2),
          angle: portGroup === "left" ? 180 : 0,
        },
        markup: {
          tagName: "circle",
          attrs: {
            r: 5,
            fill: direction === "out" ? "#059669" : direction === "in" ? "#d97706" : "#0284c7",
            stroke: "#ffffff",
            strokeWidth: 1.5,
          },
        },
      });
    });

    // Ensure fallback left/right ports exist even when no IFCDISTRIBUTIONPORT is declared
    if (!customPorts.some((p) => p.group === "left")) {
      customPorts.push({
        id: "left",
        group: "left",
        args: { x: 0, y: nodeH / 2, angle: 180 },
        markup: { tagName: "circle", attrs: { r: 3.5, fill: "#0d9488", stroke: "#ffffff", strokeWidth: 1.5 } },
      });
    }
    if (!customPorts.some((p) => p.group === "right")) {
      customPorts.push({
        id: "right",
        group: "right",
        args: { x: nodeW, y: nodeH / 2, angle: 0 },
        markup: { tagName: "circle", attrs: { r: 3.5, fill: "#0d9488", stroke: "#ffffff", strokeWidth: 1.5 } },
      });
    }

    nodes.push(
      makeIfcNode({
        id: nodeId,
        title: name,
        stereotype: elem.type.replace(/^IFC/, "").toLowerCase(),
        subtitle: tag ? `${elem.id} · ${tag}` : `${elem.id} · ${portIds.length} port(s)`,
        x: 60 + idx * (nodeW + gapX),
        y: mepY,
        width: nodeW,
        height: nodeH,
        stroke: "#0d9488",
        fill: "#f0fdfa",
        headerFill: "#ccfbf1",
        badgeColor: "#0f766e",
        className: elem.type,
        description: `MEP ${elem.type} ${name} (${elem.id})`,
        parameters: [
          { name: "entityId", value: elem.id, group: "MEP" },
          ...(tag ? [{ name: "tag", value: tag, group: "MEP" }] : []),
          { name: "ports", value: String(portIds.length), group: "Connectivity" },
        ],
        ports: customPorts,
        data: { ifcId: elem.id, ifcType: elem.type, portIds },
      }),
    );

    const sysId = g.memberToSystem.get(elem.id);
    if (sysId) {
      const sysNodeId = nodeIdByEntityId.get(sysId);
      if (sysNodeId) {
        edges.push(
          makeIfcEdge({
            id: `edge_sys_${sysNodeId}_${nodeId}`,
            sourceCell: sysNodeId,
            targetCell: nodeId,
            stroke: "#0284c7",
            dashed: true,
            label: "«system»",
            data: { kind: "system_member" },
          }),
        );
      }
    }
  });

  // Directional port-to-port edges from IFCRELCONNECTSPORTS
  for (const conn of g.mepConnections) {
    const srcCell = nodeIdByEntityId.get(conn.fromElementId);
    const dstCell = nodeIdByEntityId.get(conn.toElementId);
    if (!srcCell || !dstCell) continue;

    // If fromFlow is SOURCE and toFlow is SINK, keep; if reversed (SINK -> SOURCE), orient edge from SOURCE -> SINK
    const reverseFlow = conn.fromFlow === "SINK" && conn.toFlow === "SOURCE";
    const fromCell = reverseFlow ? dstCell : srcCell;
    const toCell = reverseFlow ? srcCell : dstCell;
    const fromPortNum = (reverseFlow ? conn.toPortId : conn.fromPortId).replace("#", "");
    const toPortNum = (reverseFlow ? conn.fromPortId : conn.toPortId).replace("#", "");
    const fromPortName = reverseFlow ? conn.toPortName : conn.fromPortName;
    const toPortName = reverseFlow ? conn.fromPortName : conn.toPortName;

    edges.push(
      makeIfcEdge({
        id: `edge_port_${conn.relId}`,
        sourceCell: fromCell,
        targetCell: toCell,
        sourcePort: `port_${fromPortNum}`,
        targetPort: `port_${toPortNum}`,
        stroke: "#059669",
        label: `${fromPortName} → ${toPortName}`,
        data: {
          kind: "port_connection",
          relId: conn.rawId,
          fromPort: conn.fromPortId,
          toPort: conn.toPortId,
        },
      }),
    );
  }

  return {
    nodes,
    edges,
    metadata: {
      mode: "mep",
      systemCount: systems.length,
      elementCount: mepElements.length,
      portConnectionCount: g.mepConnections.length,
    },
  };
}

// ── Public Diagram Entrypoint ────────────────────────────────────────────────

/**
 * Builds an X6-compatible `IfcDiagramData` graph in one of three views:
 * - `"spatial"`: hierarchical `IfcProject` -> `IfcSite` -> `IfcBuilding` -> `IfcBuildingStorey` -> `IfcSpace`/elements
 * - `"floorplan"`: 2D spatial layout of spaces, walls, doors, and windows by storey coordinates
 * - `"mep"`: `IfcDistributionSystem` / duct / pipe / `IfcDistributionPort` schematic with directional port edges
 */
export function buildIfcDiagram(content: string, mode: IfcDiagramMode = "spatial"): IfcDiagramData {
  const g = buildParsedModelGraph(content);
  const built =
    mode === "floorplan" ? buildFloorplanDiagram(g) : mode === "mep" ? buildMepDiagram(g) : buildSpatialDiagram(g);

  let maxX = 800;
  let maxY = 500;
  for (const n of built.nodes) {
    maxX = Math.max(maxX, n.x + n.width + 60);
    maxY = Math.max(maxY, n.y + n.height + 60);
  }

  return {
    className: "IFC_BIM",
    coordinateSystem: {
      x: 0,
      y: 0,
      width: maxX,
      height: maxY,
      axesStyle: { visible: mode === "floorplan" },
      boundsStyle: { visible: false },
    },
    diagramBackground: null,
    availableViews: [
      { id: "spatial", label: "Spatial Hierarchy", description: "Project -> Site -> Building -> Storey -> Space tree" },
      { id: "floorplan", label: "2D Floorplan", description: "Storey-by-storey 2D architectural plan" },
      { id: "mep", label: "MEP Schematic", description: "Distribution systems, equipment, and port connections" },
    ],
    activeView: mode,
    nodes: built.nodes,
    edges: built.edges,
    metadata: built.metadata,
  };
}
