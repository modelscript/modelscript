// SPDX-License-Identifier: AGPL-3.0-or-later

import { Range, TextEdit } from "vscode-languageserver-types";
import { isAsciiIdentContinue, isAsciiWhitespaceCode } from "../../flattener/expressions/index.js";
import { hasClosingSingleQuoteOnLine, isMatrixTransposeAt, maskModelicaCommentsAndStrings } from "../scanner.js";

const MODELICA_RESERVED_WORDS = new Set([
  "algorithm",
  "and",
  "annotation",
  "block",
  "break",
  "class",
  "connect",
  "connector",
  "constant",
  "constrainedby",
  "der",
  "discrete",
  "each",
  "else",
  "elseif",
  "elsewhen",
  "encapsulated",
  "end",
  "enumeration",
  "equation",
  "expandable",
  "extends",
  "external",
  "false",
  "final",
  "flow",
  "for",
  "function",
  "if",
  "import",
  "impure",
  "in",
  "initial",
  "inner",
  "input",
  "loop",
  "model",
  "not",
  "operator",
  "or",
  "outer",
  "output",
  "package",
  "parameter",
  "partial",
  "protected",
  "public",
  "pure",
  "record",
  "redeclare",
  "replaceable",
  "return",
  "stream",
  "then",
  "true",
  "type",
  "when",
  "while",
  "within",
]);

export function stripModelicaIdentQuotes(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/\\'/g, "'").replace(/\\\\/g, "\\");
  }
  return trimmed;
}

export function modelicaIdentMatches(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  return stripModelicaIdentQuotes(a) === stripModelicaIdentQuotes(b);
}

/**
 * Formats an arbitrary user-supplied component name as a syntactically valid Modelica `IDENT`:
 * returns plain `IDENT` when alphanumeric and non-reserved, or wraps as a quoted `'Q-IDENT'`
 * when the name contains spaces, hyphens, leading digits, punctuation, or is a Modelica keyword.
 */
export function formatModelicaIdentifier(rawName: string): string {
  const trimmed = rawName.trim();
  if (!trimmed) return "";
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    const inner = stripModelicaIdentQuotes(trimmed);
    if (!inner || inner.includes("\n") || inner.includes("\r")) return "";
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(inner) && !MODELICA_RESERVED_WORDS.has(inner)) {
      return inner;
    }
    return `'${inner.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
  }
  if (trimmed.includes("\n") || trimmed.includes("\r")) return "";
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed) && !MODELICA_RESERVED_WORDS.has(trimmed)) {
    return trimmed;
  }
  return `'${trimmed.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

/**
 * Extracts the root local component identifier referenced by a `connect(...)` endpoint
 * (supporting `R1`, `R1.p`, `R[1].p`, `R [ i, j ] . p`, `'R-1'.p`, `'R-1'[1].p`),
 * returning `null` for global `.Pkg.x` lookups or unparseable expressions.
 */
export function extractConnectEndpointRootComponent(endpoint: string): string | null {
  const s = endpoint.trim();
  if (!s || s.startsWith(".")) return null;
  let endIdx = 0;
  let rawIdent = "";
  if (s.startsWith("'")) {
    let i = 1;
    while (i < s.length) {
      if (s[i] === "\\") {
        i += 2;
        continue;
      }
      if (s[i] === "'") {
        rawIdent = s.slice(0, i + 1);
        endIdx = i + 1;
        break;
      }
      i++;
    }
    if (!rawIdent) return null;
  } else {
    const first = s.charCodeAt(0);
    const isStart = (first >= 65 && first <= 90) || (first >= 97 && first <= 122) || first === 95;
    if (!isStart) return null;
    let i = 1;
    while (i < s.length && isAsciiIdentContinue(s.charCodeAt(i))) i++;
    rawIdent = s.slice(0, i);
    endIdx = i;
  }
  while (endIdx < s.length && isAsciiWhitespaceCode(s.charCodeAt(endIdx))) endIdx++;
  if (endIdx < s.length && s[endIdx] !== "." && s[endIdx] !== "[") {
    return null;
  }
  return stripModelicaIdentQuotes(rawIdent);
}

export function connectEndpointReferencesComponent(
  endpoint: string,
  normalizedTargetNames: ReadonlySet<string>,
): boolean {
  const root = extractConnectEndpointRootComponent(endpoint);
  return root !== null && normalizedTargetNames.has(root);
}

