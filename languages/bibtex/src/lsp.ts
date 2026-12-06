// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  BUILTIN_BIBTEX_MACROS,
  buildMacroTable,
  parseBibtexSource,
  resolveFieldValue,
  type BibtexEntry,
  type BibtexStringMacro,
} from "./ast.js";

export interface BibtexLspPosition {
  line: number;
  character: number;
}

export interface BibtexLspRange {
  start: BibtexLspPosition;
  end: BibtexLspPosition;
}

export interface BibtexLspLocation {
  uri: string;
  range: BibtexLspRange;
}

export enum BibtexLspSymbolKind {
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

export interface BibtexLspDocumentSymbol {
  name: string;
  detail?: string | undefined;
  kind: BibtexLspSymbolKind;
  range: BibtexLspRange;
  selectionRange: BibtexLspRange;
  children?: BibtexLspDocumentSymbol[] | undefined;
}

export interface BibtexLspHover {
  contents: {
    kind: "markdown";
    value: string;
  };
  range?: BibtexLspRange | undefined;
}

export interface BibtexLspCompletionItem {
  label: string;
  kind?: number | undefined;
  detail?: string | undefined;
  documentation?: string | undefined;
  insertText?: string | undefined;
}

const BIBTEX_ENTRY_TYPES: ReadonlyArray<{ type: string; detail: string; required: string }> = [
  { type: "article", detail: "Journal or magazine article", required: "author, title, journal, year" },
  { type: "book", detail: "Published book", required: "author/editor, title, publisher, year" },
  { type: "inproceedings", detail: "Conference proceedings paper", required: "author, title, booktitle, year" },
  {
    type: "incollection",
    detail: "Part of a book with its own title",
    required: "author, title, booktitle, publisher, year",
  },
  { type: "manuscript", detail: "Archival manuscript or codex (BibLaTeX)", required: "title" },
  { type: "phdthesis", detail: "PhD dissertation", required: "author, title, school, year" },
  { type: "mastersthesis", detail: "Master's thesis", required: "author, title, school, year" },
  { type: "proceedings", detail: "Conference proceedings volume", required: "title, year" },
  { type: "techreport", detail: "Technical report", required: "author, title, institution, year" },
  { type: "unpublished", detail: "Unpublished document", required: "author, title, note" },
  { type: "misc", detail: "Miscellaneous resource", required: "none" },
  { type: "online", detail: "Online web resource (BibLaTeX)", required: "title, url/urldate" },
  { type: "string", detail: "Macro string definition", required: "name = value" },
  { type: "preamble", detail: "LaTeX preamble snippet", required: "value" },
];

const BIBTEX_COMMON_FIELDS: ReadonlyArray<{ name: string; detail: string }> = [
  { name: "author", detail: "Author(s) of the work" },
  { name: "editor", detail: "Editor(s) of the volume" },
  { name: "title", detail: "Title of the work" },
  { name: "journal", detail: "Journal name (or @string macro)" },
  { name: "booktitle", detail: "Title of the containing book/proceedings" },
  { name: "publisher", detail: "Publisher name" },
  { name: "year", detail: "Publication year" },
  { name: "date", detail: "ISO 8601-2 / EDTF publication date (BibLaTeX)" },
  { name: "month", detail: "Publication month (e.g., jan..dec)" },
  { name: "volume", detail: "Volume number" },
  { name: "number", detail: "Issue or report number" },
  { name: "pages", detail: "Page range (e.g., 12--29)" },
  { name: "doi", detail: "Digital Object Identifier" },
  { name: "url", detail: "Resource URL" },
  { name: "urldate", detail: "Access date (EDTF)" },
  { name: "isbn", detail: "International Standard Book Number" },
  { name: "issn", detail: "International Standard Serial Number" },
  { name: "crossref", detail: "Cross-reference key to another entry" },
  { name: "note", detail: "Miscellaneous archival or bibliographic note" },
];

function buildLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function offsetToPosition(lineStarts: readonly number[], textLength: number, offset: number): BibtexLspPosition {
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

function positionToOffset(lineStarts: readonly number[], text: string, position: BibtexLspPosition): number {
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
): BibtexLspRange {
  return {
    start: offsetToPosition(lineStarts, textLength, startOffset),
    end: offsetToPosition(lineStarts, textLength, Math.max(startOffset, endOffset)),
  };
}

function extractTokenAtOffset(text: string, offset: number): string {
  const clamped = Math.max(0, Math.min(offset, text.length));
  const isWord = (ch: string | undefined) => ch !== undefined && /[A-Za-z0-9_.:/-]/.test(ch);
  let s = clamped;
  while (s > 0 && isWord(text[s - 1])) s--;
  let e = clamped;
  while (e < text.length && isWord(text[e])) e++;
  return text.slice(s, e);
}

/**
 * Extracts LSP DocumentSymbols for BibTeX `@string` macros, `@preamble` blocks, and entries.
 */
export function getBibtexDocumentSymbols(text: string): BibtexLspDocumentSymbol[] {
  if (!text.trim()) return [];
  const db = parseBibtexSource(text);
  const macros = buildMacroTable(db);
  const lineStarts = buildLineStarts(text);
  const symbols: BibtexLspDocumentSymbol[] = [];

  for (const s of db.strings) {
    const r = spanToRange(lineStarts, text.length, s.startOffset, s.endOffset);
    const expanded = resolveFieldValue(s.parts, macros);
    symbols.push({
      name: `@string{${s.name}}`,
      detail: expanded,
      kind: BibtexLspSymbolKind.Constant,
      range: r,
      selectionRange: r,
    });
  }

  for (const p of db.preambles) {
    const r = spanToRange(lineStarts, text.length, p.startOffset, p.endOffset);
    const expanded = resolveFieldValue(p.parts, macros);
    symbols.push({
      name: "@preamble",
      detail: expanded.length > 48 ? `${expanded.slice(0, 45)}...` : expanded,
      kind: BibtexLspSymbolKind.Property,
      range: r,
      selectionRange: r,
    });
  }

  for (const entry of db.entries) {
    const range = spanToRange(lineStarts, text.length, entry.startOffset, entry.endOffset);
    const selectionRange = spanToRange(lineStarts, text.length, entry.keyStartOffset, entry.keyEndOffset);
    const titleField = entry.fields.find((f) => f.normalizedName === "title");
    const yearField = entry.fields.find((f) => f.normalizedName === "year" || f.normalizedName === "date");
    const titleStr = titleField ? resolveFieldValue(titleField.parts, macros) : "";
    const yearStr = yearField ? resolveFieldValue(yearField.parts, macros) : "";
    const detailParts = [`@${entry.entryType}`];
    if (yearStr) detailParts.push(yearStr);
    if (titleStr) detailParts.push(titleStr.length > 40 ? `${titleStr.slice(0, 37)}...` : titleStr);

    const children: BibtexLspDocumentSymbol[] = entry.fields.map((f) => {
      const fr = spanToRange(lineStarts, text.length, f.startOffset, f.endOffset);
      const fsr = spanToRange(lineStarts, text.length, f.nameStartOffset, f.nameEndOffset);
      return {
        name: f.name,
        detail: resolveFieldValue(f.parts, macros),
        kind: BibtexLspSymbolKind.Field,
        range: fr,
        selectionRange: fsr,
      };
    });

    symbols.push({
      name: entry.key || `@${entry.entryType}`,
      detail: detailParts.join(" · "),
      kind: BibtexLspSymbolKind.Class,
      range,
      selectionRange,
      ...(children.length > 0 ? { children } : {}),
    });
  }

  return symbols;
}

function formatEntryHover(entry: BibtexEntry, macros: ReadonlyMap<string, string>): string {
  const lines: string[] = [`### BibTeX \`@${entry.entryType}{${entry.key}}\``];
  for (const f of entry.fields) {
    const val = resolveFieldValue(f.parts, macros);
    lines.push(`- **${f.name}:** ${val}`);
  }
  return lines.join("\n");
}

function findMacroDecl(strings: readonly BibtexStringMacro[], macroName: string): BibtexStringMacro | undefined {
  const lower = macroName.toLowerCase();
  return strings.find((s) => s.normalizedName === lower);
}

/**
 * Provides BibTeX hover info for `@string` macros, citation keys, fields, and entries.
 */
export function getBibtexHover(text: string, position: BibtexLspPosition): BibtexLspHover | null {
  if (!text.trim()) return null;
  const db = parseBibtexSource(text);
  const macros = buildMacroTable(db);
  const lineStarts = buildLineStarts(text);
  const offset = positionToOffset(lineStarts, text, position);

  for (const s of db.strings) {
    if (offset >= s.startOffset && offset <= s.endOffset) {
      const expanded = resolveFieldValue(s.parts, macros);
      return {
        contents: {
          kind: "markdown",
          value: `### BibTeX \`@string\` Macro \`${s.name}\`\n\n**Expands to:** ${expanded}`,
        },
        range: spanToRange(lineStarts, text.length, s.startOffset, s.endOffset),
      };
    }
  }

  for (const entry of db.entries) {
    if (offset < entry.startOffset || offset > entry.endOffset) continue;

    for (const field of entry.fields) {
      if (offset >= field.startOffset && offset <= field.endOffset) {
        const macroPart = field.parts.find(
          (p) => p.kind === "macro" && offset >= p.startOffset && offset <= p.endOffset,
        );
        if (macroPart) {
          const val = macros.get(macroPart.text.toLowerCase());
          const isBuiltin = Object.hasOwn(BUILTIN_BIBTEX_MACROS, macroPart.text.toLowerCase());
          return {
            contents: {
              kind: "markdown",
              value: [
                `### BibTeX Macro \`${macroPart.text}\``,
                val !== undefined
                  ? `**Expands to:** ${val}${isBuiltin ? " *(built-in month macro)*" : ""}`
                  : "_Undefined BibTeX `@string` macro._",
              ].join("\n\n"),
            },
            range: spanToRange(lineStarts, text.length, macroPart.startOffset, macroPart.endOffset),
          };
        }

        if (field.normalizedName === "crossref") {
          const targetKey = resolveFieldValue(field.parts, macros).trim();
          const targetEntry = db.entries.find((e) => e.key === targetKey);
          if (targetEntry) {
            return {
              contents: { kind: "markdown", value: formatEntryHover(targetEntry, macros) },
              range: spanToRange(lineStarts, text.length, field.valueStartOffset, field.valueEndOffset),
            };
          }
        }

        const resolved = resolveFieldValue(field.parts, macros);
        return {
          contents: {
            kind: "markdown",
            value: `### Field \`${field.name}\` *(in \`${entry.key}\`)*\n\n**Resolved value:** ${resolved}`,
          },
          range: spanToRange(lineStarts, text.length, field.startOffset, field.endOffset),
        };
      }
    }

    return {
      contents: { kind: "markdown", value: formatEntryHover(entry, macros) },
      range: spanToRange(lineStarts, text.length, entry.startOffset, entry.endOffset),
    };
  }

  const token = extractTokenAtOffset(text, offset);
  if (token) {
    const macroVal = macros.get(token.toLowerCase());
    if (macroVal !== undefined) {
      return {
        contents: {
          kind: "markdown",
          value: `### BibTeX Macro \`${token}\`\n\n**Expands to:** ${macroVal}`,
        },
      };
    }
    const decl = findMacroDecl(db.strings, token);
    if (decl) {
      return {
        contents: {
          kind: "markdown",
          value: `### BibTeX \`@string\` Macro \`${decl.name}\`\n\n**Expands to:** ${resolveFieldValue(decl.parts, macros)}`,
        },
      };
    }
  }

  return null;
}

/**
 * Provides BibTeX completions for entry types, standard fields, built-in month macros,
 * user-defined `@string` macros, and citation keys.
 */
export function getBibtexCompletions(text: string, position: BibtexLspPosition): BibtexLspCompletionItem[] {
  const db = text.trim() ? parseBibtexSource(text) : { entries: [], strings: [], preambles: [], parseErrors: [] };
  const macros = buildMacroTable(db);
  const lineStarts = buildLineStarts(text);
  const offset = positionToOffset(lineStarts, text, position);
  const beforeCursor = text.slice(Math.max(0, offset - 32), offset);

  const items: BibtexLspCompletionItem[] = [];

  if (/@[A-Za-z0-9_-]*$/.test(beforeCursor)) {
    for (const et of BIBTEX_ENTRY_TYPES) {
      items.push({
        label: et.type,
        kind: 7,
        detail: `${et.detail} (requires: ${et.required})`,
        insertText:
          et.type === "string"
            ? `string{ key = "value" }`
            : et.type === "preamble"
              ? `preamble{ "" }`
              : `${et.type}{key,\n  author = {},\n  title = {},\n  year = {}\n}`,
      });
    }
    return items;
  }

  for (const field of BIBTEX_COMMON_FIELDS) {
    items.push({
      label: field.name,
      kind: 10,
      detail: field.detail,
      insertText: `${field.name} = {}`,
    });
  }

  for (const [mName, mVal] of Object.entries(BUILTIN_BIBTEX_MACROS)) {
    items.push({
      label: mName,
      kind: 21,
      detail: `Built-in month macro (${mVal})`,
      insertText: mName,
    });
  }

  for (const s of db.strings) {
    items.push({
      label: s.name,
      kind: 21,
      detail: `@string macro -> ${resolveFieldValue(s.parts, macros)}`,
      insertText: s.name,
    });
  }

  for (const entry of db.entries) {
    if (entry.key) {
      items.push({
        label: entry.key,
        kind: 6,
        detail: `Citation key (@${entry.entryType})`,
        insertText: entry.key,
      });
    }
  }

  return items;
}

/**
 * Resolves Go-to-Definition for BibTeX `@string` macros and `crossref` citation keys.
 */
export function getBibtexDefinition(
  text: string,
  position: BibtexLspPosition,
  uri = "file:///references.bib",
): BibtexLspLocation | null {
  if (!text.trim()) return null;
  const db = parseBibtexSource(text);
  const lineStarts = buildLineStarts(text);
  const offset = positionToOffset(lineStarts, text, position);

  for (const entry of db.entries) {
    for (const field of entry.fields) {
      if (offset < field.startOffset || offset > field.endOffset) continue;
      const macroPart = field.parts.find((p) => p.kind === "macro" && offset >= p.startOffset && offset <= p.endOffset);
      if (macroPart) {
        const decl = findMacroDecl(db.strings, macroPart.text);
        if (decl) {
          return {
            uri,
            range: spanToRange(lineStarts, text.length, decl.startOffset, decl.endOffset),
          };
        }
      }
      if (field.normalizedName === "crossref") {
        const keyTarget = field.parts
          .map((p) => p.text)
          .join("")
          .trim();
        const targetEntry = db.entries.find((e) => e.key === keyTarget);
        if (targetEntry) {
          return {
            uri,
            range: spanToRange(lineStarts, text.length, targetEntry.keyStartOffset, targetEntry.keyEndOffset),
          };
        }
      }
    }
  }

  const token = extractTokenAtOffset(text, offset);
  if (!token) return null;

  const macroDecl = findMacroDecl(db.strings, token);
  if (macroDecl) {
    return {
      uri,
      range: spanToRange(lineStarts, text.length, macroDecl.startOffset, macroDecl.endOffset),
    };
  }

  const entryMatch = db.entries.find((e) => e.key === token);
  if (entryMatch) {
    return {
      uri,
      range: spanToRange(lineStarts, text.length, entryMatch.keyStartOffset, entryMatch.keyEndOffset),
    };
  }

  return null;
}
