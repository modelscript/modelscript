// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Language Server Protocol (LSP) services for EAD3 XML (`@modelscript/ead3`):
 * diagnostics, document symbols, hover documentation, and completions.
 */

import {
  collectElementText,
  EAD3_COMPONENT_TAGS,
  EAD3_LEVEL_VALUES,
  getAttr,
  parseEad3Xml,
  type Ead3ElementNode,
} from "./ast.js";
import { lintEad3Model } from "./lints.js";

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

const EAD3_ELEMENT_DOCS: Array<{ tag: string; detail: string; doc: string }> = [
  {
    tag: "ead",
    detail: "Root EAD3 finding aid",
    doc: "Top-level Encoded Archival Description 3 wrapper containing `<control>` and `<archdesc>`.",
  },
  {
    tag: "control",
    detail: "Control metadata block",
    doc: "Required administrative metadata describing the finding aid itself (`<recordid>`, `<filedesc>`).",
  },
  { tag: "recordid", detail: "Record identifier", doc: "Unique identifier for the EAD3 finding aid document." },
  {
    tag: "filedesc",
    detail: "File description",
    doc: "Bibliographic description of the encoded archival finding aid (`<titlestmt>`, `<publicationstmt>`).",
  },
  {
    tag: "titlestmt",
    detail: "Title statement",
    doc: "Groups title and author information (`<titleproper>`) for the finding aid.",
  },
  { tag: "titleproper", detail: "Proper title", doc: "Official title of the archival finding aid." },
  {
    tag: "archdesc",
    detail: "Archival description",
    doc: "Describes the top-level archival unit (`@level`, `<did>`, `<dsc>`).",
  },
  {
    tag: "did",
    detail: "Descriptive identification",
    doc: "Core identifying elements (`<unittitle>`, `<unitdate>`, `<unitid>`, `<physdesc>`) for `<archdesc>` or `<c>`.",
  },
  {
    tag: "unittitle",
    detail: "Unit title",
    doc: "Name or title of the described archival fonds, series, file, or item.",
  },
  {
    tag: "unitdate",
    detail: "Unit date",
    doc: "Creation or accumulation dates of the described archival materials (`@normal`).",
  },
  { tag: "unitid", detail: "Unit identifier", doc: "Reference code or shelfmark for the archival unit." },
  {
    tag: "dsc",
    detail: "Description of subordinate components",
    doc: "Container for hierarchical archival component elements (`<c>` or `<c01>`..`<c12>`).",
  },
  { tag: "c", detail: "Archival component", doc: "Unnumbered hierarchical archival component (`@level`, `<did>`)." },
  { tag: "c01", detail: "Level 1 archival component", doc: "Numbered level-1 archival component inside `<dsc>`." },
  {
    tag: "c02",
    detail: "Level 2 archival component",
    doc: "Numbered level-2 archival component nested inside `<c01>`.",
  },
  {
    tag: "c03",
    detail: "Level 3 archival component",
    doc: "Numbered level-3 archival component nested inside `<c02>`.",
  },
  {
    tag: "c04",
    detail: "Level 4 archival component",
    doc: "Numbered level-4 archival component nested inside `<c03>`.",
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

function childElements(el: Ead3ElementNode): Ead3ElementNode[] {
  return el.children.filter((c): c is Ead3ElementNode => c.kind === "element");
}

function findUnitTitle(el: Ead3ElementNode): string | undefined {
  const did = childElements(el).find((k) => k.localName === "did");
  if (!did) return undefined;
  const title = childElements(did).find((k) => k.localName === "unittitle");
  return title ? collectElementText(title) : undefined;
}

function elementToSymbol(el: Ead3ElementNode, content: string): LspDocumentSymbol {
  const fullRange = rangeFromOffsets(content, el.startOffset, el.endOffset);
  const selRange = rangeFromOffsets(content, el.startOffset, el.openTagEndOffset);

  const levelAttr = getAttr(el, "level")?.value;
  const unitTitle = findUnitTitle(el);
  let detail: string | undefined;
  if (
    el.localName === "recordid" ||
    el.localName === "unittitle" ||
    el.localName === "unitdate" ||
    el.localName === "titleproper"
  ) {
    detail = collectElementText(el);
  } else if (levelAttr && unitTitle) {
    detail = `[${levelAttr}] ${unitTitle}`;
  } else if (levelAttr) {
    detail = `@level="${levelAttr}"`;
  } else if (unitTitle) {
    detail = unitTitle;
  }

  let kind = LspSymbolKind.Struct;
  if (el.localName === "ead") kind = LspSymbolKind.Package;
  else if (el.localName === "control" || el.localName === "dsc") kind = LspSymbolKind.Namespace;
  else if (el.localName === "archdesc" || EAD3_COMPONENT_TAGS.has(el.localName)) kind = LspSymbolKind.Class;
  else if (el.localName === "did") kind = LspSymbolKind.Object;
  else if (el.localName === "unittitle" || el.localName === "unitdate" || el.localName === "recordid") {
    kind = LspSymbolKind.Property;
  }

  const children = childElements(el).map((c) => elementToSymbol(c, content));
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
 * Validates an EAD3 XML document and returns LSP diagnostics.
 */
export function validateEad3(content: string, _uri: string = "finding-aid.ead"): LspDiagnostic[] {
  const doc = parseEad3Xml(content);
  const diags = lintEad3Model(doc);
  return diags.map((d) => ({
    range: rangeFromOffsets(content, d.startOffset, d.endOffset),
    severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
    code: d.id,
    rule: d.rule,
    source: "modelscript-ead3",
    message: d.message,
  }));
}

/**
 * Extracts hierarchical LSP document symbols for EAD3 archival finding aids.
 */
export function getEad3DocumentSymbols(content: string, _uri: string = "finding-aid.ead"): LspDocumentSymbol[] {
  const doc = parseEad3Xml(content);
  return doc.roots.map((root) => elementToSymbol(root, content));
}

/**
 * Provides markdown hover documentation for EAD3 elements and `@level` values.
 */
export function getEad3Hover(
  content: string,
  position: LspPosition,
  _uri: string = "finding-aid.ead",
): LspHover | undefined {
  const hit = wordAtPosition(content, position);
  if (!hit) return undefined;

  const localWord = hit.word.includes(":") ? hit.word.slice(hit.word.indexOf(":") + 1) : hit.word;
  const elDoc = EAD3_ELEMENT_DOCS.find((e) => e.tag === localWord);
  if (elDoc) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `### EAD3 Element \`<${elDoc.tag}>\`\n- **Role**: ${elDoc.detail}\n- ${elDoc.doc}`,
      },
    };
  }

  if (EAD3_LEVEL_VALUES.includes(localWord as (typeof EAD3_LEVEL_VALUES)[number])) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `### EAD3 Archival Level \`${localWord}\`\nValid \`@level\` attribute value for \`<archdesc>\` and \`<c>\`/\`<c01>\`..\`<c12>\` components.`,
      },
    };
  }

  if (localWord === "level") {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `### EAD3 Attribute \`@level\`\nAllowed values: ${EAD3_LEVEL_VALUES.map((v) => `\`${v}\``).join(", ")}.`,
      },
    };
  }

  return undefined;
}

/**
 * Provides LSP completion items for EAD3 elements and `@level` attribute values.
 */
export function getEad3Completions(
  content: string,
  position: LspPosition,
  _uri: string = "finding-aid.ead",
): LspCompletionItem[] {
  const hit = wordAtPosition(content, position);
  const prefix = hit ? hit.word.toLowerCase() : "";
  const lines = content.split(/\r?\n/);
  const lineText = lines[position.line] ?? "";
  const beforeCursor = lineText.slice(0, position.character);

  const items: LspCompletionItem[] = [];

  // Inside level="..." attribute value
  if (/level\s*=\s*["'][^"']*$/i.test(beforeCursor)) {
    for (const lvl of EAD3_LEVEL_VALUES) {
      if (prefix && !lvl.startsWith(prefix)) continue;
      items.push({
        label: lvl,
        kind: 12,
        detail: "EAD3 @level value",
      });
    }
    return items;
  }

  for (const el of EAD3_ELEMENT_DOCS) {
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
