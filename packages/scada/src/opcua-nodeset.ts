// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * OPC UA (IEC 62541) Nodeset2 XML Parser, Serializer, Address-Space Validator,
 * Browse-Path Resolver, and Bidirectional Electric UNS Tag Mapper.
 */

import type { ElectricTagDef, TagDataType } from "./types.js";

export type OpcUaNodeClass =
  "UAObject" | "UAVariable" | "UAMethod" | "UAObjectType" | "UAVariableType" | "UADataType" | "UAReferenceType";

export interface OpcUaReference {
  referenceType: string;
  isForward: boolean;
  targetNodeId: string;
}

export interface OpcUaNode {
  nodeClass: OpcUaNodeClass;
  nodeId: string;
  browseName: string;
  displayName: string;
  description?: string;
  parentNodeId?: string;
  dataType?: string;
  valueRank?: number;
  accessLevel?: number;
  value?: string | number | boolean;
  references: OpcUaReference[];
}

export interface OpcUaNodeSet {
  namespaceUris: string[];
  aliases: Record<string, string>;
  nodes: OpcUaNode[];
}

export interface OpcUaValidationIssue {
  severity: "error" | "warning";
  code: string;
  nodeId?: string;
  message: string;
}

export interface OpcUaValidationResult {
  valid: boolean;
  issues: OpcUaValidationIssue[];
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function unescapeXml(value: string): string {
  return value
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&amp;/g, "&");
}

function parseAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([A-Za-z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) attrs[m[1]!] = unescapeXml(m[2] ?? m[3] ?? "");
  return attrs;
}

function extractElements(xml: string, tag: string): Array<{ attrs: Record<string, string>; body: string }> {
  let cleaned = xml;
  let prev: string;
  do {
    prev = cleaned;
    cleaned = cleaned.replace(/<!--[\s\S]*?-->/g, "");
  } while (cleaned !== prev);
  const out: Array<{ attrs: Record<string, string>; body: string }> = [];
  const re = new RegExp(
    `<(?:[A-Za-z_][\\w.-]*:)?${tag}(?=[\\s/>])([^>]*?)(?:/>|>([\\s\\S]*?)</(?:[A-Za-z_][\\w.-]*:)?${tag}>)`,
    "g",
  );
  let m: RegExpExecArray | null;
  while ((m = re.exec(cleaned)) !== null) {
    out.push({ attrs: parseAttrs(m[1] ?? ""), body: m[2] ?? "" });
  }
  return out;
}

function extractTagText(xml: string, tag: string): string | undefined {
  const el = extractElements(xml, tag)[0];
  return el ? unescapeXml(el.body.trim()) : undefined;
}

const NODE_CLASSES: readonly OpcUaNodeClass[] = [
  "UAObject",
  "UAVariable",
  "UAMethod",
  "UAObjectType",
  "UAVariableType",
  "UADataType",
  "UAReferenceType",
];

const BUILTIN_ROOT_IDS = new Set([
  "i=24", // BaseDataType
  "i=58", // BaseObjectType
  "i=61", // FolderType
  "i=62", // BaseVariableType
  "i=63", // BaseDataVariableType
  "i=68", // PropertyType
  "i=84", // RootFolder
  "i=85", // ObjectsFolder
  "i=86", // TypesFolder
  "i=87", // ViewsFolder
  "i=1",
  "i=4",
  "i=6",
  "i=10",
  "i=11",
  "i=12",
]);

