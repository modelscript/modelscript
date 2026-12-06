// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Language Server Protocol (LSP) services for Forth (`.fth`, `.4th`, `.forth`, `.fs`).
 */

import { lintForth } from "./lints/index.js";
import { parseForth } from "./parser/index.js";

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

interface ForthBuiltinDoc {
  stack: string;
  summary: string;
  kind: number;
  insertText?: string | undefined;
}

const BUILTIN_DOCS: Record<string, ForthBuiltinDoc> = {
  DUP: { stack: "( x -- x x )", summary: "Duplicate the top stack item.", kind: 3 },
  SWAP: { stack: "( x1 x2 -- x2 x1 )", summary: "Exchange the top two stack items.", kind: 3 },
  OVER: { stack: "( x1 x2 -- x1 x2 x1 )", summary: "Copy the second stack item to the top.", kind: 3 },
  DROP: { stack: "( x -- )", summary: "Discard the top stack item.", kind: 3 },
  ROT: { stack: "( x1 x2 x3 -- x2 x3 x1 )", summary: "Rotate the top three stack items.", kind: 3 },
  "2DUP": { stack: "( x1 x2 -- x1 x2 x1 x2 )", summary: "Duplicate the top cell pair.", kind: 3 },
  "2DROP": { stack: "( x1 x2 -- )", summary: "Discard the top cell pair.", kind: 3 },
  "@": { stack: "( a-addr -- x )", summary: "Fetch the cell value stored at `a-addr`.", kind: 24 },
  "!": { stack: "( x a-addr -- )", summary: "Store `x` into cell address `a-addr`.", kind: 24 },
  "+!": { stack: "( n a-addr -- )", summary: "Add `n` to the value stored at `a-addr`.", kind: 24 },
  "+": { stack: "( n1 n2 -- n3 )", summary: "Add the top two numbers.", kind: 24 },
  "-": { stack: "( n1 n2 -- n3 )", summary: "Subtract `n2` from `n1`.", kind: 24 },
  "*": { stack: "( n1 n2 -- n3 )", summary: "Multiply the top two numbers.", kind: 24 },
  "/": { stack: "( n1 n2 -- n3 )", summary: "Divide `n1` by `n2`.", kind: 24 },
  MIN: { stack: "( n1 n2 -- n3 )", summary: "Return the lesser of `n1` and `n2`.", kind: 3 },
  MAX: { stack: "( n1 n2 -- n3 )", summary: "Return the greater of `n1` and `n2`.", kind: 3 },
  ABS: { stack: "( n -- u )", summary: "Return the absolute value of `n`.", kind: 3 },
  NEGATE: { stack: "( n -- -n )", summary: "Negate the top stack number.", kind: 3 },
  VARIABLE: {
    stack: "( '<spaces>name' -- )",
    summary: "Define a single-cell variable.",
    kind: 14,
    insertText: "VARIABLE ",
  },
  "2VARIABLE": {
    stack: "( '<spaces>name' -- )",
    summary: "Define a double-cell variable.",
    kind: 14,
    insertText: "2VARIABLE ",
  },
  CONSTANT: {
    stack: "( x '<spaces>name' -- )",
    summary: "Define a constant with value `x`.",
    kind: 14,
    insertText: "CONSTANT ",
  },
  DO: { stack: "( limit first -- )", summary: "Begin a counted `DO ... LOOP` iteration.", kind: 14 },
  LOOP: { stack: "( -- )", summary: "Increment loop index and branch back to `DO`.", kind: 14 },
  "+LOOP": { stack: "( n -- )", summary: "Add `n` to loop index and branch back to `DO`.", kind: 14 },
  IF: {
    stack: "( flag -- )",
    summary: "Conditional branch; executes following words if `flag` is non-zero.",
    kind: 14,
  },
  ELSE: { stack: "( -- )", summary: "Alternate branch inside an `IF ... THEN` block.", kind: 14 },
  THEN: { stack: "( -- )", summary: "Terminate an `IF ... [ELSE ...] THEN` block.", kind: 14 },
  ":": {
    stack: "( '<spaces>name' -- )",
    summary: "Start a colon word definition terminated by `;`.",
    kind: 14,
    insertText: ":  ;",
  },
  ";": { stack: "( -- )", summary: "End the current colon word definition.", kind: 14 },
};

