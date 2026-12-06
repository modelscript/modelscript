// SPDX-License-Identifier: AGPL-3.0-or-later

import { HumdrumErrorCode } from "./errors.js";

export interface HumdrumSyntaxNode {
  type: string;
  text?: string | undefined;
  startIndex?: number | undefined;
  endIndex?: number | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
  isError?: boolean | undefined;
  hasError?: boolean | (() => boolean) | undefined;
  children?: HumdrumSyntaxNode[] | undefined;
  childCount?: number | undefined;
  child?: ((index: number) => HumdrumSyntaxNode | null) | undefined;
}

export interface HumdrumLintDiagnostic {
  readonly code: string;
  readonly rule: string;
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly line?: number | undefined;
}

export interface ParsedKernNote {
  readonly valid: true;
  readonly isNull: boolean;
  readonly isRest: boolean;
  readonly duration?: number | undefined;
  readonly dots: number;
  readonly pitchName?: string | undefined;
  readonly midi?: number | undefined;
}

export interface InvalidKernNote {
  readonly valid: false;
  readonly reason: string;
}

export type KernSubtokenParse = ParsedKernNote | InvalidKernNote;

const LETTER_SEMITONES: Record<string, number> = {
  c: 0,
  d: 2,
  e: 4,
  f: 5,
  g: 7,
  a: 9,
  b: 11,
};

