// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Language Server Protocol (LSP) services for LISP 1.5 & Macsyma (`@modelscript/lisp`).
 *
 * Provides diagnostics, document symbols, hover documentation, and completions.
 */

import type { LispDiagnosticSeverity } from "./errors.js";
import { lintLisp } from "./lints/index.js";
import { parseLisp } from "./parser/index.js";
import type { LispSpan } from "./types.js";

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

const LISP_KEYWORDS: Array<{ keyword: string; detail: string; doc: string }> = [
  {
    keyword: "DEFUN",
    detail: "Function definition",
    doc: "Defines a named LISP 1.5 function: `(DEFUN name (params...) body...)`.",
  },
  {
    keyword: "SETQ",
    detail: "Variable assignment",
    doc: "Evaluates a value and binds it to an unevaluated symbol: `(SETQ sym val)`.",
  },
  {
    keyword: "LAMBDA",
    detail: "Anonymous function",
    doc: "Constructs an anonymous function: `(LAMBDA (params...) body...)`.",
  },
  {
    keyword: "COND",
    detail: "Conditional form",
    doc: "Multi-branch conditional evaluation: `(COND (test1 res1) ...)`.",
  },
  {
    keyword: "LET",
    detail: "Lexical binding",
    doc: "Binds local variables over a body: `(LET ((var val) ...) body...)`.",
  },
  { keyword: "QUOTE", detail: "Symbolic quotation", doc: "Returns an expression unevaluated as symbolic data." },
  { keyword: "AND", detail: "Logical conjunction", doc: "Short-circuit logical AND over S-expressions." },
  { keyword: "OR", detail: "Logical disjunction", doc: "Short-circuit logical OR over S-expressions." },
  { keyword: "NOT", detail: "Logical negation", doc: "Returns `T` if argument is `NIL`, otherwise `NIL`." },
  { keyword: "T", detail: "Boolean true", doc: "Canonical LISP 1.5 truth atom." },
  { keyword: "NIL", detail: "Empty list / false", doc: "Canonical LISP 1.5 empty list and falsity atom." },
];

const LISP_MACSYMA_BUILTINS: Array<{ name: string; detail: string; doc: string }> = [
  { name: "diff", detail: "diff(expr, var, [order])", doc: "Macsyma symbolic differentiation with respect to `var`." },
  {
    name: "integrate",
    detail: "integrate(expr, var, [a, b])",
    doc: "Macsyma symbolic or definite integration with respect to `var`.",
  },
  { name: "solve", detail: "solve(eq, var)", doc: "Solves algebraic equation(s) symbolically for `var`." },
  {
    name: "ode2",
    detail: "ode2(eq, y, x)",
    doc: "Solves first- and second-order ordinary differential equations symbolically.",
  },
  { name: "ratsimp", detail: "ratsimp(expr)", doc: "Simplifies rational algebraic expressions canonically." },
  { name: "expand", detail: "expand(expr)", doc: "Expands products and positive integer powers." },
  { name: "factor", detail: "factor(expr)", doc: "Factors polynomials over the integers." },
  { name: "subst", detail: "subst(new, old, expr)", doc: "Substitutes `new` for `old` inside `expr`." },
  {
    name: "CAR",
    detail: "(CAR pair)",
    doc: "Returns the first element (Contents of Address part of Register) of a cons cell.",
  },
  {
    name: "CDR",
    detail: "(CDR pair)",
    doc: "Returns the tail (Contents of Decrement part of Register) of a cons cell.",
  },
  { name: "CONS", detail: "(CONS a d)", doc: "Allocates a new cons cell pairing `a` and `d`." },
  { name: "LIST", detail: "(LIST x1 x2 ...)", doc: "Constructs a proper list from evaluated arguments." },
  { name: "MAPCAR", detail: "(MAPCAR fn list)", doc: "Applies `fn` to each element of `list` and collects results." },
  { name: "EXPT", detail: "(EXPT base power)", doc: "Computes `base` raised to `power`." },
];

function toLspSeverity(sev: LispDiagnosticSeverity): 1 | 2 | 3 {
  if (sev === "error") return 1;
  if (sev === "warning") return 2;
  return 3;
}

