// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParserSync } from "@modelscript/cmg/wasm-parser";
import { getOrLoadLanguageWasmParser } from "@modelscript/dsl";
import { lowerCmgToDae } from "./dae/cmg-to-dae.js";
import { lintCmg } from "./lints/index.js";
import { parseCmg } from "./parser/cmg-parser.js";
import { cmgToModelica } from "./projections/cmg-to-modelica.js";
import { solveCmgReservoir, type CmgSimulationResult, type CmgSolverOptions } from "./solvers/cmg-solver.js";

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

export interface LspDiagnosticRelatedInformation {
  message: string;
  uri?: string | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
  line?: number | undefined;
  col?: number | undefined;
  endLine?: number | undefined;
  endCol?: number | undefined;
}

export interface LspDiagnostic {
  range: LspRange;
  severity: 1 | 2 | 3 | 4;
  code: number | string;
  source: string;
  message: string;
  rule?: string | undefined;
  tags?: ("unnecessary" | "deprecated")[] | undefined;
  relatedInformation?: LspDiagnosticRelatedInformation[] | undefined;
}

export interface LspHover {
  contents: {
    kind: "markdown";
    value: string;
  };
}

function trimmedLineSpan(lines: string[], lineIdx: number): { line: number; startChar: number; endChar: number } {
  const safeLine = Math.max(0, Math.min(Math.max(0, lines.length - 1), lineIdx));
  const raw = lines[safeLine] ?? "";
  const trimmedEnd = raw.trimEnd().length;
  const firstNonWs = raw.search(/\S/);
  const startChar = firstNonWs >= 0 ? firstNonWs : 0;
  const endChar = trimmedEnd > startChar ? trimmedEnd : Math.max(startChar + 1, raw.length);
  return { line: safeLine, startChar, endChar };
}

