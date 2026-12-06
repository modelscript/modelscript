// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Language Server Protocol (LSP) services for OMOLA (Lund University, 1989).
 */

import { lintOmola } from "./lints/index.js";
import { parseOmola } from "./parser/index.js";
import type { OmolaSpan } from "./types.js";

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
  Event = 24,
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

const OMOLA_KEYWORD_DOCS: Array<{ keyword: string; detail: string; doc: string }> = [
  {
    keyword: "CLASS",
    detail: "Class declaration",
    doc: "Introduces an OMOLA class definition (optional before `<Name> ISA <Base>`).",
  },
  {
    keyword: "ISA",
    detail: "Single inheritance",
    doc: "Specifies the superclass or terminal interface of a class or component.",
  },
  {
    keyword: "TERMINAL",
    detail: "Interface terminal",
    doc: "Declares an external interface terminal (e.g. `TERMINAL Vin ISA Input;`).",
  },
  {
    keyword: "PARAMETER",
    detail: "Model parameter",
    doc: "Declares a time-invariant parameter with optional default value.",
  },
  {
    keyword: "VARIABLE",
    detail: "Model variable",
    doc: "Declares continuous or discrete state and algebraic variables.",
  },
  {
    keyword: "EQUATION",
    detail: "Equation section",
    doc: "Begins a continuous-time acausal DAE equation section (supports `x'`).",
  },
  { keyword: "EVENT", detail: "Discrete event", doc: "Defines an event block triggered by an `AT` condition." },
  {
    keyword: "AT",
    detail: "Event condition",
    doc: "Specifies the zero-crossing or boolean guard condition for an event.",
  },
  { keyword: "END", detail: "Block terminator", doc: "Closes an OMOLA `CLASS`, `ISA` model, or `EVENT` block." },
];

function spanToRange(span: OmolaSpan, content: string): LspRange {
  const lines = content.split(/\r?\n/);
  const startLine = Math.max(0, span.line - 1);
  const startChar = Math.max(0, span.col - 1);
  const lineText = lines[startLine] ?? "";
  const length = Math.max(1, span.endOffset - span.startOffset);
  const endChar = Math.min(Math.max(startChar + 1, startChar + length), Math.max(startChar + 1, lineText.length));
  return {
    start: { line: startLine, character: startChar },
    end: { line: startLine, character: endChar },
  };
}

function wordAtPosition(content: string, position: LspPosition): { word: string; range: LspRange } | null {
  const lines = content.split(/\r?\n/);
  const rawLine = lines[position.line];
  if (rawLine === undefined) return null;

  const isIdentChar = (ch: string): boolean => /[A-Za-z0-9_]/.test(ch);
  let start = Math.min(Math.max(0, position.character), rawLine.length);
  while (start > 0 && isIdentChar(rawLine[start - 1] ?? "")) {
    start--;
  }
  let end = Math.min(Math.max(0, position.character), rawLine.length);
  while (end < rawLine.length && isIdentChar(rawLine[end] ?? "")) {
    end++;
  }

  if (end <= start) return null;
  return {
    word: rawLine.slice(start, end),
    range: {
      start: { line: position.line, character: start },
      end: { line: position.line, character: end },
    },
  };
}

/**
 * Validates an OMOLA document and returns LSP diagnostics.
 */
export function validateOmola(content: string, uri: string = "sample.om"): LspDiagnostic[] {
  const program = parseOmola(content, uri);
  const diags = lintOmola(program);

  return diags.map((d) => ({
    range: {
      start: { line: Math.max(0, d.line - 1), character: Math.max(0, d.column - 1) },
      end: { line: Math.max(0, d.endLine - 1), character: Math.max(0, d.endColumn - 1) },
    },
    severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
    code: d.id,
    rule: d.rule,
    source: "modelscript-omola",
    message: d.message,
  }));
}

/**
 * Extracts hierarchical LSP document symbols from an OMOLA document.
 */
export function getOmolaDocumentSymbols(content: string, uri: string = "sample.om"): LspDocumentSymbol[] {
  const program = parseOmola(content, uri);
  const lines = content.split(/\r?\n/);
  const lastLine = Math.max(0, lines.length - 1);
  const lastChar = (lines[lastLine] ?? "").length;

  return program.classes.map((cls) => {
    const children: LspDocumentSymbol[] = [];

    for (const param of cls.parameters) {
      const r = spanToRange(param.span, content);
      children.push({
        name: param.name,
        detail: param.value !== undefined ? `PARAMETER = ${param.value}` : "PARAMETER",
        kind: LspSymbolKind.Constant,
        range: r,
        selectionRange: r,
      });
    }

    for (const term of cls.terminals) {
      const r = spanToRange(term.span, content);
      children.push({
        name: term.name,
        detail: term.baseType ? `TERMINAL ISA ${term.baseType}` : "TERMINAL",
        kind: LspSymbolKind.Property,
        range: r,
        selectionRange: r,
      });
    }

    for (const variable of cls.variables) {
      const r = spanToRange(variable.span, content);
      children.push({
        name: variable.name,
        detail: variable.baseType ? `VARIABLE ISA ${variable.baseType}` : "VARIABLE",
        kind: LspSymbolKind.Variable,
        range: r,
        selectionRange: r,
      });
    }

    for (const comp of cls.components) {
      const r = spanToRange(comp.span, content);
      children.push({
        name: comp.name,
        detail: `ISA ${comp.typeName}`,
        kind: LspSymbolKind.Field,
        range: r,
        selectionRange: r,
      });
    }

    for (let idx = 0; idx < cls.events.length; idx++) {
      const evt = cls.events[idx]!;
      const r = spanToRange(evt.span, content);
      children.push({
        name: evt.name ?? `Event_${idx + 1}`,
        detail: `AT ${evt.rawCondition}`,
        kind: LspSymbolKind.Event,
        range: r,
        selectionRange: r,
      });
    }

    const startLine = Math.max(0, cls.span.line - 1);
    const startChar = Math.max(0, cls.span.col - 1);
    const headerRange = spanToRange(
      {
        startOffset: cls.span.startOffset,
        endOffset: cls.span.startOffset + cls.name.length,
        line: cls.span.line,
        col: cls.span.col,
      },
      content,
    );

    return {
      name: cls.name,
      detail: cls.superClass ? `ISA ${cls.superClass}` : "OMOLA Class",
      kind: LspSymbolKind.Class,
      range: {
        start: { line: startLine, character: startChar },
        end: { line: lastLine, character: lastChar },
      },
      selectionRange: headerRange,
      children,
    };
  });
}

