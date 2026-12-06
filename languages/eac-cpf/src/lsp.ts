// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Language Server Protocol (LSP) services for EAC-CPF XML (`@modelscript/eac-cpf`):
 * diagnostics, document symbols, hover documentation, and completions.
 */

import { collectElementText, EAC_CPF_ENTITY_TYPES, parseEacCpfXml, type EacCpfElementNode } from "./ast.js";
import { lintEacCpfModel } from "./lints.js";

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

const EAC_CPF_ELEMENT_DOCS: Array<{ tag: string; detail: string; doc: string }> = [
  {
    tag: "eac-cpf",
    detail: "Root EAC-CPF element",
    doc: "Top-level Encoded Archival Context authority record containing `<control>` and `<cpfDescription>`.",
  },
  {
    tag: "control",
    detail: "Control metadata block",
    doc: "Required administrative control metadata (`<recordId>`, `<maintenanceStatus>`, `<maintenanceAgency>`).",
  },
  {
    tag: "recordId",
    detail: "Authority record identifier",
    doc: "Unique identifier for the EAC-CPF authority record.",
  },
  {
    tag: "maintenanceStatus",
    detail: "Maintenance status",
    doc: "Current editorial status of the authority record (e.g. `new`, `revised`, `derived`).",
  },
  {
    tag: "maintenanceAgency",
    detail: "Maintenance agency",
    doc: "Institution or agency responsible for maintaining the EAC-CPF record.",
  },
  {
    tag: "cpfDescription",
    detail: "CPF entity description",
    doc: "Describes the corporate body, person, or family (`<identity>`, `<description>`, `<relations>`).",
  },
  {
    tag: "identity",
    detail: "Entity identity block",
    doc: "Required identifying elements (`<entityType>`, `<nameEntry>`) for the CPF entity.",
  },
  {
    tag: "entityType",
    detail: "CPF entity type",
    doc: "Classifies the authority entity: `person`, `corporateBody`, or `family`.",
  },
  {
    tag: "nameEntry",
    detail: "Authorized or variant name",
    doc: "Authorized or variant form of the entity's name (`<part>`).",
  },
  {
    tag: "part",
    detail: "Name component",
    doc: "Sub-component of a `<nameEntry>` (e.g. surname, forename, corporate unit).",
  },
  {
    tag: "description",
    detail: "Biographical / historical description",
    doc: "Contextual description (`<existDates>`, `<biogHist>`, `<places>`, `<functions>`).",
  },
  {
    tag: "existDates",
    detail: "Dates of existence",
    doc: "Active dates or lifespan of the person, corporate body, or family (`<dateRange>`, `<date>`).",
  },
  {
    tag: "dateRange",
    detail: "Existence date range",
    doc: "Bounded date span containing `<fromDate>` and `<toDate>`.",
  },
  { tag: "fromDate", detail: "Start date", doc: "Beginning date of existence (`@standardDate` in ISO 8601)." },
  { tag: "toDate", detail: "End date", doc: "Ending date of existence (`@standardDate` in ISO 8601)." },
  {
    tag: "biogHist",
    detail: "Biographical or historical note",
    doc: "Narrative biography or institutional history (`<p>`).",
  },
  {
    tag: "relations",
    detail: "Related entities and resources",
    doc: "Container for `<cpfRelation>` and `<resourceRelation>` links.",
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

function childElements(el: EacCpfElementNode): EacCpfElementNode[] {
  return el.children.filter((c): c is EacCpfElementNode => c.kind === "element");
}

function elementToSymbol(el: EacCpfElementNode, content: string): LspDocumentSymbol {
  const fullRange = rangeFromOffsets(content, el.startOffset, el.endOffset);
  const selRange = rangeFromOffsets(content, el.startOffset, el.openTagEndOffset);

  const kids = childElements(el);
  let detail: string | undefined;
  if (
    el.localName === "recordId" ||
    el.localName === "entityType" ||
    el.localName === "nameEntry" ||
    el.localName === "fromDate" ||
    el.localName === "toDate"
  ) {
    detail = collectElementText(el);
  } else if (el.localName === "identity") {
    const et = kids.find((k) => k.localName === "entityType");
    const ne = kids.find((k) => k.localName === "nameEntry");
    const etText = et ? collectElementText(et) : "";
    const neText = ne ? collectElementText(ne) : "";
    detail = [etText, neText].filter(Boolean).join(" — ") || undefined;
  }

  let kind = LspSymbolKind.Struct;
  if (el.localName === "eac-cpf") kind = LspSymbolKind.Package;
  else if (el.localName === "control" || el.localName === "description") kind = LspSymbolKind.Namespace;
  else if (el.localName === "cpfDescription" || el.localName === "identity") kind = LspSymbolKind.Class;
  else if (el.localName === "existDates" || el.localName === "dateRange") kind = LspSymbolKind.Object;
  else if (
    el.localName === "recordId" ||
    el.localName === "entityType" ||
    el.localName === "nameEntry" ||
    el.localName === "fromDate" ||
    el.localName === "toDate"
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
 * Validates an EAC-CPF XML document and returns LSP diagnostics.
 */
export function validateEacCpf(content: string, _uri: string = "authority.eac"): LspDiagnostic[] {
  const doc = parseEacCpfXml(content);
  const diags = lintEacCpfModel(doc);
  return diags.map((d) => ({
    range: rangeFromOffsets(content, d.startOffset, d.endOffset),
    severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
    code: d.id,
    rule: d.rule,
    source: "modelscript-eac-cpf",
    message: d.message,
  }));
}

/**
 * Extracts hierarchical LSP document symbols for EAC-CPF archival authority records.
 */
export function getEacCpfDocumentSymbols(content: string, _uri: string = "authority.eac"): LspDocumentSymbol[] {
  const doc = parseEacCpfXml(content);
  return doc.roots.map((root) => elementToSymbol(root, content));
}

/**
 * Provides markdown hover documentation for EAC-CPF elements and `<entityType>` values.
 */
export function getEacCpfHover(
  content: string,
  position: LspPosition,
  _uri: string = "authority.eac",
): LspHover | undefined {
  const hit = wordAtPosition(content, position);
  if (!hit) return undefined;

  const localWord = hit.word.includes(":") ? hit.word.slice(hit.word.indexOf(":") + 1) : hit.word;
  const elDoc = EAC_CPF_ELEMENT_DOCS.find((e) => e.tag === localWord);
  if (elDoc) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `### EAC-CPF Element \`<${elDoc.tag}>\`\n- **Role**: ${elDoc.detail}\n- ${elDoc.doc}`,
      },
    };
  }

  if (EAC_CPF_ENTITY_TYPES.includes(localWord as (typeof EAC_CPF_ENTITY_TYPES)[number])) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `### EAC-CPF Entity Type \`${localWord}\`\nValid \`<entityType>\` value (one of ${EAC_CPF_ENTITY_TYPES.map((v) => `\`${v}\``).join(", ")}).`,
      },
    };
  }

  return undefined;
}

/**
 * Provides LSP completion items for EAC-CPF elements and `<entityType>` values.
 */
export function getEacCpfCompletions(
  content: string,
  position: LspPosition,
  _uri: string = "authority.eac",
): LspCompletionItem[] {
  const hit = wordAtPosition(content, position);
  const prefix = hit ? hit.word.toLowerCase() : "";
  const lines = content.split(/\r?\n/);
  const lineText = lines[position.line] ?? "";
  const beforeCursor = lineText.slice(0, position.character);

  const items: LspCompletionItem[] = [];

  if (/<entityType\b[^>]*>[^<]*$/i.test(beforeCursor)) {
    for (const et of EAC_CPF_ENTITY_TYPES) {
      if (prefix && !et.toLowerCase().startsWith(prefix)) continue;
      items.push({
        label: et,
        kind: 12,
        detail: "EAC-CPF <entityType> value",
      });
    }
    return items;
  }

  for (const el of EAC_CPF_ELEMENT_DOCS) {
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
