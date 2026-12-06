// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Bidirectional IFC4/4X3 SPF <-> IFC5 (OpenUSD ASCII `.usda`) Compiler.
 *
 * Implements buildingSMART IFC5 Entity-Component-System (ECS) serialization
 * (`exportIfcToIfc5Usd`) and a deterministic zero-regex-backtracking `.usda`
 * parser (`importIfc5UsdToIfc4Spf`) that reconstructs a lint-clean ISO 10303-21
 * IFC4 SPF file with preserved GlobalIds, spatial hierarchy, property/quantity
 * sets, and `IFCTRIANGULATEDFACESET` + `IFCCARTESIANPOINTLIST3D` geometry.
 */

import { extractParamNumber, extractParamString, validateIfcGuid } from "../ifc-utils.js";
import type {
  IfcDocumentIndex,
  IfcEntityRecord,
  IfcPropertySet,
  IfcQuantitySet,
  IfcSerializedMesh,
  IfcSpatialNode,
} from "../types.js";
import { generateIfcGuid } from "../writeback.js";

/** Options controlling IFC -> IFC5 OpenUSD `.usda` export. */
export interface Ifc5UsdExportOptions {
  /** Stage up-axis metadata and coordinate convention (`"Z"` default, or `"Y"`). */
  upAxis?: "Z" | "Y" | undefined;
  /** Whether `IfcSpace` spatial nodes (and optional space meshes) are exported. Defaults to `true`. */
  includeSpaces?: boolean | undefined;
}

// ---------------------------------------------------------------------------
// Formatting & Sanitization Helpers (Zero Regexes)
// ---------------------------------------------------------------------------

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isUsdIdentChar(code: number): boolean {
  return isAsciiLetter(code) || isAsciiDigit(code) || code === 95; /* _ */
}

function sanitizeUsdIdent(raw: string, fallback: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw.charCodeAt(i);
    out += isUsdIdentChar(ch) ? raw[i]! : "_";
  }
  if (out.length === 0) return fallback;
  if (isAsciiDigit(out.charCodeAt(0))) {
    return `${fallback}_${out}`;
  }
  return out;
}

function allocateSiblingPrimName(
  rawName: string,
  fallbackPrefix: string,
  entityId: number,
  usedNames: Set<string>,
): string {
  const base = sanitizeUsdIdent(rawName, fallbackPrefix);
  if (!usedNames.has(base)) {
    usedNames.add(base);
    return base;
  }
  const withId = `${base}_${entityId}`;
  if (!usedNames.has(withId)) {
    usedNames.add(withId);
    return withId;
  }
  let suffix = 2;
  while (usedNames.has(`${withId}_${suffix}`)) {
    suffix++;
  }
  const unique = `${withId}_${suffix}`;
  usedNames.add(unique);
  return unique;
}

function escapeUsdString(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const ch = value.charCodeAt(i);
    if (ch === 92 /* \ */) {
      out += "\\\\";
    } else if (ch === 34 /* " */) {
      out += '\\"';
    } else if (ch === 10 /* \n */) {
      out += "\\n";
    } else if (ch === 13 /* \r */) {
      out += "\\r";
    } else if (ch === 9 /* \t */) {
      out += "\\t";
    } else {
      out += value[i]!;
    }
  }
  return out;
}

function formatUsdFloat(value: number): string {
  if (!Number.isFinite(value)) return "0";
  const clean = Math.abs(value) < 1e-12 ? 0 : value;
  const rounded = Math.abs(clean) >= 1e-9 && Math.abs(clean) < 1e12 ? Number(clean.toFixed(6)) : clean;
  return String(rounded);
}

function formatUsdVec3(x: number, y: number, z: number): string {
  return `(${formatUsdFloat(x)}, ${formatUsdFloat(y)}, ${formatUsdFloat(z)})`;
}

function transformPointForExport(x: number, y: number, z: number, upAxis: "Z" | "Y"): [number, number, number] {
  if (upAxis === "Y") {
    return [x, z, -y];
  }
  return [x, y, z];
}

