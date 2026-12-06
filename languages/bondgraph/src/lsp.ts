// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Language Server Protocol (LSP) services for `@modelscript/bondgraph`:
 * diagnostics, document symbols, hover documentation, and completions.
 */

import { lintBondgraph } from "./lints/index.js";
import { parseBondgraph } from "./parser/index.js";
import type { BondgraphSpan } from "./types.js";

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
  code: string;
  rule?: string | undefined;
  source: string;
  message: string;
}

export interface LspHover {
  contents: {
    kind: "markdown" | "plaintext";
    value: string;
  };
  range?: LspRange | undefined;
}

export interface LspCompletionItem {
  label: string;
  kind: number;
  detail?: string | undefined;
  documentation?: string | undefined;
  insertText?: string | undefined;
}

interface BondgraphDocEntry {
  keyword: string;
  detail: string;
  doc: string;
  kind: number;
}

const BONDGRAPH_DOCS: BondgraphDocEntry[] = [
  {
    keyword: "SYSTEM",
    detail: "Bond graph system header",
    doc: "Declares the top-level ENPORT / Bond Graph system name.",
    kind: 14,
  },
  {
    keyword: "SE",
    detail: "Effort Source (1-port)",
    doc: "Prescribes generalized effort $e$ (voltage, force, torque, pressure) onto its connected power bond.",
    kind: 3,
  },
  {
    keyword: "SF",
    detail: "Flow Source (1-port)",
    doc: "Prescribes generalized flow $f$ (current, velocity, angular velocity, volume flow) onto its connected power bond.",
    kind: 3,
  },
  {
    keyword: "I",
    detail: "Inertance / Inductance (1-port storage)",
    doc: "Stores kinetic/magnetic energy via generalized momentum $p$: $\\dot{p} = e$, $f = p / I$.",
    kind: 3,
  },
  {
    keyword: "C",
    detail: "Compliance / Capacitance (1-port storage)",
    doc: "Stores potential/electrostatic energy via generalized displacement $q$: $\\dot{q} = f$, $e = q / C$.",
    kind: 3,
  },
  {
    keyword: "R",
    detail: "Resistance / Damper (1-port dissipation)",
    doc: "Dissipates power via constitutive algebraic law $e = R \\cdot f$.",
    kind: 3,
  },
  {
    keyword: "TF",
    detail: "Transformer (2-port transducer)",
    doc: "Conserves power across domains with modulus $m$: $e_1 = m \\cdot e_2$, $f_2 = m \\cdot f_1$.",
    kind: 3,
  },
  {
    keyword: "GY",
    detail: "Gyrator (2-port transducer)",
    doc: "Cross-couples effort and flow across ports with modulus $r$: $e_1 = r \\cdot f_2$, $e_2 = r \\cdot f_1$.",
    kind: 3,
  },
  {
    keyword: "JUNCTION",
    detail: "0-junction or 1-junction",
    doc: "`JUNCTION 0 <name>` enforces common effort and $\\sum \\sigma_i f_i = 0$; `JUNCTION 1 <name>` enforces common flow and $\\sum \\sigma_i e_i = 0$.",
    kind: 14,
  },
  {
    keyword: "BOND",
    detail: "Directed power bond",
    doc: "Connects two nodes with positive power direction (`BOND A -> B`), carrying conjugate effort $e$ and flow $f$.",
    kind: 14,
  },
  {
    keyword: "NODE",
    detail: "Explicit node declaration",
    doc: "Declares a typed bond graph element or junction (`NODE <name> <TYPE> [= <value>]`).",
    kind: 14,
  },
  {
    keyword: "ELEMENT",
    detail: "Explicit element declaration",
    doc: "Alias for `NODE` declaring a typed bond graph element (`ELEMENT <name> <TYPE> [= <value>]`).",
    kind: 14,
  },
  {
    keyword: "PARAM",
    detail: "Model parameter declaration",
    doc: "Declares named physical parameters (`PARAM R1 = 2.0, L1 = 0.05`).",
    kind: 14,
  },
  {
    keyword: "INCON",
    detail: "Initial condition declaration",
    doc: "Sets initial state values for energy-storage elements (`INCON L1_p = 0.0`).",
    kind: 14,
  },
  {
    keyword: "END",
    detail: "Model terminator",
    doc: "Marks the end of an ENPORT / Bond Graph system specification.",
    kind: 14,
  },
];

function spanToRange(span: BondgraphSpan): LspRange {
  const zeroLine = Math.max(0, span.line - 1);
  const startChar = Math.max(0, span.col - 1);
  const length = Math.max(1, span.endOffset - span.startOffset);
  return {
    start: { line: zeroLine, character: startChar },
    end: { line: zeroLine, character: startChar + length },
  };
}

function tokenAtPosition(content: string, position: LspPosition): { word: string; range: LspRange } | null {
  const lines = content.split(/\r?\n/);
  const lineText = lines[position.line];
  if (lineText === undefined) return null;

  const isIdent = (ch: string): boolean => /[A-Za-z0-9_]/.test(ch);
  const clampedCol = Math.max(0, Math.min(position.character, lineText.length));

  let start = clampedCol;
  while (start > 0 && isIdent(lineText[start - 1]!)) start--;
  let end = clampedCol;
  while (end < lineText.length && isIdent(lineText[end]!)) end++;

  if (end <= start) return null;
  return {
    word: lineText.slice(start, end),
    range: {
      start: { line: position.line, character: start },
      end: { line: position.line, character: end },
    },
  };
}

/**
 * Validates ENPORT / Bond Graph text and returns LSP diagnostics.
 */
