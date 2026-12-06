// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Language Server Protocol (LSP) services for `@modelscript/idl`.
 *
 * Provides diagnostics, hierarchical document symbols, markdown hover
 * documentation for IDL keywords, intrinsics, and user symbols, and completions.
 */

import { lintIdl } from "./lints/index.js";
import { parseIdl } from "./parser/index.js";
import type { IdlSpan } from "./types.js";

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

interface IdlDocEntry {
  name: string;
  kind: "keyword" | "intrinsic";
  detail: string;
  doc: string;
  insertText?: string | undefined;
}

const IDL_DOC_ENTRIES: IdlDocEntry[] = [
  {
    name: "PRO",
    kind: "keyword",
    detail: "Procedure definition",
    doc: "Declares an IDL procedure (`PRO name, arg1, arg2 ... END`) that returns results via positional or keyword parameters.",
  },
  {
    name: "FUNCTION",
    kind: "keyword",
    detail: "Function definition",
    doc: "Declares an IDL function (`FUNCTION name, arg1, arg2 ... RETURN, val ... END`) returning a value.",
  },
  {
    name: "COMMON",
    kind: "keyword",
    detail: "Shared common block",
    doc: "Declares named shared variables accessible across routines (`COMMON block_name, var1, var2`).",
  },
  {
    name: "FOR",
    kind: "keyword",
    detail: "Counted loop",
    doc: "Executes loop iterations (`FOR i = start, stop [, step] DO ... ENDFOR`).",
  },
  {
    name: "ENDFOR",
    kind: "keyword",
    detail: "End of FOR block",
    doc: "Terminates a `FOR ... DO BEGIN` loop block.",
  },
  {
    name: "IF",
    kind: "keyword",
    detail: "Conditional branch",
    doc: "Conditional statement (`IF cond THEN ... [ELSE ...]`).",
  },
  {
    name: "ENDIF",
    kind: "keyword",
    detail: "End of IF block",
    doc: "Terminates an `IF ... THEN BEGIN` block.",
  },
  {
    name: "WHILE",
    kind: "keyword",
    detail: "While loop",
    doc: "Executes loop body while condition holds (`WHILE cond DO ... ENDWHILE`).",
  },
  {
    name: "ENDWHILE",
    kind: "keyword",
    detail: "End of WHILE block",
    doc: "Terminates a `WHILE ... DO BEGIN` block.",
  },
  {
    name: "RETURN",
    kind: "keyword",
    detail: "Return from routine",
    doc: "Returns from a `PRO` or returns a value from a `FUNCTION` (`RETURN, value`).",
  },
  {
    name: "END",
    kind: "keyword",
    detail: "Block / program terminator",
    doc: "Closes a `PRO`, `FUNCTION`, control block, or main IDL program.",
  },
  {
    name: "FINDGEN",
    kind: "intrinsic",
    detail: "Float index array generator",
    doc: "Creates a single-precision floating-point array `[0.0, 1.0, ..., N-1]` of the specified dimensions.",
    insertText: "FINDGEN($1)",
  },
  {
    name: "FLTARR",
    kind: "intrinsic",
    detail: "Zero-filled float array",
    doc: "Allocates a single-precision floating-point array of zeros with dimensions `(d1 [, d2, ...])`.",
    insertText: "FLTARR($1)",
  },
  {
    name: "DBLARR",
    kind: "intrinsic",
    detail: "Zero-filled double array",
    doc: "Allocates a double-precision floating-point array of zeros with dimensions `(d1 [, d2, ...])`.",
    insertText: "DBLARR($1)",
  },
  {
    name: "INDGEN",
    kind: "intrinsic",
    detail: "Integer index array generator",
    doc: "Creates a 16-bit integer array `[0, 1, ..., N-1]` of the specified dimensions.",
    insertText: "INDGEN($1)",
  },
  {
    name: "LINDGEN",
    kind: "intrinsic",
    detail: "Long integer index array",
    doc: "Creates a 32-bit integer array `[0L, 1L, ..., N-1]`.",
    insertText: "LINDGEN($1)",
  },
  {
    name: "BYTARR",
    kind: "intrinsic",
    detail: "Zero-filled byte array",
    doc: "Allocates an unsigned 8-bit byte array (commonly used for remote-sensing imagery masks).",
    insertText: "BYTARR($1)",
  },
  {
    name: "PLOT",
    kind: "intrinsic",
    detail: "2D line / scatter plot procedure",
    doc: "Draws a 2D plot (`PLOT, x, y [, XTITLE=..., YTITLE=..., /YLOG]`).",
    insertText: "PLOT, $1",
  },
  {
    name: "OPLOT",
    kind: "intrinsic",
    detail: "Overplot on active axes",
    doc: "Overplots additional curves onto the current `PLOT` coordinate system.",
    insertText: "OPLOT, $1",
  },
  {
    name: "EXP",
    kind: "intrinsic",
    detail: "Natural exponential",
    doc: "Computes elementwise $e^x$ for scalar or array arguments.",
    insertText: "EXP($1)",
  },
  {
    name: "TOTAL",
    kind: "intrinsic",
    detail: "Array sum reduction",
    doc: "Sums all elements (or along a dimension) of an IDL array.",
    insertText: "TOTAL($1)",
  },
  {
    name: "MEAN",
    kind: "intrinsic",
    detail: "Arithmetic mean",
    doc: "Computes the arithmetic mean of an IDL array.",
    insertText: "MEAN($1)",
  },
  {
    name: "WHERE",
    kind: "intrinsic",
    detail: "Conditional element indices",
    doc: "Returns 1D subscripts where a boolean array expression is non-zero.",
    insertText: "WHERE($1)",
  },
  {
    name: "N_ELEMENTS",
    kind: "intrinsic",
    detail: "Element count",
    doc: "Returns the total number of elements in a variable or expression (`0` if undefined).",
    insertText: "N_ELEMENTS($1)",
  },
  {
    name: "REBIN",
    kind: "intrinsic",
    detail: "Integer-factor array resampling",
    doc: "Resizes an array by integer factors via averaging or bilinear interpolation.",
    insertText: "REBIN($1)",
  },
  {
    name: "CONGRID",
    kind: "intrinsic",
    detail: "Arbitrary array resampling",
    doc: "Shrinks or expands an array to arbitrary dimensions.",
    insertText: "CONGRID($1)",
  },
  {
    name: "FFT",
    kind: "intrinsic",
    detail: "Fast Fourier Transform",
    doc: "Computes the forward or inverse discrete Fourier transform of an N-D array.",
    insertText: "FFT($1)",
  },
  {
    name: "PRINT",
    kind: "intrinsic",
    detail: "Formatted output procedure",
    doc: "Prints expressions to standard output (`PRINT, expr1, expr2`).",
    insertText: "PRINT, $1",
  },
];

