// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseOntolexSource, type SourceSpan } from "./ast.js";
import { lintOntolexSource } from "./lints.js";

export interface LspPosition {
  line: number;
  character: number;
}

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

export interface LspLocation {
  uri: string;
  range: LspRange;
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

function extractTokenAtOffset(text: string, offset: number): string {
  const isWordChar = (ch: string | undefined): boolean => ch !== undefined && /[A-Za-z0-9_:-]/.test(ch);
  let start = offset;
  while (start > 0 && isWordChar(text[start - 1])) start--;
  let end = offset;
  while (end < text.length && isWordChar(text[end])) end++;
  return text.slice(start, end);
}

/**
 * Validates OntoLex-Lemon / TEI Lex-0 source and returns LSP diagnostics.
 */
export function validateOntolex(text: string): LspDiagnostic[] {
  const lineStarts = buildLineStarts(text);
  return lintOntolexSource(text).map((d) => ({
    range: spanToRange(lineStarts, { startOffset: d.startOffset, endOffset: d.endOffset }),
    severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
    code: d.code,
    rule: d.rule,
    source: "modelscript-ontolex",
    message: d.message,
  }));
}

/**
 * Returns hierarchical LSP document symbols for OntoLex prefixes, lexicons, entries, forms, and senses.
 */
export function getOntolexDocumentSymbols(text: string): LspDocumentSymbol[] {
  const lineStarts = buildLineStarts(text);
  const doc = parseOntolexSource(text);
  const symbols: LspDocumentSymbol[] = [];

  for (const pfx of doc.prefixes) {
    const r = spanToRange(lineStarts, pfx.span);
    symbols.push({
      name: `prefix ${pfx.prefix}:`,
      detail: pfx.iri,
      kind: LspSymbolKind.Namespace,
      range: r,
      selectionRange: spanToRange(lineStarts, pfx.prefixSpan),
    });
  }

  for (const lex of doc.lexicons) {
    const r = spanToRange(lineStarts, lex.span);
    symbols.push({
      name: lex.id,
      detail: lex.language ? `Lexicon (${lex.language})` : "Lexicon",
      kind: LspSymbolKind.Package,
      range: r,
      selectionRange: spanToRange(lineStarts, lex.idSpan),
    });
  }

  for (const entry of doc.entries) {
    const children: LspDocumentSymbol[] = [];
    for (const form of entry.forms) {
      const fr = spanToRange(lineStarts, form.span);
      children.push({
        name: form.id ?? form.writtenRep,
        detail: form.lang ? `"${form.writtenRep}"@${form.lang}` : `"${form.writtenRep}"`,
        kind: LspSymbolKind.String,
        range: fr,
        selectionRange: form.idSpan ? spanToRange(lineStarts, form.idSpan) : fr,
      });
    }
    for (const sense of entry.senses) {
      const sr = spanToRange(lineStarts, sense.span);
      children.push({
        name: sense.id,
        detail: sense.evokes ? `evokes ${sense.evokes}` : (sense.definition ?? "LexicalSense"),
        kind: LspSymbolKind.Property,
        range: sr,
        selectionRange: spanToRange(lineStarts, sense.idSpan),
      });
    }
    const er = spanToRange(lineStarts, entry.span);
    const canonStr = entry.canonical
      ? `"${entry.canonical.writtenRep}"${entry.canonical.lang ? `@${entry.canonical.lang}` : ""}`
      : "";
    symbols.push({
      name: entry.id,
      detail: [entry.pos, canonStr].filter(Boolean).join(" ") || "LexicalEntry",
      kind: LspSymbolKind.Class,
      range: er,
      selectionRange: spanToRange(lineStarts, entry.idSpan),
      children,
    });
  }

  return symbols;
}

/**
 * Provides markdown hover documentation for OntoLex lexicons, lexical entries, forms, senses, and prefixes.
 */
export function getOntolexHover(text: string, position: LspPosition): LspHover | undefined {
  const lineStarts = buildLineStarts(text);
  const offset = positionToOffset(lineStarts, position, text.length);
  const doc = parseOntolexSource(text);
  const token = extractTokenAtOffset(text, offset);

  if (token) {
    const lex = doc.lexicons.find((l) => l.id === token);
    if (lex) {
      return {
        contents: {
          kind: "markdown",
          value: `**OntoLex Lexicon \`${lex.id}\`**\n- **Language:** \`${lex.language ?? "unspecified"}\``,
        },
        range: spanToRange(lineStarts, lex.idSpan),
      };
    }

    const entry = doc.entries.find((e) => e.id === token);
    if (entry) {
      const canon = entry.canonical
        ? `\`"${entry.canonical.writtenRep}"${entry.canonical.lang ? `@${entry.canonical.lang}` : ""}\``
        : "_missing_";
      return {
        contents: {
          kind: "markdown",
          value: `**OntoLex LexicalEntry \`${entry.id}\`**\n- **POS:** \`${entry.pos ?? "unspecified"}\`\n- **Canonical:** ${canon}\n- **Senses:** ${entry.senses.length}`,
        },
        range: spanToRange(lineStarts, entry.idSpan),
      };
    }

    for (const e of doc.entries) {
      const sense = e.senses.find((s) => s.id === token);
      if (sense) {
        return {
          contents: {
            kind: "markdown",
            value: `**OntoLex LexicalSense \`${sense.id}\`** (entry \`${e.id}\`)\n${sense.evokes ? `- **Evokes:** \`${sense.evokes}\`\n` : ""}${sense.definition ? `- **Definition:** "${sense.definition}"\n` : ""}${sense.reference ? `- **Reference:** \`${sense.reference}\`` : ""}`,
          },
          range: spanToRange(lineStarts, sense.idSpan),
        };
      }
    }
  }

  for (const e of doc.entries) {
    for (const s of e.senses) {
      if (offset >= s.span.startOffset && offset <= s.span.endOffset) {
        return {
          contents: {
            kind: "markdown",
            value: `**OntoLex LexicalSense \`${s.id}\`**\n${s.definition ? `- **Definition:** "${s.definition}"` : ""}`,
          },
          range: spanToRange(lineStarts, s.span),
        };
      }
    }
    if (offset >= e.span.startOffset && offset <= e.span.endOffset) {
      return {
        contents: {
          kind: "markdown",
          value: `**OntoLex LexicalEntry \`${e.id}\`** (${e.pos ?? "untyped"})`,
        },
        range: spanToRange(lineStarts, e.span),
      };
    }
  }