const KERN_PREFIX_RE = /^[(){}[\]_`~^'<>]+/;
const KERN_SUFFIX_RE = /[\]})';~^`kKjJlLqQPp<>:,.*&@+]+$/;
const KERN_REST_RE = /^(\d+(?:%\d+)?)(\.*)r(.*)$/;
const KERN_PITCH_RE = /^(\d+(?:%\d+)?)?(\.*)([a-g]+|[A-G]+)(##|--|#|n|-)?(.*)$/;

/**
 * Parses and validates a single Humdrum `**kern` subtoken (e.g., `4c#`, `8.dd-`, `4r`, `.`).
 */
export function parseKernSubtoken(raw: string): KernSubtokenParse {
  const token = raw.trim();
  if (token.length === 0) {
    return { valid: false, reason: "empty token" };
  }
  if (token === ".") {
    return { valid: true, isNull: true, isRest: false, dots: 0 };
  }

  // Strip leading phrase/slur/tie/beam markers
  let core = token.replace(KERN_PREFIX_RE, "");
  // Strip optional leading grace-note marker if followed by duration or pitch
  let isGrace = false;
  if (core.startsWith("q") || core.startsWith("Q")) {
    isGrace = true;
    core = core.slice(1);
  }

  // Handle rest token
  const restMatch = KERN_REST_RE.exec(core);
  if (restMatch) {
    const durStr = restMatch[1] ?? "";
    const dotsStr = restMatch[2] ?? "";
    const trailing = restMatch[3] ?? "";
    if (trailing.length > 0 && trailing.replace(KERN_SUFFIX_RE, "").length > 0) {
      return { valid: false, reason: `unexpected trailing characters '${trailing}' in rest` };
    }
    const duration = parseKernDuration(durStr);
    if (duration === null) {
      return { valid: false, reason: `invalid duration '${durStr}'` };
    }
    return { valid: true, isNull: false, isRest: true, duration, dots: dotsStr.length };
  }

  // Handle pitch token
  const pitchMatch = KERN_PITCH_RE.exec(core);
  if (!pitchMatch) {
    return { valid: false, reason: "expected <duration><pitch> or <duration>r" };
  }

  const durStr = pitchMatch[1] ?? "";
  const dotsStr = pitchMatch[2] ?? "";
  const letters = pitchMatch[3] ?? "";
  const accidental = pitchMatch[4] ?? "";
  const trailing = pitchMatch[5] ?? "";

  const isGraceSuffix = trailing.includes("q") || trailing.includes("Q");
  if (durStr.length === 0 && !isGrace && !isGraceSuffix) {
    return { valid: false, reason: "missing duration value" };
  }
  if (dotsStr.length > 0 && durStr.length === 0) {
    return { valid: false, reason: "augmentation dot requires a duration" };
  }

  // All pitch letters in a single **kern note must be identical (e.g., 'cc', 'CC', 'g')
  const firstLetter = letters[0] ?? "";
  for (let i = 1; i < letters.length; i++) {
    if (letters[i] !== firstLetter) {
      return { valid: false, reason: `inconsistent octave letter sequence '${letters}'` };
    }
  }

  if (trailing.length > 0) {
    const remaining = trailing.replace(KERN_SUFFIX_RE, "");
    if (remaining.length > 0) {
      return { valid: false, reason: `unexpected suffix '${remaining}'` };
    }
  }

  let duration: number | undefined;
  if (durStr.length > 0) {
    const parsedDur = parseKernDuration(durStr);
    if (parsedDur === null) {
      return { valid: false, reason: `invalid duration '${durStr}'` };
    }
    duration = parsedDur;
  }

  const lower = firstLetter.toLowerCase();
  const baseSemitone = LETTER_SEMITONES[lower];
  if (baseSemitone === undefined) {
    return { valid: false, reason: `unknown pitch letter '${firstLetter}'` };
  }

  const isLower = firstLetter >= "a" && firstLetter <= "g";
  const octave = isLower ? 4 + (letters.length - 1) : 3 - (letters.length - 1);
  let accOffset = 0;
  if (accidental === "#") accOffset = 1;
  else if (accidental === "##") accOffset = 2;
  else if (accidental === "-") accOffset = -1;
  else if (accidental === "--") accOffset = -2;

  const midi = (octave + 1) * 12 + baseSemitone + accOffset;
  const pitchName = `${lower.toUpperCase()}${accidental}${octave}`;

  return {
    valid: true,
    isNull: false,
    isRest: false,
    duration,
    dots: dotsStr.length,
    pitchName,
    midi,
  };
}

function parseKernDuration(durStr: string): number | null {
  if (durStr === "0" || durStr === "00") {
    return durStr === "00" ? 0.25 : 0.5;
  }
  if (durStr.includes("%")) {
    const parts = durStr.split("%");
    if (parts.length !== 2) return null;
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (!Number.isInteger(num) || !Number.isInteger(den) || num <= 0 || den <= 0) return null;
    return num / den;
  }
  const n = Number(durStr);
  if (!Number.isInteger(n) || n <= 0) return null;
  return n;
}

function getChildren(node: HumdrumSyntaxNode): HumdrumSyntaxNode[] {
  if (Array.isArray(node.children)) return node.children;
  if (typeof node.childCount === "number" && typeof node.child === "function") {
    const out: HumdrumSyntaxNode[] = [];
    for (let i = 0; i < node.childCount; i++) {
      const c = node.child(i);
      if (c) out.push(c);
    }
    return out;
  }
  return [];
}

function spanOf(node: HumdrumSyntaxNode): { startOffset: number; endOffset: number } {
  return {
    startOffset: node.startOffset ?? node.startIndex ?? 0,
    endOffset: node.endOffset ?? node.endIndex ?? 0,
  };
}

function textOf(node: HumdrumSyntaxNode, sourceText?: string): string {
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
  rootNode: HumdrumSyntaxNode,
  sourceText: string | undefined,
  diagnostics: HumdrumLintDiagnostic[],
): void {
  const walk = (n: HumdrumSyntaxNode): void => {
    if (n.type === "ERROR" || n.isError) {
      const { startOffset, endOffset } = spanOf(n);
      diagnostics.push({
        code: HumdrumErrorCode.PARSE_ERROR.code,
        rule: HumdrumErrorCode.PARSE_ERROR.rule,
        severity: HumdrumErrorCode.PARSE_ERROR.severity,
        message: HumdrumErrorCode.PARSE_ERROR.message(textOf(n, sourceText).trim().slice(0, 32)),
        startOffset,
        endOffset,
      });
      return;
    }
    for (const c of getChildren(n)) walk(c);
  };
  walk(rootNode);

  const hasErr = typeof rootNode.hasError === "function" ? rootNode.hasError() : Boolean(rootNode.hasError);
  if (hasErr && !diagnostics.some((d) => d.code === HumdrumErrorCode.PARSE_ERROR.code)) {
    const { startOffset, endOffset } = spanOf(rootNode);
    diagnostics.push({
      code: HumdrumErrorCode.PARSE_ERROR.code,
      rule: HumdrumErrorCode.PARSE_ERROR.rule,
      severity: HumdrumErrorCode.PARSE_ERROR.severity,
      message: HumdrumErrorCode.PARSE_ERROR.message("document"),
      startOffset,
      endOffset,
    });
  }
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

interface SoundingVoice {
  readonly midi: number;
  readonly pitchName: string;
}

function validateHumdrumLines(source: string, diagnostics: HumdrumLintDiagnostic[]): void {
  const lines = splitLinesWithOffsets(source);
  let activeSpines: string[] = [];
  let sawExclusive = false;
  let terminated = false;

  // Previous sounding pitch per spine index for parallel 5ths/8ves
  let prevSounding: Array<SoundingVoice | null> | null = null;

  for (const rec of lines) {
    const trimmed = rec.raw.trim();
    if (trimmed.length === 0) continue;

    // Global comments apply to all spines and have no tab structure
    if (rec.raw.startsWith("!!")) continue;

    const cells = rec.raw.split("\t");
    const cellSpans: Array<{ text: string; startOffset: number; endOffset: number }> = [];
    let cursor = rec.startOffset;
    for (const c of cells) {
      cellSpans.push({ text: c, startOffset: cursor, endOffset: cursor + c.length });
      cursor += c.length + 1;
    }

    const isExclusive = cells[0]!.startsWith("**");
    const isInterp = !isExclusive && cells[0]!.startsWith("*");
    const isLocalComment = !rec.raw.startsWith("!!") && cells[0]!.startsWith("!");
    const isBarline = cells[0]!.startsWith("=");

    if (isExclusive) {
      activeSpines = cells.map((c) => c.trim());
      sawExclusive = true;
      terminated = false;
      prevSounding = null;
      continue;
    }

    if (sawExclusive && activeSpines.length > 0 && cells.length !== activeSpines.length) {
      diagnostics.push({
        code: HumdrumErrorCode.INCONSISTENT_SPINE_COUNT.code,
        rule: HumdrumErrorCode.INCONSISTENT_SPINE_COUNT.rule,
        severity: HumdrumErrorCode.INCONSISTENT_SPINE_COUNT.severity,
        message: HumdrumErrorCode.INCONSISTENT_SPINE_COUNT.message(activeSpines.length, cells.length, rec.lineNumber),
        startOffset: rec.startOffset,
        endOffset: rec.endOffset,
        line: rec.lineNumber,
      });
    }

    if (isInterp) {
      // Update active spines for manipulators (*-, *^, *v, *+)
      const nextSpines: string[] = [];
      let i = 0;
      while (i < cells.length) {
        const tok = (cells[i] ?? "").trim();
        const curType = activeSpines[i] ?? "**kern";
        if (tok === "*-") {
          // Spine terminates
        } else if (tok === "*^") {
          nextSpines.push(curType, curType);
        } else if (tok === "*+") {
          nextSpines.push(curType, "**kern");
        } else if (tok === "*v") {
          nextSpines.push(curType);
          while (i + 1 < cells.length && (cells[i + 1] ?? "").trim() === "*v") {
            i++;
          }
        } else {
          nextSpines.push(curType);
        }
        i++;
      }
      if (cells.some((c) => c.trim() === "*-" || c.trim() === "*^" || c.trim() === "*+" || c.trim() === "*v")) {
        activeSpines = nextSpines;
        prevSounding = null;
        if (activeSpines.length === 0) {
          terminated = true;
        }
      }
      continue;
    }

    if (isLocalComment || isBarline) {
      continue;
    }

    // Data line: validate **kern tokens and parallel 5ths/8ves
    const currSounding: Array<SoundingVoice | null> = [];
    const currAttacked: boolean[] = [];

    for (let col = 0; col < cells.length; col++) {
      const cellSpan = cellSpans[col]!;
      const spineKind = activeSpines[col] ?? (sawExclusive ? "" : "**kern");
      if (spineKind !== "**kern") {
        currSounding.push(null);
        currAttacked.push(false);
        continue;
      }

      const rawCell = cellSpan.text.trim();
      if (rawCell.length === 0) {
        diagnostics.push({
          code: HumdrumErrorCode.INVALID_KERN_TOKEN.code,
          rule: HumdrumErrorCode.INVALID_KERN_TOKEN.rule,
          severity: HumdrumErrorCode.INVALID_KERN_TOKEN.severity,
          message: HumdrumErrorCode.INVALID_KERN_TOKEN.message("", col, "empty cell (use '.' for null token)"),
          startOffset: cellSpan.startOffset,
          endOffset: cellSpan.endOffset,
          line: rec.lineNumber,
        });
        currSounding.push(null);
        currAttacked.push(false);
        continue;
      }

      const subtokens = rawCell.split(/\s+/);
      let primaryVoice: SoundingVoice | null = null;
      let hasRest = false;
      let isNullCell = true;

      for (const sub of subtokens) {
        const parsed = parseKernSubtoken(sub);
        if (!parsed.valid) {
          diagnostics.push({
            code: HumdrumErrorCode.INVALID_KERN_TOKEN.code,
            rule: HumdrumErrorCode.INVALID_KERN_TOKEN.rule,
            severity: HumdrumErrorCode.INVALID_KERN_TOKEN.severity,
            message: HumdrumErrorCode.INVALID_KERN_TOKEN.message(sub, col, parsed.reason),
            startOffset: cellSpan.startOffset,
            endOffset: cellSpan.endOffset,
            line: rec.lineNumber,
          });
          isNullCell = false;
        } else if (!parsed.isNull) {
          isNullCell = false;
          if (parsed.isRest) {
            hasRest = true;
          } else if (parsed.midi !== undefined && parsed.pitchName !== undefined && primaryVoice === null) {
            primaryVoice = { midi: parsed.midi, pitchName: parsed.pitchName };
          }
        }
      }

      if (isNullCell && prevSounding && col < prevSounding.length) {
        // Null token '.' sustains the previous sounding note (no new attack)
        currSounding.push(prevSounding[col] ?? null);
        currAttacked.push(false);
      } else if (hasRest) {
        currSounding.push(null);
        currAttacked.push(false);
      } else {
        currSounding.push(primaryVoice);
        currAttacked.push(primaryVoice !== null);
      }
    }

    // Check parallel fifths & octaves across all pairs of **kern spines
    if (prevSounding && currSounding.length >= 2 && prevSounding.length === currSounding.length) {
      for (let a = 0; a < currSounding.length; a++) {
        for (let b = a + 1; b < currSounding.length; b++) {
          const prevA = prevSounding[a];
          const prevB = prevSounding[b];
          const currA = currSounding[a];
          const currB = currSounding[b];
          if (!prevA || !prevB || !currA || !currB) continue;
          if (!currAttacked[a] && !currAttacked[b]) continue;

          const deltaA = currA.midi - prevA.midi;
          const deltaB = currB.midi - prevB.midi;
          // Both voices must move in the same direction (parallel / similar motion into perfect consonance)
          if (deltaA === 0 || deltaB === 0 || deltaA * deltaB <= 0) continue;

          const prevInterval = Math.abs(prevB.midi - prevA.midi) % 12;
          const currInterval = Math.abs(currB.midi - currA.midi) % 12;

          if (prevInterval === 7 && currInterval === 7) {
            diagnostics.push({
              code: HumdrumErrorCode.PARALLEL_FIFTHS_OCTAVES.code,
              rule: HumdrumErrorCode.PARALLEL_FIFTHS_OCTAVES.rule,
              severity: HumdrumErrorCode.PARALLEL_FIFTHS_OCTAVES.severity,
              message: HumdrumErrorCode.PARALLEL_FIFTHS_OCTAVES.message(
                "fifths",
                a,
                b,
                `${prevA.pitchName}/${prevB.pitchName}`,
                `${currA.pitchName}/${currB.pitchName}`,
              ),
              startOffset: rec.startOffset,
              endOffset: rec.endOffset,
              line: rec.lineNumber,
            });
          } else if (prevInterval === 0 && currInterval === 0) {
            diagnostics.push({
              code: HumdrumErrorCode.PARALLEL_FIFTHS_OCTAVES.code,
              rule: HumdrumErrorCode.PARALLEL_FIFTHS_OCTAVES.rule,
              severity: HumdrumErrorCode.PARALLEL_FIFTHS_OCTAVES.severity,
              message: HumdrumErrorCode.PARALLEL_FIFTHS_OCTAVES.message(
                "octaves",
                a,
                b,
                `${prevA.pitchName}/${prevB.pitchName}`,
                `${currA.pitchName}/${currB.pitchName}`,
              ),
              startOffset: rec.startOffset,
              endOffset: rec.endOffset,
              line: rec.lineNumber,
            });
          }
        }
      }
    }

    prevSounding = currSounding;
  }

  if (sawExclusive && !terminated && activeSpines.length > 0) {
    const lastNonEmpty = [...lines].reverse().find((l) => l.raw.trim().length > 0);
    diagnostics.push({
      code: HumdrumErrorCode.MISSING_SPINE_TERMINATOR.code,
      rule: HumdrumErrorCode.MISSING_SPINE_TERMINATOR.rule,
      severity: HumdrumErrorCode.MISSING_SPINE_TERMINATOR.severity,
      message: HumdrumErrorCode.MISSING_SPINE_TERMINATOR.message(activeSpines.length),
      startOffset: lastNonEmpty?.startOffset ?? 0,
      endOffset: lastNonEmpty?.endOffset ?? source.length,
      line: lastNonEmpty?.lineNumber,
    });
  }
}

/**
 * Lints a parsed Humdrum CST document against syntax and `**kern` semantic rules.
 */
export function lintHumdrumDocument(rootNode: HumdrumSyntaxNode, sourceText?: string): HumdrumLintDiagnostic[] {
  const diagnostics: HumdrumLintDiagnostic[] = [];
  collectParseErrors(rootNode, sourceText, diagnostics);
  const resolvedSource = sourceText ?? textOf(rootNode);
  validateHumdrumLines(resolvedSource, diagnostics);
  return diagnostics;
}

/**
 * Pure-source Humdrum `**kern` linter usable when no pre-parsed CST is supplied.
 */
export function lintHumdrumSource(sourceText: string): HumdrumLintDiagnostic[] {
  const diagnostics: HumdrumLintDiagnostic[] = [];
  validateHumdrumLines(sourceText, diagnostics);
  return diagnostics;
}
