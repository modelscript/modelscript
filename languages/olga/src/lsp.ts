// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseXmlSync, type XmlElement } from "@modelscript/dsl/xml";
import { lowerOlgaToDae } from "./dae/olga-to-dae.js";
import { getOlgaQuickFixes, lintOlgaModel, type OlgaDiagnostic, type OlgaQuickFix } from "./lints/index.js";
import { parseOlga } from "./parser/index.js";
import { collectKeyDeckSyntaxErrors } from "./parser/key-parser.js";
import { olgaToSysml2 } from "./projections/olga-to-sysml2.js";
import { simulateDriftFlux } from "./solver/drift-flux-dae.js";
import type { OlgaFlowpath, OlgaModel, OlgaSimulationResult } from "./types.js";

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
  severity: 1 | 2 | 3 | 4; // 1=Error, 2=Warning, 3=Info, 4=Hint
  code?: string | number | undefined;
  rule?: string | undefined;
  source: string;
  message: string;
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

export interface LspHover {
  contents: {
    kind: "markdown" | "plaintext";
    value: string;
  };
  range?: LspRange | undefined;
}

function trimmedSpanOnLine(lines: string[], lineIdx: number): LspRange {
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

function findNeedleSpan(lines: string[], needle: string | undefined): LspRange {
  if (needle) {
    const found = lines.findIndex((l) => l.includes(needle));
    if (found >= 0) {
      const idx = lines[found]!.indexOf(needle);
      return {
        start: { line: found, character: idx },
        end: { line: found, character: idx + Math.max(1, needle.length) },
      };
    }
  }
  const firstNonEmpty = lines.findIndex((l) => l.trim().length > 0);
  return trimmedSpanOnLine(lines, firstNonEmpty >= 0 ? firstNonEmpty : 0);
}

/**
 * Validates an OLGA document and produces LSP diagnostics.
 */
export function validateOlga(content: string, _uri: string = "model.genkey"): LspDiagnostic[] {
  const lines = content.split(/\r?\n/);
  try {
    const syntaxDiags: LspDiagnostic[] = !content.trimStart().startsWith("<")
      ? collectKeyDeckSyntaxErrors(content).map((e) => ({
          range: {
            start: { line: Math.max(0, e.line - 1), character: Math.max(0, e.column - 1) },
            end: { line: Math.max(0, e.endLine - 1), character: Math.max(1, e.endCol - 1) },
          },
          severity: 1 as const,
          code: e.code,
          rule: "syntax-error",
          source: "modelscript-olga",
          message: e.message,
        }))
      : [];
    const model = parseOlga(content);
    const rawDiags = lintOlgaModel(model);
    const lineOffsets = computeOlgaLineOffsets(content);

    return [
      ...syntaxDiags,
      ...rawDiags.map((d) => {
        let range: LspRange;
        if (d.startOffset !== undefined && d.endOffset !== undefined && d.endOffset > d.startOffset) {
          range = {
            start: olgaOffsetToPosition(d.startOffset, lineOffsets),
            end: olgaOffsetToPosition(d.endOffset, lineOffsets),
          };
        } else if (d.line !== undefined) {
          const lineIdx = Math.max(0, d.line - 1);
          const lt = lines[lineIdx] ?? "";
          const startChar = d.column !== undefined ? Math.max(0, d.column - 1) : Math.max(0, lt.search(/\S/));
          const endLine = d.endLine !== undefined ? Math.max(lineIdx, d.endLine - 1) : lineIdx;
          const endLt = lines[endLine] ?? "";
          const endChar =
            d.endCol !== undefined
              ? Math.max(0, d.endCol - 1)
              : endLine === lineIdx
                ? Math.max(startChar + 1, lt.trimEnd().length)
                : Math.max(1, endLt.trimEnd().length);
          range = {
            start: { line: lineIdx, character: startChar },
            end: { line: endLine, character: endLine === lineIdx ? Math.max(startChar + 1, endChar) : endChar },
          };
        } else {
          const hint = d.target ?? d.message.match(/'([^']+)'/)?.[1];
          range = findNeedleSpan(lines, hint);
        }

        return {
          range,
          severity: (d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3) as 1 | 2 | 3 | 4,
          code: d.code,
          rule: d.rule,
          source: "modelscript-olga",
          message: d.message,
          ...(d.tags && d.tags.length > 0 ? { tags: d.tags } : {}),
          ...(d.relatedInformation && d.relatedInformation.length > 0
            ? { relatedInformation: d.relatedInformation }
            : {}),
        };
      }),
    ];
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    const firstNonEmpty = lines.findIndex((l) => l.trim().length > 0);
    return [
      {
        range: trimmedSpanOnLine(lines, firstNonEmpty >= 0 ? firstNonEmpty : 0),
        severity: 1,
        code: "M7600",
        rule: "parse-error",
        source: "modelscript-olga",
        message: `OLGA syntax / deck parse error: ${msg}`,
      },
    ];
  }
}

