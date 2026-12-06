// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Language Server Protocol (LSP) services for MIMIC / MIDAS (1963–1965, Wright-Patterson AFB).
 */

import { lintMimic } from "./lints/index.js";
import { parseMimic } from "./parser/index.js";
import type { MimicSpan } from "./types.js";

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

interface MimicBuiltinDoc {
  name: string;
  kind: number;
  detail: string;
  doc: string;
  insertText?: string | undefined;
}

const MIMIC_BUILTINS: MimicBuiltinDoc[] = [
  {
    name: "CON",
    kind: 14,
    detail: "Constant declaration card",
    doc: "**CON(name, value, ...)** — Declares fixed simulation constants (Wright-Patterson MIMIC/MIDAS).",
    insertText: "CON($1, $2)",
  },
  {
    name: "PAR",
    kind: 14,
    detail: "Parameter declaration card",
    doc: "**PAR(name, value, ...)** — Declares tunable run parameters or initial conditions.",
    insertText: "PAR($1, $2)",
  },
  {
    name: "INT",
    kind: 3,
    detail: "Continuous integrator block",
    doc: "**INT(deriv, ic)** — Integrates `deriv` with respect to independent variable `T` starting from initial condition `ic` (`der(state) = deriv`).",
    insertText: "INT($1, $2)",
  },
  {
    name: "FNC",
    kind: 3,
    detail: "Arbitrary function generator",
    doc: "**FNC(x, table)** — Piecewise-linear arbitrary function generator block.",
    insertText: "FNC($1, $2)",
  },
  {
    name: "ADD",
    kind: 3,
    detail: "MIDAS summer block",
    doc: "**TARGET  ADD  A, B[, ...]** — Analog summer computing `TARGET = A + B + ...`.",
  },
  {
    name: "SUB",
    kind: 3,
    detail: "MIDAS subtractor block",
    doc: "**TARGET  SUB  A, B** — Computes `TARGET = A - B`.",
  },
  {
    name: "MPY",
    kind: 3,
    detail: "MIDAS multiplier block",
    doc: "**TARGET  MPY  A, B[, ...]** — Analog multiplier computing `TARGET = A * B * ...`.",
  },
  {
    name: "DIV",
    kind: 3,
    detail: "MIDAS divider block",
    doc: "**TARGET  DIV  A, B** — Computes `TARGET = A / B`.",
  },
  {
    name: "NEG",
    kind: 3,
    detail: "MIDAS inverter block",
    doc: "**TARGET  NEG  A** — Sign inverter computing `TARGET = -A`.",
  },
  {
    name: "FIN",
    kind: 14,
    detail: "Simulation finish condition",
    doc: "**FIN(var, limit)** — Terminates the simulation run when `var` reaches `limit` (typically `FIN(T, tmax)`).",
    insertText: "FIN(T, $1)",
  },
  {
    name: "HDR",
    kind: 14,
    detail: "Output table header card",
    doc: "**HDR(v1, v2, ...)** — Prints column headings for tabular output.",
    insertText: "HDR($1)",
  },
  {
    name: "OUT",
    kind: 14,
    detail: "Output print card",
    doc: "**OUT(v1, v2, ...)** — Selects variables to print at each communication interval.",
    insertText: "OUT($1)",
  },
  {
    name: "END",
    kind: 14,
    detail: "End of MIMIC deck",
    doc: "**END** — Marks the end of the MIMIC/MIDAS simulation program.",
  },
];

function spanToLspRange(span: MimicSpan): LspRange {
  const startLine = Math.max(0, span.line - 1);
  const startChar = Math.max(0, span.col - 1);
  const endLine = Math.max(startLine, (span.endLine ?? span.line) - 1);
  const endChar = Math.max(startChar + 1, (span.endCol ?? span.col + 1) - 1);
  return {
    start: { line: startLine, character: startChar },
    end: { line: endLine, character: endChar },
  };
}

function wordAtPosition(content: string, position: LspPosition): { word: string; range: LspRange } | null {
  const lines = content.split(/\r?\n/);
  const lineText = lines[position.line];
  if (lineText === undefined) return null;

  const isIdent = (ch: string): boolean => /[A-Za-z0-9_]/.test(ch);
  let start = Math.min(Math.max(0, position.character), lineText.length);
  while (start > 0 && isIdent(lineText[start - 1]!)) start--;
  let end = Math.min(Math.max(0, position.character), lineText.length);
  while (end < lineText.length && isIdent(lineText[end]!)) end++;

  if (end <= start) return null;
  return {
    word: lineText.slice(start, end),
    range: {
      start: { line: position.line, character: start },
      end: { line: position.line, character: end },
    },
  };
}

/**
 * Validates MIMIC / MIDAS deck source and returns LSP diagnostics.
 */
export function validateMimic(content: string, uri: string = "sample.mim"): LspDiagnostic[] {
  const program = parseMimic(content, uri);
  const diags = lintMimic(program);
  return diags.map((d) => ({
    range: spanToLspRange(d.span),
    severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
    code: d.code,
    rule: d.rule,
    source: "mimic",
    message: d.message,
  }));
}

/**
 * Extracts hierarchical LSP document symbols for a MIMIC / MIDAS deck.
 */
