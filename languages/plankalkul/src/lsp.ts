// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Language Server Protocol (LSP) services for Konrad Zuse's Plankalkul (`@modelscript/plankalkul`).
 *
 * Provides diagnostics, hierarchical document symbols, hover documentation,
 * and keyword/type/symbol completions.
 */

import type { PlankalkulDiagnosticSeverity } from "./errors.js";
import { lintPlankalkul } from "./lints/index.js";
import { parsePlankalkul } from "./parser/index.js";
import type { PlankalkulVarDecl } from "./types.js";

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

const PLANKALKUL_KEYWORDS: Array<{ keyword: string; detail: string; doc: string }> = [
  {
    keyword: "P1",
    detail: "Plan header (Rechenplan)",
    doc: "Declares a named Plankalkul plan (`P1 name(V0[:S1.16]) => R0[:S1.16] ... Fin`).",
  },
  {
    keyword: "W",
    detail: "Repetition plan (Wiederholungsplan)",
    doc: "Introduces a Plankalkul iteration/guard block (`W` or `W(n) [ ... ]`).",
  },
  {
    keyword: "W0",
    detail: "Repetition operator W0",
    doc: "Bounded Plankalkul repetition (`W0(n) [ ... ]`).",
  },
  {
    keyword: "W1",
    detail: "Repetition operator W1",
    doc: "Counting Plankalkul loop from `0` to `n - 1` (`W1(n) [ ... ]`).",
  },
  {
    keyword: "W2",
    detail: "Repetition operator W2",
    doc: "Counting Plankalkul loop from `n - 1` down to `0` (`W2(n) [ ... ]`).",
  },
  {
    keyword: "W3",
    detail: "Repetition operator W3",
    doc: "While-condition Plankalkul loop (`W3(cond) [ ... ]`).",
  },
  {
    keyword: "Fin",
    detail: "End of plan",
    doc: "Terminates a Plankalkul `P` plan definition or exits early inside a guard (`-> Fin`).",
  },
  {
    keyword: "S0",
    detail: "Single-bit type (Ja-Nein-Wert)",
    doc: "Fundamental 1-bit Boolean type in Zuse's Plankalkul.",
  },
  {
    keyword: "S1.16",
    detail: "16-bit word type",
    doc: "Sequence of 16 bits (`S1.n` fixed-width integer/bit-vector type).",
  },
  {
    keyword: "S1.32",
    detail: "32-bit word type",
    doc: "Sequence of 32 bits (`S1.n` fixed-width integer/bit-vector type).",
  },
  {
    keyword: "true",
    detail: "Boolean literal",
    doc: "Boolean truth value (`L` / `1` in S0).",
  },
  {
    keyword: "false",
    detail: "Boolean literal",
    doc: "Boolean falsehood value (`0` in S0).",
  },
];

function toLspSeverity(sev: PlankalkulDiagnosticSeverity): 1 | 2 | 3 {
  if (sev === "error") return 1;
  if (sev === "warning") return 2;
  return 3;
}

function makeRange(line: number, col: number, endLine?: number, endCol?: number): LspRange {
  const zeroLine = Math.max(0, line - 1);
  const zeroChar = Math.max(0, col - 1);
  const zeroEndLine = endLine !== undefined ? Math.max(zeroLine, endLine - 1) : zeroLine;
  const zeroEndChar = endCol !== undefined ? Math.max(0, endCol - 1) : zeroChar + 1;
  return {
    start: { line: zeroLine, character: zeroChar },
    end: {
      line: zeroEndLine,
      character: zeroEndLine === zeroLine ? Math.max(zeroChar + 1, zeroEndChar) : zeroEndChar,
    },
  };
}

function wordAtPosition(content: string, position: LspPosition): { word: string; range: LspRange } | null {
  const lines = content.split(/\r?\n/);
  const lineText = lines[position.line];
  if (lineText === undefined) return null;

  const isIdent = (ch: string): boolean => /[A-Za-z0-9_.]/.test(ch);
  let start = Math.min(position.character, lineText.length);
  while (start > 0 && isIdent(lineText[start - 1] ?? "")) start--;
  let end = Math.min(position.character, lineText.length);
  while (end < lineText.length && isIdent(lineText[end] ?? "")) end++;

  if (end <= start) return null;
  const raw = lineText.slice(start, end).replace(/^\.+|\.+$/g, "");
  if (!raw) return null;
  return {
    word: raw,
    range: {
      start: { line: position.line, character: start },
      end: { line: position.line, character: end },
    },
  };
}

function roleLabel(v: PlankalkulVarDecl): string {
  if (v.role === "V") return "Vorwert (input)";
  if (v.role === "Z") return "Zwischenwert (intermediate)";
  return "Resultatwert (output)";
}

/**
 * Validates Plankalkul source text and returns LSP diagnostics.
 */
export function validatePlankalkul(content: string, uri: string = "sample.pk"): LspDiagnostic[] {
  const program = parsePlankalkul(content, uri);
  const diags = lintPlankalkul(program);
  return diags.map((d) => ({
    range: makeRange(d.line, d.column, d.line, d.column + Math.max(1, d.endOffset - d.startOffset)),
    severity: toLspSeverity(d.severity),
    code: d.id,
    rule: d.rule,
    source: "plankalkul",
    message: d.message,
  }));
}

/**
 * Extracts hierarchical LSP document symbols for a Plankalkul program.
 */
