// SPDX-License-Identifier: AGPL-3.0-or-later

import { BUILTIN_OWL2_PREFIXES, expandOwl2Iri } from "./cst-lowering.js";
import { detectOwl2Format } from "./parser/index.js";
import { reasonOwl2Ontology, type Owl2ReasoningResult } from "./reasoner/tableau.js";

// ── LSP Protocol-Compatible Structural Types ─────────────────────────────────

export interface Owl2Position {
  line: number;
  character: number;
}

export interface Owl2Range {
  start: Owl2Position;
  end: Owl2Position;
}

export interface Owl2TextEdit {
  range: Owl2Range;
  newText: string;
}

export interface Owl2Location {
  uri: string;
  range: Owl2Range;
}

export interface Owl2WorkspaceEdit {
  changes: Record<string, Owl2TextEdit[]>;
}

export interface Owl2CodeAction {
  title: string;
  kind: string;
  diagnostics?: unknown[];
  isPreferred?: boolean;
  edit: Owl2WorkspaceEdit;
}

export interface Owl2FoldingRange {
  startLine: number;
  endLine: number;
  kind?: "comment" | "imports" | "region";
}

export interface Owl2DiagnosticLike {
  code?: string | number | undefined;
  message?: string | undefined;
  range?: Owl2Range | undefined;
  data?: unknown;
}

export interface Owl2InlayHint {
  position: Owl2Position;
  label: string;
  kind?: 1 | 2 | undefined;
  paddingLeft?: boolean | undefined;
  paddingRight?: boolean | undefined;
  tooltip?: string | undefined;
}

// ── Position / Line Utilities ────────────────────────────────────────────────

function buildLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      starts.push(i + 1);
    }
  }
  return starts;
}

function offsetToPosition(lineStarts: number[], offset: number): Owl2Position {
  const clamped = Math.max(0, offset);
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid]! <= clamped) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return { line: lo, character: clamped - lineStarts[lo]! };
}

function positionToOffset(lineStarts: number[], textLength: number, pos: Owl2Position): number {
  const line = Math.max(0, Math.min(pos.line, lineStarts.length - 1));
  return Math.min(textLength, lineStarts[line]! + Math.max(0, pos.character));
}

// ── Functional-Style Syntax Lexer ────────────────────────────────────────────

interface FssToken {
  kind: "lparen" | "rparen" | "eq" | "fullIri" | "prefixedIri" | "literal" | "word" | "comment";
  text: string;
  start: number;
  end: number;
}

function isFssDelimiter(ch: string): boolean {
  return ch === "(" || ch === ")" || ch === "=" || ch === '"' || ch === "<" || ch === "#" || /\s/.test(ch);
}

function lexOwl2Functional(source: string): FssToken[] {
  const tokens: FssToken[] = [];
  let i = 0;
  const n = source.length;

  while (i < n) {
    const ch = source[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "#" || (ch === "/" && source[i + 1] === "/")) {
      const start = i;
      while (i < n && source[i] !== "\n" && source[i] !== "\r") i++;
      tokens.push({ kind: "comment", text: source.slice(start, i), start, end: i });
      continue;
    }
    if (ch === "(") {
      tokens.push({ kind: "lparen", text: "(", start: i, end: i + 1 });
      i++;
      continue;
    }
    if (ch === ")") {
      tokens.push({ kind: "rparen", text: ")", start: i, end: i + 1 });
      i++;
      continue;
    }
    if (ch === "=") {
      tokens.push({ kind: "eq", text: "=", start: i, end: i + 1 });
      i++;
      continue;
    }
    if (ch === "<") {
      const start = i;
      i++;
      while (i < n && source[i] !== ">" && source[i] !== "\n" && source[i] !== "\r") i++;
      if (i < n && source[i] === ">") i++;
      tokens.push({ kind: "fullIri", text: source.slice(start, i), start, end: i });
      continue;
    }
    if (ch === '"') {
      const start = i;
      i++;
      while (i < n && source[i] !== '"') {
        if (source[i] === "\\" && i + 1 < n) i += 2;
        else i++;
      }
      if (i < n && source[i] === '"') i++;
      // Optional ^^datatype or @lang suffix
      if (source[i] === "^" && source[i + 1] === "^") {
        i += 2;
        if (source[i] === "<") {
          while (i < n && source[i] !== ">" && source[i] !== "\n") i++;
          if (i < n && source[i] === ">") i++;
        } else {
          while (i < n && !isFssDelimiter(source[i]!)) i++;
        }
      } else if (source[i] === "@") {
        i++;
        while (i < n && !isFssDelimiter(source[i]!)) i++;
      }
      tokens.push({ kind: "literal", text: source.slice(start, i), start, end: i });
      continue;
    }

    const start = i;
    while (i < n && !isFssDelimiter(source[i]!)) i++;
    const text = source.slice(start, i);
    const kind = text.includes(":") ? "prefixedIri" : "word";
    tokens.push({ kind, text, start, end: i });
  }

  return tokens;
}

