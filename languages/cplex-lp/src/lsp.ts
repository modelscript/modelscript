// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Language Server Protocol (LSP) services for @modelscript/cplex-lp.
 *
 * Provides diagnostics (`validateCplexLp`), document outline symbols
 * (`getCplexLpDocumentSymbols`), and hover information (`getCplexLpHover`).
 */

import { getOrLoadLanguageWasmParser } from "@modelscript/dsl";
import { cstLineText, groupAllCstTokensByLine, type CstNodeLike } from "@modelscript/runtime";
import { createWasmParserSync } from "../src-gen/bindings.js";
import { lintCplexLp } from "./lints/index.js";
import { parseCplexLp } from "./parser/lp-parser.js";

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
  severity: 1 | 2 | 3 | 4; // 1 = Error, 2 = Warning, 3 = Information, 4 = Hint
  code: string;
  source: string;
  message: string;
  rule?: string | undefined;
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
    kind: "markdown" | "plaintext";
    value: string;
  };
  range?: LspRange | undefined;
}

const KEYWORD_DOCS: Record<string, string> = {
  minimize: "**Minimize** (`MIN`) — Declares a minimization objective function.",
  maximize: "**Maximize** (`MAX`) — Declares a maximization objective function.",
  min: "**MIN** (LINDO) — Shorthand for `Minimize` objective section.",
  max: "**MAX** (LINDO) — Shorthand for `Maximize` objective section.",
  subject: "**Subject To** (`ST` / `S.T.`) — Begins the linear/quadratic constraints section.",
  st: "**ST** (LINDO) — Shorthand for `Subject To` constraints section.",
  bounds: "**Bounds** — Specifies lower/upper bounds, fixed values, or `free` variables.",
  generals: "**Generals** (`General`, `Gen`) — Declares general integer decision variables.",
  binaries: "**Binaries** (`Binary`, `Bin`) — Declares 0–1 binary decision variables.",
  semis: "**Semi-Continuous** (`Semis`) — Declares variables that are either 0 or in `[lb, ub]`.",
  sos: "**SOS** — Declares Special Ordered Sets (`S1::` at most one nonzero, `S2::` at most two adjacent nonzeros).",
  free: "**free** — Removes default `[0, +inf)` bounds so a variable spans `(-inf, +inf)`.",
  gin: "**GIN** (LINDO) — Declares general integer variable(s).",
  int: "**INT** (LINDO) — Declares 0–1 binary integer variable(s).",
  slb: "**SLB** (LINDO) — Sets a Simple Lower Bound on a variable.",
  sub: "**SUB** (LINDO) — Sets a Simple Upper Bound on a variable.",
  end: "**End** — Terminates the CPLEX LP / LINDO model specification.",
};

interface CplexLpCstLine {
  row: number;
  text: string;
  startCol: number;
  endCol: number;
  tokens: CstNodeLike[];
}

function buildCplexLpCstLineMap(content: string, cstTree?: { rootNode?: unknown } | null): Map<number, CplexLpCstLine> {
  const byRow = new Map<number, CplexLpCstLine>();
  let rootNode: unknown = cstTree?.rootNode ?? null;
  if (!rootNode) {
    try {
      rootNode =
        getOrLoadLanguageWasmParser("cplex-lp", import.meta.url, createWasmParserSync).parse(content)?.rootNode ?? null;
    } catch {
      rootNode = null;
    }
  }
  if (!rootNode) return byRow;

  for (const { row, tokens } of groupAllCstTokensByLine(rootNode as CstNodeLike)) {
    const lineText = cstLineText(content, tokens);
    const first = tokens[0] as (CstNodeLike & { endPosition?: { column: number } }) | undefined;
    const last = tokens[tokens.length - 1] as (CstNodeLike & { endPosition?: { column: number } }) | undefined;
    const startCol = first?.startPosition?.column ?? 0;
    const endCol = last?.endPosition?.column ?? startCol + lineText.length;
    byRow.set(row, { row, text: lineText, startCol, endCol, tokens });
  }
  return byRow;
}

function offsetToPosition(content: string, offset: number): LspPosition {
  const clamped = Math.max(0, Math.min(offset, content.length));
  let line = 0;
  let lineStart = 0;
  for (let i = 0; i < clamped; i++) {
    if (content.charCodeAt(i) === 10) {
      line++;
      lineStart = i + 1;
    }
  }
  return { line, character: clamped - lineStart };
}