function extractFlowpathSymbols(fp: OlgaFlowpath, lines: string[]): LspDocumentSymbol {
  const children: LspDocumentSymbol[] = [];

  for (const pipe of fp.pipes) {
    const pipeRange = findNeedleSpan(lines, pipe.label);
    children.push({
      name: pipe.label,
      detail: `Pipe (L=${pipe.length}m, D=${pipe.diameter}m, cells=${pipe.discretization})`,
      kind: LspSymbolKind.Field,
      range: pipeRange,
      selectionRange: pipeRange,
    });
  }

  for (const valve of fp.valves) {
    const valveRange = findNeedleSpan(lines, valve.name);
    children.push({
      name: valve.name,
      detail: `Valve (opening=${valve.opening}, pos=${valve.position}m)`,
      kind: LspSymbolKind.Variable,
      range: valveRange,
      selectionRange: valveRange,
    });
  }

  for (const hex of fp.heatExchangers ?? []) {
    const hexRange = findNeedleSpan(lines, hex.name);
    children.push({
      name: hex.name,
      detail: `HeatExchanger (pos=${hex.position}m, duty=${hex.dutyKw ?? 0}kW)`,
      kind: LspSymbolKind.Property,
      range: hexRange,
      selectionRange: hexRange,
    });
  }

  const fpRange = findNeedleSpan(lines, fp.name);
  return {
    name: fp.name,
    detail: `Flowpath (${fp.pipes.length} pipes, ${fp.valves.length} valves)`,
    kind: LspSymbolKind.Class,
    range: fpRange,
    selectionRange: fpRange,
    children: children.length > 0 ? children : undefined,
  };
}

/**
 * Extracts hierarchical LSP document symbols from an OLGA model.
 */
export function getOlgaDocumentSymbols(content: string, _uri: string = "model.genkey"): LspDocumentSymbol[] {
  try {
    const model = parseOlga(content);
    const lines = content.split(/\r?\n/);
    const children: LspDocumentSymbol[] = [];

    for (const fp of model.flowpaths) {
      children.push(extractFlowpathSymbols(fp, lines));
    }

    for (const node of model.nodes) {
      const nodeRange = findNeedleSpan(lines, node.name);
      children.push({
        name: node.name,
        detail: `Node [${node.type}] (P=${((node.pressure ?? 0) / 1e5).toFixed(1)} bar)`,
        kind: LspSymbolKind.Interface,
        range: nodeRange,
        selectionRange: nodeRange,
      });
    }

    const lastLineIdx = Math.max(0, lines.length - 1);
    const lastLineLen = lines[lastLineIdx]?.trimEnd().length ?? 0;
    const rootRange: LspRange = {
      start: { line: 0, character: 0 },
      end: { line: lastLineIdx, character: Math.max(1, lastLineLen) },
    };

    return [
      {
        name: model.title || model.flowpaths[0]?.name || "OlgaCase",
        detail: `OLGA Simulation (${model.flowpaths.length} flowpaths, ${model.nodes.length} nodes)`,
        kind: LspSymbolKind.Package,
        range: rootRange,
        selectionRange: findNeedleSpan(lines, model.title || model.flowpaths[0]?.name),
        children: children.length > 0 ? children : undefined,
      },
    ];
  } catch {
    return [];
  }
}

/**
 * Provides contextual hover information for elements in an OLGA deck.
 */
