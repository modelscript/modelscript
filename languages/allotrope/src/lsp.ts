// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/allotrope — Language Server Protocol (LSP) Services.
 */

import { lowerAllotropeToDae } from "./dae/allotrope-to-dae.js";
import { lintAllotrope } from "./lints/index.js";
import { parseAllotrope } from "./parser/allotrope-parser.js";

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
  Boolean = 17,
  Array = 18,
  Object = 19,
  Key = 20,
  Null = 21,
  EnumMember = 22,
  Struct = 23,
  Event = 24,
  Operator = 25,
  TypeParameter = 26,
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
  code: number | string;
  rule?: string | undefined;
  source: string;
  message: string;
}

export interface LspHover {
  contents: {
    kind: "markdown";
    value: string;
  };
}

function trimmedLineRange(lines: string[], lineIdx: number): LspRange {
  const safeLine = Math.max(0, Math.min(lineIdx, Math.max(0, lines.length - 1)));
  const lt = lines[safeLine] ?? "";
  let startChar = 0;
  while (startChar < lt.length && (lt[startChar] === " " || lt[startChar] === "\t")) startChar++;
  const endChar = lt.trimEnd().length;
  return {
    start: { line: safeLine, character: Math.min(startChar, endChar) },
    end: { line: safeLine, character: Math.max(startChar + 1, endChar) },
  };
}

function allotropeSpanToLspRange(
  range: { startLine: number; startColumn: number; endLine: number; endColumn: number } | undefined,
  lines: string[],
): LspRange {
  if (!range) {
    const firstNonEmpty = lines.findIndex((l) => l.trim().length > 0);
    return trimmedLineRange(lines, firstNonEmpty >= 0 ? firstNonEmpty : 0);
  }
  const startLine = Math.max(0, range.startLine - 1);
  const startCol = Math.max(0, range.startColumn - 1);
  const endLine = Math.max(startLine, range.endLine - 1);
  const endLineLen = (lines[endLine] ?? "").trimEnd().length;
  const rawEndCol = range.endColumn > 1 ? range.endColumn - 1 : endLineLen;
  const endCol = endLine === startLine ? Math.max(startCol + 1, rawEndCol) : Math.max(0, rawEndCol);
  return {
    start: { line: startLine, character: startCol },
    end: { line: endLine, character: endCol },
  };
}

export function validateAllotrope(text: string, cstTree?: unknown): LspDiagnostic[] {
  const lines = text.split(/\r?\n/);
  try {
    const doc = parseAllotrope(text, undefined, { cstTree });
    const diags = lintAllotrope(doc);
    return diags.map((d) => {
      let sev: 1 | 2 | 3 = 1;
      if (d.severity === "warning") sev = 2;
      if (d.severity === "info") sev = 3;
      return {
        range: allotropeSpanToLspRange(d.range, lines),
        severity: sev,
        code: `M${d.code}`,
        rule: d.rule,
        source: "allotrope-linter",
        message: d.message,
      };
    });
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const firstNonEmpty = lines.findIndex((l) => l.trim().length > 0);
    return [
      {
        range: trimmedLineRange(lines, firstNonEmpty >= 0 ? firstNonEmpty : 0),
        severity: 1,
        code: "M9600",
        rule: "parse-error",
        source: "allotrope-parser",
        message: `Allotrope ASM parse error: ${errMsg}`,
      },
    ];
  }
}

