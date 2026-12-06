// SPDX-License-Identifier: AGPL-3.0-or-later

import { LpfErrorCode } from "./errors.js";

export interface LpfSyntaxNode {
  type: string;
  text?: string | undefined;
  startIndex?: number | undefined;
  endIndex?: number | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
  isError?: boolean | undefined;
  hasError?: boolean | (() => boolean) | undefined;
  children?: LpfSyntaxNode[] | undefined;
  childCount?: number | undefined;
  child?: ((index: number) => LpfSyntaxNode | null) | undefined;
}

export interface LpfSourceSpan {
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface LpfLintDiagnostic {
  readonly code: string;
  readonly rule: string;
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface JsonSpannedEntry {
  readonly key: string;
  readonly keySpan: LpfSourceSpan;
  readonly pairSpan: LpfSourceSpan;
  readonly value: JsonSpannedValue;
}

export type JsonSpannedValue =
  | { readonly kind: "object"; readonly entries: ReadonlyMap<string, JsonSpannedEntry>; readonly span: LpfSourceSpan }
  | { readonly kind: "array"; readonly items: readonly JsonSpannedValue[]; readonly span: LpfSourceSpan }
  | { readonly kind: "string"; readonly value: string; readonly span: LpfSourceSpan }
  | { readonly kind: "number"; readonly value: number; readonly span: LpfSourceSpan }
  | { readonly kind: "boolean"; readonly value: boolean; readonly span: LpfSourceSpan }
  | { readonly kind: "null"; readonly span: LpfSourceSpan };

function getChildren(node: LpfSyntaxNode): LpfSyntaxNode[] {
  if (Array.isArray(node.children)) return node.children;
  if (typeof node.childCount === "number" && typeof node.child === "function") {
    const out: LpfSyntaxNode[] = [];
    for (let i = 0; i < node.childCount; i++) {
      const c = node.child(i);
      if (c) out.push(c);
    }
    return out;
  }
  return [];
}

function getSpan(node: LpfSyntaxNode): LpfSourceSpan {
  return {
    startOffset: node.startOffset ?? node.startIndex ?? 0,
    endOffset: node.endOffset ?? node.endIndex ?? 0,
  };
}

function getText(node: LpfSyntaxNode, sourceText?: string): string {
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

function collectNodesOfType(node: LpfSyntaxNode, targetType: string, stopTypes: ReadonlySet<string>): LpfSyntaxNode[] {
  if (node.type === targetType) return [node];
  if (stopTypes.has(node.type)) return [];
  const out: LpfSyntaxNode[] = [];
  for (const c of getChildren(node)) {
    out.push(...collectNodesOfType(c, targetType, stopTypes));
  }
  return out;
}

const OBJECT_BOUNDARY = new Set(["JsonObject", "JsonArray"]);

/**
 * Lowers a `createJsonLanguage` CST root node into a spanned JSON AST.
 */
export function lowerLpfJsonCst(rootNode: LpfSyntaxNode, sourceText?: string): JsonSpannedValue | null {
  const lowerValue = (node: LpfSyntaxNode): JsonSpannedValue | null => {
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
 * Wraps a plain JS value into a synthetic `JsonSpannedValue` for pure-source linting.
 */
export function jsValueToSpanned(
  val: unknown,
  span: LpfSourceSpan = { startOffset: 0, endOffset: 0 },
): JsonSpannedValue {
  if (val === null || val === undefined) return { kind: "null", span };
  if (typeof val === "string") return { kind: "string", value: val, span };
  if (typeof val === "number") return { kind: "number", value: val, span };
  if (typeof val === "boolean") return { kind: "boolean", value: val, span };
  if (Array.isArray(val)) {
    return { kind: "array", items: val.map((item) => jsValueToSpanned(item, span)), span };
  }
  if (typeof val === "object") {
    const entries = new Map<string, JsonSpannedEntry>();
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      entries.set(k, {
        key: k,
        keySpan: span,
        pairSpan: span,
        value: jsValueToSpanned(v, span),
      });
    }
    return { kind: "object", entries, span };
  }
  return { kind: "null", span };
}

/**
 * Parses an ISO-8601 or BCE/CE year temporal string (e.g., `"-0657"`, `"0330-05-11"`, `"1453"`)
 * into a monotonic numeric key for chronological comparison.
 */
export function parseTemporalScalar(raw: string | number): number | null {
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? raw * 10000 : null;
  }
  const trimmed = raw.trim();
  const match = /^([+-]?\d{1,6})(?:-(\d{1,2})(?:-(\d{1,2}))?)?/.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = match[2] ? Number(match[2]) : 1;
  const day = match[3] ? Number(match[3]) : 1;
  if (!Number.isFinite(year) || month < 1 || month > 12 || day < 1 || day > 31) return null;
  return year * 10000 + month * 100 + day;
}

function extractTimeEndpoint(val: JsonSpannedValue | undefined): { scalar: number; label: string } | null {
  if (!val) return null;
  if (val.kind === "string" || val.kind === "number") {
    const scalar = parseTemporalScalar(val.value);
    return scalar !== null ? { scalar, label: String(val.value) } : null;
  }
  if (val.kind === "object") {
    const inEntry = val.entries.get("in");
    if (inEntry && (inEntry.value.kind === "string" || inEntry.value.kind === "number")) {
      const scalar = parseTemporalScalar(inEntry.value.value);
      if (scalar !== null) return { scalar, label: String(inEntry.value.value) };
    }
    const earliest = val.entries.get("earliest");
    if (earliest && (earliest.value.kind === "string" || earliest.value.kind === "number")) {
      const scalar = parseTemporalScalar(earliest.value.value);
      if (scalar !== null) return { scalar, label: String(earliest.value.value) };
    }
    const latest = val.entries.get("latest");
    if (latest && (latest.value.kind === "string" || latest.value.kind === "number")) {
      const scalar = parseTemporalScalar(latest.value.value);
      if (scalar !== null) return { scalar, label: String(latest.value.value) };
    }
  }
  return null;
}

function checkWhenObject(
  whenObj: Extract<JsonSpannedValue, { kind: "object" }>,
  diagnostics: LpfLintDiagnostic[],
): void {
  const timespansEntry = whenObj.entries.get("timespans");
  if (!timespansEntry || timespansEntry.value.kind !== "array") return;

  for (const ts of timespansEntry.value.items) {
    if (ts.kind !== "object") continue;
    const startEntry = ts.entries.get("start");
    const endEntry = ts.entries.get("end");

    // Check internal earliest > latest on start or end objects
    for (const endpoint of [startEntry?.value, endEntry?.value]) {
      if (endpoint?.kind === "object") {
        const e = endpoint.entries.get("earliest")?.value;
        const l = endpoint.entries.get("latest")?.value;
        if (e && l && (e.kind === "string" || e.kind === "number") && (l.kind === "string" || l.kind === "number")) {
          const eVal = parseTemporalScalar(e.value);
          const lVal = parseTemporalScalar(l.value);
          if (eVal !== null && lVal !== null && eVal > lVal) {
            diagnostics.push({
              code: LpfErrorCode.INVERTED_TIMESPAN.code,
              rule: LpfErrorCode.INVERTED_TIMESPAN.rule,
              severity: LpfErrorCode.INVERTED_TIMESPAN.severity,
              message: LpfErrorCode.INVERTED_TIMESPAN.message(String(e.value), String(l.value)),
              startOffset: endpoint.span.startOffset,
              endOffset: endpoint.span.endOffset,
            });
          }
        }
      }
    }

    const startEp = extractTimeEndpoint(startEntry?.value);
    const endEp = extractTimeEndpoint(endEntry?.value);
    if (startEp && endEp && startEp.scalar > endEp.scalar) {
      diagnostics.push({
        code: LpfErrorCode.INVERTED_TIMESPAN.code,
        rule: LpfErrorCode.INVERTED_TIMESPAN.rule,
        severity: LpfErrorCode.INVERTED_TIMESPAN.severity,
        message: LpfErrorCode.INVERTED_TIMESPAN.message(startEp.label, endEp.label),
        startOffset: ts.span.startOffset,
        endOffset: ts.span.endOffset,
      });
    }
  }
}

function checkCoordinateArray(
  arr: Extract<JsonSpannedValue, { kind: "array" }>,
  diagnostics: LpfLintDiagnostic[],
): void {
  if (arr.items.length === 0) return;
  const first = arr.items[0]!;
  if (first.kind === "number") {
    const lon = first.value;
    const second = arr.items[1];
    if (second && second.kind === "number") {
      const lat = second.value;
      if (lon < -180 || lon > 180 || lat < -90 || lat > 90) {
        diagnostics.push({
          code: LpfErrorCode.COORDINATE_OUT_OF_RANGE.code,
          rule: LpfErrorCode.COORDINATE_OUT_OF_RANGE.rule,
          severity: LpfErrorCode.COORDINATE_OUT_OF_RANGE.severity,
          message: LpfErrorCode.COORDINATE_OUT_OF_RANGE.message(lon, lat),
          startOffset: arr.span.startOffset,
          endOffset: arr.span.endOffset,
        });
      }
    }
    return;
  }

  for (const item of arr.items) {
    if (item.kind === "array") {
      checkCoordinateArray(item, diagnostics);
    }
  }
}

function checkGeometryObject(
  geomObj: Extract<JsonSpannedValue, { kind: "object" }>,
  diagnostics: LpfLintDiagnostic[],
): void {
  const coords = geomObj.entries.get("coordinates")?.value;
  if (coords && coords.kind === "array") {
    checkCoordinateArray(coords, diagnostics);
  }
  const whenVal = geomObj.entries.get("when")?.value;
  if (whenVal && whenVal.kind === "object") {
    checkWhenObject(whenVal, diagnostics);
  }
  const geometries = geomObj.entries.get("geometries")?.value;
  if (geometries && geometries.kind === "array") {
    for (const subGeom of geometries.items) {
      if (subGeom.kind === "object") {
        checkGeometryObject(subGeom, diagnostics);
      }
    }
  }
}

function validateLpfAst(root: JsonSpannedValue, diagnostics: LpfLintDiagnostic[]): void {
  if (root.kind !== "object") {
    diagnostics.push({
      code: LpfErrorCode.MISSING_FEATURE_COLLECTION.code,
      rule: LpfErrorCode.MISSING_FEATURE_COLLECTION.rule,
      severity: LpfErrorCode.MISSING_FEATURE_COLLECTION.severity,
      message: LpfErrorCode.MISSING_FEATURE_COLLECTION.message("root must be a JSON object"),
      startOffset: root.span.startOffset,
      endOffset: root.span.endOffset,
    });
    return;
  }

  const typeEntry = root.entries.get("type");
  if (!typeEntry || typeEntry.value.kind !== "string" || typeEntry.value.value !== "FeatureCollection") {
    const span = typeEntry ? typeEntry.pairSpan : root.span;
    diagnostics.push({
      code: LpfErrorCode.MISSING_FEATURE_COLLECTION.code,
      rule: LpfErrorCode.MISSING_FEATURE_COLLECTION.rule,
      severity: LpfErrorCode.MISSING_FEATURE_COLLECTION.severity,
      message: LpfErrorCode.MISSING_FEATURE_COLLECTION.message('expected type: "FeatureCollection"'),
      startOffset: span.startOffset,
      endOffset: span.endOffset,
    });
  }

  const featuresEntry = root.entries.get("features");
  if (!featuresEntry || featuresEntry.value.kind !== "array") {
    const span = featuresEntry ? featuresEntry.pairSpan : root.span;
    diagnostics.push({
      code: LpfErrorCode.MISSING_FEATURE_COLLECTION.code,
      rule: LpfErrorCode.MISSING_FEATURE_COLLECTION.rule,
      severity: LpfErrorCode.MISSING_FEATURE_COLLECTION.severity,
      message: LpfErrorCode.MISSING_FEATURE_COLLECTION.message("missing 'features' array"),
      startOffset: span.startOffset,
      endOffset: span.endOffset,
    });
    return;
  }

  const features = featuresEntry.value.items;
  for (let i = 0; i < features.length; i++) {
    const feat = features[i]!;
    if (feat.kind !== "object") continue;

    // 1. Require @id
    const idEntry = feat.entries.get("@id");
    if (!idEntry || idEntry.value.kind !== "string" || idEntry.value.value.trim().length === 0) {
      const span = idEntry ? idEntry.pairSpan : feat.span;
      diagnostics.push({
        code: LpfErrorCode.MISSING_FEATURE_IDENTITY.code,
        rule: LpfErrorCode.MISSING_FEATURE_IDENTITY.rule,
        severity: LpfErrorCode.MISSING_FEATURE_IDENTITY.severity,
        message: LpfErrorCode.MISSING_FEATURE_IDENTITY.message(i, "@id"),
        startOffset: span.startOffset,
        endOffset: span.endOffset,
      });
    }

    // 2. Require properties.title
    const propsEntry = feat.entries.get("properties");
    const propsObj = propsEntry?.value.kind === "object" ? propsEntry.value : undefined;
    const titleEntry = propsObj?.entries.get("title");
    if (!titleEntry || titleEntry.value.kind !== "string" || titleEntry.value.value.trim().length === 0) {
      const span = titleEntry ? titleEntry.pairSpan : propsEntry ? propsEntry.pairSpan : feat.span;
      diagnostics.push({
        code: LpfErrorCode.MISSING_FEATURE_IDENTITY.code,
        rule: LpfErrorCode.MISSING_FEATURE_IDENTITY.rule,
        severity: LpfErrorCode.MISSING_FEATURE_IDENTITY.severity,
        message: LpfErrorCode.MISSING_FEATURE_IDENTITY.message(i, "properties.title"),
        startOffset: span.startOffset,
        endOffset: span.endOffset,
      });
    }

    // 3. Validate feature.when.timespans and names[*].when.timespans
    const whenVal = feat.entries.get("when")?.value;
    if (whenVal && whenVal.kind === "object") {
      checkWhenObject(whenVal, diagnostics);
    }
    const namesVal = feat.entries.get("names")?.value;
    if (namesVal && namesVal.kind === "array") {
      for (const nameItem of namesVal.items) {
        if (nameItem.kind === "object") {
          const nw = nameItem.entries.get("when")?.value;
          if (nw && nw.kind === "object") {
            checkWhenObject(nw, diagnostics);
          }
        }
      }
    }

    // 4. Validate geometry coordinates and geometry.when
    const geomVal = feat.entries.get("geometry")?.value;
    if (geomVal && geomVal.kind === "object") {
      checkGeometryObject(geomVal, diagnostics);
    }
  }
}

function collectParseErrors(
  rootNode: LpfSyntaxNode,
  sourceText: string | undefined,
  diagnostics: LpfLintDiagnostic[],
): void {
  const walk = (n: LpfSyntaxNode): void => {
    if (n.type === "ERROR" || n.isError) {
      const span = getSpan(n);
      diagnostics.push({
        code: LpfErrorCode.PARSE_ERROR.code,
        rule: LpfErrorCode.PARSE_ERROR.rule,
        severity: LpfErrorCode.PARSE_ERROR.severity,
        message: LpfErrorCode.PARSE_ERROR.message(getText(n, sourceText).slice(0, 32)),
        startOffset: span.startOffset,
        endOffset: span.endOffset,
      });
      return;
    }
    for (const c of getChildren(n)) walk(c);
  };
  walk(rootNode);

  const hasErr = typeof rootNode.hasError === "function" ? rootNode.hasError() : Boolean(rootNode.hasError);
  if (hasErr && !diagnostics.some((d) => d.code === LpfErrorCode.PARSE_ERROR.code)) {
    const span = getSpan(rootNode);
    diagnostics.push({
      code: LpfErrorCode.PARSE_ERROR.code,
      rule: LpfErrorCode.PARSE_ERROR.rule,
      severity: LpfErrorCode.PARSE_ERROR.severity,
      message: LpfErrorCode.PARSE_ERROR.message("document"),
      startOffset: span.startOffset,
      endOffset: span.endOffset,
    });
  }
}

/**
 * Lints a parsed Linked Places Format (`createJsonLanguage`) CST document.
 */
export function lintLpfDocument(rootNode: LpfSyntaxNode, sourceText?: string): LpfLintDiagnostic[] {
  const diagnostics: LpfLintDiagnostic[] = [];
  collectParseErrors(rootNode, sourceText, diagnostics);
  const ast = lowerLpfJsonCst(rootNode, sourceText);
  if (ast) {
    validateLpfAst(ast, diagnostics);
  }
  return diagnostics;
}

/**
 * Pure-source Linked Places Format linter using `JSON.parse` when no CST is supplied.
 */
export function lintLpfSource(sourceText: string): LpfLintDiagnostic[] {
  const diagnostics: LpfLintDiagnostic[] = [];
  try {
    const parsed: unknown = JSON.parse(sourceText);
    const spanned = jsValueToSpanned(parsed);
    validateLpfAst(spanned, diagnostics);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    diagnostics.push({
      code: LpfErrorCode.PARSE_ERROR.code,
      rule: LpfErrorCode.PARSE_ERROR.rule,
      severity: LpfErrorCode.PARSE_ERROR.severity,
      message: LpfErrorCode.PARSE_ERROR.message(msg.slice(0, 48)),
      startOffset: 0,
      endOffset: Math.min(sourceText.length, 1),
    });
  }
  return diagnostics;
}
