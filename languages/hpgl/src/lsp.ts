// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Language Server Protocol (LSP) services for HP-GL / HP-GL/2 (`@modelscript/hpgl`).
 *
 * Provides diagnostics, document symbols, hover documentation, and completions.
 */

import type { HpglDiagnosticSeverity } from "./errors.js";
import { lintHpgl } from "./lints/index.js";
import { HPGL_COMMAND_DOCS, parseHpgl } from "./parser/index.js";
import type { HpglCommand } from "./types.js";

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

function toLspSeverity(sev: HpglDiagnosticSeverity): 1 | 2 | 3 {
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

function mnemonicAtPosition(content: string, position: LspPosition): { word: string; range: LspRange } | null {
  const lines = content.split(/\r?\n/);
  const lineText = lines[position.line];
  if (lineText === undefined) return null;

  const isLetter = (ch: string): boolean => /[A-Za-z]/.test(ch);
  let pos = Math.min(position.character, lineText.length);
  if (pos > 0 && !isLetter(lineText[pos] ?? "") && isLetter(lineText[pos - 1] ?? "")) {
    pos--;
  }
  if (!isLetter(lineText[pos] ?? "")) {
    return null;
  }

  let start = pos;
  while (start > 0 && isLetter(lineText[start - 1] ?? "")) start--;
  let end = pos + 1;
  while (end < lineText.length && isLetter(lineText[end] ?? "")) end++;

  // If the cursor is on a concatenated HP-GL mnemonic prefix (e.g. LBGAIN), inspect first 2 letters
  const word = end - start >= 2 ? lineText.slice(start, start + 2) : lineText.slice(start, end);
  return {
    word: word.toUpperCase(),
    range: {
      start: { line: position.line, character: start },
      end: { line: position.line, character: start + word.length },
    },
  };
}

function commandDetail(cmd: HpglCommand): string {
  if (cmd.mnemonic === "LB" && cmd.labelText !== undefined) {
    return `Label "${cmd.labelText}"`;
  }
  if (cmd.mnemonic === "CO" && cmd.labelText !== undefined) {
    return `Comment "${cmd.labelText}"`;
  }
  if (cmd.args.length === 0) {
    return cmd.category;
  }
  if (cmd.args.length <= 4) {
    return cmd.args.join(", ");
  }
  return `${cmd.args.slice(0, 4).join(", ")}, ... (${cmd.args.length} args)`;
}

function commandSymbolKind(cmd: HpglCommand): LspSymbolKind {
  switch (cmd.category) {
    case "initialization":
      return LspSymbolKind.Method;
    case "pen-control":
      return LspSymbolKind.Property;
    case "scaling":
      return LspSymbolKind.Constant;
    case "geometry":
      return LspSymbolKind.Function;
    case "text":
      return LspSymbolKind.Field;
    default:
      return LspSymbolKind.Variable;
  }
}

/**
 * Validates an HP-GL / HP-GL/2 document and returns LSP diagnostics.
 */
export function validateHpgl(content: string, uri: string = "sample.hpgl"): LspDiagnostic[] {
  const program = parseHpgl(content, uri);
  const diags = lintHpgl(program);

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
      source: "modelscript-hpgl",
      message: d.message,
    };
  });
}

/**
 * Extracts hierarchical LSP document symbols for an HP-GL / HP-GL/2 source file.
 */
export function getHpglDocumentSymbols(content: string, uri: string = "sample.hpgl"): LspDocumentSymbol[] {
  const program = parseHpgl(content, uri);
  const children: LspDocumentSymbol[] = program.commands.map((cmd) => {
    const r = makeRange(cmd.span.line, cmd.span.col, cmd.span.endLine, cmd.span.endCol);
    return {
      name: cmd.mnemonic,
      detail: commandDetail(cmd),
      kind: commandSymbolKind(cmd),
      range: r,
      selectionRange: r,
    };
  });

  const fullRange = makeRange(program.span.line, program.span.col, program.span.endLine, program.span.endCol);
  const firstLineEnd = (content.split(/\r?\n/)[0] ?? "").length;

  return [
    {
      name: program.name,
      detail: `HP-GL (${program.stats.commandCount} cmds, travel=${program.stats.totalTravelDistance.toFixed(1)})`,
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
 * Provides markdown hover documentation for HP-GL / HP-GL/2 mnemonics and document metrics.
 */
export function getHpglHover(content: string, position: LspPosition, uri: string = "sample.hpgl"): LspHover | null {
  const hit = mnemonicAtPosition(content, position);
  if (!hit) return null;

  const doc = HPGL_COMMAND_DOCS.get(hit.word);
  if (doc) {
    const program = parseHpgl(content, uri);
    const occurrences = program.commands.filter((c) => c.mnemonic === hit.word).length;
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: [
          `### \`${doc.mnemonic}\` — ${doc.title}`,
          "",
          `Syntax: \`${doc.syntax}\``,
          "",
          doc.description,
          occurrences > 0 ? `\n*Used ${occurrences} time(s) in this plot.*` : "",
        ]
          .filter(Boolean)
          .join("\n"),
      },
    };
  }

  return null;
}

/**
 * Provides LSP completion items for HP-GL / HP-GL/2 command mnemonics.
 */
export function getHpglCompletions(
  content: string,
  position: LspPosition,
  _uri: string = "sample.hpgl",
): LspCompletionItem[] {
  const hit = mnemonicAtPosition(content, position);
  const prefix = hit ? hit.word : "";
  const items: LspCompletionItem[] = [];

  for (const doc of HPGL_COMMAND_DOCS.values()) {
    if (!prefix || doc.mnemonic.startsWith(prefix)) {
      items.push({
        label: doc.mnemonic,
        kind: 14,
        detail: `${doc.title} (${doc.syntax})`,
        documentation: doc.description,
        insertText:
          doc.mnemonic === "IN" || doc.mnemonic === "PG" || doc.mnemonic === "DF" ? `${doc.mnemonic};` : doc.mnemonic,
      });
    }
  }

  return items;
}