function transformPointForImport(
  x: number,
  y: number,
  z: number,
  upAxis: "Z" | "Y",
  metersPerUnit: number,
): [number, number, number] {
  const sx = x * metersPerUnit;
  const sy = y * metersPerUnit;
  const sz = z * metersPerUnit;
  if (upAxis === "Y") {
    return [sx, -sz, sy];
  }
  return [sx, sy, sz];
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
  if (!str.includes(".")) {
    str += ".0";
  }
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
      // Skip CR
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

// ---------------------------------------------------------------------------
// IFC4 SPF -> IFC5 OpenUSD (.usda) Exporter
// ---------------------------------------------------------------------------

const NON_PHYSICAL_SKIP_SET = new Set<string>(["IFCOPENINGELEMENT", "IFCDISTRIBUTIONPORT", "IFCPORT"]);

function emitPsetAndQtoAttributes(
  lines: string[],
  indent: string,
  psets: readonly IfcPropertySet[],
  qtos: readonly IfcQuantitySet[],
): void {
  const seenAttr = new Set<string>();

  for (const pset of psets) {
    const psetSeg = sanitizeUsdIdent(pset.name, "Pset");
    for (const prop of Object.values(pset.properties)) {
      if (prop.value === null || prop.value === undefined) continue;
      const propSeg = sanitizeUsdIdent(prop.name, "Prop");
      const attrName = `ifc:pset:${psetSeg}:${propSeg}`;
      if (seenAttr.has(attrName)) continue;
      seenAttr.add(attrName);

      if (typeof prop.value === "boolean") {
        lines.push(`${indent}custom bool ${attrName} = ${prop.value ? "true" : "false"}`);
      } else if (typeof prop.value === "number") {
        const usdType = prop.valueType === "IFCINTEGER" ? "int" : "double";
        const formatted = usdType === "int" ? String(Math.round(prop.value)) : formatUsdFloat(prop.value);
        lines.push(`${indent}custom ${usdType} ${attrName} = ${formatted}`);
      } else {
        lines.push(`${indent}custom string ${attrName} = "${escapeUsdString(String(prop.value))}"`);
      }
    }
  }

  for (const qto of qtos) {
    const qtoSeg = sanitizeUsdIdent(qto.name, "Qto");
    for (const qty of Object.values(qto.quantities)) {
      const qtySeg = sanitizeUsdIdent(qty.name, "Qty");
      const attrName = `ifc:qto:${qtoSeg}:${qtySeg}`;
      if (seenAttr.has(attrName)) continue;
      seenAttr.add(attrName);
      lines.push(`${indent}custom double ${attrName} = ${formatUsdFloat(qty.value)}`);
    }
  }
}

function emitEntityCommonAttributes(
  lines: string[],
  indent: string,
  ifcType: string,
  globalId: string | undefined,
  name: string,
  ent: IfcEntityRecord | undefined,
  index: IfcDocumentIndex,
  entityId: number,
  extra?: {
    longName?: string | undefined;
    elevationM?: number | undefined;
    spaceBoundaryGuids?: readonly string[] | undefined;
  },
): void {
  lines.push(`${indent}custom string ifc:class = "${escapeUsdString(ifcType.toUpperCase())}"`);
  if (globalId) {
    lines.push(`${indent}custom string ifc:globalId = "${escapeUsdString(globalId)}"`);
  }
  lines.push(`${indent}custom string ifc:name = "${escapeUsdString(name)}"`);

  if (extra?.longName) {
    lines.push(`${indent}custom string ifc:longName = "${escapeUsdString(extra.longName)}"`);
  }
  if (extra?.elevationM !== undefined && Number.isFinite(extra.elevationM)) {
    lines.push(`${indent}custom double ifc:storeyElevation = ${formatUsdFloat(extra.elevationM)}`);
  }

  if (ent) {
    const upper = ent.type.toUpperCase();
    const objType = extractParamString(ent.args[4]);
    if (objType) {
      lines.push(`${indent}custom string ifc:objectType = "${escapeUsdString(objType)}"`);
    }
    if (
      upper !== "IFCPROJECT" &&
      upper !== "IFCSITE" &&
      upper !== "IFCBUILDING" &&
      upper !== "IFCBUILDINGSTOREY" &&
      upper !== "IFCSPACE"
    ) {
      const tag = extractParamString(ent.args[7]);
      if (tag) {
        lines.push(`${indent}custom string ifc:tag = "${escapeUsdString(tag)}"`);
      }
      if (
        upper === "IFCDOOR" ||
        upper === "IFCWINDOW" ||
        upper === "IFCDOORSTANDARDCASE" ||
        upper === "IFCWINDOWSTANDARDCASE"
      ) {
        const h = extractParamNumber(ent.args[8]);
        const w = extractParamNumber(ent.args[9]);
        const predefArg = ent.args[10];
        const predef = predefArg && predefArg.kind === "enum" ? predefArg.value : undefined;
        if (h !== undefined && h > 0) {
          lines.push(`${indent}custom double ifc:overallHeight = ${formatUsdFloat(h)}`);
        }
        if (w !== undefined && w > 0) {
          lines.push(`${indent}custom double ifc:overallWidth = ${formatUsdFloat(w)}`);
        }
        if (predef) {
          lines.push(`${indent}custom string ifc:predefinedType = "${escapeUsdString(predef)}"`);
        }
      } else {
        const predefArg = ent.args[8];
        const predef = predefArg && predefArg.kind === "enum" ? predefArg.value : undefined;
        if (predef) {
          lines.push(`${indent}custom string ifc:predefinedType = "${escapeUsdString(predef)}"`);
        }
      }
    }
  }

  const materials = index.materialsByElementId.get(entityId);
  if (materials && materials.length > 0) {
    const items = materials.map((m) => `"${escapeUsdString(m)}"`).join(", ");
    lines.push(`${indent}custom string[] ifc:materials = [${items}]`);
  }

  if (extra?.spaceBoundaryGuids && extra.spaceBoundaryGuids.length > 0) {
    const items = extra.spaceBoundaryGuids.map((g) => `"${escapeUsdString(g)}"`).join(", ");
    lines.push(`${indent}custom string[] ifc:spaceBoundaryElementGuids = [${items}]`);
  }

  const psets = index.propertySetsByElementId.get(entityId) ?? [];
  const qtos = index.quantitiesByElementId.get(entityId) ?? [];
  emitPsetAndQtoAttributes(lines, indent, psets, qtos);
}

function emitMeshPrim(lines: string[], indent: string, mesh: IfcSerializedMesh, upAxis: "Z" | "Y"): void {
  const innerIndent = `${indent}    `;
  lines.push(`${indent}def Mesh "Body"`);
  lines.push(`${indent}{`);

  const vertexCount = Math.floor(mesh.vertices.length / 3);
  const points: string[] = [];
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  for (let i = 0; i < vertexCount; i++) {
    const [tx, ty, tz] = transformPointForExport(
      mesh.vertices[i * 3]!,
      mesh.vertices[i * 3 + 1]!,
      mesh.vertices[i * 3 + 2]!,
      upAxis,
    );
    if (tx < minX) minX = tx;
    if (ty < minY) minY = ty;
    if (tz < minZ) minZ = tz;
    if (tx > maxX) maxX = tx;
    if (ty > maxY) maxY = ty;
    if (tz > maxZ) maxZ = tz;
    points.push(formatUsdVec3(tx, ty, tz));
  }

  if (vertexCount > 0) {
    lines.push(
      `${innerIndent}float3[] extent = [${formatUsdVec3(minX, minY, minZ)}, ${formatUsdVec3(maxX, maxY, maxZ)}]`,
    );
  }

  const triCount = Math.floor(mesh.indices.length / 3);
  const counts: string[] = [];
  for (let i = 0; i < triCount; i++) counts.push("3");

  const indices: string[] = [];
  for (let i = 0; i < triCount * 3; i++) {
    indices.push(String(mesh.indices[i]!));
  }

  lines.push(`${innerIndent}int[] faceVertexCounts = [${counts.join(", ")}]`);
  lines.push(`${innerIndent}int[] faceVertexIndices = [${indices.join(", ")}]`);

  if (mesh.normals.length === mesh.vertices.length && vertexCount > 0) {
    const normals: string[] = [];
    for (let i = 0; i < vertexCount; i++) {
      const [nx, ny, nz] = transformPointForExport(
        mesh.normals[i * 3]!,
        mesh.normals[i * 3 + 1]!,
        mesh.normals[i * 3 + 2]!,
        upAxis,
      );
      normals.push(formatUsdVec3(nx, ny, nz));
    }
    lines.push(`${innerIndent}normal3f[] normals = [${normals.join(", ")}] (`);
    lines.push(`${innerIndent}    interpolation = "vertex"`);
    lines.push(`${innerIndent})`);
  }

  lines.push(`${innerIndent}point3f[] points = [${points.join(", ")}]`);
  lines.push(
    `${innerIndent}color3f[] primvars:displayColor = [${formatUsdVec3(mesh.color[0], mesh.color[1], mesh.color[2])}]`,
  );
  lines.push(`${innerIndent}uniform token subdivisionScheme = "none"`);
  lines.push(`${indent}}`);
}

/**
 * Exports an indexed IFC document (`IfcDocumentIndex`) and its compiled 3D meshes
 * (`IfcSerializedMesh[]`) into an ASCII OpenUSD (`.usda`) file following buildingSMART
 * IFC5 ECS conventions.
 */
export function exportIfcToIfc5Usd(
  index: IfcDocumentIndex,
  meshes: readonly IfcSerializedMesh[],
  options: Ifc5UsdExportOptions = {},
): string {
  const upAxis: "Z" | "Y" = options.upAxis === "Y" ? "Y" : "Z";
  const includeSpaces = options.includeSpaces !== false;

  const meshById = new Map<number, IfcSerializedMesh>();
  const meshesByStoreyId = new Map<number, IfcSerializedMesh[]>();
  for (const m of meshes) {
    if (!includeSpaces && m.ifcType.toUpperCase() === "IFCSPACE") continue;
    meshById.set(m.id, m);
    if (m.storeyId !== undefined) {
      let arr = meshesByStoreyId.get(m.storeyId);
      if (!arr) {
        arr = [];
        meshesByStoreyId.set(m.storeyId, arr);
      }
      arr.push(m);
    }
  }

  const spaceBoundaryGuidsBySpaceId = new Map<number, string[]>();
  for (const sb of index.spaceBoundaries) {
    if (sb.relatedElementId === undefined) continue;
    const relEnt = index.entitiesById.get(sb.relatedElementId);
    const relGuid = relEnt ? extractParamString(relEnt.args[0]) : undefined;
    if (!relGuid) continue;
    let list = spaceBoundaryGuidsBySpaceId.get(sb.spaceId);
    if (!list) {
      list = [];
      spaceBoundaryGuidsBySpaceId.set(sb.spaceId, list);
    }
    if (!list.includes(relGuid)) list.push(relGuid);
  }

  const emittedElements = new Set<number>();
  const bodyLines: string[] = [];

  const emitElementXform = (elemId: number, indent: string, usedSiblingNames: Set<string>): void => {
    if (emittedElements.has(elemId)) return;
    const ent = index.entitiesById.get(elemId);
    const mesh = meshById.get(elemId);
    const ifcType = (ent?.type ?? mesh?.ifcType ?? "IFCBUILDINGELEMENTPROXY").toUpperCase();
    if (NON_PHYSICAL_SKIP_SET.has(ifcType)) return;
    if (ifcType === "IFCSPACE" && !includeSpaces) return;
    if (!ent && !mesh) return;

    emittedElements.add(elemId);
    const globalId = (ent ? extractParamString(ent.args[0]) : undefined) ?? mesh?.globalId;
    const rawName = (ent ? extractParamString(ent.args[2]) : undefined) ?? mesh?.name ?? `${ifcType}_${elemId}`;
    const primName = allocateSiblingPrimName(rawName, ifcType, elemId, usedSiblingNames);
    const innerIndent = `${indent}    `;

    bodyLines.push(`${indent}def Xform "${primName}" (`);
    bodyLines.push(`${innerIndent}kind = "component"`);
    bodyLines.push(`${indent})`);
    bodyLines.push(`${indent}{`);

    emitEntityCommonAttributes(bodyLines, innerIndent, ifcType, globalId, rawName, ent, index, elemId);

    if (mesh && mesh.vertices.length > 0 && mesh.indices.length > 0) {
      emitMeshPrim(bodyLines, innerIndent, mesh, upAxis);
    }

    bodyLines.push(`${indent}}`);
  };

  const emitSpatialNode = (
    node: IfcSpatialNode,
    indent: string,
    usedSiblingNames: Set<string>,
    isRoot: boolean,
  ): void => {
    const upperType = node.ifcType.toUpperCase();
    if (upperType === "IFCSPACE" && !includeSpaces) return;

    const ent = index.entitiesById.get(node.id);
    const primName = allocateSiblingPrimName(node.name, upperType, node.id, usedSiblingNames);
    const innerIndent = `${indent}    `;
    const childUsedNames = new Set<string>();

    bodyLines.push(`${indent}def Xform "${primName}" (`);
    bodyLines.push(`${innerIndent}kind = "${upperType === "IFCSPACE" ? "component" : "assembly"}"`);
    bodyLines.push(`${indent})`);
    bodyLines.push(`${indent}{`);

    emitEntityCommonAttributes(bodyLines, innerIndent, upperType, node.globalId, node.name, ent, index, node.id, {
      longName: node.longName,
      elevationM: upperType === "IFCBUILDINGSTOREY" ? node.elevationM : undefined,
      spaceBoundaryGuids: upperType === "IFCSPACE" ? spaceBoundaryGuidsBySpaceId.get(node.id) : undefined,
    });

    if (upperType === "IFCSPACE") {
      const spaceMesh = meshById.get(node.id);
      if (spaceMesh && spaceMesh.vertices.length > 0 && spaceMesh.indices.length > 0) {
        emitMeshPrim(bodyLines, innerIndent, spaceMesh, upAxis);
      }
      emittedElements.add(node.id);
    }

    for (const child of node.children) {
      emitSpatialNode(child, innerIndent, childUsedNames, false);
    }

    // Emit contained physical elements (from spatial index + mesh storey mapping)
    const elemIds: number[] = [];
    const seenLocal = new Set<number>();
    for (const cid of node.containedElementIds) {
      if (!seenLocal.has(cid)) {
        seenLocal.add(cid);
        elemIds.push(cid);
      }
    }
    for (const m of meshesByStoreyId.get(node.id) ?? []) {
      if (m.ifcType.toUpperCase() !== "IFCSPACE" && !seenLocal.has(m.id)) {
        seenLocal.add(m.id);
        elemIds.push(m.id);
      }
    }

    for (const eid of elemIds) {
      emitElementXform(eid, innerIndent, childUsedNames);
    }

    if (isRoot) {
      // Attach any remaining uncontained meshes directly under the root if no storey captured them
      for (const m of meshes) {
        if (!emittedElements.has(m.id)) {
          emitElementXform(m.id, innerIndent, childUsedNames);
        }
      }
    }

    bodyLines.push(`${indent}}`);
  };

  const rootUsedNames = new Set<string>();
  let defaultPrimName = "IfcProject";

  if (index.spatialTree.length > 0) {
    for (let i = 0; i < index.spatialTree.length; i++) {
      const rootNode = index.spatialTree[i]!;
      const startLineIdx = bodyLines.length;
      emitSpatialNode(rootNode, "", rootUsedNames, i === 0);
      if (i === 0 && bodyLines.length > startLineIdx) {
        const firstLine = bodyLines[startLineIdx]!;
        const q1 = firstLine.indexOf('"');
        const q2 = q1 !== -1 ? firstLine.indexOf('"', q1 + 1) : -1;
        if (q1 !== -1 && q2 !== -1) {
          defaultPrimName = firstLine.slice(q1 + 1, q2);
        }
      }
    }
  } else {
    defaultPrimName = "IfcProject";
    const usedChild = new Set<string>();
    bodyLines.push(`def Xform "${defaultPrimName}" (`);
    bodyLines.push(`    kind = "assembly"`);
    bodyLines.push(`)`);
    bodyLines.push(`{`);
    bodyLines.push(`    custom string ifc:class = "IFCPROJECT"`);
    bodyLines.push(`    custom string ifc:globalId = "${generateIfcGuid()}"`);
    bodyLines.push(`    custom string ifc:name = "IfcProject"`);
    for (const m of meshes) {
      emitElementXform(m.id, "    ", usedChild);
    }
    bodyLines.push(`}`);
  }

  const headerLines = [
    "#usda 1.0",
    "(",
    `    defaultPrim = "${escapeUsdString(defaultPrimName)}"`,
    "    metersPerUnit = 1.0",
    `    upAxis = "${upAxis}"`,
    ")",
    "",
  ];

  return [...headerLines, ...bodyLines, ""].join("\n");
}

// ---------------------------------------------------------------------------
// Zero-Regex-Backtracking OpenUSD (.usda) Lexer & Parser
// ---------------------------------------------------------------------------

type UsdTokenKind =
  | "ident"
  | "string"
  | "number"
  | "path"
  | "lparen"
  | "rparen"
  | "lbrace"
  | "rbrace"
  | "lbracket"
  | "rbracket"
  | "eq"
  | "comma"
  | "semi";

interface UsdToken {
  kind: UsdTokenKind;
  text: string;
  isInt?: boolean;
}

type UsdValue =
  | { kind: "string"; value: string }
  | { kind: "number"; value: number; isInt: boolean }
  | { kind: "bool"; value: boolean }
  | { kind: "tuple"; items: UsdValue[] }
  | { kind: "array"; items: UsdValue[] }
  | { kind: "path"; value: string }
  | { kind: "ident"; value: string };

interface UsdAttribute {
  typeName: string;
  name: string;
  value?: UsdValue;
}

interface UsdPrimNode {
  specifier: string;
  typeName: string;
  name: string;
  attributes: Map<string, UsdAttribute>;
  children: UsdPrimNode[];
}

function isUsdWordStart(code: number): boolean {
  return isAsciiLetter(code) || code === 95; /* _ */
}

function isUsdWordCont(code: number): boolean {
  return isAsciiLetter(code) || isAsciiDigit(code) || code === 95 /* _ */ || code === 58; /* : */
}

function readEscapedString(
  src: string,
  start: number,
  quoteChar: number,
  triple: boolean,
): { value: string; next: number } {
  const len = src.length;
  let i = start;
  let out = "";

  while (i < len) {
    const ch = src.charCodeAt(i);
    if (triple) {
      if (
        ch === quoteChar &&
        i + 2 < len &&
        src.charCodeAt(i + 1) === quoteChar &&
        src.charCodeAt(i + 2) === quoteChar
      ) {
        return { value: out, next: i + 3 };
      }
      if (ch === 92 /* \ */ && i + 1 < len) {
        const esc = src.charCodeAt(i + 1);
        out += decodeEscapeChar(esc);
        i += 2;
        continue;
      }
      out += src[i]!;
      i++;
    } else {
      if (ch === quoteChar) {
        return { value: out, next: i + 1 };
      }
      if (ch === 92 /* \ */ && i + 1 < len) {
        const esc = src.charCodeAt(i + 1);
        out += decodeEscapeChar(esc);
        i += 2;
        continue;
      }
      out += src[i]!;
      i++;
    }
  }
  return { value: out, next: len };
}

function decodeEscapeChar(code: number): string {
  if (code === 110 /* n */) return "\n";
  if (code === 114 /* r */) return "\r";
  if (code === 116 /* t */) return "\t";
  if (code === 34 /* " */) return '"';
  if (code === 39 /* ' */) return "'";
  if (code === 92 /* \ */) return "\\";
  return String.fromCharCode(code);
}

function tokenizeUsda(src: string): UsdToken[] {
  const tokens: UsdToken[] = [];
  const len = src.length;
  let i = 0;

  while (i < len) {
    const ch = src.charCodeAt(i);

    // Whitespace
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13) {
      i++;
      continue;
    }

    // Line comment #...
    if (ch === 35 /* # */) {
      while (i < len && src.charCodeAt(i) !== 10) i++;
      continue;
    }

    // C-style comment /* ... */ or // ...
    if (ch === 47 /* / */ && i + 1 < len) {
      const next = src.charCodeAt(i + 1);
      if (next === 42 /* * */) {
        const end = src.indexOf("*/", i + 2);
        i = end === -1 ? len : end + 2;
        continue;
      }
      if (next === 47 /* / */) {
        while (i < len && src.charCodeAt(i) !== 10) i++;
        continue;
      }
    }

    // Single-char punctuation
    if (ch === 40) {
      tokens.push({ kind: "lparen", text: "(" });
      i++;
      continue;
    }
    if (ch === 41) {
      tokens.push({ kind: "rparen", text: ")" });
      i++;
      continue;
    }
    if (ch === 123) {
      tokens.push({ kind: "lbrace", text: "{" });
      i++;
      continue;
    }
    if (ch === 125) {
      tokens.push({ kind: "rbrace", text: "}" });
      i++;
      continue;
    }
    if (ch === 91) {
      tokens.push({ kind: "lbracket", text: "[" });
      i++;
      continue;
    }
    if (ch === 93) {
      tokens.push({ kind: "rbracket", text: "]" });
      i++;
      continue;
    }
    if (ch === 61) {
      tokens.push({ kind: "eq", text: "=" });
      i++;
      continue;
    }
    if (ch === 44) {
      tokens.push({ kind: "comma", text: "," });
      i++;
      continue;
    }
    if (ch === 59) {
      tokens.push({ kind: "semi", text: ";" });
      i++;
      continue;
    }

    // String literals "..." or '...' or """...""" or '''...'''
    if (ch === 34 /* " */ || ch === 39 /* ' */) {
      const isTriple = i + 2 < len && src.charCodeAt(i + 1) === ch && src.charCodeAt(i + 2) === ch;
      const res = readEscapedString(src, i + (isTriple ? 3 : 1), ch, isTriple);
      tokens.push({ kind: "string", text: res.value });
      i = res.next;
      continue;
    }

    // Asset paths @...@ or @@...@@
    if (ch === 64 /* @ */) {
      const isDouble = i + 1 < len && src.charCodeAt(i + 1) === 64;
      const start = i + (isDouble ? 2 : 1);
      let j = start;
      while (j < len) {
        if (src.charCodeAt(j) === 64) {
          if (isDouble) {
            if (j + 1 < len && src.charCodeAt(j + 1) === 64) break;
          } else {
            break;
          }
        }
        j++;
      }
      tokens.push({ kind: "path", text: src.slice(start, j) });
      i = j < len ? j + (isDouble ? 2 : 1) : len;
      continue;
    }

    // Prim path </Foo/Bar>
    if (ch === 60 /* < */) {
      const close = src.indexOf(">", i + 1);
      if (close !== -1) {
        tokens.push({ kind: "path", text: src.slice(i + 1, close) });
        i = close + 1;
        continue;
      }
    }

    // Numbers (including leading +/- or leading .)
    const nextChar = i + 1 < len ? src.charCodeAt(i + 1) : 0;
    const startsNumber =
      isAsciiDigit(ch) ||
      ((ch === 45 /* - */ || ch === 43) /* + */ && (isAsciiDigit(nextChar) || nextChar === 46)) /* . */ ||
      (ch === 46 /* . */ && isAsciiDigit(nextChar));

    if (startsNumber) {
      const start = i;
      let isInt = true;
      if (ch === 45 || ch === 43) i++;
      while (i < len && isAsciiDigit(src.charCodeAt(i))) i++;
      if (i < len && src.charCodeAt(i) === 46 /* . */) {
        isInt = false;
        i++;
        while (i < len && isAsciiDigit(src.charCodeAt(i))) i++;
      }
      if (i < len && (src.charCodeAt(i) === 101 /* e */ || src.charCodeAt(i) === 69) /* E */) {
        isInt = false;
        i++;
        if (i < len && (src.charCodeAt(i) === 45 || src.charCodeAt(i) === 43)) i++;
        while (i < len && isAsciiDigit(src.charCodeAt(i))) i++;
      }
      tokens.push({ kind: "number", text: src.slice(start, i), isInt });
      continue;
    }

    // Identifiers and types (including `point3f[]` and `ifc:pset:Foo:Bar`)
    if (isUsdWordStart(ch)) {
      const start = i;
      i++;
      while (i < len && isUsdWordCont(src.charCodeAt(i))) i++;
      // Optional [] array suffix directly attached to a type name
      if (i + 1 < len && src.charCodeAt(i) === 91 /* [ */ && src.charCodeAt(i + 1) === 93 /* ] */) {
        i += 2;
      }
      tokens.push({ kind: "ident", text: src.slice(start, i) });
      continue;
    }

    // Unknown char: skip cleanly
    i++;
  }

  return tokens;
}

