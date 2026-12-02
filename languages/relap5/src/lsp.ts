// SPDX-License-Identifier: AGPL-3.0-or-later

import { collectWasmSyntaxErrors } from "@modelscript/dsl";
import { lowerRelap5ToDae } from "./dae/relap5-to-dae.js";
import { lintRelap5 } from "./lints/index.js";
import { getRelap5WasmParser, parseRelap5 } from "./parser/relap5-parser.js";
import { relap5ToModelica } from "./projections/relap5-to-modelica.js";
import { solvePointKinetics, type KineticsSolverOptions } from "./solvers/point-kinetics-solver.js";

import {
  LspSymbolKind,
  type LspDocumentSymbol,
  type LspHover,
  type LspPosition,
  type LspRange,
} from "@modelscript/runtime";

export interface LspDiagnostic {
  range: LspRange;
  severity: 1 | 2 | 3 | 4;
  code: number | string;
  rule?: string | undefined;
  source: string;
  message: string;
  data?: unknown | undefined;
  tags?: ("unnecessary" | "deprecated")[] | undefined;
  relatedInformation?:
    | Array<{
        message: string;
        uri?: string | undefined;
        startOffset?: number | undefined;
        endOffset?: number | undefined;
        line?: number | undefined;
        col?: number | undefined;
        endLine?: number | undefined;
        endCol?: number | undefined;
      }>
    | undefined;
}

export { LspSymbolKind, type LspDocumentSymbol, type LspHover, type LspPosition, type LspRange };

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

