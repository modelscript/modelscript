// SPDX-License-Identifier: AGPL-3.0-or-later

import { collectWasmSyntaxErrors } from "@modelscript/dsl";
import { lowerPhreeqcToDae } from "./dae/phreeqc-to-dae.js";
import { lintPhreeqc } from "./lints/index.js";
import { getPhreeqcWasmParser, parsePhreeqc } from "./parser/phreeqc-parser.js";
import { phreeqcToModelica } from "./projections/phreeqc-to-modelica.js";
import {
  KNOWN_MASTER_SPECIES,
  STANDARD_MINERAL_PHASES,
  solvePhreeqcSpeciation,
  type SpeciationSolverOptions,
} from "./solvers/speciation-solver.js";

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
  severity: 1 | 2 | 3 | 4;
  code: number | string;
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
    kind: "markdown";
    value: string;
  };
}

function trimmedLineRange(lines: string[], lineIdx: number): LspRange {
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

function phreeqcSpanToLspRange(
  range: { startLine: number; startColumn: number; endLine: number; endColumn: number } | undefined,
  lines: string[],
): LspRange {
  if (!range) {
    const firstNonEmpty = lines.findIndex((l) => l.trim().length > 0);
    return trimmedLineRange(lines, firstNonEmpty >= 0 ? firstNonEmpty : 0);
  }
  const startLine = Math.max(0, range.startLine - 1);
  const startCol = Math.max(0, range.startColumn - 1);
  const endLine = Math.max(startLine, range.endLine - 1);
  const endLineLen = (lines[endLine] ?? "").trimEnd().length;
  const rawEndCol = range.endColumn > 1 ? range.endColumn - 1 : endLineLen;
  const endCol = endLine === startLine ? Math.max(startCol + 1, rawEndCol) : Math.max(0, rawEndCol);
  return {
    start: { line: startLine, character: startCol },
    end: { line: endLine, character: endCol },
  };
}

export function validatePhreeqc(text: string): LspDiagnostic[] {
  const lines = text.split(/\r?\n/);
  try {
    const cstTree = getPhreeqcWasmParser().parse(text);
    const syntaxDiags: LspDiagnostic[] = collectWasmSyntaxErrors(cstTree?.rootNode).map((err) => ({
      range: {
        start: { line: Math.max(0, err.startLine - 1), character: Math.max(0, err.startColumn - 1) },
        end: { line: Math.max(0, err.endLine - 1), character: Math.max(0, err.endColumn - 1) },
      },
      severity: 1,
      code: "M9550",
      rule: "parse-error",
      source: "phreeqc-parser",
      message: err.message,
    }));
    if (syntaxDiags.length === 0 && cstTree?.rootNode?.hasError) {
      const ep = cstTree.rootNode.endPosition ?? { row: 0, column: 0 };
      const errLine = Math.max(0, ep.row);
      const errCol = Math.max(0, ep.column - 1);
      const errLineLen = (lines[errLine] ?? "").trimEnd().length;
      syntaxDiags.push({
        range: {
          start: { line: errLine, character: Math.min(errCol, errLineLen) },
          end: { line: errLine, character: Math.max(errCol + 1, errLineLen) },
        },
        severity: 1,
        code: "M9550",
        rule: "parse-error",
        source: "phreeqc-parser",
        message: "Syntax error: incomplete or invalid PHREEQC construct.",
      });
    }

    const doc = parsePhreeqc(text);
    const diags = lintPhreeqc(doc);

    const semanticDiags: LspDiagnostic[] = diags.map((d) => {
      let sev: 1 | 2 | 3 = 1;
      if (d.severity === "warning") sev = 2;
      if (d.severity === "info") sev = 3;

      return {
        range: phreeqcSpanToLspRange(d.range, lines),
        severity: sev,
        code: `M${d.code}`,
        rule: d.rule,
        source: "phreeqc-linter",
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
    const firstNonEmpty = lines.findIndex((l) => l.trim().length > 0);
    return [
      {
        range: trimmedLineRange(lines, firstNonEmpty >= 0 ? firstNonEmpty : 0),
        severity: 1,
        code: "M9550",
        rule: "parse-error",
        source: "phreeqc-parser",
        message: `PHREEQC parse error: ${errMsg}`,
      },
    ];
  }
}

export function getPhreeqcDocumentSymbols(text: string): LspDocumentSymbol[] {
  const doc = parsePhreeqc(text);
  const lines = text.split(/\r?\n/);
  const symbols: LspDocumentSymbol[] = [];
  const lastLineIdx = Math.max(0, lines.length - 1);
  const lastLineLen = lines[lastLineIdx]?.trimEnd().length ?? 0;

  const rootRange: LspRange = {
    start: { line: 0, character: 0 },
    end: { line: lastLineIdx, character: Math.max(1, lastLineLen) },
  };

  const children: LspDocumentSymbol[] = [];

  for (const [, sol] of doc.solutions) {
    const r = phreeqcSpanToLspRange(sol.range, lines);
    children.push({
      name: `SOLUTION ${sol.number}`,
      detail: `T=${sol.temp}°C, pH=${sol.pH}, pe=${sol.pe} (${sol.solutes.size} solutes)`,
      kind: LspSymbolKind.Struct,
      range: r,
      selectionRange: r,
    });
  }

  for (const ep of doc.equilibriumPhases) {
    const r = phreeqcSpanToLspRange(ep.range, lines);
    children.push({
      name: ep.name,
      detail: `EQUILIBRIUM_PHASES (SI=${ep.targetSI}, moles=${ep.initialMoles})`,
      kind: LspSymbolKind.Constant,
      range: r,
      selectionRange: r,
    });
  }

  for (const kin of doc.kinetics) {
    const r = phreeqcSpanToLspRange(kin.range, lines);
    children.push({
      name: kin.name,
      detail: `KINETICS (m0=${kin.m0}, k=${kin.rateConstant})`,
      kind: LspSymbolKind.Function,
      range: r,
      selectionRange: r,
    });
  }

  symbols.push({
    name: doc.title ?? "PhreeqcDeck",
    detail: `PHREEQC Deck (${doc.solutions.size} solutions, ${doc.equilibriumPhases.length} phases)`,
    kind: LspSymbolKind.Package,
    range: rootRange,
    selectionRange: rootRange,
    children,
  });

  return symbols;
}

export function getPhreeqcHover(text: string, position: LspPosition): LspHover | null {
  const doc = parsePhreeqc(text);
  const lines = text.split("\n");
  const lineText = lines[position.line] ?? "";
  const lineTokens = lineText
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0);

  // Check mineral phase hover
  for (const [minName, meta] of STANDARD_MINERAL_PHASES) {
    if (lineTokens.includes(minName)) {
      return {
        contents: {
          kind: "markdown",
          value: [
            `### PHREEQC Mineral Phase: **${minName}** (\`${meta.formula}\`)`,
            `- **$\\log_{10} K_{sp}$ (25 °C):** \`${meta.logKsp25}\``,
            `- **$\\Delta H_r^\\circ$:** \`${meta.deltaHkJ} kJ/mol\``,
            `- **Stoichiometry:** ${meta.ions.map((i) => `${i.stoich} ${i.species}`).join(" + ")}`,
          ].join("\n"),
        },
      };
    }
  }

  // Check SOLUTION hover
  if (lineTokens[0]?.toUpperCase() === "SOLUTION") {
    const firstSol = doc.solutions.values().next().value;
    if (firstSol) {
      return {
        contents: {
          kind: "markdown",
          value: [
            `### PHREEQC **SOLUTION ${firstSol.number}** ${firstSol.name ? `(${firstSol.name})` : ""}`,
            `- **Temperature:** \`${firstSol.temp} °C\``,
            `- **pH:** \`${firstSol.pH}\``,
            `- **pe:** \`${firstSol.pe}\``,
            `- **Units:** \`${firstSol.units}\``,
          ].join("\n"),
        },
      };
    }
  }

  // Check Master Species hover
  for (const [elem, meta] of KNOWN_MASTER_SPECIES) {
    if (lineTokens.includes(elem)) {
      return {
        contents: {
          kind: "markdown",
          value: [
            `### PHREEQC Master Species: **${meta.canonicalElement}**`,
            `- **Primary Aqueous Species:** \`${meta.aqueousSpecies}\``,
            `- **Ionic Charge ($z_i$):** \`${meta.charge}\``,
            `- **Gram Formula Weight:** \`${meta.gfw} g/mol\``,
          ].join("\n"),
        },
      };
    }
  }

  return null;
}

export interface PhreeqcActionParams {
  options?: SpeciationSolverOptions | undefined;
  modelName?: string | undefined;
}

export type PhreeqcActionResult =
  | ReturnType<typeof lintPhreeqc>
  | ReturnType<typeof solvePhreeqcSpeciation>
  | { modelName: string; variableCount: number; equationCount: number }
  | string;

export async function executePhreeqcAction(
  action: "lint_phreeqc",
  text: string,
  params?: PhreeqcActionParams,
): Promise<ReturnType<typeof lintPhreeqc>>;
export async function executePhreeqcAction(
  action: "phreeqc_speciate",
  text: string,
  params?: PhreeqcActionParams,
): Promise<ReturnType<typeof solvePhreeqcSpeciation>>;
export async function executePhreeqcAction(
  action: "phreeqc_to_dae",
  text: string,
  params?: PhreeqcActionParams,
): Promise<{ modelName: string; variableCount: number; equationCount: number }>;
export async function executePhreeqcAction(
  action: "phreeqc_to_modelica",
  text: string,
  params?: PhreeqcActionParams,
): Promise<string>;
export async function executePhreeqcAction(
  action: string,
  text: string,
  params?: PhreeqcActionParams,
): Promise<PhreeqcActionResult>;
export async function executePhreeqcAction(
  action: string,
  text: string,
  params?: PhreeqcActionParams,
): Promise<PhreeqcActionResult> {
  const doc = parsePhreeqc(text);

  switch (action) {
    case "lint_phreeqc":
      return lintPhreeqc(doc);

    case "phreeqc_speciate":
      return solvePhreeqcSpeciation(doc, params?.options);

    case "phreeqc_to_dae": {
      const dae = lowerPhreeqcToDae(doc, { modelName: params?.modelName });
      return {
        modelName: doc.title ?? "PhreeqcAqueousSystem",
        variableCount: dae.variables().length,
        equationCount: dae.equations().length,
      };
    }

    case "phreeqc_to_modelica":
      return phreeqcToModelica(doc, params?.modelName);

    default:
      throw new Error(`Unknown PHREEQC action: ${action}`);
  }
}
