// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseEdtfSource, type EdtfAstItem } from "./ast.js";
import { evaluateEdtfItem, type EdtfEvaluationResult } from "./evaluator.js";

export interface EdtfLspPosition {
  line: number;
  character: number;
}

export interface EdtfLspRange {
  start: EdtfLspPosition;
  end: EdtfLspPosition;
}

export enum EdtfLspSymbolKind {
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

export interface EdtfLspDocumentSymbol {
  name: string;
  detail?: string | undefined;
  kind: EdtfLspSymbolKind;
  range: EdtfLspRange;
  selectionRange: EdtfLspRange;
  children?: EdtfLspDocumentSymbol[] | undefined;
}

export interface EdtfLspHover {
  contents: {
    kind: "markdown";
    value: string;
  };
  range?: EdtfLspRange | undefined;
}

export interface EdtfLspCompletionItem {
  label: string;
  kind?: number | undefined;
  detail?: string | undefined;
  documentation?: string | undefined;
  insertText?: string | undefined;
}

function buildLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function offsetToPosition(lineStarts: readonly number[], textLength: number, offset: number): EdtfLspPosition {
  const clamped = Math.max(0, Math.min(offset, textLength));
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if ((lineStarts[mid] ?? 0) <= clamped) lo = mid + 1;
    else hi = mid - 1;
  }
  const line = Math.max(0, hi);
  return { line, character: clamped - (lineStarts[line] ?? 0) };
}

function positionToOffset(lineStarts: readonly number[], text: string, position: EdtfLspPosition): number {
  if (lineStarts.length === 0) return 0;
  const line = Math.max(0, Math.min(position.line, lineStarts.length - 1));
  const lineStart = lineStarts[line] ?? 0;
  const nextLineStart = line + 1 < lineStarts.length ? (lineStarts[line + 1] ?? text.length) : text.length;
  let lineEnd = nextLineStart;
  if (lineEnd > lineStart && text.charCodeAt(lineEnd - 1) === 10) lineEnd--;
  if (lineEnd > lineStart && text.charCodeAt(lineEnd - 1) === 13) lineEnd--;
  return Math.max(lineStart, Math.min(lineStart + Math.max(0, position.character), lineEnd));
}

function spanToRange(
  lineStarts: readonly number[],
  textLength: number,
  startOffset: number,
  endOffset: number,
): EdtfLspRange {
  return {
    start: offsetToPosition(lineStarts, textLength, startOffset),
    end: offsetToPosition(lineStarts, textLength, Math.max(startOffset, endOffset)),
  };
}

function formatSummaryDetail(ev: EdtfEvaluationResult): string {
  const bounds = `${ev.minDate ?? ".."} .. ${ev.maxDate ?? ".."}`;
  const flags: string[] = [];
  if (ev.season) flags.push(ev.season);
  if (ev.uncertain) flags.push("uncertain");
  if (ev.approximate) flags.push("approximate");
  if (ev.unspecified) flags.push("unspecified");
  return flags.length > 0 ? `${bounds} (${flags.join(", ")})` : bounds;
}

/**
 * Extracts LSP DocumentSymbols for all EDTF dates, intervals, sets, and lists in a document.
 */
export function getEdtfDocumentSymbols(text: string): EdtfLspDocumentSymbol[] {
  if (!text.trim()) return [];
  const doc = parseEdtfSource(text);
  const lineStarts = buildLineStarts(text);
  const symbols: EdtfLspDocumentSymbol[] = [];

  for (const item of doc.items) {
    const ev = evaluateEdtfItem(item);
    const range = spanToRange(lineStarts, text.length, item.startOffset, item.endOffset);
    const children: EdtfLspDocumentSymbol[] = [];

    if (item.kind === "interval") {
      const sr = spanToRange(lineStarts, text.length, item.start.startOffset, item.start.endOffset);
      const er = spanToRange(lineStarts, text.length, item.end.startOffset, item.end.endOffset);
      children.push(
        {
          name: `start: ${item.start.raw}`,
          detail: ev.start ? formatSummaryDetail(ev.start) : undefined,
          kind: EdtfLspSymbolKind.Field,
          range: sr,
          selectionRange: sr,
        },
        {
          name: `end: ${item.end.raw}`,
          detail: ev.end ? formatSummaryDetail(ev.end) : undefined,
          kind: EdtfLspSymbolKind.Field,
          range: er,
          selectionRange: er,
        },
      );
    } else if (item.kind === "set" || item.kind === "list") {
      for (let idx = 0; idx < item.members.length; idx++) {
        const m = item.members[idx]!;
        const mr = spanToRange(lineStarts, text.length, m.startOffset, m.endOffset);
        const mev = ev.members?.[idx];
        children.push({
          name: m.raw,
          ...(mev ? { detail: formatSummaryDetail(mev) } : {}),
          kind: EdtfLspSymbolKind.Constant,
          range: mr,
          selectionRange: mr,
        });
      }
    }

    const kind =
      item.kind === "interval"
        ? EdtfLspSymbolKind.Struct
        : item.kind === "set" || item.kind === "list"
          ? EdtfLspSymbolKind.Array
          : EdtfLspSymbolKind.Constant;

    symbols.push({
      name: item.raw,
      detail: `${item.kind} · ${formatSummaryDetail(ev)}`,
      kind,
      range,
      selectionRange: range,
      ...(children.length > 0 ? { children } : {}),
    });
  }

  return symbols;
}

