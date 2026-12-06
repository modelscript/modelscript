// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Language Server Protocol (LSP) services for MIT ICES STRUDL / GT STRUDL (`@modelscript/strudl`).
 *
 * Provides diagnostics, hierarchical document symbols, keyword/symbol hover
 * documentation, and context-aware completions.
 */

import type { StrudlDiagnosticSeverity } from "./errors.js";
import { lintStrudl } from "./lints/index.js";
import { parseStrudl } from "./parser/index.js";
import type { StrudlSpan } from "./types.js";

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

interface KeywordDocEntry {
  keyword: string;
  detail: string;
  doc: string;
  kind: number;
  insertText?: string | undefined;
}

const STRUDL_KEYWORDS: KeywordDocEntry[] = [
  {
    keyword: "STRUDL",
    detail: "Problem header statement",
    doc: "Begins a MIT ICES STRUDL / GT STRUDL problem deck: `STRUDL 'ID' 'TITLE'`.",
    kind: 14,
    insertText: "STRUDL '${1:MODEL}' '${2:STRUCTURAL ANALYSIS}'",
  },
  {
    keyword: "UNITS",
    detail: "Unit specification",
    doc: "Sets active force, length, angle, temperature, and time units (e.g., `UNITS KIPS FEET` or `UNITS KN METERS`).",
    kind: 14,
    insertText: "UNITS KIPS FEET",
  },
  {
    keyword: "TYPE",
    detail: "Structural idealization",
    doc: "Declares the structural analysis model type (`PLANE FRAME`, `PLANE TRUSS`, `SPACE FRAME`, `SPACE TRUSS`, `PLANE GRID`).",
    kind: 14,
    insertText: "TYPE PLANE FRAME",
  },
  {
    keyword: "JOINT COORDINATES",
    detail: "Nodal geometry section",
    doc: "Begins tabular joint coordinate declarations (`id x y [z] [SUPPORT]`).",
    kind: 14,
    insertText: "JOINT COORDINATES\n  1 0.0 0.0 SUPPORT",
  },
  {
    keyword: "JOINT RELEASES",
    detail: "Support release section",
    doc: "Specifies force/moment boundary releases at supported joints.",
    kind: 14,
  },
  {
    keyword: "MEMBER INCIDENCES",
    detail: "Connectivity section",
    doc: "Begins member-to-joint connectivity definitions (`memberId startJoint endJoint`).",
    kind: 14,
    insertText: "MEMBER INCIDENCES\n  1 1 2",
  },
  {
    keyword: "MEMBER PROPERTIES",
    detail: "Section properties",
    doc: "Assigns `PRISMATIC` or `TABLE` cross-sectional properties (`AX`, `IZ`, `IY`) to structural members.",
    kind: 14,
  },
  {
    keyword: "CONSTANTS",
    detail: "Material constants section",
    doc: "Defines elastic material constants such as Young's modulus `E`, shear modulus `G`, `POISSON`, or `DENSITY`.",
    kind: 14,
    insertText: "CONSTANTS\n  E 29000.0 ALL",
  },
  {
    keyword: "LOADING",
    detail: "Load case header",
    doc: "Begins a named or numbered loading condition (`LOADING 1 'WIND LOAD'`).",
    kind: 14,
    insertText: "LOADING 1 '${1:LOAD CASE}'",
  },
  {
    keyword: "JOINT LOADS",
    detail: "Nodal load section",
    doc: "Applies `FORCE` or `MOMENT` components along `X`, `Y`, or `Z` to specified joints.",
    kind: 14,
  },
  {
    keyword: "MEMBER LOADS",
    detail: "Distributed/concentrated member loads",
    doc: "Applies distributed or concentrated loads directly along structural members.",
    kind: 14,
  },
  {
    keyword: "STIFFNESS ANALYSIS",
    detail: "Direct stiffness solver",
    doc: "Invokes the matrix displacement / direct stiffness method solver on the assembled structural system.",
    kind: 14,
  },
  {
    keyword: "LIST",
    detail: "Output listing command",
    doc: "Prints requested analysis results such as `DISPLACEMENTS`, `FORCES`, `REACTIONS`, or `STRESSES`.",
    kind: 14,
  },
  {
    keyword: "FINISH",
    detail: "End of STRUDL job",
    doc: "Terminates the current STRUDL problem specification.",
    kind: 14,
  },
  {
    keyword: "SUPPORT",
    detail: "Boundary restraint keyword",
    doc: "Marks a joint in `JOINT COORDINATES` as a restrained structural support.",
    kind: 14,
  },
  {
    keyword: "PLANE FRAME",
    detail: "2D frame idealization",
    doc: "Two-dimensional rigid frame with X, Y translations and Z rotation per joint.",
    kind: 21,
  },
  {
    keyword: "PLANE TRUSS",
    detail: "2D truss idealization",
    doc: "Two-dimensional pin-jointed truss carrying axial forces only.",
    kind: 21,
  },
  {
    keyword: "SPACE FRAME",
    detail: "3D frame idealization",
    doc: "Three-dimensional space frame with 6 DOFs per joint.",
    kind: 21,
  },
  {
    keyword: "SPACE TRUSS",
    detail: "3D truss idealization",
    doc: "Three-dimensional pin-jointed space truss.",
    kind: 21,
  },
  {
    keyword: "E",
    detail: "Young's modulus",
    doc: "Elastic modulus (Young's modulus) specified in `CONSTANTS` (e.g., `29000.0` ksi for structural steel, `2.1E8` kN/m^2 in SI).",
    kind: 21,
  },
];