  return undefined;
}

/**
 * Provides OntoLex-Lemon / TEI Lex-0 completions for keywords, properties, and declared identifiers.
 */
export function getOntolexCompletions(text = "", _position?: LspPosition): LspCompletionItem[] {
  const doc = text.trim()
    ? parseOntolexSource(text)
    : { prefixes: [], lexicons: [], entries: [], parseErrors: [], span: { startOffset: 0, endOffset: 0 } };
  const items: LspCompletionItem[] = [
    {
      label: "lexicon",
      kind: 14,
      detail: "Declare an OntoLex-Lemon lexicon",
      insertText: 'lexicon main_lex {\n  language: "en";\n}',
    },
    {
      label: "entry",
      kind: 14,
      detail: "Declare a lexical entry",
      insertText: 'entry word_n {\n  pos: "noun";\n  canonical: "word"@en;\n}',
    },
    {
      label: "sense",
      kind: 14,
      detail: "Declare a lexical sense",
      insertText:
        'sense sense_1 {\n  evokes: concept;\n  definition: "";\n  reference: <http://example.org/concept>;\n}',
    },
    {
      label: "canonical",
      kind: 10,
      detail: "Canonical written form property",
      insertText: 'canonical: ""@en;',
    },
    {
      label: "form",
      kind: 14,
      detail: "Additional inflected form",
      insertText: 'form ""@en;',
    },
  ];

  for (const lex of doc.lexicons) {
    items.push({
      label: lex.id,
      kind: 9,
      detail: `Lexicon (${lex.language ?? "untyped"})`,
      insertText: lex.id,
    });
  }

  for (const entry of doc.entries) {
    items.push({
      label: entry.id,
      kind: 7,
      detail: `LexicalEntry (${entry.pos ?? "entry"})`,
      insertText: entry.id,
    });
    for (const s of entry.senses) {
      items.push({
        label: s.id,
        kind: 10,
        detail: `LexicalSense of ${entry.id}`,
        insertText: s.id,
      });
    }
  }

  return items;
}

/**
 * Resolves Go-to-Definition for OntoLex lexicon, entry, sense, and prefix identifiers.
 */
export function getOntolexDefinition(
  text: string,
  position: LspPosition,
  uri = "file:///lexicon.ontolex",
): LspLocation | null {
  if (!text.trim()) return null;
  const lineStarts = buildLineStarts(text);
  const offset = positionToOffset(lineStarts, position, text.length);
  const token = extractTokenAtOffset(text, offset);
  if (!token) return null;

  const doc = parseOntolexSource(text);

  const lex = doc.lexicons.find((l) => l.id === token);
  if (lex) {
    return { uri, range: spanToRange(lineStarts, lex.idSpan) };
  }

  const entry = doc.entries.find((e) => e.id === token);
  if (entry) {
    return { uri, range: spanToRange(lineStarts, entry.idSpan) };
  }

  for (const e of doc.entries) {
    const sense = e.senses.find((s) => s.id === token);
    if (sense) {
      return { uri, range: spanToRange(lineStarts, sense.idSpan) };
    }
  }

  const pfx = doc.prefixes.find((p) => p.prefix === token);
  if (pfx) {
    return { uri, range: spanToRange(lineStarts, pfx.prefixSpan) };
  }

  return null;
}
