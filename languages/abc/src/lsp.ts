// SPDX-License-Identifier: AGPL-3.0-or-later

import { lintAbcSource, parseAbcNoteToken } from "./lints.js";
import {
  defaultAbcUnitLength,
  formatRational,
  mulRational,
  parseAbcMeter,
  parseAbcUnitLength,
  type Rational,
} from "./rational.js";

export interface AbcLspPosition {
  line: number;
  character: number;
}

export interface AbcLspRange {
  start: AbcLspPosition;
  end: AbcLspPosition;
}

export enum AbcLspSymbolKind {
  File = 1,
  Module = 2,
  Namespace = 3,
  Package = 4,
  Class = 5,
  Method = 6,
  Property = 7,
  Field = 8,
  Key = 20,
  Struct = 23,
  Event = 24,
}

export interface AbcLspDocumentSymbol {
  name: string;
  detail?: string | undefined;
  kind: AbcLspSymbolKind;
  range: AbcLspRange;
  selectionRange: AbcLspRange;
  children?: AbcLspDocumentSymbol[] | undefined;
}

export interface AbcLspDiagnostic {
  range: AbcLspRange;
  severity: 1 | 2 | 3 | 4;
  code: string;
  rule: string;
  source: string;
  message: string;
}

export interface AbcLspHover {
  contents: {
    kind: "markdown";
    value: string;
  };
  range?: AbcLspRange | undefined;
}

export interface AbcLspCompletionItem {
  label: string;
  kind: number;
  detail?: string | undefined;
  documentation?: string | undefined;
  insertText?: string | undefined;
}

const HEADER_FIELD_DOCS: Readonly<Record<string, string>> = {
  X: "Reference number (starts a new ABC tune).",
  T: "Tune title.",
  C: "Composer name.",
  M: "Meter / time signature (`4/4`, `3/4`, `6/8`, `C`, `C|`, `none`).",
  L: "Unit note length (`1/4`, `1/8`, `1/16`, etc.).",
  Q: "Tempo marking (e.g. `1/4=120`).",
  K: "Key signature (last header field before the tune body).",
  R: "Rhythm / tune type (e.g. `Reel`, `Jig`, `Waltz`).",
  V: "Voice declaration.",
};

function offsetToPosition(source: string, offset: number): AbcLspPosition {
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

function positionToOffset(source: string, posOrOffset: AbcLspPosition | number): number {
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
 * Validates an ABC Music Notation document and returns LSP diagnostics.
 */
export function validateAbc(source: string): AbcLspDiagnostic[] {
  return lintAbcSource(source).map((d) => ({
    range: {
      start: offsetToPosition(source, d.startOffset),
      end: offsetToPosition(source, d.endOffset),
    },
    severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
    code: d.code,
    rule: d.rule,
    source: "abc",
    message: d.message,
  }));
}

/**
 * Extracts hierarchical LSP document symbols for ABC tunes, headers, and sections.
 */
export function getAbcDocumentSymbols(source: string): AbcLspDocumentSymbol[] {
  const lines = source.split(/\r?\n/);
  const symbols: AbcLspDocumentSymbol[] = [];
  let currentTune: AbcLspDocumentSymbol | null = null;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? "";
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("%")) continue;

    const range: AbcLspRange = {
      start: { line: i, character: 0 },
      end: { line: i, character: raw.length },
    };

    const fieldMatch = /^([A-Za-z]):(.*)$/.exec(trimmed);
    if (fieldMatch) {
      const key = fieldMatch[1]!;
      const val = fieldMatch[2]!.trim();
      if (key === "X") {
        currentTune = {
          name: `Tune ${val || "?"}`,
          detail: "ABC Tune",
          kind: AbcLspSymbolKind.Module,
          range: { start: range.start, end: range.end },
          selectionRange: range,
          children: [],
        };
        symbols.push(currentTune);
      } else {
        if (key === "T" && currentTune) {
          currentTune.detail = val;
        }
        const sym: AbcLspDocumentSymbol = {
          name: `${key}:${val ? ` ${val}` : ""}`,
          detail: HEADER_FIELD_DOCS[key] ?? "ABC Information Field",
          kind: key === "K" || key === "M" ? AbcLspSymbolKind.Key : AbcLspSymbolKind.Property,
          range,
          selectionRange: range,
        };
        if (currentTune?.children) {
          currentTune.children.push(sym);
          currentTune.range.end = range.end;
        } else {
          symbols.push(sym);
        }
      }
      continue;
    }

    if (currentTune) {
      currentTune.range.end = range.end;
    }
  }

  return symbols;
}

/**
 * Returns Markdown hover information for ABC headers, barlines, notes, and rests.
 */
