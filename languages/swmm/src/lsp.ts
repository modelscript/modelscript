// SPDX-License-Identifier: AGPL-3.0-or-later

import { lowerSwmmToDae } from "./dae/swmm-to-dae.js";
import { lintSwmm, type SwmmDiagnosticTag, type SwmmRelatedLocation } from "./lints/index.js";
import { parseSwmm } from "./parser/swmm-parser.js";
import { swmmToModelica } from "./projections/swmm-to-modelica.js";
import { routeNetworkFlow } from "./solver/hydraulic-solver.js";

import {
  type LspDocumentSymbol,
  type LspHover,
  type LspPosition,
  type LspRange,
  LspSymbolKind,
  type LspDiagnostic as RuntimeLspDiagnostic,
} from "@modelscript/runtime";

export interface LspDiagnostic extends RuntimeLspDiagnostic {
  rule?: string | undefined;
  tags?: SwmmDiagnosticTag[] | undefined;
  relatedInformation?: SwmmRelatedLocation[] | undefined;
}

export { LspSymbolKind, type LspDocumentSymbol, type LspHover, type LspPosition, type LspRange };

function firstNonEmptySwmmRange(text: string): LspRange {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? "";
    const trimmedEnd = raw.trimEnd();
    if (trimmedEnd.trim().length > 0) {
      const startCol = Math.max(0, raw.search(/\S/));
      return {
        start: { line: i, character: startCol },
        end: { line: i, character: Math.max(startCol + 1, trimmedEnd.length) },
      };
    }
  }
  return { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } };
}

export function validateSwmm(text: string): LspDiagnostic[] {
  const lines = text.split(/\r?\n/);
  try {
    const deck = parseSwmm(text);
    const diags = lintSwmm(deck);

    return diags.map((d) => {
      const severity = d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3;
      const startLine = Math.max(0, d.range.startLine - 1);
      const startChar = Math.max(0, d.range.startColumn - 1);
      const endLine = Math.max(startLine, d.range.endLine - 1);
      let endChar = Math.max(0, d.range.endColumn - 1);
      if (endLine === startLine && endChar <= startChar) {
        endChar = Math.max(startChar + 1, (lines[startLine] ?? "").trimEnd().length);
      }
      return {
        range: {
          start: { line: startLine, character: startChar },
          end: { line: endLine, character: endChar },
        },
        severity,
        code: d.code,
        rule: d.rule,
        source: "modelscript-swmm",
        message: `[${d.code}] ${d.message}`,
        ...(d.tags ? { tags: d.tags } : {}),
        ...(d.relatedInformation ? { relatedInformation: d.relatedInformation } : {}),
      };
    });
  } catch (err: unknown) {
    return [
      {
        range: firstNonEmptySwmmRange(text),
        severity: 1,
        code: "M8200",
        rule: "parse-error",
        source: "modelscript-swmm",
        message: `Parse Error: ${err instanceof Error ? err.message : String(err)}`,
      },
    ];
  }
}