function isNonFssUri(uri?: string): boolean {
  if (!uri) return false;
  const lower = uri.toLowerCase();
  return lower.endsWith(".ttl") || lower.endsWith(".owx") || lower.endsWith(".rdf");
}

function extractPrefixMapFromTokens(tokens: readonly FssToken[]): Map<string, string> {
  const prefixes = new Map<string, string>(BUILTIN_OWL2_PREFIXES);
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok.kind === "word" && tok.text === "Prefix" && tokens[i + 1]?.kind === "lparen") {
      // Prefix( name := <iri> ) or Prefix( : = <iri> )
      let j = i + 2;
      let prefixKey = "";
      let targetIri = "";
      while (j < tokens.length && tokens[j]!.kind !== "rparen") {
        const cur = tokens[j]!;
        if (cur.kind === "prefixedIri") {
          prefixKey = cur.text.endsWith(":") ? cur.text : `${cur.text}:`;
        } else if (cur.kind === "word" && !prefixKey) {
          prefixKey = `${cur.text}:`;
        } else if (cur.kind === "fullIri") {
          targetIri = cur.text.startsWith("<") && cur.text.endsWith(">") ? cur.text.slice(1, -1) : cur.text;
        }
        j++;
      }
      if (prefixKey && targetIri) {
        prefixes.set(prefixKey, targetIri);
      }
      i = j;
    }
  }
  return prefixes;
}

// ── 1. Functional-Style Syntax Formatter ─────────────────────────────────────

type FssAstItem =
  | { type: "atom"; text: string }
  | { type: "comment"; text: string }
  | { type: "prefix"; prefixName: string; iri: string }
  | { type: "call"; head: string; args: FssAstItem[] }
  | { type: "group"; items: FssAstItem[] };

function parseFssAst(tokens: readonly FssToken[]): FssAstItem[] {
  let pos = 0;

  function parseOne(): FssAstItem {
    const tok = tokens[pos]!;
    if (tok.kind === "comment") {
      pos++;
      return { type: "comment", text: tok.text };
    }
    if (tok.kind === "word" && tok.text === "Prefix" && tokens[pos + 1]?.kind === "lparen") {
      pos += 2; // consume Prefix and (
      let prefixName = ":";
      let iri = "";
      while (pos < tokens.length && tokens[pos]!.kind !== "rparen") {
        const cur = tokens[pos]!;
        if (cur.kind === "prefixedIri") {
          prefixName = cur.text.endsWith(":") ? cur.text : `${cur.text}:`;
        } else if (cur.kind === "word" && prefixName === ":") {
          prefixName = `${cur.text}:`;
        } else if (cur.kind === "fullIri") {
          iri = cur.text;
        }
        pos++;
      }
      if (pos < tokens.length && tokens[pos]!.kind === "rparen") pos++;
      return { type: "prefix", prefixName, iri };
    }
    if (tok.kind === "word" && tokens[pos + 1]?.kind === "lparen") {
      const head = tok.text;
      pos += 2;
      const args: FssAstItem[] = [];
      while (pos < tokens.length && tokens[pos]!.kind !== "rparen") {
        if (tokens[pos]!.kind === "eq") {
          pos++;
          continue;
        }
        args.push(parseOne());
      }
      if (pos < tokens.length && tokens[pos]!.kind === "rparen") pos++;
      return { type: "call", head, args };
    }
    if (tok.kind === "lparen") {
      pos++;
      const items: FssAstItem[] = [];
      while (pos < tokens.length && tokens[pos]!.kind !== "rparen") {
        if (tokens[pos]!.kind === "eq") {
          pos++;
          continue;
        }
        items.push(parseOne());
      }
      if (pos < tokens.length && tokens[pos]!.kind === "rparen") pos++;
      return { type: "group", items };
    }
    pos++;
    return { type: "atom", text: tok.text };
  }

  const root: FssAstItem[] = [];
  while (pos < tokens.length) {
    if (tokens[pos]!.kind === "rparen" || tokens[pos]!.kind === "eq") {
      pos++;
      continue;
    }
    root.push(parseOne());
  }
  return root;
}

function hasComments(item: FssAstItem): boolean {
  if (item.type === "comment") return true;
  if (item.type === "call") return item.args.some(hasComments);
  if (item.type === "group") return item.items.some(hasComments);
  return false;
}

function renderInline(item: FssAstItem): string {
  switch (item.type) {
    case "atom":
      return item.text;
    case "comment":
      return item.text;
    case "prefix":
      return `Prefix(${item.prefixName}=${item.iri})`;
    case "group":
      return `(${item.items.map(renderInline).join(" ")})`;
    case "call":
      return `${item.head}(${item.args.map(renderInline).join(" ")})`;
  }
}

const MAX_INLINE_WIDTH = 96;