export function endsWithModelicaLineComment(rawSlice: string): boolean {
  const trimmedEnd = rawSlice.trimEnd();
  if (!trimmedEnd) return false;
  const lastNl = trimmedEnd.lastIndexOf("\n");
  const lastLine = lastNl === -1 ? trimmedEnd : trimmedEnd.slice(lastNl + 1);
  const maskedLastLine = maskModelicaCommentsAndStrings(lastLine);
  // Check if `//` started an unclosed line comment on `lastLine`
  for (let i = 0; i < lastLine.length - 1; i++) {
    if (lastLine[i] === "/" && lastLine[i + 1] === "/" && maskedLastLine[i] === " " && maskedLastLine[i + 1] === " ") {
      return true;
    }
  }
  return false;
}

export function findKeywordBraceAssignmentStart(
  text: string,
  keyword: string,
): { startIndex: number; openBraceIndex: number } | null {
  let pos = 0;
  while (pos <= text.length - keyword.length) {
    const idx = text.indexOf(keyword, pos);
    if (idx < 0) return null;
    const prevOk = idx === 0 || !isAsciiIdentContinue(text.charCodeAt(idx - 1));
    let j = idx + keyword.length;
    const afterWordOk = j < text.length && !isAsciiIdentContinue(text.charCodeAt(j));
    if (prevOk && afterWordOk) {
      while (j < text.length && isAsciiWhitespaceCode(text.charCodeAt(j))) j++;
      if (j < text.length && text[j] === "=") {
        j++;
        while (j < text.length && isAsciiWhitespaceCode(text.charCodeAt(j))) j++;
        if (j < text.length && text[j] === "{") {
          return { startIndex: idx, openBraceIndex: j };
        }
      }
    }
    pos = idx + keyword.length;
  }
  return null;
}

export function stripWhitespaceAroundDots(s: string): string {
  if (!s.includes(".")) return s;
  let out = "";
  let i = 0;
  while (i < s.length) {
    const ch = s[i]!;
    if (ch === ".") {
      out += ".";
      i++;
      while (i < s.length && isAsciiWhitespaceCode(s.charCodeAt(i))) i++;
      continue;
    }
    if (isAsciiWhitespaceCode(s.charCodeAt(i))) {
      let j = i;
      while (j < s.length && isAsciiWhitespaceCode(s.charCodeAt(j))) j++;
      if (j < s.length && s[j] === ".") {
        i = j;
        continue;
      }
      out += s.slice(i, j);
      i = j;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

export function findMatchingParen(text: string, openPos: number): number {
  let nesting = 0;
  let inString = false;
  let inQIdent = false;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = openPos; i < text.length; i++) {
    const ch = text[i]!;
    const next = i + 1 < text.length ? text[i + 1]! : "";

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (inQIdent) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === "'" || ch === "\n") {
        inQIdent = false;
      }
      continue;
    }

    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }

    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      escaped = false;
      continue;
    }
    if (ch === "'" && !isMatrixTransposeAt(text, i) && hasClosingSingleQuoteOnLine(text, i)) {
      inQIdent = true;
      escaped = false;
      continue;
    }
    if (ch === "/" && next === "/") {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i++;
      continue;
    }

    if (ch === "(") nesting++;
    else if (ch === ")") {
      if (nesting === 0) return i;
      nesting--;
    }
  }
  return -1;
}

export function findStatementSemicolon(text: string): number {
  let nesting = 0;
  let inString = false;
  let inQIdent = false;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;
  let lastSemi = -1;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const next = i + 1 < text.length ? text[i + 1]! : "";

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (inQIdent) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === "'" || ch === "\n") {
        inQIdent = false;
      }
      continue;
    }

    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }

    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      escaped = false;
      continue;
    }
    if (ch === "'" && !isMatrixTransposeAt(text, i) && hasClosingSingleQuoteOnLine(text, i)) {
      inQIdent = true;
      escaped = false;
      continue;
    }
    if (ch === "/" && next === "/") {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i++;
      continue;
    }

    if (ch === "(" || ch === "{" || ch === "[") {
      nesting++;
    } else if (ch === ")" || ch === "}" || ch === "]") {
      if (nesting > 0) nesting--;
    } else if (ch === ";" && nesting === 0) {
      lastSemi = i;
    }
  }
  return lastSemi;
}

export function getTextInRange(
  lines: string[],
  startLine: number,
  startCol: number,
  endLine: number,
  endCol: number,
): string {
  if (startLine === endLine) {
    return lines[startLine]?.substring(startCol, endCol) ?? "";
  }
  const result: string[] = [];
  result.push(lines[startLine]?.substring(startCol) ?? "");
  for (let i = startLine + 1; i < endLine; i++) {
    result.push(lines[i] ?? "");
  }
  result.push(lines[endLine]?.substring(0, endCol) ?? "");
  return result.join("\n");
}

