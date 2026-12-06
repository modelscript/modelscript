// SPDX-License-Identifier: AGPL-3.0-or-later

import { ConlluErrorCode } from "./errors.js";

/** Universal Dependencies v2 Universal POS tags (17 canonical tags). */
export const UD_UPOS_TAGS = [
  "ADJ",
  "ADP",
  "ADV",
  "AUX",
  "CCONJ",
  "DET",
  "INTJ",
  "NOUN",
  "NUM",
  "PART",
  "PRON",
  "PROPN",
  "PUNCT",
  "SCONJ",
  "SYM",
  "VERB",
  "X",
] as const;

export type UdUposTag = (typeof UD_UPOS_TAGS)[number];

export const UD_UPOS_SET: ReadonlySet<string> = new Set<string>(UD_UPOS_TAGS);

export interface ConlluSyntaxNode {
  type: string;
  text?: string | undefined;
  startIndex?: number | undefined;
  endIndex?: number | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
  isError?: boolean | undefined;
  hasError?: boolean | (() => boolean) | undefined;
  children?: ConlluSyntaxNode[] | undefined;
  childCount?: number | undefined;
  child?: ((index: number) => ConlluSyntaxNode | null) | undefined;
}

export interface ConlluLintDiagnostic {
  readonly code: string;
  readonly rule: string;
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly line?: number | undefined;
}

interface ParsedTokenLine {
  lineNumber: number;
  startOffset: number;
  endOffset: number;
  columns: string[];
  columnSpans: Array<{ startOffset: number; endOffset: number }>;
}

function getChildren(node: ConlluSyntaxNode): ConlluSyntaxNode[] {
  if (Array.isArray(node.children)) return node.children;
  if (typeof node.childCount === "number" && typeof node.child === "function") {
    const out: ConlluSyntaxNode[] = [];
    for (let i = 0; i < node.childCount; i++) {
      const c = node.child(i);
      if (c) out.push(c);
    }
    return out;
  }
  return [];
}

function spanOf(node: ConlluSyntaxNode): { startOffset: number; endOffset: number } {
  return {
    startOffset: node.startOffset ?? node.startIndex ?? 0,
    endOffset: node.endOffset ?? node.endIndex ?? 0,
  };
}

function rawTextOf(node: ConlluSyntaxNode, sourceText?: string): string {
  const { startOffset, endOffset } = spanOf(node);
  if (sourceText !== undefined && endOffset >= startOffset) {
    return sourceText.slice(startOffset, endOffset);
  }
  if (node.text !== undefined) return node.text;
  return getChildren(node)
    .map((c) => rawTextOf(c, sourceText))
    .join("");
}

function lineNumberAt(sourceText: string | undefined, offset: number): number {
  if (!sourceText || offset <= 0) return 1;
  let line = 1;
  const limit = Math.min(offset, sourceText.length);
  for (let i = 0; i < limit; i++) {
    if (sourceText.charCodeAt(i) === 10) line++;
  }
  return line;
}

function extractTokenLineFromCst(node: ConlluSyntaxNode, sourceText?: string): ParsedTokenLine {
  const { startOffset, endOffset } = spanOf(node);
  const children = getChildren(node);
  const columns: string[] = [];
  const columnSpans: Array<{ startOffset: number; endOffset: number }> = [];

  let currentCols: ConlluSyntaxNode[] = [];
  let colStart = startOffset;

  const flushCol = (colEnd: number): void => {
    const text = currentCols.map((c) => rawTextOf(c, sourceText)).join("");
    columns.push(text);
    columnSpans.push({ startOffset: colStart, endOffset: colEnd });
  };

  for (const child of children) {
    const childSpan = spanOf(child);
    if (child.type === "TAB" || rawTextOf(child, sourceText) === "\t") {
      flushCol(childSpan.startOffset);
      currentCols = [];
      colStart = childSpan.endOffset;
    } else {
      if (currentCols.length === 0) {
        colStart = childSpan.startOffset;
      }
      currentCols.push(child);
    }
  }
  flushCol(endOffset);

  return {
    lineNumber: lineNumberAt(sourceText, startOffset),
    startOffset,
    endOffset,
    columns,
    columnSpans,
  };
}

