// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Language Server Protocol (LSP) services for `@modelscript/simula67`.
 */

import { lintSimula67 } from "./lints/index.js";
import { parseSimula67 } from "./parser/index.js";
import type { Simula67Span } from "./types.js";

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
  kind: number;
  detail?: string | undefined;
  documentation?: string | undefined;
  insertText?: string | undefined;
}

const SIMULA67_KEYWORDS: Array<{
  keyword: string;
  kind: number;
  detail: string;
  doc: string;
  insertText?: string | undefined;
}> = [
  {
    keyword: "SIMULATION",
    kind: 14,
    detail: "Discrete-event simulation prefix class",
    doc: "Prefixes a `BEGIN ... END` block with SIMULA 67's built-in quasi-parallel `SIMULATION` system class.",
  },
  {
    keyword: "CLASS",
    kind: 14,
    detail: "Class declaration",
    doc: "Declares an object-oriented class (optionally prefixed, e.g., `PROCESS CLASS Customer;`).",
  },
  {
    keyword: "PROCESS",
    kind: 14,
    detail: "Simulation process prefix class",
    doc: "Standard SIMULA 67 system class enabling coroutine scheduling via `HOLD`, `ACTIVATE`, and `PASSIVATE`.",
  },
  {
    keyword: "HOLD",
    kind: 3,
    detail: "HOLD(dt) — advance process clock",
    doc: "Suspends the active `PROCESS` for `dt` simulation time units in the event sequencing set (SQS).",
    insertText: "HOLD($1)",
  },
  {
    keyword: "ACTIVATE",
    kind: 14,
    detail: "Schedule process activation",
    doc: "Schedules a process instance (e.g., `ACTIVATE NEW Customer AT 0.0;`) in the simulation event list.",
  },
  {
    keyword: "REACTIVATE",
    kind: 14,
    detail: "Reschedule process",
    doc: "Moves an already-scheduled or passive process to a new event time in the SQS.",
  },
  {
    keyword: "PASSIVATE",
    kind: 14,
    detail: "Deactivate current process",
    doc: "Removes the currently executing `PROCESS` from the event list until explicitly reactivated.",
  },
  {
    keyword: "INSPECT",
    kind: 14,
    detail: "Dynamic type inspection block",
    doc: "Opens an object scope (`INSPECT r DO ...` or `WHEN Class DO ...`) for safe attribute access.",
  },
  {
    keyword: "REF",
    kind: 14,
    detail: "Typed object reference",
    doc: "Declares a typed reference variable `REF(ClassName)` assigned via `:-`.",
    insertText: "REF($1)",
  },
  {
    keyword: "NEW",
    kind: 14,
    detail: "Instantiate class",
    doc: "Allocates a new instance of a SIMULA 67 `CLASS` or `PROCESS CLASS`.",
  },
  {
    keyword: "PROCEDURE",
    kind: 14,
    detail: "Procedure declaration",
    doc: "Declares a typed or untyped procedure inside a block or class.",
  },
  { keyword: "REAL", kind: 14, detail: "Floating-point type", doc: "Declares double-precision real variables." },
  { keyword: "INTEGER", kind: 14, detail: "Integer type", doc: "Declares integer variables." },
  { keyword: "BOOLEAN", kind: 14, detail: "Boolean type", doc: "Declares boolean (`TRUE`/`FALSE`) variables." },
  { keyword: "TEXT", kind: 14, detail: "Text string type", doc: "Declares SIMULA 67 `TEXT` references." },
  { keyword: "BEGIN", kind: 14, detail: "Compound block start", doc: "Begins a lexical block or class body." },
  { keyword: "END", kind: 14, detail: "Compound block end", doc: "Closes a matching `BEGIN` block." },
  { keyword: "COMMENT", kind: 14, detail: "Inline comment", doc: "Starts a semicolon-terminated SIMULA 67 comment." },
  {
    keyword: "UNIFORM",
    kind: 3,
    detail: "UNIFORM(a, b, U) — random draw",
    doc: "SIMULA 67 standard pseudo-random draw uniform over `[a, b)`.",
    insertText: "UNIFORM($1, $2, $3)",
  },
  {
    keyword: "NEGEXP",
    kind: 3,
    detail: "NEGEXP(a, U) — exponential draw",
    doc: "SIMULA 67 standard negative-exponential random variate with rate `a`.",
    insertText: "NEGEXP($1, $2)",
  },
  {
    keyword: "NORMAL",
    kind: 3,
    detail: "NORMAL(a, b, U) — Gaussian draw",
    doc: "SIMULA 67 standard normal random variate with mean `a` and std dev `b`.",
    insertText: "NORMAL($1, $2, $3)",
  },
];

