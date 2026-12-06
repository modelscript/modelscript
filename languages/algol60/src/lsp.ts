// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Language Server Protocol (LSP) services for ALGOL 60 (`@modelscript/algol60`).
 *
 * Provides diagnostics, document symbols, hover documentation, and completions.
 */

import type { Algol60DiagnosticSeverity } from "./errors.js";
import { lintAlgol60 } from "./lints/index.js";
import { parseAlgol60 } from "./parser/index.js";
import type { Algol60Declaration } from "./types.js";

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

const ALGOL60_KEYWORDS: Array<{ keyword: string; detail: string; doc: string }> = [
  { keyword: "begin", detail: "Block start", doc: "Opens an ALGOL 60 compound statement or lexical block." },
  { keyword: "end", detail: "Block end", doc: "Closes an ALGOL 60 compound statement or lexical block." },
  {
    keyword: "real",
    detail: "Floating-point type",
    doc: "Declares real (floating-point) scalar variables, arrays, or procedures.",
  },
  { keyword: "integer", detail: "Integer type", doc: "Declares integer scalar variables, arrays, or procedures." },
  { keyword: "Boolean", detail: "Boolean type", doc: "Declares Boolean scalar variables, arrays, or procedures." },
  {
    keyword: "array",
    detail: "Array declarator",
    doc: "Declares subscripted arrays with explicit `[lower:upper]` bounds.",
  },
  {
    keyword: "own",
    detail: "Persistent storage",
    doc: "Retains local variable values across re-entries into a block or procedure.",
  },
  { keyword: "procedure", detail: "Procedure declaration", doc: "Declares a subroutine or function procedure." },
  {
    keyword: "value",
    detail: "Call-by-value specifier",
    doc: "Specifies formal parameters evaluated once at procedure entry.",
  },
  {
    keyword: "for",
    detail: "Iteration header",
    doc: "Starts an ALGOL 60 `for ... := ... step ... until ... do` loop.",
  },
  { keyword: "step", detail: "Loop increment", doc: "Specifies the arithmetic step increment in a `for` loop." },
  { keyword: "until", detail: "Loop bound", doc: "Specifies the termination bound in a `for` loop." },
  { keyword: "while", detail: "Loop condition", doc: "Repeats a `for` clause while a Boolean condition holds." },
  { keyword: "do", detail: "Loop body introducer", doc: "Introduces the controlled statement of a `for` loop." },
  { keyword: "if", detail: "Conditional header", doc: "Introduces a conditional statement or expression." },
  { keyword: "then", detail: "True branch", doc: "Introduces the consequent branch of an `if` construct." },
  { keyword: "else", detail: "False branch", doc: "Introduces the alternative branch of an `if` construct." },
  { keyword: "goto", detail: "Unconditional jump", doc: "Transfers control to a labeled statement." },
  { keyword: "comment", detail: "Comment directive", doc: "Introduces a comment terminated by a semicolon `;`." },
  { keyword: "true", detail: "Boolean literal", doc: "Boolean truth value." },
  { keyword: "false", detail: "Boolean literal", doc: "Boolean falsehood value." },
];

const ALGOL60_BUILTINS: Array<{ name: string; detail: string; doc: string }> = [
  { name: "sin", detail: "real procedure sin(x)", doc: "Standard ALGOL 60 trigonometric sine function." },
  { name: "cos", detail: "real procedure cos(x)", doc: "Standard ALGOL 60 trigonometric cosine function." },
  { name: "arctan", detail: "real procedure arctan(x)", doc: "Standard ALGOL 60 inverse tangent function." },
  { name: "sqrt", detail: "real procedure sqrt(x)", doc: "Standard ALGOL 60 square root function." },
  { name: "exp", detail: "real procedure exp(x)", doc: "Standard ALGOL 60 exponential function e^x." },
  { name: "ln", detail: "real procedure ln(x)", doc: "Standard ALGOL 60 natural logarithm function." },
  { name: "abs", detail: "real procedure abs(x)", doc: "Standard ALGOL 60 absolute value function." },
  { name: "sign", detail: "integer procedure sign(x)", doc: "Standard ALGOL 60 signum function (-1, 0, +1)." },
  { name: "entier", detail: "integer procedure entier(x)", doc: "Standard ALGOL 60 floor integer conversion." },
];

function toLspSeverity(sev: Algol60DiagnosticSeverity): 1 | 2 | 3 {
  if (sev === "error") return 1;
  if (sev === "warning") return 2;
  return 3;
}

