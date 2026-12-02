// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ampl — Language Server Protocol (LSP) Services for AMPL files.
 *
 * Provides diagnostics, document symbols, usage-aware hover with docs, completions,
 * go-to-definition, find-references, safe document rename, diagnostic quickfixes
 * (M9502–M9504), canonical `.mod`/`.dat` formatting, and semantic tokens.
 */

import {
  type LspDocumentSymbol,
  type LspHover,
  type LspPosition,
  type LspRange,
  LspSymbolKind,
  type LspDiagnostic as RuntimeLspDiagnostic,
} from "@modelscript/runtime";
import { lookupAmplModelSchema } from "./catalog/library-package-adapter.js";
import { lintAmpl } from "./lints/index.js";
import { parseAmplData } from "./parser/ampl-dat-parser.js";
import { AMPL_KEYWORDS, AmplLexer } from "./parser/ampl-lexer.js";
import { parseAmplModelWithDiagnostics } from "./parser/ampl-mod-parser.js";
import type {
  AmplArcDecl,
  AmplConstraintDecl,
  AmplExpr,
  AmplFunctionDecl,
  AmplIndexing,
  AmplModel,
  AmplNodeDecl,
  AmplObjectiveDecl,
  AmplParamDecl,
  AmplProblemDecl,
  AmplSetDecl,
  AmplSuffixDecl,
  AmplTableDecl,
  AmplVarDecl,
  SourceRange,
} from "./types.js";

export {
  LspSymbolKind,
  type LspDocumentSymbol,
  type LspHover,
  type LspPosition,
  type LspRange,
} from "@modelscript/runtime";

