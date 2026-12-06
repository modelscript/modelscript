// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  extractParamList,
  extractParamNumber,
  extractParamRef,
  extractParamString,
  validateIfcGuid,
} from "./ifc-utils.js";
import { indexIfcDocument } from "./indexing.js";
import { isSubtypeOf } from "./schema.js";
import type { IfcDocumentIndex, IfcEntityRecord, IfcParamValue } from "./types.js";

const IFC_GUID_CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_$";

/** Result returned by `applyIfcPlacementTransform`. */
export interface IfcPlacementTransformResult {
  text: string;
  updatedPointId?: number | undefined;
  updatedAxisId?: number | undefined;
}

/** Result returned by `updateIfcPropertyValue`. */
export interface IfcPropertyUpdateResult {
  text: string;
  propertyEntityId: number;
  createdNewSet: boolean;
}

/** Result returned by `resizeIfcElement`. */
export interface IfcResizeResult {
  text: string;
  updatedIds: number[];
}

interface TextPatch {
  start: number;
  end: number;
  replacement: string;
}

interface ArgSpan {
  trimStart: number;
  trimEnd: number;
}

/**
 * Generates a cryptographically random 22-character IFC base64 GlobalId
 * encoding a 128-bit UUIDv4 in buildingSMART's compact base64 alphabet.
 */
