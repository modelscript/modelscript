// SPDX-License-Identifier: AGPL-3.0-or-later

import { AbcErrorCode } from "./errors.js";
import {
  RATIONAL_ZERO,
  addRational,
  compareRational,
  defaultAbcUnitLength,
  equalsRational,
  formatRational,
  mulRational,
  parseAbcLengthMultiplier,
  parseAbcMeter,
  parseAbcUnitLength,
  rational,
  type Rational,
} from "./rational.js";

export interface AbcSyntaxNode {
  type: string;
  text?: string | undefined;
  startIndex?: number | undefined;
  endIndex?: number | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
  isError?: boolean | undefined;
  hasError?: boolean | (() => boolean) | undefined;
  children?: AbcSyntaxNode[] | undefined;
  childCount?: number | undefined;
  child?: ((index: number) => AbcSyntaxNode | null) | undefined;
}

export interface AbcLintDiagnostic {
  readonly code: string;
  readonly rule: string;
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly line?: number | undefined;
}

export interface ParsedAbcNote {
  readonly valid: true;
  readonly isRest: boolean;
  readonly isMultiMeasureRest: boolean;
  readonly multiplier: Rational;
  readonly pitchName?: string | undefined;
  readonly midi?: number | undefined;
}

const LETTER_SEMITONES: Readonly<Record<string, number>> = {
  C: 0,
  D: 2,
  E: 4,
  F: 5,
  G: 7,
  A: 9,
  B: 11,
};

