// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Language Server Protocol (LSP) services for Berkeley BLIF
 * (Berkeley Logic Interchange Format, UC Berkeley SIS).
 */

import { lintBlif } from "./lints/index.js";
import { parseBlif } from "./parser/index.js";
import type { BlifModel, BlifSpan } from "./types.js";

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

const BLIF_DIRECTIVES: Array<{ keyword: string; detail: string; doc: string }> = [
  {
    keyword: ".model",
    detail: "Circuit model header",
    doc: "Begins a BLIF circuit or subcircuit model definition: `.model <name>`.",
  },
  { keyword: ".inputs", detail: "Primary inputs", doc: "Declares primary input signals for the current `.model`." },
  { keyword: ".outputs", detail: "Primary outputs", doc: "Declares primary output signals for the current `.model`." },
  { keyword: ".clock", detail: "Clock signals", doc: "Declares synchronous clock signals for sequential latches." },
  {
    keyword: ".names",
    detail: "PLA Boolean gate",
    doc: "Defines a single-output logic gate via a PLA sum-of-products truth table: `.names <in1> ... <out>`.",
  },
  {
    keyword: ".latch",
    detail: "Sequential storage element",
    doc: "Declares a flip-flop or latch: `.latch <input> <output> [<type> <control>] [<init>]`.",
  },
  {
    keyword: ".subckt",
    detail: "Subcircuit instantiation",
    doc: "Instantiates another `.model` with formal-to-actual port bindings: `.subckt <model> <formal>=<actual> ...`.",
  },
  {
    keyword: ".exdc",
    detail: "External don't-cares",
    doc: "Starts the optional external don't-care specification section.",
  },
  { keyword: ".end", detail: "Model terminator", doc: "Closes the current `.model` definition." },
];

const BLIF_LATCH_TYPES: Array<{ keyword: string; detail: string; doc: string }> = [
  {
    keyword: "re",
    detail: "Rising-edge D flip-flop",
    doc: "Positive-edge triggered latch/flip-flop on rising edge of control.",
  },
  {
    keyword: "fe",
    detail: "Falling-edge D flip-flop",
    doc: "Negative-edge triggered latch/flip-flop on falling edge of control.",
  },
  { keyword: "ah", detail: "Active-high latch", doc: "Level-sensitive latch transparent when control is logic 1." },
  { keyword: "al", detail: "Active-low latch", doc: "Level-sensitive latch transparent when control is logic 0." },
  {
    keyword: "as",
    detail: "Asynchronous latch",
    doc: "Asynchronous storage element without synchronous clock control.",
  },
];

function spanToRange(span: BlifSpan): LspRange {
  const startLine = Math.max(0, span.line - 1);
  const startChar = Math.max(0, span.col - 1);
  const length = Math.max(1, span.endOffset - span.startOffset);
  return {
    start: { line: startLine, character: startChar },
    end: { line: startLine, character: startChar + length },
  };
}

const TOKEN_CHAR_RE = /[A-Za-z0-9_.[\]<>]/;

function tokenSpanAtPosition(
  content: string,
  position: LspPosition,
  includeAfterCursor: boolean,
): { word: string; range: LspRange } | null {
  const lines = content.split(/\r?\n/);
  const lineText = lines[position.line];
  if (lineText === undefined) return null;

  const cursor = Math.min(Math.max(0, position.character), lineText.length);
  let start = cursor;
  while (start > 0 && TOKEN_CHAR_RE.test(lineText[start - 1] ?? "")) {
    start--;
  }
  let end = cursor;
  if (includeAfterCursor) {
    while (end < lineText.length && TOKEN_CHAR_RE.test(lineText[end] ?? "")) {
      end++;
    }
  }

  const word = lineText.slice(start, end);
  if (word.length === 0) return null;

  return {
    word,
    range: {
      start: { line: position.line, character: start },
      end: { line: position.line, character: end },
    },
  };
}

