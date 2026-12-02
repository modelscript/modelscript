// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/spice — Language Server Protocol (LSP) Service Integration.
 *
 * Implements real-time diagnostic reporting, document symbol hierarchy,
 * and hover documentation for SPICE analog netlists (.cir, .sp, .net, .lib).
 */

import { getOrLoadLanguageWasmParser } from "@modelscript/dsl";
import { createWasmParserSync } from "@modelscript/spice/wasm-parser";
import { lintSpiceCircuit } from "./lints/rules.js";
import { parseSpice } from "./parser/spice-parser.js";
import { spiceToModelica } from "./projections/modelica.js";
import { synchronizeModelicaToSpice } from "./tgg/index.js";
import type { SpiceCircuit, SpiceDiagnosticTag, SpiceRelatedLocation } from "./types.js";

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
  tags?: SpiceDiagnosticTag[] | undefined;
  relatedInformation?: SpiceRelatedLocation[] | undefined;
}

export { LspSymbolKind, type LspDocumentSymbol, type LspHover, type LspPosition, type LspRange };

function firstNonEmptySpiceRange(lines: string[]): LspRange {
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

/**
 * Validates a SPICE document and returns LSP diagnostics.
 */
export function validateSpice(content: string): LspDiagnostic[] {
  const diagnostics: LspDiagnostic[] = [];
  const rawLines = content.split(/\r?\n/);
  let circuit: SpiceCircuit;

  try {
    try {
      getOrLoadLanguageWasmParser("spice", import.meta.url, createWasmParserSync).parse(content);
    } catch {
      // Fall back cleanly if WASM parser is unavailable
    }
    circuit = parseSpice(content);
  } catch (err: unknown) {
    diagnostics.push({
      range: firstNonEmptySpiceRange(rawLines),
      severity: 1,
      code: "M7100",
      rule: "parse-error",
      source: "spice-parser",
      message: `Fatal SPICE parse error: ${err instanceof Error ? err.message : String(err)}`,
    });
    return diagnostics;
  }

  const fallbackRange = firstNonEmptySpiceRange(rawLines);
  const spiceDiags = lintSpiceCircuit(circuit);
  for (const d of spiceDiags) {
    let range: LspRange;
    if (d.span) {
      const startLine = Math.max(0, d.span.startLine - 1);
      const endLine = Math.max(startLine, d.span.endLine - 1);
      const startCol = Math.max(0, d.span.startCol - 1);
      let endCol = Math.max(0, d.span.endCol - 1);
      if (endLine === startLine && endCol <= startCol) {
        endCol = Math.max(startCol + 1, (rawLines[startLine] ?? "").trimEnd().length);
      }
      range = {
        start: { line: startLine, character: startCol },
        end: { line: endLine, character: endCol },
      };
    } else {
      range = fallbackRange;
    }

    diagnostics.push({
      range,
      severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
      code: `M${d.code}`,
      rule: d.rule,
      source: "modelscript-spice",
      message: d.message,
      ...(d.tags ? { tags: d.tags } : {}),
      ...(d.relatedInformation ? { relatedInformation: d.relatedInformation } : {}),
      data: d.quickFix,
    });
  }

  return diagnostics;
}

/**
 * Computes the hierarchical document symbol tree for outline and breadcrumb views.
 */
export function getSpiceDocumentSymbols(content: string): LspDocumentSymbol[] {
  let circuit: SpiceCircuit;
  try {
    circuit = parseSpice(content);
  } catch {
    return [];
  }

  const rawLines = content.split("\n");
  const lastLine = Math.max(0, rawLines.length - 1);
  const lastCol = rawLines[lastLine]?.length ?? 0;

  const rootRange: LspRange = {
    start: { line: 0, character: 0 },
    end: { line: lastLine, character: lastCol },
  };

  const children: LspDocumentSymbol[] = [];

  // 1. Subcircuits
  for (const sub of circuit.subcircuits.values()) {
    const sLine = Math.max(0, (sub.span?.startLine ?? 1) - 1);
    const eLine = Math.max(sLine, (sub.span?.endLine ?? 1) - 1);
    const range: LspRange = {
      start: { line: sLine, character: 0 },
      end: { line: eLine, character: sub.span?.endCol ?? (rawLines[eLine] ?? "").trimEnd().length },
    };

    const subChildren: LspDocumentSymbol[] = [];
    for (const comp of sub.components) {
      const cLine = Math.max(0, (comp.span?.startLine ?? sLine + 1) - 1);
      subChildren.push({
        name: comp.name,
        detail: `${comp.kind} [${comp.nodes.join(", ")}]`,
        kind: LspSymbolKind.Variable,
        range: {
          start: { line: cLine, character: 0 },
          end: { line: cLine, character: comp.rawLine?.length ?? (rawLines[cLine] ?? "").trimEnd().length },
        },
        selectionRange: {
          start: { line: cLine, character: 0 },
          end: { line: cLine, character: comp.name.length },
        },
      });
    }

    children.push({
      name: `.SUBCKT ${sub.name}`,
      detail: `(${sub.ports.join(", ")})`,
      kind: LspSymbolKind.Class,
      range,
      selectionRange: range,
      children: subChildren,
    });
  }

  // 2. Models
  for (const model of circuit.models.values()) {
    const sLine = Math.max(0, (model.span?.startLine ?? 1) - 1);
    const range: LspRange = {
      start: { line: sLine, character: 0 },
      end: { line: sLine, character: model.span?.endCol ?? (rawLines[sLine] ?? "").trimEnd().length },
    };
    children.push({
      name: `.MODEL ${model.name}`,
      detail: model.type,
      kind: LspSymbolKind.Class,
      range,
      selectionRange: range,
    });
  }

  // 3. Components
  for (const comp of circuit.components) {
    const sLine = Math.max(0, (comp.span?.startLine ?? 1) - 1);
    const range: LspRange = {
      start: { line: sLine, character: 0 },
      end: { line: sLine, character: comp.rawLine?.length ?? (rawLines[sLine] ?? "").trimEnd().length },
    };
    children.push({
      name: comp.name,
      detail: `${comp.kind} [${comp.nodes.join(", ")}] ${comp.value !== undefined ? comp.value : (comp.model ?? "")}`,
      kind: comp.kind === "X" ? LspSymbolKind.Interface : LspSymbolKind.Variable,
      range,
      selectionRange: range,
    });
  }

  return [
    {
      name: circuit.title || "SPICE Netlist",
      detail: `${circuit.components.length} components`,
      kind: LspSymbolKind.Package,
      range: rootRange,
      selectionRange: rootRange,
      children,
    },
  ];
}

/**
 * Computes hover information at cursor offset.
 */
export function getSpiceHover(content: string, line: number, _character: number): LspHover | null {
  let circuit: SpiceCircuit;
  try {
    circuit = parseSpice(content);
  } catch {
    return null;
  }

  const targetLine = line + 1; // 1-based

  // Check components
  for (const comp of circuit.components) {
    if (comp.span && targetLine >= comp.span.startLine && targetLine <= comp.span.endLine) {
      let doc = `### SPICE Component \`${comp.name}\` (${comp.kind})\n\n`;
      doc += `- **Nodes**: \`${comp.nodes.join(", ")}\`\n`;
      if (comp.value !== undefined) {
        doc += `- **Nominal Value**: \`${comp.value}\`\n`;
      }
      if (comp.model) {
        doc += `- **Model**: \`${comp.model}\`\n`;
      }
      if (comp.subcktName) {
        doc += `- **Subcircuit**: \`${comp.subcktName}\`\n`;
      }
      if (comp.sourceSpec) {
        if (comp.sourceSpec.dc !== undefined) doc += `- **DC Value**: \`${comp.sourceSpec.dc} V/A\`\n`;
        if (comp.sourceSpec.acMag !== undefined) doc += `- **AC Mag**: \`${comp.sourceSpec.acMag}\`\n`;
        if (comp.sourceSpec.waveform) doc += `- **Waveform**: \`${comp.sourceSpec.waveform.kind}\`\n`;
      }
      return {
        contents: {
          kind: "markdown",
          value: doc,
        },
      };
    }
  }

  // Check subcircuits
  for (const sub of circuit.subcircuits.values()) {
    if (sub.span && targetLine >= sub.span.startLine && targetLine <= sub.span.endLine) {
      const doc = `### SPICE Subcircuit \`${sub.name}\`\n\n- **Ports**: \`${sub.ports.join(", ")}\`\n- **Components**: ${sub.components.length}\n`;
      return {
        contents: {
          kind: "markdown",
          value: doc,
        },
      };
    }
  }

  return null;
}

/**
 * Executes domain actions on a SPICE netlist.
 */
export async function executeSpiceAction(action: string, args: Record<string, unknown>): Promise<unknown> {
  const content = typeof args["content"] === "string" ? args["content"] : "";
  const circuit = parseSpice(content);

  switch (action) {
    case "lint":
      return lintSpiceCircuit(circuit);
    case "to_modelica":
      return { modelica: spiceToModelica(circuit) };
    case "sync_from_modelica": {
      const modelicaText = typeof args["modelicaText"] === "string" ? args["modelicaText"] : "";
      const options = args["options"] as Parameters<typeof synchronizeModelicaToSpice>[2];
      return synchronizeModelicaToSpice(content, modelicaText, options);
    }
    default:
      throw new Error(`Unknown SPICE action: ${action}`);
  }
}
