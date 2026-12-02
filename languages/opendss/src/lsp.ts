// SPDX-License-Identifier: AGPL-3.0-or-later

import { getOrLoadLanguageWasmParser } from "@modelscript/dsl";
import { createWasmParserSync } from "@modelscript/opendss/wasm-parser";
import {
  type LspDocumentSymbol,
  type LspHover,
  type LspPosition,
  type LspRange,
  LspSymbolKind,
} from "@modelscript/runtime";
import { lowerOpenDssToDae } from "./dae/opendss-to-dae.js";
import { lintOpenDss } from "./lints/index.js";
import { parseOpenDss } from "./parser/opendss-parser.js";
import { openDssToModelica } from "./projections/opendss-to-modelica.js";
import { solveDistributionPowerFlow } from "./solvers/power-flow-solver.js";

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

export {
  LspSymbolKind,
  type LspDocumentSymbol,
  type LspHover,
  type LspPosition,
  type LspRange,
} from "@modelscript/runtime";

function firstNonEmptyLineRange(text: string): LspRange {
  const lines = text.split(/\r?\n/);
  const lineIdx = Math.max(
    0,
    lines.findIndex((l) => l.trim().length > 0),
  );
  const lt = lines[lineIdx] ?? "";
  const startChar = Math.max(0, lt.search(/\S/));
  const endChar = Math.max(startChar + 1, lt.trimEnd().length);
  return {
    start: { line: lineIdx, character: startChar },
    end: { line: lineIdx, character: endChar },
  };
}

function dssRangeToLsp(
  r: { startLine: number; startCol: number; endLine: number; endCol: number },
  lines: string[],
): LspRange {
  const startLine = Math.max(0, r.startLine - 1);
  const startCol = Math.max(0, r.startCol - 1);
  const endLine = Math.max(startLine, r.endLine - 1);
  const endLineText = lines[endLine] ?? "";
  const rawEndCol = r.endCol > 1 ? r.endCol - 1 : endLineText.trimEnd().length;
  const endCol = endLine === startLine ? Math.max(startCol + 1, rawEndCol) : Math.max(0, rawEndCol);
  return {
    start: { line: startLine, character: startCol },
    end: { line: endLine, character: endCol },
  };
}

export function validateOpenDss(text: string): LspDiagnostic[] {
  const lines = text.split(/\r?\n/);
  try {
    try {
      getOrLoadLanguageWasmParser("opendss", import.meta.url, createWasmParserSync).parse(text);
    } catch {
      // Fall back cleanly if WASM parser is unavailable
    }
    const deck = parseOpenDss(text);
    const diags = lintOpenDss(deck);

    return diags.map((d) => {
      const severity = d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3;
      return {
        range: dssRangeToLsp(d.range, lines),
        severity,
        code: `M${d.code}`,
        rule: d.rule,
        source: "modelscript-opendss",
        message: `[M${d.code}] ${d.message}`,
        ...(d.tags && d.tags.length > 0 ? { tags: d.tags } : {}),
        ...(d.relatedInformation && d.relatedInformation.length > 0
          ? { relatedInformation: d.relatedInformation }
          : {}),
      };
    });
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    return [
      {
        range: firstNonEmptyLineRange(text),
        severity: 1,
        code: "M8400",
        rule: "parse-error",
        source: "modelscript-opendss",
        message: `Parse Error: ${errMsg}`,
      },
    ];
  }
}

export function getOpenDssDocumentSymbols(text: string): LspDocumentSymbol[] {
  try {
    const deck = parseOpenDss(text);
    const lines = text.split(/\r?\n/);
    const symbols: LspDocumentSymbol[] = [];
    const lastLineIdx = Math.max(0, lines.length - 1);
    const lastLineLen = lines[lastLineIdx]?.trimEnd().length ?? 0;

    const rootSymbol: LspDocumentSymbol = {
      name: deck.circuit ? `Circuit.${deck.circuit.name}` : "OpenDSS Circuit",
      detail: deck.circuit ? `${deck.circuit.baseKv} kV, ${deck.circuit.phases} Phases` : "Grid Model",
      kind: LspSymbolKind.Package,
      range: {
        start: { line: 0, character: 0 },
        end: { line: lastLineIdx, character: Math.max(1, lastLineLen) },
      },
      selectionRange: deck.circuit ? dssRangeToLsp(deck.circuit.range, lines) : firstNonEmptyLineRange(text),
      children: [],
    };
    const rootChildren: LspDocumentSymbol[] = [];
    rootSymbol.children = rootChildren;

    const makeSelectionRange = (
      range: { startLine: number; startCol: number; endLine: number; endCol: number },
      id: string,
    ): LspRange => {
      const startLine = Math.max(0, range.startLine - 1);
      const lt = lines[startLine] ?? "";
      const idx = lt.indexOf(id);
      if (idx >= 0) {
        return {
          start: { line: startLine, character: idx },
          end: { line: startLine, character: idx + id.length },
        };
      }
      return dssRangeToLsp(range, lines);
    };

    // Transformers
    for (const [id, xfmr] of deck.transformers) {
      rootChildren.push({
        name: `Transformer.${id}`,
        detail: `[${xfmr.buses.join(" -> ")}] (${xfmr.kvs.join("kV / ")}kV)`,
        kind: LspSymbolKind.Class,
        range: dssRangeToLsp(xfmr.range, lines),
        selectionRange: makeSelectionRange(xfmr.range, id),
      });
    }

    // Lines
    for (const [id, line] of deck.lines) {
      rootChildren.push({
        name: `Line.${id}`,
        detail: `(${line.bus1} -> ${line.bus2}, L=${line.length})`,
        kind: LspSymbolKind.Class,
        range: dssRangeToLsp(line.range, lines),
        selectionRange: makeSelectionRange(line.range, id),
      });
    }

    // Loads
    for (const [id, load] of deck.loads) {
      rootChildren.push({
        name: `Load.${id}`,
        detail: `(Bus: ${load.bus1}, P=${load.kw}kW, Q=${load.kvar}kvar)`,
        kind: LspSymbolKind.Variable,
        range: dssRangeToLsp(load.range, lines),
        selectionRange: makeSelectionRange(load.range, id),
      });
    }

    // PV Systems
    for (const [id, pv] of deck.pvSystems) {
      rootChildren.push({
        name: `PVSystem.${id}`,
        detail: `(Bus: ${pv.bus1}, Pmpp=${pv.pmpp}kW, S=${pv.kva}kVA)`,
        kind: LspSymbolKind.Field,
        range: dssRangeToLsp(pv.range, lines),
        selectionRange: makeSelectionRange(pv.range, id),
      });
    }

    symbols.push(rootSymbol);
    return symbols;
  } catch {
    return [];
  }
}

