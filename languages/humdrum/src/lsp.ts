// SPDX-License-Identifier: AGPL-3.0-or-later

import { lintHumdrumSource, parseKernSubtoken } from "./lints.js";

export interface LspPosition {
  line: number;
  character: number;
}

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

export enum LspSymbolKind {
  File = 1,
  Module = 2,
  Namespace = 3,
  Package = 4,
  Class = 5,
  Method = 6,
  Property = 7,
  Field = 8,
  Constructor = 9,
  Enum = 10,
  Interface = 11,
  Function = 12,
  Variable = 13,
  Constant = 14,
  String = 15,
  Number = 16,
  Key = 20,
  Struct = 23,
  Event = 24,
}

export interface LspDocumentSymbol {
  name: string;
  detail?: string | undefined;
  kind: LspSymbolKind;
  range: LspRange;
  selectionRange: LspRange;
  children?: LspDocumentSymbol[] | undefined;
}

export interface LspDiagnostic {
  range: LspRange;
  severity: 1 | 2 | 3 | 4;
  code: string;
  rule: string;
  source: string;
  message: string;
}

export interface LspHover {
  contents: {
    kind: "markdown" | "plaintext";
    value: string;
  };
  range?: LspRange | undefined;
}

export interface LspCompletionItem {
  label: string;
  kind: number;
  detail?: string | undefined;
  documentation?: string | undefined;
  insertText?: string | undefined;
}

function offsetToPosition(source: string, offset: number): LspPosition {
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

function positionToOffset(source: string, posOrOffset: LspPosition | number): number {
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
 * Validates a Humdrum `**kern` document and returns LSP diagnostics.
 */
export function validateHumdrum(source: string): LspDiagnostic[] {
  return lintHumdrumSource(source).map((d) => ({
    range: {
      start: offsetToPosition(source, d.startOffset),
      end: offsetToPosition(source, d.endOffset),
    },
    severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
    code: d.code,
    rule: d.rule,
    source: "humdrum",
    message: d.message,
  }));
}

/**
 * Extracts hierarchical LSP document symbols (metadata, spine declarations, measures, terminators).
 */
export function getHumdrumDocumentSymbols(source: string): LspDocumentSymbol[] {
  const lines = source.split(/\r?\n/);
  const symbols: LspDocumentSymbol[] = [];
  let currentMeasureGroup: LspDocumentSymbol | null = null;
  let currentStream: LspDocumentSymbol | null = null;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? "";
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;

    const range: LspRange = {
      start: { line: i, character: 0 },
      end: { line: i, character: raw.length },
    };

    if (trimmed.startsWith("!!")) {
      const colonIdx = trimmed.indexOf(":");
      if (colonIdx > 2) {
        const key = trimmed.slice(2, colonIdx).trim();
        const val = trimmed.slice(colonIdx + 1).trim();
        symbols.push({
          name: `${key}: ${val}`,
          detail: "Humdrum Reference Record",
          kind: LspSymbolKind.Property,
          range,
          selectionRange: range,
        });
      }
      continue;
    }

    const cells = raw.split("\t").map((c) => c.trim());
    if (cells[0]?.startsWith("**")) {
      currentStream = {
        name: cells.join(" | "),
        detail: `${cells.length} spine(s)`,
        kind: LspSymbolKind.Module,
        range: { start: range.start, end: range.end },
        selectionRange: range,
        children: [],
      };
      symbols.push(currentStream);
      currentMeasureGroup = null;
      continue;
    }

    if (cells[0]?.startsWith("=")) {
      const barLabel = cells[0].startsWith("==") ? "Double Barline" : `Measure ${cells[0].slice(1) || "?"}`;
      const barSym: LspDocumentSymbol = {
        name: barLabel,
        detail: cells[0],
        kind: LspSymbolKind.Event,
        range,
        selectionRange: range,
      };
      if (currentStream?.children) {
        currentStream.children.push(barSym);
        currentStream.range.end = range.end;
      } else {
        symbols.push(barSym);
      }
      currentMeasureGroup = barSym;
      continue;
    }

    if (cells[0]?.startsWith("*")) {
      if (cells.every((c) => c === "*-")) {
        if (currentStream) {
          currentStream.range.end = range.end;
        }
        continue;
      }
      const interpSym: LspDocumentSymbol = {
        name: cells.join(" | "),
        detail: "Tandem Interpretation",
        kind: LspSymbolKind.Key,
        range,
        selectionRange: range,
      };
      if (currentMeasureGroup) {
        currentMeasureGroup.children = currentMeasureGroup.children ?? [];
        currentMeasureGroup.children.push(interpSym);
      } else if (currentStream?.children) {
        currentStream.children.push(interpSym);
      } else {
        symbols.push(interpSym);
      }
    }
  }

  return symbols;
}

/**
 * Returns Markdown hover information for a Humdrum token at the given cursor position.
 */
export function getHumdrumHover(source: string, position: LspPosition | number): LspHover | null {
  const offset = positionToOffset(source, position);
  const pos = typeof position === "number" ? offsetToPosition(source, offset) : position;
  const lines = source.split(/\r?\n/);
  const lineText = lines[pos.line];
  if (lineText === undefined) return null;

  // Locate token span around pos.character (delimited by tab or whitespace)
  let start = pos.character;
  let end = pos.character;
  while (start > 0 && !/[\t\s]/.test(lineText[start - 1] ?? "")) start--;
  while (end < lineText.length && !/[\t\s]/.test(lineText[end] ?? "")) end++;
  const token = lineText.slice(start, end).trim();
  if (!token) return null;

  const range: LspRange = {
    start: { line: pos.line, character: start },
    end: { line: pos.line, character: end },
  };

  if (lineText.trimStart().startsWith("!!")) {
    return {
      contents: {
        kind: "markdown",
        value: `**Humdrum Global Comment / Reference Record**\n\n\`${lineText.trim()}\``,
      },
      range: { start: { line: pos.line, character: 0 }, end: { line: pos.line, character: lineText.length } },
    };
  }

  if (token.startsWith("**")) {
    return {
      contents: {
        kind: "markdown",
        value: `**Exclusive Interpretation** \`${token}\`\n\nDeclares the spine representation type.`,
      },
      range,
    };
  }

  if (token === "*-") {
    return {
      contents: {
        kind: "markdown",
        value: "**Spine Terminator** (`*-`)\n\nCloses the active Humdrum spine.",
      },
      range,
    };
  }

  if (token.startsWith("*M")) {
    return {
      contents: {
        kind: "markdown",
        value: `**Time Signature** \`${token.slice(2)}\` (\`${token}\`)`,
      },
      range,
    };
  }

  if (token.startsWith("*k[")) {
    const inner = token.slice(3, token.endsWith("]") ? -1 : undefined);
    return {
      contents: {
        kind: "markdown",
        value: `**Key Signature** (\`${token}\`)\n\nAccidentals: ${inner.length > 0 ? `\`${inner}\`` : "none (C major / A minor)"}`,
      },
      range,
    };
  }

  if (token.startsWith("*clef")) {
    return {
      contents: {
        kind: "markdown",
        value: `**Clef Designation** \`${token}\``,
      },
      range,
    };
  }

  if (token.startsWith("*")) {
    return {
      contents: {
        kind: "markdown",
        value: `**Tandem Interpretation** \`${token}\``,
      },
      range,
    };
  }

  if (token.startsWith("=")) {
    const label = token === "==" ? "Double barline" : `Measure \`${token.slice(1) || "unnumbered"}\``;
    return {
      contents: {
        kind: "markdown",
        value: `**Barline** (\`${token}\`): ${label}`,
      },
      range,
    };
  }

  const parsed = parseKernSubtoken(token);
  if (parsed.valid) {
    if (parsed.isNull) {
      return {
        contents: { kind: "markdown", value: "**Null Data Token** (`.`): sustains or leaves spine inactive." },
        range,
      };
    }
    if (parsed.isRest) {
      return {
        contents: {
          kind: "markdown",
          value: `**Rest** (\`${token}\`)\n\n- Reciprocal duration: \`${parsed.duration ?? "?"}\`${parsed.dots > 0 ? ` (+${parsed.dots} dot(s))` : ""}`,
        },
        range,
      };
    }
    return {
      contents: {
        kind: "markdown",
        value: `**\\*\\*kern Note** (\`${token}\`)\n\n- Pitch: **${parsed.pitchName}** (MIDI ${parsed.midi})\n- Duration: \`${parsed.duration ?? "grace"}\`${parsed.dots > 0 ? ` (+${parsed.dots} dot(s))` : ""}`,
      },
      range,
    };
  }

  return {
    contents: { kind: "markdown", value: `**Invalid \\*\\*kern Token** \`${token}\`: ${parsed.reason}` },
    range,
  };
}

