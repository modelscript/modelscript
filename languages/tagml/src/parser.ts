// SPDX-License-Identifier: AGPL-3.0-or-later

import { TagmlErrorCode } from "./errors.js";

export interface TagmlAttribute {
  readonly name: string;
  readonly rawName: string;
  readonly value: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly valueStartOffset: number;
  readonly valueEndOffset: number;
}

export interface TagmlOpenTag {
  readonly kind: "open";
  readonly name: string;
  readonly layers: readonly string[];
  readonly attributes: readonly TagmlAttribute[];
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface TagmlCloseTag {
  readonly kind: "close";
  readonly name: string;
  readonly layers: readonly string[];
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface TagmlMilestoneTag {
  readonly kind: "milestone";
  readonly name: string;
  readonly layers: readonly string[];
  readonly attributes: readonly TagmlAttribute[];
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface TagmlTextNode {
  readonly kind: "text";
  readonly text: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface TagmlCommentNode {
  readonly kind: "comment";
  readonly text: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

export type TagmlTokenNode = TagmlOpenTag | TagmlCloseTag | TagmlMilestoneTag | TagmlTextNode | TagmlCommentNode;

export interface TagmlParseDiagnostic {
  readonly code: number;
  readonly id: string;
  readonly rule: string;
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface TagmlDocument {
  readonly nodes: readonly TagmlTokenNode[];
  readonly diagnostics: readonly TagmlParseDiagnostic[];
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

interface ParsedHeaderResult {
  name: string;
  layers: string[];
  attributes: TagmlAttribute[];
  error?: { kind: "parse" | "milestone"; message: string; startOffset: number; endOffset: number };
}

function parseAttributes(source: string, start: number, end: number): { attributes: TagmlAttribute[]; error?: string } {
  const attributes: TagmlAttribute[] = [];
  let i = start;
  while (i < end) {
    while (i < end && isWhitespace(source[i]!)) i++;
    if (i >= end) break;

    const attrStart = i;
    let rawName = "";
    if (source[i] === "@") {
      rawName += "@";
      i++;
    }
    if (i >= end || !isNameStart(source[i]!)) {
      return { attributes, error: `unexpected character '${source[i] ?? ""}' in tag attribute` };
    }
    const nameStart = i;
    while (i < end && isNamePart(source[i]!)) i++;
    const baseName = source.slice(nameStart, i);
    rawName += baseName;

    while (i < end && isWhitespace(source[i]!)) i++;
    if (i >= end || source[i] !== "=") {
      return { attributes, error: `expected '=' after attribute '${rawName}'` };
    }
    i++; // consume '='
    while (i < end && isWhitespace(source[i]!)) i++;
    if (i >= end) {
      return { attributes, error: `missing value for attribute '${rawName}'` };
    }

    const valStart = i;
    let value = "";
    const quote = source[i]!;
    if (quote === '"' || quote === "'") {
      i++;
      const innerStart = i;
      while (i < end && source[i] !== quote) {
        if (source[i] === "\\" && i + 1 < end) {
          i += 2;
        } else {
          i++;
        }
      }
      if (i >= end || source[i] !== quote) {
        return { attributes, error: `unterminated string value for attribute '${rawName}'` };
      }
      value = source.slice(innerStart, i);
      i++; // closing quote
    } else {
      while (i < end && !isWhitespace(source[i]!)) i++;
      value = source.slice(valStart, i);
    }

    attributes.push({
      name: baseName,
      rawName,
      value,
      startOffset: attrStart,
      endOffset: i,
      valueStartOffset: valStart,
      valueEndOffset: i,
    });
  }
  return { attributes };
}

function parseTagBody(
  source: string,
  bodyStart: number,
  bodyEnd: number,
  fullStart: number,
  fullEnd: number,
  isMilestone: boolean,
): ParsedHeaderResult {
  let i = bodyStart;
  while (i < bodyEnd && isWhitespace(source[i]!)) i++;

  if (i >= bodyEnd || !isNameStart(source[i]!)) {
    if (isMilestone) {
      return {
        name: "",
        layers: [],
        attributes: [],
        error: {
          kind: "milestone",
          message: "missing milestone tag name before '|]'",
          startOffset: fullStart,
          endOffset: fullEnd,
        },
      };
    }
    return {
      name: "",
      layers: [],
      attributes: [],
      error: {
        kind: "parse",
        message: source.slice(fullStart, Math.min(fullEnd, fullStart + 24)),
        startOffset: fullStart,
        endOffset: fullEnd,
      },
    };
  }

  const nameStart = i;
  while (i < bodyEnd && isNamePart(source[i]!)) i++;
  const name = source.slice(nameStart, i);

  const layers: string[] = [];
  if (i < bodyEnd && source[i] === "+") {
    i++;
    while (i < bodyEnd) {
      while (i < bodyEnd && isWhitespace(source[i]!)) i++;
      if (i >= bodyEnd || !isNameStart(source[i]!)) {
        return {
          name,
          layers,
          attributes: [],
          error: {
            kind: "parse",
            message: source.slice(fullStart, Math.min(fullEnd, fullStart + 32)),
            startOffset: fullStart,
            endOffset: fullEnd,
          },
        };
      }
      const lStart = i;
      while (i < bodyEnd && isNamePart(source[i]!)) i++;
      layers.push(source.slice(lStart, i));
      if (i < bodyEnd && source[i] === ",") {
        i++;
        continue;
      }
      break;
    }
  }

  const attrRes = parseAttributes(source, i, bodyEnd);
  if (attrRes.error) {
    return {
      name,
      layers,
      attributes: attrRes.attributes,
      error: {
        kind: isMilestone ? "milestone" : "parse",
        message: attrRes.error,
        startOffset: fullStart,
        endOffset: fullEnd,
      },
    };
  }

  return { name, layers, attributes: attrRes.attributes };
}

function unescapeTagmlText(raw: string): string {
  return raw.replace(/\\([[\]<>\\])/g, "$1");
}

/**
 * Lossless TAGML parser extracting open tags, close tags, milestones, text, comments, and syntax diagnostics.
 */
export function parseTagml(source: string): TagmlDocument {
  const nodes: TagmlTokenNode[] = [];
  const diagnostics: TagmlParseDiagnostic[] = [];
  const len = source.length;
  let i = 0;

  const pushText = (start: number, end: number): void => {
    if (end <= start) return;
    nodes.push({
      kind: "text",
      text: unescapeTagmlText(source.slice(start, end)),
      startOffset: start,
      endOffset: end,
    });
  };

  while (i < len) {
    // Escaped character in prose
    if (source[i] === "\\" && i + 1 < len) {
      const textStart = i;
      i += 2;
      while (i < len) {
        if (source[i] === "\\" && i + 1 < len) {
          i += 2;
          continue;
        }
        if (source[i] === "[" || source[i] === "<") break;
        i++;
      }
      pushText(textStart, i);
      continue;
    }

    const ch = source[i]!;

    // TAGML comment [! ... !]
    if (ch === "[" && source[i + 1] === "!") {
      const start = i;
      const closeIdx = source.indexOf("!]", i + 2);
      if (closeIdx === -1) {
        diagnostics.push({
          code: TagmlErrorCode.PARSE_ERROR.code,
          id: TagmlErrorCode.PARSE_ERROR.id,
          rule: TagmlErrorCode.PARSE_ERROR.rule,
          severity: TagmlErrorCode.PARSE_ERROR.severity,
          message: TagmlErrorCode.PARSE_ERROR.message("unterminated [! ... !] comment"),
          startOffset: start,
          endOffset: len,
        });
        break;
      }
      const end = closeIdx + 2;
      nodes.push({
        kind: "comment",
        text: source.slice(start + 2, closeIdx),
        startOffset: start,
        endOffset: end,
      });
      i = end;
      continue;
    }

    // Open tag `[...>` or Milestone `[...|]`
    if (ch === "[") {
      const start = i;
      i++;
      let inQuote: string | null = null;
      let foundEnd = -1;
      let kind: "open" | "milestone" | "invalid-pipe" | "invalid-slash" | null = null;

      while (i < len) {
        const c = source[i]!;
        if (inQuote) {
          if (c === "\\" && i + 1 < len) {
            i += 2;
            continue;
          }
          if (c === inQuote) inQuote = null;
          i++;
          continue;
        }
        if (c === '"' || c === "'") {
          inQuote = c;
          i++;
          continue;
        }
        if (c === "|" && source[i + 1] === "]") {
          kind = "milestone";
          foundEnd = i + 2;
          break;
        }
        if (c === ">") {
          kind = "open";
          foundEnd = i + 1;
          break;
        }
        if (c === "/" && source[i + 1] === "]") {
          kind = "invalid-slash";
          foundEnd = i + 2;
          break;
        }
        if (c === "]") {
          kind = "invalid-pipe";
          foundEnd = i + 1;
          break;
        }
        if (c === "[" || c === "<") {
          break;
        }
        i++;
      }

      if (foundEnd === -1 || kind === null) {
        const errEnd = Math.min(len, i > start + 1 ? i : start + 1);
        const snippet = source.slice(start, Math.min(errEnd, start + 24));
        if (snippet.includes("|")) {
          diagnostics.push({
            code: TagmlErrorCode.INVALID_MILESTONE.code,
            id: TagmlErrorCode.INVALID_MILESTONE.id,
            rule: TagmlErrorCode.INVALID_MILESTONE.rule,
            severity: TagmlErrorCode.INVALID_MILESTONE.severity,
            message: TagmlErrorCode.INVALID_MILESTONE.message(`unterminated milestone '${snippet}' (expected '|]')`),
            startOffset: start,
            endOffset: errEnd,
          });
        } else {
          diagnostics.push({
            code: TagmlErrorCode.PARSE_ERROR.code,
            id: TagmlErrorCode.PARSE_ERROR.id,
            rule: TagmlErrorCode.PARSE_ERROR.rule,
            severity: TagmlErrorCode.PARSE_ERROR.severity,
            message: TagmlErrorCode.PARSE_ERROR.message(snippet),
            startOffset: start,
            endOffset: errEnd,
          });
        }
        i = errEnd;
        continue;
      }

      if (kind === "invalid-slash") {
        diagnostics.push({
          code: TagmlErrorCode.INVALID_MILESTONE.code,
          id: TagmlErrorCode.INVALID_MILESTONE.id,
          rule: TagmlErrorCode.INVALID_MILESTONE.rule,
          severity: TagmlErrorCode.INVALID_MILESTONE.severity,
          message: TagmlErrorCode.INVALID_MILESTONE.message(
            `expected '|]' milestone delimiter instead of '/]' in '${source.slice(start, foundEnd)}'`,
          ),
          startOffset: start,
          endOffset: foundEnd,
        });
        i = foundEnd;
        continue;
      }

      if (kind === "invalid-pipe") {
        const inner = source.slice(start + 1, foundEnd - 1);
        const pipeIdx = inner.indexOf("|");
        if (pipeIdx !== -1) {
          diagnostics.push({
            code: TagmlErrorCode.INVALID_MILESTONE.code,
            id: TagmlErrorCode.INVALID_MILESTONE.id,
            rule: TagmlErrorCode.INVALID_MILESTONE.rule,
            severity: TagmlErrorCode.INVALID_MILESTONE.severity,
            message: TagmlErrorCode.INVALID_MILESTONE.message(
              `unexpected content after '|' in '${source.slice(start, foundEnd)}' (expected '|]')`,
            ),
            startOffset: start,
            endOffset: foundEnd,
          });
        } else {
          diagnostics.push({
            code: TagmlErrorCode.INVALID_MILESTONE.code,
            id: TagmlErrorCode.INVALID_MILESTONE.id,
            rule: TagmlErrorCode.INVALID_MILESTONE.rule,
            severity: TagmlErrorCode.INVALID_MILESTONE.severity,
            message: TagmlErrorCode.INVALID_MILESTONE.message(
              `missing '>' or '|]' delimiter in '${source.slice(start, foundEnd)}'`,
            ),
            startOffset: start,
            endOffset: foundEnd,
          });
        }
        i = foundEnd;
        continue;
      }

      const bodyEnd = kind === "milestone" ? foundEnd - 2 : foundEnd - 1;
      const bodyStr = source.slice(start + 1, bodyEnd);
      if (kind === "milestone" && bodyStr.includes("|")) {
        diagnostics.push({
          code: TagmlErrorCode.INVALID_MILESTONE.code,
          id: TagmlErrorCode.INVALID_MILESTONE.id,
          rule: TagmlErrorCode.INVALID_MILESTONE.rule,
          severity: TagmlErrorCode.INVALID_MILESTONE.severity,
          message: TagmlErrorCode.INVALID_MILESTONE.message(
            `unexpected '|' inside milestone '${source.slice(start, foundEnd)}'`,
          ),
          startOffset: start,
          endOffset: foundEnd,
        });
        i = foundEnd;
        continue;
      }

      const parsed = parseTagBody(source, start + 1, bodyEnd, start, foundEnd, kind === "milestone");
      if (parsed.error) {
        if (parsed.error.kind === "milestone") {
          diagnostics.push({
            code: TagmlErrorCode.INVALID_MILESTONE.code,
            id: TagmlErrorCode.INVALID_MILESTONE.id,
            rule: TagmlErrorCode.INVALID_MILESTONE.rule,
            severity: TagmlErrorCode.INVALID_MILESTONE.severity,
            message: TagmlErrorCode.INVALID_MILESTONE.message(parsed.error.message),
            startOffset: parsed.error.startOffset,
            endOffset: parsed.error.endOffset,
          });
        } else {
          diagnostics.push({
            code: TagmlErrorCode.PARSE_ERROR.code,
            id: TagmlErrorCode.PARSE_ERROR.id,
            rule: TagmlErrorCode.PARSE_ERROR.rule,
            severity: TagmlErrorCode.PARSE_ERROR.severity,
            message: TagmlErrorCode.PARSE_ERROR.message(parsed.error.message),
            startOffset: parsed.error.startOffset,
            endOffset: parsed.error.endOffset,
          });
        }
        i = foundEnd;
        continue;
      }

      if (kind === "milestone") {
        nodes.push({
          kind: "milestone",
          name: parsed.name,
          layers: parsed.layers,
          attributes: parsed.attributes,
          startOffset: start,
          endOffset: foundEnd,
        });
      } else {
        nodes.push({
          kind: "open",
          name: parsed.name,
          layers: parsed.layers,
          attributes: parsed.attributes,
          startOffset: start,
          endOffset: foundEnd,
        });
      }
      i = foundEnd;
      continue;
    }

    // Close tag `<tag]` or `<tag+layer]`
    if (ch === "<") {
      const start = i;
      i++;
      let foundEnd = -1;
      while (i < len) {
        const c = source[i]!;
        if (c === "]") {
          foundEnd = i + 1;
          break;
        }
        if (c === "[" || c === "<" || c === ">") {
          break;
        }
        i++;
      }
      if (foundEnd === -1) {
        const errEnd = Math.min(len, i > start + 1 ? i : start + 1);
        diagnostics.push({
          code: TagmlErrorCode.PARSE_ERROR.code,
          id: TagmlErrorCode.PARSE_ERROR.id,
          rule: TagmlErrorCode.PARSE_ERROR.rule,
          severity: TagmlErrorCode.PARSE_ERROR.severity,
          message: TagmlErrorCode.PARSE_ERROR.message(source.slice(start, Math.min(errEnd, start + 24))),
          startOffset: start,
          endOffset: errEnd,
        });
        i = errEnd;
        continue;
      }

      const parsed = parseTagBody(source, start + 1, foundEnd - 1, start, foundEnd, false);
      if (parsed.error || parsed.attributes.length > 0) {
        diagnostics.push({
          code: TagmlErrorCode.PARSE_ERROR.code,
          id: TagmlErrorCode.PARSE_ERROR.id,
          rule: TagmlErrorCode.PARSE_ERROR.rule,
          severity: TagmlErrorCode.PARSE_ERROR.severity,
          message: TagmlErrorCode.PARSE_ERROR.message(source.slice(start, foundEnd)),
          startOffset: start,
          endOffset: foundEnd,
        });
        i = foundEnd;
        continue;
      }

      nodes.push({
        kind: "close",
        name: parsed.name,
        layers: parsed.layers,
        startOffset: start,
        endOffset: foundEnd,
      });
      i = foundEnd;
      continue;
    }

    // Plain prose text
    const textStart = i;
    while (i < len) {
      if (source[i] === "\\" && i + 1 < len) {
        i += 2;
        continue;
      }
      if (source[i] === "[" || source[i] === "<") break;
      i++;
    }
    pushText(textStart, i);
  }

  return { nodes, diagnostics };
}