function formatItem(item: FssAstItem, indentLevel: number): string {
  const indent = "  ".repeat(indentLevel);

  if (item.type === "comment") {
    return `${indent}${item.text}`;
  }
  if (item.type === "prefix") {
    return `${indent}Prefix(${item.prefixName}=${item.iri})`;
  }
  if (item.type === "atom") {
    return `${indent}${item.text}`;
  }
  if (item.type === "group") {
    if (!hasComments(item)) {
      const inline = renderInline(item);
      if (indent.length + inline.length <= MAX_INLINE_WIDTH) {
        return `${indent}${inline}`;
      }
    }
    const lines = item.items.map((sub) => formatItem(sub, indentLevel + 1));
    return `${indent}(\n${lines.join("\n")}\n${indent})`;
  }

  // Ontology(...) is always formatted multi-line with its IRI(s) on the header line
  if (item.head === "Ontology") {
    const headerIris: string[] = [];
    let idx = 0;
    while (idx < item.args.length && item.args[idx]!.type === "atom") {
      headerIris.push((item.args[idx] as { type: "atom"; text: string }).text);
      idx++;
    }
    const headerSuffix = headerIris.length > 0 ? headerIris.join(" ") : "";
    const bodyItems = item.args.slice(idx);
    if (bodyItems.length === 0) {
      return `${indent}Ontology(${headerSuffix})`;
    }
    const bodyLines = bodyItems.map((sub) => formatItem(sub, indentLevel + 1));
    return `${indent}Ontology(${headerSuffix}\n${bodyLines.join("\n")}\n${indent})`;
  }

  if (!hasComments(item)) {
    const inline = renderInline(item);
    if (indent.length + inline.length <= MAX_INLINE_WIDTH) {
      return `${indent}${inline}`;
    }
  }

  const lines = item.args.map((arg) => formatItem(arg, indentLevel + 1));
  if (lines.length === 0) {
    return `${indent}${item.head}()`;
  }
  return `${indent}${item.head}(\n${lines.join("\n")}\n${indent})`;
}

/**
 * Formats an OWL 2 Functional-Style Syntax document (`.ofn`, `.owl`, `.fss`) with
 * clean 2-space indentation. Returns `content` unchanged for `.ttl`, `.owx`, and `.rdf`
 * documents or non-FSS serializations.
 */
export function formatOwl2Document(content: string, uri?: string): string {
  if (!content) return content;
  if (isNonFssUri(uri)) return content;
  if (detectOwl2Format(content, uri) !== "ofn") return content;

  const tokens = lexOwl2Functional(content);
  if (tokens.length === 0) return content;

  // Guard against severely unbalanced parentheses to avoid losing user text
  let depth = 0;
  for (const t of tokens) {
    if (t.kind === "lparen") depth++;
    else if (t.kind === "rparen") {
      depth--;
      if (depth < 0) return content;
    }
  }
  if (depth !== 0) return content;

  const items = parseFssAst(tokens);
  if (items.length === 0) return content;

  const outputBlocks: string[] = [];
  let prevType: FssAstItem["type"] | null = null;

  for (const item of items) {
    const formatted = formatItem(item, 0);
    if (prevType === "prefix" && item.type !== "prefix" && outputBlocks.length > 0) {
      outputBlocks.push("");
    }
    outputBlocks.push(formatted);
    prevType = item.type;
  }

  return `${outputBlocks.join("\n")}\n`;
}

// ── 2. Quick-Fix Code Actions (O2001 Undeclared Entity) ──────────────────────

type Owl2DeclRole = "Class" | "ObjectProperty" | "DataProperty" | "NamedIndividual";

const UNDECLARED_ENTITY_MSG_RE =
  /Entity\s+'([^']+)'\s+is\s+used\s+as\s+a\s+(Class|ObjectProperty|DataProperty|NamedIndividual|Individual)\b/;

function formatIriForDeclaration(iri: string): string {
  const trimmed = iri.trim();
  if (trimmed.startsWith("<") && trimmed.endsWith(">")) return trimmed;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) || trimmed.startsWith("urn:")) {
    return `<${trimmed}>`;
  }
  return trimmed;
}

function findDeclarationInsertionEdit(content: string, lineStarts: number[], declLine: string): Owl2TextEdit {
  const tokens = lexOwl2Functional(content);
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok.kind === "word" && tok.text === "Ontology" && tokens[i + 1]?.kind === "lparen") {
      // Skip ontology IRI and optional version IRI immediately following `Ontology(`
      let j = i + 2;
      while (j < tokens.length && (tokens[j]!.kind === "fullIri" || tokens[j]!.kind === "prefixedIri")) {
        j++;
      }
      // Also skip Import(...) statements so declarations appear after imports
      while (
        j < tokens.length &&
        tokens[j]!.kind === "word" &&
        tokens[j]!.text === "Import" &&
        tokens[j + 1]?.kind === "lparen"
      ) {
        let d = 0;
        j++;
        while (j < tokens.length) {
          if (tokens[j]!.kind === "lparen") d++;
          else if (tokens[j]!.kind === "rparen") {
            d--;
            if (d === 0) {
              j++;
              break;
            }
          }
          j++;
        }
      }

      const prevEnd = j > i + 2 ? tokens[j - 1]!.end : tokens[i + 1]!.end;
      const nextNewline = content.indexOf("\n", prevEnd);
      const nextTokStart = j < tokens.length ? tokens[j]!.start : content.length;

      if (nextNewline !== -1 && nextNewline < nextTokStart) {
        const insertOffset = nextNewline + 1;
        const pos = offsetToPosition(lineStarts, insertOffset);
        return {
          range: { start: pos, end: pos },
          newText: `  ${declLine}\n`,
        };
      }

      // Single-line Ontology(...) — insert newline + indented declaration before first axiom
      const pos = offsetToPosition(lineStarts, prevEnd);
      return {
        range: { start: pos, end: pos },
        newText: `\n  ${declLine}\n`,
      };
    }
  }

  // No Ontology(...) wrapper found — prepend at top of document
  const zero: Owl2Position = { line: 0, character: 0 };
  return {
    range: { start: zero, end: zero },
    newText: `${declLine}\n`,
  };
}

