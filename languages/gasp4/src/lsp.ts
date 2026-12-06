// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Language Server Protocol (LSP) services for `@modelscript/gasp4`.
 *
 * Provides diagnostics, document symbols, hover documentation, and completions
 * for GASP IV (Pritsker, 1974) continuous/discrete simulation decks.
 */

import type { Gasp4DiagnosticTag, Gasp4RelatedLocation } from "./errors.js";
import { lintGasp4 } from "./lints/index.js";
import { parseGasp4 } from "./parser/index.js";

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
  rule?: string | undefined;
  source: string;
  message: string;
  tags?: Gasp4DiagnosticTag[] | undefined;
  relatedInformation?: Gasp4RelatedLocation[] | undefined;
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
  kind: number; // 3 = Function, 6 = Variable, 14 = Keyword, 21 = Constant
  detail?: string | undefined;
  documentation?: string | undefined;
  insertText?: string | undefined;
}

interface Gasp4DocEntry {
  keyword: string;
  kind: number;
  detail: string;
  doc: string;
  insertText?: string | undefined;
}

const GASP4_DOCS: Gasp4DocEntry[] = [
  {
    keyword: "SUBROUTINE",
    kind: 14,
    detail: "Subroutine block declaration",
    doc: "Declares a GASP IV Fortran subroutine (`STATE`, `EVNTS`, `SCOND`, or user-defined).",
    insertText: "SUBROUTINE ",
  },
  {
    keyword: "STATE",
    kind: 3,
    detail: "Continuous state equations subroutine",
    doc: "GASP IV continuous dynamics subroutine defining `SS(i)` initial/algebraic states and `DD(i)` derivatives.",
  },
  {
    keyword: "SCOND",
    kind: 3,
    detail: "State-event crossing condition subroutine",
    doc: "GASP IV threshold-crossing detector checking `SS(i)`/`DD(i)` conditions to trigger discrete events.",
  },
  {
    keyword: "EVNTS",
    kind: 3,
    detail: "Discrete event dispatcher subroutine",
    doc: "GASP IV discrete-event handler invoked by scheduled events or state conditions (`CALL EVNTS(IX)`).",
  },
  {
    keyword: "SS",
    kind: 6,
    detail: "Continuous state vector SS(i)",
    doc: "GASP IV continuous state variable vector `SS(i)` (1-based index).",
    insertText: "SS(1)",
  },
  {
    keyword: "DD",
    kind: 6,
    detail: "State derivative vector DD(i)",
    doc: "GASP IV time-derivative vector `DD(i) = d(SS(i))/dt` (1-based index) inside `SUBROUTINE STATE`.",
    insertText: "DD(1)",
  },
  {
    keyword: "ATRIB",
    kind: 6,
    detail: "Entity attribute vector ATRIB(i)",
    doc: "GASP IV discrete-event entity attribute array `ATRIB(i)`.",
    insertText: "ATRIB(1)",
  },
  {
    keyword: "PARAM",
    kind: 14,
    detail: "Parameter declaration card",
    doc: "Declares scalar simulation parameters (`PARAM NAME = VALUE, ...`).",
    insertText: "PARAM ",
  },
  {
    keyword: "GEN",
    kind: 14,
    detail: "GASP IV general run card",
    doc: "Specifies analyst, project, run date, and simulation control flags.",
  },
  {
    keyword: "STAT",
    kind: 14,
    detail: "Observation-based statistics",
    doc: "Requests summary statistics (mean, std dev, min, max) via `COLCT`/`STAT`.",
  },
  {
    keyword: "HIST",
    kind: 14,
    detail: "Histogram collection directive",
    doc: "Requests frequency histogram collection (`HISTO`/`HIST`).",
  },
  {
    keyword: "TIMST",
    kind: 14,
    detail: "Time-persistent statistics",
    doc: "Tracks time-weighted statistics over continuous or discrete state variables (`TIMST SS(1)`).",
  },
  {
    keyword: "CALL",
    kind: 14,
    detail: "Subroutine invocation",
    doc: "Invokes a GASP IV subroutine such as `CALL EVNTS(1)` or `CALL FILEM(1, ATRIB)`.",
  },
  {
    keyword: "RETURN",
    kind: 14,
    detail: "Return from subroutine",
    doc: "Returns control from the current GASP IV subroutine to the executive.",
  },
  {
    keyword: "END",
    kind: 14,
    detail: "End of subroutine",
    doc: "Closes the current `SUBROUTINE` definition.",
  },
  {
    keyword: "FIN",
    kind: 14,
    detail: "End of GASP IV simulation deck",
    doc: "Terminates the GASP IV simulation input deck.",
  },
];

