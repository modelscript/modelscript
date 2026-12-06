// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Semantic token classifier for ISO 16739 / ISO 10303-21 Industry Foundation Classes (IFC).
 */

export const IFC_SEMANTIC_TOKEN_TYPES = [
  "keyword",
  "type",
  "class",
  "variable",
  "parameter",
  "function",
  "string",
  "number",
  "operator",
  "comment",
  "namespace",
  "enumMember",
  "property",
  "macro",
] as const;

export const IFC_SEMANTIC_TOKEN_MODIFIERS = ["declaration", "readonly"] as const;

const TOKEN_TYPE_INDEX = new Map<string, number>(IFC_SEMANTIC_TOKEN_TYPES.map((t, i) => [t, i]));
const MODIFIER_DECLARATION = 1;

export interface IfcSemanticToken {
  line: number;
  char: number;
  length: number;
  tokenType: (typeof IFC_SEMANTIC_TOKEN_TYPES)[number];
  modifiers: Array<(typeof IFC_SEMANTIC_TOKEN_MODIFIERS)[number]>;
}

interface CstNodeLike {
  type: string;
  text?: string;
  isError?: boolean;
  startIndex?: number;
  endIndex?: number;
  startPosition?: { row: number; column: number };
  endPosition?: { row: number; column: number };
  children?: readonly CstNodeLike[];
  childCount?: number;
  child?: (index: number) => CstNodeLike | null | undefined;
}

class LineIndex {
  private readonly lineStarts: number[];
  private readonly text: string;

  constructor(text: string) {
    this.text = text;
    this.lineStarts = [0];
    for (let i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) === 10) this.lineStarts.push(i + 1);
    }
  }

  public lineRange(lineIdx: number): { start: number; end: number } {
    const start = this.lineStarts[lineIdx] ?? this.text.length;
    const rawEnd = lineIdx + 1 < this.lineStarts.length ? this.lineStarts[lineIdx + 1]! - 1 : this.text.length;
    const end = rawEnd > start && this.text.charCodeAt(rawEnd - 1) === 13 ? rawEnd - 1 : rawEnd;
    return { start, end };
  }

  public positionAt(offset: number): { line: number; char: number } {
    const clamped = Math.max(0, Math.min(offset, this.text.length));
    let lo = 0;
    let hi = this.lineStarts.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const start = this.lineStarts[mid]!;
      if (start <= clamped) {
        if (mid + 1 >= this.lineStarts.length || this.lineStarts[mid + 1]! > clamped) {
          return { line: mid, char: clamped - start };
        }
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return { line: 0, char: clamped };
  }
}

interface RawToken {
  line: number;
  char: number;
  length: number;
  typeName: (typeof IFC_SEMANTIC_TOKEN_TYPES)[number];
  typeIndex: number;
  modifier: number;
}

class TokenCollector {
  private readonly rawTokens: RawToken[] = [];
  private readonly seenPositions = new Set<string>();

  public push(
    line: number,
    char: number,
    length: number,
    typeName: (typeof IFC_SEMANTIC_TOKEN_TYPES)[number],
    modifier = 0,
  ): void {
    if (length <= 0 || line < 0 || char < 0) return;
    const typeIndex = TOKEN_TYPE_INDEX.get(typeName);
    if (typeIndex === undefined) return;
    const key = `${line}:${char}`;
    if (this.seenPositions.has(key)) return;
    this.seenPositions.add(key);
    this.rawTokens.push({ line, char, length, typeName, typeIndex, modifier });
  }

