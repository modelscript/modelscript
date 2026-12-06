// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  parseMediaFragmentUri,
  parseXywhSpec,
  type JsonSpannedEntry,
  type JsonSpannedValue,
  type SourceSpan,
} from "./ast.js";

export interface IiifLspPosition {
  line: number;
  character: number;
}

export interface IiifLspRange {
  start: IiifLspPosition;
  end: IiifLspPosition;
}

export interface IiifLspLocation {
  uri: string;
  range: IiifLspRange;
}

export enum IiifLspSymbolKind {
  File = 1,
  Module = 2,
  Namespace = 3,
  Package = 4,
  Class = 5,
  Method = 6,
  Property = 7,
  Field = 8,
  Constructor = 9,
  Enum = 10,
  Interface = 11,
  Function = 12,
  Variable = 13,
  Constant = 14,
  String = 15,
  Number = 16,
  Boolean = 17,
  Array = 18,
  Object = 19,
  Key = 20,
  Null = 21,
  EnumMember = 22,
  Struct = 23,
  Event = 24,
  Operator = 25,
  TypeParameter = 26,
}

export interface IiifLspDocumentSymbol {
  name: string;
  detail?: string | undefined;
  kind: IiifLspSymbolKind;
  range: IiifLspRange;
  selectionRange: IiifLspRange;
  children?: IiifLspDocumentSymbol[] | undefined;
}

export interface IiifLspHover {
  contents: {
    kind: "markdown";
    value: string;
  };
  range?: IiifLspRange | undefined;
}

export interface IiifLspCompletionItem {
  label: string;
  kind?: number | undefined;
  detail?: string | undefined;
  documentation?: string | undefined;
  insertText?: string | undefined;
}

const IIIF_PROPERTY_DOCS: Readonly<Record<string, string>> = {
  "@context": "JSON-LD context URI (for IIIF Presentation 3.0: `http://iiif.io/api/presentation/3/context.json`).",
  id: "Unique HTTP(S) URI identifying the IIIF resource.",
  type: "IIIF Presentation 3.0 resource type (`Manifest`, `Collection`, `Canvas`, `AnnotationPage`, `Annotation`, `Range`).",
  label: 'Language-mapped human-readable label (`{ "en": ["..."] }`).',
  items:
    "Ordered list of child resources (Canvases in a Manifest, AnnotationPages in a Canvas, Annotations in a Page).",
  annotations: "Non-painting supplementary `AnnotationPage` resources targeting this resource.",
  structures: "Structural `Range` outline (table of contents, chapters, folios).",
  width: "Canvas or media width in integer pixels.",
  height: "Canvas or media height in integer pixels.",
  motivation: "W3C Web Annotation motivation (`painting`, `commenting`, `supplementing`, `tagging`).",
  body: "Annotation body resource (e.g., `Image` or `TextualBody`).",
  target: "Target Canvas URI (optionally with `#xywh=x,y,w,h` media fragment) or `SpecificResource`.",
  selector: "Fragment selector (`FragmentSelector` with `xywh=x,y,w,h` or `percent:x,y,w,h`).",
  source: "Target resource URI inside a `SpecificResource`.",
  behavior: "Rendering hint keywords (`paged`, `individuals`, `continuous`, `facing-pages`).",
  viewingDirection: "Page progression order (`left-to-right`, `right-to-left`, `top-to-bottom`, `bottom-to-top`).",
};

function buildLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function offsetToPosition(lineStarts: readonly number[], textLength: number, offset: number): IiifLspPosition {
  const clamped = Math.max(0, Math.min(offset, textLength));
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if ((lineStarts[mid] ?? 0) <= clamped) lo = mid + 1;
    else hi = mid - 1;
  }
  const line = Math.max(0, hi);
  return { line, character: clamped - (lineStarts[line] ?? 0) };
}