function trimmedLineRange(content: string, preferredLine?: number): LspRange {
  const lines = content.split(/\r?\n/);
  if (preferredLine !== undefined && preferredLine >= 0 && preferredLine < lines.length) {
    const raw = lines[preferredLine] ?? "";
    const lead = raw.search(/\S/);
    if (lead >= 0) {
      return {
        start: { line: preferredLine, character: lead },
        end: { line: preferredLine, character: raw.trimEnd().length },
      };
    }
  }
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? "";
    const lead = raw.search(/\S/);
    if (lead >= 0) {
      return {
        start: { line: i, character: lead },
        end: { line: i, character: raw.trimEnd().length },
      };
    }
  }
  return { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };
}

/**
 * Validates a CPLEX LP / LINDO document and returns LSP diagnostics.
 */
export function validateCplexLp(
  content: string,
  uri = "model.lp",
  cstTree?: { rootNode?: unknown } | null,
): LspDiagnostic[] {
  const model = parseCplexLp(content);
  const diags = lintCplexLp(model);
  const lineMap = buildCplexLpCstLineMap(content, cstTree);
  const rawLines = content.split(/\r?\n/);

  return diags.map((d) => {
    const lineIdx = d.location ? Math.max(0, d.location.line - 1) : 0;
    const rawLine = rawLines[lineIdx] ?? "";
    const lineEntry = lineMap.get(lineIdx);
    let range: LspRange;

    if (d.location && d.symbol) {
      const symIdx = rawLine.indexOf(d.symbol);
      if (symIdx >= 0) {
        range = {
          start: { line: lineIdx, character: symIdx },
          end: { line: lineIdx, character: symIdx + d.symbol.length },
        };
      } else if (d.location.endOffset > d.location.startOffset) {
        range = {
          start: offsetToPosition(content, d.location.startOffset),
          end: offsetToPosition(content, d.location.endOffset),
        };
      } else {
        range = trimmedLineRange(content, lineIdx);
      }
    } else if (d.location && d.location.endOffset > d.location.startOffset) {
      range = {
        start: offsetToPosition(content, d.location.startOffset),
        end: offsetToPosition(content, d.location.endOffset),
      };
    } else if (d.location) {
      const startChar = Math.max(0, d.location.column - 1);
      const endChar = Math.max(startChar, lineEntry?.endCol ?? rawLine.trimEnd().length);
      range = {
        start: { line: lineIdx, character: startChar },
        end: { line: lineIdx, character: endChar },
      };
    } else {
      range = trimmedLineRange(content);
    }

    const relatedInformation = d.relatedInformation?.map((rel) => {
      const rEnd = rel.endOffset !== undefined ? offsetToPosition(content, rel.endOffset) : undefined;
      return {
        ...rel,
        uri: rel.uri ?? uri,
        ...(rel.endLine === undefined && rEnd ? { endLine: rEnd.line + 1 } : {}),
        ...(rel.endCol === undefined && rEnd ? { endCol: rEnd.character + 1 } : {}),
      };
    });

    return {
      range,
      severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
      code: d.id,
      source: "modelscript-cplex-lp",
      message: d.message,
      ...(d.rule ? { rule: d.rule } : {}),
      ...(d.tags ? { tags: d.tags } : {}),
      ...(relatedInformation ? { relatedInformation } : {}),
    };
  });
}

/**
 * Extracts hierarchical LSP document symbols (objective, constraints, variables, SOS).
 */
export function getCplexLpDocumentSymbols(
  content: string,
  cstTree?: { rootNode?: unknown } | null,
): LspDocumentSymbol[] {
  const model = parseCplexLp(content);
  const lineMap = buildCplexLpCstLineMap(content, cstTree);

  const makeLineRange = (line1Based: number | undefined): LspRange => {
    const idx = line1Based ? Math.max(0, line1Based - 1) : 0;
    const endCol = lineMap.get(idx)?.endCol ?? 1;
    return {
      start: { line: idx, character: 0 },
      end: { line: idx, character: Math.max(1, endCol) },
    };
  };

  const symbols: LspDocumentSymbol[] = [];

  if (model.objective) {
    const r = makeLineRange(model.objective.location?.line);
    symbols.push({
      name: model.objective.name ?? model.objective.sense,
      detail: `${model.objective.sense} (${model.objective.linearTerms.length} linear terms)`,
      kind: LspSymbolKind.Function,
      range: r,
      selectionRange: r,
    });
  }

  for (const con of model.constraints) {
    const r = makeLineRange(con.location?.line);
    symbols.push({
      name: con.name,
      detail: `${con.sense} ${con.rhs}`,
      kind: LspSymbolKind.Property,
      range: r,
      selectionRange: r,
    });
  }

  for (const [varName, info] of model.variables) {
    const r = makeLineRange(info.firstLocation?.line);
    const boundStr = info.isFree ? "free" : `[${info.lower}, ${info.upper}]`;
    symbols.push({
      name: varName,
      detail: `${info.domain} ${boundStr}`,
      kind: LspSymbolKind.Variable,
      range: r,
      selectionRange: r,
    });
  }

  return symbols;
}

