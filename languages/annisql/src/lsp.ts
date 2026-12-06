// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseAnnisqlSource, type SourceSpan } from "./ast.js";
import { lintAnnisqlSource } from "./lints.js";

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
 * Validates ANNISQL source text and returns LSP diagnostics.
 */
export function validateAnnisql(text: string): LspDiagnostic[] {
  const lineStarts = buildLineStarts(text);
  return lintAnnisqlSource(text).map((d) => ({
    range: spanToRange(lineStarts, { startOffset: d.startOffset, endOffset: d.endOffset }),
    severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
    code: d.code,
    rule: d.rule,
    source: "modelscript-annisql",
    message: d.message,
  }));
}

/**
 * Returns hierarchical LSP document symbols for AQL queries, node expressions (`#1`, `#2`), and relation constraints.
 */
export function getAnnisqlDocumentSymbols(text: string): LspDocumentSymbol[] {
  const lineStarts = buildLineStarts(text);
  const doc = parseAnnisqlSource(text);

  return doc.queries.map((q, idx) => {
    const children: LspDocumentSymbol[] = [];
    for (const node of q.nodes) {
      const r = spanToRange(lineStarts, node.span);
      children.push({
        name: `#${node.nodeIndex}`,
        detail: text.slice(node.span.startOffset, node.span.endOffset),
        kind: LspSymbolKind.Variable,
        range: r,
        selectionRange: r,
      });
    }
    for (const rel of q.relations) {
      const r = spanToRange(lineStarts, rel.span);
      children.push({
        name: `${rel.leftRaw} ${rel.opRaw} ${rel.rightRaw}`,
        detail: `${rel.kind} relation`,
        kind: LspSymbolKind.Operator,
        range: r,
        selectionRange: r,
      });
    }
    const qr = spanToRange(lineStarts, q.span);
    return {
      name: `Query ${idx + 1}`,
      detail: `${q.nodes.length} node(s), ${q.relations.length} relation(s)`,
      kind: LspSymbolKind.Function,
      range: qr,
      selectionRange: qr,
      children,
    };
  });
}

const RELATION_DOCS: Record<string, string> = {
  identical: "Identical span coverage (`a.start == b.start && a.end == b.end`).",
  overlap: "Overlapping spans (`a.start < b.end && b.start < a.end`).",
  inclusion: "Span inclusion (`a.start <= b.start && a.end >= b.end`).",
  "left-aligned": "Left-aligned span boundary (`a.start == b.start`).",
  "right-aligned": "Right-aligned span boundary (`a.end == b.end`).",
  precedence: "Linear precedence between spans (`.` direct, `.*` indirect, `.m,n` bounded gap).",
  dominance: "Hierarchical dominance in syntax tree (`>` direct, `>*` transitive).",
  pointing: "Labeled pointing or dependency relation (`->dep[...]`).",
};

/**
 * Provides markdown hover documentation for AQL node expressions, attribute constraints, and relation operators.
 */
export function getAnnisqlHover(text: string, position: LspPosition): LspHover | undefined {
  const lineStarts = buildLineStarts(text);
  const offset = positionToOffset(lineStarts, position, text.length);
  const doc = parseAnnisqlSource(text);

  for (const q of doc.queries) {
    if (offset < q.span.startOffset || offset > q.span.endOffset) continue;
    for (const node of q.nodes) {
      if (offset >= node.span.startOffset && offset <= node.span.endOffset) {
        for (const c of node.constraints) {
          if (offset >= c.span.startOffset && offset <= c.span.endOffset) {
            return {
              contents: {
                kind: "markdown",
                value: `**AQL Attribute Constraint \`${c.attr}\` (Node \`#${node.nodeIndex}\`)**\n- **Operator:** \`${c.op}\`\n- **Match (${c.valueKind}):** \`${c.pattern}\``,
              },
              range: spanToRange(lineStarts, c.span),
            };
          }
        }
        return {
          contents: {
            kind: "markdown",
            value: `**AQL Node \`#${node.nodeIndex}\`**\n\`${text.slice(node.span.startOffset, node.span.endOffset)}\``,
          },
          range: spanToRange(lineStarts, node.span),
        };
      }
    }

    for (const rel of q.relations) {
      if (offset >= rel.span.startOffset && offset <= rel.span.endOffset) {
        return {
          contents: {
            kind: "markdown",
            value: `**AQL Relation \`${rel.opRaw}\` (${rel.kind})**\n${RELATION_DOCS[rel.kind] ?? ""}\n- **Source:** \`${rel.leftRaw}\`\n- **Target:** \`${rel.rightRaw}\``,
          },
          range: spanToRange(lineStarts, rel.span),
        };
      }
    }
  }

  return undefined;
}

/**
 * Provides AQL attribute, operator, and multilevel relation completions.
 */
export function getAnnisqlCompletions(_text = "", _position?: LspPosition): LspCompletionItem[] {
  return [
    { label: 'tok=""', kind: 10, detail: "Surface token text constraint", insertText: 'tok=""' },
    { label: 'pos=""', kind: 10, detail: "Part-of-speech layer constraint", insertText: 'pos=""' },
    { label: 'cat="NP"', kind: 10, detail: "Syntactic constituent category", insertText: 'cat="NP"' },
    { label: ".", kind: 24, detail: "Direct precedence (#1 . #2)", insertText: "#1 . #2" },
    { label: ">", kind: 24, detail: "Direct syntactic dominance (#1 > #2)", insertText: "#1 > #2" },
    { label: "_=_", kind: 24, detail: "Identical span coverage (#1 _=_ #2)", insertText: "#1 _=_ #2" },
    { label: "_o_", kind: 24, detail: "Overlapping spans (#1 _o_ #2)", insertText: "#1 _o_ #2" },
    { label: "_i_", kind: 24, detail: "Span inclusion (#1 _i_ #2)", insertText: "#1 _i_ #2" },
    { label: "_l_", kind: 24, detail: "Left-aligned span (#1 _l_ #2)", insertText: "#1 _l_ #2" },
    { label: "_r_", kind: 24, detail: "Right-aligned span (#1 _r_ #2)", insertText: "#1 _r_ #2" },
    {
      label: '->dep[label=""]',
      kind: 24,
      detail: "Pointing dependency relation",
      insertText: '#1 ->dep[label="nsubj"] #2',
    },
  ];
}
