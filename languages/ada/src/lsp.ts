// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Language Server Protocol (LSP) services for Ada 83 / Ada 95.
 */

import { lintAda } from "./lints/index.js";
import { parseAda } from "./parser/index.js";
import type { AdaPackageUnit, AdaSpan, AdaSubprogram, AdaTaskOrProtected, AdaTypeDecl, AdaVarDecl } from "./types.js";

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
  Struct = 23,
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

const ADA_KEYWORDS: Array<{ keyword: string; detail: string; doc: string }> = [
  { keyword: "package", detail: "Module unit", doc: "Declares an Ada package specification or body." },
  {
    keyword: "body",
    detail: "Implementation unit",
    doc: "Marks the implementation body of a package, task, or protected unit.",
  },
  { keyword: "procedure", detail: "Subprogram", doc: "Declares a procedure without a return value." },
  { keyword: "function", detail: "Subprogram", doc: "Declares a function returning a typed value." },
  { keyword: "task", detail: "Concurrency unit", doc: "Declares an Ada concurrent task specification or body." },
  {
    keyword: "protected",
    detail: "Ada 95 monitor",
    doc: "Declares an Ada 95 mutual-exclusion protected object or type.",
  },
  {
    keyword: "type",
    detail: "Type definition",
    doc: "Introduces a strongly typed Ada scalar, fixed, floating, or composite type.",
  },
  { keyword: "subtype", detail: "Subtype constraint", doc: "Defines a constrained subtype of an existing Ada type." },
  {
    keyword: "digits",
    detail: "Floating-point precision",
    doc: "Specifies decimal digits of precision for a floating-point type.",
  },
  {
    keyword: "delta",
    detail: "Fixed-point step",
    doc: "Specifies the absolute precision delta for a fixed-point type.",
  },
  { keyword: "range", detail: "Scalar bounds", doc: "Constrains a scalar type or subtype to `Low .. High`." },
  {
    keyword: "constant",
    detail: "Immutable object",
    doc: "Declares a compile-time or elaboration-time constant object.",
  },
  { keyword: "with", detail: "Context dependency", doc: "Imports visibility of external library compilation units." },
  { keyword: "use", detail: "Direct visibility", doc: "Makes exported declarations of a package directly visible." },
  { keyword: "begin", detail: "Executable block", doc: "Starts the executable statement sequence of a unit." },
  { keyword: "end", detail: "Block terminator", doc: "Terminates a package, subprogram, task, if, or loop block." },
  { keyword: "return", detail: "Subprogram return", doc: "Returns control (and value in functions) to the caller." },
];

const ADA_STANDARD_TYPES: Array<{ name: string; detail: string; doc: string }> = [
  {
    name: "Float",
    detail: "Standard floating-point",
    doc: "Predefined IEEE/implementation floating-point scalar type.",
  },
  {
    name: "Long_Float",
    detail: "Extended floating-point",
    doc: "Predefined double-precision floating-point scalar type.",
  },
  { name: "Integer", detail: "Signed integer", doc: "Predefined signed integer type in `Standard`." },
  { name: "Natural", detail: "Non-negative integer", doc: "Predefined subtype `Integer range 0 .. Integer'Last`." },
  { name: "Positive", detail: "Positive integer", doc: "Predefined subtype `Integer range 1 .. Integer'Last`." },
  { name: "Boolean", detail: "Logical type", doc: "Predefined enumeration `(False, True)`." },
  {
    name: "Duration",
    detail: "Fixed-point time",
    doc: "Predefined fixed-point time interval in seconds for real-time delays.",
  },
];

function spanToRange(span: AdaSpan): LspRange {
  const startLine = Math.max(0, span.line - 1);
  const startChar = Math.max(0, span.col - 1);
  const length = Math.max(1, span.endOffset - span.startOffset);
  return {
    start: { line: startLine, character: startChar },
    end: { line: startLine, character: startChar + length },
  };
}

function isIdentChar(c: string): boolean {
  return /[A-Za-z0-9_]/.test(c);
}

