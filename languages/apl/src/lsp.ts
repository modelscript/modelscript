// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Language Server Protocol (LSP) services for `@modelscript/apl`.
 *
 * Provides diagnostics, hierarchical document symbols, hover documentation
 * for APL glyphs and user symbols, and completions.
 */

import { lintApl } from "./lints/index.js";
import { parseApl } from "./parser/index.js";
import type { AplSpan } from "./types.js";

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

interface AplGlyphDoc {
  glyph: string;
  name: string;
  monadic: string;
  dyadic: string;
  doc: string;
}

const APL_GLYPH_DOCS: AplGlyphDoc[] = [
  {
    glyph: "←",
    name: "Assign (Gets)",
    monadic: "—",
    dyadic: "X ← Y",
    doc: "Binds name `X` to the value or function `Y`.",
  },
  {
    glyph: "∇",
    name: "Del (Tradfn)",
    monadic: "∇ header ... ∇",
    dyadic: "—",
    doc: "Opens or closes a traditional APL function definition.",
  },
  {
    glyph: "⍴",
    name: "Rho (Shape / Reshape)",
    monadic: "Shape of Y",
    dyadic: "Reshape Y to shape X",
    doc: "Monadic `⍴Y` returns the dimension vector; dyadic `X⍴Y` reshapes `Y`.",
  },
  {
    glyph: "⍳",
    name: "Iota (Index Generator / Index Of)",
    monadic: "Index vector 1..N",
    dyadic: "Index of Y in X",
    doc: "Monadic `⍳N` generates integers `1..N`; dyadic `X⍳Y` locates elements.",
  },
  {
    glyph: "⌈",
    name: "Ceiling / Maximum",
    monadic: "Ceiling ⌈Y",
    dyadic: "Maximum X ⌈ Y",
    doc: "Monadic `⌈Y` rounds up; dyadic `X⌈Y` returns elementwise maximum.",
  },
  {
    glyph: "⌊",
    name: "Floor / Minimum",
    monadic: "Floor ⌊Y",
    dyadic: "Minimum X ⌊ Y",
    doc: "Monadic `⌊Y` rounds down; dyadic `X⌊Y` returns elementwise minimum.",
  },
  {
    glyph: "∘.",
    name: "Outer Product",
    monadic: "—",
    dyadic: "X ∘.f Y",
    doc: "Applies dyadic function `f` to every pair of elements from `X` and `Y`.",
  },
  {
    glyph: "⎕",
    name: "Quad (I/O & System)",
    monadic: "Evaluated input",
    dyadic: "⎕ ← Y (output)",
    doc: "Standard APL system I/O stream and prefix for system variables (`⎕IO`, `⎕RL`).",
  },
  {
    glyph: "+/",
    name: "Sum Reduction",
    monadic: "+/Y",
    dyadic: "N +/ Y",
    doc: "Reduces array `Y` along its trailing axis by addition.",
  },
  {
    glyph: "×/",
    name: "Product Reduction",
    monadic: "×/Y",
    dyadic: "N ×/ Y",
    doc: "Reduces array `Y` along its trailing axis by multiplication.",
  },
  {
    glyph: "×",
    name: "Signum / Times",
    monadic: "Sign of Y",
    dyadic: "X × Y",
    doc: "Monadic `×Y` returns `-1`, `0`, or `1`; dyadic `X×Y` multiplies.",
  },
  {
    glyph: "÷",
    name: "Reciprocal / Divide",
    monadic: "1 ÷ Y",
    dyadic: "X ÷ Y",
    doc: "Monadic `÷Y` computes reciprocal; dyadic `X÷Y` divides `X` by `Y`.",
  },
  {
    glyph: "⋆",
    name: "Exponential / Power",
    monadic: "e^Y",
    dyadic: "X^Y",
    doc: "Monadic `⋆Y` computes `exp(Y)`; dyadic `X⋆Y` raises `X` to power `Y`.",
  },
  {
    glyph: "⍟",
    name: "Natural Log / Logarithm",
    monadic: "ln(Y)",
    dyadic: "log_X(Y)",
    doc: "Monadic `⍟Y` computes natural log; dyadic `X⍟Y` computes base-`X` log.",
  },
  {
    glyph: "○",
    name: "Pi Times / Circular",
    monadic: "π × Y",
    dyadic: "Trig / Hyperbolic",
    doc: "Monadic `○Y` multiplies by π; dyadic `1○Y`=sin, `2○Y`=cos, `3○Y`=tan.",
  },
  {
    glyph: "⌽",
    name: "Reverse / Rotate",
    monadic: "Reverse Y",
    dyadic: "Rotate Y by X",
    doc: "Reverses or cyclically rotates elements along the last axis.",
  },
  {
    glyph: "⍉",
    name: "Transpose",
    monadic: "Transpose Y",
    dyadic: "Reorder axes",
    doc: "Transposes matrix or multidimensional array axes.",
  },
  {
    glyph: "∼",
    name: "Logical Not / Without",
    monadic: "NOT Y",
    dyadic: "X without Y",
    doc: "Boolean negation (monadic) or set difference (dyadic).",
  },
  {
    glyph: "⍝",
    name: "Lamp (Comment)",
    monadic: "⍝ comment",
    dyadic: "—",
    doc: "Begins a line or trailing comment ignored during execution.",
  },
  {
    glyph: "¯",
    name: "High Minus",
    monadic: "¯3.5",
    dyadic: "—",
    doc: "Negative numeric literal sign (distinct from subtraction operator `-`).",
  },
  {
    glyph: "⍺",
    name: "Alpha (Left Argument)",
    monadic: "—",
    dyadic: "Left operand in dfn",
    doc: "Refers to the left argument inside a `{ ... }` dfn.",
  },
  {
    glyph: "⍵",
    name: "Omega (Right Argument)",
    monadic: "Right operand in dfn",
    dyadic: "Right operand in dfn",
    doc: "Refers to the right argument inside a `{ ... }` dfn.",
  },
];