/**
 * Provides Markdown hover documentation for keywords, variables, and constraints.
 */
export function getCplexLpHover(
  content: string,
  position: LspPosition,
  cstTree?: { rootNode?: unknown } | null,
): LspHover | null {
  const lineMap = buildCplexLpCstLineMap(content, cstTree);
  const lineEntry = lineMap.get(position.line);
  if (!lineEntry) return null;

  let word = "";
  let start = position.character;
  let end = position.character;
  for (const tok of lineEntry.tokens) {
    const t = tok as CstNodeLike & { endPosition?: { column: number } };
    const tokText = (t.text ?? "").trim();
    if (!tokText) continue;
    const tStart = t.startPosition?.column ?? 0;
    const tEnd = t.endPosition?.column ?? tStart + tokText.length;
    if (position.character >= tStart && position.character <= tEnd) {
      word = tokText;
      start = tStart;
      end = tEnd;
      break;
    }
  }
  if (!word) return null;

  const range: LspRange = {
    start: { line: position.line, character: start },
    end: { line: position.line, character: end },
  };

  const kwDoc = KEYWORD_DOCS[word.toLowerCase()];
  if (kwDoc) {
    return {
      contents: { kind: "markdown", value: kwDoc },
      range,
    };
  }

  const model = parseCplexLp(content);

  const varInfo = model.variables.get(word);
  if (varInfo) {
    const boundStr = varInfo.isFree ? "(-∞, +∞) (free)" : `[${varInfo.lower}, ${varInfo.upper}]`;
    return {
      contents: {
        kind: "markdown",
        value: `**Variable** \`${varInfo.name}\`\n\n- Domain: \`${varInfo.domain}\`\n- Bounds: \`${boundStr}\``,
      },
      range,
    };
  }

  const con = model.constraints.find((c) => c.name === word);
  if (con) {
    return {
      contents: {
        kind: "markdown",
        value: `**Constraint** \`${con.name}\`\n\n- Sense: \`${con.sense}\`\n- RHS: \`${con.rhs}\`\n- Terms: ${con.linearTerms.length}`,
      },
      range,
    };
  }

  return null;
}

// Standard ModelScript LSP SemanticTokensLegend indices:
// 0:keyword, 1:type, 3:variable, 7:number, 8:operator, 9:comment, 12:property
// Modifiers: 1 = declaration
const SEM_KEYWORD = 0;
const SEM_TYPE = 1;
const SEM_VARIABLE = 3;
const SEM_NUMBER = 7;
const SEM_OPERATOR = 8;
const SEM_COMMENT = 9;
const SEM_PROPERTY = 12;
const MOD_DECLARATION = 1;

const SINGLE_KEYWORDS = new Set([
  "minimize",
  "minimise",
  "minimum",
  "min",
  "maximize",
  "maximise",
  "maximum",
  "max",
  "st",
  "s.t.",
  "bounds",
  "bound",
  "generals",
  "general",
  "gen",
  "binaries",
  "binary",
  "bin",
  "semis",
  "semi",
  "sos",
  "end",
  "title",
  "free",
  "slb",
  "sub",
  "gin",
  "int",
  "leave",
  "go",
  "quit",
]);

