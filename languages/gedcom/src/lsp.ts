// SPDX-License-Identifier: AGPL-3.0-or-later

import { lintGedcomSource, parseGedcomLines, type ParsedGedcomLine } from "./lints.js";

export interface LspPosition {
  line: number;
  character: number;
}

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

export interface LspLocation {
  uri: string;
  range: LspRange;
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
  Number = 16,
  Object = 19,
  Key = 20,
  Struct = 23,
  Event = 24,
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

function offsetToPosition(source: string, offset: number): LspPosition {
  const clamped = Math.max(0, Math.min(offset, source.length));
  let line = 0;
  let lastLineStart = 0;
  for (let i = 0; i < clamped; i++) {
    if (source.charCodeAt(i) === 10) {
      line++;
      lastLineStart = i + 1;
    }
  }
  return { line, character: clamped - lastLineStart };
}

function positionToOffset(source: string, posOrOffset: LspPosition | number): number {
  if (typeof posOrOffset === "number") {
    return Math.max(0, Math.min(posOrOffset, source.length));
  }
  const lines = source.split("\n");
  let offset = 0;
  const targetLine = Math.max(0, Math.min(posOrOffset.line, lines.length - 1));
  for (let i = 0; i < targetLine; i++) {
    offset += (lines[i]?.length ?? 0) + 1;
  }
  const lineText = lines[targetLine] ?? "";
  return offset + Math.max(0, Math.min(posOrOffset.character, lineText.length));
}

function lineRange(source: string, rec: ParsedGedcomLine): LspRange {
  return {
    start: offsetToPosition(source, rec.startOffset),
    end: offsetToPosition(source, rec.endOffset),
  };
}

/**
 * Validates a GEDCOM document and returns LSP diagnostics.
 */
export function validateGedcom(source: string): LspDiagnostic[] {
  return lintGedcomSource(source).map((d) => ({
    range: {
      start: offsetToPosition(source, d.startOffset),
      end: offsetToPosition(source, d.endOffset),
    },
    severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
    code: d.code,
    rule: d.rule,
    source: "gedcom",
    message: d.message,
  }));
}

/**
 * Extracts hierarchical LSP document symbols (HEAD, INDI, FAM, TRLR and nested subrecords).
 */
export function getGedcomDocumentSymbols(source: string): LspDocumentSymbol[] {
  const lines = parseGedcomLines(source);
  const topSymbols: LspDocumentSymbol[] = [];
  const stack: Array<{ level: number; symbol: LspDocumentSymbol }> = [];

  for (const rec of lines) {
    const r = lineRange(source, rec);
    let label = rec.xref ? `${rec.xref} ${rec.tag}` : rec.tag;
    if (rec.value) label += ` ${rec.value}`;

    const kind =
      rec.level === 0
        ? rec.tag === "INDI"
          ? LspSymbolKind.Class
          : rec.tag === "FAM"
            ? LspSymbolKind.Namespace
            : LspSymbolKind.Module
        : rec.tag === "BIRT" || rec.tag === "DEAT" || rec.tag === "MARR"
          ? LspSymbolKind.Event
          : LspSymbolKind.Property;

    const sym: LspDocumentSymbol = {
      name: label,
      detail: rec.xref ?? `Level ${rec.level}`,
      kind,
      range: { start: r.start, end: r.end },
      selectionRange: r,
      children: [],
    };

    while (stack.length > 0 && stack[stack.length - 1]!.level >= rec.level) {
      stack.pop();
    }

    if (stack.length === 0) {
      topSymbols.push(sym);
    } else {
      const parent = stack[stack.length - 1]!;
      parent.symbol.children = parent.symbol.children ?? [];
      parent.symbol.children.push(sym);
      // Extend ancestor ranges
      for (const ancestor of stack) {
        ancestor.symbol.range.end = r.end;
      }
    }

    // Improve INDI top-level label with its NAME subrecord
    if (rec.level === 1 && rec.tag === "NAME" && stack.length > 0 && stack[0]!.symbol.kind === LspSymbolKind.Class) {
      const rootSym = stack[0]!.symbol;
      const xref = rootSym.detail ?? "";
      rootSym.name = `${rec.value.replace(/\//g, "").replace(/\s+/g, " ").trim()} (${xref})`;
    }

    stack.push({ level: rec.level, symbol: sym });
  }

  return topSymbols;
}

const GEDCOM_TAG_DOCS: Record<string, string> = {
  HEAD: "Header record introducing GEDCOM version (`GEDC`), encoding (`CHAR`), and source metadata.",
  TRLR: "Trailer record marking the end of the GEDCOM transmission.",
  INDI: "Individual person record identified by an `@I...@` cross-reference.",
  FAM: "Family unit record linking spouses (`HUSB`/`WIFE`) and children (`CHIL`).",
  NAME: "Personal name of an individual (surname enclosed in `/.../`).",
  SEX: "Biological sex code (`M`, `F`, `X`, or `U`).",
  BIRT: "Birth event subrecord (typically followed by level-2 `DATE` and `PLAC`).",
  DEAT: "Death event subrecord.",
  MARR: "Marriage event subrecord inside a `FAM` record.",
  DATE: "Event date (`DD MMM YYYY`, `ABT YYYY`, `BET ... AND ...`, etc.).",
  PLAC: "Hierarchical geographic place name.",
  HUSB: "Pointer (`@XREF@`) to the husband/partner 1 individual in a `FAM` record.",
  WIFE: "Pointer (`@XREF@`) to the wife/partner 2 individual in a `FAM` record.",
  CHIL: "Pointer (`@XREF@`) to a child individual in a `FAM` record.",
  FAMS: "Pointer (`@XREF@`) from an `INDI` to a family in which they are a spouse.",
  FAMC: "Pointer (`@XREF@`) from an `INDI` to a family in which they are a child.",
  GEDC: "GEDCOM standard format metadata container (`VERS`, `FORM`).",
  CHAR: "Character encoding declaration (`UTF-8`, `ANSEL`, `ASCII`).",
};

function findTokenAt(lineText: string, character: number): { token: string; start: number; end: number } | null {
  if (character < 0 || character > lineText.length) return null;
  let start = character;
  let end = character;
  while (start > 0 && !/\s/.test(lineText[start - 1] ?? "")) start--;
  while (end < lineText.length && !/\s/.test(lineText[end] ?? "")) end++;
  const token = lineText.slice(start, end);
  return token ? { token, start, end } : null;
}

function summarizeRecord(lines: ParsedGedcomLine[], xref: string): string | null {
  const idx = lines.findIndex((l) => l.level === 0 && l.xref === xref);
  if (idx < 0) return null;
  const head = lines[idx]!;
  const details: string[] = [`**${head.tag}** \`${xref}\``];
  let inBirt = false;
  for (let i = idx + 1; i < lines.length && lines[i]!.level > 0; i++) {
    const sub = lines[i]!;
    if (sub.level === 1) {
      inBirt = sub.tag === "BIRT";
      if (sub.tag === "NAME") details.push(`Name: ${sub.value}`);
      else if (sub.tag === "SEX") details.push(`Sex: ${sub.value}`);
      else if (sub.tag === "HUSB" || sub.tag === "WIFE" || sub.tag === "CHIL") {
        details.push(`${sub.tag}: \`${sub.value}\``);
      }
    } else if (sub.level === 2 && inBirt && sub.tag === "DATE") {
      details.push(`Birth: ${sub.value}`);
    }
  }
  return details.join("\n\n");
}

/**
 * Returns Markdown hover information for GEDCOM tags and `@XREF@` pointers.
 */
export function getGedcomHover(source: string, position: LspPosition | number): LspHover | null {
  const offset = positionToOffset(source, position);
  const pos = typeof position === "number" ? offsetToPosition(source, offset) : position;
  const rawLines = source.split(/\r?\n/);
  const lineText = rawLines[pos.line];
  if (lineText === undefined) return null;

  const hit = findTokenAt(lineText, pos.character);
  if (!hit) return null;

  const range: LspRange = {
    start: { line: pos.line, character: hit.start },
    end: { line: pos.line, character: hit.end },
  };

  if (/^@[A-Za-z0-9_.:-]+@$/.test(hit.token)) {
    const parsed = parseGedcomLines(source);
    const summary = summarizeRecord(parsed, hit.token);
    if (summary) {
      return { contents: { kind: "markdown", value: summary }, range };
    }
    return {
      contents: { kind: "markdown", value: `**Unresolved GEDCOM Pointer** \`${hit.token}\`` },
      range,
    };
  }

  const tagDoc = GEDCOM_TAG_DOCS[hit.token.toUpperCase()];
  if (tagDoc) {
    return {
      contents: {
        kind: "markdown",
        value: `**GEDCOM Tag \`${hit.token.toUpperCase()}\`**\n\n${tagDoc}`,
      },
      range,
    };
  }

  return null;
}

/**
 * Resolves go-to-definition for a GEDCOM `@XREF@` pointer to its `0 @XREF@ ...` record.
 */
export function getGedcomDefinition(
  source: string,
  position: LspPosition | number,
  uri = "file:///family.ged",
): LspLocation | null {
  const offset = positionToOffset(source, position);
  const pos = typeof position === "number" ? offsetToPosition(source, offset) : position;
  const rawLines = source.split(/\r?\n/);
  const lineText = rawLines[pos.line];
  if (lineText === undefined) return null;

  const hit = findTokenAt(lineText, pos.character);
  if (!hit || !/^@[A-Za-z0-9_.:-]+@$/.test(hit.token)) return null;

  const parsed = parseGedcomLines(source);
  const def = parsed.find((l) => l.level === 0 && l.xref === hit.token);
  if (!def) return null;

  return {
    uri,
    range: lineRange(source, def),
  };
}

/**
 * Returns GEDCOM tag and existing `@XREF@` pointer completion items.
 */
export function getGedcomCompletions(source: string, position: LspPosition | number): LspCompletionItem[] {
  const offset = positionToOffset(source, position);
  const pos = typeof position === "number" ? offsetToPosition(source, offset) : position;
  const rawLines = source.split(/\r?\n/);
  const lineText = rawLines[pos.line] ?? "";
  const before = lineText.slice(0, pos.character);
  const match = /([^\s]*)$/.exec(before);
  const prefix = match?.[1] ?? "";

  const tagItems: LspCompletionItem[] = Object.entries(GEDCOM_TAG_DOCS).map(([tag, doc]) => ({
    label: tag,
    kind: 14,
    detail: "GEDCOM Tag",
    documentation: doc,
  }));

  const parsed = parseGedcomLines(source);
  const xrefItems: LspCompletionItem[] = parsed
    .filter((l) => l.level === 0 && Boolean(l.xref))
    .map((l) => ({
      label: l.xref!,
      kind: 6,
      detail: `${l.tag} record`,
      documentation: `Reference to level-0 ${l.tag} record ${l.xref}`,
    }));

  const all = [...tagItems, ...xrefItems];
  if (!prefix) return all;
  return all.filter((item) => item.label.toUpperCase().startsWith(prefix.toUpperCase()));
}