export function validateBondgraph(content: string, uri: string = "sample.bg"): LspDiagnostic[] {
  const program = parseBondgraph(content, uri);
  const diags = lintBondgraph(program);

  return diags.map((d) => {
    const zeroLine = Math.max(0, d.line - 1);
    const startChar = Math.max(0, d.column - 1);
    const length = Math.max(1, d.endOffset - d.startOffset);
    return {
      range: {
        start: { line: zeroLine, character: startChar },
        end: { line: zeroLine, character: startChar + length },
      },
      severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
      code: d.id,
      rule: d.rule,
      source: "modelscript-bondgraph",
      message: d.message,
    };
  });
}

/**
 * Extracts hierarchical LSP document symbols for a Bond Graph document.
 */
export function getBondgraphDocumentSymbols(content: string, uri: string = "sample.bg"): LspDocumentSymbol[] {
  const program = parseBondgraph(content, uri);
  const children: LspDocumentSymbol[] = [];

  for (const node of program.nodes.values()) {
    const r = spanToRange(node.span);
    const isJunction = node.kind === "0" || node.kind === "1";
    const valStr = node.value !== undefined ? ` = ${node.value}` : node.valueExpr ? ` = ${node.valueExpr}` : "";
    children.push({
      name: node.name,
      detail: isJunction ? `${node.kind}-junction` : `${node.kind}${valStr}`,
      kind: isJunction ? LspSymbolKind.Class : LspSymbolKind.Variable,
      range: r,
      selectionRange: r,
    });
  }

  for (const param of [...program.parameters.values(), ...program.initialConditions.values()]) {
    const r = spanToRange(param.span);
    children.push({
      name: param.name,
      detail: `${param.kind} = ${param.value}`,
      kind: param.kind === "PARAM" ? LspSymbolKind.Constant : LspSymbolKind.Property,
      range: r,
      selectionRange: r,
    });
  }

  for (const bond of program.bonds) {
    const r = spanToRange(bond.span);
    children.push({
      name: bond.id,
      detail: `${bond.from} -> ${bond.to}`,
      kind: LspSymbolKind.Field,
      range: r,
      selectionRange: r,
    });
  }

  const lines = content.split(/\r?\n/);
  const lastRow = Math.max(0, lines.length - 1);
  const lastCol = (lines[lastRow] ?? "").length;
  const selRange = program.systemSpan
    ? spanToRange(program.systemSpan)
    : {
        start: { line: 0, character: 0 },
        end: { line: 0, character: Math.max(1, (lines[0] ?? "").length) },
      };

  return [
    {
      name: program.systemName,
      detail: `Bond Graph (${program.nodes.size} nodes, ${program.bonds.length} bonds)`,
      kind: LspSymbolKind.Module,
      range: {
        start: { line: 0, character: 0 },
        end: { line: lastRow, character: lastCol },
      },
      selectionRange: selRange,
      children,
    },
  ];
}

/**
 * Provides markdown hover documentation for Bond Graph keywords, elements, and declared nodes.
 */
export function getBondgraphHover(content: string, position: LspPosition, uri: string = "sample.bg"): LspHover | null {
  const hit = tokenAtPosition(content, position);
  if (!hit) return null;

  const upper = hit.word.toUpperCase();
  const docEntry = BONDGRAPH_DOCS.find((d) => d.keyword === upper);
  if (docEntry) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `**${docEntry.keyword}** — *${docEntry.detail}*\n\n${docEntry.doc}`,
      },
    };
  }

  const program = parseBondgraph(content, uri);
  const node = program.nodes.get(hit.word);
  if (node) {
    const connected = program.bonds
      .filter((b) => b.from === node.name || b.to === node.name)
      .map((b) => `\`${b.from} -> ${b.to}\``);
    const valLine =
      node.value !== undefined
        ? `\n\n**Parameter:** \`${node.value}\``
        : node.valueExpr !== undefined
          ? `\n\n**Parameter:** \`${node.valueExpr}\``
          : "";
    const bondLine = connected.length > 0 ? `\n\n**Bonds:** ${connected.join(", ")}` : "";
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `**${node.name}** (\`${node.kind}\`)${valLine}${bondLine}`,
      },
    };
  }

  const param = program.parameters.get(hit.word) ?? program.initialConditions.get(hit.word);
  if (param) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `**${param.kind} \`${param.name}\`** = \`${param.value}\``,
      },
    };
  }

  return null;
}

/**
 * Provides LSP completion items for ENPORT / Bond Graph keywords, element types, and declared nodes.
 */
export function getBondgraphCompletions(
  content: string,
  position: LspPosition,
  uri: string = "sample.bg",
): LspCompletionItem[] {
  const items: LspCompletionItem[] = [];
  const hit = tokenAtPosition(content, position);
  const prefix = hit ? hit.word.toUpperCase() : "";
  const seen = new Set<string>();

  for (const entry of BONDGRAPH_DOCS) {
    if (!prefix || entry.keyword.startsWith(prefix)) {
      seen.add(entry.keyword);
      items.push({
        label: entry.keyword,
        kind: entry.kind,
        detail: entry.detail,
        documentation: entry.doc,
      });
    }
  }

  const program = parseBondgraph(content, uri);
  for (const node of program.nodes.values()) {
    if (!seen.has(node.name) && (!prefix || node.name.toUpperCase().startsWith(prefix))) {
      seen.add(node.name);
      items.push({
        label: node.name,
        kind: 6,
        detail: `Bond Graph ${node.kind}${node.value !== undefined ? ` = ${node.value}` : ""}`,
      });
    }
  }

  for (const param of [...program.parameters.values(), ...program.initialConditions.values()]) {
    if (!seen.has(param.name) && (!prefix || param.name.toUpperCase().startsWith(prefix))) {
      seen.add(param.name);
      items.push({
        label: param.name,
        kind: 21,
        detail: `${param.kind} = ${param.value}`,
      });
    }
  }

  return items;
}
