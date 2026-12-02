// SPDX-License-Identifier: AGPL-3.0-or-later

import { collectWasmSyntaxErrors } from "@modelscript/dsl";
import { lowerGenbankToDae } from "./dae/genbank-to-dae.js";
import { getFeatureDisplayName, lintGenbank } from "./lints/index.js";
import { getGenbankWasmParser, parseGenbank } from "./parser/genbank-parser.js";
import { genbankToModelica, genbankToSbolXml } from "./projections/genbank-projections.js";
import { RESTRICTION_ENZYMES, analyzeGenbankSequence } from "./solvers/sequence-solver.js";
import type { SequenceAnalysisOptions } from "./types.js";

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
  detail?: string | undefined;
  documentation?: string | undefined;
  insertText?: string | undefined;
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

export function validateGenbank(text: string): LspDiagnostic[] {
  const lines = text.split(/\r?\n/);
  try {
    const cstTree = getGenbankWasmParser().parse(text);
    const syntaxDiags: LspDiagnostic[] = collectWasmSyntaxErrors(cstTree?.rootNode).map((err) => ({
      range: {
        start: { line: Math.max(0, err.startLine - 1), character: Math.max(0, err.startColumn - 1) },
        end: { line: Math.max(0, err.endLine - 1), character: Math.max(0, err.endColumn - 1) },
      },
      severity: 1,
      code: "M9350",
      rule: "syntax-error",
      source: "genbank-parser",
      message: err.message,
    }));
    if (syntaxDiags.length === 0 && cstTree?.rootNode?.hasError) {
      const ep = cstTree.rootNode.endPosition ?? { row: 0, column: 0 };
      const errSpan = trimmedLineSpan(lines, ep.row);
      const endChar = Math.max(errSpan.startChar + 1, Math.min(errSpan.endChar, ep.column));
      syntaxDiags.push({
        range: {
          start: { line: errSpan.line, character: errSpan.startChar },
          end: { line: errSpan.line, character: endChar },
        },
        severity: 1,
        code: "M9350",
        rule: "syntax-error",
        source: "genbank-parser",
        message: "Syntax error: incomplete or unclosed GenBank/FASTA record.",
      });
    }

    const doc = parseGenbank(text);
    const diags = lintGenbank(doc);

    const semanticDiags: LspDiagnostic[] = diags.map((d) => {
      const line = d.range ? Math.max(0, d.range.startLine - 1) : 0;
      const lineSpan = trimmedLineSpan(lines, line);
      const col = d.range ? Math.max(0, d.range.startColumn - 1) : lineSpan.startChar;
      const endLine = d.range ? Math.max(line, d.range.endLine - 1) : lineSpan.line;
      const endLineSpan = trimmedLineSpan(lines, endLine);
      const rawEndCol = d.range ? Math.max(0, d.range.endColumn - 1) : endLineSpan.endChar;
      const endCol = endLine === line ? Math.max(col + 1, rawEndCol) : rawEndCol;

      let sev: 1 | 2 | 3 = 1;
      if (d.severity === "warning") sev = 2;
      if (d.severity === "info") sev = 3;

      return {
        range: {
          start: { line, character: col },
          end: { line: endLine, character: endCol },
        },
        severity: sev,
        code: `M${d.code}`,
        source: "genbank-linter",
        message: d.message,
        ...(d.rule !== undefined ? { rule: d.rule } : {}),
        ...(d.tags !== undefined && d.tags.length > 0 ? { tags: d.tags } : {}),
        ...(d.relatedInformation !== undefined && d.relatedInformation.length > 0
          ? { relatedInformation: d.relatedInformation }
          : {}),
      };
    });

    return [...syntaxDiags, ...semanticDiags];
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
        code: "M9350",
        rule: "syntax-error",
        source: "genbank-parser",
        message: `GenBank/FASTA parse error: ${errMsg}`,
      },
    ];
  }
}

