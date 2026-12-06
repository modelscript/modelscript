// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Language Server Protocol (LSP) services for `@modelscript/csound`
 * (Csound / MUSIC-N, 1957–1985, MIT).
 */

import { lintCsound } from "./lints/index.js";
import { parseCsound } from "./parser/index.js";
import type { CsoundSpan } from "./types.js";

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
  rule?: string | undefined;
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
  kind: number; // 3 = Function, 6 = Variable, 14 = Keyword, 21 = Constant
  detail?: string | undefined;
  documentation?: string | undefined;
  insertText?: string | undefined;
}

interface CsoundBuiltinDoc {
  name: string;
  kind: number;
  detail: string;
  doc: string;
  insertText?: string | undefined;
}

const CSOUND_BUILTINS: CsoundBuiltinDoc[] = [
  {
    name: "sr",
    kind: 21,
    detail: "Audio sample rate (Hz)",
    doc: "**sr = 44100** — Orchestra header global setting the audio sampling rate in Hertz.",
  },
  {
    name: "kr",
    kind: 21,
    detail: "Control rate (Hz)",
    doc: "**kr = 4410** — Orchestra header global setting the k-rate control frequency (`sr / ksmps`).",
  },
  {
    name: "ksmps",
    kind: 21,
    detail: "Samples per control period",
    doc: "**ksmps = 10** — Number of audio samples in one control period (`sr / kr`).",
  },
  {
    name: "nchnls",
    kind: 21,
    detail: "Audio output channels",
    doc: "**nchnls = 1** — Number of audio output channels (1 = mono, 2 = stereo).",
  },
  {
    name: "0dbfs",
    kind: 21,
    detail: "Full-scale 0 dB reference",
    doc: "**0dbfs = 1** — Full-scale amplitude reference value.",
  },
  {
    name: "instr",
    kind: 14,
    detail: "Instrument definition block",
    doc: "**instr <id> ... endin** — Defines a MUSIC-N / Csound synthesis instrument.",
  },
  {
    name: "endin",
    kind: 14,
    detail: "End instrument block",
    doc: "**endin** — Terminates an `instr` definition block.",
  },
  {
    name: "oscil",
    kind: 3,
    detail: "Table-lookup oscillator",
    doc: "**ares oscil xamp, xcps, ifn [, iphs]** — Classic MUSIC-N table-lookup oscillator reading function table `ifn`.",
    insertText: "oscil ${1:amp}, ${2:cps}, ${3:1}",
  },
  {
    name: "poscil",
    kind: 3,
    detail: "High-precision oscillator",
    doc: "**ares poscil aamp, acps [, ifn, iphs]** — High-precision floating-point interpolating oscillator.",
    insertText: "poscil ${1:amp}, ${2:cps}, ${3:1}",
  },
  {
    name: "linen",
    kind: 3,
    detail: "Linear attack/sustain/decay envelope",
    doc: "**xres linen xamp, irise, idur, idec** — Applies a linear rise and decay envelope across note duration `idur`.",
    insertText: "linen ${1:amp}, ${2:0.05}, ${3:p3}, ${4:0.1}",
  },
  {
    name: "adsr",
    kind: 3,
    detail: "ADSR envelope generator",
    doc: "**xres adsr iatt, idec, islev, irel [, idel]** — Generates a classic Attack-Decay-Sustain-Release envelope.",
    insertText: "adsr ${1:0.01}, ${2:0.1}, ${3:0.7}, ${4:0.2}",
  },
  {
    name: "butterlp",
    kind: 3,
    detail: "2nd-order Butterworth low-pass filter",
    doc: "**ares butterlp asig, kfreq [, iskip]** — Second-order Butterworth low-pass filter with cutoff `kfreq` Hz.",
    insertText: "butterlp ${1:asig}, ${2:1000}",
  },
  {
    name: "out",
    kind: 3,
    detail: "Mono audio output",
    doc: "**out asig** — Writes an audio-rate signal to the mono output bus.",
    insertText: "out ${1:asig}",
  },
  {
    name: "outs",
    kind: 3,
    detail: "Stereo audio output",
    doc: "**outs asig1, asig2** — Writes left and right audio-rate signals to stereo output.",
    insertText: "outs ${1:asigL}, ${2:asigR}",
  },
];