export function getOpenDssHover(text: string, pos: LspPosition): LspHover | undefined {
  try {
    const deck = parseOpenDss(text);
    const line = pos.line + 1;

    // Check circuit
    if (deck.circuit && deck.circuit.range.startLine === line) {
      return {
        contents: {
          kind: "markdown",
          value: `**OpenDSS Circuit: \`${deck.circuit.name}\`**\n- **Substation Voltage:** ${deck.circuit.baseKv} kV\n- **Per-Unit:** ${deck.circuit.pu} pu\n- **Phases:** ${deck.circuit.phases}\n- **Source Bus:** ${deck.circuit.bus1}`,
        },
      };
    }

    // Check lines
    for (const [id, l] of deck.lines) {
      if (l.range.startLine === line) {
        return {
          contents: {
            kind: "markdown",
            value: `**Distribution Line: \`Line.${id}\`**\n- **Bus1:** ${l.bus1}\n- **Bus2:** ${l.bus2}\n- **Phases:** ${l.phases}\n- **Length:** ${l.length} ${l.units ?? ""}\n${l.lineCode ? `- **LineCode:** ${l.lineCode}\n` : ""}`,
          },
        };
      }
    }

    // Check transformers
    for (const [id, xfmr] of deck.transformers) {
      if (xfmr.range.startLine === line) {
        return {
          contents: {
            kind: "markdown",
            value: `**Transformer: \`Transformer.${id}\`**\n- **Buses:** ${xfmr.buses.join(" -> ")}\n- **Voltages:** ${xfmr.kvs.join(" kV / ")} kV\n- **Ratings:** ${xfmr.kvas.join(" kVA / ")} kVA`,
          },
        };
      }
    }

    // Check loads
    for (const [id, load] of deck.loads) {
      if (load.range.startLine === line) {
        return {
          contents: {
            kind: "markdown",
            value: `**Load: \`Load.${id}\`**\n- **Bus:** ${load.bus1}\n- **Voltage:** ${load.kv} kV\n- **Power:** ${load.kw} kW\n- **Reactive:** ${load.kvar} kvar`,
          },
        };
      }
    }

    return undefined;
  } catch {
    return undefined;
  }
}

export type OpenDssActionResult =
  | ReturnType<typeof lintOpenDss>
  | ReturnType<typeof solveDistributionPowerFlow>
  | { modelName: string; variableCount: number; equationCount: number }
  | string;

export async function executeOpenDssAction(
  actionId: "opendss_lint",
  text: string,
): Promise<ReturnType<typeof lintOpenDss>>;
export async function executeOpenDssAction(
  actionId: "opendss_powerflow",
  text: string,
): Promise<ReturnType<typeof solveDistributionPowerFlow>>;
export async function executeOpenDssAction(
  actionId: "opendss_to_dae",
  text: string,
): Promise<{ modelName: string; variableCount: number; equationCount: number }>;
export async function executeOpenDssAction(actionId: "opendss_to_modelica", text: string): Promise<string>;
export async function executeOpenDssAction(actionId: string, text: string): Promise<OpenDssActionResult>;
export async function executeOpenDssAction(actionId: string, text: string): Promise<OpenDssActionResult> {
  const deck = parseOpenDss(text);

  switch (actionId) {
    case "opendss_lint":
      return lintOpenDss(deck);
    case "opendss_powerflow":
      return solveDistributionPowerFlow(deck);
    case "opendss_to_dae": {
      const dae = lowerOpenDssToDae(deck);
      return {
        modelName: deck.circuit?.name || "DistributionGrid",
        variableCount: dae.variables().length,
        equationCount: dae.equations().length,
      };
    }
    case "opendss_to_modelica":
      return openDssToModelica(deck);
    default:
      throw new Error(`Unknown OpenDSS action: ${actionId}`);
  }
}
