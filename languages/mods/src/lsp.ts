// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Language Server Protocol (LSP) services for MODS XML (`@modelscript/mods`):
 * diagnostics, document symbols, hover documentation, and completions.
 */

import {
  childElements,
  collectElementText,
  getAttr,
  MODS_MARC_RELATOR_CODES,
  parseModsXml,
  type ModsElementNode,
} from "./ast.js";
import { lintModsModel } from "./lints.js";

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

const MODS_ELEMENT_DOCS: Array<{ tag: string; detail: string; doc: string }> = [
  {
    tag: "modsCollection",
    detail: "MODS record collection",
    doc: "Top-level container holding one or more `<mods>` bibliographic records.",
  },
  {
    tag: "mods",
    detail: "MODS bibliographic record",
    doc: "Root bibliographic description element requiring `<titleInfo>`/`<title>`.",
  },
  {
    tag: "titleInfo",
    detail: "Title container",
    doc: "Wraps title sub-elements (`<title>`, `<subTitle>`, `<nonSort>`) for a `<mods>` record.",
  },
  { tag: "title", detail: "Primary title", doc: "Core title of the described resource." },
  { tag: "subTitle", detail: "Subtitle", doc: "Secondary or explanatory portion of a title." },
  {
    tag: "name",
    detail: "Personal, corporate, or conference name",
    doc: "Entity associated with the resource (`@type`, `<namePart>`, `<role>`).",
  },
  { tag: "namePart", detail: "Name component", doc: 'Component of a `<name>` (`@type="family"`, `@type="given"`).' },
  {
    tag: "role",
    detail: "Contributor role",
    doc: "Container for `<roleTerm>` specifying the entity's relationship to the resource.",
  },
  {
    tag: "roleTerm",
    detail: "MARC relator code or term",
    doc: "Role designation using MARC relator codes (`aut`, `edt`, `trl`, `pbl`) or terms (`author`, `editor`).",
  },
  {
    tag: "originInfo",
    detail: "Publication / origin metadata",
    doc: "Groups `<publisher>`, `<place>`, `<dateIssued>`, and `<edition>`.",
  },
  {
    tag: "dateIssued",
    detail: "Publication date",
    doc: "Date the resource was published or issued (ISO 8601 / W3CDTF).",
  },
  { tag: "publisher", detail: "Publisher name", doc: "Name of the issuing entity or publisher." },
  {
    tag: "identifier",
    detail: "Standard identifier",
    doc: 'Identifier such as `@type="isbn"`, `issn`, `doi`, `uri`, or `local`.',
  },
  { tag: "genre", detail: "Resource genre", doc: "Term characterizing the style, form, or genre of the resource." },
  {
    tag: "relatedItem",
    detail: "Related bibliographic item",
    doc: 'Links host journal/series (`@type="host"`) or constituent items.',
  },
  {
    tag: "part",
    detail: "Host item citation part",
    doc: 'Specifies `<detail type="volume">`, `<detail type="issue">`, and `<extent unit="pages">`.',
  },
  { tag: "abstract", detail: "Resource summary", doc: "Abstract or summary of the resource's content." },
];

const COMMON_RELATOR_DOCS: Readonly<Record<string, string>> = {
  aut: "Author — person or organization chiefly responsible for intellectual/artistic content.",
  cre: "Creator — entity responsible for making the resource.",
  edt: "Editor — entity preparing a work for publication.",
  trl: "Translator — entity rendering a text from one language into another.",
  ctb: "Contributor — entity making a contribution to the work.",
  pbl: "Publisher — entity responsible for issuing the resource.",
  ill: "Illustrator — entity creating visual illustrations.",
};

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
  while (start > 0 && isIdent(line[start - 1] ?? "")) start--;
  let end = Math.min(position.character, line.length);
  while (end < line.length && isIdent(line[end] ?? "")) end++;

  if (end <= start) return null;
  return {
    word: line.slice(start, end),
    range: {
      start: { line: position.line, character: start },
      end: { line: position.line, character: end },
    },
  };
}

