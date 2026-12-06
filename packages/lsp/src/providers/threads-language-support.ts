// SPDX-License-Identifier: AGPL-3.0-or-later

import * as runtime from "@modelscript/runtime";
import {
  evaluateGenericDigitalThread,
  type GenericDigitalThreadResult,
  type GenericVariableLink,
  type GenericWorkspaceFile,
} from "@modelscript/runtime";
import {
  CompletionItem,
  CompletionItemKind,
  InlayHint,
  InlayHintKind,
  InsertTextFormat,
  Location,
  Position,
  Range,
  TextEdit,
} from "vscode-languageserver";
import { PositionIndex, positionToOffset, type LSPBridge } from "../lsp-bridge.js";
import {
  extractLeafSymbolName,
  extractQualifiedTokenAtOffset,
  isDigitCode,
  isIdentContCode,
  isIdentStartCode,
  readIdentAt,
  skipWs,
  splitLines,
  uriBasename,
} from "../utils/lexical-utils.js";
import { symbolEntryToLocation, type SymbolEntryLocationLike } from "../utils/lsp-utils.js";

export type ThreadArrowKind = "<->" | "->" | "<-";

export interface ThreadTextSpan {
  text: string;
  startChar: number;
  endChar: number;
}

export interface ThreadOptionBlock {
  raw: string;
  startChar: number;
  endChar: number;
  options: Record<string, string>;
}

export interface ParsedThreadLine {
  /** 0-based line index. */
  line: number;
  rawLine: string;
  lhs: ThreadTextSpan;
  lhsTargets: ThreadTextSpan[];
  arrow: {
    kind: ThreadArrowKind;
    startChar: number;
    endChar: number;
  };
  rhsExpr: ThreadTextSpan;
  /** Primary target symbol in `rhsExpr` (first symbol token, if any). */
  rhsTarget: ThreadTextSpan | null;
  /** All symbol tokens inside `rhsExpr` (handles affine/rollup/computed expressions). */
  rhsTargets: ThreadTextSpan[];
  options: ThreadOptionBlock[];
}

export interface ThreadDocumentLike {
  uri: string;
  getText?(): string;
  text?: string;
}

export interface ThreadSymbolIndexLike {
  byName?: Map<string, number[]> | undefined;
  symbols?: Map<number, ThreadSymbolEntryLike> | undefined;
}

export interface ThreadSymbolEntryLike extends SymbolEntryLocationLike {
  id: number;
  kind?: string | undefined;
  ruleName?: string | undefined;
  language?: string | undefined;
  parentId?: number | null | undefined;
}

export interface ThreadsWorkspaceContext {
  documents?: Iterable<ThreadDocumentLike> | { all(): Iterable<ThreadDocumentLike> } | undefined;
  openDocs?: Iterable<ThreadDocumentLike> | undefined;
  unifiedIndex?: ThreadSymbolIndexLike | null | undefined;
  workspaceIndices?:
    | ReadonlyMap<string, ThreadSymbolIndexLike | null | undefined>
    | Iterable<ThreadSymbolIndexLike | null | undefined>
    | undefined;
  documentLSPBridges?: ReadonlyMap<string, LSPBridge> | undefined;
  documentTrees?: ReadonlyMap<string, { text?: string | undefined }> | undefined;
  currentUri?: string | undefined;
}

export interface ThreadSensitivityInfo {
  param: string;
  requirementId: string;
  sensitivity: number;
  formatted: string;
}

const ROLLUP_AND_MATH_FNS = new Set([
  "sum",
  "min",
  "max",
  "avg",
  "mean",
  "count",
  "abs",
  "sqrt",
  "sin",
  "cos",
  "tan",
  "exp",
  "log",
  "pow",
  "ceil",
  "floor",
  "round",
]);

const KNOWN_THREAD_OPTION_KEYS = new Set(["tol", "abs_tol", "policy", "variant", "rel", "scale", "offset"]);

function normalizeDocUriKey(uri: string): string {
  return uri.replace(/^([a-z0-9+-]+):\/(?!\/)/i, "$1:///").toLowerCase();
}

function getDocText(doc: ThreadDocumentLike): string | undefined {
  if (typeof doc.getText === "function") return doc.getText();
  return typeof doc.text === "string" ? doc.text : undefined;
}

function normalizeDocumentList(
  input: Iterable<ThreadDocumentLike> | { all(): Iterable<ThreadDocumentLike> } | null | undefined,
): ThreadDocumentLike[] {
  if (!input) return [];
  if (typeof (input as { all?: unknown }).all === "function") {
    return Array.from((input as { all(): Iterable<ThreadDocumentLike> }).all());
  }
  if (Symbol.iterator in Object(input)) {
    return Array.from(input as Iterable<ThreadDocumentLike>);
  }
  return [];
}

function isThreadsSpanCharStart(ch: string): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return isIdentStartCode(code) || ch === "#";
}

function isThreadsIdentChar(code: number): boolean {
  return isIdentContCode(code) || code === 58 || code === 46 || code === 35; // : . #
}

/**
 * Extracts symbol reference tokens inside a `.threads` expression slice, skipping
 * numeric literals, operators, and rollup/math function names like `sum(...)`.
 */
export function extractThreadExprSymbolTokens(line: string, sliceStart: number, sliceEnd: number): ThreadTextSpan[] {
  const tokens: ThreadTextSpan[] = [];
  let i = sliceStart;

  while (i < sliceEnd) {
    const ch = line[i]!;
    const code = ch.charCodeAt(0);

    // Skip whitespace and punctuation/operators
    if (
      ch === " " ||
      ch === "\t" ||
      ch === "+" ||
      ch === "-" ||
      ch === "*" ||
      ch === "/" ||
      ch === "^" ||
      ch === "(" ||
      ch === ")" ||
      ch === "," ||
      ch === ";"
    ) {
      i++;
      continue;
    }

    // Skip numeric literals (e.g. 2, 0.5, 1.2e-3)
    const prevNotIdent = i === sliceStart || !isIdentContCode(line.charCodeAt(i - 1));
    if (prevNotIdent && isDigitCode(code)) {
      while (i < sliceEnd && (isDigitCode(line.charCodeAt(i)) || line[i] === ".")) {
        i++;
      }
      if (i < sliceEnd && (line[i] === "e" || line[i] === "E")) {
        let exp = i + 1;
        if (exp < sliceEnd && (line[exp] === "+" || line[exp] === "-")) exp++;
        const expDigits = exp;
        while (exp < sliceEnd && isDigitCode(line.charCodeAt(exp))) exp++;
        if (exp > expDigits) i = exp;
      }
      // Skip trailing unit suffix letters attached to a number? Only if pure digit-letter without :: or .
      continue;
    }

    if (isThreadsSpanCharStart(ch)) {
      const tokStart = i;
      i++;
      while (i < sliceEnd) {
        const cur = line[i]!;
        const curCode = cur.charCodeAt(0);
        if (isThreadsIdentChar(curCode)) {
          i++;
          continue;
        }
        // Allow `://` URI schemes like `cad://assy.step#100`
        if (cur === "/" && i > tokStart && line[i - 1] === ":" && line[i + 1] === "/") {
          i += 2;
          continue;
        }
        // Allow `/` inside URI path after `://`
        if (cur === "/" && line.slice(tokStart, i).includes("://")) {
          i++;
          continue;
        }
        // Allow hyphen inside filenames/identifiers like `my-part.scad::r` when followed by ident char
        if (cur === "-" && i + 1 < sliceEnd && isIdentContCode(line.charCodeAt(i + 1))) {
          i++;
          continue;
        }
        break;
      }

      let tokEnd = i;
      while (tokEnd > tokStart && (line[tokEnd - 1] === "." || line[tokEnd - 1] === ":")) {
        tokEnd--;
      }
      if (tokEnd > tokStart) {
        const text = line.slice(tokStart, tokEnd);
        // Skip function call names like `sum(`, `min(`, `max(`, `avg(`
        const afterTok = skipWs(line, tokEnd);
        const isCallFn =
          afterTok < sliceEnd &&
          line[afterTok] === "(" &&
          !text.includes("::") &&
          !text.includes(".") &&
          ROLLUP_AND_MATH_FNS.has(text.toLowerCase());
        if (!isCallFn) {
          tokens.push({ text, startChar: tokStart, endChar: tokEnd });
        }
      }
      continue;
    }

    i++;
  }

  return tokens;
}

