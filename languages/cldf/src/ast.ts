// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Spanned JSON AST lowering and CLDF Table Schema extraction utilities
 * for `@modelscript/cldf`.
 */

export interface GenericSyntaxNode {
  type: string;
  text?: string | undefined;
  startIndex?: number | undefined;
  endIndex?: number | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
  isError?: boolean | undefined;
  hasError?: boolean | (() => boolean) | undefined;
  children?: GenericSyntaxNode[] | undefined;
  childCount?: number | undefined;
  child?: ((index: number) => GenericSyntaxNode | null) | undefined;
}

export interface SourceSpan {
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface JsonSpannedEntry {
  readonly key: string;
  readonly keySpan: SourceSpan;
  readonly pairSpan: SourceSpan;
  readonly value: JsonSpannedValue;
}

export type JsonSpannedValue =
  | {
      readonly kind: "object";
      readonly entries: ReadonlyMap<string, JsonSpannedEntry>;
      readonly span: SourceSpan;
    }
  | {
      readonly kind: "array";
      readonly items: readonly JsonSpannedValue[];
      readonly span: SourceSpan;
    }
  | { readonly kind: "string"; readonly value: string; readonly span: SourceSpan }
  | { readonly kind: "number"; readonly value: number; readonly span: SourceSpan }
  | { readonly kind: "boolean"; readonly value: boolean; readonly span: SourceSpan }
  | { readonly kind: "null"; readonly span: SourceSpan };

export interface CldfColumnInfo {
  readonly name: string;
  readonly datatype?: string | undefined;
  readonly propertyUrl?: string | undefined;
  readonly span: SourceSpan;
}

export interface CldfForeignKeyInfo {
  readonly localColumns: readonly string[];
  readonly targetResource?: string | undefined;
  readonly targetColumns: readonly string[];
  readonly span: SourceSpan;
  readonly resourceSpan?: SourceSpan | undefined;
  readonly targetColumnsSpan?: SourceSpan | undefined;
}

export interface CldfTableInfo {
  readonly url: string;
  readonly conformsTo?: string | undefined;
  readonly columns: CldfColumnInfo[];
  readonly foreignKeys: CldfForeignKeyInfo[];
  readonly span: SourceSpan;
}

export function getChildren(node: GenericSyntaxNode): GenericSyntaxNode[] {
  if (Array.isArray(node.children)) return node.children;
  if (typeof node.childCount === "number" && typeof node.child === "function") {
    const out: GenericSyntaxNode[] = [];
    for (let i = 0; i < node.childCount; i++) {
      const c = node.child(i);
      if (c) out.push(c);
    }
    return out;
  }
  return [];
}

export function getSpan(node: GenericSyntaxNode): SourceSpan {
  return {
    startOffset: node.startOffset ?? node.startIndex ?? 0,
    endOffset: node.endOffset ?? node.endIndex ?? 0,
  };
}

export function getText(node: GenericSyntaxNode, sourceText?: string): string {
  if (node.text !== undefined) return node.text.trim();
  const start = node.startOffset ?? node.startIndex;
  const end = node.endOffset ?? node.endIndex;
  if (sourceText !== undefined && typeof start === "number" && typeof end === "number") {
    return sourceText.slice(start, end).trim();
  }
  return getChildren(node)
    .map((c) => getText(c, sourceText))
    .filter(Boolean)
    .join(" ")
    .trim();
}

function decodeJsonString(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function collectNodesOfType(
  node: GenericSyntaxNode,
  targetType: string,
  stopTypes: ReadonlySet<string>,
): GenericSyntaxNode[] {
  if (node.type === targetType) return [node];
  if (stopTypes.has(node.type)) return [];
  const out: GenericSyntaxNode[] = [];
  for (const c of getChildren(node)) {
    out.push(...collectNodesOfType(c, targetType, stopTypes));
  }
  return out;
}

const OBJECT_BOUNDARY = new Set(["JsonObject", "JsonArray"]);

/**
 * Lowers a parsed `@modelscript/cldf` WASM GLR JSON CST into a spanned JSON AST.
 */
export function lowerCldfJsonCst(rootNode: GenericSyntaxNode, sourceText?: string): JsonSpannedValue | null {
  const lowerValue = (node: GenericSyntaxNode): JsonSpannedValue | null => {
    switch (node.type) {
      case "Document":
      case "JsonValue": {
        for (const c of getChildren(node)) {
          const v = lowerValue(c);
          if (v) return v;
        }
        return null;
      }
      case "JsonObject": {
        const entries = new Map<string, JsonSpannedEntry>();
        for (const c of getChildren(node)) {
          for (const pair of collectNodesOfType(c, "JsonPair", OBJECT_BOUNDARY)) {
            const pairCh = getChildren(pair);
            const keyNode = pairCh.find((p) => p.type === "JsonString");
            const valNode = pairCh.find((p) => p.type === "JsonValue");
            if (!keyNode || !valNode) continue;
            const key = decodeJsonString(getText(keyNode, sourceText));
            const value = lowerValue(valNode);
            if (!value) continue;
            entries.set(key, {
              key,
              keySpan: getSpan(keyNode),
              pairSpan: getSpan(pair),
              value,
            });
          }
        }
        return { kind: "object", entries, span: getSpan(node) };
      }
      case "JsonArray": {
        const items: JsonSpannedValue[] = [];
        for (const c of getChildren(node)) {
          for (const valNode of collectNodesOfType(c, "JsonValue", OBJECT_BOUNDARY)) {
            const v = lowerValue(valNode);
            if (v) items.push(v);
          }
        }
        return { kind: "array", items, span: getSpan(node) };
      }
      case "JsonString": {
        return {
          kind: "string",
          value: decodeJsonString(getText(node, sourceText)),
          span: getSpan(node),
        };
      }
      case "JsonNumber": {
        const num = Number.parseFloat(getText(node, sourceText));
        return {
          kind: "number",
          value: Number.isFinite(num) ? num : 0,
          span: getSpan(node),
        };
      }
      case "JsonBoolean": {
        return {
          kind: "boolean",
          value: getText(node, sourceText) === "true",
          span: getSpan(node),
        };
      }
      case "JsonNull": {
        return { kind: "null", span: getSpan(node) };
      }
      default: {
        for (const c of getChildren(node)) {
          const v = lowerValue(c);
          if (v) return v;
        }
        return null;
      }
    }
  };

  return lowerValue(rootNode);
}

/**
 * Synchronous pure-TS JSON parser preserving exact UTF-16 character spans for LSP and linting.
 */
export function parseCldfJsonSpanned(sourceText: string): JsonSpannedValue {
  let pos = 0;
  const len = sourceText.length;

  const skipWs = (): void => {
    while (pos < len && /[ \t\r\n]/.test(sourceText[pos] ?? "")) pos++;
  };

  const parseString = (): { value: string; span: SourceSpan } => {
    const startOffset = pos;
    if (sourceText[pos] !== '"') {
      throw new SyntaxError(`Expected '"' at offset ${pos}`);
    }
    pos++;
    while (pos < len) {
      const ch = sourceText[pos];
      if (ch === "\\") {
        pos += 2;
        continue;
      }
      if (ch === '"') {
        pos++;
        const raw = sourceText.slice(startOffset, pos);
        const parsed: unknown = JSON.parse(raw);
        if (typeof parsed !== "string") {
          throw new SyntaxError(`Invalid string literal at offset ${startOffset}`);
        }
        return { value: parsed, span: { startOffset, endOffset: pos } };
      }
      pos++;
    }
    throw new SyntaxError(`Unterminated JSON string starting at offset ${startOffset}`);
  };

  const parseValue = (): JsonSpannedValue => {
    skipWs();
    if (pos >= len) {
      throw new SyntaxError("Unexpected end of JSON input");
    }
    const ch = sourceText[pos];
    if (ch === "{") {
      const startOffset = pos;
      pos++;
      const entries = new Map<string, JsonSpannedEntry>();
      skipWs();
      if (sourceText[pos] === "}") {
        pos++;
        return { kind: "object", entries, span: { startOffset, endOffset: pos } };
      }
      while (pos < len) {
        skipWs();
        const keyStr = parseString();
        skipWs();
        if (sourceText[pos] !== ":") {
          throw new SyntaxError(`Expected ':' at offset ${pos}`);
        }
        pos++;
        const value = parseValue();
        entries.set(keyStr.value, {
          key: keyStr.value,
          keySpan: keyStr.span,
          pairSpan: { startOffset: keyStr.span.startOffset, endOffset: value.span.endOffset },
          value,
        });
        skipWs();
        if (sourceText[pos] === ",") {
          pos++;
          continue;
        }
        if (sourceText[pos] === "}") {
          pos++;
          return { kind: "object", entries, span: { startOffset, endOffset: pos } };
        }
        throw new SyntaxError(`Expected ',' or '}' at offset ${pos}`);
      }
      throw new SyntaxError(`Unterminated object starting at offset ${startOffset}`);
    }
    if (ch === "[") {
      const startOffset = pos;
      pos++;
      const items: JsonSpannedValue[] = [];
      skipWs();
      if (sourceText[pos] === "]") {
        pos++;
        return { kind: "array", items, span: { startOffset, endOffset: pos } };
      }
      while (pos < len) {
        items.push(parseValue());
        skipWs();
        if (sourceText[pos] === ",") {
          pos++;
          continue;
        }
        if (sourceText[pos] === "]") {
          pos++;
          return { kind: "array", items, span: { startOffset, endOffset: pos } };
        }
        throw new SyntaxError(`Expected ',' or ']' at offset ${pos}`);
      }
      throw new SyntaxError(`Unterminated array starting at offset ${startOffset}`);
    }
    if (ch === '"') {
      const s = parseString();
      return { kind: "string", value: s.value, span: s.span };
    }
    if (sourceText.startsWith("true", pos)) {
      const startOffset = pos;
      pos += 4;
      return { kind: "boolean", value: true, span: { startOffset, endOffset: pos } };
    }
    if (sourceText.startsWith("false", pos)) {
      const startOffset = pos;
      pos += 5;
      return { kind: "boolean", value: false, span: { startOffset, endOffset: pos } };
    }
    if (sourceText.startsWith("null", pos)) {
      const startOffset = pos;
      pos += 4;
      return { kind: "null", span: { startOffset, endOffset: pos } };
    }
    const numMatch = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(sourceText.slice(pos));
    if (numMatch) {
      const startOffset = pos;
      pos += numMatch[0].length;
      return { kind: "number", value: Number(numMatch[0]), span: { startOffset, endOffset: pos } };
    }
    throw new SyntaxError(`Unexpected token '${sourceText.slice(pos, pos + 16)}' at offset ${pos}`);
  };

  const root = parseValue();
  skipWs();
  if (pos < len) {
    throw new SyntaxError(`Unexpected trailing content at offset ${pos}`);
  }
  return root;
}

function readColumnRefStrings(val: JsonSpannedValue | undefined): string[] {
  if (!val) return [];
  if (val.kind === "string") return [val.value];
  if (val.kind === "array") {
    return val.items
      .filter((i): i is Extract<JsonSpannedValue, { kind: "string" }> => i.kind === "string")
      .map((i) => i.value);
  }
  return [];
}

/**
 * Extracts structured CLDF table definitions, columns, and foreign key descriptors from a spanned JSON AST.
 */
export function extractCldfTables(root: JsonSpannedValue | null): CldfTableInfo[] {
  if (!root || root.kind !== "object") return [];
  const tablesEntry = root.entries.get("tables");
  if (!tablesEntry || tablesEntry.value.kind !== "array") return [];

  const tables: CldfTableInfo[] = [];
  for (const item of tablesEntry.value.items) {
    if (item.kind !== "object") continue;
    const urlEntry = item.entries.get("url");
    const url = urlEntry?.value.kind === "string" ? urlEntry.value.value : "";
    const conformsEntry = item.entries.get("dc:conformsTo");
    const conformsTo = conformsEntry?.value.kind === "string" ? conformsEntry.value.value : undefined;

    const columns: CldfColumnInfo[] = [];
    const foreignKeys: CldfForeignKeyInfo[] = [];

    const schemaEntry = item.entries.get("tableSchema");
    if (schemaEntry?.value.kind === "object") {
      const schemaObj = schemaEntry.value;
      const colsEntry = schemaObj.entries.get("columns");
      if (colsEntry?.value.kind === "array") {
        for (const colVal of colsEntry.value.items) {
          if (colVal.kind !== "object") continue;
          const nameEntry = colVal.entries.get("name");
          if (!nameEntry || nameEntry.value.kind !== "string") continue;
          const dtEntry = colVal.entries.get("datatype");
          const propEntry = colVal.entries.get("propertyUrl");
          columns.push({
            name: nameEntry.value.value,
            datatype:
              dtEntry?.value.kind === "string"
                ? dtEntry.value.value
                : dtEntry?.value.kind === "object" && dtEntry.value.entries.get("base")?.value.kind === "string"
                  ? dtEntry.value.entries.get("base")!.value.kind === "string"
                    ? (dtEntry.value.entries.get("base")!.value as Extract<JsonSpannedValue, { kind: "string" }>).value
                    : undefined
                  : undefined,
            propertyUrl: propEntry?.value.kind === "string" ? propEntry.value.value : undefined,
            span: colVal.span,
          });
        }
      }

      const fkEntry = schemaObj.entries.get("foreignKeys");
      if (fkEntry?.value.kind === "array") {
        for (const fkVal of fkEntry.value.items) {
          if (fkVal.kind !== "object") continue;
          const localColEntry = fkVal.entries.get("columnReference") ?? fkVal.entries.get("fields");
          const localColumns = readColumnRefStrings(localColEntry?.value);
          const refEntry = fkVal.entries.get("reference");
          let targetResource: string | undefined;
          let targetColumns: string[] = [];
          let resourceSpan: SourceSpan | undefined;
          let targetColumnsSpan: SourceSpan | undefined;

          if (refEntry?.value.kind === "object") {
            const resEntry =
              refEntry.value.entries.get("resource") ??
              refEntry.value.entries.get("url") ??
              refEntry.value.entries.get("table");
            if (resEntry?.value.kind === "string") {
              targetResource = resEntry.value.value;
              resourceSpan = resEntry.value.span;
            }
            const tgtColEntry = refEntry.value.entries.get("columnReference") ?? refEntry.value.entries.get("fields");
            targetColumns = readColumnRefStrings(tgtColEntry?.value);
            if (tgtColEntry) {
              targetColumnsSpan = tgtColEntry.value.span;
            }
          }

          foreignKeys.push({
            localColumns,
            targetResource,
            targetColumns,
            span: fkVal.span,
            resourceSpan,
            targetColumnsSpan,
          });
        }
      }
    }

    tables.push({ url, conformsTo, columns, foreignKeys, span: item.span });
  }

  return tables;
}
