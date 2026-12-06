// SPDX-License-Identifier: AGPL-3.0-or-later

import { LilypondErrorCode } from "./errors.js";
import {
  RATIONAL_ZERO,
  addRational,
  equalsRational,
  formatRational,
  mulRational,
  parseLilypondDuration,
  parseLilypondTimeSignature,
  rational,
  type Rational,
} from "./rational.js";

export interface LilypondSyntaxNode {
  type: string;
  text?: string | undefined;
  startIndex?: number | undefined;
  endIndex?: number | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
  isError?: boolean | undefined;
  hasError?: boolean | (() => boolean) | undefined;
  children?: LilypondSyntaxNode[] | undefined;
  childCount?: number | undefined;
  child?: ((index: number) => LilypondSyntaxNode | null) | undefined;
}

export interface LilypondLintDiagnostic {
  readonly code: string;
  readonly rule: string;
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface ParsedLilypondNote {
  readonly valid: boolean;
  readonly isRest: boolean;
  readonly isSkip: boolean;
  readonly pitchName?: string | undefined;
  readonly midi?: number | undefined;
  readonly duration?: Rational | undefined;
  readonly reason?: string | undefined;
}

const PITCH_SEMITONES: Readonly<Record<string, number>> = {
  c: 0,
  d: 2,
  e: 4,
  f: 5,
  g: 7,
  a: 9,
  b: 11,
};

const VALID_PITCH_RE = /^([a-g])(?:(isis|eses|is|es|s|f|ih|eh))?$/;
const NOTE_OR_REST_TOKEN_RE = /^([A-Za-z_]+)('+|,+)?(\d+\.*)?$/;

/**
 * Parses a LilyPond pitch/rest token (e.g., `c'4`, `fis''8.`, `bes,2`, `r4`, `R1`).
 * Returns `valid: false` with a reason when the pitch name or duration is invalid.
 */
export function parseLilypondNoteToken(raw: string, requirePitchOrRest = true): ParsedLilypondNote {
  const token = raw.trim();
  const m = NOTE_OR_REST_TOKEN_RE.exec(token);
  if (!m) {
    return { valid: false, isRest: false, isSkip: false, reason: "malformed note/rest token" };
  }

  const word = m[1]!;
  const octMarks = m[2] ?? "";
  const durStr = m[3] ?? "";

  let duration: Rational | undefined;
  if (durStr) {
    const parsedDur = parseLilypondDuration(durStr);
    if (!parsedDur) {
      return {
        valid: false,
        isRest: false,
        isSkip: false,
        reason: `invalid duration '${durStr}' (expected power of 2 in 1..128 with optional dots)`,
      };
    }
    duration = parsedDur;
  }

  if (word === "r" || word === "R") {
    if (octMarks.length > 0) {
      return {
        valid: false,
        isRest: true,
        isSkip: false,
        reason: "rest token cannot carry octave marks",
      };
    }
    return { valid: true, isRest: true, isSkip: false, duration };
  }

  if (word === "s") {
    return { valid: true, isRest: true, isSkip: true, duration };
  }

  const pitchMatch = VALID_PITCH_RE.exec(word);
  if (!pitchMatch) {
    if (!requirePitchOrRest) {
      return { valid: false, isRest: false, isSkip: false, reason: `unknown identifier '${word}'` };
    }
    return {
      valid: false,
      isRest: false,
      isSkip: false,
      reason: `invalid pitch name '${word}' (expected a..g with optional is/es/isis/eses)`,
    };
  }

  const baseLetter = pitchMatch[1]!;
  const acc = pitchMatch[2] ?? "";
  let octave = 3; // In LilyPond, unshifted `c` is C3 (small octave)
  for (const ch of octMarks) {
    if (ch === "'") octave++;
    else if (ch === ",") octave--;
  }

  let accOffset = 0;
  if (acc === "is") accOffset = 1;
  else if (acc === "isis") accOffset = 2;
  else if (acc === "es" || acc === "s") accOffset = -1;
  else if (acc === "eses") accOffset = -2;

  const midi = (octave + 1) * 12 + PITCH_SEMITONES[baseLetter]! + accOffset;
  const accDisp =
    accOffset === 1 ? "#" : accOffset === 2 ? "##" : accOffset === -1 ? "b" : accOffset === -2 ? "bb" : "";

  return {
    valid: true,
    isRest: false,
    isSkip: false,
    pitchName: `${baseLetter.toUpperCase()}${accDisp}${octave}`,
    midi,
    duration,
  };
}

function getChildren(node: LilypondSyntaxNode): LilypondSyntaxNode[] {
  if (Array.isArray(node.children)) return node.children;
  if (typeof node.childCount === "number" && typeof node.child === "function") {
    const out: LilypondSyntaxNode[] = [];
    for (let i = 0; i < node.childCount; i++) {
      const c = node.child(i);
      if (c) out.push(c);
    }
    return out;
  }
  return [];
}

function spanOf(node: LilypondSyntaxNode): { startOffset: number; endOffset: number } {
  return {
    startOffset: node.startOffset ?? node.startIndex ?? 0,
    endOffset: node.endOffset ?? node.endIndex ?? 0,
  };
}

function textOf(node: LilypondSyntaxNode, sourceText?: string): string {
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
  rootNode: LilypondSyntaxNode,
  sourceText: string | undefined,
  diagnostics: LilypondLintDiagnostic[],
): void {
  const walk = (n: LilypondSyntaxNode): void => {
    if (n.type === "ERROR" || n.isError) {
      const { startOffset, endOffset } = spanOf(n);
      diagnostics.push({
        code: LilypondErrorCode.PARSE_ERROR.code,
        rule: LilypondErrorCode.PARSE_ERROR.rule,
        severity: LilypondErrorCode.PARSE_ERROR.severity,
        message: LilypondErrorCode.PARSE_ERROR.message(textOf(n, sourceText).trim().slice(0, 32)),
        startOffset,
        endOffset,
      });
      return;
    }
    for (const c of getChildren(n)) walk(c);
  };
  walk(rootNode);

  const hasErr = typeof rootNode.hasError === "function" ? rootNode.hasError() : Boolean(rootNode.hasError);
  if (hasErr && !diagnostics.some((d) => d.code === LilypondErrorCode.PARSE_ERROR.code)) {
    const { startOffset, endOffset } = spanOf(rootNode);
    diagnostics.push({
      code: LilypondErrorCode.PARSE_ERROR.code,
      rule: LilypondErrorCode.PARSE_ERROR.rule,
      severity: LilypondErrorCode.PARSE_ERROR.severity,
      message: LilypondErrorCode.PARSE_ERROR.message("document"),
      startOffset,
      endOffset,
    });
  }
}

interface LyToken {
  readonly kind:
    | "cmd"
    | "string"
    | "scheme"
    | "fraction"
    | "duration"
    | "ident"
    | "lbrace"
    | "rbrace"
    | "lsimul"
    | "rsimul"
    | "lchord"
    | "rchord"
    | "bar"
    | "eq"
    | "sep"
    | "other";
  readonly text: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

function tokenizeLilypond(source: string): LyToken[] {
  const tokens: LyToken[] = [];
  let i = 0;
  const len = source.length;

  while (i < len) {
    const ch = source[i]!;

    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    // Block comment %{ ... %}
    if (source.startsWith("%{", i)) {
      const end = source.indexOf("%}", i + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }

    // Line comment %...
    if (ch === "%") {
      const nl = source.indexOf("\n", i);
      i = nl === -1 ? len : nl + 1;
      continue;
    }

    // String "..."
    if (ch === '"') {
      let j = i + 1;
      while (j < len) {
        if (source[j] === "\\" && j + 1 < len) {
          j += 2;
        } else if (source[j] === '"') {
          j++;
          break;
        } else {
          j++;
        }
      }
      tokens.push({ kind: "string", text: source.slice(i, j), startOffset: i, endOffset: j });
      i = j;
      continue;
    }

    // Voice separator \\
    if (source.startsWith("\\\\", i)) {
      tokens.push({ kind: "sep", text: "\\\\", startOffset: i, endOffset: i + 2 });
      i += 2;
      continue;
    }

    // Backslash command \version, \score, \relative, etc.
    if (ch === "\\") {
      const m = /^\\[A-Za-z][A-Za-z0-9_-]*/.exec(source.slice(i));
      if (m) {
        tokens.push({
          kind: "cmd",
          text: m[0],
          startOffset: i,
          endOffset: i + m[0].length,
        });
        i += m[0].length;
        continue;
      }
    }

    // Scheme atom #...
    if (ch === "#") {
      const m = /^#(?:#[tfTF]|'?\([^()\r\n]*\)|[A-Za-z0-9_.+-]+)/.exec(source.slice(i));
      if (m) {
        tokens.push({
          kind: "scheme",
          text: m[0],
          startOffset: i,
          endOffset: i + m[0].length,
        });
        i += m[0].length;
        continue;
      }
    }

    if (source.startsWith("<<", i)) {
      tokens.push({ kind: "lsimul", text: "<<", startOffset: i, endOffset: i + 2 });
      i += 2;
      continue;
    }
    if (source.startsWith(">>", i)) {
      tokens.push({ kind: "rsimul", text: ">>", startOffset: i, endOffset: i + 2 });
      i += 2;
      continue;
    }
    if (ch === "{") {
      tokens.push({ kind: "lbrace", text: "{", startOffset: i, endOffset: i + 1 });
      i++;
      continue;
    }
    if (ch === "}") {
      tokens.push({ kind: "rbrace", text: "}", startOffset: i, endOffset: i + 1 });
      i++;
      continue;
    }
    if (ch === "<") {
      tokens.push({ kind: "lchord", text: "<", startOffset: i, endOffset: i + 1 });
      i++;
      continue;
    }
    if (ch === ">") {
      tokens.push({ kind: "rchord", text: ">", startOffset: i, endOffset: i + 1 });
      i++;
      continue;
    }
    if (ch === "|") {
      tokens.push({ kind: "bar", text: "|", startOffset: i, endOffset: i + 1 });
      i++;
      continue;
    }
    if (ch === "=") {
      tokens.push({ kind: "eq", text: "=", startOffset: i, endOffset: i + 1 });
      i++;
      continue;
    }

    // Fraction num/den
    const fracMatch = /^\d+\/\d+/.exec(source.slice(i));
    if (fracMatch) {
      tokens.push({
        kind: "fraction",
        text: fracMatch[0],
        startOffset: i,
        endOffset: i + fracMatch[0].length,
      });
      i += fracMatch[0].length;
      continue;
    }

    // Note/rest or identifier with optional octave marks and duration (e.g., fis''8., r4, Staff)
    const identNoteMatch = /^[A-Za-z_]+(?:'+|,+)?(?:\d+\.*)?/.exec(source.slice(i));
    if (identNoteMatch) {
      tokens.push({
        kind: "ident",
        text: identNoteMatch[0],
        startOffset: i,
        endOffset: i + identNoteMatch[0].length,
      });
      i += identNoteMatch[0].length;
      continue;
    }

    // Standalone duration e.g. 4.
    const durMatch = /^\d+\.*/.exec(source.slice(i));
    if (durMatch) {
      tokens.push({
        kind: "duration",
        text: durMatch[0],
        startOffset: i,
        endOffset: i + durMatch[0].length,
      });
      i += durMatch[0].length;
      continue;
    }

    tokens.push({ kind: "other", text: ch, startOffset: i, endOffset: i + 1 });
    i++;
  }

  return tokens;
}

const NON_MUSIC_BLOCK_CMDS = new Set(["\\header", "\\layout", "\\midi", "\\paper", "\\with"]);

function checkDelimitersAndVersion(
  tokens: readonly LyToken[],
  source: string,
  diagnostics: LilypondLintDiagnostic[],
): void {
  const hasVersion = tokens.some((t) => t.kind === "cmd" && t.text === "\\version");
  if (!hasVersion) {
    const first = tokens[0];
    diagnostics.push({
      code: LilypondErrorCode.MISSING_VERSION.code,
      rule: LilypondErrorCode.MISSING_VERSION.rule,
      severity: LilypondErrorCode.MISSING_VERSION.severity,
      message: LilypondErrorCode.MISSING_VERSION.message(),
      startOffset: first?.startOffset ?? 0,
      endOffset: first?.endOffset ?? Math.min(source.length, 1),
    });
  }

  const stack: Array<{ kind: "{" | "<<"; token: LyToken }> = [];
  for (const tok of tokens) {
    if (tok.kind === "lbrace") {
      stack.push({ kind: "{", token: tok });
    } else if (tok.kind === "lsimul") {
      stack.push({ kind: "<<", token: tok });
    } else if (tok.kind === "rbrace") {
      const top = stack[stack.length - 1];
      if (!top || top.kind !== "{") {
        diagnostics.push({
          code: LilypondErrorCode.UNCLOSED_BLOCK.code,
          rule: LilypondErrorCode.UNCLOSED_BLOCK.rule,
          severity: LilypondErrorCode.UNCLOSED_BLOCK.severity,
          message: LilypondErrorCode.UNCLOSED_BLOCK.message("}"),
          startOffset: tok.startOffset,
          endOffset: tok.endOffset,
        });
      } else {
        stack.pop();
      }
    } else if (tok.kind === "rsimul") {
      const top = stack[stack.length - 1];
      if (!top || top.kind !== "<<") {
        diagnostics.push({
          code: LilypondErrorCode.UNCLOSED_BLOCK.code,
          rule: LilypondErrorCode.UNCLOSED_BLOCK.rule,
          severity: LilypondErrorCode.UNCLOSED_BLOCK.severity,
          message: LilypondErrorCode.UNCLOSED_BLOCK.message(">>"),
          startOffset: tok.startOffset,
          endOffset: tok.endOffset,
        });
      } else {
        stack.pop();
      }
    }
  }

  for (const open of stack) {
    diagnostics.push({
      code: LilypondErrorCode.UNCLOSED_BLOCK.code,
      rule: LilypondErrorCode.UNCLOSED_BLOCK.rule,
      severity: LilypondErrorCode.UNCLOSED_BLOCK.severity,
      message: LilypondErrorCode.UNCLOSED_BLOCK.message(open.kind === "{" ? "{ ... }" : "<< ... >>"),
      startOffset: open.token.startOffset,
      endOffset: open.token.endOffset,
    });
  }
}

interface MusicValidationState {
  activeTime: Rational;
  stickyDuration: Rational;
  barAccum: Rational;
  hasBarEvents: boolean;
  barStartOffset: number;
  barNumber: number;
  partialDuration: Rational | null;
  isFirstBar: boolean;
}

function validateMusicTokens(tokens: readonly LyToken[], diagnostics: LilypondLintDiagnostic[]): void {
  const initialState = (startOffset: number): MusicValidationState => ({
    activeTime: rational(4, 4),
    stickyDuration: rational(1, 4),
    barAccum: RATIONAL_ZERO,
    hasBarEvents: false,
    barStartOffset: startOffset,
    barNumber: 0,
    partialDuration: null,
    isFirstBar: true,
  });

  const walkStream = (
    idx: number,
    endDelimiter: "rbrace" | "rsimul" | null,
    inMusicContext: boolean,
    tupletScale: Rational | null,
    state: MusicValidationState,
  ): number => {
    let i = idx;
    while (i < tokens.length) {
      const tok = tokens[i]!;
      if (endDelimiter && tok.kind === endDelimiter) {
        return i + 1;
      }

      if (tok.kind === "cmd") {
        if (tok.text === "\\version") {
          i += tokens[i + 1]?.kind === "string" ? 2 : 1;
          continue;
        }
        if (NON_MUSIC_BLOCK_CMDS.has(tok.text)) {
          i++;
          if (tokens[i]?.kind === "lbrace") {
            i = walkStream(i + 1, "rbrace", false, null, initialState(tokens[i]!.startOffset));
          }
          continue;
        }
        if (tok.text === "\\score") {
          i++;
          if (tokens[i]?.kind === "lbrace") {
            i = walkStream(i + 1, "rbrace", true, null, initialState(tokens[i]!.startOffset));
          }
          continue;
        }
        if (tok.text === "\\new") {
          i += tokens[i + 1]?.kind === "ident" ? 2 : 1;
          if (tokens[i]?.kind === "cmd" && tokens[i]!.text === "\\with") {
            i++;
            if (tokens[i]?.kind === "lbrace") {
              i = walkStream(i + 1, "rbrace", false, null, initialState(tokens[i]!.startOffset));
            }
          }
          continue;
        }
        if (tok.text === "\\relative") {
          i++;
          // Skip optional reference pitch (e.g. `c'` or `f,`)
          if (tokens[i]?.kind === "ident") {
            const ref = parseLilypondNoteToken(tokens[i]!.text, true);
            if (!ref.valid) {
              diagnostics.push({
                code: LilypondErrorCode.INVALID_PITCH_DURATION.code,
                rule: LilypondErrorCode.INVALID_PITCH_DURATION.rule,
                severity: LilypondErrorCode.INVALID_PITCH_DURATION.severity,
                message: LilypondErrorCode.INVALID_PITCH_DURATION.message(
                  tokens[i]!.text,
                  ref.reason ?? "invalid reference pitch",
                ),
                startOffset: tokens[i]!.startOffset,
                endOffset: tokens[i]!.endOffset,
              });
            }
            i++;
          }
          continue;
        }
        if (tok.text === "\\key") {
          // `\key c \major` -> skip tonic + mode
          i++;
          if (tokens[i]?.kind === "ident") {
            const tonic = parseLilypondNoteToken(tokens[i]!.text, true);
            if (!tonic.valid) {
              diagnostics.push({
                code: LilypondErrorCode.INVALID_PITCH_DURATION.code,
                rule: LilypondErrorCode.INVALID_PITCH_DURATION.rule,
                severity: LilypondErrorCode.INVALID_PITCH_DURATION.severity,
                message: LilypondErrorCode.INVALID_PITCH_DURATION.message(
                  tokens[i]!.text,
                  tonic.reason ?? "invalid key tonic",
                ),
                startOffset: tokens[i]!.startOffset,
                endOffset: tokens[i]!.endOffset,
              });
            }
            i++;
          }
          if (tokens[i]?.kind === "cmd") i++;
          continue;
        }
        if (tok.text === "\\time") {
          i++;
          if (tokens[i]?.kind === "fraction") {
            const parsedTime = parseLilypondTimeSignature(tokens[i]!.text);
            if (parsedTime) state.activeTime = parsedTime;
            i++;
          }
          continue;
        }
        if (tok.text === "\\clef") {
          i++;
          if (tokens[i]?.kind === "ident" || tokens[i]?.kind === "string") i++;
          continue;
        }
        if (tok.text === "\\partial") {
          i++;
          if (tokens[i]?.kind === "duration") {
            const partial = parseLilypondDuration(tokens[i]!.text);
            if (partial) state.partialDuration = partial;
            i++;
          }
          continue;
        }
        if (tok.text === "\\tuplet" || tok.text === "\\times") {
          const isTuplet = tok.text === "\\tuplet";
          i++;
          let scale: Rational = rational(2, 3);
          if (tokens[i]?.kind === "fraction") {
            const parts = tokens[i]!.text.split("/");
            const num = Number.parseInt(parts[0]!, 10);
            const den = Number.parseInt(parts[1]!, 10);
            if (num > 0 && den > 0) {
              scale = isTuplet ? rational(den, num) : rational(num, den);
            }
            i++;
          }
          if (tokens[i]?.kind === "lbrace") {
            i = walkStream(i + 1, "rbrace", true, scale, state);
          }
          continue;
        }
        i++;
        continue;
      }

      if (tok.kind === "lbrace") {
        const subState: MusicValidationState = tupletScale
          ? state
          : {
              ...initialState(tok.startOffset),
              activeTime: state.activeTime,
              stickyDuration: state.stickyDuration,
            };
        i = walkStream(i + 1, "rbrace", inMusicContext, tupletScale, subState);
        continue;
      }

      if (tok.kind === "lsimul") {
        // Simultaneous block `<< ... >>` houses independent voices/staves
        i = walkStream(i + 1, "rsimul", inMusicContext, null, initialState(tok.startOffset));
        continue;
      }

      if (tok.kind === "sep") {
        // `\\` resets measure accumulator for the next simultaneous voice
        state.barAccum = RATIONAL_ZERO;
        state.hasBarEvents = false;
        state.barNumber = 0;
        state.isFirstBar = true;
        state.barStartOffset = tok.endOffset;
        i++;
        continue;
      }

      // Skip assignments `ident = value`
      if (tok.kind === "ident" && tokens[i + 1]?.kind === "eq") {
        const varName = tok.text;
        i += 2;
        if (tokens[i]?.kind === "lbrace") {
          const isMusicVar = inMusicContext || varName !== "tagline";
          i = walkStream(i + 1, "rbrace", isMusicVar, null, initialState(tokens[i]!.startOffset));
        } else if (tokens[i]?.kind === "lsimul") {
          i = walkStream(i + 1, "rsimul", true, null, initialState(tokens[i]!.startOffset));
        } else if (tokens[i]?.kind === "cmd" && tokens[i]!.text === "\\relative") {
          // Handled on next iterations inside music context
        } else if (i < tokens.length) {
          i++;
        }
        continue;
      }

      if (!inMusicContext) {
        i++;
        continue;
      }

      // Chord `<c e g>4`
      if (tok.kind === "lchord") {
        i++;
        while (i < tokens.length && tokens[i]!.kind !== "rchord") {
          const inner = tokens[i]!;
          if (inner.kind === "ident") {
            const p = parseLilypondNoteToken(inner.text, true);
            if (!p.valid) {
              diagnostics.push({
                code: LilypondErrorCode.INVALID_PITCH_DURATION.code,
                rule: LilypondErrorCode.INVALID_PITCH_DURATION.rule,
                severity: LilypondErrorCode.INVALID_PITCH_DURATION.severity,
                message: LilypondErrorCode.INVALID_PITCH_DURATION.message(
                  inner.text,
                  p.reason ?? "invalid chord pitch",
                ),
                startOffset: inner.startOffset,
                endOffset: inner.endOffset,
              });
            }
          }
          i++;
        }
        if (tokens[i]?.kind === "rchord") i++;
        let chordDur = state.stickyDuration;
        if (tokens[i]?.kind === "duration") {
          const parsedDur = parseLilypondDuration(tokens[i]!.text);
          if (!parsedDur) {
            diagnostics.push({
              code: LilypondErrorCode.INVALID_PITCH_DURATION.code,
              rule: LilypondErrorCode.INVALID_PITCH_DURATION.rule,
              severity: LilypondErrorCode.INVALID_PITCH_DURATION.severity,
              message: LilypondErrorCode.INVALID_PITCH_DURATION.message(tokens[i]!.text, "invalid chord duration"),
              startOffset: tokens[i]!.startOffset,
              endOffset: tokens[i]!.endOffset,
            });
          } else {
            chordDur = parsedDur;
            state.stickyDuration = parsedDur;
          }
          i++;
        }
        const effective = tupletScale ? mulRational(chordDur, tupletScale) : chordDur;
        state.barAccum = addRational(state.barAccum, effective);
        state.hasBarEvents = true;
        continue;
      }

      // Bar check `|`
      if (tok.kind === "bar") {
        state.barNumber++;
        const expected = state.isFirstBar && state.partialDuration ? state.partialDuration : state.activeTime;
        if (!equalsRational(state.barAccum, expected)) {
          diagnostics.push({
            code: LilypondErrorCode.BAR_DURATION_MISMATCH.code,
            rule: LilypondErrorCode.BAR_DURATION_MISMATCH.rule,
            severity: LilypondErrorCode.BAR_DURATION_MISMATCH.severity,
            message: LilypondErrorCode.BAR_DURATION_MISMATCH.message(
              state.barNumber,
              formatRational(state.barAccum),
              formatRational(expected),
            ),
            startOffset: state.barStartOffset,
            endOffset: tok.endOffset,
          });
        }
        state.barAccum = RATIONAL_ZERO;
        state.hasBarEvents = false;
        state.isFirstBar = false;
        state.barStartOffset = tok.endOffset;
        i++;
        continue;
      }

      // Note or rest token
      if (tok.kind === "ident") {
        const parsed = parseLilypondNoteToken(tok.text, true);
        if (!parsed.valid) {
          diagnostics.push({
            code: LilypondErrorCode.INVALID_PITCH_DURATION.code,
            rule: LilypondErrorCode.INVALID_PITCH_DURATION.rule,
            severity: LilypondErrorCode.INVALID_PITCH_DURATION.severity,
            message: LilypondErrorCode.INVALID_PITCH_DURATION.message(
              tok.text,
              parsed.reason ?? "invalid pitch/duration",
            ),
            startOffset: tok.startOffset,
            endOffset: tok.endOffset,
          });
          i++;
          continue;
        }

        if (parsed.duration) {
          state.stickyDuration = parsed.duration;
        }
        const dur = parsed.duration ?? state.stickyDuration;
        const effective = tupletScale ? mulRational(dur, tupletScale) : dur;
        state.barAccum = addRational(state.barAccum, effective);
        state.hasBarEvents = true;
        i++;
        continue;
      }

      i++;
    }
    return i;
  };

  walkStream(0, null, false, null, initialState(0));
}

function validateLilypondSourceInternal(source: string, diagnostics: LilypondLintDiagnostic[]): void {
  const tokens = tokenizeLilypond(source);
  checkDelimitersAndVersion(tokens, source, diagnostics);
  validateMusicTokens(tokens, diagnostics);
}

/**
 * Lints a parsed `@modelscript/lilypond` CST document against syntax and musical rules.
 */
export function lintLilypondDocument(rootNode: LilypondSyntaxNode, sourceText?: string): LilypondLintDiagnostic[] {
  const diagnostics: LilypondLintDiagnostic[] = [];
  collectParseErrors(rootNode, sourceText, diagnostics);
  const resolved = sourceText ?? textOf(rootNode);
  validateLilypondSourceInternal(resolved, diagnostics);
  return diagnostics;
}

/**
 * Pure-source GNU LilyPond linter usable without a pre-parsed CST.
 */
export function lintLilypondSource(sourceText: string): LilypondLintDiagnostic[] {
  const diagnostics: LilypondLintDiagnostic[] = [];
  validateLilypondSourceInternal(sourceText, diagnostics);
  return diagnostics;
}
