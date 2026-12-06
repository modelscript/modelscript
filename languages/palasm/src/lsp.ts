// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Language Server Protocol (LSP) services for `@modelscript/palasm`.
 *
 * Provides diagnostics (`validatePalasm`), document symbols (`getPalasmDocumentSymbols`),
 * hover documentation (`getPalasmHover`), and completions (`getPalasmCompletions`).
 */

import { lintPalasm } from "./lints/index.js";
import { parsePalasm } from "./parser/index.js";
import type { PalasmSpan } from "./types.js";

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

const PALASM_KEYWORD_DOCS: Record<string, { detail: string; doc: string }> = {
  CHIP: {
    detail: "PALASM2 Chip Declaration",
    doc: "**CHIP `<name>` `<device>`** — Declares a PALASM2 module and target programmable logic device (e.g., `PAL16L8`).",
  },
  MODULE: {
    detail: "ABEL Module Header",
    doc: "**MODULE `<name>`** — Begins an ABEL PLD module block (closed by `END`).",
  },
  TITLE: {
    detail: "Design Title",
    doc: "**TITLE** — Declares a descriptive title string for the PLD design.",
  },
  PIN: {
    detail: "Physical Pin Assignment",
    doc: "**PIN** — Binds one or more signal identifiers to physical DIP/PLCC package pin numbers.",
  },
  NODE: {
    detail: "Internal Buried Node",
    doc: "**NODE** — Declares an internal buried feedback node without an external package pin.",
  },
  ISTYPE: {
    detail: "ABEL Pin Attribute",
    doc: "**ISTYPE `'reg'` | `'com'`** — Specifies registered or combinatorial macrocell behavior in ABEL.",
  },
  EQUATIONS: {
    detail: "Boolean Equations Section",
    doc: "**EQUATIONS** — Begins the combinational (`=`) and registered (`:=`) Boolean logic equations section.",
  },
  STATE_DIAGRAM: {
    detail: "ABEL State Machine Section",
    doc: "**STATE_DIAGRAM `<state_var>`** — Defines an encoded finite-state machine over registered output bits.",
  },
  STATE: {
    detail: "State Declaration",
    doc: "**STATE `<name>`:** — Introduces a state label and its outgoing `IF`/`THEN`/`GOTO` transitions.",
  },
  END: {
    detail: "End of Module",
    doc: "**END** — Terminates an ABEL or CUPL module definition.",
  },
  REGISTERED: {
    detail: "PALASM2 Registered Output",
    doc: "**REGISTERED** — Marks a PALASM2 pin as a D-flip-flop clocked registered output.",
  },
  COMBINATORIAL: {
    detail: "PALASM2 Combinatorial Output",
    doc: "**COMBINATORIAL** — Marks a PALASM2 pin as a purely combinational output.",
  },
  PAL16L8: {
    detail: "MMI 20-pin Combinatorial PAL",
    doc: "**PAL16L8** — Classic 20-pin MMI PAL with 10 dedicated inputs, 6 I/O pins, and 2 active-low outputs.",
  },
  PAL16R8: {
    detail: "MMI 20-pin Registered PAL",
    doc: "**PAL16R8** — Classic 20-pin MMI PAL with 8 D-flip-flop registered outputs and shared clock/OE.",
  },
  GAL16V8: {
    detail: "Lattice 20-pin Generic Array Logic",
    doc: "**GAL16V8** — Electrically erasable 20-pin PLD with programmable OLMC macrocells.",
  },
  GAL22V10: {
    detail: "Lattice 24-pin Generic Array Logic",
    doc: "**GAL22V10** — 24-pin PLD with 10 programmable macrocells and variable product-term distribution.",
  },
};

function spanToLspRange(span: PalasmSpan, lineLengths: number[]): LspRange {
  const startLine = Math.max(0, span.line - 1);
  const startChar = Math.max(0, span.col - 1);
  const len = Math.max(1, span.endOffset - span.startOffset);
  const maxLineLen = lineLengths[startLine] ?? startChar + len;
  const endChar = Math.min(maxLineLen, startChar + len);
  return {
    start: { line: startLine, character: startChar },
    end: { line: startLine, character: endChar },
  };
}

function getWordAtPosition(
  lineText: string,
  character: number,
): { word: string; startCol: number; endCol: number } | null {
  if (character < 0 || character > lineText.length) return null;
  const isWordChar = (ch: string): boolean => /[A-Za-z0-9_]/.test(ch);
  let start = character;
  if (start === lineText.length || !isWordChar(lineText.charAt(start))) {
    if (start > 0 && isWordChar(lineText.charAt(start - 1))) {
      start -= 1;
    } else {
      return null;
    }
  }
  while (start > 0 && isWordChar(lineText.charAt(start - 1))) {
    start -= 1;
  }
  let end = start;
  while (end < lineText.length && isWordChar(lineText.charAt(end))) {
    end += 1;
  }
  const word = lineText.slice(start, end);
  if (word.length === 0) return null;
  return { word, startCol: start, endCol: end };
}

/**
 * Validates a PALASM / ABEL / CUPL document and returns LSP diagnostics.
 */
export function validatePalasm(content: string, uri = "sample.pal"): LspDiagnostic[] {
  const lines = content.split(/\r?\n/);
  const lineLengths = lines.map((l) => l.length);
  const program = parsePalasm(content, uri);
  const diags = lintPalasm(program);

  return diags.map((d) => ({
    range: spanToLspRange(
      {
        startOffset: d.startOffset,
        endOffset: d.endOffset,
        line: d.line,
        col: d.col,
      },
      lineLengths,
    ),
    severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
    code: d.id,
    rule: d.rule,
    source: "palasm",
    message: d.message,
  }));
}