function modelToSymbol(model: BlifModel, fallbackEndLine: number, fallbackEndChar: number): LspDocumentSymbol {
  const startRange = spanToRange(model.span);
  const endPos: LspPosition = model.endSpan
    ? spanToRange(model.endSpan).end
    : { line: fallbackEndLine, character: fallbackEndChar };
  const modelRange: LspRange = {
    start: startRange.start,
    end: endPos,
  };

  const children: LspDocumentSymbol[] = [];

  for (const inp of model.inputs) {
    const r = spanToRange(inp.span);
    children.push({
      name: inp.name,
      detail: "Primary input (.inputs)",
      kind: LspSymbolKind.Property,
      range: r,
      selectionRange: r,
    });
  }

  for (const out of model.outputs) {
    const r = spanToRange(out.span);
    children.push({
      name: out.name,
      detail: "Primary output (.outputs)",
      kind: LspSymbolKind.Property,
      range: r,
      selectionRange: r,
    });
  }

  for (const clk of model.clocks) {
    const r = spanToRange(clk.span);
    children.push({
      name: clk.name,
      detail: "Clock (.clock)",
      kind: LspSymbolKind.Constant,
      range: r,
      selectionRange: r,
    });
  }

  for (const gate of model.names) {
    const r = spanToRange(gate.span);
    children.push({
      name: gate.output,
      detail: `.names (${gate.inputs.join(", ") || "const"}) -> ${gate.output} [${gate.cubes.length} cube(s)]`,
      kind: LspSymbolKind.Function,
      range: r,
      selectionRange: r,
    });
  }

  for (const latch of model.latches) {
    const r = spanToRange(latch.span);
    const mode = latch.latchType ? ` ${latch.latchType} ${latch.control ?? ""}` : "";
    const init = latch.initValue !== undefined ? ` init=${latch.initValue}` : "";
    children.push({
      name: latch.output,
      detail: `.latch ${latch.input} -> ${latch.output}${mode}${init}`,
      kind: LspSymbolKind.Variable,
      range: r,
      selectionRange: r,
    });
  }

  for (const sub of model.subckts) {
    const r = spanToRange(sub.span);
    children.push({
      name: sub.modelName,
      detail: `.subckt (${sub.bindings.length} port(s))`,
      kind: LspSymbolKind.Class,
      range: r,
      selectionRange: r,
    });
  }

  return {
    name: model.name,
    detail: `Inputs: ${model.inputs.length} | Outputs: ${model.outputs.length} | Gates: ${model.names.length} | Latches: ${model.latches.length}`,
    kind: LspSymbolKind.Module,
    range: modelRange,
    selectionRange: startRange,
    ...(children.length > 0 ? { children } : {}),
  };
}

/**
 * Validates BLIF source text and returns LSP diagnostics.
 */
export function validateBlif(content: string, uri: string = "sample.blif"): LspDiagnostic[] {
  const program = parseBlif(content, uri);
  const diags = lintBlif(program);
  return diags.map((d) => ({
    range: spanToRange(d.span),
    severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
    code: d.id,
    rule: d.rule,
    source: "modelscript-blif",
    message: d.message,
  }));
}

/**
 * Extracts hierarchical LSP document symbols for a BLIF netlist.
 */
export function getBlifDocumentSymbols(content: string, uri: string = "sample.blif"): LspDocumentSymbol[] {
  const program = parseBlif(content, uri);
  const rawLines = content.split(/\r?\n/);
  const lastLine = Math.max(0, rawLines.length - 1);
  const lastChar = (rawLines[lastLine] ?? "").length;
  return program.models.map((m) => modelToSymbol(m, lastLine, lastChar));
}

/**
 * Provides markdown hover documentation for BLIF directives, latch types, and netlist signals.
 */