function positionToOffset(lineStarts: readonly number[], text: string, position: IiifLspPosition): number {
  if (lineStarts.length === 0) return 0;
  const line = Math.max(0, Math.min(position.line, lineStarts.length - 1));
  const lineStart = lineStarts[line] ?? 0;
  const nextLineStart = line + 1 < lineStarts.length ? (lineStarts[line + 1] ?? text.length) : text.length;
  let lineEnd = nextLineStart;
  if (lineEnd > lineStart && text.charCodeAt(lineEnd - 1) === 10) lineEnd--;
  if (lineEnd > lineStart && text.charCodeAt(lineEnd - 1) === 13) lineEnd--;
  return Math.max(lineStart, Math.min(lineStart + Math.max(0, position.character), lineEnd));
}

function spanToRange(lineStarts: readonly number[], textLength: number, span: SourceSpan): IiifLspRange {
  return {
    start: offsetToPosition(lineStarts, textLength, span.startOffset),
    end: offsetToPosition(lineStarts, textLength, Math.max(span.startOffset, span.endOffset)),
  };
}

function parseSpannedJson(source: string): JsonSpannedValue | null {
  let pos = 0;
  const len = source.length;

  const skipWs = (): void => {
    while (pos < len && /\s/.test(source[pos] ?? "")) pos++;
  };

  const readString = (): { value: string; span: SourceSpan } | null => {
    skipWs();
    if (source[pos] !== '"') return null;
    const startOffset = pos;
    pos++;
    while (pos < len) {
      const ch = source[pos];
      if (ch === "\\") {
        pos += 2;
        continue;
      }
      if (ch === '"') {
        pos++;
        const raw = source.slice(startOffset, pos);
        let value = raw.slice(1, -1);
        try {
          const parsed: unknown = JSON.parse(raw);
          if (typeof parsed === "string") value = parsed;
        } catch {
          // Keep slice fallback
        }
        return { value, span: { startOffset, endOffset: pos } };
      }
      pos++;
    }
    return { value: source.slice(startOffset + 1), span: { startOffset, endOffset: len } };
  };

  const readValue = (): JsonSpannedValue | null => {
    skipWs();
    if (pos >= len) return null;
    const ch = source[pos];

    if (ch === "{") {
      const startOffset = pos;
      pos++;
      const entries = new Map<string, JsonSpannedEntry>();
      skipWs();
      while (pos < len && source[pos] !== "}") {
        const keyRes = readString();
        if (!keyRes) break;
        skipWs();
        if (source[pos] === ":") pos++;
        const val = readValue();
        if (!val) break;
        entries.set(keyRes.value, {
          key: keyRes.value,
          keySpan: keyRes.span,
          pairSpan: { startOffset: keyRes.span.startOffset, endOffset: val.span.endOffset },
          value: val,
        });
        skipWs();
        if (source[pos] === ",") {
          pos++;
          skipWs();
        } else {
          break;
        }
      }
      if (source[pos] === "}") pos++;
      return { kind: "object", entries, span: { startOffset, endOffset: pos } };
    }

    if (ch === "[") {
      const startOffset = pos;
      pos++;
      const items: JsonSpannedValue[] = [];
      skipWs();
      while (pos < len && source[pos] !== "]") {
        const val = readValue();
        if (!val) break;
        items.push(val);
        skipWs();
        if (source[pos] === ",") {
          pos++;
          skipWs();
        } else {
          break;
        }
      }
      if (source[pos] === "]") pos++;
      return { kind: "array", items, span: { startOffset, endOffset: pos } };
    }

    if (ch === '"') {
      const s = readString();
      return s ? { kind: "string", value: s.value, span: s.span } : null;
    }

    if (source.startsWith("true", pos)) {
      const startOffset = pos;
      pos += 4;
      return { kind: "boolean", value: true, span: { startOffset, endOffset: pos } };
    }
    if (source.startsWith("false", pos)) {
      const startOffset = pos;
      pos += 5;
      return { kind: "boolean", value: false, span: { startOffset, endOffset: pos } };
    }
    if (source.startsWith("null", pos)) {
      const startOffset = pos;
      pos += 4;
      return { kind: "null", span: { startOffset, endOffset: pos } };
    }

    const numMatch = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(source.slice(pos));
    if (numMatch) {
      const startOffset = pos;
      pos += numMatch[0].length;
      return { kind: "number", value: Number.parseFloat(numMatch[0]), span: { startOffset, endOffset: pos } };
    }

    return null;
  };

  return readValue();
}

