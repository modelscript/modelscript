// SPDX-License-Identifier: AGPL-3.0-or-later

import { collectWasmSyntaxErrors } from "@modelscript/dsl";
import { lowerNmtranToDae } from "./dae/nmtran-to-dae.js";
import { lintNmtran } from "./lints/index.js";
import { parseNmtran } from "./parser/nmtran-parser.js";
import { getNmtranWasmParser } from "./parser/wasm-loader.js";
import { nmtranToModelica } from "./projections/nmtran-to-modelica.js";
import { solveNmtranPkPd, type PkPdSolverOptions } from "./solvers/pkpd-solver.js";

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

export type LspDiagnosticTag = "unnecessary" | "deprecated";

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
  rule?: string | undefined;
  source: string;
  message: string;
  tags?: LspDiagnosticTag[] | undefined;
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
  detail?: string | undefined;
  documentation?: string | undefined;
  insertText?: string | undefined;
}

function getTrimmedLineBounds(lines: readonly string[], lineIdx: number): { start: number; end: number } {
  const raw = lines[lineIdx] ?? "";
  const trimmedEnd = raw.trimEnd().length;
  if (trimmedEnd === 0) return { start: 0, end: 1 };
  const firstNonWs = raw.search(/\S/);
  const start = firstNonWs >= 0 ? firstNonWs : 0;
  return { start, end: Math.max(start + 1, trimmedEnd) };
}

function getFirstNonEmptyLineRange(lines: readonly string[]): LspRange {
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? "";
    if (raw.trim().length > 0) {
      const bounds = getTrimmedLineBounds(lines, i);
      return {
        start: { line: i, character: bounds.start },
        end: { line: i, character: bounds.end },
      };
    }
  }
  return { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } };
}

export function validateNmtran(text: string): LspDiagnostic[] {
  const lines = text.split(/\r?\n/);
  try {
    const doc = parseNmtran(text);
    const syntaxSpans = doc.syntaxErrors ?? collectWasmSyntaxErrors(getNmtranWasmParser().parse(text)?.rootNode);
    const syntaxDiags: LspDiagnostic[] = syntaxSpans.map((sp) => {
      const startLine = Math.max(0, sp.startLine - 1);
      const endLine = Math.max(startLine, sp.endLine - 1);
      const startChar = Math.max(0, sp.startColumn - 1);
      const endSpan = getTrimmedLineBounds(lines, endLine);
      const rawEnd = Math.max(0, sp.endColumn - 1);
      const endChar =
        endLine === startLine ? Math.max(startChar + 1, Math.min(rawEnd || endSpan.end, endSpan.end)) : rawEnd;
      return {
        range: {
          start: { line: startLine, character: startChar },
          end: { line: endLine, character: endChar },
        },
        severity: 1,
        code: "M9400",
        rule: "syntax-error",
        source: "nmtran-parser",
        message: sp.message,
      };
    });

    const diags = lintNmtran(doc);

    const semanticDiags: LspDiagnostic[] = diags.map((d) => {
      let range: LspRange;
      if (d.range) {
        const line = Math.max(0, d.range.startLine - 1);
        const endLine = Math.max(line, d.range.endLine - 1);
        const col = Math.max(0, d.range.startColumn - 1);
        const endSpan = getTrimmedLineBounds(lines, endLine);
        const endCol =
          d.range.endColumn > 1 || endLine > line
            ? Math.max(endLine === line ? col + 1 : 0, d.range.endColumn - 1)
            : Math.max(col + 1, endSpan.end);
        range = {
          start: { line, character: col },
          end: { line: endLine, character: endCol },
        };
      } else {
        range = getFirstNonEmptyLineRange(lines);
      }

      let sev: 1 | 2 | 3 = 1;
      if (d.severity === "warning") sev = 2;
      if (d.severity === "info") sev = 3;

      return {
        range,
        severity: sev,
        code: `M${d.code}`,
        ...(d.rule ? { rule: d.rule } : {}),
        source: "nmtran-linter",
        message: d.message,
        ...(d.tags && d.tags.length > 0 ? { tags: d.tags } : {}),
        ...(d.relatedInformation && d.relatedInformation.length > 0
          ? { relatedInformation: d.relatedInformation }
          : {}),
      };
    });

    return [...syntaxDiags, ...semanticDiags];
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    return [
      {
        range: getFirstNonEmptyLineRange(lines),
        severity: 1,
        code: "M9400",
        rule: "parse-error",
        source: "nmtran-parser",
        message: `NMTRAN parse error: ${errMsg}`,
      },
    ];
  }
}

