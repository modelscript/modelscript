// SPDX-License-Identifier: AGPL-3.0-or-later

import { extractParamString } from "../ifc-utils.js";
import { isSubtypeOf } from "../schema.js";
import type { IfcDocumentIndex, IfcEntityRecord, IfcSerializedMesh, IfcSpatialNode } from "../types.js";
import { generateIfcGuid } from "../writeback.js";

/** buildingSMART IFC5 alpha `IFCX` header block. */
export interface IfcxHeader {
  id: string;
  ifcxVersion: string;
  dataVersion: string;
  author?: string | undefined;
  timestamp: string;
}

/** Single ECS node inside an IFC5 `IFCX` document. */
export interface IfcxNode {
  path: string;
  children?: Record<string, string | null> | undefined;
  inherits?: Record<string, string | null> | undefined;
  attributes?: Record<string, unknown> | undefined;
}

/** Root buildingSMART IFC5 `IFCX` JSON document. */
export interface IfcxDocument {
  header: IfcxHeader;
  imports: Array<{ uri: string }>;
  schemas: Record<string, Record<string, unknown>>;
  data: IfcxNode[];
}

/** Live IoT / Digital Twin telemetry reading bound onto an `IFCX` node. */
export interface DigitalTwinTelemetryBinding {
  /** Target element IFC GlobalId or node `path`. */
  target: string;
  /** Telemetry channel name (e.g. `"zoneTemperatureC"`, `"powerKw"`). */
  channel: string;
  value: number | string | boolean;
  unit?: string | undefined;
  timestamp?: string | undefined;
  source?: string | undefined;
}