  public pushNode(
    node: CstNodeLike | null | undefined,
    typeName: (typeof IFC_SEMANTIC_TOKEN_TYPES)[number],
    modifier = 0,
  ): void {
    const start = node?.startPosition;
    const end = node?.endPosition;
    if (!start || !end) return;
    if (start.row === end.row) {
      this.push(start.row, start.column, end.column - start.column, typeName, modifier);
      return;
    }
    const text = String(node.text ?? "");
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const rawLine = lines[i]!;
      const len = rawLine.endsWith("\r") ? rawLine.length - 1 : rawLine.length;
      if (len > 0) this.push(start.row + i, i === 0 ? start.column : 0, len, typeName, modifier);
    }
  }

  public pushOffsetSpan(
    lineIndex: LineIndex,
    startOffset: number,
    endOffset: number,
    typeName: (typeof IFC_SEMANTIC_TOKEN_TYPES)[number],
    modifier = 0,
  ): void {
    if (endOffset <= startOffset) return;
    const startPos = lineIndex.positionAt(startOffset);
    const endPos = lineIndex.positionAt(endOffset);
    if (startPos.line === endPos.line) {
      this.push(startPos.line, startPos.char, endPos.char - startPos.char, typeName, modifier);
      return;
    }
    for (let line = startPos.line; line <= endPos.line; line++) {
      const range = lineIndex.lineRange(line);
      const segStart = line === startPos.line ? startOffset : range.start;
      const segEnd = line === endPos.line ? Math.min(endOffset, range.end) : range.end;
      const len = segEnd - segStart;
      if (len > 0) this.push(line, segStart - range.start, len, typeName, modifier);
    }
  }

  public getSortedTokens(): RawToken[] {
    const sorted = [...this.rawTokens].sort((a, b) => (a.line !== b.line ? a.line - b.line : a.char - b.char));
    const nonOverlapping: RawToken[] = [];
    let lastLine = -1;
    let lastEndChar = -1;
    for (const token of sorted) {
      if (token.line > lastLine || token.char >= lastEndChar) {
        nonOverlapping.push(token);
        lastLine = token.line;
        lastEndChar = token.char + token.length;
      }
    }
    return nonOverlapping;
  }

  public buildData(): number[] {
    const tokens = this.getSortedTokens();
    const data: number[] = [];
    let prevLine = 0;
    let prevChar = 0;
    for (const token of tokens) {
      const deltaLine = token.line - prevLine;
      const deltaChar = deltaLine === 0 ? token.char - prevChar : token.char;
      data.push(deltaLine, deltaChar, token.length, token.typeIndex, token.modifier);
      prevLine = token.line;
      prevChar = token.char;
    }
    return data;
  }
}

const IFC_SECTION_KEYWORDS = new Set([
  "ISO-10303-21",
  "HEADER",
  "DATA",
  "ENDSEC",
  "END-ISO-10303-21",
  "ANCHOR",
  "REFERENCE",
  "SIGNATURE",
]);

const IFC_HEADER_FUNCTIONS = new Set([
  "FILE_DESCRIPTION",
  "FILE_NAME",
  "FILE_SCHEMA",
  "FILE_POPULATION",
  "SECTION_LANGUAGE",
  "SECTION_CONTEXT",
]);

const MAX_IFC_SEMANTIC_CHARS = 524_288;

function isDigit(ch: number): boolean {
  return ch >= 48 && ch <= 57;
}

function isUpperWordChar(ch: number): boolean {
  return (ch >= 65 && ch <= 90) || isDigit(ch) || ch === 95;
}

function isHexChar(ch: number): boolean {
  return isDigit(ch) || (ch >= 65 && ch <= 70) || (ch >= 97 && ch <= 102);
}

function isWhitespaceChar(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
}

