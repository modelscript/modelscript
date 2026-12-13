// SPDX-License-Identifier: AGPL-3.0-or-later

import { IfcErrorCode, formatIfcErrorCode } from "./errors.js";
import { decodeSpfString, extractParamList, extractParamString } from "./ifc-utils.js";
import type { IfcDiagnostic, IfcEntityRecord, IfcHeaderMetadata, IfcParamValue } from "./types.js";
import type { IfcSyntaxNode } from "./wasm-parser.js";

/**
 * Detailed CST-derived entity record including sub-element byte offsets for LSP/writeback.
 */
export interface IfcCstEntityDetail {
  record: IfcEntityRecord;
  idEndOffset: number;
  typeStartOffset: number;
  typeEndOffset: number;
  argsStartOffset: number;
  argsEndOffset: number;
  entityRefSpans: Array<{ id: string; startOffset: number; endOffset: number }>;
  argSpans: Array<{ startOffset: number; endOffset: number }>;
}

/**
 * Structural framing status extracted from the IFC CST root (`IfcFile`).
 */
export interface IfcCstFramingInfo {
  hasIsoHeader: boolean;
  hasHeaderSection: boolean;
  hasFileSchema: boolean;
  hasTrailer: boolean;
  hasDataSection: boolean;
}

function nodeText(node: IfcSyntaxNode, text: string): string {
  return text.slice(node.startIndex, node.endIndex);
}

function joinStringList(val: IfcParamValue | undefined): string | undefined {
  if (!val) return undefined;
  if (val.kind === "string") return val.value || undefined;
  const items = extractParamList(val)
    .map((item) => extractParamString(item))
    .filter((s): s is string => typeof s === "string" && s.length > 0);
  return items.length > 0 ? items.join(", ") : undefined;
}

/**
 * Converts a single CST parameter node (`_Parameter` alternative) into `IfcParamValue`.
 */
export function cstParamNodeToValue(
  node: IfcSyntaxNode,
  text: string,
  refCollector?: Array<{ id: string; startOffset: number; endOffset: number }>,
): IfcParamValue {
  switch (node.type) {
    case "OMITTED_PARAMETER":
      return null;

    case "DERIVED_PARAMETER":
      return { kind: "derived" };

    case "EntityReference": {
      const target = node.childForFieldName("target") ?? node;
      const raw = nodeText(target, text);
      if (refCollector) {
        refCollector.push({ id: raw, startOffset: target.startIndex, endOffset: target.endIndex });
      }
      const id = Number.parseInt(raw.slice(1), 10);
      return Number.isFinite(id) ? { kind: "ref", id, raw } : null;
    }

    case "STRING":
      return { kind: "string", value: decodeSpfString(nodeText(node, text)) };

    case "BINARY":
      return { kind: "string", value: nodeText(node, text) };

    case "INTEGER": {
      const num = Number(nodeText(node, text));
      return Number.isFinite(num) ? { kind: "number", value: num, isInteger: true } : null;
    }

    case "REAL": {
      const num = Number(nodeText(node, text));
      return Number.isFinite(num) ? { kind: "number", value: num, isInteger: false } : null;
    }

    case "ENUMERATION": {
      const raw = nodeText(node, text);
      return { kind: "enum", value: raw.length >= 2 ? raw.slice(1, -1) : raw };
    }

    case "ListValue": {
      const items: IfcParamValue[] = [];
      for (const child of node.namedChildren) {
        if (child.type === "ParameterList") {
          collectParameterListValues(child, text, items, refCollector);
        } else if (child.isNamed && !child.isError) {
          items.push(cstParamNodeToValue(child, text, refCollector));
        }
      }
      return { kind: "list", items };
    }

    case "TypedParameter": {
      const kwNode = node.childForFieldName("keyword");
      const typeName = kwNode ? nodeText(kwNode, text).toUpperCase() : "";
      const paramsNode = node.childForFieldName("parameters");
      if (!paramsNode) {
        return { kind: "typed", type: typeName, value: null };
      }
      const innerItems: IfcParamValue[] = [];
      collectParameterListValues(paramsNode, text, innerItems, refCollector);
      const value: IfcParamValue =
        innerItems.length === 0 ? null : innerItems.length === 1 ? innerItems[0]! : { kind: "list", items: innerItems };
      return { kind: "typed", type: typeName, value };
    }

    default:
      return null;
  }
}

