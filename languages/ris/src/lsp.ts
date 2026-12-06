// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Language Server Protocol (LSP) services for RIS (`@modelscript/ris`):
 * diagnostics, document symbols, hover documentation, and completions.
 */

import { parseRisSource, RIS_REFERENCE_TYPES } from "./ast.js";
import { lintRisDatabase } from "./lints.js";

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

const RIS_TAG_DOCS: ReadonlyArray<{ tag: string; detail: string; doc: string }> = [
  {
    tag: "TY",
    detail: "Type of reference",
    doc: "Must be the first tag in every RIS record (e.g. `JOUR`, `BOOK`, `CONF`, `THES`).",
  },
  { tag: "ER", detail: "End of reference", doc: "Required terminator tag closing a RIS record." },
  { tag: "TI", detail: "Primary title", doc: "Primary title of the referenced work." },
  { tag: "T1", detail: "Primary title (alias)", doc: "Primary title of the work." },
  { tag: "T2", detail: "Secondary title", doc: "Journal, book, or series title (`container-title`)." },
  { tag: "AU", detail: "Author", doc: "Primary author in `Last, First[, Suffix]` format (repeatable)." },
  { tag: "A1", detail: "Primary author", doc: "Primary author (alias for `AU`)." },
  { tag: "A2", detail: "Secondary author / editor", doc: "Secondary author or book/proceedings editor." },
  { tag: "ED", detail: "Editor", doc: "Editor of the volume or collection." },
  { tag: "PY", detail: "Publication year", doc: "Publication year/date formatted as `YYYY` or `YYYY/MM/DD/`." },
  { tag: "Y1", detail: "Primary date", doc: "Primary publication date (`YYYY/MM/DD/`)." },
  { tag: "JO", detail: "Journal name", doc: "Abbreviated or full journal title." },
  { tag: "JF", detail: "Journal full name", doc: "Full periodical name." },
  { tag: "VL", detail: "Volume number", doc: "Volume number of journal or multi-volume work." },
  { tag: "IS", detail: "Issue number", doc: "Issue or number within a volume." },
  { tag: "SP", detail: "Start page", doc: "First page of the article or chapter." },
  { tag: "EP", detail: "End page", doc: "Last page of the article or chapter." },
  { tag: "PB", detail: "Publisher", doc: "Publisher name." },
  { tag: "CY", detail: "Place published", doc: "City or place of publication." },
  { tag: "DO", detail: "DOI", doc: "Digital Object Identifier." },
  { tag: "SN", detail: "ISSN / ISBN", doc: "International Standard Serial or Book Number." },
  { tag: "UR", detail: "URL", doc: "Web address for the resource." },
  { tag: "AB", detail: "Abstract", doc: "Abstract or summary text." },
  { tag: "KW", detail: "Keywords", doc: "Subject keyword or descriptor (repeatable)." },
  { tag: "ID", detail: "Reference ID", doc: "Citation or database identifier for the record." },
  { tag: "N1", detail: "Notes", doc: "General bibliographic notes." },
];