function readNumberEnd(text: string, start: number, limit: number): number {
  let i = start;
  if (i < limit && (text[i] === "+" || text[i] === "-")) i++;
  let sawDigit = false;
  while (i < limit && isDigit(text.charCodeAt(i))) {
    sawDigit = true;
    i++;
  }
  if (i < limit && text[i] === ".") {
    const nextIsDigit = i + 1 < limit && isDigit(text.charCodeAt(i + 1));
    if (sawDigit || nextIsDigit) {
      i++;
      while (i < limit && isDigit(text.charCodeAt(i))) {
        sawDigit = true;
        i++;
      }
    }
  }
  if (!sawDigit) return -1;
  if (i < limit && (text[i] === "e" || text[i] === "E" || text[i] === "d" || text[i] === "D")) {
    let exp = i + 1;
    if (exp < limit && (text[exp] === "+" || text[exp] === "-")) exp++;
    if (exp < limit && isDigit(text.charCodeAt(exp))) {
      i = exp + 1;
      while (i < limit && isDigit(text.charCodeAt(i))) i++;
    }
  }
  return i;
}

function skipWsAndComments(text: string, pos: number, limit: number): number {
  let i = pos;
  while (i < limit) {
    const ch = text[i]!;
    if (isWhitespaceChar(ch)) {
      i++;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      i = close !== -1 && close + 2 <= limit ? close + 2 : limit;
      continue;
    }
    break;
  }
  return i;
}

function scanIfcSpan(text: string, start: number, end: number, lineIndex: LineIndex, collector: TokenCollector): void {
  let i = start;
  let parenDepth = 0;
  let expectingEntityKeyword = false;

  while (i < end) {
    const ch = text[i]!;
    if (isWhitespaceChar(ch)) {
      i++;
      continue;
    }

    // Block comments /* ... */
    if (ch === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      const commentEnd = close !== -1 && close + 2 <= end ? close + 2 : end;
      collector.pushOffsetSpan(lineIndex, i, commentEnd, "comment");
      i = commentEnd;
      continue;
    }

    // Single-quoted SPF strings '...' with '' escaping
    if (ch === "'") {
      let j = i + 1;
      while (j < end) {
        if (text[j] === "'") {
          if (text[j + 1] === "'") {
            j += 2;
            continue;
          }
          j++;
          break;
        }
        j++;
      }
      collector.pushOffsetSpan(lineIndex, i, j, "string");
      i = j;
      continue;
    }

    // SPF binary literal "..."
    if (ch === '"') {
      let j = i + 1;
      while (j < end && isHexChar(text.charCodeAt(j))) j++;
      if (j < end && text[j] === '"') {
        collector.pushOffsetSpan(lineIndex, i, j + 1, "number");
        i = j + 1;
        continue;
      }
    }

    // Entity instance declaration or reference (#123)
    if (ch === "#") {
      let j = i + 1;
      while (j < end && isDigit(text.charCodeAt(j))) j++;
      if (j > i + 1) {
        const afterWs = skipWsAndComments(text, j, end);
        const isDeclaration = parenDepth === 0 && afterWs < end && text[afterWs] === "=";
        collector.pushOffsetSpan(lineIndex, i, j, "variable", isDeclaration ? MODIFIER_DECLARATION : 0);
        i = j;
        continue;
      }
    }

    // Parentheses & assignment tracking
    if (ch === "(") {
      parenDepth++;
      i++;
      continue;
    }
    if (ch === ")") {
      if (parenDepth > 0) parenDepth--;
      i++;
      continue;
    }
    if (ch === ";") {
      parenDepth = 0;
      expectingEntityKeyword = false;
      i++;
      continue;
    }
    if (ch === "=") {
      collector.pushOffsetSpan(lineIndex, i, i + 1, "operator");
      expectingEntityKeyword = parenDepth === 0;
      i++;
      continue;
    }
    if (ch === "$") {
      collector.pushOffsetSpan(lineIndex, i, i + 1, "keyword");
      i++;
      continue;
    }
    if (ch === "*") {
      collector.pushOffsetSpan(lineIndex, i, i + 1, "operator");
      i++;
      continue;
    }

    // Enumerations (.STANDARD., .T., .F., .METRE., ...)
    if (ch === "." && i + 1 < end && text.charCodeAt(i + 1) >= 65 && text.charCodeAt(i + 1) <= 90) {
      let j = i + 2;
      while (j < end && isUpperWordChar(text.charCodeAt(j))) j++;
      if (j < end && text[j] === ".") {
        collector.pushOffsetSpan(lineIndex, i, j + 1, "enumMember");
        i = j + 1;
        continue;
      }
    }

    // Numbers
    const numEnd = readNumberEnd(text, i, end);
    if (numEnd > i) {
      collector.pushOffsetSpan(lineIndex, i, numEnd, "number");
      i = numEnd;
      continue;
    }

    // Keywords & IFC entity/type identifiers
    const code = ch.charCodeAt(0);
    if (code >= 65 && code <= 90) {
      let j = i + 1;
      while (j < end && (isUpperWordChar(text.charCodeAt(j)) || text[j] === "-")) j++;
      const word = text.slice(i, j);
      if (IFC_SECTION_KEYWORDS.has(word)) {
        collector.pushOffsetSpan(lineIndex, i, j, "keyword");
        expectingEntityKeyword = false;
        i = j;
        continue;
      }
      const dashIdx = word.indexOf("-");
      const tokenEnd = dashIdx !== -1 ? i + dashIdx : j;
      const ident = text.slice(i, tokenEnd);
      if (IFC_HEADER_FUNCTIONS.has(ident)) {
        collector.pushOffsetSpan(lineIndex, i, tokenEnd, "function");
      } else if (ident.length >= 2) {
        const tokenType = expectingEntityKeyword ? "class" : "type";
        collector.pushOffsetSpan(lineIndex, i, tokenEnd, tokenType);
        expectingEntityKeyword = false;
      }
      i = Math.max(tokenEnd, i + 1);
      continue;
    }

    i++;
  }
}