function spanToLspRange(span: IdlSpan): LspRange {
  const zeroLine = Math.max(0, span.line - 1);
  const startChar = Math.max(0, span.col - 1);
  const length = Math.max(1, span.endOffset - span.startOffset);
  return {
    start: { line: zeroLine, character: startChar },
    end: { line: zeroLine, character: startChar + length },
  };
}

function wordAtPosition(content: string, position: LspPosition): { word: string; range: LspRange } | null {
  const lines = content.split(/\r?\n/);
  const lineText = lines[position.line];
  if (lineText === undefined) return null;

  const isIdent = (ch: string): boolean => /[A-Za-z0-9_$!]/.test(ch);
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
 * Validates IDL source text and returns LSP diagnostics.
 */
export function validateIdl(content: string, uri: string = "sample.pro"): LspDiagnostic[] {
  const program = parseIdl(content, uri);
  const diags = lintIdl(program);

  return diags.map((d) => {
    const zeroLine = Math.max(0, d.line - 1);
    const startChar = Math.max(0, d.column - 1);
    const len = Math.max(1, d.endOffset - d.startOffset);
    return {
      range: {
        start: { line: zeroLine, character: startChar },
        end: { line: zeroLine, character: startChar + len },
      },
      severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
      code: d.id,
      rule: d.rule,
      source: "modelscript-idl",
      message: d.message,
    };
  });
}

/**
 * Extracts hierarchical LSP document symbols for an IDL `.pro` or `.idl` file.
 */
export function getIdlDocumentSymbols(content: string, uri: string = "sample.pro"): LspDocumentSymbol[] {
  const program = parseIdl(content, uri);
  const lines = content.split(/\r?\n/);
  const lastRow = Math.max(0, lines.length - 1);
  const lastCol = (lines[lastRow] ?? "").length;
  const children: LspDocumentSymbol[] = [];

  for (const routine of program.routineOrder) {
    const rRange = spanToLspRange(routine.span);
    const endLine = routine.endSpan ? Math.max(0, routine.endSpan.line - 1) : rRange.end.line;
    const endCol = routine.endSpan ? Math.max(1, routine.endSpan.col + 2) : rRange.end.character;
    const routineChildren: LspDocumentSymbol[] = [];

    for (const p of routine.params) {
      routineChildren.push({
        name: p,
        detail: "parameter",
        kind: LspSymbolKind.Variable,
        range: rRange,
        selectionRange: rRange,
      });
    }

    for (const stmt of routine.body) {
      if (stmt.kind === "assign") {
        const sRange = spanToLspRange(stmt.span);
        routineChildren.push({
          name: stmt.target,
          detail: `= ${stmt.rawExpr}`,
          kind: LspSymbolKind.Variable,
          range: sRange,
          selectionRange: sRange,
        });
      }
    }

    children.push({
      name: routine.name,
      detail: `${routine.kind.toUpperCase()}(${routine.params.join(", ")})`,
      kind: LspSymbolKind.Function,
      range: { start: rRange.start, end: { line: endLine, character: endCol } },
      selectionRange: rRange,
      children: routineChildren,
    });
  }

  for (const common of program.commons) {
    const cRange = spanToLspRange(common.span);
    children.push({
      name: common.blockName,
      detail: `COMMON (${common.variables.join(", ")})`,
      kind: LspSymbolKind.Namespace,
      range: cRange,
      selectionRange: cRange,
    });
  }

  for (const stmt of program.statements) {
    if (stmt.kind === "assign") {
      const sRange = spanToLspRange(stmt.span);
      const arr = program.arrays.get(stmt.target);
      children.push({
        name: stmt.target,
        detail: arr ? `${arr.constructorName}(${arr.dims.join(", ")})` : `= ${stmt.rawExpr}`,
        kind: arr ? LspSymbolKind.Property : LspSymbolKind.Variable,
        range: sRange,
        selectionRange: sRange,
      });
    }
  }

  const firstEnd = Math.max(1, (lines[0] ?? "").length);
  return [
    {
      name: program.title,
      detail: `IDL (${program.routineOrder.length} routines, ${program.variables.size} variables)`,
      kind: LspSymbolKind.Module,
      range: { start: { line: 0, character: 0 }, end: { line: lastRow, character: lastCol } },
      selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: firstEnd } },
      children,
    },
  ];
}