const APL_SYSTEM_VARS: Array<{ name: string; detail: string; doc: string }> = [
  { name: "⎕IO", detail: "Index Origin (0 or 1)", doc: "Controls 0-based vs 1-based array indexing (default `1`)." },
  { name: "⎕PP", detail: "Print Precision", doc: "Number of significant digits used when formatting numbers." },
  { name: "⎕RL", detail: "Random Link", doc: "Seed state for random number generation (`?`)." },
];

function spanToLspRange(span: AplSpan): LspRange {
  const zeroLine = Math.max(0, span.line - 1);
  const startChar = Math.max(0, span.col - 1);
  const length = Math.max(1, span.endOffset - span.startOffset);
  return {
    start: { line: zeroLine, character: startChar },
    end: { line: zeroLine, character: startChar + length },
  };
}

function tokenAtPosition(content: string, position: LspPosition): { token: string; range: LspRange } | null {
  const lines = content.split(/\r?\n/);
  const lineText = lines[position.line];
  if (lineText === undefined) return null;
  if (lineText.length === 0) return null;

  const charIdx = Math.min(Math.max(0, position.character), lineText.length - 1);
  const ch = lineText[charIdx]!;

  // Check 2-char derived glyphs like +/, ×/, ∘.
  if (charIdx + 1 < lineText.length) {
    const two = lineText.slice(charIdx, charIdx + 2);
    if (APL_GLYPH_DOCS.some((g) => g.glyph === two)) {
      return {
        token: two,
        range: {
          start: { line: position.line, character: charIdx },
          end: { line: position.line, character: charIdx + 2 },
        },
      };
    }
  }
  if (charIdx > 0) {
    const twoPrev = lineText.slice(charIdx - 1, charIdx + 1);
    if (APL_GLYPH_DOCS.some((g) => g.glyph === twoPrev)) {
      return {
        token: twoPrev,
        range: {
          start: { line: position.line, character: charIdx - 1 },
          end: { line: position.line, character: charIdx + 1 },
        },
      };
    }
  }

  // Check identifier or ⎕-prefixed name
  const isIdentChar = (c: string): boolean => /[A-Za-z0-9_∆⍙⍺⍵⎕]/.test(c);
  if (isIdentChar(ch)) {
    let start = charIdx;
    while (start > 0 && isIdentChar(lineText[start - 1]!)) start--;
    let end = charIdx + 1;
    while (end < lineText.length && isIdentChar(lineText[end]!)) end++;
    return {
      token: lineText.slice(start, end),
      range: {
        start: { line: position.line, character: start },
        end: { line: position.line, character: end },
      },
    };
  }

  if (APL_GLYPH_DOCS.some((g) => g.glyph === ch)) {
    return {
      token: ch,
      range: {
        start: { line: position.line, character: charIdx },
        end: { line: position.line, character: charIdx + 1 },
      },
    };
  }

  return null;
}

