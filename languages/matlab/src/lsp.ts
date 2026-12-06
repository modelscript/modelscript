// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Language Server Protocol (LSP) services for Classic MATLAB M-Files (1984):
 * diagnostics, document symbols, hover documentation, and completions.
 */

import { lintMatlab } from "./lints/index.js";
import { parseMatlab } from "./parser/index.js";
import type { MatlabSpan, MatlabStatement } from "./types.js";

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

interface KeywordDoc {
  keyword: string;
  detail: string;
  doc: string;
}

const MATLAB_KEYWORDS: readonly KeywordDoc[] = [
  {
    keyword: "function",
    detail: "Function definition",
    doc: "Declares an M-file function header: `function [out] = name(in)`.",
  },
  {
    keyword: "for",
    detail: "Counted loop",
    doc: "Repeats statements over a range or matrix column: `for k = 1:n ... end`.",
  },
  {
    keyword: "while",
    detail: "Conditional loop",
    doc: "Repeats statements while a scalar condition is nonzero: `while cond ... end`.",
  },
  {
    keyword: "if",
    detail: "Conditional branch",
    doc: "Executes statements conditionally (`if ... elseif ... else ... end`).",
  },
  { keyword: "elseif", detail: "Else-if branch", doc: "Secondary conditional branch inside an `if` block." },
  {
    keyword: "else",
    detail: "Fallback branch",
    doc: "Default branch inside an `if` block when prior conditions are false.",
  },
  {
    keyword: "end",
    detail: "Block terminator",
    doc: "Terminates `for`, `while`, `if`, or `function` blocks (also represents last index in expressions).",
  },
  { keyword: "return", detail: "Return control", doc: "Returns from the current M-file function or script." },
  { keyword: "break", detail: "Loop exit", doc: "Terminates execution of the innermost `for` or `while` loop." },
  {
    keyword: "global",
    detail: "Global variable declaration",
    doc: "Shares variables across workspace and function scopes.",
  },
];

const MATLAB_BUILTINS: readonly KeywordDoc[] = [
  {
    keyword: "ode45",
    detail: "Dormand-Prince RK(4,5) solver",
    doc: "Integrates non-stiff ODEs `y' = f(t, y)`: `[t, y] = ode45('rhs', tspan, y0)`.",
  },
  {
    keyword: "ode23",
    detail: "Bogacki-Shampine RK(2,3) solver",
    doc: "Low-order Runge-Kutta ODE solver: `[t, y] = ode23('rhs', tspan, y0)`.",
  },
  { keyword: "zeros", detail: "Zero matrix", doc: "Creates an `m`-by-`n` matrix of zeros: `zeros(m, n)`." },
  { keyword: "ones", detail: "Ones matrix", doc: "Creates an `m`-by-`n` matrix of ones: `ones(m, n)`." },
  { keyword: "eye", detail: "Identity matrix", doc: "Creates an `n`-by-`n` identity matrix: `eye(n)`." },
  {
    keyword: "linspace",
    detail: "Linearly spaced vector",
    doc: "Generates `n` linearly spaced points between `a` and `b`: `linspace(a, b, n)`.",
  },
  { keyword: "sin", detail: "Sine function", doc: "Elementwise sine of argument in radians." },
  { keyword: "cos", detail: "Cosine function", doc: "Elementwise cosine of argument in radians." },
  { keyword: "exp", detail: "Exponential function", doc: "Elementwise exponential `e^x`." },
  { keyword: "sqrt", detail: "Square root", doc: "Elementwise square root." },
  { keyword: "abs", detail: "Absolute value / magnitude", doc: "Elementwise absolute value or complex magnitude." },
  {
    keyword: "eig",
    detail: "Eigenvalues and eigenvectors",
    doc: "Computes eigenvalues/eigenvectors of a square matrix using EISPACK routines.",
  },
  {
    keyword: "svd",
    detail: "Singular value decomposition",
    doc: "Computes matrix singular value decomposition using LINPACK routines.",
  },
  { keyword: "inv", detail: "Matrix inverse", doc: "Computes the inverse of a square nonsingular matrix." },
  { keyword: "det", detail: "Matrix determinant", doc: "Computes the determinant of a square matrix." },
  { keyword: "size", detail: "Array dimensions", doc: "Returns row and column counts of a matrix." },
  { keyword: "length", detail: "Vector length", doc: "Returns the largest dimension of an array." },
  { keyword: "plot", detail: "2-D line plot", doc: "Creates a 2-D plot of `y` versus `x`: `plot(x, y)`." },
  {
    keyword: "disp",
    detail: "Display value",
    doc: "Displays the value of a variable or string without printing its name.",
  },
];

