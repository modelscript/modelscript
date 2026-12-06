// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Language Server Protocol (LSP) services for GAMESS & MOPAC (`@modelscript/gamess`).
 *
 * Provides diagnostics, hierarchical document symbols, hover documentation,
 * and completions for quantum chemistry input decks.
 */

import { GAMESS_GROUPS, GAMESS_PARAMETERS, MOPAC_KEYWORDS, lookupElement } from "./elements.js";
import type { GamessDiagnosticSeverity } from "./errors.js";
import { lintGamess } from "./lints/index.js";
import { parseGamess } from "./parser/index.js";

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

function toLspSeverity(sev: GamessDiagnosticSeverity): 1 | 2 | 3 | 4 {
  if (sev === "error") return 1;
  if (sev === "warning") return 2;
  return 3;
}

function makeRange(startLine: number, startCol: number, endLine: number, endCol: number): LspRange {
  return {
    start: { line: Math.max(0, startLine - 1), character: Math.max(0, startCol - 1) },
    end: { line: Math.max(0, endLine - 1), character: Math.max(0, endCol - 1) },
  };
}

function tokenAtPosition(content: string, position: LspPosition): { word: string; range: LspRange } | null {
  const lines = content.split(/\r?\n/);
  const lineText = lines[position.line];
  if (lineText === undefined) return null;

  const isWordChar = (ch: string): boolean => /[A-Za-z0-9_$]/.test(ch);
  let idx = Math.min(Math.max(0, position.character), Math.max(0, lineText.length - 1));
  if (idx < lineText.length && !isWordChar(lineText.charAt(idx)) && idx > 0 && isWordChar(lineText.charAt(idx - 1))) {
    idx -= 1;
  }
  if (idx >= lineText.length || !isWordChar(lineText.charAt(idx))) {
    return null;
  }

  let start = idx;
  while (start > 0 && isWordChar(lineText.charAt(start - 1))) {
    start--;
  }
  let end = idx + 1;
  while (end < lineText.length && isWordChar(lineText.charAt(end))) {
    end++;
  }

  return {
    word: lineText.slice(start, end),
    range: {
      start: { line: position.line, character: start },
      end: { line: position.line, character: end },
    },
  };
}

/**
 * Validates a GAMESS or MOPAC input deck and returns LSP diagnostics.
 */
export function validateGamess(content: string, uri?: string): LspDiagnostic[] {
  const program = parseGamess(content, uri);
  const diags = lintGamess(program);

  return diags.map((d) => {
    const zeroLine = Math.max(0, d.line - 1);
    const startChar = Math.max(0, d.column - 1);
    const len = Math.max(1, d.endOffset - d.startOffset);
    return {
      range: {
        start: { line: zeroLine, character: startChar },
        end: { line: zeroLine, character: startChar + len },
      },
      severity: toLspSeverity(d.severity),
      code: d.id,
      rule: d.rule,
      source: "modelscript-gamess",
      message: d.message,
    };
  });
}

/**
 * Extracts hierarchical LSP document symbols for a GAMESS or MOPAC input file.
 */
export function getGamessDocumentSymbols(content: string, uri?: string): LspDocumentSymbol[] {
  const program = parseGamess(content, uri);
  const children: LspDocumentSymbol[] = [];

  for (const grp of program.groups) {
    const grpRange = makeRange(grp.span.line, grp.span.col, grp.span.endLine, grp.span.endCol);
    const paramChildren: LspDocumentSymbol[] = grp.params.map((p) => {
      const r = makeRange(p.span.line, p.span.col, p.span.endLine, p.span.endCol);
      return {
        name: p.name,
        detail: `${p.rawValue} (${p.valueType})`,
        kind: LspSymbolKind.Variable,
        range: r,
        selectionRange: r,
      };
    });

    if (grp.isDataBlock) {
      for (const atom of program.atoms) {
        const r = makeRange(atom.span.line, atom.span.col, atom.span.endLine, atom.span.endCol);
        paramChildren.push({
          name: `${atom.symbol}${atom.index}`,
          detail: `Z=${atom.atomicNumber}, m=${atom.atomicMass.toFixed(3)} u (×${atom.symmetryMultiplicity})`,
          kind: LspSymbolKind.Property,
          range: r,
          selectionRange: r,
        });
      }
    }

    children.push({
      name: grp.name,
      detail: grp.isDataBlock
        ? `${program.uniqueAtomCount} unique atoms (${program.effectiveAtomCount} total)`
        : `${grp.params.length} parameters`,
      kind: LspSymbolKind.Class,
      range: grpRange,
      selectionRange: grpRange,
      children: paramChildren,
    });
  }

  for (const kw of program.mopacKeywords) {
    const r = makeRange(kw.span.line, kw.span.col, kw.span.endLine, kw.span.endCol);
    children.push({
      name: kw.name,
      detail: kw.rawValue ? `=${kw.rawValue}` : "MOPAC keyword",
      kind: LspSymbolKind.Constant,
      range: r,
      selectionRange: r,
    });
  }

  if (program.groups.length === 0) {
    for (const atom of program.atoms) {
      const r = makeRange(atom.span.line, atom.span.col, atom.span.endLine, atom.span.endCol);
      children.push({
        name: `${atom.symbol}${atom.index}`,
        detail: `${atom.coordKind} (Z=${atom.atomicNumber}, m=${atom.atomicMass.toFixed(3)} u)`,
        kind: LspSymbolKind.Property,
        range: r,
        selectionRange: r,
      });
    }
  }

  const fullRange = makeRange(program.span.line, program.span.col, program.span.endLine, program.span.endCol);
  const firstLineEnd = (content.split(/\r?\n/)[0] ?? "").length;

  return [
    {
      name: program.name,
      detail: `${program.format.toUpperCase()} (${program.effectiveAtomCount} atoms, ${program.electronCount} e⁻, ${program.molecularMass.toFixed(3)} Da)`,
      kind: LspSymbolKind.Module,
      range: fullRange,
      selectionRange: {
        start: { line: 0, character: 0 },
        end: { line: 0, character: Math.max(1, firstLineEnd) },
      },
      children,
    },
  ];
}