type SpannedObj = Extract<JsonSpannedValue, { kind: "object" }>;

function getStr(obj: SpannedObj, key: string): string | undefined {
  const e = obj.entries.get(key);
  return e?.value.kind === "string" ? e.value.value : undefined;
}

function getNum(obj: SpannedObj, key: string): number | undefined {
  const e = obj.entries.get(key);
  return e?.value.kind === "number" ? e.value.value : undefined;
}

function extractLangLabel(obj: SpannedObj): string | undefined {
  const e = obj.entries.get("label");
  if (!e) return undefined;
  if (e.value.kind === "string") return e.value.value;
  if (e.value.kind === "object") {
    for (const langEntry of e.value.entries.values()) {
      if (langEntry.value.kind === "array") {
        const first = langEntry.value.items[0];
        if (first?.kind === "string") return first.value;
      } else if (langEntry.value.kind === "string") {
        return langEntry.value.value;
      }
    }
  }
  return undefined;
}

function collectCanvases(root: JsonSpannedValue | null): Map<string, { obj: SpannedObj; idSpan: SourceSpan }> {
  const map = new Map<string, { obj: SpannedObj; idSpan: SourceSpan }>();
  const walk = (v: JsonSpannedValue): void => {
    if (v.kind === "object") {
      const t = getStr(v, "type");
      const idEntry = v.entries.get("id");
      if (t === "Canvas" && idEntry?.value.kind === "string") {
        map.set(idEntry.value.value, { obj: v, idSpan: idEntry.value.span });
      }
      for (const e of v.entries.values()) walk(e.value);
    } else if (v.kind === "array") {
      for (const it of v.items) walk(it);
    }
  };
  if (root) walk(root);
  return map;
}

/**
 * Extracts hierarchical LSP DocumentSymbols for IIIF Presentation 3.0 resources
 * (Manifest, Collection, Canvas, AnnotationPage, Annotation, Range).
 */
export function getIiifDocumentSymbols(text: string): IiifLspDocumentSymbol[] {
  if (!text.trim()) return [];
  const root = parseSpannedJson(text);
  if (!root || root.kind !== "object") return [];
  const lineStarts = buildLineStarts(text);

  const objectToSymbol = (obj: SpannedObj): IiifLspDocumentSymbol | null => {
    const typeStr = getStr(obj, "type");
    if (!typeStr) return null;

    const label = extractLangLabel(obj);
    const id = getStr(obj, "id");
    const range = spanToRange(lineStarts, text.length, obj.span);
    const idEntry = obj.entries.get("id");
    const selectionRange = idEntry ? spanToRange(lineStarts, text.length, idEntry.pairSpan) : range;

    const children: IiifLspDocumentSymbol[] = [];
    for (const arrayKey of ["items", "annotations", "structures"]) {
      const arrEntry = obj.entries.get(arrayKey);
      if (arrEntry?.value.kind === "array") {
        for (const item of arrEntry.value.items) {
          if (item.kind === "object") {
            const sym = objectToSymbol(item);
            if (sym) children.push(sym);
          }
        }
      }
    }

    let detail: string | undefined;
    let kind = IiifLspSymbolKind.Object;
    if (typeStr === "Manifest" || typeStr === "Collection") {
      kind = IiifLspSymbolKind.Module;
      detail = id ?? typeStr;
    } else if (typeStr === "Canvas") {
      kind = IiifLspSymbolKind.Class;
      const w = getNum(obj, "width");
      const h = getNum(obj, "height");
      detail = w !== undefined && h !== undefined ? `${w}x${h}` : id;
    } else if (typeStr === "AnnotationPage") {
      kind = IiifLspSymbolKind.Package;
      detail = `${children.length} annotations`;
    } else if (typeStr === "Annotation") {
      kind = IiifLspSymbolKind.Event;
      const mot = getStr(obj, "motivation");
      const targetStr = getStr(obj, "target");
      const frag = targetStr ? parseMediaFragmentUri(targetStr) : undefined;
      detail = [mot, frag?.xywh?.raw].filter(Boolean).join(" · ") || id;
    } else if (typeStr === "Range") {
      kind = IiifLspSymbolKind.Namespace;
      detail = id;
    }

    const name = label ? `${typeStr}: ${label}` : id ? `${typeStr} (${id.split("/").pop() || id})` : typeStr;

    return {
      name,
      ...(detail ? { detail } : {}),
      kind,
      range,
      selectionRange,
      ...(children.length > 0 ? { children } : {}),
    };
  };

  const top = objectToSymbol(root);
  return top ? [top] : [];
}