export function validateCmg(text: string): LspDiagnostic[] {
  const lines = text.split(/\r?\n/);
  try {
    try {
      getOrLoadLanguageWasmParser("cmg", import.meta.url, createWasmParserSync).parse(text);
    } catch {
      // Fall back cleanly if WASM parser is unavailable
    }
    const deck = parseCmg(text);
    const diags = lintCmg(deck);

    return diags.map((d) => {
      const line = d.range ? Math.max(0, d.range.startLine - 1) : 0;
      const lineSpan = trimmedLineSpan(lines, line);
      const col = d.range ? Math.max(0, d.range.startColumn - 1) : lineSpan.startChar;
      const endLine = d.range ? Math.max(line, d.range.endLine - 1) : lineSpan.line;
      const endLineSpan = trimmedLineSpan(lines, endLine);
      const rawEndCol = d.range ? Math.max(0, d.range.endColumn - 1) : endLineSpan.endChar;
      const endCol = endLine === line ? Math.max(col + 1, rawEndCol) : rawEndCol;

      let sev: 1 | 2 | 3 = 1;
      if (d.severity === "warning") sev = 2;
      if (d.severity === "info") sev = 3;

      return {
        range: {
          start: { line, character: col },
          end: { line: endLine, character: endCol },
        },
        severity: sev,
        code: `M${d.code}`,
        source: "cmg-linter",
        message: d.message,
        ...(d.rule !== undefined ? { rule: d.rule } : {}),
        ...(d.tags !== undefined && d.tags.length > 0 ? { tags: d.tags } : {}),
        ...(d.relatedInformation !== undefined && d.relatedInformation.length > 0
          ? { relatedInformation: d.relatedInformation }
          : {}),
      };
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    const firstSpan = trimmedLineSpan(lines, 0);
    return [
      {
        range: {
          start: { line: firstSpan.line, character: firstSpan.startChar },
          end: { line: firstSpan.line, character: firstSpan.endChar },
        },
        severity: 1,
        code: "M9400",
        rule: "syntax-error",
        source: "cmg-parser",
        message: `CMG parse error: ${message}`,
      },
    ];
  }
}

export function getCmgDocumentSymbols(text: string): LspDocumentSymbol[] {
  const deck = parseCmg(text);
  const lines = text.split(/\r?\n/);
  const rootRange: LspRange = {
    start: { line: 0, character: 0 },
    end: { line: lines.length, character: 0 },
  };

  const children: LspDocumentSymbol[] = [
    {
      name: "GRID",
      detail: `${deck.grid.ni}x${deck.grid.nj}x${deck.grid.nk}, poro=${deck.grid.poro}, kI=${deck.grid.permI}mD${deck.grid.dualPorosity ? " (Dual-Porosity)" : ""}`,
      kind: LspSymbolKind.Struct,
      range: rootRange,
      selectionRange: rootRange,
    },
  ];

  for (const comp of deck.components) {
    children.push({
      name: comp.name,
      detail: `Component z=${comp.moleFraction}`,
      kind: LspSymbolKind.Property,
      range: rootRange,
      selectionRange: rootRange,
    });
  }

  for (const rxn of deck.reactions) {
    const startLine = rxn.range ? Math.max(0, rxn.range.startLine - 1) : 0;
    const endLine = rxn.range ? Math.max(startLine, rxn.range.endLine - 1) : startLine;
    const r: LspRange = {
      start: { line: startLine, character: 0 },
      end: { line: endLine, character: (lines[endLine] ?? "").trimEnd().length },
    };
    children.push({
      name: rxn.name,
      detail: `Reaction (Eact=${rxn.activationEnergy ?? 0}, dH=${rxn.enthalpy ?? 0})`,
      kind: LspSymbolKind.Function,
      range: r,
      selectionRange: r,
    });
  }

  for (const well of deck.wells.values()) {
    const startLine = well.range ? Math.max(0, well.range.startLine - 1) : 0;
    const endLine = well.range ? Math.max(startLine, well.range.endLine - 1) : startLine;
    const r: LspRange = {
      start: { line: startLine, character: 0 },
      end: { line: endLine, character: (lines[endLine] ?? "").trimEnd().length },
    };
    children.push({
      name: well.name,
      detail: `${well.type} (${well.operateMode}=${well.targetValue}) @ (${well.i}, ${well.j}, ${well.k1}:${well.k2})`,
      kind: LspSymbolKind.Field,
      range: r,
      selectionRange: r,
    });
  }

  return [
    {
      name: deck.title || "CmgDeck",
      detail: `CMG ${deck.mode} ${deck.units} Model (${deck.wells.size} wells, ${deck.grid.ni * deck.grid.nj * deck.grid.nk} cells)`,
      kind: LspSymbolKind.Package,
      range: rootRange,
      selectionRange: rootRange,
      children,
    },
  ];
}

export function getCmgHover(text: string, position: LspPosition): LspHover | null {
  const deck = parseCmg(text);
  const lines = text.split("\n");
  const lineText = lines[position.line] ?? "";

  for (const well of deck.wells.values()) {
    if (lineText.includes(well.name)) {
      return {
        contents: {
          kind: "markdown",
          value: [
            `### CMG Well: **${well.name}**`,
            `- **Type:** ${well.type}`,
            `- **Perforation:** (${well.i}, ${well.j}, ${well.k1}:${well.k2})`,
            `- **Operate:** ${well.operateMode} = ${well.targetValue}`,
            ...(well.steamQuality !== undefined ? [`- **Steam Quality:** ${well.steamQuality}`] : []),
            ...(well.injTemp !== undefined ? [`- **Injection Temp:** ${well.injTemp}`] : []),
          ].join("\n"),
        },
      };
    }
  }

  const upperLine = lineText.toUpperCase();
  if (
    upperLine.includes("*GRID") ||
    upperLine.includes("*POR") ||
    upperLine.includes("*PERMI") ||
    upperLine.includes("*DIFRAC")
  ) {
    return {
      contents: {
        kind: "markdown",
        value: [
          `### CMG ${deck.mode} Reservoir Grid`,
          `- **Dimensions:** ${deck.grid.ni} x ${deck.grid.nj} x ${deck.grid.nk}`,
          `- **Cell Size (DI, DJ, DK):** ${deck.grid.di} x ${deck.grid.dj} x ${deck.grid.dk}`,
          `- **Porosity:** ${deck.grid.poro}`,
          `- **Permeability (I, J, K):** ${deck.grid.permI}, ${deck.grid.permJ}, ${deck.grid.permK} mD`,
          `- **Dual-Porosity:** ${deck.grid.dualPorosity ? "Yes" : "No"}`,
        ].join("\n"),
      },
    };
  }

  return null;
}

export interface CmgActionParams {
  options?: CmgSolverOptions | undefined;
  modelName?: string | undefined;
}

export async function executeCmgAction(
  action: "lint_cmg",
  text: string,
  params?: CmgActionParams,
): Promise<ReturnType<typeof lintCmg>>;
export async function executeCmgAction(
  action: "cmg_reservoir_solve",
  text: string,
  params?: CmgActionParams,
): Promise<CmgSimulationResult>;
export async function executeCmgAction(
  action: "cmg_to_dae",
  text: string,
  params?: CmgActionParams,
): Promise<{ modelName: string; mode: string; variableCount: number; equationCount: number }>;
export async function executeCmgAction(
  action: "cmg_to_modelica",
  text: string,
  params?: CmgActionParams,
): Promise<string>;
export async function executeCmgAction(action: string, text: string, params?: CmgActionParams): Promise<unknown>;
export async function executeCmgAction(action: string, text: string, params?: CmgActionParams): Promise<unknown> {
  const deck = parseCmg(text);
  switch (action) {
    case "lint_cmg":
      return lintCmg(deck);
    case "cmg_reservoir_solve":
      return solveCmgReservoir(deck, params?.options);
    case "cmg_to_dae": {
      const dae = lowerCmgToDae(deck, { modelName: params?.modelName });
      return {
        modelName: deck.title || "CmgReservoir",
        mode: deck.mode,
        variableCount: dae.variables().length,
        equationCount: dae.equations().length,
      };
    }
    case "cmg_to_modelica":
      return cmgToModelica(deck, params?.modelName);
    default:
      throw new Error(`Unknown CMG action: ${action}`);
  }
}
