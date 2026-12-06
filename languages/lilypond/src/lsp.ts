// SPDX-License-Identifier: AGPL-3.0-or-later

import { lintLilypondSource, parseLilypondNoteToken } from "./lints.js";
import { formatRational, parseLilypondTimeSignature } from "./rational.js";

export interface LilypondLspPosition {
  line: number;
  character: number;
}

export interface LilypondLspRange {
  start: LilypondLspPosition;
  end: LilypondLspPosition;
}

export enum LilypondLspSymbolKind {
  File = 1,
  Module = 2,
  Namespace = 3,
  Package = 4,
  Class = 5,
  Property = 7,
  Key = 20,
  Struct = 23,
  Event = 24,
}

export interface LilypondLspDocumentSymbol {
  name: string;
  detail?: string | undefined;
  kind: LilypondLspSymbolKind;
  range: LilypondLspRange;
  selectionRange: LilypondLspRange;
  children?: LilypondLspDocumentSymbol[] | undefined;
}

export interface LilypondLspDiagnostic {
  range: LilypondLspRange;
  severity: 1 | 2 | 3 | 4;
  code: string;
  rule: string;
  source: string;
  message: string;
}

export interface LilypondLspHover {
  contents: {
    kind: "markdown";
    value: string;
  };
  range?: LilypondLspRange | undefined;
}

export interface LilypondLspCompletionItem {
  label: string;
  kind: number;
  detail?: string | undefined;
  documentation?: string | undefined;
  insertText?: string | undefined;
}

const LILYPOND_COMMAND_DOCS: Readonly<Record<string, string>> = {
  "\\version": 'Declares the GNU LilyPond syntax version (e.g. `\\version "2.24.0"`).',
  "\\header": "Defines score metadata (`title`, `composer`, `tagline`, etc.).",
  "\\score": "Top-level score block containing music expressions and optional `\\layout` / `\\midi`.",
  "\\new": "Creates a new engraving context (`Staff`, `Voice`, `PianoStaff`, `ChordNames`).",
  "\\relative": "Interprets pitches relative to the previous pitch (and optional reference pitch).",
  "\\key": "Sets the key signature (`\\key c \\major`, `\\key d \\minor`).",
  "\\time": "Sets the time signature (`\\time 4/4`, `\\time 3/4`, `\\time 6/8`).",
  "\\clef": "Sets the staff clef (`\\clef treble`, `\\clef bass`, `\\clef alto`).",
  "\\partial": "Declares an upbeat/anacrusis partial measure duration (`\\partial 4`).",
  "\\tuplet": "Creates rhythmic tuplets (`\\tuplet 3/2 { c8 d e }`).",
};

function offsetToPosition(source: string, offset: number): LilypondLspPosition {
  const clamped = Math.max(0, Math.min(offset, source.length));
  let line = 0;
  let lastLineStart = 0;
  for (let i = 0; i < clamped; i++) {
    if (source.charCodeAt(i) === 10) {
      line++;
      lastLineStart = i + 1;
    }
  }
  return { line, character: clamped - lastLineStart };
}

function positionToOffset(source: string, posOrOffset: LilypondLspPosition | number): number {
  if (typeof posOrOffset === "number") {
    return Math.max(0, Math.min(posOrOffset, source.length));
  }
  const lines = source.split("\n");
  let offset = 0;
  const targetLine = Math.max(0, Math.min(posOrOffset.line, lines.length - 1));
  for (let i = 0; i < targetLine; i++) {
    offset += (lines[i]?.length ?? 0) + 1;
  }
  const lineText = lines[targetLine] ?? "";
  return offset + Math.max(0, Math.min(posOrOffset.character, lineText.length));
}

/**
 * Validates a GNU LilyPond document and returns LSP diagnostics.
 */
export function validateLilypond(source: string): LilypondLspDiagnostic[] {
  return lintLilypondSource(source).map((d) => ({
    range: {
      start: offsetToPosition(source, d.startOffset),
      end: offsetToPosition(source, d.endOffset),
    },
    severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
    code: d.code,
    rule: d.rule,
    source: "lilypond",
    message: d.message,
  }));
}

/**
 * Extracts hierarchical LSP document symbols for LilyPond `\version`, `\header`, `\score`, `\new`, and `\relative`.
 */