function escapeSpfStr(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function fmtNum(val: number): string {
  if (!Number.isFinite(val)) return "0.0";
  const rounded = Math.round(val * 1_000_000) / 1_000_000;
  return Number.isInteger(rounded) ? `${rounded}.0` : String(rounded);
}

function toIfcPascalCase(upperType: string): string {
  if (!upperType.startsWith("IFC")) return upperType;
  return `Ifc${upperType.slice(3, 4)}${upperType.slice(4).toLowerCase()}`;
}

function getOrCreateGuid(ent: IfcEntityRecord | undefined, idFallback: number): string {
  if (ent) {
    const g = extractParamString(ent.args[0]);
    if (g && g.length > 0) return g;
  }
  return `${generateIfcGuid().slice(0, 16)}${String(idFallback).padStart(6, "0")}`;
}

/**
 * Exports an indexed IFC model (and optional compiled 3D meshes) to buildingSMART IFC5 alpha `IFCX` JSON.
 */
export function exportIfcToIfcx(index: IfcDocumentIndex, meshes: readonly IfcSerializedMesh[] = []): IfcxDocument {
  const meshByEntityId = new Map<number, IfcSerializedMesh>();
  for (const m of meshes) {
    meshByEntityId.set(m.id, m);
  }

  const spatialById = new Map<number, IfcSpatialNode>();
  const walkSpatial = (node: IfcSpatialNode): void => {
    spatialById.set(node.id, node);
    for (const c of node.children) walkSpatial(c);
  };
  for (const root of index.spatialTree) walkSpatial(root);

  const nodePathById = new Map<number, string>();
  const getPath = (id: number): string => {
    const cached = nodePathById.get(id);
    if (cached) return cached;
    const p = getOrCreateGuid(index.entitiesById.get(id), id);
    nodePathById.set(id, p);
    return p;
  };

  const data: IfcxNode[] = [];
  const emittedIds = new Set<number>();

  const buildNodeAttributes = (ent: IfcEntityRecord): Record<string, unknown> => {
    const attrs: Record<string, unknown> = {};
    const predefined = index.predefinedTypeByElementId?.get(ent.id);
    attrs["bsi::ifc::class"] = {
      code: toIfcPascalCase(ent.type),
      ...(predefined ? { predefinedType: predefined } : {}),
    };
    const name = extractParamString(ent.args[2]) ?? spatialById.get(ent.id)?.name ?? `${ent.type}_${ent.id}`;
    attrs["bsi::ifc::name"] = name;

    const spatial = spatialById.get(ent.id);
    if (spatial && spatial.elevationM !== undefined) {
      attrs["bsi::ifc::spatial"] = { elevationM: spatial.elevationM };
    }

    const psets = index.propertySetsByElementId.get(ent.id);
    if (psets && psets.length > 0) {
      const propObj: Record<string, Record<string, unknown>> = {};
      for (const ps of psets) {
        const kv: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(ps.properties)) {
          kv[k] = v.value;
        }
        propObj[ps.name] = kv;
      }
      attrs["bsi::ifc::prop"] = propObj;
    }

    const qsets = index.quantitiesByElementId.get(ent.id);
    if (qsets && qsets.length > 0) {
      const qtoObj: Record<string, Record<string, unknown>> = {};
      for (const qs of qsets) {
        const kv: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(qs.quantities)) {
          kv[k] = v.value;
        }
        qtoObj[qs.name] = kv;
      }
      attrs["bsi::ifc::qto"] = qtoObj;
    }

    const mats = index.materialsByElementId.get(ent.id);
    if (mats && mats.length > 0) {
      attrs["bsi::ifc::material"] = [...mats];
    }

    const mesh = meshByEntityId.get(ent.id);
    if (mesh && mesh.indices.length >= 3) {
      const points: number[][] = [];
      for (let i = 0; i + 2 < mesh.vertices.length; i += 3) {
        points.push([mesh.vertices[i]!, mesh.vertices[i + 1]!, mesh.vertices[i + 2]!]);
      }
      const triCount = Math.floor(mesh.indices.length / 3);
      const faceVertexCounts = new Array<number>(triCount).fill(3);
      attrs["usd::geom::mesh"] = {
        points,
        faceVertexCounts,
        faceVertexIndices: [...mesh.indices],
      };
    }

    return attrs;
  };

  // Emit spatial hierarchy nodes with child links to sub-spatial nodes + contained elements
  for (const sNode of spatialById.values()) {
    const ent = index.entitiesById.get(sNode.id);
    if (!ent) continue;
    emittedIds.add(sNode.id);
    const children: Record<string, string> = {};
    for (const c of sNode.children) {
      const childPath = getPath(c.id);
      children[c.name || childPath] = childPath;
    }
    for (const elemId of sNode.containedElementIds) {
      const elemEnt = index.entitiesById.get(elemId);
      if (!elemEnt) continue;
      const elemName = extractParamString(elemEnt.args[2]) ?? `${elemEnt.type}_${elemId}`;
      const childPath = getPath(elemId);
      children[elemName] = childPath;
    }
    data.push({
      path: getPath(sNode.id),
      ...(Object.keys(children).length > 0 ? { children } : {}),
      attributes: buildNodeAttributes(ent),
    });
  }

  // Emit remaining physical building / MEP product elements (skipping IFCREL*, ports, and openings)
  for (const ent of index.entities) {
    if (emittedIds.has(ent.id)) continue;
    if (ent.type.startsWith("IFCREL")) continue;
    if (ent.type === "IFCOPENINGELEMENT" || ent.type === "IFCDISTRIBUTIONPORT") continue;
    if (!isSubtypeOf(ent.type, "IFCPRODUCT") && !ent.type.startsWith("IFCPROJECT")) continue;
    const globalId = extractParamString(ent.args[0]);
    if (!globalId) continue;
    emittedIds.add(ent.id);
    data.push({
      path: getPath(ent.id),
      attributes: buildNodeAttributes(ent),
    });
  }

  return {
    header: {
      id: index.header.fileName ?? "modelscript-ifcx",
      ifcxVersion: "ifcx_alpha_2025",
      dataVersion: "1.0.0",
      ...(index.header.author ? { author: index.header.author } : {}),
      timestamp: index.header.timeStamp ?? "2026-01-01T00:00:00Z",
    },
    imports: [{ uri: "https://ifcx.dev/@standards.buildingsmart.org/ifc/core/ifc@v5a.ifcx" }],
    schemas: {
      "bsi::ifc": { version: "5.0-alpha" },
      "usd::geom": { version: "24.08" },
      "ms::twin": { version: "1.0" },
    },
    data,
  };
}

/**
 * Attaches live Digital Twin telemetry payloads (`ms::twin::telemetry`) onto matching `IFCX` nodes.
 */