export function generateIfcGuid(): string {
  const bytes = new Uint8Array(16);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }

  // Stamp RFC 4122 version 4 and variant 1 bits
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;

  let out = "";
  out += IFC_GUID_CHARS[(bytes[0]! >> 6) & 0x03]!;
  out += IFC_GUID_CHARS[bytes[0]! & 0x3f]!;

  for (let i = 1; i < 16; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out += IFC_GUID_CHARS[(n >> 18) & 0x3f]!;
    out += IFC_GUID_CHARS[(n >> 12) & 0x3f]!;
    out += IFC_GUID_CHARS[(n >> 6) & 0x3f]!;
    out += IFC_GUID_CHARS[n & 0x3f]!;
  }

  if (!validateIfcGuid(out)) {
    throw new Error(`Generated invalid IFC GlobalId: ${out}`);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Low-level Lossless SPF Patching Utilities
// ---------------------------------------------------------------------------

function detectEol(text: string): string {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

function formatSpfReal(value: number): string {
  if (!Number.isFinite(value)) {
    throw new Error(`Expected finite number for SPF real literal, got ${value}`);
  }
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

function formatSpfInteger(value: number): string {
  if (!Number.isFinite(value)) {
    throw new Error(`Expected finite number for SPF integer literal, got ${value}`);
  }
  return String(Math.round(value));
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
      // Skip CR in CRLF pairs; preserve standalone CR if needed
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

function computeSpfArgSpans(argsRaw: string): ArgSpan[] {
  if (argsRaw.trim().length === 0) return [];
  const spans: ArgSpan[] = [];
  let depth = 0;
  let inString = false;
  let start = 0;
  const len = argsRaw.length;

  const pushSpan = (rawStart: number, rawEnd: number) => {
    let ts = rawStart;
    while (ts < rawEnd && argsRaw.charCodeAt(ts) <= 32) ts++;
    let te = rawEnd;
    while (te > ts && argsRaw.charCodeAt(te - 1) <= 32) te--;
    spans.push({ trimStart: ts, trimEnd: te });
  };

  for (let i = 0; i < len; i++) {
    const ch = argsRaw.charCodeAt(i);
    if (ch === 39 /* ' */) {
      if (inString && i + 1 < len && argsRaw.charCodeAt(i + 1) === 39) {
        i++;
        continue;
      }
      inString = !inString;
    } else if (!inString) {
      if (ch === 40 /* ( */) {
        depth++;
      } else if (ch === 41 /* ) */) {
        if (depth > 0) depth--;
      } else if (ch === 44 /* , */ && depth === 0) {
        pushSpan(start, i);
        start = i + 1;
      }
    }
  }

  pushSpan(start, len);
  return spans;
}

function findEntityArgsSpan(text: string, ent: IfcEntityRecord): { argsStart: number; argsEnd: number } | null {
  let i = ent.startOffset;
  const end = ent.endOffset;
  while (i < end && text.charCodeAt(i) !== 40 /* ( */) {
    i++;
  }
  if (i >= end) return null;
  const argsStart = i + 1;
  const argsEnd = argsStart + ent.argsRaw.length;
  if (argsEnd <= end && text.slice(argsStart, argsEnd) === ent.argsRaw) {
    return { argsStart, argsEnd };
  }
  return null;
}

function buildPatchEntityArg(text: string, ent: IfcEntityRecord, argIndex: number, replacement: string): TextPatch {
  const span = findEntityArgsSpan(text, ent);
  if (!span) {
    throw new Error(`Unable to locate argument list for entity #${ent.id}`);
  }
  const argSpans = computeSpfArgSpans(ent.argsRaw);
  if (argIndex < argSpans.length) {
    const target = argSpans[argIndex]!;
    return {
      start: span.argsStart + target.trimStart,
      end: span.argsStart + target.trimEnd,
      replacement,
    };
  }
  const missing = argIndex - argSpans.length;
  const prefix = argSpans.length === 0 && missing === 0 ? "" : ",$".repeat(missing) + ",";
  return {
    start: span.argsEnd,
    end: span.argsEnd,
    replacement: `${prefix}${replacement}`,
  };
}

function applyTextPatches(text: string, patches: TextPatch[]): string {
  if (patches.length === 0) return text;
  const sorted = patches.slice().sort((a, b) => {
    if (b.start !== a.start) return b.start - a.start;
    return b.end - a.end;
  });

  // Verify non-overlapping
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1]!;
    const cur = sorted[i]!;
    if (cur.end > prev.start) {
      throw new Error(`Overlapping SPF patches at offsets [${cur.start}, ${cur.end}] and [${prev.start}, ${prev.end}]`);
    }
  }

  let out = text;
  for (const p of sorted) {
    out = out.slice(0, p.start) + p.replacement + out.slice(p.end);
  }
  return out;
}

function findDataSectionEndOffset(text: string): { offset: number; needsLeadingEol: boolean } {
  const len = text.length;
  let i = 0;
  let inString = false;
  let seenData = false;

  const isIdentChar = (c: number): boolean =>
    (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95;

  while (i < len) {
    const ch = text.charCodeAt(i);
    if (!inString && ch === 47 /* / */ && i + 1 < len && text.charCodeAt(i + 1) === 42 /* * */) {
      i += 2;
      while (i < len) {
        if (text.charCodeAt(i) === 42 && i + 1 < len && text.charCodeAt(i + 1) === 47) {
          i += 2;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === 39 /* ' */) {
      if (inString && i + 1 < len && text.charCodeAt(i + 1) === 39) {
        i += 2;
        continue;
      }
      inString = !inString;
      i++;
      continue;
    }
    if (!inString && isIdentChar(ch)) {
      const start = i;
      while (i < len && isIdentChar(text.charCodeAt(i))) i++;
      const kw = text.slice(start, i).toUpperCase();
      let j = i;
      while (j < len && text.charCodeAt(j) <= 32) j++;
      if (j < len && text.charCodeAt(j) === 59 /* ; */) {
        if (kw === "DATA") {
          seenData = true;
        } else if (seenData && kw === "ENDSEC") {
          // Walk backwards to the start of the ENDSEC line if only spaces/tabs precede it
          let lineStart = start;
          while (lineStart > 0 && (text.charCodeAt(lineStart - 1) === 32 || text.charCodeAt(lineStart - 1) === 9)) {
            lineStart--;
          }
          const atLineStart = lineStart === 0 || text.charCodeAt(lineStart - 1) === 10;
          return {
            offset: atLineStart ? lineStart : start,
            needsLeadingEol: !atLineStart,
          };
        }
      }
      continue;
    }
    i++;
  }

  const needsLeadingEol = len > 0 && text.charCodeAt(len - 1) !== 10;
  return { offset: len, needsLeadingEol };
}

function buildInsertEntitiesPatch(text: string, newLines: string[]): TextPatch[] {
  if (newLines.length === 0) return [];
  const eol = detectEol(text);
  const { offset, needsLeadingEol } = findDataSectionEndOffset(text);
  const block = (needsLeadingEol ? eol : "") + newLines.join(eol) + eol;
  return [{ start: offset, end: offset, replacement: block }];
}

function getMaxEntityId(index: IfcDocumentIndex): number {
  let maxId = 0;
  for (const ent of index.entities) {
    if (ent.id > maxId) maxId = ent.id;
  }
  return maxId;
}

function getOwnerHistoryRef(index: IfcDocumentIndex): string {
  const oh = index.entitiesByType.get("IFCOWNERHISTORY")?.[0];
  return oh ? `#${oh.id}` : "$";
}

function collectParamRefsRecursive(val: IfcParamValue | undefined, out: number[]): void {
  if (!val) return;
  if (val.kind === "ref") {
    out.push(val.id);
    return;
  }
  if (val.kind === "typed") {
    collectParamRefsRecursive(val.value, out);
    return;
  }
  if (val.kind === "list") {
    for (const item of val.items) {
      collectParamRefsRecursive(item, out);
    }
  }
}

function countEntityReferences(index: IfcDocumentIndex): Map<number, number> {
  const counts = new Map<number, number>();
  for (const ent of index.entities) {
    const refs: number[] = [];
    for (const arg of ent.args) {
      collectParamRefsRecursive(arg, refs);
    }
    for (const refId of refs) {
      counts.set(refId, (counts.get(refId) ?? 0) + 1);
    }
  }
  return counts;
}

function formatParamValueRaw(text: string, ent: IfcEntityRecord, argIndex: number): string {
  const span = findEntityArgsSpan(text, ent);
  if (!span) return "$";
  const argSpans = computeSpfArgSpans(ent.argsRaw);
  const target = argSpans[argIndex];
  if (!target) return "$";
  return text.slice(span.argsStart + target.trimStart, span.argsStart + target.trimEnd);
}

// ---------------------------------------------------------------------------
// 1. Placement Transform
// ---------------------------------------------------------------------------

function extractPointCoords(pointEnt: IfcEntityRecord): number[] {
  const items = extractParamList(pointEnt.args[0]);
  const coords: number[] = [];
  for (const item of items) {
    const n = extractParamNumber(item);
    if (n !== undefined) coords.push(n);
  }
  return coords;
}

function extractDirectionRatios(dirEnt: IfcEntityRecord): [number, number, number] {
  const items = extractParamList(dirEnt.args[0]);
  const x = extractParamNumber(items[0]) ?? 1;
  const y = extractParamNumber(items[1]) ?? 0;
  const z = extractParamNumber(items[2]) ?? 0;
  return [x, y, z];
}

function formatPointList(coords: number[]): string {
  return `(${coords.map(formatSpfReal).join(",")})`;
}

/**
 * Losslessly translates an IFC element's local placement (`ObjectPlacement -> RelativePlacement -> Location`)
 * by `deltaTranslation` (in meters, scaled by `index.units.lengthToMeter`) and optionally rotates
 * its `RefDirection` around the Z axis by `rotationZRad` radians.
 *
 * Uses copy-on-write if the underlying `IFCLOCALPLACEMENT`, `IFCAXIS2PLACEMENT3D`, `IFCCARTESIANPOINT`,
 * or `IFCDIRECTION` is shared by unrelated entities so unaffected elements remain untouched.
 */
export function applyIfcPlacementTransform(
  text: string,
  entityId: number,
  deltaTranslation: [number, number, number],
  rotationZRad?: number,
): IfcPlacementTransformResult {
  const index = indexIfcDocument(text);
  const ent = index.entitiesById.get(entityId);
  if (!ent) {
    throw new Error(`IFC entity #${entityId} not found.`);
  }

  const scale = index.units.lengthToMeter > 0 ? index.units.lengthToMeter : 1;
  const [dxM, dyM, dzM] = deltaTranslation;
  const hasTranslation = dxM !== 0 || dyM !== 0 || dzM !== 0;
  const hasRotation = rotationZRad !== undefined && rotationZRad !== 0;

  if (!hasTranslation && !hasRotation) {
    return { text };
  }

  const refCounts = countEntityReferences(index);
  let nextId = getMaxEntityId(index) + 1;
  const allocId = (): number => {
    while (index.entitiesById.has(nextId)) nextId++;
    return nextId++;
  };

  const patches: TextPatch[] = [];
  const newLines: string[] = [];

  // Resolve IFCLOCALPLACEMENT and IFCAXIS2PLACEMENT3D
  let localPlacementEnt: IfcEntityRecord | undefined;
  let axisEnt: IfcEntityRecord | undefined;

  if (ent.type === "IFCAXIS2PLACEMENT3D") {
    axisEnt = ent;
  } else if (ent.type === "IFCLOCALPLACEMENT") {
    localPlacementEnt = ent;
    const axisId = extractParamRef(ent.args[1]);
    axisEnt = axisId !== undefined ? index.entitiesById.get(axisId) : undefined;
  } else {
    const plId = extractParamRef(ent.args[5]);
    localPlacementEnt = plId !== undefined ? index.entitiesById.get(plId) : undefined;
    if (localPlacementEnt && localPlacementEnt.type === "IFCLOCALPLACEMENT") {
      const axisId = extractParamRef(localPlacementEnt.args[1]);
      axisEnt = axisId !== undefined ? index.entitiesById.get(axisId) : undefined;
    } else if (localPlacementEnt && localPlacementEnt.type === "IFCAXIS2PLACEMENT3D") {
      axisEnt = localPlacementEnt;
      localPlacementEnt = undefined;
    }
  }

  // Count how many non-port IFCPRODUCTs directly reference localPlacementEnt as their ObjectPlacement
  let cloneLocalPlacement = false;
  if (localPlacementEnt && ent.type !== "IFCLOCALPLACEMENT") {
    let directProductUsers = 0;
    for (const other of index.entities) {
      if (isSubtypeOf(other.type, "IFCPRODUCT") && !isSubtypeOf(other.type, "IFCPORT")) {
        if (extractParamRef(other.args[5]) === localPlacementEnt.id) {
          directProductUsers++;
        }
      }
    }
    if (directProductUsers > 1) {
      cloneLocalPlacement = true;
    }
  }

  const needsAxisClone = cloneLocalPlacement || (axisEnt !== undefined && (refCounts.get(axisEnt.id) ?? 0) > 1);

  let pointEnt: IfcEntityRecord | undefined;
  if (axisEnt) {
    const ptId = extractParamRef(axisEnt.args[0]);
    pointEnt = ptId !== undefined ? index.entitiesById.get(ptId) : undefined;
  }

  const baseCoords = pointEnt ? extractPointCoords(pointEnt) : [0, 0, 0];
  const px = baseCoords[0] ?? 0;
  const py = baseCoords[1] ?? 0;
  const pz = baseCoords[2] ?? 0;
  const newCoords =
    baseCoords.length === 2 && dzM === 0
      ? [px + dxM / scale, py + dyM / scale]
      : [px + dxM / scale, py + dyM / scale, pz + dzM / scale];

  let updatedPointId: number | undefined;
  let updatedAxisId: number | undefined;
  let targetPointRef = pointEnt ? `#${pointEnt.id}` : "$";
  let targetAxisRef = axisEnt ? `#${axisEnt.id}` : "$";

  // Handle Location update (in-place if exclusively owned, or copy-on-write)
  if (hasTranslation || !pointEnt || needsAxisClone) {
    const pointShared = pointEnt !== undefined && (refCounts.get(pointEnt.id) ?? 0) > 1;
    if (pointEnt && !pointShared && !needsAxisClone) {
      if (hasTranslation) {
        patches.push(buildPatchEntityArg(text, pointEnt, 0, formatPointList(newCoords)));
        updatedPointId = pointEnt.id;
      }
    } else if (hasTranslation || !pointEnt) {
      const newPtId = allocId();
      newLines.push(`#${newPtId}=IFCCARTESIANPOINT(${formatPointList(newCoords)});`);
      targetPointRef = `#${newPtId}`;
      updatedPointId = newPtId;
    }
  }

  // Handle RefDirection rotation around Z
  let targetRefDirRaw = axisEnt ? formatParamValueRaw(text, axisEnt, 2) : "$";
  if (hasRotation) {
    const dirId = axisEnt ? extractParamRef(axisEnt.args[2]) : undefined;
    const dirEnt = dirId !== undefined ? index.entitiesById.get(dirId) : undefined;
    const [rx, ry, rz] = dirEnt ? extractDirectionRatios(dirEnt) : [1, 0, 0];

    const cos = Math.cos(rotationZRad!);
    const sin = Math.sin(rotationZRad!);
    const rotX = rx * cos - ry * sin;
    const rotY = rx * sin + ry * cos;
    const mag = Math.hypot(rotX, rotY, rz) || 1;
    const norm: [number, number, number] = [rotX / mag, rotY / mag, rz / mag];
    const dirList = `(${norm.map(formatSpfReal).join(",")})`;

    const dirShared = dirEnt !== undefined && (refCounts.get(dirEnt.id) ?? 0) > 1;
    if (dirEnt && !dirShared && !needsAxisClone) {
      patches.push(buildPatchEntityArg(text, dirEnt, 0, dirList));
      targetRefDirRaw = `#${dirEnt.id}`;
    } else {
      const newDirId = allocId();
      newLines.push(`#${newDirId}=IFCDIRECTION(${dirList});`);
      targetRefDirRaw = `#${newDirId}`;
    }
  }

  // Update or create IFCAXIS2PLACEMENT3D
  if (!axisEnt || needsAxisClone) {
    const newAxisId = allocId();
    const axisDirRaw = axisEnt ? formatParamValueRaw(text, axisEnt, 1) : "$";
    newLines.push(`#${newAxisId}=IFCAXIS2PLACEMENT3D(${targetPointRef},${axisDirRaw},${targetRefDirRaw});`);
    targetAxisRef = `#${newAxisId}`;
    if (hasRotation) updatedAxisId = newAxisId;

    if (cloneLocalPlacement && localPlacementEnt) {
      const newPlId = allocId();
      const relToRaw = formatParamValueRaw(text, localPlacementEnt, 0);
      newLines.push(`#${newPlId}=IFCLOCALPLACEMENT(${relToRaw},${targetAxisRef});`);
      patches.push(buildPatchEntityArg(text, ent, 5, `#${newPlId}`));
    } else if (localPlacementEnt) {
      patches.push(buildPatchEntityArg(text, localPlacementEnt, 1, targetAxisRef));
    } else if (ent.type !== "IFCAXIS2PLACEMENT3D" && ent.type !== "IFCLOCALPLACEMENT") {
      const newPlId = allocId();
      newLines.push(`#${newPlId}=IFCLOCALPLACEMENT($,${targetAxisRef});`);
      patches.push(buildPatchEntityArg(text, ent, 5, `#${newPlId}`));
    }
  } else {
    if (pointEnt && targetPointRef !== `#${pointEnt.id}`) {
      patches.push(buildPatchEntityArg(text, axisEnt, 0, targetPointRef));
    }
    if (hasRotation) {
      const oldDirRaw = formatParamValueRaw(text, axisEnt, 2);
      if (targetRefDirRaw !== oldDirRaw) {
        patches.push(buildPatchEntityArg(text, axisEnt, 2, targetRefDirRaw));
      }
      updatedAxisId = axisEnt.id;
    }
  }

  const insertPatches = buildInsertEntitiesPatch(text, newLines);
  const patched = applyTextPatches(text, [...patches, ...insertPatches]);
  return {
    text: patched,
    ...(updatedPointId !== undefined ? { updatedPointId } : {}),
    ...(updatedAxisId !== undefined ? { updatedAxisId } : {}),
  };
}

// ---------------------------------------------------------------------------
// 2. Property Value Update / Addition
// ---------------------------------------------------------------------------

function inferDefaultValueType(newValue: string | number | boolean, existingType?: string): string {
  if (typeof newValue === "boolean") {
    if (existingType === "IFCBOOLEAN" || existingType === "IFCLOGICAL") return existingType;
    return "IFCBOOLEAN";
  }
  if (typeof newValue === "number") {
    if (
      existingType &&
      existingType !== "IFCLABEL" &&
      existingType !== "IFCTEXT" &&
      existingType !== "IFCIDENTIFIER" &&
      existingType !== "IFCBOOLEAN" &&
      existingType !== "IFCLOGICAL"
    ) {
      return existingType;
    }
    return "IFCREAL";
  }
  if (existingType === "IFCLABEL" || existingType === "IFCTEXT" || existingType === "IFCIDENTIFIER") {
    return existingType;
  }
  return "IFCLABEL";
}

function formatPropertyNominalValue(
  newValue: string | number | boolean,
  explicitType?: string,
  existingType?: string,
): string {
  const typeUpper = (explicitType?.trim() || inferDefaultValueType(newValue, existingType)).toUpperCase();
  if (typeof newValue === "boolean") {
    return `${typeUpper}(${newValue ? ".T." : ".F."})`;
  }
  if (typeof newValue === "number") {
    if (typeUpper === "IFCINTEGER" || typeUpper === "IFCCOUNTMEASURE") {
      return `${typeUpper}(${formatSpfInteger(newValue)})`;
    }
    return `${typeUpper}(${formatSpfReal(newValue)})`;
  }
  return `${typeUpper}(${encodeSpfString(newValue)})`;
}

/**
 * Updates an existing `IFCPROPERTYSINGLEVALUE` attached to `elementId` under `psetName`,
 * or creates a new `IFCPROPERTYSINGLEVALUE` (and `IFCPROPERTYSET` + `IFCRELDEFINESBYPROPERTIES`
 * if the element does not yet own `psetName`) using `maxId + 1` and `generateIfcGuid()`.
 */
export function updateIfcPropertyValue(
  text: string,
  elementId: number,
  psetName: string,
  propName: string,
  newValue: string | number | boolean,
  valueType?: string,
): IfcPropertyUpdateResult {
  const index = indexIfcDocument(text);
  if (!index.entitiesById.has(elementId)) {
    throw new Error(`IFC entity #${elementId} not found.`);
  }

  const refCounts = countEntityReferences(index);
  let nextId = getMaxEntityId(index) + 1;
  const allocId = (): number => {
    while (index.entitiesById.has(nextId)) nextId++;
    return nextId++;
  };

  // Find IFCRELDEFINESBYPROPERTIES -> IFCPROPERTYSET associations for elementId
  interface PsetBinding {
    relEnt: IfcEntityRecord;
    psetEnt: IfcEntityRecord;
    targetIds: number[];
  }

  const psetBindings: PsetBinding[] = [];
  const allTargetsByPsetId = new Map<number, Set<number>>();

  for (const rel of index.entitiesByType.get("IFCRELDEFINESBYPROPERTIES") ?? []) {
    const targetIds: number[] = [];
    const directTarget = extractParamRef(rel.args[4]);
    if (directTarget !== undefined) {
      targetIds.push(directTarget);
    } else {
      for (const item of extractParamList(rel.args[4])) {
        const id = extractParamRef(item);
        if (id !== undefined) targetIds.push(id);
      }
    }

    const psetIds: number[] = [];
    const directPset = extractParamRef(rel.args[5]);
    if (directPset !== undefined) {
      psetIds.push(directPset);
    } else {
      for (const item of extractParamList(rel.args[5])) {
        const id = extractParamRef(item);
        if (id !== undefined) psetIds.push(id);
      }
    }

    for (const psetId of psetIds) {
      let setTargets = allTargetsByPsetId.get(psetId);
      if (!setTargets) {
        setTargets = new Set<number>();
        allTargetsByPsetId.set(psetId, setTargets);
      }
      for (const tid of targetIds) setTargets.add(tid);

      const psetEnt = index.entitiesById.get(psetId);
      if (!psetEnt || psetEnt.type !== "IFCPROPERTYSET") continue;
      const name = extractParamString(psetEnt.args[2]);
      if (name === psetName && targetIds.includes(elementId)) {
        psetBindings.push({ relEnt: rel, psetEnt, targetIds });
      }
    }
  }

  const patches: TextPatch[] = [];
  const newLines: string[] = [];
  const ownerHistoryRef = getOwnerHistoryRef(index);

  if (psetBindings.length > 0) {
    const binding = psetBindings[0]!;
    const { relEnt, psetEnt, targetIds } = binding;
    const totalTargets = allTargetsByPsetId.get(psetEnt.id)?.size ?? targetIds.length;
    const isSharedPset = totalTargets > 1;

    const propRefs: number[] = [];
    for (const item of extractParamList(psetEnt.args[4])) {
      const pid = extractParamRef(item);
      if (pid !== undefined) propRefs.push(pid);
    }

    let matchedPropEnt: IfcEntityRecord | undefined;
    for (const pid of propRefs) {
      const pEnt = index.entitiesById.get(pid);
      if (pEnt && extractParamString(pEnt.args[0]) === propName) {
        matchedPropEnt = pEnt;
        break;
      }
    }

    const existingValueType =
      matchedPropEnt?.type === "IFCPROPERTYSINGLEVALUE" && matchedPropEnt.args[2]?.kind === "typed"
        ? matchedPropEnt.args[2].type
        : undefined;
    const formattedVal = formatPropertyNominalValue(newValue, valueType, existingValueType);

    if (!isSharedPset) {
      // Exclusive property set: update existing property in place or append to HasProperties
      if (
        matchedPropEnt &&
        matchedPropEnt.type === "IFCPROPERTYSINGLEVALUE" &&
        (refCounts.get(matchedPropEnt.id) ?? 0) <= 1
      ) {
        patches.push(buildPatchEntityArg(text, matchedPropEnt, 2, formattedVal));
        const patched = applyTextPatches(text, patches);
        return { text: patched, propertyEntityId: matchedPropEnt.id, createdNewSet: false };
      }

      const newPropId = allocId();
      newLines.push(`#${newPropId}=IFCPROPERTYSINGLEVALUE(${encodeSpfString(propName)},$,${formattedVal},$);`);
      const updatedRefs = matchedPropEnt
        ? propRefs.map((id) => (id === matchedPropEnt.id ? newPropId : id))
        : [...propRefs, newPropId];
      patches.push(buildPatchEntityArg(text, psetEnt, 4, `(${updatedRefs.map((id) => `#${id}`).join(",")})`));

      const insertPatches = buildInsertEntitiesPatch(text, newLines);
      const patched = applyTextPatches(text, [...patches, ...insertPatches]);
      return { text: patched, propertyEntityId: newPropId, createdNewSet: false };
    }

    // Shared property set: detach elementId into a dedicated IFCPROPERTYSET (copy-on-write)
    const remainingTargets = targetIds.filter((id) => id !== elementId);
    patches.push(buildPatchEntityArg(text, relEnt, 4, `(${remainingTargets.map((id) => `#${id}`).join(",")})`));

    const newPropId = allocId();
    const newPsetId = allocId();
    const newRelId = allocId();
    const updatedRefs = matchedPropEnt
      ? propRefs.map((id) => (id === matchedPropEnt.id ? newPropId : id))
      : [...propRefs, newPropId];

    newLines.push(`#${newPropId}=IFCPROPERTYSINGLEVALUE(${encodeSpfString(propName)},$,${formattedVal},$);`);
    newLines.push(
      `#${newPsetId}=IFCPROPERTYSET(${encodeSpfString(generateIfcGuid())},${ownerHistoryRef},${encodeSpfString(psetName)},$,(${updatedRefs.map((id) => `#${id}`).join(",")}));`,
    );
    newLines.push(
      `#${newRelId}=IFCRELDEFINESBYPROPERTIES(${encodeSpfString(generateIfcGuid())},${ownerHistoryRef},$,$,(#${elementId}),#${newPsetId});`,
    );

    const insertPatches = buildInsertEntitiesPatch(text, newLines);
    const patched = applyTextPatches(text, [...patches, ...insertPatches]);
    return { text: patched, propertyEntityId: newPropId, createdNewSet: true };
  }

  // No matching IFCPROPERTYSET on elementId: create property + pset + IFCRELDEFINESBYPROPERTIES
  const formattedVal = formatPropertyNominalValue(newValue, valueType);
  const newPropId = allocId();
  const newPsetId = allocId();
  const newRelId = allocId();

  newLines.push(`#${newPropId}=IFCPROPERTYSINGLEVALUE(${encodeSpfString(propName)},$,${formattedVal},$);`);
  newLines.push(
    `#${newPsetId}=IFCPROPERTYSET(${encodeSpfString(generateIfcGuid())},${ownerHistoryRef},${encodeSpfString(psetName)},$,(#${newPropId}));`,
  );
  newLines.push(
    `#${newRelId}=IFCRELDEFINESBYPROPERTIES(${encodeSpfString(generateIfcGuid())},${ownerHistoryRef},$,$,(#${elementId}),#${newPsetId});`,
  );

  const insertPatches = buildInsertEntitiesPatch(text, newLines);
  const patched = applyTextPatches(text, insertPatches);
  return { text: patched, propertyEntityId: newPropId, createdNewSet: true };
}

// ---------------------------------------------------------------------------
// 3. Parametric Element Resizing
// ---------------------------------------------------------------------------

function collectLinkedExtrusions(
  index: IfcDocumentIndex,
  itemId: number,
  out: IfcEntityRecord[],
  visited: Set<number>,
): void {
  if (visited.has(itemId)) return;
  visited.add(itemId);
  const ent = index.entitiesById.get(itemId);
  if (!ent) return;

  if (ent.type === "IFCEXTRUDEDAREASOLID" || ent.type === "IFCEXTRUDEDAREASOLIDTAPERED") {
    out.push(ent);
    return;
  }

  if (ent.type === "IFCBOOLEANRESULT" || ent.type === "IFCBOOLEANCLIPPINGRESULT") {
    const firstId = extractParamRef(ent.args[1]);
    const secondId = extractParamRef(ent.args[2]);
    if (firstId !== undefined) collectLinkedExtrusions(index, firstId, out, visited);
    if (secondId !== undefined) collectLinkedExtrusions(index, secondId, out, visited);
  }
}

/**
 * Resizes an IFC element (`IFCDOOR`, `IFCWINDOW`, or extruded solid product) in place:
 * - Updates `OverallHeight` (`args[8]`) and `OverallWidth` (`args[9]`) on `IFCDOOR` / `IFCWINDOW`
 * - Updates linked `IFCRECTANGLEPROFILEDEF` (`XDim` / `YDim`) and `IFCEXTRUDEDAREASOLID` (`Depth`)
 *   converting metric `dims` via `index.units.lengthToMeter`.
 */
export function resizeIfcElement(
  text: string,
  elementId: number,
  dims: { width?: number; height?: number; depth?: number },
): IfcResizeResult {
  const index = indexIfcDocument(text);
  const ent = index.entitiesById.get(elementId);
  if (!ent) {
    throw new Error(`IFC entity #${elementId} not found.`);
  }

  const scale = index.units.lengthToMeter > 0 ? index.units.lengthToMeter : 1;
  const widthFile = dims.width !== undefined ? dims.width / scale : undefined;
  const heightFile = dims.height !== undefined ? dims.height / scale : undefined;
  const depthFile = dims.depth !== undefined ? dims.depth / scale : undefined;

  if (widthFile === undefined && heightFile === undefined && depthFile === undefined) {
    return { text, updatedIds: [] };
  }

  const isDoorOrWindow =
    ent.type === "IFCDOOR" ||
    ent.type === "IFCDOORSTANDARDCASE" ||
    ent.type === "IFCWINDOW" ||
    ent.type === "IFCWINDOWSTANDARDCASE";

  const patches: TextPatch[] = [];
  const updatedIdSet = new Set<number>();
  const updatedIds: number[] = [];
  const markUpdated = (id: number) => {
    if (!updatedIdSet.has(id)) {
      updatedIdSet.add(id);
      updatedIds.push(id);
    }
  };

  if (isDoorOrWindow) {
    if (heightFile !== undefined) {
      patches.push(buildPatchEntityArg(text, ent, 8, formatSpfReal(heightFile)));
      markUpdated(ent.id);
    }
    if (widthFile !== undefined) {
      patches.push(buildPatchEntityArg(text, ent, 9, formatSpfReal(widthFile)));
      markUpdated(ent.id);
    }
  }

  // Traverse Representation -> Representations -> Items -> IFCEXTRUDEDAREASOLID -> IFCRECTANGLEPROFILEDEF
  const extrusions: IfcEntityRecord[] = [];
  const shapeId = extractParamRef(ent.args[6]);
  const shapeEnt = shapeId !== undefined ? index.entitiesById.get(shapeId) : undefined;
  if (shapeEnt) {
    const visitedItems = new Set<number>();
    for (const repItem of extractParamList(shapeEnt.args[2])) {
      const repId = extractParamRef(repItem);
      const repEnt = repId !== undefined ? index.entitiesById.get(repId) : undefined;
      if (!repEnt) continue;
      for (const item of extractParamList(repEnt.args[3])) {
        const itemId = extractParamRef(item);
        if (itemId !== undefined) {
          collectLinkedExtrusions(index, itemId, extrusions, visitedItems);
        }
      }
    }
  }

  const seenProfileIds = new Set<number>();
  const seenExtrusionIds = new Set<number>();

  for (const ext of extrusions) {
    const targetDepth = depthFile !== undefined ? depthFile : isDoorOrWindow ? heightFile : undefined;
    if (targetDepth !== undefined && !seenExtrusionIds.has(ext.id)) {
      seenExtrusionIds.add(ext.id);
      patches.push(buildPatchEntityArg(text, ext, 3, formatSpfReal(targetDepth)));
      markUpdated(ext.id);
    }

    const profileId = extractParamRef(ext.args[0]);
    const profileEnt = profileId !== undefined ? index.entitiesById.get(profileId) : undefined;
    if (
      profileEnt &&
      (profileEnt.type === "IFCRECTANGLEPROFILEDEF" || profileEnt.type === "IFCRECTANGLEHOLLOWPROFILEDEF") &&
      !seenProfileIds.has(profileEnt.id)
    ) {
      seenProfileIds.add(profileEnt.id);
      if (widthFile !== undefined) {
        patches.push(buildPatchEntityArg(text, profileEnt, 3, formatSpfReal(widthFile)));
        markUpdated(profileEnt.id);
      }
      // For non-door/window extruded profiles, height updates YDim; for doors/windows YDim is leaf thickness
      if (!isDoorOrWindow && heightFile !== undefined) {
        patches.push(buildPatchEntityArg(text, profileEnt, 4, formatSpfReal(heightFile)));
        markUpdated(profileEnt.id);
      }
    }
  }

  const patched = applyTextPatches(text, patches);
  return { text: patched, updatedIds };
}