function toLspSeverity(sev: StrudlDiagnosticSeverity): 1 | 2 | 3 {
  if (sev === "error") return 1;
  if (sev === "warning") return 2;
  return 3;
}

function spanToRange(span: StrudlSpan): LspRange {
  const startLine = Math.max(0, span.line - 1);
  const startChar = Math.max(0, span.col - 1);
  const endLine = span.endLine !== undefined ? Math.max(startLine, span.endLine - 1) : startLine;
  const endChar = span.endCol !== undefined ? Math.max(startChar, span.endCol - 1) : startChar + 1;
  return {
    start: { line: startLine, character: startChar },
    end: { line: endLine, character: endChar },
  };
}

function extractWordAtPosition(content: string, position: LspPosition): { word: string; range: LspRange } | null {
  const lines = content.split(/\r?\n/);
  const lineText = lines[position.line];
  if (lineText === undefined) return null;

  const ch = Math.min(Math.max(0, position.character), lineText.length);
  const isWordChar = (c: string): boolean => /[A-Za-z0-9_.]/.test(c);

  let start = ch;
  while (start > 0 && isWordChar(lineText[start - 1]!)) {
    start--;
  }
  let end = ch;
  while (end < lineText.length && isWordChar(lineText[end]!)) {
    end++;
  }
  if (start === end) return null;

  return {
    word: lineText.slice(start, end),
    range: {
      start: { line: position.line, character: start },
      end: { line: position.line, character: end },
    },
  };
}

/**
 * Validates a STRUDL source file and returns LSP-formatted diagnostics.
 */
export function validateStrudl(content: string, uri: string = "sample.strudl"): LspDiagnostic[] {
  const program = parseStrudl(content, uri);
  const diags = lintStrudl(program);
  return diags.map((d) => ({
    range: {
      start: { line: Math.max(0, d.line - 1), character: Math.max(0, d.column - 1) },
      end: {
        line: Math.max(0, (d.endLine ?? d.line) - 1),
        character: Math.max(0, (d.endColumn ?? d.column + 1) - 1),
      },
    },
    severity: toLspSeverity(d.severity),
    code: d.id,
    rule: d.rule,
    source: "strudl",
    message: d.message,
  }));
}

/**
 * Extracts hierarchical LSP document symbols for a STRUDL deck.
 */
export function getStrudlDocumentSymbols(content: string, uri: string = "sample.strudl"): LspDocumentSymbol[] {
  const program = parseStrudl(content, uri);
  const lines = content.split(/\r?\n/);
  const fullRange: LspRange = {
    start: { line: 0, character: 0 },
    end: {
      line: Math.max(0, lines.length - 1),
      character: lines.length > 0 ? lines[lines.length - 1]!.length : 0,
    },
  };

  const children: LspDocumentSymbol[] = [];

  for (const joint of program.joints) {
    const r = spanToRange(joint.span);
    children.push({
      name: `Joint ${joint.id}`,
      detail: `(${joint.x}, ${joint.y}, ${joint.z})${joint.isSupport ? " SUPPORT" : ""}`,
      kind: LspSymbolKind.Class,
      range: r,
      selectionRange: r,
    });
  }

  for (const member of program.members) {
    const r = spanToRange(member.span);
    children.push({
      name: `Member ${member.id}`,
      detail: `${member.startJoint} -> ${member.endJoint}`,
      kind: LspSymbolKind.Property,
      range: r,
      selectionRange: r,
    });
  }

  for (const constant of program.constants) {
    const r = spanToRange(constant.span);
    children.push({
      name: constant.name,
      detail: `${constant.value} (${constant.target})`,
      kind: LspSymbolKind.Constant,
      range: r,
      selectionRange: r,
    });
  }

  for (const loading of program.loadings) {
    const r = spanToRange(loading.span);
    children.push({
      name: `Loading ${loading.id}`,
      detail: loading.title ?? `${loading.jointLoads.length} joint loads`,
      kind: LspSymbolKind.Function,
      range: r,
      selectionRange: r,
    });
  }

  const rootName = program.projectId || program.title;
  return [
    {
      name: rootName,
      detail: program.structureType?.geometry ?? program.title,
      kind: LspSymbolKind.Package,
      range: fullRange,
      selectionRange: fullRange,
      children,
    },
  ];
}