const ABC_NOTE_RE = /^(\^{1,2}|_{1,2}|=)?([A-Ga-g])([',]*)(\d+(?:\/\d*)?|\/+\d*)?$/;
const ABC_REST_RE = /^([xXzZ])(\d+(?:\/\d*)?|\/+\d*)?$/;

/**
 * Parses an ABC note or rest token (e.g., `^f'2`, `C/2`, `_B,`, `z4`) into pitch, MIDI, and length multiplier.
 */
export function parseAbcNoteToken(raw: string): ParsedAbcNote | null {
  const token = raw.trim();
  if (!token) return null;

  const restMatch = ABC_REST_RE.exec(token);
  if (restMatch) {
    const restChar = restMatch[1]!;
    const mult = parseAbcLengthMultiplier(restMatch[2] ?? "");
    if (!mult) return null;
    return {
      valid: true,
      isRest: true,
      isMultiMeasureRest: restChar === "Z" || restChar === "X",
      multiplier: mult,
    };
  }

  const noteMatch = ABC_NOTE_RE.exec(token);
  if (!noteMatch) return null;

  const acc = noteMatch[1] ?? "";
  const letter = noteMatch[2]!;
  const octMarks = noteMatch[3] ?? "";
  const mult = parseAbcLengthMultiplier(noteMatch[4] ?? "");
  if (!mult) return null;

  const isLower = letter >= "a" && letter <= "g";
  let octave = isLower ? 5 : 4;
  for (const ch of octMarks) {
    if (ch === "'") octave++;
    else if (ch === ",") octave--;
  }

  let accOffset = 0;
  if (acc === "^") accOffset = 1;
  else if (acc === "^^") accOffset = 2;
  else if (acc === "_") accOffset = -1;
  else if (acc === "__") accOffset = -2;

  const upper = letter.toUpperCase();
  const baseSemi = LETTER_SEMITONES[upper]!;
  const midi = (octave + 1) * 12 + baseSemi + accOffset;
  const accDisp = acc === "^" ? "#" : acc === "^^" ? "##" : acc === "_" ? "b" : acc === "__" ? "bb" : "";

  return {
    valid: true,
    isRest: false,
    isMultiMeasureRest: false,
    multiplier: mult,
    pitchName: `${upper}${accDisp}${octave}`,
    midi,
  };
}

function getChildren(node: AbcSyntaxNode): AbcSyntaxNode[] {
  if (Array.isArray(node.children)) return node.children;
  if (typeof node.childCount === "number" && typeof node.child === "function") {
    const out: AbcSyntaxNode[] = [];
    for (let i = 0; i < node.childCount; i++) {
      const c = node.child(i);
      if (c) out.push(c);
    }
    return out;
  }
  return [];
}

function spanOf(node: AbcSyntaxNode): { startOffset: number; endOffset: number } {
  return {
    startOffset: node.startOffset ?? node.startIndex ?? 0,
    endOffset: node.endOffset ?? node.endIndex ?? 0,
  };
}

function textOf(node: AbcSyntaxNode, sourceText?: string): string {
  const { startOffset, endOffset } = spanOf(node);
  if (sourceText !== undefined && endOffset >= startOffset) {
    return sourceText.slice(startOffset, endOffset);
  }
  if (node.text !== undefined) return node.text;
  return getChildren(node)
    .map((c) => textOf(c, sourceText))
    .join("");
}

function collectParseErrors(
  rootNode: AbcSyntaxNode,
  sourceText: string | undefined,
  diagnostics: AbcLintDiagnostic[],
): void {
  const walk = (n: AbcSyntaxNode): void => {
    if (n.type === "ERROR" || n.isError) {
      const { startOffset, endOffset } = spanOf(n);
      diagnostics.push({
        code: AbcErrorCode.PARSE_ERROR.code,
        rule: AbcErrorCode.PARSE_ERROR.rule,
        severity: AbcErrorCode.PARSE_ERROR.severity,
        message: AbcErrorCode.PARSE_ERROR.message(textOf(n, sourceText).trim().slice(0, 32)),
        startOffset,
        endOffset,
      });
      return;
    }
    for (const c of getChildren(n)) walk(c);
  };
  walk(rootNode);

  const hasErr = typeof rootNode.hasError === "function" ? rootNode.hasError() : Boolean(rootNode.hasError);
  if (rootHasUnhandledError(hasErr, diagnostics)) {
    const { startOffset, endOffset } = spanOf(rootNode);
    diagnostics.push({
      code: AbcErrorCode.PARSE_ERROR.code,
      rule: AbcErrorCode.PARSE_ERROR.rule,
      severity: AbcErrorCode.PARSE_ERROR.severity,
      message: AbcErrorCode.PARSE_ERROR.message("document"),
      startOffset,
      endOffset,
    });
  }
}

function rootHasUnhandledError(hasErr: boolean, diagnostics: readonly AbcLintDiagnostic[]): boolean {
  return hasErr && !diagnostics.some((d) => d.code === AbcErrorCode.PARSE_ERROR.code);
}

interface LineRecord {
  readonly lineNumber: number;
  readonly raw: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

function splitLinesWithOffsets(source: string): LineRecord[] {
  const records: LineRecord[] = [];
  let offset = 0;
  let lineNumber = 1;
  const parts = source.split("\n");
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i] ?? "";
    const raw = part.endsWith("\r") ? part.slice(0, -1) : part;
    const startOffset = offset;
    const endOffset = offset + raw.length;
    records.push({ lineNumber, raw, startOffset, endOffset });
    offset += part.length + 1;
    lineNumber++;
  }
  return records;
}

function stripInlineComment(line: string): string {
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === '"' && line[i - 1] !== "\\") {
      inQuotes = !inQuotes;
    } else if (ch === "%" && !inQuotes) {
      return line.slice(0, i);
    }
  }
  return line;
}

function defaultTupletRatio(p: number, meter: Rational | "free" | null): Rational {
  const isCompound =
    meter !== null && meter !== "free" && meter.den === 8 && (meter.num === 6 || meter.num === 9 || meter.num === 12);
  let q = 2;
  if (p === 2 || p === 4 || p === 8) q = 3;
  else if (p === 3 || p === 6) q = 2;
  else if (isCompound) q = 3;
  return rational(q, p);
}

interface TuneState {
  hasX: boolean;
  hasT: boolean;
  hasK: boolean;
  inBody: boolean;
  meter: Rational | "free" | null;
  explicitUnit: Rational | null;
  barNumber: number;
  isFirstBar: boolean;
  barDuration: Rational;
  hasBarEvents: boolean;
  hasMultiMeasureRest: boolean;
  barStartOffset: number;
  lastEventDur: Rational | null;
  pendingBrokenFactor: Rational | null;
  tupletRemaining: number;
  tupletScale: Rational;
}