export function parseOpcUaNodeset(xml: string): OpcUaNodeSet {
  const namespaceUris = extractElements(xml, "Uri")
    .map((u) => unescapeXml(u.body.trim()))
    .filter(Boolean);
  const aliases: Record<string, string> = {};
  for (const al of extractElements(xml, "Alias")) {
    const key = al.attrs["Alias"];
    const val = unescapeXml(al.body.trim());
    if (key && val) aliases[key] = val;
  }

  const nodes: OpcUaNode[] = [];
  for (const nc of NODE_CLASSES) {
    for (const el of extractElements(xml, nc)) {
      const refs: OpcUaReference[] = extractElements(el.body, "Reference").map((r) => {
        const rawType = r.attrs["ReferenceType"] ?? "Organizes";
        return {
          referenceType: aliases[rawType] ?? rawType,
          isForward: r.attrs["IsForward"] !== "false",
          targetNodeId: unescapeXml(r.body.trim()),
        };
      });

      const valueBlock = extractElements(el.body, "Value")[0];
      let value: string | number | boolean | undefined;
      if (valueBlock) {
        const inner = valueBlock.body.replace(/<[^>]+>/g, " ").trim();
        if (inner === "true") value = true;
        else if (inner === "false") value = false;
        else if (inner !== "" && Number.isFinite(Number(inner))) value = Number(inner);
        else if (inner !== "") value = inner;
      }

      const rawDt = el.attrs["DataType"];
      const desc = extractTagText(el.body, "Description");
      const node: OpcUaNode = {
        nodeClass: nc,
        nodeId: el.attrs["NodeId"] ?? "",
        browseName: el.attrs["BrowseName"] ?? "",
        displayName: extractTagText(el.body, "DisplayName") ?? el.attrs["BrowseName"] ?? "",
        ...(desc ? { description: desc } : {}),
        ...(el.attrs["ParentNodeId"] ? { parentNodeId: el.attrs["ParentNodeId"] } : {}),
        ...(rawDt ? { dataType: aliases[rawDt] ?? rawDt } : {}),
        ...(el.attrs["ValueRank"] !== undefined ? { valueRank: Number(el.attrs["ValueRank"]) } : {}),
        ...(el.attrs["AccessLevel"] !== undefined ? { accessLevel: Number(el.attrs["AccessLevel"]) } : {}),
        ...(value !== undefined ? { value } : {}),
        references: refs,
      };
      nodes.push(node);
    }
  }

  return { namespaceUris, aliases, nodes };
}

export function serializeOpcUaNodeset(nodeset: OpcUaNodeSet): string {
  const lines: string[] = [
    `<?xml version="1.0" encoding="utf-8"?>`,
    `<UANodeSet xmlns="http://opcfoundation.org/UA/2011/03/UANodeSet.xsd" xmlns:uax="http://opcfoundation.org/UA/2008/02/Types.xsd">`,
  ];
  if (nodeset.namespaceUris.length > 0) {
    lines.push("  <NamespaceUris>");
    for (const uri of nodeset.namespaceUris) lines.push(`    <Uri>${escapeXml(uri)}</Uri>`);
    lines.push("  </NamespaceUris>");
  }
  const aliasEntries = Object.entries(nodeset.aliases);
  if (aliasEntries.length > 0) {
    lines.push("  <Aliases>");
    for (const [k, v] of aliasEntries) lines.push(`    <Alias Alias="${escapeXml(k)}">${escapeXml(v)}</Alias>`);
    lines.push("  </Aliases>");
  }
  for (const n of nodeset.nodes) {
    const attrs = [`NodeId="${escapeXml(n.nodeId)}"`, `BrowseName="${escapeXml(n.browseName)}"`];
    if (n.parentNodeId) attrs.push(`ParentNodeId="${escapeXml(n.parentNodeId)}"`);
    if (n.dataType) attrs.push(`DataType="${escapeXml(n.dataType)}"`);
    if (n.valueRank !== undefined) attrs.push(`ValueRank="${n.valueRank}"`);
    if (n.accessLevel !== undefined) attrs.push(`AccessLevel="${n.accessLevel}"`);
    lines.push(`  <${n.nodeClass} ${attrs.join(" ")}>`);
    lines.push(`    <DisplayName>${escapeXml(n.displayName)}</DisplayName>`);
    if (n.description) lines.push(`    <Description>${escapeXml(n.description)}</Description>`);
    if (n.references.length > 0) {
      lines.push("    <References>");
      for (const r of n.references) {
        const fwd = r.isForward ? "" : ` IsForward="false"`;
        lines.push(
          `      <Reference ReferenceType="${escapeXml(r.referenceType)}"${fwd}>${escapeXml(r.targetNodeId)}</Reference>`,
        );
      }
      lines.push("    </References>");
    }
    if (n.value !== undefined) {
      const tag =
        typeof n.value === "boolean" ? "uax:Boolean" : typeof n.value === "number" ? "uax:Double" : "uax:String";
      lines.push(`    <Value><${tag}>${escapeXml(String(n.value))}</${tag}></Value>`);
    }
    lines.push(`  </${n.nodeClass}>`);
  }
  lines.push("</UANodeSet>");
  return lines.join("\n") + "\n";
}

