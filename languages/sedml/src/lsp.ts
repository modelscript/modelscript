// SPDX-License-Identifier: AGPL-3.0-or-later

import { lowerSedmlToDae } from "./dae/sedml-to-dae.js";
import type { SedmlDiagnosticTag, SedmlRelatedLocation } from "./errors.js";
import { lintSedml } from "./lints/index.js";
import { parseSedml } from "./parser/sedml-parser.js";
import { sedmlToModelica } from "./projections/sedml-to-modelica.js";
import { executeSedmlExperiment, type SedmlRunnerOptions } from "./solvers/sedml-runner.js";
import type { SedmlRange } from "./types.js";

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
  severity: 1 | 2 | 3 | 4; // 1 = Error, 2 = Warning, 3 = Info, 4 = Hint
  code: number | string;
  rule?: string | undefined;
  source: string;
  message: string;
  tags?: SedmlDiagnosticTag[] | undefined;
  relatedInformation?: SedmlRelatedLocation[] | undefined;
}

export interface LspHover {
  contents: {
    kind: "markdown";
    value: string;
  };
}

function firstNonEmptySedmlRange(lines: string[]): LspRange {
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

function toSedmlLspRange(lines: string[], range?: SedmlRange): LspRange {
  if (!range) return firstNonEmptySedmlRange(lines);
  const startLine = Math.max(0, range.startLine - 1);
  const startCol = Math.max(0, range.startColumn - 1);
  const endLine = Math.max(startLine, range.endLine - 1);
  let endCol = Math.max(0, range.endColumn - 1);
  if (endLine === startLine && endCol <= startCol) {
    const lineLen = (lines[startLine] ?? "").trimEnd().length;
    endCol = Math.max(startCol + 1, lineLen);
  }
  return {
    start: { line: startLine, character: startCol },
    end: { line: endLine, character: endCol },
  };
}

export function validateSedml(text: string, cstTree?: { rootNode?: unknown } | null): LspDiagnostic[] {
  const lines = text.split(/\r?\n/);
  try {
    const doc = parseSedml(text, undefined, cstTree);
    const diags = lintSedml(doc);

    return diags.map((d) => {
      let sev: 1 | 2 | 3 = 1;
      if (d.severity === "warning") sev = 2;
      if (d.severity === "info") sev = 3;

      return {
        range: toSedmlLspRange(lines, d.range),
        severity: sev,
        code: `M${d.code}`,
        rule: d.rule,
        source: "sedml-linter",
        message: d.message,
        ...(d.tags ? { tags: d.tags } : {}),
        ...(d.relatedInformation ? { relatedInformation: d.relatedInformation } : {}),
      };
    });
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    return [
      {
        range: firstNonEmptySedmlRange(lines),
        severity: 1,
        code: "M9150",
        rule: "parse-error",
        source: "sedml-parser",
        message: `SED-ML parse error: ${errMsg}`,
      },
    ];
  }
}

export function getSedmlDocumentSymbols(text: string): LspDocumentSymbol[] {
  const doc = parseSedml(text);
  const lines = text.split(/\r?\n/);
  const symbols: LspDocumentSymbol[] = [];

  const rootRange: LspRange = {
    start: { line: 0, character: 0 },
    end: { line: lines.length, character: 0 },
  };

  const children: LspDocumentSymbol[] = [];

  // Simulations
  for (const sim of doc.simulations) {
    const r = toSedmlLspRange(lines, sim.range);
    const kisao = sim.algorithm?.kisaoID ?? "no-kisao";
    children.push({
      name: sim.id,
      detail: `${sim.type} (${kisao})`,
      kind: LspSymbolKind.Event,
      range: r,
      selectionRange: r,
    });
  }

  // Models
  for (const m of doc.models) {
    const r = toSedmlLspRange(lines, m.range);
    children.push({
      name: m.id,
      detail: `Model (${m.source}) [${m.changes.length} changes]`,
      kind: LspSymbolKind.Struct,
      range: r,
      selectionRange: r,
    });
  }

  // Tasks
  for (const t of doc.tasks) {
    const r = toSedmlLspRange(lines, t.range);
    children.push({
      name: t.id,
      detail:
        t.type === "task"
          ? `${t.modelReference ?? ""} -> ${t.simulationReference ?? ""}`
          : `RepeatedTask (${t.subTasks?.length ?? 0} subTasks)`,
      kind: LspSymbolKind.Function,
      range: r,
      selectionRange: r,
    });
  }

  // DataGenerators
  for (const dg of doc.dataGenerators) {
    const r = toSedmlLspRange(lines, dg.range);
    children.push({
      name: dg.id,
      detail: `DataGenerator (${dg.math})`,
      kind: LspSymbolKind.Variable,
      range: r,
      selectionRange: r,
    });
  }

  // Outputs
  for (const out of doc.outputs) {
    const r = toSedmlLspRange(lines, out.range);
    children.push({
      name: out.id,
      detail: `${out.type} (${out.curves.length} curves, ${out.dataSets.length} dataSets)`,
      kind: LspSymbolKind.Interface,
      range: r,
      selectionRange: r,
    });
  }

  symbols.push({
    name: "SedmlExperiment",
    detail: `SED-ML L${doc.level}V${doc.version} (${doc.simulations.length} simulations, ${doc.tasks.length} tasks, ${doc.outputs.length} outputs)`,
    kind: LspSymbolKind.Package,
    range: rootRange,
    selectionRange: rootRange,
    children,
  });

  return symbols;
}

export function getSedmlHover(text: string, position: LspPosition): LspHover | null {
  const doc = parseSedml(text);
  const lines = text.split("\n");
  const lineText = lines[position.line] ?? "";

  // Check Simulation match
  for (const sim of doc.simulations) {
    if (lineText.includes(`id="${sim.id}"`) || lineText.includes(`simulationReference="${sim.id}"`)) {
      return {
        contents: {
          kind: "markdown",
          value: [
            `### SED-ML Simulation: **${sim.id}** ${sim.name ? `(${sim.name})` : ""}`,
            `- **Type:** \`${sim.type}\``,
            `- **Algorithm KiSAO:** \`${sim.algorithm?.kisaoID ?? "unspecified"}\``,
            sim.type === "uniformTimeCourse"
              ? `- **Time Bounds:** \`[${sim.initialTime ?? 0}, ${sim.outputStartTime ?? 0} .. ${sim.outputEndTime ?? 10}]\` (${sim.numberOfSteps ?? 100} steps)`
              : "",
          ]
            .filter(Boolean)
            .join("\n"),
        },
      };
    }
  }

  // Check Model match
  for (const m of doc.models) {
    if (lineText.includes(`id="${m.id}"`) || lineText.includes(`modelReference="${m.id}"`)) {
      return {
        contents: {
          kind: "markdown",
          value: [
            `### SED-ML Model: **${m.id}** ${m.name ? `(${m.name})` : ""}`,
            `- **Language:** \`${m.language}\``,
            `- **Source:** \`${m.source}\``,
            `- **Pre-processing Changes:** ${m.changes.length}`,
          ].join("\n"),
        },
      };
    }
  }

  // Check Task match
  for (const t of doc.tasks) {
    if (lineText.includes(`id="${t.id}"`) || lineText.includes(`taskReference="${t.id}"`)) {
      return {
        contents: {
          kind: "markdown",
          value: [
            `### SED-ML Task: **${t.id}** ${t.name ? `(${t.name})` : ""}`,
            `- **Type:** \`${t.type}\``,
            t.modelReference ? `- **Model Reference:** \`${t.modelReference}\`` : "",
            t.simulationReference ? `- **Simulation Reference:** \`${t.simulationReference}\`` : "",
          ]
            .filter(Boolean)
            .join("\n"),
        },
      };
    }
  }

  // Check DataGenerator match
  for (const dg of doc.dataGenerators) {
    if (
      lineText.includes(`id="${dg.id}"`) ||
      lineText.includes(`xDataReference="${dg.id}"`) ||
      lineText.includes(`yDataReference="${dg.id}"`) ||
      lineText.includes(`dataReference="${dg.id}"`)
    ) {
      return {
        contents: {
          kind: "markdown",
          value: [
            `### SED-ML DataGenerator: **${dg.id}** ${dg.name ? `(${dg.name})` : ""}`,
            `- **Math:** \`${dg.math}\``,
            `- **Variables:** ${dg.variables.map((v) => v.id).join(", ") || "none"}`,
          ].join("\n"),
        },
      };
    }
  }

  return null;
}

export interface SedmlActionParams {
  options?: SedmlRunnerOptions | undefined;
  modelName?: string | undefined;
}

export type SedmlActionResult =
  | ReturnType<typeof lintSedml>
  | ReturnType<typeof executeSedmlExperiment>
  | { modelName: string; variableCount: number; equationCount: number }
  | string;

export async function executeSedmlAction(
  action: "lint_sedml",
  text: string,
  params?: SedmlActionParams,
): Promise<ReturnType<typeof lintSedml>>;
export async function executeSedmlAction(
  action: "sedml_simulate",
  text: string,
  params?: SedmlActionParams,
): Promise<ReturnType<typeof executeSedmlExperiment>>;
export async function executeSedmlAction(
  action: "sedml_to_dae",
  text: string,
  params?: SedmlActionParams,
): Promise<{ modelName: string; variableCount: number; equationCount: number }>;
export async function executeSedmlAction(
  action: "sedml_to_modelica",
  text: string,
  params?: SedmlActionParams,
): Promise<string>;
export async function executeSedmlAction(
  action: string,
  text: string,
  params?: SedmlActionParams,
): Promise<SedmlActionResult>;
export async function executeSedmlAction(
  action: string,
  text: string,
  params?: SedmlActionParams,
): Promise<SedmlActionResult> {
  const doc = parseSedml(text);

  switch (action) {
    case "lint_sedml":
      return lintSedml(doc);

    case "sedml_simulate":
    case "sedml_execute":
      return executeSedmlExperiment(doc, params?.options);

    case "sedml_to_dae": {
      const dae = lowerSedmlToDae(doc);
      return {
        modelName: doc.models[0]?.id || "SedmlExperiment",
        variableCount: dae.variables().length,
        equationCount: dae.equations().length,
      };
    }

    case "sedml_to_modelica":
      return sedmlToModelica(doc, params?.modelName);

    default:
      throw new Error(`Unknown SED-ML action: ${action}`);
  }
}
