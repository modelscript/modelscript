// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Language Server Protocol (LSP) services for OGC CityGML 2.0/3.0 (`@modelscript/citygml`):
 * diagnostics, document symbols, hover documentation, and completions.
 */

import { collectElementText, getAttr, parseCityGmlXml, type CityGmlElementNode } from "./ast.js";
import { lintCityGmlModel } from "./lints.js";

export interface LspPosition {
  line: number;
  character: number;
}

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

export enum LspSymbolKind {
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
  Object = 19,
  Struct = 23,
}

export interface LspDocumentSymbol {
  name: string;
  detail?: string | undefined;
  kind: LspSymbolKind;
  range: LspRange;
  selectionRange: LspRange;
  children?: LspDocumentSymbol[] | undefined;
}

export interface LspDiagnostic {
  range: LspRange;
  severity: 1 | 2 | 3 | 4;
  code: string;
  rule: string;
  source: string;
  message: string;
}

export interface LspHover {
  contents: {
    kind: "markdown" | "plaintext";
    value: string;
  };
  range?: LspRange | undefined;
}

export interface LspCompletionItem {
  label: string;
  kind: number;
  detail?: string | undefined;
  documentation?: string | undefined;
  insertText?: string | undefined;
}

const CITYGML_ELEMENT_DOCS: Array<{ tag: string; detail: string; doc: string }> = [
  {
    tag: "CityModel",
    detail: "Root CityGML model",
    doc: "Top-level OGC CityGML 2.0/3.0 container holding `<cityObjectMember>` features.",
  },
  {
    tag: "cityObjectMember",
    detail: "City object member",
    doc: "Associates a top-level city object such as `<Building>` with `<CityModel>`.",
  },
  {
    tag: "Building",
    detail: "CityGML Building feature",
    doc: "Architectural / HBIM building object with `<measuredHeight>` and `<lod1Solid>`..`<lod4Solid>` geometry.",
  },
  {
    tag: "measuredHeight",
    detail: "Building measured height",
    doc: 'Non-negative measured vertical height (`uom="m"`) of a `<Building>`.',
  },
  {
    tag: "lod1Solid",
    detail: "LoD1 prismatic solid",
    doc: "Coarse extruded block representation (`<gml:Solid>`) at CityGML Level of Detail 1.",
  },
  {
    tag: "lod2Solid",
    detail: "LoD2 roof/wall solid",
    doc: "Generalized roof-shape and exterior boundary solid representation at Level of Detail 2.",
  },
  {
    tag: "lod3Solid",
    detail: "LoD3 architectural solid",
    doc: "Detailed architectural exterior solid with openings and façade relief at Level of Detail 3.",
  },
  {
    tag: "lod4Solid",
    detail: "LoD4 interior/exterior solid",
    doc: "CityGML 2.0 interior + exterior solid representation at Level of Detail 4.",
  },
  {
    tag: "Solid",
    detail: "GML 3D Solid",
    doc: "Three-dimensional volumetric boundary representation defined by an `<exterior>` shell.",
  },
  {
    tag: "CompositeSurface",
    detail: "GML CompositeSurface",
    doc: "Connected collection of `<surfaceMember>` boundary faces.",
  },
  { tag: "surfaceMember", detail: "GML surface member", doc: "Wrapper containing a boundary `<Polygon>` surface." },
  {
    tag: "Polygon",
    detail: "GML planar polygon",
    doc: "Planar 3D face defined by an `<exterior>` `<LinearRing>` and optional `<interior>` holes.",
  },
  {
    tag: "exterior",
    detail: "GML exterior boundary",
    doc: "Outer shell of a `<Solid>` or outer boundary ring of a `<Polygon>`.",
  },
  {
    tag: "LinearRing",
    detail: "GML closed 3D ring",
    doc: "Closed polyline loop whose first and last 3D vertices must coincide.",
  },
  {
    tag: "posList",
    detail: "GML 3D coordinate list",
    doc: "Space-delimited 3D coordinate sequence (`x y z ...`, `length % 3 === 0`, >= 12 values for a closed ring).",
  },
  {
    tag: "yearOfConstruction",
    detail: "Construction year",
    doc: "Historic construction year metadata for HBIM heritage buildings.",
  },
];

function offsetToPosition(content: string, offset: number): LspPosition {
  const clamped = Math.max(0, Math.min(offset, content.length));
  let line = 0;
  let lineStart = 0;
  for (let i = 0; i < clamped; i++) {
    if (content.charCodeAt(i) === 10) {
      line++;
      lineStart = i + 1;
    }
  }
  return { line, character: clamped - lineStart };
}

function rangeFromOffsets(content: string, startOffset: number, endOffset: number): LspRange {
  return {
    start: offsetToPosition(content, startOffset),
    end: offsetToPosition(content, Math.max(startOffset, endOffset)),
  };
}