export function bindDigitalTwinTelemetry(
  doc: IfcxDocument,
  bindings: readonly DigitalTwinTelemetryBinding[],
): IfcxDocument {
  const byTarget = new Map<string, DigitalTwinTelemetryBinding[]>();
  for (const b of bindings) {
    let list = byTarget.get(b.target);
    if (!list) {
      list = [];
      byTarget.set(b.target, list);
    }
    list.push(b);
  }

  const nextData = doc.data.map((node) => {
    const hits = byTarget.get(node.path);
    if (!hits || hits.length === 0) return node;
    const attrs = { ...(node.attributes ?? {}) };
    const existingTwin =
      attrs["ms::twin::telemetry"] && typeof attrs["ms::twin::telemetry"] === "object"
        ? { ...(attrs["ms::twin::telemetry"] as Record<string, unknown>) }
        : {};
    for (const hit of hits) {
      existingTwin[hit.channel] = {
        value: hit.value,
        ...(hit.unit ? { unit: hit.unit } : {}),
        updatedAt: hit.timestamp ?? new Date().toISOString(),
        ...(hit.source ? { source: hit.source } : {}),
      };
    }
    attrs["ms::twin::telemetry"] = existingTwin;
    return { ...node, attributes: attrs };
  });

  return { ...doc, data: nextData };
}

function mapIfc5ClassToIfc4Type(code: string): string {
  const upper = code.trim().toUpperCase();
  return upper.startsWith("IFC") ? upper : `IFC${upper}`;
}

function formatIfcPropScalar(val: unknown): string {
  if (typeof val === "boolean") return `IFCBOOLEAN(.${val ? "T" : "F"}.)`;
  if (typeof val === "number") return `IFCREAL(${fmtNum(val)})`;
  return `IFCLABEL(${escapeSpfStr(String(val ?? ""))})`;
}

/**
 * Converts an IFC5 `IFCX` JSON document (or JSON string) back to a lint-clean ISO 10303-21 IFC4 SPF file,
 * preserving node GlobalIds, spatial hierarchy, properties, materials, and triangulated mesh geometry.
 */