export function getOlgaHover(
  content: string,
  position: LspPosition,
  _uri: string = "model.genkey",
): LspHover | undefined {
  try {
    const model = parseOlga(content);
    const lines = content.split(/\r?\n/);
    const line = lines[position.line] ?? "";

    // Match keywords or flowpath / node labels on hovered line
    for (const fp of model.flowpaths) {
      if (line.includes(fp.name)) {
        return {
          contents: {
            kind: "markdown",
            value: `### OLGA Flowpath \`${fp.name}\`\n- **Pipes**: ${fp.pipes.length}\n- **Valves**: ${fp.valves.length}\n- **Heat Exchangers**: ${fp.heatExchangers?.length ?? 0}`,
          },
        };
      }
      for (const p of fp.pipes) {
        if (line.includes(p.label)) {
          return {
            contents: {
              kind: "markdown",
              value: `### OLGA Pipe \`${p.label}\` (Flowpath: \`${fp.name}\`)\n- **Length**: ${p.length} m\n- **Diameter**: ${p.diameter} m\n- **Roughness**: ${p.roughness} m\n- **Discretization**: ${p.discretization} cells`,
            },
          };
        }
      }
    }

    for (const node of model.nodes) {
      if (line.includes(node.name)) {
        return {
          contents: {
            kind: "markdown",
            value: `### OLGA Node \`${node.name}\`\n- **Type**: \`${node.type}\`\n- **Pressure**: ${((node.pressure ?? 0) / 1e5).toFixed(2)} bar\n- **Temperature**: ${((node.temperature ?? 273.15) - 273.15).toFixed(1)} °C`,
          },
        };
      }
    }

    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Executes domain actions on an OLGA model.
 */
export async function executeOlgaAction(action: "lint", args: Record<string, unknown>): Promise<OlgaDiagnostic[]>;
export async function executeOlgaAction(action: "to_sysml", args: Record<string, unknown>): Promise<string>;
export async function executeOlgaAction(
  action: "to_dae",
  args: Record<string, unknown>,
): Promise<{ varCount: number; eqCount: number }>;
export async function executeOlgaAction(
  action: "simulate_drift_flux",
  args: Record<string, unknown>,
): Promise<OlgaSimulationResult>;
export async function executeOlgaAction(action: string, args: Record<string, unknown>): Promise<unknown>;
export async function executeOlgaAction(action: string, args: Record<string, unknown>): Promise<unknown> {
  const content = typeof args["content"] === "string" ? args["content"] : "";
  const model: OlgaModel = parseOlga(content);

  switch (action) {
    case "lint":
      return lintOlgaModel(model);

    case "to_sysml":
      return olgaToSysml2(model);

    case "to_dae": {
      const dae = lowerOlgaToDae(model);
      return {
        varCount: dae.varCount,
        eqCount: dae.eqCount,
      };
    }

    case "simulate_drift_flux": {
      const duration = typeof args["duration"] === "number" ? args["duration"] : 60.0;
      return simulateDriftFlux(model, { durationSeconds: duration });
    }

    default:
      throw new Error(`Unknown OLGA action: ${action}`);
  }
}

export { getOlgaQuickFixes, type OlgaQuickFix };

export interface OlgaCodeLensContext {
  uri?: string | undefined;
  flags?: {
    showSimulate?: boolean | undefined;
    showVerification?: boolean | undefined;
    showDiagram?: boolean | undefined;
  };
}

function computeOlgaLineOffsets(text: string): number[] {
  const offsets = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") offsets.push(i + 1);
  }
  return offsets;
}

function olgaOffsetToPosition(offset: number, lineOffsets: number[]): LspPosition {
  let low = 0;
  let high = lineOffsets.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (lineOffsets[mid]! <= offset) low = mid + 1;
    else high = mid - 1;
  }
  const line = Math.max(0, low - 1);
  return { line, character: offset - (lineOffsets[line] ?? 0) };
}

function getOlgaXmlAttr(el: XmlElement, ...names: string[]): string | undefined {
  for (const name of names) {
    const lower = name.toLowerCase();
    for (const a of el.attributes) {
      if (a.name.toLowerCase() === lower) return a.value;
    }
  }
  return undefined;
}

/**
 * Generates CodeLens actions for OLGA multiphase pipeline decks (.opi, .olga, .genkey).
 */
