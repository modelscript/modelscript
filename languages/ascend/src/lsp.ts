// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Language Server Protocol (LSP) services for `@modelscript/ascend`:
 * diagnostics, document symbols, hover documentation, and completions.
 */

import { lintAscend } from "./lints/index.js";
import { parseAscend } from "./parser/index.js";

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

interface AscendKeywordDoc {
  keyword: string;
  detail: string;
  doc: string;
}

const ASCEND_KEYWORDS: AscendKeywordDoc[] = [
  { keyword: "REQUIRE", detail: "Import library", doc: "Imports an ASCEND model or atom library (`.a4l`)." },
  { keyword: "MODEL", detail: "Model definition", doc: "Declares an equation-based ASCEND model block." },
  { keyword: "ATOM", detail: "Atom type definition", doc: "Declares a fundamental variable/unit atom type." },
  { keyword: "REFINES", detail: "Inheritance clause", doc: "Specializes a parent MODEL or ATOM definition." },
  { keyword: "IS_A", detail: "Type declaration", doc: "Instantiates variables or submodels of a given type." },
  {
    keyword: "WILL_BE",
    detail: "Deferred type declaration",
    doc: "Declares a component refined later via `IS_REFINEMENT_OF`.",
  },
  { keyword: "ALIASES", detail: "Structural alias", doc: "Creates an alias to another variable or submodel member." },
  { keyword: "CONSTANT", detail: "Constant declaration", doc: "Declares an immutable scalar or typed constant." },
  {
    keyword: "METHODS",
    detail: "Methods section",
    doc: "Begins procedural initialization and DOF specification methods.",
  },
  {
    keyword: "METHOD",
    detail: "Method definition",
    doc: "Defines a named procedural method (e.g. `specify`, `values`).",
  },
  { keyword: "FIX", detail: "Fix degree of freedom", doc: "Marks variables as fixed parameters during solving." },
  {
    keyword: "FREE",
    detail: "Free degree of freedom",
    doc: "Releases fixed variables so they are solved from equations.",
  },
  { keyword: "SOLVE", detail: "Solve directive", doc: "Invokes the ASCEND nonlinear/DAE solver on the model." },
  { keyword: "RUN", detail: "Run method", doc: "Executes another named method inside the model." },
  { keyword: "END", detail: "Block terminator", doc: "Closes a MODEL, ATOM, or METHOD block." },
];

const ASCEND_BUILTIN_TYPES: Array<{ name: string; detail: string; doc: string }> = [
  { name: "real", detail: "Built-in real variable", doc: "Dimensionless continuous real variable." },
  {
    name: "solver_var",
    detail: "Standard solver variable",
    doc: "Continuous floating-point variable managed by the solver.",
  },
  { name: "factor", detail: "Dimensionless factor", doc: "Dimensionless factor / mole fraction / split ratio." },
  { name: "molar_rate", detail: "Molar flow rate", doc: "Chemical engineering molar flow rate atom." },
  { name: "mole_fraction", detail: "Mole fraction", doc: "Component mole fraction bounded in [0, 1]." },
  { name: "temperature", detail: "Temperature atom", doc: "Thermodynamic temperature variable." },
  { name: "pressure", detail: "Pressure atom", doc: "Thermodynamic pressure variable." },
  { name: "integer_constant", detail: "Integer constant", doc: "Immutable integer structural constant." },
  { name: "boolean_constant", detail: "Boolean constant", doc: "Immutable boolean structural constant." },
];

const ASCEND_BUILTIN_FUNCTIONS: Array<{ name: string; detail: string; doc: string }> = [
  { name: "der", detail: "Time derivative", doc: "Represents `dx/dt` in dynamic ASCEND DAE equations." },
  { name: "exp", detail: "Exponential", doc: "Natural exponential `e^x`." },
  { name: "ln", detail: "Natural logarithm", doc: "Base-e logarithm." },
  { name: "log10", detail: "Base-10 logarithm", doc: "Common logarithm." },
  { name: "sqrt", detail: "Square root", doc: "Principal square root." },
  { name: "sin", detail: "Sine", doc: "Trigonometric sine (radians)." },
  { name: "cos", detail: "Cosine", doc: "Trigonometric cosine (radians)." },
  { name: "abs", detail: "Absolute value", doc: "Magnitude `|x|`." },
];