function makeRange(line: number, col: number, endLine?: number, endCol?: number): LspRange {
  const zeroLine = Math.max(0, line - 1);
  const zeroChar = Math.max(0, col - 1);
  const zeroEndLine = endLine !== undefined ? Math.max(zeroLine, endLine - 1) : zeroLine;
  const zeroEndChar = endCol !== undefined ? Math.max(0, endCol - 1) : zeroChar + 1;
  return {
    start: { line: zeroLine, character: zeroChar },
    end: {
      line: zeroEndLine,
      character: zeroEndLine === zeroLine ? Math.max(zeroChar + 1, zeroEndChar) : zeroEndChar,
    },
  };
}

function prefixAtPosition(content: string, position: LspPosition): string {
  const lines = content.split(/\r?\n/);
  const lineText = lines[position.line];
  if (lineText === undefined) return "";

  const isIdent = (ch: string): boolean => /[A-Za-z0-9_]/.test(ch);
  const end = Math.min(position.character, lineText.length);
  let start = end;
  while (start > 0 && isIdent(lineText[start - 1] ?? "")) start--;
  return lineText.slice(start, end);
}

function wordAtPosition(content: string, position: LspPosition): { word: string; range: LspRange } | null {
  const lines = content.split(/\r?\n/);
  const lineText = lines[position.line];
  if (lineText === undefined) return null;

  const isIdent = (ch: string): boolean => /[A-Za-z0-9_]/.test(ch);
  let start = Math.min(position.character, lineText.length);
  while (start > 0 && isIdent(lineText[start - 1] ?? "")) start--;
  let end = Math.min(position.character, lineText.length);
  while (end < lineText.length && isIdent(lineText[end] ?? "")) end++;

  if (end <= start) return null;
  return {
    word: lineText.slice(start, end),
    range: {
      start: { line: position.line, character: start },
      end: { line: position.line, character: end },
    },
  };
}

function declToSymbols(decls: Algol60Declaration[]): LspDocumentSymbol[] {
  const result: LspDocumentSymbol[] = [];
  for (const decl of decls) {
    const r = makeRange(decl.span.line, decl.span.col, decl.span.endLine, decl.span.endCol);
    if (decl.kind === "var") {
      result.push({
        name: decl.name,
        detail: `${decl.own ? "own " : ""}${decl.varType}`,
        kind: LspSymbolKind.Variable,
        range: r,
        selectionRange: r,
      });
    } else if (decl.kind === "array") {
      result.push({
        name: decl.name,
        detail: `${decl.elementType} array [${decl.bounds.length}D]`,
        kind: LspSymbolKind.Property,
        range: r,
        selectionRange: r,
      });
    } else {
      const children: LspDocumentSymbol[] = [];
      for (const p of decl.params) {
        const pType = decl.paramTypes[p] ?? "unspecified";
        const byVal = decl.valueParams.includes(p) ? "value " : "";
        children.push({
          name: p,
          detail: `${byVal}${pType} parameter`,
          kind: LspSymbolKind.Variable,
          range: r,
          selectionRange: r,
        });
      }
      children.push(...declToSymbols(decl.declarations));
      result.push({
        name: decl.name,
        detail: `${decl.returnType ? `${decl.returnType} ` : ""}procedure(${decl.params.join(", ")})`,
        kind: LspSymbolKind.Function,
        range: r,
        selectionRange: r,
        children,
      });
    }
  }
  return result;
}

/**
 * Validates an ALGOL 60 source document and returns LSP diagnostics.
 */
export function validateAlgol60(content: string, uri: string = "sample.alg"): LspDiagnostic[] {
  const program = parseAlgol60(content, uri);
  const diags = lintAlgol60(program);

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
      source: "modelscript-algol60",
      message: d.message,
    };
  });
}

/**
 * Extracts hierarchical LSP document symbols for an ALGOL 60 source file.
 */