function findPathAtOffset(
  val: JsonSpannedValue,
  offset: number,
  ancestors: Array<{ obj?: SpannedObj; entry?: JsonSpannedEntry }>,
): boolean {
  if (offset < val.span.startOffset || offset > val.span.endOffset) return false;
  if (val.kind === "object") {
    ancestors.push({ obj: val });
    for (const entry of val.entries.values()) {
      if (offset >= entry.pairSpan.startOffset && offset <= entry.pairSpan.endOffset) {
        ancestors.push({ entry });
        findPathAtOffset(entry.value, offset, ancestors);
        break;
      }
    }
    return true;
  }
  if (val.kind === "array") {
    for (const it of val.items) {
      if (findPathAtOffset(it, offset, ancestors)) break;
    }
    return true;
  }
  return true;
}

/**
 * Provides IIIF Presentation 3.0 hover info: parsed `#xywh=...` media fragments with canvas bounds,
 * Canvas dimensions, Annotation details, and IIIF schema property documentation.
 */
export function getIiifHover(text: string, position: IiifLspPosition): IiifLspHover | null {
  if (!text.trim()) return null;
  const root = parseSpannedJson(text);
  if (!root) return null;
  const lineStarts = buildLineStarts(text);
  const offset = positionToOffset(lineStarts, text, position);

  const ancestors: Array<{ obj?: SpannedObj; entry?: JsonSpannedEntry }> = [];
  if (!findPathAtOffset(root, offset, ancestors)) return null;

  const canvases = collectCanvases(root);
  const lastEntry = [...ancestors].reverse().find((a) => a.entry)?.entry;

  if (lastEntry) {
    if (lastEntry.value.kind === "string") {
      const strVal = lastEntry.value.value;
      if (strVal.includes("#xywh=") || strVal.startsWith("xywh=")) {
        const frag = strVal.startsWith("xywh=") ? null : parseMediaFragmentUri(strVal);
        const box = strVal.startsWith("xywh=") ? parseXywhSpec(strVal).box : frag?.xywh;
        const baseId = frag?.baseId ?? "";
        if (box) {
          const canvasMeta = baseId ? canvases.get(baseId) : undefined;
          const cw = canvasMeta ? getNum(canvasMeta.obj, "width") : undefined;
          const ch = canvasMeta ? getNum(canvasMeta.obj, "height") : undefined;
          const lines = [
            `### IIIF Media Fragment \`${box.raw}\``,
            `- **Region:** \`x=${box.x}, y=${box.y}, w=${box.w}, h=${box.h}\` (\`${box.unit}\`)`,
          ];
          if (cw !== undefined && ch !== undefined) {
            const inBounds =
              box.unit === "percent"
                ? box.x + box.w <= 100 && box.y + box.h <= 100
                : box.x + box.w <= cw && box.y + box.h <= ch;
            lines.push(`- **Target Canvas:** \`${cw}x${ch}\` (${inBounds ? "within bounds" : "**out of bounds**"})`);
          }
          return {
            contents: { kind: "markdown", value: lines.join("\n") },
            range: spanToRange(lineStarts, text.length, lastEntry.value.span),
          };
        }
      }
    }

    if (offset >= lastEntry.keySpan.startOffset && offset <= lastEntry.keySpan.endOffset) {
      const propDoc = IIIF_PROPERTY_DOCS[lastEntry.key];
      if (propDoc) {
        return {
          contents: {
            kind: "markdown",
            value: `### IIIF Property \`"${lastEntry.key}"\`\n\n${propDoc}`,
          },
          range: spanToRange(lineStarts, text.length, lastEntry.keySpan),
        };
      }
    }
  }

  const innermostObj = [...ancestors].reverse().find((a) => a.obj)?.obj;
  if (innermostObj) {
    const typeStr = getStr(innermostObj, "type");
    const id = getStr(innermostObj, "id");
    const label = extractLangLabel(innermostObj);
    if (typeStr === "Canvas") {
      const w = getNum(innermostObj, "width");
      const h = getNum(innermostObj, "height");
      return {
        contents: {
          kind: "markdown",
          value: [
            `### IIIF Canvas${label ? `: **${label}**` : ""}`,
            id ? `- **ID:** \`${id}\`` : "",
            w !== undefined && h !== undefined ? `- **Dimensions:** \`${w} × ${h}\` px` : "",
          ]
            .filter(Boolean)
            .join("\n"),
        },
        range: spanToRange(lineStarts, text.length, innermostObj.span),
      };
    }
    if (typeStr) {
      return {
        contents: {
          kind: "markdown",
          value: [`### IIIF Resource \`${typeStr}\`${label ? ` — **${label}**` : ""}`, id ? `- **ID:** \`${id}\`` : ""]
            .filter(Boolean)
            .join("\n"),
        },
        range: spanToRange(lineStarts, text.length, innermostObj.span),
      };
    }
  }

  return null;
}