function stripTrailingLineComment(line: string, start: number, end: number): number {
  let activeEnd = end;
  // Strip block/XML comment closers (`*/`, `-->`, `*)`) at the end of inline directive lines
  const trimmedRight = line.slice(start, activeEnd).replace(/\s+$/, "");
  activeEnd = start + trimmedRight.length;
  for (const closer of ["*/", "-->", "*)"]) {
    if (line.slice(start, activeEnd).endsWith(closer)) {
      activeEnd -= closer.length;
      const reTrim = line.slice(start, activeEnd).replace(/\s+$/, "");
      activeEnd = start + reTrim.length;
    }
  }

  // Strip trailing `// ...` or `# ...` comments (preserving `cad://` and `file.step::#10`)
  let bracketDepth = 0;
  for (let i = start; i < activeEnd; i++) {
    const ch = line[i]!;
    if (ch === "[") bracketDepth++;
    else if (ch === "]" && bracketDepth > 0) bracketDepth--;

    if (bracketDepth === 0) {
      if (ch === "/" && line[i + 1] === "/") {
        const prev = i > start ? line[i - 1] : " ";
        if (prev !== ":") {
          activeEnd = i;
          break;
        }
      }
      if (ch === "#" && i > start && /\s/.test(line[i - 1]!)) {
        const next = line[i + 1] ?? "";
        if (!isDigitCode(next.charCodeAt(0))) {
          activeEnd = i;
          break;
        }
      }
    }
  }

  while (activeEnd > start && /\s/.test(line[activeEnd - 1]!)) {
    activeEnd--;
  }
  return activeEnd;
}

function parseTrailingOptionBlocks(
  line: string,
  start: number,
  end: number,
): { exprEnd: number; blocks: ThreadOptionBlock[] } {
  const blocks: ThreadOptionBlock[] = [];
  let curEnd = end;

  while (curEnd > start) {
    while (curEnd > start && /\s/.test(line[curEnd - 1]!)) curEnd--;
    if (curEnd <= start || line[curEnd - 1] !== "]") break;

    const closeIdx = curEnd - 1;
    let openIdx = -1;
    for (let i = closeIdx - 1; i >= start; i--) {
      if (line[i] === "[") {
        openIdx = i;
        break;
      }
      if (line[i] === "]") break;
    }
    if (openIdx === -1) break;

    const inner = line.slice(openIdx + 1, closeIdx).trim();
    const normalized = inner.replace(/\s*=\s*/g, "=");
    const parts = normalized.split(/[\s,;]+/).filter(Boolean);
    const parsedOptions: Record<string, string> = {};
    let hasKnown = false;
    for (const part of parts) {
      const eq = part.indexOf("=");
      if (eq > 0) {
        const key = part.slice(0, eq).toLowerCase();
        const val = part.slice(eq + 1);
        parsedOptions[key] = val;
        if (KNOWN_THREAD_OPTION_KEYS.has(key)) hasKnown = true;
      }
    }
    if (!hasKnown && Object.keys(parsedOptions).length === 0) break;

    blocks.unshift({
      raw: line.slice(openIdx, closeIdx + 1),
      startChar: openIdx,
      endChar: closeIdx + 1,
      options: parsedOptions,
    });
    curEnd = openIdx;
  }

  while (curEnd > start && /\s/.test(line[curEnd - 1]!)) curEnd--;
  return { exprEnd: curEnd, blocks };
}

function findArrowInSlice(
  line: string,
  start: number,
  end: number,
): { kind: ThreadArrowKind; startChar: number; endChar: number } | null {
  const slice = line.slice(start, end);
  for (const kind of ["<->", "->", "<-"] as const) {
    const idx = slice.indexOf(kind);
    if (idx !== -1) {
      return {
        kind,
        startChar: start + idx,
        endChar: start + idx + kind.length,
      };
    }
  }
  return null;
}

/**
 * Parses a single `.threads` directive line (or the slice after `@thread:`) with exact UTF-16 character offsets.
 */
export function parseThreadsLine(
  rawLine: string,
  lineIndex: number,
  sliceStart = 0,
  skipCommentCheck = false,
): ParsedThreadLine | null {
  const cleanLine = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
  let start = sliceStart;
  while (start < cleanLine.length && (cleanLine[start] === " " || cleanLine[start] === "\t")) start++;
  if (start >= cleanLine.length) return null;

  if (!skipCommentCheck) {
    const restStart = cleanLine.slice(start);
    if (restStart.startsWith("#") || restStart.startsWith("//")) {
      return null;
    }
  }

  const activeEnd = stripTrailingLineComment(cleanLine, start, cleanLine.length);
  if (activeEnd <= start) return null;

  const { exprEnd, blocks } = parseTrailingOptionBlocks(cleanLine, start, activeEnd);
  const arrow = findArrowInSlice(cleanLine, start, exprEnd);
  if (!arrow) return null;

  let lhsStart = start;
  let lhsEnd = arrow.startChar;
  while (lhsStart < lhsEnd && /\s/.test(cleanLine[lhsStart]!)) lhsStart++;
  while (lhsEnd > lhsStart && /\s/.test(cleanLine[lhsEnd - 1]!)) lhsEnd--;

  let rhsStart = arrow.endChar;
  let rhsEnd = exprEnd;
  while (rhsStart < rhsEnd && /\s/.test(cleanLine[rhsStart]!)) rhsStart++;
  while (rhsEnd > rhsStart && /\s/.test(cleanLine[rhsEnd - 1]!)) rhsEnd--;

  if (lhsEnd <= lhsStart || rhsEnd <= rhsStart) return null;

  const lhsTargets = extractThreadExprSymbolTokens(cleanLine, lhsStart, lhsEnd);
  const rhsTargets = extractThreadExprSymbolTokens(cleanLine, rhsStart, rhsEnd);

  return {
    line: lineIndex,
    rawLine: cleanLine,
    lhs: {
      text: cleanLine.slice(lhsStart, lhsEnd),
      startChar: lhsStart,
      endChar: lhsEnd,
    },
    lhsTargets,
    arrow,
    rhsExpr: {
      text: cleanLine.slice(rhsStart, rhsEnd),
      startChar: rhsStart,
      endChar: rhsEnd,
    },
    rhsTarget: rhsTargets[0] ?? null,
    rhsTargets,
    options: blocks,
  };
}

/**
 * Parses all directive lines in a `.threads` document.
 */
export function parseThreadsDocument(docText: string): ParsedThreadLine[] {
  const lines = splitLines(docText);
  const parsed: ParsedThreadLine[] = [];
  for (let i = 0; i < lines.length; i++) {
    const entry = parseThreadsLine(lines[i]!, i);
    if (entry) parsed.push(entry);
  }
  return parsed;
}