function wordAtPosition(content: string, position: LspPosition): { word: string; range: LspRange } | null {
  const lines = content.split(/\r?\n/);
  const lineText = lines[position.line];
  if (lineText === undefined) return null;

  const isIdent = (ch: string): boolean => /[A-Za-z0-9_]/.test(ch);
  let start = Math.min(Math.max(0, position.character), lineText.length);
  while (start > 0 && isIdent(lineText[start - 1] ?? "")) start--;
  let end = Math.min(Math.max(0, position.character), lineText.length);
  while (end < lineText.length && isIdent(lineText[end] ?? "")) end++;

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

  const isIdent = (ch: string): boolean => /[A-Za-z0-9_]/.test(ch);
  const cursor = Math.min(Math.max(0, position.character), lineText.length);
  let start = cursor;
  while (start > 0 && isIdent(lineText[start - 1] ?? "")) start--;
  return lineText.slice(start, cursor);
}

function spanToRange(line: number, col: number, length: number): LspRange {
  const zeroLine = Math.max(0, line - 1);
  const startChar = Math.max(0, col - 1);
  return {
    start: { line: zeroLine, character: startChar },
    end: { line: zeroLine, character: startChar + Math.max(1, length) },
  };
}

/**
 * Validates an ASCEND source document and returns LSP diagnostics.
 */
export function validateAscend(content: string, _uri: string = "model.a4c"): LspDiagnostic[] {
  const diags = lintAscend(content);
  return diags.map((d) => ({
    range: {
      start: { line: Math.max(0, d.line - 1), character: Math.max(0, d.column - 1) },
      end: { line: Math.max(0, d.endLine - 1), character: Math.max(1, d.endColumn - 1) },
    },
    severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
    code: d.id,
    rule: d.rule,
    source: "modelscript-ascend",
    message: d.message,
  }));
}

/**
 * Extracts hierarchical LSP document symbols for an ASCEND document.
 */
export function getAscendDocumentSymbols(content: string, _uri: string = "model.a4c"): LspDocumentSymbol[] {
  const program = parseAscend(content);
  const symbols: LspDocumentSymbol[] = [];

  for (const model of program.models) {
    const children: LspDocumentSymbol[] = [];

    for (const decl of model.declarations) {
      const r = spanToRange(decl.span.line, decl.span.col, decl.span.endOffset - decl.span.startOffset);
      for (const varName of decl.names) {
        const isFixed = model.fixedVars.has(varName);
        children.push({
          name: varName,
          detail: decl.isConstant ? `CONSTANT ${decl.typeName}` : isFixed ? `${decl.typeName} (FIX)` : decl.typeName,
          kind: decl.isConstant ? LspSymbolKind.Constant : LspSymbolKind.Variable,
          range: r,
          selectionRange: r,
        });
      }
    }

    for (const eq of model.equations) {
      if (eq.label) {
        const r = spanToRange(eq.span.line, eq.span.col, eq.span.endOffset - eq.span.startOffset);
        children.push({
          name: eq.label,
          detail: `${eq.rawLhs} ${eq.relationOp} ${eq.rawRhs}`,
          kind: LspSymbolKind.Property,
          range: r,
          selectionRange: r,
        });
      }
    }

    for (const method of model.methods) {
      const r = spanToRange(method.span.line, method.span.col, method.span.endOffset - method.span.startOffset);
      children.push({
        name: method.name,
        detail: `METHOD (${method.statements.length} stmts)`,
        kind: LspSymbolKind.Method,
        range: r,
        selectionRange: r,
      });
    }

    const modelRange = spanToRange(model.span.line, model.span.col, model.name.length + 6);
    symbols.push({
      name: model.name,
      detail: model.refines ? `${model.kind} REFINES ${model.refines}` : model.kind,
      kind: LspSymbolKind.Class,
      range: modelRange,
      selectionRange: modelRange,
      children,
    });
  }

  return symbols;
}

/**
 * Provides markdown hover documentation for ASCEND keywords, built-ins, and declared symbols.
 */