/**
 * Provides hover documentation for STRUDL keywords, material constants, joints, and members.
 */
export function getStrudlHover(content: string, position: LspPosition, uri: string = "sample.strudl"): LspHover | null {
  const hit = extractWordAtPosition(content, position);
  if (!hit) return null;

  const upper = hit.word.toUpperCase();
  const lines = content.split(/\r?\n/);
  const currentLineUpper = (lines[position.line] ?? "").toUpperCase();

  // Check multi-word keyword match on the line first
  for (const entry of STRUDL_KEYWORDS) {
    if (
      entry.keyword.includes(" ") &&
      currentLineUpper.includes(entry.keyword) &&
      entry.keyword.split(" ").includes(upper)
    ) {
      return {
        contents: {
          kind: "markdown",
          value: `**${entry.keyword}** — *${entry.detail}*\n\n${entry.doc}`,
        },
        range: hit.range,
      };
    }
  }

  const singleKeyword = STRUDL_KEYWORDS.find((k) => k.keyword === upper);
  if (singleKeyword) {
    return {
      contents: {
        kind: "markdown",
        value: `**${singleKeyword.keyword}** — *${singleKeyword.detail}*\n\n${singleKeyword.doc}`,
      },
      range: hit.range,
    };
  }

  const program = parseStrudl(content, uri);
  const constant = program.constants.find((c) => c.name.toUpperCase() === upper);
  if (constant) {
    return {
      contents: {
        kind: "markdown",
        value: `**Constant \`${constant.name}\`** = \`${constant.value}\` (target: \`${constant.target}\`)`,
      },
      range: hit.range,
    };
  }

  const joint = program.joints.find((j) => j.id.toUpperCase() === upper);
  if (joint) {
    return {
      contents: {
        kind: "markdown",
        value: `**Joint \`${joint.id}\`** — coordinates \`(${joint.x}, ${joint.y}, ${joint.z})\`${joint.isSupport ? " · **SUPPORT**" : ""}`,
      },
      range: hit.range,
    };
  }

  const member = program.members.find((m) => m.id.toUpperCase() === upper);
  if (member) {
    return {
      contents: {
        kind: "markdown",
        value: `**Member \`${member.id}\`** — incidence \`${member.startJoint} -> ${member.endJoint}\``,
      },
      range: hit.range,
    };
  }

  return null;
}

/**
 * Provides prefix-filtered LSP completions for STRUDL keywords and declared symbols.
 */
export function getStrudlCompletions(
  content: string,
  position: LspPosition,
  uri: string = "sample.strudl",
): LspCompletionItem[] {
  const lines = content.split(/\r?\n/);
  const linePrefix = (lines[position.line] ?? "").slice(0, Math.max(0, position.character));
  const match = /[A-Za-z0-9_]+$/.exec(linePrefix);
  const prefix = match?.[0]?.toUpperCase() ?? "";

  const items: LspCompletionItem[] = [];
  for (const kw of STRUDL_KEYWORDS) {
    if (!prefix || kw.keyword.startsWith(prefix)) {
      items.push({
        label: kw.keyword,
        kind: kw.kind,
        detail: kw.detail,
        documentation: kw.doc,
        ...(kw.insertText !== undefined ? { insertText: kw.insertText } : {}),
      });
    }
  }

  const program = parseStrudl(content, uri);
  for (const joint of program.joints) {
    if (!prefix || joint.id.toUpperCase().startsWith(prefix)) {
      items.push({
        label: joint.id,
        kind: 6,
        detail: `Joint (${joint.x}, ${joint.y}, ${joint.z})`,
      });
    }
  }

  for (const constant of program.constants) {
    if (!prefix || constant.name.toUpperCase().startsWith(prefix)) {
      items.push({
        label: constant.name,
        kind: 21,
        detail: `Constant = ${constant.value}`,
      });
    }
  }

  return items;
}
