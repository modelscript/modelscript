// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Language Server Protocol (LSP) services for LMNL (`@modelscript/lmnl`):
 * diagnostics, document symbols, hover documentation, and completions.
 */

import { lintLmnlModel } from "./lints.js";
import { parseLmnl } from "./parser.js";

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
  Object = 19,
  Struct = 23,
  Event = 24,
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
  rule: string;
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

const LMNL_STANDARD_TAGS: ReadonlyArray<{ tag: string; detail: string; doc: string; milestone?: boolean }> = [
  { tag: "sonnet", detail: "Sonnet container range", doc: "Top-level poetic sonnet range (`[sonnet}...{sonnet]`)." },
  { tag: "lg", detail: "Line group / stanza", doc: "Verse stanza or quatrain range (`[lg}...{lg]`)." },
  { tag: "l", detail: "Verse line", doc: "Individual poetic line (`[l [n}1{n]}...{l]`)." },
  { tag: "s", detail: "Sentence range", doc: "Syntactic sentence span (`[s}...{s]`), free to overlap verse lines." },
  { tag: "p", detail: "Paragraph range", doc: "Prose paragraph range (`[p}...{p]`)." },
  { tag: "q", detail: "Quotation / speech", doc: "Quoted speech range (`[q [who}speaker{who]}...{q]`)." },
  { tag: "lb", detail: "Line break milestone", doc: "Empty line-break milestone (`[lb]`).", milestone: true },
  { tag: "pb", detail: "Page break milestone", doc: "Empty page-break milestone (`[pb [n}1r{n]]`).", milestone: true },
  { tag: "n", detail: "Number / label annotation", doc: "Standard numeric or folio label annotation (`[n}1{n]`)." },
];

function offsetToPosition(content: string, offset: number): LspPosition {
  const clamped = Math.max(0, Math.min(offset, content.length));
  let line = 0;
  let lineStart = 0;
  for (let i = 0; i < clamped; i++) {
    if (content.charCodeAt(i) === 10) {
      line++;
      lineStart = i + 1;
    }
  }
  return { line, character: clamped - lineStart };
}

function positionToOffset(content: string, position: LspPosition): number {
  const lines = content.split(/\r?\n/);
  let offset = 0;
  for (let i = 0; i < position.line && i < lines.length; i++) {
    offset += lines[i]!.length + 1;
  }
  const lineStr = lines[position.line] ?? "";
  return offset + Math.min(position.character, lineStr.length);
}

function rangeFromOffsets(content: string, startOffset: number, endOffset: number): LspRange {
  return {
    start: offsetToPosition(content, startOffset),
    end: offsetToPosition(content, Math.max(startOffset, endOffset)),
  };
}

function wordAtPosition(content: string, position: LspPosition): { word: string; range: LspRange } | null {
  const lines = content.split(/\r?\n/);
  const line = lines[position.line];
  if (line === undefined) return null;

  const isIdent = (ch: string): boolean => /[A-Za-z0-9_.:-]/.test(ch);
  let start = Math.min(position.character, line.length);
  while (start > 0 && isIdent(line[start - 1] ?? "")) start--;
  let end = Math.min(position.character, line.length);
  while (end < line.length && isIdent(line[end] ?? "")) end++;

  if (end <= start) return null;
  return {
    word: line.slice(start, end),
    range: {
      start: { line: position.line, character: start },
      end: { line: position.line, character: end },
    },
  };
}

/**
 * Validates an LMNL document and returns LSP diagnostics.
 */
export function validateLmnl(content: string, _uri: string = "document.lmnl"): LspDiagnostic[] {
  const doc = parseLmnl(content);
  const diags = lintLmnlModel(doc);
  return diags.map((d) => ({
    range: rangeFromOffsets(content, d.startOffset, d.endOffset),
    severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
    code: d.id,
    rule: d.rule,
    source: "modelscript-lmnl",
    message: d.message,
  }));
}

/**
 * Extracts LSP document symbols for LMNL range tags, milestones, and their inline annotations.
 */