export function getPlankalkulDocumentSymbols(content: string, uri: string = "sample.pk"): LspDocumentSymbol[] {
  const program = parsePlankalkul(content, uri);
  const lines = content.split(/\r?\n/);
  const lastLine = Math.max(0, lines.length - 1);
  const lastCol = lines[lastLine]?.length ?? 0;

  const docRange: LspRange = {
    start: { line: 0, character: 0 },
    end: { line: lastLine, character: lastCol },
  };

  const planSymbols: LspDocumentSymbol[] = program.plans.map((plan) => {
    const planRange = makeRange(plan.span.line, plan.span.col, plan.span.endLine, plan.span.endCol);
    const children: LspDocumentSymbol[] = [];

    for (const v of [...plan.inputs, ...plan.outputs, ...plan.locals]) {
      const vRange = makeRange(v.span.line, v.span.col, v.span.endLine, v.span.endCol);
      children.push({
        name: v.name,
        detail: v.typeAnnotation ? `${roleLabel(v)} : ${v.typeAnnotation.raw}` : roleLabel(v),
        kind: LspSymbolKind.Variable,
        range: vRange,
        selectionRange: vRange,
      });
    }

    const inputSig = plan.inputs.map((v) => v.name).join(", ");
    const outputSig = plan.outputs.map((v) => v.name).join(", ");
    const detail = outputSig ? `${plan.planId}(${inputSig}) => ${outputSig}` : `${plan.planId}(${inputSig})`;

    return {
      name: plan.name,
      detail,
      kind: LspSymbolKind.Function,
      range: planRange,
      selectionRange: planRange,
      children,
    };
  });

  return [
    {
      name: program.name,
      detail: "Plankalkul Program",
      kind: LspSymbolKind.Package,
      range: docRange,
      selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
      children: planSymbols,
    },
  ];
}

/**
 * Provides markdown hover documentation at the given LSP cursor position.
 */
export function getPlankalkulHover(content: string, position: LspPosition, uri: string = "sample.pk"): LspHover | null {
  const hit = wordAtPosition(content, position);
  if (!hit) return null;

  const { word, range } = hit;

  // Check keywords & built-in type specs
  const kw = PLANKALKUL_KEYWORDS.find((k) => k.keyword === word);
  if (kw) {
    return {
      contents: {
        kind: "markdown",
        value: `**\`${kw.keyword}\`** — *${kw.detail}*\n\n${kw.doc}`,
      },
      range,
    };
  }

  if (/^P\d+(?:\.\d+)?$/.test(word)) {
    return {
      contents: {
        kind: "markdown",
        value: `**\`${word}\`** — *Plan Identifier (Rechenplan)*\n\nDefines a Plankalkul plan header terminated by \`Fin\`.`,
      },
      range,
    };
  }

  if (/^S\d+(?:\.\d+)?$/.test(word)) {
    return {
      contents: {
        kind: "markdown",
        value: `**\`${word}\`** — *Plankalkul Type Specifier*\n\nBit-structured type notation (\`S0\` = 1 bit, \`S1.n\` = n-bit vector).`,
      },
      range,
    };
  }

  const program = parsePlankalkul(content, uri);
  for (const plan of program.plans) {
    if (plan.name === word) {
      const inputs = plan.inputs
        .map((v) => (v.typeAnnotation ? `${v.name}[:${v.typeAnnotation.raw}]` : v.name))
        .join(", ");
      const outputs = plan.outputs
        .map((v) => (v.typeAnnotation ? `${v.name}[:${v.typeAnnotation.raw}]` : v.name))
        .join(", ");
      const sig = outputs
        ? `${plan.planId} ${plan.name}(${inputs}) => ${outputs}`
        : `${plan.planId} ${plan.name}(${inputs})`;
      return {
        contents: {
          kind: "markdown",
          value: `\`\`\`plankalkul\n${sig}\n\`\`\`\n\nPlankalkul plan \`${plan.name}\` (${plan.assignments.length} assignments).`,
        },
        range,
      };
    }

    for (const v of [...plan.inputs, ...plan.outputs, ...plan.locals]) {
      if (v.name === word) {
        const typeStr = v.typeAnnotation?.raw ?? "S1.16";
        return {
          contents: {
            kind: "markdown",
            value: `**\`${v.name}\`** : \`${typeStr}\` — *${roleLabel(v)}*\n\nDeclared in plan \`${plan.name}\`.`,
          },
          range,
        };
      }
    }
  }

  return null;
}

/**
 * Provides prefix-filtered LSP completion items for Plankalkul keywords, types, and declared symbols.
 */
export function getPlankalkulCompletions(
  content: string,
  position: LspPosition,
  uri: string = "sample.pk",
): LspCompletionItem[] {
  const hit = wordAtPosition(content, position);
  const prefix = hit?.word ?? "";

  const items: LspCompletionItem[] = [];
  const seen = new Set<string>();

  for (const kw of PLANKALKUL_KEYWORDS) {
    if (!prefix || kw.keyword.startsWith(prefix)) {
      seen.add(kw.keyword);
      items.push({
        label: kw.keyword,
        kind: 14,
        detail: kw.detail,
        documentation: kw.doc,
        insertText: kw.keyword,
      });
    }
  }

  const program = parsePlankalkul(content, uri);
  for (const plan of program.plans) {
    if (!seen.has(plan.name) && (!prefix || plan.name.startsWith(prefix))) {
      seen.add(plan.name);
      items.push({
        label: plan.name,
        kind: 3,
        detail: `${plan.planId} plan`,
        documentation: `Plankalkul plan ${plan.planId} ${plan.name}`,
        insertText: plan.name,
      });
    }

    for (const v of [...plan.inputs, ...plan.outputs, ...plan.locals]) {
      if (!seen.has(v.name) && (!prefix || v.name.startsWith(prefix))) {
        seen.add(v.name);
        items.push({
          label: v.name,
          kind: 6,
          detail: v.typeAnnotation ? `${roleLabel(v)} : ${v.typeAnnotation.raw}` : roleLabel(v),
          insertText: v.name,
        });
      }
    }
  }

  return items;
}