export interface LspDiagnostic extends RuntimeLspDiagnostic {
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

// ── LSP Types for AMPL Intelligence ──

export interface AmplLspCompletionItem {
  label: string;
  kind: number;
  detail?: string | undefined;
  documentation?: string | { kind: "markdown" | "plaintext"; value: string } | undefined;
  insertText?: string | undefined;
  insertTextFormat?: 1 | 2 | undefined;
  sortText?: string | undefined;
  filterText?: string | undefined;
}

export interface AmplLspLocation {
  uri: string;
  range: LspRange;
}

export interface AmplLspTextEdit {
  range: LspRange;
  newText: string;
}

export interface AmplLspWorkspaceEdit {
  changes: Record<string, AmplLspTextEdit[]>;
}

export interface AmplLspCodeAction {
  title: string;
  kind: string;
  diagnostics?: unknown[] | undefined;
  isPreferred?: boolean | undefined;
  edit: AmplLspWorkspaceEdit;
}

export interface AmplDiagnosticInput {
  code?: string | number | undefined;
  message?: string | undefined;
  range?: LspRange | SourceRange | undefined;
}

export interface AmplLspInlayHint {
  position: LspPosition;
  label: string;
  kind?: 1 | 2 | undefined;
  paddingLeft?: boolean | undefined;
  paddingRight?: boolean | undefined;
  tooltip?: string | undefined;
}

// LSP CompletionItemKind numeric constants (matching vscode-languageserver)
const COMP_FUNCTION = 3;
const COMP_VARIABLE = 6;
const COMP_PROPERTY = 10;
const COMP_ENUM = 13;
const COMP_KEYWORD = 14;
const COMP_CONSTANT = 21;
const COMP_STRUCT = 22;

// ── Position / Offset / Range Utilities ──

function toLspRange(range?: SourceRange | undefined): LspRange {
  if (!range) {
    return {
      start: { line: 0, character: 0 },
      end: { line: 0, character: 0 },
    };
  }
  const startLine = Math.max(0, range.start.line - 1);
  const startChar = Math.max(0, range.start.column - 1);
  const endLine = Math.max(startLine, range.end.line - 1);
  const endChar =
    endLine === startLine ? Math.max(startChar + 1, range.end.column - 1) : Math.max(0, range.end.column - 1);
  return {
    start: { line: startLine, character: startChar },
    end: { line: endLine, character: endChar },
  };
}

function posToOffset(text: string, pos: LspPosition): number {
  let line = 0;
  let idx = 0;
  while (line < pos.line && idx < text.length) {
    const nl = text.indexOf("\n", idx);
    if (nl === -1) return text.length;
    idx = nl + 1;
    line++;
  }
  return Math.min(text.length, idx + Math.max(0, pos.character));
}

function isIdentStartCode(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
}

function isIdentPartCode(c: number): boolean {
  return isIdentStartCode(c) || (c >= 48 && c <= 57);
}

interface ScannedIdentifier {
  name: string;
  startOffset: number;
  endOffset: number;
  range: LspRange;
  isSuffixAccess: boolean;
}

/**
 * Scans all identifier occurrences in `text` while skipping `#` line comments,
 * `/* ... *\/` block comments, and `'...'` / `"..."` string literals.
 */
function scanAmplIdentifiers(text: string): ScannedIdentifier[] {
  const out: ScannedIdentifier[] = [];
  const len = text.length;
  let i = 0;
  let line = 0;
  let col = 0;

  while (i < len) {
    const ch = text[i]!;
    if (ch === "\n") {
      line++;
      col = 0;
      i++;
      continue;
    }
    if (ch === "#") {
      while (i < len && text[i] !== "\n") {
        i++;
        col++;
      }
      continue;
    }
    if (ch === "/" && i + 1 < len && text[i + 1] === "*") {
      i += 2;
      col += 2;
      while (i < len) {
        if (text[i] === "*" && i + 1 < len && text[i + 1] === "/") {
          i += 2;
          col += 2;
          break;
        }
        if (text[i] === "\n") {
          line++;
          col = 0;
          i++;
        } else {
          i++;
          col++;
        }
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      col++;
      while (i < len) {
        const cur = text[i]!;
        if (cur === "\\" && i + 1 < len) {
          if (text[i + 1] === "\n") {
            line++;
            col = 0;
          } else {
            col += 2;
          }
          i += 2;
          continue;
        }
        if (cur === quote) {
          i++;
          col++;
          break;
        }
        if (cur === "\n") {
          line++;
          col = 0;
        } else {
          col++;
        }
        i++;
      }
      continue;
    }

    const code = text.charCodeAt(i);
    if (isIdentStartCode(code)) {
      const startOffset = i;
      const startLine = line;
      const startCol = col;
      // Check if preceded immediately by `.` (AMPL suffix access like `x.val` or `s.t.`)
      const prevChar = i > 0 ? text[i - 1] : "";
      const prevPrevChar = i > 1 ? text[i - 2] : "";
      const isSuffixAccess = prevChar === "." && prevPrevChar !== ".";

      while (i < len && isIdentPartCode(text.charCodeAt(i))) {
        i++;
        col++;
      }
      const name = text.slice(startOffset, i);
      out.push({
        name,
        startOffset,
        endOffset: i,
        range: {
          start: { line: startLine, character: startCol },
          end: { line, character: col },
        },
        isSuffixAccess,
      });
      continue;
    }

    i++;
    col++;
  }

  return out;
}

function findIdentifierAtOffset(text: string, offset: number): ScannedIdentifier | null {
  const clamped = Math.max(0, Math.min(text.length, offset));
  const idents = scanAmplIdentifiers(text);
  for (const id of idents) {
    if (clamped >= id.startOffset && clamped <= id.endOffset) {
      // Prefer exact interior match if cursor sits between two adjacent tokens
      if (clamped < id.endOffset) return id;
      // If cursor is right at endOffset, check if no other token starts at endOffset
      return id;
    }
  }
  return null;
}

function safeParseModel(documentText: string): AmplModel | null {
  try {
    return parseAmplModelWithDiagnostics(documentText).model;
  } catch {
    return null;
  }
}

// ── Expression & Documentation Helpers ──

function formatIndexingPreview(indexing?: AmplIndexing | undefined): string {
  if (!indexing || indexing.iterators.length === 0) return "";
  const parts = indexing.iterators.map((it) => {
    const setStr = formatExprPreview(it.setExpr);
    const isSyntheticDummy = it.variables.length === 1 && it.variables[0]!.startsWith("_elem_");
    const vars =
      it.variables.length === 0 || isSyntheticDummy
        ? ""
        : it.variables.length === 1
          ? `${it.variables[0]} in `
          : `(${it.variables.join(", ")}) in `;
    const cond = it.condition ? ` : ${formatExprPreview(it.condition)}` : "";
    return `${vars}${setStr}${cond}`;
  });
  return `{${parts.join(", ")}}`;
}

function formatExprPreview(expr?: AmplExpr | undefined, depth = 0): string {
  if (!expr) return "";
  if (depth > 8) return "...";
  switch (expr.kind) {
    case "number":
      return String(expr.value);
    case "string":
      return JSON.stringify(expr.value);
    case "identifier":
      return expr.name;
    case "wildcard":
      return "*";
    case "subscript":
      return `${expr.name}[${expr.indices.map((i) => formatExprPreview(i, depth + 1)).join(", ")}]`;
    case "suffix":
      return `${formatExprPreview(expr.target, depth + 1)}.${expr.suffix}`;
    case "unary":
      return `${expr.op === "not" ? "not " : expr.op}${formatExprPreview(expr.expr, depth + 1)}`;
    case "binary":
      return `${formatExprPreview(expr.left, depth + 1)} ${expr.op} ${formatExprPreview(expr.right, depth + 1)}`;
    case "call":
      return `${expr.fn}(${expr.args.map((a) => formatExprPreview(a, depth + 1)).join(", ")})`;
    case "reduction": {
      const idx = formatIndexingPreview({ iterators: expr.iterators });
      return `${expr.reduction} ${idx} ${formatExprPreview(expr.expr, depth + 1)}`;
    }
    case "if_then_else":
      return `if ${formatExprPreview(expr.condition, depth + 1)} then ${formatExprPreview(expr.thenExpr, depth + 1)} else ${formatExprPreview(expr.elseExpr, depth + 1)}`;
    case "piecewise": {
      const bps = expr.breakpoints.map((b) => formatExprPreview(b, depth + 1)).join(", ");
      const sls = expr.slopes.map((s) => formatExprPreview(s, depth + 1)).join(", ");
      return `<<${bps}; ${sls}>> ${formatExprPreview(expr.argument, depth + 1)}`;
    }
    case "set_literal":
      return `{${expr.elements.map((e) => formatExprPreview(e, depth + 1)).join(", ")}}`;
    case "range": {
      const step = expr.step ? ` by ${formatExprPreview(expr.step, depth + 1)}` : "";
      return `${formatExprPreview(expr.start, depth + 1)}..${formatExprPreview(expr.end, depth + 1)}${step}`;
    }
    case "set_op":
      return `${formatExprPreview(expr.left, depth + 1)} ${expr.op} ${formatExprPreview(expr.right, depth + 1)}`;
  }
}

function extractLeadingDoc(lines: string[], declStartLine0: number): string | null {
  if (declStartLine0 < 0 || declStartLine0 >= lines.length) return null;

  // 1. Collect contiguous # line comments directly above declaration
  const docLines: string[] = [];
  let row = declStartLine0 - 1;
  while (row >= 0) {
    const trimmed = lines[row]!.trim();
    if (trimmed.startsWith("#")) {
      docLines.unshift(trimmed.replace(/^#+\s?/, ""));
      row--;
    } else {
      break;
    }
  }
  if (docLines.length > 0) {
    return docLines.join("\n").trim();
  }

  // 2. Check for /* ... */ block comment ending directly above declaration
  if (declStartLine0 > 0 && lines[declStartLine0 - 1]!.trim().endsWith("*/")) {
    const block: string[] = [];
    for (let r = declStartLine0 - 1; r >= 0; r--) {
      const cur = lines[r]!;
      block.unshift(cur);
      if (cur.includes("/*")) break;
    }
    const joined = block
      .join("\n")
      .replace(/^\s*\/\*+\s?/, "")
      .replace(/\s*\*+\/\s*$/, "")
      .split("\n")
      .map((l) => l.replace(/^\s*\*\s?/, "").trimEnd())
      .join("\n")
      .trim();
    if (joined) return joined;
  }

  // 3. Fallback: inline trailing # comment on the declaration line itself
  const declLine = lines[declStartLine0]!;
  let inQuote: string | null = null;
  for (let c = 0; c < declLine.length; c++) {
    const ch = declLine[c]!;
    if (inQuote) {
      if (ch === "\\" && c + 1 < declLine.length) {
        c++;
      } else if (ch === inQuote) {
        inQuote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
    } else if (ch === "#") {
      const inline = declLine.slice(c + 1).trim();
      return inline || null;
    }
  }

  return null;
}

function formatDeclBounds(lb?: AmplExpr | undefined, ub?: AmplExpr | undefined): string[] {
  const parts: string[] = [];
  if (lb) parts.push(`>= ${formatExprPreview(lb)}`);
  if (ub) parts.push(`<= ${formatExprPreview(ub)}`);
  return parts;
}

type ResolvedDecl =
  | { kind: "set"; decl: AmplSetDecl }
  | { kind: "param"; decl: AmplParamDecl }
  | { kind: "var"; decl: AmplVarDecl }
  | { kind: "objective"; decl: AmplObjectiveDecl }
  | { kind: "constraint"; decl: AmplConstraintDecl }
  | { kind: "node"; decl: AmplNodeDecl }
  | { kind: "arc"; decl: AmplArcDecl }
  | { kind: "function"; decl: AmplFunctionDecl }
  | { kind: "table"; decl: AmplTableDecl }
  | { kind: "problem"; decl: AmplProblemDecl }
  | { kind: "suffix"; decl: AmplSuffixDecl };

function resolveModelSymbol(model: AmplModel, name: string): ResolvedDecl | null {
  const setDecl = model.sets.get(name);
  if (setDecl) return { kind: "set", decl: setDecl };

  const paramDecl = model.params.get(name);
  if (paramDecl) return { kind: "param", decl: paramDecl };

  const varDecl = model.vars.get(name);
  if (varDecl) return { kind: "var", decl: varDecl };

  const objDecl = model.objectives.get(name);
  if (objDecl) return { kind: "objective", decl: objDecl };

  const conDecl = model.constraints.get(name);
  if (conDecl) return { kind: "constraint", decl: conDecl };

  const nodeDecl = model.nodes?.get(name);
  if (nodeDecl) return { kind: "node", decl: nodeDecl };

  const arcDecl = model.arcs?.get(name);
  if (arcDecl) return { kind: "arc", decl: arcDecl };

  const fnDecl = model.functions?.get(name);
  if (fnDecl) return { kind: "function", decl: fnDecl };

  const tblDecl = model.tables?.get(name);
  if (tblDecl) return { kind: "table", decl: tblDecl };

  const probDecl = model.problems?.get(name);
  if (probDecl) return { kind: "problem", decl: probDecl };

  const sufDecl = model.suffixes?.get(name);
  if (sufDecl) return { kind: "suffix", decl: sufDecl };

  return null;
}

function getDeclTargetRange(resolved: ResolvedDecl, documentText: string): LspRange | null {
  const decl = resolved.decl;
  if ("nameRange" in decl && decl.nameRange) {
    return toLspRange(decl.nameRange);
  }
  if (decl.range) {
    // Locate exact identifier token inside the declaration range
    const fullRange = toLspRange(decl.range);
    const startOff = posToOffset(documentText, fullRange.start);
    const endOff = posToOffset(documentText, fullRange.end);
    const idents = scanAmplIdentifiers(documentText);
    const nameHit = idents.find(
      (id) => !id.isSuffixAccess && id.name === decl.name && id.startOffset >= startOff && id.endOffset <= endOff,
    );
    if (nameHit) return nameHit.range;
    return fullRange;
  }
  return null;
}

function formatDeclHoverMarkdown(resolved: ResolvedDecl, lines: string[]): string {
  const startLine0 = resolved.decl.range ? Math.max(0, resolved.decl.range.start.line - 1) : -1;
  const doc = startLine0 >= 0 ? extractLeadingDoc(lines, startLine0) : null;
  const details: string[] = [];
  let header = "";
  let sig = "";

  switch (resolved.kind) {
    case "set": {
      const d = resolved.decl;
      const idx = formatIndexingPreview(d.indexing);
      const mods: string[] = [];
      if (d.dimen > 1) mods.push(`dimen ${d.dimen}`);
      if (d.circular) mods.push("circular");
      else if (d.ordered) mods.push("ordered");
      if (d.within) mods.push(`within ${formatExprPreview(d.within)}`);
      if (d.default) mods.push(`default ${formatExprPreview(d.default)}`);
      if (d.assignExpr) mods.push(`:= ${formatExprPreview(d.assignExpr)}`);
      sig = `set ${d.name}${idx ? ` ${idx}` : ""}${mods.length ? ` ${mods.join(", ")}` : ""};`;
      header = `**AMPL Set** \`${d.name}\``;
      details.push(`- **Type**: \`set\` (dimen ${d.dimen}${d.circular ? ", circular" : d.ordered ? ", ordered" : ""})`);
      if (idx) details.push(`- **Indexing**: \`${idx}\``);
      if (d.within) details.push(`- **Within**: \`${formatExprPreview(d.within)}\``);
      if (d.default) details.push(`- **Default**: \`${formatExprPreview(d.default)}\``);
      break;
    }
    case "param": {
      const d = resolved.decl;
      const idx = formatIndexingPreview(d.indexing);
      const bounds = formatDeclBounds(d.lowerBound, d.upperBound);
      const mods: string[] = [];
      if (d.type !== "real") mods.push(d.type);
      mods.push(...bounds);
      if (d.default) mods.push(`default ${formatExprPreview(d.default)}`);
      if (d.assignExpr) mods.push(`:= ${formatExprPreview(d.assignExpr)}`);
      sig = `param ${d.name}${idx ? ` ${idx}` : ""}${mods.length ? ` ${mods.join(", ")}` : ""};`;
      header = `**AMPL Parameter** \`${d.name}\``;
      details.push(`- **Type**: \`${d.type}\``);
      if (idx) details.push(`- **Indexing**: \`${idx}\``);
      if (bounds.length > 0) details.push(`- **Bounds**: \`${bounds.join(", ")}\``);
      if (d.default) details.push(`- **Default**: \`${formatExprPreview(d.default)}\``);
      if (d.assignExpr) details.push(`- **Value**: \`${formatExprPreview(d.assignExpr)}\``);
      break;
    }
    case "var": {
      const d = resolved.decl;
      const idx = formatIndexingPreview(d.indexing);
      const bounds = formatDeclBounds(d.lowerBound, d.upperBound);
      const mods: string[] = [];
      if (d.type !== "continuous") mods.push(d.type);
      mods.push(...bounds);
      if (d.initial) mods.push(`:= ${formatExprPreview(d.initial)}`);
      if (d.definedExpr) mods.push(`= ${formatExprPreview(d.definedExpr)}`);
      sig = `var ${d.name}${idx ? ` ${idx}` : ""}${mods.length ? ` ${mods.join(", ")}` : ""};`;
      header = `**AMPL Decision Variable** \`${d.name}\``;
      details.push(`- **Type**: \`${d.type}\``);
      if (idx) details.push(`- **Indexing**: \`${idx}\``);
      if (bounds.length > 0) details.push(`- **Bounds**: \`${bounds.join(", ")}\``);
      if (d.initial) details.push(`- **Initial**: \`${formatExprPreview(d.initial)}\``);
      if (d.definedExpr) details.push(`- **Defined**: \`${formatExprPreview(d.definedExpr)}\``);
      break;
    }
    case "objective": {
      const d = resolved.decl;
      const idx = formatIndexingPreview(d.indexing);
      const exprStr = formatExprPreview(d.expr);
      sig = `${d.direction} ${d.name}${idx ? ` ${idx}` : ""}: ${exprStr};`;
      header = `**AMPL Objective (${d.direction})** \`${d.name}\``;
      details.push(`- **Sense**: \`${d.direction}\``);
      if (idx) details.push(`- **Indexing**: \`${idx}\``);
      break;
    }
    case "constraint": {
      const d = resolved.decl;
      const idx = formatIndexingPreview(d.indexing);
      const rhsUpper = d.rhsUpper ? ` <= ${formatExprPreview(d.rhsUpper)}` : "";
      const comp = d.complements
        ? ` complements ${formatExprPreview(d.complements.lhs)} ${d.complements.operator} ${formatExprPreview(d.complements.rhs)}`
        : "";
      sig = `subject to ${d.name}${idx ? ` ${idx}` : ""}: ${formatExprPreview(d.lhs)} ${d.operator} ${formatExprPreview(d.rhs)}${rhsUpper}${comp};`;
      header = `**AMPL Constraint** \`${d.name}\``;
      details.push(`- **Operator**: \`${d.rhsUpper ? `double-sided (${d.operator})` : d.operator}\``);
      if (idx) details.push(`- **Indexing**: \`${idx}\``);
      break;
    }
    case "node": {
      const d = resolved.decl;
      const idx = formatIndexingPreview(d.indexing);
      sig = `node ${d.name}${idx ? ` ${idx}` : ""};`;
      header = `**AMPL Network Node** \`${d.name}\``;
      if (idx) details.push(`- **Indexing**: \`${idx}\``);
      break;
    }
    case "arc": {
      const d = resolved.decl;
      const idx = formatIndexingPreview(d.indexing);
      const bounds = formatDeclBounds(d.lowerBound, d.upperBound);
      sig = `arc ${d.name}${idx ? ` ${idx}` : ""}${bounds.length ? ` ${bounds.join(", ")}` : ""};`;
      header = `**AMPL Network Arc** \`${d.name}\``;
      if (idx) details.push(`- **Indexing**: \`${idx}\``);
      if (bounds.length > 0) details.push(`- **Bounds**: \`${bounds.join(", ")}\``);
      break;
    }
    case "function": {
      const d = resolved.decl;
      sig = `function ${d.name}(${d.params.join(", ")}) = ${formatExprPreview(d.body)};`;
      header = `**AMPL Function** \`${d.name}\``;
      break;
    }
    case "table": {
      const d = resolved.decl;
      sig = `table ${d.name} ${d.mode} "${d.driver}" "${d.filePath}";`;
      header = `**AMPL Table (${d.mode})** \`${d.name}\``;
      break;
    }
    case "problem": {
      const d = resolved.decl;
      sig = `problem ${d.name}: ${d.elements.join(", ")};`;
      header = `**AMPL Subproblem** \`${d.name}\``;
      break;
    }
    case "suffix": {
      const d = resolved.decl;
      sig = `suffix ${d.name} ${d.direction}, ${d.datatype};`;
      header = `**AMPL Suffix** \`.${d.name}\``;
      details.push(`- **Direction**: \`${d.direction}\`, **Type**: \`${d.datatype}\``);
      break;
    }
  }

  const sections = [header, `\`\`\`ampl\n${sig}\n\`\`\``];
  if (details.length > 0) sections.push(details.join("\n"));
  if (doc) sections.push(doc);
  return sections.join("\n\n");
}

// ── Built-in Function & Keyword Catalogs ──

const AMPL_BUILTIN_DOCS: Record<string, { sig: string; doc: string; category: "reduction" | "math" }> = {
  sum: { sig: "sum {i in S} expr", doc: "Summation reduction over an indexing set.", category: "reduction" },
  prod: { sig: "prod {i in S} expr", doc: "Product reduction over an indexing set.", category: "reduction" },
  min: {
    sig: "min(a, b, ...) | min {i in S} expr",
    doc: "Minimum value over arguments or an indexing set.",
    category: "reduction",
  },
  max: {
    sig: "max(a, b, ...) | max {i in S} expr",
    doc: "Maximum value over arguments or an indexing set.",
    category: "reduction",
  },
  forall: {
    sig: "forall {i in S} condition",
    doc: "Universal quantifier returning 1 iff condition holds for all elements.",
    category: "reduction",
  },
  exists: {
    sig: "exists {i in S} condition",
    doc: "Existential quantifier returning 1 iff condition holds for at least one element.",
    category: "reduction",
  },
  count: {
    sig: "count {i in S} condition",
    doc: "Counts the number of elements in S satisfying condition.",
    category: "reduction",
  },
  numberof: {
    sig: "numberof val in ({i in S} expr)",
    doc: "Counts occurrences of val in an indexed expression.",
    category: "reduction",
  },
  abs: { sig: "abs(x)", doc: "Absolute value |x|.", category: "math" },
  sqrt: { sig: "sqrt(x)", doc: "Square root of x (x >= 0).", category: "math" },
  exp: { sig: "exp(x)", doc: "Natural exponential e^x.", category: "math" },
  log: { sig: "log(x)", doc: "Natural logarithm ln(x) (x > 0).", category: "math" },
  ln: { sig: "ln(x)", doc: "Natural logarithm ln(x) (x > 0).", category: "math" },
  log10: { sig: "log10(x)", doc: "Base-10 logarithm log10(x) (x > 0).", category: "math" },
  sin: { sig: "sin(x)", doc: "Sine of x (radians).", category: "math" },
  cos: { sig: "cos(x)", doc: "Cosine of x (radians).", category: "math" },
  tan: { sig: "tan(x)", doc: "Tangent of x (radians).", category: "math" },
  asin: { sig: "asin(x)", doc: "Arcsine of x in [-pi/2, pi/2].", category: "math" },
  acos: { sig: "acos(x)", doc: "Arccosine of x in [0, pi].", category: "math" },
  atan: { sig: "atan(x)", doc: "Arctangent of x in (-pi/2, pi/2).", category: "math" },
  sinh: { sig: "sinh(x)", doc: "Hyperbolic sine of x.", category: "math" },
  cosh: { sig: "cosh(x)", doc: "Hyperbolic cosine of x.", category: "math" },
  tanh: { sig: "tanh(x)", doc: "Hyperbolic tangent of x.", category: "math" },
  ceil: { sig: "ceil(x)", doc: "Smallest integer >= x.", category: "math" },
  floor: { sig: "floor(x)", doc: "Largest integer <= x.", category: "math" },
  round: { sig: "round(x, d)", doc: "Rounds x to d decimal places.", category: "math" },
  trunc: { sig: "trunc(x, d)", doc: "Truncates x toward zero.", category: "math" },
  erf: { sig: "erf(x)", doc: "Gauss error function erf(x).", category: "math" },
  erfc: { sig: "erfc(x)", doc: "Complementary error function 1 - erf(x).", category: "math" },
  gamma: { sig: "gamma(x)", doc: "Euler Gamma function Gamma(x).", category: "math" },
  lgamma: { sig: "lgamma(x)", doc: "Natural logarithm of |Gamma(x)|.", category: "math" },
  bessel_j0: { sig: "bessel_j0(x)", doc: "Bessel function of the first kind J_0(x).", category: "math" },
  bessel_j1: { sig: "bessel_j1(x)", doc: "Bessel function of the first kind J_1(x).", category: "math" },
  bessel_y0: { sig: "bessel_y0(x)", doc: "Bessel function of the second kind Y_0(x).", category: "math" },
  bessel_y1: { sig: "bessel_y1(x)", doc: "Bessel function of the second kind Y_1(x).", category: "math" },
  normal: {
    sig: "normal(x, mu, sigma)",
    doc: "Normal distribution CDF at x with mean mu and std sigma.",
    category: "math",
  },
  normal01: { sig: "normal01(x)", doc: "Standard normal distribution CDF Phi(x).", category: "math" },
  normal_pdf: {
    sig: "normal_pdf(x, mu, sigma)",
    doc: "Normal distribution PDF at x with mean mu and std sigma.",
    category: "math",
  },
};

const AMPL_SUFFIX_DOCS: Record<string, string> = {
  val: "Primal optimal value of variable.",
  rc: "Reduced cost (dual multiplier for variable bounds).",
  lb: "Lower bound of variable or constraint.",
  ub: "Upper bound of variable or constraint.",
  init: "Initial starting guess for variable.",
  relax: "Relaxed value of integer/binary variable.",
  body: "Evaluated left-hand-side body of constraint.",
  dual: "Dual value (shadow price / Lagrange multiplier) of constraint.",
  slack: "Minimum distance to active constraint bound.",
  status: "Simplex basis status (basic, low, upp, super, fixed).",
};

const AMPL_COMPLETION_KEYWORDS: Array<{ label: string; detail: string; insertText?: string }> = [
  { label: "set", detail: "Declare an index set" },
  { label: "param", detail: "Declare a model parameter" },
  { label: "var", detail: "Declare a decision variable" },
  { label: "minimize", detail: "Declare a minimization objective" },
  { label: "maximize", detail: "Declare a maximization objective" },
  { label: "subject to", detail: "Declare a constraint" },
  { label: "s.t.", detail: "Shorthand for subject to" },
  { label: "node", detail: "Declare a network flow node" },
  { label: "arc", detail: "Declare a network flow arc" },
  { label: "in", detail: "Set membership operator" },
  { label: "within", detail: "Subset constraint on set declaration" },
  { label: "default", detail: "Default value for parameter or set" },
  { label: "dimen", detail: "Tuple arity of a set" },
  { label: "ordered", detail: "Ordered set qualifier" },
  { label: "circular", detail: "Circularly ordered set qualifier" },
  { label: "binary", detail: "Binary {0, 1} variable or parameter qualifier" },
  { label: "integer", detail: "Integer variable or parameter qualifier" },
  { label: "semicont", detail: "Semi-continuous variable qualifier" },
  { label: "semiint", detail: "Semi-integer variable qualifier" },
  { label: "symbolic", detail: "Symbolic (string) parameter qualifier" },
  { label: "if", detail: "Conditional expression" },
  { label: "then", detail: "Conditional then branch" },
  { label: "else", detail: "Conditional else branch" },
  { label: "and", detail: "Logical conjunction" },
  { label: "or", detail: "Logical disjunction" },
  { label: "not", detail: "Logical negation" },
  { label: "union", detail: "Set union operator" },
  { label: "inter", detail: "Set intersection operator" },
  { label: "diff", detail: "Set difference operator" },
  { label: "symdiff", detail: "Symmetric set difference operator" },
  { label: "cross", detail: "Cartesian product of sets" },
  { label: "by", detail: "Step size for arithmetic range" },
  { label: "mod", detail: "Modulo operator" },
  { label: "div", detail: "Integer division operator" },
  { label: "complements", detail: "MPEC complementarity constraint operator" },
  { label: "table", detail: "Declarative external data table" },
  { label: "check", detail: "Model consistency check assertion" },
  { label: "function", detail: "User-defined algebraic function" },
  { label: "problem", detail: "Named subproblem definition" },
  { label: "suffix", detail: "Custom suffix declaration" },
  { label: "solve", detail: "Invoke optimization solver" },
  { label: "display", detail: "Display variable/parameter values" },
  { label: "printf", detail: "Formatted output statement" },
  { label: "let", detail: "Imperative parameter/value assignment" },
  { label: "fix", detail: "Fix variable to value" },
  { label: "unfix", detail: "Unfix previously fixed variable" },
  { label: "drop", detail: "Temporarily drop a constraint" },
  { label: "restore", detail: "Restore a dropped constraint" },
  { label: "objective", detail: "Select active objective" },
  { label: "reset", detail: "Reset model or data state" },
  { label: "option", detail: "Configure AMPL or solver option" },
  { label: "include", detail: "Include another AMPL source file" },
  { label: "model", detail: "Load AMPL .mod file" },
  { label: "data", detail: "Load AMPL .dat file" },
  { label: "for", detail: "Imperative loop over indexing set" },
  { label: "repeat", detail: "Imperative repeat loop" },
  { label: "while", detail: "While loop condition" },
  { label: "until", detail: "Until loop condition" },
  { label: "break", detail: "Exit enclosing loop" },
  { label: "continue", detail: "Continue to next loop iteration" },
  { label: "from", detail: "Network arc origin node" },
  { label: "to", detail: "Network arc destination node" },
  { label: "obj", detail: "Column-wise objective coefficient" },
  { label: "coeff", detail: "Column-wise constraint coefficient" },
  { label: "to_come", detail: "Column-wise placeholder" },
  { label: "net_in", detail: "Network node net inflow" },
  { label: "net_out", detail: "Network node net outflow" },
  { label: "Infinity", detail: "Positive infinity constant" },
];

// ── Diagnostics & Symbols ──

function isDatDocument(documentText: string, documentUri?: string): boolean {
  if (documentUri?.toLowerCase().endsWith(".dat")) return true;
  return isLikelyDatFile(documentText);
}

export function getAmplDiagnostics(documentText: string, documentUri?: string): LspDiagnostic[] {
  if (isDatDocument(documentText, documentUri)) {
    try {
      parseAmplData(documentText);
      return [];
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const lines = documentText.split(/\r?\n/);
      const locMatch = /at line (\d+), column (\d+)/i.exec(msg);
      let range: LspRange;
      if (locMatch) {
        const line = Math.max(0, Number(locMatch[1]) - 1);
        const char = Math.max(0, Number(locMatch[2]) - 1);
        const rawLine = lines[line] ?? "";
        const rest = rawLine.slice(char);
        const tokMatch = /^\S+/.exec(rest);
        const endChar = tokMatch ? char + tokMatch[0].length : Math.max(char, rawLine.trimEnd().length);
        range = {
          start: { line, character: char },
          end: { line, character: endChar },
        };
      } else {
        range = { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };
        for (let i = 0; i < lines.length; i++) {
          const match = /\S+/.exec(lines[i] ?? "");
          if (match) {
            range = {
              start: { line: i, character: match.index },
              end: { line: i, character: match.index + match[0].length },
            };
            break;
          }
        }
      }
      return [
        {
          range,
          severity: 1,
          code: "M9501",
          rule: "parse-error",
          source: "ampl",
          message: msg,
        },
      ];
    }
  }

  try {
    const { model, errors } = parseAmplModelWithDiagnostics(documentText);
    const out: LspDiagnostic[] = errors.map((err) => ({
      range: toLspRange(err.range),
      severity: 1,
      code: "M9501",
      rule: "syntax-error",
      source: "ampl",
      message: err.message,
    }));

    const diags = lintAmpl(model);
    for (const d of diags) {
      const relatedInformation = d.relatedInformation?.map((rel) => ({
        ...rel,
        ...((rel.uri ?? documentUri) ? { uri: rel.uri ?? documentUri } : {}),
      }));
      out.push({
        range: toLspRange(d.range),
        severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
        code: `M${d.code}`,
        source: "ampl",
        message: d.message,
        ...(d.rule ? { rule: d.rule } : {}),
        ...(d.tags ? { tags: d.tags } : {}),
        ...(relatedInformation ? { relatedInformation } : {}),
      });
    }
    return out;
  } catch (err) {
    const lines = documentText.split(/\r?\n/);
    let range = { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };
    for (let i = 0; i < lines.length; i++) {
      const match = /\S+/.exec(lines[i] ?? "");
      if (match) {
        range = {
          start: { line: i, character: match.index },
          end: { line: i, character: match.index + match[0].length },
        };
        break;
      }
    }
    return [
      {
        range,
        severity: 1,
        code: "M9501",
        rule: "parse-error",
        source: "ampl",
        message: err instanceof Error ? err.message : String(err),
      },
    ];
  }
}

export function validateAmpl(documentText: string, documentUri?: string): LspDiagnostic[] {
  return getAmplDiagnostics(documentText, documentUri);
}

export function getAmplDocumentSymbols(input: string | AmplModel, documentUri?: string): LspDocumentSymbol[] {
  if (typeof input === "string" && isDatDocument(input, documentUri)) {
    try {
      const data = parseAmplData(input);
      const symbols: LspDocumentSymbol[] = [];
      const zeroRange: LspRange = { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };
      for (const [name, elems] of data.sets.entries()) {
        symbols.push({
          name,
          detail: `set data (${elems.length} items)`,
          kind: LspSymbolKind.Array,
          range: zeroRange,
          selectionRange: zeroRange,
        });
      }
      for (const [name, entries] of data.params.entries()) {
        symbols.push({
          name,
          detail: `param data (${entries.size} entries)`,
          kind: LspSymbolKind.Constant,
          range: zeroRange,
          selectionRange: zeroRange,
        });
      }
      return symbols;
    } catch {
      return [];
    }
  }

  let model: AmplModel;
  try {
    model = typeof input === "string" ? parseAmplModelWithDiagnostics(input).model : input;
  } catch {
    return [];
  }
  const symbols: LspDocumentSymbol[] = [];

  // Sets
  for (const [name, decl] of model.sets.entries()) {
    const r = toLspRange(decl.range);
    symbols.push({
      name,
      detail: `set (dimen ${decl.dimen})`,
      kind: LspSymbolKind.Array,
      range: r,
      selectionRange: decl.nameRange ? toLspRange(decl.nameRange) : r,
    });
  }

  // Params
  for (const [name, decl] of model.params.entries()) {
    const r = toLspRange(decl.range);
    symbols.push({
      name,
      detail: `param (${decl.type})`,
      kind: LspSymbolKind.Constant,
      range: r,
      selectionRange: decl.nameRange ? toLspRange(decl.nameRange) : r,
    });
  }

  // Vars
  for (const [name, decl] of model.vars.entries()) {
    const r = toLspRange(decl.range);
    symbols.push({
      name,
      detail: `var (${decl.type})`,
      kind: LspSymbolKind.Variable,
      range: r,
      selectionRange: decl.nameRange ? toLspRange(decl.nameRange) : r,
    });
  }

  // Objectives
  for (const [name, decl] of model.objectives.entries()) {
    const r = toLspRange(decl.range);
    symbols.push({
      name,
      detail: `${decl.direction} objective`,
      kind: LspSymbolKind.Function,
      range: r,
      selectionRange: decl.nameRange ? toLspRange(decl.nameRange) : r,
    });
  }

  // Constraints
  for (const [name, decl] of model.constraints.entries()) {
    const r = toLspRange(decl.range);
    symbols.push({
      name,
      detail: `constraint (${decl.operator})`,
      kind: LspSymbolKind.Property,
      range: r,
      selectionRange: decl.nameRange ? toLspRange(decl.nameRange) : r,
    });
  }

  return symbols;
}

// ── Hover (Declarations + Usages + Built-ins + Docs) ──

export function getAmplHover(documentText: string, pos: LspPosition): LspHover | null {
  if (!documentText) return null;
  const offset = posToOffset(documentText, pos);
  const ident = findIdentifierAtOffset(documentText, offset);
  const model = safeParseModel(documentText);
  const lines = documentText.split(/\r?\n/);

  if (ident) {
    // 1. Suffix access (e.g. `x.val`, `Supply.dual`)
    if (ident.isSuffixAccess) {
      const lower = ident.name.toLowerCase();
      const builtInSuffix = AMPL_SUFFIX_DOCS[lower];
      if (builtInSuffix) {
        return {
          contents: {
            kind: "markdown",
            value: `**AMPL Suffix** \`.${ident.name}\`\n\n${builtInSuffix}`,
          },
          range: ident.range,
        };
      }
      const customSuf = model?.suffixes?.get(ident.name);
      if (customSuf) {
        return {
          contents: {
            kind: "markdown",
            value: formatDeclHoverMarkdown({ kind: "suffix", decl: customSuf }, lines),
          },
          range: ident.range,
        };
      }
    }

    // 2. Declared symbol (works on BOTH declarations and usages!)
    if (model) {
      const resolved = resolveModelSymbol(model, ident.name);
      if (resolved) {
        return {
          contents: {
            kind: "markdown",
            value: formatDeclHoverMarkdown(resolved, lines),
          },
          range: ident.range,
        };
      }
    }

    // 3. Built-in AMPL reduction or math function
    const lower = ident.name.toLowerCase();
    const builtin = AMPL_BUILTIN_DOCS[lower];
    if (builtin) {
      const label = builtin.category === "reduction" ? "AMPL Reduction Operator" : "AMPL Built-in Function";
      return {
        contents: {
          kind: "markdown",
          value: `**${label}** \`${ident.name}\`\n\n\`\`\`ampl\n${builtin.sig}\n\`\`\`\n\n${builtin.doc}`,
        },
        range: ident.range,
      };
    }

    // 4. AMPL keyword
    const kwEntry = AMPL_COMPLETION_KEYWORDS.find((k) => k.label.toLowerCase() === lower);
    if (kwEntry) {
      return {
        contents: {
          kind: "markdown",
          value: `**AMPL Keyword** \`${kwEntry.label}\`\n\n${kwEntry.detail}.`,
        },
        range: ident.range,
      };
    }

    // 5. Standard library schema fallback
    const stdSchema = lookupAmplModelSchema(ident.name);
    if (stdSchema) {
      return {
        contents: {
          kind: "markdown",
          value: `**AMPL Standard Library Model** \`${stdSchema.name}\`\n\n${stdSchema.description}`,
        },
        range: ident.range,
      };
    }
  }

  // Fallback: check declaration bounding ranges if cursor is on declaration punctuation
  if (model) {
    const symbols = getAmplDocumentSymbols(model);
    for (const s of symbols) {
      if (
        pos.line >= s.range.start.line &&
        pos.line <= s.range.end.line &&
        (pos.line > s.range.start.line || pos.character >= s.range.start.character) &&
        (pos.line < s.range.end.line || pos.character <= s.range.end.character)
      ) {
        const resolved = resolveModelSymbol(model, s.name);
        if (resolved) {
          return {
            contents: {
              kind: "markdown",
              value: formatDeclHoverMarkdown(resolved, lines),
            },
            range: s.range,
          };
        }
      }
    }
  }

  return null;
}

// ── Completions ──

export function getAmplCompletions(content: string, offset: number = content.length): AmplLspCompletionItem[] {
  const clamped = Math.max(0, Math.min(content.length, offset));

  // Extract partial identifier prefix immediately preceding cursor
  let prefixStart = clamped;
  while (prefixStart > 0 && isIdentPartCode(content.charCodeAt(prefixStart - 1))) {
    prefixStart--;
  }
  const prefix = content.slice(prefixStart, clamped);
  const lowerPrefix = prefix.toLowerCase();

  // Check for suffix completion immediately after `.` (e.g. `x.` or `Supply.du`)
  const isSuffixContext =
    prefixStart > 0 && content[prefixStart - 1] === "." && !(prefixStart > 1 && content[prefixStart - 2] === ".");

  const model = safeParseModel(content);
  const lines = content.split(/\r?\n/);

  if (isSuffixContext) {
    const suffixItems: AmplLspCompletionItem[] = [];
    for (const [name, doc] of Object.entries(AMPL_SUFFIX_DOCS)) {
      if (!lowerPrefix || name.startsWith(lowerPrefix)) {
        suffixItems.push({
          label: name,
          kind: COMP_PROPERTY,
          detail: "AMPL suffix",
          documentation: { kind: "markdown", value: doc },
          sortText: `0_${name}`,
        });
      }
    }
    if (model?.suffixes) {
      for (const [name, decl] of model.suffixes.entries()) {
        if (!lowerPrefix || name.toLowerCase().startsWith(lowerPrefix)) {
          suffixItems.push({
            label: name,
            kind: COMP_PROPERTY,
            detail: `custom suffix (${decl.direction}, ${decl.datatype})`,
            sortText: `0_${name}`,
          });
        }
      }
    }
    return suffixItems;
  }

  const items: AmplLspCompletionItem[] = [];
  const seen = new Set<string>();

  const pushItem = (item: AmplLspCompletionItem) => {
    if (seen.has(item.label)) return;
    if (lowerPrefix && !item.label.toLowerCase().startsWith(lowerPrefix)) return;
    seen.add(item.label);
    items.push(item);
  };

  // 1. Declared document symbols (highest priority: sortText "0_...")
  if (model) {
    for (const [name, decl] of model.sets.entries()) {
      const idx = formatIndexingPreview(decl.indexing);
      pushItem({
        label: name,
        kind: COMP_ENUM,
        detail: `set${idx ? ` ${idx}` : ""} (dimen ${decl.dimen})`,
        documentation: { kind: "markdown", value: formatDeclHoverMarkdown({ kind: "set", decl }, lines) },
        sortText: `0_set_${name}`,
      });
    }
    for (const [name, decl] of model.params.entries()) {
      const idx = formatIndexingPreview(decl.indexing);
      pushItem({
        label: name,
        kind: COMP_CONSTANT,
        detail: `param (${decl.type})${idx ? ` ${idx}` : ""}`,
        documentation: { kind: "markdown", value: formatDeclHoverMarkdown({ kind: "param", decl }, lines) },
        sortText: `0_param_${name}`,
      });
    }
    for (const [name, decl] of model.vars.entries()) {
      const idx = formatIndexingPreview(decl.indexing);
      const bounds = formatDeclBounds(decl.lowerBound, decl.upperBound).join(", ");
      pushItem({
        label: name,
        kind: COMP_VARIABLE,
        detail: `var (${decl.type})${idx ? ` ${idx}` : ""}${bounds ? ` ${bounds}` : ""}`,
        documentation: { kind: "markdown", value: formatDeclHoverMarkdown({ kind: "var", decl }, lines) },
        sortText: `0_var_${name}`,
      });
    }
    for (const [name, decl] of model.objectives.entries()) {
      pushItem({
        label: name,
        kind: COMP_FUNCTION,
        detail: `${decl.direction} objective`,
        documentation: { kind: "markdown", value: formatDeclHoverMarkdown({ kind: "objective", decl }, lines) },
        sortText: `0_obj_${name}`,
      });
    }
    for (const [name, decl] of model.constraints.entries()) {
      const idx = formatIndexingPreview(decl.indexing);
      pushItem({
        label: name,
        kind: COMP_PROPERTY,
        detail: `constraint${idx ? ` ${idx}` : ""} (${decl.operator})`,
        documentation: { kind: "markdown", value: formatDeclHoverMarkdown({ kind: "constraint", decl }, lines) },
        sortText: `0_con_${name}`,
      });
    }
    if (model.functions) {
      for (const [name, decl] of model.functions.entries()) {
        pushItem({
          label: name,
          kind: COMP_FUNCTION,
          detail: `function(${decl.params.join(", ")})`,
          documentation: { kind: "markdown", value: formatDeclHoverMarkdown({ kind: "function", decl }, lines) },
          sortText: `0_fn_${name}`,
        });
      }
    }
    if (model.nodes) {
      for (const [name, decl] of model.nodes.entries()) {
        pushItem({
          label: name,
          kind: COMP_STRUCT,
          detail: "network node",
          documentation: { kind: "markdown", value: formatDeclHoverMarkdown({ kind: "node", decl }, lines) },
          sortText: `0_node_${name}`,
        });
      }
    }
    if (model.arcs) {
      for (const [name, decl] of model.arcs.entries()) {
        pushItem({
          label: name,
          kind: COMP_STRUCT,
          detail: "network arc",
          documentation: { kind: "markdown", value: formatDeclHoverMarkdown({ kind: "arc", decl }, lines) },
          sortText: `0_arc_${name}`,
        });
      }
    }
  }

  // 2. Built-in math & reduction functions (priority "1_...")
  for (const [name, info] of Object.entries(AMPL_BUILTIN_DOCS)) {
    pushItem({
      label: name,
      kind: COMP_FUNCTION,
      detail: info.category === "reduction" ? "AMPL reduction" : "AMPL built-in math function",
      documentation: { kind: "markdown", value: `\`\`\`ampl\n${info.sig}\n\`\`\`\n\n${info.doc}` },
      sortText: `1_${name}`,
    });
  }

  // 3. AMPL keywords (priority "2_...")
  for (const kw of AMPL_COMPLETION_KEYWORDS) {
    pushItem({
      label: kw.label,
      kind: COMP_KEYWORD,
      detail: kw.detail,
      sortText: `2_${kw.label}`,
    });
  }

  return items;
}

// ── Go-to-Definition ──

export function getAmplDefinition(content: string, offset: number, uri = "model.mod"): AmplLspLocation | null {
  if (!content) return null;
  const ident = findIdentifierAtOffset(content, offset);
  if (!ident || ident.isSuffixAccess) return null;

  const model = safeParseModel(content);
  if (!model) return null;

  const resolved = resolveModelSymbol(model, ident.name);
  if (!resolved) return null;

  const range = getDeclTargetRange(resolved, content);
  if (!range) return null;

  return { uri, range };
}

// ── Find References ──

export function getAmplReferences(content: string, offset: number, uri = "model.mod"): AmplLspLocation[] {
  if (!content) return [];
  const ident = findIdentifierAtOffset(content, offset);
  if (!ident || ident.isSuffixAccess) return [];

  const model = safeParseModel(content);
  const isDeclared = model ? resolveModelSymbol(model, ident.name) !== null : false;
  const lower = ident.name.toLowerCase();

  // Do not treat bare AMPL keywords as symbol references unless shadowed by a declaration
  if (!isDeclared && (AMPL_KEYWORDS.has(ident.name) || AMPL_KEYWORDS.has(lower))) {
    return [];
  }

  const allIdents = scanAmplIdentifiers(content);
  const locations: AmplLspLocation[] = [];
  for (const tok of allIdents) {
    if (!tok.isSuffixAccess && tok.name === ident.name) {
      locations.push({ uri, range: tok.range });
    }
  }
  return locations;
}

// ── Safe Document Rename ──

export function getAmplRenameEdits(
  content: string,
  offset: number,
  newName: string,
  uri = "model.mod",
): AmplLspWorkspaceEdit | null {
  if (!content || !newName) return null;
  const trimmedNew = newName.trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmedNew)) return null;
  if (AMPL_KEYWORDS.has(trimmedNew) || AMPL_KEYWORDS.has(trimmedNew.toLowerCase())) return null;

  const ident = findIdentifierAtOffset(content, offset);
  if (!ident || ident.isSuffixAccess) return null;

  const model = safeParseModel(content);
  const isDeclared = model ? resolveModelSymbol(model, ident.name) !== null : false;
  const lower = ident.name.toLowerCase();

  // Refuse renaming keywords or built-in functions unless explicitly declared as user symbols
  if (
    !isDeclared &&
    (AMPL_KEYWORDS.has(ident.name) || AMPL_KEYWORDS.has(lower) || AMPL_BUILTIN_DOCS[lower] !== undefined)
  ) {
    return null;
  }

  const refs = getAmplReferences(content, offset, uri);
  if (refs.length === 0) return null;

  const edits: AmplLspTextEdit[] = refs.map((loc) => ({
    range: loc.range,
    newText: trimmedNew,
  }));

  return {
    changes: {
      [uri]: edits,
    },
  };
}

// ── Code Actions (1-click Quickfixes for M9502–M9504) ──

function normalizeDiagCode(code: string | number | undefined): number | null {
  if (typeof code === "number" && Number.isFinite(code)) return code;
  if (typeof code === "string") {
    const match = /M?(\d+)/i.exec(code.trim());
    if (match) return Number.parseInt(match[1]!, 10);
  }
  return null;
}

function extractSymbolFromDiagnostic(content: string, diag: AmplDiagnosticInput): string | null {
  if (typeof diag.message === "string") {
    const quoted = /'([A-Za-z_][A-Za-z0-9_]*)'/.exec(diag.message);
    if (quoted) return quoted[1]!;
  }
  if (diag.range && "start" in diag.range) {
    const r = diag.range;
    const lspRange: LspRange = "character" in r.start ? (r as LspRange) : toLspRange(r as SourceRange);
    const startOff = posToOffset(content, lspRange.start);
    const endOff = posToOffset(content, lspRange.end);
    const slice = content.slice(startOff, endOff).trim();
    const identMatch = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(slice);
    if (identMatch) return identMatch[1]!;
  }
  return null;
}

export function getAmplCodeActions(
  content: string,
  diagnostics: ReadonlyArray<AmplDiagnosticInput>,
  uri = "model.mod",
): AmplLspCodeAction[] {
  if (!Array.isArray(diagnostics) || diagnostics.length === 0) return [];

  const actions: AmplLspCodeAction[] = [];
  const seen = new Set<string>();
  const topRange: LspRange = {
    start: { line: 0, character: 0 },
    end: { line: 0, character: 0 },
  };

  for (const diag of diagnostics) {
    if (!diag) continue;
    const codeNum = normalizeDiagCode(diag.code);
    if (codeNum !== 9502 && codeNum !== 9503 && codeNum !== 9504) continue;

    const symName = extractSymbolFromDiagnostic(content, diag);
    if (!symName) continue;

    const dedupKey = `${codeNum}:${symName}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    if (codeNum === 9502) {
      actions.push({
        title: `Declare set '${symName}'`,
        kind: "quickfix",
        diagnostics: [diag],
        isPreferred: true,
        edit: {
          changes: {
            [uri]: [{ range: topRange, newText: `set ${symName};\n` }],
          },
        },
      });
    } else if (codeNum === 9503) {
      actions.push({
        title: `Declare param '${symName}'`,
        kind: "quickfix",
        diagnostics: [diag],
        isPreferred: true,
        edit: {
          changes: {
            [uri]: [{ range: topRange, newText: `param ${symName};\n` }],
          },
        },
      });
    } else if (codeNum === 9504) {
      actions.push({
        title: `Declare var '${symName}'`,
        kind: "quickfix",
        diagnostics: [diag],
        isPreferred: true,
        edit: {
          changes: {
            [uri]: [{ range: topRange, newText: `var ${symName} >= 0;\n` }],
          },
        },
      });
    }
  }

  return actions;
}

// ── Document Formatter (.mod / .dat) ──

interface FormatToken {
  kind: "word" | "number" | "string" | "comment" | "op" | "punct";
  text: string;
}

const UNARY_PRECEDING_OPS = new Set([
  "+",
  "-",
  "*",
  "/",
  "^",
  "**",
  "=",
  "==",
  "!=",
  "<>",
  "<",
  "<=",
  ">",
  ">=",
  ":=",
  "==>",
  "<==>",
  "<->",
  "<-",
  "->",
  "..",
  "~",
  "!",
]);

const UNARY_PRECEDING_WORDS = new Set([
  "default",
  "in",
  "by",
  "if",
  "then",
  "else",
  "and",
  "or",
  "not",
  "mod",
  "div",
  "complements",
  "obj",
  "coeff",
  "semicont",
  "semiint",
  "return",
]);

const KEYWORD_SPACE_BEFORE_PAREN = new Set([
  "if",
  "then",
  "else",
  "and",
  "or",
  "not",
  "in",
  "within",
  "default",
  "while",
  "until",
  "for",
  "check",
  "display",
  "sum",
  "prod",
  "min",
  "max",
  "forall",
  "exists",
  "count",
  "numberof",
  "complements",
  "union",
  "inter",
  "diff",
  "symdiff",
  "cross",
]);

const SPACED_BINARY_OPS = new Set([
  "+",
  "-",
  "*",
  "/",
  "=",
  "==",
  "!=",
  "<>",
  "<",
  "<=",
  ">",
  ">=",
  ":=",
  "==>",
  "<==>",
  "<->",
  "<-",
  "->",
]);

function splitCodeAndLineComment(line: string): { code: string; comment: string } {
  let inQuote: string | null = null;
  let inBlock = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inBlock) {
      if (ch === "*" && line[i + 1] === "/") {
        inBlock = false;
        i++;
      }
      continue;
    }
    if (inQuote) {
      if (ch === "\\" && i + 1 < line.length) {
        i++;
      } else if (ch === inQuote) {
        inQuote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
    } else if (ch === "/" && line[i + 1] === "*") {
      inBlock = true;
      i++;
    } else if (ch === "#") {
      return {
        code: line.slice(0, i).trimEnd(),
        comment: line.slice(i).trimEnd(),
      };
    }
  }
  return { code: line.trimEnd(), comment: "" };
}

function tokenizeCodeLine(code: string): FormatToken[] {
  const tokens: FormatToken[] = [];
  const len = code.length;
  let i = 0;

  while (i < len) {
    const ch = code[i]!;
    if (ch === " " || ch === "\t" || ch === "\r") {
      i++;
      continue;
    }

    // Inline block comment /* ... */
    if (ch === "/" && code[i + 1] === "*") {
      const end = code.indexOf("*/", i + 2);
      const stop = end === -1 ? len : end + 2;
      tokens.push({ kind: "comment", text: code.slice(i, stop) });
      i = stop;
      continue;
    }

    // String literal
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const start = i;
      i++;
      while (i < len) {
        if (code[i] === "\\" && i + 1 < len) {
          i += 2;
        } else if (code[i] === quote) {
          i++;
          break;
        } else {
          i++;
        }
      }
      tokens.push({ kind: "string", text: code.slice(start, i) });
      continue;
    }

    // s.t. keyword
    const next4 = code.slice(i, i + 4);
    if (next4.toLowerCase() === "s.t.") {
      tokens.push({ kind: "word", text: "s.t." });
      i += 4;
      continue;
    }

    // Multi-char operators
    if (next4 === "<==>") {
      tokens.push({ kind: "op", text: next4 });
      i += 4;
      continue;
    }
    const next3 = code.slice(i, i + 3);
    if (next3 === "==>" || next3 === "<->") {
      tokens.push({ kind: "op", text: next3 });
      i += 3;
      continue;
    }
    const next2 = code.slice(i, i + 2);
    if (
      next2 === ":=" ||
      next2 === ".." ||
      next2 === "<=" ||
      next2 === ">=" ||
      next2 === "==" ||
      next2 === "<>" ||
      next2 === "!=" ||
      next2 === "**" ||
      next2 === "<<" ||
      next2 === ">>" ||
      next2 === "<-" ||
      next2 === "->"
    ) {
      tokens.push({ kind: "op", text: next2 });
      i += 2;
      continue;
    }

    // Numbers including scientific notation (e.g. 1e-4, 2.5E+3, .5)
    if ((ch >= "0" && ch <= "9") || (ch === "." && i + 1 < len && code[i + 1]! >= "0" && code[i + 1]! <= "9")) {
      const start = i;
      let hasDot = ch === ".";
      i++;
      while (i < len) {
        const c = code[i]!;
        if (c >= "0" && c <= "9") {
          i++;
        } else if (c === "." && !hasDot && code[i + 1] !== ".") {
          hasDot = true;
          i++;
        } else {
          break;
        }
      }
      if (i < len && (code[i] === "e" || code[i] === "E")) {
        const expPos = i;
        i++;
        if (i < len && (code[i] === "+" || code[i] === "-")) i++;
        const digitsStart = i;
        while (i < len && code[i]! >= "0" && code[i]! <= "9") i++;
        if (i === digitsStart) {
          i = expPos; // Not a valid exponent
        }
      }
      tokens.push({ kind: "number", text: code.slice(start, i) });
      continue;
    }

    // Identifiers / keywords
    if (isIdentStartCode(code.charCodeAt(i))) {
      const start = i;
      i++;
      while (i < len && isIdentPartCode(code.charCodeAt(i))) i++;
      tokens.push({ kind: "word", text: code.slice(start, i) });
      continue;
    }

    // Punctuation
    if ("()[]{},:;.".includes(ch)) {
      tokens.push({ kind: "punct", text: ch });
      i++;
      continue;
    }

    // Single-char operators
    tokens.push({ kind: "op", text: ch });
    i++;
  }

  return tokens;
}

function formatModCodeLine(code: string): string {
  const tokens = tokenizeCodeLine(code);
  if (tokens.length === 0) return "";

  let out = "";
  let prev: FormatToken | null = null;
  let prevWasUnary = false;

  for (let idx = 0; idx < tokens.length; idx++) {
    const tok = tokens[idx]!;
    const isUnarySign =
      tok.kind === "op" &&
      (tok.text === "+" || tok.text === "-") &&
      (prev === null ||
        prev.kind === "op" ||
        (prev.kind === "punct" &&
          (prev.text === "(" || prev.text === "[" || prev.text === "{" || prev.text === "," || prev.text === ":")) ||
        (prev.kind === "word" && UNARY_PRECEDING_WORDS.has(prev.text.toLowerCase())));

    if (prev !== null) {
      let needSpace = true;

      if (prevWasUnary) {
        needSpace = false;
      } else if (tok.kind === "punct") {
        if (
          tok.text === ";" ||
          tok.text === "," ||
          tok.text === ")" ||
          tok.text === "]" ||
          tok.text === "}" ||
          tok.text === ":" ||
          tok.text === "."
        ) {
          needSpace = false;
        } else if (tok.text === "[") {
          needSpace = prev.kind === "op" || (prev.kind === "punct" && (prev.text === "," || prev.text === ":"));
        } else if (tok.text === "(") {
          if (prev.kind === "word") {
            needSpace = KEYWORD_SPACE_BEFORE_PAREN.has(prev.text.toLowerCase());
          } else if (prev.kind === "punct" && (prev.text === "(" || prev.text === "[" || prev.text === "{")) {
            needSpace = false;
          } else {
            needSpace = true;
          }
        } else if (tok.text === "{") {
          needSpace = !(prev.kind === "punct" && (prev.text === "(" || prev.text === "[" || prev.text === "{"));
        }
      } else if (
        tok.kind === "op" &&
        (tok.text === "^" || tok.text === "**" || tok.text === ".." || tok.text === ">>")
      ) {
        needSpace = false;
      } else if (prev.kind === "punct") {
        if (prev.text === "(" || prev.text === "[" || prev.text === "{" || prev.text === ".") {
          needSpace = false;
        } else {
          needSpace = true;
        }
      } else if (tok.kind === "op") {
        if (tok.text === "!" || tok.text === "~") {
          needSpace = true;
        } else if (isUnarySign || SPACED_BINARY_OPS.has(tok.text) || UNARY_PRECEDING_OPS.has(tok.text)) {
          needSpace = true;
        }
      } else if (prev.kind === "op") {
        if (
          prev.text === "^" ||
          prev.text === "**" ||
          prev.text === ".." ||
          prev.text === "<<" ||
          prev.text === "!" ||
          prev.text === "~"
        ) {
          needSpace = false;
        } else {
          needSpace = true;
        }
      }

      if (needSpace) out += " ";
    }

    out += tok.text;
    prev = tok;
    prevWasUnary = isUnarySign;
  }

  return out;
}

function formatDatDataLine(code: string): string {
  // Preserve aligned tabular columns and hyphenated identifiers in .dat rows,
  // while removing stray space before `;` and normalizing `:=` spacing on headers.
  return code
    .trim()
    .replace(/\s+;/g, ";")
    .replace(/\s*:=\s*/g, " := ")
    .trimEnd();
}

function isLikelyDatHeader(trimmedCode: string): boolean {
  // e.g. `set PRODUCTS := ...`, `param Rate :=`, `param c: A B :=`
  return /^(?:set|param)\b/i.test(trimmedCode) && (/:=/.test(trimmedCode) || /:\s*\S/.test(trimmedCode));
}

function isLikelyDatFile(content: string): boolean {
  const hasDatAssign = /^\s*(?:set\s+[A-Za-z_]\w*|param\s*(?::|\(\s*tr\s*\)|[A-Za-z_]\w*))[^;]*:=/m.test(content);
  const hasModelDecls = /\b(?:var|minimize|maximize|subject\s+to|s\.t\.)\b/i.test(content);
  return hasDatAssign && !hasModelDecls;
}

/**
 * Formats an AMPL `.mod`, `.dat`, or `.run` document with clean canonical
 * 2-space indentation and spacing while preserving expressions, strings,
 * `.dat` tabular layouts, and `#` / `/* ... *\/` comments.
 */
export function formatAmplDocument(content: string): string {
  if (!content) return "";

  const normalized = content.replace(/\r\n?/g, "\n");
  const rawLines = normalized.split("\n");
  const datFile = isLikelyDatFile(normalized);

  const outLines: string[] = [];
  let inBlockComment = false;
  let blockIndent = 0;
  let inStatement = false;
  let inDatBlock = false;
  let blankPending = false;

  for (let i = 0; i < rawLines.length; i++) {
    const rawLine = rawLines[i]!;

    // Preserve multi-line block comments verbatim (only trimming trailing whitespace)
    if (inBlockComment) {
      outLines.push(rawLine.trimEnd());
      if (rawLine.includes("*/")) {
        inBlockComment = false;
      }
      continue;
    }

    const trimmed = rawLine.trim();
    if (trimmed === "") {
      if (outLines.length > 0) blankPending = true;
      continue;
    }

    if (blankPending) {
      outLines.push("");
      blankPending = false;
    }

    // Standalone line comment
    if (trimmed.startsWith("#")) {
      const indentLevel = blockIndent + (inStatement ? 1 : 0);
      outLines.push(`${"  ".repeat(indentLevel)}${trimmed}`);
      continue;
    }

    // Standalone block comment starting on this line
    if (trimmed.startsWith("/*")) {
      const indentLevel = blockIndent + (inStatement ? 1 : 0);
      outLines.push(`${"  ".repeat(indentLevel)}${trimmed}`);
      if (!trimmed.includes("*/")) {
        inBlockComment = true;
      }
      continue;
    }

    const { code, comment } = splitCodeAndLineComment(trimmed);

    // Check if an unclosed block comment starts inside this code line
    const openBlock = code.lastIndexOf("/*");
    const closeBlock = code.lastIndexOf("*/");
    const opensUnclosedBlockComment = openBlock !== -1 && openBlock > closeBlock;

    // Dedent before closing brace `}` of imperative `.run` blocks
    if (code.startsWith("}")) {
      blockIndent = Math.max(0, blockIndent - 1);
      inStatement = false;
      inDatBlock = false;
    }

    const isContinuation = inStatement;
    const indentLevel = blockIndent + (isContinuation ? 1 : 0);
    const indentStr = "  ".repeat(indentLevel);

    const isDatLine = inDatBlock || (datFile && (isLikelyDatHeader(code) || isContinuation));
    const formattedCode = isDatLine ? formatDatDataLine(code) : formatModCodeLine(code);

    const lineOut = comment
      ? formattedCode
        ? `${indentStr}${formattedCode} ${comment}`
        : `${indentStr}${comment}`
      : `${indentStr}${formattedCode}`;
    outLines.push(lineOut);

    if (opensUnclosedBlockComment) {
      inBlockComment = true;
    }

    // Update block & multi-line statement tracking
    const endsWithSemi = formattedCode.endsWith(";");
    const opensRunBlock = formattedCode.endsWith("{");
    const closesRunBlock = formattedCode === "}" || formattedCode.endsWith("}");

    if (opensRunBlock) {
      blockIndent++;
      inStatement = false;
      inDatBlock = false;
    } else if (endsWithSemi) {
      inStatement = false;
      inDatBlock = false;
    } else if (closesRunBlock && !inStatement) {
      inStatement = false;
      inDatBlock = false;
    } else if (formattedCode.length > 0) {
      if (!inStatement && (datFile || isLikelyDatHeader(formattedCode)) && formattedCode.endsWith(":=")) {
        inDatBlock = true;
      }
      inStatement = true;
    }
  }

  // Trim trailing empty lines and ensure single trailing newline
  while (outLines.length > 0 && outLines[outLines.length - 1] === "") {
    outLines.pop();
  }
  return outLines.length > 0 ? `${outLines.join("\n")}\n` : "";
}

// ── Semantic Tokens ──

const AMPL_TYPE_KEYWORDS = new Set(["binary", "integer", "semicont", "semiint", "symbolic", "ordered", "circular"]);

const AMPL_AGGREGATE_KEYWORDS = new Set(["sum", "prod", "min", "max", "forall", "exists", "count", "numberof"]);

const AMPL_BUILTIN_FUNCTIONS = new Set([
  "abs",
  "sqrt",
  "exp",
  "log",
  "ln",
  "log10",
  "sin",
  "cos",
  "tan",
  "asin",
  "acos",
  "atan",
  "sinh",
  "cosh",
  "tanh",
  "ceil",
  "floor",
  "round",
  "trunc",
  "erf",
  "erfc",
  "gamma",
  "lgamma",
  "bessel_j0",
  "bessel_j1",
  "bessel_y0",
  "bessel_y1",
  "normal",
  "normal01",
  "normal_pdf",
]);

// Matches packages/lsp/src/providers/semanticTokensProvider.ts legend:
// ["keyword", "type", "class", "variable", "parameter", "function", "string", "number", "operator", "comment"]
const SEM_KEYWORD = 0;
const SEM_TYPE = 1;
const SEM_CLASS = 2;
const SEM_VARIABLE = 3;
const SEM_PARAMETER = 4;
const SEM_FUNCTION = 5;
const SEM_STRING = 6;
const SEM_NUMBER = 7;
const SEM_OPERATOR = 8;
const SEM_COMMENT = 9;

const MOD_DECLARATION = 1;
const MOD_READONLY = 2;

/**
 * Computes LSP semantic tokens (`[deltaLine, deltaChar, length, tokenType, tokenModifiers]`)
 * for AMPL `.mod`, `.dat`, and `.ampl` documents.
 */
export function getAmplSemanticTokens(documentText: string): number[] {
  if (!documentText) return [];

  let model: AmplModel | null = null;
  try {
    model = parseAmplModelWithDiagnostics(documentText).model;
  } catch {
    model = null;
  }

  const rawTokens: { line: number; char: number; length: number; type: number; mod: number }[] = [];

  // 1. Collect # line comments and /* ... */ block comments
  const lines = documentText.split(/\r?\n/);
  let inBlockComment = false;
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx]!;
    let col = 0;
    while (col < line.length) {
      if (inBlockComment) {
        const closeIdx = line.indexOf("*/", col);
        if (closeIdx === -1) {
          if (line.length - col > 0) {
            rawTokens.push({ line: lineIdx, char: col, length: line.length - col, type: SEM_COMMENT, mod: 0 });
          }
          col = line.length;
        } else {
          const end = closeIdx + 2;
          rawTokens.push({ line: lineIdx, char: col, length: end - col, type: SEM_COMMENT, mod: 0 });
          inBlockComment = false;
          col = end;
        }
        continue;
      }
      const ch = line[col]!;
      if (ch === '"' || ch === "'") {
        const quote = ch;
        col++;
        while (col < line.length) {
          if (line[col] === "\\" && col + 1 < line.length) {
            col += 2;
          } else if (line[col] === quote) {
            col++;
            break;
          } else {
            col++;
          }
        }
        continue;
      }
      if (ch === "#") {
        rawTokens.push({ line: lineIdx, char: col, length: line.length - col, type: SEM_COMMENT, mod: 0 });
        break;
      }
      if (ch === "/" && line[col + 1] === "*") {
        const closeIdx = line.indexOf("*/", col + 2);
        if (closeIdx === -1) {
          rawTokens.push({ line: lineIdx, char: col, length: line.length - col, type: SEM_COMMENT, mod: 0 });
          inBlockComment = true;
          break;
        } else {
          const end = closeIdx + 2;
          rawTokens.push({ line: lineIdx, char: col, length: end - col, type: SEM_COMMENT, mod: 0 });
          col = end;
          continue;
        }
      }
      col++;
    }
  }

  // 2. Collect lexer tokens with semantic classification from parsed symbol tables
  try {
    const tokens = new AmplLexer(documentText).tokenize();
    for (const tok of tokens) {
      if (tok.type === "EOF" || tok.type === "PUNCTUATION") continue;
      const line = Math.max(0, tok.range.start.line - 1);
      const char = Math.max(0, tok.range.start.column - 1);
      const length = Math.max(1, tok.range.end.column - tok.range.start.column);
      if (tok.range.start.line !== tok.range.end.line) continue;

      let type = SEM_VARIABLE;
      let mod = 0;

      if (tok.type === "KEYWORD") {
        const lower = tok.value.toLowerCase();
        if (AMPL_TYPE_KEYWORDS.has(lower)) {
          type = SEM_TYPE;
        } else if (AMPL_AGGREGATE_KEYWORDS.has(lower)) {
          type = SEM_FUNCTION;
        } else {
          type = SEM_KEYWORD;
        }
      } else if (tok.type === "NUMBER") {
        type = SEM_NUMBER;
      } else if (tok.type === "STRING") {
        type = SEM_STRING;
      } else if (tok.type === "OPERATOR") {
        type = SEM_OPERATOR;
      } else if (tok.type === "IDENTIFIER") {
        const name = tok.value;
        if (model?.vars.has(name)) {
          type = SEM_VARIABLE;
          const decl = model.vars.get(name);
          if (decl?.range && decl.range.start.line - 1 === line) mod = MOD_DECLARATION;
        } else if (model?.params.has(name)) {
          type = SEM_PARAMETER;
          mod = MOD_READONLY;
          const decl = model.params.get(name);
          if (decl?.range && decl.range.start.line - 1 === line) mod |= MOD_DECLARATION;
        } else if (model?.sets.has(name)) {
          type = SEM_TYPE;
          const decl = model.sets.get(name);
          if (decl?.range && decl.range.start.line - 1 === line) mod = MOD_DECLARATION;
        } else if (
          model?.objectives.has(name) ||
          model?.functions?.has(name) ||
          AMPL_BUILTIN_FUNCTIONS.has(name.toLowerCase())
        ) {
          type = SEM_FUNCTION;
          const decl = model?.objectives.get(name) ?? model?.functions?.get(name);
          if (decl?.range && decl.range.start.line - 1 === line) mod = MOD_DECLARATION;
        } else if (model?.constraints.has(name)) {
          type = SEM_CLASS;
          const decl = model.constraints.get(name);
          if (decl?.range && decl.range.start.line - 1 === line) mod = MOD_DECLARATION;
        } else {
          type = SEM_VARIABLE;
        }
      }

      rawTokens.push({ line, char, length, type, mod });
    }
  } catch {
    // Return comment tokens if lexer fails
  }

  rawTokens.sort((a, b) => (a.line !== b.line ? a.line - b.line : a.char - b.char));

  const data: number[] = [];
  let prevLine = 0;
  let prevChar = 0;
  for (const t of rawTokens) {
    // Skip overlapping tokens on the same line
    if (t.line === prevLine && t.char < prevChar && data.length > 0) continue;
    const deltaLine = t.line - prevLine;
    const deltaChar = deltaLine === 0 ? t.char - prevChar : t.char;
    if (deltaLine < 0 || deltaChar < 0) continue;
    data.push(deltaLine, deltaChar, t.length, t.type, t.mod);
    prevLine = t.line;
    prevChar = t.char;
  }

  return data;
}

// ── Inlay Hints ──

function evalStaticNumericExpr(expr: AmplExpr | undefined, paramEnv: Map<string, number>, depth = 0): number | null {
  if (!expr || depth > 16) return null;
  switch (expr.kind) {
    case "number":
      return Number.isFinite(expr.value) ? expr.value : null;
    case "identifier":
      return paramEnv.get(expr.name) ?? null;
    case "unary": {
      const inner = evalStaticNumericExpr(expr.expr, paramEnv, depth + 1);
      if (inner === null) return null;
      if (expr.op === "+") return inner;
      if (expr.op === "-") return -inner;
      return null;
    }
    case "binary": {
      const left = evalStaticNumericExpr(expr.left, paramEnv, depth + 1);
      const right = evalStaticNumericExpr(expr.right, paramEnv, depth + 1);
      if (left === null || right === null) return null;
      switch (expr.op) {
        case "+":
          return left + right;
        case "-":
          return left - right;
        case "*":
          return left * right;
        case "/":
          return right !== 0 ? left / right : null;
        case "^":
        case "**": {
          const pow = left ** right;
          return Number.isFinite(pow) ? pow : null;
        }
        case "mod":
          return right !== 0 ? left % right : null;
        case "div":
          return right !== 0 ? Math.trunc(left / right) : null;
        default:
          return null;
      }
    }
    case "call": {
      const args = expr.args.map((a) => evalStaticNumericExpr(a, paramEnv, depth + 1));
      if (args.some((a) => a === null)) return null;
      const nums = args as number[];
      switch (expr.fn.toLowerCase()) {
        case "abs":
          return nums.length === 1 ? Math.abs(nums[0]!) : null;
        case "sqrt":
          return nums.length === 1 && nums[0]! >= 0 ? Math.sqrt(nums[0]!) : null;
        case "exp":
          return nums.length === 1 ? Math.exp(nums[0]!) : null;
        case "log":
        case "ln":
          return nums.length === 1 && nums[0]! > 0 ? Math.log(nums[0]!) : null;
        case "log10":
          return nums.length === 1 && nums[0]! > 0 ? Math.log10(nums[0]!) : null;
        case "ceil":
          return nums.length === 1 ? Math.ceil(nums[0]!) : null;
        case "floor":
          return nums.length === 1 ? Math.floor(nums[0]!) : null;
        case "round":
          return nums.length >= 1 ? Math.round(nums[0]!) : null;
        case "min":
          return nums.length >= 1 ? Math.min(...nums) : null;
        case "max":
          return nums.length >= 1 ? Math.max(...nums) : null;
        default:
          return null;
      }
    }
    default:
      return null;
  }
}

function formatInlayNumber(val: number): string {
  if (Object.is(val, -0) || val === 0) return "0";
  if (Number.isInteger(val)) return String(val);
  return String(Number(val.toPrecision(6)));
}

function resolveBoundText(expr: AmplExpr | undefined, fallback: string, paramEnv: Map<string, number>): string {
  if (!expr) return fallback;
  const num = evalStaticNumericExpr(expr, paramEnv);
  if (num !== null && Number.isFinite(num)) {
    return formatInlayNumber(num);
  }
  const preview = formatExprPreview(expr);
  return preview || fallback;
}

/**
 * Generates LSP inlay hints for AMPL `.mod`/`.ampl` documents:
 * - `param` default/assigned numeric values (e.g. `= 40`)
 * - `var` bounds (`[lb, ub]`, defaulting to `[0, 1]` for `binary` and `[-∞, +∞]` when unbounded)
 */
export function getAmplInlayHints(
  content: string,
  range?: { start: { line: number }; end: { line: number } },
): AmplLspInlayHint[] {
  if (!content) return [];
  const model = safeParseModel(content);
  if (!model) return [];

  // Resolve scalar param numeric values (multi-pass for dependent params)
  const paramEnv = new Map<string, number>();
  for (let pass = 0; pass < 3; pass++) {
    let changed = false;
    for (const decl of model.params.values()) {
      if (decl.indexing || paramEnv.has(decl.name)) continue;
      const val = evalStaticNumericExpr(decl.assignExpr ?? decl.default, paramEnv);
      if (val !== null && Number.isFinite(val)) {
        paramEnv.set(decl.name, val);
        changed = true;
      }
    }
    if (!changed) break;
  }

  const hints: AmplLspInlayHint[] = [];
  const inRange = (line: number) => !range || (line >= range.start.line && line <= range.end.line);

  for (const decl of model.params.values()) {
    const anchor = decl.nameRange ?? decl.range;
    if (!anchor) continue;
    const pos = toLspRange(anchor).end;
    if (!inRange(pos.line)) continue;

    const val = evalStaticNumericExpr(decl.assignExpr ?? decl.default, paramEnv);
    if (val !== null && Number.isFinite(val)) {
      hints.push({
        position: pos,
        label: `= ${formatInlayNumber(val)}`,
        kind: 1,
        paddingLeft: true,
      });
    }
  }

  for (const decl of model.vars.values()) {
    const anchor = decl.nameRange ?? decl.range;
    if (!anchor) continue;
    const pos = toLspRange(anchor).end;
    if (!inRange(pos.line)) continue;

    const defaultLb = decl.type === "binary" ? "0" : "-∞";
    const defaultUb = decl.type === "binary" ? "1" : "+∞";
    const lb = resolveBoundText(decl.lowerBound, defaultLb, paramEnv);
    const ub = resolveBoundText(decl.upperBound, defaultUb, paramEnv);

    hints.push({
      position: pos,
      label: `[${lb}, ${ub}]`,
      kind: 1,
      paddingLeft: true,
    });
  }

  hints.sort((a, b) => a.position.line - b.position.line || a.position.character - b.position.character);
  return hints;
}