function offsetToRange(text: string, startOffset: number, endOffset: number): LspRange {
  const safeStart = Math.max(0, Math.min(startOffset, text.length));
  const safeEnd = Math.max(safeStart, Math.min(endOffset, text.length));
  const computePos = (offset: number): LspPosition => {
    let line = 0;
    let lastNewline = -1;
    for (let i = 0; i < offset; i++) {
      if (text[i] === "\n") {
        line++;
        lastNewline = i;
      }
    }
    return { line, character: offset - lastNewline - 1 };
  };
  return {
    start: computePos(safeStart),
    end: computePos(safeEnd),
  };
}

function tokenAtPosition(content: string, position: LspPosition): { word: string; range: LspRange } | null {
  const lines = content.split(/\r?\n/);
  const lineText = lines[position.line];
  if (lineText === undefined) return null;

  const ch = Math.max(0, Math.min(position.character, lineText.length));
  let start = ch;
  while (start > 0 && !/\s/.test(lineText[start - 1] ?? "")) {
    start--;
  }
  let end = ch;
  while (end < lineText.length && !/\s/.test(lineText[end] ?? "")) {
    end++;
  }
  const word = lineText.slice(start, end);
  if (!word) return null;
  return {
    word,
    range: {
      start: { line: position.line, character: start },
      end: { line: position.line, character: end },
    },
  };
}

/**
 * Validates Forth source and returns LSP diagnostics.
 */
export function validateForth(content: string, uri: string = "sample.fth"): LspDiagnostic[] {
  const program = parseForth(content, uri);
  const diags = lintForth(program);

  return diags.map((d) => ({
    range: offsetToRange(content, d.span.startOffset, d.span.endOffset),
    severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
    code: d.id,
    rule: d.rule,
    source: "forth",
    message: d.message,
  }));
}

/**
 * Returns hierarchical LSP DocumentSymbols for a Forth source file.
 */
export function getForthDocumentSymbols(content: string, uri: string = "sample.fth"): LspDocumentSymbol[] {
  const program = parseForth(content, uri);
  const children: LspDocumentSymbol[] = [];

  for (const c of program.constants) {
    const range = offsetToRange(content, c.span.startOffset, c.span.endOffset);
    const selectionRange = offsetToRange(content, c.nameSpan.startOffset, c.nameSpan.endOffset);
    children.push({
      name: c.name,
      detail: c.hasValidValue ? `CONSTANT = ${c.value}` : "CONSTANT",
      kind: LspSymbolKind.Constant,
      range,
      selectionRange,
    });
  }

  for (const v of program.variables) {
    const range = offsetToRange(content, v.span.startOffset, v.span.endOffset);
    const selectionRange = offsetToRange(content, v.nameSpan.startOffset, v.nameSpan.endOffset);
    children.push({
      name: v.name,
      detail: v.kind.toUpperCase(),
      kind: LspSymbolKind.Variable,
      range,
      selectionRange,
    });
  }

  for (const w of program.words) {
    const range = offsetToRange(content, w.span.startOffset, w.span.endOffset);
    const selectionRange = offsetToRange(content, w.nameSpan.startOffset, w.nameSpan.endOffset);
    children.push({
      name: w.name,
      detail: w.stackEffect ?? "( -- )",
      kind: LspSymbolKind.Function,
      range,
      selectionRange,
    });
  }

  const lines = content.split(/\r?\n/);
  const lastLine = Math.max(0, lines.length - 1);
  const fullRange: LspRange = {
    start: { line: 0, character: 0 },
    end: { line: lastLine, character: (lines[lastLine] ?? "").length },
  };
  const slashIdx = Math.max(uri.lastIndexOf("/"), uri.lastIndexOf("\\"));
  const rootName = slashIdx >= 0 ? uri.slice(slashIdx + 1) : uri;

  return [
    {
      name: rootName || "forth",
      detail: `${program.words.length} word(s), ${program.variables.length} var(s), ${program.constants.length} const(s)`,
      kind: LspSymbolKind.Package,
      range: fullRange,
      selectionRange: fullRange,
      children,
    },
  ];
}