class UsdaParser {
  private pos = 0;

  constructor(private readonly tokens: readonly UsdToken[]) {}

  private peek(offset = 0): UsdToken | undefined {
    return this.tokens[this.pos + offset];
  }

  private next(): UsdToken | undefined {
    const tok = this.tokens[this.pos];
    if (tok) this.pos++;
    return tok;
  }

  private skipOptionalMetadataParens(): Map<string, UsdValue> {
    const meta = new Map<string, UsdValue>();
    if (this.peek()?.kind !== "lparen") return meta;
    this.next(); // consume '('
    while (this.pos < this.tokens.length) {
      const cur = this.peek();
      if (!cur) break;
      if (cur.kind === "rparen") {
        this.next();
        break;
      }
      if (cur.kind === "semi" || cur.kind === "comma") {
        this.next();
        continue;
      }
      // Handle `customData = { ... }` or `key = value` or `prepend apiSchemas = [...]`
      if (cur.kind === "ident") {
        const keyTok = this.next()!;
        let key = keyTok.text;
        if (
          (key === "prepend" || key === "append" || key === "delete" || key === "add") &&
          this.peek()?.kind === "ident"
        ) {
          key = this.next()!.text;
        }
        if (this.peek()?.kind === "eq") {
          this.next();
          if (this.peek()?.kind === "lbrace") {
            this.skipBalanced("lbrace", "rbrace");
          } else {
            const val = this.parseValue();
            meta.set(key, val);
          }
          continue;
        }
        if (this.peek()?.kind === "lparen") {
          this.skipBalanced("lparen", "rparen");
          continue;
        }
      } else if (cur.kind === "string") {
        // Standalone doc string in metadata
        this.next();
      } else {
        this.next();
      }
    }
    return meta;
  }