function collectParameterListValues(
  paramListNode: IfcSyntaxNode,
  text: string,
  out: IfcParamValue[],
  refCollector?: Array<{ id: string; startOffset: number; endOffset: number }>,
  argSpanCollector?: Array<{ startOffset: number; endOffset: number }>,
): void {
  for (const child of paramListNode.namedChildren) {
    if (child.isError || child.isMissing) continue;
    if (child.type === "ParameterList") {
      collectParameterListValues(child, text, out, refCollector, argSpanCollector);
      continue;
    }
    if (argSpanCollector) {
      argSpanCollector.push({ startOffset: child.startIndex, endOffset: child.endIndex });
    }
    out.push(cstParamNodeToValue(child, text, refCollector));
  }
}

function collectNodesByType(
  root: IfcSyntaxNode,
  targetTypes: ReadonlySet<string>,
  skipTypes: ReadonlySet<string>,
  out: IfcSyntaxNode[],
): void {
  const stack: IfcSyntaxNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (targetTypes.has(node.type)) {
      out.push(node);
      continue;
    }
    if (skipTypes.has(node.type)) {
      continue;
    }
    const children = node.children;
    for (let i = children.length - 1; i >= 0; i--) {
      stack.push(children[i]!);
    }
  }
}

const HEADER_TARGET_TYPES = new Set(["HeaderEntity"]);
const HEADER_SKIP_TYPES = new Set(["DataSection", "AnchorSection", "ReferenceSection", "SignatureSection"]);

/**
 * Extracts ISO 10303-21 `HEADER` metadata (`FILE_DESCRIPTION`, `FILE_NAME`, `FILE_SCHEMA`)
 * directly from the WASM CST.
 */
export function extractHeaderFromCst(rootNode: IfcSyntaxNode, text: string): IfcHeaderMetadata {
  const metadata: IfcHeaderMetadata = {
    descriptions: [],
    schemas: [],
  };

  const headerEntities: IfcSyntaxNode[] = [];
  collectNodesByType(rootNode, HEADER_TARGET_TYPES, HEADER_SKIP_TYPES, headerEntities);

  for (const hNode of headerEntities) {
    const kwNode = hNode.childForFieldName("keyword");
    if (!kwNode) continue;
    const keyword = nodeText(kwNode, text).toUpperCase();
    const paramsNode = hNode.childForFieldName("parameters");
    const args: IfcParamValue[] = [];
    if (paramsNode) {
      collectParameterListValues(paramsNode, text, args);
    }

    if (keyword === "FILE_DESCRIPTION") {
      const descs = extractParamList(args[0])
        .map((item) => extractParamString(item))
        .filter((s): s is string => typeof s === "string");
      metadata.descriptions.push(...descs);
      const impl = extractParamString(args[1]);
      if (impl !== undefined) metadata.implementationLevel = impl;
    } else if (keyword === "FILE_NAME") {
      metadata.fileName = extractParamString(args[0]);
      metadata.timeStamp = extractParamString(args[1]);
      metadata.author = joinStringList(args[2]);
      metadata.organization = joinStringList(args[3]);
      metadata.preprocessorVersion = extractParamString(args[4]);
      metadata.originatingSystem = extractParamString(args[5]);
      metadata.authorization = extractParamString(args[6]);
    } else if (keyword === "FILE_SCHEMA") {
      const schemas = extractParamList(args[0])
        .map((item) => extractParamString(item))
        .filter((s): s is string => typeof s === "string");
      metadata.schemas.push(...schemas);
    }
  }

  return metadata;
}

const ENTITY_TARGET_TYPES = new Set(["EntityInstance"]);
const ENTITY_SKIP_TYPES = new Set(["HeaderEntity", "AnchorItem", "ReferenceItem", "SignatureSection"]);