function getChildren(node: CstNodeLike | null | undefined): readonly CstNodeLike[] {
  if (!node) return [];
  if (Array.isArray(node.children) && node.children.length > 0) return node.children;
  const count = node.childCount ?? 0;
  if (count <= 0 || typeof node.child !== "function") return [];
  const res: CstNodeLike[] = [];
  for (let i = 0; i < count; i++) {
    const c = node.child(i);
    if (c) res.push(c);
  }
  return res;
}

function isIfcTree(tree: { rootNode?: CstNodeLike | null } | null | undefined): boolean {
  const rootType = tree?.rootNode?.type;
  return rootType === "IfcFile" || rootType === "HeaderSection" || rootType === "DataSection";
}

function emitGapBlockComments(
  text: string,
  gapStart: number,
  gapEnd: number,
  lineIndex: LineIndex,
  collector: TokenCollector,
): void {
  let i = gapStart;
  while (i + 1 < gapEnd) {
    if (text[i] === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      const end = close !== -1 && close + 2 <= gapEnd ? close + 2 : gapEnd;
      collector.pushOffsetSpan(lineIndex, i, end, "comment");
      i = end;
    } else {
      i++;
    }
  }
}

function collectCstGapBlockComments(
  rootNode: CstNodeLike,
  text: string,
  lineIndex: LineIndex,
  collector: TokenCollector,
): void {
  let cursor = 0;
  const visitLeaves = (node: CstNodeLike): void => {
    const children = getChildren(node);
    if (children.length === 0) {
      const start = typeof node.startIndex === "number" ? node.startIndex : cursor;
      const end = typeof node.endIndex === "number" ? node.endIndex : start;
      if (start > cursor) emitGapBlockComments(text, cursor, start, lineIndex, collector);
      if (end > cursor) cursor = end;
      return;
    }
    for (const child of children) visitLeaves(child);
  };
  visitLeaves(rootNode);
  if (cursor < text.length) emitGapBlockComments(text, cursor, text.length, lineIndex, collector);
}