export function getLmnlDocumentSymbols(content: string, _uri: string = "document.lmnl"): LspDocumentSymbol[] {
  const doc = parseLmnl(content);
  const symbols: LspDocumentSymbol[] = [];

  for (const node of doc.nodes) {
    if (node.kind !== "open" && node.kind !== "milestone") continue;
    const rng = rangeFromOffsets(content, node.startOffset, node.endOffset);
    const annSummary = node.annotations.map((a) => `[${a.name}}${a.value}{${a.name}]`).join(" ");
    const children: LspDocumentSymbol[] = node.annotations.map((ann) => {
      const annRng = rangeFromOffsets(content, ann.startOffset, ann.endOffset);
      return {
        name: `[${ann.name}}`,
        detail: ann.value || undefined,
        kind: LspSymbolKind.Property,
        range: annRng,
        selectionRange: annRng,
      };
    });

    symbols.push({
      name: node.kind === "milestone" ? `[${node.name}]` : `[${node.name}}`,
      detail: annSummary || (node.kind === "milestone" ? "milestone" : undefined),
      kind: node.kind === "milestone" ? LspSymbolKind.Event : LspSymbolKind.Struct,
      range: rng,
      selectionRange: rng,
      children: children.length > 0 ? children : undefined,
    });
  }

  return symbols;
}

/**
 * Provides markdown hover documentation for LMNL range tags, milestones, and annotations.
 */
export function getLmnlHover(
  content: string,
  position: LspPosition,
  _uri: string = "document.lmnl",
): LspHover | undefined {
  const hit = wordAtPosition(content, position);
  if (!hit) return undefined;

  const offset = positionToOffset(content, position);
  const doc = parseLmnl(content);

  for (const node of doc.nodes) {
    if (offset >= node.startOffset && offset <= node.endOffset) {
      if (node.kind === "open" || node.kind === "milestone") {
        const annHit = node.annotations.find((a) => offset >= a.startOffset && offset <= a.endOffset);
        if (annHit && hit.word === annHit.name) {
          return {
            range: hit.range,
            contents: {
              kind: "markdown",
              value: `### LMNL Annotation \`[${annHit.name}}${annHit.value}{${annHit.name}]\`\nAttached to \`[${node.name}${node.kind === "milestone" ? "]" : "}"}\`.`,
            },
          };
        }

        const annText =
          node.annotations.length > 0 ? node.annotations.map((a) => `\`${a.name}=${a.value}\``).join(", ") : "none";
        return {
          range: hit.range,
          contents: {
            kind: "markdown",
            value: `### LMNL ${node.kind === "milestone" ? "Milestone" : "Range"} \`${node.name}\`\n- **Annotations**: ${annText}`,
          },
        };
      }

      if (node.kind === "close") {
        return {
          range: hit.range,
          contents: {
            kind: "markdown",
            value: `### LMNL Range Close \`{${node.name}]\`\nCloses an active \`[${node.name}}\` range (overlapping spans permitted).`,
          },
        };
      }
    }
  }

  const std = LMNL_STANDARD_TAGS.find((t) => t.tag === hit.word);
  if (std) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `### LMNL Tag \`${std.tag}\`\n- **Role**: ${std.detail}\n- ${std.doc}`,
      },
    };
  }

  return undefined;
}

/**
 * Provides LSP completion items for LMNL range tags, milestones, and annotations.
 */
export function getLmnlCompletions(
  content: string,
  position: LspPosition,
  _uri: string = "document.lmnl",
): LspCompletionItem[] {
  const hit = wordAtPosition(content, position);
  const prefix = hit ? hit.word.toLowerCase() : "";
  const items: LspCompletionItem[] = [];
  const seen = new Set<string>();

  for (const std of LMNL_STANDARD_TAGS) {
    if (prefix && !std.tag.toLowerCase().startsWith(prefix)) continue;
    seen.add(std.tag);
    items.push({
      label: std.tag,
      kind: std.milestone ? 24 : 14,
      detail: std.detail,
      documentation: std.doc,
      insertText: std.milestone ? `${std.tag}]` : `${std.tag}}`,
    });
  }

  const doc = parseLmnl(content);
  for (const node of doc.nodes) {
    if (node.kind === "open" || node.kind === "milestone") {
      if (!seen.has(node.name) && (!prefix || node.name.toLowerCase().startsWith(prefix))) {
        seen.add(node.name);
        items.push({
          label: node.name,
          kind: 7,
          detail: "Document range tag",
          insertText: node.kind === "milestone" ? `${node.name}]` : `${node.name}}`,
        });
      }
    }
  }

  return items;
}