export function getAbcHover(source: string, position: AbcLspPosition | number): AbcLspHover | null {
  const offset = positionToOffset(source, position);
  const pos = typeof position === "number" ? offsetToPosition(source, offset) : position;
  const lines = source.split(/\r?\n/);
  const lineText = lines[pos.line];
  if (lineText === undefined) return null;

  const trimmed = lineText.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("%")) {
    return {
      contents: {
        kind: "markdown",
        value: `**ABC Comment**\n\n\`${trimmed}\``,
      },
      range: {
        start: { line: pos.line, character: 0 },
        end: { line: pos.line, character: lineText.length },
      },
    };
  }

  const fieldMatch = /^\s*([A-Za-z]):(.*)$/.exec(lineText);
  if (fieldMatch) {
    const key = fieldMatch[1]!;
    const val = fieldMatch[2]!.trim();
    const doc = HEADER_FIELD_DOCS[key] ?? "ABC information field.";
    return {
      contents: {
        kind: "markdown",
        value: `**ABC Header \`${key}:\`** (\`${val}\`)\n\n${doc}`,
      },
      range: {
        start: { line: pos.line, character: 0 },
        end: { line: pos.line, character: lineText.length },
      },
    };
  }

  // Locate token around cursor
  let start = pos.character;
  let end = pos.character;
  while (start > 0 && !/[\s|[\]()]/.test(lineText[start - 1] ?? "")) start--;
  while (end < lineText.length && !/[\s|[\]()]/.test(lineText[end] ?? "")) end++;
  const token = lineText.slice(start, end).trim();
  if (!token) return null;

  const range: AbcLspRange = {
    start: { line: pos.line, character: start },
    end: { line: pos.line, character: end },
  };

  // Determine active L: / M: up to pos.line
  let activeMeter: Rational | "free" | null = null;
  let activeUnit: Rational | null = null;
  for (let i = 0; i <= pos.line; i++) {
    const l = (lines[i] ?? "").trim();
    if (l.startsWith("M:")) {
      const m = parseAbcMeter(l.slice(2));
      if (m !== null) activeMeter = m;
    } else if (l.startsWith("L:")) {
      const u = parseAbcUnitLength(l.slice(2));
      if (u !== null) activeUnit = u;
    }
  }
  const unit = activeUnit ?? defaultAbcUnitLength(activeMeter);

  const parsed = parseAbcNoteToken(token);
  if (parsed) {
    const dur = mulRational(unit, parsed.multiplier);
    if (parsed.isRest) {
      return {
        contents: {
          kind: "markdown",
          value: `**ABC Rest** (\`${token}\`)\n\n- Duration: \`${formatRational(dur)}\` whole note(s) (multiplier \`${formatRational(parsed.multiplier)}\` × \`L:${formatRational(unit)}\`)`,
        },
        range,
      };
    }
    return {
      contents: {
        kind: "markdown",
        value: `**ABC Note** (\`${token}\`)\n\n- Pitch: **${parsed.pitchName}** (MIDI ${parsed.midi})\n- Duration: \`${formatRational(dur)}\` whole note(s) (multiplier \`${formatRational(parsed.multiplier)}\` × \`L:${formatRational(unit)}\`)`,
      },
      range,
    };
  }

  return null;
}

const ABC_COMPLETIONS: AbcLspCompletionItem[] = [
  { label: "X:1", kind: 14, detail: "Tune reference number", documentation: "Starts a new ABC tune." },
  { label: "T:", kind: 14, detail: "Tune title", documentation: "Declares the title of the ABC tune." },
  { label: "M:4/4", kind: 14, detail: "Meter 4/4", documentation: "Common time (4/4)." },
  { label: "M:3/4", kind: 14, detail: "Meter 3/4", documentation: "Waltz / triple time (3/4)." },
  { label: "M:6/8", kind: 14, detail: "Meter 6/8", documentation: "Compound duple time (6/8)." },
  {
    label: "L:1/8",
    kind: 14,
    detail: "Unit note length 1/8",
    documentation: "Sets default note duration to eighth note.",
  },
  {
    label: "L:1/4",
    kind: 14,
    detail: "Unit note length 1/4",
    documentation: "Sets default note duration to quarter note.",
  },
  {
    label: "Q:1/4=120",
    kind: 14,
    detail: "Tempo marking",
    documentation: "Sets tempo to 120 quarter notes per minute.",
  },
  { label: "K:C", kind: 14, detail: "Key of C major", documentation: "Sets key signature and starts tune body." },
  {
    label: "K:G",
    kind: 14,
    detail: "Key of G major",
    documentation: "Sets key signature (1 sharp) and starts tune body.",
  },
  { label: "|:", kind: 14, detail: "Start repeat barline", documentation: "Begins a repeated section." },
  { label: ":|", kind: 14, detail: "End repeat barline", documentation: "Ends a repeated section." },
  { label: "|]", kind: 14, detail: "Final double barline", documentation: "Terminates the ABC tune." },
  { label: "[CEG]", kind: 6, detail: "C major triad chord", documentation: "Simultaneous notes inside brackets." },
];

/**
 * Returns ABC Music Notation completion items at the cursor position.
 */
export function getAbcCompletions(source: string, position: AbcLspPosition | number): AbcLspCompletionItem[] {
  const offset = positionToOffset(source, position);
  const pos = typeof position === "number" ? offsetToPosition(source, offset) : position;
  const lines = source.split(/\r?\n/);
  const lineText = lines[pos.line] ?? "";
  const beforeCursor = lineText.slice(0, pos.character);
  const match = /([^\s]*)$/.exec(beforeCursor);
  const prefix = match?.[1] ?? "";

  if (!prefix) return ABC_COMPLETIONS;
  return ABC_COMPLETIONS.filter((item) => item.label.startsWith(prefix));
}