/**
 * Provides Markdown hover documentation for Forth built-ins and user definitions.
 */
export function getForthHover(content: string, position: LspPosition, uri: string = "sample.fth"): LspHover | null {
  const hit = tokenAtPosition(content, position);
  if (!hit) return null;

  const upper = hit.word.toUpperCase();
  const program = parseForth(content, uri);

  const userConst = program.constants.find((c) => c.name.toUpperCase() === upper);
  if (userConst) {
    return {
      contents: {
        kind: "markdown",
        value: `**CONSTANT \`${userConst.name}\`**\n\nValue: \`${userConst.value}\``,
      },
      range: hit.range,
    };
  }

  const userVar = program.variables.find((v) => v.name.toUpperCase() === upper);
  if (userVar) {
    return {
      contents: {
        kind: "markdown",
        value: `**${userVar.kind.toUpperCase()} \`${userVar.name}\`**\n\nCells: \`${userVar.cells}\` — pushes cell address onto the data stack.`,
      },
      range: hit.range,
    };
  }

  const userWord = program.words.find((w) => w.name.toUpperCase() === upper);
  if (userWord) {
    const sig = userWord.stackEffect ?? "( -- )";
    return {
      contents: {
        kind: "markdown",
        value: `**Word \`${userWord.name}\`** \`${sig}\`\n\nDefined at line ${userWord.span.line} (${userWord.body.length} tokens).`,
      },
      range: hit.range,
    };
  }

  const builtin = BUILTIN_DOCS[upper];
  if (builtin !== undefined) {
    return {
      contents: {
        kind: "markdown",
        value: `**\`${upper}\`** \`${builtin.stack}\`\n\n${builtin.summary}`,
      },
      range: hit.range,
    };
  }

  return null;
}

/**
 * Provides completion items for Forth core words and user-defined symbols.
 */
export function getForthCompletions(
  content: string,
  _position: LspPosition = { line: 0, character: 0 },
  uri: string = "sample.fth",
): LspCompletionItem[] {
  const items: LspCompletionItem[] = [];
  const seen = new Set<string>();

  for (const [label, doc] of Object.entries(BUILTIN_DOCS)) {
    seen.add(label);
    items.push({
      label,
      kind: doc.kind,
      detail: doc.stack,
      documentation: doc.summary,
      insertText: doc.insertText ?? label,
    });
  }

  const program = parseForth(content, uri);
  for (const c of program.constants) {
    const key = c.name.toUpperCase();
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({
      label: c.name,
      kind: 21,
      detail: `CONSTANT (${c.value})`,
      documentation: `User-defined constant \`${c.name}\` = \`${c.value}\`.`,
      insertText: c.name,
    });
  }

  for (const v of program.variables) {
    const key = v.name.toUpperCase();
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({
      label: v.name,
      kind: 6,
      detail: v.kind.toUpperCase(),
      documentation: `User-defined ${v.kind.toUpperCase()} \`${v.name}\`.`,
      insertText: v.name,
    });
  }

  for (const w of program.words) {
    const key = w.name.toUpperCase();
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({
      label: w.name,
      kind: 3,
      detail: w.stackEffect ?? "( -- )",
      documentation: `User-defined Forth word \`${w.name}\`.`,
      insertText: w.name,
    });
  }

  return items;
}