const MULTI_WORD_KW_RE = /^(?:subject[ \t]+to|such[ \t]+that|semi-continuous)(?![A-Za-z0-9_.#$@%&~])/i;
const ST_DOT_KW_RE = /^s\.t\.(?![A-Za-z0-9_.#$@%&~])/i;
const SOS_TYPE_RE = /^s[12](?=[ \t]*::)/i;
const INF_RE = /^(?:infinity|inf)(?![A-Za-z0-9_.#$@%&~])/i;
const NUM_RE = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/;
const OP_RE = /^(?:<=|>=|::|[<>=+\-*/^])/;
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_.#$@%&~]*/;
const IDENT_CHAR_RE = /[A-Za-z0-9_.#$@%&~]/;

/**
 * Computes LSP semantic tokens (`[deltaLine, deltaChar, length, tokenType, tokenModifiers]`)
 * for CPLEX LP and LINDO documents (`.lp`, `.ltx`, `.lindo`).
 */
export function getCplexLpSemanticTokens(content: string): number[] {
  if (!content) return [];

  const rawTokens: { line: number; char: number; length: number; type: number; mod: number }[] = [];
  const lines = content.split(/\r?\n/);

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx]!;
    let col = 0;

    while (col < line.length) {
      const ch = line[col]!;
      if (ch === " " || ch === "\t") {
        col++;
        continue;
      }

      if (ch === "\\" || ch === "!") {
        rawTokens.push({
          line: lineIdx,
          char: col,
          length: line.length - col,
          type: SEM_COMMENT,
          mod: 0,
        });
        break;
      }

      const rest = line.slice(col);
      const isWordStart = col === 0 || !IDENT_CHAR_RE.test(line[col - 1]!);

      if (isWordStart) {
        const multiKw = rest.match(MULTI_WORD_KW_RE);
        if (multiKw) {
          const len = multiKw[0].length;
          rawTokens.push({ line: lineIdx, char: col, length: len, type: SEM_KEYWORD, mod: 0 });
          col += len;
          continue;
        }

        const stDotKw = rest.match(ST_DOT_KW_RE);
        if (stDotKw) {
          const len = stDotKw[0].length;
          rawTokens.push({ line: lineIdx, char: col, length: len, type: SEM_KEYWORD, mod: 0 });
          col += len;
          continue;
        }

        const sosType = rest.match(SOS_TYPE_RE);
        if (sosType) {
          const len = sosType[0].length;
          rawTokens.push({ line: lineIdx, char: col, length: len, type: SEM_TYPE, mod: 0 });
          col += len;
          continue;
        }
      }

      const numMatch = rest.match(NUM_RE);
      if (numMatch) {
        const len = numMatch[0].length;
        rawTokens.push({ line: lineIdx, char: col, length: len, type: SEM_NUMBER, mod: 0 });
        col += len;
        continue;
      }

      const opMatch = rest.match(OP_RE);
      if (opMatch) {
        const len = opMatch[0].length;
        rawTokens.push({ line: lineIdx, char: col, length: len, type: SEM_OPERATOR, mod: 0 });
        col += len;
        continue;
      }

      const identMatch = rest.match(IDENT_RE);
      if (identMatch) {
        const word = identMatch[0];
        const lower = word.toLowerCase();
        const afterIdent = rest.slice(word.length);

        if (isWordStart && INF_RE.test(word)) {
          rawTokens.push({ line: lineIdx, char: col, length: word.length, type: SEM_NUMBER, mod: 0 });
        } else if (isWordStart && SINGLE_KEYWORDS.has(lower) && !/^[ \t]*(?:<=|>=|<|>|=)/.test(afterIdent)) {
          rawTokens.push({ line: lineIdx, char: col, length: word.length, type: SEM_KEYWORD, mod: 0 });
        } else if (/^[ \t]*:(?![:\d+-])/.test(afterIdent)) {
          rawTokens.push({
            line: lineIdx,
            char: col,
            length: word.length,
            type: SEM_PROPERTY,
            mod: MOD_DECLARATION,
          });
        } else {
          rawTokens.push({ line: lineIdx, char: col, length: word.length, type: SEM_VARIABLE, mod: 0 });
        }
        col += word.length;
        continue;
      }

      col++;
    }
  }

  rawTokens.sort((a, b) => a.line - b.line || a.char - b.char);

  const data: number[] = [];
  let prevLine = 0;
  let prevChar = 0;
  for (const tok of rawTokens) {
    if (tok.length <= 0) continue;
    const deltaLine = tok.line - prevLine;
    const deltaChar = deltaLine === 0 ? tok.char - prevChar : tok.char;
    if (deltaLine < 0 || deltaChar < 0) continue;
    data.push(deltaLine, deltaChar, tok.length, tok.type, tok.mod);
    prevLine = tok.line;
    prevChar = tok.char;
  }

  return data;
}