function wordAtPosition(content: string, position: LspPosition): { word: string; range: LspRange } | null {
  const lines = content.split(/\r?\n/);
  const line = lines[position.line];
  if (line === undefined) return null;

  const isIdent = (ch: string): boolean => /[A-Za-z0-9_:-]/.test(ch);
  let start = Math.min(position.character, line.length);
  while (start > 0 && isIdent(line.charAt(start - 1))) start--;
  let end = Math.min(position.character, line.length);
  while (end < line.length && isIdent(line.charAt(end))) end++;

  if (end <= start) return null;
  return {
    word: line.slice(start, end),
    range: {
      start: { line: position.line, character: start },
      end: { line: position.line, character: end },
    },
  };
}

function childElements(el: CityGmlElementNode): CityGmlElementNode[] {
  return el.children.filter((c): c is CityGmlElementNode => c.kind === "element");
}

function elementToSymbol(el: CityGmlElementNode, content: string): LspDocumentSymbol {
  const fullRange = rangeFromOffsets(content, el.startOffset, el.endOffset);
  const selRange = rangeFromOffsets(content, el.startOffset, el.openTagEndOffset);

  const gmlId = getAttr(el, "gml:id")?.value ?? getAttr(el, "id")?.value;
  const kids = childElements(el);
  let detail: string | undefined;

  if (el.localName === "Building") {
    const nameEl = kids.find((k) => k.localName === "name");
    const heightEl = kids.find((k) => k.localName === "measuredHeight");
    const nameText = nameEl ? collectElementText(nameEl) : undefined;
    const heightText = heightEl ? collectElementText(heightEl) : undefined;
    const parts: string[] = [];
    if (gmlId) parts.push(`#${gmlId}`);
    if (nameText) parts.push(nameText);
    if (heightText) parts.push(`h=${heightText}m`);
    detail = parts.join(" · ") || undefined;
  } else if (el.localName === "measuredHeight" || el.localName === "name" || el.localName === "yearOfConstruction") {
    detail = collectElementText(el) || undefined;
  } else if (gmlId) {
    detail = `#${gmlId}`;
  }

  let kind = LspSymbolKind.Struct;
  if (el.localName === "CityModel") kind = LspSymbolKind.Package;
  else if (el.localName === "cityObjectMember") kind = LspSymbolKind.Namespace;
  else if (el.localName === "Building") kind = LspSymbolKind.Class;
  else if (/^lod[1-4]Solid$/i.test(el.localName) || el.localName === "Solid") kind = LspSymbolKind.Object;
  else if (el.localName === "Polygon" || el.localName === "LinearRing") kind = LspSymbolKind.Interface;
  else if (el.localName === "measuredHeight" || el.localName === "posList") kind = LspSymbolKind.Property;

  const children = kids.map((c) => elementToSymbol(c, content));
  return {
    name: `<${el.tagName}>`,
    detail,
    kind,
    range: fullRange,
    selectionRange: selRange,
    children: children.length > 0 ? children : undefined,
  };
}

/**
 * Validates a CityGML XML document and returns LSP diagnostics.
 */
export function validateCityGml(content: string, _uri: string = "model.citygml"): LspDiagnostic[] {
  const doc = parseCityGmlXml(content);
  const diags = lintCityGmlModel(doc);
  return diags.map((d) => ({
    range: rangeFromOffsets(content, d.startOffset, d.endOffset),
    severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
    code: d.id,
    rule: d.rule,
    source: "modelscript-citygml",
    message: d.message,
  }));
}

/**
 * Extracts hierarchical LSP document symbols for CityGML 3D/HBIM models.
 */
export function getCityGmlDocumentSymbols(content: string, _uri: string = "model.citygml"): LspDocumentSymbol[] {
  const doc = parseCityGmlXml(content);
  return doc.roots.map((root) => elementToSymbol(root, content));
}

/**
 * Provides markdown hover documentation for CityGML and GML elements.
 */
export function getCityGmlHover(
  content: string,
  position: LspPosition,
  _uri: string = "model.citygml",
): LspHover | undefined {
  const hit = wordAtPosition(content, position);
  if (!hit) return undefined;

  const localWord = hit.word.includes(":") ? hit.word.slice(hit.word.indexOf(":") + 1) : hit.word;
  const elDoc = CITYGML_ELEMENT_DOCS.find((e) => e.tag === localWord);
  if (elDoc) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `### CityGML Element \`<${elDoc.tag}>\`\n- **Role**: ${elDoc.detail}\n- ${elDoc.doc}`,
      },
    };
  }

  return undefined;
}

/**
 * Provides LSP completion items for CityGML 2.0/3.0 and GML geometry elements.
 */
export function getCityGmlCompletions(
  content: string,
  position: LspPosition,
  _uri: string = "model.citygml",
): LspCompletionItem[] {
  const hit = wordAtPosition(content, position);
  const prefix = hit ? hit.word.toLowerCase() : "";
  const localPrefix = prefix.includes(":") ? prefix.slice(prefix.indexOf(":") + 1) : prefix;

  const items: LspCompletionItem[] = [];
  for (const el of CITYGML_ELEMENT_DOCS) {
    if (localPrefix && !el.tag.toLowerCase().startsWith(localPrefix)) continue;
    items.push({
      label: el.tag,
      kind: 14,
      detail: el.detail,
      documentation: el.doc,
      insertText: `<${el.tag}></${el.tag}>`,
    });
  }

  return items;
}
