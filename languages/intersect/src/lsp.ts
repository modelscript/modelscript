// SPDX-License-Identifier: AGPL-3.0-or-later

import { getOrLoadLanguageWasmParser } from "@modelscript/dsl";
import {
  LspSymbolKind,
  type LspDiagnostic,
  type LspDocumentSymbol,
  type LspHover,
  type LspPosition,
  type LspRange,
} from "@modelscript/eclipse/lsp";
import { createRequire } from "node:module";
import { lowerIntersectToDae } from "./dae/intersect-to-dae.js";
import { lintIntersect } from "./lints/index.js";
import { parseIntersect } from "./parser/intersect-parser.js";
import { intersectToModelica } from "./projections/intersect-to-modelica.js";
import {
  solveIntersectReservoir,
  type IntersectSimulationResult,
  type IntersectSolverOptions,
} from "./solvers/intersect-solver.js";

export {
  LspSymbolKind,
  type LspDiagnostic,
  type LspDiagnosticRelatedInformation,
  type LspDocumentSymbol,
  type LspHover,
  type LspPosition,
  type LspRange,
} from "@modelscript/eclipse/lsp";

const req = createRequire(import.meta.url);

function trimmedLineSpan(lines: string[], lineIdx: number): { line: number; startChar: number; endChar: number } {
  const safeLine = Math.max(0, Math.min(Math.max(0, lines.length - 1), lineIdx));
  const raw = lines[safeLine] ?? "";
  const trimmedEnd = raw.trimEnd().length;
  const firstNonWs = raw.search(/\S/);
  const startChar = firstNonWs >= 0 ? firstNonWs : 0;
  const endChar = trimmedEnd > startChar ? trimmedEnd : Math.max(startChar + 1, raw.length);
  return { line: safeLine, startChar, endChar };
}

function tryWasmParse(text: string): void {
  try {
    const bindings = req("@modelscript/intersect/wasm-parser") as {
      createWasmParserSync?: (wasmPath: string) => { parser: { parse: (input: string) => unknown } };
    };
    if (typeof bindings.createWasmParserSync === "function") {
      getOrLoadLanguageWasmParser("intersect", import.meta.url, bindings.createWasmParserSync).parse(text);
    }
  } catch {
    // Fall back cleanly if WASM parser is unavailable or not yet built
  }
}

export function validateIntersect(text: string, filename?: string): LspDiagnostic[] {
  const lines = text.split(/\r?\n/);
  try {
    tryWasmParse(text);
    const deck = parseIntersect(text, filename);
    const diags = lintIntersect(deck);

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
        source: d.code >= 9200 ? "intersect-linter" : "eclipse-linter",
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
        code: "M9200",
        rule: "syntax-error",
        source: "intersect-parser",
        message: `INTERSECT parse error: ${message}`,
      },
    ];
  }
}

export function getIntersectDocumentSymbols(text: string, filename?: string): LspDocumentSymbol[] {
  const deck = parseIntersect(text, filename);
  const lines = text.split(/\r?\n/);
  const rootRange: LspRange = {
    start: { line: 0, character: 0 },
    end: { line: lines.length, character: 0 },
  };

  const children: LspDocumentSymbol[] = [];

  if (!deck.isStandaloneIxpy && deck.eclipse.grid) {
    children.push({
      name: "GRID",
      detail: `${deck.eclipse.dimensions.nx}x${deck.eclipse.dimensions.ny}x${deck.eclipse.dimensions.nz}, poro=${deck.eclipse.grid.poro}, kx=${deck.eclipse.grid.permX}mD`,
      kind: LspSymbolKind.Struct,
      range: rootRange,
      selectionRange: rootRange,
    });
  }

  for (const well of deck.eclipse.wells.values()) {
    const startLine = well.range ? Math.max(0, well.range.startLine - 1) : 0;
    const endLine = well.range ? Math.max(0, well.range.endLine - 1) : startLine;
    const leadMatch = /\S/.exec(lines[startLine] ?? "");
    const startChar = leadMatch ? leadMatch.index : 0;
    const endChar = Math.max(startChar, (lines[endLine] ?? "").trimEnd().length);
    const r: LspRange = {
      start: { line: startLine, character: startChar },
      end: { line: endLine, character: endChar },
    };
    children.push({
      name: well.name,
      detail: `Well (${well.group}) @ (${well.i}, ${well.j})`,
      kind: LspSymbolKind.Field,
      range: r,
      selectionRange: r,
    });
  }

  for (const block of deck.ixfBlocks) {
    const startLine = block.range ? Math.max(0, block.range.startLine - 1) : 0;
    const endLine = block.range ? Math.max(0, block.range.endLine - 1) : startLine;
    const r: LspRange = {
      start: { line: startLine, character: 0 },
      end: { line: endLine, character: (lines[endLine] ?? "").trimEnd().length },
    };
    children.push({
      name: block.name ? `${block.kind} (${block.name})` : block.kind,
      detail: `IXF Block (${block.children.length} children)`,
      kind: LspSymbolKind.Class,
      range: r,
      selectionRange: r,
    });
  }

  for (const script of deck.ixpyScripts) {
    const startLine = script.range ? Math.max(0, script.range.startLine - 1) : 0;
    const endLine = script.range ? Math.max(0, script.range.endLine - 1) : startLine;
    const r: LspRange = {
      start: { line: startLine, character: 0 },
      end: { line: endLine, character: (lines[endLine] ?? "").trimEnd().length },
    };
    children.push({
      name: script.name,
      detail: `IxPy (${script.wellRefs.length} wells, ${script.constraints.length} constraints)`,
      kind: LspSymbolKind.Function,
      range: r,
      selectionRange: r,
    });
  }

  return [
    {
      name: deck.eclipse.title || "IntersectDeck",
      detail: `INTERSECT ${deck.format.toUpperCase()} (${deck.eclipse.wells.size} wells, ${deck.ixpyScripts.length} IxPy scripts)`,
      kind: LspSymbolKind.Package,
      range: rootRange,
      selectionRange: rootRange,
      children,
    },
  ];
}

