// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Language Server Protocol (LSP) services for MIT DYNAMO (`.dyn`, `.dynamo`).
 *
 * Provides diagnostics, document symbols, hover documentation, and completions.
 */

import { getOrLoadLanguageWasmParser } from "@modelscript/dsl";
import { cstLineText, groupAllCstTokensByLine, type CstNodeLike } from "@modelscript/runtime";
import { createWasmParserSync } from "../src-gen/bindings.js";
import { getDynamoSchemasFromLibraries, lookupDynamoFunctionSchema } from "./catalog/library-package-adapter.js";
import { lintDynamo } from "./lints/index.js";
import { parseDynamo } from "./parser/index.js";
import type { DynamoEquationKind } from "./types.js";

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

export interface LspDocumentSymbol {
  name: string;
  detail?: string | undefined;
  kind: LspSymbolKind;
  range: LspRange;
  selectionRange: LspRange;
  children?: LspDocumentSymbol[] | undefined;
}

export interface LspDiagnosticRelatedInformation {
  message: string;
  uri?: string | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
  line?: number | undefined;
  col?: number | undefined;
  endLine?: number | undefined;
  endCol?: number | undefined;
}

export interface LspDiagnostic {
  range: LspRange;
  severity: 1 | 2 | 3 | 4;
  code: string;
  source: string;
  message: string;
  rule?: string | undefined;
  tags?: ("unnecessary" | "deprecated")[] | undefined;
  relatedInformation?: LspDiagnosticRelatedInformation[] | undefined;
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

const KIND_LABELS: Record<DynamoEquationKind, string> = {
  L: "Level (Stock)",
  R: "Rate (Flow)",
  A: "Auxiliary",
  N: "Initial Value",
  C: "Constant",
  T: "Table Lookup",
  S: "Supplementary",
};

interface DynamoCstLineEntry {
  row: number;
  text: string;
  startCol: number;
  endCol: number;
}

interface DynamoCstLineIndex {
  byRow: Map<number, DynamoCstLineEntry>;
  lastRow: number;
  lastCol: number;
}

function buildDynamoCstLineIndex(content: string): DynamoCstLineIndex {
  let rootNode: unknown = null;
  try {
    rootNode =
      getOrLoadLanguageWasmParser("dynamo", import.meta.url, createWasmParserSync).parse(content)?.rootNode ?? null;
  } catch {
    rootNode = null;
  }

  const byRow = new Map<number, DynamoCstLineEntry>();
  if (rootNode) {
    let maxRow = 0;
    let maxCol = 0;
    for (const { row, tokens } of groupAllCstTokensByLine(rootNode as CstNodeLike)) {
      const text = cstLineText(content, tokens);
      const first = tokens[0] as (CstNodeLike & { endPosition?: { column: number } }) | undefined;
      const last = tokens[tokens.length - 1] as (CstNodeLike & { endPosition?: { column: number } }) | undefined;
      const startCol = first?.startPosition?.column ?? 0;
      const endCol = last?.endPosition?.column ?? startCol + text.length;
      byRow.set(row, { row, text, startCol, endCol });
      if (row >= maxRow) {
        maxRow = row;
        maxCol = endCol;
      }
    }
    const rootEnd = (rootNode as { endPosition?: { row?: number; column?: number } }).endPosition;
    const lastRow = Math.max(maxRow, rootEnd?.row ?? 0);
    const lastCol = lastRow === maxRow ? maxCol : (rootEnd?.column ?? 0);
    return { byRow, lastRow, lastCol };
  }

  const rawLines = content.split(/\r?\n/);
  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i] ?? "";
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const startCol = Math.max(0, raw.search(/\S/));
    byRow.set(i, { row: i, text: trimmed, startCol, endCol: startCol + trimmed.length });
  }
  const lastRow = Math.max(0, rawLines.length - 1);
  return { byRow, lastRow, lastCol: (rawLines[lastRow] ?? "").length };
}

function cstLineAt(index: DynamoCstLineIndex, row: number): string {
  const entry = index.byRow.get(row);
  return entry ? " ".repeat(entry.startCol) + entry.text : "";
}

/**
 * Validates a DYNAMO document and returns LSP diagnostics.
 */