export function getNmtranDocumentSymbols(text: string): LspDocumentSymbol[] {
  const doc = parseNmtran(text);
  const cs = doc.controlStream;
  const symbols: LspDocumentSymbol[] = [];
  const lines = text.split(/\r?\n/);
  const lastLineIdx = Math.max(0, lines.length - 1);
  const lastLineEnd = (lines[lastLineIdx] ?? "").trimEnd().length;

  const rootRange: LspRange = {
    start: { line: 0, character: 0 },
    end: { line: lastLineIdx, character: lastLineEnd },
  };

  const rangeFromAst = (r?: {
    startLine: number;
    startColumn: number;
    endLine: number;
    endColumn: number;
  }): LspRange => {
    if (!r) return getFirstNonEmptyLineRange(lines);
    const startLine = Math.max(0, r.startLine - 1);
    const endLine = Math.max(startLine, r.endLine - 1);
    const startBounds = getTrimmedLineBounds(lines, startLine);
    const endBounds = getTrimmedLineBounds(lines, endLine);
    const startChar = r.startColumn > 1 ? Math.max(0, r.startColumn - 1) : startBounds.start;
    const endChar =
      r.endColumn > 1 || endLine > startLine
        ? Math.max(endLine === startLine ? startChar + 1 : 0, r.endColumn - 1)
        : endBounds.end;
    return {
      start: { line: startLine, character: startChar },
      end: { line: endLine, character: endChar },
    };
  };

  const children: LspDocumentSymbol[] = [];

  for (const c of cs.compartments) {
    const r = rangeFromAst(c.range);
    children.push({
      name: c.name,
      detail: `Compartment ${c.index}${c.defDose ? " (DEFDOSE)" : ""}${c.defObs ? " (DEFOBS)" : ""}`,
      kind: LspSymbolKind.Struct,
      range: r,
      selectionRange: r,
    });
  }

  for (const st of cs.pkStatements) {
    const r = rangeFromAst(st.range);
    children.push({
      name: st.lhs,
      detail: st.rhs,
      kind: LspSymbolKind.Variable,
      range: r,
      selectionRange: r,
    });
  }

  for (const th of cs.thetas) {
    const r = rangeFromAst(th.range);
    children.push({
      name: `THETA(${th.index})`,
      detail: `init=${th.init}${th.name ? ` (${th.name})` : ""}`,
      kind: LspSymbolKind.Constant,
      range: r,
      selectionRange: r,
    });
  }

  symbols.push({
    name: cs.problem || "NmtranControlStream",
    detail: `NMTRAN (${cs.subroutines.advan || "CUSTOM"} / ${cs.subroutines.trans}, ${cs.thetas.length} THETAs)`,
    kind: LspSymbolKind.Package,
    range: rootRange,
    selectionRange: getFirstNonEmptyLineRange(lines),
    children,
  });

  return symbols;
}