/**
 * Generates 1-click LSP quick-fix code actions for OWL 2 diagnostics.
 * Currently handles `O2001` (undeclared entity), inserting
 * `  Declaration(Class|ObjectProperty|DataProperty|NamedIndividual(:Name))` inside `Ontology(...)`.
 */
export function getOwl2CodeActions(content: string, diagnostics: Owl2DiagnosticLike[], uri?: string): Owl2CodeAction[] {
  if (!content || !Array.isArray(diagnostics) || diagnostics.length === 0) return [];
  if (isNonFssUri(uri)) return [];

  const docUri = uri ?? "";
  const lineStarts = buildLineStarts(content);
  const actions: Owl2CodeAction[] = [];
  const seen = new Set<string>();

  for (const diag of diagnostics) {
    if (!diag) continue;
    const codeStr = diag.code !== undefined ? String(diag.code) : "";
    const msg = typeof diag.message === "string" ? diag.message : "";
    const isO2001 =
      codeStr === "O2001" ||
      codeStr === "2001" ||
      codeStr === "undeclared-entity" ||
      UNDECLARED_ENTITY_MSG_RE.test(msg);

    if (!isO2001) continue;

    let entityIri = "";
    let role: Owl2DeclRole = "Class";

    const match = msg.match(UNDECLARED_ENTITY_MSG_RE);
    if (match) {
      entityIri = match[1]!;
      role = match[2] === "Individual" ? "NamedIndividual" : (match[2] as Owl2DeclRole);
    } else if (diag.range) {
      const startOff = positionToOffset(lineStarts, content.length, diag.range.start);
      const endOff = positionToOffset(lineStarts, content.length, diag.range.end);
      entityIri = content.slice(startOff, endOff).trim();
    }

    if (!entityIri) continue;

    const entityToken = formatIriForDeclaration(entityIri);
    const dedupKey = `${role}|${entityToken}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    const declLine = `Declaration(${role}(${entityToken}))`;
    const edit = findDeclarationInsertionEdit(content, lineStarts, declLine);

    actions.push({
      title: `Declare ${role} '${entityToken}' (${declLine})`,
      kind: "quickfix",
      diagnostics: [diag],
      isPreferred: true,
      edit: {
        changes: {
          [docUri]: [edit],
        },
      },
    });
  }

  return actions;
}

// ── 3. References & Rename (Whole-IRI / Prefixed Name) ───────────────────────

const BUILTIN_NAMESPACES = new Set<string>(BUILTIN_OWL2_PREFIXES.map(([, ns]) => ns));
const BUILTIN_PREFIX_KEYS = new Set<string>(BUILTIN_OWL2_PREFIXES.map(([p]) => p));

interface IndexedIriOccurrence {
  token: FssToken;
  expandedIri: string;
  inPrefixDecl: boolean;
}

function indexOwl2IriOccurrences(content: string): {
  tokens: FssToken[];
  prefixes: Map<string, string>;
  occurrences: IndexedIriOccurrence[];
} {
  const tokens = lexOwl2Functional(content);
  const prefixes = extractPrefixMapFromTokens(tokens);
  const occurrences: IndexedIriOccurrence[] = [];

  let inPrefixDeclDepth = 0;
  let expectingPrefixLp = false;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok.kind === "word" && tok.text === "Prefix" && tokens[i + 1]?.kind === "lparen") {
      expectingPrefixLp = true;
      continue;
    }
    if (tok.kind === "lparen") {
      if (expectingPrefixLp) {
        inPrefixDeclDepth = 1;
        expectingPrefixLp = false;
      } else if (inPrefixDeclDepth > 0) {
        inPrefixDeclDepth++;
      }
      continue;
    }
    if (tok.kind === "rparen") {
      if (inPrefixDeclDepth > 0) inPrefixDeclDepth--;
      continue;
    }

    if (tok.kind === "fullIri" || tok.kind === "prefixedIri") {
      const expandedIri = expandOwl2Iri(tok.text, prefixes);
      occurrences.push({
        token: tok,
        expandedIri,
        inPrefixDecl: inPrefixDeclDepth > 0,
      });
    }
  }

  return { tokens, prefixes, occurrences };
}

function findTargetIriAtOffset(
  occurrences: readonly IndexedIriOccurrence[],
  offset: number,
): IndexedIriOccurrence | null {
  // Prefer strict containment first, then right-boundary touch
  for (const occ of occurrences) {
    if (occ.inPrefixDecl) continue;
    if (offset >= occ.token.start && offset < occ.token.end) {
      return occ;
    }
  }
  for (const occ of occurrences) {
    if (occ.inPrefixDecl) continue;
    if (offset === occ.token.end) {
      return occ;
    }
  }
  return null;
}

/**
 * Finds all references to the OWL 2 entity IRI or prefixed name at `offset`
 * across a Functional-Style Syntax document (unifying abbreviated and full IRIs
 * that resolve to the same expanded IRI).
 */
export function getOwl2References(content: string, offset: number, uri?: string): Owl2Location[] {
  if (!content || offset < 0 || offset > content.length) return [];
  if (isNonFssUri(uri)) return [];

  const { occurrences } = indexOwl2IriOccurrences(content);
  const target = findTargetIriAtOffset(occurrences, offset);
  if (!target) return [];

  const docUri = uri ?? "";
  const lineStarts = buildLineStarts(content);
  const results: Owl2Location[] = [];

  for (const occ of occurrences) {
    if (occ.inPrefixDecl) continue;
    if (occ.expandedIri === target.expandedIri) {
      results.push({
        uri: docUri,
        range: {
          start: offsetToPosition(lineStarts, occ.token.start),
          end: offsetToPosition(lineStarts, occ.token.end),
        },
      });
    }
  }

  return results;
}

function isBuiltinVocabularyOccurrence(occ: IndexedIriOccurrence): boolean {
  if (occ.token.kind === "prefixedIri") {
    const colonIdx = occ.token.text.indexOf(":");
    if (colonIdx !== -1) {
      const prefixKey = occ.token.text.slice(0, colonIdx + 1);
      if (BUILTIN_PREFIX_KEYS.has(prefixKey)) return true;
    }
  }
  for (const ns of BUILTIN_NAMESPACES) {
    if (occ.expandedIri.startsWith(ns)) return true;
  }
  return false;
}

function computeRenamedToken(originalToken: FssToken, rawNewName: string): string {
  const trimmed = rawNewName.trim();
  // If caller already provided an explicit full IRI or prefixed name, use it verbatim
  if ((trimmed.startsWith("<") && trimmed.endsWith(">")) || trimmed.includes(":")) {
    return trimmed;
  }

  if (originalToken.kind === "prefixedIri") {
    const colonIdx = originalToken.text.indexOf(":");
    const prefixPart = colonIdx !== -1 ? originalToken.text.slice(0, colonIdx + 1) : ":";
    return `${prefixPart}${trimmed}`;
  }

  if (originalToken.kind === "fullIri") {
    const inner =
      originalToken.text.startsWith("<") && originalToken.text.endsWith(">")
        ? originalToken.text.slice(1, -1)
        : originalToken.text;
    const hashIdx = inner.lastIndexOf("#");
    const slashIdx = inner.lastIndexOf("/");
    const sepIdx = Math.max(hashIdx, slashIdx);
    if (sepIdx !== -1) {
      return `<${inner.slice(0, sepIdx + 1)}${trimmed}>`;
    }
    return `<${trimmed}>`;
  }

  return trimmed;
}

/**
 * Computes LSP workspace rename edits for the OWL 2 IRI or prefixed name at `offset`
 * across a Functional-Style Syntax document.
 */
export function getOwl2RenameEdits(
  content: string,
  offset: number,
  newName: string,
  uri?: string,
): Owl2WorkspaceEdit | null {
  const cleanNewName = newName.trim();
  if (!content || !cleanNewName || offset < 0 || offset > content.length) return null;
  if (isNonFssUri(uri)) return null;

  const { occurrences } = indexOwl2IriOccurrences(content);
  const target = findTargetIriAtOffset(occurrences, offset);
  if (!target) return null;
  if (isBuiltinVocabularyOccurrence(target)) return null;

  const docUri = uri ?? "";
  const lineStarts = buildLineStarts(content);
  const edits: Owl2TextEdit[] = [];

  for (const occ of occurrences) {
    if (occ.inPrefixDecl) continue;
    if (occ.expandedIri === target.expandedIri) {
      edits.push({
        range: {
          start: offsetToPosition(lineStarts, occ.token.start),
          end: offsetToPosition(lineStarts, occ.token.end),
        },
        newText: computeRenamedToken(occ.token, cleanNewName),
      });
    }
  }

  if (edits.length === 0) return null;
  return {
    changes: {
      [docUri]: edits,
    },
  };
}

// ── 4. Folding Ranges (Ontology, Multi-Line Axioms, Prefix & Comment Blocks) ─

/**
 * Computes LSP folding ranges for OWL 2 Functional-Style Syntax documents:
 * - Contiguous `Prefix(...)` declaration blocks (`kind: "imports"`)
 * - `Ontology(...)` blocks and any multi-line axioms/expressions (`kind: "region"`)
 * - Contiguous multi-line `#` or `//` comment blocks (`kind: "comment"`)
 */
export function getOwl2FoldingRanges(content: string): Owl2FoldingRange[] {
  if (!content) return [];

  const lineStarts = buildLineStarts(content);
  const tokens = lexOwl2Functional(content);
  const ranges: Owl2FoldingRange[] = [];
  const seen = new Set<string>();

  const pushRange = (startLine: number, endLine: number, kind?: Owl2FoldingRange["kind"]) => {
    if (endLine <= startLine) return;
    const key = `${startLine}:${endLine}`;
    if (seen.has(key)) return;
    seen.add(key);
    ranges.push(kind ? { startLine, endLine, kind } : { startLine, endLine });
  };

  // 1. Balanced parenthesized constructs: Ontology(...) and multi-line axioms/expressions
  const openStack: Array<{ startLine: number; head?: string }> = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok.kind === "lparen") {
      const prev = i > 0 ? tokens[i - 1]! : undefined;
      const head = prev?.kind === "word" ? prev.text : undefined;
      const anchorOffset = head && prev ? prev.start : tok.start;
      const startLine = offsetToPosition(lineStarts, anchorOffset).line;
      openStack.push(head ? { startLine, head } : { startLine });
    } else if (tok.kind === "rparen") {
      const open = openStack.pop();
      if (open) {
        const endLine = offsetToPosition(lineStarts, tok.end).line;
        if (endLine > open.startLine) {
          pushRange(open.startLine, endLine, "region");
        }
      }
    }
  }

  // 2. Contiguous Prefix(...) declaration blocks and multi-line comment blocks
  const lines = content.split(/\r?\n/);
  let prefixStart = -1;
  let prefixEnd = -1;
  let commentStart = -1;
  let commentEnd = -1;

  const flushPrefix = () => {
    if (prefixStart !== -1 && prefixEnd > prefixStart) {
      pushRange(prefixStart, prefixEnd, "imports");
    }
    prefixStart = -1;
    prefixEnd = -1;
  };

  const flushComment = () => {
    if (commentStart !== -1 && commentEnd > commentStart) {
      pushRange(commentStart, commentEnd, "comment");
    }
    commentStart = -1;
    commentEnd = -1;
  };

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const trimmed = lines[lineIdx]!.trim();
    if (/^Prefix\s*\(/.test(trimmed)) {
      flushComment();
      if (prefixStart === -1) prefixStart = lineIdx;
      prefixEnd = lineIdx;
    } else if (trimmed.startsWith("#") || trimmed.startsWith("//")) {
      flushPrefix();
      if (commentStart === -1) commentStart = lineIdx;
      commentEnd = lineIdx;
    } else if (trimmed === "") {
      flushComment();
      // Allow blank lines only to close prefix blocks cleanly
      flushPrefix();
    } else {
      flushPrefix();
      flushComment();
    }
  }
  flushPrefix();
  flushComment();

  ranges.sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);
  return ranges;
}