export function getMimicDocumentSymbols(content: string, uri: string = "sample.mim"): LspDocumentSymbol[] {
  const program = parseMimic(content, uri);
  const lines = content.split(/\r?\n/);
  const lastLineIdx = Math.max(0, lines.length - 1);
  const lastLineLen = (lines[lastLineIdx] ?? "").length;
  const fullRange: LspRange = {
    start: { line: 0, character: 0 },
    end: { line: lastLineIdx, character: lastLineLen },
  };

  const children: LspDocumentSymbol[] = [];

  for (const con of program.constants) {
    const range = spanToLspRange(con.span);
    const selectionRange = spanToLspRange(con.nameSpan);
    children.push({
      name: con.name,
      detail: `CON = ${con.value}`,
      kind: LspSymbolKind.Constant,
      range,
      selectionRange,
    });
  }

  for (const par of program.parameters) {
    const range = spanToLspRange(par.span);
    const selectionRange = spanToLspRange(par.nameSpan);
    children.push({
      name: par.name,
      detail: `PAR = ${par.value}`,
      kind: LspSymbolKind.Variable,
      range,
      selectionRange,
    });
  }

  for (const eq of program.equations) {
    const isIntegrator =
      (eq.kind === "block" && eq.opcode === "INT") ||
      (eq.kind === "assignment" && eq.expr.kind === "call" && eq.expr.callee === "INT");
    children.push({
      name: eq.target,
      detail: isIntegrator ? "INT state" : eq.kind === "block" ? `${eq.opcode} block` : "equation",
      kind: isIntegrator ? LspSymbolKind.Property : LspSymbolKind.Variable,
      range: spanToLspRange(eq.span),
      selectionRange: spanToLspRange(eq.targetSpan),
    });
  }

  return [
    {
      name: program.title,
      detail: "MIMIC / MIDAS Program",
      kind: LspSymbolKind.Package,
      range: fullRange,
      selectionRange: {
        start: { line: 0, character: 0 },
        end: { line: 0, character: Math.max(1, (lines[0] ?? "").length) },
      },
      children,
    },
  ];
}

/**
 * Provides markdown hover documentation for MIMIC / MIDAS blocks, cards, and symbols.
 */
export function getMimicHover(content: string, position: LspPosition, uri: string = "sample.mim"): LspHover | null {
  const hit = wordAtPosition(content, position);
  if (!hit) return null;
  const upper = hit.word.toUpperCase();

  const builtin = MIMIC_BUILTINS.find((b) => b.name === upper);
  if (builtin) {
    return {
      contents: {
        kind: "markdown",
        value: `**${builtin.name}** — *${builtin.detail}*\n\n${builtin.doc}`,
      },
      range: hit.range,
    };
  }

  const program = parseMimic(content, uri);
  const con = program.constants.find((c) => c.name === upper);
  if (con) {
    return {
      contents: {
        kind: "markdown",
        value: `CON \`${con.name}\` = \`${con.value}\``,
      },
      range: hit.range,
    };
  }

  const par = program.parameters.find((p) => p.name === upper);
  if (par) {
    return {
      contents: {
        kind: "markdown",
        value: `PAR \`${par.name}\` = \`${par.value}\``,
      },
      range: hit.range,
    };
  }

  const eq = program.equations.find((e) => e.target === upper);
  if (eq) {
    const isInt =
      (eq.kind === "block" && eq.opcode === "INT") ||
      (eq.kind === "assignment" && eq.expr.kind === "call" && eq.expr.callee === "INT");
    return {
      contents: {
        kind: "markdown",
        value: isInt ? `Integrator state \`${eq.target}\` (MIMIC \`INT\`)` : `Defined variable \`${eq.target}\``,
      },
      range: hit.range,
    };
  }

  return null;
}

/**
 * Provides prefix-filtered LSP completions for MIMIC / MIDAS keywords, opcodes, and declared symbols.
 */
export function getMimicCompletions(
  content: string,
  position: LspPosition,
  uri: string = "sample.mim",
): LspCompletionItem[] {
  const hit = wordAtPosition(content, position);
  const prefix = hit ? hit.word.toUpperCase() : "";

  const items: LspCompletionItem[] = [];
  const seen = new Set<string>();

  for (const b of MIMIC_BUILTINS) {
    if (prefix && !b.name.startsWith(prefix)) continue;
    seen.add(b.name);
    items.push({
      label: b.name,
      kind: b.kind,
      detail: b.detail,
      documentation: b.doc,
      insertText: b.insertText,
    });
  }

  const program = parseMimic(content, uri);
  for (const con of program.constants) {
    if (seen.has(con.name) || (prefix && !con.name.startsWith(prefix))) continue;
    seen.add(con.name);
    items.push({ label: con.name, kind: 21, detail: `CON = ${con.value}` });
  }
  for (const par of program.parameters) {
    if (seen.has(par.name) || (prefix && !par.name.startsWith(prefix))) continue;
    seen.add(par.name);
    items.push({ label: par.name, kind: 6, detail: `PAR = ${par.value}` });
  }
  for (const eq of program.equations) {
    if (seen.has(eq.target) || (prefix && !eq.target.startsWith(prefix))) continue;
    seen.add(eq.target);
    items.push({ label: eq.target, kind: 6, detail: "MIMIC variable" });
  }

  return items;
}
