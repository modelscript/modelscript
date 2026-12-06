// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Language Server Protocol (LSP) services for ORNL ORIGEN / ORIGEN2 (1973, ORNL).
 */

import { lintOrigen } from "./lints/index.js";
import { decodeZai, KNOWN_NUCLIDE_HALF_LIFE_DAYS, parseOrigen } from "./parser/index.js";
import type { OrigenSpan } from "./types.js";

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
  kind: number; // 3 = Function, 6 = Variable, 14 = Keyword, 21 = Constant
  detail?: string | undefined;
  documentation?: string | undefined;
  insertText?: string | undefined;
}

interface OrigenCardDoc {
  keyword: string;
  detail: string;
  doc: string;
  insertText?: string | undefined;
}

const ORIGEN_CARDS: readonly OrigenCardDoc[] = [
  {
    keyword: "TIT",
    detail: "Run title card",
    doc: "**TIT <title>** — Declares the title banner for the ORIGEN/ORIGEN2 isotope depletion run.",
    insertText: "TIT  $1",
  },
  {
    keyword: "BAS",
    detail: "Basis description card",
    doc: "**BAS <basis>** — Specifies the fuel/material normalization basis (e.g., `1.0 Metric Ton Initial Heavy Metal`).",
    insertText: "BAS  $1",
  },
  {
    keyword: "LIB",
    detail: "Nuclear data library card",
    doc: "**LIB <flags...>** — Selects ORIGEN decay and cross-section library IDs (light elements, actinides, fission products).",
    insertText: "LIB  0 1 2 3 204 205 206 0 1 0",
  },
  {
    keyword: "PHO",
    detail: "Photon library card",
    doc: "**PHO <flags...>** — Selects gamma-ray and bremsstrahlung photon energy group library options.",
    insertText: "PHO  101 102 103 10",
  },
  {
    keyword: "INP",
    detail: "Nuclide input vector card",
    doc: "**INP <n1> <n2> ...** — Begins an initial nuclide inventory block specifying vector indices and input units.",
    insertText: "INP  1 1 0 0 1 1",
  },
  {
    keyword: "IRP",
    detail: "Irradiation step card",
    doc: "**IRP <time> <powerOrFlux> <inVec> <outVec> <timeUnit> <opt>** — Advances coupled Bateman transmutation and decay under neutron flux or specific power.",
    insertText: "IRP  300.0 37.5 1 2 4 2",
  },
  {
    keyword: "DEC",
    detail: "Decay cooling step card",
    doc: "**DEC <time> <inVec> <outVec> <timeUnit> <opt>** — Solves pure radioactive decay `der(N_i) = -lambda_i * N_i` over cooling time.",
    insertText: "DEC  3650.0 2 3 4 2",
  },
  {
    keyword: "OUT",
    detail: "Output print control card",
    doc: "**OUT <n1> <n2> ...** — Controls tabular output formatting for nuclide mass, activity, thermal power, and toxicity.",
    insertText: "OUT  1 1 0 0",
  },
  {
    keyword: "OPTL",
    detail: "Optional nuclide output table",
    doc: "**OPTL <flags...>** — Selects optional nuclide summary output columns in ORIGEN2.",
    insertText: "OPTL  1 1 1 1",
  },
  {
    keyword: "END",
    detail: "End of ORIGEN deck",
    doc: "**END** — Marks the end of the ORIGEN/ORIGEN2 input card deck.",
  },
];

function spanToLspRange(span: OrigenSpan): LspRange {
  const startLine = Math.max(0, span.line - 1);
  const startChar = Math.max(0, span.col - 1);
  const endLine = Math.max(startLine, (span.endLine ?? span.line) - 1);
  const endChar = Math.max(startChar + 1, (span.endCol ?? span.col + 1) - 1);
  return {
    start: { line: startLine, character: startChar },
    end: { line: endLine, character: endChar },
  };
}

const isTokenChar = (ch: string): boolean => /[A-Za-z0-9_]/.test(ch);

function wordAtPosition(content: string, position: LspPosition): { word: string; range: LspRange } | null {
  const lines = content.split(/\r?\n/);
  const lineText = lines[position.line];
  if (lineText === undefined) return null;

  let start = Math.min(Math.max(0, position.character), lineText.length);
  while (start > 0 && isTokenChar(lineText[start - 1]!)) start--;
  let end = Math.min(Math.max(0, position.character), lineText.length);
  while (end < lineText.length && isTokenChar(lineText[end]!)) end++;

  if (end <= start) return null;
  return {
    word: lineText.slice(start, end),
    range: {
      start: { line: position.line, character: start },
      end: { line: position.line, character: end },
    },
  };
}

function prefixAtPosition(content: string, position: LspPosition): string {
  const lines = content.split(/\r?\n/);
  const lineText = lines[position.line];
  if (lineText === undefined) return "";

  const cursor = Math.min(Math.max(0, position.character), lineText.length);
  let start = cursor;
  while (start > 0 && isTokenChar(lineText[start - 1]!)) start--;
  return lineText.slice(start, cursor);
}

/**
 * Validates an ORIGEN/ORIGEN2 deck and returns LSP diagnostics.
 */
export function validateOrigen(content: string, uri: string = "deck.ori"): LspDiagnostic[] {
  const program = parseOrigen(content, uri);
  const diags = lintOrigen(program);
  return diags.map((d) => ({
    range: spanToLspRange(d.span),
    severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
    code: d.code,
    rule: d.rule,
    source: "origen",
    message: d.message,
  }));
}

/**
 * Extracts hierarchical LSP document symbols for an ORIGEN deck.
 */
