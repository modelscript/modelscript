// SPDX-License-Identifier: AGPL-3.0-or-later

import { getOrLoadLanguageWasmParser } from "@modelscript/dsl";
import { createWasmParserSync } from "../src-gen/bindings.js";
import { lowerNexusToDae } from "./dae/nexus-to-dae.js";
import { lintNexus } from "./lints/index.js";
import { parseNexus } from "./parser/nexus-parser.js";
import { nexusToModelica } from "./projections/nexus-to-modelica.js";
import {
  solveCoupledNexus,
  type NexusSimulationResult,
  type NexusSolverOptions,
} from "./solvers/coupled-network-solver.js";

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

export function validateNexus(text: string): LspDiagnostic[] {
  const lines = text.split(/\r?\n/);
  try {
    try {
      getOrLoadLanguageWasmParser("nexus", import.meta.url, createWasmParserSync).parse(text);
    } catch {
      // Fall back cleanly if WASM parser is unavailable
    }
    const deck = parseNexus(text);
    const diags = lintNexus(deck);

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
        source: "nexus-linter",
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
        code: "M9500",
        rule: "syntax-error",
        source: "nexus-parser",
        message: `Nexus parse error: ${message}`,
      },
    ];
  }
}

export function getNexusDocumentSymbols(text: string): LspDocumentSymbol[] {
  const deck = parseNexus(text);
  const lines = text.split(/\r?\n/);
  const rootRange: LspRange = {
    start: { line: 0, character: 0 },
    end: { line: lines.length, character: 0 },
  };

  const children: LspDocumentSymbol[] = [];

  children.push({
    name: "GRID",
    detail: `${deck.grid.nx}x${deck.grid.ny}x${deck.grid.nz}, poro=${deck.grid.poro}, kx=${deck.grid.permX}`,
    kind: LspSymbolKind.Struct,
    range: rootRange,
    selectionRange: rootRange,
  });

  for (const well of deck.wells.values()) {
    const startLine = well.range ? Math.max(0, well.range.startLine - 1) : 0;
    const endLine = well.range ? Math.max(0, well.range.endLine - 1) : startLine;
    const endChar = Math.max(1, (lines[endLine] ?? "").trimEnd().length);
    const r: LspRange = {
      start: { line: startLine, character: 0 },
      end: { line: endLine, character: endChar },
    };
    const wh = deck.network.wellheads.get(well.name);
    children.push({
      name: well.name,
      detail: `${well.completions.length} completions${wh ? ` -> ${wh}` : ""}`,
      kind: LspSymbolKind.Field,
      range: r,
      selectionRange: r,
    });
  }

  for (const node of deck.network.nodes.values()) {
    const startLine = node.range ? Math.max(0, node.range.startLine - 1) : 0;
    const endLine = node.range ? Math.max(0, node.range.endLine - 1) : startLine;
    const endChar = Math.max(1, (lines[endLine] ?? "").trimEnd().length);
    const r: LspRange = {
      start: { line: startLine, character: 0 },
      end: { line: endLine, character: endChar },
    };
    children.push({
      name: node.name,
      detail: `${node.type}${node.fixedPressure !== undefined ? ` (P=${node.fixedPressure})` : ""}`,
      kind: LspSymbolKind.Interface,
      range: r,
      selectionRange: r,
    });
  }

  return [
    {
      name: deck.title || "NexusDeck",
      detail: `Nexus ${deck.units} (${deck.wells.size} wells, ${deck.network.nodes.size} nodes, ${deck.network.connections.length} conns)`,
      kind: LspSymbolKind.Package,
      range: rootRange,
      selectionRange: rootRange,
      children,
    },
  ];
}

export function getNexusHover(text: string, position: LspPosition): LspHover | null {
  const deck = parseNexus(text);
  const lines = text.split(/\r?\n/);
  const lineText = lines[position.line] ?? "";

  for (const well of deck.wells.values()) {
    if (lineText.includes(well.name)) {
      const whNode = deck.network.wellheads.get(well.name);
      const comps = well.completions
        .map((c) => `(${c.i}, ${c.j}, ${c.k}) r=${c.radius ?? 0.25}, skin=${c.skin ?? 0}`)
        .join("; ");
      return {
        contents: {
          kind: "markdown",
          value: [
            `### Nexus Well: **${well.name}**`,
            `- **Completions:** ${comps || "none"}`,
            `- **Wellhead Node:** ${whNode ? `\`${whNode}\`` : "unlinked"}`,
          ].join("\n"),
        },
      };
    }
  }

  for (const node of deck.network.nodes.values()) {
    if (lineText.includes(node.name)) {
      return {
        contents: {
          kind: "markdown",
          value: [
            `### Nexus Network Node: **${node.name}**`,
            `- **Type:** ${node.type}`,
            `- **Depth:** ${node.depth ?? 0}`,
            node.fixedPressure !== undefined ? `- **Fixed Pressure:** ${node.fixedPressure}` : `- **Pressure:** Solved`,
          ].join("\n"),
        },
      };
    }
  }

  if (/\b(GRID|NX|NY|NZ|PORO|KX|PERMX)\b/i.test(lineText)) {
    return {
      contents: {
        kind: "markdown",
        value: [
          `### Nexus Reservoir Grid`,
          `- **Dimensions:** ${deck.grid.nx} x ${deck.grid.ny} x ${deck.grid.nz}`,
          `- **Porosity:** ${deck.grid.poro}`,
          `- **Permeability (X, Y, Z):** ${deck.grid.permX}, ${deck.grid.permY}, ${deck.grid.permZ}`,
        ].join("\n"),
      },
    };
  }

  return null;
}

export interface NexusActionParams {
  options?: NexusSolverOptions | undefined;
  modelName?: string | undefined;
}

export async function executeNexusAction(
  action: "lint_nexus",
  text: string,
  params?: NexusActionParams,
): Promise<ReturnType<typeof lintNexus>>;
export async function executeNexusAction(
  action: "nexus_coupled_solve",
  text: string,
  params?: NexusActionParams,
): Promise<NexusSimulationResult>;
export async function executeNexusAction(
  action: "nexus_to_dae",
  text: string,
  params?: NexusActionParams,
): Promise<{ modelName: string; variableCount: number; equationCount: number }>;
export async function executeNexusAction(
  action: "nexus_to_modelica",
  text: string,
  params?: NexusActionParams,
): Promise<string>;
export async function executeNexusAction(action: string, text: string, params?: NexusActionParams): Promise<unknown>;
export async function executeNexusAction(action: string, text: string, params?: NexusActionParams): Promise<unknown> {
  const deck = parseNexus(text);

  switch (action) {
    case "lint_nexus":
      return lintNexus(deck);

    case "nexus_coupled_solve":
      return solveCoupledNexus(deck, params?.options);

    case "nexus_to_dae": {
      const dae = lowerNexusToDae(deck, { modelName: params?.modelName });
      return {
        modelName: params?.modelName ?? (deck.title || "NexusCoupledField"),
        variableCount: dae.variables().length,
        equationCount: dae.equations().length,
      };
    }

    case "nexus_to_modelica":
      return nexusToModelica(deck, params?.modelName);

    default:
      throw new Error(`Unknown Nexus action: ${action}`);
  }
}