function spanToRange(span: Simula67Span): LspRange {
  const startLine = Math.max(0, span.line - 1);
  const startChar = Math.max(0, span.col - 1);
  const endLine = span.endLine !== undefined ? Math.max(startLine, span.endLine - 1) : startLine;
  const endChar =
    span.endCol !== undefined
      ? Math.max(0, span.endCol - 1)
      : startChar + Math.max(1, span.endOffset - span.startOffset);
  return {
    start: { line: startLine, character: startChar },
    end: { line: endLine, character: endChar },
  };
}

function wordAtPosition(content: string, position: LspPosition): { word: string; range: LspRange } | null {
  const lines = content.split(/\r?\n/);
  const lineText = lines[position.line];
  if (lineText === undefined) return null;

  const chIdx = Math.max(0, Math.min(position.character, lineText.length));
  let start = chIdx;
  while (start > 0 && /[A-Za-z0-9_]/.test(lineText.charAt(start - 1))) {
    start--;
  }
  let end = chIdx;
  while (end < lineText.length && /[A-Za-z0-9_]/.test(lineText.charAt(end))) {
    end++;
  }
  if (start === end) return null;

  return {
    word: lineText.slice(start, end),
    range: {
      start: { line: position.line, character: start },
      end: { line: position.line, character: end },
    },
  };
}

/**
 * Validates SIMULA 67 source code and returns LSP diagnostics.
 */
export function validateSimula67(content: string, uri: string = "sample.sim67"): LspDiagnostic[] {
  const program = parseSimula67(content, uri);
  const diags = lintSimula67(program);
  return diags.map((d) => ({
    range: spanToRange(d.span),
    severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
    code: d.code,
    rule: d.rule,
    source: "simula67",
    message: d.message,
  }));
}

/**
 * Extracts hierarchical LSP document symbols for SIMULA 67 classes, procedures, and variables.
 */
export function getSimula67DocumentSymbols(content: string, uri: string = "sample.sim67"): LspDocumentSymbol[] {
  const program = parseSimula67(content, uri);
  const children: LspDocumentSymbol[] = [];

  for (const decl of program.declarations) {
    const r = spanToRange(decl.span);
    children.push({
      name: decl.name,
      detail: decl.refTarget ? `REF(${decl.refTarget})` : decl.varType,
      kind: LspSymbolKind.Variable,
      range: r,
      selectionRange: r,
    });
  }

  for (const proc of program.procedures) {
    const r = spanToRange(proc.span);
    children.push({
      name: proc.name,
      detail: proc.returnType ? `${proc.returnType} PROCEDURE` : "PROCEDURE",
      kind: LspSymbolKind.Function,
      range: r,
      selectionRange: r,
    });
  }

  for (const cls of program.classes) {
    const r = spanToRange(cls.span);
    const clsChildren: LspDocumentSymbol[] = [];
    for (const member of cls.declarations) {
      const mr = spanToRange(member.span);
      clsChildren.push({
        name: member.name,
        detail: member.refTarget ? `REF(${member.refTarget})` : member.varType,
        kind: LspSymbolKind.Field,
        range: mr,
        selectionRange: mr,
      });
    }
    for (const method of cls.procedures) {
      const pr = spanToRange(method.span);
      clsChildren.push({
        name: method.name,
        detail: method.returnType ? `${method.returnType} PROCEDURE` : "PROCEDURE",
        kind: LspSymbolKind.Method,
        range: pr,
        selectionRange: pr,
      });
    }
    children.push({
      name: cls.name,
      detail: cls.isProcess ? "PROCESS CLASS" : cls.superClass ? `${cls.superClass} CLASS` : "CLASS",
      kind: LspSymbolKind.Class,
      range: r,
      selectionRange: r,
      children: clsChildren,
    });
  }

  const lines = content.split(/\r?\n/);
  const lastLineIdx = Math.max(0, lines.length - 1);
  const lastLineLen = (lines[lastLineIdx] ?? "").length;
  const fullRange: LspRange = {
    start: { line: 0, character: 0 },
    end: { line: lastLineIdx, character: lastLineLen },
  };

  return [
    {
      name: program.name,
      detail: program.isSimulationBlock ? "SIMULATION" : "SIMULA 67",
      kind: LspSymbolKind.Package,
      range: fullRange,
      selectionRange: fullRange,
      children,
    },
  ];
}