function extractEntityDetail(entNode: IfcSyntaxNode, text: string): IfcCstEntityDetail | null {
  const idNode = entNode.childForFieldName("id");
  if (!idNode) return null;
  const rawId = nodeText(idNode, text);
  if (!rawId.startsWith("#") || rawId.length < 2) return null;
  const id = Number.parseInt(rawId.slice(1), 10);
  if (!Number.isFinite(id)) return null;

  let recordNode = entNode.childForFieldName("record");
  if (!recordNode) {
    for (const child of entNode.namedChildren) {
      if (child.type === "SimpleRecord" || child.type === "ComplexRecord") {
        recordNode = child;
        break;
      }
    }
  }
  if (!recordNode) return null;

  const entityRefSpans: Array<{ id: string; startOffset: number; endOffset: number }> = [];
  const argSpans: Array<{ startOffset: number; endOffset: number }> = [];
  const args: IfcParamValue[] = [];
  let type = "COMPLEX_ENTITY";
  let typeStartOffset = recordNode.startIndex;
  let typeEndOffset = recordNode.startIndex;
  let argsStartOffset = recordNode.startIndex;
  let argsEndOffset = recordNode.endIndex;

  if (recordNode.type === "SimpleRecord") {
    const kwNode = recordNode.childForFieldName("keyword");
    if (!kwNode) return null;
    type = nodeText(kwNode, text).toUpperCase();
    typeStartOffset = kwNode.startIndex;
    typeEndOffset = kwNode.endIndex;

    const paramsNode = recordNode.childForFieldName("parameters");
    if (paramsNode) {
      argsStartOffset = paramsNode.startIndex;
      argsEndOffset = paramsNode.endIndex;
      collectParameterListValues(paramsNode, text, args, entityRefSpans, argSpans);
    } else {
      // Find '(' and ')' offsets inside SimpleRecord for empty parameter lists
      const children = recordNode.children;
      let openEnd = kwNode.endIndex;
      let closeStart = recordNode.endIndex;
      for (const ch of children) {
        if (!ch.isNamed && nodeText(ch, text) === "(") openEnd = ch.endIndex;
        else if (!ch.isNamed && nodeText(ch, text) === ")") closeStart = ch.startIndex;
      }
      argsStartOffset = openEnd;
      argsEndOffset = Math.max(openEnd, closeStart);
    }
  } else if (recordNode.type === "ComplexRecord") {
    type = "COMPLEX_ENTITY";
    argsStartOffset = Math.min(recordNode.endIndex, recordNode.startIndex + 1);
    argsEndOffset = Math.max(argsStartOffset, recordNode.endIndex - 1);
    for (const sub of recordNode.namedChildren) {
      if (sub.type !== "SimpleRecord") continue;
      const subKwNode = sub.childForFieldName("keyword");
      const subType = subKwNode ? nodeText(subKwNode, text).toUpperCase() : "";
      const subParamsNode = sub.childForFieldName("parameters");
      const subItems: IfcParamValue[] = [];
      if (subParamsNode) {
        collectParameterListValues(subParamsNode, text, subItems, entityRefSpans);
      }
      argSpans.push({ startOffset: sub.startIndex, endOffset: sub.endIndex });
      args.push({
        kind: "typed",
        type: subType,
        value: subItems.length === 0 ? null : subItems.length === 1 ? subItems[0]! : { kind: "list", items: subItems },
      });
    }
  } else {
    return null;
  }

  const argsRaw = text.slice(argsStartOffset, argsEndOffset);
  return {
    record: {
      id,
      rawId,
      type,
      argsRaw,
      args,
      startOffset: entNode.startIndex,
      endOffset: entNode.endIndex,
      line: entNode.startPosition.row + 1,
    },
    idEndOffset: idNode.endIndex,
    typeStartOffset,
    typeEndOffset,
    argsStartOffset,
    argsEndOffset,
    entityRefSpans,
    argSpans,
  };
}

/**
 * Extracts all `EntityInstance` records with sub-spans directly from the WASM CST.
 */
export function extractEntityDetailsFromCst(rootNode: IfcSyntaxNode, text: string): IfcCstEntityDetail[] {
  const entNodes: IfcSyntaxNode[] = [];
  collectNodesByType(rootNode, ENTITY_TARGET_TYPES, ENTITY_SKIP_TYPES, entNodes);

  const details: IfcCstEntityDetail[] = [];
  for (const node of entNodes) {
    const detail = extractEntityDetail(node, text);
    if (detail) details.push(detail);
  }
  return details;
}

/**
 * Extracts `IfcEntityRecord[]` from the WASM CST.
 */
export function extractEntitiesFromCst(rootNode: IfcSyntaxNode, text: string): IfcEntityRecord[] {
  return extractEntityDetailsFromCst(rootNode, text).map((d) => d.record);
}

/**
 * Inspects ISO 10303-21 top-level framing (`ISO-10303-21;`, `HEADER;`, `FILE_SCHEMA`, `END-ISO-10303-21;`)
 * from the CST root node without regexes.
 */