function spanToRange(span: CsoundSpan): LspRange {
  const startLine = Math.max(0, span.line - 1);
  const startChar = Math.max(0, span.col - 1);
  const length = Math.max(1, span.endOffset - span.startOffset);
  return {
    start: { line: startLine, character: startChar },
    end: { line: startLine, character: startChar + length },
  };
}

function mapSeverity(severity: "error" | "warning" | "info"): 1 | 2 | 3 {
  if (severity === "error") return 1;
  if (severity === "warning") return 2;
  return 3;
}

/**
 * Validates Csound / MUSIC-N source text and returns LSP diagnostics.
 */
export function validateCsound(content: string, uri: string = "sample.orc"): LspDiagnostic[] {
  const diagnostics = lintCsound(content, uri);
  return diagnostics.map((d) => ({
    range: spanToRange(d.span),
    severity: mapSeverity(d.severity),
    code: d.code,
    rule: d.rule,
    source: "csound",
    message: d.message,
  }));
}

/**
 * Extracts hierarchical LSP document symbols from Csound / MUSIC-N source text.
 */
export function getCsoundDocumentSymbols(content: string, uri: string = "sample.orc"): LspDocumentSymbol[] {
  const program = parseCsound(content, uri);
  const lines = content.split(/\r?\n/);
  const fullRange: LspRange = {
    start: { line: 0, character: 0 },
    end: { line: Math.max(0, lines.length - 1), character: (lines[lines.length - 1] ?? "").length },
  };

  const children: LspDocumentSymbol[] = [];

  for (const hdr of program.headers) {
    const r = spanToRange(hdr.span);
    children.push({
      name: hdr.name,
      detail: `= ${hdr.value}`,
      kind: LspSymbolKind.Constant,
      range: r,
      selectionRange: spanToRange(hdr.nameSpan),
    });
  }

  for (const instr of program.instruments) {
    const instrChildren: LspDocumentSymbol[] = [];
    for (const stmt of instr.statements) {
      if (stmt.kind === "assignment") {
        instrChildren.push({
          name: stmt.target,
          detail: "assignment",
          kind: LspSymbolKind.Variable,
          range: spanToRange(stmt.span),
          selectionRange: spanToRange(stmt.targetSpan),
        });
      } else {
        for (const target of stmt.targets) {
          instrChildren.push({
            name: target,
            detail: stmt.opcode,
            kind: LspSymbolKind.Variable,
            range: spanToRange(stmt.span),
            selectionRange: spanToRange(stmt.opcodeSpan),
          });
        }
      }
    }

    const instrRange = spanToRange(instr.headerSpan);
    children.push({
      name: `instr ${instr.id}`,
      detail: `${instr.statements.length} statement(s)`,
      kind: LspSymbolKind.Class,
      range: instrRange,
      selectionRange: instrRange,
      children: instrChildren,
    });
  }

  for (const sco of program.scoreStatements) {
    if (sco.opcode === "f" && sco.pfields.length > 0) {
      const r = spanToRange(sco.span);
      children.push({
        name: `f${sco.pfields[0]}`,
        detail: sco.raw,
        kind: LspSymbolKind.Function,
        range: r,
        selectionRange: r,
      });
    } else if (sco.opcode === "t" && sco.pfields.length >= 2) {
      const r = spanToRange(sco.span);
      children.push({
        name: `tempo ${sco.pfields[1]}`,
        detail: sco.raw,
        kind: LspSymbolKind.Property,
        range: r,
        selectionRange: r,
      });
    }
  }

  return [
    {
      name: program.title,
      detail: program.format.toUpperCase(),
      kind: LspSymbolKind.Package,
      range: fullRange,
      selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
      children,
    },
  ];
}