export function getOrigenDocumentSymbols(content: string, uri: string = "deck.ori"): LspDocumentSymbol[] {
  const program = parseOrigen(content, uri);
  const lines = content.split(/\r?\n/);
  const lastLine = Math.max(0, lines.length - 1);
  const lastCol = (lines[lastLine] ?? "").length;

  const children: LspDocumentSymbol[] = [];

  for (const nuc of program.nuclides) {
    const r = spanToLspRange(nuc.span);
    const sel = spanToLspRange(nuc.zaiSpan);
    children.push({
      name: nuc.symbol,
      detail: `${nuc.name} (ZAI=${nuc.zaiText}, amount=${nuc.amount})`,
      kind: LspSymbolKind.Property,
      range: r,
      selectionRange: sel,
    });
  }

  for (let i = 0; i < program.irradiationSteps.length; i++) {
    const irp = program.irradiationSteps[i]!;
    const r = spanToLspRange(irp.span);
    children.push({
      name: `IRP_${i + 1}`,
      detail: `t=${irp.time}, P=${irp.powerOrFlux}`,
      kind: LspSymbolKind.Variable,
      range: r,
      selectionRange: r,
    });
  }

  for (let i = 0; i < program.decaySteps.length; i++) {
    const dec = program.decaySteps[i]!;
    const r = spanToLspRange(dec.span);
    children.push({
      name: `DEC_${i + 1}`,
      detail: `t=${dec.time}`,
      kind: LspSymbolKind.Variable,
      range: r,
      selectionRange: r,
    });
  }

  const rootRange: LspRange = {
    start: { line: 0, character: 0 },
    end: { line: lastLine, character: lastCol },
  };

  return [
    {
      name: program.title,
      detail: program.basis ?? `${program.nuclides.length} nuclide(s)`,
      kind: LspSymbolKind.Package,
      range: rootRange,
      selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
      children,
    },
  ];
}

/**
 * Returns hover documentation for ORIGEN deck card keywords and ZAI nuclide entries.
 */
export function getOrigenHover(content: string, position: LspPosition, uri: string = "deck.ori"): LspHover | null {
  const hit = wordAtPosition(content, position);
  if (!hit) return null;

  const upper = hit.word.toUpperCase();
  const card = ORIGEN_CARDS.find((c) => c.keyword === upper);
  if (card) {
    return {
      contents: { kind: "markdown", value: card.doc },
      range: hit.range,
    };
  }

  const program = parseOrigen(content, uri);
  const decl = program.nuclides.find((n) => n.zaiText === hit.word || n.symbol === upper);
  if (decl) {
    const decoded = decodeZai(decl.zai);
    const halfLifeText = Number.isFinite(decoded.halfLifeDays) ? `${decoded.halfLifeDays} days` : "stable";
    return {
      contents: {
        kind: "markdown",
        value:
          `**Nuclide \`${decl.name}\`** (ZAI \`${decl.zaiText}\`, \`${decl.symbol}\`)\n\n` +
          `- Z = ${decl.z}, A = ${decl.a}, M = ${decl.m}\n` +
          `- Initial inventory: \`${decl.amount}\`\n` +
          `- Half-life: \`${halfLifeText}\`, $\\lambda = ${decoded.decayConstant.toExponential(4)}\\text{ d}^{-1}$\n` +
          `- Bateman ODE: \`der(${decl.symbol}) = -LAMBDA_${decl.zaiText} * ${decl.symbol}\``,
      },
      range: hit.range,
    };
  }

  if (/^\d{5,7}$/.test(hit.word)) {
    const zai = Number(hit.word);
    const decoded = decodeZai(zai);
    if (decoded.z >= 1 && decoded.z <= 118 && decoded.a >= decoded.z) {
      const halfLifeText = Number.isFinite(decoded.halfLifeDays) ? `${decoded.halfLifeDays} days` : "stable";
      return {
        contents: {
          kind: "markdown",
          value: `**ORIGEN ZAI \`${hit.word}\`** (${decoded.name}, half-life: \`${halfLifeText}\`)`,
        },
        range: hit.range,
      };
    }
  }

  return null;
}

/**
 * Returns prefix-filtered LSP completion items for ORIGEN deck cards, nuclides, and ZAI IDs.
 */
export function getOrigenCompletions(
  content: string,
  position: LspPosition,
  _uri: string = "deck.ori",
): LspCompletionItem[] {
  const prefix = prefixAtPosition(content, position).toUpperCase();
  const items: LspCompletionItem[] = [];
  const seen = new Set<string>();

  for (const card of ORIGEN_CARDS) {
    if (!prefix || card.keyword.startsWith(prefix)) {
      seen.add(card.keyword);
      items.push({
        label: card.keyword,
        kind: 14,
        detail: card.detail,
        documentation: card.doc,
        ...(card.insertText !== undefined ? { insertText: card.insertText } : {}),
      });
    }
  }

  const program = parseOrigen(content, _uri);
  for (const nuc of program.nuclides) {
    if (!seen.has(nuc.zaiText) && (!prefix || nuc.zaiText.startsWith(prefix))) {
      seen.add(nuc.zaiText);
      items.push({
        label: nuc.zaiText,
        kind: 6,
        detail: `${nuc.name} (${nuc.symbol})`,
        documentation: `Declared nuclide ${nuc.name} with initial amount ${nuc.amount}.`,
      });
    }
  }

  for (const zaiKey of Object.keys(KNOWN_NUCLIDE_HALF_LIFE_DAYS)) {
    if (!seen.has(zaiKey) && (!prefix || zaiKey.startsWith(prefix))) {
      seen.add(zaiKey);
      const decoded = decodeZai(Number(zaiKey));
      items.push({
        label: zaiKey,
        kind: 21,
        detail: `${decoded.name} ZAI identifier`,
        documentation: `ORIGEN ZAI ${zaiKey} (${decoded.name})`,
      });
    }
  }

  return items;
}