export function resolveBrowsePaths(nodeset: OpcUaNodeSet): Record<string, string> {
  const byId = new Map<string, OpcUaNode>();
  for (const n of nodeset.nodes) byId.set(n.nodeId, n);

  const parentOf = new Map<string, string>();
  for (const n of nodeset.nodes) {
    if (n.parentNodeId) parentOf.set(n.nodeId, n.parentNodeId);
    for (const r of n.references) {
      if (
        !r.isForward &&
        (r.referenceType === "HasComponent" || r.referenceType === "Organizes" || r.referenceType === "HasProperty")
      ) {
        parentOf.set(n.nodeId, r.targetNodeId);
      } else if (
        r.isForward &&
        (r.referenceType === "HasComponent" || r.referenceType === "Organizes" || r.referenceType === "HasProperty")
      ) {
        parentOf.set(r.targetNodeId, n.nodeId);
      }
    }
  }

  const paths: Record<string, string> = {};
  for (const n of nodeset.nodes) {
    const segs: string[] = [];
    let cur: string | undefined = n.nodeId;
    const seen = new Set<string>();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const node = byId.get(cur);
      if (!node) break;
      segs.unshift(node.browseName.replace(/^\d+:/, ""));
      cur = parentOf.get(cur);
    }
    paths[n.nodeId] = "/" + segs.join("/");
  }
  return paths;
}

export function validateOpcUaNodeset(nodeset: OpcUaNodeSet): OpcUaValidationResult {
  const issues: OpcUaValidationIssue[] = [];
  const nodeIds = new Set<string>();
  for (const n of nodeset.nodes) {
    if (nodeIds.has(n.nodeId)) {
      issues.push({
        severity: "error",
        code: "OPCUA_DUP_NODEID",
        nodeId: n.nodeId,
        message: `Duplicate NodeId '${n.nodeId}'.`,
      });
    }
    nodeIds.add(n.nodeId);
  }

  for (const n of nodeset.nodes) {
    for (const r of n.references) {
      const target = r.targetNodeId;
      if (!nodeIds.has(target) && !BUILTIN_ROOT_IDS.has(target)) {
        issues.push({
          severity: "error",
          code: "OPCUA_DANGLING_REF",
          nodeId: n.nodeId,
          message: `Node '${n.nodeId}' reference (${r.referenceType}) points to unknown NodeId '${target}'.`,
        });
      }
    }
    if (n.nodeClass === "UAObject" || n.nodeClass === "UAVariable") {
      const hasTypeDef = n.references.some(
        (r) => r.referenceType === "HasTypeDefinition" || r.referenceType === "i=40",
      );
      if (!hasTypeDef) {
        issues.push({
          severity: "warning",
          code: "OPCUA_MISSING_TYPEDEF",
          nodeId: n.nodeId,
          message: `${n.nodeClass} '${n.nodeId}' lacks a HasTypeDefinition reference.`,
        });
      }
    }
  }

  return { valid: !issues.some((i) => i.severity === "error"), issues };
}

function opcUaTypeToUnsType(dataType?: string): TagDataType {
  if (!dataType) return "REAL";
  const d = dataType.toLowerCase();
  if (d === "i=1" || d.includes("bool")) return "BOOL";
  if (d === "i=4" || d === "i=6" || d.includes("int")) return "INT";
  if (d === "i=12" || d.includes("string")) return "STRING";
  return "REAL";
}