/**
 * Provides IIIF Presentation 3.0 completions for resource types, properties, motivations,
 * `#xywh` media fragment templates, and declared Canvas URIs.
 */
export function getIiifCompletions(text: string, _position: IiifLspPosition): IiifLspCompletionItem[] {
  const root = text.trim() ? parseSpannedJson(text) : null;
  const canvases = collectCanvases(root);
  const items: IiifLspCompletionItem[] = [];

  for (const [prop, doc] of Object.entries(IIIF_PROPERTY_DOCS)) {
    items.push({
      label: prop,
      kind: 10,
      detail: "IIIF Presentation 3.0 property",
      documentation: doc,
      insertText: `"${prop}": `,
    });
  }

  for (const resType of [
    "Manifest",
    "Collection",
    "Canvas",
    "AnnotationPage",
    "Annotation",
    "SpecificResource",
    "FragmentSelector",
    "TextualBody",
    "Image",
    "Range",
  ]) {
    items.push({
      label: resType,
      kind: 7,
      detail: "IIIF Presentation 3.0 resource type",
      insertText: resType,
    });
  }

  for (const mot of ["painting", "commenting", "supplementing", "tagging", "describing"]) {
    items.push({
      label: mot,
      kind: 22,
      detail: "W3C Web Annotation motivation",
      insertText: mot,
    });
  }

  items.push({
    label: "#xywh=x,y,w,h",
    kind: 15,
    detail: "IIIF spatial media fragment selector",
    insertText: "#xywh=0,0,100,100",
  });

  for (const [cid, meta] of canvases.entries()) {
    const label = extractLangLabel(meta.obj);
    items.push({
      label: cid,
      kind: 6,
      detail: `Canvas URI${label ? ` (${label})` : ""}`,
      insertText: cid,
    });
  }

  return items;
}

/**
 * Resolves Go-to-Definition from an Annotation `target` or `SpecificResource.source` URI
 * (stripping any `#xywh=...` fragment) to the target `Canvas` declaration.
 */
export function getIiifDefinition(
  text: string,
  position: IiifLspPosition,
  uri = "file:///manifest.iiif.json",
): IiifLspLocation | null {
  if (!text.trim()) return null;
  const root = parseSpannedJson(text);
  if (!root) return null;
  const lineStarts = buildLineStarts(text);
  const offset = positionToOffset(lineStarts, text, position);

  const ancestors: Array<{ obj?: SpannedObj; entry?: JsonSpannedEntry }> = [];
  if (!findPathAtOffset(root, offset, ancestors)) return null;

  const lastEntry = [...ancestors].reverse().find((a) => a.entry)?.entry;
  if (!lastEntry || lastEntry.value.kind !== "string") return null;

  const baseId = parseMediaFragmentUri(lastEntry.value.value).baseId;
  if (!baseId) return null;

  const canvases = collectCanvases(root);
  const targetCanvas = canvases.get(baseId);
  if (!targetCanvas) return null;

  return {
    uri,
    range: spanToRange(lineStarts, text.length, targetCanvas.idSpan),
  };
}
