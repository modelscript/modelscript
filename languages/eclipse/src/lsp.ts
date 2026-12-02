// SPDX-License-Identifier: AGPL-3.0-or-later

import { getOrLoadLanguageWasmParser } from "@modelscript/dsl";
import { createWasmParserSync } from "@modelscript/eclipse/wasm-parser";
import { lowerEclipseToDae } from "./dae/eclipse-to-dae.js";
import { lintEclipse } from "./lints/index.js";
import { parseEclipse } from "./parser/eclipse-parser.js";
import { eclipseToModelica } from "./projections/eclipse-to-modelica.js";
import {
  solveReservoirDepletion,
  type ReservoirSimulationResult,
  type ReservoirSolverOptions,
} from "./solvers/reservoir-solver.js";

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
  severity: 1 | 2 | 3 | 4; // 1 = Error, 2 = Warning, 3 = Info, 4 = Hint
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

export function validateEclipse(text: string): LspDiagnostic[] {
  const lines = text.split(/\r?\n/);
  try {
    try {
      getOrLoadLanguageWasmParser("eclipse", import.meta.url, createWasmParserSync).parse(text);
    } catch {
      // Fall back cleanly if WASM parser is unavailable
    }
    const deck = parseEclipse(text);
    const diags = lintEclipse(deck);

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
        source: "eclipse-linter",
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
        code: "M8700",
        rule: "syntax-error",
        source: "eclipse-parser",
        message: `ECLIPSE parse error: ${message}`,
      },
    ];
  }
}

export function getEclipseDocumentSymbols(text: string): LspDocumentSymbol[] {
  const deck = parseEclipse(text);
  const symbols: LspDocumentSymbol[] = [];

  const lines = text.split(/\r?\n/);
  const rootRange: LspRange = {
    start: { line: 0, character: 0 },
    end: { line: lines.length, character: 0 },
  };

  const wellSymbols: LspDocumentSymbol[] = [];
  for (const well of deck.wells.values()) {
    const startLine = well.range ? Math.max(0, well.range.startLine - 1) : 0;
    const endLine = well.range ? Math.max(0, well.range.endLine - 1) : startLine;
    const leadMatch = /\S/.exec(lines[startLine] ?? "");
    const startChar = leadMatch ? leadMatch.index : 0;
    const endChar = Math.max(startChar, (lines[endLine] ?? "").trimEnd().length);
    const r: LspRange = {
      start: { line: startLine, character: startChar },
      end: { line: endLine, character: endChar },
    };
    const ctrl = well.productionControl
      ? `Producer (${well.productionControl.controlMode}=${well.productionControl.oilRate})`
      : well.injectionControl
        ? `Injector (${well.injectionControl.fluidType} ${well.injectionControl.controlMode})`
        : "Well";

    wellSymbols.push({
      name: well.name,
      detail: `${ctrl} @ (${well.i}, ${well.j}) with ${well.completions.length} completions`,
      kind: LspSymbolKind.Field,
      range: r,
      selectionRange: r,
    });
  }

  const otherChildren: LspDocumentSymbol[] = [];
  if (deck.grid) {
    otherChildren.push({
      name: "GRID",
      detail: `${deck.dimensions.nx}x${deck.dimensions.ny}x${deck.dimensions.nz}, poro=${deck.grid.poro}, kx=${deck.grid.permX}mD`,
      kind: LspSymbolKind.Struct,
      range: rootRange,
      selectionRange: rootRange,
    });
  }

  if (deck.props) {
    otherChildren.push({
      name: "PROPS",
      detail: `PVDO: ${deck.props.pvdo.length} pts, SWOF: ${deck.props.swof.length} pts`,
      kind: LspSymbolKind.Class,
      range: rootRange,
      selectionRange: rootRange,
    });
  }

  symbols.push({
    name: deck.title || "EclipseDeck",
    detail: `ECLIPSE ${deck.units} Model (${deck.wells.size} wells, ${deck.dimensions.nx * deck.dimensions.ny * deck.dimensions.nz} cells)`,
    kind: LspSymbolKind.Package,
    range: rootRange,
    selectionRange: rootRange,
    children: [...otherChildren, ...wellSymbols],
  });

  return symbols;
}

