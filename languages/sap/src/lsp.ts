// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Language Server Protocol (LSP) services for UC Berkeley SAP IV / SAP2000
 * structural finite-element input models (`.s2k`, `.sap`, `.sap4`).
 */

import { lintSap } from "./lints/index.js";
import { parseSap } from "./parser/index.js";
import type { SapSpan, SapTableBlock } from "./types.js";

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
  kind: number;
  detail?: string | undefined;
  documentation?: string | undefined;
  insertText?: string | undefined;
}

const SAP_DOCS: Record<string, { detail: string; doc: string }> = {
  "TABLE:": {
    detail: "SAP2000 Table Header",
    doc: '`TABLE:  "TABLE NAME"` — Begins a tabular structural data block in SAP2000 `.s2k` interchange files.',
  },
  "END TABLE DATA": {
    detail: "SAP2000 Table Terminator",
    doc: "`END TABLE DATA` — Terminates the SAP2000 `.s2k` tabular data section.",
  },
  "JOINT COORDINATES": {
    detail: "Nodal Coordinates Table",
    doc: "Defines structural node/joint IDs and spatial coordinates (`Joint=`, `XorR=`, `Y=`, `Z=`, `CoordSys=`).",
  },
  "CONNECTIVITY - FRAME": {
    detail: "Frame Element Connectivity Table",
    doc: "Defines 2-node beam-column/frame elements (`Frame=`, `JointI=`, `JointJ=`, `IsCurved=`).",
  },
  "MATERIAL PROPERTIES": {
    detail: "Elastic Material Properties Table",
    doc: "Defines isotropic/orthotropic mechanical constants (`Material=`, `E1=`, `G12=`, `U12=`, `A1=`, `UnitWeight=`).",
  },
  "LOAD PATTERNS": {
    detail: "Static Load Patterns Table",
    doc: "Defines named load patterns (`LoadPat=`, `DesignType=`, `SelfWtMultiplier=`).",
  },
  "PROGRAM CONTROL": {
    detail: "SAP2000 Control Metadata",
    doc: 'Specifies `ProgramName=`, `Version=`, and `CurrUnits=` (e.g., `"KN, m, C"`).',
  },
  E1: {
    detail: "Elastic Modulus (Young's Modulus)",
    doc: "`E1` — Primary elastic modulus $E$ in active force/length² units (must satisfy $E_1 > 0$).",
  },
  U12: {
    detail: "Poisson's Ratio",
    doc: "`U12` — In-plane Poisson's ratio $\\nu_{12}$ (must satisfy $-1.0 < \\nu_{12} < 0.5$ for isotropic elasticity).",
  },
  G12: {
    detail: "Shear Modulus",
    doc: "`G12` — In-plane shear modulus $G_{12} = E_1 / (2(1 + \\nu_{12}))$.",
  },
  XORR: {
    detail: "Global X or Radial Coordinate",
    doc: "`XorR` — Cartesian $X$ coordinate (or radial $R$ coordinate in cylindrical systems).",
  },
  JOINTI: {
    detail: "Start Joint (I-Node)",
    doc: "`JointI` — Reference to the starting joint ID of a frame element.",
  },
  JOINTJ: {
    detail: "End Joint (J-Node)",
    doc: "`JointJ` — Reference to the ending joint ID of a frame element.",
  },
  HEADING: {
    detail: "SAP IV Title Card",
    doc: "Classic UC Berkeley SAP IV (1973) problem heading card.",
  },
  MASTER: {
    detail: "SAP IV Master Control Card",
    doc: "Classic UC Berkeley SAP IV master control parameters (number of joints, element groups, load cases).",
  },
};

