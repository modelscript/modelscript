// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/inchi — Language Server Protocol (LSP) Services.
 */

import { lowerInchiToDae } from "./dae/inchi-to-dae.js";
import { lintInchi } from "./lints/index.js";
import { parseInchi } from "./parser/inchi-parser.js";
import type { InchiRange } from "./types.js";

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

function inchiSpanToLspRange(range: InchiRange | undefined, lines: string[]): LspRange {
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

function formatCounts(counts: Record<string, number>): string {
  const entries = Object.entries(counts);
  if (entries.length === 0) return "none";
  return entries.map(([el, n]) => (n === 1 ? el : `${el}${n}`)).join("");
}

export function validateInchi(text: string): LspDiagnostic[] {
  const lines = text.split(/\r?\n/);
  const doc = parseInchi(text);
  const diags = lintInchi(doc);

  return diags.map((d) => {
    let sev: 1 | 2 | 3 = 1;
    if (d.severity === "warning") sev = 2;
    if (d.severity === "info") sev = 3;

    return {
      range: inchiSpanToLspRange(d.range, lines),
      severity: sev,
      code: `M${d.code}`,
      rule: d.rule,
      source: "inchi-linter",
      message: d.message,
    };
  });
}

export function getInchiDocumentSymbols(text: string): LspDocumentSymbol[] {
  const doc = parseInchi(text);
  const lines = text.split(/\r?\n/);
  const lastLineIdx = Math.max(0, lines.length - 1);
  const lastLineLen = lines[lastLineIdx]?.trimEnd().length ?? 0;

  const rootRange: LspRange = {
    start: { line: 0, character: 0 },
    end: { line: lastLineIdx, character: Math.max(1, lastLineLen) },
  };

  const children: LspDocumentSymbol[] = [];

  for (let i = 0; i < doc.entries.length; i++) {
    const entry = doc.entries[i]!;
    const r = inchiSpanToLspRange(entry.range, lines);
    if (entry.kind === "inchi") {
      children.push({
        name: entry.name ?? (entry.formula || `InChI_${i + 1}`),
        detail: `${entry.prefix} (${entry.layers.length} layers, q=${entry.formalCharge})`,
        kind: LspSymbolKind.Struct,
        range: r,
        selectionRange: r,
      });
    } else if (entry.kind === "smirks") {
      children.push({
        name: entry.name ?? `SMIRKS_${i + 1}`,
        detail: `${entry.reactantsRaw} >> ${entry.productsRaw}`,
        kind: LspSymbolKind.Function,
        range: r,
        selectionRange: r,
      });
    } else {
      children.push({
        name: entry.name ?? `SMARTS_${i + 1}`,
        detail: `${entry.pattern} (${entry.atoms.length} atoms)`,
        kind: LspSymbolKind.Interface,
        range: r,
        selectionRange: r,
      });
    }
  }

  return [
    {
      name: doc.sourceFile || "InchiDocument",
      detail: `${doc.inchis.length} InChI, ${doc.smarts.length} SMARTS, ${doc.smirks.length} SMIRKS`,
      kind: LspSymbolKind.Package,
      range: rootRange,
      selectionRange: rootRange,
      children,
    },
  ];
}

export function getInchiHover(text: string, position: LspPosition): LspHover | null {
  const doc = parseInchi(text);
  const targetLine = position.line + 1;

  const entry = doc.entries.find((e) => targetLine >= e.range.startLine && targetLine <= e.range.endLine);
  if (!entry) return null;

  if (entry.kind === "inchi") {
    const layerSummary = entry.layers.length > 0 ? entry.layers.map((l) => `/${l.raw}`).join(" ") : "none";
    return {
      contents: {
        kind: "markdown",
        value: [
          `### IUPAC InChI: **${entry.formula || "unknown"}**${entry.name ? ` (${entry.name})` : ""}`,
          `- **Version:** \`${entry.prefix}\` (${entry.isStandard ? "Standard" : "Non-standard"})`,
          `- **Elemental Counts:** \`${formatCounts(entry.atomCounts)}\``,
          `- **Formal Charge:** \`${entry.formalCharge}\` (proton balance: \`${entry.protonBalance}\`)`,
          `- **Layers:** \`${layerSummary}\``,
          entry.inchiKey ? `- **InChIKey:** \`${entry.inchiKey}\`` : undefined,
        ]
          .filter(Boolean)
          .join("\n"),
      },
    };
  }

  if (entry.kind === "smirks") {
    return {
      contents: {
        kind: "markdown",
        value: [
          `### Reaction SMIRKS${entry.name ? `: **${entry.name}**` : ""}`,
          `- **Reactants:** \`${entry.reactantsRaw}\` (${formatCounts(entry.reactants.atomCounts)})`,
          entry.agentsRaw !== undefined ? `- **Agents:** \`${entry.agentsRaw}\`` : undefined,
          `- **Products:** \`${entry.productsRaw}\` (${formatCounts(entry.products.atomCounts)})`,
          entry.atomMapIds.length > 0 ? `- **Atom Maps:** \`${entry.atomMapIds.join(", ")}\`` : undefined,
        ]
          .filter(Boolean)
          .join("\n"),
      },
    };
  }

  return {
    contents: {
      kind: "markdown",
      value: [
        `### SMARTS Query Pattern${entry.name ? `: **${entry.name}**` : ""}`,
        `- **Pattern:** \`${entry.pattern}\``,
        `- **Matched Atoms:** \`${entry.atoms.length}\` (\`${formatCounts(entry.atomCounts)}\`)`,
        `- **Formal Charge:** \`${entry.formalCharge}\``,
      ].join("\n"),
    },
  };
}

export async function executeInchiAction(
  action: string,
  text: string,
): Promise<ReturnType<typeof lintInchi> | { modelName: string; variableCount: number; equationCount: number }> {
  const doc = parseInchi(text);
  switch (action) {
    case "lint_inchi":
      return lintInchi(doc);
    case "inchi_to_dae": {
      const dae = lowerInchiToDae(doc);
      return {
        modelName: doc.sourceFile || "InchiStoichiometry",
        variableCount: dae.variables().length,
        equationCount: dae.equations().length,
      };
    }
    default:
      throw new Error(`Unknown InChI action: ${action}`);
  }
}