export function getEclipseHover(text: string, position: LspPosition): LspHover | null {
  const deck = parseEclipse(text);
  const lines = text.split("\n");
  const lineText = lines[position.line] ?? "";

  // Check Well match
  for (const well of deck.wells.values()) {
    if (lineText.includes(well.name)) {
      const completionsStr = well.completions
        .map((c) => `Layer K=${c.k1}-${c.k2} (WI=${c.wellIndex > 0 ? c.wellIndex : "auto"}, status=${c.status})`)
        .join("\n- ");
      return {
        contents: {
          kind: "markdown",
          value: [
            `### ECLIPSE Well: **${well.name}**`,
            `- **Group:** \`${well.group}\``,
            `- **Location (I, J):** (${well.i}, ${well.j})`,
            `- **Preferred Phase:** ${well.preferredPhase}`,
            `- **Completions:**`,
            `- ${completionsStr}`,
            well.productionControl
              ? `- **Production Control:** ${well.productionControl.controlMode} = ${well.productionControl.oilRate}, BHP Limit = ${well.productionControl.bhpLimit}`
              : well.injectionControl
                ? `- **Injection Control:** ${well.injectionControl.fluidType} ${well.injectionControl.controlMode} = ${well.injectionControl.rate}, BHP Limit = ${well.injectionControl.bhpLimit}`
                : "- **Status:** Default",
          ].join("\n"),
        },
      };
    }
  }

  // Check Grid match
  if (
    lineText.toUpperCase().includes("DIMENS") ||
    lineText.toUpperCase().includes("DX") ||
    lineText.toUpperCase().includes("PORO")
  ) {
    return {
      contents: {
        kind: "markdown",
        value: [
          `### ECLIPSE Reservoir Grid`,
          `- **Dimensions:** ${deck.dimensions.nx} x ${deck.dimensions.ny} x ${deck.dimensions.nz} (${deck.dimensions.nx * deck.dimensions.ny * deck.dimensions.nz} total cells)`,
          `- **Cell Size (dx, dy, dz):** ${deck.grid.dx} x ${deck.grid.dy} x ${deck.grid.dz}`,
          `- **Datum Top:** ${deck.grid.tops}`,
          `- **Porosity:** ${deck.grid.poro}`,
          `- **Permeability (X, Y, Z):** ${deck.grid.permX} mD, ${deck.grid.permY} mD, ${deck.grid.permZ} mD`,
        ].join("\n"),
      },
    };
  }

  return null;
}

export interface EclipseActionParams {
  options?: ReservoirSolverOptions | undefined;
  modelName?: string | undefined;
}

export async function executeEclipseAction(
  action: "lint_eclipse",
  text: string,
  params?: EclipseActionParams,
): Promise<ReturnType<typeof lintEclipse>>;
export async function executeEclipseAction(
  action: "eclipse_reservoir_solve",
  text: string,
  params?: EclipseActionParams,
): Promise<ReservoirSimulationResult>;
export async function executeEclipseAction(
  action: "eclipse_to_dae",
  text: string,
  params?: EclipseActionParams,
): Promise<{ modelName: string; variableCount: number; equationCount: number }>;
export async function executeEclipseAction(
  action: "eclipse_to_modelica",
  text: string,
  params?: EclipseActionParams,
): Promise<string>;
export async function executeEclipseAction(
  action: string,
  text: string,
  params?: EclipseActionParams,
): Promise<unknown>;
export async function executeEclipseAction(
  action: string,
  text: string,
  params?: EclipseActionParams,
): Promise<unknown> {
  const deck = parseEclipse(text);

  switch (action) {
    case "lint_eclipse":
      return lintEclipse(deck);

    case "eclipse_reservoir_solve":
      return solveReservoirDepletion(deck, params?.options);

    case "eclipse_to_dae": {
      const dae = lowerEclipseToDae(deck);
      return {
        modelName: deck.title || "EclipseReservoir",
        variableCount: dae.variables().length,
        equationCount: dae.equations().length,
      };
    }

    case "eclipse_to_modelica":
      return eclipseToModelica(deck, params?.modelName);

    default:
      throw new Error(`Unknown ECLIPSE action: ${action}`);
  }
}