function validateSentences(sentences: ParsedTokenLine[][], diagnostics: ConlluLintDiagnostic[]): void {
  for (let sentIdx = 0; sentIdx < sentences.length; sentIdx++) {
    const lines = sentences[sentIdx]!;
    const regularTokens: Array<{
      idNum: number;
      idStr: string;
      headStr: string;
      headNum: number | null;
      headSpan: { startOffset: number; endOffset: number };
      lineSpan: { startOffset: number; endOffset: number };
      lineNumber: number;
    }> = [];

    for (const line of lines) {
      if (line.columns.length !== 10) {
        diagnostics.push({
          code: ConlluErrorCode.WRONG_COLUMN_COUNT.code,
          rule: ConlluErrorCode.WRONG_COLUMN_COUNT.rule,
          severity: ConlluErrorCode.WRONG_COLUMN_COUNT.severity,
          message: ConlluErrorCode.WRONG_COLUMN_COUNT.message(line.columns.length, line.lineNumber),
          startOffset: line.startOffset,
          endOffset: line.endOffset,
          line: line.lineNumber,
        });
        continue;
      }

      const idStr = line.columns[0]!;
      const upos = line.columns[3]!;
      const headStr = line.columns[6]!;
      const idSpan = line.columnSpans[0] ?? { startOffset: line.startOffset, endOffset: line.endOffset };
      const uposSpan = line.columnSpans[3] ?? idSpan;
      const headSpan = line.columnSpans[6] ?? idSpan;

      const isMultiword = /^\d+-\d+$/.test(idStr);
      const isEmptyNode = /^\d+\.\d+$/.test(idStr);
      const isRegular = /^\d+$/.test(idStr);

      if (isMultiword) {
        if (upos !== "_") {
          diagnostics.push({
            code: ConlluErrorCode.INVALID_UPOS.code,
            rule: ConlluErrorCode.INVALID_UPOS.rule,
            severity: ConlluErrorCode.INVALID_UPOS.severity,
            message: ConlluErrorCode.INVALID_UPOS.message(upos, idStr),
            startOffset: uposSpan.startOffset,
            endOffset: uposSpan.endOffset,
            line: line.lineNumber,
          });
        }
        continue;
      }

      if (isEmptyNode) {
        if (upos !== "_" && !UD_UPOS_SET.has(upos)) {
          diagnostics.push({
            code: ConlluErrorCode.INVALID_UPOS.code,
            rule: ConlluErrorCode.INVALID_UPOS.rule,
            severity: ConlluErrorCode.INVALID_UPOS.severity,
            message: ConlluErrorCode.INVALID_UPOS.message(upos, idStr),
            startOffset: uposSpan.startOffset,
            endOffset: uposSpan.endOffset,
            line: line.lineNumber,
          });
        }
        continue;
      }

      if (!isRegular) {
        continue;
      }

      if (!UD_UPOS_SET.has(upos)) {
        diagnostics.push({
          code: ConlluErrorCode.INVALID_UPOS.code,
          rule: ConlluErrorCode.INVALID_UPOS.rule,
          severity: ConlluErrorCode.INVALID_UPOS.severity,
          message: ConlluErrorCode.INVALID_UPOS.message(upos, idStr),
          startOffset: uposSpan.startOffset,
          endOffset: uposSpan.endOffset,
          line: line.lineNumber,
        });
      }

      const idNum = Number.parseInt(idStr, 10);
      const headNum = /^\d+$/.test(headStr) ? Number.parseInt(headStr, 10) : null;

      regularTokens.push({
        idNum,
        idStr,
        headStr,
        headNum,
        headSpan,
        lineSpan: { startOffset: line.startOffset, endOffset: line.endOffset },
        lineNumber: line.lineNumber,
      });
    }

    if (regularTokens.length === 0) continue;

    const validIds = new Set<number>(regularTokens.map((t) => t.idNum));
    const maxId = Math.max(...regularTokens.map((t) => t.idNum));
    const headMap = new Map<number, number>();
    const tokenById = new Map<number, (typeof regularTokens)[number]>();
    const roots: Array<(typeof regularTokens)[number]> = [];

    for (const tok of regularTokens) {
      tokenById.set(tok.idNum, tok);
      if (tok.headNum === null || tok.headNum < 0 || (tok.headNum !== 0 && !validIds.has(tok.headNum))) {
        diagnostics.push({
          code: ConlluErrorCode.HEAD_OUT_OF_RANGE.code,
          rule: ConlluErrorCode.HEAD_OUT_OF_RANGE.rule,
          severity: ConlluErrorCode.HEAD_OUT_OF_RANGE.severity,
          message: ConlluErrorCode.HEAD_OUT_OF_RANGE.message(tok.headStr, tok.idStr, maxId),
          startOffset: tok.headSpan.startOffset,
          endOffset: tok.headSpan.endOffset,
          line: tok.lineNumber,
        });
        continue;
      }
      headMap.set(tok.idNum, tok.headNum);
      if (tok.headNum === 0) {
        roots.push(tok);
      }
    }

    // Check missing or multiple roots (HEAD = 0)
    if (roots.length === 0) {
      const first = regularTokens[0]!;
      const last = regularTokens[regularTokens.length - 1]!;
      diagnostics.push({
        code: ConlluErrorCode.MISSING_ROOT.code,
        rule: ConlluErrorCode.MISSING_ROOT.rule,
        severity: ConlluErrorCode.MISSING_ROOT.severity,
        message: ConlluErrorCode.MISSING_ROOT.message(sentIdx),
        startOffset: first.lineSpan.startOffset,
        endOffset: last.lineSpan.endOffset,
        line: first.lineNumber,
      });
    } else if (roots.length > 1) {
      const rootIds = roots.map((r) => r.idStr);
      const second = roots[1]!;
      diagnostics.push({
        code: ConlluErrorCode.MULTIPLE_ROOTS.code,
        rule: ConlluErrorCode.MULTIPLE_ROOTS.rule,
        severity: ConlluErrorCode.MULTIPLE_ROOTS.severity,
        message: ConlluErrorCode.MULTIPLE_ROOTS.message(sentIdx, rootIds),
        startOffset: second.headSpan.startOffset,
        endOffset: second.headSpan.endOffset,
        line: second.lineNumber,
      });
    }

    // Dependency cycle detection (0 = unvisited, 1 = visiting, 2 = done)
    const state = new Map<number, 0 | 1 | 2>();
    const reportedCycles = new Set<number>();

    for (const tok of regularTokens) {
      if ((state.get(tok.idNum) ?? 0) !== 0) continue;

      const path: number[] = [];
      const inPathIndex = new Map<number, number>();
      let curr: number | undefined = tok.idNum;

      while (curr !== undefined && curr !== 0 && headMap.has(curr)) {
        const currState = state.get(curr) ?? 0;
        if (currState === 2) break;
        if (currState === 1) {
          const cycleStartIdx = inPathIndex.get(curr);
          if (cycleStartIdx !== undefined) {
            const cycleNodes = path.slice(cycleStartIdx);
            const minNode = Math.min(...cycleNodes);
            if (!reportedCycles.has(minNode)) {
              reportedCycles.add(minNode);
              const cycleText = [...cycleNodes, curr].join(" -> ");
              const anchor = tokenById.get(curr) ?? tok;
              diagnostics.push({
                code: ConlluErrorCode.DEPENDENCY_CYCLE.code,
                rule: ConlluErrorCode.DEPENDENCY_CYCLE.rule,
                severity: ConlluErrorCode.DEPENDENCY_CYCLE.severity,
                message: ConlluErrorCode.DEPENDENCY_CYCLE.message(cycleText),
                startOffset: anchor.headSpan.startOffset,
                endOffset: anchor.headSpan.endOffset,
                line: anchor.lineNumber,
              });
            }
          }
          break;
        }
        state.set(curr, 1);
        inPathIndex.set(curr, path.length);
        path.push(curr);
        curr = headMap.get(curr);
      }

      for (const n of path) {
        state.set(n, 2);
      }
    }
  }
}