export function inspectCstFraming(rootNode: IfcSyntaxNode, text: string): IfcCstFramingInfo {
  let hasIsoHeader = false;
  let hasHeaderSection = false;
  let hasFileSchema = false;
  let hasTrailer = false;
  let hasDataSection = false;

  const stack: IfcSyntaxNode[] = [rootNode];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === "HeaderSection") {
      hasHeaderSection = true;
      const isoTag = node.childForFieldName("isoTag");
      if (isoTag && !isoTag.isMissing && nodeText(isoTag, text).length > 0) {
        hasIsoHeader = true;
      } else {
        for (const ch of node.children) {
          if (!ch.isMissing && nodeText(ch, text).toUpperCase() === "ISO-10303-21;") {
            hasIsoHeader = true;
            break;
          }
        }
      }
    } else if (node.type === "HeaderEntity") {
      const kw = node.childForFieldName("keyword");
      if (kw && nodeText(kw, text).toUpperCase() === "FILE_SCHEMA") {
        hasFileSchema = true;
      }
      continue;
    } else if (node.type === "Trailer" && !node.isMissing && nodeText(node, text).length > 0) {
      hasTrailer = true;
      continue;
    } else if (!node.isNamed && !node.isMissing) {
      const upper = nodeText(node, text).toUpperCase();
      if (upper === "ISO-10303-21;") hasIsoHeader = true;
      else if (upper === "END-ISO-10303-21;") hasTrailer = true;
      continue;
    } else if (node.type === "DataSection") {
      hasDataSection = true;
      continue;
    }

    for (let i = node.children.length - 1; i >= 0; i--) {
      stack.push(node.children[i]!);
    }
  }

  return { hasIsoHeader, hasHeaderSection, hasFileSchema, hasTrailer, hasDataSection };
}

/**
 * Collects CST syntax errors (`ERROR` / `MISSING` nodes) as `IFC1001` diagnostics.
 */
export function collectCstSyntaxErrors(rootNode: IfcSyntaxNode, text: string): IfcDiagnostic[] {
  const diagnostics: IfcDiagnostic[] = [];
  const stack: IfcSyntaxNode[] = [rootNode];

  while (stack.length > 0) {
    const node = stack.pop()!;

    // Skip missing top-level framing markers handled explicitly by IFC1002/IFC1003
    if (node.isMissing) {
      const tok = node.type.toUpperCase();
      if (tok === "ISO-10303-21;" || tok === "END-ISO-10303-21;" || tok === "TRAILER") {
        continue;
      }
      diagnostics.push({
        code: formatIfcErrorCode(IfcErrorCode.IFC_SYNTAX_ERROR.code),
        numericCode: IfcErrorCode.IFC_SYNTAX_ERROR.code,
        rule: IfcErrorCode.IFC_SYNTAX_ERROR.rule,
        severity: IfcErrorCode.IFC_SYNTAX_ERROR.severity,
        message: IfcErrorCode.IFC_SYNTAX_ERROR.message(`Missing expected token '${node.type}'`),
        line: node.startPosition.row + 1,
        column: node.startPosition.column + 1,
        endLine: node.endPosition.row + 1,
        endColumn: node.endPosition.column + 1,
      });
      continue;
    }

    if (node.isError || node.type === "ERROR") {
      const snippetRaw = text.slice(node.startIndex, Math.min(node.endIndex, node.startIndex + 32)).trim();
      const snippet = snippetRaw.length > 0 ? `'${snippetRaw}'` : "unexpected syntax";
      diagnostics.push({
        code: formatIfcErrorCode(IfcErrorCode.IFC_SYNTAX_ERROR.code),
        numericCode: IfcErrorCode.IFC_SYNTAX_ERROR.code,
        rule: IfcErrorCode.IFC_SYNTAX_ERROR.rule,
        severity: IfcErrorCode.IFC_SYNTAX_ERROR.severity,
        message: IfcErrorCode.IFC_SYNTAX_ERROR.message(`Syntax error near ${snippet}`),
        line: node.startPosition.row + 1,
        column: node.startPosition.column + 1,
        endLine: node.endPosition.row + 1,
        endColumn: node.endPosition.column + 1,
      });
      // Do not descend into nested ERROR fragments under the same ERROR span
      continue;
    }

    const hasErr = typeof node.hasError === "function" ? (node.hasError as () => boolean)() : node.hasError;
    if (!hasErr) continue;

    for (let i = node.children.length - 1; i >= 0; i--) {
      stack.push(node.children[i]!);
    }
  }

  return diagnostics;
}