// ── 5. Semantic Inlay Hints (Inferred Superclasses, Disjoints, Axiom Counts) ─

interface ClassDeclSite {
  classIri: string;
  line: number;
  position: Owl2Position;
}

interface ClassAxiomMetadata {
  axiomCounts: Map<string, number>;
  explicitDisjoint: Map<string, Set<string>>;
  toldSupers: Map<string, Set<string>>;
}

function normalizeOwl2IriForReasoner(raw: string, prefixes: ReadonlyMap<string, string>): string {
  const clean = raw.trim();
  if (clean.startsWith("<") && clean.endsWith(">")) {
    const inner = clean.slice(1, -1);
    for (const [pref, base] of prefixes) {
      if (inner.startsWith(base) && inner.length > base.length) {
        return `${pref}${inner.slice(base.length)}`;
      }
    }
    return inner;
  }
  return clean;
}

function isNamedIriAtom(item: FssAstItem): item is { type: "atom"; text: string } {
  if (item.type !== "atom") return false;
  if (item.text.startsWith('"')) return false;
  return (item.text.startsWith("<") && item.text.endsWith(">")) || item.text.includes(":");
}

function collectNamedIrisInAst(item: FssAstItem, prefixes: ReadonlyMap<string, string>, out: Set<string>): void {
  if (isNamedIriAtom(item)) {
    const norm = normalizeOwl2IriForReasoner(item.text, prefixes);
    if (norm && norm !== "owl:Thing" && norm !== "owl:Nothing") {
      out.add(norm);
    }
    return;
  }
  if (item.type === "call") {
    for (const arg of item.args) collectNamedIrisInAst(arg, prefixes, out);
  } else if (item.type === "group") {
    for (const sub of item.items) collectNamedIrisInAst(sub, prefixes, out);
  }
}