export function getGenbankDocumentSymbols(text: string): LspDocumentSymbol[] {
  const doc = parseGenbank(text);
  const lines = text.split(/\r?\n/);
  const makeRange = (startLine: number, endLine: number): LspRange => {
    const leadMatch = /\S/.exec(lines[startLine] ?? "");
    const startChar = leadMatch ? leadMatch.index : 0;
    const endChar = Math.max(startChar, (lines[endLine] ?? "").trimEnd().length);
    return { start: { line: startLine, character: startChar }, end: { line: endLine, character: endChar } };
  };
  const rootRange: LspRange = {
    start: { line: 0, character: 0 },
    end: { line: lines.length, character: 0 },
  };

  const children: LspDocumentSymbol[] = [];

  for (const rec of doc.records) {
    const startLine = rec.range ? Math.max(0, rec.range.startLine - 1) : 0;
    const endLine = rec.range ? Math.max(0, rec.range.endLine - 1) : startLine;
    const r = makeRange(startLine, endLine);

    const recChildren: LspDocumentSymbol[] = [];
    for (let i = 0; i < rec.features.length; i++) {
      const feat = rec.features[i]!;
      const featName = getFeatureDisplayName(feat, i);
      const fStart = feat.range ? Math.max(0, feat.range.startLine - 1) : startLine;
      const fEnd = feat.range ? Math.max(0, feat.range.endLine - 1) : fStart;
      const fR = makeRange(fStart, fEnd);
      recChildren.push({
        name: featName,
        detail: `${feat.key} (${feat.location.raw})`,
        kind: feat.key === "CDS" ? LspSymbolKind.Function : LspSymbolKind.Field,
        range: fR,
        selectionRange: fR,
      });
    }

    children.push({
      name: rec.locus,
      detail: `${rec.moleculeType} ${rec.topology} (${rec.sequence.length} bp)`,
      kind: LspSymbolKind.Class,
      range: r,
      selectionRange: r,
      children: recChildren,
    });
  }

  return [
    {
      name: doc.records[0]?.locus ?? "GenbankDocument",
      detail: `GenBank/FASTA Document (${doc.records.length} records)`,
      kind: LspSymbolKind.Package,
      range: rootRange,
      selectionRange: rootRange,
      children,
    },
  ];
}

export function getGenbankHover(text: string, position: LspPosition): LspHover | null {
  const doc = parseGenbank(text);
  const lines = text.split("\n");
  const lineText = lines[position.line] ?? "";

  for (const rec of doc.records) {
    if (lineText.includes(rec.locus)) {
      const analysis = analyzeGenbankSequence(rec);
      return {
        contents: {
          kind: "markdown",
          value: [
            `### GenBank Locus: **${rec.locus}**`,
            rec.definition ? `- **Definition:** ${rec.definition}` : "",
            `- **Length:** ${rec.sequence.length} bp (declared: ${rec.declaredLength} bp)`,
            `- **Molecule / Topology:** \`${rec.moleculeType}\` / \`${rec.topology}\``,
            `- **GC Content:** ${analysis.gcPercent.toFixed(1)}% ($T_m = ${analysis.meltingTemperatureC}\\text{ °C}$)`,
            `- **Features:** ${rec.features.length} | **ORFs:** ${analysis.orfs.length}`,
          ]
            .filter(Boolean)
            .join("\n"),
        },
      };
    }

    for (let i = 0; i < rec.features.length; i++) {
      const feat = rec.features[i]!;
      const featName = getFeatureDisplayName(feat, i);
      const startLine = feat.range ? feat.range.startLine - 1 : -1;
      const endLine = feat.range ? feat.range.endLine - 1 : -1;
      if ((position.line >= startLine && position.line <= endLine) || lineText.includes(`"${featName}"`)) {
        return {
          contents: {
            kind: "markdown",
            value: [
              `### GenBank Feature: **${featName}** (\`${feat.key}\`)`,
              `- **Location:** \`${feat.location.raw}\` (${feat.location.strand === -1 ? "complement" : "forward"} strand)`,
              feat.qualifiers["product"] ? `- **Product:** ${feat.qualifiers["product"]}` : "",
              feat.qualifiers["translation"]
                ? `- **Translation (${feat.qualifiers["translation"].length} aa):** \`${feat.qualifiers["translation"].slice(0, 32)}${feat.qualifiers["translation"].length > 32 ? "..." : ""}\``
                : "",
            ]
              .filter(Boolean)
              .join("\n"),
          },
        };
      }
    }
  }

  return null;
}

export const provideGenbankHover = getGenbankHover;