export function importIfcxToIfc4Spf(docOrJson: IfcxDocument | string): string {
  const doc: IfcxDocument = typeof docOrJson === "string" ? (JSON.parse(docOrJson) as IfcxDocument) : docOrJson;
  let nextId = 1;
  const lines: string[] = [];
  const pushEnt = (type: string, args: string): number => {
    const id = nextId++;
    lines.push(`#${id}=${type}(${args});`);
    return id;
  };

  const pt0 = pushEnt("IFCCARTESIANPOINT", "(0.,0.,0.)");
  const dirZ = pushEnt("IFCDIRECTION", "(0.,0.,1.)");
  const dirX = pushEnt("IFCDIRECTION", "(1.,0.,0.)");
  const ax3 = pushEnt("IFCAXIS2PLACEMENT3D", `#${pt0},#${dirZ},#${dirX}`);
  const originPlace = pushEnt("IFCLOCALPLACEMENT", `$,#${ax3}`);
  const ctx = pushEnt("IFCGEOMETRICREPRESENTATIONCONTEXT", `$,'Model',3,1.E-05,#${ax3},$`);

  const uLen = pushEnt("IFCSIUNIT", "*, .LENGTHUNIT., $, .METRE.");
  const uArea = pushEnt("IFCSIUNIT", "*, .AREAUNIT., $, .SQUARE_METRE.");
  const uVol = pushEnt("IFCSIUNIT", "*, .VOLUMEUNIT., $, .CUBIC_METRE.");
  const uAng = pushEnt("IFCSIUNIT", "*, .PLANEANGLEUNIT., $, .RADIAN.");
  const uAssign = pushEnt("IFCUNITASSIGNMENT", `(#${uLen},#${uArea},#${uVol},#${uAng})`);

  const person = pushEnt("IFCPERSON", "$,'Architect',$,$,$,$,$,$");
  const org = pushEnt("IFCORGANIZATION", "$,'ModelScript',$,$,$");
  const pAndO = pushEnt("IFCPERSONANDORGANIZATION", `#${person},#${org},$`);
  const app = pushEnt("IFCAPPLICATION", `#${org},'1.0','ModelScript','MSX-IFCX'`);
  const oh = pushEnt("IFCOWNERHISTORY", `#${pAndO},#${app},$,.ADDED.,1700000000,$,$,1700000000`);

  const entityIdByPath = new Map<string, number>();
  const childrenByPath = new Map<string, string[]>();

  let projId: number | null = null;
  for (const node of doc.data) {
    const attrs = node.attributes ?? {};
    const clsInfo = attrs["bsi::ifc::class"] as { code?: string; predefinedType?: string } | undefined;
    const ifcType = mapIfc5ClassToIfc4Type(clsInfo?.code ?? "IFCBUILDINGELEMENTPROXY");
    const name = typeof attrs["bsi::ifc::name"] === "string" ? attrs["bsi::ifc::name"] : node.path;
    const guid = node.path.length === 22 ? node.path : generateIfcGuid();
    const spatial = attrs["bsi::ifc::spatial"] as { elevationM?: number } | undefined;

    if (node.children) {
      childrenByPath.set(
        node.path,
        Object.values(node.children).filter((v): v is string => typeof v === "string"),
      );
    }

    let repIdStr = "$";
    const meshAttr = attrs["usd::geom::mesh"] as { points?: number[][]; faceVertexIndices?: number[] } | undefined;
    if (
      meshAttr &&
      Array.isArray(meshAttr.points) &&
      Array.isArray(meshAttr.faceVertexIndices) &&
      meshAttr.faceVertexIndices.length >= 3
    ) {
      const ptTupleList = meshAttr.points
        .map((p) => `(${fmtNum(p[0] ?? 0)},${fmtNum(p[1] ?? 0)},${fmtNum(p[2] ?? 0)})`)
        .join(",");
      const ptList = pushEnt("IFCCARTESIANPOINTLIST3D", `(${ptTupleList})`);
      const triTuples: string[] = [];
      for (let i = 0; i + 2 < meshAttr.faceVertexIndices.length; i += 3) {
        triTuples.push(
          `(${meshAttr.faceVertexIndices[i]! + 1},${meshAttr.faceVertexIndices[i + 1]! + 1},${meshAttr.faceVertexIndices[i + 2]! + 1})`,
        );
      }
      const triSet = pushEnt("IFCTRIANGULATEDFACESET", `#${ptList},$,$,(${triTuples.join(",")}),$`);
      const sRep = pushEnt("IFCSHAPEREPRESENTATION", `#${ctx},'Body','Tessellation',(#${triSet})`);
      const pDef = pushEnt("IFCPRODUCTDEFINITIONSHAPE", `$,$,(#${sRep})`);
      repIdStr = `#${pDef}`;
    }

    let entId: number;
    if (ifcType === "IFCPROJECT") {
      entId = pushEnt("IFCPROJECT", `${escapeSpfStr(guid)},#${oh},${escapeSpfStr(name)},$,$,$,$,(#${ctx}),#${uAssign}`);
      projId = entId;
    } else if (ifcType === "IFCSITE") {
      entId = pushEnt(
        "IFCSITE",
        `${escapeSpfStr(guid)},#${oh},${escapeSpfStr(name)},$,$,#${originPlace},$,$,.ELEMENT.,$,$,$,$,$`,
      );
    } else if (ifcType === "IFCBUILDING") {
      entId = pushEnt(
        "IFCBUILDING",
        `${escapeSpfStr(guid)},#${oh},${escapeSpfStr(name)},$,$,#${originPlace},$,$,.ELEMENT.,$,$,$`,
      );
    } else if (ifcType === "IFCBUILDINGSTOREY") {
      const elev = fmtNum(spatial?.elevationM ?? 0);
      entId = pushEnt(
        "IFCBUILDINGSTOREY",
        `${escapeSpfStr(guid)},#${oh},${escapeSpfStr(name)},$,$,#${originPlace},$,$,.ELEMENT.,${elev}`,
      );
    } else if (ifcType === "IFCSPACE") {
      const elev = fmtNum(spatial?.elevationM ?? 0);
      entId = pushEnt(
        "IFCSPACE",
        `${escapeSpfStr(guid)},#${oh},${escapeSpfStr(name)},$,$,#${originPlace},${repIdStr},${escapeSpfStr(name)},.ELEMENT.,.INTERNAL.,${elev}`,
      );
    } else {
      entId = pushEnt(
        "IFCBUILDINGELEMENTPROXY",
        `${escapeSpfStr(guid)},#${oh},${escapeSpfStr(name)},$,$,#${originPlace},${repIdStr},$,.NOTDEFINED.`,
      );
    }
    entityIdByPath.set(node.path, entId);

    const propsAttr = attrs["bsi::ifc::prop"] as Record<string, Record<string, unknown>> | undefined;
    if (propsAttr) {
      for (const [psetName, kv] of Object.entries(propsAttr)) {
        const propIds: string[] = [];
        for (const [propName, propVal] of Object.entries(kv)) {
          const pv = pushEnt("IFCPROPERTYSINGLEVALUE", `${escapeSpfStr(propName)},$,${formatIfcPropScalar(propVal)},$`);
          propIds.push(`#${pv}`);
        }
        if (propIds.length > 0) {
          const pset = pushEnt(
            "IFCPROPERTYSET",
            `${escapeSpfStr(generateIfcGuid())},#${oh},${escapeSpfStr(psetName)},$,(${propIds.join(",")})`,
          );
          pushEnt("IFCRELDEFINESBYPROPERTIES", `${escapeSpfStr(generateIfcGuid())},#${oh},$,$,(#${entId}),#${pset}`);
        }
      }
    }

    const matAttr = attrs["bsi::ifc::material"] as string[] | undefined;
    if (matAttr && matAttr.length > 0) {
      const matId = pushEnt("IFCMATERIAL", `${escapeSpfStr(matAttr[0]!)},$,$`);
      pushEnt("IFCRELASSOCIATESMATERIAL", `${escapeSpfStr(generateIfcGuid())},#${oh},$,$,(#${entId}),#${matId}`);
    }
  }

  if (projId === null) {
    pushEnt(
      "IFCPROJECT",
      `${escapeSpfStr(generateIfcGuid())},#${oh},'IfcxImportedProject',$,$,$,$,(#${ctx}),#${uAssign}`,
    );
  }

  const SPATIAL_CONTAINERS = new Set(["IFCPROJECT", "IFCSITE", "IFCBUILDING", "IFCBUILDINGSTOREY"]);
  const typeByPath = new Map<string, string>();
  for (const node of doc.data) {
    const clsInfo = node.attributes?.["bsi::ifc::class"] as { code?: string } | undefined;
    typeByPath.set(node.path, mapIfc5ClassToIfc4Type(clsInfo?.code ?? "IFCBUILDINGELEMENTPROXY"));
  }

  for (const [parentPath, childPaths] of childrenByPath) {
    const parentId = entityIdByPath.get(parentPath);
    if (parentId === undefined) continue;
    const aggRefs: string[] = [];
    const containRefs: string[] = [];
    for (const cPath of childPaths) {
      const cid = entityIdByPath.get(cPath);
      if (cid === undefined) continue;
      const cType = typeByPath.get(cPath) ?? "";
      if (SPATIAL_CONTAINERS.has(cType) || cType === "IFCSPACE") {
        aggRefs.push(`#${cid}`);
      } else {
        containRefs.push(`#${cid}`);
      }
    }
    if (aggRefs.length > 0) {
      pushEnt("IFCRELAGGREGATES", `${escapeSpfStr(generateIfcGuid())},#${oh},$,$,#${parentId},(${aggRefs.join(",")})`);
    }
    if (containRefs.length > 0) {
      pushEnt(
        "IFCRELCONTAINEDINSPATIALSTRUCTURE",
        `${escapeSpfStr(generateIfcGuid())},#${oh},$,$,(${containRefs.join(",")}),#${parentId}`,
      );
    }
  }

  const headerLines = [
    "ISO-10303-21;",
    "HEADER;",
    "FILE_DESCRIPTION(('ViewDefinition [ReferenceView_V1.2]'),'2;1');",
    `FILE_NAME(${escapeSpfStr(doc.header.id || "ifcx-export.ifc")},${escapeSpfStr(doc.header.timestamp || "2026-01-01T00:00:00")},(${escapeSpfStr(doc.header.author ?? "ModelScript")}),('ModelScript'),'ModelScript IFCX Bridge','ModelScript','');`,
    "FILE_SCHEMA(('IFC4'));",
    "ENDSEC;",
    "DATA;",
  ];
  return [...headerLines, ...lines, "ENDSEC;", "END-ISO-10303-21;", ""].join("\n");
}