function parseThreadDirectiveSliceOnLine(rawLine: string, lineIndex: number): ParsedThreadLine | null {
  const cleanLine = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
  const idx = cleanLine.toLowerCase().indexOf("@thread:");
  if (idx === -1) return null;
  const afterMarker = idx + "@thread:".length;
  const fullParsed = parseThreadsLine(cleanLine, lineIndex, afterMarker, true);
  if (fullParsed) return fullParsed;

  // Support shorthand `@thread: target` or `@thread: -> target` on comment lines
  const activeEnd = stripTrailingLineComment(cleanLine, afterMarker, cleanLine.length);
  const { exprEnd, blocks } = parseTrailingOptionBlocks(cleanLine, afterMarker, activeEnd);
  let rhsStart = afterMarker;
  while (rhsStart < exprEnd && /\s/.test(cleanLine[rhsStart]!)) rhsStart++;
  if (rhsStart >= exprEnd) return null;

  let arrowKind: ThreadArrowKind = "<->";
  let arrowStart = rhsStart;
  let arrowEnd = rhsStart;
  for (const op of ["<->", "->", "<-"] as const) {
    if (cleanLine.startsWith(op, rhsStart)) {
      arrowKind = op;
      arrowStart = rhsStart;
      arrowEnd = rhsStart + op.length;
      rhsStart = arrowEnd;
      while (rhsStart < exprEnd && /\s/.test(cleanLine[rhsStart]!)) rhsStart++;
      break;
    }
  }
  if (rhsStart >= exprEnd) return null;
  const rhsTargets = extractThreadExprSymbolTokens(cleanLine, rhsStart, exprEnd);
  if (rhsTargets.length === 0) return null;
  return {
    line: lineIndex,
    rawLine: cleanLine,
    lhs: { text: "", startChar: afterMarker, endChar: afterMarker },
    lhsTargets: [],
    arrow: { kind: arrowKind, startChar: arrowStart, endChar: arrowEnd },
    rhsExpr: { text: cleanLine.slice(rhsStart, exprEnd), startChar: rhsStart, endChar: exprEnd },
    rhsTarget: rhsTargets[0] ?? null,
    rhsTargets,
    options: blocks,
  };
}

function stripCommentsForScan(text: string): string {
  // Replace comments with spaces while keeping newlines and exact character offsets intact
  const chars = text.split("");
  let i = 0;
  let inString: string | null = null;
  while (i < chars.length) {
    const ch = chars[i]!;
    if (inString) {
      if (ch === "\\" && i + 1 < chars.length) {
        i += 2;
        continue;
      }
      if (ch === inString) inString = null;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = ch;
      i++;
      continue;
    }
    if (ch === "/" && chars[i + 1] === "/") {
      while (i < chars.length && chars[i] !== "\n") {
        chars[i] = " ";
        i++;
      }
      continue;
    }
    if (ch === "/" && chars[i + 1] === "*") {
      chars[i] = " ";
      chars[i + 1] = " ";
      i += 2;
      while (i < chars.length && !(chars[i] === "*" && chars[i + 1] === "/")) {
        if (chars[i] !== "\n") chars[i] = " ";
        i++;
      }
      if (i < chars.length) {
        chars[i] = " ";
        if (i + 1 < chars.length) chars[i + 1] = " ";
        i += 2;
      }
      continue;
    }
    if (ch === "#") {
      // In Python/INI/CFD/Threads `#` is a line comment, while in STEP `#123` is an entity ID
      if (!isDigitCode((chars[i + 1] ?? "").charCodeAt(0))) {
        while (i < chars.length && chars[i] !== "\n") {
          chars[i] = " ";
          i++;
        }
        continue;
      }
    }
    i++;
  }
  return chars.join("");
}

function findMatchingBrace(text: string, openIdx: number): number {
  let depth = 1;
  let i = openIdx + 1;
  while (i < text.length && depth > 0) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}") depth--;
    i++;
  }
  return depth === 0 ? i - 1 : text.length;
}

function findEscapedIdentSpan(
  text: string,
  ident: string,
  start = 0,
  end = text.length,
): { start: number; end: number } | null {
  if (!ident) return null;
  let i = start;
  while (i < end) {
    const idx = text.indexOf(ident, i);
    if (idx === -1 || idx + ident.length > end) return null;
    const prevOk = idx === 0 || !isIdentContCode(text.charCodeAt(idx - 1));
    const nextIdx = idx + ident.length;
    const nextOk = nextIdx >= text.length || !isIdentContCode(text.charCodeAt(nextIdx));
    if (prevOk && nextOk) {
      return { start: idx, end: nextIdx };
    }
    i = idx + 1;
  }
  return null;
}

function findDeclarationOffsetInText(
  rawText: string,
  uri: string,
  leafName: string,
  parentSegments: string[],
): { start: number; end: number } | null {
  const masked = stripCommentsForScan(rawText);
  const lowerUri = uri.toLowerCase();

  // 1. STEP entity reference `#123`
  if (/^#\d+$/.test(leafName) || /\.(step|stp|p21)$/i.test(lowerUri)) {
    const wanted = leafName.startsWith("#") ? leafName : `#${leafName}`;
    const entRe = new RegExp(`(^|\\n)\\s*(${wanted.replace("#", "\\#")})\\s*=`, "g");
    const m = entRe.exec(masked);
    if (m && m[2]) {
      const start = m.index + m[0].indexOf(m[2]);
      return { start, end: start + m[2].length };
    }
  }

  // 2. Scope-narrowed search if parent segments exist (e.g. `Shaft` in `CAD::Shaft.radius`)
  let scopeStart = 0;
  let scopeEnd = masked.length;
  for (const seg of parentSegments) {
    if (!seg) continue;
    const escaped = seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // SysML / braced block: `package Seg { ... }`, `part def Seg { ... }`, `part Seg { ... }`, `requirement def Seg { ... }`
    const bracedRe = new RegExp(
      `\\b(?:package|part\\s+def|part|block\\s+def|block|requirement\\s+def|requirement|action\\s+def|calc\\s+def|item\\s+def)\\s+${escaped}\\b[^{;]*\\{`,
      "g",
    );
    bracedRe.lastIndex = scopeStart;
    const bm = bracedRe.exec(masked);
    if (bm && bm.index < scopeEnd) {
      const braceIdx = bm.index + bm[0].length - 1;
      scopeStart = braceIdx + 1;
      scopeEnd = Math.min(scopeEnd, findMatchingBrace(masked, braceIdx));
      continue;
    }

    // Modelica block: `model Seg ... end Seg;` / `package Seg ... end Seg;`
    const moRe = new RegExp(`\\b(?:package|model|block|record|class|connector|function)\\s+${escaped}\\b`, "g");
    moRe.lastIndex = scopeStart;
    const mm = moRe.exec(masked);
    if (mm && mm.index < scopeEnd) {
      const endRe = new RegExp(`\\bend\\s+${escaped}\\b`);
      const em = endRe.exec(masked.slice(mm.index));
      scopeStart = mm.index + mm[0].length;
      if (em) {
        scopeEnd = Math.min(scopeEnd, mm.index + em.index);
      }
    }
  }

  const escapedLeaf = leafName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  const searchInRange = (rStart: number, rEnd: number): { start: number; end: number } | null => {
    const sub = masked.slice(rStart, rEnd);

    // SysML v2 attribute/part/in/out/ref/def declarations
    const sysmlDeclRe = new RegExp(
      `\\b(?:attribute|in|out|inout|ref|part|item|port|constraint|parameter|requirement|package)\\s+(?:def\\s+)?(${escapedLeaf})\\b`,
    );
    const sm = sysmlDeclRe.exec(sub);
    if (sm && sm[1]) {
      const idx = rStart + sm.index + sm[0].lastIndexOf(sm[1]);
      return { start: idx, end: idx + sm[1].length };
    }

    // Modelica declaration lines: `[parameter|constant|discrete|input|output|flow|stream]* Type <leaf>`
    const lines = splitLines(sub);
    let lineOffset = rStart;
    const moQuals = new Set([
      "parameter",
      "constant",
      "discrete",
      "input",
      "output",
      "flow",
      "stream",
      "replaceable",
      "redeclare",
      "final",
      "inner",
      "outer",
      "protected",
      "public",
    ]);
    for (const line of lines) {
      let pos = skipWs(line, 0);
      if (pos < line.length) {
        let tok = readIdentAt(line, pos);
        if (tok) {
          let hadQual = false;
          while (tok && moQuals.has(tok.token)) {
            hadQual = true;
            pos = skipWs(line, tok.next);
            tok = readIdentAt(line, pos);
          }
          if (tok) {
            if (
              (tok.token === "model" ||
                tok.token === "block" ||
                tok.token === "package" ||
                tok.token === "record" ||
                tok.token === "class") &&
              !hadQual
            ) {
              const namePos = skipWs(line, tok.next);
              const nameTok = readIdentAt(line, namePos);
              if (nameTok && nameTok.token === leafName) {
                return { start: lineOffset + namePos, end: lineOffset + nameTok.next };
              }
            } else {
              // Type specifier (possibly dotted like Modelica.SIunits.Length) followed by variable name
              let typeEnd = tok.next;
              while (typeEnd < line.length && (line[typeEnd] === "." || isIdentContCode(line.charCodeAt(typeEnd)))) {
                typeEnd++;
              }
              const afterType = skipWs(line, typeEnd);
              if (afterType > typeEnd) {
                const varTok = readIdentAt(line, afterType);
                if (varTok && varTok.token === leafName) {
                  return { start: lineOffset + afterType, end: lineOffset + varTok.next };
                }
              }
            }
          }
        }
      }
      lineOffset += line.length + 1;
    }

    // Assignment declaration (`<leaf> = ...` or `<leaf> := ...` or `<leaf> : ...`)
    const assignRe = new RegExp(`(?:^|[;\\n{])\\s*(${escapedLeaf})\\s*(?::?=|:)`, "m");
    const am = assignRe.exec(sub);
    if (am && am[1]) {
      const idx = rStart + am.index + am[0].indexOf(am[1]);
      return { start: idx, end: idx + am[1].length };
    }

    // SPICE `.param leaf=...`
    const spiceRe = new RegExp(`\\.param\\b[^\\n]*?\\b(${escapedLeaf})\\s*=`, "i");
    const spm = spiceRe.exec(sub);
    if (spm && spm[1]) {
      const idx = rStart + spm.index + spm[0].lastIndexOf(spm[1]);
      return { start: idx, end: idx + spm[1].length };
    }

    return null;
  };

  // Search narrowed scope first, then full masked document
  const scopedHit = searchInRange(scopeStart, scopeEnd);
  if (scopedHit) return scopedHit;
  if (scopeStart !== 0 || scopeEnd !== masked.length) {
    const fullHit = searchInRange(0, masked.length);
    if (fullHit) return fullHit;
  }

  return findEscapedIdentSpan(masked, leafName);
}