  private skipBalanced(openKind: UsdTokenKind, closeKind: UsdTokenKind): void {
    if (this.peek()?.kind !== openKind) return;
    this.next();
    let depth = 1;
    while (this.pos < this.tokens.length && depth > 0) {
      const t = this.next()!;
      if (t.kind === openKind) depth++;
      else if (t.kind === closeKind) depth--;
    }
  }

  private parseValue(): UsdValue {
    const tok = this.peek();
    if (!tok) return { kind: "string", value: "" };

    if (tok.kind === "string") {
      this.next();
      return { kind: "string", value: tok.text };
    }
    if (tok.kind === "number") {
      this.next();
      const num = Number(tok.text);
      return { kind: "number", value: Number.isFinite(num) ? num : 0, isInt: tok.isInt === true };
    }
    if (tok.kind === "path") {
      this.next();
      return { kind: "path", value: tok.text };
    }
    if (tok.kind === "ident") {
      this.next();
      if (tok.text === "true") return { kind: "bool", value: true };
      if (tok.text === "false") return { kind: "bool", value: false };
      return { kind: "ident", value: tok.text };
    }
    if (tok.kind === "lparen") {
      this.next();
      const items: UsdValue[] = [];
      while (this.pos < this.tokens.length) {
        const cur = this.peek();
        if (!cur) break;
        if (cur.kind === "rparen") {
          this.next();
          break;
        }
        if (cur.kind === "comma") {
          this.next();
          continue;
        }
        items.push(this.parseValue());
      }
      return { kind: "tuple", items };
    }
    if (tok.kind === "lbracket") {
      this.next();
      const items: UsdValue[] = [];
      while (this.pos < this.tokens.length) {
        const cur = this.peek();
        if (!cur) break;
        if (cur.kind === "rbracket") {
          this.next();
          break;
        }
        if (cur.kind === "comma") {
          this.next();
          continue;
        }
        items.push(this.parseValue());
      }
      return { kind: "array", items };
    }

    this.next();
    return { kind: "string", value: tok.text };
  }

  parseStage(): { stageMeta: Map<string, UsdValue>; roots: UsdPrimNode[] } {
    const stageMeta = this.skipOptionalMetadataParens();
    const roots: UsdPrimNode[] = [];
    while (this.pos < this.tokens.length) {
      const tok = this.peek();
      if (!tok) break;
      if (tok.kind === "semi") {
        this.next();
        continue;
      }
      if (tok.kind === "ident" && (tok.text === "def" || tok.text === "over" || tok.text === "class")) {
        roots.push(this.parsePrim());
      } else {
        this.next();
      }
    }
    return { stageMeta, roots };
  }

  private parsePrim(): UsdPrimNode {
    const specTok = this.next()!;
    let typeName = "";
    if (this.peek()?.kind === "ident") {
      typeName = this.next()!.text;
    }
    let name = "UnnamedPrim";
    if (this.peek()?.kind === "string") {
      name = this.next()!.text;
    }

    this.skipOptionalMetadataParens();

    const attributes = new Map<string, UsdAttribute>();
    const children: UsdPrimNode[] = [];

    if (this.peek()?.kind === "lbrace") {
      this.next(); // '{'
      while (this.pos < this.tokens.length) {
        const cur = this.peek();
        if (!cur) break;
        if (cur.kind === "rbrace") {
          this.next();
          break;
        }
        if (cur.kind === "semi") {
          this.next();
          continue;
        }

        // Nested prim
        if (cur.kind === "ident" && (cur.text === "def" || cur.text === "over" || cur.text === "class")) {
          children.push(this.parsePrim());
          continue;
        }

        // variantSet "foo" = { ... }
        if (cur.kind === "ident" && cur.text === "variantSet") {
          this.next();
          if (this.peek()?.kind === "string") this.next();
          if (this.peek()?.kind === "eq") this.next();
          if (this.peek()?.kind === "lbrace") this.skipBalanced("lbrace", "rbrace");
          continue;
        }

        // Attribute / relationship / metadata statement
        if (cur.kind === "ident") {
          this.parsePrimStatement(attributes);
          continue;
        }

        this.next();
      }
    }

    return {
      specifier: specTok.text,
      typeName,
      name,
      attributes,
      children,
    };
  }