function collectTokens(text: string, tree?: { rootNode?: CstNodeLike | null } | null): TokenCollector {
  const collector = new TokenCollector();
  if (text.length > MAX_IFC_SEMANTIC_CHARS) {
    const slice = text.slice(0, MAX_IFC_SEMANTIC_CHARS);
    scanIfcSpan(slice, 0, slice.length, new LineIndex(slice), collector);
    return collector;
  }
  const lineIndex = new LineIndex(text);

  if (tree?.rootNode && isIfcTree(tree)) {
    const visit = (node: CstNodeLike | null | undefined, parentType?: string): void => {
      if (!node) return;
      if (node.type === "ERROR" || node.isError) {
        if (typeof node.startIndex === "number" && typeof node.endIndex === "number") {
          scanIfcSpan(text, node.startIndex, node.endIndex, lineIndex, collector);
        }
        return;
      }
      const nodeText = String(node.text ?? "");
      if (node.type === "BLOCK_COMMENT" || node.type === "block_comment") {
        collector.pushNode(node, "comment");
        return;
      }
      if (node.type === "STRING") {
        collector.pushNode(node, "string");
        return;
      }
      if (node.type === "ENTITY_INSTANCE_NAME") {
        const isDecl = parentType === "EntityInstance" || parentType === "ReferenceItem";
        collector.pushNode(node, "variable", isDecl ? MODIFIER_DECLARATION : 0);
        return;
      }
      if (node.type === "ENUMERATION") {
        collector.pushNode(node, "enumMember");
        return;
      }
      if (node.type === "INTEGER" || node.type === "REAL" || node.type === "BINARY") {
        collector.pushNode(node, "number");
        return;
      }
      if (node.type === "OMITTED_PARAMETER") {
        collector.pushNode(node, "keyword");
        return;
      }
      if (node.type === "DERIVED_PARAMETER") {
        collector.pushNode(node, "operator");
        return;
      }
      if (node.type === "KEYWORD") {
        if (IFC_SECTION_KEYWORDS.has(nodeText)) {
          collector.pushNode(node, "keyword");
        } else if (parentType === "HeaderEntity" || IFC_HEADER_FUNCTIONS.has(nodeText)) {
          collector.pushNode(node, "function");
        } else if (parentType === "SimpleRecord") {
          collector.pushNode(node, "class");
        } else {
          collector.pushNode(node, "type");
        }
        return;
      }
      const children = getChildren(node);
      if (children.length === 0) {
        const trimmed = nodeText.endsWith(";") ? nodeText.slice(0, -1) : nodeText;
        if (IFC_SECTION_KEYWORDS.has(trimmed) && node.startPosition) {
          collector.push(node.startPosition.row, node.startPosition.column, trimmed.length, "keyword");
        }
        return;
      }
      for (const child of children) visit(child, node.type);
    };

    visit(tree.rootNode);
    collectCstGapBlockComments(tree.rootNode, text, lineIndex, collector);
    return collector;
  }

  scanIfcSpan(text, 0, text.length, lineIndex, collector);
  return collector;
}

/**
 * Returns decoded semantic tokens for inspection and unit testing.
 */
export function tokenizeIfcSemanticTokens(text: string): IfcSemanticToken[] {
  const collector = collectTokens(text);
  return collector.getSortedTokens().map((tok) => ({
    line: tok.line,
    char: tok.char,
    length: tok.length,
    tokenType: tok.typeName,
    modifiers: tok.modifier & MODIFIER_DECLARATION ? ["declaration"] : [],
  }));
}

/**
 * Computes LSP delta-encoded semantic token data for ISO 16739 / ISO 10303-21 IFC documents.
 */
export function computeIfcSemanticTokensData(text: string, tree?: { rootNode?: CstNodeLike | null } | null): number[] {
  return collectTokens(text, tree).buildData();
}

/**
 * Provides an LSP `SemanticTokens` payload `{ data: number[] }` for an IFC document.
 */
export function provideIfcSemanticTokens(
  text: string,
  tree?: { rootNode?: CstNodeLike | null } | null,
): { data: number[] } {
  return { data: computeIfcSemanticTokensData(text, tree) };
}