function spanToRange(span: MatlabSpan): LspRange {
  const startLine = Math.max(0, span.line - 1);
  const startChar = Math.max(0, span.col - 1);
  const length = Math.max(1, span.endOffset - span.startOffset);
  return {
    start: { line: startLine, character: startChar },
    end: { line: startLine, character: startChar + length },
  };
}

function collectAssignSymbols(stmts: MatlabStatement[], out: LspDocumentSymbol[], seen: Set<string>): void {
  for (const stmt of stmts) {
    if (stmt.kind === "assign") {
      const names = stmt.targets && stmt.targets.length > 0 ? stmt.targets : [stmt.target];
      for (const name of names) {
        if (seen.has(name)) continue;
        seen.add(name);
        const range = spanToRange(stmt.span);
        out.push({
          name,
          detail: stmt.indices ? "indexed assignment" : "variable",
          kind: LspSymbolKind.Variable,
          range,
          selectionRange: range,
        });
      }
    } else if (stmt.kind === "for") {
      if (!seen.has(stmt.iterator)) {
        seen.add(stmt.iterator);
        const range = spanToRange(stmt.span);
        out.push({
          name: stmt.iterator,
          detail: "loop index",
          kind: LspSymbolKind.Variable,
          range,
          selectionRange: range,
        });
      }
      collectAssignSymbols(stmt.body, out, seen);
    } else if (stmt.kind === "while") {
      collectAssignSymbols(stmt.body, out, seen);
    } else if (stmt.kind === "if") {
      collectAssignSymbols(stmt.thenBody, out, seen);
      for (const br of stmt.elseIfBranches) {
        collectAssignSymbols(br.body, out, seen);
      }
      collectAssignSymbols(stmt.elseBody, out, seen);
    }
  }
}