export function getBlifHover(content: string, position: LspPosition, uri: string = "sample.blif"): LspHover | null {
  const hit = tokenSpanAtPosition(content, position, true);
  if (!hit) return null;

  const lower = hit.word.toLowerCase();
  const dir = BLIF_DIRECTIVES.find((d) => d.keyword === lower);
  if (dir) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `### BLIF Directive \`${dir.keyword}\`\n*${dir.detail}*\n\n${dir.doc}`,
      },
    };
  }

  const latchType = BLIF_LATCH_TYPES.find((t) => t.keyword === lower);
  if (latchType) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `### BLIF Latch Mode \`${latchType.keyword}\`\n*${latchType.detail}*\n\n${latchType.doc}`,
      },
    };
  }

  const program = parseBlif(content, uri);
  for (const model of program.models) {
    if (model.name === hit.word) {
      return {
        range: hit.range,
        contents: {
          kind: "markdown",
          value: `### BLIF Model \`${model.name}\`\n- **Inputs**: ${model.inputs.length}\n- **Outputs**: ${model.outputs.length}\n- **Gates (\`.names\`)**: ${model.names.length}\n- **Latches (\`.latch\`)**: ${model.latches.length}`,
        },
      };
    }

    const roles: string[] = [];
    if (model.inputs.some((s) => s.name === hit.word)) roles.push("Primary Input (`.inputs`)");
    if (model.outputs.some((s) => s.name === hit.word)) roles.push("Primary Output (`.outputs`)");
    if (model.clocks.some((s) => s.name === hit.word)) roles.push("Clock (`.clock`)");

    const gate = model.names.find((g) => g.output === hit.word);
    if (gate) {
      roles.push(`Driven by \`.names\` (${gate.inputs.join(", ") || "constant"}, ${gate.cubes.length} cube(s))`);
    }

    const latch = model.latches.find((l) => l.output === hit.word);
    if (latch) {
      const initText = latch.initValue !== undefined ? `, init=${latch.initValue}` : "";
      roles.push(`Driven by \`.latch\` (input=\`${latch.input}\`${initText})`);
    }

    if (roles.length > 0) {
      return {
        range: hit.range,
        contents: {
          kind: "markdown",
          value: `### Signal \`${hit.word}\` (in \`${model.name}\`)\n${roles.map((r) => `- ${r}`).join("\n")}`,
        },
      };
    }
  }

  return null;
}

/**
 * Provides LSP completion items for BLIF directives, latch types, and declared signals.
 */
export function getBlifCompletions(
  content: string,
  position: LspPosition,
  uri: string = "sample.blif",
): LspCompletionItem[] {
  const hit = tokenSpanAtPosition(content, position, false);
  const prefix = hit ? hit.word.toLowerCase() : "";
  const items: LspCompletionItem[] = [];
  const seen = new Set<string>();

  for (const dir of BLIF_DIRECTIVES) {
    if (!prefix || dir.keyword.startsWith(prefix)) {
      seen.add(dir.keyword);
      items.push({
        label: dir.keyword,
        kind: 14,
        detail: dir.detail,
        documentation: dir.doc,
      });
    }
  }

  for (const lt of BLIF_LATCH_TYPES) {
    if (!prefix || lt.keyword.startsWith(prefix)) {
      seen.add(lt.keyword);
      items.push({
        label: lt.keyword,
        kind: 21,
        detail: lt.detail,
        documentation: lt.doc,
      });
    }
  }

  const program = parseBlif(content, uri);
  for (const model of program.models) {
    const addSig = (name: string, detail: string): void => {
      if (seen.has(name)) return;
      if (prefix && !name.toLowerCase().startsWith(prefix)) return;
      seen.add(name);
      items.push({
        label: name,
        kind: 6,
        detail,
      });
    };

    for (const s of model.inputs) addSig(s.name, `Input signal (${model.name})`);
    for (const s of model.outputs) addSig(s.name, `Output signal (${model.name})`);
    for (const s of model.clocks) addSig(s.name, `Clock signal (${model.name})`);
    for (const g of model.names) addSig(g.output, `Gate output (${model.name})`);
    for (const l of model.latches) addSig(l.output, `Latch state (${model.name})`);
  }

  return items;
}