  private parsePrimStatement(attributes: Map<string, UsdAttribute>): void {
    // Strip optional qualifiers: custom, uniform, prepend, append, delete, add
    while (this.peek()?.kind === "ident") {
      const t = this.peek()!.text;
      if (t === "custom" || t === "uniform" || t === "prepend" || t === "append" || t === "delete" || t === "add") {
        this.next();
      } else {
        break;
      }
    }

    const first = this.peek();
    if (!first || first.kind !== "ident") {
      this.next();
      return;
    }

    const firstText = this.next()!.text;

    // `rel <relName> = <path>` or `rel <relName>`
    if (firstText === "rel") {
      if (this.peek()?.kind === "ident") {
        const relName = this.next()!.text;
        let value: UsdValue | undefined;
        if (this.peek()?.kind === "eq") {
          this.next();
          value = this.parseValue();
        }
        this.skipOptionalMetadataParens();
        attributes.set(relName, { typeName: "rel", name: relName, ...(value ? { value } : {}) });
      }
      return;
    }

    // Two identifiers before '=' or metadata: `<typeName> <attrName>`
    if (this.peek()?.kind === "ident") {
      const attrName = this.next()!.text;
      let value: UsdValue | undefined;
      if (this.peek()?.kind === "eq") {
        this.next();
        value = this.parseValue();
      }
      this.skipOptionalMetadataParens();
      attributes.set(attrName, { typeName: firstText, name: attrName, ...(value ? { value } : {}) });
      return;
    }

    // Single identifier metadata statement: `<name> = <value>`
    if (this.peek()?.kind === "eq") {
      this.next();
      if (this.peek()?.kind === "lbrace") {
        this.skipBalanced("lbrace", "rbrace");
      } else {
        const value = this.parseValue();
        attributes.set(firstText, { typeName: "meta", name: firstText, value });
      }
      this.skipOptionalMetadataParens();
      return;
    }

    this.skipOptionalMetadataParens();
  }
}

// ---------------------------------------------------------------------------
// OpenUSD (.usda) -> IFC4 SPF Reconstructor
// ---------------------------------------------------------------------------

function valAsString(val: UsdValue | undefined): string | undefined {
  if (!val) return undefined;
  if (val.kind === "string" || val.kind === "ident" || val.kind === "path") return val.value;
  return undefined;
}

function valAsNumber(val: UsdValue | undefined): number | undefined {
  if (!val) return undefined;
  if (val.kind === "number") return val.value;
  return undefined;
}

function valAsBool(val: UsdValue | undefined): boolean | undefined {
  if (!val) return undefined;
  if (val.kind === "bool") return val.value;
  return undefined;
}

function valAsStringArray(val: UsdValue | undefined): string[] {
  if (!val || val.kind !== "array") return [];
  const out: string[] = [];
  for (const item of val.items) {
    const s = valAsString(item);
    if (s !== undefined) out.push(s);
  }
  return out;
}

function valAsVec3Array(val: UsdValue | undefined): Array<[number, number, number]> {
  if (!val || val.kind !== "array") return [];
  const out: Array<[number, number, number]> = [];
  for (const item of val.items) {
    if (item.kind === "tuple" && item.items.length >= 3) {
      const x = valAsNumber(item.items[0]);
      const y = valAsNumber(item.items[1]);
      const z = valAsNumber(item.items[2]);
      if (x !== undefined && y !== undefined && z !== undefined) {
        out.push([x, y, z]);
      }
    }
  }
  return out;
}

function valAsIntArray(val: UsdValue | undefined): number[] {
  if (!val || val.kind !== "array") return [];
  const out: number[] = [];
  for (const item of val.items) {
    const n = valAsNumber(item);
    if (n !== undefined) out.push(Math.round(n));
  }
  return out;
}

interface ExtractedMeshData {
  points: Array<[number, number, number]>;
  triangles: Array<[number, number, number]>;
  color?: [number, number, number];
}

function extractMeshFromPrims(
  meshPrims: readonly UsdPrimNode[],
  upAxis: "Z" | "Y",
  metersPerUnit: number,
): ExtractedMeshData | null {
  const points: Array<[number, number, number]> = [];
  const triangles: Array<[number, number, number]> = [];
  let color: [number, number, number] | undefined;

  for (const mp of meshPrims) {
    const rawPts = valAsVec3Array(mp.attributes.get("points")?.value);
    const counts = valAsIntArray(mp.attributes.get("faceVertexCounts")?.value);
    const rawIndices = valAsIntArray(mp.attributes.get("faceVertexIndices")?.value);
    if (rawPts.length === 0 || rawIndices.length === 0) continue;

    if (!color) {
      const colors = valAsVec3Array(mp.attributes.get("primvars:displayColor")?.value);
      if (colors.length > 0) color = colors[0];
    }

    const baseOffset = points.length;
    for (const [px, py, pz] of rawPts) {
      points.push(transformPointForImport(px, py, pz, upAxis, metersPerUnit));
    }

    if (counts.length > 0) {
      let cursor = 0;
      for (const count of counts) {
        if (cursor + count > rawIndices.length) break;
        if (count >= 3) {
          const i0 = rawIndices[cursor]!;
          for (let k = 1; k + 1 < count; k++) {
            const i1 = rawIndices[cursor + k]!;
            const i2 = rawIndices[cursor + k + 1]!;
            if (i0 >= 0 && i0 < rawPts.length && i1 >= 0 && i1 < rawPts.length && i2 >= 0 && i2 < rawPts.length) {
              triangles.push([baseOffset + i0, baseOffset + i1, baseOffset + i2]);
            }
          }
        }
        cursor += count;
      }
    } else {
      for (let i = 0; i + 2 < rawIndices.length; i += 3) {
        const i0 = rawIndices[i]!;
        const i1 = rawIndices[i + 1]!;
        const i2 = rawIndices[i + 2]!;
        if (i0 >= 0 && i0 < rawPts.length && i1 >= 0 && i1 < rawPts.length && i2 >= 0 && i2 < rawPts.length) {
          triangles.push([baseOffset + i0, baseOffset + i1, baseOffset + i2]);
        }
      }
    }
  }

  if (points.length === 0 || triangles.length === 0) return null;
  return { points, triangles, ...(color ? { color } : {}) };
}

interface ParsedIfcNode {
  ifcClass: string;
  globalId: string;
  name: string;
  longName?: string;
  elevationM?: number;
  objectType?: string;
  tag?: string;
  predefinedType?: string;
  overallHeight?: number;
  overallWidth?: number;
  spaceBoundaryGuids: string[];
  psets: Map<string, Array<{ name: string; typeName: string; value: string | number | boolean }>>;
  qtos: Map<string, Array<{ name: string; value: number }>>;
  mesh: ExtractedMeshData | null;
  children: ParsedIfcNode[];
}

function collectPsetsAndQtos(attrs: Map<string, UsdAttribute>): {
  psets: Map<string, Array<{ name: string; typeName: string; value: string | number | boolean }>>;
  qtos: Map<string, Array<{ name: string; value: number }>>;
} {
  const psets = new Map<string, Array<{ name: string; typeName: string; value: string | number | boolean }>>();
  const qtos = new Map<string, Array<{ name: string; value: number }>>();

  for (const [attrName, attr] of attrs) {
    if (attrName.startsWith("ifc:pset:")) {
      const rest = attrName.slice("ifc:pset:".length);
      const colonIdx = rest.indexOf(":");
      if (colonIdx <= 0 || colonIdx >= rest.length - 1) continue;
      const psetName = rest.slice(0, colonIdx);
      const propName = rest.slice(colonIdx + 1);

      let scalar: string | number | boolean | undefined;
      const b = valAsBool(attr.value);
      const n = valAsNumber(attr.value);
      const s = valAsString(attr.value);
      if (b !== undefined) scalar = b;
      else if (n !== undefined) scalar = n;
      else if (s !== undefined) scalar = s;
      if (scalar === undefined) continue;

      let list = psets.get(psetName);
      if (!list) {
        list = [];
        psets.set(psetName, list);
      }
      list.push({ name: propName, typeName: attr.typeName, value: scalar });
    } else if (attrName.startsWith("ifc:qto:")) {
      const rest = attrName.slice("ifc:qto:".length);
      const colonIdx = rest.indexOf(":");
      if (colonIdx <= 0 || colonIdx >= rest.length - 1) continue;
      const qtoName = rest.slice(0, colonIdx);
      const qtyName = rest.slice(colonIdx + 1);
      const n = valAsNumber(attr.value);
      if (n === undefined) continue;

      let list = qtos.get(qtoName);
      if (!list) {
        list = [];
        qtos.set(qtoName, list);
      }
      list.push({ name: qtyName, value: n });
    }
  }

  return { psets, qtos };
}