function makeRange(span: LispSpan): LspRange {
  const zeroLine = Math.max(0, span.line - 1);
  const zeroChar = Math.max(0, span.col - 1);
  const zeroEndLine = span.endLine !== undefined ? Math.max(zeroLine, span.endLine - 1) : zeroLine;
  const zeroEndChar = span.endCol !== undefined ? Math.max(0, span.endCol - 1) : zeroChar + 1;
  return {
    start: { line: zeroLine, character: zeroChar },
    end: {
      line: zeroEndLine,
      character: zeroEndLine === zeroLine ? Math.max(zeroChar + 1, zeroEndChar) : zeroEndChar,
    },
  };
}

function wordAtPosition(content: string, position: LspPosition): { word: string; range: LspRange } | null {
  const lines = content.split(/\r?\n/);
  const lineText = lines[position.line];
  if (lineText === undefined) return null;

  const isIdent = (ch: string): boolean => /[A-Za-z0-9_-]/.test(ch);
  let start = Math.min(position.character, lineText.length);
  while (start > 0 && isIdent(lineText[start - 1] ?? "")) start--;
  let end = Math.min(position.character, lineText.length);
  while (end < lineText.length && isIdent(lineText[end] ?? "")) end++;

  while (start < end && lineText[start] === "-") start++;
  while (end > start && lineText[end - 1] === "-") end--;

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
 * Validates a LISP 1.5 or Macsyma source document and returns LSP diagnostics.
 */
export function validateLisp(content: string, uri: string = "sample.lsp"): LspDiagnostic[] {
  const program = parseLisp(content, uri);
  const diags = lintLisp(program);

  return diags.map((d) => {
    const zeroLine = Math.max(0, d.line - 1);
    const startChar = Math.max(0, d.column - 1);
    const len = Math.max(1, d.endOffset - d.startOffset);
    return {
      range: {
        start: { line: zeroLine, character: startChar },
        end: { line: zeroLine, character: startChar + len },
      },
      severity: toLspSeverity(d.severity),
      code: d.id,
      rule: d.rule,
      source: "modelscript-lisp",
      message: d.message,
    };
  });
}

/**
 * Extracts hierarchical LSP document symbols for a LISP 1.5 or Macsyma source file.
 */
export function getLispDocumentSymbols(content: string, uri: string = "sample.lsp"): LspDocumentSymbol[] {
  const program = parseLisp(content, uri);
  const children: LspDocumentSymbol[] = [];

  for (const assign of program.assignments) {
    const r = makeRange(assign.span);
    children.push({
      name: assign.target,
      detail: `${assign.dialect === "lisp" ? "SETQ" : "bind"} = ${assign.rawValue}`,
      kind: LspSymbolKind.Variable,
      range: r,
      selectionRange: r,
    });
  }

  for (const fn of program.functions) {
    const r = makeRange(fn.span);
    const paramChildren: LspDocumentSymbol[] = fn.params.map((p) => ({
      name: p,
      detail: "parameter",
      kind: LspSymbolKind.Variable,
      range: r,
      selectionRange: r,
    }));
    children.push({
      name: fn.name,
      detail: `${fn.dialect === "lisp" ? "DEFUN" : "fn"}(${fn.params.join(", ")})`,
      kind: LspSymbolKind.Function,
      range: r,
      selectionRange: r,
      ...(paramChildren.length > 0 ? { children: paramChildren } : {}),
    });
  }

  for (const eq of program.equations) {
    if (eq.name) {
      const r = makeRange(eq.span);
      children.push({
        name: `${eq.name} (equation)`,
        detail: eq.rawText,
        kind: LspSymbolKind.Property,
        range: r,
        selectionRange: r,
      });
    }
  }

  const fullRange = makeRange(program.span);
  const firstLineEnd = (content.split(/\r?\n/)[0] ?? "").length;

  return [
    {
      name: program.name,
      detail: `LISP/Macsyma (${program.dialect}, ${program.functions.length} functions, ${program.assignments.length} bindings)`,
      kind: LspSymbolKind.Module,
      range: fullRange,
      selectionRange: {
        start: { line: 0, character: 0 },
        end: { line: 0, character: Math.max(1, firstLineEnd) },
      },
      children,
    },
  ];
}

/**
 * Provides markdown hover documentation for LISP 1.5 special forms, Macsyma CAS functions, and user symbols.
 */
export function getLispHover(content: string, position: LspPosition, uri: string = "sample.lsp"): LspHover | null {
  const hit = wordAtPosition(content, position);
  if (!hit) return null;

  const upper = hit.word.toUpperCase();

  const kw = LISP_KEYWORDS.find((k) => k.keyword === upper);
  if (kw) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `**${kw.keyword}** — *${kw.detail}*\n\n${kw.doc}`,
      },
    };
  }

  const builtin = LISP_MACSYMA_BUILTINS.find((b) => b.name.toUpperCase() === upper);
  if (builtin) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `**\`${builtin.detail}\`**\n\n${builtin.doc}`,
      },
    };
  }

  const program = parseLisp(content, uri);
  const fn = program.functions.find((f) => f.name.toUpperCase() === upper);
  if (fn) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `**${fn.dialect === "lisp" ? "DEFUN" : "Macsyma function"} \`${fn.name}(${fn.params.join(", ")})\`**`,
      },
    };
  }

  const assign = program.assignments.find((a) => a.target.toUpperCase() === upper);
  if (assign) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `**${assign.dialect === "lisp" ? "SETQ" : "Macsyma binding"} \`${assign.target}\`** = \`${assign.rawValue}\``,
      },
    };
  }

  for (const f of program.functions) {
    if (f.params.some((p) => p.toUpperCase() === upper)) {
      return {
        range: hit.range,
        contents: {
          kind: "markdown",
          value: `**parameter \`${hit.word}\`** of \`${f.name}\``,
        },
      };
    }
  }

  return null;
}