/**
 * Provides markdown hover documentation for GAMESS namelists, parameters, MOPAC keywords, and elements.
 */
export function getGamessHover(content: string, position: LspPosition, uri?: string): LspHover | null {
  const hit = tokenAtPosition(content, position);
  if (!hit) return null;

  const upper = hit.word.toUpperCase();

  const grp = GAMESS_GROUPS.find((g) => g.keyword === upper);
  if (grp) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `**${grp.keyword}** — *${grp.detail}*\n\n${grp.doc}`,
      },
    };
  }

  const gParam = GAMESS_PARAMETERS.find((p) => p.keyword === upper);
  if (gParam) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `**${gParam.keyword}** — *${gParam.detail}*\n\n${gParam.doc}`,
      },
    };
  }

  const mopKw = MOPAC_KEYWORDS.find((k) => k.keyword === upper);
  if (mopKw) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `**${mopKw.keyword}** — *${mopKw.detail}*\n\n${mopKw.doc}`,
      },
    };
  }

  const program = parseGamess(content, uri);
  const parsedParam = program.params.find((p) => p.name === upper);
  if (parsedParam) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `**\`${parsedParam.name}\`** = \`${parsedParam.rawValue}\` (${parsedParam.valueType} in \`${parsedParam.group}\`)`,
      },
    };
  }

  const elem = lookupElement(hit.word);
  if (elem) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `**${elem.name} (\`${elem.symbol}\`)** — Atomic Number \`Z = ${elem.atomicNumber}\`, Standard Atomic Mass \`${elem.atomicMass} u\``,
      },
    };
  }

  return null;
}

/**
 * Provides LSP completion items for GAMESS namelists, parameters, MOPAC keywords, and parsed symbols.
 */
export function getGamessCompletions(content: string, position: LspPosition, uri?: string): LspCompletionItem[] {
  const items: LspCompletionItem[] = [];
  const hit = tokenAtPosition(content, position);
  const prefix = hit ? hit.word.toUpperCase() : "";
  const seen = new Set<string>();

  for (const grp of GAMESS_GROUPS) {
    if (!prefix || grp.keyword.startsWith(prefix)) {
      seen.add(grp.keyword);
      items.push({
        label: grp.keyword,
        kind: 14,
        detail: grp.detail,
        documentation: grp.doc,
      });
    }
  }

  for (const p of GAMESS_PARAMETERS) {
    if (!seen.has(p.keyword) && (!prefix || p.keyword.startsWith(prefix))) {
      seen.add(p.keyword);
      items.push({
        label: p.keyword,
        kind: 6,
        detail: p.detail,
        documentation: p.doc,
        insertText: `${p.keyword}=`,
      });
    }
  }

  for (const kw of MOPAC_KEYWORDS) {
    if (!seen.has(kw.keyword) && (!prefix || kw.keyword.startsWith(prefix))) {
      seen.add(kw.keyword);
      items.push({
        label: kw.keyword,
        kind: 14,
        detail: kw.detail,
        documentation: kw.doc,
      });
    }
  }

  const program = parseGamess(content, uri);
  for (const p of program.params) {
    if (!seen.has(p.name) && (!prefix || p.name.startsWith(prefix))) {
      seen.add(p.name);
      items.push({
        label: p.name,
        kind: 6,
        detail: `${p.group} (${p.valueType})`,
      });
    }
  }

  return items;
}
