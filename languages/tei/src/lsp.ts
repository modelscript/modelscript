// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  TEI_CORE_ELEMENTS,
  collectElementText,
  getAttr,
  getAttrValue,
  parseTeiXml,
  type TeiAttribute,
  type TeiDocumentModel,
  type TeiElementNode,
} from "./ast.js";

export interface TeiLspPosition {
  line: number;
  character: number;
}

export interface TeiLspRange {
  start: TeiLspPosition;
  end: TeiLspPosition;
}

export interface TeiLspLocation {
  uri: string;
  range: TeiLspRange;
}

export enum TeiLspSymbolKind {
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

export interface TeiLspDocumentSymbol {
  name: string;
  detail?: string | undefined;
  kind: TeiLspSymbolKind;
  range: TeiLspRange;
  selectionRange: TeiLspRange;
  children?: TeiLspDocumentSymbol[] | undefined;
}

export interface TeiLspHover {
  contents: {
    kind: "markdown";
    value: string;
  };
  range?: TeiLspRange | undefined;
}

export interface TeiLspCompletionItem {
  label: string;
  kind?: number | undefined;
  detail?: string | undefined;
  documentation?: string | undefined;
  insertText?: string | undefined;
}

const TEI_ELEMENT_DOCS: Readonly<Record<string, string>> = {
  TEI: "Root element of a TEI P5 / EpiDoc conformant document.",
  teiHeader: "Supplies descriptive and declarative metadata making up an electronic title page.",
  fileDesc: "Contains a full bibliographic description of an electronic file.",
  titleStmt: "Groups information about the title of a work and those responsible for its content.",
  title: "Contains a title for any kind of work.",
  publicationStmt: "Groups information concerning the publication or distribution of an electronic or other text.",
  sourceDesc: "Describes the source(s) from which an electronic text was derived or generated.",
  msDesc: "Contains a description of a single identifiable manuscript or other text-bearing object.",
  listWit: "Lists definitions for all the witnesses referred to by a critical apparatus.",
  witness: "Contains a list of one or more bibliographic descriptions matching witnesses.",
  text: "Contains a single text of any kind, whether unitary or composite.",
  front: "Contains any prefatory matter (headers, title page, prefaces, etc.) found at the start of a document.",
  body: "Contains the whole body of a single unitary text, excluding any front or back matter.",
  back: "Contains any appendixes, etc. following the main part of a text.",
  div: "Contains a subdivision of the front, body, or back of a text.",
  ab: "Anonymous block: contains any arbitrary component-level unit of text.",
  p: "Marks paragraphs in prose.",
  lg: "Line group: contains one or more verse lines functioning as a formal unit.",
  l: "Contains a single, possibly incomplete, line of verse.",
  app: "Apparatus entry: contains one entry in a critical apparatus, with an optional lemma and readings.",
  lem: "Lemma: contains the lemma, or base text, of a textual variation.",
  rdg: "Reading: contains a single reading within a textual variation.",
  persName: "Personal name: contains a proper noun or proper-noun phrase referring to a person.",
  placeName: "Contains an absolute or relative place name.",
  date: "Contains a date in any format (often normalized via `@when` or EDTF).",
  lb: "Line beginning: marks the beginning of a new (typographic) line in some edition or version of a text.",
  pb: "Page beginning: marks the beginning of a new page in a paginated document.",
  supplied: "Signifies text supplied by the transcriber or editor where the original is illegible or missing.",
  gap: "Indicates a point where material has been omitted in a transcription (e.g., damage or lacuna).",
};

const TEI_SYMBOL_ELEMENTS = new Set([
  "TEI",
  "teiHeader",
  "fileDesc",
  "titleStmt",
  "title",
  "publicationStmt",
  "sourceDesc",
  "msDesc",
  "listWit",
  "witness",
  "text",
  "front",
  "body",
  "back",
  "div",
  "lg",
  "l",
  "p",
  "ab",
  "app",
  "persName",
  "placeName",
  "date",
]);

function buildLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function offsetToPosition(lineStarts: readonly number[], textLength: number, offset: number): TeiLspPosition {
  const clamped = Math.max(0, Math.min(offset, textLength));
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if ((lineStarts[mid] ?? 0) <= clamped) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  const line = Math.max(0, hi);
  return { line, character: clamped - (lineStarts[line] ?? 0) };
}

function positionToOffset(lineStarts: readonly number[], text: string, position: TeiLspPosition): number {
  if (lineStarts.length === 0) return 0;
  const line = Math.max(0, Math.min(position.line, lineStarts.length - 1));
  const lineStart = lineStarts[line] ?? 0;
  const nextLineStart = line + 1 < lineStarts.length ? (lineStarts[line + 1] ?? text.length) : text.length;
  let lineEnd = nextLineStart;
  if (lineEnd > lineStart && text.charCodeAt(lineEnd - 1) === 10) lineEnd--;
  if (lineEnd > lineStart && text.charCodeAt(lineEnd - 1) === 13) lineEnd--;
  return Math.max(lineStart, Math.min(lineStart + Math.max(0, position.character), lineEnd));
}

function spanToRange(
  lineStarts: readonly number[],
  textLength: number,
  startOffset: number,
  endOffset: number,
): TeiLspRange {
  return {
    start: offsetToPosition(lineStarts, textLength, startOffset),
    end: offsetToPosition(lineStarts, textLength, Math.max(startOffset, endOffset)),
  };
}

function symbolKindForElement(localName: string): TeiLspSymbolKind {
  switch (localName) {
    case "TEI":
    case "text":
      return TeiLspSymbolKind.Module;
    case "teiHeader":
    case "fileDesc":
    case "sourceDesc":
    case "listWit":
    case "body":
    case "front":
    case "back":
      return TeiLspSymbolKind.Package;
    case "div":
    case "lg":
    case "msDesc":
      return TeiLspSymbolKind.Namespace;
    case "witness":
      return TeiLspSymbolKind.Class;
    case "title":
    case "persName":
    case "placeName":
    case "date":
    case "app":
      return TeiLspSymbolKind.Property;
    default:
      return TeiLspSymbolKind.Struct;
  }
}

function collectIdAndWitnessMaps(doc: TeiDocumentModel): {
  idMap: Map<string, TeiElementNode>;
  witnessMap: Map<string, TeiElementNode>;
} {
  const idMap = new Map<string, TeiElementNode>();
  const witnessMap = new Map<string, TeiElementNode>();
  const walk = (el: TeiElementNode): void => {
    const idAttr = getAttr(el, "xml:id") ?? getAttr(el, "id");
    if (idAttr && idAttr.value.trim().length > 0) {
      const id = idAttr.value.trim();
      if (!idMap.has(id)) idMap.set(id, el);
      if (el.localName === "witness" && !witnessMap.has(id)) {
        witnessMap.set(id, el);
      }
    }
    for (const ch of el.children) {
      if (ch.kind === "element") walk(ch);
    }
  };
  for (const r of doc.roots) walk(r);
  return { idMap, witnessMap };
}

function elementDetail(el: TeiElementNode): string | undefined {
  const parts: string[] = [];
  const xmlId = getAttrValue(el, "xml:id") ?? getAttrValue(el, "id");
  if (xmlId) parts.push(`#${xmlId}`);
  const typeAttr = getAttrValue(el, "type");
  if (typeAttr) parts.push(`type=${typeAttr}`);
  const nAttr = getAttrValue(el, "n");
  if (nAttr) parts.push(`n=${nAttr}`);
  const refAttr = getAttrValue(el, "ref") ?? getAttrValue(el, "target");
  if (refAttr) parts.push(`-> ${refAttr}`);
  const witAttr = getAttrValue(el, "wit");
  if (witAttr) parts.push(`wit=${witAttr}`);

  if (parts.length === 0) {
    const txt = collectElementText(el).replace(/\s+/g, " ").trim();
    if (
      txt.length > 0 &&
      (el.localName === "title" ||
        el.localName === "persName" ||
        el.localName === "placeName" ||
        el.localName === "date" ||
        el.localName === "witness")
    ) {
      return txt.length > 48 ? `${txt.slice(0, 45)}...` : txt;
    }
  }
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

/**
 * Builds hierarchical LSP DocumentSymbols for a TEI P5 / EpiDoc XML document.
 */
export function getTeiDocumentSymbols(text: string): TeiLspDocumentSymbol[] {
  if (!text.trim()) return [];
  const doc = parseTeiXml(text);
  const lineStarts = buildLineStarts(text);

  const convert = (el: TeiElementNode): TeiLspDocumentSymbol[] => {
    const childSymbols: TeiLspDocumentSymbol[] = [];
    for (const ch of el.children) {
      if (ch.kind === "element") {
        childSymbols.push(...convert(ch));
      }
    }

    if (!TEI_SYMBOL_ELEMENTS.has(el.localName) && !getAttr(el, "xml:id")) {
      return childSymbols;
    }

    const range = spanToRange(lineStarts, text.length, el.startOffset, el.endOffset);
    const selectionRange = spanToRange(lineStarts, text.length, el.startOffset, el.openTagEndOffset);
    const xmlId = getAttrValue(el, "xml:id") ?? getAttrValue(el, "id");
    const name = xmlId ? `<${el.tagName} #${xmlId}>` : `<${el.tagName}>`;
    const detail = elementDetail(el);

    return [
      {
        name,
        ...(detail !== undefined ? { detail } : {}),
        kind: symbolKindForElement(el.localName),
        range,
        selectionRange,
        ...(childSymbols.length > 0 ? { children: childSymbols } : {}),
      },
    ];
  };

  const symbols: TeiLspDocumentSymbol[] = [];
  for (const root of doc.roots) {
    symbols.push(...convert(root));
  }
  return symbols;
}

function findInnermostElementAtOffset(roots: readonly TeiElementNode[], offset: number): TeiElementNode | null {
  let match: TeiElementNode | null = null;
  const walk = (el: TeiElementNode): void => {
    if (offset >= el.startOffset && offset <= el.endOffset) {
      match = el;
      for (const ch of el.children) {
        if (ch.kind === "element") walk(ch);
      }
    }
  };
  for (const r of roots) walk(r);
  return match;
}

function tokenAtAttrOffset(text: string, attr: TeiAttribute, offset: number): string {
  if (offset < attr.valueStartOffset || offset > attr.valueEndOffset) return "";
  const rawSlice = text.slice(attr.valueStartOffset, attr.valueEndOffset);
  const rel = offset - attr.valueStartOffset;
  const isTokenChar = (ch: string | undefined) => ch !== undefined && !/[\s"']/.test(ch);
  let s = rel;
  while (s > 0 && isTokenChar(rawSlice[s - 1])) s--;
  let e = rel;
  while (e < rawSlice.length && isTokenChar(rawSlice[e])) e++;
  return rawSlice.slice(s, e);
}

/**
 * Provides TEI P5 / EpiDoc hover documentation, witness resolution, and `#xml:id` previews.
 */
export function getTeiHover(text: string, position: TeiLspPosition): TeiLspHover | null {
  if (!text.trim()) return null;
  const doc = parseTeiXml(text);
  const lineStarts = buildLineStarts(text);
  const offset = positionToOffset(lineStarts, text, position);
  const el = findInnermostElementAtOffset(doc.roots, offset);
  if (!el) return null;

  const { idMap, witnessMap } = collectIdAndWitnessMaps(doc);
  const attrUnderCursor = el.attributes.find((a) => offset >= a.startOffset && offset <= a.endOffset);

  if (attrUnderCursor?.name === "wit") {
    const token = tokenAtAttrOffset(text, attrUnderCursor, offset);
    const siglum = (token || attrUnderCursor.value.trim().split(/\s+/)[0] || "").replace(/^#/, "");
    const witEl = siglum ? witnessMap.get(siglum) : undefined;
    const witText = witEl ? collectElementText(witEl).replace(/\s+/g, " ").trim() : undefined;
    const range = spanToRange(lineStarts, text.length, attrUnderCursor.startOffset, attrUnderCursor.endOffset);
    return {
      contents: {
        kind: "markdown",
        value: [
          `### TEI Witness \`#${siglum}\``,
          witText ? `**Description:** ${witText}` : '_Undeclared witness siglum (expected `<witness xml:id="...">`)._',
        ].join("\n\n"),
      },
      range,
    };
  }

  if (attrUnderCursor && (attrUnderCursor.name === "ref" || attrUnderCursor.name === "target")) {
    const token = tokenAtAttrOffset(text, attrUnderCursor, offset);
    const refVal = token || attrUnderCursor.value.trim().split(/\s+/)[0] || "";
    if (refVal.startsWith("#")) {
      const targetId = refVal.slice(1);
      const targetEl = idMap.get(targetId);
      const targetText = targetEl ? collectElementText(targetEl).replace(/\s+/g, " ").trim() : undefined;
      const range = spanToRange(lineStarts, text.length, attrUnderCursor.startOffset, attrUnderCursor.endOffset);
      return {
        contents: {
          kind: "markdown",
          value: [
            `### TEI Pointer \`#${targetId}\``,
            targetEl
              ? `Resolves to \`<${targetEl.tagName} xml:id="${targetId}">\`${targetText ? `: "${targetText}"` : ""}`
              : `_Unresolved internal reference \`#${targetId}\`._`,
          ].join("\n\n"),
        },
        range,
      };
    }
  }

  const lines: string[] = [`### TEI Element \`<${el.tagName}>\``];
  const docStr = TEI_ELEMENT_DOCS[el.localName];
  if (docStr) lines.push(docStr);

  if (el.attributes.length > 0) {
    lines.push("**Attributes:**");
    for (const a of el.attributes) {
      lines.push(`- \`@${a.name}\`: \`${a.value}\``);
    }
  }

  if (el.localName === "app") {
    const readings = el.children.filter(
      (c): c is TeiElementNode => c.kind === "element" && (c.localName === "lem" || c.localName === "rdg"),
    );
    if (readings.length > 0) {
      lines.push("**Apparatus Readings:**");
      for (const r of readings) {
        const wit = getAttrValue(r, "wit") ?? "";
        const txt = collectElementText(r).replace(/\s+/g, " ").trim();
        lines.push(`- \`<${r.localName}>\` ${wit ? `(${wit}) ` : ""}"${txt}"`);
      }
    }
  } else {
    const txt = collectElementText(el).replace(/\s+/g, " ").trim();
    if (txt.length > 0 && txt.length <= 160) {
      lines.push(`**Text:** ${txt}`);
    }
  }

  return {
    contents: { kind: "markdown", value: lines.join("\n\n") },
    range: spanToRange(lineStarts, text.length, el.startOffset, el.openTagEndOffset),
  };
}

/**
 * Provides context-aware completions for TEI elements, `@wit` witness sigla, and `#xml:id` references.
 */
export function getTeiCompletions(text: string, position: TeiLspPosition): TeiLspCompletionItem[] {
  const doc = text.trim() ? parseTeiXml(text) : { roots: [], parseErrors: [] };
  const lineStarts = buildLineStarts(text);
  const offset = positionToOffset(lineStarts, text, position);
  const { idMap, witnessMap } = collectIdAndWitnessMaps(doc);

  const prefixText = text.slice(Math.max(0, offset - 80), offset);
  if (/\bwit\s*=\s*["'][^"']*$/.test(prefixText)) {
    const items: TeiLspCompletionItem[] = [];
    for (const [id, witEl] of witnessMap.entries()) {
      const desc = collectElementText(witEl).replace(/\s+/g, " ").trim();
      items.push({
        label: `#${id}`,
        kind: 22,
        detail: desc || "TEI witness siglum",
        insertText: `#${id}`,
      });
    }
    return items;
  }

  if (/\b(?:ref|target)\s*=\s*["'][^"']*$/.test(prefixText)) {
    const items: TeiLspCompletionItem[] = [];
    for (const [id, targetEl] of idMap.entries()) {
      const desc = collectElementText(targetEl).replace(/\s+/g, " ").trim();
      items.push({
        label: `#${id}`,
        kind: 6,
        detail: `<${targetEl.tagName}>${desc ? ` — ${desc}` : ""}`,
        insertText: `#${id}`,
      });
    }
    return items;
  }

  const items: TeiLspCompletionItem[] = [];
  for (const tag of TEI_CORE_ELEMENTS) {
    const docStr = TEI_ELEMENT_DOCS[tag];
    items.push({
      label: tag,
      kind: 7,
      detail: "TEI P5 element",
      ...(docStr !== undefined ? { documentation: docStr } : {}),
      insertText: tag === "lb" || tag === "pb" || tag === "gap" ? `<${tag}/>` : `<${tag}></${tag}>`,
    });
  }

  const teiAttrs = ["xml:id", "wit", "ref", "target", "type", "n", "when", "reason", "unit", "quantity", "resp"];
  for (const attr of teiAttrs) {
    items.push({
      label: attr,
      kind: 10,
      detail: "TEI attribute",
      insertText: `${attr}=""`,
    });
  }

  return items;
}

/**
 * Resolves Go-to-Definition for TEI `@wit`, `@ref`, and `@target` internal `#id` pointers.
 */
export function getTeiDefinition(
  text: string,
  position: TeiLspPosition,
  uri = "file:///document.tei",
): TeiLspLocation | null {
  if (!text.trim()) return null;
  const doc = parseTeiXml(text);
  const lineStarts = buildLineStarts(text);
  const offset = positionToOffset(lineStarts, text, position);
  const el = findInnermostElementAtOffset(doc.roots, offset);
  if (!el) return null;

  const { idMap, witnessMap } = collectIdAndWitnessMaps(doc);
  const attr = el.attributes.find((a) => offset >= a.startOffset && offset <= a.endOffset);
  if (!attr) return null;

  const token = tokenAtAttrOffset(text, attr, offset);
  if (attr.name === "wit") {
    const siglum = (token || attr.value.trim().split(/\s+/)[0] || "").replace(/^#/, "");
    const target = siglum ? witnessMap.get(siglum) : undefined;
    if (!target) return null;
    return {
      uri,
      range: spanToRange(lineStarts, text.length, target.startOffset, target.openTagEndOffset),
    };
  }

  if (attr.name === "ref" || attr.name === "target") {
    const rawRef = token || attr.value.trim().split(/\s+/)[0] || "";
    if (!rawRef.startsWith("#")) return null;
    const target = idMap.get(rawRef.slice(1));
    if (!target) return null;
    return {
      uri,
      range: spanToRange(lineStarts, text.length, target.startOffset, target.openTagEndOffset),
    };
  }

  return null;
}