const SAP_COMPLETIONS: LspCompletionItem[] = [
  {
    label: 'TABLE:  "JOINT COORDINATES"',
    kind: 14,
    detail: "SAP2000 Table Block",
    documentation: "Defines nodal joint coordinates (Joint, XorR, Y, Z).",
    insertText: 'TABLE:  "JOINT COORDINATES"\n   Joint=1   XorR=0   Y=0   Z=0',
  },
  {
    label: 'TABLE:  "CONNECTIVITY - FRAME"',
    kind: 14,
    detail: "SAP2000 Table Block",
    documentation: "Defines 2-node frame elements (Frame, JointI, JointJ).",
    insertText: 'TABLE:  "CONNECTIVITY - FRAME"\n   Frame=1   JointI=1   JointJ=2',
  },
  {
    label: 'TABLE:  "MATERIAL PROPERTIES 02 - BASIC MECHANICAL PROPERTIES"',
    kind: 14,
    detail: "SAP2000 Table Block",
    documentation: "Defines mechanical properties (Material, E1, U12).",
    insertText:
      'TABLE:  "MATERIAL PROPERTIES 02 - BASIC MECHANICAL PROPERTIES"\n   Material=STEEL   E1=2.0E8   U12=0.3',
  },
  {
    label: 'TABLE:  "LOAD PATTERNS"',
    kind: 14,
    detail: "SAP2000 Table Block",
    documentation: "Defines static load patterns (LoadPat, DesignType, SelfWtMultiplier).",
    insertText: 'TABLE:  "LOAD PATTERNS"\n   LoadPat=DEAD   DesignType=Dead   SelfWtMultiplier=1',
  },
  {
    label: 'TABLE:  "JOINT RESTRAINT ASSIGNMENTS"',
    kind: 14,
    detail: "SAP2000 Table Block",
    documentation: "Defines nodal boundary restraints (U1, U2, U3, R1, R2, R3).",
    insertText:
      'TABLE:  "JOINT RESTRAINT ASSIGNMENTS"\n   Joint=1   U1=Yes   U2=Yes   U3=Yes   R1=Yes   R2=Yes   R3=Yes',
  },
  {
    label: "END TABLE DATA",
    kind: 14,
    detail: "SAP2000 Terminator",
    documentation: "Marks the end of SAP2000 table data.",
    insertText: "END TABLE DATA",
  },
  { label: "Joint=", kind: 6, detail: "Joint identifier field", insertText: "Joint=" },
  { label: "XorR=", kind: 6, detail: "X or radial coordinate", insertText: "XorR=" },
  { label: "Frame=", kind: 6, detail: "Frame element identifier", insertText: "Frame=" },
  { label: "JointI=", kind: 6, detail: "Start joint reference", insertText: "JointI=" },
  { label: "JointJ=", kind: 6, detail: "End joint reference", insertText: "JointJ=" },
  { label: "Material=", kind: 6, detail: "Material name", insertText: "Material=" },
  { label: "E1=", kind: 6, detail: "Elastic modulus", insertText: "E1=" },
  { label: "U12=", kind: 6, detail: "Poisson's ratio", insertText: "U12=" },
];

function spanToRange(span: SapSpan): LspRange {
  const startLine = Math.max(0, span.line - 1);
  const startChar = Math.max(0, span.col - 1);
  const endLine = span.endLine !== undefined ? Math.max(0, span.endLine - 1) : startLine;
  const endChar =
    span.endCol !== undefined
      ? Math.max(0, span.endCol - 1)
      : startChar + Math.max(1, span.endOffset - span.startOffset);
  return {
    start: { line: startLine, character: startChar },
    end: { line: endLine, character: endChar },
  };
}

