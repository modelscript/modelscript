// SPDX-License-Identifier: AGPL-3.0-or-later

import { collectWasmSyntaxErrors } from "@modelscript/dsl";
import { lowerGpromsToDae } from "./dae/gproms-to-dae.js";
import { lintGproms } from "./lints/index.js";
import { parseGproms } from "./parser/gproms-parser.js";
import { getGpromsWasmParser } from "./parser/wasm-loader.js";
import { gpromsToModelica } from "./projections/gproms-to-modelica.js";
import { solveGpromsProcess, type GpromsSolverOptions } from "./solvers/gproms-solver.js";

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

export interface LspCompletionItem {
  label: string;
  kind: number;
  detail: string;
  insertText: string;
}

interface ErrNode {
  hasError?: boolean;
  isError?: boolean;
  text?: string;
  startPosition?: { row?: number; column?: number };
  endPosition?: { row?: number; column?: number };
  children?: unknown[];
}

function collectAllWasmErrors(rootNode: unknown) {
  const errs = collectWasmSyntaxErrors(rootNode);
  if (errs.length > 0 || !rootNode || typeof rootNode !== "object") return errs;
  const root = rootNode as ErrNode;
  if (!root.hasError) return errs;
  let target: ErrNode = root;
  let cur: ErrNode | undefined = root;
  while (cur && Array.isArray(cur.children)) {
    const next: ErrNode | undefined = cur.children.find((c): c is ErrNode =>
      Boolean(c && typeof c === "object" && ((c as ErrNode).isError || (c as ErrNode).hasError)),
    );
    if (!next) break;
    target = next;
    cur = next;
  }
  const sp = target.startPosition ?? { row: 0, column: 0 };
  const ep = target.endPosition ?? sp;
  const snippet = (target.text ?? "").trim().replace(/\s+/g, " ").slice(0, 32);
  return [
    {
      message: snippet ? `Unexpected or unclosed syntax near '${snippet}'.` : "Syntax error in input.",
      startLine: (sp.row ?? 0) + 1,
      startColumn: (sp.column ?? 0) + 1,
      endLine: (ep.row ?? sp.row ?? 0) + 1,
      endColumn: Math.max((sp.column ?? 0) + 2, (ep.column ?? 0) + 1),
      startOffset: 0,
      endOffset: 0,
    },
  ];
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

function gpromsRangeToLspRange(
  lines: string[],
  range?: { startLine: number; startColumn: number; endLine: number; endColumn: number },
  fallbackLine = 0,
): LspRange {
  const startLine = range ? Math.max(0, range.startLine - 1) : Math.max(0, fallbackLine);
  const startSpan = trimmedLineSpan(lines, startLine);
  const startChar = range && range.startColumn > 1 ? Math.max(0, range.startColumn - 1) : startSpan.startChar;
  const endLine = range ? Math.max(startLine, range.endLine - 1) : startSpan.line;
  const endSpan = trimmedLineSpan(lines, endLine);
  const rawEndChar = range ? Math.max(0, range.endColumn - 1) : endSpan.endChar;
  const endChar = endLine === startLine ? Math.max(startChar + 1, rawEndChar) : rawEndChar;
  return {
    start: { line: startLine, character: startChar },
    end: { line: endLine, character: endChar },
  };
}

export function validateGproms(text: string): LspDiagnostic[] {
  const lines = text.split(/\r?\n/);
  try {
    const cstTree = getGpromsWasmParser().parse(text);
    const syntaxDiags: LspDiagnostic[] = collectAllWasmErrors(cstTree?.rootNode).map((err) => ({
      range: {
        start: { line: Math.max(0, err.startLine - 1), character: Math.max(0, err.startColumn - 1) },
        end: { line: Math.max(0, err.endLine - 1), character: Math.max(0, err.endColumn - 1) },
      },
      severity: 1,
      code: "M9450",
      rule: "syntax-error",
      source: "gproms-parser",
      message: err.message,
    }));

    const doc = parseGproms(text, undefined, cstTree);
    const diags = lintGproms(doc);

    const lintDiags: LspDiagnostic[] = diags.map((d) => {
      let sev: 1 | 2 | 3 = 1;
      if (d.severity === "warning") sev = 2;
      if (d.severity === "info") sev = 3;

      return {
        range: gpromsRangeToLspRange(lines, d.range, 0),
        severity: sev,
        code: `M${d.code}`,
        source: "gproms-linter",
        message: d.message,
        ...(d.rule !== undefined ? { rule: d.rule } : {}),
        ...(d.tags !== undefined && d.tags.length > 0 ? { tags: d.tags } : {}),
        ...(d.relatedInformation !== undefined && d.relatedInformation.length > 0
          ? { relatedInformation: d.relatedInformation }
          : {}),
      };
    });

    return [...syntaxDiags, ...lintDiags];
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const firstSpan = trimmedLineSpan(lines, 0);
    return [
      {
        range: {
          start: { line: firstSpan.line, character: firstSpan.startChar },
          end: { line: firstSpan.line, character: firstSpan.endChar },
        },
        severity: 1,
        code: "M9450",
        rule: "syntax-error",
        source: "gproms-parser",
        message: `gPROMS parse error: ${errMsg}`,
      },
    ];
  }
}

export function getGpromsDocumentSymbols(text: string): LspDocumentSymbol[] {
  const doc = parseGproms(text);
  const symbols: LspDocumentSymbol[] = [];

  const lines = text.split(/\r?\n/);

  for (const vt of doc.variableTypes.values()) {
    const r = gpromsRangeToLspRange(lines, vt.range, 0);
    symbols.push({
      name: vt.name,
      detail: `TYPE [${vt.lowerBound} : ${vt.upperBound}] (${vt.unit ?? "dimensionless"})`,
      kind: LspSymbolKind.TypeParameter,
      range: r,
      selectionRange: r,
    });
  }

  for (const model of doc.models.values()) {
    const mStart = model.range ? Math.max(0, model.range.startLine - 1) : 0;
    const mRange = gpromsRangeToLspRange(lines, model.range, mStart);

    const children: LspDocumentSymbol[] = [];
    for (const p of model.parameters.values()) {
      const r = gpromsRangeToLspRange(lines, p.range, mStart);
      children.push({
        name: p.name,
        detail: `PARAMETER (${p.dataType})`,
        kind: LspSymbolKind.Constant,
        range: r,
        selectionRange: r,
      });
    }

    for (const v of model.variables.values()) {
      const r = gpromsRangeToLspRange(lines, v.range, mStart);
      const domSuffix = v.domains.length > 0 ? `(${v.domains.join(", ")})` : "";
      children.push({
        name: v.name,
        detail: `VARIABLE${domSuffix} : ${v.typeName}`,
        kind: LspSymbolKind.Variable,
        range: r,
        selectionRange: r,
      });
    }

    symbols.push({
      name: model.name,
      detail: `MODEL (${model.variables.size} variables, ${model.equations.length} equations)`,
      kind: LspSymbolKind.Class,
      range: mRange,
      selectionRange: mRange,
      children,
    });
  }

  for (const proc of doc.processes.values()) {
    const pRange = gpromsRangeToLspRange(lines, proc.range, 0);
    symbols.push({
      name: proc.name,
      detail: `PROCESS (${proc.units.size} units)`,
      kind: LspSymbolKind.Module,
      range: pRange,
      selectionRange: pRange,
    });
  }

  return symbols;
}

export function getGpromsHover(text: string, position: LspPosition): LspHover | null {
  const doc = parseGproms(text);
  const lines = text.split("\n");
  const lineText = lines[position.line] ?? "";

  for (const vt of doc.variableTypes.values()) {
    if (lineText.includes(vt.name)) {
      return {
        contents: {
          kind: "markdown",
          value: [
            `### gPROMS Variable Type: **${vt.name}**`,
            `- **Default:** \`${vt.defaultValue}\``,
            `- **Bounds:** \`[${vt.lowerBound}, ${vt.upperBound}]\``,
            `- **Unit:** \`${vt.unit ?? "dimensionless"}\``,
          ].join("\n"),
        },
      };
    }
  }

  for (const model of doc.models.values()) {
    for (const v of model.variables.values()) {
      if (lineText.includes(v.name)) {
        const domStr = v.domains.length > 0 ? `DISTRIBUTION(${v.domains.join(", ")})` : "Lumped";
        return {
          contents: {
            kind: "markdown",
            value: [
              `### gPROMS Variable: **${v.name}** (in \`${model.name}\`)`,
              `- **Type:** \`${v.typeName}\``,
              `- **Distribution:** \`${domStr}\``,
            ].join("\n"),
          },
        };
      }
    }
  }

  return null;
}

export const provideGpromsHover = getGpromsHover;

export function provideGpromsCompletions(): LspCompletionItem[] {
  return [
    {
      label: "DECLARE TYPE",
      kind: 14,
      detail: "gPROMS physical variable type declaration block",
      insertText: 'DECLARE\n  TYPE\n    Concentration = 1.0 : 0.0 : 100.0 UNIT = "mol/L"\n  END\nEND',
    },
    {
      label: "MODEL",
      kind: 7,
      detail: "gPROMS equation-oriented model definition",
      insertText: "MODEL ReactorModel\n  PARAMETER\n  VARIABLE\n  EQUATION\nEND",
    },
    {
      label: "DISTRIBUTION_DOMAIN",
      kind: 14,
      detail: "Spatial discretization domain for PDEs",
      insertText: "DISTRIBUTION_DOMAIN\n  Axial AS [ 0.0 : 1.0 ] N = 10",
    },
    {
      label: "PARTIAL",
      kind: 3,
      detail: "Spatial partial derivative operator PARTIAL(u, domain)",
      insertText: "PARTIAL(C, Axial)",
    },
    {
      label: "PROCESS",
      kind: 9,
      detail: "gPROMS simulation process specification",
      insertText: "PROCESS Simulation\n  UNIT\n  SET\n  ASSIGN\n  INITIAL\nEND",
    },
  ];
}

export interface GpromsActionParams {
  options?: GpromsSolverOptions | undefined;
  modelName?: string | undefined;
}

export type GpromsActionResult =
  | ReturnType<typeof lintGproms>
  | ReturnType<typeof solveGpromsProcess>
  | { modelName: string; variableCount: number; equationCount: number }
  | string;

export async function executeGpromsAction(
  action: "lint_gproms",
  text: string,
  params?: GpromsActionParams,
): Promise<ReturnType<typeof lintGproms>>;
export async function executeGpromsAction(
  action: "gproms_simulate",
  text: string,
  params?: GpromsActionParams,
): Promise<ReturnType<typeof solveGpromsProcess>>;
export async function executeGpromsAction(
  action: "gproms_to_dae",
  text: string,
  params?: GpromsActionParams,
): Promise<{ modelName: string; variableCount: number; equationCount: number }>;
export async function executeGpromsAction(
  action: "gproms_to_modelica",
  text: string,
  params?: GpromsActionParams,
): Promise<string>;
export async function executeGpromsAction(
  action: string,
  text: string,
  params?: GpromsActionParams,
): Promise<GpromsActionResult>;
export async function executeGpromsAction(
  action: string,
  text: string,
  params?: GpromsActionParams,
): Promise<GpromsActionResult> {
  const doc = parseGproms(text);

  switch (action) {
    case "lint_gproms":
      return lintGproms(doc);

    case "gproms_simulate":
      return solveGpromsProcess(doc, params?.options);

    case "gproms_to_dae": {
      const dae = lowerGpromsToDae(doc, { modelName: params?.modelName });
      const firstModel = doc.models.values().next().value;
      return {
        modelName: params?.modelName ?? firstModel?.name ?? "GpromsModel",
        variableCount: dae.variables().length,
        equationCount: dae.equations().length,
      };
    }

    case "gproms_to_modelica":
      return gpromsToModelica(doc, params?.modelName);

    default:
      throw new Error(`Unknown gPROMS action: ${action}`);
  }
}
