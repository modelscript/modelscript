// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  parseCqpSource,
  type CqpAtomNode,
  type CqpBoolNode,
  type CqpQuantifiedItem,
  type CqpQueryAst,
  type SourceSpan,
} from "./ast.js";
import { lintCqpSource, type CqpLintOptions } from "./lints.js";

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

function collectAtomSymbols(atom: CqpAtomNode, lineStarts: number[], text: string, out: LspDocumentSymbol[]): void {
  if (atom.kind === "capture") {
    const r = spanToRange(lineStarts, atom.span);
    const childSymbols: LspDocumentSymbol[] = [];
    collectAtomSymbols(atom.target, lineStarts, text, childSymbols);
    out.push({
      name: atom.label,
      detail: `Capture: ${text.slice(atom.target.span.startOffset, atom.target.span.endOffset)}`,
      kind: LspSymbolKind.Variable,
      range: r,
      selectionRange: r,
      ...(childSymbols.length > 0 ? { children: childSymbols } : {}),
    });
    return;
  }
  if (atom.kind === "group") {
    for (const br of atom.branches) {
      for (const item of br.items) {
        collectAtomSymbols(item.atom, lineStarts, text, out);
      }
    }
    return;
  }
  if (atom.kind === "token" && atom.expr) {
    const collectAttr = (expr: CqpBoolNode): void => {
      if (expr.kind === "attr") {
        const r = spanToRange(lineStarts, expr.span);
        out.push({
          name: `${expr.attr}${expr.op}"${expr.pattern}"`,
          detail: expr.flags ? `flags: ${expr.flags}` : "attribute constraint",
          kind: LspSymbolKind.Property,
          range: r,
          selectionRange: r,
        });
      } else if (expr.kind === "not") {
        collectAttr(expr.inner);
      } else {
        for (const it of expr.items) collectAttr(it);
      }
    };
    collectAttr(atom.expr);
  }
}

/**
 * Validates CQP query source and returns LSP diagnostics.
 */
export function validateCqp(text: string, options: CqpLintOptions = {}): LspDiagnostic[] {
  const lineStarts = buildLineStarts(text);
  return lintCqpSource(text, options).map((d) => ({
    range: spanToRange(lineStarts, { startOffset: d.startOffset, endOffset: d.endOffset }),
    severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
    code: d.code,
    rule: d.rule,
    source: "modelscript-cqp",
    message: d.message,
  }));
}

/**
 * Returns hierarchical LSP document symbols for CQP queries, named captures, and attribute constraints.
 */
export function getCqpDocumentSymbols(text: string): LspDocumentSymbol[] {
  const lineStarts = buildLineStarts(text);
  const doc = parseCqpSource(text);
  return doc.queries.map((q: CqpQueryAst, idx: number) => {
    const children: LspDocumentSymbol[] = [];
    for (const br of q.branches) {
      for (const item of br.items) {
        collectAtomSymbols(item.atom, lineStarts, text, children);
      }
    }
    if (q.within) {
      const wr = spanToRange(lineStarts, q.within.span);
      children.push({
        name: `within ${q.within.tag}`,
        detail: "structural boundary",
        kind: LspSymbolKind.Namespace,
        range: wr,
        selectionRange: wr,
      });
    }
    const r = spanToRange(lineStarts, q.span);
    return {
      name: `Query ${idx + 1}`,
      detail: text.slice(q.span.startOffset, q.span.endOffset).trim().slice(0, 64),
      kind: LspSymbolKind.Function,
      range: r,
      selectionRange: r,
      children,
    };
  });
}