export function getAscendHover(content: string, position: LspPosition, _uri: string = "model.a4c"): LspHover | null {
  const hit = wordAtPosition(content, position);
  if (!hit) return null;

  const upper = hit.word.toUpperCase();
  const lower = hit.word.toLowerCase();

  const kw = ASCEND_KEYWORDS.find((k) => k.keyword === upper);
  if (kw) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `**${kw.keyword}** — *${kw.detail}*\n\n${kw.doc}`,
      },
    };
  }

  const builtinType = ASCEND_BUILTIN_TYPES.find((t) => t.name === lower);
  if (builtinType) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `**${builtinType.name}** — *${builtinType.detail}*\n\n${builtinType.doc}`,
      },
    };
  }

  const builtinFn = ASCEND_BUILTIN_FUNCTIONS.find((f) => f.name === lower);
  if (builtinFn) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `**${builtinFn.name}(...)** — *${builtinFn.detail}*\n\n${builtinFn.doc}`,
      },
    };
  }

  const program = parseAscend(content);
  for (const model of program.models) {
    if (model.name === hit.word) {
      return {
        range: hit.range,
        contents: {
          kind: "markdown",
          value: `**${model.kind} \`${model.name}\`**${model.refines ? ` REFINES \`${model.refines}\`` : ""}\n\n${model.declarations.length} declaration(s), ${model.equations.length} equation(s), ${model.methods.length} method(s).`,
        },
      };
    }
    for (const decl of model.declarations) {
      if (decl.names.includes(hit.word)) {
        const initVal = model.initialValues.get(hit.word);
        const status = model.fixedVars.has(hit.word) ? " (FIXed)" : "";
        return {
          range: hit.range,
          contents: {
            kind: "markdown",
            value: `**\`${hit.word}\`** : \`${decl.typeName}\`${status}${initVal !== undefined ? ` — initial value \`${initVal}\`` : ""}`,
          },
        };
      }
    }
    for (const method of model.methods) {
      if (method.name === hit.word) {
        return {
          range: hit.range,
          contents: {
            kind: "markdown",
            value: `**METHOD \`${method.name}\`** in \`${model.name}\` (${method.statements.length} statements)`,
          },
        };
      }
    }
  }

  return null;
}

/**
 * Provides LSP completion items for ASCEND keywords, built-in types/functions, and local symbols.
 */
export function getAscendCompletions(
  content: string,
  position: LspPosition,
  _uri: string = "model.a4c",
): LspCompletionItem[] {
  const items: LspCompletionItem[] = [];
  const prefix = prefixAtPosition(content, position).toLowerCase();

  for (const kw of ASCEND_KEYWORDS) {
    if (!prefix || kw.keyword.toLowerCase().startsWith(prefix)) {
      items.push({
        label: kw.keyword,
        kind: 14,
        detail: kw.detail,
        documentation: kw.doc,
      });
    }
  }

  for (const t of ASCEND_BUILTIN_TYPES) {
    if (!prefix || t.name.toLowerCase().startsWith(prefix)) {
      items.push({
        label: t.name,
        kind: 21,
        detail: t.detail,
        documentation: t.doc,
      });
    }
  }

  for (const fn of ASCEND_BUILTIN_FUNCTIONS) {
    if (!prefix || fn.name.toLowerCase().startsWith(prefix)) {
      items.push({
        label: fn.name,
        kind: 3,
        detail: fn.detail,
        documentation: fn.doc,
        insertText: `${fn.name}($1)`,
      });
    }
  }

  const program = parseAscend(content);
  const seen = new Set<string>(items.map((i) => i.label));
  for (const model of program.models) {
    if (!seen.has(model.name) && (!prefix || model.name.toLowerCase().startsWith(prefix))) {
      seen.add(model.name);
      items.push({
        label: model.name,
        kind: 6,
        detail: `${model.kind} definition`,
      });
    }
    for (const decl of model.declarations) {
      for (const varName of decl.names) {
        if (!seen.has(varName) && (!prefix || varName.toLowerCase().startsWith(prefix))) {
          seen.add(varName);
          items.push({
            label: varName,
            kind: decl.isConstant ? 21 : 6,
            detail: `${decl.kind} ${decl.typeName}`,
          });
        }
      }
    }
  }

  return items;
}