/**
 * Provides markdown hover documentation for IDL keywords, intrinsics, routines, and variables.
 */
export function getIdlHover(content: string, position: LspPosition, uri: string = "sample.pro"): LspHover | null {
  const hit = wordAtPosition(content, position);
  if (!hit) return null;

  const upper = hit.word.toUpperCase();
  const docEntry = IDL_DOC_ENTRIES.find((d) => d.name === upper);
  if (docEntry) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `**${docEntry.name}** — *${docEntry.detail}*\n\n${docEntry.doc}`,
      },
    };
  }

  const program = parseIdl(content, uri);
  const routine = program.routines.get(hit.word.toLowerCase());
  if (routine) {
    const sig = `${routine.kind.toUpperCase()} ${routine.name}${routine.params.length > 0 ? ", " + routine.params.join(", ") : ""}`;
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `**\`${sig}\`**\n\nDefined on line ${routine.span.line}.`,
      },
    };
  }

  for (const [name, info] of program.variables) {
    if (name.toLowerCase() === hit.word.toLowerCase()) {
      const arr = program.arrays.get(name);
      const summary = arr
        ? `\`${arr.constructorName}(${arr.dims.join(", ")})\` (${arr.elementType})`
        : `\`${name} = ${info.rawExpr}\``;
      return {
        range: hit.range,
        contents: {
          kind: "markdown",
          value: `**${name}** (*${info.valueKind}*)\n\n${summary}`,
        },
      };
    }
  }

  for (const r of program.routineOrder) {
    const param = r.params.find((p) => p.toLowerCase() === hit.word.toLowerCase());
    if (param !== undefined) {
      return {
        range: hit.range,
        contents: {
          kind: "markdown",
          value: `**${param}** — Parameter of \`${r.kind.toUpperCase()} ${r.name}\``,
        },
      };
    }
  }

  return null;
}

/**
 * Provides LSP completion items for IDL keywords, array intrinsics, routines, and variables.
 */
export function getIdlCompletions(
  content: string,
  position: LspPosition,
  uri: string = "sample.pro",
): LspCompletionItem[] {
  const items: LspCompletionItem[] = [];
  const hit = wordAtPosition(content, position);
  const cursorInWord = hit ? Math.max(0, position.character - hit.range.start.character) : 0;
  const prefix = hit ? hit.word.slice(0, cursorInWord).toUpperCase() : "";

  for (const entry of IDL_DOC_ENTRIES) {
    if (!prefix || entry.name.startsWith(prefix)) {
      items.push({
        label: entry.name,
        kind: entry.kind === "keyword" ? 14 : 3,
        detail: entry.detail,
        documentation: entry.doc,
        ...(entry.insertText !== undefined ? { insertText: entry.insertText } : {}),
      });
    }
  }

  const program = parseIdl(content, uri);
  const seen = new Set<string>(items.map((i) => i.label.toUpperCase()));

  for (const routine of program.routineOrder) {
    if (!seen.has(routine.name.toUpperCase()) && (!prefix || routine.name.toUpperCase().startsWith(prefix))) {
      seen.add(routine.name.toUpperCase());
      items.push({
        label: routine.name,
        kind: 3,
        detail: `${routine.kind.toUpperCase()}(${routine.params.join(", ")})`,
      });
    }
  }

  for (const [name, info] of program.variables) {
    if (!seen.has(name.toUpperCase()) && (!prefix || name.toUpperCase().startsWith(prefix))) {
      seen.add(name.toUpperCase());
      items.push({
        label: name,
        kind: info.numericValue !== undefined ? 21 : 6,
        detail: `${info.valueKind} = ${info.rawExpr}`,
      });
    }
  }

  for (const routine of program.routineOrder) {
    for (const param of routine.params) {
      if (!seen.has(param.toUpperCase()) && (!prefix || param.toUpperCase().startsWith(prefix))) {
        seen.add(param.toUpperCase());
        items.push({
          label: param,
          kind: 6,
          detail: `Parameter (${routine.name})`,
        });
      }
    }
  }

  return items;
}
