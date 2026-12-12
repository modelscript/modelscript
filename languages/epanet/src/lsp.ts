// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/epanet — Language Server Protocol (LSP) Service Integration.
 */

import { lowerEpanetToDae } from "./dae/epanet-to-dae.js";
import { lintEpanet } from "./lints/rules.js";
import { parseInp } from "./parser/index.js";
import { epanetToModelica } from "./projections/epanet-to-modelica.js";
import { solveHydraulics } from "./solver/todini-ggm.js";
import type { EpanetNetwork, EpanetRange } from "./types.js";

import {
  type LspDocumentSymbol,
  type LspHover,
  type LspPosition,
  type LspRange,
  LspSymbolKind,
  type LspDiagnostic as RuntimeLspDiagnostic,
} from "@modelscript/runtime";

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

export interface LspDiagnostic extends RuntimeLspDiagnostic {
  rule?: string | undefined;
  tags?: ("unnecessary" | "deprecated")[] | undefined;
  relatedInformation?: LspDiagnosticRelatedInformation[] | undefined;
}

export { LspSymbolKind, type LspDocumentSymbol, type LspHover, type LspPosition, type LspRange };

function trimmedLineEnd(lines: string[], lineIdx: number, minChar: number): number {
  const raw = lines[lineIdx] ?? "";
  const trimmed = raw.trimEnd().length;
  return trimmed > minChar ? trimmed : Math.max(minChar + 1, raw.length);
}

function epanetRangeToLspRange(lines: string[], r: EpanetRange): LspRange {
  const startLine = Math.max(0, r.startLine - 1);
  const rawStart = lines[startLine] ?? "";
  const firstNonWs = rawStart.search(/\S/);
  const startChar = r.startColumn > 1 ? Math.max(0, r.startColumn - 1) : firstNonWs >= 0 ? firstNonWs : 0;
  const endLine = Math.max(startLine, r.endLine - 1);
  const rawEndChar = Math.max(0, r.endColumn - 1);
  const endChar =
    endLine === startLine
      ? rawEndChar > startChar
        ? rawEndChar
        : trimmedLineEnd(lines, startLine, startChar)
      : rawEndChar > 0
        ? rawEndChar
        : (lines[endLine] ?? "").trimEnd().length;
  return {
    start: { line: startLine, character: startChar },
    end: { line: endLine, character: endChar },
  };
}

const KNOWN_EPANET_SECTIONS = new Set([
  "TITLE",
  "JUNCTIONS",
  "RESERVOIRS",
  "TANKS",
  "PIPES",
  "PUMPS",
  "VALVES",
  "TAGS",
  "DEMANDS",
  "STATUS",
  "PATTERNS",
  "CURVES",
  "CONTROLS",
  "RULES",
  "ENERGY",
  "EMITTERS",
  "QUALITY",
  "SOURCES",
  "REACTIONS",
  "MIXING",
  "TIMES",
  "REPORT",
  "OPTIONS",
  "COORDINATES",
  "VERTICES",
  "LABELS",
  "BACKDROP",
  "LEAKAGE",
  "END",
]);

function isNumericToken(s: string): boolean {
  return /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(s);
}