/**
 * Provides markdown hover documentation for SIMULA 67 keywords, classes, procedures, and variables.
 */
export function getSimula67Hover(
  content: string,
  position: LspPosition,
  uri: string = "sample.sim67",
): LspHover | null {
  const hit = wordAtPosition(content, position);
  if (!hit) return null;

  const upper = hit.word.toUpperCase();
  const kw = SIMULA67_KEYWORDS.find((k) => k.keyword === upper);
  if (kw) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `**${kw.keyword}** — *${kw.detail}*\n\n${kw.doc}`,
      },
    };
  }

  const program = parseSimula67(content, uri);
  const cls = program.classes.find((c) => c.name.toUpperCase() === upper);
  if (cls) {
    const prefix = cls.isProcess ? "PROCESS CLASS" : cls.superClass ? `${cls.superClass} CLASS` : "CLASS";
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `**${prefix} \`${cls.name}\`**\n\nMembers: ${cls.declarations.length}, Procedures: ${cls.procedures.length}`,
      },
    };
  }

  const proc = program.procedures.find((p) => p.name.toUpperCase() === upper);
  if (proc) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `**${proc.returnType ? `${proc.returnType} ` : ""}PROCEDURE \`${proc.name}\`**`,
      },
    };
  }

  const decl =
    program.declarations.find((d) => d.name.toUpperCase() === upper) ??
    program.classes.flatMap((c) => c.declarations).find((d) => d.name.toUpperCase() === upper);
  if (decl) {
    const typeLabel = decl.refTarget ? `REF(${decl.refTarget})` : decl.varType;
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `**\`${decl.name}\`** : \`${typeLabel}\` *(scope: ${decl.scope})*`,
      },
    };
  }

  return null;
}

/**
 * Provides LSP completion items for SIMULA 67 keywords, simulation primitives, and declared symbols.
 */
export function getSimula67Completions(
  content: string,
  position: LspPosition,
  uri: string = "sample.sim67",
): LspCompletionItem[] {
  const hit = wordAtPosition(content, position);
  const prefix = hit ? hit.word.toUpperCase() : "";
  const items: LspCompletionItem[] = [];
  const seen = new Set<string>();

  for (const kw of SIMULA67_KEYWORDS) {
    if (!prefix || kw.keyword.startsWith(prefix)) {
      seen.add(kw.keyword.toUpperCase());
      const item: LspCompletionItem = {
        label: kw.keyword,
        kind: kw.kind,
        detail: kw.detail,
        documentation: kw.doc,
      };
      if (kw.insertText !== undefined) {
        item.insertText = kw.insertText;
      }
      items.push(item);
    }
  }

  const program = parseSimula67(content, uri);
  for (const cls of program.classes) {
    const upper = cls.name.toUpperCase();
    if (!seen.has(upper) && (!prefix || upper.startsWith(prefix))) {
      seen.add(upper);
      items.push({
        label: cls.name,
        kind: 7,
        detail: cls.isProcess ? "PROCESS CLASS" : "CLASS",
      });
    }
  }

  for (const decl of [...program.declarations, ...program.classes.flatMap((c) => c.declarations)]) {
    const upper = decl.name.toUpperCase();
    if (!seen.has(upper) && (!prefix || upper.startsWith(prefix))) {
      seen.add(upper);
      items.push({
        label: decl.name,
        kind: 6,
        detail: decl.refTarget ? `REF(${decl.refTarget})` : decl.varType,
      });
    }
  }

  return items;
}