/**
 * Extracts hierarchical LSP document symbols for a PALASM / ABEL / CUPL document.
 */
export function getPalasmDocumentSymbols(content: string, uri = "sample.pal"): LspDocumentSymbol[] {
  const lines = content.split(/\r?\n/);
  const lineLengths = lines.map((l) => l.length);
  const program = parsePalasm(content, uri);

  const children: LspDocumentSymbol[] = [];

  for (const pin of program.pins) {
    const r = spanToLspRange(pin.span, lineLengths);
    const pinLabel = pin.pinNumber !== undefined ? `PIN ${pin.pinNumber}` : pin.isNode ? "NODE" : "PIN";
    const polLabel = pin.activeLow ? " (active-low)" : "";
    children.push({
      name: pin.name,
      detail: `${pinLabel} · ${pin.direction} · ${pin.mode}${polLabel}`,
      kind: pin.direction === "output" ? LspSymbolKind.Property : LspSymbolKind.Variable,
      range: r,
      selectionRange: r,
    });
  }

  for (const eq of program.equations) {
    const r = spanToLspRange(eq.span, lineLengths);
    children.push({
      name: eq.target,
      detail: eq.registered ? "registered (:=)" : "combinational (=)",
      kind: LspSymbolKind.Function,
      range: r,
      selectionRange: r,
    });
  }

  for (const sm of program.stateMachines) {
    const r = spanToLspRange(sm.span, lineLengths);
    children.push({
      name: sm.stateVar,
      detail: `STATE_DIAGRAM (${sm.states.length} states)`,
      kind: LspSymbolKind.Class,
      range: r,
      selectionRange: r,
    });
  }

  const lastLineIdx = Math.max(0, lines.length - 1);
  const lastLineLen = lineLengths[lastLineIdx] ?? 0;
  const rootRange: LspRange = {
    start: { line: 0, character: 0 },
    end: { line: lastLineIdx, character: lastLineLen },
  };
  const headerRange: LspRange = {
    start: { line: 0, character: 0 },
    end: { line: 0, character: Math.min(lineLengths[0] ?? 0, Math.max(1, program.moduleName.length)) },
  };

  return [
    {
      name: program.moduleName,
      detail: program.device ? `${program.dialect.toUpperCase()} (${program.device})` : program.dialect.toUpperCase(),
      kind: LspSymbolKind.Module,
      range: rootRange,
      selectionRange: headerRange,
      children,
    },
  ];
}

/**
 * Provides markdown hover documentation for PALASM / ABEL / CUPL keywords, PLD devices, and declared signals.
 */
export function getPalasmHover(content: string, position: LspPosition, uri = "sample.pal"): LspHover | null {
  const lines = content.split(/\r?\n/);
  const lineText = lines[position.line];
  if (lineText === undefined) return null;

  const wordHit = getWordAtPosition(lineText, position.character);
  if (!wordHit) return null;

  const hoverRange: LspRange = {
    start: { line: position.line, character: wordHit.startCol },
    end: { line: position.line, character: wordHit.endCol },
  };

  const kwDoc = PALASM_KEYWORD_DOCS[wordHit.word.toUpperCase()];
  if (kwDoc) {
    return {
      contents: {
        kind: "markdown",
        value: `### ${kwDoc.detail}\n\n${kwDoc.doc}`,
      },
      range: hoverRange,
    };
  }

  const program = parsePalasm(content, uri);
  const pin = program.pins.find((p) => p.name === wordHit.word);
  if (pin) {
    const pinNumStr = pin.pinNumber !== undefined ? `Pin ${pin.pinNumber}` : "Unpinned";
    const polarityStr = pin.activeLow ? "Active-Low (`/` or `!`)" : "Active-High";
    return {
      contents: {
        kind: "markdown",
        value: `**Signal \`${pin.name}\`**\n\n- Physical: ${pinNumStr}\n- Direction: \`${pin.direction}\`\n- Mode: \`${pin.mode}\`\n- Polarity: ${polarityStr}`,
      },
      range: hoverRange,
    };
  }

  return null;
}

/**
 * Provides keyword, PLD device, and declared signal completion items.
 */
export function getPalasmCompletions(content: string, position: LspPosition, uri = "sample.pal"): LspCompletionItem[] {
  const lines = content.split(/\r?\n/);
  const lineText = lines[position.line] ?? "";
  const prefixMatch = lineText.slice(0, position.character).match(/[A-Za-z0-9_]*$/);
  const prefix = (prefixMatch?.[0] ?? "").toUpperCase();

  const items: LspCompletionItem[] = [];
  const seen = new Set<string>();

  for (const [kw, info] of Object.entries(PALASM_KEYWORD_DOCS)) {
    if (prefix && !kw.startsWith(prefix)) continue;
    seen.add(kw);
    items.push({
      label: kw,
      kind: kw.startsWith("PAL") || kw.startsWith("GAL") ? 21 : 14,
      detail: info.detail,
      documentation: info.doc,
    });
  }

  const program = parsePalasm(content, uri);
  for (const pin of program.pins) {
    if (seen.has(pin.name)) continue;
    if (prefix && !pin.name.toUpperCase().startsWith(prefix)) continue;
    seen.add(pin.name);
    items.push({
      label: pin.name,
      kind: 6,
      detail: `${pin.direction} (${pin.mode})`,
      documentation:
        pin.pinNumber !== undefined ? `Declared on physical pin ${pin.pinNumber}.` : "Declared PLD signal.",
    });
  }

  return items;
}