function doesTextMatchNamespacePrefix(text: string, prefix: string): number {
  if (!prefix) return 0;
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (new RegExp(`\\b(?:package|model|block|part\\s+def|class)\\s+${escaped}\\b`).test(text)) {
    return 3;
  }
  return 0;
}

function getDomainMatchScore(uri: string, prefix: string): number {
  const lowerPrefix = prefix.toLowerCase();
  const lowerUri = uri.toLowerCase();
  if (lowerPrefix === "cad" || lowerPrefix === "scad") {
    return /\.(scad|step|stp|p21|urdf)$/i.test(lowerUri) ? 2 : 0;
  }
  if (lowerPrefix === "sysml" || lowerPrefix === "sysml2") {
    return /\.(sysml|kerml)$/i.test(lowerUri) ? 2 : 0;
  }
  if (lowerPrefix === "modelica") {
    return /\.mo$/i.test(lowerUri) ? 2 : 0;
  }
  if (lowerPrefix === "fea") {
    return /\.(inp|bdf|fea)$/i.test(lowerUri) ? 2 : 0;
  }
  if (lowerPrefix === "cfd") {
    return /\.(cfd|foam|cfg)$/i.test(lowerUri) ? 2 : 0;
  }
  return 0;
}

function collectWorkspaceDocsFromContext(
  ctx:
    | ThreadsWorkspaceContext
    | Iterable<ThreadDocumentLike>
    | { all(): Iterable<ThreadDocumentLike> }
    | ThreadSymbolIndexLike
    | undefined,
): {
  docs: ThreadDocumentLike[];
  indices: ThreadSymbolIndexLike[];
  bridges: ReadonlyMap<string, LSPBridge>;
  trees: ReadonlyMap<string, { text?: string | undefined }>;
  currentUri?: string | undefined;
} {
  const emptyBridges = new Map<string, LSPBridge>();
  const emptyTrees = new Map<string, { text?: string | undefined }>();
  if (!ctx) {
    return { docs: [], indices: [], bridges: emptyBridges, trees: emptyTrees };
  }

  const docsMap = new Map<string, ThreadDocumentLike>();
  const addDocs = (list: ThreadDocumentLike[]) => {
    for (const d of list) {
      if (!d?.uri) continue;
      const key = normalizeDocUriKey(d.uri);
      if (!docsMap.has(key)) docsMap.set(key, d);
    }
  };

  if (typeof (ctx as { all?: unknown }).all === "function" || Symbol.iterator in Object(ctx)) {
    addDocs(normalizeDocumentList(ctx as Iterable<ThreadDocumentLike>));
    return { docs: Array.from(docsMap.values()), indices: [], bridges: emptyBridges, trees: emptyTrees };
  }

  if ("symbols" in ctx || "byName" in ctx) {
    return {
      docs: [],
      indices: [ctx as ThreadSymbolIndexLike],
      bridges: emptyBridges,
      trees: emptyTrees,
    };
  }

  const wc = ctx as ThreadsWorkspaceContext;
  addDocs(normalizeDocumentList(wc.documents));
  addDocs(normalizeDocumentList(wc.openDocs));
  if (wc.documentTrees) {
    for (const [uri, entry] of wc.documentTrees.entries()) {
      if (entry?.text) addDocs([{ uri, text: entry.text }]);
    }
  }

  const indices: ThreadSymbolIndexLike[] = [];
  if (wc.unifiedIndex) indices.push(wc.unifiedIndex);
  if (wc.workspaceIndices) {
    const iter =
      wc.workspaceIndices instanceof Map || typeof (wc.workspaceIndices as Map<string, unknown>).values === "function"
        ? (wc.workspaceIndices as ReadonlyMap<string, ThreadSymbolIndexLike | null | undefined>).values()
        : (wc.workspaceIndices as Iterable<ThreadSymbolIndexLike | null | undefined>);
    for (const idx of iter) {
      if (idx && !indices.includes(idx)) indices.push(idx);
    }
  }

  return {
    docs: Array.from(docsMap.values()),
    indices,
    bridges: wc.documentLSPBridges ?? emptyBridges,
    trees: wc.documentTrees ?? emptyTrees,
    currentUri: wc.currentUri,
  };
}

/**
 * Resolves Go-to-Definition for a symbol under the cursor in a `.threads` file or inside a `@thread:` directive.
 */