export function getSwmmDocumentSymbols(text: string): LspDocumentSymbol[] {
  try {
    const deck = parseSwmm(text);
    const symbols: LspDocumentSymbol[] = [];

    const rootSymbol: LspDocumentSymbol = {
      name: deck.title ?? "SwmmNetwork",
      detail: `Flow Units: ${deck.flowUnits}, Routing: ${deck.routingModel}`,
      kind: LspSymbolKind.Package,
      range: {
        start: { line: 0, character: 0 },
        end: { line: Math.max(0, (deck.range?.endLine ?? 1) - 1), character: 0 },
      },
      selectionRange: firstNonEmptySwmmRange(text),
      children: [],
    };

    // Junctions
    for (const [id, j] of deck.junctions) {
      rootSymbol.children!.push({
        name: id,
        detail: `Junction (Elev=${j.elevation}m, MaxDepth=${j.maxDepth}m)`,
        kind: LspSymbolKind.Variable,
        range: {
          start: { line: j.range.startLine - 1, character: j.range.startColumn - 1 },
          end: { line: j.range.endLine - 1, character: j.range.endColumn - 1 },
        },
        selectionRange: {
          start: { line: j.range.startLine - 1, character: j.range.startColumn - 1 },
          end: { line: j.range.startLine - 1, character: j.range.startColumn - 1 + id.length },
        },
      });
    }

    // Outfalls
    for (const [id, o] of deck.outfalls) {
      rootSymbol.children!.push({
        name: id,
        detail: `Outfall [${o.type}] (Elev=${o.elevation}m)`,
        kind: LspSymbolKind.Variable,
        range: {
          start: { line: o.range.startLine - 1, character: o.range.startColumn - 1 },
          end: { line: o.range.endLine - 1, character: o.range.endColumn - 1 },
        },
        selectionRange: {
          start: { line: o.range.startLine - 1, character: o.range.startColumn - 1 },
          end: { line: o.range.startLine - 1, character: o.range.startColumn - 1 + id.length },
        },
      });
    }

    // Conduits
    for (const [id, c] of deck.conduits) {
      rootSymbol.children!.push({
        name: id,
        detail: `Conduit (${c.inletNode} -> ${c.outletNode}, L=${c.length}m, n=${c.roughness})`,
        kind: LspSymbolKind.Class,
        range: {
          start: { line: c.range.startLine - 1, character: c.range.startColumn - 1 },
          end: { line: c.range.endLine - 1, character: c.range.endColumn - 1 },
        },
        selectionRange: {
          start: { line: c.range.startLine - 1, character: c.range.startColumn - 1 },
          end: { line: c.range.startLine - 1, character: c.range.startColumn - 1 + id.length },
        },
      });
    }

    // Subcatchments
    for (const [id, sc] of deck.subcatchments) {
      rootSymbol.children!.push({
        name: id,
        detail: `Subcatchment (Area=${sc.area}ha, Imperv=${sc.impervPct}%, Outlet=${sc.outlet})`,
        kind: LspSymbolKind.Field,
        range: {
          start: { line: sc.range.startLine - 1, character: sc.range.startColumn - 1 },
          end: { line: sc.range.endLine - 1, character: sc.range.endColumn - 1 },
        },
        selectionRange: {
          start: { line: sc.range.startLine - 1, character: sc.range.startColumn - 1 },
          end: { line: sc.range.startLine - 1, character: sc.range.startColumn - 1 + id.length },
        },
      });
    }

    symbols.push(rootSymbol);
    return symbols;
  } catch {
    return [];
  }
}

export function getSwmmHover(text: string, pos: LspPosition): LspHover | undefined {
  try {
    const deck = parseSwmm(text);
    const line = pos.line + 1;

    // Check Conduits
    for (const [id, c] of deck.conduits) {
      if (line >= c.range.startLine && line <= c.range.endLine) {
        const xsec = deck.crossSections.get(id);
        return {
          contents: {
            kind: "markdown",
            value: `**SWMM Conduit: \`${id}\`**\n- **Inlet Node:** ${c.inletNode}\n- **Outlet Node:** ${c.outletNode}\n- **Length:** ${c.length} m\n- **Manning n:** ${c.roughness}\n${xsec ? `- **Cross-Section:** ${xsec.shape} (Geom1=${xsec.geom1}m)\n` : ""}`,
          },
        };
      }
    }

    // Check Junctions
    for (const [id, j] of deck.junctions) {
      if (line >= j.range.startLine && line <= j.range.endLine) {
        return {
          contents: {
            kind: "markdown",
            value: `**SWMM Junction: \`${id}\`**\n- **Invert Elevation:** ${j.elevation} m\n- **Max Depth:** ${j.maxDepth} m\n- **Initial Depth:** ${j.initDepth ?? 0} m\n- **Surcharge Depth:** ${j.surDepth ?? 0} m`,
          },
        };
      }
    }

    return undefined;
  } catch {
    return undefined;
  }
}

export async function executeSwmmAction(actionId: string, text: string): Promise<unknown> {
  const deck = parseSwmm(text);

  switch (actionId) {
    case "swmm_lint":
      return lintSwmm(deck);
    case "swmm_to_dae": {
      const dae = lowerSwmmToDae(deck);
      return {
        modelName: "StormwaterNetwork",
        variableCount: dae.variables().length,
        equationCount: dae.equations().length,
      };
    }
    case "swmm_to_modelica":
      return swmmToModelica(deck);
    case "swmm_route_flow":
      return routeNetworkFlow(deck);
    default:
      throw new Error(`Unknown SWMM action: ${actionId}`);
  }
}