function findBoolHover(expr: CqpBoolNode, offset: number, lineStarts: number[]): LspHover | undefined {
  if (offset < expr.span.startOffset || offset > expr.span.endOffset) return undefined;
  if (expr.kind === "attr") {
    return {
      contents: {
        kind: "markdown",
        value: `**CQP Attribute Constraint \`${expr.attr}\`**\n- **Operator:** \`${expr.op}\`\n- **Regex Pattern:** \`${expr.pattern}\`${expr.flags ? `\n- **Flags:** \`${expr.flags}\`` : ""}`,
      },
      range: spanToRange(lineStarts, expr.span),
    };
  }
  if (expr.kind === "not") {
    return findBoolHover(expr.inner, offset, lineStarts);
  }
  for (const item of expr.items) {
    const found = findBoolHover(item, offset, lineStarts);
    if (found) return found;
  }
  return undefined;
}

function findAtomHover(atom: CqpAtomNode, offset: number, lineStarts: number[]): LspHover | undefined {
  if (offset < atom.span.startOffset || offset > atom.span.endOffset) return undefined;
  if (atom.kind === "capture") {
    const inner = findAtomHover(atom.target, offset, lineStarts);
    if (inner) return inner;
    return {
      contents: {
        kind: "markdown",
        value: `**CQP Named Capture \`${atom.label}:\`**\nBinds matched token span to capture label \`${atom.label}\`.`,
      },
      range: spanToRange(lineStarts, atom.span),
    };
  }
  if (atom.kind === "token") {
    if (atom.expr) {
      const inner = findBoolHover(atom.expr, offset, lineStarts);
      if (inner) return inner;
    }
    return {
      contents: {
        kind: "markdown",
        value: atom.expr
          ? "**CQP Token Pattern `[...]`**\nMatches a single corpus token satisfying the boolean attribute expression."
          : "**CQP Wildcard Token `[]`**\nMatches any single token in the corpus.",
      },
      range: spanToRange(lineStarts, atom.span),
    };
  }
  if (atom.kind === "group") {
    for (const br of atom.branches) {
      for (const item of br.items) {
        const inner = findItemHover(item, offset, lineStarts);
        if (inner) return inner;
      }
    }
    return {
      contents: {
        kind: "markdown",
        value: "**CQP Grouped Subquery `(...)`**",
      },
      range: spanToRange(lineStarts, atom.span),
    };
  }
  return {
    contents: {
      kind: "markdown",
      value: `**CQP Word Literal \`"${atom.pattern}"\`**\nShorthand for \`[word="${atom.pattern}"]\`.`,
    },
    range: spanToRange(lineStarts, atom.span),
  };
}

function findItemHover(item: CqpQuantifiedItem, offset: number, lineStarts: number[]): LspHover | undefined {
  if (offset < item.span.startOffset || offset > item.span.endOffset) return undefined;
  if (item.quantifier && offset >= item.quantifier.span.startOffset && offset <= item.quantifier.span.endOffset) {
    const maxStr = item.quantifier.max === null ? "unbounded" : String(item.quantifier.max);
    return {
      contents: {
        kind: "markdown",
        value: `**CQP Quantifier \`${item.quantifier.raw}\`**\n- **Min repetitions:** ${item.quantifier.min}\n- **Max repetitions:** ${maxStr}`,
      },
      range: spanToRange(lineStarts, item.quantifier.span),
    };
  }
  return findAtomHover(item.atom, offset, lineStarts);
}

/**
 * Provides markdown hover documentation for CQP captures, attribute constraints, quantifiers, and `within` clauses.
 */
export function getCqpHover(text: string, position: LspPosition): LspHover | undefined {
  const lineStarts = buildLineStarts(text);
  const offset = positionToOffset(lineStarts, position, text.length);
  const doc = parseCqpSource(text);

  for (const q of doc.queries) {
    if (offset < q.span.startOffset || offset > q.span.endOffset) continue;
    if (q.within && offset >= q.within.span.startOffset && offset <= q.within.span.endOffset) {
      return {
        contents: {
          kind: "markdown",
          value: `**CQP Structural Constraint \`within ${q.within.tag}\`**\nRestricts pattern matches to lie within a single \`<${q.within.tag}>\` region.`,
        },
        range: spanToRange(lineStarts, q.within.span),
      };
    }
    for (const br of q.branches) {
      for (const item of br.items) {
        const hover = findItemHover(item, offset, lineStarts);
        if (hover) return hover;
      }
    }
  }
  return undefined;
}

/**
 * Provides CQP attribute, structural tag, and query pattern completions.
 */
export function getCqpCompletions(_text = "", _position?: LspPosition): LspCompletionItem[] {
  return [
    {
      label: "word",
      kind: 10,
      detail: "Surface word form attribute",
      insertText: 'word=""',
    },
    {
      label: "lemma",
      kind: 10,
      detail: "Lemmatized base form attribute",
      insertText: 'lemma=""',
    },
    {
      label: "pos",
      kind: 10,
      detail: "Part-of-speech tag attribute",
      insertText: 'pos="NOUN"',
    },
    {
      label: "within s;",
      kind: 14,
      detail: "Restrict match within sentence boundary",
      insertText: "within s;",
    },
    {
      label: "within p;",
      kind: 14,
      detail: "Restrict match within paragraph boundary",
      insertText: "within p;",
    },
    {
      label: '[word="..." & pos="NOUN"]+',
      kind: 15,
      detail: "Quantified boolean token pattern",
      insertText: '[word=".*" & pos="NOUN"]+',
    },
    {
      label: "a:[...]",
      kind: 15,
      detail: "Named capture label",
      insertText: 'a:[pos="NOUN"]',
    },
  ];
}
