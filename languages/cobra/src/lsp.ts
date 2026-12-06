// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cobra — Language Server Protocol (LSP) Services.
 */

import { lowerCobraToDae } from "./dae/cobra-to-dae.js";
import { lintCobra } from "./lints/index.js";
import { parseCobra } from "./parser/cobra-parser.js";
import type { CobraRange } from "./types.js";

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
}

export interface LspHover {
  contents: {
    kind: "markdown";
    value: string;
  };
}

function cobraSpanToLspRange(range: CobraRange | undefined, lines: string[]): LspRange {
  if (!range) {
    return {
      start: { line: 0, character: 0 },
      end: { line: 0, character: Math.max(1, (lines[0] ?? "").trimEnd().length) },
    };
  }
  const startLine = Math.max(0, range.startLine - 1);
  const startCol = Math.max(0, range.startColumn - 1);
  const endLine = Math.max(startLine, range.endLine - 1);
  const endCol = Math.max(startCol + 1, range.endColumn - 1);
  return {
    start: { line: startLine, character: startCol },
    end: { line: endLine, character: endCol },
  };
}

export function validateCobra(text: string): LspDiagnostic[] {
  const lines = text.split(/\r?\n/);
  const doc = parseCobra(text);
  const diags = lintCobra(doc);

  return diags.map((d) => {
    let sev: 1 | 2 | 3 = 1;
    if (d.severity === "warning") sev = 2;
    if (d.severity === "info") sev = 3;

    return {
      range: cobraSpanToLspRange(d.range, lines),
      severity: sev,
      code: `M${d.code}`,
      rule: d.rule,
      source: "cobra-linter",
      message: d.message,
    };
  });
}

export function getCobraDocumentSymbols(text: string): LspDocumentSymbol[] {
  const doc = parseCobra(text);
  const lines = text.split(/\r?\n/);
  const lastLineIdx = Math.max(0, lines.length - 1);
  const lastLineLen = lines[lastLineIdx]?.trimEnd().length ?? 0;

  const rootRange: LspRange = {
    start: { line: 0, character: 0 },
    end: { line: lastLineIdx, character: Math.max(1, lastLineLen) },
  };

  const children: LspDocumentSymbol[] = [];

  for (const [cid, cname] of Object.entries(doc.compartments)) {
    children.push({
      name: `compartment:${cid}`,
      detail: cname,
      kind: LspSymbolKind.Namespace,
      range: rootRange,
      selectionRange: rootRange,
    });
  }

  for (const met of doc.metabolites) {
    const r = cobraSpanToLspRange(met.range, lines);
    children.push({
      name: met.id,
      detail: `${met.name || met.id} [${met.compartment}]${met.formula ? ` (${met.formula})` : ""}`,
      kind: LspSymbolKind.Variable,
      range: r,
      selectionRange: r,
    });
  }

  for (const rxn of doc.reactions) {
    const r = cobraSpanToLspRange(rxn.range, lines);
    const objTag = rxn.objective_coefficient !== 0 ? `, obj=${rxn.objective_coefficient}` : "";
    children.push({
      name: rxn.id,
      detail: `[${rxn.lower_bound}, ${rxn.upper_bound}]${objTag}`,
      kind: LspSymbolKind.Function,
      range: r,
      selectionRange: r,
    });
  }

  for (const gene of doc.genes) {
    const r = cobraSpanToLspRange(gene.range, lines);
    children.push({
      name: gene.id,
      detail: gene.name || "Gene",
      kind: LspSymbolKind.Constant,
      range: r,
      selectionRange: r,
    });
  }

  return [
    {
      name: doc.id || doc.sourceFile || "CobraModel",
      detail: `${doc.format} (${doc.metabolites.length} metabolites, ${doc.reactions.length} reactions, ${doc.genes.length} genes)`,
      kind: LspSymbolKind.Package,
      range: rootRange,
      selectionRange: rootRange,
      children,
    },
  ];
}

export function getCobraHover(text: string, position: LspPosition): LspHover | null {
  const doc = parseCobra(text);
  const targetLine = position.line + 1;

  const rxn = doc.reactions.find((r) => r.range && targetLine >= r.range.startLine && targetLine <= r.range.endLine);
  if (rxn) {
    const reactants = Object.entries(rxn.metabolites)
      .filter(([, c]) => c < 0)
      .map(([m, c]) => (Math.abs(c) === 1 ? m : `${Math.abs(c)} ${m}`))
      .join(" + ");
    const products = Object.entries(rxn.metabolites)
      .filter(([, c]) => c > 0)
      .map(([m, c]) => (c === 1 ? m : `${c} ${m}`))
      .join(" + ");
    const arrow = rxn.lower_bound < 0 && rxn.upper_bound > 0 ? "<=>" : "-->";
    return {
      contents: {
        kind: "markdown",
        value: [
          `### COBRA Reaction: **${rxn.id}**${rxn.name ? ` (${rxn.name})` : ""}`,
          `- **Stoichiometry:** \`${reactants || "∅"} ${arrow} ${products || "∅"}\``,
          `- **Flux Bounds:** \`[${rxn.lower_bound}, ${rxn.upper_bound}]\``,
          `- **Objective Coefficient:** \`${rxn.objective_coefficient}\``,
          rxn.gene_reaction_rule ? `- **GPR:** \`${rxn.gene_reaction_rule}\`` : undefined,
        ]
          .filter(Boolean)
          .join("\n"),
      },
    };
  }

  const met = doc.metabolites.find((m) => m.range && targetLine >= m.range.startLine && targetLine <= m.range.endLine);
  if (met) {
    return {
      contents: {
        kind: "markdown",
        value: [
          `### COBRA Metabolite: **${met.id}**${met.name ? ` (${met.name})` : ""}`,
          `- **Compartment:** \`${met.compartment}\` (${doc.compartments[met.compartment] ?? met.compartment})`,
          met.formula ? `- **Formula:** \`${met.formula}\`` : undefined,
          met.charge !== undefined ? `- **Charge:** \`${met.charge}\`` : undefined,
        ]
          .filter(Boolean)
          .join("\n"),
      },
    };
  }

  const gene = doc.genes.find((g) => g.range && targetLine >= g.range.startLine && targetLine <= g.range.endLine);
  if (gene) {
    return {
      contents: {
        kind: "markdown",
        value: [`### COBRA Gene: **${gene.id}**`, gene.name ? `- **Name:** \`${gene.name}\`` : undefined]
          .filter(Boolean)
          .join("\n"),
      },
    };
  }

  return null;
}

export async function executeCobraAction(
  action: string,
  text: string,
): Promise<ReturnType<typeof lintCobra> | { modelName: string; variableCount: number; equationCount: number }> {
  const doc = parseCobra(text);
  switch (action) {
    case "lint_cobra":
      return lintCobra(doc);
    case "cobra_to_dae": {
      const dae = lowerCobraToDae(doc);
      return {
        modelName: doc.id || "CobraMetabolicModel",
        variableCount: dae.variables().length,
        equationCount: dae.equations().length,
      };
    }
    default:
      throw new Error(`Unknown COBRA action: ${action}`);
  }
}
