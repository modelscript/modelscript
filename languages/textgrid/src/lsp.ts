// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseTextGridSource, type SourceSpan } from "./ast.js";
import { lintTextGridSource } from "./lints.js";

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
  code: string | number;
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
  detail: string;
  insertText?: string | undefined;
}

function buildLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") starts.push(i + 1);
  }
  return starts;
}

function offsetToPosition(lineStarts: number[], offset: number): LspPosition {
  const clamped = Math.max(0, offset);
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if ((lineStarts[mid] ?? 0) <= clamped) lo = mid + 1;
    else hi = mid - 1;
  }
  const line = Math.max(0, hi);
  return { line, character: Math.max(0, clamped - (lineStarts[line] ?? 0)) };
}

function positionToOffset(lineStarts: number[], pos: LspPosition, textLength: number): number {
  const lineIdx = Math.max(0, Math.min(pos.line, lineStarts.length - 1));
  return Math.max(0, Math.min(textLength, (lineStarts[lineIdx] ?? 0) + Math.max(0, pos.character)));
}

function spanToRange(lineStarts: number[], span: SourceSpan): LspRange {
  return {
    start: offsetToPosition(lineStarts, span.startOffset),
    end: offsetToPosition(lineStarts, Math.max(span.startOffset, span.endOffset)),
  };
}

/**
 * Validates Praat TextGrid source and returns LSP diagnostics.
 */
export function validateTextGrid(text: string): LspDiagnostic[] {
  const lineStarts = buildLineStarts(text);
  return lintTextGridSource(text).map((d) => ({
    range: spanToRange(lineStarts, { startOffset: d.startOffset, endOffset: d.endOffset }),
    severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
    code: d.code,
    rule: d.rule,
    source: "modelscript-textgrid",
    message: d.message,
  }));
}

/**
 * Returns hierarchical LSP document symbols for TextGrid tiers, intervals, and points.
 */
export function getTextGridDocumentSymbols(text: string): LspDocumentSymbol[] {
  const lineStarts = buildLineStarts(text);
  const doc = parseTextGridSource(text);

  return doc.tiers.map((tier) => {
    const children: LspDocumentSymbol[] = [];
    for (const iv of tier.intervals) {
      const r = spanToRange(lineStarts, iv.span);
      children.push({
        name: `intervals [${iv.index}]`,
        detail: `${iv.xmin ?? "?"}..${iv.xmax ?? "?"} "${iv.text}"`,
        kind: LspSymbolKind.Field,
        range: r,
        selectionRange: r,
      });
    }
    for (const pt of tier.points) {
      const r = spanToRange(lineStarts, pt.span);
      children.push({
        name: `points [${pt.index}]`,
        detail: `@ ${pt.number ?? "?"} "${pt.mark}"`,
        kind: LspSymbolKind.Event,
        range: r,
        selectionRange: r,
      });
    }
    const r = spanToRange(lineStarts, tier.span);
    return {
      name: `${tier.name} (item [${tier.index}])`,
      detail: `${tier.tierClass || "Tier"} [${tier.xmin ?? "?"}..${tier.xmax ?? "?"}]`,
      kind: LspSymbolKind.Struct,
      range: r,
      selectionRange: r,
      children,
    };
  });
}

/**
 * Provides markdown hover documentation for TextGrid tiers, intervals, and points.
 */
export function getTextGridHover(text: string, position: LspPosition): LspHover | undefined {
  const lineStarts = buildLineStarts(text);
  const offset = positionToOffset(lineStarts, position, text.length);
  const doc = parseTextGridSource(text);

  for (const tier of doc.tiers) {
    for (const iv of tier.intervals) {
      if (offset >= iv.span.startOffset && offset <= iv.span.endOffset) {
        const dur = iv.xmin !== undefined && iv.xmax !== undefined ? (iv.xmax - iv.xmin).toFixed(4) : "unknown";
        return {
          contents: {
            kind: "markdown",
            value: `**Interval \`[${iv.index}]\` in \`${tier.name}\`**\n- **Range:** \`${iv.xmin ?? "?"} .. ${iv.xmax ?? "?"}\` (duration \`${dur}s\`)\n- **Text:** \`"${iv.text}"\``,
          },
          range: spanToRange(lineStarts, iv.span),
        };
      }
    }
    for (const pt of tier.points) {
      if (offset >= pt.span.startOffset && offset <= pt.span.endOffset) {
        return {
          contents: {
            kind: "markdown",
            value: `**Point \`[${pt.index}]\` in \`${tier.name}\`**\n- **Time:** \`${pt.number ?? "?"}s\`\n- **Mark:** \`"${pt.mark}"\``,
          },
          range: spanToRange(lineStarts, pt.span),
        };
      }
    }
    if (offset >= tier.span.startOffset && offset <= tier.span.endOffset) {
      return {
        contents: {
          kind: "markdown",
          value: `**TextGrid Tier \`${tier.name}\` (\`item [${tier.index}]\`)**\n- **Class:** \`${tier.tierClass || "Unknown"}\`\n- **Range:** \`${tier.xmin ?? "?"} .. ${tier.xmax ?? "?"}\`\n- **Count:** ${tier.intervals.length || tier.points.length} entries`,
        },
        range: spanToRange(lineStarts, tier.span),
      };
    }
  }

  return undefined;
}

/**
 * Provides Praat TextGrid keyword and tier template completions.
 */
export function getTextGridCompletions(_text = "", _position?: LspPosition): LspCompletionItem[] {
  return [
    {
      label: "IntervalTier",
      kind: 7,
      detail: "Praat interval annotation tier",
      insertText:
        'class = "IntervalTier"\nname = "words"\nxmin = 0\nxmax = 1\nintervals: size = 1\nintervals [1]:\n    xmin = 0\n    xmax = 1\n    text = ""',
    },
    {
      label: "TextTier",
      kind: 7,
      detail: "Praat point/event annotation tier",
      insertText:
        'class = "TextTier"\nname = "events"\nxmin = 0\nxmax = 1\npoints: size = 1\npoints [1]:\n    number = 0.5\n    mark = ""',
    },
    {
      label: "intervals [1]:",
      kind: 15,
      detail: "Interval entry block",
      insertText: 'intervals [1]:\n    xmin = 0\n    xmax = 1\n    text = ""',
    },
    {
      label: "points [1]:",
      kind: 15,
      detail: "Point entry block",
      insertText: 'points [1]:\n    number = 0\n    mark = ""',
    },
    {
      label: "tiers? <exists>",
      kind: 14,
      detail: "Declare TextGrid tiers presence",
      insertText: "tiers? <exists>",
    },
  ];
}
