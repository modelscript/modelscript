// SPDX-License-Identifier: AGPL-3.0-or-later

import { LmnlErrorCode } from "./errors.js";

export interface LmnlAnnotation {
  readonly name: string;
  readonly value: string;
  readonly nested: readonly LmnlAnnotation[];
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface LmnlOpenTag {
  readonly kind: "open";
  readonly name: string;
  readonly annotations: readonly LmnlAnnotation[];
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface LmnlCloseTag {
  readonly kind: "close";
  readonly name: string;
  readonly annotations: readonly LmnlAnnotation[];
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface LmnlMilestoneTag {
  readonly kind: "milestone";
  readonly name: string;
  readonly annotations: readonly LmnlAnnotation[];
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface LmnlTextNode {
  readonly kind: "text";
  readonly text: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface LmnlCommentNode {
  readonly kind: "comment";
  readonly text: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

export type LmnlTokenNode = LmnlOpenTag | LmnlCloseTag | LmnlMilestoneTag | LmnlTextNode | LmnlCommentNode;

export interface LmnlParseDiagnostic {
  readonly code: number;
  readonly id: string;
  readonly rule: string;
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface LmnlDocument {
  readonly nodes: readonly LmnlTokenNode[];
  readonly diagnostics: readonly LmnlParseDiagnostic[];
}

function isWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
}

function isNameStart(ch: string): boolean {
  return (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || ch === "_" || ch === ":";
}

function isNamePart(ch: string): boolean {
  return isNameStart(ch) || (ch >= "0" && ch <= "9") || ch === "." || ch === "-";
}

function readTagName(source: string, start: number): { name: string; nextIndex: number } {
  let i = start;
  if (i >= source.length || !isNameStart(source[i]!)) {
    return { name: "", nextIndex: start };
  }
  i++;
  while (i < source.length && isNamePart(source[i]!)) {
    i++;
  }
  return { name: source.slice(start, i), nextIndex: i };
}

function skipWs(source: string, start: number): number {
  let i = start;
  while (i < source.length && isWhitespace(source[i]!)) i++;
  return i;
}

function parseAnnotation(
  source: string,
  start: number,
  diagnostics: LmnlParseDiagnostic[],
): { annotation: LmnlAnnotation | null; nextIndex: number } {
  const len = source.length;
  let i = skipWs(source, start + 1);
  const nameRes = readTagName(source, i);
  if (!nameRes.name) {
    diagnostics.push({
      code: LmnlErrorCode.MALFORMED_ANNOTATION.code,
      id: LmnlErrorCode.MALFORMED_ANNOTATION.id,
      rule: LmnlErrorCode.MALFORMED_ANNOTATION.rule,
      severity: LmnlErrorCode.MALFORMED_ANNOTATION.severity,
      message: LmnlErrorCode.MALFORMED_ANNOTATION.message("missing annotation name after '['"),
      startOffset: start,
      endOffset: Math.min(len, start + 2),
    });
    while (i < len && source[i] !== "}" && source[i] !== "]") i++;
    return { annotation: null, nextIndex: i };
  }

  const name = nameRes.name;
  i = skipWs(source, nameRes.nextIndex);

  const nested: LmnlAnnotation[] = [];
  while (i < len && source[i] === "[") {
    const sub = parseAnnotation(source, i, diagnostics);
    if (sub.annotation) nested.push(sub.annotation);
    i = skipWs(source, sub.nextIndex);
  }

  if (i >= len || source[i] !== "}") {
    const found = i < len ? source[i]! : "EOF";
    diagnostics.push({
      code: LmnlErrorCode.MALFORMED_ANNOTATION.code,
      id: LmnlErrorCode.MALFORMED_ANNOTATION.id,
      rule: LmnlErrorCode.MALFORMED_ANNOTATION.rule,
      severity: LmnlErrorCode.MALFORMED_ANNOTATION.severity,
      message: LmnlErrorCode.MALFORMED_ANNOTATION.message(
        `expected '}' to open annotation '${name}', found '${found}'`,
      ),
      startOffset: start,
      endOffset: Math.min(len, i + 1),
    });
    return { annotation: null, nextIndex: source[i] === "]" ? i + 1 : i };
  }

  // Advance past '}'
  i++;
  const valueParts: string[] = [];

  while (i < len) {
    const ch = source[i]!;
    if (ch === "\\" && i + 1 < len) {
      valueParts.push(source[i + 1]!);
      i += 2;
      continue;
    }
    if (ch === "[") {
      const sub = parseAnnotation(source, i, diagnostics);
      if (sub.annotation) nested.push(sub.annotation);
      i = sub.nextIndex;
      continue;
    }
    if (ch === "{") {
      break;
    }
    if (ch === "}" || ch === "]") {
      diagnostics.push({
        code: LmnlErrorCode.MALFORMED_ANNOTATION.code,
        id: LmnlErrorCode.MALFORMED_ANNOTATION.id,
        rule: LmnlErrorCode.MALFORMED_ANNOTATION.rule,
        severity: LmnlErrorCode.MALFORMED_ANNOTATION.severity,
        message: LmnlErrorCode.MALFORMED_ANNOTATION.message(`unclosed annotation '[${name}}', missing '{${name}]'`),
        startOffset: start,
        endOffset: i,
      });
      return { annotation: null, nextIndex: i };
    }
    valueParts.push(ch);
    i++;
  }

  if (i >= len || source[i] !== "{") {
    diagnostics.push({
      code: LmnlErrorCode.MALFORMED_ANNOTATION.code,
      id: LmnlErrorCode.MALFORMED_ANNOTATION.id,
      rule: LmnlErrorCode.MALFORMED_ANNOTATION.rule,
      severity: LmnlErrorCode.MALFORMED_ANNOTATION.severity,
      message: LmnlErrorCode.MALFORMED_ANNOTATION.message(`unclosed annotation '[${name}}' at end of input`),
      startOffset: start,
      endOffset: len,
    });
    return { annotation: null, nextIndex: len };
  }

  // Advance past '{'
  i = skipWs(source, i + 1);
  const closeNameRes = readTagName(source, i);
  const closeName = closeNameRes.name;
  i = skipWs(source, closeNameRes.nextIndex);

  while (i < len && source[i] === "[") {
    const sub = parseAnnotation(source, i, diagnostics);
    if (sub.annotation) nested.push(sub.annotation);
    i = skipWs(source, sub.nextIndex);
  }

  if (i >= len || source[i] !== "]") {
    diagnostics.push({
      code: LmnlErrorCode.MALFORMED_ANNOTATION.code,
      id: LmnlErrorCode.MALFORMED_ANNOTATION.id,
      rule: LmnlErrorCode.MALFORMED_ANNOTATION.rule,
      severity: LmnlErrorCode.MALFORMED_ANNOTATION.severity,
      message: LmnlErrorCode.MALFORMED_ANNOTATION.message(`expected ']' to close annotation '{${closeName || name}'`),
      startOffset: start,
      endOffset: Math.min(len, i + 1),
    });
    return { annotation: null, nextIndex: i };
  }

  i++;
  if (!closeName || closeName !== name) {
    diagnostics.push({
      code: LmnlErrorCode.MALFORMED_ANNOTATION.code,
      id: LmnlErrorCode.MALFORMED_ANNOTATION.id,
      rule: LmnlErrorCode.MALFORMED_ANNOTATION.rule,
      severity: LmnlErrorCode.MALFORMED_ANNOTATION.severity,
      message: LmnlErrorCode.MALFORMED_ANNOTATION.message(
        `closing '{${closeName || "?"}]' does not match opening '[${name}}'`,
      ),
      startOffset: start,
      endOffset: i,
    });
  }

  return {
    annotation: {
      name,
      value: valueParts.join("").trim(),
      nested,
      startOffset: start,
      endOffset: i,
    },
    nextIndex: i,
  };
}

/**
 * Lossless pure-TS LMNL parser preserving exact character offsets,
 * inline annotations, overlapping ranges, milestones, and comments.
 */
export function parseLmnl(source: string): LmnlDocument {
  const nodes: LmnlTokenNode[] = [];
  const diagnostics: LmnlParseDiagnostic[] = [];
  const len = source.length;
  let i = 0;

  let textStart = 0;
  let textBuf = "";

  const flushText = (endOffset: number): void => {
    if (textBuf.length > 0) {
      nodes.push({
        kind: "text",
        text: textBuf,
        startOffset: textStart,
        endOffset,
      });
      textBuf = "";
    }
    textStart = endOffset;
  };

  while (i < len) {
    const ch = source[i]!;

    // Escaped character in text flow
    if (ch === "\\" && i + 1 < len) {
      if (textBuf.length === 0) textStart = i;
      textBuf += source[i + 1]!;
      i += 2;
      continue;
    }

    // Comment: [!-- ... --]
    if (source.startsWith("[!--", i)) {
      flushText(i);
      const endIdx = source.indexOf("--]", i + 4);
      if (endIdx === -1) {
        diagnostics.push({
          code: LmnlErrorCode.PARSE_ERROR.code,
          id: LmnlErrorCode.PARSE_ERROR.id,
          rule: LmnlErrorCode.PARSE_ERROR.rule,
          severity: LmnlErrorCode.PARSE_ERROR.severity,
          message: LmnlErrorCode.PARSE_ERROR.message("[!--"),
          startOffset: i,
          endOffset: len,
        });
        nodes.push({
          kind: "comment",
          text: source.slice(i + 4),
          startOffset: i,
          endOffset: len,
        });
        i = len;
      } else {
        nodes.push({
          kind: "comment",
          text: source.slice(i + 4, endIdx),
          startOffset: i,
          endOffset: endIdx + 3,
        });
        i = endIdx + 3;
      }
      textStart = i;
      continue;
    }

    // Open range tag [tag ...} or milestone [tag ...]
    if (ch === "[") {
      flushText(i);
      const tagStart = i;
      i = skipWs(source, i + 1);
      const nameRes = readTagName(source, i);
      if (!nameRes.name) {
        diagnostics.push({
          code: LmnlErrorCode.PARSE_ERROR.code,
          id: LmnlErrorCode.PARSE_ERROR.id,
          rule: LmnlErrorCode.PARSE_ERROR.rule,
          severity: LmnlErrorCode.PARSE_ERROR.severity,
          message: LmnlErrorCode.PARSE_ERROR.message(source.slice(tagStart, Math.min(len, tagStart + 16))),
          startOffset: tagStart,
          endOffset: Math.min(len, tagStart + 2),
        });
        while (i < len && source[i] !== "}" && source[i] !== "]") i++;
        if (i < len) i++;
        textStart = i;
        continue;
      }

      const name = nameRes.name;
      i = skipWs(source, nameRes.nextIndex);
      const annotations: LmnlAnnotation[] = [];

      while (i < len && source[i] === "[") {
        const annRes = parseAnnotation(source, i, diagnostics);
        if (annRes.annotation) annotations.push(annRes.annotation);
        if (annRes.nextIndex <= i) {
          i++;
        } else {
          i = skipWs(source, annRes.nextIndex);
        }
      }

      if (i < len && source[i] === "}") {
        i++;
        nodes.push({
          kind: "open",
          name,
          annotations,
          startOffset: tagStart,
          endOffset: i,
        });
      } else if (i < len && source[i] === "]") {
        i++;
        nodes.push({
          kind: "milestone",
          name,
          annotations,
          startOffset: tagStart,
          endOffset: i,
        });
      } else {
        diagnostics.push({
          code: LmnlErrorCode.PARSE_ERROR.code,
          id: LmnlErrorCode.PARSE_ERROR.id,
          rule: LmnlErrorCode.PARSE_ERROR.rule,
          severity: LmnlErrorCode.PARSE_ERROR.severity,
          message: LmnlErrorCode.PARSE_ERROR.message(source.slice(tagStart, Math.min(len, tagStart + 20))),
          startOffset: tagStart,
          endOffset: Math.min(len, i + 1),
        });
        if (i < len) i++;
      }
      textStart = i;
      continue;
    }

    // Close range tag {tag ...]
    if (ch === "{") {
      flushText(i);
      const tagStart = i;
      i = skipWs(source, i + 1);
      const nameRes = readTagName(source, i);
      if (!nameRes.name) {
        diagnostics.push({
          code: LmnlErrorCode.PARSE_ERROR.code,
          id: LmnlErrorCode.PARSE_ERROR.id,
          rule: LmnlErrorCode.PARSE_ERROR.rule,
          severity: LmnlErrorCode.PARSE_ERROR.severity,
          message: LmnlErrorCode.PARSE_ERROR.message(source.slice(tagStart, Math.min(len, tagStart + 16))),
          startOffset: tagStart,
          endOffset: Math.min(len, tagStart + 2),
        });
        while (i < len && source[i] !== "]") i++;
        if (i < len) i++;
        textStart = i;
        continue;
      }

      const name = nameRes.name;
      i = skipWs(source, nameRes.nextIndex);
      const annotations: LmnlAnnotation[] = [];

      while (i < len && source[i] === "[") {
        const annRes = parseAnnotation(source, i, diagnostics);
        if (annRes.annotation) annotations.push(annRes.annotation);
        if (annRes.nextIndex <= i) {
          i++;
        } else {
          i = skipWs(source, annRes.nextIndex);
        }
      }

      if (i < len && source[i] === "]") {
        i++;
        nodes.push({
          kind: "close",
          name,
          annotations,
          startOffset: tagStart,
          endOffset: i,
        });
      } else {
        diagnostics.push({
          code: LmnlErrorCode.PARSE_ERROR.code,
          id: LmnlErrorCode.PARSE_ERROR.id,
          rule: LmnlErrorCode.PARSE_ERROR.rule,
          severity: LmnlErrorCode.PARSE_ERROR.severity,
          message: LmnlErrorCode.PARSE_ERROR.message(source.slice(tagStart, Math.min(len, tagStart + 20))),
          startOffset: tagStart,
          endOffset: Math.min(len, i + 1),
        });
        if (i < len) i++;
      }
      textStart = i;
      continue;
    }

    // Stray closing delimiters outside tags
    if (ch === "}" || ch === "]") {
      flushText(i);
      diagnostics.push({
        code: LmnlErrorCode.PARSE_ERROR.code,
        id: LmnlErrorCode.PARSE_ERROR.id,
        rule: LmnlErrorCode.PARSE_ERROR.rule,
        severity: LmnlErrorCode.PARSE_ERROR.severity,
        message: LmnlErrorCode.PARSE_ERROR.message(ch),
        startOffset: i,
        endOffset: i + 1,
      });
      i++;
      textStart = i;
      continue;
    }

    if (textBuf.length === 0) textStart = i;
    textBuf += ch;
    i++;
  }

  flushText(len);
  return { nodes, diagnostics };
}