export function getOlgaCodeLenses(
  text: string,
  uri: string,
  ctx: OlgaCodeLensContext = {},
): Array<{ range: LspRange; command?: { title: string; command: string; arguments?: unknown[] } }> {
  const lenses: Array<{ range: LspRange; command?: { title: string; command: string; arguments?: unknown[] } }> = [];
  if (!text) return lenses;

  const showSimulate = ctx.flags?.showSimulate ?? false;
  const showVerification = ctx.flags?.showVerification ?? false;
  const showDiagram = ctx.flags?.showDiagram ?? false;

  const headerRange: LspRange = { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };
  if (showSimulate) {
    lenses.push({
      range: headerRange,
      command: {
        title: "▶ Simulate Multiphase Flow (Drift-Flux DAE)",
        command: "modelscript.olga.simulate_drift_flux",
        arguments: [uri],
      },
    });
  }
  if (showVerification) {
    lenses.push({
      range: headerRange,
      command: {
        title: "✓ Verify Flow Assurance (WAT, Hydrates, Slugging)",
        command: "modelscript.olga.verify_flow_assurance",
        arguments: [uri],
      },
    });
  }
  if (showDiagram) {
    lenses.push({
      range: headerRange,
      command: {
        title: "⊞ Open Interactive Diagram",
        command: "modelscript.openDiagram",
        arguments: [uri],
      },
    });
  }

  const xmlDoc = parseXmlSync(text);
  if (xmlDoc.root) {
    const lineOffsets = computeOlgaLineOffsets(text);
    const walkOlga = (el: XmlElement): void => {
      const tag = (el.name.includes(":") ? el.name.slice(el.name.indexOf(":") + 1) : el.name).toLowerCase();
      if (tag === "flowpath" && showVerification) {
        const name = getOlgaXmlAttr(el, "name", "id");
        if (name) {
          const pos = olgaOffsetToPosition(el.start, lineOffsets);
          const col = text.indexOf(name, el.start);
          const namePos = col !== -1 && col < el.end ? olgaOffsetToPosition(col, lineOffsets) : pos;
          lenses.push({
            range: { start: namePos, end: { line: namePos.line, character: namePos.character + name.length } },
            command: {
              title: `🌊 Flowpath '${name}' | Verify Multiphase Limits (WAT, Hydrates, Slug Surge)`,
              command: "modelscript.olga.verify_flow_assurance",
              arguments: [uri, name],
            },
          });
        }
      } else if (tag === "valve" && showSimulate) {
        const name = getOlgaXmlAttr(el, "name", "id");
        if (name) {
          const openVal = getOlgaXmlAttr(el, "opening");
          const opening = openVal ? `${(parseFloat(openVal) * 100).toFixed(0)}%` : "100%";
          const pos = olgaOffsetToPosition(el.start, lineOffsets);
          const col = text.indexOf(name, el.start);
          const namePos = col !== -1 && col < el.end ? olgaOffsetToPosition(col, lineOffsets) : pos;
          lenses.push({
            range: { start: namePos, end: { line: namePos.line, character: namePos.character + name.length } },
            command: {
              title: `🎛️ Choke '${name}' (Opening: ${opening}) | What-If Perturbation Sweep`,
              command: "modelscript.olga.whatIfChoke",
              arguments: [uri, name],
            },
          });
        }
      } else if (tag === "pipe" && showSimulate) {
        const name = getOlgaXmlAttr(el, "label", "name");
        if (name) {
          const lenVal = getOlgaXmlAttr(el, "length");
          const diamVal = getOlgaXmlAttr(el, "diameter");
          const len = lenVal ? `${lenVal}m` : "";
          const diam = diamVal ? `Ø${diamVal}m` : "";
          const pos = olgaOffsetToPosition(el.start, lineOffsets);
          const col = text.indexOf(name, el.start);
          const namePos = col !== -1 && col < el.end ? olgaOffsetToPosition(col, lineOffsets) : pos;
          lenses.push({
            range: { start: namePos, end: { line: namePos.line, character: namePos.character + name.length } },
            command: {
              title: `📏 Pipe '${name}' [${len} ${diam}] | Inspect Pressure & Holdup Profile`,
              command: "modelscript.olga.inspect_olga_elevation_profile",
              arguments: [uri, name],
            },
          });
        }
      }
      for (const child of el.children) walkOlga(child);
    };
    walkOlga(xmlDoc.root);
  }

  return lenses;
}