export function validateDynamo(content: string, _uri = "model.dyn"): LspDiagnostic[] {
  const model = parseDynamo(content);
  const diags = lintDynamo(model);
  const cstIndex = buildDynamoCstLineIndex(content);
  const rawLines = content.split(/\r?\n/);

  return diags.map((d) => {
    const lineIdx = Math.max(0, Math.min(Math.max(0, rawLines.length - 1), d.line - 1));
    const rawLine = rawLines[lineIdx] ?? "";
    const lineText = cstLineAt(cstIndex, lineIdx) || rawLine;
    const entry = cstIndex.byRow.get(lineIdx);
    const trimmedRightLen = rawLine.trimEnd().length;
    const firstNonWs = rawLine.search(/\S/);
    let startChar = d.column > 1 ? Math.max(0, d.column - 1) : (entry?.startCol ?? (firstNonWs >= 0 ? firstNonWs : 0));
    let endChar =
      entry?.endCol ??
      (trimmedRightLen > startChar ? trimmedRightLen : Math.max(startChar + 1, lineText.trimEnd().length));

    if (d.symbol) {
      const symIdx = lineText.toUpperCase().indexOf(d.symbol.toUpperCase());
      if (symIdx >= 0) {
        startChar = symIdx;
        endChar = symIdx + d.symbol.length;
      }
    } else if (d.endOffset > d.startOffset && entry === undefined) {
      endChar = Math.max(
        startChar + 1,
        Math.min(Math.max(startChar + 1, trimmedRightLen), startChar + (d.endOffset - d.startOffset)),
      );
    }

    return {
      range: {
        start: { line: lineIdx, character: startChar },
        end: { line: lineIdx, character: Math.max(startChar + 1, endChar) },
      },
      severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
      code: d.id,
      source: "modelscript-dynamo",
      message: d.message,
      ...(d.rule !== undefined ? { rule: d.rule } : {}),
      ...(d.tags !== undefined && d.tags.length > 0 ? { tags: d.tags } : {}),
      ...(d.relatedInformation !== undefined && d.relatedInformation.length > 0
        ? { relatedInformation: d.relatedInformation }
        : {}),
    };
  });
}

/**
 * Extracts hierarchical LSP document symbols from a DYNAMO document.
 */
export function getDynamoDocumentSymbols(content: string, _uri = "model.dyn"): LspDocumentSymbol[] {
  const model = parseDynamo(content);
  const cstIndex = buildDynamoCstLineIndex(content);
  const fullRange: LspRange = {
    start: { line: 0, character: 0 },
    end: { line: cstIndex.lastRow, character: cstIndex.lastCol },
  };

  const children: LspDocumentSymbol[] = model.equations.map((eq) => {
    const lineIdx = Math.max(0, eq.span.line - 1);
    const entry = cstIndex.byRow.get(lineIdx);
    const lineText = cstLineAt(cstIndex, lineIdx);
    const range: LspRange = {
      start: { line: lineIdx, character: entry?.startCol ?? 0 },
      end: { line: lineIdx, character: entry?.endCol ?? lineText.length },
    };
    const namePos = lineText.toUpperCase().indexOf(eq.name.toUpperCase());
    const selectionRange: LspRange =
      namePos >= 0
        ? {
            start: { line: lineIdx, character: namePos },
            end: { line: lineIdx, character: namePos + eq.name.length },
          }
        : range;

    const kind =
      eq.kind === "C"
        ? LspSymbolKind.Constant
        : eq.kind === "T"
          ? LspSymbolKind.Array
          : eq.kind === "L"
            ? LspSymbolKind.Field
            : eq.kind === "R"
              ? LspSymbolKind.Event
              : LspSymbolKind.Variable;

    const sub = eq.subscript ? `.${eq.subscript}` : "";
    return {
      name: `${eq.name}${sub}`,
      detail: `${KIND_LABELS[eq.kind]} = ${eq.rawRhs}`,
      kind,
      range,
      selectionRange,
    };
  });

  return [
    {
      name: model.name,
      detail: `DYNAMO Model (${model.equations.length} equations, DT=${model.spec.dt ?? 1}, LENGTH=${model.spec.length ?? 100})`,
      kind: LspSymbolKind.Module,
      range: fullRange,
      selectionRange: {
        start: { line: 0, character: 0 },
        end: { line: 0, character: Math.min(1, fullRange.end.character) },
      },
      children,
    },
  ];
}

function wordAtPosition(lineText: string, character: number): { word: string; start: number; end: number } | null {
  if (character < 0 || character > lineText.length) return null;
  let start = character;
  let end = character;
  const isIdentChar = (c: string) => /[A-Za-z0-9_]/.test(c);
  while (start > 0 && isIdentChar(lineText[start - 1]!)) start--;
  while (end < lineText.length && isIdentChar(lineText[end]!)) end++;
  if (end <= start) return null;
  return { word: lineText.slice(start, end), start, end };
}

/**
 * Provides contextual hover documentation for DYNAMO symbols, keywords, and standard library functions.
 */