function prefixAtPosition(content: string, position: LspPosition): string {
  const lines = content.split(/\r?\n/);
  const lineText = lines[position.line];
  if (lineText === undefined) return "";

  const end = Math.max(0, Math.min(position.character, lineText.length));
  let start = end;
  while (start > 0 && isIdentChar(lineText[start - 1] ?? "")) {
    start--;
  }
  return lineText.slice(start, end);
}

function wordAtPosition(content: string, position: LspPosition): { word: string; range: LspRange } | null {
  const lines = content.split(/\r?\n/);
  const lineText = lines[position.line];
  if (lineText === undefined) return null;

  let start = Math.max(0, Math.min(position.character, lineText.length));
  let end = start;

  while (start > 0 && isIdentChar(lineText[start - 1] ?? "")) {
    start--;
  }
  while (end < lineText.length && isIdentChar(lineText[end] ?? "")) {
    end++;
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

function varToSymbol(decl: AdaVarDecl): LspDocumentSymbol {
  const range = spanToRange(decl.span);
  return {
    name: decl.name,
    detail: decl.isConstant ? `constant ${decl.typeName}` : decl.typeName,
    kind: decl.isConstant ? LspSymbolKind.Constant : LspSymbolKind.Variable,
    range,
    selectionRange: range,
  };
}

function typeToSymbol(td: AdaTypeDecl): LspDocumentSymbol {
  const range = spanToRange(td.span);
  const parts: string[] = [td.kind];
  if (td.digits !== undefined) parts.push(`digits ${td.digits}`);
  if (td.delta !== undefined) parts.push(`delta ${td.delta}`);
  if (td.rangeLow !== undefined && td.rangeHigh !== undefined) {
    parts.push(`range ${td.rangeLow} .. ${td.rangeHigh}`);
  }
  return {
    name: td.name,
    detail: parts.join(" "),
    kind: td.enumLiterals !== undefined ? LspSymbolKind.Enum : LspSymbolKind.Struct,
    range,
    selectionRange: range,
  };
}

function subprogramToSymbol(sub: AdaSubprogram): LspDocumentSymbol {
  const range = spanToRange(sub.span);
  const children: LspDocumentSymbol[] = [
    ...sub.params.map((p) => {
      const pRange = spanToRange(p.span);
      return {
        name: p.name,
        detail: `${p.mode} ${p.typeName}`,
        kind: LspSymbolKind.Property,
        range: pRange,
        selectionRange: pRange,
      };
    }),
    ...sub.typeDecls.map(typeToSymbol),
    ...sub.declarations.map(varToSymbol),
  ];
  const sig = sub.returnType !== undefined ? `${sub.kind} -> ${sub.returnType}` : sub.kind;
  return {
    name: sub.name,
    detail: sig,
    kind: LspSymbolKind.Function,
    range,
    selectionRange: range,
    ...(children.length > 0 ? { children } : {}),
  };
}

function taskToSymbol(t: AdaTaskOrProtected): LspDocumentSymbol {
  const range = spanToRange(t.span);
  const children: LspDocumentSymbol[] = [
    ...t.typeDecls.map(typeToSymbol),
    ...t.declarations.map(varToSymbol),
    ...t.subprograms.map(subprogramToSymbol),
  ];
  return {
    name: t.name,
    detail: t.isBody ? `${t.kind} body` : t.kind,
    kind: LspSymbolKind.Class,
    range,
    selectionRange: range,
    ...(children.length > 0 ? { children } : {}),
  };
}

function packageToSymbol(pkg: AdaPackageUnit): LspDocumentSymbol {
  const range = spanToRange(pkg.span);
  const children: LspDocumentSymbol[] = [
    ...pkg.typeDecls.map(typeToSymbol),
    ...pkg.declarations.map(varToSymbol),
    ...pkg.subprograms.map(subprogramToSymbol),
    ...pkg.tasks.map(taskToSymbol),
  ];
  return {
    name: pkg.name,
    detail: pkg.isBody ? "package body" : "package",
    kind: LspSymbolKind.Package,
    range,
    selectionRange: range,
    ...(children.length > 0 ? { children } : {}),
  };
}

/**
 * Validates Ada source text and returns LSP diagnostics.
 */
export function validateAda(content: string, uri = "sample.adb"): LspDiagnostic[] {
  const program = parseAda(content, uri);
  const diagnostics = lintAda(program);
  return diagnostics.map((d) => ({
    range: spanToRange(d.span),
    severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
    code: d.id,
    rule: d.rule,
    source: "ada",
    message: d.message,
  }));
}

/**
 * Extracts hierarchical LSP document symbols for an Ada compilation unit.
 */
export function getAdaDocumentSymbols(content: string, uri = "sample.adb"): LspDocumentSymbol[] {
  const program = parseAda(content, uri);
  const symbols: LspDocumentSymbol[] = [
    ...program.packages.map(packageToSymbol),
    ...program.typeDecls.map(typeToSymbol),
    ...program.declarations.map(varToSymbol),
    ...program.subprograms.map(subprogramToSymbol),
    ...program.tasks.map(taskToSymbol),
  ];
  return symbols;
}

/**
 * Provides hover documentation for Ada symbols, types, and keywords at `position`.
 */
export function getAdaHover(content: string, position: LspPosition, uri = "sample.adb"): LspHover | null {
  const hit = wordAtPosition(content, position);
  if (hit === null) return null;

  const lower = hit.word.toLowerCase();
  const program = parseAda(content, uri);

  const checkVar = (d: AdaVarDecl): LspHover | null => {
    if (d.name.toLowerCase() !== lower) return null;
    const initStr = d.initialValue !== undefined ? ` := ${String(d.initialValue)}` : "";
    const kw = d.isConstant ? "constant " : "";
    return {
      contents: {
        kind: "markdown",
        value: `\`\`\`ada\n${d.name} : ${kw}${d.typeName}${initStr};\n\`\`\`\nAda ${d.isConstant ? "constant" : "variable"} declaration.`,
      },
      range: hit.range,
    };
  };

  const checkType = (td: AdaTypeDecl): LspHover | null => {
    if (td.name.toLowerCase() !== lower) return null;
    const details: string[] = [];
    if (td.baseType !== undefined) details.push(td.baseType);
    if (td.digits !== undefined) details.push(`digits ${td.digits}`);
    if (td.delta !== undefined) details.push(`delta ${td.delta}`);
    if (td.rangeLow !== undefined && td.rangeHigh !== undefined) {
      details.push(`range ${td.rangeLow} .. ${td.rangeHigh}`);
    }
    return {
      contents: {
        kind: "markdown",
        value: `\`\`\`ada\n${td.kind} ${td.name} is ${details.join(" ") || "..."};\n\`\`\`\nAda ${td.kind} declaration.`,
      },
      range: hit.range,
    };
  };

  const checkSub = (sub: AdaSubprogram): LspHover | null => {
    if (sub.name.toLowerCase() === lower) {
      const paramStr = sub.params.map((p) => `${p.name} : ${p.mode} ${p.typeName}`).join("; ");
      const sig = `${sub.kind} ${sub.name}${paramStr ? ` (${paramStr})` : ""}${sub.returnType ? ` return ${sub.returnType}` : ""}`;
      return {
        contents: {
          kind: "markdown",
          value: `\`\`\`ada\n${sig}\n\`\`\`\nAda ${sub.kind}${sub.isSpecOnly ? " specification" : ""}.`,
        },
        range: hit.range,
      };
    }
    for (const p of sub.params) {
      if (p.name.toLowerCase() === lower) {
        return {
          contents: {
            kind: "markdown",
            value: `\`\`\`ada\n${p.name} : ${p.mode} ${p.typeName}\n\`\`\`\nSubprogram parameter (${p.mode} mode) of \`${sub.name}\`.`,
          },
          range: hit.range,
        };
      }
    }
    for (const d of sub.declarations) {
      const vHover = checkVar(d);
      if (vHover !== null) return vHover;
    }
    for (const td of sub.typeDecls) {
      const tHover = checkType(td);
      if (tHover !== null) return tHover;
    }
    return null;
  };

  for (const pkg of program.packages) {
    if (pkg.name.toLowerCase() === lower) {
      return {
        contents: {
          kind: "markdown",
          value: `\`\`\`ada\npackage${pkg.isBody ? " body" : ""} ${pkg.name}\n\`\`\`\nAda package ${pkg.isBody ? "body" : "specification"}.`,
        },
        range: hit.range,
      };
    }
    for (const td of pkg.typeDecls) {
      const res = checkType(td);
      if (res !== null) return res;
    }
    for (const d of pkg.declarations) {
      const res = checkVar(d);
      if (res !== null) return res;
    }
    for (const sub of pkg.subprograms) {
      const res = checkSub(sub);
      if (res !== null) return res;
    }
  }

  for (const td of program.typeDecls) {
    const res = checkType(td);
    if (res !== null) return res;
  }
  for (const d of program.declarations) {
    const res = checkVar(d);
    if (res !== null) return res;
  }
  for (const sub of program.subprograms) {
    const res = checkSub(sub);
    if (res !== null) return res;
  }

  const stdType = ADA_STANDARD_TYPES.find((t) => t.name.toLowerCase() === lower);
  if (stdType !== undefined) {
    return {
      contents: {
        kind: "markdown",
        value: `**${stdType.name}** — ${stdType.detail}\n\n${stdType.doc}`,
      },
      range: hit.range,
    };
  }

  const kw = ADA_KEYWORDS.find((k) => k.keyword === lower);
  if (kw !== undefined) {
    return {
      contents: {
        kind: "markdown",
        value: `**${kw.keyword}** — ${kw.detail}\n\n${kw.doc}`,
      },
      range: hit.range,
    };
  }

  return null;
}

/**
 * Returns Ada keyword, standard type, and document-local symbol completions at `position`.
 */
export function getAdaCompletions(content: string, position: LspPosition, uri = "sample.adb"): LspCompletionItem[] {
  const prefix = prefixAtPosition(content, position).toLowerCase();
  const program = parseAda(content, uri);

  const items: LspCompletionItem[] = [];
  const seen = new Set<string>();

  const pushItem = (item: LspCompletionItem): void => {
    const key = item.label.toLowerCase();
    if (seen.has(key)) return;
    if (prefix.length > 0 && !key.startsWith(prefix)) return;
    seen.add(key);
    items.push(item);
  };

  const addVar = (d: AdaVarDecl): void => {
    pushItem({
      label: d.name,
      kind: d.isConstant ? 21 : 6,
      detail: d.isConstant ? `constant ${d.typeName}` : d.typeName,
      documentation: `Declared Ada ${d.isConstant ? "constant" : "variable"}.`,
    });
  };

  const addType = (td: AdaTypeDecl): void => {
    pushItem({
      label: td.name,
      kind: 7,
      detail: `Ada ${td.kind}`,
      documentation: `User-defined ${td.kind} '${td.name}'.`,
    });
  };

  const addSub = (sub: AdaSubprogram): void => {
    pushItem({
      label: sub.name,
      kind: 3,
      detail: `${sub.kind} ${sub.name}`,
      documentation: `Ada ${sub.kind} declaration.`,
    });
    for (const p of sub.params) {
      pushItem({
        label: p.name,
        kind: 6,
        detail: `${p.mode} ${p.typeName}`,
        documentation: `Parameter of ${sub.name}.`,
      });
    }
    for (const d of sub.declarations) addVar(d);
    for (const td of sub.typeDecls) addType(td);
  };

  for (const pkg of program.packages) {
    pushItem({ label: pkg.name, kind: 9, detail: "package", documentation: `Ada package ${pkg.name}.` });
    for (const td of pkg.typeDecls) addType(td);
    for (const d of pkg.declarations) addVar(d);
    for (const sub of pkg.subprograms) addSub(sub);
  }
  for (const td of program.typeDecls) addType(td);
  for (const d of program.declarations) addVar(d);
  for (const sub of program.subprograms) addSub(sub);

  for (const st of ADA_STANDARD_TYPES) {
    pushItem({
      label: st.name,
      kind: 7,
      detail: st.detail,
      documentation: st.doc,
    });
  }

  for (const kw of ADA_KEYWORDS) {
    pushItem({
      label: kw.keyword,
      kind: 14,
      detail: kw.detail,
      documentation: kw.doc,
    });
  }

  return items;
}
