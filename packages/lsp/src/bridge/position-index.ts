// SPDX-License-Identifier: AGPL-3.0-or-later

import type { LSPRange } from "./types.js";

/** Zero-based LSP line and UTF-16 character position. */
export interface TextPosition {
  line: number;
  character: number;
}

/**
 * Computes 0-based UTF-16 character offsets for the start of each line.
 * Handles LF (`\n`), CRLF (`\r\n`), and standalone CR (`\r`) line endings.
 */
export function computeLineStarts(text: string): number[] {
  const lineStarts = [0];
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 13) {
      if (i + 1 < text.length && text.charCodeAt(i + 1) === 10) {
        i++;
      }
      lineStarts.push(i + 1);
    } else if (code === 10) {
      lineStarts.push(i + 1);
    }
  }
  return lineStarts;
}

/**
 * Converts a 0-based UTF-16 character offset to a 0-based LSP `{ line, character }`.
 * Clamps out-of-bounds offsets to `[0, text.length]` and mid-CRLF offsets before the EOL.
 */
export function offsetToPosition(text: string, offset: number, lineStarts?: readonly number[]): TextPosition {
  let clamped = Number.isNaN(offset) ? 0 : Math.max(0, Math.min(offset, text.length));
  const starts = lineStarts ?? computeLineStarts(text);
  if (starts.length === 0) {
    return { line: 0, character: clamped };
  }

  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid]! <= clamped) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }

  const lineStart = starts[lo]!;
  if (
    clamped > lineStart &&
    clamped < text.length &&
    text.charCodeAt(clamped - 1) === 13 &&
    text.charCodeAt(clamped) === 10
  ) {
    clamped--;
  }

  return { line: lo, character: Math.max(0, clamped - lineStart) };
}

/**
 * Converts a 0-based LSP `{ line, character }` position to a 0-based UTF-16 character offset,
 * clamping out-of-bounds lines and line characters safely.
 */
export function positionToOffset(text: string, position: TextPosition, lineStarts?: readonly number[]): number;
export function positionToOffset(text: string, line: number, character: number, lineStarts?: readonly number[]): number;
export function positionToOffset(
  text: string,
  positionOrLine: TextPosition | number,
  characterOrLineStarts?: number | readonly number[],
  maybeLineStarts?: readonly number[],
): number {
  const line = typeof positionOrLine === "number" ? positionOrLine : positionOrLine.line;
  const character = typeof positionOrLine === "number" ? (characterOrLineStarts as number) : positionOrLine.character;
  const lineStarts =
    typeof positionOrLine === "number" ? maybeLineStarts : (characterOrLineStarts as readonly number[] | undefined);

  if (line < 0 || Number.isNaN(line)) return 0;
  const starts = lineStarts ?? computeLineStarts(text);
  if (line >= starts.length) return text.length;

  const lineStart = starts[line]!;
  if (character <= 0 || Number.isNaN(character)) return lineStart;

  const nextLineStart = line + 1 < starts.length ? starts[line + 1]! : text.length;
  let offset = Math.min(lineStart + character, nextLineStart);
  while (offset > lineStart && (text.charCodeAt(offset - 1) === 13 || text.charCodeAt(offset - 1) === 10)) {
    offset--;
  }
  return offset;
}

/**
 * Converts character offsets to LSP line/character positions.
 * Must be initialized with the source text.
 */
export class PositionIndex {
  /** Character offset of the start of each 0-indexed line. */
  private lineStarts: number[];
  /** Raw document source text. */
  private sourceText: string;

  /**
   * Builds a line-start lookup table for character offsets.
   *
   * @param sourceText - Full source text of the document.
   */
  constructor(sourceText: string) {
    this.sourceText = sourceText;
    this.lineStarts = computeLineStarts(sourceText);
  }

  // ── Canonical character-offset API ──────────────────────────────────────

  /**
   * Convert a character offset to an LSP line/character position.
   * This is the preferred API — character offsets are the canonical
   * representation used by SyntaxNode.startOffset, SymbolEntry, etc.
   */
  charOffsetToPosition(charOffset: number): { line: number; character: number } {
    return offsetToPosition(this.sourceText, charOffset, this.lineStarts);
  }

  /**
   * Get the underlying source text.
   */
  getSourceText(): string {
    return this.sourceText;
  }

  /**
   * Convert an LSP line/character position back to a character offset.
   */
  positionToCharOffset(line: number, character: number): number {
    return positionToOffset(this.sourceText, line, character, this.lineStarts);
  }

  /**
   * Convert a character offset range to an LSP range.
   */
  rangeFromOffsets(startOffset: number, endOffset: number): LSPRange {
    return {
      start: this.charOffsetToPosition(startOffset),
      end: this.charOffsetToPosition(endOffset),
    };
  }

  /** Total number of lines in the source. */
  get lineCount(): number {
    return this.lineStarts.length;
  }
}

/** Normalizes a constructor argument into a `PositionIndex` instance. */
export function resolvePositionIndexArg(arg: unknown): PositionIndex {
  if (arg instanceof PositionIndex) return arg;
  if (arg && typeof arg === "object") {
    const rec = arg as Record<string, unknown>;
    if (typeof rec["positionToCharOffset"] === "function") {
      return arg as PositionIndex;
    }
    if (typeof rec["sourceText"] === "string") {
      return new PositionIndex(rec["sourceText"]);
    }
  }
  return new PositionIndex("");
}