const HUMDRUM_COMPLETIONS: LspCompletionItem[] = [
  {
    label: "**kern",
    kind: 14,
    detail: "Exclusive interpretation",
    documentation: "Standard Humdrum **kern pitch/duration spine.",
  },
  { label: "**dynam", kind: 14, detail: "Exclusive interpretation", documentation: "Humdrum dynamics spine." },
  { label: "**text", kind: 14, detail: "Exclusive interpretation", documentation: "Humdrum vocal/lyric text spine." },
  { label: "*M4/4", kind: 14, detail: "Meter 4/4", documentation: "Common time signature (4/4)." },
  { label: "*M3/4", kind: 14, detail: "Meter 3/4", documentation: "Triple time signature (3/4)." },
  {
    label: "*k[]",
    kind: 14,
    detail: "Key signature (0 accidentals)",
    documentation: "C major / A minor key signature.",
  },
  { label: "*k[f#]", kind: 14, detail: "Key signature (1 sharp)", documentation: "G major / E minor key signature." },
  { label: "*k[b-]", kind: 14, detail: "Key signature (1 flat)", documentation: "F major / D minor key signature." },
  { label: "*clefG2", kind: 14, detail: "Treble clef", documentation: "G clef on line 2." },
  { label: "*clefF4", kind: 14, detail: "Bass clef", documentation: "F clef on line 4." },
  { label: "*-", kind: 14, detail: "Spine terminator", documentation: "Terminates the active Humdrum spine." },
  { label: "=1", kind: 14, detail: "Barline", documentation: "Measure 1 barline marker." },
  { label: "==", kind: 14, detail: "Double barline", documentation: "Final or double barline." },
  { label: "4c", kind: 6, detail: "Quarter note C4", documentation: "Middle C quarter note (MIDI 60)." },
  { label: "4r", kind: 6, detail: "Quarter rest", documentation: "Quarter rest token." },
];

/**
 * Returns Humdrum `**kern` completion items at the cursor position.
 */
export function getHumdrumCompletions(source: string, position: LspPosition | number): LspCompletionItem[] {
  const offset = positionToOffset(source, position);
  const pos = typeof position === "number" ? offsetToPosition(source, offset) : position;
  const lines = source.split(/\r?\n/);
  const lineText = lines[pos.line] ?? "";
  const beforeCursor = lineText.slice(0, pos.character);
  const match = /([^\t\s]*)$/.exec(beforeCursor);
  const prefix = match?.[1] ?? "";

  if (!prefix) {
    return HUMDRUM_COMPLETIONS;
  }
  return HUMDRUM_COMPLETIONS.filter((item) => item.label.startsWith(prefix));
}