function elementToSymbol(el: ModsElementNode, content: string): LspDocumentSymbol {
  const fullRange = rangeFromOffsets(content, el.startOffset, el.endOffset);
  const selRange = rangeFromOffsets(content, el.startOffset, el.openTagEndOffset);

  const kids = childElements(el);
  let detail: string | undefined;
  if (el.localName === "mods") {
    const ti = kids.find((k) => k.localName === "titleInfo");
    const titleEl = ti ? childElements(ti).find((k) => k.localName === "title") : undefined;
    detail = titleEl ? collectElementText(titleEl) : getAttr(el, "ID")?.value;
  } else if (
    el.localName === "title" ||
    el.localName === "dateIssued" ||
    el.localName === "roleTerm" ||
    el.localName === "identifier"
  ) {
    const typeAttr = getAttr(el, "type")?.value;
    const text = collectElementText(el);
    detail = typeAttr ? `@type="${typeAttr}" ${text}` : text;
  } else if (el.localName === "name") {
    detail = kids
      .filter((k) => k.localName === "namePart")
      .map((k) => collectElementText(k))
      .filter(Boolean)
      .join(" ");
  }

  let kind = LspSymbolKind.Struct;
  if (el.localName === "modsCollection") kind = LspSymbolKind.Package;
  else if (el.localName === "mods") kind = LspSymbolKind.Class;
  else if (el.localName === "titleInfo" || el.localName === "originInfo" || el.localName === "relatedItem") {
    kind = LspSymbolKind.Object;
  } else if (
    el.localName === "title" ||
    el.localName === "dateIssued" ||
    el.localName === "identifier" ||
    el.localName === "roleTerm"
  ) {
    kind = LspSymbolKind.Property;
  }

  const children = kids.map((c) => elementToSymbol(c, content));
  return {
    name: `<${el.tagName}>`,
    detail: detail || undefined,
    kind,
    range: fullRange,
    selectionRange: selRange,
    children: children.length > 0 ? children : undefined,
  };
}

/**
 * Validates a MODS XML document and returns LSP diagnostics.
 */
export function validateMods(content: string, _uri: string = "record.mods"): LspDiagnostic[] {
  const doc = parseModsXml(content);
  const diags = lintModsModel(doc);
  return diags.map((d) => ({
    range: rangeFromOffsets(content, d.startOffset, d.endOffset),
    severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
    code: d.id,
    rule: d.rule,
    source: "modelscript-mods",
    message: d.message,
  }));
}

/**
 * Extracts hierarchical LSP document symbols for MODS bibliographic records.
 */
export function getModsDocumentSymbols(content: string, _uri: string = "record.mods"): LspDocumentSymbol[] {
  const doc = parseModsXml(content);
  return doc.roots.map((root) => elementToSymbol(root, content));
}

/**
 * Provides markdown hover documentation for MODS elements and MARC relator codes.
 */
export function getModsHover(
  content: string,
  position: LspPosition,
  _uri: string = "record.mods",
): LspHover | undefined {
  const hit = wordAtPosition(content, position);
  if (!hit) return undefined;

  const localWord = hit.word.includes(":") ? hit.word.slice(hit.word.indexOf(":") + 1) : hit.word;
  const elDoc = MODS_ELEMENT_DOCS.find((e) => e.tag === localWord);
  if (elDoc) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `### MODS Element \`<${elDoc.tag}>\`\n- **Role**: ${elDoc.detail}\n- ${elDoc.doc}`,
      },
    };
  }

  const relatorDoc = COMMON_RELATOR_DOCS[localWord.toLowerCase()];
  if (relatorDoc) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `### MARC Relator Code \`${localWord}\`\n${relatorDoc}`,
      },
    };
  }

  return undefined;
}

/**
 * Provides LSP completion items for MODS elements and MARC relator `<roleTerm>` values.
 */
export function getModsCompletions(
  content: string,
  position: LspPosition,
  _uri: string = "record.mods",
): LspCompletionItem[] {
  const hit = wordAtPosition(content, position);
  const prefix = hit ? hit.word.toLowerCase() : "";
  const lines = content.split(/\r?\n/);
  const lineText = lines[position.line] ?? "";
  const beforeCursor = lineText.slice(0, position.character);

  const items: LspCompletionItem[] = [];

  if (/<roleTerm\b[^>]*>[^<]*$/i.test(beforeCursor)) {
    const featured = ["aut", "cre", "edt", "trl", "ctb", "pbl", "ill", ...MODS_MARC_RELATOR_CODES];
    const seen = new Set<string>();
    for (const code of featured) {
      if (seen.has(code) || (prefix && !code.startsWith(prefix))) continue;
      seen.add(code);
      items.push({
        label: code,
        kind: 12,
        detail: COMMON_RELATOR_DOCS[code] ?? "MARC relator code",
      });
    }
    return items;
  }

  for (const el of MODS_ELEMENT_DOCS) {
    if (prefix && !el.tag.toLowerCase().startsWith(prefix)) continue;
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