export function getNmtranHover(text: string, position: LspPosition): LspHover | null {
  const doc = parseNmtran(text);
  const cs = doc.controlStream;
  const lines = text.split("\n");
  const lineText = (lines[position.line] ?? "").toUpperCase();

  // Check THETA(i) hover
  for (const th of cs.thetas) {
    if (lineText.includes(`THETA(${th.index})`) || (th.range && th.range.startLine - 1 === position.line)) {
      const boundsStr =
        th.lower !== undefined || th.upper !== undefined
          ? `[${th.lower ?? "-INF"}, ${th.upper ?? "+INF"}]`
          : "Unbounded";
      return {
        contents: {
          kind: "markdown",
          value: [
            `### NMTRAN Fixed Effect: **THETA(${th.index})** ${th.name ? `(${th.name})` : ""}`,
            `- **Initial Estimate:** \`${th.init}\``,
            `- **Bounds:** \`${boundsStr}\``,
            `- **Fixed:** \`${th.fixed}\``,
            th.units ? `- **Units:** \`${th.units}\`` : "",
          ]
            .filter(Boolean)
            .join("\n"),
        },
      };
    }
  }

  // Check ETA(i) hover
  for (const om of cs.omegas) {
    if (lineText.includes(`ETA(${om.index})`) || (om.range && om.range.startLine - 1 === position.line)) {
      return {
        contents: {
          kind: "markdown",
          value: [
            `### NMTRAN Random Effect: **ETA(${om.index})** ${om.name ? `(${om.name})` : ""}`,
            `- **Variance ($\\omega^2$):** \`${om.variance}\``,
            `- **Fixed:** \`${om.fixed}\``,
          ].join("\n"),
        },
      };
    }
  }

  // Check PK parameter hover
  for (const st of cs.pkStatements) {
    if (lineText.includes(st.lhs.toUpperCase())) {
      return {
        contents: {
          kind: "markdown",
          value: [
            `### NMTRAN PK Parameter: **${st.lhs}**`,
            `- **Definition:** \`${st.lhs} = ${st.rhs}\``,
            st.thetaRefs.length > 0
              ? `- **Referenced THETAs:** ${st.thetaRefs.map((i) => `\`THETA(${i})\``).join(", ")}`
              : "",
            st.etaRefs.length > 0 ? `- **Referenced ETAs:** ${st.etaRefs.map((i) => `\`ETA(${i})\``).join(", ")}` : "",
          ]
            .filter(Boolean)
            .join("\n"),
        },
      };
    }
  }

  return null;
}

export function provideNmtranCompletions(_text: string, _position?: LspPosition): LspCompletionItem[] {
  return [
    {
      label: "$PROBLEM",
      kind: 14,
      detail: "NMTRAN Problem Record",
      documentation: "Defines the title and identification of the NONMEM analysis.",
      insertText: "$PROBLEM ",
    },
    {
      label: "$SUBROUTINES",
      kind: 14,
      detail: "PREDPP Subroutine Specification",
      documentation: "Specifies the PREDPP ADVAN model and TRANS parameterization.",
      insertText: "$SUBROUTINES ADVAN2 TRANS2",
    },
    {
      label: "$MODEL",
      kind: 14,
      detail: "Compartment Topology Record",
      documentation: "Defines compartments for general linear/nonlinear ADVAN models.",
      insertText: "$MODEL NCOMPARTMENTS=2 COMP=(DEPOT DEFDOSE) COMP=(CENTRAL DEFOBS)",
    },
    {
      label: "$PK",
      kind: 14,
      detail: "Pharmacokinetic Parameter Block",
      documentation: "Defines typical values, covariate relationships, and inter-individual variability.",
      insertText: "$PK\n  CL = THETA(1) * EXP(ETA(1))\n  V  = THETA(2) * EXP(ETA(2))",
    },
    {
      label: "$DES",
      kind: 14,
      detail: "Differential Equation System Block",
      documentation: "Defines DADT(i) differential equations for ADVAN6/8/9/13.",
      insertText: "$DES\n  DADT(1) = -KA * A(1)",
    },
    {
      label: "$ERROR",
      kind: 14,
      detail: "Residual Error Model Block",
      documentation: "Defines the dependent prediction Y from central prediction F and EPS(n).",
      insertText: "$ERROR\n  IPRED = F\n  Y = IPRED * (1 + EPS(1))",
    },
    {
      label: "$THETA",
      kind: 14,
      detail: "Fixed-Effect Parameter Bounds",
      documentation: "Specifies (lower, init, upper) bounds for fixed-effect parameters.",
      insertText: "$THETA (0, 5.0, 50.0)",
    },
    {
      label: "$OMEGA",
      kind: 14,
      detail: "Inter-Individual Variance Matrix",
      documentation: "Specifies variance/covariance initial estimates for ETA(n).",
      insertText: "$OMEGA 0.04",
    },
    {
      label: "$SIGMA",
      kind: 14,
      detail: "Residual Error Variance Matrix",
      documentation: "Specifies variance initial estimates for EPS(n).",
      insertText: "$SIGMA 0.01",
    },
    {
      label: "$ESTIMATION",
      kind: 14,
      detail: "Parameter Estimation Method Record",
      documentation: "Configures FOCE/SAEM/IMP estimation options.",
      insertText: "$ESTIMATION METHOD=1 INTERACTION MAXEVAL=9999",
    },
  ];
}

export interface NmtranActionParams {
  options?: PkPdSolverOptions | undefined;
  modelName?: string | undefined;
}

export type NmtranActionResult =
  | ReturnType<typeof lintNmtran>
  | ReturnType<typeof solveNmtranPkPd>
  | { modelName: string; variableCount: number; equationCount: number }
  | string;

export async function executeNmtranAction(
  action: "lint_nmtran",
  text: string,
  params?: NmtranActionParams,
): Promise<ReturnType<typeof lintNmtran>>;
export async function executeNmtranAction(
  action: "nmtran_simulate",
  text: string,
  params?: NmtranActionParams,
): Promise<ReturnType<typeof solveNmtranPkPd>>;
export async function executeNmtranAction(
  action: "nmtran_to_dae",
  text: string,
  params?: NmtranActionParams,
): Promise<{ modelName: string; variableCount: number; equationCount: number }>;
export async function executeNmtranAction(
  action: "nmtran_to_modelica",
  text: string,
  params?: NmtranActionParams,
): Promise<string>;
export async function executeNmtranAction(
  action: string,
  text: string,
  params?: NmtranActionParams,
): Promise<NmtranActionResult>;
export async function executeNmtranAction(
  action: string,
  text: string,
  params?: NmtranActionParams,
): Promise<NmtranActionResult> {
  const doc = parseNmtran(text);

  switch (action) {
    case "lint_nmtran":
      return lintNmtran(doc);

    case "nmtran_simulate":
      return solveNmtranPkPd(doc, params?.options);

    case "nmtran_to_dae": {
      const dae = lowerNmtranToDae(doc);
      return {
        modelName: doc.controlStream.problem || "NmtranPkPdModel",
        variableCount: dae.variables().length,
        equationCount: dae.equations().length,
      };
    }

    case "nmtran_to_modelica":
      return nmtranToModelica(doc, params?.modelName);

    default:
      throw new Error(`Unknown NMTRAN action: ${action}`);
  }
}