function createInitialTuneState(startOffset: number): TuneState {
  return {
    hasX: false,
    hasT: false,
    hasK: false,
    inBody: false,
    meter: null,
    explicitUnit: null,
    barNumber: 0,
    isFirstBar: true,
    barDuration: RATIONAL_ZERO,
    hasBarEvents: false,
    hasMultiMeasureRest: false,
    barStartOffset: startOffset,
    lastEventDur: null,
    pendingBrokenFactor: null,
    tupletRemaining: 0,
    tupletScale: rational(1, 1),
  };
}

function validateTuneRequiredHeaders(
  state: TuneState,
  anchorStart: number,
  anchorEnd: number,
  diagnostics: AbcLintDiagnostic[],
): void {
  if (!state.hasX) {
    diagnostics.push({
      code: AbcErrorCode.MISSING_REQUIRED_HEADER.code,
      rule: AbcErrorCode.MISSING_REQUIRED_HEADER.rule,
      severity: AbcErrorCode.MISSING_REQUIRED_HEADER.severity,
      message: AbcErrorCode.MISSING_REQUIRED_HEADER.message("X"),
      startOffset: anchorStart,
      endOffset: anchorEnd,
    });
  }
  if (!state.hasT) {
    diagnostics.push({
      code: AbcErrorCode.MISSING_REQUIRED_HEADER.code,
      rule: AbcErrorCode.MISSING_REQUIRED_HEADER.rule,
      severity: AbcErrorCode.MISSING_REQUIRED_HEADER.severity,
      message: AbcErrorCode.MISSING_REQUIRED_HEADER.message("T"),
      startOffset: anchorStart,
      endOffset: anchorEnd,
    });
  }
  if (!state.hasK) {
    diagnostics.push({
      code: AbcErrorCode.MISSING_REQUIRED_HEADER.code,
      rule: AbcErrorCode.MISSING_REQUIRED_HEADER.rule,
      severity: AbcErrorCode.MISSING_REQUIRED_HEADER.severity,
      message: AbcErrorCode.MISSING_REQUIRED_HEADER.message("K"),
      startOffset: anchorStart,
      endOffset: anchorEnd,
    });
  }
}

function activeUnitLength(state: TuneState): Rational {
  return state.explicitUnit ?? defaultAbcUnitLength(state.meter);
}

function closeBar(state: TuneState, barEndOffset: number, lineNumber: number, diagnostics: AbcLintDiagnostic[]): void {
  if (state.hasBarEvents && !state.hasMultiMeasureRest && state.meter && state.meter !== "free") {
    state.barNumber++;
    const isAnacrusis =
      state.isFirstBar &&
      compareRational(state.barDuration, RATIONAL_ZERO) > 0 &&
      compareRational(state.barDuration, state.meter) < 0;

    if (!isAnacrusis && !equalsRational(state.barDuration, state.meter)) {
      diagnostics.push({
        code: AbcErrorCode.BAR_DURATION_MISMATCH.code,
        rule: AbcErrorCode.BAR_DURATION_MISMATCH.rule,
        severity: AbcErrorCode.BAR_DURATION_MISMATCH.severity,
        message: AbcErrorCode.BAR_DURATION_MISMATCH.message(
          state.barNumber,
          formatRational(state.barDuration),
          formatRational(state.meter),
        ),
        startOffset: state.barStartOffset,
        endOffset: barEndOffset,
        line: lineNumber,
      });
    }
    state.isFirstBar = false;
  }

  state.barDuration = RATIONAL_ZERO;
  state.hasBarEvents = false;
  state.hasMultiMeasureRest = false;
  state.barStartOffset = barEndOffset;
  state.lastEventDur = null;
  state.pendingBrokenFactor = null;
}