function wordAtPosition(content: string, position: LspPosition): { word: string; range: LspRange } | null {
  const lines = content.split(/\r?\n/);
  const lineText = lines[position.line];
  if (lineText === undefined) return null;

  const isTokenChar = (c: string): boolean => /[A-Za-z0-9_.:-]/.test(c);
  let start = Math.min(position.character, lineText.length);
  while (start > 0 && isTokenChar(lineText[start - 1] ?? "")) {
    start--;
  }
  let end = Math.min(position.character, lineText.length);
  while (end < lineText.length && isTokenChar(lineText[end] ?? "")) {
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

function tableToSymbol(table: SapTableBlock, program: ReturnType<typeof parseSap>): LspDocumentSymbol {
  const range = spanToRange(table.span);
  const children: LspDocumentSymbol[] = [];
  const upperName = table.name.trim().toUpperCase();

  if (upperName === "JOINT COORDINATES") {
    for (const j of program.joints) {
      const r = spanToRange(j.span);
      children.push({
        name: `Joint ${j.id}`,
        detail: `(${j.x}, ${j.y}, ${j.z})`,
        kind: LspSymbolKind.Property,
        range: r,
        selectionRange: r,
      });
    }
  } else if (upperName === "CONNECTIVITY - FRAME") {
    for (const f of program.frames) {
      const r = spanToRange(f.span);
      children.push({
        name: `Frame ${f.id}`,
        detail: `${f.jointI} -> ${f.jointJ}`,
        kind: LspSymbolKind.Field,
        range: r,
        selectionRange: r,
      });
    }
  } else if (upperName.startsWith("MATERIAL PROPERTIES")) {
    for (const m of program.materials) {
      const r = spanToRange(m.span);
      children.push({
        name: m.name,
        detail: `E1=${m.e1}${m.u12 !== undefined ? `, U12=${m.u12}` : ""}`,
        kind: LspSymbolKind.Class,
        range: r,
        selectionRange: r,
      });
    }
  } else if (upperName === "LOAD PATTERNS") {
    for (const lp of program.loadPatterns) {
      const r = spanToRange(lp.span);
      children.push({
        name: lp.name,
        detail: lp.designType ?? "LoadPattern",
        kind: LspSymbolKind.Variable,
        range: r,
        selectionRange: r,
      });
    }
  }

  return {
    name: table.name || "TABLE",
    detail: `${table.rows.length} row(s)`,
    kind: LspSymbolKind.Namespace,
    range,
    selectionRange: range,
    ...(children.length > 0 ? { children } : {}),
  };
}

/**
 * Validates SAP source text and returns LSP diagnostics.
 */
export function validateSap(content: string, uri = "sample.s2k"): LspDiagnostic[] {
  const program = parseSap(content, uri);
  const diags = lintSap(program);
  return diags.map((d) => ({
    range: spanToRange(d.span),
    severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
    code: d.id,
    rule: d.rule,
    source: "modelscript-sap",
    message: d.message,
  }));
}

/**
 * Extracts hierarchical LSP document symbols for a SAP IV / SAP2000 model.
 */
export function getSapDocumentSymbols(content: string, uri = "sample.s2k"): LspDocumentSymbol[] {
  const program = parseSap(content, uri);
  const symbols: LspDocumentSymbol[] = [];

  for (const table of program.tables) {
    symbols.push(tableToSymbol(table, program));
  }

  for (const card of program.classicCards) {
    const r = spanToRange(card.span);
    symbols.push({
      name: card.keyword,
      detail: card.args.join(" "),
      kind: LspSymbolKind.Function,
      range: r,
      selectionRange: r,
    });
  }

  return symbols;
}

/**
 * Provides hover documentation for SAP keywords, table names, fields, and parsed entities.
 */
export function getSapHover(content: string, position: LspPosition, uri = "sample.s2k"): LspHover | null {
  const lines = content.split(/\r?\n/);
  const lineText = lines[position.line];
  if (lineText !== undefined) {
    const tableHeaderMatch = /TABLE\s*:\s*"([^"]+)"/i.exec(lineText);
    if (tableHeaderMatch) {
      const tblName = (tableHeaderMatch[1] ?? "").toUpperCase();
      for (const [docKey, docInfo] of Object.entries(SAP_DOCS)) {
        if (tblName.includes(docKey)) {
          return {
            contents: {
              kind: "markdown",
              value: `**${docInfo.detail}**\n\n${docInfo.doc}`,
            },
          };
        }
      }
    }
    if (/END\s+TABLE\s+DATA/i.test(lineText)) {
      const docInfo = SAP_DOCS["END TABLE DATA"]!;
      return {
        contents: {
          kind: "markdown",
          value: `**${docInfo.detail}**\n\n${docInfo.doc}`,
        },
      };
    }
  }

  const hit = wordAtPosition(content, position);
  if (!hit) return null;

  const upper = hit.word.toUpperCase();
  const docInfo = SAP_DOCS[upper];
  if (docInfo) {
    return {
      contents: {
        kind: "markdown",
        value: `**${docInfo.detail}**\n\n${docInfo.doc}`,
      },
      range: hit.range,
    };
  }

  const program = parseSap(content, uri);
  const mat = program.materials.find((m) => m.name.toUpperCase() === upper);
  if (mat) {
    return {
      contents: {
        kind: "markdown",
        value: `**SAP Material \`${mat.name}\`**\n\n- \`E1\`: \`${mat.e1}\`\n- \`U12\`: \`${mat.u12 ?? "unset"}\``,
      },
      range: hit.range,
    };
  }

  return null;
}

/**
 * Provides LSP completion items for SAP2000 tables, field keys, and parsed model symbols.
 */
export function getSapCompletions(content: string, _position: LspPosition, uri = "sample.s2k"): LspCompletionItem[] {
  const items: LspCompletionItem[] = [...SAP_COMPLETIONS];
  const program = parseSap(content, uri);

  for (const j of program.joints) {
    items.push({
      label: j.id,
      kind: 21,
      detail: `Joint (${j.x}, ${j.y}, ${j.z})`,
    });
  }

  for (const m of program.materials) {
    items.push({
      label: m.name,
      kind: 6,
      detail: `Material (E1=${m.e1})`,
    });
  }

  return items;
}