function unsTypeToOpcUaType(dt: TagDataType): string {
  switch (dt) {
    case "BOOL":
      return "Boolean";
    case "INT":
      return "Int32";
    case "STRING":
      return "String";
    default:
      return "Double";
  }
}

export function nodesetToUnsTags(
  nodeset: OpcUaNodeSet,
  defaults?: { balancingAuthority?: string; substation?: string; voltageKv?: number },
): ElectricTagDef[] {
  const paths = resolveBrowsePaths(nodeset);
  const tags: ElectricTagDef[] = [];

  for (const n of nodeset.nodes) {
    if (n.nodeClass !== "UAVariable") continue;
    const browsePath = paths[n.nodeId] ?? `/${n.browseName}`;
    const segs = browsePath.split("/").filter(Boolean);
    const ba = defaults?.balancingAuthority ?? segs[0] ?? "PLANT";
    const sub = defaults?.substation ?? segs[1] ?? "AREA";
    const bay = segs[2] ?? "UNIT";
    const ied = segs[3] ?? "PLC";
    const doName = segs[segs.length - 1] ?? n.displayName;
    const cleanTopic = `uns/${ba}/${sub}/${bay}/${ied}/${doName}`;

    tags.push({
      tagId: n.nodeId,
      topic: cleanTopic,
      address: {
        balancingAuthority: ba,
        substation: sub,
        voltageKv: defaults?.voltageKv ?? 0.48,
        bay,
        ied,
        lnClass: "GGIO",
        doName,
      },
      dataType: opcUaTypeToUnsType(n.dataType),
      unit: "",
      ...(n.description ? { description: n.description } : {}),
      controllable: n.accessLevel !== undefined ? (n.accessLevel & 2) !== 0 : false,
      opcUaNodeId: n.nodeId,
    });
  }
  return tags;
}

export function unsTagsToNodeset(tags: readonly ElectricTagDef[], namespaceUri = "urn:modelscript:uns"): OpcUaNodeSet {
  const aliases: Record<string, string> = {
    Boolean: "i=1",
    Int32: "i=6",
    Double: "i=11",
    String: "i=12",
    Organizes: "i=35",
    HasTypeDefinition: "i=40",
    HasComponent: "i=47",
  };

  const nodes: OpcUaNode[] = [];
  const folderIds = new Map<string, string>();

  const ensureFolder = (key: string, name: string, parentId: string): string => {
    const existing = folderIds.get(key);
    if (existing) return existing;
    const nodeId = `ns=1;s=${key}`;
    folderIds.set(key, nodeId);
    nodes.push({
      nodeClass: "UAObject",
      nodeId,
      browseName: `1:${name}`,
      displayName: name,
      parentNodeId: parentId,
      references: [
        { referenceType: "HasTypeDefinition", isForward: true, targetNodeId: "i=61" },
        { referenceType: parentId === "i=85" ? "Organizes" : "HasComponent", isForward: false, targetNodeId: parentId },
      ],
    });
    return nodeId;
  };

  for (const tag of tags) {
    const baId = ensureFolder(tag.address.balancingAuthority, tag.address.balancingAuthority, "i=85");
    const subId = ensureFolder(
      `${tag.address.balancingAuthority}/${tag.address.substation}`,
      tag.address.substation,
      baId,
    );
    const nodeId = tag.opcUaNodeId ?? `ns=1;s=${tag.tagId}`;
    nodes.push({
      nodeClass: "UAVariable",
      nodeId,
      browseName: `1:${tag.address.doName}`,
      displayName: tag.address.doName,
      ...(tag.description ? { description: tag.description } : {}),
      parentNodeId: subId,
      dataType: unsTypeToOpcUaType(tag.dataType),
      valueRank: -1,
      accessLevel: tag.controllable ? 3 : 1,
      references: [
        { referenceType: "HasTypeDefinition", isForward: true, targetNodeId: "i=63" },
        { referenceType: "HasComponent", isForward: false, targetNodeId: subId },
      ],
    });
  }

  return { namespaceUris: [namespaceUri], aliases, nodes };
}
