// SPDX-License-Identifier: AGPL-3.0-or-later

import { getOrLoadLanguageWasmParser } from "@modelscript/dsl";
import type { LspDiagnostic, LspDocumentSymbol, LspHover, LspPosition, LspRange } from "@modelscript/eclipse";
import { LspSymbolKind } from "@modelscript/eclipse";
import { createWasmParserSync } from "@modelscript/tnavigator/wasm-parser";
import { lowerTNavigatorToDae } from "./dae/tnavigator-to-dae.js";
import { lintTNavigator } from "./lints/index.js";
import { parseTNavigator } from "./parser/tnavigator-parser.js";
import { tnavigatorToModelica } from "./projections/tnavigator-to-modelica.js";
import {
  runTNavigatorUncertaintyEnsemble,
  type TNavigatorUqOptions,
  type TNavigatorUqResult,
} from "./solvers/uq-runner.js";

function trimmedLineSpan(lines: string[], lineIdx: number): { line: number; startChar: number; endChar: number } {
  const safeLine = Math.max(0, Math.min(Math.max(0, lines.length - 1), lineIdx));
  const raw = lines[safeLine] ?? "";
  const trimmedEnd = raw.trimEnd().length;
  const firstNonWs = raw.search(/\S/);
  const startChar = firstNonWs >= 0 ? firstNonWs : 0;
  const endChar = trimmedEnd > startChar ? trimmedEnd : Math.max(startChar + 1, raw.length);
  return { line: safeLine, startChar, endChar };
}

function toLspRange(
  lines: string[],
  range?: { startLine: number; startColumn: number; endLine: number; endColumn: number },
): LspRange {
  const startLine = range ? Math.max(0, range.startLine - 1) : 0;
  const startSpan = trimmedLineSpan(lines, startLine);
  const startChar = range ? Math.max(0, range.startColumn - 1) : startSpan.startChar;
  const endLine = range ? Math.max(startLine, range.endLine - 1) : startSpan.line;
  const endSpan = trimmedLineSpan(lines, endLine);
  const rawEndChar = range ? Math.max(0, range.endColumn - 1) : endSpan.endChar;
  const endChar = endLine === startLine ? Math.max(startChar + 1, rawEndChar) : rawEndChar;
  return {
    start: { line: startLine, character: startChar },
    end: { line: endLine, character: endChar },
  };
}