function collectClassDeclarations(
  tokens: readonly FssToken[],
  lineStarts: number[],
  prefixes: ReadonlyMap<string, string>,
): ClassDeclSite[] {
  const decls: ClassDeclSite[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok.kind !== "word" || tok.text !== "Declaration" || tokens[i + 1]?.kind !== "lparen") {
      continue;
    }

    let depth = 1;
    let j = i + 2;
    let classIri: string | null = null;
    let classStartLine = -1;
    let classCloseEnd = -1;

    while (j < tokens.length && depth > 0) {
      const cur = tokens[j]!;
      if (
        depth === 1 &&
        cur.kind === "word" &&
        cur.text === "Class" &&
        tokens[j + 1]?.kind === "lparen" &&
        (tokens[j + 2]?.kind === "fullIri" || tokens[j + 2]?.kind === "prefixedIri") &&
        tokens[j + 3]?.kind === "rparen"
      ) {
        classIri = normalizeOwl2IriForReasoner(tokens[j + 2]!.text, prefixes);
        classStartLine = offsetToPosition(lineStarts, cur.start).line;
        classCloseEnd = tokens[j + 3]!.end;
        j += 4;
        continue;
      }
      if (cur.kind === "lparen") depth++;
      else if (cur.kind === "rparen") depth--;
      j++;
    }

    if (classIri && depth === 0) {
      const declCloseTok = tokens[j - 1]!;
      const declEndLine = offsetToPosition(lineStarts, declCloseTok.end).line;
      const anchorOffset = classStartLine === declEndLine ? declCloseTok.end : classCloseEnd;
      const position = offsetToPosition(lineStarts, anchorOffset);
      decls.push({ classIri, line: position.line, position });
    }
    i = j - 1;
  }
  return decls;
}