function validateEpanetSyntax(lines: string[]): LspDiagnostic[] {
  const diags: LspDiagnostic[] = [];
  let currentSection: string | null = null;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i] ?? "";
    const commentIdx = rawLine.search(/[;#]/);
    const codePart = (commentIdx >= 0 ? rawLine.slice(0, commentIdx) : rawLine).trim();
    if (!codePart) continue;

    const firstNonWs = rawLine.search(/\S/);
    const startChar = firstNonWs >= 0 ? firstNonWs : 0;
    const endChar = startChar + codePart.length;
    const range = {
      start: { line: i, character: startChar },
      end: { line: i, character: endChar },
    };

    if (codePart.startsWith("[")) {
      const closeIdx = codePart.indexOf("]");
      if (closeIdx < 0 || closeIdx !== codePart.length - 1) {
        diags.push({
          range,
          severity: 1,
          code: "M8100",
          rule: "syntax-error",
          source: "epanet-parser",
          message: "Malformed section header: expected '[SECTION_NAME]'.",
        });
        continue;
      }
      const secName = codePart.slice(1, closeIdx).trim().toUpperCase();
      if (!KNOWN_EPANET_SECTIONS.has(secName)) {
        diags.push({
          range,
          severity: 1,
          code: "M8100",
          rule: "unknown-section",
          source: "epanet-parser",
          message: `Unknown EPANET section '[${secName}]'.`,
        });
      }
      currentSection = secName;
      continue;
    }

    if (currentSection === null) {
      diags.push({
        range,
        severity: 1,
        code: "M8100",
        rule: "syntax-error",
        source: "epanet-parser",
        message: "Unexpected statement outside of any [SECTION] block.",
      });
      continue;
    }

    const tokens = codePart.split(/\s+/);
    const pushColError = (msg: string) => {
      diags.push({
        range,
        severity: 1,
        code: "M8100",
        rule: "syntax-error",
        source: "epanet-parser",
        message: msg,
      });
    };

    switch (currentSection) {
      case "JUNCTIONS":
        if (tokens.length < 2 || !isNumericToken(tokens[1]!)) {
          pushColError("Invalid [JUNCTIONS] record: expected 'ID Elevation [Demand] [Pattern]'.");
        } else if (tokens.length >= 3 && !isNumericToken(tokens[2]!)) {
          pushColError(`Invalid [JUNCTIONS] demand '${tokens[2]}': expected a numeric value.`);
        }
        break;
      case "RESERVOIRS":
        if (tokens.length < 2 || !isNumericToken(tokens[1]!)) {
          pushColError("Invalid [RESERVOIRS] record: expected 'ID Head [Pattern]'.");
        }
        break;
      case "TANKS":
        if (tokens.length < 6 || [1, 2, 3, 4, 5].some((idx) => !isNumericToken(tokens[idx]!))) {
          pushColError("Invalid [TANKS] record: expected 'ID Elevation InitLevel MinLevel MaxLevel Diameter'.");
        }
        break;
      case "PIPES":
        if (tokens.length < 6 || [3, 4, 5].some((idx) => !isNumericToken(tokens[idx]!))) {
          pushColError(
            "Invalid [PIPES] record: expected 'ID Node1 Node2 Length Diameter Roughness [MinorLoss] [Status]'.",
          );
        }
        break;
      case "PUMPS":
        if (tokens.length < 3) {
          pushColError("Invalid [PUMPS] record: expected 'ID Node1 Node2 Parameters'.");
        }
        break;
      case "VALVES":
        if (tokens.length < 6 || !isNumericToken(tokens[3]!) || !isNumericToken(tokens[5]!)) {
          pushColError("Invalid [VALVES] record: expected 'ID Node1 Node2 Diameter Type Setting [MinorLoss]'.");
        }
        break;
      case "COORDINATES":
      case "VERTICES":
        if (tokens.length < 3 || !isNumericToken(tokens[1]!) || !isNumericToken(tokens[2]!)) {
          pushColError(`Invalid [${currentSection}] record: expected 'ID X-Coord Y-Coord'.`);
        }
        break;
      case "CURVES":
        if (tokens.length < 3 || !isNumericToken(tokens[1]!) || !isNumericToken(tokens[2]!)) {
          pushColError("Invalid [CURVES] record: expected 'ID X-Value Y-Value'.");
        }
        break;
      case "EMITTERS":
        if (tokens.length < 2 || !isNumericToken(tokens[1]!)) {
          pushColError("Invalid [EMITTERS] record: expected 'JunctionID FlowCoeff'.");
        }
        break;
    }
  }
  return diags;
}

export function validateEpanet(content: string): LspDiagnostic[] {
  const lines = content.split(/\r?\n/);
  const syntaxDiags = validateEpanetSyntax(lines);
  let net: EpanetNetwork;
  try {
    net = parseInp(content);
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const firstLine = lines[0] ?? "";
    const firstNonWs = firstLine.search(/\S/);
    const startChar = firstNonWs >= 0 ? firstNonWs : 0;
    return [
      ...syntaxDiags,
      {
        range: {
          start: { line: 0, character: startChar },
          end: { line: 0, character: trimmedLineEnd(lines, 0, startChar) },
        },
        severity: 1,
        code: "M8100",
        rule: "syntax-error",
        source: "epanet-parser",
        message: `Parse error: ${errMsg}`,
      },
    ];
  }

  const rawDiags = lintEpanet(net);
  const semanticDiags = rawDiags.map((d) => {
    let sev: 1 | 2 | 3 | 4 = 1;
    if (d.severity === "warning") sev = 2;
    else if (d.severity === "info") sev = 3;

    return {
      range: epanetRangeToLspRange(lines, d.range),
      severity: sev,
      code: d.code,
      source: "epanet-linter",
      message: d.message,
      ...(d.rule !== undefined ? { rule: d.rule } : {}),
      ...(d.tags !== undefined && d.tags.length > 0 ? { tags: d.tags } : {}),
      ...(d.relatedInformation !== undefined && d.relatedInformation.length > 0
        ? { relatedInformation: d.relatedInformation }
        : {}),
    };
  });
  return [...syntaxDiags, ...semanticDiags];
}