export function getDynamoHover(content: string, position: LspPosition): LspHover | null {
  const cstIndex = buildDynamoCstLineIndex(content);
  const entry = cstIndex.byRow.get(position.line);
  if (!entry) return null;
  const lineText = " ".repeat(entry.startCol) + entry.text;

  const token = wordAtPosition(lineText, position.character);
  if (!token) return null;

  const upper = token.word.toUpperCase();
  const range: LspRange = {
    start: { line: position.line, character: token.start },
    end: { line: position.line, character: token.end },
  };

  // 1. Check built-in DYNAMO standard library functions
  const stdSchema = lookupDynamoFunctionSchema(upper);
  if (stdSchema) {
    const sig = (stdSchema.extra?.["signature"] as string | undefined) ?? `${stdSchema.name}(...)`;
    return {
      range,
      contents: {
        kind: "markdown",
        value: `**DYNAMO Standard Function**: \`${sig}\`\n\n${stdSchema.description}\n\n*Category*: ${stdSchema.category}\n*Provenance*: ${stdSchema.provenance}`,
      },
    };
  }

  // 2. Check simulation built-ins
  if (upper === "DT") {
    return {
      range,
      contents: {
        kind: "markdown",
        value: "**DT** — Simulation solution interval (integration time step) specified in `SPEC DT=...`.",
      },
    };
  }
  if (upper === "TIME") {
    return {
      range,
      contents: {
        kind: "markdown",
        value:
          "**TIME** — Current simulation clock time (`TIME.K`), advancing from `0` to `LENGTH` in increments of `DT`.",
      },
    };
  }
  if (upper === "SPEC") {
    return {
      range,
      contents: {
        kind: "markdown",
        value:
          "**SPEC** — Simulation specification card: `SPEC DT=<step>/LENGTH=<horizon>/PRTPER=<print>/PLTPER=<plot>`.",
      },
    };
  }

  // 3. Check user-defined symbols in the DYNAMO model
  const model = parseDynamo(content);
  const matching = model.equations.filter((e) => e.name === upper);
  if (matching.length > 0) {
    const details = matching
      .map((eq) => {
        const sub = eq.subscript ? `.${eq.subscript}` : "";
        return `- **${KIND_LABELS[eq.kind]}** (line ${eq.span.line}): \`${eq.kind} ${eq.name}${sub} = ${eq.rawRhs}\``;
      })
      .join("\n");
    return {
      range,
      contents: {
        kind: "markdown",
        value: `**${upper}**\n\n${details}`,
      },
    };
  }

  return null;
}

/**
 * Provides code completion items for DYNAMO directives, standard library functions, and declared symbols.
 */
export function getDynamoCompletions(content: string, _position?: LspPosition): LspCompletionItem[] {
  const items: LspCompletionItem[] = [];

  // 1. DYNAMO equation type & directive keywords
  const keywords: Array<[string, string, string]> = [
    ["L", "Level (stock) equation", "L ${1:VAR}.K=${1:VAR}.J+(DT)*(${2:INFLOW}.JK-${3:OUTFLOW}.JK)"],
    ["R", "Rate (flow) equation", "R ${1:RATE}.KL=${2:EXPR}"],
    ["A", "Auxiliary equation", "A ${1:AUX}.K=${2:EXPR}"],
    ["N", "Initial value equation", "N ${1:VAR}=${2:0}"],
    ["C", "Constant parameter", "C ${1:CONST}=${2:1}"],
    ["T", "Table lookup values", "T ${1:TAB}=${2:0/0.5/1}"],
    ["S", "Supplementary output equation", "S ${1:SUPP}.K=${2:EXPR}"],
    ["NOTE", "Comment line", "NOTE ${1:description}"],
    ["SPEC", "Simulation specification", "SPEC DT=0.25/LENGTH=100/PRTPER=5/PLTPER=2"],
    ["PRINT", "Tabular output directive", "PRINT ${1:VAR}"],
    ["PLOT", "Graphical plot directive", "PLOT ${1:VAR}=V"],
    ["RUN", "Execute simulation run", "RUN"],
  ];
  for (const [label, detail, insertText] of keywords) {
    items.push({ label, kind: 14, detail, insertText });
  }

  // 2. DYNAMO cleanroom standard library functions
  for (const schema of getDynamoSchemasFromLibraries()) {
    const sig = (schema.extra?.["signature"] as string | undefined) ?? schema.name;
    items.push({
      label: schema.name,
      kind: 3,
      detail: sig,
      documentation: schema.description,
      insertText: `${schema.name}(`,
    });
  }

  // 3. Declared model symbols
  const model = parseDynamo(content);
  const seen = new Set<string>();
  for (const eq of model.equations) {
    if (seen.has(eq.name)) continue;
    seen.add(eq.name);
    items.push({
      label: eq.name,
      kind: eq.kind === "C" || eq.kind === "T" ? 21 : 6,
      detail: `${KIND_LABELS[eq.kind]} (${eq.rawRhs})`,
      insertText: eq.kind === "L" || eq.kind === "A" ? `${eq.name}.K` : eq.kind === "R" ? `${eq.name}.JK` : eq.name,
    });
  }

  return items;
}