function scanMusicLine(
  code: string,
  lineStartOffset: number,
  lineNumber: number,
  state: TuneState,
  diagnostics: AbcLintDiagnostic[],
): void {
  const unit = activeUnitLength(state);
  let i = 0;

  while (i < code.length) {
    const ch = code[i]!;
    if (ch === " " || ch === "\t" || ch === "\\") {
      i++;
      continue;
    }

    // Chord symbol "..."
    if (ch === '"') {
      const closeQ = code.indexOf('"', i + 1);
      i = closeQ === -1 ? code.length : closeQ + 1;
      continue;
    }

    // Grace note group {...} (zero duration)
    if (ch === "{") {
      const closeG = code.indexOf("}", i + 1);
      i = closeG === -1 ? code.length : closeG + 1;
      continue;
    }

    // Decoration !...! or +...+
    if (ch === "!" || ch === "+") {
      const closeD = code.indexOf(ch, i + 1);
      i = closeD === -1 ? i + 1 : closeD + 1;
      continue;
    }

    // Inline field [X:...]
    if (ch === "[" && /^[A-Za-z]:/.test(code.slice(i + 1, i + 3))) {
      const closeB = code.indexOf("]", i + 1);
      const endIdx = closeB === -1 ? code.length : closeB + 1;
      const inner = code.slice(i + 1, closeB === -1 ? code.length : closeB);
      const key = inner[0]!;
      const val = inner.slice(2).trim();
      if (key === "M") {
        const parsed = parseAbcMeter(val);
        if (parsed === null) {
          diagnostics.push({
            code: AbcErrorCode.INVALID_METER.code,
            rule: AbcErrorCode.INVALID_METER.rule,
            severity: AbcErrorCode.INVALID_METER.severity,
            message: AbcErrorCode.INVALID_METER.message(val),
            startOffset: lineStartOffset + i,
            endOffset: lineStartOffset + endIdx,
            line: lineNumber,
          });
        } else {
          state.meter = parsed;
        }
      } else if (key === "L") {
        const parsed = parseAbcUnitLength(val);
        if (parsed === null) {
          diagnostics.push({
            code: AbcErrorCode.INVALID_UNIT_LENGTH.code,
            rule: AbcErrorCode.INVALID_UNIT_LENGTH.rule,
            severity: AbcErrorCode.INVALID_UNIT_LENGTH.severity,
            message: AbcErrorCode.INVALID_UNIT_LENGTH.message(val),
            startOffset: lineStartOffset + i,
            endOffset: lineStartOffset + endIdx,
            line: lineNumber,
          });
        } else {
          state.explicitUnit = parsed;
        }
      }
      i = endIdx;
      continue;
    }

    // Barlines: ||, |], [|, |:, :|, ::, |[1-9]?, |[space]
    const barMatch = /^(?:\|\||\|\]|\[\||\|:|:\||::|\|(?:[1-9])?)/.exec(code.slice(i));
    if (barMatch) {
      if (!state.hasBarEvents) {
        state.barStartOffset = lineStartOffset + i + barMatch[0].length;
      } else {
        closeBar(state, lineStartOffset + i + barMatch[0].length, lineNumber, diagnostics);
      }
      i += barMatch[0].length;
      continue;
    }

    // First/second ending marker [1 or [2
    if (ch === "[" && /^[1-9]/.test(code[i + 1] ?? "")) {
      i += 2;
      continue;
    }

    // Chord [CEG]2
    if (ch === "[") {
      const closeC = code.indexOf("]", i + 1);
      if (closeC !== -1) {
        const inner = code.slice(i + 1, closeC);
        const after = code.slice(closeC + 1);
        const sufMatch = /^(\d+(?:\/\d*)?|\/+\d*)?/.exec(after);
        const suf = sufMatch?.[1] ?? "";
        let chordMult: Rational | null = null;
        if (suf) {
          chordMult = parseAbcLengthMultiplier(suf);
        } else {
          const firstNoteMatch = /(?:\^{1,2}|_{1,2}|=)?[A-Ga-g][',]*(\d+(?:\/\d*)?|\/+\d*)?/.exec(inner);
          chordMult = parseAbcLengthMultiplier(firstNoteMatch?.[1] ?? "");
        }
        if (chordMult) {
          let dur = mulRational(unit, chordMult);
          if (state.tupletRemaining > 0) {
            dur = mulRational(dur, state.tupletScale);
            state.tupletRemaining--;
          }
          if (state.pendingBrokenFactor) {
            dur = mulRational(dur, state.pendingBrokenFactor);
            state.pendingBrokenFactor = null;
          }
          state.barDuration = addRational(state.barDuration, dur);
          state.hasBarEvents = true;
          state.lastEventDur = dur;
        }
        i = closeC + 1 + suf.length;
        continue;
      }
    }

    // Tuplet prefix (p or (p:q:r
    const tupMatch = /^\(([2-9])(?::(\d*)(?::(\d*))?)?/.exec(code.slice(i));
    if (tupMatch) {
      const p = Number.parseInt(tupMatch[1]!, 10);
      const q = tupMatch[2] ? Number.parseInt(tupMatch[2], 10) : defaultTupletRatio(p, state.meter).num;
      const r = tupMatch[3] ? Number.parseInt(tupMatch[3], 10) : p;
      if (p > 0 && q > 0 && r > 0) {
        state.tupletScale = rational(q, p);
        state.tupletRemaining = r;
      }
      i += tupMatch[0].length;
      continue;
    }

    // Broken rhythm > or <
    const brkMatch = /^(>+|<+)/.exec(code.slice(i));
    if (brkMatch) {
      const sym = brkMatch[1]!;
      const n = sym.length;
      const dotFactor = rational(2 ** (n + 1) - 1, 2 ** n); // e.g. 3/2 for >, 7/4 for >>
      const shortFactor = rational(1, 2 ** n); // e.g. 1/2 for >, 1/4 for >>
      const firstFactor = sym[0] === ">" ? dotFactor : shortFactor;
      const secondFactor = sym[0] === ">" ? shortFactor : dotFactor;

      if (state.lastEventDur) {
        // Replace lastEventDur contribution with firstFactor * lastEventDur
        const adjusted = mulRational(state.lastEventDur, firstFactor);
        const delta = rational(
          adjusted.num * state.lastEventDur.den - state.lastEventDur.num * adjusted.den,
          adjusted.den * state.lastEventDur.den,
        );
        state.barDuration = addRational(state.barDuration, delta);
      }
      state.pendingBrokenFactor = secondFactor;
      i += sym.length;
      continue;
    }

    // Note or rest token
    const restMatch = /^([xXzZ])(\d+(?:\/\d*)?|\/+\d*)?/.exec(code.slice(i));
    if (restMatch) {
      const restChar = restMatch[1]!;
      const mult = parseAbcLengthMultiplier(restMatch[2] ?? "");
      if (restChar === "Z" || restChar === "X") {
        state.hasMultiMeasureRest = true;
        state.hasBarEvents = true;
      } else if (mult) {
        let dur = mulRational(unit, mult);
        if (state.tupletRemaining > 0) {
          dur = mulRational(dur, state.tupletScale);
          state.tupletRemaining--;
        }
        if (state.pendingBrokenFactor) {
          dur = mulRational(dur, state.pendingBrokenFactor);
          state.pendingBrokenFactor = null;
        }
        state.barDuration = addRational(state.barDuration, dur);
        state.hasBarEvents = true;
        state.lastEventDur = dur;
      }
      i += restMatch[0].length;
      continue;
    }

    const noteMatch = /^(\^{1,2}|_{1,2}|=)?([A-Ga-g])([',]*)(\d+(?:\/\d*)?|\/+\d*)?/.exec(code.slice(i));
    if (noteMatch) {
      const mult = parseAbcLengthMultiplier(noteMatch[4] ?? "");
      if (mult) {
        let dur = mulRational(unit, mult);
        if (state.tupletRemaining > 0) {
          dur = mulRational(dur, state.tupletScale);
          state.tupletRemaining--;
        }
        if (state.pendingBrokenFactor) {
          dur = mulRational(dur, state.pendingBrokenFactor);
          state.pendingBrokenFactor = null;
        }
        state.barDuration = addRational(state.barDuration, dur);
        state.hasBarEvents = true;
        state.lastEventDur = dur;
      }
      i += noteMatch[0].length;
      continue;
    }

    i++;
  }
}

function validateAbcLines(source: string, diagnostics: AbcLintDiagnostic[]): void {
  const lines = splitLinesWithOffsets(source);
  const nonEmpty = lines.filter((l) => l.raw.trim().length > 0 && !l.raw.trim().startsWith("%"));
  if (nonEmpty.length === 0) {
    validateTuneRequiredHeaders(createInitialTuneState(0), 0, source.length, diagnostics);
    return;
  }

  let state = createInitialTuneState(0);
  let tuneAnchorStart = nonEmpty[0]!.startOffset;
  let tuneAnchorEnd = nonEmpty[0]!.endOffset;
  let startedTune = false;

  for (const rec of lines) {
    const trimmed = rec.raw.trim();
    if (trimmed.length === 0 || trimmed.startsWith("%")) continue;

    const noComment = stripInlineComment(rec.raw).trimEnd();
    const fieldMatch = /^\s*([A-Za-z]):(.*)$/.exec(noComment);

    if (fieldMatch) {
      const key = fieldMatch[1]!;
      const val = fieldMatch[2]!.trim();

      if (key === "X") {
        if (startedTune) {
          validateTuneRequiredHeaders(state, tuneAnchorStart, tuneAnchorEnd, diagnostics);
          state = createInitialTuneState(rec.startOffset);
        }
        startedTune = true;
        tuneAnchorStart = rec.startOffset;
        tuneAnchorEnd = rec.endOffset;
        state.hasX = true;
        continue;
      }

      if (!startedTune) {
        startedTune = true;
        tuneAnchorStart = rec.startOffset;
        tuneAnchorEnd = rec.endOffset;
      }

      if (key === "T") {
        state.hasT = true;
      } else if (key === "K") {
        state.hasK = true;
        state.inBody = true;
        state.barStartOffset = rec.endOffset + 1;
      } else if (key === "M") {
        const parsed = parseAbcMeter(val);
        if (parsed === null) {
          diagnostics.push({
            code: AbcErrorCode.INVALID_METER.code,
            rule: AbcErrorCode.INVALID_METER.rule,
            severity: AbcErrorCode.INVALID_METER.severity,
            message: AbcErrorCode.INVALID_METER.message(val),
            startOffset: rec.startOffset,
            endOffset: rec.endOffset,
            line: rec.lineNumber,
          });
        } else {
          state.meter = parsed;
        }
      } else if (key === "L") {
        const parsed = parseAbcUnitLength(val);
        if (parsed === null) {
          diagnostics.push({
            code: AbcErrorCode.INVALID_UNIT_LENGTH.code,
            rule: AbcErrorCode.INVALID_UNIT_LENGTH.rule,
            severity: AbcErrorCode.INVALID_UNIT_LENGTH.severity,
            message: AbcErrorCode.INVALID_UNIT_LENGTH.message(val),
            startOffset: rec.startOffset,
            endOffset: rec.endOffset,
            line: rec.lineNumber,
          });
        } else {
          state.explicitUnit = parsed;
        }
      } else if (key === "V") {
        // Switching voice resets bar accumulation for the new voice stream
        state.barDuration = RATIONAL_ZERO;
        state.hasBarEvents = false;
        state.hasMultiMeasureRest = false;
        state.isFirstBar = true;
        state.lastEventDur = null;
        state.pendingBrokenFactor = null;
      }
      continue;
    }

    if (!startedTune) {
      startedTune = true;
      tuneAnchorStart = rec.startOffset;
      tuneAnchorEnd = rec.endOffset;
    }

    if (state.inBody) {
      scanMusicLine(noComment, rec.startOffset, rec.lineNumber, state, diagnostics);
    }
  }

  validateTuneRequiredHeaders(state, tuneAnchorStart, tuneAnchorEnd, diagnostics);
}

/**
 * Lints a parsed `@modelscript/abc` CST document against syntax and ABC semantic rules.
 */
export function lintAbcDocument(rootNode: AbcSyntaxNode, sourceText?: string): AbcLintDiagnostic[] {
  const diagnostics: AbcLintDiagnostic[] = [];
  collectParseErrors(rootNode, sourceText, diagnostics);
  const resolved = sourceText ?? textOf(rootNode);
  validateAbcLines(resolved, diagnostics);
  return diagnostics;
}

/**
 * Pure-source ABC Music Notation linter usable without a pre-parsed CST.
 */
export function lintAbcSource(sourceText: string): AbcLintDiagnostic[] {
  const diagnostics: AbcLintDiagnostic[] = [];
  validateAbcLines(sourceText, diagnostics);
  return diagnostics;
}