const DOC_MAP = new Map<string, Gasp4DocEntry>(GASP4_DOCS.map((d) => [d.keyword, d]));

function toZeroBasedRange(
  line: number,
  col: number,
  endLine?: number | undefined,
  endCol?: number | undefined,
): LspRange {
  const startLine = Math.max(0, line - 1);
  const startChar = Math.max(0, col - 1);
  const stopLine = Math.max(startLine, (endLine ?? line) - 1);
  const stopChar = Math.max(startChar, (endCol ?? col) - 1);
  return {
    start: { line: startLine, character: startChar },
    end: { line: stopLine, character: stopChar },
  };
}

function getWordAt(content: string, position: LspPosition): { word: string; range: LspRange } | null {
  const lines = content.split(/\r?\n/);
  const lineText = lines[position.line];
  if (lineText === undefined) return null;
  const char = Math.max(0, Math.min(position.character, lineText.length));

  let start = char;
  while (start > 0 && /[A-Za-z0-9_]/.test(lineText[start - 1]!)) {
    start--;
  }
  let end = char;
  while (end < lineText.length && /[A-Za-z0-9_]/.test(lineText[end]!)) {
    end++;
  }
  const word = lineText.slice(start, end);
  if (word.length === 0) return null;
  return {
    word: word.toUpperCase(),
    range: {
      start: { line: position.line, character: start },
      end: { line: position.line, character: end },
    },
  };
}

function getPrefixAt(content: string, position: LspPosition): string {
  const lines = content.split(/\r?\n/);
  const lineText = lines[position.line];
  if (lineText === undefined) return "";
  const char = Math.max(0, Math.min(position.character, lineText.length));
  let start = char;
  while (start > 0 && /[A-Za-z0-9_]/.test(lineText[start - 1]!)) {
    start--;
  }
  return lineText.slice(start, char).toUpperCase();
}

/**
 * Validates GASP IV source content and returns LSP-formatted diagnostics.
 */
export function validateGasp4(content: string, uri: string = "sample.gasp"): LspDiagnostic[] {
  const program = parseGasp4(content, uri);
  const diags = lintGasp4(program);
  return diags.map((d) => ({
    range: toZeroBasedRange(d.line, d.column, d.endLine, d.endColumn),
    severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
    code: d.id,
    rule: d.rule,
    source: "gasp4",
    message: d.message,
    tags: d.tags,
    relatedInformation: d.relatedInformation,
  }));
}

/**
 * Extracts hierarchical LSP document symbols from GASP IV source content.
 */