/**
 * Provides LSP completion items for LISP 1.5 keywords, Macsyma CAS functions, and declared symbols.
 */
export function getLispCompletions(
  content: string,
  position: LspPosition,
  uri: string = "sample.lsp",
): LspCompletionItem[] {
  const items: LspCompletionItem[] = [];
  const hit = wordAtPosition(content, position);
  const prefix = hit ? hit.word.toUpperCase() : "";
  const seen = new Set<string>();

  for (const kw of LISP_KEYWORDS) {
    if (!prefix || kw.keyword.toUpperCase().startsWith(prefix)) {
      seen.add(kw.keyword.toUpperCase());
      items.push({
        label: kw.keyword,
        kind: 14,
        detail: kw.detail,
        documentation: kw.doc,
      });
    }
  }

  for (const b of LISP_MACSYMA_BUILTINS) {
    if (!seen.has(b.name.toUpperCase()) && (!prefix || b.name.toUpperCase().startsWith(prefix))) {
      seen.add(b.name.toUpperCase());
      items.push({
        label: b.name,
        kind: 3,
        detail: b.detail,
        documentation: b.doc,
      });
    }
  }

  const program = parseLisp(content, uri);
  for (const fn of program.functions) {
    if (!seen.has(fn.name.toUpperCase()) && (!prefix || fn.name.toUpperCase().startsWith(prefix))) {
      seen.add(fn.name.toUpperCase());
      items.push({
        label: fn.name,
        kind: 3,
        detail: `(${fn.name} ${fn.params.join(" ")})`,
      });
    }
    for (const p of fn.params) {
      if (!seen.has(p.toUpperCase()) && (!prefix || p.toUpperCase().startsWith(prefix))) {
        seen.add(p.toUpperCase());
        items.push({
          label: p,
          kind: 6,
          detail: `parameter of ${fn.name}`,
        });
      }
    }
  }

  for (const assign of program.assignments) {
    if (!seen.has(assign.target.toUpperCase()) && (!prefix || assign.target.toUpperCase().startsWith(prefix))) {
      seen.add(assign.target.toUpperCase());
      items.push({
        label: assign.target,
        kind: 6,
        detail: `${assign.dialect === "lisp" ? "SETQ" : "bind"} = ${assign.rawValue}`,
      });
    }
  }

  return items;
}