export function getLilypondDocumentSymbols(source: string): LilypondLspDocumentSymbol[] {
  const lines = source.split(/\r?\n/);
  const symbols: LilypondLspDocumentSymbol[] = [];
  let currentScore: LilypondLspDocumentSymbol | null = null;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? "";
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("%")) continue;

    const range: LilypondLspRange = {
      start: { line: i, character: 0 },
      end: { line: i, character: raw.length },
    };

    const verMatch = /^\\version\s+"([^"]+)"/.exec(trimmed);
    if (verMatch) {
      symbols.push({
        name: `\\version ${verMatch[1]!}`,
        detail: "LilyPond Version",
        kind: LilypondLspSymbolKind.Property,
        range,
        selectionRange: range,
      });
      continue;
    }

    if (trimmed.startsWith("\\header")) {
      symbols.push({
        name: "\\header",
        detail: "Score Metadata",
        kind: LilypondLspSymbolKind.Package,
        range,
        selectionRange: range,
      });
      continue;
    }

    if (trimmed.startsWith("\\score")) {
      currentScore = {
        name: "\\score",
        detail: "Score Block",
        kind: LilypondLspSymbolKind.Module,
        range: { start: range.start, end: range.end },
        selectionRange: range,
        children: [],
      };
      symbols.push(currentScore);
      continue;
    }

    const newMatch = /^\\new\s+([A-Za-z_]+)/.exec(trimmed);
    if (newMatch) {
      const sym: LilypondLspDocumentSymbol = {
        name: `\\new ${newMatch[1]!}`,
        detail: "Context",
        kind: LilypondLspSymbolKind.Class,
        range,
        selectionRange: range,
      };
      if (currentScore?.children) {
        currentScore.children.push(sym);
        currentScore.range.end = range.end;
      } else {
        symbols.push(sym);
      }
      continue;
    }

    const relMatch = /\\relative(?:\s+([a-g](?:is|es|isis|eses)?[',]*))?/.exec(trimmed);
    if (relMatch) {
      const sym: LilypondLspDocumentSymbol = {
        name: relMatch[1] ? `\\relative ${relMatch[1]}` : "\\relative",
        detail: "Relative Music",
        kind: LilypondLspSymbolKind.Namespace,
        range,
        selectionRange: range,
      };
      if (currentScore?.children) {
        currentScore.children.push(sym);
        currentScore.range.end = range.end;
      } else {
        symbols.push(sym);
      }
      continue;
    }

    if (currentScore) {
      currentScore.range.end = range.end;
    }
  }

  return symbols;
}

/**
 * Returns Markdown hover information for LilyPond commands, time signatures, and note/rest tokens.
 */
export function getLilypondHover(source: string, position: LilypondLspPosition | number): LilypondLspHover | null {
  const offset = positionToOffset(source, position);
  const pos = typeof position === "number" ? offsetToPosition(source, offset) : position;
  const lines = source.split(/\r?\n/);
  const lineText = lines[pos.line];
  if (lineText === undefined) return null;

  let start = pos.character;
  let end = pos.character;
  while (start > 0 && !/[\s{}<>()[\]|"]/.test(lineText[start - 1] ?? "")) start--;
  while (end < lineText.length && !/[\s{}<>()[\]|"]/.test(lineText[end] ?? "")) end++;
  const token = lineText.slice(start, end).trim();
  if (!token) return null;

  const range: LilypondLspRange = {
    start: { line: pos.line, character: start },
    end: { line: pos.line, character: end },
  };

  if (token.startsWith("\\")) {
    const doc = LILYPOND_COMMAND_DOCS[token] ?? `GNU LilyPond command \`${token}\`.`;
    return {
      contents: {
        kind: "markdown",
        value: `**LilyPond Command** \`${token}\`\n\n${doc}`,
      },
      range,
    };
  }

  const timeFrac = parseLilypondTimeSignature(token);
  if (timeFrac) {
    return {
      contents: {
        kind: "markdown",
        value: `**Time Signature** \`${token}\`\n\n- Measure capacity: \`${formatRational(timeFrac)}\` whole note(s)`,
      },
      range,
    };
  }

  const parsed = parseLilypondNoteToken(token, true);
  if (parsed.valid) {
    if (parsed.isRest) {
      return {
        contents: {
          kind: "markdown",
          value: `**LilyPond ${parsed.isSkip ? "Skip" : "Rest"}** (\`${token}\`)${parsed.duration ? `\n\n- Duration: \`${formatRational(parsed.duration)}\` whole note(s)` : ""}`,
        },
        range,
      };
    }
    return {
      contents: {
        kind: "markdown",
        value: `**LilyPond Note** (\`${token}\`)\n\n- Pitch: **${parsed.pitchName}** (MIDI ${parsed.midi})${parsed.duration ? `\n- Duration: \`${formatRational(parsed.duration)}\` whole note(s)` : ""}`,
      },
      range,
    };
  }

  return null;
}

const LILYPOND_COMPLETIONS: LilypondLspCompletionItem[] = [
  { label: "\\version", kind: 14, detail: "Version header", insertText: '\\version "2.24.0"' },
  { label: "\\header", kind: 14, detail: "Metadata header block", insertText: '\\header {\n  title = ""\n}' },
  { label: "\\score", kind: 14, detail: "Score block", insertText: "\\score {\n  \n}" },
  { label: "\\new Staff", kind: 14, detail: "New Staff context", insertText: "\\new Staff {\n  \n}" },
  { label: "\\relative", kind: 14, detail: "Relative pitch mode", insertText: "\\relative c' {\n  \n}" },
  { label: "\\key", kind: 14, detail: "Key signature", insertText: "\\key c \\major" },
  { label: "\\time", kind: 14, detail: "Time signature", insertText: "\\time 4/4" },
  { label: "\\clef", kind: 14, detail: "Clef designation", insertText: "\\clef treble" },
  { label: "\\partial", kind: 14, detail: "Anacrusis / pickup", insertText: "\\partial 4" },
  { label: "\\tuplet", kind: 14, detail: "Tuplet group", insertText: "\\tuplet 3/2 { c8 d e }" },
  { label: "c'4", kind: 6, detail: "Middle C quarter note", insertText: "c'4" },
  { label: "r4", kind: 6, detail: "Quarter rest", insertText: "r4" },
];

/**
 * Returns GNU LilyPond completion items at the cursor position.
 */
export function getLilypondCompletions(
  source: string,
  position: LilypondLspPosition | number,
): LilypondLspCompletionItem[] {
  const offset = positionToOffset(source, position);
  const pos = typeof position === "number" ? offsetToPosition(source, offset) : position;
  const lines = source.split(/\r?\n/);
  const lineText = lines[pos.line] ?? "";
  const beforeCursor = lineText.slice(0, pos.character);
  const match = /([^\s{}<>()[\]|"]*)$/.exec(beforeCursor);
  const prefix = match?.[1] ?? "";

  if (!prefix) return LILYPOND_COMPLETIONS;
  return LILYPOND_COMPLETIONS.filter((item) => item.label.startsWith(prefix));
}