const RIS_TYPE_DOCS: Readonly<Record<string, string>> = {
  JOUR: "Journal Article",
  BOOK: "Whole Book / Monograph",
  CHAP: "Book Chapter / Section",
  CONF: "Conference Proceedings",
  CPAPER: "Conference Paper",
  THES: "Thesis or Dissertation",
  RPRT: "Technical Report",
  ELEC: "Web Page / Electronic Citation",
  MANSCPT: "Manuscript",
  MGZN: "Magazine Article",
  NEWS: "Newspaper Article",
  GEN: "Generic Document",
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

  const isIdent = (ch: string): boolean => /[A-Za-z0-9]/.test(ch);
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

/**
 * Validates a RIS document and returns LSP diagnostics.
 */
export function validateRis(content: string, _uri: string = "references.ris"): LspDiagnostic[] {
  const db = parseRisSource(content);
  const diags = lintRisDatabase(db);
  return diags.map((d) => ({
    range: rangeFromOffsets(content, d.startOffset, d.endOffset),
    severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
    code: d.id,
    rule: d.rule,
    source: "modelscript-ris",
    message: d.message,
  }));
}

/**
 * Extracts hierarchical LSP document symbols for RIS bibliographic records.
 */
export function getRisDocumentSymbols(content: string, _uri: string = "references.ris"): LspDocumentSymbol[] {
  const db = parseRisSource(content);
  return db.records.map((rec, idx) => {
    const titleField = rec.fields.find((f) => f.tag === "TI" || f.tag === "T1");
    const idField = rec.fields.find((f) => f.tag === "ID");
    const headField = rec.fields[0];
    const name = rec.refType ? `TY - ${rec.refType}` : `Record #${idx + 1}`;
    const detail = titleField?.value || idField?.value;

    const children: LspDocumentSymbol[] = rec.fields.map((f) => {
      const rng = rangeFromOffsets(content, f.startOffset, f.endOffset);
      return {
        name: f.tag,
        detail: f.value || undefined,
        kind: LspSymbolKind.Property,
        range: rng,
        selectionRange: rng,
      };
    });

    return {
      name,
      detail: detail || undefined,
      kind: LspSymbolKind.Struct,
      range: rangeFromOffsets(content, rec.startOffset, rec.endOffset),
      selectionRange: headField
        ? rangeFromOffsets(content, headField.startOffset, headField.endOffset)
        : rangeFromOffsets(content, rec.startOffset, rec.endOffset),
      children,
    };
  });
}

/**
 * Provides markdown hover documentation for RIS tags and `TY` reference type codes.
 */
export function getRisHover(
  content: string,
  position: LspPosition,
  _uri: string = "references.ris",
): LspHover | undefined {
  const hit = wordAtPosition(content, position);
  if (!hit) return undefined;

  const lines = content.split(/\r?\n/);
  const lineText = lines[position.line] ?? "";
  const isTagPos = hit.range.start.character === 0 && /^[A-Z0-9]{2} {2}-/.test(lineText);

  if (isTagPos) {
    const tagDoc = RIS_TAG_DOCS.find((t) => t.tag === hit.word);
    if (tagDoc) {
      return {
        range: hit.range,
        contents: {
          kind: "markdown",
          value: `### RIS Tag \`${tagDoc.tag}\` — ${tagDoc.detail}\n${tagDoc.doc}`,
        },
      };
    }
  }

  const typeDoc = RIS_TYPE_DOCS[hit.word.toUpperCase()];
  if (typeDoc && /^TY {2}- /.test(lineText)) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `### RIS Reference Type \`${hit.word.toUpperCase()}\`\n${typeDoc}.`,
      },
    };
  }

  const fallbackTag = RIS_TAG_DOCS.find((t) => t.tag === hit.word);
  if (fallbackTag) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `### RIS Tag \`${fallbackTag.tag}\` — ${fallbackTag.detail}\n${fallbackTag.doc}`,
      },
    };
  }

  return undefined;
}

/**
 * Provides LSP completion items for RIS tags and `TY` reference types.
 */
export function getRisCompletions(
  content: string,
  position: LspPosition,
  _uri: string = "references.ris",
): LspCompletionItem[] {
  const hit = wordAtPosition(content, position);
  const prefix = hit ? hit.word.toUpperCase() : "";
  const lines = content.split(/\r?\n/);
  const lineText = lines[position.line] ?? "";
  const beforeCursor = lineText.slice(0, position.character);

  const items: LspCompletionItem[] = [];

  if (/^TY {2}- [A-Z0-9]*$/i.test(beforeCursor)) {
    for (const refType of RIS_REFERENCE_TYPES) {
      if (prefix && !refType.startsWith(prefix)) continue;
      items.push({
        label: refType,
        kind: 12,
        detail: RIS_TYPE_DOCS[refType] ?? "RIS reference type",
      });
    }
    return items;
  }

  for (const tag of RIS_TAG_DOCS) {
    if (prefix && !tag.tag.startsWith(prefix)) continue;
    items.push({
      label: tag.tag,
      kind: 14,
      detail: tag.detail,
      documentation: tag.doc,
      insertText: tag.tag === "ER" ? "ER  - " : `${tag.tag}  - `,
    });
  }

  return items;
}