/**
 * Provides markdown hover documentation for OMOLA keywords and declared symbols.
 */
export function getOmolaHover(content: string, position: LspPosition, uri: string = "sample.om"): LspHover | null {
  const hit = wordAtPosition(content, position);
  if (!hit) return null;

  const upper = hit.word.toUpperCase();
  const kw = OMOLA_KEYWORD_DOCS.find((entry) => entry.keyword === upper);
  if (kw) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `**${kw.keyword}** — *${kw.detail}*\n\n${kw.doc}`,
      },
    };
  }

  const program = parseOmola(content, uri);
  for (const cls of program.classes) {
    if (cls.name === hit.word) {
      return {
        range: hit.range,
        contents: {
          kind: "markdown",
          value: `**${cls.name}**${cls.superClass ? ` ISA \`${cls.superClass}\`` : ""}\n\nOMOLA class with ${cls.parameters.length} parameters, ${cls.variables.length} variables, and ${cls.equations.length} equations.`,
        },
      };
    }

    const param = cls.parameters.find((p) => p.name === hit.word);
    if (param) {
      return {
        range: hit.range,
        contents: {
          kind: "markdown",
          value: `**PARAMETER \`${param.name}\`**${param.value !== undefined ? ` = \`${param.value}\`` : ""}`,
        },
      };
    }

    const term = cls.terminals.find((t) => t.name === hit.word);
    if (term) {
      return {
        range: hit.range,
        contents: {
          kind: "markdown",
          value: `**TERMINAL \`${term.name}\`** (${term.causality}${term.baseType ? `, \`${term.baseType}\`` : ""})`,
        },
      };
    }

    const variable = cls.variables.find((v) => v.name === hit.word);
    if (variable) {
      return {
        range: hit.range,
        contents: {
          kind: "markdown",
          value: `**VARIABLE \`${variable.name}\`** (${variable.variability}${variable.startValue !== undefined ? `, start = \`${variable.startValue}\`` : ""})`,
        },
      };
    }

    const comp = cls.components.find((c) => c.name === hit.word);
    if (comp) {
      return {
        range: hit.range,
        contents: {
          kind: "markdown",
          value: `**COMPONENT \`${comp.name}\`** ISA \`${comp.typeName}\``,
        },
      };
    }
  }

  return null;
}

/**
 * Provides LSP completion items for OMOLA keywords and declared identifiers.
 */
export function getOmolaCompletions(
  content: string,
  position: LspPosition,
  uri: string = "sample.om",
): LspCompletionItem[] {
  const hit = wordAtPosition(content, position);
  const prefix = hit ? hit.word : "";
  const upperPrefix = prefix.toUpperCase();
  const items: LspCompletionItem[] = [];
  const seen = new Set<string>();

  for (const kw of OMOLA_KEYWORD_DOCS) {
    if (!upperPrefix || kw.keyword.startsWith(upperPrefix)) {
      seen.add(kw.keyword);
      items.push({
        label: kw.keyword,
        kind: 14,
        detail: kw.detail,
        documentation: kw.doc,
      });
    }
  }

  const program = parseOmola(content, uri);
  for (const cls of program.classes) {
    for (const p of cls.parameters) {
      if (!seen.has(p.name) && (!prefix || p.name.startsWith(prefix))) {
        seen.add(p.name);
        items.push({
          label: p.name,
          kind: 21,
          detail: p.value !== undefined ? `PARAMETER = ${p.value}` : "PARAMETER",
        });
      }
    }
    for (const t of cls.terminals) {
      if (!seen.has(t.name) && (!prefix || t.name.startsWith(prefix))) {
        seen.add(t.name);
        items.push({
          label: t.name,
          kind: 6,
          detail: `TERMINAL (${t.causality})`,
        });
      }
    }
    for (const v of cls.variables) {
      if (!seen.has(v.name) && (!prefix || v.name.startsWith(prefix))) {
        seen.add(v.name);
        items.push({
          label: v.name,
          kind: 6,
          detail: `VARIABLE (${v.variability})`,
        });
      }
    }
  }

  return items;
}