/**
 * Runs static semantic lints over a parsed `@modelscript/conllu` WASM GLR CST:
 * - `C1001`: Syntax / parse error
 * - `C2001`: Wrong column count (!= 10)
 * - `C2002`: Invalid UD v2 UPOS tag
 * - `C3001`: Out-of-range HEAD index
 * - `C3002`: Dependency cycle
 * - `C3003`: Missing root token (HEAD = 0)
 * - `C3004`: Multiple root tokens (HEAD = 0)
 */
export function lintConlluDocument(rootNode: ConlluSyntaxNode, sourceText?: string): ConlluLintDiagnostic[] {
  const diagnostics: ConlluLintDiagnostic[] = [];
  const sentences: ParsedTokenLine[][] = [];

  const collectErrors = (n: ConlluSyntaxNode): void => {
    if (n.type === "ERROR" || n.isError) {
      const span = spanOf(n);
      const snippet = rawTextOf(n, sourceText).replace(/\r?\n/g, "\\n").slice(0, 32);
      diagnostics.push({
        code: ConlluErrorCode.PARSE_ERROR.code,
        rule: ConlluErrorCode.PARSE_ERROR.rule,
        severity: ConlluErrorCode.PARSE_ERROR.severity,
        message: ConlluErrorCode.PARSE_ERROR.message(snippet),
        startOffset: span.startOffset,
        endOffset: span.endOffset,
        line: lineNumberAt(sourceText, span.startOffset),
      });
      return;
    }
    for (const c of getChildren(n)) collectErrors(c);
  };
  collectErrors(rootNode);

  const rootHasErr = typeof rootNode.hasError === "function" ? rootNode.hasError() : Boolean(rootNode.hasError);
  if (rootHasErr && diagnostics.length === 0) {
    const span = spanOf(rootNode);
    diagnostics.push({
      code: ConlluErrorCode.PARSE_ERROR.code,
      rule: ConlluErrorCode.PARSE_ERROR.rule,
      severity: ConlluErrorCode.PARSE_ERROR.severity,
      message: ConlluErrorCode.PARSE_ERROR.message("document"),
      startOffset: span.startOffset,
      endOffset: span.endOffset,
      line: 1,
    });
  }

  const collectSentences = (n: ConlluSyntaxNode, activeSentence?: ParsedTokenLine[]): void => {
    if (n.type === "Sentence" || n.type === "UnterminatedSentence") {
      const sentLines: ParsedTokenLine[] = [];
      sentences.push(sentLines);
      for (const c of getChildren(n)) {
        collectSentences(c, sentLines);
      }
      return;
    }
    if (n.type === "TokenLine") {
      const parsed = extractTokenLineFromCst(n, sourceText);
      if (activeSentence) {
        activeSentence.push(parsed);
      } else {
        sentences.push([parsed]);
      }
      return;
    }
    for (const c of getChildren(n)) {
      collectSentences(c, activeSentence);
    }
  };
  collectSentences(rootNode);

  validateSentences(
    sentences.filter((s) => s.length > 0),
    diagnostics,
  );
  return diagnostics;
}