export function provideGenbankCompletions(text?: string, _position?: LspPosition): LspCompletionItem[] {
  const items: LspCompletionItem[] = [
    {
      label: "LOCUS",
      kind: 14,
      detail: "GenBank LOCUS record header",
      insertText: "LOCUS       Plasmid_1               1000 bp    ds-DNA  circular SYN 01-JAN-2026",
    },
    {
      label: "FEATURES",
      kind: 14,
      detail: "GenBank FEATURES table header",
      insertText: "FEATURES             Location/Qualifiers",
    },
    {
      label: "CDS",
      kind: 14,
      detail: "Coding Sequence feature entry",
      insertText: '     CDS             1..300\n                     /gene="$1"\n                     /product="$2"',
    },
    {
      label: "promoter",
      kind: 14,
      detail: "Transcriptional promoter feature",
      insertText: '     promoter        1..50\n                     /label="$1"',
    },
    {
      label: "RBS",
      kind: 14,
      detail: "Ribosome binding site feature",
      insertText: '     RBS             51..65\n                     /label="$1"',
    },
    {
      label: "terminator",
      kind: 14,
      detail: "Transcriptional terminator feature",
      insertText: '     terminator      301..350\n                     /label="$1"',
    },
    {
      label: "ORIGIN",
      kind: 14,
      detail: "GenBank nucleotide sequence ORIGIN block",
      insertText: "ORIGIN\n        1 atggccattg taatgggccg ctgaaagggt gcccgatag\n//",
    },
  ];

  for (const enz of Object.values(RESTRICTION_ENZYMES)) {
    items.push({
      label: enz.name,
      kind: 12,
      detail: `Restriction enzyme (${enz.recognitionSite}, ${enz.overhang})`,
      insertText: enz.recognitionSite,
    });
  }

  if (text) {
    try {
      const doc = parseGenbank(text);
      for (const rec of doc.records) {
        items.push({
          label: rec.locus,
          kind: 6,
          detail: `GenBank Locus (${rec.sequence.length} bp ${rec.topology})`,
          insertText: rec.locus,
        });
        for (let i = 0; i < rec.features.length; i++) {
          const feat = rec.features[i]!;
          const featName = getFeatureDisplayName(feat, i);
          items.push({
            label: featName,
            kind: 8,
            detail: `Feature ${feat.key} (${feat.location.raw})`,
            insertText: featName,
          });
        }
      }
    } catch {
      // Ignore parse errors while typing
    }
  }

  return items;
}

export interface GenbankActionParams {
  options?: SequenceAnalysisOptions | undefined;
  modelName?: string | undefined;
  namespace?: string | undefined;
}

export type GenbankActionResult =
  | ReturnType<typeof lintGenbank>
  | ReturnType<typeof analyzeGenbankSequence>
  | { modelName: string; variableCount: number; equationCount: number }
  | string;

export async function executeGenbankAction(
  action: "lint_genbank",
  text: string,
  params?: GenbankActionParams,
): Promise<ReturnType<typeof lintGenbank>>;
export async function executeGenbankAction(
  action: "genbank_analyze",
  text: string,
  params?: GenbankActionParams,
): Promise<ReturnType<typeof analyzeGenbankSequence>>;
export async function executeGenbankAction(
  action: "genbank_to_dae",
  text: string,
  params?: GenbankActionParams,
): Promise<{ modelName: string; variableCount: number; equationCount: number }>;
export async function executeGenbankAction(
  action: "genbank_to_modelica" | "genbank_to_sbol",
  text: string,
  params?: GenbankActionParams,
): Promise<string>;
export async function executeGenbankAction(
  action: string,
  text: string,
  params?: GenbankActionParams,
): Promise<GenbankActionResult>;
export async function executeGenbankAction(
  action: string,
  text: string,
  params?: GenbankActionParams,
): Promise<GenbankActionResult> {
  const doc = parseGenbank(text);

  switch (action) {
    case "lint_genbank":
      return lintGenbank(doc);

    case "genbank_analyze":
      return analyzeGenbankSequence(doc, params?.options);

    case "genbank_to_dae": {
      const dae = lowerGenbankToDae(doc, { modelName: params?.modelName });
      return {
        modelName: params?.modelName ?? doc.records[0]?.locus ?? "GenbankPlasmid",
        variableCount: dae.variables().length,
        equationCount: dae.equations().length,
      };
    }

    case "genbank_to_modelica":
      return genbankToModelica(doc, params?.modelName);

    case "genbank_to_sbol":
      return genbankToSbolXml(doc, params?.namespace);

    default:
      throw new Error(`Unknown GenBank action: ${action}`);
  }
}