function collectClassAxiomMetadata(
  items: readonly FssAstItem[],
  prefixes: ReadonlyMap<string, string>,
): ClassAxiomMetadata {
  const axiomCounts = new Map<string, number>();
  const explicitDisjoint = new Map<string, Set<string>>();
  const toldSupers = new Map<string, Set<string>>();

  const topAxioms: FssAstItem[] = [];
  for (const item of items) {
    if (item.type === "call" && item.head === "Ontology") {
      for (const arg of item.args) topAxioms.push(arg);
    } else if (item.type !== "prefix" && item.type !== "comment") {
      topAxioms.push(item);
    }
  }

  const addDisjointPair = (a: string, b: string) => {
    if (a === b) return;
    let set = explicitDisjoint.get(a);
    if (!set) {
      set = new Set<string>();
      explicitDisjoint.set(a, set);
    }
    set.add(b);
  };

  const addToldSuper = (sub: string, sup: string) => {
    if (sub === sup || sup === "owl:Thing" || sup === "owl:Nothing") return;
    let set = toldSupers.get(sub);
    if (!set) {
      set = new Set<string>();
      toldSupers.set(sub, set);
    }
    set.add(sup);
  };

  for (const ax of topAxioms) {
    if (ax.type !== "call") continue;
    if (ax.head === "Declaration" || ax.head === "Import" || ax.head === "Annotation") continue;

    const refs = new Set<string>();
    collectNamedIrisInAst(ax, prefixes, refs);
    for (const iri of refs) {
      axiomCounts.set(iri, (axiomCounts.get(iri) ?? 0) + 1);
    }

    if (ax.head === "SubClassOf" && ax.args.length >= 2) {
      const subItem = ax.args[ax.args.length - 2]!;
      const supItem = ax.args[ax.args.length - 1]!;
      if (isNamedIriAtom(subItem) && isNamedIriAtom(supItem)) {
        addToldSuper(
          normalizeOwl2IriForReasoner(subItem.text, prefixes),
          normalizeOwl2IriForReasoner(supItem.text, prefixes),
        );
      }
    } else if (ax.head === "EquivalentClasses" && ax.args.length >= 2) {
      const named = ax.args.filter(isNamedIriAtom).map((a) => normalizeOwl2IriForReasoner(a.text, prefixes));
      for (const a of named) {
        for (const b of named) addToldSuper(a, b);
      }
    } else if (ax.head === "DisjointClasses" && ax.args.length >= 2) {
      const named = ax.args.filter(isNamedIriAtom).map((a) => normalizeOwl2IriForReasoner(a.text, prefixes));
      for (const a of named) {
        for (const b of named) addDisjointPair(a, b);
      }
    } else if (ax.head === "DisjointUnion" && ax.args.length >= 3) {
      const named = ax.args
        .slice(1)
        .filter(isNamedIriAtom)
        .map((a) => normalizeOwl2IriForReasoner(a.text, prefixes));
      for (const a of named) {
        for (const b of named) addDisjointPair(a, b);
      }
    }
  }

  return { axiomCounts, explicitDisjoint, toldSupers };
}