export function makeDeleteRange(
  lines: string[],
  startLine: number,
  startCol: number,
  endLine: number,
  endCol: number,
): TextEdit {
  const prefix = maskModelicaCommentsAndStrings(lines[startLine]?.substring(0, startCol) ?? "").trim();
  const rawSuffix = lines[endLine]?.substring(endCol) ?? "";
  const maskedSuffix = maskModelicaCommentsAndStrings(rawSuffix).trim();
  const opensUnclosedBlockComment =
    rawSuffix.includes("/*") && rawSuffix.lastIndexOf("/*") > rawSuffix.lastIndexOf("*/");

  if (prefix === "" && (maskedSuffix === "" || maskedSuffix === ";") && !opensUnclosedBlockComment) {
    if (endLine + 1 < lines.length) {
      return TextEdit.del(Range.create(startLine, 0, endLine + 1, 0));
    } else {
      return TextEdit.del(Range.create(startLine, 0, endLine, lines[endLine]?.length ?? 0));
    }
  }

  // If followed by a statement semicolon on the same line (possibly across inline `/* ... */` comments), include it
  let semiOffset = 0;
  while (semiOffset < rawSuffix.length) {
    if (isAsciiWhitespaceCode(rawSuffix.charCodeAt(semiOffset))) {
      semiOffset++;
      continue;
    }
    if (rawSuffix[semiOffset] === "/" && rawSuffix[semiOffset + 1] === "*") {
      const closeIdx = rawSuffix.indexOf("*/", semiOffset + 2);
      if (closeIdx === -1) break;
      semiOffset = closeIdx + 2;
      continue;
    }
    break;
  }
  let adjustedEndCol =
    semiOffset < rawSuffix.length && rawSuffix[semiOffset] === ";" ? endCol + semiOffset + 1 : endCol;
  if (maskedSuffix !== "" && maskedSuffix !== ";") {
    while (adjustedEndCol < (lines[endLine]?.length ?? 0)) {
      const c = lines[endLine]![adjustedEndCol];
      if (c === " " || c === "\t") adjustedEndCol++;
      else break;
    }
  }

  return TextEdit.del(Range.create(startLine, startCol, endLine, adjustedEndCol));
}

export function applyEditsToText(text: string, edits: TextEdit[]): string {
  if (edits.length === 0) return text;
  // Sort edits in descending order so that applying one doesn't affect offsets of earlier edits
  const sorted = deduplicateAndSort(edits).reverse();
  const lines = text.split("\n");
  for (const edit of sorted) {
    const sl = edit.range.start.line;
    const sc = edit.range.start.character;
    const el = edit.range.end.line;
    const ec = edit.range.end.character;

    const before = (lines[sl] ?? "").substring(0, sc);
    const after = (lines[el] ?? "").substring(ec);

    const newLines = edit.newText.split("\n");
    newLines[0] = before + newLines[0];
    newLines[newLines.length - 1] += after;

    lines.splice(sl, Math.max(0, el - sl + 1), ...newLines);
  }
  return lines.join("\n");
}

export function deduplicateAndSort(edits: TextEdit[]): TextEdit[] {
  const indexed = edits.map((edit, idx) => ({ edit, idx }));
  // Sort by position (ascending) with original-index tie-breaker for stability
  indexed.sort((aWrap, bWrap) => {
    const a = aWrap.edit;
    const b = bWrap.edit;
    if (a.range.start.line !== b.range.start.line) return a.range.start.line - b.range.start.line;
    if (a.range.start.character !== b.range.start.character) return a.range.start.character - b.range.start.character;
    if (a.range.end.line !== b.range.end.line) return a.range.end.line - b.range.end.line;
    if (a.range.end.character !== b.range.end.character) return a.range.end.character - b.range.end.character;
    return aWrap.idx - bWrap.idx;
  });

  // Remove overlapping edits (comparing against last accepted edit)
  const accepted: TextEdit[] = [];
  for (const { edit } of indexed) {
    if (accepted.length === 0) {
      accepted.push(edit);
      continue;
    }
    const prev = accepted[accepted.length - 1]!;
    const isPrevInsert =
      prev.range.start.line === prev.range.end.line && prev.range.start.character === prev.range.end.character;
    const isCurrInsert =
      edit.range.start.line === edit.range.end.line && edit.range.start.character === edit.range.end.character;

    if (
      edit.range.start.line < prev.range.end.line ||
      (edit.range.start.line === prev.range.end.line && edit.range.start.character < prev.range.end.character)
    ) {
      continue;
    }
    if (
      !isPrevInsert &&
      !isCurrInsert &&
      edit.range.start.line === prev.range.start.line &&
      edit.range.start.character === prev.range.start.character
    ) {
      continue;
    }
    if (
      isPrevInsert &&
      isCurrInsert &&
      edit.range.start.line === prev.range.start.line &&
      edit.range.start.character === prev.range.start.character &&
      edit.newText === prev.newText
    ) {
      continue;
    }
    accepted.push(edit);
  }
  return accepted;
}