/**
 * Pure-TS line-based CoNLL-U linter that validates a raw CoNLL-U string directly
 * without requiring a WASM parser instance.
 */
export function lintConlluSource(sourceText: string): ConlluLintDiagnostic[] {
  const diagnostics: ConlluLintDiagnostic[] = [];
  const sentences: ParsedTokenLine[][] = [];
  let currentSentence: ParsedTokenLine[] = [];

  let offset = 0;
  let lineNumber = 1;
  const rawLines = sourceText.split(/\r?\n/);

  for (let i = 0; i < rawLines.length; i++) {
    const lineText = rawLines[i]!;
    const lineStart = offset;
    const lineEnd = offset + lineText.length;

    // Advance offset past line and newline sequence
    offset = lineEnd;
    if (sourceText.slice(offset, offset + 2) === "\r\n") {
      offset += 2;
    } else if (sourceText[offset] === "\n" || sourceText[offset] === "\r") {
      offset += 1;
    }

    if (lineText.trim() === "") {
      if (currentSentence.length > 0) {
        sentences.push(currentSentence);
        currentSentence = [];
      }
    } else if (lineText.startsWith("#")) {
      // Comment line (metadata or free)
    } else {
      const columns = lineText.split("\t");
      const columnSpans: Array<{ startOffset: number; endOffset: number }> = [];
      let colOffset = lineStart;
      for (const col of columns) {
        columnSpans.push({ startOffset: colOffset, endOffset: colOffset + col.length });
        colOffset += col.length + 1;
      }
      currentSentence.push({
        lineNumber,
        startOffset: lineStart,
        endOffset: lineEnd,
        columns,
        columnSpans,
      });
    }

    lineNumber++;
  }

  if (currentSentence.length > 0) {
    sentences.push(currentSentence);
  }

  validateSentences(sentences, diagnostics);
  return diagnostics;
}