function collectTransitiveToldSupers(cls: string, toldSupers: ReadonlyMap<string, Set<string>>): string[] {
  const visited = new Set<string>();
  const stack = [...(toldSupers.get(cls) ?? [])];
  const out: string[] = [];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur === cls || visited.has(cur) || cur === "owl:Thing" || cur === "owl:Nothing") continue;
    visited.add(cur);
    out.push(cur);
    for (const next of toldSupers.get(cur) ?? []) {
      if (!visited.has(next)) stack.push(next);
    }
  }
  return out;
}

function formatBoundedIriList(iris: readonly string[], limit = 3): string {
  if (iris.length <= limit) return iris.join(", ");
  return `${iris.slice(0, limit).join(", ")} (+${iris.length - limit})`;
}

/**
 * Computes semantic LSP inlay hints for OWL 2 Functional-Style Syntax documents,
 * displaying inferred superclasses, disjoint classes, and referencing axiom counts
 * inline on `Declaration(Class(...))` lines using `reasonOwl2Ontology` with a fast budget.
 */
export function getOwl2InlayHints(
  content: string,
  range?: { start: { line: number }; end: { line: number } },
  uri?: string,
): Owl2InlayHint[] {
  if (!content) return [];
  if (isNonFssUri(uri)) return [];
  if (detectOwl2Format(content, uri) !== "ofn") return [];

  const tokens = lexOwl2Functional(content);
  if (tokens.length === 0) return [];

  const lineStarts = buildLineStarts(content);
  const prefixes = extractPrefixMapFromTokens(tokens);
  const allDecls = collectClassDeclarations(tokens, lineStarts, prefixes);
  if (allDecls.length === 0) return [];

  const targetDecls = range ? allDecls.filter((d) => d.line >= range.start.line && d.line <= range.end.line) : allDecls;
  if (targetDecls.length === 0) return [];

  const astItems = parseFssAst(tokens);
  const meta = collectClassAxiomMetadata(astItems, prefixes);

  let reasoning: Owl2ReasoningResult | null = null;
  if (allDecls.length <= 400) {
    const budget =
      allDecls.length > 150
        ? { maxIterations: 32, maxWitnesses: 16, maxAnonDepthWitnesses: 8 }
        : { maxIterations: 80, maxWitnesses: 64, maxAnonDepthWitnesses: 16 };
    try {
      reasoning = reasonOwl2Ontology(content, budget);
    } catch {
      reasoning = null;
    }
  }

  const hints: Owl2InlayHint[] = [];
  for (const decl of targetDecls) {
    const isUnsatisfiable = Boolean(reasoning?.unsatisfiableClasses.includes(decl.classIri));

    let supers: string[] = [];
    if (reasoning?.consistent && !isUnsatisfiable) {
      const rawSupers = reasoning.inferredSubClasses.get(decl.classIri);
      if (rawSupers) {
        supers = [...rawSupers].filter(
          (s) =>
            s !== decl.classIri &&
            s !== "owl:Thing" &&
            s !== "owl:Nothing" &&
            !s.startsWith("__aux_") &&
            !s.startsWith("_:"),
        );
      }
    } else if (!isUnsatisfiable) {
      supers = collectTransitiveToldSupers(decl.classIri, meta.toldSupers);
    }

    const disjointSet = new Set<string>();
    for (const d of meta.explicitDisjoint.get(decl.classIri) ?? []) {
      if (d !== decl.classIri) disjointSet.add(d);
    }
    for (const sup of supers) {
      for (const d of meta.explicitDisjoint.get(sup) ?? []) {
        if (d !== decl.classIri) disjointSet.add(d);
      }
    }
    const disjoints = [...disjointSet];

    const axiomCount = meta.axiomCounts.get(decl.classIri) ?? 0;
    const parts: string[] = [];
    const tooltipLines: string[] = [`Class ${decl.classIri}`];

    if (isUnsatisfiable) {
      parts.push("⊥ unsatisfiable");
      tooltipLines.push("Status: Unsatisfiable (equivalent to owl:Nothing)");
    } else if (supers.length > 0) {
      parts.push(`⊑ ${formatBoundedIriList(supers)}`);
      tooltipLines.push(`Inferred superclasses: ${supers.join(", ")}`);
    }

    if (disjoints.length > 0) {
      parts.push(`disjoint: ${formatBoundedIriList(disjoints)}`);
      tooltipLines.push(`Disjoint classes: ${disjoints.join(", ")}`);
    }

    const axiomLabel = `${axiomCount} ${axiomCount === 1 ? "axiom" : "axioms"}`;
    parts.push(axiomLabel);
    tooltipLines.push(`Referencing axioms: ${axiomCount}`);
    if (reasoning && !reasoning.consistent) {
      tooltipLines.push("Ontology consistency: Inconsistent");
    }

    hints.push({
      position: decl.position,
      label: parts.join(" | "),
      kind: 1,
      paddingLeft: true,
      tooltip: tooltipLines.join("\n"),
    });
  }

  return hints;
}