function relap5SpanToLspRange(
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

export function validateRelap5(text: string): LspDiagnostic[] {
  const lines = text.split(/\r?\n/);
  try {
    const cstTree = getRelap5WasmParser().parse(text);
    const syntaxDiags: LspDiagnostic[] = collectWasmSyntaxErrors(cstTree?.rootNode).map((err) => ({
      range: {
        start: { line: Math.max(0, err.startLine - 1), character: Math.max(0, err.startColumn - 1) },
        end: { line: Math.max(0, err.endLine - 1), character: Math.max(0, err.endColumn - 1) },
      },
      severity: 1,
      code: "M8600",
      rule: "parse-error",
      source: "relap5-parser",
      message: err.message,
    }));
    if (syntaxDiags.length === 0 && cstTree?.rootNode?.hasError) {
      const ep = cstTree.rootNode.endPosition ?? { row: 0, column: 0 };
      const errLine = Math.max(0, ep.row);
      const errCol = Math.max(0, ep.column - 1);
      const errLineLen = (lines[errLine] ?? "").trimEnd().length;
      syntaxDiags.push({
        range: {
          start: { line: errLine, character: Math.min(errCol, errLineLen) },
          end: { line: errLine, character: Math.max(errCol + 1, errLineLen) },
        },
        severity: 1,
        code: "M8600",
        rule: "parse-error",
        source: "relap5-parser",
        message: "Syntax error: incomplete or invalid RELAP5 card.",
      });
    }

    const deck = parseRelap5(text);
    const diags = lintRelap5(deck);

    const semanticDiags: LspDiagnostic[] = diags.map((d) => {
      let sev: 1 | 2 | 3 = 1;
      if (d.severity === "warning") sev = 2;
      if (d.severity === "info") sev = 3;

      return {
        range: relap5SpanToLspRange(d.range, lines),
        severity: sev,
        code: `M${d.code}`,
        rule: d.rule,
        source: "relap5-linter",
        message: d.message,
        ...(d.tags && d.tags.length > 0 ? { tags: d.tags } : {}),
        ...(d.relatedInformation && d.relatedInformation.length > 0
          ? { relatedInformation: d.relatedInformation }
          : {}),
      };
    });

    return [...syntaxDiags, ...semanticDiags];
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const firstNonEmpty = lines.findIndex((l) => l.trim().length > 0);
    return [
      {
        range: trimmedLineRange(lines, firstNonEmpty >= 0 ? firstNonEmpty : 0),
        severity: 1,
        code: "M8600",
        rule: "parse-error",
        source: "relap5-parser",
        message: `RELAP5 parse error: ${errMsg}`,
      },
    ];
  }
}

export function getRelap5DocumentSymbols(text: string): LspDocumentSymbol[] {
  const deck = parseRelap5(text);
  const lines = text.split(/\r?\n/);
  const symbols: LspDocumentSymbol[] = [];
  const lastLineIdx = Math.max(0, lines.length - 1);
  const lastLineLen = lines[lastLineIdx]?.trimEnd().length ?? 0;

  const rootRange: LspRange = {
    start: { line: 0, character: 0 },
    end: { line: lastLineIdx, character: Math.max(1, lastLineLen) },
  };

  const volumeSymbols: LspDocumentSymbol[] = [];
  for (const vol of deck.volumes.values()) {
    const r = relap5SpanToLspRange(vol.range, lines);
    volumeSymbols.push({
      name: vol.name,
      detail: `Volume ${vol.id} (${vol.type}) P=${(vol.initialPressure / 1e6).toFixed(2)}MPa, T=${vol.initialTemperature.toFixed(1)}K`,
      kind: LspSymbolKind.Class,
      range: r,
      selectionRange: r,
    });
  }

  const junctionSymbols: LspDocumentSymbol[] = [];
  for (const junc of deck.junctions.values()) {
    const r = relap5SpanToLspRange(junc.range, lines);
    junctionSymbols.push({
      name: `Junc_${junc.id}`,
      detail: `Junction ${junc.id}: ${junc.fromVolume} -> ${junc.toVolume} (A=${junc.area.toFixed(3)}m²)`,
      kind: LspSymbolKind.Field,
      range: r,
      selectionRange: r,
    });
  }

  const otherChildren: LspDocumentSymbol[] = [];
  if (deck.kinetics) {
    const kr = relap5SpanToLspRange(deck.kinetics.range, lines);
    otherChildren.push({
      name: "ReactorPointKinetics",
      detail: `Core Power: ${(deck.kinetics.initialPower / 1e6).toFixed(1)} MWth, 6 Delayed Precursor Groups`,
      kind: LspSymbolKind.Module,
      range: kr,
      selectionRange: kr,
    });
  }

  for (const trip of deck.trips.values()) {
    const tr = relap5SpanToLspRange(trip.range, lines);
    otherChildren.push({
      name: `Trip_${trip.id}`,
      detail: trip.isLogical ? "Logical Trip" : `Trip on ${trip.variableName} ${trip.operator} ${trip.setpoint}`,
      kind: LspSymbolKind.Event,
      range: tr,
      selectionRange: tr,
    });
  }

  symbols.push({
    name: deck.title,
    detail: `RELAP5 ${deck.executionType} ${deck.problemType} (${deck.volumes.size} volumes, ${deck.junctions.size} junctions)`,
    kind: LspSymbolKind.Package,
    range: rootRange,
    selectionRange: rootRange,
    children: [...volumeSymbols, ...junctionSymbols, ...otherChildren],
  });

  return symbols;
}

export function getRelap5Hover(text: string, position: LspPosition): LspHover | null {
  const deck = parseRelap5(text);
  const lines = text.split("\n");
  const lineText = lines[position.line] ?? "";

  // Check Volume match
  for (const vol of deck.volumes.values()) {
    if (lineText.includes(vol.name) || lineText.startsWith(String(vol.id * 10000))) {
      return {
        contents: {
          kind: "markdown",
          value: [
            `### RELAP5 Hydrodynamic Volume: **${vol.name}** (ID: ${vol.id})`,
            `- **Type:** \`${vol.type}\``,
            `- **Length:** ${vol.length} m`,
            `- **Flow Area:** ${vol.flowArea} m²`,
            `- **Volume:** ${vol.volume} m³`,
            `- **Elevation Change:** ${vol.elevationChange} m`,
            `- **Pressure:** ${(vol.initialPressure / 1e6).toFixed(2)} MPa`,
            `- **Temperature:** ${vol.initialTemperature.toFixed(1)} K`,
            `- **Void Fraction:** ${vol.initialVoidFraction ?? 0.0}`,
          ].join("\n"),
        },
      };
    }
  }

  // Check Junction match
  for (const junc of deck.junctions.values()) {
    if (lineText.includes(`Junc_${junc.id}`) || lineText.startsWith(String(junc.id * 10000))) {
      return {
        contents: {
          kind: "markdown",
          value: [
            `### RELAP5 Junction: **Junc_${junc.id}**`,
            `- **From Volume:** ${junc.fromVolume}`,
            `- **To Volume:** ${junc.toVolume}`,
            `- **Area:** ${junc.area} m²`,
            `- **Form Loss Coefficients:** K_forw = ${junc.forwardLoss}, K_rev = ${junc.reverseLoss}`,
            `- **Initial Velocities:** vf = ${junc.initialLiquidVelocity} m/s, vg = ${junc.initialVaporVelocity} m/s`,
          ].join("\n"),
        },
      };
    }
  }

  // Check Kinetics match
  if (deck.kinetics && (lineText.includes("6000000") || lineText.toLowerCase().includes("kinetics"))) {
    return {
      contents: {
        kind: "markdown",
        value: [
          `### Reactor Point Kinetics (PKE)`,
          `- **Thermal Power:** ${(deck.kinetics.initialPower / 1e6).toFixed(1)} MWth`,
          `- **Prompt Neutron Lifetime:** ${deck.kinetics.promptGenerationTime.toExponential(2)} s`,
          `- **Delayed Neutron Fraction (beta):** ${deck.kinetics.totalDelayedFraction}`,
          `- **Precursor Groups:** ${deck.kinetics.delayedGroups.length}`,
          `- **Doppler Coeff:** ${deck.kinetics.fuelTempReactivityCoeff} / K`,
          `- **Moderator Temp Coeff:** ${deck.kinetics.moderatorTempReactivityCoeff} / K`,
        ].join("\n"),
      },
    };
  }

  return null;
}

export interface Relap5ActionParams {
  options?: KineticsSolverOptions | undefined;
  modelName?: string | undefined;
}

export type Relap5ActionResult =
  | ReturnType<typeof lintRelap5>
  | ReturnType<typeof solvePointKinetics>
  | { modelName: string; variableCount: number; equationCount: number }
  | string;

export async function executeRelap5Action(
  action: "lint_relap5",
  text: string,
  params?: Relap5ActionParams,
): Promise<ReturnType<typeof lintRelap5>>;
export async function executeRelap5Action(
  action: "relap5_kinetics_solve",
  text: string,
  params?: Relap5ActionParams,
): Promise<ReturnType<typeof solvePointKinetics>>;
export async function executeRelap5Action(
  action: "relap5_to_dae",
  text: string,
  params?: Relap5ActionParams,
): Promise<{ modelName: string; variableCount: number; equationCount: number }>;
export async function executeRelap5Action(
  action: "relap5_to_modelica",
  text: string,
  params?: Relap5ActionParams,
): Promise<string>;
export async function executeRelap5Action(
  action: string,
  text: string,
  params?: Relap5ActionParams,
): Promise<Relap5ActionResult>;
export async function executeRelap5Action(
  action: string,
  text: string,
  params?: Relap5ActionParams,
): Promise<Relap5ActionResult> {
  const deck = parseRelap5(text);

  switch (action) {
    case "lint_relap5":
      return lintRelap5(deck);

    case "relap5_kinetics_solve":
      return solvePointKinetics(deck, params?.options);

    case "relap5_to_dae": {
      const dae = lowerRelap5ToDae(deck);
      return {
        modelName: deck.title || "Relap5NuclearPlant",
        variableCount: dae.variables().length,
        equationCount: dae.equations().length,
      };
    }

    case "relap5_to_modelica":
      return relap5ToModelica(deck, params?.modelName);

    default:
      throw new Error(`Unknown RELAP5 action: ${action}`);
  }
}