function isSpfSafeGuid(candidate: string): boolean {
  if (candidate.length === 0 || candidate.length > 64) return false;
  for (let i = 0; i < candidate.length; i++) {
    const ch = candidate.charCodeAt(i);
    const ok = isAsciiDigit(ch) || isAsciiLetter(ch) || ch === 95 /* _ */ || ch === 36; /* $ */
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

function inferQuantityEntityType(qtyName: string): string {
  const lower = qtyName.toLowerCase();
  if (lower.includes("area")) return "IFCQUANTITYAREA";
  if (lower.includes("volume")) return "IFCQUANTITYVOLUME";
  if (lower.includes("weight") || lower.includes("mass")) return "IFCQUANTITYWEIGHT";
  if (lower.includes("count") || lower.includes("number")) return "IFCQUANTITYCOUNT";
  if (lower.includes("time") || lower.includes("duration")) return "IFCQUANTITYTIME";
  return "IFCQUANTITYLENGTH";
}

function formatPropertyNominalValue(prop: {
  name: string;
  typeName: string;
  value: string | number | boolean;
}): string {
  if (typeof prop.value === "boolean" || prop.typeName === "bool") {
    return `IFCBOOLEAN(.${prop.value ? "T" : "F"}.)`;
  }
  if (typeof prop.value === "number") {
    if (prop.typeName === "int" || prop.typeName === "int64") {
      return `IFCINTEGER(${Math.round(prop.value)})`;
    }
    if (prop.name === "ThermalTransmittance") {
      return `IFCTHERMALTRANSMITTANCEMEASURE(${formatSpfReal(prop.value)})`;
    }
    if (prop.name.includes("Temperature")) {
      return `IFCTHERMODYNAMICTEMPERATUREMEASURE(${formatSpfReal(prop.value)})`;
    }
    return `IFCREAL(${formatSpfReal(prop.value)})`;
  }
  return `IFCLABEL(${encodeSpfString(String(prop.value))})`;
}

/**
 * Parses an ASCII OpenUSD (`.usda`) IFC5 representation and reconstructs a
 * valid, lint-clean ISO 10303-21 IFC4 SPF document with preserved GlobalIds,
 * spatial hierarchy, property/quantity sets, and `IFCTRIANGULATEDFACESET` +
 * `IFCCARTESIANPOINTLIST3D` geometry.
 */
export function importIfc5UsdToIfc4Spf(usdaText: string): string {
  const trimmed = usdaText.trimStart();
  if (!trimmed.startsWith("#usda")) {
    throw new Error("Invalid OpenUSD ASCII file: missing '#usda' header.");
  }

  const tokens = tokenizeUsda(usdaText);
  const parser = new UsdaParser(tokens);
  const { stageMeta, roots } = parser.parseStage();

  const rawUpAxis = valAsString(stageMeta.get("upAxis"))?.toUpperCase();
  const upAxis: "Z" | "Y" = rawUpAxis === "Y" ? "Y" : "Z";
  const rawMetersPerUnit = valAsNumber(stageMeta.get("metersPerUnit"));
  const metersPerUnit =
    rawMetersPerUnit !== undefined && Number.isFinite(rawMetersPerUnit) && rawMetersPerUnit > 0
      ? rawMetersPerUnit
      : 1.0;

  const usedGuids = new Set<string>();

  const convertPrim = (prim: UsdPrimNode): ParsedIfcNode | null => {
    const rawIfcClass = valAsString(prim.attributes.get("ifc:class")?.value)?.toUpperCase();
    const isMeshPrim = prim.typeName === "Mesh";

    // Gather direct Mesh children for geometry if this prim is not itself a Mesh
    const directMeshChildren = isMeshPrim
      ? [prim]
      : prim.children.filter((c) => c.typeName === "Mesh" && !c.attributes.has("ifc:class"));
    const mesh = extractMeshFromPrims(directMeshChildren, upAxis, metersPerUnit);

    const ifcClass = rawIfcClass ?? (isMeshPrim && mesh ? "IFCBUILDINGELEMENTPROXY" : undefined);
    if (!ifcClass) {
      // Recurse into helper grouping Xforms if any
      const childNodes: ParsedIfcNode[] = [];
      for (const c of prim.children) {
        const converted = convertPrim(c);
        if (converted) childNodes.push(converted);
      }
      if (childNodes.length === 1) return childNodes[0]!;
      if (childNodes.length > 1) {
        return {
          ifcClass: "IFCBUILDINGELEMENTPROXY",
          globalId: allocateUniqueGuid(undefined, usedGuids),
          name: prim.name,
          spaceBoundaryGuids: [],
          psets: new Map(),
          qtos: new Map(),
          mesh: null,
          children: childNodes,
        };
      }
      return null;
    }

    const globalId = allocateUniqueGuid(valAsString(prim.attributes.get("ifc:globalId")?.value), usedGuids);
    const name = valAsString(prim.attributes.get("ifc:name")?.value) ?? prim.name;
    const longName = valAsString(prim.attributes.get("ifc:longName")?.value);
    const elevationM = valAsNumber(prim.attributes.get("ifc:storeyElevation")?.value);
    const objectType = valAsString(prim.attributes.get("ifc:objectType")?.value);
    const tag = valAsString(prim.attributes.get("ifc:tag")?.value);
    const predefinedType = valAsString(prim.attributes.get("ifc:predefinedType")?.value);
    const overallHeight = valAsNumber(prim.attributes.get("ifc:overallHeight")?.value);
    const overallWidth = valAsNumber(prim.attributes.get("ifc:overallWidth")?.value);
    const spaceBoundaryGuids = valAsStringArray(prim.attributes.get("ifc:spaceBoundaryElementGuids")?.value);
    const { psets, qtos } = collectPsetsAndQtos(prim.attributes);

    const children: ParsedIfcNode[] = [];
    if (!isMeshPrim) {
      for (const c of prim.children) {
        if (c.typeName === "Mesh" && !c.attributes.has("ifc:class")) continue;
        const converted = convertPrim(c);
        if (converted) children.push(converted);
      }
    }

    return {
      ifcClass,
      globalId,
      name,
      ...(longName !== undefined ? { longName } : {}),
      ...(elevationM !== undefined ? { elevationM } : {}),
      ...(objectType !== undefined ? { objectType } : {}),
      ...(tag !== undefined ? { tag } : {}),
      ...(predefinedType !== undefined ? { predefinedType } : {}),
      ...(overallHeight !== undefined ? { overallHeight } : {}),
      ...(overallWidth !== undefined ? { overallWidth } : {}),
      spaceBoundaryGuids,
      psets,
      qtos,
      mesh,
      children,
    };
  };

  const parsedRoots: ParsedIfcNode[] = [];
  for (const r of roots) {
    const conv = convertPrim(r);
    if (conv) parsedRoots.push(conv);
  }

  // Normalize hierarchy into Project -> Site -> Building -> BuildingStorey -> Spaces/Elements
  let projectNode = parsedRoots.find((n) => n.ifcClass === "IFCPROJECT");
  if (!projectNode) {
    projectNode = {
      ifcClass: "IFCPROJECT",
      globalId: allocateUniqueGuid(undefined, usedGuids),
      name: valAsString(stageMeta.get("defaultPrim")) ?? "ImportedIfc5Project",
      spaceBoundaryGuids: [],
      psets: new Map(),
      qtos: new Map(),
      mesh: null,
      children: parsedRoots,
    };
  }

  const collectByClass = (node: ParsedIfcNode, targetClass: string, out: ParsedIfcNode[]): void => {
    for (const c of node.children) {
      if (c.ifcClass === targetClass) out.push(c);
      else collectByClass(c, targetClass, out);
    }
  };

  let siteNodes = projectNode.children.filter((c) => c.ifcClass === "IFCSITE");
  if (siteNodes.length === 0) {
    const foundSites: ParsedIfcNode[] = [];
    collectByClass(projectNode, "IFCSITE", foundSites);
    if (foundSites.length > 0) {
      siteNodes = foundSites;
    } else {
      siteNodes = [
        {
          ifcClass: "IFCSITE",
          globalId: allocateUniqueGuid(undefined, usedGuids),
          name: "DefaultSite",
          spaceBoundaryGuids: [],
          psets: new Map(),
          qtos: new Map(),
          mesh: null,
          children: projectNode.children.filter((c) => c.ifcClass !== "IFCSITE"),
        },
      ];
    }
  }

  // Ensure each Site has at least one Building, and each Building has at least one BuildingStorey
  const ensureBuildingAndStorey = (site: ParsedIfcNode): void => {
    const buildings = site.children.filter((c) => c.ifcClass === "IFCBUILDING");
    const nonBuildingChildren = site.children.filter((c) => c.ifcClass !== "IFCBUILDING");
    if (buildings.length === 0) {
      buildings.push({
        ifcClass: "IFCBUILDING",
        globalId: allocateUniqueGuid(undefined, usedGuids),
        name: "DefaultBuilding",
        spaceBoundaryGuids: [],
        psets: new Map(),
        qtos: new Map(),
        mesh: null,
        children: nonBuildingChildren,
      });
    } else if (nonBuildingChildren.length > 0) {
      buildings[0]!.children.push(...nonBuildingChildren);
    }
    site.children = buildings;

    for (const bld of buildings) {
      const storeys = bld.children.filter((c) => c.ifcClass === "IFCBUILDINGSTOREY");
      const looseInBuilding = bld.children.filter((c) => c.ifcClass !== "IFCBUILDINGSTOREY");
      if (storeys.length === 0) {
        storeys.push({
          ifcClass: "IFCBUILDINGSTOREY",
          globalId: allocateUniqueGuid(undefined, usedGuids),
          name: "Level 0",
          elevationM: 0.0,
          spaceBoundaryGuids: [],
          psets: new Map(),
          qtos: new Map(),
          mesh: null,
          children: looseInBuilding,
        });
      } else if (looseInBuilding.length > 0) {
        storeys[0]!.children.push(...looseInBuilding);
      }
      bld.children = storeys;
    }
  };

  for (const s of siteNodes) {
    ensureBuildingAndStorey(s);
  }
  projectNode.children = siteNodes;

  // Emit ISO 10303-21 SPF entities
  const entities: string[] = [];
  let nextId = 1;
  const allocId = (): number => nextId++;
  const emit = (id: number, type: string, args: string[]): number => {
    entities.push(`#${id}=${type}(${args.join(",")});`);
    return id;
  };

  // Boilerplate OwnerHistory, Context, Units
  const personId = emit(allocId(), "IFCPERSON", ["$", "'ModelScript'", "'IFC5Bridge'", "$", "$", "$", "$", "$"]);
  const orgId = emit(allocId(), "IFCORGANIZATION", ["$", "'ModelScript AEC'", "$", "$", "$"]);
  const personOrgId = emit(allocId(), "IFCPERSONANDORGANIZATION", [`#${personId}`, `#${orgId}`, "$"]);
  const appId = emit(allocId(), "IFCAPPLICATION", [`#${orgId}`, "'1.0'", "'ModelScript'", "'MSX-IFC5'"]);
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
  const dirZId = emit(allocId(), "IFCDIRECTION", ["(0.,0.,1.)"]);
  const dirXId = emit(allocId(), "IFCDIRECTION", ["(1.,0.,0.)"]);
  const worldAxisId = emit(allocId(), "IFCAXIS2PLACEMENT3D", [`#${originPtId}`, `#${dirZId}`, `#${dirXId}`]);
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

  const emittedIdByGuid = new Map<string, number>();
  const pendingSpaceBoundaries: Array<{ spaceId: number; targetGuids: string[] }> = [];

  const emitPsetsAndQtosForEntity = (entityId: number, node: ParsedIfcNode): void => {
    for (const [psetName, props] of node.psets) {
      const propIds: number[] = [];
      for (const prop of props) {
        const pId = emit(allocId(), "IFCPROPERTYSINGLEVALUE", [
          encodeSpfString(prop.name),
          "$",
          formatPropertyNominalValue(prop),
          "$",
        ]);
        propIds.push(pId);
      }
      if (propIds.length > 0) {
        const psetId = emit(allocId(), "IFCPROPERTYSET", [
          encodeSpfString(allocateUniqueGuid(undefined, usedGuids)),
          `#${ownerId}`,
          encodeSpfString(psetName),
          "$",
          `(${propIds.map((i) => `#${i}`).join(",")})`,
        ]);
        emit(allocId(), "IFCRELDEFINESBYPROPERTIES", [
          encodeSpfString(allocateUniqueGuid(undefined, usedGuids)),
          `#${ownerId}`,
          "$",
          "$",
          `(#${entityId})`,
          `#${psetId}`,
        ]);
      }
    }

    for (const [qtoName, qtys] of node.qtos) {
      const qtyIds: number[] = [];
      for (const qty of qtys) {
        const qtyType = inferQuantityEntityType(qty.name);
        const qId = emit(allocId(), qtyType, [encodeSpfString(qty.name), "$", "$", formatSpfReal(qty.value), "$"]);
        qtyIds.push(qId);
      }
      if (qtyIds.length > 0) {
        const qtoId = emit(allocId(), "IFCELEMENTQUANTITY", [
          encodeSpfString(allocateUniqueGuid(undefined, usedGuids)),
          `#${ownerId}`,
          encodeSpfString(qtoName),
          "$",
          "'BaseQuantities'",
          `(${qtyIds.map((i) => `#${i}`).join(",")})`,
        ]);
        emit(allocId(), "IFCRELDEFINESBYPROPERTIES", [
          encodeSpfString(allocateUniqueGuid(undefined, usedGuids)),
          `#${ownerId}`,
          "$",
          "$",
          `(#${entityId})`,
          `#${qtoId}`,
        ]);
      }
    }
  };

  const emitMeshRepresentation = (mesh: ExtractedMeshData): number => {
    const coordStr = mesh.points
      .map(([x, y, z]) => `(${formatSpfReal(x)},${formatSpfReal(y)},${formatSpfReal(z)})`)
      .join(",");
    const ptListId = emit(allocId(), "IFCCARTESIANPOINTLIST3D", [`(${coordStr})`]);

    const triStr = mesh.triangles.map(([a, b, c]) => `(${a + 1},${b + 1},${c + 1})`).join(",");
    const tfsId = emit(allocId(), "IFCTRIANGULATEDFACESET", [`#${ptListId}`, "$", ".T.", `(${triStr})`, "$"]);

    const shapeRepId = emit(allocId(), "IFCSHAPEREPRESENTATION", [
      `#${ctxId}`,
      "'Body'",
      "'Tessellation'",
      `(#${tfsId})`,
    ]);
    return emit(allocId(), "IFCPRODUCTDEFINITIONSHAPE", ["$", "$", `(#${shapeRepId})`]);
  };

  const computeMeshDimensions = (mesh: ExtractedMeshData | null): { height: number; width: number } => {
    if (!mesh || mesh.points.length === 0) return { height: 2.1, width: 0.9 };
    let minX = Infinity,
      minY = Infinity,
      minZ = Infinity;
    let maxX = -Infinity,
      maxY = -Infinity,
      maxZ = -Infinity;
    for (const [x, y, z] of mesh.points) {
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (z < minZ) minZ = z;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
      if (z > maxZ) maxZ = z;
    }
    const dz = maxZ - minZ;
    const spanXY = Math.max(maxX - minX, maxY - minY);
    return {
      height: dz > 1e-4 ? dz : 2.1,
      width: spanXY > 1e-4 ? spanXY : 0.9,
    };
  };

  const emitProductElement = (node: ParsedIfcNode, parentPlacementId: number): number => {
    const placeId = emit(allocId(), "IFCLOCALPLACEMENT", [`#${parentPlacementId}`, `#${worldAxisId}`]);
    const repId = node.mesh ? emitMeshRepresentation(node.mesh) : null;
    const objTypeArg = node.objectType ? encodeSpfString(node.objectType) : "$";
    const tagArg = node.tag ? encodeSpfString(node.tag) : "$";
    const predefArg =
      node.predefinedType && isUsdIdentChar(node.predefinedType.charCodeAt(0))
        ? `.${node.predefinedType.toUpperCase()}.`
        : "$";

    let elemId: number;
    if (
      node.ifcClass === "IFCDOOR" ||
      node.ifcClass === "IFCDOORSTANDARDCASE" ||
      node.ifcClass === "IFCWINDOW" ||
      node.ifcClass === "IFCWINDOWSTANDARDCASE"
    ) {
      const dims = computeMeshDimensions(node.mesh);
      const h = node.overallHeight !== undefined && node.overallHeight > 0 ? node.overallHeight : dims.height;
      const w = node.overallWidth !== undefined && node.overallWidth > 0 ? node.overallWidth : dims.width;
      elemId = emit(allocId(), node.ifcClass, [
        encodeSpfString(node.globalId),
        `#${ownerId}`,
        encodeSpfString(node.name),
        "$",
        objTypeArg,
        `#${placeId}`,
        repId ? `#${repId}` : "$",
        tagArg,
        formatSpfReal(h),
        formatSpfReal(w),
        predefArg,
        ".NOTDEFINED.",
        "$",
      ]);
    } else {
      elemId = emit(allocId(), node.ifcClass, [
        encodeSpfString(node.globalId),
        `#${ownerId}`,
        encodeSpfString(node.name),
        "$",
        objTypeArg,
        `#${placeId}`,
        repId ? `#${repId}` : "$",
        tagArg,
        predefArg,
      ]);
    }

    emittedIdByGuid.set(node.globalId, elemId);
    emitPsetsAndQtosForEntity(elemId, node);
    return elemId;
  };

  // Emit Project
  const projectId = emit(allocId(), "IFCPROJECT", [
    encodeSpfString(projectNode.globalId),
    `#${ownerId}`,
    encodeSpfString(projectNode.name),
    "$",
    "$",
    projectNode.longName ? encodeSpfString(projectNode.longName) : "$",
    "$",
    `(#${ctxId})`,
    `#${unitAssignId}`,
  ]);
  emittedIdByGuid.set(projectNode.globalId, projectId);
  emitPsetsAndQtosForEntity(projectId, projectNode);

  const siteIds: number[] = [];
  for (const site of projectNode.children) {
    const sitePlaceId = emit(allocId(), "IFCLOCALPLACEMENT", ["$", `#${worldAxisId}`]);
    const siteId = emit(allocId(), "IFCSITE", [
      encodeSpfString(site.globalId),
      `#${ownerId}`,
      encodeSpfString(site.name),
      "$",
      "$",
      `#${sitePlaceId}`,
      "$",
      site.longName ? encodeSpfString(site.longName) : "$",
      ".ELEMENT.",
      "$",
      "$",
      "$",
      "$",
      "$",
    ]);
    emittedIdByGuid.set(site.globalId, siteId);
    emitPsetsAndQtosForEntity(siteId, site);
    siteIds.push(siteId);

    const bldIds: number[] = [];
    for (const bld of site.children) {
      const bldPlaceId = emit(allocId(), "IFCLOCALPLACEMENT", [`#${sitePlaceId}`, `#${worldAxisId}`]);
      const bldId = emit(allocId(), "IFCBUILDING", [
        encodeSpfString(bld.globalId),
        `#${ownerId}`,
        encodeSpfString(bld.name),
        "$",
        "$",
        `#${bldPlaceId}`,
        "$",
        bld.longName ? encodeSpfString(bld.longName) : "$",
        ".ELEMENT.",
        "$",
        "$",
        "$",
      ]);
      emittedIdByGuid.set(bld.globalId, bldId);
      emitPsetsAndQtosForEntity(bldId, bld);
      bldIds.push(bldId);

      const storeyIds: number[] = [];
      for (const storey of bld.children) {
        const elev = storey.elevationM ?? 0.0;
        const storeyPlaceId = emit(allocId(), "IFCLOCALPLACEMENT", [`#${bldPlaceId}`, `#${worldAxisId}`]);
        const storeyId = emit(allocId(), "IFCBUILDINGSTOREY", [
          encodeSpfString(storey.globalId),
          `#${ownerId}`,
          encodeSpfString(storey.name),
          "$",
          "$",
          `#${storeyPlaceId}`,
          "$",
          storey.longName ? encodeSpfString(storey.longName) : "$",
          ".ELEMENT.",
          formatSpfReal(elev),
        ]);
        emittedIdByGuid.set(storey.globalId, storeyId);
        emitPsetsAndQtosForEntity(storeyId, storey);
        storeyIds.push(storeyId);

        const spaceIds: number[] = [];
        const containedIds: number[] = [];

        const emitStoreyChild = (child: ParsedIfcNode): void => {
          if (child.ifcClass === "IFCSPACE") {
            const spPlaceId = emit(allocId(), "IFCLOCALPLACEMENT", [`#${storeyPlaceId}`, `#${worldAxisId}`]);
            const spRepId = child.mesh ? emitMeshRepresentation(child.mesh) : null;
            const spId = emit(allocId(), "IFCSPACE", [
              encodeSpfString(child.globalId),
              `#${ownerId}`,
              encodeSpfString(child.name),
              "$",
              child.objectType ? encodeSpfString(child.objectType) : "$",
              `#${spPlaceId}`,
              spRepId ? `#${spRepId}` : "$",
              child.longName ? encodeSpfString(child.longName) : "$",
              ".ELEMENT.",
              ".INTERNAL.",
              formatSpfReal(child.elevationM ?? elev),
            ]);
            emittedIdByGuid.set(child.globalId, spId);
            emitPsetsAndQtosForEntity(spId, child);
            spaceIds.push(spId);
            if (child.spaceBoundaryGuids.length > 0) {
              pendingSpaceBoundaries.push({ spaceId: spId, targetGuids: child.spaceBoundaryGuids });
            }
            for (const nested of child.children) {
              emitStoreyChild(nested);
            }
            return;
          }

          const elemId = emitProductElement(child, storeyPlaceId);
          containedIds.push(elemId);
          for (const nested of child.children) {
            emitStoreyChild(nested);
          }
        };

        for (const ch of storey.children) {
          emitStoreyChild(ch);
        }

        if (spaceIds.length > 0) {
          emit(allocId(), "IFCRELAGGREGATES", [
            encodeSpfString(allocateUniqueGuid(undefined, usedGuids)),
            `#${ownerId}`,
            "$",
            "$",
            `#${storeyId}`,
            `(${spaceIds.map((i) => `#${i}`).join(",")})`,
          ]);
        }

        if (containedIds.length > 0) {
          emit(allocId(), "IFCRELCONTAINEDINSPATIALSTRUCTURE", [
            encodeSpfString(allocateUniqueGuid(undefined, usedGuids)),
            `#${ownerId}`,
            "$",
            "$",
            `(${containedIds.map((i) => `#${i}`).join(",")})`,
            `#${storeyId}`,
          ]);
        }
      }

      if (storeyIds.length > 0) {
        emit(allocId(), "IFCRELAGGREGATES", [
          encodeSpfString(allocateUniqueGuid(undefined, usedGuids)),
          `#${ownerId}`,
          "$",
          "$",
          `#${bldId}`,
          `(${storeyIds.map((i) => `#${i}`).join(",")})`,
        ]);
      }
    }

    if (bldIds.length > 0) {
      emit(allocId(), "IFCRELAGGREGATES", [
        encodeSpfString(allocateUniqueGuid(undefined, usedGuids)),
        `#${ownerId}`,
        "$",
        "$",
        `#${siteId}`,
        `(${bldIds.map((i) => `#${i}`).join(",")})`,
      ]);
    }
  }

  if (siteIds.length > 0) {
    emit(allocId(), "IFCRELAGGREGATES", [
      encodeSpfString(allocateUniqueGuid(undefined, usedGuids)),
      `#${ownerId}`,
      "$",
      "$",
      `#${projectId}`,
      `(${siteIds.map((i) => `#${i}`).join(",")})`,
    ]);
  }

  for (const sb of pendingSpaceBoundaries) {
    for (const targetGuid of sb.targetGuids) {
      const targetId = emittedIdByGuid.get(targetGuid);
      if (targetId === undefined) continue;
      emit(allocId(), "IFCRELSPACEBOUNDARY", [
        encodeSpfString(allocateUniqueGuid(undefined, usedGuids)),
        `#${ownerId}`,
        "$",
        "$",
        `#${sb.spaceId}`,
        `#${targetId}`,
        "$",
        ".PHYSICAL.",
        ".INTERNAL.",
      ]);
    }
  }

  const spfHeader = [
    "ISO-10303-21;",
    "HEADER;",
    "FILE_DESCRIPTION(('ViewDefinition [CoordinationView_V2.0]'),'2;1');",
    "FILE_NAME('imported-ifc5.ifc','2026-12-06T00:00:00',('ModelScript IFC5 Bridge'),('ModelScript AEC'),'IfcEngine 4.0','ModelScript IFC5 USD Bridge','');",
    "FILE_SCHEMA(('IFC4'));",
    "ENDSEC;",
    "DATA;",
  ];

  const spfFooter = ["ENDSEC;", "END-ISO-10303-21;", ""];
  return [...spfHeader, ...entities, ...spfFooter].join("\n");
}