export function getAllotropeDocumentSymbols(text: string): LspDocumentSymbol[] {
  const doc = parseAllotrope(text);
  const lines = text.split(/\r?\n/);
  const lastLineIdx = Math.max(0, lines.length - 1);
  const lastLineLen = lines[lastLineIdx]?.trimEnd().length ?? 0;

  const rootRange: LspRange = {
    start: { line: 0, character: 0 },
    end: { line: lastLineIdx, character: Math.max(1, lastLineLen) },
  };

  const children: LspDocumentSymbol[] = [];
  for (const meas of doc.measurements) {
    const r = allotropeSpanToLspRange(meas.range, lines);
    const measChildren: LspDocumentSymbol[] = [];

    for (const qty of meas.quantities.values()) {
      const qr = allotropeSpanToLspRange(qty.range, lines);
      measChildren.push({
        name: qty.name,
        detail: `${qty.value} ${qty.unit}`.trim(),
        kind: LspSymbolKind.Variable,
        range: qr,
        selectionRange: qr,
      });
    }

    for (let i = 0; i < meas.peaks.length; i++) {
      const peak = meas.peaks[i]!;
      const pr = allotropeSpanToLspRange(peak.range, lines);
      const peakLabel = peak.identifier || peak.compoundName || `peak_${peak.index ?? i + 1}`;
      const rtStr = peak.retentionTime ? `RT=${peak.retentionTime.value} ${peak.retentionTime.unit}`.trim() : "";
      const areaStr = peak.peakArea ? `Area=${peak.peakArea.value} ${peak.peakArea.unit}`.trim() : "";
      measChildren.push({
        name: peakLabel,
        detail: [rtStr, areaStr].filter(Boolean).join(", ") || "Peak",
        kind: LspSymbolKind.Constant,
        range: pr,
        selectionRange: pr,
      });
    }

    children.push({
      name: meas.measurementId,
      detail: `${meas.technique}${meas.sampleId ? ` (${meas.sampleId})` : ""}`,
      kind: LspSymbolKind.Module,
      range: r,
      selectionRange: r,
      ...(measChildren.length > 0 ? { children: measChildren } : {}),
    });
  }

  return [
    {
      name: doc.techniqueKey || "AllotropeASM",
      detail: doc.asmManifest || "Allotrope Simple Model",
      kind: LspSymbolKind.Package,
      range: rootRange,
      selectionRange: rootRange,
      children,
    },
  ];
}

export function getAllotropeHover(text: string, position: LspPosition): LspHover | null {
  const doc = parseAllotrope(text);
  const lines = text.split(/\r?\n/);
  const lineText = lines[position.line] ?? "";

  if (lineText.includes("$asm.manifest") && doc.asmManifest) {
    return {
      contents: {
        kind: "markdown",
        value: [
          `### Allotrope ASM Manifest`,
          `- **Manifest:** \`${doc.asmManifest}\``,
          `- **Measurements:** ${doc.measurements.length}`,
        ].join("\n"),
      },
    };
  }

  for (const meas of doc.measurements) {
    for (const peak of meas.peaks) {
      const label = peak.identifier || peak.compoundName;
      if (label && lineText.includes(label)) {
        const linesOut = [`### ASM Chromatography Peak: **${label}**`];
        if (peak.compoundName) linesOut.push(`- **Compound:** ${peak.compoundName}`);
        if (peak.retentionTime) {
          linesOut.push(`- **Retention Time:** ${peak.retentionTime.value} ${peak.retentionTime.unit}`.trim());
        }
        if (peak.peakArea) {
          linesOut.push(`- **Peak Area:** ${peak.peakArea.value} ${peak.peakArea.unit}`.trim());
        }
        return { contents: { kind: "markdown", value: linesOut.join("\n") } };
      }
    }

    for (const qty of meas.quantities.values()) {
      if (lineText.includes(`"${qty.name}"`)) {
        return {
          contents: {
            kind: "markdown",
            value: [
              `### ASM Quantity: **${qty.name}**`,
              `- **Measurement:** \`${meas.measurementId}\``,
              `- **Value:** ${qty.value} \`${qty.unit || "(no unit)"}\``,
            ].join("\n"),
          },
        };
      }
    }

    if (lineText.includes(meas.measurementId)) {
      return {
        contents: {
          kind: "markdown",
          value: [
            `### ASM Measurement: **${meas.measurementId}**`,
            `- **Technique:** \`${meas.technique}\``,
            ...(meas.sampleId ? [`- **Sample:** \`${meas.sampleId}\``] : []),
            `- **Quantities:** ${meas.quantities.size}, **Peaks:** ${meas.peaks.length}`,
          ].join("\n"),
        },
      };
    }
  }

  return null;
}

export async function executeAllotropeAction(
  action: "lint_allotrope",
  text: string,
): Promise<ReturnType<typeof lintAllotrope>>;
export async function executeAllotropeAction(
  action: "allotrope_to_dae",
  text: string,
): Promise<{ modelName: string; variableCount: number; equationCount: number }>;
export async function executeAllotropeAction(action: string, text: string): Promise<unknown>;
export async function executeAllotropeAction(action: string, text: string): Promise<unknown> {
  const doc = parseAllotrope(text);
  switch (action) {
    case "lint_allotrope":
      return lintAllotrope(doc);
    case "allotrope_to_dae": {
      const dae = lowerAllotropeToDae(doc);
      return {
        modelName: doc.techniqueKey || "AllotropeAsmModel",
        variableCount: dae.variables().length,
        equationCount: dae.equations().length,
      };
    }
    default:
      throw new Error(`Unknown Allotrope ASM action: ${action}`);
  }
}
