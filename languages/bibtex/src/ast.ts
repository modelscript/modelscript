// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * CST traversal helpers and BibTeX/BibLaTeX AST model (`@modelscript/bibtex`).
 */

export interface GenericSyntaxNode {
  type: string;
  text?: string | undefined;
  startIndex?: number | undefined;
  endIndex?: number | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
  isError?: boolean | undefined;
  hasError?: boolean | (() => boolean) | undefined;
  children?: GenericSyntaxNode[] | undefined;
  childCount?: number | undefined;
  child?: ((index: number) => GenericSyntaxNode | null) | undefined;
}

export interface BibtexValuePart {
  readonly kind: "braced" | "quoted" | "number" | "macro";
  readonly raw: string;
  readonly text: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface BibtexField {
  readonly name: string;
  readonly normalizedName: string;
  readonly parts: readonly BibtexValuePart[];
  readonly startOffset: number;
  readonly endOffset: number;
  readonly nameStartOffset: number;
  readonly nameEndOffset: number;
  readonly valueStartOffset: number;
  readonly valueEndOffset: number;
}

export interface BibtexEntry {
  readonly entryType: string;
  readonly normalizedType: string;
  readonly key: string;
  readonly fields: readonly BibtexField[];
  readonly startOffset: number;
  readonly endOffset: number;
  readonly keyStartOffset: number;
  readonly keyEndOffset: number;
}

export interface BibtexStringMacro {
  readonly name: string;
  readonly normalizedName: string;
  readonly parts: readonly BibtexValuePart[];
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface BibtexPreamble {
  readonly parts: readonly BibtexValuePart[];
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface BibtexDatabase {
  readonly entries: readonly BibtexEntry[];
  readonly strings: readonly BibtexStringMacro[];
  readonly preambles: readonly BibtexPreamble[];
  readonly parseErrors: ReadonlyArray<{ message: string; startOffset: number; endOffset: number }>;
}

export const BUILTIN_BIBTEX_MACROS: Readonly<Record<string, string>> = {
  jan: "January",
  feb: "February",
  mar: "March",
  apr: "April",
  may: "May",
  jun: "June",
  jul: "July",
  aug: "August",
  sep: "September",
  oct: "October",
  nov: "November",
  dec: "December",
};

export function getChildren(node: GenericSyntaxNode): GenericSyntaxNode[] {
  if (Array.isArray(node.children)) return node.children;
  if (typeof node.childCount === "number" && typeof node.child === "function") {
    const out: GenericSyntaxNode[] = [];
    for (let i = 0; i < node.childCount; i++) {
      const c = node.child(i);
      if (c) out.push(c);
    }
    return out;
  }
  return [];
}

export function spanOf(node: GenericSyntaxNode): { startOffset: number; endOffset: number } {
  return {
    startOffset: node.startOffset ?? node.startIndex ?? 0,
    endOffset: node.endOffset ?? node.endIndex ?? 0,
  };
}

export function getText(node: GenericSyntaxNode, sourceText?: string): string {
  if (node.text !== undefined) return node.text;
  const { startOffset, endOffset } = spanOf(node);
  if (sourceText !== undefined && endOffset >= startOffset) {
    return sourceText.slice(startOffset, endOffset);
  }
  return getChildren(node)
    .map((c) => getText(c, sourceText))
    .join(" ");
}

function normalizeBracedText(inner: string): string {
  return inner.replace(/\s+/g, " ").trim();
}

function unescapeQuotedText(raw: string): string {
  const inner = raw.length >= 2 ? raw.slice(1, -1) : raw;
  return inner.replace(/\\(["\\])/g, "$1");
}

function extractValuePartsFromNode(valueNode: GenericSyntaxNode, sourceText?: string): BibtexValuePart[] {
  const parts: BibtexValuePart[] = [];
  const walk = (n: GenericSyntaxNode): void => {
    if (n.type === "ValueAtom") {
      const ch = getChildren(n)[0];
      if (!ch) return;
      const sp = spanOf(ch);
      const raw = getText(ch, sourceText);
      if (ch.type === "BracedValue") {
        const inner = raw.length >= 2 ? raw.slice(1, -1) : raw;
        parts.push({
          kind: "braced",
          raw,
          text: normalizeBracedText(inner),
          ...sp,
        });
      } else if (ch.type === "QuotedString") {
        parts.push({
          kind: "quoted",
          raw,
          text: unescapeQuotedText(raw),
          ...sp,
        });
      } else if (ch.type === "Number") {
        parts.push({
          kind: "number",
          raw,
          text: raw.trim(),
          ...sp,
        });
      } else {
        parts.push({
          kind: "macro",
          raw: raw.trim(),
          text: raw.trim(),
          ...sp,
        });
      }
      return;
    }
    for (const c of getChildren(n)) walk(c);
  };
  walk(valueNode);
  return parts;
}

function findFirstByType(node: GenericSyntaxNode, typeName: string): GenericSyntaxNode | null {
  if (node.type === typeName) return node;
  for (const c of getChildren(node)) {
    const found = findFirstByType(c, typeName);
    if (found) return found;
  }
  return null;
}

function collectAllByType(node: GenericSyntaxNode, typeName: string, stopAt?: Set<string>): GenericSyntaxNode[] {
  const out: GenericSyntaxNode[] = [];
  const walk = (n: GenericSyntaxNode, isRoot: boolean): void => {
    if (!isRoot && stopAt?.has(n.type)) return;
    if (n.type === typeName) {
      out.push(n);
      return;
    }
    for (const c of getChildren(n)) walk(c, false);
  };
  walk(node, true);
  return out;
}

function cstFieldToBibtexField(fieldNode: GenericSyntaxNode, sourceText?: string): BibtexField | null {
  const nameNode = findFirstByType(fieldNode, "FieldName");
  const valueNode = findFirstByType(fieldNode, "Value");
  if (!nameNode || !valueNode) return null;
  const fieldName = getText(nameNode, sourceText).trim();
  const fieldSpan = spanOf(fieldNode);
  const nameSpan = spanOf(nameNode);
  const valSpan = spanOf(valueNode);
  return {
    name: fieldName,
    normalizedName: fieldName.toLowerCase(),
    parts: extractValuePartsFromNode(valueNode, sourceText),
    startOffset: fieldSpan.startOffset,
    endOffset: fieldSpan.endOffset,
    nameStartOffset: nameSpan.startOffset,
    nameEndOffset: nameSpan.endOffset,
    valueStartOffset: valSpan.startOffset,
    valueEndOffset: valSpan.endOffset,
  };
}

/**
 * Lowers a parsed `@modelscript/bibtex` WASM GLR CST into a structured `BibtexDatabase`.
 */
export function cstToBibtexDatabase(rootNode: GenericSyntaxNode, sourceText?: string): BibtexDatabase {
  const entries: BibtexEntry[] = [];
  const strings: BibtexStringMacro[] = [];
  const preambles: BibtexPreamble[] = [];
  const parseErrors: Array<{ message: string; startOffset: number; endOffset: number }> = [];

  const walk = (n: GenericSyntaxNode): void => {
    if (n.type === "ERROR" || n.isError) {
      const sp = spanOf(n);
      parseErrors.push({
        message: `BibTeX syntax error near '${getText(n, sourceText).slice(0, 32)}'.`,
        ...sp,
      });
    }
    if (n.type === "StringEntry") {
      const fieldNode = findFirstByType(n, "Field");
      if (fieldNode) {
        const parsed = cstFieldToBibtexField(fieldNode, sourceText);
        if (parsed) {
          const sp = spanOf(n);
          strings.push({
            name: parsed.name,
            normalizedName: parsed.normalizedName,
            parts: parsed.parts,
            ...sp,
          });
        }
      }
      return;
    }
    if (n.type === "PreambleEntry") {
      const valNode = findFirstByType(n, "Value");
      if (valNode) {
        preambles.push({
          parts: extractValuePartsFromNode(valNode, sourceText),
          ...spanOf(n),
        });
      }
      return;
    }
    if (n.type === "CommentEntry") {
      return;
    }
    if (n.type === "BibEntry") {
      const ch = getChildren(n);
      const typeNode = ch.find((c) => c.type === "Identifier");
      const keyNode = findFirstByType(n, "CitationKey");
      const entryType = typeNode ? getText(typeNode, sourceText).trim() : "misc";
      const key = keyNode ? getText(keyNode, sourceText).trim() : "";
      const keySpan = keyNode ? spanOf(keyNode) : spanOf(n);
      const fieldNodes = collectAllByType(n, "Field", new Set(["BracedValue"]));
      const fields: BibtexField[] = [];
      for (const fn of fieldNodes) {
        const f = cstFieldToBibtexField(fn, sourceText);
        if (f) fields.push(f);
      }
      const sp = spanOf(n);
      entries.push({
        entryType,
        normalizedType: entryType.toLowerCase(),
        key,
        fields,
        startOffset: sp.startOffset,
        endOffset: sp.endOffset,
        keyStartOffset: keySpan.startOffset,
        keyEndOffset: keySpan.endOffset,
      });
      return;
    }
    for (const c of getChildren(n)) walk(c);
  };
  walk(rootNode);

  return { entries, strings, preambles, parseErrors };
}

/**
 * Pure-TS lossless BibTeX/BibLaTeX parser with exact character offsets.
 */
export function parseBibtexSource(source: string): BibtexDatabase {
  const entries: BibtexEntry[] = [];
  const strings: BibtexStringMacro[] = [];
  const preambles: BibtexPreamble[] = [];
  const parseErrors: Array<{ message: string; startOffset: number; endOffset: number }> = [];

  const len = source.length;
  let i = 0;

  const skipWsAndComments = (): void => {
    while (i < len) {
      const ch = source[i] ?? "";
      if (/\s/.test(ch)) {
        i++;
        continue;
      }
      if (ch === "%") {
        while (i < len && source[i] !== "\n") i++;
        continue;
      }
      break;
    }
  };

  const readBraced = (): { raw: string; text: string; startOffset: number; endOffset: number } | null => {
    if (source[i] !== "{") return null;
    const start = i;
    i++;
    let depth = 1;
    while (i < len && depth > 0) {
      const ch = source[i];
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "{") depth++;
      else if (ch === "}") depth--;
      i++;
    }
    if (depth !== 0) {
      parseErrors.push({
        message: "Unterminated '{' braced BibTeX value.",
        startOffset: start,
        endOffset: len,
      });
      const raw = source.slice(start, len);
      return { raw, text: normalizeBracedText(raw.slice(1)), startOffset: start, endOffset: len };
    }
    const raw = source.slice(start, i);
    return { raw, text: normalizeBracedText(raw.slice(1, -1)), startOffset: start, endOffset: i };
  };

  const readQuoted = (): { raw: string; text: string; startOffset: number; endOffset: number } | null => {
    if (source[i] !== '"') return null;
    const start = i;
    i++;
    let braceDepth = 0;
    while (i < len) {
      const ch = source[i];
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "{") braceDepth++;
      else if (ch === "}" && braceDepth > 0) braceDepth--;
      else if (ch === '"' && braceDepth === 0) {
        i++;
        const raw = source.slice(start, i);
        return { raw, text: unescapeQuotedText(raw), startOffset: start, endOffset: i };
      }
      i++;
    }
    parseErrors.push({
      message: "Unterminated quoted BibTeX string.",
      startOffset: start,
      endOffset: len,
    });
    const raw = source.slice(start, len);
    return { raw, text: raw.slice(1), startOffset: start, endOffset: len };
  };

  const readValue = (closeDelim: string): BibtexValuePart[] => {
    const parts: BibtexValuePart[] = [];
    while (i < len) {
      skipWsAndComments();
      const ch = source[i];
      if (!ch || ch === "," || ch === closeDelim) break;
      if (ch === "{") {
        const b = readBraced();
        if (b) parts.push({ kind: "braced", ...b });
      } else if (ch === '"') {
        const q = readQuoted();
        if (q) parts.push({ kind: "quoted", ...q });
      } else if (/\d/.test(ch)) {
        const start = i;
        while (i < len && /\d/.test(source[i] ?? "")) i++;
        const raw = source.slice(start, i);
        parts.push({ kind: "number", raw, text: raw, startOffset: start, endOffset: i });
      } else if (/[a-zA-Z_]/.test(ch)) {
        const start = i;
        while (i < len && /[a-zA-Z0-9_.:+\-/]/.test(source[i] ?? "")) i++;
        const raw = source.slice(start, i);
        parts.push({ kind: "macro", raw, text: raw, startOffset: start, endOffset: i });
      } else {
        parseErrors.push({
          message: `Unexpected character '${ch}' in BibTeX value.`,
          startOffset: i,
          endOffset: i + 1,
        });
        i++;
        break;
      }
      skipWsAndComments();
      if (source[i] === "#") {
        i++;
        continue;
      }
      break;
    }
    return parts;
  };

  const readField = (closeDelim: string): BibtexField | null => {
    skipWsAndComments();
    if (i >= len || source[i] === closeDelim) return null;
    const nameStart = i;
    while (i < len && /[a-zA-Z0-9_.:+\-/]/.test(source[i] ?? "")) i++;
    const nameEnd = i;
    const name = source.slice(nameStart, nameEnd);
    if (!name) return null;
    skipWsAndComments();
    if (source[i] !== "=") {
      parseErrors.push({
        message: `Expected '=' after BibTeX field '${name}'.`,
        startOffset: nameStart,
        endOffset: Math.min(len, i + 1),
      });
      return null;
    }
    i++;
    skipWsAndComments();
    const valStart = i;
    const parts = readValue(closeDelim);
    const valEnd = parts.length > 0 ? parts[parts.length - 1]!.endOffset : i;
    return {
      name,
      normalizedName: name.toLowerCase(),
      parts,
      startOffset: nameStart,
      endOffset: valEnd,
      nameStartOffset: nameStart,
      nameEndOffset: nameEnd,
      valueStartOffset: valStart,
      valueEndOffset: valEnd,
    };
  };

  while (i < len) {
    skipWsAndComments();
    if (i >= len) break;
    if (source[i] !== "@") {
      i++;
      continue;
    }
    const entryStart = i;
    i++; // consume '@'
    skipWsAndComments();
    const typeStart = i;
    while (i < len && /[a-zA-Z0-9_-]/.test(source[i] ?? "")) i++;
    const entryType = source.slice(typeStart, i);
    const normalizedType = entryType.toLowerCase();
    skipWsAndComments();

    const openDelim = source[i];
    if (openDelim !== "{" && openDelim !== "(") {
      parseErrors.push({
        message: `Expected '{' or '(' after '@${entryType}'.`,
        startOffset: entryStart,
        endOffset: Math.min(len, i + 1),
      });
      continue;
    }
    const closeDelim = openDelim === "{" ? "}" : ")";

    if (normalizedType === "comment") {
      if (openDelim === "{") {
        readBraced();
      } else {
        i++;
        let depth = 1;
        while (i < len && depth > 0) {
          if (source[i] === "(") depth++;
          else if (source[i] === ")") depth--;
          i++;
        }
      }
      continue;
    }

    i++; // consume '{' or '('

    if (normalizedType === "string") {
      const f = readField(closeDelim);
      skipWsAndComments();
      if (source[i] === ",") {
        i++;
        skipWsAndComments();
      }
      if (source[i] === closeDelim) i++;
      if (f) {
        strings.push({
          name: f.name,
          normalizedName: f.normalizedName,
          parts: f.parts,
          startOffset: entryStart,
          endOffset: i,
        });
      }
      continue;
    }

    if (normalizedType === "preamble") {
      const parts = readValue(closeDelim);
      skipWsAndComments();
      if (source[i] === closeDelim) i++;
      preambles.push({
        parts,
        startOffset: entryStart,
        endOffset: i,
      });
      continue;
    }

    // Standard bibliographic entry
    skipWsAndComments();
    const keyStart = i;
    while (i < len && !/[\s,})]/.test(source[i] ?? "")) i++;
    const keyEnd = i;
    const key = source.slice(keyStart, keyEnd);

    const fields: BibtexField[] = [];
    skipWsAndComments();
    while (i < len && source[i] !== closeDelim) {
      if (source[i] === ",") {
        i++;
        skipWsAndComments();
        if (source[i] === closeDelim) break;
        const f = readField(closeDelim);
        if (f) {
          fields.push(f);
        } else {
          while (i < len && source[i] !== "," && source[i] !== closeDelim) i++;
        }
        skipWsAndComments();
      } else {
        parseErrors.push({
          message: `Expected ',' or '${closeDelim}' in @${entryType} entry '${key}'.`,
          startOffset: i,
          endOffset: Math.min(len, i + 1),
        });
        while (i < len && source[i] !== "," && source[i] !== closeDelim) i++;
      }
    }
    if (source[i] === closeDelim) {
      i++;
    } else {
      parseErrors.push({
        message: `Unclosed @${entryType} entry '${key}'.`,
        startOffset: entryStart,
        endOffset: len,
      });
    }

    entries.push({
      entryType,
      normalizedType,
      key,
      fields,
      startOffset: entryStart,
      endOffset: i,
      keyStartOffset: keyStart,
      keyEndOffset: keyEnd,
    });
  }

  return { entries, strings, preambles, parseErrors };
}

/**
 * Resolves a field's `BibtexValuePart[]` into a single string using defined `@string` macros.
 */
export function resolveFieldValue(parts: readonly BibtexValuePart[], macros: ReadonlyMap<string, string>): string {
  return parts
    .map((p) => {
      if (p.kind === "macro") {
        return macros.get(p.text.toLowerCase()) ?? p.text;
      }
      return p.text;
    })
    .join("");
}

/**
 * Builds the macro lookup table initialized with BibTeX built-in month names plus `@string` definitions.
 */
export function buildMacroTable(db: BibtexDatabase): Map<string, string> {
  const table = new Map<string, string>(Object.entries(BUILTIN_BIBTEX_MACROS));
  for (const s of db.strings) {
    table.set(s.normalizedName, resolveFieldValue(s.parts, table));
  }
  return table;
}