export function getIntersectHover(text: string, position: LspPosition, filename?: string): LspHover | null {
  const deck = parseIntersect(text, filename);
  const lines = text.split("\n");
  const lineText = lines[position.line] ?? "";
  const upperLine = lineText.toUpperCase();

  for (const well of deck.eclipse.wells.values()) {
    if (lineText.includes(well.name)) {
      const fmConstraints = deck.ixpyScripts
        .flatMap((s) => s.constraints)
        .filter((c) => c.target === well.name)
        .map((c) => `${c.constraintType} = ${c.value}`);
      return {
        contents: {
          kind: "markdown",
          value: [
            `### INTERSECT Well: **${well.name}**`,
            `- **Group:** \`${well.group}\``,
            `- **Location (I, J):** (${well.i}, ${well.j})`,
            `- **Preferred Phase:** ${well.preferredPhase}`,
            fmConstraints.length > 0
              ? `- **IxPy / IXF Constraints:** ${fmConstraints.join(", ")}`
              : "- **IxPy Constraints:** None",
          ].join("\n"),
        },
      };
    }
  }

  if (
    upperLine.includes("FIELD_MANAGEMENT") ||
    upperLine.includes("MODEL_DEFINITION") ||
    upperLine.includes("START_PYTHON") ||
    upperLine.includes("WELL_CONSTRAINT")
  ) {
    return {
      contents: {
        kind: "markdown",
        value: [
          `### INTERSECT Field Management & IXF Context`,
          `- **Format:** ${deck.format.toUpperCase()}`,
          `- **IXF Blocks:** ${deck.ixfBlocks.length}`,
          `- **IxPy Scripts:** ${deck.ixpyScripts.length}`,
          `- **Declared Groups:** ${Array.from(deck.groups).join(", ") || "None"}`,
        ].join("\n"),
      },
    };
  }

  if (upperLine.includes("DIMENS") || upperLine.includes("DX") || upperLine.includes("PORO")) {
    return {
      contents: {
        kind: "markdown",
        value: [
          `### INTERSECT Reservoir Grid`,
          `- **Dimensions:** ${deck.eclipse.dimensions.nx} x ${deck.eclipse.dimensions.ny} x ${deck.eclipse.dimensions.nz}`,
          `- **Porosity:** ${deck.eclipse.grid.poro}`,
          `- **Permeability (X, Y, Z):** ${deck.eclipse.grid.permX} mD, ${deck.eclipse.grid.permY} mD, ${deck.eclipse.grid.permZ} mD`,
        ].join("\n"),
      },
    };
  }

  return null;
}

export interface IntersectActionParams {
  options?: IntersectSolverOptions | undefined;
  modelName?: string | undefined;
}

export async function executeIntersectAction(
  action: "lint_intersect",
  text: string,
  params?: IntersectActionParams,
): Promise<ReturnType<typeof lintIntersect>>;
export async function executeIntersectAction(
  action: "intersect_reservoir_solve",
  text: string,
  params?: IntersectActionParams,
): Promise<IntersectSimulationResult>;
export async function executeIntersectAction(
  action: "intersect_to_dae",
  text: string,
  params?: IntersectActionParams,
): Promise<{ modelName: string; variableCount: number; equationCount: number }>;
export async function executeIntersectAction(
  action: "intersect_to_modelica",
  text: string,
  params?: IntersectActionParams,
): Promise<string>;
export async function executeIntersectAction(
  action: string,
  text: string,
  params?: IntersectActionParams,
): Promise<unknown>;
export async function executeIntersectAction(
  action: string,
  text: string,
  params?: IntersectActionParams,
): Promise<unknown> {
  const deck = parseIntersect(text);

  switch (action) {
    case "lint_intersect":
      return lintIntersect(deck);

    case "intersect_reservoir_solve":
      return solveIntersectReservoir(deck, params?.options);

    case "intersect_to_dae": {
      const dae = lowerIntersectToDae(deck);
      return {
        modelName: deck.eclipse.title || "IntersectReservoir",
        variableCount: dae.variables().length,
        equationCount: dae.equations().length,
      };
    }

    case "intersect_to_modelica":
      return intersectToModelica(deck, params?.modelName);

    default:
      throw new Error(`Unknown INTERSECT action: ${action}`);
  }
}
