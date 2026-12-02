// SPDX-License-Identifier: AGPL-3.0-or-later

import { ToughErrorCode } from "./errors.js";
import { lintTough } from "./lints/index.js";
import { parseTough } from "./parser/index.js";
import type { ToughDeck } from "./types.js";

export interface LspPosition {
  line: number;
  character: number;
}

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

export interface LspDiagnostic {
  range: LspRange;
  severity: 1 | 2 | 3 | 4;
  code: number | string;
  rule?: string | undefined;
  source: string;
  message: string;
  tags?: Array<"unnecessary" | "deprecated"> | undefined;
}

export interface LspHover {
  contents: { kind: "markdown" | "plaintext"; value: string };
  range?: LspRange | undefined;
}

export interface LspDocumentSymbol {
  name: string;
  detail?: string | undefined;
  kind: number;
  range: LspRange;
  selectionRange: LspRange;
}

export function validateTough(text: string): LspDiagnostic[] {
  const lines = text.split(/\r?\n/);
  const trimmedLineRange = (lineOneBased: number): LspRange => {
    const l = Math.min(Math.max(0, lineOneBased - 1), Math.max(0, lines.length - 1));
    const lt = lines[l] ?? "";
    const firstNonWs = lt.search(/\S/);
    const sChar = firstNonWs >= 0 ? firstNonWs : 0;
    const eChar = Math.max(sChar + 1, lt.trimEnd().length);
    return { start: { line: l, character: sChar }, end: { line: l, character: Math.min(lt.length, eChar) } };
  };

  try {
    const deck = parseTough(text);
    const diags = lintTough(deck);
    return diags.map((d) => {
      const startLine = Math.min(Math.max(0, d.line - 1), Math.max(0, lines.length - 1));
      const endLine = Math.min(Math.max(startLine, d.endLine - 1), Math.max(0, lines.length - 1));
      const startLt = lines[startLine] ?? "";
      const endLt = lines[endLine] ?? "";
      const startChar = Math.min(Math.max(0, d.col - 1), startLt.length);
      const endChar =
        endLine === startLine
          ? Math.min(Math.max(startChar + 1, d.endCol - 1), Math.max(startChar + 1, startLt.trimEnd().length))
          : Math.min(Math.max(0, d.endCol - 1), endLt.length);
      return {
        range:
          d.endCol > d.col || endLine > startLine
            ? { start: { line: startLine, character: startChar }, end: { line: endLine, character: endChar } }
            : trimmedLineRange(d.line),
        severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
        code: `T${d.code}`,
        rule: d.rule,
        source: "tough",
        message: d.message,
      };
    });
  } catch (err) {
    const firstNonEmptyIdx = Math.max(
      0,
      lines.findIndex((l) => l.trim().length > 0),
    );
    return [
      {
        range: trimmedLineRange(firstNonEmptyIdx + 1),
        severity: 1,
        code: `T${ToughErrorCode.PARSE_ERROR.code}`,
        rule: ToughErrorCode.PARSE_ERROR.rule,
        source: "tough",
        message: err instanceof Error ? err.message : String(err),
      },
    ];
  }
}

export function getToughDocumentSymbols(input: string | ToughDeck): LspDocumentSymbol[] {
  let deck: ToughDeck;
  try {
    deck = typeof input === "string" ? parseTough(input) : input;
  } catch {
    return [];
  }

  const symbols: LspDocumentSymbol[] = [];
  for (const r of deck.rocks) {
    symbols.push({
      name: r.name,
      detail: `Rock (porosity: ${r.porosity})`,
      kind: 5,
      range: {
        start: { line: Math.max(0, r.line - 1), character: 0 },
        end: { line: Math.max(0, r.line - 1), character: 80 },
      },
      selectionRange: {
        start: { line: Math.max(0, r.line - 1), character: 0 },
        end: { line: Math.max(0, r.line - 1), character: 5 },
      },
    });
  }

  for (const el of deck.elements) {
    symbols.push({
      name: el.name,
      detail: `Grid Element (volume: ${el.volume} m^3)`,
      kind: 13,
      range: {
        start: { line: Math.max(0, el.line - 1), character: 0 },
        end: { line: Math.max(0, el.line - 1), character: 80 },
      },
      selectionRange: {
        start: { line: Math.max(0, el.line - 1), character: 0 },
        end: { line: Math.max(0, el.line - 1), character: 5 },
      },
    });
  }

  return symbols;
}

export function getToughHover(text: string, pos: LspPosition): LspHover | null {
  try {
    const deck = parseTough(text);
    const symbols = getToughDocumentSymbols(deck);
    for (const s of symbols) {
      if (pos.line >= s.range.start.line && pos.line <= s.range.end.line) {
        return {
          contents: {
            kind: "markdown",
            value: `**TOUGH ${s.detail ?? ""}**: \`${s.name}\``,
          },
          range: s.range,
        };
      }
    }
  } catch {
    // Ignore
  }
  return null;
}