export function validateTNavigator(text: string): LspDiagnostic[] {
  const lines = text.split(/\r?\n/);
  try {
    try {
      getOrLoadLanguageWasmParser("tnavigator", import.meta.url, createWasmParserSync).parse(text);
    } catch {
      // Fall back cleanly if WASM parser is unavailable
    }
    const deck = parseTNavigator(text);
    const diags = lintTNavigator(deck);

    return diags.map((d) => {
      let sev: 1 | 2 | 3 = 1;
      if (d.severity === "warning") sev = 2;
      if (d.severity === "info") sev = 3;

      return {
        range: toLspRange(lines, d.range),
        severity: sev,
        code: `M${d.code}`,
        source: d.code >= 9300 ? "tnavigator-linter" : "eclipse-linter",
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
        code: "M9300",
        rule: "syntax-error",
        source: "tnavigator-parser",
        message: `tNavigator parse error: ${message}`,
      },
    ];
  }
}

export function getTNavigatorDocumentSymbols(text: string): LspDocumentSymbol[] {
  const deck = parseTNavigator(text);
  const ecl = deck.eclipse;
  const lines = text.split(/\r?\n/);
  const rootRange: LspRange = {
    start: { line: 0, character: 0 },
    end: { line: lines.length, character: 0 },
  };

  const children: LspDocumentSymbol[] = [];

  if (ecl.grid) {
    children.push({
      name: "GRID",
      detail: `${ecl.dimensions.nx}x${ecl.dimensions.ny}x${ecl.dimensions.nz}, poro=${ecl.grid.poro}, kx=${ecl.grid.permX}mD`,
      kind: LspSymbolKind.Struct,
      range: rootRange,
      selectionRange: rootRange,
    });
  }

  if (ecl.props) {
    children.push({
      name: "PROPS",
      detail: `PVDO: ${ecl.props.pvdo.length} pts, SWOF: ${ecl.props.swof.length} pts`,
      kind: LspSymbolKind.Class,
      range: rootRange,
      selectionRange: rootRange,
    });
  }

  for (const well of ecl.wells.values()) {
    const r = toLspRange(lines, well.range);
    const ctrl = well.productionControl
      ? `Producer (${well.productionControl.controlMode}=${well.productionControl.oilRate})`
      : well.injectionControl
        ? `Injector (${well.injectionControl.fluidType} ${well.injectionControl.controlMode})`
        : "Well";

    children.push({
      name: well.name,
      detail: `${ctrl} @ (${well.i}, ${well.j}) with ${well.completions.length} completions`,
      kind: LspSymbolKind.Field,
      range: r,
      selectionRange: r,
    });
  }

  for (const param of deck.uncertaintyParams) {
    const r = toLspRange(lines, param.range);
    children.push({
      name: param.name,
      detail: `UQ ${param.distribution} [${param.min}, ${param.max}] -> ${param.targetProperty}`,
      kind: LspSymbolKind.Constant,
      range: r,
      selectionRange: r,
    });
  }

  for (const obj of deck.hmObjectives) {
    const r = toLspRange(lines, obj.range);
    children.push({
      name: obj.name,
      detail: `HM ${obj.metric}${obj.wellName ? `(${obj.wellName})` : ""} obs=${obj.observedValue} w=${obj.weight}`,
      kind: LspSymbolKind.Event,
      range: r,
      selectionRange: r,
    });
  }

  for (const fn of deck.userFunctions) {
    const r = toLspRange(lines, fn.range);
    children.push({
      name: fn.name,
      detail: `(${fn.args.join(", ")}) = ${fn.body}`,
      kind: LspSymbolKind.Function,
      range: r,
      selectionRange: r,
    });
  }

  for (const expr of deck.arithmeticBlocks) {
    const r = toLspRange(lines, expr.range);
    children.push({
      name: expr.targetArray,
      detail: `ARITHMETIC: ${expr.targetArray} = ${expr.expression}`,
      kind: LspSymbolKind.Operator,
      range: r,
      selectionRange: r,
    });
  }

  return [
    {
      name: ecl.title || "TNavigatorDeck",
      detail: `tNavigator ${ecl.units} Model (${ecl.wells.size} wells, ${deck.uncertaintyParams.length} UQ params, ${deck.hmObjectives.length} HM objectives)`,
      kind: LspSymbolKind.Package,
      range: rootRange,
      selectionRange: rootRange,
      children,
    },
  ];
}

export function getTNavigatorHover(text: string, position: LspPosition): LspHover | null {
  const deck = parseTNavigator(text);
  const ecl = deck.eclipse;
  const lines = text.split("\n");
  const lineText = lines[position.line] ?? "";

  for (const param of deck.uncertaintyParams) {
    if (lineText.includes(param.name)) {
      const details = [
        `### tNavigator Uncertainty Parameter: **${param.name}**`,
        `- **Target Property:** \`${param.targetProperty}\``,
        `- **Distribution:** ${param.distribution}`,
        `- **Bounds:** [${param.min}, ${param.max}]`,
      ];
      if (param.mean !== undefined) details.push(`- **Mean:** ${param.mean}`);
      if (param.stdDev !== undefined) details.push(`- **StdDev:** ${param.stdDev}`);
      if (param.mode !== undefined) details.push(`- **Mode:** ${param.mode}`);
      return { contents: { kind: "markdown", value: details.join("\n") } };
    }
  }

  for (const obj of deck.hmObjectives) {
    if (lineText.includes(obj.name)) {
      return {
        contents: {
          kind: "markdown",
          value: [
            `### tNavigator History Matching Objective: **${obj.name}**`,
            `- **Metric:** \`${obj.metric}\``,
            obj.wellName ? `- **Well:** \`${obj.wellName}\`` : `- **Scope:** Field`,
            `- **Observed Value:** ${obj.observedValue}`,
            `- **Weight:** ${obj.weight}`,
          ].join("\n"),
        },
      };
    }
  }

  for (const fn of deck.userFunctions) {
    if (lineText.includes(fn.name)) {
      return {
        contents: {
          kind: "markdown",
          value: [
            `### tNavigator User Function: **${fn.name}(${fn.args.join(", ")})**`,
            `\`\`\`\n${fn.body}\n\`\`\``,
          ].join("\n"),
        },
      };
    }
  }

  for (const expr of deck.arithmeticBlocks) {
    if (lineText.includes(expr.targetArray) && lineText.includes("=")) {
      return {
        contents: {
          kind: "markdown",
          value: `### tNavigator ARITHMETIC\n\`${expr.targetArray} = ${expr.expression}\``,
        },
      };
    }
  }

  for (const well of ecl.wells.values()) {
    if (lineText.includes(well.name)) {
      const completionsStr = well.completions
        .map((c) => `Layer K=${c.k1}-${c.k2} (WI=${c.wellIndex > 0 ? c.wellIndex : "auto"}, status=${c.status})`)
        .join("\n- ");
      return {
        contents: {
          kind: "markdown",
          value: [
            `### tNavigator / ECLIPSE Well: **${well.name}**`,
            `- **Group:** \`${well.group}\``,
            `- **Location (I, J):** (${well.i}, ${well.j})`,
            `- **Preferred Phase:** ${well.preferredPhase}`,
            `- **Completions:**`,
            `- ${completionsStr}`,
          ].join("\n"),
        },
      };
    }
  }

  if (
    lineText.toUpperCase().includes("DIMENS") ||
    lineText.toUpperCase().includes("DX") ||
    lineText.toUpperCase().includes("PORO")
  ) {
    return {
      contents: {
        kind: "markdown",
        value: [
          `### tNavigator Reservoir Grid`,
          `- **Dimensions:** ${ecl.dimensions.nx} x ${ecl.dimensions.ny} x ${ecl.dimensions.nz}`,
          `- **Porosity:** ${ecl.grid.poro}`,
          `- **Permeability (X, Y, Z):** ${ecl.grid.permX} mD, ${ecl.grid.permY} mD, ${ecl.grid.permZ} mD`,
        ].join("\n"),
      },
    };
  }

  return null;
}

export interface TNavigatorActionParams {
  options?: TNavigatorUqOptions | undefined;
  modelName?: string | undefined;
}

export async function executeTNavigatorAction(
  action: "lint_tnavigator",
  text: string,
  params?: TNavigatorActionParams,
): Promise<ReturnType<typeof lintTNavigator>>;
export async function executeTNavigatorAction(
  action: "tnavigator_uq_solve",
  text: string,
  params?: TNavigatorActionParams,
): Promise<TNavigatorUqResult>;
export async function executeTNavigatorAction(
  action: "tnavigator_to_dae",
  text: string,
  params?: TNavigatorActionParams,
): Promise<{ modelName: string; variableCount: number; equationCount: number }>;
export async function executeTNavigatorAction(
  action: "tnavigator_to_modelica",
  text: string,
  params?: TNavigatorActionParams,
): Promise<string>;
export async function executeTNavigatorAction(
  action: string,
  text: string,
  params?: TNavigatorActionParams,
): Promise<unknown>;
export async function executeTNavigatorAction(
  action: string,
  text: string,
  params?: TNavigatorActionParams,
): Promise<unknown> {
  const deck = parseTNavigator(text);

  switch (action) {
    case "lint_tnavigator":
      return lintTNavigator(deck);

    case "tnavigator_uq_solve":
      return runTNavigatorUncertaintyEnsemble(deck, params?.options);

    case "tnavigator_to_dae": {
      const dae = lowerTNavigatorToDae(deck);
      return {
        modelName: deck.eclipse.title || "TNavigatorReservoir",
        variableCount: dae.variables().length,
        equationCount: dae.equations().length,
      };
    }

    case "tnavigator_to_modelica":
      return tnavigatorToModelica(deck, params?.modelName);

    default:
      throw new Error(`Unknown tNavigator action: ${action}`);
  }
}