function wordAtPosition(content: string, position: LspPosition): { word: string; range: LspRange } | null {
  const lines = content.split(/\r?\n/);
  const lineText = lines[position.line];
  if (lineText === undefined) return null;

  const isIdentChar = (ch: string): boolean => /[A-Za-z0-9_]/.test(ch);
  let start = Math.min(position.character, lineText.length);
  if (start > 0 && (start === lineText.length || !isIdentChar(lineText[start]!)) && isIdentChar(lineText[start - 1]!)) {
    start--;
  }
  if (start >= lineText.length || !isIdentChar(lineText[start]!)) {
    return null;
  }
  let end = start;
  while (start > 0 && isIdentChar(lineText[start - 1]!)) start--;
  while (end < lineText.length && isIdentChar(lineText[end]!)) end++;

  return {
    word: lineText.slice(start, end),
    range: {
      start: { line: position.line, character: start },
      end: { line: position.line, character: end },
    },
  };
}

/**
 * Returns Markdown hover documentation for Csound opcodes, headers, and declared variables.
 */
export function getCsoundHover(content: string, position: LspPosition, uri: string = "sample.orc"): LspHover | null {
  const found = wordAtPosition(content, position);
  if (!found) return null;

  const lower = found.word.toLowerCase();
  const builtin = CSOUND_BUILTINS.find((b) => b.name.toLowerCase() === lower);
  if (builtin) {
    return {
      contents: {
        kind: "markdown",
        value: `### ${builtin.name} — ${builtin.detail}\n\n${builtin.doc}`,
      },
      range: found.range,
    };
  }

  const program = parseCsound(content, uri);
  for (const hdr of program.headers) {
    if (hdr.name.toLowerCase() === lower) {
      return {
        contents: {
          kind: "markdown",
          value: `Header global \`${hdr.name}\` = \`${hdr.value}\``,
        },
        range: found.range,
      };
    }
  }

  for (const instr of program.instruments) {
    for (const stmt of instr.statements) {
      if (stmt.kind === "assignment" && stmt.target.toLowerCase() === lower) {
        return {
          contents: {
            kind: "markdown",
            value: `Variable \`${stmt.target}\` declared in \`instr ${instr.id}\``,
          },
          range: found.range,
        };
      }
      if (stmt.kind === "opcode" && stmt.targets.some((t) => t.toLowerCase() === lower)) {
        return {
          contents: {
            kind: "markdown",
            value: `Signal \`${found.word}\` generated by \`${stmt.opcode}\` in \`instr ${instr.id}\``,
          },
          range: found.range,
        };
      }
    }
  }

  return null;
}

/**
 * Returns keyword, unit-generator, and user-symbol completions for Csound / MUSIC-N.
 */
export function getCsoundCompletions(
  content: string,
  position: LspPosition,
  uri: string = "sample.orc",
): LspCompletionItem[] {
  const lines = content.split(/\r?\n/);
  const lineText = lines[position.line] ?? "";
  const beforeCursor = lineText.slice(0, position.character);
  const prefixMatch = /[A-Za-z0-9_]+$/.exec(beforeCursor);
  const prefix = prefixMatch ? prefixMatch[0].toLowerCase() : "";

  const items: LspCompletionItem[] = [];
  const seen = new Set<string>();

  for (const b of CSOUND_BUILTINS) {
    if (prefix.length === 0 || b.name.toLowerCase().startsWith(prefix)) {
      seen.add(b.name.toLowerCase());
      items.push({
        label: b.name,
        kind: b.kind,
        detail: b.detail,
        documentation: b.doc,
        insertText: b.insertText,
      });
    }
  }

  const program = parseCsound(content, uri);
  for (const instr of program.instruments) {
    for (const stmt of instr.statements) {
      const names = stmt.kind === "assignment" ? [stmt.target] : stmt.targets;
      for (const name of names) {
        const lower = name.toLowerCase();
        if (!seen.has(lower) && (prefix.length === 0 || lower.startsWith(prefix))) {
          seen.add(lower);
          items.push({
            label: name,
            kind: 6,
            detail: `instr ${instr.id} symbol`,
          });
        }
      }
    }
  }

  return items;
}