function wordAtPosition(content: string, position: LspPosition): { word: string; range: LspRange } | null {
  const lines = content.split(/\r?\n/);
  const lineText = lines[position.line];
  if (lineText === undefined) return null;

  const isIdent = (ch: string): boolean => /[A-Za-z0-9_]/.test(ch);
  let start = Math.min(position.character, lineText.length);
  while (start > 0 && isIdent(lineText[start - 1]!)) start--;
  let end = Math.min(position.character, lineText.length);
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
 * Validates Classic MATLAB source text and returns LSP diagnostics.
 */
export function validateMatlab(content: string, uri = "sample.m"): LspDiagnostic[] {
  const program = parseMatlab(content, uri);
  const diags = lintMatlab(program);
  return diags.map((d) => ({
    range: spanToRange(d.span),
    severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
    code: d.id,
    rule: d.rule,
    source: "matlab",
    message: d.message,
  }));
}

/**
 * Extracts hierarchical document symbols for Classic MATLAB functions and variables.
 */
export function getMatlabDocumentSymbols(content: string, uri = "sample.m"): LspDocumentSymbol[] {
  const program = parseMatlab(content, uri);
  const result: LspDocumentSymbol[] = [];

  for (const fn of program.functions) {
    const fnRange = spanToRange(fn.span);
    const children: LspDocumentSymbol[] = [];
    const seen = new Set<string>();

    for (const out of fn.outputs) {
      if (seen.has(out)) continue;
      seen.add(out);
      children.push({
        name: out,
        detail: "output",
        kind: LspSymbolKind.Property,
        range: fnRange,
        selectionRange: fnRange,
      });
    }

    for (const inp of fn.inputs) {
      if (seen.has(inp)) continue;
      seen.add(inp);
      children.push({
        name: inp,
        detail: "parameter",
        kind: LspSymbolKind.Field,
        range: fnRange,
        selectionRange: fnRange,
      });
    }

    collectAssignSymbols(fn.body, children, seen);

    result.push({
      name: fn.name,
      detail: `(${fn.inputs.join(", ")}) -> [${fn.outputs.join(", ")}]`,
      kind: LspSymbolKind.Function,
      range: fnRange,
      selectionRange: fnRange,
      children,
    });
  }

  if (program.statements.length > 0) {
    const seen = new Set<string>();
    collectAssignSymbols(program.statements, result, seen);
  }

  return result;
}

/**
 * Provides contextual hover documentation for Classic MATLAB keywords, built-ins, and user symbols.
 */
export function getMatlabHover(content: string, position: LspPosition, uri = "sample.m"): LspHover | null {
  const hit = wordAtPosition(content, position);
  if (!hit) return null;

  const kw = MATLAB_KEYWORDS.find((k) => k.keyword === hit.word);
  if (kw) {
    return {
      contents: {
        kind: "markdown",
        value: `**\`${kw.keyword}\`** — *${kw.detail}*\n\n${kw.doc}`,
      },
      range: hit.range,
    };
  }

  const builtin = MATLAB_BUILTINS.find((b) => b.keyword === hit.word);
  if (builtin) {
    return {
      contents: {
        kind: "markdown",
        value: `**\`${builtin.keyword}\`** — *${builtin.detail}*\n\n${builtin.doc}`,
      },
      range: hit.range,
    };
  }

  const program = parseMatlab(content, uri);
  const fn = program.functions.find((f) => f.name === hit.word);
  if (fn) {
    const sig = `function [${fn.outputs.join(", ")}] = ${fn.name}(${fn.inputs.join(", ")})`;
    const docLine = fn.docComment ? `\n\n${fn.docComment}` : "";
    return {
      contents: {
        kind: "markdown",
        value: `\`\`\`matlab\n${sig}\n\`\`\`${docLine}`,
      },
      range: hit.range,
    };
  }

  if (program.parameters.includes(hit.word)) {
    return {
      contents: {
        kind: "markdown",
        value: `**\`${hit.word}\`** — Classic MATLAB scalar parameter`,
      },
      range: hit.range,
    };
  }

  if (program.variables.includes(hit.word)) {
    return {
      contents: {
        kind: "markdown",
        value: `**\`${hit.word}\`** — Classic MATLAB workspace/local variable`,
      },
      range: hit.range,
    };
  }

  return null;
}

/**
 * Provides completions for Classic MATLAB keywords, built-in functions, and symbols declared in the M-file.
 */
export function getMatlabCompletions(content: string, _position: LspPosition, uri = "sample.m"): LspCompletionItem[] {
  const items: LspCompletionItem[] = [];
  const seen = new Set<string>();

  for (const kw of MATLAB_KEYWORDS) {
    seen.add(kw.keyword);
    items.push({
      label: kw.keyword,
      kind: 14,
      detail: kw.detail,
      documentation: kw.doc,
    });
  }

  for (const b of MATLAB_BUILTINS) {
    if (seen.has(b.keyword)) continue;
    seen.add(b.keyword);
    items.push({
      label: b.keyword,
      kind: 3,
      detail: b.detail,
      documentation: b.doc,
    });
  }

  const program = parseMatlab(content, uri);
  for (const fn of program.functions) {
    if (seen.has(fn.name)) continue;
    seen.add(fn.name);
    items.push({
      label: fn.name,
      kind: 3,
      detail: `M-file function (${fn.inputs.join(", ")})`,
      documentation: fn.docComment,
    });
  }

  const paramSet = new Set(program.parameters);
  for (const v of program.variables) {
    if (seen.has(v)) continue;
    seen.add(v);
    items.push({
      label: v,
      kind: paramSet.has(v) ? 21 : 6,
      detail: paramSet.has(v) ? "Scalar parameter" : "MATLAB variable",
    });
  }

  return items;
}