export function getEpanetDocumentSymbols(content: string): LspDocumentSymbol[] {
  let net: EpanetNetwork;
  try {
    net = parseInp(content);
  } catch {
    return [];
  }

  const lines = content.split(/\r?\n/);
  const symbols: LspDocumentSymbol[] = [];

  // Junctions
  for (const j of net.junctions) {
    const jRange = epanetRangeToLspRange(lines, j.range);
    symbols.push({
      name: `Junction: ${j.id}`,
      detail: `elev=${j.elevation}m, demand=${j.demand}`,
      kind: LspSymbolKind.Field,
      range: jRange,
      selectionRange: jRange,
    });
  }

  // Reservoirs & Tanks
  for (const r of net.reservoirs) {
    const rRange = epanetRangeToLspRange(lines, r.range);
    symbols.push({
      name: `Reservoir: ${r.id}`,
      detail: `totalHead=${r.totalHead}m`,
      kind: LspSymbolKind.Struct,
      range: rRange,
      selectionRange: rRange,
    });
  }

  // Pipes
  for (const p of net.pipes) {
    const pRange = epanetRangeToLspRange(lines, p.range);
    symbols.push({
      name: `Pipe: ${p.id} (${p.node1} -> ${p.node2})`,
      detail: `len=${p.length}m, diam=${p.diameter}mm`,
      kind: LspSymbolKind.Variable,
      range: pRange,
      selectionRange: pRange,
    });
  }

  return symbols;
}

export function getEpanetHover(content: string, offset: number): LspHover | null {
  let net: EpanetNetwork;
  try {
    net = parseInp(content);
  } catch {
    return null;
  }

  // Hover on Junction
  for (const j of net.junctions) {
    if (offset >= j.range.startOffset && offset <= j.range.endOffset) {
      return {
        contents: {
          kind: "markdown",
          value: [
            `### EPANET Junction: **${j.id}**`,
            `* **Elevation:** \`${j.elevation} m\``,
            `* **Base Demand:** \`${j.demand}\``,
            `* **Pattern:** \`${j.patternId ?? "None"}\``,
          ].join("\n"),
        },
      };
    }
  }

  // Hover on Pipe
  for (const p of net.pipes) {
    if (offset >= p.range.startOffset && offset <= p.range.endOffset) {
      return {
        contents: {
          kind: "markdown",
          value: [
            `### EPANET Pipe: **${p.id}**`,
            `* **From:** \`${p.node1}\``,
            `* **To:** \`${p.node2}\``,
            `* **Length:** \`${p.length} m\``,
            `* **Diameter:** \`${p.diameter} mm\``,
            `* **Roughness:** \`${p.roughness}\``,
            `* **Status:** \`${p.status}\``,
          ].join("\n"),
        },
      };
    }
  }

  return null;
}

export interface EpanetActionParams {
  title?: string | undefined;
}

export type EpanetActionResult =
  | { modelica: string }
  | { variables: number; equations: number }
  | {
      converged: boolean;
      iterations: number;
      maxFlowChange: number;
      pressures: Record<string, number>;
      flows: Record<string, number>;
    }
  | {
      title: string | undefined;
      junctions: number;
      reservoirs: number;
      tanks: number;
      pipes: number;
      pumps: number;
      valves: number;
    };

export function executeEpanetAction(
  action: "epanet.toModelica",
  content: string,
  params?: EpanetActionParams,
): { modelica: string };
export function executeEpanetAction(
  action: "epanet.toDae",
  content: string,
  params?: EpanetActionParams,
): { variables: number; equations: number };
export function executeEpanetAction(
  action: "epanet.solve",
  content: string,
  params?: EpanetActionParams,
): {
  converged: boolean;
  iterations: number;
  maxFlowChange: number;
  pressures: Record<string, number>;
  flows: Record<string, number>;
};
export function executeEpanetAction(
  action: "epanet.summary",
  content: string,
  params?: EpanetActionParams,
): {
  title: string | undefined;
  junctions: number;
  reservoirs: number;
  tanks: number;
  pipes: number;
  pumps: number;
  valves: number;
};
export function executeEpanetAction(action: string, content: string, params?: EpanetActionParams): EpanetActionResult;
export function executeEpanetAction(action: string, content: string, params?: EpanetActionParams): EpanetActionResult {
  const net = parseInp(content);

  switch (action) {
    case "epanet.toModelica":
      return { modelica: epanetToModelica(net) };
    case "epanet.toDae": {
      const arena = lowerEpanetToDae(net, params?.title);
      return {
        variables: arena.getVarCount(),
        equations: arena.getEqCount(),
      };
    }
    case "epanet.solve": {
      const res = solveHydraulics(net);
      return {
        converged: res.converged,
        iterations: res.iterations,
        maxFlowChange: res.maxFlowChange,
        pressures: Object.fromEntries(res.nodePressures),
        flows: Object.fromEntries(res.linkFlows),
      };
    }
    case "epanet.summary":
      return {
        title: net.title,
        junctions: net.junctions.length,
        reservoirs: net.reservoirs.length,
        tanks: net.tanks.length,
        pipes: net.pipes.length,
        pumps: net.pumps.length,
        valves: net.valves.length,
      };
    default:
      throw new Error(`Unknown EPANET LSP action: ${action}`);
  }
}
