// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Language Server Protocol (LSP) services for NASA JPL SPICE Text Kernels.
 */

import { lintSpiceKernels } from "./lints/index.js";
import { parseSpiceKernels } from "./parser/index.js";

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

interface SpiceKeywordDoc {
  label: string;
  detail: string;
  doc: string;
  kind: number;
}

const SPICE_BUILTIN_DOCS: SpiceKeywordDoc[] = [
  {
    label: "\\begindata",
    detail: "SPICE Data Section Marker",
    doc: "Marks the beginning of a NAIF kernel pool variable assignment block.",
    kind: 14,
  },
  {
    label: "\\begintext",
    detail: "SPICE Text Section Marker",
    doc: "Closes a \\begindata block and resumes free-form descriptive commentary.",
    kind: 14,
  },
  {
    label: "KPL/PCK",
    detail: "Planetary Constants Kernel Header",
    doc: "Identifies a SPICE Text Planetary Constants Kernel (.tpc) containing radii, GM, and spin models.",
    kind: 14,
  },
  {
    label: "KPL/FK",
    detail: "Frame Kernel Header",
    doc: "Identifies a SPICE Frame Kernel (.tf) defining reference frame IDs, classes, centers, and rotations.",
    kind: 14,
  },
  {
    label: "KPL/LSK",
    detail: "Leapseconds Kernel Header",
    doc: "Identifies a SPICE Leapseconds Kernel (.tls) defining TAI-UTC offsets and DELTET constants.",
    kind: 14,
  },
  {
    label: "KPL/MK",
    detail: "Meta-Kernel Header",
    doc: "Identifies a SPICE Meta-Kernel (.tm) listing PATH_VALUES, PATH_SYMBOLS, and KERNELS_TO_LOAD.",
    kind: 14,
  },
  {
    label: "KPL/IK",
    detail: "Instrument Kernel Header",
    doc: "Identifies a SPICE Instrument Kernel (.ti) describing sensor FOVs and mounting geometry.",
    kind: 14,
  },
  {
    label: "KPL/SCLK",
    detail: "Spacecraft Clock Kernel Header",
    doc: "Identifies a SPICE Spacecraft Clock Kernel (.tsc) containing SCLK-to-ET correlation coefficients.",
    kind: 14,
  },
  {
    label: "BODY399_GM",
    detail: "Earth Gravitational Parameter",
    doc: "Standard gravitational parameter GM of Earth (NAIF body 399) in km^3/s^2.",
    kind: 21,
  },
  {
    label: "BODY399_RADII",
    detail: "Earth Triaxial Radii",
    doc: "Three-element triaxial ellipsoid semi-axes (a, b, c) of Earth in km.",
    kind: 21,
  },
  {
    label: "BODY399_J2",
    detail: "Earth Zonal Harmonic J2",
    doc: "Unnormalized zonal gravitational harmonic coefficient J2 for Earth.",
    kind: 21,
  },
  {
    label: "DELTET/DELTA_T_A",
    detail: "Relativistic Time Constant",
    doc: "Leapsecond kernel constant DELTA_T_A (32.184 s) relating TT/TDT and TAI.",
    kind: 21,
  },
  {
    label: "PATH_VALUES",
    detail: "Meta-Kernel Path Values",
    doc: "Directory paths substituted for corresponding PATH_SYMBOLS entries.",
    kind: 6,
  },
  {
    label: "PATH_SYMBOLS",
    detail: "Meta-Kernel Path Symbols",
    doc: "Symbolic path aliases expanded via $SYMBOL inside KERNELS_TO_LOAD.",
    kind: 6,
  },
  {
    label: "KERNELS_TO_LOAD",
    detail: "Meta-Kernel Load List",
    doc: "Ordered list of SPICE kernel file paths loaded by FURNSH.",
    kind: 6,
  },
];

function tokenAtPosition(
  content: string,
  position: LspPosition,
): { word: string; prefix: string; range: LspRange } | null {
  const lines = content.split(/\r?\n/);
  const lineText = lines[position.line];
  if (lineText === undefined) return null;

  const isTokenChar = (ch: string): boolean => /[A-Za-z0-9_./\\-]/.test(ch);
  const cursor = Math.min(Math.max(0, position.character), lineText.length);
  let start = cursor;
  while (start > 0 && isTokenChar(lineText[start - 1] ?? "")) {
    start--;
  }
  let end = cursor;
  while (end < lineText.length && isTokenChar(lineText[end] ?? "")) {
    end++;
  }
  if (end <= start) return null;

  return {
    word: lineText.slice(start, end),
    prefix: lineText.slice(start, cursor),
    range: {
      start: { line: position.line, character: start },
      end: { line: position.line, character: end },
    },
  };
}

/**
 * Validates a SPICE Text Kernel and returns LSP diagnostics.
 */
