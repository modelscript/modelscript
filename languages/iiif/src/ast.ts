// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Spanned JSON AST lowering and IIIF media-fragment (`xywh=x,y,w,h`) utilities
 * for `@modelscript/iiif`.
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

export interface ParsedXywhBox {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly unit: "pixel" | "percent";
  readonly raw: string;
}

export interface ParsedMediaFragment {
  readonly baseId: string;
  readonly hasXywh: boolean;
  readonly xywh?: ParsedXywhBox | undefined;
  readonly xywhError?: string | undefined;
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
 * Lowers a parsed `@modelscript/iiif` WASM GLR JSON CST into a spanned JSON AST.
 */
export function lowerIiifJsonCst(rootNode: GenericSyntaxNode, sourceText?: string): JsonSpannedValue | null {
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
 * Converts a plain JS JSON value into a `JsonSpannedValue` (with zero-offset spans).
 */
export function jsValueToSpanned(val: unknown): JsonSpannedValue {
  const zeroSpan: SourceSpan = { startOffset: 0, endOffset: 0 };
  if (val === null) return { kind: "null", span: zeroSpan };
  if (typeof val === "boolean") return { kind: "boolean", value: val, span: zeroSpan };
  if (typeof val === "number") return { kind: "number", value: val, span: zeroSpan };
  if (typeof val === "string") return { kind: "string", value: val, span: zeroSpan };
  if (Array.isArray(val)) {
    return {
      kind: "array",
      items: val.map((item) => jsValueToSpanned(item)),
      span: zeroSpan,
    };
  }
  if (typeof val === "object") {
    const entries = new Map<string, JsonSpannedEntry>();
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      entries.set(k, {
        key: k,
        keySpan: zeroSpan,
        pairSpan: zeroSpan,
        value: jsValueToSpanned(v),
      });
    }
    return { kind: "object", entries, span: zeroSpan };
  }
  return { kind: "null", span: zeroSpan };
}

/**
 * Parses a standalone `xywh=...` media fragment value (e.g., `"xywh=10,20,100,200"`,
 * `"xywh=pixel:10,20,100,200"`, or `"xywh=percent:0,0,50,50"`).
 */
export function parseXywhSpec(rawFragment: string): {
  box?: ParsedXywhBox | undefined;
  error?: string | undefined;
} {
  const trimmed = rawFragment.trim().replace(/^#/, "");
  if (!trimmed.startsWith("xywh=")) {
    return { error: `expected 'xywh=x,y,w,h', got '${rawFragment}'` };
  }
  const rest = trimmed.slice(5);
  let unit: "pixel" | "percent" = "pixel";
  let coordsPart = rest;
  if (rest.startsWith("pixel:")) {
    coordsPart = rest.slice(6);
  } else if (rest.startsWith("percent:")) {
    unit = "percent";
    coordsPart = rest.slice(8);
  }

  const parts = coordsPart.split(",");
  if (parts.length !== 4) {
    return { error: `'${trimmed}' must contain exactly 4 comma-separated numbers (x,y,w,h)` };
  }

  const nums = parts.map((p) => {
    const s = p.trim();
    if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(s)) return Number.NaN;
    return Number(s);
  });

  if (nums.some((n) => !Number.isFinite(n))) {
    return { error: `'${trimmed}' contains non-numeric coordinate values` };
  }

  const x = nums[0]!;
  const y = nums[1]!;
  const w = nums[2]!;
  const h = nums[3]!;

  if (x < 0 || y < 0) {
    return { error: `'${trimmed}' has negative origin coordinates (x=${x}, y=${y})` };
  }
  if (w <= 0 || h <= 0) {
    return { error: `'${trimmed}' must have positive width and height (w=${w}, h=${h})` };
  }
  if (unit === "percent" && (x + w > 100 || y + h > 100)) {
    return { error: `'${trimmed}' percentage bounds exceed 100%` };
  }

  return {
    box: { x, y, w, h, unit, raw: trimmed },
  };
}

/**
 * Splits a target URI (e.g., `"https://example.org/canvas/1#xywh=10,20,100,200"`)
 * into its base canvas URI and optional parsed `xywh` box.
 */
export function parseMediaFragmentUri(rawUri: string): ParsedMediaFragment {
  const hashIdx = rawUri.indexOf("#");
  if (hashIdx === -1) {
    return { baseId: rawUri.trim(), hasXywh: false };
  }
  const baseId = rawUri.slice(0, hashIdx).trim();
  const fragment = rawUri.slice(hashIdx + 1).trim();
  if (!fragment.startsWith("xywh")) {
    return { baseId, hasXywh: false };
  }
  const parsed = parseXywhSpec(fragment);
  if (parsed.error) {
    return { baseId, hasXywh: true, xywhError: parsed.error };
  }
  return { baseId, hasXywh: true, xywh: parsed.box };
}