export function getAlgol60DocumentSymbols(content: string, uri: string = "sample.alg"): LspDocumentSymbol[] {
  const program = parseAlgol60(content, uri);
  const children = declToSymbols(program.declarations);
  const fullRange = makeRange(program.span.line, program.span.col, program.span.endLine, program.span.endCol);
  const firstLineEnd = (content.split(/\r?\n/)[0] ?? "").length;

  return [
    {
      name: program.name,
      detail: `ALGOL 60 (${program.procedures.length} procedures, ${program.assignments.length} assignments)`,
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
 * Provides markdown hover documentation for ALGOL 60 keywords, standard functions, and symbols.
 */
export function getAlgol60Hover(content: string, position: LspPosition, uri: string = "sample.alg"): LspHover | null {
  const hit = wordAtPosition(content, position);
  if (!hit) return null;

  const kw = ALGOL60_KEYWORDS.find((k) => k.keyword === hit.word);
  if (kw) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `**${kw.keyword}** — *${kw.detail}*\n\n${kw.doc}`,
      },
    };
  }

  const builtin = ALGOL60_BUILTINS.find((b) => b.name === hit.word);
  if (builtin) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `**\`${builtin.detail}\`**\n\n${builtin.doc}`,
      },
    };
  }

  const program = parseAlgol60(content, uri);
  for (const decl of program.declarations) {
    if (decl.name === hit.word) {
      if (decl.kind === "var") {
        return {
          range: hit.range,
          contents: {
            kind: "markdown",
            value: `**${decl.own ? "own " : ""}${decl.varType} \`${decl.name}\`**`,
          },
        };
      }
      if (decl.kind === "array") {
        return {
          range: hit.range,
          contents: {
            kind: "markdown",
            value: `**${decl.elementType} array \`${decl.name}\`** (${decl.bounds.length}D)`,
          },
        };
      }
      return {
        range: hit.range,
        contents: {
          kind: "markdown",
          value: `**${decl.returnType ? `${decl.returnType} ` : ""}procedure \`${decl.name}(${decl.params.join(", ")})\`**`,
        },
      };
    }
    if (decl.kind === "procedure") {
      if (decl.params.includes(hit.word)) {
        const pType = decl.paramTypes[hit.word] ?? "unspecified";
        const byVal = decl.valueParams.includes(hit.word) ? " (call-by-value)" : " (call-by-name)";
        return {
          range: hit.range,
          contents: {
            kind: "markdown",
            value: `**parameter \`${hit.word}\`**: \`${pType}\`${byVal} in \`${decl.name}\``,
          },
        };
      }
      const localDecl = decl.declarations.find((d) => d.name === hit.word);
      if (localDecl && localDecl.kind === "var") {
        return {
          range: hit.range,
          contents: {
            kind: "markdown",
            value: `**${localDecl.varType} \`${localDecl.name}\`** (local to \`${decl.name}\`)`,
          },
        };
      }
    }
  }

  return null;
}

/**
 * Provides LSP completion items for ALGOL 60 keywords, standard functions, and declared symbols.
 */
export function getAlgol60Completions(
  content: string,
  position: LspPosition,
  uri: string = "sample.alg",
): LspCompletionItem[] {
  const items: LspCompletionItem[] = [];
  const prefix = prefixAtPosition(content, position);
  const seen = new Set<string>();

  for (const kw of ALGOL60_KEYWORDS) {
    if (!prefix || kw.keyword.startsWith(prefix)) {
      seen.add(kw.keyword);
      items.push({
        label: kw.keyword,
        kind: 14,
        detail: kw.detail,
        documentation: kw.doc,
      });
    }
  }

  for (const b of ALGOL60_BUILTINS) {
    if (!seen.has(b.name) && (!prefix || b.name.startsWith(prefix))) {
      seen.add(b.name);
      items.push({
        label: b.name,
        kind: 3,
        detail: b.detail,
        documentation: b.doc,
        insertText: `${b.name}($1)`,
      });
    }
  }

  const program = parseAlgol60(content, uri);
  const addDecls = (decls: Algol60Declaration[]): void => {
    for (const decl of decls) {
      if (!seen.has(decl.name) && (!prefix || decl.name.startsWith(prefix))) {
        seen.add(decl.name);
        if (decl.kind === "procedure") {
          items.push({
            label: decl.name,
            kind: 3,
            detail: `${decl.returnType ? `${decl.returnType} ` : ""}procedure(${decl.params.join(", ")})`,
          });
        } else {
          items.push({
            label: decl.name,
            kind: 6,
            detail: decl.kind === "var" ? decl.varType : `${decl.elementType} array`,
          });
        }
      }
      if (decl.kind === "procedure") {
        for (const p of decl.params) {
          if (!seen.has(p) && (!prefix || p.startsWith(prefix))) {
            seen.add(p);
            items.push({
              label: p,
              kind: 6,
              detail: `${decl.paramTypes[p] ?? "parameter"}`,
            });
          }
        }
        addDecls(decl.declarations);
      }
    }
  };
  addDecls(program.declarations);

  return items;
}