export function validateSpiceKernels(content: string, uri: string = "kernel.tf"): LspDiagnostic[] {
  const program = parseSpiceKernels(content, uri);
  const diags = lintSpiceKernels(program);
  const lines = content.split(/\r?\n/);

  return diags.map((d) => {
    const zeroLine = Math.max(0, d.line - 1);
    const lineLen = (lines[zeroLine] ?? "").length;
    const startChar = Math.max(0, d.col - 1);
    const spanLen = Math.max(1, d.endOffset - d.startOffset);
    const endChar = Math.min(Math.max(startChar + 1, startChar + spanLen), Math.max(startChar + 1, lineLen));

    return {
      range: {
        start: { line: zeroLine, character: startChar },
        end: { line: zeroLine, character: endChar },
      },
      severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
      code: d.code,
      rule: d.rule,
      source: "modelscript-spice-kernels",
      message: d.message,
    };
  });
}

/**
 * Extracts hierarchical LSP document symbols for a SPICE Text Kernel.
 */
export function getSpiceKernelsDocumentSymbols(content: string, uri: string = "kernel.tf"): LspDocumentSymbol[] {
  const program = parseSpiceKernels(content, uri);
  const lines = content.split(/\r?\n/);
  const lastRow = Math.max(0, lines.length - 1);
  const lastCol = (lines[lastRow] ?? "").length;

  const children: LspDocumentSymbol[] = [];
  for (const variable of program.variables.values()) {
    const zeroLine = Math.max(0, variable.span.line - 1);
    const startChar = Math.max(0, variable.span.col - 1);
    const lineLen = (lines[zeroLine] ?? "").length;
    const endChar = Math.max(startChar + 1, lineLen);
    const range: LspRange = {
      start: { line: zeroLine, character: startChar },
      end: { line: zeroLine, character: endChar },
    };

    const preview =
      variable.values.length === 1 ? String(variable.values[0]?.raw ?? "") : `(${variable.values.length} items)`;

    children.push({
      name: variable.key,
      detail: `${variable.dataType} = ${preview}`,
      kind: variable.dataType === "number" ? LspSymbolKind.Constant : LspSymbolKind.Variable,
      range,
      selectionRange: {
        start: { line: zeroLine, character: startChar },
        end: { line: zeroLine, character: startChar + variable.key.length },
      },
    });
  }

  return [
    {
      name: program.title,
      detail: `SPICE ${program.kernelKind} (${program.variables.size} vars)`,
      kind: LspSymbolKind.Module,
      range: {
        start: { line: 0, character: 0 },
        end: { line: lastRow, character: lastCol },
      },
      selectionRange: {
        start: { line: 0, character: 0 },
        end: { line: 0, character: Math.max(1, (lines[0] ?? "").length) },
      },
      children,
    },
  ];
}

/**
 * Provides markdown hover documentation for SPICE directives, NAIF constants, and kernel variables.
 */
export function getSpiceKernelsHover(
  content: string,
  position: LspPosition,
  uri: string = "kernel.tf",
): LspHover | null {
  const hit = tokenAtPosition(content, position);
  if (!hit) return null;

  const builtin = SPICE_BUILTIN_DOCS.find((b) => b.label === hit.word);
  const program = parseSpiceKernels(content, uri);
  const userVar = program.variables.get(hit.word);

  if (builtin && userVar) {
    const formatted = userVar.values.map((v) => v.raw).join(" ");
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `**\`${builtin.label}\`** — *${builtin.detail}*\n\n${builtin.doc}\n\n**Value:** \`${formatted}\``,
      },
    };
  }

  if (builtin) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `**\`${builtin.label}\`** — *${builtin.detail}*\n\n${builtin.doc}`,
      },
    };
  }

  if (userVar) {
    const formatted = userVar.values.map((v) => v.raw).join(" ");
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `**SPICE Kernel Variable \`${userVar.key}\`** (${userVar.dataType})\n\n\`${userVar.key} = ${userVar.isVector ? `( ${formatted} )` : formatted}\``,
      },
    };
  }

  if (hit.word.startsWith("FRAME_")) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `**\`${hit.word}\`** — SPICE Frame Kernel (FK) definition parameter.`,
      },
    };
  }

  if (hit.word.startsWith("BODY")) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `**\`${hit.word}\`** — SPICE Planetary Constants Kernel (PCK) body constant.`,
      },
    };
  }

  return null;
}

/**
 * Provides LSP completion items for SPICE directives, standard pool variables, and document symbols.
 */
export function getSpiceKernelsCompletions(
  content: string,
  position: LspPosition,
  uri: string = "kernel.tf",
): LspCompletionItem[] {
  const hit = tokenAtPosition(content, position);
  const prefix = hit ? hit.prefix.toUpperCase() : "";
  const items: LspCompletionItem[] = [];
  const seen = new Set<string>();

  for (const doc of SPICE_BUILTIN_DOCS) {
    if (!prefix || doc.label.toUpperCase().startsWith(prefix)) {
      seen.add(doc.label);
      items.push({
        label: doc.label,
        kind: doc.kind,
        detail: doc.detail,
        documentation: doc.doc,
      });
    }
  }

  const program = parseSpiceKernels(content, uri);
  for (const variable of program.variables.values()) {
    if (!seen.has(variable.key) && (!prefix || variable.key.toUpperCase().startsWith(prefix))) {
      seen.add(variable.key);
      items.push({
        label: variable.key,
        kind: variable.dataType === "number" ? 21 : 6,
        detail: `SPICE ${variable.dataType} (${variable.values.length} item${variable.values.length === 1 ? "" : "s"})`,
      });
    }
  }

  return items;
}