export function resolveThreadsDefinitionLocation(
  docText: string,
  position: Position,
  workspaceDocsOrIndex:
    | ThreadsWorkspaceContext
    | Iterable<ThreadDocumentLike>
    | { all(): Iterable<ThreadDocumentLike> }
    | ThreadSymbolIndexLike
    | undefined,
): Location | null {
  const lines = splitLines(docText);
  const rawLine = lines[position.line];
  if (rawLine === undefined) return null;

  const isThreadCommentLine = rawLine.toLowerCase().includes("@thread:");
  const parsed = isThreadCommentLine
    ? parseThreadDirectiveSliceOnLine(rawLine, position.line)
    : parseThreadsLine(rawLine, position.line);

  let targetExpr: string | undefined;
  if (parsed) {
    const allSpans = [...parsed.lhsTargets, ...parsed.rhsTargets];
    const hit = allSpans.find((s) => position.character >= s.startChar && position.character <= s.endChar);
    if (hit) {
      targetExpr = hit.text;
    } else if (
      parsed.lhs.text &&
      position.character >= parsed.lhs.startChar &&
      position.character <= parsed.lhs.endChar
    ) {
      targetExpr = parsed.lhs.text;
    }
  }

  if (!targetExpr) {
    const offset = positionToOffset(docText, position);
    const tok = extractQualifiedTokenAtOffset(docText, offset, true);
    if (tok.token) targetExpr = tok.token;
  }

  if (!targetExpr) return null;

  const { docs, indices, bridges, trees, currentUri } = collectWorkspaceDocsFromContext(workspaceDocsOrIndex);
  const cleanExpr = targetExpr.trim();
  const colonIdx = cleanExpr.indexOf("::");
  const prefix = colonIdx > 0 ? cleanExpr.slice(0, colonIdx).trim() : "";
  const memberPath = colonIdx > 0 ? cleanExpr.slice(colonIdx + 2).trim() : cleanExpr;
  const leafName = extractLeafSymbolName(cleanExpr);
  const memberParts = memberPath.split(/::|\./).filter(Boolean);
  const parentSegments = [
    ...(prefix && !/\.[a-z0-9]+$/i.test(prefix) ? [prefix] : []),
    ...memberParts.slice(0, Math.max(0, memberParts.length - 1)),
  ];

  // 1. Score and search open workspace documents (excluding `.threads` sidecars)
  const scoredDocs: Array<{ doc: ThreadDocumentLike; text: string; score: number }> = [];
  for (const doc of docs) {
    if (doc.uri.toLowerCase().endsWith(".threads")) continue;
    const text = getDocText(doc);
    if (!text) continue;
    const base = uriBasename(doc.uri);
    const stem = base.replace(/\.[^.]+$/, "");
    let score = 0;

    if (prefix) {
      if (base.toLowerCase() === prefix.toLowerCase()) score += 100;
      else if (stem.toLowerCase() === prefix.toLowerCase()) score += 60;
      else if (/\.[a-z0-9]+$/i.test(prefix)) {
        // Explicit `file.ext::param` that does not match this file
        continue;
      }
      score += doesTextMatchNamespacePrefix(text, prefix) * 15;
      score += getDomainMatchScore(doc.uri, prefix) * 10;
    } else if (currentUri && doc.uri === currentUri) {
      score += 20;
    }

    for (const seg of memberParts.slice(0, -1)) {
      if (new RegExp(`\\b${seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(text)) {
        score += 25;
      }
    }
    if (new RegExp(`\\b${leafName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(text)) {
      score += 5;
    } else if (leafName.startsWith("#") && text.includes(leafName)) {
      score += 5;
    }

    if (score > 0) {
      scoredDocs.push({ doc, text, score });
    }
  }

  scoredDocs.sort((a, b) => b.score - a.score);

  for (const { doc, text } of scoredDocs) {
    // Check SymbolIndex entries inside this matched document first
    for (const idx of indices) {
      const ids = idx.byName?.get(leafName) ?? idx.byName?.get(cleanExpr) ?? [];
      for (const id of ids) {
        const entry = idx.symbols?.get(id);
        if (
          entry &&
          entry.resourceId &&
          normalizeDocUriKey(entry.resourceId) === normalizeDocUriKey(doc.uri) &&
          entry.kind !== "Reference"
        ) {
          const declHit = findDeclarationOffsetInText(text, doc.uri, leafName, parentSegments);
          if (declHit) {
            const posIndex = new PositionIndex(text);
            return {
              uri: doc.uri,
              range: posIndex.rangeFromOffsets(declHit.start, declHit.end),
            };
          }
          const loc = symbolEntryToLocation(entry, bridges, trees);
          if (loc) return loc;
        }
      }
    }

    const span = findDeclarationOffsetInText(text, doc.uri, leafName, parentSegments);
    if (span) {
      const posIndex = new PositionIndex(text);
      return {
        uri: doc.uri,
        range: posIndex.rangeFromOffsets(span.start, span.end),
      };
    }
  }

  // 2. Fallback to UnifiedWorkspace SymbolIndex (for indexed files not currently in openDocs)
  for (const idx of indices) {
    const ids = idx.byName?.get(leafName) ?? idx.byName?.get(cleanExpr) ?? [];
    for (const id of ids) {
      const entry = idx.symbols?.get(id);
      if (!entry || !entry.resourceId || entry.resourceId.toLowerCase().endsWith(".threads")) continue;
      if (entry.kind === "Reference") continue;
      if (prefix && /\.[a-z0-9]+$/i.test(prefix)) {
        const base = uriBasename(entry.resourceId).toLowerCase();
        if (base !== prefix.toLowerCase()) continue;
      }
      const loc = symbolEntryToLocation(entry, bridges, trees);
      if (loc) return loc;
    }
  }

  return null;
}

interface ExtractedWorkspaceSymbol {
  fileName: string;
  paramName: string;
  qualifiedName?: string | undefined;
  detail: string;
}

function extractWorkspaceSymbolsForCompletion(
  openDocs: Iterable<ThreadDocumentLike>,
  unifiedIndex?: ThreadSymbolIndexLike | null,
): ExtractedWorkspaceSymbol[] {
  const results: ExtractedWorkspaceSymbol[] = [];
  const seen = new Set<string>();
  const pushItem = (item: ExtractedWorkspaceSymbol) => {
    const key = `${item.fileName}::${item.paramName}|${item.qualifiedName ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    results.push(item);
  };

  for (const doc of openDocs) {
    if (!doc?.uri || doc.uri.toLowerCase().endsWith(".threads")) continue;
    const text = getDocText(doc);
    if (!text) continue;
    const fileName = uriBasename(doc.uri);
    const masked = stripCommentsForScan(text);
    const lines = splitLines(masked);

    let currentPkg = "";
    let currentClass = "";
    for (const line of lines) {
      const pkgM = /^\s*package\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(line);
      if (pkgM && pkgM[1]) {
        currentPkg = pkgM[1];
        continue;
      }
      const clsM =
        /^\s*(?:abstract\s+)?(?:model|block|record|class|part\s+def|part|requirement\s+def|requirement)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(
          line,
        );
      if (clsM && clsM[1]) {
        currentClass = clsM[1];
        continue;
      }

      // SysML attribute: `attribute foo ...`
      const attrM = /^\s*(?:attribute|in|out|inout|ref)\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(line);
      if (attrM && attrM[1]) {
        const paramName = attrM[1];
        const qName =
          currentPkg && currentClass
            ? `${currentPkg}::${currentClass}.${paramName}`
            : currentClass
              ? `${currentClass}.${paramName}`
              : currentPkg
                ? `${currentPkg}::${paramName}`
                : undefined;
        pushItem({ fileName, paramName, qualifiedName: qName, detail: `Attribute in ${fileName}` });
        continue;
      }

      // Modelica declaration: `parameter Real r = 1;`
      const moM =
        /^\s*(?:(?:parameter|constant|discrete|input|output|flow|stream)\s+)*(?:Real|Integer|Boolean|[A-Z][A-Za-z0-9_.]*)\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(
          line,
        );
      if (moM && moM[1] && !["model", "block", "package", "end", "equation", "algorithm"].includes(moM[1])) {
        const paramName = moM[1];
        const qName =
          currentPkg && currentClass
            ? `${currentPkg}::${currentClass}.${paramName}`
            : currentClass
              ? `${currentClass}.${paramName}`
              : undefined;
        pushItem({ fileName, paramName, qualifiedName: qName, detail: `Parameter in ${fileName}` });
        continue;
      }

      // Generic assignment (`r = 12;` or `.param r = 12`)
      const spM = /^\s*\.param\s+([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
      if (spM && spM[1]) {
        pushItem({ fileName, paramName: spM[1], detail: `SPICE parameter in ${fileName}` });
        continue;
      }

      const eqM = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
      if (eqM && eqM[1]) {
        const paramName = eqM[1];
        const qName = currentClass ? `${currentClass}.${paramName}` : undefined;
        pushItem({ fileName, paramName, qualifiedName: qName, detail: `Variable in ${fileName}` });
      }
    }
  }

  if (unifiedIndex?.symbols) {
    for (const entry of unifiedIndex.symbols.values()) {
      if (!entry?.name || !entry.resourceId) continue;
      if (entry.resourceId.toLowerCase().endsWith(".threads")) continue;
      if (/^(?:builtin|modelica|sysml2):\/\//i.test(entry.resourceId)) continue;
      if (entry.kind === "Reference" || entry.kind === "ConnectEquation" || entry.kind === "FunctionCall") continue;
      if (
        entry.kind === "Component" ||
        entry.kind === "Usage" ||
        entry.kind === "AttributeUsage" ||
        entry.kind === "Parameter" ||
        entry.kind === "Var"
      ) {
        const fileName = uriBasename(entry.resourceId);
        let qName: string | undefined;
        if (entry.parentId != null) {
          const parent = unifiedIndex.symbols.get(entry.parentId);
          if (parent?.name) {
            const grand = parent.parentId != null ? unifiedIndex.symbols.get(parent.parentId) : undefined;
            qName = grand?.name ? `${grand.name}::${parent.name}.${entry.name}` : `${parent.name}.${entry.name}`;
          }
        }
        pushItem({
          fileName,
          paramName: entry.name,
          qualifiedName: qName,
          detail: `${entry.kind} in ${fileName}`,
        });
      }
    }
  }

  return results;
}

const THREAD_OPTION_COMPLETIONS: Array<{
  label: string;
  insertText: string;
  snippet?: boolean;
  detail: string;
}> = [
  { label: "[tol=1%]", insertText: "[tol=${1:1}%]", snippet: true, detail: "Relative tolerance (percentage)" },
  { label: "[abs_tol=0.1]", insertText: "[abs_tol=${1:0.1}]", snippet: true, detail: "Absolute tolerance" },
  { label: "[policy=auto]", insertText: "[policy=auto]", detail: "Auto-propagate upstream edits" },
  { label: "[policy=approve]", insertText: "[policy=approve]", detail: "Require explicit approval on drift" },
  { label: "[policy=locked]", insertText: "[policy=locked]", detail: "Reject modifications to linked targets" },
  { label: "[variant=]", insertText: "[variant=${1:default}]", snippet: true, detail: "Design variant filter" },
  { label: "[rel=verifies]", insertText: "[rel=verifies]", detail: "Verification relationship" },
  { label: "[rel=satisfies]", insertText: "[rel=satisfies]", detail: "Requirement satisfaction relationship" },
  { label: "[rel=calibrates]", insertText: "[rel=calibrates]", detail: "Model calibration relationship" },
];

const THREAD_ROLLUP_COMPLETIONS: Array<{ label: string; insertText: string; detail: string }> = [
  { label: "sum()", insertText: "sum($1)", detail: "Sum of linked parameters" },
  { label: "min()", insertText: "min($1)", detail: "Minimum of linked parameters" },
  { label: "max()", insertText: "max($1)", detail: "Maximum of linked parameters" },
  { label: "avg()", insertText: "avg($1)", detail: "Average of linked parameters" },
];

const THREAD_ARROW_COMPLETIONS: Array<{ label: string; detail: string }> = [
  { label: "->", detail: "Unidirectional: LHS drives RHS" },
  { label: "<-", detail: "Unidirectional: RHS drives LHS" },
  { label: "<->", detail: "Bidirectional equality constraint" },
];

/**
 * Generates completion items inside `.threads` files or after `@thread:` on a line.
 */
export function getThreadsCompletions(
  docText: string,
  position: Position,
  openDocs: Iterable<ThreadDocumentLike> | { all(): Iterable<ThreadDocumentLike> },
  unifiedIndex?: ThreadSymbolIndexLike | null,
): CompletionItem[] {
  const lines = splitLines(docText);
  const rawLine = lines[position.line] ?? "";
  const prefix = rawLine.slice(0, position.character);
  const threadIdx = prefix.toLowerCase().indexOf("@thread:");
  const activePrefix = threadIdx >= 0 ? prefix.slice(threadIdx + "@thread:".length) : prefix;
  const trimmedPrefix = activePrefix.trimStart();

  // Do not suggest inside pure comment lines unless `@thread:` is present
  if (threadIdx === -1 && (trimmedPrefix.startsWith("#") || trimmedPrefix.startsWith("//"))) {
    return [];
  }

  const docsList = normalizeDocumentList(openDocs);
  const symbols = extractWorkspaceSymbolsForCompletion(docsList, unifiedIndex);
  const items: CompletionItem[] = [];
  const seenLabels = new Set<string>();

  const hasArrow = /(<->|->|<-)/.test(activePrefix);
  const lastBracketOpen = activePrefix.lastIndexOf("[");
  const lastBracketClose = activePrefix.lastIndexOf("]");
  const insideBracket = lastBracketOpen > lastBracketClose;

  const pushSymbolCompletions = (sortPrefix: string) => {
    for (const sym of symbols) {
      const fileRef = `${sym.fileName}::${sym.paramName}`;
      if (!seenLabels.has(fileRef)) {
        seenLabels.add(fileRef);
        items.push({
          label: fileRef,
          kind: CompletionItemKind.Variable,
          detail: sym.detail,
          sortText: `${sortPrefix}0_${fileRef}`,
        });
      }
      if (sym.qualifiedName && !seenLabels.has(sym.qualifiedName)) {
        seenLabels.add(sym.qualifiedName);
        items.push({
          label: sym.qualifiedName,
          kind: CompletionItemKind.Field,
          detail: sym.detail,
          sortText: `${sortPrefix}1_${sym.qualifiedName}`,
        });
      }
    }
  };

  const pushOptionCompletions = (sortPrefix: string) => {
    const restOfLine = rawLine.slice(position.character);
    const hasClosingBracket = insideBracket && /^\s*\]/.test(restOfLine);
    for (const opt of THREAD_OPTION_COMPLETIONS) {
      if (seenLabels.has(opt.label)) continue;
      seenLabels.add(opt.label);
      let insertText = opt.insertText;
      if (insideBracket) {
        insertText = insertText.replace(/^\[/, "");
        if (hasClosingBracket) insertText = insertText.replace(/\]$/, "");
      }
      items.push({
        label: opt.label,
        kind: CompletionItemKind.Property,
        detail: opt.detail,
        filterText: insideBracket ? opt.label.slice(1, -1) : opt.label,
        insertText,
        ...(opt.snippet ? { insertTextFormat: InsertTextFormat.Snippet } : {}),
        sortText: `${sortPrefix}_${opt.label}`,
      });
    }
  };

  const pushArrowCompletions = (sortPrefix: string) => {
    for (const arr of THREAD_ARROW_COMPLETIONS) {
      if (seenLabels.has(arr.label)) continue;
      seenLabels.add(arr.label);
      items.push({
        label: arr.label,
        kind: CompletionItemKind.Operator,
        detail: arr.detail,
        sortText: `${sortPrefix}_${arr.label}`,
      });
    }
  };

  const pushRollupCompletions = (sortPrefix: string) => {
    for (const fn of THREAD_ROLLUP_COMPLETIONS) {
      if (seenLabels.has(fn.label)) continue;
      seenLabels.add(fn.label);
      items.push({
        label: fn.label,
        kind: CompletionItemKind.Function,
        detail: fn.detail,
        insertText: fn.insertText,
        insertTextFormat: InsertTextFormat.Snippet,
        sortText: `${sortPrefix}_${fn.label}`,
      });
    }
  };

  if (insideBracket) {
    pushOptionCompletions("0");
    return items;
  }

  if (!hasArrow) {
    const hasLhsToken = /\S+\s+$/.test(activePrefix);
    if (hasLhsToken) {
      pushArrowCompletions("0");
      pushSymbolCompletions("1");
      pushOptionCompletions("2");
    } else {
      pushSymbolCompletions("0");
      pushArrowCompletions("1");
      pushRollupCompletions("2");
      pushOptionCompletions("3");
    }
    return items;
  }

  // After an arrow: suggest RHS workspace symbols, rollup functions, and trailing bracket options
  pushSymbolCompletions("0");
  pushRollupCompletions("1");
  pushOptionCompletions("2");
  return items;
}

type VariableLinkWithOptionalLine = GenericVariableLink & {
  line?: number | undefined;
  status: "SAT" | "UNSAT" | "STALE";
};

function matchDirectiveToVariableLink(
  dir: ParsedThreadLine,
  links: VariableLinkWithOptionalLine[],
  usedIndices: Set<number>,
): VariableLinkWithOptionalLine | undefined {
  const lhsLeaf = extractLeafSymbolName(dir.lhs.text).toLowerCase();
  const rhsLeaves = dir.rhsTargets.map((t) => extractLeafSymbolName(t.text).toLowerCase());

  let bestIdx = -1;
  let bestScore = -1;

  for (let i = 0; i < links.length; i++) {
    if (usedIndices.has(i)) continue;
    const link = links[i]!;
    let score = 0;

    if (typeof link.line === "number" && link.line === dir.line + 1) {
      score += 100;
    }
    if (link.bindingMechanism === "sidecar") {
      score += 10;
    }

    const linkSymLower = link.symbol.toLowerCase();
    const linkCanonLeaf = extractLeafSymbolName(link.canonicalFqn).toLowerCase();
    if (linkSymLower === lhsLeaf || linkCanonLeaf === lhsLeaf) {
      score += 30;
    }

    const rhsDomainFqn = link.domainBindings?.[1]?.fqn?.toLowerCase() ?? "";
    const rhsDomainLeaf = rhsDomainFqn ? extractLeafSymbolName(rhsDomainFqn) : "";
    const labelLower = link.label.toLowerCase();
    if (rhsLeaves.some((rl) => rl && (rl === rhsDomainLeaf || labelLower.includes(rl)))) {
      score += 25;
    }

    if (score > bestScore && score >= 30) {
      bestScore = score;
      bestIdx = i;
    }
  }

  if (bestIdx >= 0) {
    usedIndices.add(bestIdx);
    return links[bestIdx];
  }
  return undefined;
}

/**
 * Evaluates a `.threads` file alongside open workspace documents and returns end-of-line InlayHints
 * indicating SAT (`✓`), STALE (`⏳`), or UNSAT (`⚠`) status.
 */
export function getThreadsInlayHints(
  uri: string,
  docText: string,
  openDocs: Iterable<ThreadDocumentLike> | { all(): Iterable<ThreadDocumentLike> },
  range?: Range,
): InlayHint[] {
  const directives = parseThreadsDocument(docText);
  if (directives.length === 0) return [];

  const docsList = normalizeDocumentList(openDocs);
  const filesByUri = new Map<string, GenericWorkspaceFile>();
  const uriKey = normalizeDocUriKey(uri);
  filesByUri.set(uriKey, {
    uri,
    fileName: uriBasename(uri),
    content: docText,
  });

  for (const d of docsList) {
    if (!d?.uri) continue;
    const key = normalizeDocUriKey(d.uri);
    if (filesByUri.has(key)) continue;
    const content = getDocText(d);
    if (typeof content !== "string" || !content.trim()) continue;
    filesByUri.set(key, {
      uri: d.uri,
      fileName: uriBasename(d.uri),
      content,
    });
  }

  let evalResult: GenericDigitalThreadResult | null = null;
  try {
    evalResult = evaluateGenericDigitalThread(Array.from(filesByUri.values()));
  } catch {
    return [];
  }

  const links = (evalResult?.variableLinks ?? []) as VariableLinkWithOptionalLine[];
  const usedIndices = new Set<number>();
  const hints: InlayHint[] = [];

  for (const dir of directives) {
    const matched = matchDirectiveToVariableLink(dir, links, usedIndices);
    if (!matched) continue;
    if (range && (dir.line < range.start.line || dir.line > range.end.line)) continue;

    const status = matched.status as string;
    let label: string;
    if (status === "SAT") {
      const lhsVal = matched.valueFormatted?.trim();
      const rhsVal = matched.boundsFormatted?.replace(/^==\s*/, "").trim();
      label = lhsVal && rhsVal ? ` ✓ ${lhsVal} == ${rhsVal}` : " ✓ Aligned";
    } else if (status === "STALE") {
      label = ` ⏳ STALE (${matched.marginText || "pending"})`;
    } else {
      label = ` ⚠ ${matched.marginText || "Drift detected"}`;
    }

    hints.push({
      position: Position.create(dir.line, dir.rawLine.length),
      label,
      kind: InlayHintKind.Type,
      paddingLeft: true,
      tooltip: `${matched.label} (${matched.sourceDomain} ↔ ${matched.targetDomains.join(", ")})`,
    });
  }

  return hints;
}

function matchEndIdentifierOffset(token: string, oldName: string): number {
  if (!token || !oldName) return -1;
  if (token === oldName) return 0;
  if (token.endsWith(`::${oldName}`) || token.endsWith(`.${oldName}`)) {
    return token.length - oldName.length;
  }
  return -1;
}

function shouldRenameTokenForTarget(token: string, targetUri: string): boolean {
  if (!targetUri || targetUri.toLowerCase().endsWith(".threads")) return true;
  const colonIdx = token.indexOf("::");
  if (colonIdx <= 0) return true;
  const prefix = token.slice(0, colonIdx).trim();
  if (/\.[a-z0-9]+$/i.test(prefix)) {
    return prefix.toLowerCase() === uriBasename(targetUri).toLowerCase();
  }
  return true;
}

/**
 * Collects cross-file rename edits for `oldName` -> `newName` across open `.threads` files,
 * `@thread:` comment directives, and Modelica `annotation(__modelscript(thread = ...))` clauses.
 */
export function collectThreadRenameEdits(
  oldName: string,
  newName: string,
  targetUri: string,
  openDocs: Iterable<ThreadDocumentLike> | { all(): Iterable<ThreadDocumentLike> },
  workspaceRootDocs?: Iterable<ThreadDocumentLike> | { all(): Iterable<ThreadDocumentLike> },
): Record<string, TextEdit[]> {
  if (!oldName || !newName || oldName === newName) return {};

  const allDocsMap = new Map<string, ThreadDocumentLike>();
  for (const d of [...normalizeDocumentList(openDocs), ...normalizeDocumentList(workspaceRootDocs)]) {
    if (!d?.uri) continue;
    const key = normalizeDocUriKey(d.uri);
    if (!allDocsMap.has(key)) allDocsMap.set(key, d);
  }

  const changes: Record<string, TextEdit[]> = {};
  const seen = new Set<string>();

  const pushEdit = (uri: string, line: number, startChar: number, endChar: number) => {
    const key = `${uri}:${line}:${startChar}:${endChar}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (!changes[uri]) changes[uri] = [];
    changes[uri].push({
      range: {
        start: { line, character: startChar },
        end: { line, character: endChar },
      },
      newText: newName,
    });
  };

  const processSpansOnLine = (uri: string, lineIdx: number, spans: ThreadTextSpan[]) => {
    for (const span of spans) {
      if (!shouldRenameTokenForTarget(span.text, targetUri)) continue;
      const relOff = matchEndIdentifierOffset(span.text, oldName);
      if (relOff >= 0) {
        const s = span.startChar + relOff;
        pushEdit(uri, lineIdx, s, s + oldName.length);
      }
    }
  };

  for (const doc of allDocsMap.values()) {
    const text = getDocText(doc);
    if (!text) continue;
    const isThreadsFile = doc.uri.toLowerCase().endsWith(".threads");
    const lines = splitLines(text);

    for (let i = 0; i < lines.length; i++) {
      const rawLine = lines[i]!;
      const cleanLine = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;

      if (isThreadsFile) {
        const parsed = parseThreadsLine(cleanLine, i);
        if (parsed) {
          processSpansOnLine(doc.uri, i, [...parsed.lhsTargets, ...parsed.rhsTargets]);
        }
        continue;
      }

      if (cleanLine.toLowerCase().includes("@thread:")) {
        const parsed = parseThreadDirectiveSliceOnLine(cleanLine, i);
        if (parsed) {
          processSpansOnLine(doc.uri, i, [...parsed.lhsTargets, ...parsed.rhsTargets]);
        }
      }

      // Scan `annotation(__modelscript(thread = "..."))` and `annotation(__modelscript.thread = "...")`
      if (cleanLine.includes("__modelscript") && cleanLine.includes("thread")) {
        const quoteRe = /thread\s*=\s*(?:"([^"]+)"|'([^']+)')/g;
        let qm: RegExpExecArray | null;
        while ((qm = quoteRe.exec(cleanLine)) !== null) {
          const inner = qm[1] ?? qm[2] ?? "";
          if (!inner) continue;
          const quoteChar = qm[1] !== undefined ? '"' : "'";
          const innerStart = qm.index + qm[0].indexOf(quoteChar) + 1;
          const innerEnd = innerStart + inner.length;
          const { exprEnd } = parseTrailingOptionBlocks(cleanLine, innerStart, innerEnd);
          let scanStart = innerStart;
          for (const op of ["<->", "->", "<-"] as const) {
            const opIdx = cleanLine.slice(scanStart, exprEnd).indexOf(op);
            if (opIdx !== -1) {
              const lhsTokens = extractThreadExprSymbolTokens(cleanLine, scanStart, scanStart + opIdx);
              const rhsTokens = extractThreadExprSymbolTokens(cleanLine, scanStart + opIdx + op.length, exprEnd);
              processSpansOnLine(doc.uri, i, [...lhsTokens, ...rhsTokens]);
              scanStart = exprEnd;
              break;
            }
          }
          if (scanStart < exprEnd) {
            const tokens = extractThreadExprSymbolTokens(cleanLine, scanStart, exprEnd);
            processSpansOnLine(doc.uri, i, tokens);
          }
        }
      }
    }
  }

  return changes;
}

/**
 * Fallback linear sensitivity evaluator used only when `@modelscript/runtime` has not yet been
 * rebuilt with Track 2's `computeThreadSensitivities`. Once `computeThreadSensitivities` is
 * exported by `@modelscript/runtime`, `hoverProvider` invokes it directly.
 */
function computeFallbackThreadSensitivities(
  files: GenericWorkspaceFile[],
  targetParam: string,
): ThreadSensitivityInfo[] {
  const reqMatches: Array<{ reqId: string; attr: string; op: string; limit: number }> = [];
  const paramVals = new Map<string, number>();

  for (const f of files) {
    if (f.fileName.toLowerCase().endsWith(".sysml") || f.fileName.toLowerCase().endsWith(".kerml")) {
      const reqBlockRe = /requirement\s+def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{([^}]*)\}/g;
      let rm: RegExpExecArray | null;
      while ((rm = reqBlockRe.exec(f.content)) !== null) {
        const reqId = rm[1]!;
        const body = rm[2]!;
        const cmpRe = /\b([A-Za-z_][A-Za-z0-9_.]*)\s*(<=|>=|<|>)\s*(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
        let cm: RegExpExecArray | null;
        while ((cm = cmpRe.exec(body)) !== null) {
          const limit = Number.parseFloat(cm[3]!);
          if (Number.isFinite(limit)) {
            reqMatches.push({ reqId, attr: cm[1]!, op: cm[2]!, limit });
          }
        }
      }
    }

    const lines = splitLines(stripCommentsForScan(f.content));
    for (const line of lines) {
      const m = /(?:^|\s)([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(line);
      if (m && m[1] && m[2]) {
        const val = Number.parseFloat(m[2]);
        if (Number.isFinite(val)) paramVals.set(m[1], val);
      }
    }
  }

  if (reqMatches.length === 0) return [];

  let res: GenericDigitalThreadResult;
  try {
    res = evaluateGenericDigitalThread(files);
  } catch {
    return [];
  }

  const targetLower = targetParam.toLowerCase();
  const relatedAttrs = new Set<string>([targetLower]);
  const scaleByAttr = new Map<string, number>();
  scaleByAttr.set(targetLower, 1);

  for (const d of res.directiveLinks ?? []) {
    const lhsLeaf = extractLeafSymbolName(d.sourceExpr).toLowerCase();
    const rhsLeaf = extractLeafSymbolName(d.targetExpr).toLowerCase();
    const scale = d.transform?.scale ?? 1;
    if (rhsLeaf === targetLower) {
      relatedAttrs.add(lhsLeaf);
      scaleByAttr.set(lhsLeaf, scale);
    } else if (lhsLeaf === targetLower) {
      relatedAttrs.add(rhsLeaf);
      scaleByAttr.set(rhsLeaf, Math.abs(scale) > 1e-12 ? 1 / scale : 1);
    }
  }

  const out: ThreadSensitivityInfo[] = [];
  for (const req of reqMatches) {
    const attrLeaf = extractLeafSymbolName(req.attr).toLowerCase();
    if (!relatedAttrs.has(attrLeaf)) continue;
    const scale = scaleByAttr.get(attrLeaf) ?? 1;
    const sign = req.op === "<=" || req.op === "<" ? -1 : 1;
    const sensitivity = sign * scale;
    const sensText = Number(sensitivity.toPrecision(4)).toString();
    out.push({
      param: targetParam,
      requirementId: req.reqId,
      sensitivity,
      formatted: `∂(${req.reqId}.margin)/∂(${targetParam}) = ${sensText}`,
    });
  }
  return out;
}

function normalizeSensitivityEntries(raw: unknown, targetParam: string): ThreadSensitivityInfo[] {
  let list: unknown[] = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (raw && typeof raw === "object") {
    const rec = raw as Record<string, unknown>;
    if (Array.isArray(rec["sensitivities"])) list = rec["sensitivities"];
    else if (Array.isArray(rec["entries"])) list = rec["entries"];
    else if (Array.isArray(rec["items"])) list = rec["items"];
    else if (raw instanceof Map) list = Array.from(raw.values());
  }

  const targetLeafLower = extractLeafSymbolName(targetParam).toLowerCase();
  const out: ThreadSensitivityInfo[] = [];

  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const rawParam =
      (typeof obj["param"] === "string" && obj["param"]) ||
      (typeof obj["paramName"] === "string" && obj["paramName"]) ||
      (typeof obj["parameter"] === "string" && obj["parameter"]) ||
      (typeof obj["paramFqn"] === "string" && obj["paramFqn"]) ||
      (typeof obj["symbol"] === "string" && obj["symbol"]) ||
      (typeof obj["name"] === "string" && obj["name"]) ||
      "";
    if (rawParam) {
      const pLeaf = extractLeafSymbolName(rawParam).toLowerCase();
      if (pLeaf !== targetLeafLower && rawParam.toLowerCase() !== targetLeafLower) continue;
    }

    const reqId =
      (typeof obj["requirementId"] === "string" && obj["requirementId"]) ||
      (typeof obj["requirement"] === "string" && obj["requirement"]) ||
      (typeof obj["reqId"] === "string" && obj["reqId"]) ||
      (typeof obj["targetAttribute"] === "string" && obj["targetAttribute"]) ||
      (typeof obj["marginName"] === "string" && obj["marginName"]) ||
      "margin";

    const numVal =
      obj["sensitivity"] ?? obj["dMarginDParam"] ?? obj["derivative"] ?? obj["partial"] ?? obj["slope"] ?? obj["value"];
    const sensitivity = typeof numVal === "number" && Number.isFinite(numVal) ? numVal : 0;
    const preformatted =
      (typeof obj["formatted"] === "string" && obj["formatted"]) ||
      (typeof obj["label"] === "string" && obj["label"]) ||
      "";
    const paramLabel = rawParam ? extractLeafSymbolName(rawParam) : targetParam;
    const sensStr =
      typeof numVal === "number" && Number.isFinite(numVal)
        ? Number(numVal.toPrecision(4)).toString()
        : String(numVal ?? "0");
    const formatted = preformatted || `∂(${reqId})/∂(${paramLabel}) = ${sensStr}`;

    out.push({
      param: paramLabel,
      requirementId: reqId,
      sensitivity,
      formatted,
    });
  }

  return out;
}

/**
 * Safely computes Digital Thread requirement sensitivities for `targetParam` across open workspace files.
 */
export function getHoverThreadSensitivities(
  files: GenericWorkspaceFile[],
  targetParam: string,
): ThreadSensitivityInfo[] {
  if (files.length < 2 || !targetParam) return [];
  try {
    const rt = runtime as unknown as Record<string, unknown>;
    const computeSens = rt["computeThreadSensitivities"];
    if (typeof computeSens === "function") {
      for (let idx = 0; idx < files.length; idx++) {
        try {
          const raw = (
            computeSens as (f: GenericWorkspaceFile[], target: { fileIndex: number; paramName: string }) => unknown
          )(files, { fileIndex: idx, paramName: targetParam });
          const normalized = normalizeSensitivityEntries(raw, targetParam);
          if (normalized.length > 0) return normalized;
        } catch {
          // Parameter may not belong to file `idx`; try remaining files or fallback
        }
      }
    }
    return computeFallbackThreadSensitivities(files, targetParam);
  } catch {
    return computeFallbackThreadSensitivities(files, targetParam);
  }
}