function completionPrefixAtPosition(content: string, position: LspPosition): string {
  const lines = content.split(/\r?\n/);
  const lineText = lines[position.line];
  if (lineText === undefined || position.character <= 0) return "";
  const beforeCursor = lineText.slice(0, position.character);
  const match = /[A-Za-z0-9_∆⍙⍺⍵⎕]+$/.exec(beforeCursor);
  return match ? match[0] : "";
}

/**
 * Validates APL source content and returns LSP diagnostics.
 */
export function validateApl(content: string, uri: string = "sample.apl"): LspDiagnostic[] {
  const program = parseApl(content, uri);
  const diags = lintApl(program);

  return diags.map((d) => {
    const zeroLine = Math.max(0, d.line - 1);
    const startChar = Math.max(0, d.column - 1);
    const endChar = Math.max(startChar + 1, startChar + (d.endOffset - d.startOffset));
    return {
      range: {
        start: { line: zeroLine, character: startChar },
        end: { line: zeroLine, character: endChar },
      },
      severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
      code: d.id,
      rule: d.rule,
      source: "modelscript-apl",
      message: d.message,
    };
  });
}

/**
 * Extracts hierarchical LSP document symbols for an APL file.
 */
export function getAplDocumentSymbols(content: string, uri: string = "sample.apl"): LspDocumentSymbol[] {
  const program = parseApl(content, uri);
  const children: LspDocumentSymbol[] = [];

  for (const [name, fn] of program.tradfns) {
    const sigParts = [
      fn.resultVar ? `${fn.resultVar} ← ` : "",
      fn.leftArg ? `${fn.leftArg} ` : "",
      name,
      fn.rightArg ? ` ${fn.rightArg}` : "",
    ].join("");
    const range = spanToLspRange(fn.span);
    const fnChildren: LspDocumentSymbol[] = [];
    for (const stmt of fn.body) {
      if (stmt.kind === "assign") {
        const sr = spanToLspRange(stmt.span);
        fnChildren.push({
          name: stmt.target,
          detail: stmt.rawExpr,
          kind: LspSymbolKind.Variable,
          range: sr,
          selectionRange: sr,
        });
      }
    }
    children.push({
      name,
      detail: `∇ ${sigParts}`,
      kind: LspSymbolKind.Function,
      range,
      selectionRange: range,
      ...(fnChildren.length > 0 ? { children: fnChildren } : {}),
    });
  }

  for (const [name, dfn] of program.dfns) {
    const range = spanToLspRange(dfn.span);
    children.push({
      name,
      detail: `{ ${dfn.rawBody} }`,
      kind: LspSymbolKind.Function,
      range,
      selectionRange: range,
    });
  }

  for (const [name, info] of program.variables) {
    if (program.dfns.has(name)) continue;
    const range = spanToLspRange(info.span);
    const isConst = info.numericValue !== undefined || info.vectorValues !== undefined;
    children.push({
      name,
      detail: info.isVector ? `vector[${info.vectorLength ?? "?"}] = ${info.rawExpr}` : info.rawExpr,
      kind: isConst ? LspSymbolKind.Constant : LspSymbolKind.Variable,
      range,
      selectionRange: range,
    });
  }

  const lines = content.split(/\r?\n/);
  const lastRow = Math.max(0, lines.length - 1);
  const lastCol = (lines[lastRow] ?? "").length;

  return [
    {
      name: program.title,
      detail: `APL (${program.variables.size} vars, ${program.tradfns.size} tradfns)`,
      kind: LspSymbolKind.Module,
      range: { start: { line: 0, character: 0 }, end: { line: lastRow, character: lastCol } },
      selectionRange: {
        start: { line: 0, character: 0 },
        end: { line: 0, character: Math.max(1, (lines[0] ?? "").length) },
      },
      children,
    },
  ];
}