export function getGasp4DocumentSymbols(content: string, uri: string = "sample.gasp"): LspDocumentSymbol[] {
  const program = parseGasp4(content, uri);
  const lines = content.split(/\r?\n/);
  const lastLine = Math.max(0, lines.length - 1);
  const lastCol = lines[lastLine]?.length ?? 0;
  const fullRange: LspRange = {
    start: { line: 0, character: 0 },
    end: { line: lastLine, character: lastCol },
  };

  const children: LspDocumentSymbol[] = [];

  for (const [name, param] of program.parameters) {
    const r = toZeroBasedRange(param.span.line, param.span.col, param.span.endLine, param.span.endCol);
    children.push({
      name,
      detail: `PARAM = ${param.value}`,
      kind: LspSymbolKind.Variable,
      range: r,
      selectionRange: r,
    });
  }

  for (const sub of program.subroutines) {
    const subRange = toZeroBasedRange(sub.span.line, sub.span.col, sub.span.endLine, sub.span.endCol);
    const subChildren: LspDocumentSymbol[] = [];
    const seen = new Set<string>();
    for (const stmt of sub.statements) {
      if (stmt.kind === "assignment") {
        const label = stmt.targetKind === "VAR" ? stmt.targetName : `${stmt.targetKind}(${stmt.stateIndex ?? 0})`;
        if (seen.has(label)) continue;
        seen.add(label);
        const ar = toZeroBasedRange(stmt.span.line, stmt.span.col, stmt.span.endLine, stmt.span.endCol);
        subChildren.push({
          name: label,
          detail: stmt.targetKind === "DD" ? "Derivative" : stmt.targetKind === "SS" ? "State" : "Variable",
          kind: stmt.targetKind === "SS" ? LspSymbolKind.Property : LspSymbolKind.Variable,
          range: ar,
          selectionRange: ar,
        });
      }
    }
    children.push({
      name: `SUBROUTINE ${sub.name}`,
      detail: sub.kind,
      kind: LspSymbolKind.Function,
      range: subRange,
      selectionRange: subRange,
      children: subChildren,
    });
  }

  return [
    {
      name: program.title ?? "GASP4_MODEL",
      detail: "GASP IV Deck",
      kind: LspSymbolKind.Package,
      range: fullRange,
      selectionRange: fullRange,
      children,
    },
  ];
}

/**
 * Returns Markdown hover documentation for GASP IV keywords, vectors, and declared symbols.
 */
export function getGasp4Hover(content: string, position: LspPosition, uri: string = "sample.gasp"): LspHover | null {
  const hit = getWordAt(content, position);
  if (!hit) return null;

  const program = parseGasp4(content, uri);

  const param = program.parameters.get(hit.word);
  if (param) {
    return {
      contents: {
        kind: "markdown",
        value: `**PARAM \`${param.name}\`** = \`${param.value}\`\n\nGASP IV scalar parameter declaration.`,
      },
      range: hit.range,
    };
  }

  const doc = DOC_MAP.get(hit.word);
  if (doc) {
    return {
      contents: {
        kind: "markdown",
        value: `**${doc.keyword}** — *${doc.detail}*\n\n${doc.doc}`,
      },
      range: hit.range,
    };
  }

  const assigned = program.assignments.find((a) => a.targetName === hit.word);
  if (assigned) {
    return {
      contents: {
        kind: "markdown",
        value: `**\`${assigned.targetName}\`**\n\nGASP IV assigned variable${assigned.subroutine ? ` in \`SUBROUTINE ${assigned.subroutine}\`` : ""}.`,
      },
      range: hit.range,
    };
  }

  return null;
}

/**
 * Returns LSP completion items for GASP IV keywords, vectors, and deck symbols.
 */
export function getGasp4Completions(
  content: string,
  position: LspPosition,
  uri: string = "sample.gasp",
): LspCompletionItem[] {
  const prefix = getPrefixAt(content, position);
  const program = parseGasp4(content, uri);
  const items: LspCompletionItem[] = [];
  const seen = new Set<string>();

  for (const doc of GASP4_DOCS) {
    if (prefix && !doc.keyword.startsWith(prefix)) continue;
    seen.add(doc.keyword);
    items.push({
      label: doc.keyword,
      kind: doc.kind,
      detail: doc.detail,
      documentation: doc.doc,
      insertText: doc.insertText,
    });
  }

  for (const [name, param] of program.parameters) {
    if (seen.has(name)) continue;
    if (prefix && !name.startsWith(prefix)) continue;
    seen.add(name);
    items.push({
      label: name,
      kind: 21,
      detail: `PARAM = ${param.value}`,
      documentation: "GASP IV declared parameter.",
    });
  }

  for (const assign of program.assignments) {
    const label = assign.targetKind === "VAR" ? assign.targetName : `${assign.targetKind}(${assign.stateIndex ?? 1})`;
    if (seen.has(label)) continue;
    if (prefix && !label.toUpperCase().startsWith(prefix)) continue;
    seen.add(label);
    items.push({
      label,
      kind: 6,
      detail:
        assign.targetKind === "DD" ? "State derivative" : assign.targetKind === "SS" ? "State variable" : "Variable",
    });
  }

  return items;
}