function formatEvaluationMarkdown(ev: EdtfEvaluationResult): string {
  const lines: string[] = [
    `### EDTF Expression \`${ev.source}\``,
    `- **Kind:** \`${ev.kind}\``,
    `- **Precision:** \`${ev.precision}\``,
    `- **Normalized Range:** \`${ev.minDate ?? ".."} .. ${ev.maxDate ?? ".."}\``,
    `- **Year Bounds:** \`${ev.minYear ?? "open"} .. ${ev.maxYear ?? "open"}\``,
  ];

  if (ev.season) {
    lines.push(`- **Season:** \`${ev.season}\``);
  }

  const flags: string[] = [];
  if (ev.uncertain) flags.push("uncertain (`?`/`%`)");
  if (ev.approximate) flags.push("approximate (`~`/`%`)");
  if (ev.unspecified) flags.push("unspecified (`X`)");
  if (flags.length > 0) {
    lines.push(`- **Qualifiers:** ${flags.join(", ")}`);
  }

  if (ev.members && ev.members.length > 0) {
    lines.push("", "**Members:**");
    for (const m of ev.members) {
      lines.push(`- \`${m.source}\` -> \`${m.minDate ?? ".."} .. ${m.maxDate ?? ".."}\``);
    }
  }

  return lines.join("\n");
}

/**
 * Provides ISO 8601-2 EDTF evaluation hover with normalized bounds, precision, and uncertainty flags.
 */
export function getEdtfHover(text: string, position: EdtfLspPosition): EdtfLspHover | null {
  if (!text.trim()) return null;
  const doc = parseEdtfSource(text);
  const lineStarts = buildLineStarts(text);
  const offset = positionToOffset(lineStarts, text, position);

  let hit: EdtfAstItem | undefined = doc.items.find((item) => offset >= item.startOffset && offset <= item.endOffset);
  if (!hit) {
    hit = doc.items.find((item) => offsetToPosition(lineStarts, text.length, item.startOffset).line === position.line);
  }
  if (!hit) return null;

  const ev = evaluateEdtfItem(hit);
  return {
    contents: {
      kind: "markdown",
      value: formatEvaluationMarkdown(ev),
    },
    range: spanToRange(lineStarts, text.length, hit.startOffset, hit.endOffset),
  };
}

/**
 * Provides ISO 8601-2 EDTF Level 0/1/2 date, season, qualifier, interval, and set/list completions.
 */
export function getEdtfCompletions(_text: string, _position: EdtfLspPosition): EdtfLspCompletionItem[] {
  return [
    {
      label: "YYYY-MM-DD",
      kind: 15,
      detail: "EDTF Level 0 calendar date",
      documentation: "Standard ISO 8601 date (e.g., 1985-04-12).",
      insertText: "1985-04-12",
    },
    {
      label: "YYYY/YYYY",
      kind: 25,
      detail: "EDTF time interval",
      documentation: "Closed or open interval separated by '/' (e.g., 1503/1519 or 1985/..).",
      insertText: "1503/1519",
    },
    {
      label: "YYYY/..",
      kind: 25,
      detail: "EDTF open-ended interval",
      documentation: "Interval with known start and open end.",
      insertText: "1985/..",
    },
    {
      label: "?",
      kind: 25,
      detail: "Uncertain qualifier",
      documentation: "Marks the preceding date or component as uncertain.",
      insertText: "?",
    },
    {
      label: "~",
      kind: 25,
      detail: "Approximate qualifier",
      documentation: "Marks the preceding date or component as approximate.",
      insertText: "~",
    },
    {
      label: "%",
      kind: 25,
      detail: "Uncertain and approximate qualifier",
      documentation: "Marks the preceding date or component as both uncertain and approximate.",
      insertText: "%",
    },
    {
      label: "X",
      kind: 25,
      detail: "Unspecified digit",
      documentation: "Wildcard digit in year, month, or day (e.g., 198X or 15XX).",
      insertText: "X",
    },
    {
      label: "-21 (Spring)",
      kind: 22,
      detail: "EDTF Level 1 sub-year season: Spring",
      documentation: "Month code 21 represents Spring (March–May).",
      insertText: "2001-21",
    },
    {
      label: "-22 (Summer)",
      kind: 22,
      detail: "EDTF Level 1 sub-year season: Summer",
      documentation: "Month code 22 represents Summer (June–August).",
      insertText: "2001-22",
    },
    {
      label: "-23 (Autumn)",
      kind: 22,
      detail: "EDTF Level 1 sub-year season: Autumn",
      documentation: "Month code 23 represents Autumn (September–November).",
      insertText: "2001-23",
    },
    {
      label: "-24 (Winter)",
      kind: 22,
      detail: "EDTF Level 1 sub-year season: Winter",
      documentation: "Month code 24 represents Winter (December).",
      insertText: "2001-24",
    },
    {
      label: "[...,...]",
      kind: 18,
      detail: "EDTF Level 2 Set (one of)",
      documentation: "Square-bracketed set indicating one of the listed dates/ranges.",
      insertText: "[1667,1670..1672]",
    },
    {
      label: "{...,...}",
      kind: 18,
      detail: "EDTF Level 2 List (all of)",
      documentation: "Curly-braced list indicating all of the listed dates/ranges.",
      insertText: "{1960,1965}",
    },
    {
      label: "Y-170000",
      kind: 16,
      detail: "EDTF Level 1 extended long year",
      documentation: "Year with 5+ digits prefixed by 'Y' (optional '-' for BCE).",
      insertText: "Y-170000",
    },
  ];
}