/**
 * Provides markdown hover documentation for APL primitive glyphs, system variables, and user symbols.
 */
export function getAplHover(content: string, position: LspPosition, uri: string = "sample.apl"): LspHover | null {
  const hit = tokenAtPosition(content, position);
  if (!hit) return null;

  const glyphDoc = APL_GLYPH_DOCS.find((g) => g.glyph === hit.token);
  if (glyphDoc) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `**\`${glyphDoc.glyph}\` — ${glyphDoc.name}**\n\n- **Monadic:** ${glyphDoc.monadic}\n- **Dyadic:** ${glyphDoc.dyadic}\n\n${glyphDoc.doc}`,
      },
    };
  }

  const sysDoc = APL_SYSTEM_VARS.find((s) => s.name === hit.token);
  if (sysDoc) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `**\`${sysDoc.name}\`** — *${sysDoc.detail}*\n\n${sysDoc.doc}`,
      },
    };
  }

  const program = parseApl(content, uri);
  const tradfn = program.tradfns.get(hit.token);
  if (tradfn) {
    const sig = `${tradfn.resultVar ? `${tradfn.resultVar} ← ` : ""}${tradfn.leftArg ? `${tradfn.leftArg} ` : ""}${tradfn.name}${tradfn.rightArg ? ` ${tradfn.rightArg}` : ""}`;
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `**Tradfn \`${tradfn.name}\`**\n\n\`\`\`apl\n∇ ${sig}\n\`\`\``,
      },
    };
  }

  const dfn = program.dfns.get(hit.token);
  if (dfn) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `**Dfn \`${dfn.name}\`**\n\n\`\`\`apl\n${dfn.name} ← { ${dfn.rawBody} }\n\`\`\``,
      },
    };
  }

  const variable = program.variables.get(hit.token);
  if (variable) {
    const typeLabel = variable.isVector ? `Vector (length ${variable.vectorLength ?? "?"})` : variable.valueKind;
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `**APL ${typeLabel} \`${variable.name}\`**\n\n\`${variable.name} ← ${variable.rawExpr}\``,
      },
    };
  }

  return null;
}

/**
 * Provides LSP completion items for APL primitives, system variables, and document symbols.
 */
export function getAplCompletions(
  content: string,
  position: LspPosition,
  uri: string = "sample.apl",
): LspCompletionItem[] {
  const prefix = completionPrefixAtPosition(content, position);
  const items: LspCompletionItem[] = [];

  for (const g of APL_GLYPH_DOCS) {
    if (!prefix || g.glyph.startsWith(prefix) || g.name.toLowerCase().includes(prefix.toLowerCase())) {
      items.push({
        label: g.glyph,
        kind: 14,
        detail: g.name,
        documentation: g.doc,
      });
    }
  }

  for (const s of APL_SYSTEM_VARS) {
    if (!prefix || s.name.startsWith(prefix)) {
      items.push({
        label: s.name,
        kind: 21,
        detail: s.detail,
        documentation: s.doc,
      });
    }
  }

  const program = parseApl(content, uri);
  const seen = new Set<string>(items.map((i) => i.label));

  for (const [name, fn] of program.tradfns) {
    if (!seen.has(name) && (!prefix || name.startsWith(prefix))) {
      seen.add(name);
      items.push({
        label: name,
        kind: 3,
        detail: `Tradfn (${fn.leftArg ? `${fn.leftArg} ` : ""}${name}${fn.rightArg ? ` ${fn.rightArg}` : ""})`,
      });
    }
  }

  for (const [name, info] of program.variables) {
    if (!seen.has(name) && (!prefix || name.startsWith(prefix))) {
      seen.add(name);
      items.push({
        label: name,
        kind: program.dfns.has(name) ? 3 : 6,
        detail: info.isVector ? `Vector[${info.vectorLength ?? "?"}]` : `${info.valueKind} = ${info.rawExpr}`,
      });
    }
  }

  return items;
}
